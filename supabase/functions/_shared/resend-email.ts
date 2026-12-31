import { withTimeoutScope } from "./abort-timeout.ts";
import { parseResendError, readBoundedJson } from "./http-guards.ts";

const RESEND_RESPONSE_MAX_BYTES = 64 * 1024;

export interface ResendEmail {
	readonly from: string;
	readonly to: string;
	readonly subject: string;
	readonly text: string;
	readonly html: string;
}
export type ResendAnswer =
	| { readonly messageId: string }
	| { readonly error: string; readonly retryable: boolean };

export async function sendResendEmail(
	apiKey: string,
	email: ResendEmail,
	idempotencyKey: string,
): Promise<ResendAnswer> {
	return withTimeoutScope(15_000, async (signal) => {
		let response: Response;
		try {
			response = await fetch("https://api.resend.com/emails", {
				method: "POST",
				headers: {
					Authorization: `Bearer ${apiKey}`,
					"Content-Type": "application/json",
					"Idempotency-Key": idempotencyKey,
				},
				body: JSON.stringify({ ...email, to: [email.to] }),
				redirect: "error",
				signal,
			});
		} catch (error) {
			return { error: error instanceof Error ? error.message : "Resend request failed", retryable: true };
		}
		if (!response.ok) {
			const parsed = await parseResendError(response, signal);
			return { error: parsed.message, retryable: parsed.retryable };
		}
		let body: unknown;
		try {
			body = await readBoundedJson(response, RESEND_RESPONSE_MAX_BYTES, {
				signal,
				ignoreContentLength: response.headers.has("content-encoding"),
			});
		} catch {
			return { error: "Resend returned an invalid response", retryable: true };
		}
		if (!body || typeof body !== "object" || Array.isArray(body))
			return { error: "Resend returned an invalid response", retryable: true };
		const messageId = (body as Record<string, unknown>).id;
		if (typeof messageId !== "string" || !messageId.trim() || messageId.length > 256)
			return { error: "Resend returned an invalid message id", retryable: true };
		return { messageId };
	});
}
