import {
	configuredSecretKeys,
	constantTimeIncludes,
	jsonResponse,
	preferredServiceKey,
	withAbortSignal,
} from "../_shared/http-guards.ts";
import { getCachedPostgrestClient } from "../_shared/postgrest-rpc.ts";
import { sendResendEmail } from "../_shared/resend-email.ts";
import { parseLoginMails, sendLoginMails } from "./login-mail.ts";

const BATCH = 10;

Deno.serve(async (request) => {
	if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);
	const readEnv = (name: string) => Deno.env.get(name);
	const presentedKey = request.headers.get("apikey")?.trim() ?? "";
	if (!presentedKey || !constantTimeIncludes(configuredSecretKeys(readEnv), presentedKey))
		return jsonResponse({ error: "Unauthorized" }, 401);
	const supabaseUrl = readEnv("SUPABASE_URL") ?? "";
	const resendApiKey = readEnv("RESEND_API_KEY") ?? "";
	const from = readEnv("QORPERA_INVITE_FROM") ?? "";
	const appUrl = readEnv("QORPERA_APP_URL") ?? "";
	if (!supabaseUrl || !resendApiKey || !from || !appUrl.startsWith("https://"))
		return jsonResponse({ error: "Login mail delivery is not configured" }, 503);
	const client = getCachedPostgrestClient(supabaseUrl, preferredServiceKey(readEnv) ?? presentedKey, {
		timeoutMs: 15_000,
	});
	const { data, error } = await withAbortSignal(
		client.rpc("qorpera_claim_login_mails", { p_limit: BATCH, p_lease_id: crypto.randomUUID() }),
		request.signal,
	);
	if (error) return jsonResponse({ error: "Login mail claim failed" }, 503);
	let claimed: ReturnType<typeof parseLoginMails>;
	try {
		claimed = parseLoginMails(data);
	} catch {
		return jsonResponse({ error: "Login mail claim was invalid" }, 503);
	}
	const result = await sendLoginMails(
		claimed,
		appUrl,
		(mail, key) => sendResendEmail(resendApiKey, { from, ...mail }, key),
		{
			finish: async (lease, answer) => {
				const { error: refused } = await client.rpc("qorpera_finish_login_mail", {
					p_mail_id: lease.mailId,
					p_lease_id: lease.leaseId,
					p_provider_message_id: "messageId" in answer ? answer.messageId : null,
					p_error: "error" in answer ? answer.error : null,
					p_retryable: "error" in answer && answer.retryable,
					p_refused: "error" in answer && answer.refused,
				});
				if (refused) throw new Error("The login mail was not recorded");
			},
		},
		{ budgetMs: 40_000, paceMs: 600 },
	);
	return jsonResponse(result);
});
