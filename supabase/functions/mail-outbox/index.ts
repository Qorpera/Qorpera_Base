import { configuredSecretKeys, preferredServiceKey } from "../_shared/http-guards.ts";
import { getCachedPostgrestClient, type PostgrestClient } from "../_shared/postgrest-rpc.ts";
import { tracedEdgeHandler } from "../_shared/trace.ts";
import {
	handleMailOutbox,
	type MailOutboxStore,
	ObjectGatewayReader,
	ResendSender,
	StorageObjectReader,
} from "./mail-outbox.ts";

function required(name: string): string {
	const value = Deno.env.get(name)?.trim();
	if (!value) throw new Error(`${name} is not set`);
	return value;
}

const supabaseUrl = required("SUPABASE_URL");

function serviceClient(fallbackKey: string): PostgrestClient {
	// WHY: Prefer locally verified SUPABASE_SERVICE_ROLE_KEY over KMS sb_secret keys and reuse the timed client across cron calls.
	const key = preferredServiceKey((name) => Deno.env.get(name)) ?? fallbackKey;
	return getCachedPostgrestClient(supabaseUrl, key, { timeoutMs: 15_000 });
}

const objectGatewayUrl = Deno.env.get("QORPERA_OBJECT_GATEWAY_URL")?.trim() || undefined;
const objectGatewayInternalToken = Deno.env.get("QORPERA_OBJECT_GATEWAY_INTERNAL_TOKEN")?.trim() || undefined;
if (objectGatewayInternalToken && !objectGatewayUrl) {
	throw new Error("QORPERA_OBJECT_GATEWAY_URL is required when QORPERA_OBJECT_GATEWAY_INTERNAL_TOKEN is set");
}
const gatewayObjects =
	objectGatewayUrl && objectGatewayInternalToken
		? new ObjectGatewayReader(objectGatewayUrl, objectGatewayInternalToken)
		: undefined;
const sender = new ResendSender(required("RESEND_API_KEY"));

function store(secretKey: string): MailOutboxStore {
	const client = serviceClient(secretKey);
	const fail = async (mailId: string, leaseId: string, message: string, retryable: boolean) => {
		const { data, error } = await client.rpc("qorpera_fail_company_mail", {
			p_mail_id: mailId,
			p_lease_id: leaseId,
			p_error: message,
			p_retryable: retryable,
		});
		if (error || data !== true) throw new Error("The mail failure could not be recorded");
	};
	return {
		async claim(limit, leaseId) {
			const { data, error } = await client.rpc("qorpera_claim_company_mail", { p_limit: limit, p_lease_id: leaseId });
			if (error) throw new Error("The mail claim failed");
			return data;
		},
		async complete(job, providerMessageId) {
			const { data, error } = await client.rpc("qorpera_complete_company_mail", {
				p_mail_id: job.mailId,
				p_lease_id: job.leaseId,
				p_provider_message_id: providerMessageId,
			});
			if (error || data !== true) throw new Error("The mail completion failed");
		},
		fail,
		async messageIdsDue(limit) {
			const { data, error } = await client.rpc("qorpera_company_mail_message_ids_due", { p_limit: limit });
			if (error) throw new Error("The mail message ids could not be read");
			return data;
		},
		async recordMessageId(mailId, providerMessageId, messageId) {
			const { error } = await client.rpc("qorpera_record_company_mail_message_id", {
				p_mail_id: mailId,
				p_provider_message_id: providerMessageId,
				p_message_id: messageId,
			});
			if (error) throw new Error("The mail message id could not be recorded");
		},
		async claimUnsubscribes(limit, leaseId) {
			const { data, error } = await client.rpc("qorpera_claim_mail_unsubscribes", {
				p_limit: limit,
				p_lease_id: leaseId,
			});
			if (error) throw new Error("The unsubscribe claim failed");
			return data;
		},
		async completeUnsubscribe(unsubscribeId, leaseId) {
			const { data, error } = await client.rpc("qorpera_complete_mail_unsubscribe", {
				p_unsubscribe_id: unsubscribeId,
				p_lease_id: leaseId,
			});
			if (error || data !== true) throw new Error("The unsubscribe completion could not be recorded");
		},
		async failUnsubscribe(unsubscribeId, leaseId, message, retryable) {
			const { data, error } = await client.rpc("qorpera_fail_mail_unsubscribe", {
				p_unsubscribe_id: unsubscribeId,
				p_lease_id: leaseId,
				p_error: message,
				p_retryable: retryable,
			});
			if (error || data !== true) throw new Error("The unsubscribe failure could not be recorded");
		},
		async releaseUnsubscribe(unsubscribeId, leaseId) {
			const { error } = await client.rpc("qorpera_release_mail_unsubscribe", {
				p_unsubscribe_id: unsubscribeId,
				p_lease_id: leaseId,
			});
			if (error) throw new Error("The unsubscribe lease could not be released");
		},
		async filesReadable() {
			const { error } = await client.rpc("qorpera_record_mail_file_sender", {});
			if (error) throw new Error("That files can be read could not be recorded");
		},
	};
}

Deno.serve(
	tracedEdgeHandler("mail_outbox", (request) =>
		handleMailOutbox(request, {
			keys: configuredSecretKeys((name) => Deno.env.get(name)),
			store,
			objects: (secretKey) =>
				gatewayObjects ??
				new StorageObjectReader(supabaseUrl, preferredServiceKey((name) => Deno.env.get(name)) ?? secretKey),
			sender,
		}),
	),
);
