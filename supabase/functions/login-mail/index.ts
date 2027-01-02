import {
	configuredSecretKeys,
	constantTimeIncludes,
	jsonResponse,
	preferredServiceKey,
	withAbortSignal,
} from "../_shared/http-guards.ts";
import { getCachedPostgrestClient } from "../_shared/postgrest-rpc.ts";
import { sendResendEmail } from "../_shared/resend-email.ts";
import { parseAgreementMails, sendAgreementMails } from "./agreement-mail.ts";
import { parseLoginMails, sendLoginMails } from "./login-mail.ts";
import { parseWaitingMails, sendWaitingMails } from "./waiting-mail.ts";

const BATCH = 10;
const BUDGET_MS = 40_000;
const PACE_MS = 600;
// WHY: this function is put live before the migration that brings the second kind of mail.
const NO_SUCH_CALL = "PGRST202";

Deno.serve(async (request) => {
	const began = Date.now();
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
		{ budgetMs: BUDGET_MS, paceMs: PACE_MS },
	);
	const agreements = await withAbortSignal(
		client.rpc("qorpera_claim_agreement_mails", { p_limit: BATCH, p_lease_id: crypto.randomUUID() }),
		request.signal,
	);
	if (agreements.error?.code === NO_SUCH_CALL) return jsonResponse(result);
	if (agreements.error) return jsonResponse({ ...result, error: "Agreement mail claim failed" }, 503);
	let claimedAgreements: ReturnType<typeof parseAgreementMails>;
	try {
		claimedAgreements = parseAgreementMails(agreements.data);
	} catch {
		return jsonResponse({ ...result, error: "Agreement mail claim was invalid" }, 503);
	}
	const told = await sendAgreementMails(
		claimedAgreements,
		appUrl,
		(mail, key) => sendResendEmail(resendApiKey, { from, ...mail }, key),
		{
			finish: async (lease, answer) => {
				const { error: refused } = await client.rpc("qorpera_finish_agreement_mail", {
					p_mail_id: lease.mailId,
					p_lease_id: lease.leaseId,
					p_provider_message_id: "messageId" in answer ? answer.messageId : null,
					p_error: "error" in answer ? answer.error : null,
					p_retryable: "error" in answer && answer.retryable,
				});
				if (refused) throw new Error("The agreement mail was not recorded");
			},
		},
		{ budgetMs: BUDGET_MS - (Date.now() - began), paceMs: PACE_MS },
	);
	const waiting = await withAbortSignal(
		client.rpc("qorpera_claim_waiting_mails", { p_limit: BATCH, p_lease_id: crypto.randomUUID() }),
		request.signal,
	);
	if (waiting.error?.code === NO_SUCH_CALL) return jsonResponse({ ...result, agreements: told });
	if (waiting.error) return jsonResponse({ ...result, agreements: told, error: "Waiting mail claim failed" }, 503);
	let claimedWaiting: ReturnType<typeof parseWaitingMails>;
	try {
		claimedWaiting = parseWaitingMails(waiting.data);
	} catch {
		return jsonResponse({ ...result, agreements: told, error: "Waiting mail claim was invalid" }, 503);
	}
	const waits = await sendWaitingMails(
		claimedWaiting,
		appUrl,
		(mail, key) => sendResendEmail(resendApiKey, { from, ...mail }, key),
		{
			finish: async (lease, answer) => {
				const { error: refused } = await client.rpc("qorpera_finish_waiting_mail", {
					p_mail_id: lease.mailId,
					p_lease_id: lease.leaseId,
					p_provider_message_id: "messageId" in answer ? answer.messageId : null,
					p_error: "error" in answer ? answer.error : null,
					p_retryable: "error" in answer && answer.retryable,
				});
				if (refused) throw new Error("The waiting mail was not recorded");
			},
		},
		{ budgetMs: BUDGET_MS - (Date.now() - began), paceMs: PACE_MS },
	);
	return jsonResponse({ ...result, agreements: told, waiting: waits });
});
