import { preferredServiceKey } from "../_shared/http-guards.ts";
import { createPostgrestClient } from "../_shared/postgrest-rpc.ts";
import { StoragePhoneRecordingUploader, TwilioRestClient } from "../_shared/twilio.ts";
import {
	handlePhoneCallWebhook,
	type PhoneCallWebhookStore,
	type WebhookPhoneCallRow,
} from "./phone-call-webhook.ts";

function required(name: string): string {
	const value = Deno.env.get(name)?.trim();
	if (!value) throw new Error(`${name} is not set`);
	return value;
}

const supabaseUrl = required("SUPABASE_URL");
const serviceKey = preferredServiceKey((name) => Deno.env.get(name)) ?? required("SUPABASE_SERVICE_ROLE_KEY");
const twilioAccountSid = required("TWILIO_ACCOUNT_SID");
const twilioAuthToken = required("TWILIO_AUTH_TOKEN");
const publicBaseUrl =
	Deno.env.get("QORPERA_PHONE_WEBHOOK_BASE_URL")?.trim() ||
	`${supabaseUrl.replace(/\/+$/, "")}/functions/v1/phone-call-webhook`;

const client = createPostgrestClient(supabaseUrl, serviceKey, { timeoutMs: 20_000 });
const twilio = new TwilioRestClient({ accountSid: twilioAccountSid, authToken: twilioAuthToken });
const uploader = new StoragePhoneRecordingUploader(supabaseUrl, serviceKey);

const store: PhoneCallWebhookStore = {
	async getCall(callId) {
		const { data, error } = await client.rpc<WebhookPhoneCallRow | null>("qorpera_phone_call_bridge_get", {
			p_call_id: callId,
		});
		if (error) throw new Error(error.message);
		return data ?? null;
	},
	async updateStatus(input) {
		const { error } = await client.rpc("qorpera_phone_call_update_status", {
			p_call_id: input.callId,
			p_status: input.status,
			p_outcome: input.outcome ?? null,
			p_end_reason: input.endReason ?? null,
			p_duration_ms: input.durationMs ?? null,
			p_failure_message: input.failureMessage ?? null,
		});
		if (error) throw new Error(error.message);
	},
	async updateTransfer(callId, state, targetName) {
		const { error } = await client.rpc("qorpera_phone_call_update_transfer", {
			p_call_id: callId,
			p_state: state,
			p_target_name: targetName ?? null,
		});
		if (error) throw new Error(error.message);
	},
	async updateRecording(input) {
		const { error } = await client.rpc("qorpera_phone_call_update_recording", {
			p_call_id: input.callId,
			p_status: input.status,
			p_recording_sid: input.recordingSid ?? null,
			p_storage_path: input.storagePath ?? null,
			p_mime_type: input.mimeType ?? null,
			p_peaks: input.peaks ?? null,
		});
		if (error) throw new Error(error.message);
	},
};

Deno.serve((request) =>
	handlePhoneCallWebhook(request, {
		authToken: twilioAuthToken,
		publicBaseUrl,
		store,
		twilio,
		uploader,
	}),
);
