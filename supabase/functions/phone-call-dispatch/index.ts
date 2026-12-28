import { configuredSecretKeys, preferredServiceKey } from "../_shared/http-guards.ts";
import { createPostgrestClient, type PostgrestClient } from "../_shared/postgrest-rpc.ts";
import { StoragePhoneRecordingUploader, TwilioRestClient } from "../_shared/twilio.ts";
import {
	handlePhoneCallDispatch,
	type PendingPhoneCallControl,
	type PhoneCallDispatchStore,
	type QueuedPhoneCallJob,
} from "./phone-call-dispatch.ts";

function required(name: string): string {
	const value = Deno.env.get(name)?.trim();
	if (!value) throw new Error(`${name} is not set`);
	return value;
}

const supabaseUrl = required("SUPABASE_URL");
const twilioAccountSid = required("TWILIO_ACCOUNT_SID");
const twilioAuthToken = required("TWILIO_AUTH_TOKEN");
const twilioFromNumber = required("TWILIO_FROM_NUMBER");
const bridgeWsUrl = required("QORPERA_PHONE_BRIDGE_WS_URL");
const webhookBaseUrl =
	Deno.env.get("QORPERA_PHONE_WEBHOOK_BASE_URL")?.trim() ||
	`${supabaseUrl.replace(/\/+$/, "")}/functions/v1/phone-call-webhook`;

let cachedClient: { readonly key: string; readonly client: PostgrestClient } | undefined;

function serviceClient(fallbackKey: string): PostgrestClient {
	const key = preferredServiceKey((name) => Deno.env.get(name)) ?? fallbackKey;
	if (!cachedClient || cachedClient.key !== key) {
		cachedClient = {
			key,
			client: createPostgrestClient(supabaseUrl, key, { timeoutMs: 20_000 }),
		};
	}
	return cachedClient.client;
}

const twilio = new TwilioRestClient({
	accountSid: twilioAccountSid,
	authToken: twilioAuthToken,
});

function createStore(secretKey: string): PhoneCallDispatchStore {
	const client = serviceClient(secretKey);
	return {
		async claimQueued(limit, leaseId) {
			const { data, error } = await client.rpc<QueuedPhoneCallJob[]>("qorpera_claim_queued_phone_calls", {
				p_limit: limit,
				p_lease_id: leaseId,
			});
			if (error) throw new Error(error.message);
			return Array.isArray(data) ? data : [];
		},
		async markDialing(callId, leaseId, providerCallSid, streamTokenHash) {
			const { data, error } = await client.rpc<{ updated?: boolean }>("qorpera_phone_call_mark_dialing", {
				p_call_id: callId,
				p_lease_id: leaseId,
				p_provider_call_sid: providerCallSid,
				p_stream_token_hash: streamTokenHash,
			});
			if (error) throw new Error(error.message);
			return data?.updated === true;
		},
		async failDial(callId, leaseId, message, retryable) {
			const { error } = await client.rpc("qorpera_phone_call_fail_dial", {
				p_call_id: callId,
				p_lease_id: leaseId,
				p_message: message,
				p_retryable: retryable,
			});
			if (error) throw new Error(error.message);
		},
		async claimControls(limit) {
			const { data, error } = await client.rpc<PendingPhoneCallControl[]>("qorpera_claim_phone_call_controls", {
				p_limit: limit,
			});
			if (error) throw new Error(error.message);
			return Array.isArray(data) ? data : [];
		},
		async requeueControl(callId, control, targetE164, targetName) {
			const { error } = await client.rpc("qorpera_requeue_phone_call_control", {
				p_call_id: callId,
				p_control: control,
				p_target_e164: targetE164 ?? null,
				p_target_name: targetName ?? null,
			});
			if (error) throw new Error(error.message);
		},
		async updateStatusEnded(callId, endReason) {
			const { error } = await client.rpc("qorpera_phone_call_update_status", {
				p_call_id: callId,
				p_status: "ended",
				p_end_reason: endReason,
			});
			if (error) throw new Error(error.message);
		},
		async updateTransferFailed(callId) {
			const { error } = await client.rpc("qorpera_phone_call_update_transfer", {
				p_call_id: callId,
				p_state: "failed",
			});
			if (error) throw new Error(error.message);
		},
		async updateRecording(callId, status, recordingSid, storagePath, mimeType, peaks) {
			const { error } = await client.rpc("qorpera_phone_call_update_recording", {
				p_call_id: callId,
				p_status: status,
				p_recording_sid: recordingSid ?? null,
				p_storage_path: storagePath ?? null,
				p_mime_type: mimeType ?? null,
				p_peaks: peaks ?? null,
			});
			if (error) throw new Error(error.message);
		},
	};
}

Deno.serve((request) =>
	handlePhoneCallDispatch(request, {
		keys: configuredSecretKeys((name) => Deno.env.get(name)),
		fromNumber: twilioFromNumber,
		bridgeWsUrl,
		webhookBaseUrl,
		store: createStore,
		uploader: (secretKey) =>
			new StoragePhoneRecordingUploader(
				supabaseUrl,
				preferredServiceKey((name) => Deno.env.get(name)) ?? secretKey,
			),
		twilio,
	}),
);
