import { isRecord, normalizeUuid } from "./wire-values.ts";

export const PHONE_CALL_EVENT_SCHEMA = "qorpera.phone-call/v1";
export const PHONE_CALL_TERMS_VERSION = "2026-12-01";
export const PHONE_CALL_TERMS_URL = "https://qorpera.com/terms";
export const PHONE_CALL_POLICY_URL = "https://qorpera.com/acceptable-use";
export const PHONE_CALL_CONTEXT_MAX_CHARS = 500;
export const PHONE_CALL_RECORDING_PEAK_COUNT = 123;
export const PHONE_CALL_RECORDING_PROCESSING_TIMEOUT_MS = 720_000;
export const PHONE_CALL_DEFAULT_QUESTION_TIMEOUT_SECONDS = 45;
export const PHONE_CALL_DEFAULT_CONTEXT_TIMEOUT_SECONDS = 60;
export const PHONE_CALL_RETENTION_DAYS = 30;

export const PHONE_CALL_STATUSES = ["queued", "dialing", "in_progress", "ended"] as const;
export type PhoneCallStatus = (typeof PHONE_CALL_STATUSES)[number];

export const PHONE_CALL_OUTCOMES = ["answered", "no_answer", "failed"] as const;
export type PhoneCallOutcome = (typeof PHONE_CALL_OUTCOMES)[number];

export const PHONE_CALL_END_REASONS = [
	"completed",
	"callee_hangup",
	"agent_hangup",
	"user_hangup",
	"handed_off",
	"timeout",
	"failed",
] as const;
export type PhoneCallEndReason = (typeof PHONE_CALL_END_REASONS)[number];

export const PHONE_CALL_CALLEE_KINDS = ["business", "person"] as const;
export type PhoneCallCalleeKind = (typeof PHONE_CALL_CALLEE_KINDS)[number];

export const PHONE_CALL_TRANSFER_STATES = ["ringing", "answered", "failed"] as const;
export type PhoneCallTransferState = (typeof PHONE_CALL_TRANSFER_STATES)[number];

export const PHONE_CALL_RECORDING_STATUSES = ["processing", "ready", "unavailable", "failed"] as const;
export type PhoneCallRecordingStatus = (typeof PHONE_CALL_RECORDING_STATUSES)[number];

export const PHONE_CALL_VOICE_PROVIDERS = ["xai", "openai"] as const;
export type PhoneCallVoiceProvider = (typeof PHONE_CALL_VOICE_PROVIDERS)[number];

export const PHONE_CALL_CONTROLS = ["hang_up", "transfer", "retry_recording"] as const;
export type PhoneCallControlAction = (typeof PHONE_CALL_CONTROLS)[number];

export const PHONE_CALL_QUESTION_STATES = ["open", "sent", "skipped", "timed_out", "ended"] as const;
export type PhoneCallQuestionState = (typeof PHONE_CALL_QUESTION_STATES)[number];

export const PHONE_CALL_CONTEXT_STATUSES = ["pending", "approved", "denied", "expired"] as const;
export type PhoneCallContextStatus = (typeof PHONE_CALL_CONTEXT_STATUSES)[number];

export const PHONE_CALL_LIVE_TRANSCRIPT_STATES = ["live", "dropped"] as const;
export type PhoneCallLiveTranscriptState = (typeof PHONE_CALL_LIVE_TRANSCRIPT_STATES)[number];

export const XAI_PHONE_VOICES = ["ara", "rex", "sal", "eve", "leo"] as const;
export const OPENAI_PHONE_VOICES = ["alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse"] as const;

export type PhoneCallTranscriptEntry =
	| {
			readonly kind: "speech";
			readonly seq: number;
			readonly speaker: "agent" | "callee";
			readonly text: string;
			readonly atMs?: number;
	  }
	| {
			readonly kind: "action";
			readonly seq: number;
			readonly action: "pressed";
			readonly keys: string;
			readonly atMs?: number;
	  }
	| {
			readonly kind: "action";
			readonly seq: number;
			readonly action: "shared";
			readonly text?: string;
			readonly atMs?: number;
	  }
	| {
			readonly kind: "action";
			readonly seq: number;
			readonly action: "asked";
			readonly questionId?: string;
			readonly atMs?: number;
	  }
	| {
			readonly kind: "action";
			readonly seq: number;
			readonly action: "replied";
			readonly questionId?: string;
			readonly result: "answered" | "skipped" | "timed_out" | "ended";
			readonly atMs?: number;
	  }
	| {
			readonly kind: "action";
			readonly seq: number;
			readonly action: "transfer";
			readonly result: "handed_off" | "failed";
			readonly targetName?: string;
			readonly atMs?: number;
	  };

export interface PhoneCallQuestion {
	readonly id: string;
	readonly callId: string;
	readonly askedBy: string;
	readonly prompt: string;
	readonly placeholder?: string;
	readonly prefill?: string;
	readonly createdAtMs: number;
	readonly deadlineAtMs: number;
	readonly state: PhoneCallQuestionState;
	readonly answer?: string;
}

export interface PhoneCallContextRequest {
	readonly id: string;
	readonly callId: string;
	readonly destination: string;
	readonly context: string;
	readonly approvedContext?: string;
	readonly status: PhoneCallContextStatus;
	readonly createdAtMs: number;
	readonly deadlineAtMs: number;
}

export interface PhoneCallRecording {
	readonly status: PhoneCallRecordingStatus;
	readonly storagePath?: string;
	readonly mimeType?: string;
	readonly peaks?: readonly number[];
	readonly sinceMs?: number;
	readonly expiresAtMs?: number;
}

export interface PhoneCallTransfer {
	readonly state: PhoneCallTransferState;
	readonly targetNumber?: string;
	readonly targetName?: string;
}

export interface PhoneCallRecord {
	readonly callId: string;
	readonly companyId: string;
	readonly sessionId: string;
	readonly staffAgentId?: string;
	readonly agentName: string;
	readonly conversationId?: string;
	readonly voiceProvider: PhoneCallVoiceProvider;
	readonly calleeKind: PhoneCallCalleeKind;
	readonly name?: string;
	readonly toE164: string;
	readonly toDisplay: string;
	readonly purpose: string;
	readonly status: PhoneCallStatus;
	readonly ending?: boolean;
	readonly outcome?: PhoneCallOutcome;
	readonly endReason?: PhoneCallEndReason;
	readonly startedAtMs: number;
	readonly connectedAtMs?: number;
	readonly endedAtMs?: number;
	readonly durationMs?: number;
	readonly liveTranscript: PhoneCallLiveTranscriptState;
	readonly transferAvailable: boolean;
	readonly transferToDisplay?: string;
	readonly transferTargetName?: string;
	readonly transfer?: PhoneCallTransfer;
	readonly recording?: PhoneCallRecording;
	readonly summary?: string;
	readonly failureMessage?: string;
	readonly transcript: readonly PhoneCallTranscriptEntry[];
	readonly questions: readonly PhoneCallQuestion[];
	readonly contextRequests: readonly PhoneCallContextRequest[];
}

export interface MemberPhoneSettings {
	readonly phoneNumber: string | null;
	readonly termsAcceptedAt: string | null;
	readonly termsVersion: string | null;
	readonly termsCurrent: boolean;
}

export type PhoneCallReviewMeta =
	| {
			readonly kind: "phone_call_terms";
			readonly termsUrl: string;
			readonly policyUrl: string;
			readonly termsVersion: string;
	  }
	| {
			readonly kind: "phone_call";
			readonly destination: string;
			readonly toE164: string;
			readonly calleeName?: string;
			readonly calleeKind: PhoneCallCalleeKind;
			readonly purpose: string;
			readonly ringIfNeeded?: boolean;
	  };

export interface PhoneCallTranscriptAnchor {
	readonly schema: typeof PHONE_CALL_EVENT_SCHEMA;
	readonly callId: string;
	readonly toE164: string;
	readonly toDisplay: string;
	readonly calleeName?: string;
	readonly calleeKind: PhoneCallCalleeKind;
	readonly purpose: string;
	readonly agentName: string;
}

const E164_PATTERN = /^\+[1-9]\d{6,14}$/;
const DTMF_PATTERN = /^[0-9A-D*#wW]{1,32}$/;
const EMERGENCY_SHORT_CODES = new Set([
	"112",
	"911",
	"999",
	"000",
	"110",
	"111",
	"118",
	"119",
	"114",
	"113",
	"117",
	"190",
	"191",
	"192",
	"193",
	"100",
	"101",
	"102",
	"103",
	"108",
	"15",
	"17",
	"18",
]);
const NANP_EMERGENCY_PATTERN = /^\+1(?:911|211|311|411|511|611|711|811|988)$/;
const EU_EMERGENCY_PATTERN = /^\+(?:3[0-9]|4[0-9])(?:112|999|110|114|118)$/;

export function isEmergencyPhoneInput(raw: string): boolean {
	if (typeof raw !== "string") return false;
	const digitsOnly = raw.replace(/\D/g, "");
	if (EMERGENCY_SHORT_CODES.has(digitsOnly)) return true;
	const trimmed = raw.trim();
	const withPlus = trimmed.startsWith("00") ? `+${trimmed.slice(2)}` : trimmed;
	const cleaned = withPlus.startsWith("+") ? `+${withPlus.slice(1).replace(/[\s().-]/g, "")}` : `+${digitsOnly}`;
	return NANP_EMERGENCY_PATTERN.test(cleaned) || EU_EMERGENCY_PATTERN.test(cleaned);
}

export function normalizeE164PhoneNumber(raw: string): string | null {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (!trimmed || trimmed.length > 40) return null;
	const withPlus = trimmed.startsWith("00") ? `+${trimmed.slice(2)}` : trimmed;
	if (!withPlus.startsWith("+")) return null;
	const cleaned = `+${withPlus.slice(1).replace(/[\s().-]/g, "")}`;
	if (!E164_PATTERN.test(cleaned)) return null;
	return cleaned;
}

export function formatPhoneNumberDisplay(e164: string): string {
	const normalized = normalizeE164PhoneNumber(e164);
	if (!normalized) return e164.trim();
	const nanp = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(normalized);
	if (nanp) return `+1 (${nanp[1]}) ${nanp[2]}-${nanp[3]}`;
	const dk = /^\+45(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(normalized);
	if (dk) return `+45 ${dk[1]} ${dk[2]} ${dk[3]} ${dk[4]}`;
	const ukMobile = /^\+44(7\d{3})(\d{6})$/.exec(normalized);
	if (ukMobile) return `+44 ${ukMobile[1]} ${ukMobile[2]}`;
	const de = /^\+49(\d{3,4})(\d{3,4})(\d{3,4})$/.exec(normalized);
	if (de) return `+49 ${de[1]} ${de[2]} ${de[3]}`;
	const digits = normalized.slice(1);
	if (digits.length <= 8) return normalized;
	const ccLen = digits.startsWith("1") || digits.startsWith("7") ? 1 : 2;
	const cc = digits.slice(0, ccLen);
	const rest = digits.slice(ccLen);
	const groups = rest.match(/.{1,3}/g) ?? [rest];
	return `+${cc} ${groups.join(" ")}`;
}

export function parsePhoneAllowlist(raw: string | undefined): readonly string[] {
	if (!raw || !raw.trim()) return ["*"];
	const items = raw
		.split(/[,\s]+/)
		.map((part) => part.trim())
		.filter(Boolean);
	return items.length === 0 ? ["*"] : items;
}

export function isPhoneDestinationAllowed(e164: string, allowlist: readonly string[] = ["*"]): boolean {
	const normalized = normalizeE164PhoneNumber(e164);
	if (!normalized) return false;
	if (isEmergencyPhoneInput(normalized)) return false;
	if (allowlist.length === 0 || allowlist.includes("*")) return true;
	return allowlist.some((prefix) => {
		const cleaned = prefix.startsWith("+") ? prefix : `+${prefix}`;
		return normalized.startsWith(cleaned);
	});
}

export function isPhoneNumberAllowedByAllowlist(e164: string, rawAllowlist?: string): boolean {
	return isPhoneDestinationAllowed(e164, parsePhoneAllowlist(rawAllowlist));
}

export function normalizeDtmfKeys(raw: string): string | null {
	if (typeof raw !== "string") return null;
	const cleaned = raw.replace(/\s+/g, "").replace(/[a-d]/g, (ch) => ch.toUpperCase());
	return DTMF_PATTERN.test(cleaned) ? cleaned : null;
}

export function isValidDtmfKeys(keys: string): boolean {
	return typeof keys === "string" && DTMF_PATTERN.test(keys);
}

export function formatPhoneCardDuration(ms: number): string {
	const totalSeconds = Math.max(0, Math.floor(ms / 1000));
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;
	if (hours > 0) {
		return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
	}
	return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function formatPhoneCountdown(ms: number): string {
	const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function phoneCallHasConnected(
	call: Pick<PhoneCallRecord, "status" | "outcome" | "endReason" | "connectedAtMs">,
): boolean {
	if (call.status === "ended") {
		return call.endReason === "user_hangup" || (call.outcome !== "no_answer" && call.outcome !== "failed");
	}
	return call.status === "in_progress" && call.connectedAtMs !== undefined;
}

export function isPhoneCallExpandable(
	call: Pick<
		PhoneCallRecord,
		| "status"
		| "outcome"
		| "endReason"
		| "connectedAtMs"
		| "transcript"
		| "questions"
		| "contextRequests"
		| "recording"
	>,
): boolean {
	if (call.status !== "ended") return true;
	if (phoneCallHasConnected(call)) return true;
	return (
		call.transcript.length > 0 ||
		call.questions.length > 0 ||
		call.contextRequests.length > 0 ||
		Boolean(call.recording)
	);
}

export function phoneCallIsExpired(call: Pick<PhoneCallRecord, "status" | "recording">, nowMs = Date.now()): boolean {
	const expiresAtMs = call.recording?.expiresAtMs;
	return call.status === "ended" && expiresAtMs !== undefined && nowMs >= expiresAtMs;
}

export function effectivePhoneRecording(
	call: Pick<PhoneCallRecord, "status" | "outcome" | "endReason" | "connectedAtMs" | "recording">,
	nowMs = Date.now(),
): PhoneCallRecording | undefined {
	if (!phoneCallHasConnected(call) || phoneCallIsExpired(call, nowMs)) return undefined;
	const recording = call.recording;
	if (!recording) return undefined;
	if (
		recording.status === "processing" &&
		recording.sinceMs !== undefined &&
		nowMs >= recording.sinceMs + PHONE_CALL_RECORDING_PROCESSING_TIMEOUT_MS
	) {
		return {
			status: "failed",
			...(recording.expiresAtMs !== undefined ? { expiresAtMs: recording.expiresAtMs } : {}),
		};
	}
	return recording;
}

export function effectivePhoneQuestionState(
	question: Pick<PhoneCallQuestion, "state" | "deadlineAtMs">,
	callEnded: boolean,
	nowMs = Date.now(),
): PhoneCallQuestionState {
	if (question.state !== "open") return question.state;
	if (callEnded) return "ended";
	if (nowMs >= question.deadlineAtMs) return "timed_out";
	return "open";
}

export function effectivePhoneContextStatus(
	request: Pick<PhoneCallContextRequest, "status" | "deadlineAtMs">,
	callEnded: boolean,
	nowMs = Date.now(),
): PhoneCallContextStatus {
	if (request.status !== "pending") return request.status;
	if (callEnded || nowMs >= request.deadlineAtMs) return "expired";
	return "pending";
}

export function normalizeWaveformPeaks(
	callId: string,
	peaks: readonly number[] | undefined,
	count = PHONE_CALL_RECORDING_PEAK_COUNT,
): number[] {
	if (count <= 0) return [];
	if (peaks && peaks.length > 0) {
		const out: number[] = [];
		for (let index = 0; index < count; index++) {
			const start = Math.floor((index * peaks.length) / count);
			const end = Math.max(start + 1, Math.floor(((index + 1) * peaks.length) / count));
			let peak = 0;
			for (let sample = start; sample < end && sample < peaks.length; sample++) {
				const value = peaks[sample];
				if (typeof value === "number" && Number.isFinite(value)) {
					peak = Math.max(peak, Math.min(1, Math.max(0, value)));
				}
			}
			out.push(Math.max(0.08, peak));
		}
		return out;
	}
	let hash = 2166136261;
	for (let index = 0; index < callId.length; index++) {
		hash ^= callId.charCodeAt(index);
		hash = Math.imul(hash, 16777619);
	}
	const fallback: number[] = [];
	for (let index = 0; index < count; index++) {
		hash ^= hash << 13;
		hash ^= hash >>> 17;
		hash ^= hash << 5;
		const normalized = ((hash >>> 0) % 1000) / 1000;
		fallback.push(0.14 + normalized * 0.72);
	}
	return fallback;
}

export function extractWavWaveformPeaks(wavBytes: Uint8Array, barCount = PHONE_CALL_RECORDING_PEAK_COUNT): number[] {
	if (barCount <= 0 || wavBytes.byteLength < 44) return [];
	const view = new DataView(wavBytes.buffer, wavBytes.byteOffset, wavBytes.byteLength);
	const riff = String.fromCharCode(wavBytes[0] ?? 0, wavBytes[1] ?? 0, wavBytes[2] ?? 0, wavBytes[3] ?? 0);
	const wave = String.fromCharCode(wavBytes[8] ?? 0, wavBytes[9] ?? 0, wavBytes[10] ?? 0, wavBytes[11] ?? 0);
	if (riff !== "RIFF" || wave !== "WAVE") return [];
	let bitsPerSample = 16;
	let audioFormat = 1;
	let dataOffset = -1;
	let dataSize = 0;
	let offset = 12;
	while (offset + 8 <= wavBytes.byteLength) {
		const chunkId = String.fromCharCode(
			wavBytes[offset] ?? 0,
			wavBytes[offset + 1] ?? 0,
			wavBytes[offset + 2] ?? 0,
			wavBytes[offset + 3] ?? 0,
		);
		const chunkSize = view.getUint32(offset + 4, true);
		const payloadStart = offset + 8;
		if (chunkId === "fmt " && payloadStart + 16 <= wavBytes.byteLength) {
			audioFormat = view.getUint16(payloadStart, true);
			bitsPerSample = view.getUint16(payloadStart + 14, true);
		} else if (chunkId === "data") {
			dataOffset = payloadStart;
			dataSize = Math.min(chunkSize, wavBytes.byteLength - payloadStart);
			break;
		}
		offset = payloadStart + chunkSize + (chunkSize % 2);
	}
	if (dataOffset < 0 || dataSize <= 0) return [];
	const bytesPerSample = bitsPerSample === 8 ? 1 : 2;
	const sampleCount = Math.floor(dataSize / bytesPerSample);
	if (sampleCount <= 0) return [];
	const peaks: number[] = [];
	let maxPeak = 0;
	for (let bar = 0; bar < barCount; bar++) {
		const start = Math.floor((bar * sampleCount) / barCount);
		const end = Math.max(start + 1, Math.floor(((bar + 1) * sampleCount) / barCount));
		const stride = Math.max(1, Math.floor((end - start) / 128));
		let barMax = 0;
		for (let sample = start; sample < end; sample += stride) {
			const pos = dataOffset + sample * bytesPerSample;
			if (pos + bytesPerSample > wavBytes.byteLength) break;
			let amplitude = 0;
			if (bytesPerSample === 2 && audioFormat === 1) {
				amplitude = Math.abs(view.getInt16(pos, true)) / 32768;
			} else if (bytesPerSample === 1) {
				const rawByte = wavBytes[pos] ?? 128;
				amplitude = audioFormat === 7 ? ulawAmplitude(rawByte) : Math.abs(rawByte - 128) / 128;
			}
			if (amplitude > barMax) barMax = amplitude;
		}
		peaks.push(barMax);
		if (barMax > maxPeak) maxPeak = barMax;
	}
	const scale = maxPeak > 0.05 ? 1 / maxPeak : 1;
	return peaks.map((value) => Number(Math.min(1, Math.max(0.06, value * scale)).toFixed(3)));
}

function ulawAmplitude(byte: number): number {
	const inverted = ~byte & 0xff;
	const exponent = (inverted >> 4) & 0x07;
	const mantissa = inverted & 0x0f;
	const magnitude = ((mantissa << 3) + 0x84) << exponent;
	return Math.min(1, Math.max(0, (magnitude - 0x84) / 32768));
}

export type PhoneTranscriptExportRow =
	| { readonly note: string }
	| { readonly speaker: string; readonly time?: string; readonly text: string };

const MARKDOWN_ESCAPE = /([\\`*_[\]<>#|~])/g;

function escapeMarkdown(value: string): string {
	return value.replace(MARKDOWN_ESCAPE, "\\$1");
}

export function formatPhoneTranscriptPlainText(heading: string, rows: readonly PhoneTranscriptExportRow[]): string {
	return [
		heading,
		"",
		...rows.map((row) =>
			"note" in row ? row.note : `${row.time === undefined ? "" : `[${row.time}] `}${row.speaker}: ${row.text}`,
		),
		"",
	].join("\n");
}

export function formatPhoneTranscriptMarkdown(heading: string, rows: readonly PhoneTranscriptExportRow[]): string {
	const lines = rows.map((row) => {
		if ("note" in row) return `*${escapeMarkdown(row.note)}*`;
		const time = row.time === undefined ? "" : ` · ${row.time}`;
		return `**${escapeMarkdown(row.speaker)}**${time}  \n${escapeMarkdown(row.text)}`;
	});
	return [`# ${escapeMarkdown(heading)}`, ...lines, ""].join("\n\n");
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function optionalNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isOneOf<T extends string>(allowed: readonly T[], value: unknown): value is T {
	return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

export function parsePhoneCallTranscriptAnchor(value: unknown): PhoneCallTranscriptAnchor | undefined {
	if (!isRecord(value) || value.schema !== PHONE_CALL_EVENT_SCHEMA) return undefined;
	const callId = normalizeUuid(value.callId);
	const toE164 = typeof value.toE164 === "string" ? normalizeE164PhoneNumber(value.toE164) : null;
	const toDisplay = optionalString(value.toDisplay);
	const purpose = optionalString(value.purpose);
	const agentName = optionalString(value.agentName);
	const calleeKind = isOneOf(PHONE_CALL_CALLEE_KINDS, value.calleeKind) ? value.calleeKind : "business";
	const calleeName = optionalString(value.calleeName);
	if (!callId || !toE164 || !toDisplay || !purpose || !agentName) return undefined;
	return {
		schema: PHONE_CALL_EVENT_SCHEMA,
		callId,
		toE164,
		toDisplay,
		...(calleeName ? { calleeName } : {}),
		calleeKind,
		purpose,
		agentName,
	};
}

export function parsePhoneCallReviewMeta(value: unknown): PhoneCallReviewMeta | undefined {
	if (!isRecord(value)) return undefined;
	if (value.kind === "phone_call_terms") {
		const termsUrl = optionalString(value.termsUrl) ?? PHONE_CALL_TERMS_URL;
		const policyUrl = optionalString(value.policyUrl) ?? PHONE_CALL_POLICY_URL;
		const termsVersion = optionalString(value.termsVersion) ?? PHONE_CALL_TERMS_VERSION;
		return { kind: "phone_call_terms", termsUrl, policyUrl, termsVersion };
	}
	if (value.kind === "phone_call") {
		const destination = optionalString(value.destination);
		const toE164 = typeof value.toE164 === "string" ? normalizeE164PhoneNumber(value.toE164) : null;
		const purpose = optionalString(value.purpose);
		if (!destination || !toE164 || !purpose) return undefined;
		const calleeName = optionalString(value.calleeName);
		const calleeKind = isOneOf(PHONE_CALL_CALLEE_KINDS, value.calleeKind) ? value.calleeKind : "business";
		return {
			kind: "phone_call",
			destination,
			toE164,
			...(calleeName ? { calleeName } : {}),
			calleeKind,
			purpose,
			...(value.ringIfNeeded === true ? { ringIfNeeded: true } : {}),
		};
	}
	return undefined;
}

export function parsePhoneCallTranscriptEntry(value: unknown): PhoneCallTranscriptEntry | undefined {
	if (!isRecord(value)) return undefined;
	const seq = optionalNumber(value.seq);
	if (seq === undefined || !Number.isSafeInteger(seq) || seq < 0) return undefined;
	const atMs = optionalNumber(value.atMs);
	if (value.kind === "speech") {
		if (value.speaker !== "agent" && value.speaker !== "callee") return undefined;
		const text = optionalString(value.text);
		if (!text) return undefined;
		return { kind: "speech", seq, speaker: value.speaker, text, ...(atMs !== undefined ? { atMs } : {}) };
	}
	if (value.kind !== "action") return undefined;
	if (value.action === "pressed") {
		const keys = optionalString(value.keys);
		if (!keys) return undefined;
		return { kind: "action", seq, action: "pressed", keys, ...(atMs !== undefined ? { atMs } : {}) };
	}
	if (value.action === "shared") {
		const text = optionalString(value.text);
		return {
			kind: "action",
			seq,
			action: "shared",
			...(text ? { text } : {}),
			...(atMs !== undefined ? { atMs } : {}),
		};
	}
	if (value.action === "asked") {
		const questionId = normalizeUuid(value.questionId) ?? undefined;
		return {
			kind: "action",
			seq,
			action: "asked",
			...(questionId ? { questionId } : {}),
			...(atMs !== undefined ? { atMs } : {}),
		};
	}
	if (value.action === "replied") {
		if (
			value.result !== "answered" &&
			value.result !== "skipped" &&
			value.result !== "timed_out" &&
			value.result !== "ended"
		) {
			return undefined;
		}
		const questionId = normalizeUuid(value.questionId) ?? undefined;
		return {
			kind: "action",
			seq,
			action: "replied",
			...(questionId ? { questionId } : {}),
			result: value.result,
			...(atMs !== undefined ? { atMs } : {}),
		};
	}
	if (value.action === "transfer") {
		if (value.result !== "handed_off" && value.result !== "failed") return undefined;
		const targetName = optionalString(value.targetName);
		return {
			kind: "action",
			seq,
			action: "transfer",
			result: value.result,
			...(targetName ? { targetName } : {}),
			...(atMs !== undefined ? { atMs } : {}),
		};
	}
	return undefined;
}

export function parsePhoneCallQuestion(value: unknown): PhoneCallQuestion | undefined {
	if (!isRecord(value)) return undefined;
	const id = normalizeUuid(value.id ?? value.questionId);
	const callId = normalizeUuid(value.callId);
	const askedBy = optionalString(value.askedBy);
	const prompt = optionalString(value.prompt);
	const createdAtMs = optionalNumber(value.createdAtMs);
	const deadlineAtMs = optionalNumber(value.deadlineAtMs);
	const state = isOneOf(PHONE_CALL_QUESTION_STATES, value.state) ? value.state : undefined;
	if (!id || !callId || !askedBy || !prompt || createdAtMs === undefined || deadlineAtMs === undefined || !state) {
		return undefined;
	}
	const placeholder = optionalString(value.placeholder);
	const prefill = optionalString(value.prefill);
	const answer = optionalString(value.answer);
	return {
		id,
		callId,
		askedBy,
		prompt,
		...(placeholder ? { placeholder } : {}),
		...(prefill ? { prefill } : {}),
		createdAtMs,
		deadlineAtMs,
		state,
		...(answer ? { answer } : {}),
	};
}

export function parsePhoneCallContextRequest(value: unknown): PhoneCallContextRequest | undefined {
	if (!isRecord(value)) return undefined;
	const id = normalizeUuid(value.id ?? value.requestId);
	const callId = normalizeUuid(value.callId);
	const destination = optionalString(value.destination);
	const context = optionalString(value.context);
	const status = isOneOf(PHONE_CALL_CONTEXT_STATUSES, value.status) ? value.status : undefined;
	const createdAtMs = optionalNumber(value.createdAtMs);
	const deadlineAtMs = optionalNumber(value.deadlineAtMs);
	if (
		!id ||
		!callId ||
		!destination ||
		!context ||
		!status ||
		createdAtMs === undefined ||
		deadlineAtMs === undefined
	) {
		return undefined;
	}
	const approvedContext = optionalString(value.approvedContext);
	return {
		id,
		callId,
		destination,
		context,
		...(approvedContext ? { approvedContext } : {}),
		status,
		createdAtMs,
		deadlineAtMs,
	};
}

export function parsePhoneCallRecord(value: unknown): PhoneCallRecord | undefined {
	if (!isRecord(value)) return undefined;
	const callId = normalizeUuid(value.callId);
	const companyId = normalizeUuid(value.companyId ?? value.profileId);
	const sessionId = normalizeUuid(value.sessionId);
	const agentName = optionalString(value.agentName);
	const toE164 = typeof value.toE164 === "string" ? normalizeE164PhoneNumber(value.toE164) : null;
	const toDisplay = optionalString(value.toDisplay);
	const purpose = optionalString(value.purpose);
	const status = isOneOf(PHONE_CALL_STATUSES, value.status) ? value.status : undefined;
	const startedAtMs = optionalNumber(value.startedAtMs);
	if (
		!callId ||
		!companyId ||
		!sessionId ||
		!agentName ||
		!toE164 ||
		!toDisplay ||
		!purpose ||
		!status ||
		startedAtMs === undefined
	) {
		return undefined;
	}
	const staffAgentId = normalizeUuid(value.staffAgentId) ?? undefined;
	const conversationId = optionalString(value.conversationId);
	const voiceProvider = isOneOf(PHONE_CALL_VOICE_PROVIDERS, value.voiceProvider) ? value.voiceProvider : "xai";
	const calleeKind = isOneOf(PHONE_CALL_CALLEE_KINDS, value.calleeKind) ? value.calleeKind : "business";
	const name = optionalString(value.name ?? value.calleeName);
	const outcome = isOneOf(PHONE_CALL_OUTCOMES, value.outcome) ? value.outcome : undefined;
	const endReason = isOneOf(PHONE_CALL_END_REASONS, value.endReason) ? value.endReason : undefined;
	const connectedAtMs = optionalNumber(value.connectedAtMs);
	const endedAtMs = optionalNumber(value.endedAtMs);
	const durationMs = optionalNumber(value.durationMs);
	const liveTranscript = isOneOf(PHONE_CALL_LIVE_TRANSCRIPT_STATES, value.liveTranscript)
		? value.liveTranscript
		: "live";
	const transferAvailable = value.transferAvailable === true;
	const transferToDisplay = optionalString(value.transferToDisplay);
	const transferTargetName = optionalString(value.transferTargetName);
	let transfer: PhoneCallTransfer | undefined;
	if (isRecord(value.transfer) && isOneOf(PHONE_CALL_TRANSFER_STATES, value.transfer.state)) {
		const targetNumber = optionalString(value.transfer.targetNumber);
		const targetName = optionalString(value.transfer.targetName);
		transfer = {
			state: value.transfer.state,
			...(targetNumber ? { targetNumber } : {}),
			...(targetName ? { targetName } : {}),
		};
	}
	let recording: PhoneCallRecording | undefined;
	if (isRecord(value.recording) && isOneOf(PHONE_CALL_RECORDING_STATUSES, value.recording.status)) {
		const storagePath = optionalString(value.recording.storagePath);
		const mimeType = optionalString(value.recording.mimeType);
		const sinceMs = optionalNumber(value.recording.sinceMs);
		const expiresAtMs = optionalNumber(value.recording.expiresAtMs);
		const peaks = Array.isArray(value.recording.peaks)
			? value.recording.peaks.filter((item): item is number => typeof item === "number" && Number.isFinite(item))
			: undefined;
		recording = {
			status: value.recording.status,
			...(storagePath ? { storagePath } : {}),
			...(mimeType ? { mimeType } : {}),
			...(peaks && peaks.length > 0 ? { peaks } : {}),
			...(sinceMs !== undefined ? { sinceMs } : {}),
			...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
		};
	}
	const summary = optionalString(value.summary);
	const failureMessage = optionalString(value.failureMessage);
	const transcript = Array.isArray(value.transcript)
		? value.transcript
				.map(parsePhoneCallTranscriptEntry)
				.filter((entry): entry is PhoneCallTranscriptEntry => entry !== undefined)
		: [];
	const questions = Array.isArray(value.questions)
		? value.questions.map(parsePhoneCallQuestion).filter((item): item is PhoneCallQuestion => item !== undefined)
		: [];
	const contextRequests = Array.isArray(value.contextRequests)
		? value.contextRequests
				.map(parsePhoneCallContextRequest)
				.filter((item): item is PhoneCallContextRequest => item !== undefined)
		: [];
	return {
		callId,
		companyId,
		sessionId,
		...(staffAgentId ? { staffAgentId } : {}),
		agentName,
		...(conversationId ? { conversationId } : {}),
		voiceProvider,
		calleeKind,
		...(name ? { name } : {}),
		toE164,
		toDisplay,
		purpose,
		status,
		...(value.ending === true ? { ending: true } : {}),
		...(outcome ? { outcome } : {}),
		...(endReason ? { endReason } : {}),
		startedAtMs,
		...(connectedAtMs !== undefined ? { connectedAtMs } : {}),
		...(endedAtMs !== undefined ? { endedAtMs } : {}),
		...(durationMs !== undefined ? { durationMs } : {}),
		liveTranscript,
		transferAvailable,
		...(transferToDisplay ? { transferToDisplay } : {}),
		...(transferTargetName ? { transferTargetName } : {}),
		...(transfer ? { transfer } : {}),
		...(recording ? { recording } : {}),
		...(summary ? { summary } : {}),
		...(failureMessage ? { failureMessage } : {}),
		transcript,
		questions,
		contextRequests,
	};
}

export function parseMemberPhoneSettings(value: unknown): MemberPhoneSettings {
	if (!isRecord(value)) {
		return { phoneNumber: null, termsAcceptedAt: null, termsVersion: null, termsCurrent: false };
	}
	const phoneNumber = typeof value.phoneNumber === "string" ? normalizeE164PhoneNumber(value.phoneNumber) : null;
	const termsAcceptedAt = optionalString(value.termsAcceptedAt) ?? null;
	const termsVersion = optionalString(value.termsVersion) ?? null;
	const termsCurrent =
		value.termsCurrent === true || (termsAcceptedAt !== null && termsVersion === PHONE_CALL_TERMS_VERSION);
	return { phoneNumber, termsAcceptedAt, termsVersion, termsCurrent };
}
