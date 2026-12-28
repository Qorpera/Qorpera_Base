import { withTimeoutScope } from "../_shared/abort-timeout.ts";
import {
	configuredSecretKeys,
	constantTimeIncludes,
	jsonResponse,
	parseResendError,
	preferredServiceKey,
	readBoundedJson,
	withAbortSignal,
} from "../_shared/http-guards.ts";
import { getCachedPostgrestClient } from "../_shared/postgrest-rpc.ts";
import {
	type ClaimedInvitationDeliveries,
	deliverProfileInvitationBatch,
	InvitationEmailSendError,
	parseProfileInvitationDeliveryJobs,
	type InvitationDeliveryStore,
	type InvitationEmailProvider,
	type ProfileInvitationDeliveryJob,
	type ProfileInvitationEmail,
} from "../_shared/profile-invitation-email.ts";

const BATCH = 10;
const RESEND_RESPONSE_MAX_BYTES = 64 * 1024;

interface FunctionConfiguration {
	supabaseUrl: string;
	secretKey: string;
	resendApiKey: string;
	from: string;
	invitationUrl: string;
}

function configuration(request: Request): FunctionConfiguration | Response {
	const readEnv = (name: string) => Deno.env.get(name);
	const secretKeys = configuredSecretKeys(readEnv);
	const apiKey = request.headers.get("apikey")?.trim();
	const authorization = request.headers.get("authorization")?.trim();
	const presentedKey =
		apiKey || (authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length).trim() : "");
	if (!presentedKey || !constantTimeIncludes(secretKeys, presentedKey)) {
		return jsonResponse({ error: "Unauthorized" }, 401);
	}
	const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
	const resendApiKey = Deno.env.get("RESEND_API_KEY") ?? "";
	const from = Deno.env.get("QORPERA_INVITE_FROM") ?? "";
	const invitationUrl = Deno.env.get("QORPERA_INVITE_URL") ?? "";
	if (!supabaseUrl || !resendApiKey || !from || !invitationUrl) {
		return jsonResponse({ error: "Invitation email delivery is not configured" }, 503);
	}
	try {
		const parsedUrl = new URL(invitationUrl);
		if (parsedUrl.protocol !== "https:") throw new Error("Invitation URL must use HTTPS");
	} catch {
		return jsonResponse({ error: "Invitation URL is invalid" }, 503);
	}
	return { supabaseUrl, secretKey: preferredServiceKey(readEnv) ?? presentedKey, resendApiKey, from, invitationUrl };
}

class ResendInvitationEmailProvider implements InvitationEmailProvider {
	private readonly apiKey: string;
	private readonly from: string;

	constructor(apiKey: string, from: string) {
		this.apiKey = apiKey;
		this.from = from;
	}

	async send(
		job: ProfileInvitationDeliveryJob,
		email: ProfileInvitationEmail,
		idempotencyKey: string,
	): Promise<{ messageId: string }> {
		return withTimeoutScope(15_000, async (signal) => {
			let response: Response;
			try {
				response = await fetch("https://api.resend.com/emails", {
					method: "POST",
					headers: {
						Authorization: `Bearer ${this.apiKey}`,
						"Content-Type": "application/json",
						"Idempotency-Key": idempotencyKey,
					},
					body: JSON.stringify({
						from: this.from,
						to: [job.recipientEmail],
						subject: email.subject,
						text: email.text,
						html: email.html,
					}),
					redirect: "error",
					signal,
				});
			} catch (error) {
				throw new InvitationEmailSendError(
					error instanceof Error ? error.message : "Resend request failed",
					true,
				);
			}
			if (!response.ok) {
				const parsed = await parseResendError(response, signal);
				throw new InvitationEmailSendError(parsed.message, parsed.retryable);
			}
			let body: unknown;
			try {
				body = await readBoundedJson(response, RESEND_RESPONSE_MAX_BYTES, {
					signal,
					ignoreContentLength: response.headers.has("content-encoding"),
				});
			} catch {
				throw new InvitationEmailSendError("Resend returned an invalid response", true);
			}
			if (!body || typeof body !== "object" || Array.isArray(body)) {
				throw new InvitationEmailSendError("Resend returned an invalid response", true);
			}
			const messageId = (body as Record<string, unknown>).id;
			if (typeof messageId !== "string" || !messageId.trim() || messageId.length > 256) {
				throw new InvitationEmailSendError("Resend returned an invalid message id", true);
			}
			return { messageId };
		});
	}
}

let cachedProvider: { readonly key: string; readonly provider: ResendInvitationEmailProvider } | undefined;

function getProvider(apiKey: string, from: string): ResendInvitationEmailProvider {
	const key = `${apiKey}\0${from}`;
	if (!cachedProvider || cachedProvider.key !== key) {
		cachedProvider = { key, provider: new ResendInvitationEmailProvider(apiKey, from) };
	}
	return cachedProvider.provider;
}

Deno.serve(async (request) => {
	if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);
	const config = configuration(request);
	if (config instanceof Response) return config;
	const client = getCachedPostgrestClient(config.supabaseUrl, config.secretKey, { timeoutMs: 15_000 });
	const leaseId = crypto.randomUUID();
	// WHY: Cap batch size at 10 to fit inside the 45 s budget instead of stranding 15 active 5-minute leases on slow sends.
	const { data: claimed, error: claimError } = await withAbortSignal(
		client.rpc("qorpera_claim_profile_invitation_deliveries", {
			p_limit: BATCH,
			p_lease_id: leaseId,
		}),
		request.signal,
	);
	if (claimError) return jsonResponse({ error: "Invitation delivery claim failed" }, 503);

	let deliveries: ClaimedInvitationDeliveries;
	try {
		deliveries = parseProfileInvitationDeliveryJobs(claimed);
	} catch {
		return jsonResponse({ error: "Invitation delivery claim was invalid" }, 503);
	}
	const store: InvitationDeliveryStore = {
		complete: async (job, providerMessageId) => {
			const { error } = await withAbortSignal(
				client.rpc("qorpera_complete_profile_invitation_delivery", {
					p_invitation_id: job.invitationId,
					p_lease_id: job.leaseId,
					p_provider_message_id: providerMessageId,
				}),
				request.signal,
			);
			if (error) throw new Error("Invitation delivery completion failed");
		},
		fail: async (lease, message, retryable) => {
			const { error } = await withAbortSignal(
				client.rpc("qorpera_fail_profile_invitation_delivery", {
					p_invitation_id: lease.invitationId,
					p_lease_id: lease.leaseId,
					p_error: message,
					p_retryable: retryable,
				}),
				request.signal,
			);
			if (error) throw new Error("Invitation delivery failure could not be recorded");
		},
	};
	const result = await deliverProfileInvitationBatch(
		deliveries,
		config.invitationUrl,
		getProvider(config.resendApiKey, config.from),
		store,
		{ paceMs: 600, budgetMs: 45_000 },
	);
	return jsonResponse(result);
});
