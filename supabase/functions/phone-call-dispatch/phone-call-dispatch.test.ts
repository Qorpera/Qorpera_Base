import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TwilioApiError, type TwilioClient } from "../_shared/twilio.ts";
import {
	handlePhoneCallDispatch,
	type PendingPhoneCallControl,
	type PhoneCallDispatchStore,
	type QueuedPhoneCallJob,
} from "./phone-call-dispatch.ts";

const SECRET = "sb_secret_0123456789abcdefghij";
const CALL_ID = "14320000-0000-4000-8000-000000000401";
const COMPANY_ID = "14320000-0000-4000-8000-000000000101";
const SESSION_ID = "14320000-0000-4000-8000-000000000301";
const LEASE_ID = "14320000-0000-4000-8000-000000000501";

function buildMinimalWav(): Uint8Array {
	const buf = new ArrayBuffer(44 + 64);
	const view = new DataView(buf);
	const bytes = new Uint8Array(buf);
	bytes.set([0x52, 0x49, 0x46, 0x46], 0);
	view.setUint32(4, 36 + 64, true);
	bytes.set([0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20], 8);
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true);
	view.setUint16(22, 1, true);
	view.setUint32(24, 8000, true);
	view.setUint32(28, 16000, true);
	view.setUint16(32, 2, true);
	view.setUint16(34, 16, true);
	bytes.set([0x64, 0x61, 0x74, 0x61], 36);
	view.setUint32(40, 64, true);
	for (let i = 0; i < 32; i++) view.setInt16(44 + i * 2, i * 500, true);
	return bytes;
}

describe("handlePhoneCallDispatch", () => {
	it("rejects unauthorized requests and wrong methods", async () => {
		const emptyStore: PhoneCallDispatchStore = {
			claimQueued: async () => [],
			markDialing: async () => true,
			failDial: async () => undefined,
			claimControls: async () => [],
			updateStatusEnded: async () => undefined,
			updateTransferFailed: async () => undefined,
			updateRecording: async () => undefined,
		};
		const noopTwilio: TwilioClient = {
			createCall: async () => ({ sid: "CA0" }),
			hangUpCall: async () => undefined,
			updateCallTwiml: async () => undefined,
			downloadRecordingWav: async () => buildMinimalWav(),
		};
		const resGet = await handlePhoneCallDispatch(new Request("https://api.example.test/dispatch", { method: "GET" }), {
			keys: [SECRET],
			fromNumber: "+15550001111",
			bridgeWsUrl: "wss://bridge.example.test/media-stream",
			webhookBaseUrl: "https://api.example.test/functions/v1/phone-call-webhook",
			store: () => emptyStore,
			uploader: () => ({ upload: async () => undefined }),
			twilio: noopTwilio,
		});
		assert.equal(resGet.status, 405);

		const resUnauth = await handlePhoneCallDispatch(
			new Request("https://api.example.test/dispatch", { method: "POST", headers: { apikey: "wrong" } }),
			{
				keys: [SECRET],
				fromNumber: "+15550001111",
				bridgeWsUrl: "wss://bridge.example.test/media-stream",
				webhookBaseUrl: "https://api.example.test/functions/v1/phone-call-webhook",
				store: () => emptyStore,
				uploader: () => ({ upload: async () => undefined }),
				twilio: noopTwilio,
			},
		);
		assert.equal(resUnauth.status, 401);
	});

	it("dials queued calls and executes hang_up, transfer, and retry_recording controls", async () => {
		const dialedCalls: Array<{ callId: string; sid: string; tokenHash: string }> = [];
		const failedCalls: Array<{ callId: string; retryable: boolean }> = [];
		const uploads: Array<{ path: string; contentType: string }> = [];
		const twimlUpdates: Array<{ sid: string; twiml: string }> = [];
		const hangUps: string[] = [];
		const recordingUpdates: Array<{ callId: string; status: string; peaksLen: number }> = [];

		const jobs: QueuedPhoneCallJob[] = [
			{
				callId: CALL_ID,
				companyId: COMPANY_ID,
				sessionId: SESSION_ID,
				leaseId: LEASE_ID,
				attemptCount: 1,
				toE164: "+14155550199",
				toDisplay: "+1 (415) 555-0199",
				calleeName: "Acme Bakery",
				calleeKind: "business",
				agentName: "Co-Founder",
				purpose: "Confirm order",
				instructions: "Confirm order 42",
				voiceProvider: "xai",
			},
			{
				callId: "14320000-0000-4000-8000-000000000402",
				companyId: COMPANY_ID,
				sessionId: SESSION_ID,
				leaseId: LEASE_ID,
				attemptCount: 1,
				toE164: "+4512345678",
				toDisplay: "+45 12 34 56 78",
				calleeKind: "person",
				agentName: "Co-Founder",
				purpose: "Retry test",
				instructions: "Test failure",
				voiceProvider: "openai",
			},
		];

		const controls: PendingPhoneCallControl[] = [
			{ callId: CALL_ID, companyId: COMPANY_ID, providerCallSid: "CA1", control: "hang_up" },
			{
				callId: CALL_ID,
				companyId: COMPANY_ID,
				providerCallSid: "CA2",
				control: "transfer",
				targetE164: "+4599887766",
				targetName: "Ann",
			},
			{
				callId: CALL_ID,
				companyId: COMPANY_ID,
				recordingSid: "RE123",
				control: "retry_recording",
			},
		];

		const store: PhoneCallDispatchStore = {
			claimQueued: async () => jobs,
			markDialing: async (callId, _leaseId, sid, tokenHash) => {
				dialedCalls.push({ callId, sid, tokenHash });
				return true;
			},
			failDial: async (callId, _leaseId, _msg, retryable) => {
				failedCalls.push({ callId, retryable });
			},
			claimControls: async () => controls,
			updateStatusEnded: async () => undefined,
			updateTransferFailed: async () => undefined,
			updateRecording: async (callId, status, _sid, _path, _mime, peaks) => {
				recordingUpdates.push({ callId, status, peaksLen: peaks?.length ?? 0 });
			},
		};

		const twilio: TwilioClient = {
			createCall: async (input) => {
				if (input.toE164 === "+4512345678") throw new TwilioApiError("Rate limit", 429, true);
				assert.match(input.twiml, /<Stream url="wss:\/\/bridge\.example\.test\/media-stream">/);
				return { sid: "CA_CREATED_1" };
			},
			hangUpCall: async (sid) => {
				hangUps.push(sid);
			},
			updateCallTwiml: async (sid, twiml) => {
				twimlUpdates.push({ sid, twiml });
			},
			downloadRecordingWav: async () => buildMinimalWav(),
		};

		const res = await handlePhoneCallDispatch(
			new Request("https://api.example.test/dispatch", {
				method: "POST",
				headers: { authorization: `Bearer ${SECRET}` },
			}),
			{
				keys: [SECRET],
				fromNumber: "+15550001111",
				bridgeWsUrl: "wss://bridge.example.test/media-stream",
				webhookBaseUrl: "https://api.example.test/functions/v1/phone-call-webhook",
				store: () => store,
				uploader: () => ({
					upload: async (path, _bytes, contentType) => {
						uploads.push({ path, contentType });
					},
				}),
				twilio,
			},
		);

		assert.equal(res.status, 200);
		const body = (await res.json()) as Record<string, unknown>;
		assert.equal(body.dialed, 1);
		assert.equal(body.dialFailed, 1);
		assert.equal(body.controlsHandled, 3);
		assert.equal(dialedCalls.length, 1);
		assert.equal(dialedCalls[0]?.tokenHash.length, 64);
		assert.equal(failedCalls[0]?.retryable, true);
		assert.deepEqual(hangUps, ["CA1"]);
		assert.equal(twimlUpdates.length, 1);
		assert.match(twimlUpdates[0]?.twiml ?? "", /<Number>\+4599887766<\/Number>/);
		assert.equal(uploads[0]?.path, `${COMPANY_ID}/${CALL_ID}.wav`);
		assert.equal(recordingUpdates[0]?.status, "ready");
		assert.equal(recordingUpdates[0]?.peaksLen, 123);
	});
});
