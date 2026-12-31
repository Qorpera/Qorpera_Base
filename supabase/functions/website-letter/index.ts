import { preferredServiceKey, withAbortSignal } from "../_shared/http-guards.ts";
import { getCachedPostgrestClient } from "../_shared/postgrest-rpc.ts";
import { handleWebsiteLetter, type LetterStore, LetterStoreError } from "./website-letter.ts";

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

const secret = serviceKey();
const supabase = getCachedPostgrestClient(required("SUPABASE_URL"), secret, { timeoutMs: 15_000 });

const store: LetterStore = {
	async receive({ id, mailbox, visitor, carrier, message, trial }, signal) {
		const { data, error } = await withAbortSignal(
			supabase.rpc("qorpera_receive_website_letter", {
				p_letter_id: id,
				p_mailbox: mailbox,
				p_visitor: visitor,
				p_carrier: carrier,
				p_message: message,
				p_trial: trial,
			}),
			signal,
		);
		if (error) throw new LetterStoreError(error.code ?? undefined);
		return data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>).outcome : null;
	},
};

Deno.serve((request) => handleWebsiteLetter(request, { store, secret }));
