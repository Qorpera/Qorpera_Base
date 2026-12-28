import { describe, expect, it } from "vitest";
import {
	effectivePhoneContextStatus,
	effectivePhoneQuestionState,
	effectivePhoneRecording,
	extractWavWaveformPeaks,
	formatPhoneCardDuration,
	formatPhoneCountdown,
	formatPhoneNumberDisplay,
	formatPhoneTranscriptMarkdown,
	formatPhoneTranscriptPlainText,
	isEmergencyPhoneInput,
	isPhoneCallExpandable,
	isPhoneDestinationAllowed,
	isPhoneNumberAllowedByAllowlist,
	isValidDtmfKeys,
	normalizeDtmfKeys,
	normalizeE164PhoneNumber,
	normalizeWaveformPeaks,
	PHONE_CALL_EVENT_SCHEMA,
	PHONE_CALL_RECORDING_PROCESSING_TIMEOUT_MS,
	PHONE_CALL_TERMS_VERSION,
	parseMemberPhoneSettings,
	parsePhoneAllowlist,
	parsePhoneCallRecord,
	parsePhoneCallReviewMeta,
	parsePhoneCallTranscriptAnchor,
	phoneCallHasConnected,
	phoneCallIsExpired,
} from "../src/index.ts";

function buildPcmWav(samples: readonly number[]): Uint8Array {
	const dataSize = samples.length * 2;
	const bytes = new Uint8Array(44 + dataSize);
	const view = new DataView(bytes.buffer);
	bytes.set([0x52, 0x49, 0x46, 0x46], 0);
	view.setUint32(4, 36 + dataSize, true);
	bytes.set([0x57, 0x41, 0x56, 0x45], 8);
	bytes.set([0x66, 0x6d, 0x74, 0x20], 12);
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true);
	view.setUint16(22, 1, true);
	view.setUint32(24, 8000, true);
	view.setUint32(28, 16000, true);
	view.setUint16(32, 2, true);
	view.setUint16(34, 16, true);
	bytes.set([0x64, 0x61, 0x74, 0x61], 36);
	view.setUint32(40, dataSize, true);
	for (let i = 0; i < samples.length; i++) {
		view.setInt16(44 + i * 2, samples[i] ?? 0, true);
	}
	return bytes;
}

describe("phone-calls contracts", () => {
	it("normalizes and formats E.164 phone numbers across regions", () => {
		expect(normalizeE164PhoneNumber("+1 (415) 555-0199")).toBe("+14155550199");
		expect(normalizeE164PhoneNumber("0045 12 34 56 78")).toBe("+4512345678");
		expect(normalizeE164PhoneNumber("415-555-0199")).toBeNull();
		expect(normalizeE164PhoneNumber("+0123456789")).toBeNull();
		expect(normalizeE164PhoneNumber("+12345")).toBeNull();

		expect(formatPhoneNumberDisplay("+14155550199")).toBe("+1 (415) 555-0199");
		expect(formatPhoneNumberDisplay("+4512345678")).toBe("+45 12 34 56 78");
		expect(formatPhoneNumberDisplay("+447700900123")).toBe("+44 7700 900123");
	});

	it("blocks emergency numbers and enforces configurable country allowlists", () => {
		expect(isEmergencyPhoneInput("911")).toBe(true);
		expect(isEmergencyPhoneInput("112")).toBe(true);
		expect(isEmergencyPhoneInput("+1911")).toBe(true);
		expect(isEmergencyPhoneInput("+45112")).toBe(true);
		expect(isPhoneDestinationAllowed("+1911", ["*"])).toBe(false);
		expect(isPhoneDestinationAllowed("+14155550199", ["*"])).toBe(true);
		expect(isPhoneDestinationAllowed("+4512345678", parsePhoneAllowlist("+1,+45"))).toBe(true);
		expect(isPhoneDestinationAllowed("+447700900123", parsePhoneAllowlist("+1,+45"))).toBe(false);
		expect(isPhoneNumberAllowedByAllowlist("+4512345678", "+1,+45")).toBe(true);
		expect(isPhoneNumberAllowedByAllowlist("+447700900123", "+1,+45")).toBe(false);
		expect(isValidDtmfKeys("123#w*")).toBe(true);
		expect(isValidDtmfKeys("12x")).toBe(false);
		expect(normalizeDtmfKeys(" 12 a# w* ")).toBe("12A#w*");
		expect(normalizeDtmfKeys("12x")).toBeNull();
	});

	it("formats durations, countdowns, and transcript exports", () => {
		expect(formatPhoneCardDuration(0)).toBe("0:00");
		expect(formatPhoneCardDuration(65_000)).toBe("1:05");
		expect(formatPhoneCardDuration(3_661_000)).toBe("1:01:01");
		expect(formatPhoneCountdown(44_100)).toBe("0:45");

		const rows = [
			{ speaker: "Agent", time: "0:02", text: "Hello, checking order #42." },
			{ note: "Agent pressed 2" },
			{ speaker: "Acme Support", time: "0:09", text: "It ships *today*." },
		];
		expect(formatPhoneTranscriptPlainText("Phone call with Acme Support", rows)).toContain(
			"[0:02] Agent: Hello, checking order #42.\nAgent pressed 2\n[0:09] Acme Support: It ships *today*.",
		);
		expect(formatPhoneTranscriptMarkdown("Phone call with Acme Support", rows)).toContain(
			"**Acme Support** · 0:09  \nIt ships \\*today\\*.",
		);
	});

	it("computes effective recording, expiry, connection, and question timeout states", () => {
		const now = 1_700_000_000_000;
		expect(phoneCallHasConnected({ status: "ended", outcome: "no_answer" })).toBe(false);
		expect(phoneCallHasConnected({ status: "ended", outcome: "no_answer", endReason: "user_hangup" })).toBe(true);
		expect(phoneCallHasConnected({ status: "in_progress", connectedAtMs: now - 5_000 })).toBe(true);

		expect(
			effectivePhoneRecording(
				{
					status: "ended",
					outcome: "answered",
					recording: {
						status: "processing",
						sinceMs: now - PHONE_CALL_RECORDING_PROCESSING_TIMEOUT_MS - 1,
						expiresAtMs: now + 10_000,
					},
				},
				now,
			)?.status,
		).toBe("failed");

		expect(phoneCallIsExpired({ status: "ended", recording: { status: "ready", expiresAtMs: now - 1 } }, now)).toBe(
			true,
		);

		expect(effectivePhoneQuestionState({ state: "open", deadlineAtMs: now - 1 }, false, now)).toBe("timed_out");
		expect(effectivePhoneQuestionState({ state: "open", deadlineAtMs: now + 5_000 }, true, now)).toBe("ended");
		expect(effectivePhoneQuestionState({ state: "open", deadlineAtMs: now + 5_000 }, false, now)).toBe("open");
		expect(effectivePhoneContextStatus({ status: "pending", deadlineAtMs: now - 1 }, false, now)).toBe("expired");
		expect(effectivePhoneContextStatus({ status: "pending", deadlineAtMs: now + 5_000 }, true, now)).toBe("expired");
		expect(effectivePhoneContextStatus({ status: "pending", deadlineAtMs: now + 5_000 }, false, now)).toBe("pending");
		expect(
			isPhoneCallExpandable({
				status: "ended",
				outcome: "no_answer",
				transcript: [],
				questions: [],
				contextRequests: [],
			}),
		).toBe(false);
		expect(
			isPhoneCallExpandable({
				status: "ended",
				outcome: "answered",
				transcript: [],
				questions: [],
				contextRequests: [],
			}),
		).toBe(true);
	});

	it("extracts waveform peaks from PCM WAV bytes and provides deterministic fallbacks", () => {
		const wav = buildPcmWav([0, 4000, 16000, -32000, 8000, 0, 1000, 24000]);
		const peaks = extractWavWaveformPeaks(wav, 4);
		expect(peaks).toHaveLength(4);
		expect(peaks[1]).toBe(1);
		expect(normalizeWaveformPeaks("0f5d6a1e-7c1b-4a6e-9f10-2b3c4d5e6f70", undefined, 16)).toHaveLength(16);
	});

	it("parses phone call anchors, review metadata, member settings, and hydrated records", () => {
		const callId = "0f5d6a1e-7c1b-4a6e-9f10-2b3c4d5e6f70";
		const companyId = "1f5d6a1e-7c1b-4a6e-9f10-2b3c4d5e6f71";
		const sessionId = "2f5d6a1e-7c1b-4a6e-9f10-2b3c4d5e6f72";
		const questionId = "3f5d6a1e-7c1b-4a6e-9f10-2b3c4d5e6f73";
		const contextId = "4f5d6a1e-7c1b-4a6e-9f10-2b3c4d5e6f74";

		expect(
			parsePhoneCallTranscriptAnchor({
				schema: PHONE_CALL_EVENT_SCHEMA,
				callId,
				toE164: "+14155550199",
				toDisplay: "+1 (415) 555-0199",
				calleeName: "Acme Bakery",
				calleeKind: "business",
				purpose: "Confirm delivery time",
				agentName: "Co-Founder",
			}),
		).toEqual({
			schema: PHONE_CALL_EVENT_SCHEMA,
			callId,
			toE164: "+14155550199",
			toDisplay: "+1 (415) 555-0199",
			calleeName: "Acme Bakery",
			calleeKind: "business",
			purpose: "Confirm delivery time",
			agentName: "Co-Founder",
		});

		expect(parsePhoneCallReviewMeta({ kind: "phone_call_terms" })?.kind).toBe("phone_call_terms");
		expect(
			parsePhoneCallReviewMeta({
				kind: "phone_call",
				destination: "Acme Bakery · +1 (415) 555-0199",
				toE164: "+14155550199",
				calleeName: "Acme Bakery",
				calleeKind: "business",
				purpose: "Confirm delivery time",
			})?.kind,
		).toBe("phone_call");

		expect(
			parseMemberPhoneSettings({
				phoneNumber: "+45 12 34 56 78",
				termsAcceptedAt: "2026-12-01T00:00:00Z",
				termsVersion: PHONE_CALL_TERMS_VERSION,
			}),
		).toEqual({
			phoneNumber: "+4512345678",
			termsAcceptedAt: "2026-12-01T00:00:00Z",
			termsVersion: PHONE_CALL_TERMS_VERSION,
			termsCurrent: true,
		});

		const parsed = parsePhoneCallRecord({
			callId,
			companyId,
			sessionId,
			agentName: "Co-Founder",
			voiceProvider: "xai",
			calleeKind: "business",
			name: "Acme Bakery",
			toE164: "+14155550199",
			toDisplay: "+1 (415) 555-0199",
			purpose: "Confirm delivery time",
			status: "in_progress",
			startedAtMs: 1_700_000_000_000,
			connectedAtMs: 1_700_000_003_000,
			liveTranscript: "live",
			transferAvailable: true,
			transferToDisplay: "+45 12 34 56 78",
			transcript: [
				{ kind: "speech", seq: 1, speaker: "callee", text: "Hello, Acme Bakery.", atMs: 1_700_000_003_500 },
				{ kind: "action", seq: 2, action: "pressed", keys: "2", atMs: 1_700_000_005_000 },
			],
			questions: [
				{
					id: questionId,
					callId,
					askedBy: "Acme Bakery",
					prompt: "What is the order number?",
					createdAtMs: 1_700_000_006_000,
					deadlineAtMs: 1_700_000_051_000,
					state: "open",
				},
			],
			contextRequests: [
				{
					id: contextId,
					callId,
					destination: "Acme Bakery",
					context: "Order #4281 for Jonas",
					status: "pending",
					createdAtMs: 1_700_000_007_000,
					deadlineAtMs: 1_700_000_067_000,
				},
			],
		});
		expect(parsed?.transcript).toHaveLength(2);
		expect(parsed?.questions).toHaveLength(1);
		expect(parsed?.contextRequests).toHaveLength(1);
	});
});
