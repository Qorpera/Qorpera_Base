import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import {
	isRecord,
	normalizeDtmfKeys,
	PHONE_CALL_CONTEXT_MAX_CHARS,
	PHONE_CALL_DEFAULT_CONTEXT_TIMEOUT_SECONDS,
	PHONE_CALL_DEFAULT_QUESTION_TIMEOUT_SECONDS,
	type PhoneCallVoiceProvider,
} from "@qorpera/contracts";
import { PhoneBridgeWebSocket } from "./cloud-phone-websocket.ts";

export interface VerifiedPhoneCallStream {
	readonly callId: string;
	readonly companyId: string;
	readonly sessionId: string;
	readonly providerCallSid?: string;
	readonly agentName: string;
	readonly calleeName?: string;
	readonly calleeKind: string;
	readonly toE164: string;
	readonly toDisplay: string;
	readonly purpose: string;
	readonly instructions: string;
	readonly voiceProvider: PhoneCallVoiceProvider;
	readonly voiceName?: string;
	readonly language?: string;
	readonly transferAvailable: boolean;
	readonly transferToE164?: string;
	readonly transferToDisplay?: string;
	readonly transferTargetName?: string;
}

export interface BridgeControlCommand {
	readonly callId: string;
	readonly providerCallSid?: string;
	readonly control: "hang_up" | "transfer";
	readonly targetE164?: string;
	readonly targetName?: string;
}

export interface PhoneCallBridgeStore {
	verifyStreamToken(callId: string, tokenHash: string): Promise<VerifiedPhoneCallStream | null>;
	updateStatus(input: {
		readonly callId: string;
		readonly status: "in_progress" | "ended";
		readonly outcome?: "answered" | "no_answer" | "failed";
		readonly endReason?:
			| "completed"
			| "callee_hangup"
			| "agent_hangup"
			| "user_hangup"
			| "handed_off"
			| "timeout"
			| "failed";
		readonly conversationId?: string;
		readonly summary?: string;
		readonly failureMessage?: string;
		readonly liveTranscript?: "live" | "dropped";
	}): Promise<void>;
	appendEvent(input: {
		readonly callId: string;
		readonly kind: "speech" | "action";
		readonly speaker?: "agent" | "callee";
		readonly action?: "pressed" | "shared" | "asked" | "replied" | "transfer";
		readonly text?: string;
		readonly keys?: string;
		readonly result?: "answered" | "skipped" | "timed_out" | "ended" | "handed_off" | "failed";
		readonly questionId?: string;
		readonly targetName?: string;
		readonly atMs?: number;
	}): Promise<void>;
	askQuestion(input: {
		readonly callId: string;
		readonly askedBy: string;
		readonly prompt: string;
		readonly placeholder?: string;
		readonly prefill?: string;
		readonly timeoutSeconds?: number;
	}): Promise<{ readonly questionId: string; readonly deadlineAtMs: number } | null>;
	pollQuestion(questionId: string): Promise<{ readonly state: string; readonly answer?: string } | null>;
	requestContext(input: {
		readonly callId: string;
		readonly context: string;
		readonly timeoutSeconds?: number;
	}): Promise<{ readonly requestId: string; readonly deadlineAtMs: number } | null>;
	pollContext(requestId: string): Promise<{ readonly status: string; readonly context?: string } | null>;
	pollControl(callId: string): Promise<BridgeControlCommand | null>;
	updateTransfer(callId: string, state: "ringing" | "answered" | "failed", targetName?: string): Promise<void>;
}

export interface PhoneCallBridgeTelephony {
	hangUp(providerCallSid: string): Promise<void>;
	transfer(providerCallSid: string, targetE164: string, callId: string): Promise<void>;
	sendDtmf?(providerCallSid: string, digits: string): Promise<void>;
}

export interface VoiceToolCall {
	readonly callId: string;
	readonly name: string;
	readonly arguments: Record<string, unknown>;
}

export interface VoiceAdapterCallbacks {
	onAudioOut(base64MuLaw: string): void;
	onBargeIn(): void;
	onTranscript(speaker: "agent" | "callee", text: string): void;
	onConversationId(conversationId: string): void;
	onToolCall(toolCall: VoiceToolCall): Promise<Record<string, unknown>>;
	onClose(reason: string): void;
}

export interface PhoneCallVoiceSession {
	appendAudio(base64MuLaw: string): void;
	injectSystemNote(text: string): void;
	close(): void;
}

export interface PhoneCallVoiceAdapter {
	connect(call: VerifiedPhoneCallStream, callbacks: VoiceAdapterCallbacks): Promise<PhoneCallVoiceSession>;
}

const VOICE_AGENT_TOOLS = [
	{
		type: "function",
		name: "press_keypad",
		description: "Press DTMF keypad digits (0-9, *, #, w for 0.5s pause) to navigate an automated phone menu (IVR).",
		parameters: {
			type: "object",
			properties: {
				digits: { type: "string", description: "Digits to press, such as '1' or '2w3#'." },
			},
			required: ["digits"],
		},
	},
	{
		type: "function",
		name: "present_call_question",
		description:
			"Ask the member a brief live question on screen when the callee asks for information you do not have (for example an account number, preferred time, or confirmation). Tell the callee to hold a moment before calling this.",
		parameters: {
			type: "object",
			properties: {
				prompt: { type: "string", description: "Short clear question for the member." },
				askedBy: { type: "string", description: "Name of the callee or business asking." },
				placeholder: { type: "string", description: "Optional input placeholder." },
				prefill: { type: "string", description: "Optional suggested reply." },
				timeoutSeconds: { type: "integer", description: "Seconds to wait (10-120, default 45)." },
			},
			required: ["prompt"],
		},
	},
	{
		type: "function",
		name: "share_phone_call_context",
		description:
			"Request explicit member approval before sharing sensitive or personal details (such as billing address, account details, or personal identifiers) with the callee. The member can edit or decline before you speak it.",
		parameters: {
			type: "object",
			properties: {
				context: { type: "string", description: "Exact information you propose to share (max 500 characters)." },
				timeoutSeconds: { type: "integer", description: "Seconds to wait (10-120, default 60)." },
			},
			required: ["context"],
		},
	},
	{
		type: "function",
		name: "transfer_to_member",
		description:
			"Transfer the live call to the member's own phone when the callee requests to speak directly with the member or the member needs to take over.",
		parameters: {
			type: "object",
			properties: {},
		},
	},
	{
		type: "function",
		name: "end_phone_call",
		description: "Politely finish and hang up the phone call once the goal is completed or cannot proceed.",
		parameters: {
			type: "object",
			properties: {
				summary: { type: "string", description: "Concise summary of the outcome of the call." },
			},
		},
	},
];

export function buildVoiceAgentInstructions(call: VerifiedPhoneCallStream): string {
	const calleeLabel = call.calleeName ? `${call.calleeName} (${call.toDisplay})` : call.toDisplay;
	const lines = [
		`You are ${call.agentName}, an AI assistant placing an outbound phone call on behalf of a Qorpera member.`,
		`Callee: ${calleeLabel} (${call.calleeKind}).`,
		`Purpose: ${call.purpose}`,
		`Instructions from the member's agent:\n${call.instructions}`,
		call.language ? `Preferred language: ${call.language}.` : "Speak naturally in the language the callee uses.",
		"Guidelines:",
		"- Be polite, concise, clear, and natural on the phone. Start by clearly identifying yourself as an AI assistant calling on behalf of your member, letting the callee know the call is being recorded, and stating the reason for calling.",
		"- Listen carefully and pause when the other party speaks. Keep turns short.",
		"- Use press_keypad when navigating automated phone trees (IVR).",
		"- If the callee asks for details you do not know, politely ask them to hold briefly and call present_call_question.",
		"- Before disclosing sensitive personal or billing information not already explicitly approved in the instructions, call share_phone_call_context and only speak what the member approves.",
		"- If the callee insists on speaking to the member directly, call transfer_to_member.",
		"- Once the objective is achieved or resolved, say goodbye politely and call end_phone_call with a brief summary.",
	];
	return lines.join("\n");
}

const DTMF_FREQUENCIES: Readonly<Record<string, readonly [number, number]>> = {
	"1": [697, 1209],
	"2": [697, 1336],
	"3": [697, 1477],
	A: [697, 1633],
	"4": [770, 1209],
	"5": [770, 1336],
	"6": [770, 1477],
	B: [770, 1633],
	"7": [852, 1209],
	"8": [852, 1336],
	"9": [852, 1477],
	C: [852, 1633],
	"*": [941, 1209],
	"0": [941, 1336],
	"#": [941, 1477],
	D: [941, 1633],
};

function encodeMuLawSample(sample: number): number {
	const sign = sample < 0 ? 0x80 : 0x00;
	const magnitude = Math.min(32635, Math.abs(Math.trunc(sample))) + 0x84;
	let exponent = 7;
	for (let mask = 0x4000; (magnitude & mask) === 0 && exponent > 0; mask >>= 1) {
		exponent -= 1;
	}
	const mantissa = (magnitude >> (exponent + 3)) & 0x0f;
	return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

export function synthesizeDtmfMuLaw(keys: string): Uint8Array {
	const sampleRate = 8000;
	const toneSamples = 1280;
	const gapSamples = 640;
	const shortPauseSamples = 4000;
	const longPauseSamples = 8000;
	let totalSamples = 0;
	for (const ch of keys) {
		if (ch === "w") totalSamples += shortPauseSamples;
		else if (ch === "W") totalSamples += longPauseSamples;
		else if (DTMF_FREQUENCIES[ch]) totalSamples += toneSamples + gapSamples;
	}
	const out = new Uint8Array(totalSamples);
	out.fill(0xff);
	let offset = 0;
	for (const ch of keys) {
		if (ch === "w") {
			offset += shortPauseSamples;
			continue;
		}
		if (ch === "W") {
			offset += longPauseSamples;
			continue;
		}
		const freqs = DTMF_FREQUENCIES[ch];
		if (!freqs) continue;
		const [f1, f2] = freqs;
		const w1 = (2 * Math.PI * f1) / sampleRate;
		const w2 = (2 * Math.PI * f2) / sampleRate;
		for (let i = 0; i < toneSamples; i++) {
			const pcm = (Math.sin(w1 * i) + Math.sin(w2 * i)) * 0.4 * 32767;
			out[offset + i] = encodeMuLawSample(pcm);
		}
		offset += toneSamples + gapSamples;
	}
	return out;
}

function capitalizeVoice(name: string | undefined, fallback: string): string {
	if (!name) return fallback;
	const clean = name.trim().toLowerCase();
	if (!clean) return fallback;
	return `${clean.charAt(0).toUpperCase()}${clean.slice(1)}`;
}

function parseJsonMessage(text: string): Record<string, unknown> | null {
	try {
		const parsed: unknown = JSON.parse(text);
		return isRecord(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

export class XaiRealtimeVoiceAdapter implements PhoneCallVoiceAdapter {
	readonly #apiKey: string;
	readonly #url: string;

	constructor(options: { readonly apiKey: string; readonly url?: string }) {
		this.#apiKey = options.apiKey;
		this.#url = options.url ?? "wss://api.x.ai/v1/realtime";
	}

	async connect(call: VerifiedPhoneCallStream, callbacks: VoiceAdapterCallbacks): Promise<PhoneCallVoiceSession> {
		const ws = await PhoneBridgeWebSocket.connect(
			new URL(this.#url),
			{ authorization: `Bearer ${this.#apiKey}` },
			{
				message: (raw) => {
					const event = parseJsonMessage(raw);
					if (!event) return;
					const type = typeof event.type === "string" ? event.type : "";
					if ((type === "session.created" || type === "session.updated") && isRecord(event.session)) {
						const sid = typeof event.session.id === "string" ? event.session.id : "";
						if (sid) callbacks.onConversationId(sid);
						return;
					}
					if (type === "response.output_audio.delta" || type === "response.audio.delta") {
						if (typeof event.delta === "string" && event.delta.length > 0) {
							callbacks.onAudioOut(event.delta);
						}
						return;
					}
					if (type === "input_audio_buffer.speech_started") {
						callbacks.onBargeIn();
						return;
					}
					if (type === "conversation.item.input_audio_transcription.completed") {
						const transcript = typeof event.transcript === "string" ? event.transcript.trim() : "";
						if (transcript) callbacks.onTranscript("callee", transcript);
						return;
					}
					if (type === "response.output_audio_transcript.done" || type === "response.audio_transcript.done") {
						const transcript = typeof event.transcript === "string" ? event.transcript.trim() : "";
						if (transcript) callbacks.onTranscript("agent", transcript);
						return;
					}
					if (type === "response.function_call_arguments.done") {
						const fnCallId = typeof event.call_id === "string" ? event.call_id : "";
						const fnName = typeof event.name === "string" ? event.name : "";
						const argsText = typeof event.arguments === "string" ? event.arguments : "{}";
						const args = parseJsonMessage(argsText) ?? {};
						if (!fnCallId || !fnName) return;
						void callbacks
							.onToolCall({ callId: fnCallId, name: fnName, arguments: args })
							.then((output) => {
								if (ws.closed) return;
								ws.send(
									JSON.stringify({
										type: "conversation.item.create",
										item: {
											type: "function_call_output",
											call_id: fnCallId,
											output: JSON.stringify(output),
										},
									}),
								);
								ws.send(JSON.stringify({ type: "response.create" }));
							})
							.catch(() => undefined);
					}
				},
				close: (reason) => callbacks.onClose(reason),
			},
		);

		ws.send(
			JSON.stringify({
				type: "session.update",
				session: {
					voice: capitalizeVoice(call.voiceName, "Ara"),
					instructions: buildVoiceAgentInstructions(call),
					turn_detection: { type: "server_vad" },
					audio: {
						input: { format: { type: "audio/pcmu" } },
						output: { format: { type: "audio/pcmu" } },
					},
					tools: VOICE_AGENT_TOOLS,
				},
			}),
		);
		ws.send(JSON.stringify({ type: "response.create" }));

		return {
			appendAudio(base64MuLaw: string): void {
				if (ws.closed) return;
				ws.send(JSON.stringify({ type: "input_audio_buffer.append", audio: base64MuLaw }));
			},
			injectSystemNote(text: string): void {
				if (ws.closed) return;
				ws.send(
					JSON.stringify({
						type: "conversation.item.create",
						item: {
							type: "message",
							role: "user",
							content: [{ type: "input_text", text }],
						},
					}),
				);
				ws.send(JSON.stringify({ type: "response.create" }));
			},
			close(): void {
				ws.close(1000);
			},
		};
	}
}

export class OpenAiRealtimeVoiceAdapter implements PhoneCallVoiceAdapter {
	readonly #apiKey: string;
	readonly #url: string;

	constructor(options: { readonly apiKey: string; readonly model?: string; readonly url?: string }) {
		this.#apiKey = options.apiKey;
		const model = options.model ?? "gpt-realtime";
		this.#url = options.url ?? `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(model)}`;
	}

	async connect(call: VerifiedPhoneCallStream, callbacks: VoiceAdapterCallbacks): Promise<PhoneCallVoiceSession> {
		const ws = await PhoneBridgeWebSocket.connect(
			new URL(this.#url),
			{
				authorization: `Bearer ${this.#apiKey}`,
				"openai-beta": "realtime=v1",
			},
			{
				message: (raw) => {
					const event = parseJsonMessage(raw);
					if (!event) return;
					const type = typeof event.type === "string" ? event.type : "";
					if ((type === "session.created" || type === "session.updated") && isRecord(event.session)) {
						const sid = typeof event.session.id === "string" ? event.session.id : "";
						if (sid) callbacks.onConversationId(sid);
						return;
					}
					if (type === "response.audio.delta" || type === "response.output_audio.delta") {
						if (typeof event.delta === "string" && event.delta.length > 0) {
							callbacks.onAudioOut(event.delta);
						}
						return;
					}
					if (type === "input_audio_buffer.speech_started") {
						callbacks.onBargeIn();
						return;
					}
					if (type === "conversation.item.input_audio_transcription.completed") {
						const transcript = typeof event.transcript === "string" ? event.transcript.trim() : "";
						if (transcript) callbacks.onTranscript("callee", transcript);
						return;
					}
					if (type === "response.audio_transcript.done" || type === "response.output_audio_transcript.done") {
						const transcript = typeof event.transcript === "string" ? event.transcript.trim() : "";
						if (transcript) callbacks.onTranscript("agent", transcript);
						return;
					}
					if (type === "response.function_call_arguments.done") {
						const fnCallId = typeof event.call_id === "string" ? event.call_id : "";
						const fnName = typeof event.name === "string" ? event.name : "";
						const argsText = typeof event.arguments === "string" ? event.arguments : "{}";
						const args = parseJsonMessage(argsText) ?? {};
						if (!fnCallId || !fnName) return;
						void callbacks
							.onToolCall({ callId: fnCallId, name: fnName, arguments: args })
							.then((output) => {
								if (ws.closed) return;
								ws.send(
									JSON.stringify({
										type: "conversation.item.create",
										item: {
											type: "function_call_output",
											call_id: fnCallId,
											output: JSON.stringify(output),
										},
									}),
								);
								ws.send(JSON.stringify({ type: "response.create" }));
							})
							.catch(() => undefined);
					}
				},
				close: (reason) => callbacks.onClose(reason),
			},
		);

		ws.send(
			JSON.stringify({
				type: "session.update",
				session: {
					voice: call.voiceName ?? "alloy",
					instructions: buildVoiceAgentInstructions(call),
					input_audio_format: "g711_ulaw",
					output_audio_format: "g711_ulaw",
					input_audio_transcription: { model: "whisper-1" },
					turn_detection: { type: "server_vad" },
					tools: VOICE_AGENT_TOOLS,
				},
			}),
		);
		ws.send(JSON.stringify({ type: "response.create" }));

		return {
			appendAudio(base64MuLaw: string): void {
				if (ws.closed) return;
				ws.send(JSON.stringify({ type: "input_audio_buffer.append", audio: base64MuLaw }));
			},
			injectSystemNote(text: string): void {
				if (ws.closed) return;
				ws.send(
					JSON.stringify({
						type: "conversation.item.create",
						item: {
							type: "message",
							role: "user",
							content: [{ type: "input_text", text }],
						},
					}),
				);
				ws.send(JSON.stringify({ type: "response.create" }));
			},
			close(): void {
				ws.close(1000);
			},
		};
	}
}

export interface PhoneCallBridgeServerOptions {
	readonly store: PhoneCallBridgeStore;
	readonly telephony: PhoneCallBridgeTelephony;
	readonly adapters: Partial<Record<PhoneCallVoiceProvider, PhoneCallVoiceAdapter>>;
	readonly controlPollMs?: number;
	readonly interactionPollMs?: number;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export class PhoneCallBridgeServer {
	readonly #store: PhoneCallBridgeStore;
	readonly #telephony: PhoneCallBridgeTelephony;
	readonly #adapters: Partial<Record<PhoneCallVoiceProvider, PhoneCallVoiceAdapter>>;
	readonly #controlPollMs: number;
	readonly #interactionPollMs: number;
	readonly #httpServer: Server;
	readonly #activeCalls = new Set<() => void>();

	constructor(options: PhoneCallBridgeServerOptions) {
		this.#store = options.store;
		this.#telephony = options.telephony;
		this.#adapters = options.adapters;
		this.#controlPollMs = Math.max(50, options.controlPollMs ?? 1_000);
		this.#interactionPollMs = Math.max(50, options.interactionPollMs ?? 750);
		this.#httpServer = createServer((req, res) => this.#handleHttp(req, res));
		this.#httpServer.on("upgrade", (req, socket, head) => this.#handleUpgrade(req, socket, head));
	}

	async listen(port: number, host = "127.0.0.1"): Promise<AddressInfo> {
		await new Promise<void>((resolve, reject) => {
			this.#httpServer.once("error", reject);
			this.#httpServer.listen(port, host, () => {
				this.#httpServer.off("error", reject);
				resolve();
			});
		});
		return this.#httpServer.address() as AddressInfo;
	}

	async close(): Promise<void> {
		for (const cleanup of [...this.#activeCalls]) cleanup();
		await new Promise<void>((resolve) => this.#httpServer.close(() => resolve()));
	}

	#handleHttp(req: IncomingMessage, res: ServerResponse): void {
		const url = new URL(req.url ?? "/", "http://localhost");
		if (req.method === "GET" && url.pathname === "/healthz") {
			res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
			res.end(JSON.stringify({ ok: true, activeCalls: this.#activeCalls.size }));
			return;
		}
		res.writeHead(404, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: "Not found" }));
	}

	#handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
		const url = new URL(req.url ?? "/", "http://localhost");
		if (url.pathname !== "/media-stream") {
			socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
			socket.destroy();
			return;
		}

		let streamSid = "";
		let verifiedCall: VerifiedPhoneCallStream | null = null;
		let voiceSession: PhoneCallVoiceSession | null = null;
		let controlTimer: ReturnType<typeof setInterval> | undefined;
		let dtmfSeq = 0;
		let activeDtmfMark: string | null = null;
		let dtmfMarkTimer: ReturnType<typeof setTimeout> | undefined;
		let ended = false;
		let disposed = false;

		const cleanup = (): void => {
			if (disposed) return;
			disposed = true;
			this.#activeCalls.delete(cleanup);
			if (controlTimer) {
				clearInterval(controlTimer);
				controlTimer = undefined;
			}
			if (dtmfMarkTimer) {
				clearTimeout(dtmfMarkTimer);
				dtmfMarkTimer = undefined;
			}
			activeDtmfMark = null;
			voiceSession?.close();
			voiceSession = null;
			twilioWs?.close(1000);
		};

		const markEnded = async (
			endReason: "completed" | "callee_hangup" | "agent_hangup" | "user_hangup" | "handed_off" | "failed",
			summary?: string,
			failureMessage?: string,
		): Promise<void> => {
			if (ended || !verifiedCall) return;
			ended = true;
			await this.#store
				.updateStatus({
					callId: verifiedCall.callId,
					status: "ended",
					outcome: endReason === "failed" ? "failed" : "answered",
					endReason,
					...(summary ? { summary } : {}),
					...(failureMessage ? { failureMessage } : {}),
				})
				.catch(() => undefined);
		};

		const handleVoiceTool = async (
			call: VerifiedPhoneCallStream,
			toolCall: VoiceToolCall,
		): Promise<Record<string, unknown>> => {
			if (toolCall.name === "press_keypad") {
				const keys = normalizeDtmfKeys(String(toolCall.arguments.digits ?? ""));
				if (!keys) return { ok: false, error: "Invalid DTMF digits" };
				try {
					if (call.providerCallSid && this.#telephony.sendDtmf) {
						await this.#telephony.sendDtmf(call.providerCallSid, keys);
					} else {
						if (!twilioWs || disposed || ended || !streamSid) {
							return { ok: false, error: "Call audio stream is not active" };
						}
						const ulaw = synthesizeDtmfMuLaw(keys);
						if (ulaw.byteLength === 0) return { ok: false, error: "Invalid DTMF digits" };
						const markName = `dtmf:${++dtmfSeq}:${keys}`;
						activeDtmfMark = markName;
						if (dtmfMarkTimer) clearTimeout(dtmfMarkTimer);
						dtmfMarkTimer = setTimeout(
							() => {
								if (activeDtmfMark === markName) activeDtmfMark = null;
								dtmfMarkTimer = undefined;
							},
							Math.ceil(ulaw.byteLength / 8) + 2_000,
						);
						twilioWs.send(JSON.stringify({ event: "clear", streamSid }));
						const frameBytes = 160;
						for (let offset = 0; offset < ulaw.byteLength; offset += frameBytes) {
							const chunk = Buffer.from(ulaw.subarray(offset, Math.min(offset + frameBytes, ulaw.byteLength)));
							twilioWs.send(
								JSON.stringify({
									event: "media",
									streamSid,
									media: { payload: chunk.toString("base64") },
								}),
							);
						}
						twilioWs.send(JSON.stringify({ event: "mark", streamSid, mark: { name: markName } }));
					}
				} catch (error) {
					if (activeDtmfMark) {
						activeDtmfMark = null;
						if (dtmfMarkTimer) {
							clearTimeout(dtmfMarkTimer);
							dtmfMarkTimer = undefined;
						}
					}
					return { ok: false, error: error instanceof Error ? error.message : "Failed to send DTMF tones" };
				}
				await this.#store.appendEvent({
					callId: call.callId,
					kind: "action",
					action: "pressed",
					keys,
					atMs: Date.now(),
				});
				return { ok: true, pressed: keys };
			}
			if (toolCall.name === "present_call_question") {
				const prompt = String(toolCall.arguments.prompt ?? "").trim();
				if (!prompt) return { ok: false, error: "Prompt is required" };
				const askedBy = String(toolCall.arguments.askedBy ?? "").trim() || call.calleeName || call.toDisplay;
				const placeholder =
					typeof toolCall.arguments.placeholder === "string" ? toolCall.arguments.placeholder : undefined;
				const prefill = typeof toolCall.arguments.prefill === "string" ? toolCall.arguments.prefill : undefined;
				const timeoutSeconds =
					typeof toolCall.arguments.timeoutSeconds === "number" &&
					Number.isFinite(toolCall.arguments.timeoutSeconds)
						? Math.max(10, Math.min(120, Math.round(toolCall.arguments.timeoutSeconds)))
						: PHONE_CALL_DEFAULT_QUESTION_TIMEOUT_SECONDS;
				const created = await this.#store.askQuestion({
					callId: call.callId,
					askedBy,
					prompt,
					...(placeholder ? { placeholder } : {}),
					...(prefill ? { prefill } : {}),
					timeoutSeconds,
				});
				if (!created) return { state: "ended" };
				const deadline = Math.max(created.deadlineAtMs, Date.now() + timeoutSeconds * 1000);
				while (!disposed && !ended) {
					const polled = await this.#store.pollQuestion(created.questionId);
					if (!polled || polled.state !== "open") {
						return {
							state: polled?.state ?? "ended",
							...(polled?.answer ? { answer: polled.answer } : {}),
						};
					}
					if (Date.now() >= deadline + 1_000) return { state: "timed_out" };
					await sleep(this.#interactionPollMs);
				}
				return { state: "ended" };
			}
			if (toolCall.name === "share_phone_call_context") {
				const contextText = String(toolCall.arguments.context ?? "")
					.trim()
					.slice(0, PHONE_CALL_CONTEXT_MAX_CHARS);
				if (!contextText) return { approved: false, error: "Context text is required" };
				const timeoutSeconds =
					typeof toolCall.arguments.timeoutSeconds === "number" &&
					Number.isFinite(toolCall.arguments.timeoutSeconds)
						? Math.max(10, Math.min(120, Math.round(toolCall.arguments.timeoutSeconds)))
						: PHONE_CALL_DEFAULT_CONTEXT_TIMEOUT_SECONDS;
				const created = await this.#store.requestContext({
					callId: call.callId,
					context: contextText,
					timeoutSeconds,
				});
				if (!created) return { approved: false, status: "expired" };
				const deadline = Math.max(created.deadlineAtMs, Date.now() + timeoutSeconds * 1000);
				while (!disposed && !ended) {
					const polled = await this.#store.pollContext(created.requestId);
					if (!polled || polled.status !== "pending") {
						return {
							approved: polled?.status === "approved",
							status: polled?.status ?? "expired",
							...(polled?.status === "approved" && polled.context ? { context: polled.context } : {}),
						};
					}
					if (Date.now() >= deadline + 1_000) return { approved: false, status: "expired" };
					await sleep(this.#interactionPollMs);
				}
				return { approved: false, status: "expired" };
			}
			if (toolCall.name === "transfer_to_member") {
				if (!call.providerCallSid || !call.transferToE164) {
					return { transferred: false, reason: "No member phone number is configured for transfer" };
				}
				await this.#store.updateTransfer(call.callId, "ringing", call.transferTargetName);
				await this.#telephony.transfer(call.providerCallSid, call.transferToE164, call.callId);
				ended = true;
				cleanup();
				return { transferred: true };
			}
			if (toolCall.name === "end_phone_call") {
				const summary =
					typeof toolCall.arguments.summary === "string" ? toolCall.arguments.summary.trim() : undefined;
				await markEnded("agent_hangup", summary);
				if (call.providerCallSid) {
					await this.#telephony.hangUp(call.providerCallSid).catch(() => undefined);
				}
				cleanup();
				return { ended: true };
			}
			return { ok: false, error: `Unknown tool ${toolCall.name}` };
		};

		const startBridgeForCall = async (call: VerifiedPhoneCallStream): Promise<void> => {
			verifiedCall = call;
			await this.#store.updateStatus({ callId: call.callId, status: "in_progress" });
			const adapter = this.#adapters[call.voiceProvider] ?? this.#adapters.xai ?? this.#adapters.openai;
			if (!adapter) {
				await markEnded("failed", undefined, `Voice provider ${call.voiceProvider} is not configured`);
				cleanup();
				return;
			}
			try {
				voiceSession = await adapter.connect(call, {
					onAudioOut: (payload) => {
						if (!streamSid || !twilioWs || twilioWs.closed) return;
						twilioWs.send(JSON.stringify({ event: "media", streamSid, media: { payload } }));
					},
					onBargeIn: () => {
						if (!streamSid || !twilioWs || twilioWs.closed || activeDtmfMark) return;
						twilioWs.send(JSON.stringify({ event: "clear", streamSid }));
					},
					onTranscript: (speaker, text) => {
						void this.#store
							.appendEvent({
								callId: call.callId,
								kind: "speech",
								speaker,
								text,
								atMs: Date.now(),
							})
							.catch(() => undefined);
					},
					onConversationId: (conversationId) => {
						void this.#store
							.updateStatus({
								callId: call.callId,
								status: "in_progress",
								conversationId,
							})
							.catch(() => undefined);
					},
					onToolCall: (toolCall) => handleVoiceTool(call, toolCall),
					onClose: () => {
						if (!disposed && !ended) {
							void this.#store
								.updateStatus({ callId: call.callId, status: "in_progress", liveTranscript: "dropped" })
								.catch(() => undefined);
						}
					},
				});
			} catch (error) {
				await markEnded("failed", undefined, error instanceof Error ? error.message : "Voice connection failed");
				cleanup();
				return;
			}

			controlTimer = setInterval(() => {
				if (disposed || ended) return;
				void this.#store
					.pollControl(call.callId)
					.then(async (ctrl) => {
						if (!ctrl || disposed || ended) return;
						if (ctrl.control === "hang_up") {
							await markEnded("user_hangup");
							if (ctrl.providerCallSid ?? call.providerCallSid) {
								await this.#telephony
									.hangUp(ctrl.providerCallSid ?? call.providerCallSid!)
									.catch(() => undefined);
							}
							cleanup();
						} else if (
							ctrl.control === "transfer" &&
							ctrl.targetE164 &&
							(ctrl.providerCallSid ?? call.providerCallSid)
						) {
							ended = true;
							await this.#telephony
								.transfer(ctrl.providerCallSid ?? call.providerCallSid!, ctrl.targetE164, call.callId)
								.catch(async () => {
									await this.#store
										.updateTransfer(call.callId, "failed", ctrl.targetName)
										.catch(() => undefined);
								});
							cleanup();
						}
					})
					.catch(() => undefined);
			}, this.#controlPollMs);
		};

		const twilioWs = PhoneBridgeWebSocket.accept(req, socket, head, {
			message: (raw) => {
				const msg = parseJsonMessage(raw);
				if (!msg) return;
				const event = typeof msg.event === "string" ? msg.event : "";
				if (event === "start" && isRecord(msg.start)) {
					streamSid = typeof msg.start.streamSid === "string" ? msg.start.streamSid : "";
					const custom = isRecord(msg.start.customParameters) ? msg.start.customParameters : {};
					const callId = typeof custom.callId === "string" ? custom.callId.trim() : "";
					const streamToken = typeof custom.streamToken === "string" ? custom.streamToken.trim() : "";
					if (!callId || !streamToken) {
						cleanup();
						return;
					}
					const tokenHash = createHash("sha256").update(streamToken, "utf8").digest("hex");
					void this.#store
						.verifyStreamToken(callId, tokenHash)
						.then(async (call) => {
							if (!call || disposed) {
								cleanup();
								return;
							}
							await startBridgeForCall(call);
						})
						.catch(() => cleanup());
					return;
				}
				if (event === "media" && isRecord(msg.media) && typeof msg.media.payload === "string") {
					voiceSession?.appendAudio(msg.media.payload);
					return;
				}
				if (event === "mark" && isRecord(msg.mark) && typeof msg.mark.name === "string") {
					if (msg.mark.name === activeDtmfMark) {
						activeDtmfMark = null;
						if (dtmfMarkTimer) {
							clearTimeout(dtmfMarkTimer);
							dtmfMarkTimer = undefined;
						}
					}
					return;
				}
				if (event === "stop") {
					void markEnded("callee_hangup").finally(() => cleanup());
				}
			},
			close: () => {
				void markEnded("callee_hangup").finally(() => cleanup());
			},
		});

		if (twilioWs) this.#activeCalls.add(cleanup);
	}
}
