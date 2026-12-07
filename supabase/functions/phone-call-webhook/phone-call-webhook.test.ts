import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computeTwilioSignature } from "../_shared/twilio.ts";
import {
	handlePhoneCallWebhook,
	type PhoneCallWebhookStore,
	type WebhookPhoneCallRow,
} from "./phone-call-webhook.ts";

const AUTH_TOKEN = "twilio_test_auth_token_123456";
const PUBLIC_BASE = "https://api.qorpera.com/functions/v1/phone-call-webhook";
const CALL_ID = "14320000-0000-4000-8000-000000000401";
const COMPANY_ID = "14320000-0000-4000-8000-000000000101";

function signedFormRequest(
	route: string,
	params: Record<string, string>,
	sigOverride?: string,
	extraQuery = "",
): Request {
	const query = `?callId=${CALL_ID}${extraQuery}`;
	const fullUrl = `${PUBLIC_BASE}/${route}${query}`;
	const signature = sigOverride ?? computeTwilioSignature(AUTH_TOKEN, fullUrl, params);
	return new Request(`https://internal.local/phone-call-webhook/${route}${query}`, {
		method: "POST",
		headers: {
			"content-type": "application/x-www-form-urlencoded",
			"x-twilio-signature": signature,
		},
		body: new URLSearchParams(params).toString(),
	});
}

function buildMinimalWav(): Uint8Array {
	const buf = new ArrayBuffer(44 + 32);
	const view = new DataView(buf);
	const bytes = new Uint8Array(buf);
	bytes.set([0x52, 0x49, 0x46, 0x46], 0);
	view.setUint32(4, 36 + 32, true);
	bytes.set([0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20], 8);
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true);
	view.setUint16(22, 1, true);
	view.setUint32(24, 8000, true);
	view.setUint32(28, 16000, true);
	view.setUint16(32, 2, true);
	view.setUint16(34, 16, true);
	bytes.set([0x64, 0x61, 0x74, 0x61], 36);
	view.setUint32(40, 32, true);
	for (let i = 0; i < 16; i++) view.setInt16(44 + i * 2, i * 1000, true);
	return bytes;
}

describe("handlePhoneCallWebhook", () => {
	const baseCall: WebhookPhoneCallRow = {
		callId: CALL_ID,
		companyId: COMPANY_ID,
		sessionId: "14320000-0000-4000-8000-000000000301",
		providerCallSid: "CA12345",
		status: "in_progress",
		transferTargetName: "Ann",
	};

	it("rejects requests with an invalid Twilio signature or mismatched CallSid", async () => {
		const store: PhoneCallWebhookStore = {
			getCall: async () => baseCall,
			updateStatus: async () => undefined,
			updateTransfer: async () => undefined,
			updateRecording: async () => undefined,
		};
		const badSig = await handlePhoneCallWebhook(
			signedFormRequest("status", { CallSid: "CA12345", CallStatus: "completed" }, "invalid-sig"),
			{
				authToken: AUTH_TOKEN,
				publicBaseUrl: PUBLIC_BASE,
				store,
				twilio: { downloadRecordingWav: async () => buildMinimalWav() },
				uploader: { upload: async () => undefined },
			},
		);
		assert.equal(badSig.status, 403);

		const badSid = await handlePhoneCallWebhook(
			signedFormRequest("status", { CallSid: "CA99999", CallStatus: "completed" }),
			{
				authToken: AUTH_TOKEN,
				publicBaseUrl: PUBLIC_BASE,
				store,
				twilio: { downloadRecordingWav: async () => buildMinimalWav() },
				uploader: { upload: async () => undefined },
			},
		);
		assert.equal(badSid.status, 403);

		const badUuid = await handlePhoneCallWebhook(
			new Request("https://internal.local/phone-call-webhook/status?callId=not-a-uuid", {
				method: "POST",
				body: "",
			}),
			{
				authToken: AUTH_TOKEN,
				publicBaseUrl: PUBLIC_BASE,
				store,
				twilio: { downloadRecordingWav: async () => buildMinimalWav() },
				uploader: { upload: async () => undefined },
			},
		);
		assert.equal(badUuid.status, 400);
	});

	it("handles status, transfer-status, and recording callbacks end to end", async () => {
		const statuses: Array<Record<string, unknown>> = [];
		const transfers: Array<{ state: string; name?: string }> = [];
		const recordings: Array<Record<string, unknown>> = [];
		const uploadedPaths: string[] = [];

		const store: PhoneCallWebhookStore = {
			getCall: async () => baseCall,
			updateStatus: async (input) => {
				statuses.push(input as unknown as Record<string, unknown>);
			},
			updateTransfer: async (_callId, state, name) => {
				transfers.push({ state, name });
			},
			updateRecording: async (input) => {
				recordings.push(input as unknown as Record<string, unknown>);
			},
		};
		const deps = {
			authToken: AUTH_TOKEN,
			publicBaseUrl: PUBLIC_BASE,
			store,
			twilio: { downloadRecordingWav: async () => buildMinimalWav() },
			uploader: {
				upload: async (path: string) => {
					uploadedPaths.push(path);
				},
			},
		};

		const statusRes = await handlePhoneCallWebhook(
			signedFormRequest("status", { CallSid: "CA12345", CallStatus: "completed", CallDuration: "47" }),
			deps,
		);
		assert.equal(statusRes.status, 200);
		assert.equal(statuses[0]?.status, "ended");
		assert.equal(statuses[0]?.outcome, "answered");
		assert.equal(statuses[0]?.durationMs, 47000);

		const answeredLegRes = await handlePhoneCallWebhook(
			signedFormRequest(
				"transfer-status",
				{ CallSid: "CA_CHILD_LEG", ParentCallSid: "CA12345", CallStatus: "in-progress" },
				undefined,
				"&event=answered",
			),
			deps,
		);
		assert.equal(answeredLegRes.status, 200);
		assert.equal(transfers.length, 1);
		assert.equal(transfers[0]?.state, "answered");
		assert.equal(statuses.length, 1);

		const transferRes = await handlePhoneCallWebhook(
			signedFormRequest("transfer-status", { CallSid: "CA12345", DialCallStatus: "completed" }),
			deps,
		);
		assert.equal(transferRes.status, 200);
		assert.match(await transferRes.text(), /<Hangup\/>/);
		assert.equal(transfers[1]?.state, "answered");
		assert.equal(statuses[1]?.endReason, "handed_off");

		const recRes = await handlePhoneCallWebhook(
			signedFormRequest("recording", {
				CallSid: "CA12345",
				RecordingSid: "RE789",
				RecordingStatus: "completed",
			}),
			deps,
		);
		assert.equal(recRes.status, 200);
		assert.equal(uploadedPaths[0], `${COMPANY_ID}/${CALL_ID}.wav`);
		assert.equal(recordings[0]?.status, "ready");
		assert.equal((recordings[0]?.peaks as number[]).length, 123);
	});
});
