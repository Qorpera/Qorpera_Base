import { preferredServiceKey, withAbortSignal } from "../_shared/http-guards.ts";
import { getCachedPostgrestClient } from "../_shared/postgrest-rpc.ts";
import { type MailStore, MailStoreError } from "../mail-intake/mail-intake.ts";
import { handleEventIntake, type IntakeStore, IntakeStoreError } from "./event-intake.ts";
import { handleWebsiteLetter, websiteLetterMailbox } from "./website-letter.ts";

function required(name: string): string {
	const value = Deno.env.get(name)?.trim();
	if (!value) throw new Error(`${name} is not set`);
	return value;
}

function serviceKey(): string {
	const key = preferredServiceKey((name) => Deno.env.get(name));
	if (!key) throw new Error("SUPABASE_SERVICE_ROLE_KEY is not set");
	return key;
}

const supabase = getCachedPostgrestClient(required("SUPABASE_URL"), serviceKey(), { timeoutMs: 15_000 });

const store: IntakeStore = {
	async receive(address, contentType, headers, bodyBase64, signal) {
		const { data, error } = await withAbortSignal(
			supabase.rpc("qorpera_receive_event", {
				p_address: address,
				p_content_type: contentType,
				p_headers: headers,
				p_body_base64: bodyBase64,
			}),
			signal,
		);
		if (error) throw new IntakeStoreError(error.code ?? undefined, error.message);
		if (!data || typeof data !== "object" || Array.isArray(data))
			throw new IntakeStoreError(undefined, "The intake answered without an object");
		return data as Record<string, unknown>;
	},
};

const letters: MailStore = {
	async receive(emailId, recipients, message, signal) {
		const { data, error } = await withAbortSignal(
			supabase.rpc("qorpera_receive_mail", { p_email_id: emailId, p_recipients: recipients, p_message: message }),
			signal,
		);
		if (error) throw new MailStoreError(error.code ?? undefined, error.message);
		if (!data || typeof data !== "object" || Array.isArray(data))
			throw new MailStoreError(undefined, "The mail door answered without an object");
		return data as Record<string, unknown>;
	},
};

Deno.serve((request) => {
	const mailbox = websiteLetterMailbox(request.url);
	return mailbox === null
		? handleEventIntake(request, store)
		: handleWebsiteLetter(request, mailbox, { store: letters });
});
