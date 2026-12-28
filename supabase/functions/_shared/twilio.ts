import { createHmac } from "node:crypto";
import { withTimeoutScope } from "./abort-timeout.ts";
import { constantTimeEqual, readBoundedBytes, readBoundedText, serviceHeaders } from "./http-guards.ts";

export const PHONE_RECORDING_PEAK_COUNT = 123;
const MAX_RECORDING_DOWNLOAD_BYTES = 80 * 1024 * 1024;
const TWILIO_API_TIMEOUT_MS = 20_000;
const RECORDING_TIMEOUT_MS = 45_000;

export function xmlEscape(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;");
}

export function computeTwilioSignature(
	authToken: string,
	url: string,
	params: Readonly<Record<string, string>>,
): string {
	let payload = url;
	for (const key of Object.keys(params).sort()) {
		payload += `${key}${params[key] ?? ""}`;
	}
	return createHmac("sha1", authToken).update(payload, "utf8").digest("base64");
}

export function verifyTwilioSignature(
	authToken: string,
	url: string,
	params: Readonly<Record<string, string>>,
	signature: string | null,
): boolean {
	if (!authToken || !signature) return false;
	const expected = computeTwilioSignature(authToken, url, params);
	return constantTimeEqual(expected, signature.trim());
}

export function buildStreamTwiml(options: {
	readonly streamUrl: string;
	readonly callId: string;
	readonly streamToken: string;
}): string {
	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		"<Response>",
		"<Connect>",
		`<Stream url="${xmlEscape(options.streamUrl)}">`,
		`<Parameter name="callId" value="${xmlEscape(options.callId)}"/>`,
		`<Parameter name="streamToken" value="${xmlEscape(options.streamToken)}"/>`,
		"</Stream>",
		"</Connect>",
		"</Response>",
	].join("");
}

export function buildTransferTwiml(options: {
	readonly transferToE164: string;
	readonly callerId: string;
	readonly actionUrl: string;
	readonly statusCallbackUrl?: string;
}): string {
	const numberAttrs = options.statusCallbackUrl
		? ` statusCallback="${xmlEscape(options.statusCallbackUrl)}" statusCallbackEvent="answered" statusCallbackMethod="POST"`
		: "";
	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		"<Response>",
		`<Dial callerId="${xmlEscape(options.callerId)}" action="${xmlEscape(options.actionUrl)}" method="POST" timeout="30">`,
		`<Number${numberAttrs}>${xmlEscape(options.transferToE164)}</Number>`,
		"</Dial>",
		"</Response>",
	].join("");
}

function decodeMuLawByte(byte: number): number {
	const inv = ~byte & 0xff;
	const sign = (inv & 0x80) !== 0 ? -1 : 1;
	const exponent = (inv >> 4) & 0x07;
	const mantissa = inv & 0x0f;
	const sample = ((mantissa << 3) + 0x84) << exponent;
	return (sign * (sample - 0x84)) / 32768;
}

export function extractWavWaveformPeaks(
	wavBytes: Uint8Array,
	barCount = PHONE_RECORDING_PEAK_COUNT,
): number[] {
	const count = Math.max(1, Math.min(256, Math.trunc(barCount)));
	const view = new DataView(wavBytes.buffer, wavBytes.byteOffset, wavBytes.byteLength);
	if (wavBytes.byteLength < 44) return Array.from({ length: count }, () => 0.15);
	const ascii = (offset: number, length: number): string =>
		String.fromCharCode(...wavBytes.subarray(offset, offset + length));
	if (ascii(0, 4) !== "RIFF" || ascii(8, 4) !== "WAVE") {
		return Array.from({ length: count }, () => 0.15);
	}
	let audioFormat = 1;
	let bitsPerSample = 16;
	let dataOffset = -1;
	let dataLength = 0;
	let cursor = 12;
	while (cursor + 8 <= wavBytes.byteLength) {
		const chunkId = ascii(cursor, 4);
		const chunkSize = view.getUint32(cursor + 4, true);
		const bodyStart = cursor + 8;
		if (chunkId === "fmt " && bodyStart + 16 <= wavBytes.byteLength) {
			audioFormat = view.getUint16(bodyStart, true);
			bitsPerSample = view.getUint16(bodyStart + 14, true);
		} else if (chunkId === "data") {
			dataOffset = bodyStart;
			dataLength = Math.min(chunkSize, wavBytes.byteLength - bodyStart);
			break;
		}
		cursor = bodyStart + chunkSize + (chunkSize % 2);
	}
	if (dataOffset < 0 || dataLength <= 0) return Array.from({ length: count }, () => 0.15);
	const bytesPerSample = audioFormat === 7 ? 1 : bitsPerSample === 16 ? 2 : bitsPerSample === 8 ? 1 : 0;
	if (bytesPerSample === 0) return Array.from({ length: count }, () => 0.15);
	const totalSamples = Math.floor(dataLength / bytesPerSample);
	if (totalSamples === 0) return Array.from({ length: count }, () => 0.15);
	const samplesPerBar = totalSamples / count;
	const peaks = new Array<number>(count);
	let globalMax = 0;
	for (let bar = 0; bar < count; bar++) {
		const startSample = Math.floor(bar * samplesPerBar);
		const endSample = Math.max(startSample + 1, Math.min(totalSamples, Math.floor((bar + 1) * samplesPerBar)));
		const step = Math.max(1, Math.floor((endSample - startSample) / 256));
		let peak = 0;
		for (let i = startSample; i < endSample; i += step) {
			const pos = dataOffset + i * bytesPerSample;
			let amp = 0;
			if (audioFormat === 7) amp = Math.abs(decodeMuLawByte(wavBytes[pos] ?? 0xff));
			else if (bytesPerSample === 2) amp = Math.abs(view.getInt16(pos, true)) / 32768;
			else amp = Math.abs((wavBytes[pos] ?? 128) - 128) / 128;
			if (amp > peak) peak = amp;
		}
		peaks[bar] = peak;
		if (peak > globalMax) globalMax = peak;
	}
	const scale = globalMax > 0.001 ? 1 / globalMax : 1;
	return peaks.map((peak) => Number(Math.max(0.06, Math.min(1, peak * scale)).toFixed(3)));
}

export class TwilioApiError extends Error {
	readonly retryable: boolean;
	readonly status: number;

	constructor(message: string, status: number, retryable: boolean) {
		super(message);
		this.name = "TwilioApiError";
		this.status = status;
		this.retryable = retryable;
	}
}

export interface TwilioClient {
	createCall(input: {
		readonly toE164: string;
		readonly fromE164: string;
		readonly twiml: string;
		readonly statusCallbackUrl: string;
		readonly recordingStatusCallbackUrl: string;
	}): Promise<{ readonly sid: string }>;
	hangUpCall(callSid: string): Promise<void>;
	updateCallTwiml(callSid: string, twiml: string): Promise<void>;
	downloadRecordingWav(recordingSid: string): Promise<Uint8Array>;
}

export class TwilioRestClient implements TwilioClient {
	readonly #accountSid: string;
	readonly #authHeader: string;
	readonly #baseUrl: string;
	readonly #fetch: typeof fetch;

	constructor(options: {
		readonly accountSid: string;
		readonly authToken: string;
		readonly baseUrl?: string;
		readonly fetchImplementation?: typeof fetch;
	}) {
		this.#accountSid = options.accountSid;
		this.#authHeader = `Basic ${btoa(`${options.accountSid}:${options.authToken}`)}`;
		this.#baseUrl = (options.baseUrl ?? "https://api.twilio.com").replace(/\/+$/, "");
		this.#fetch = options.fetchImplementation ?? fetch;
	}

	async createCall(input: {
		readonly toE164: string;
		readonly fromE164: string;
		readonly twiml: string;
		readonly statusCallbackUrl: string;
		readonly recordingStatusCallbackUrl: string;
	}): Promise<{ readonly sid: string }> {
		const params = new URLSearchParams();
		params.append("To", input.toE164);
		params.append("From", input.fromE164);
		params.append("Twiml", input.twiml);
		params.append("StatusCallback", input.statusCallbackUrl);
		params.append("StatusCallbackMethod", "POST");
		params.append("StatusCallbackEvent", "initiated");
		params.append("StatusCallbackEvent", "ringing");
		params.append("StatusCallbackEvent", "answered");
		params.append("StatusCallbackEvent", "completed");
		params.append("Record", "true");
		params.append("RecordingChannels", "dual");
		params.append("RecordingStatusCallback", input.recordingStatusCallbackUrl);
		params.append("RecordingStatusCallbackMethod", "POST");
		params.append("RecordingStatusCallbackEvent", "completed");
		const parsed = await this.#postForm(
			`/2010-04-01/Accounts/${encodeURIComponent(this.#accountSid)}/Calls.json`,
			params,
			{ retryAmbiguous: false },
		);
		const sid = typeof parsed.sid === "string" ? parsed.sid : "";
		if (!sid) throw new TwilioApiError("Twilio call response missing sid", 502, false);
		return { sid };
	}

	async hangUpCall(callSid: string): Promise<void> {
		const params = new URLSearchParams({ Status: "completed" });
		await this.#postForm(
			`/2010-04-01/Accounts/${encodeURIComponent(this.#accountSid)}/Calls/${encodeURIComponent(callSid)}.json`,
			params,
		);
	}

	async updateCallTwiml(callSid: string, twiml: string): Promise<void> {
		const params = new URLSearchParams({ Twiml: twiml });
		await this.#postForm(
			`/2010-04-01/Accounts/${encodeURIComponent(this.#accountSid)}/Calls/${encodeURIComponent(callSid)}.json`,
			params,
		);
	}

	async downloadRecordingWav(recordingSid: string): Promise<Uint8Array> {
		const url = `${this.#baseUrl}/2010-04-01/Accounts/${encodeURIComponent(this.#accountSid)}/Recordings/${encodeURIComponent(recordingSid)}.wav`;
		return withTimeoutScope(RECORDING_TIMEOUT_MS, async (signal) => {
			const response = await this.#fetch(url, {
				method: "GET",
				headers: { authorization: this.#authHeader },
				redirect: "follow",
				signal,
			});
			if (!response.ok) {
				throw new TwilioApiError(`Twilio recording download failed (${response.status})`, response.status, response.status >= 500 || response.status === 429);
			}
			return readBoundedBytes(response, MAX_RECORDING_DOWNLOAD_BYTES, { signal });
		});
	}

	async #postForm(
		path: string,
		body: URLSearchParams,
		options?: { readonly retryAmbiguous?: boolean },
	): Promise<Record<string, unknown>> {
		const retryAmbiguous = options?.retryAmbiguous ?? true;
		return withTimeoutScope(TWILIO_API_TIMEOUT_MS, async (signal) => {
			let response: Response;
			try {
				response = await this.#fetch(`${this.#baseUrl}${path}`, {
					method: "POST",
					headers: {
						authorization: this.#authHeader,
						"content-type": "application/x-www-form-urlencoded",
						accept: "application/json",
					},
					body: body.toString(),
					redirect: "error",
					signal,
				});
			} catch (error) {
				throw new TwilioApiError(
					error instanceof Error ? error.message : "Twilio network error",
					0,
					retryAmbiguous,
				);
			}
			const text = await readBoundedText(response, 256 * 1024, { signal }).catch(() => "");
			if (!response.ok) {
				let detail = `Twilio HTTP ${response.status}`;
				try {
					const errJson = JSON.parse(text) as Record<string, unknown>;
					if (typeof errJson.message === "string" && errJson.message.trim()) detail = errJson.message.trim();
				} catch {
					if (text.trim()) detail = text.trim().slice(0, 240);
				}
				const retryable = response.status === 429 || (retryAmbiguous && response.status >= 500);
				throw new TwilioApiError(detail, response.status, retryable);
			}
			const json = text ? (JSON.parse(text) as unknown) : {};
			if (!json || typeof json !== "object" || Array.isArray(json)) return {};
			return json as Record<string, unknown>;
		});
	}
}

export interface PhoneRecordingUploader {
	upload(storagePath: string, bytes: Uint8Array, contentType: string): Promise<void>;
}

export class StoragePhoneRecordingUploader implements PhoneRecordingUploader {
	readonly #baseUrl: string;
	readonly #serviceKey: string;
	readonly #fetch: typeof fetch;

	constructor(supabaseUrl: string, serviceKey: string, fetchImplementation: typeof fetch = fetch) {
		this.#baseUrl = supabaseUrl.replace(/\/+$/, "");
		this.#serviceKey = serviceKey;
		this.#fetch = fetchImplementation;
	}

	async upload(storagePath: string, bytes: Uint8Array, contentType: string): Promise<void> {
		const encodedPath = storagePath
			.split("/")
			.map((segment) => encodeURIComponent(segment))
			.join("/");
		await withTimeoutScope(RECORDING_TIMEOUT_MS, async (signal) => {
			const response = await this.#fetch(
				`${this.#baseUrl}/storage/v1/object/qorpera-phone-recordings/${encodedPath}`,
				{
					method: "POST",
					headers: serviceHeaders(this.#serviceKey, {
						"content-type": contentType,
						"x-upsert": "true",
					}),
					body: bytes as BodyInit,
					redirect: "error",
					signal,
				},
			);
			if (!response.ok) {
				const detail = await readBoundedText(response, 8 * 1024, { signal }).catch(() => "");
				throw new Error(`Storage upload failed (${response.status}): ${detail.slice(0, 200)}`);
			}
		});
	}
}
