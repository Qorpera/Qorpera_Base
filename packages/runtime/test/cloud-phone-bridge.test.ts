import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import {
	OpenAiRealtimeVoiceAdapter,
	PhoneCallBridgeServer,
	type PhoneCallBridgeStore,
	type VerifiedPhoneCallStream,
	XaiRealtimeVoiceAdapter,
} from "../src/cloud-phone-bridge.ts";
import { PhoneBridgeWebSocket } from "../src/cloud-phone-websocket.ts";

const CALL_ID = "14320000-0000-4000-8000-000000000401";
const COMPANY_ID = "14320000-0000-4000-8000-000000000101";
const SESSION_ID = "14320000-0000-4000-8000-000000000301";
const STREAM_TOKEN = "a".repeat(64);
const TOKEN_HASH = createHash("sha256").update(STREAM_TOKEN, "utf8").digest("hex");

function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
	const start = Date.now();
	return new Promise((resolve, reject) => {
		const check = (): void => {
			if (predicate()) {
				resolve();
				return;
			}
			if (Date.now() - start > timeoutMs) {
				reject(new Error("Timed out waiting for condition"));
				return;
			}
			setTimeout(check, 20);
		};
		check();
	});
}

describe("PhoneCallBridgeServer", () => {
	it("relays Twilio Media Streams to xAI Grok Voice, handles barge-in, transcripts, DTMF, question, context, and hangup", async () => {
		const voiceReceived: Record<string, unknown>[] = [];
		let voiceServerSocket: PhoneBridgeWebSocket | null = null;
		const mockXai = createServer();
		mockXai.on("upgrade", (req, socket, head) => {
			expect(req.headers.authorization).toBe("Bearer xai-test-key");
			voiceServerSocket = PhoneBridgeWebSocket.accept(req, socket, head, {
				message: (text) => {
					const parsed = JSON.parse(text) as Record<string, unknown>;
					voiceReceived.push(parsed);
					if (parsed.type === "session.update") {
						voiceServerSocket?.send(JSON.stringify({ type: "session.created", session: { id: "xai_conv_1" } }));
						voiceServerSocket?.send(
							JSON.stringify({
								type: "response.output_audio.delta",
								delta: Buffer.from("hello-audio").toString("base64"),
							}),
						);
						voiceServerSocket?.send(
							JSON.stringify({
								type: "response.output_audio_transcript.done",
								transcript: "Hello, calling about order 42.",
							}),
						);
						voiceServerSocket?.send(JSON.stringify({ type: "input_audio_buffer.speech_started" }));
						voiceServerSocket?.send(
							JSON.stringify({
								type: "conversation.item.input_audio_transcription.completed",
								transcript: "Please press 2 for pickup.",
							}),
						);
						voiceServerSocket?.send(
							JSON.stringify({
								type: "response.function_call_arguments.done",
								call_id: "fn_dtmf",
								name: "press_keypad",
								arguments: JSON.stringify({ digits: "2" }),
							}),
						);
						voiceServerSocket?.send(
							JSON.stringify({
								type: "response.function_call_arguments.done",
								call_id: "fn_q",
								name: "present_call_question",
								arguments: JSON.stringify({ prompt: "What pickup time?" }),
							}),
						);
						voiceServerSocket?.send(
							JSON.stringify({
								type: "response.function_call_arguments.done",
								call_id: "fn_ctx",
								name: "share_phone_call_context",
								arguments: JSON.stringify({ context: "Order 42 for Ann" }),
							}),
						);
					}
				},
				close: () => undefined,
			});
		});
		await new Promise<void>((resolve) => mockXai.listen(0, "127.0.0.1", () => resolve()));
		const xaiAddr = mockXai.address() as AddressInfo;

		const events: Array<Record<string, unknown>> = [];
		const statusUpdates: Array<Record<string, unknown>> = [];
		const hangups: string[] = [];
		let pendingControl: { callId: string; providerCallSid?: string; control: "hang_up" | "transfer" } | null = null;

		const verified: VerifiedPhoneCallStream = {
			callId: CALL_ID,
			companyId: COMPANY_ID,
			sessionId: SESSION_ID,
			providerCallSid: "CA123",
			agentName: "Co-Founder",
			calleeName: "Acme Bakery",
			calleeKind: "business",
			toE164: "+14155550199",
			toDisplay: "+1 (415) 555-0199",
			purpose: "Confirm pickup",
			instructions: "Ask when order 42 is ready",
			voiceProvider: "xai",
			voiceName: "ara",
			transferAvailable: true,
			transferToE164: "+4512345678",
			transferTargetName: "Ann",
		};

		const store: PhoneCallBridgeStore = {
			verifyStreamToken: async (id, hash) => (id === CALL_ID && hash === TOKEN_HASH ? verified : null),
			updateStatus: async (input) => {
				statusUpdates.push(input as unknown as Record<string, unknown>);
			},
			appendEvent: async (input) => {
				events.push(input as unknown as Record<string, unknown>);
			},
			askQuestion: async () => ({ questionId: "q-1", deadlineAtMs: Date.now() + 30_000 }),
			pollQuestion: async () => ({ state: "sent", answer: "3pm works" }),
			requestContext: async () => ({ requestId: "ctx-1", deadlineAtMs: Date.now() + 30_000 }),
			pollContext: async () => ({ status: "approved", context: "Order 42 for Ann (confirmed)" }),
			pollControl: async () => {
				const out = pendingControl;
				pendingControl = null;
				return out;
			},
			updateTransfer: async () => undefined,
		};

		const bridge = new PhoneCallBridgeServer({
			store,
			telephony: {
				hangUp: async (sid) => {
					hangups.push(sid);
				},
				transfer: async () => undefined,
			},
			adapters: {
				xai: new XaiRealtimeVoiceAdapter({ apiKey: "xai-test-key", url: `ws://127.0.0.1:${xaiAddr.port}` }),
			},
			controlPollMs: 60,
			interactionPollMs: 50,
		});
		const bridgeAddr = await bridge.listen(0, "127.0.0.1");

		const health = await fetch(`http://127.0.0.1:${bridgeAddr.port}/healthz`);
		expect(health.status).toBe(200);

		const twilioReceived: Record<string, unknown>[] = [];
		const twilioClient = await PhoneBridgeWebSocket.connect(
			new URL(`ws://127.0.0.1:${bridgeAddr.port}/media-stream`),
			{},
			{
				message: (text) => {
					twilioReceived.push(JSON.parse(text) as Record<string, unknown>);
				},
				close: () => undefined,
			},
		);

		twilioClient.send(
			JSON.stringify({
				event: "start",
				start: {
					streamSid: "MZ123",
					customParameters: { callId: CALL_ID, streamToken: STREAM_TOKEN },
				},
			}),
		);

		await waitFor(
			() => twilioReceived.some((m) => m.event === "media") && twilioReceived.some((m) => m.event === "clear"),
		);
		twilioClient.send(
			JSON.stringify({
				event: "media",
				media: { payload: Buffer.from("caller-ulaw").toString("base64") },
			}),
		);

		await waitFor(
			() =>
				voiceReceived.some((m) => m.type === "input_audio_buffer.append") &&
				voiceReceived.filter((m) => m.type === "conversation.item.create").length >= 3,
		);

		expect(events.some((e) => e.speaker === "agent" && e.text === "Hello, calling about order 42.")).toBe(true);
		expect(events.some((e) => e.speaker === "callee" && e.text === "Please press 2 for pickup.")).toBe(true);
		expect(events.some((e) => e.action === "pressed" && e.keys === "2")).toBe(true);
		expect(statusUpdates.some((s) => s.conversationId === "xai_conv_1")).toBe(true);

		pendingControl = { callId: CALL_ID, providerCallSid: "CA123", control: "hang_up" };
		await waitFor(() => hangups.includes("CA123"));
		expect(statusUpdates.some((s) => s.status === "ended" && s.endReason === "user_hangup")).toBe(true);

		twilioClient.close();
		await bridge.close();
		await new Promise<void>((resolve) => mockXai.close(() => resolve()));
	});

	it("connects to OpenAI Realtime with OpenAI-Beta header when voiceProvider is openai", async () => {
		let seenHeader = "";
		let seenFormat = "";
		const mockOpenAi = createServer();
		mockOpenAi.on("upgrade", (req, socket, head) => {
			seenHeader = String(req.headers["openai-beta"] ?? "");
			PhoneBridgeWebSocket.accept(req, socket, head, {
				message: (text) => {
					const parsed = JSON.parse(text) as Record<string, unknown>;
					if (parsed.type === "session.update" && parsed.session && typeof parsed.session === "object") {
						seenFormat = String((parsed.session as Record<string, unknown>).input_audio_format ?? "");
					}
				},
				close: () => undefined,
			});
		});
		await new Promise<void>((resolve) => mockOpenAi.listen(0, "127.0.0.1", () => resolve()));
		const openAiAddr = mockOpenAi.address() as AddressInfo;

		const adapter = new OpenAiRealtimeVoiceAdapter({
			apiKey: "sk-test",
			url: `ws://127.0.0.1:${openAiAddr.port}/v1/realtime?model=gpt-realtime`,
		});
		const session = await adapter.connect(
			{
				callId: CALL_ID,
				companyId: COMPANY_ID,
				sessionId: SESSION_ID,
				agentName: "Co-Founder",
				calleeKind: "business",
				toE164: "+14155550199",
				toDisplay: "+1 (415) 555-0199",
				purpose: "Test",
				instructions: "Say hi",
				voiceProvider: "openai",
				transferAvailable: false,
			},
			{
				onAudioOut: () => undefined,
				onBargeIn: () => undefined,
				onTranscript: () => undefined,
				onConversationId: () => undefined,
				onToolCall: async () => ({}),
				onClose: () => undefined,
			},
		);

		await waitFor(() => seenHeader === "realtime=v1" && seenFormat === "g711_ulaw");
		session.close();
		await new Promise<void>((resolve) => mockOpenAi.close(() => resolve()));
	});
});
