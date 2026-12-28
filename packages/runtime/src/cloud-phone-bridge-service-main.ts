import { readFileSync } from "node:fs";
import { Pool } from "pg";
import {
	type BridgeControlCommand,
	OpenAiRealtimeVoiceAdapter,
	PhoneCallBridgeServer,
	type PhoneCallBridgeStore,
	type PhoneCallBridgeTelephony,
	type PhoneCallVoiceAdapter,
	type VerifiedPhoneCallStream,
	XaiRealtimeVoiceAdapter,
} from "./cloud-phone-bridge.ts";

function envRequired(name: string): string {
	const value = process.env[name]?.trim();
	if (!value) throw new Error(`${name} is required`);
	return value;
}

function xmlEscape(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;");
}

function createPgBridgeStore(pool: Pool): PhoneCallBridgeStore {
	return {
		async verifyStreamToken(callId, tokenHash) {
			const res = await pool.query<{ out: VerifiedPhoneCallStream | null }>(
				"select public.qorpera_phone_call_verify_stream_token($1::uuid, $2::text) as out",
				[callId, tokenHash],
			);
			return res.rows[0]?.out ?? null;
		},
		async updateStatus(input) {
			await pool.query(
				"select public.qorpera_phone_call_update_status($1::uuid, $2::text, $3::text, $4::text, $5::text, null, $6::text, $7::text, $8::text)",
				[
					input.callId,
					input.status,
					input.outcome ?? null,
					input.endReason ?? null,
					input.conversationId ?? null,
					input.summary ?? null,
					input.failureMessage ?? null,
					input.liveTranscript ?? null,
				],
			);
		},
		async appendEvent(input) {
			await pool.query(
				"select public.qorpera_phone_call_append_event($1::uuid, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8::uuid, $9::text, $10::bigint)",
				[
					input.callId,
					input.kind,
					input.speaker ?? null,
					input.action ?? null,
					input.text ?? null,
					input.keys ?? null,
					input.result ?? null,
					input.questionId ?? null,
					input.targetName ?? null,
					input.atMs ?? null,
				],
			);
		},
		async askQuestion(input) {
			const res = await pool.query<{ out: { questionId: string; deadlineAtMs: number } | null }>(
				"select public.qorpera_phone_call_ask_question($1::uuid, $2::text, $3::text, $4::text, $5::text, $6::integer) as out",
				[
					input.callId,
					input.askedBy,
					input.prompt,
					input.placeholder ?? null,
					input.prefill ?? null,
					input.timeoutSeconds ?? 45,
				],
			);
			return res.rows[0]?.out ?? null;
		},
		async pollQuestion(questionId) {
			const res = await pool.query<{ out: { state: string; answer?: string } | null }>(
				"select public.qorpera_phone_call_poll_question($1::uuid) as out",
				[questionId],
			);
			return res.rows[0]?.out ?? null;
		},
		async requestContext(input) {
			const res = await pool.query<{ out: { requestId: string; deadlineAtMs: number } | null }>(
				"select public.qorpera_phone_call_request_context($1::uuid, $2::text, $3::integer) as out",
				[input.callId, input.context, input.timeoutSeconds ?? 60],
			);
			return res.rows[0]?.out ?? null;
		},
		async pollContext(requestId) {
			const res = await pool.query<{ out: { status: string; context?: string } | null }>(
				"select public.qorpera_phone_call_poll_context($1::uuid) as out",
				[requestId],
			);
			return res.rows[0]?.out ?? null;
		},
		async pollControl(callId) {
			const res = await pool.query<{ out: BridgeControlCommand | null }>(
				"select public.qorpera_phone_call_poll_control($1::uuid) as out",
				[callId],
			);
			return res.rows[0]?.out ?? null;
		},
		async updateTransfer(callId, state, targetName) {
			await pool.query("select public.qorpera_phone_call_update_transfer($1::uuid, $2::text, $3::text)", [
				callId,
				state,
				targetName ?? null,
			]);
		},
	};
}

function createTwilioTelephony(options: {
	readonly accountSid: string;
	readonly authToken: string;
	readonly fromNumber: string;
	readonly webhookBaseUrl: string;
}): PhoneCallBridgeTelephony {
	const authHeader = `Basic ${Buffer.from(`${options.accountSid}:${options.authToken}`, "utf8").toString("base64")}`;
	const base = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(options.accountSid)}`;
	const webhookBase = options.webhookBaseUrl.replace(/\/+$/, "");

	async function postCallUpdate(callSid: string, form: URLSearchParams): Promise<void> {
		const res = await fetch(`${base}/Calls/${encodeURIComponent(callSid)}.json`, {
			method: "POST",
			headers: {
				authorization: authHeader,
				"content-type": "application/x-www-form-urlencoded",
			},
			body: form.toString(),
			redirect: "error",
		});
		if (!res.ok) throw new Error(`Twilio call update failed (${res.status})`);
	}

	return {
		async hangUp(providerCallSid) {
			await postCallUpdate(providerCallSid, new URLSearchParams({ Status: "completed" }));
		},
		async transfer(providerCallSid, targetE164, callId) {
			const encodedId = encodeURIComponent(callId);
			const actionUrl = `${webhookBase}/transfer-status?callId=${encodedId}`;
			const statusCallbackUrl = `${webhookBase}/transfer-status?callId=${encodedId}&event=answered`;
			const twiml = [
				'<?xml version="1.0" encoding="UTF-8"?>',
				"<Response>",
				`<Dial callerId="${xmlEscape(options.fromNumber)}" action="${xmlEscape(actionUrl)}" method="POST" timeout="30">`,
				`<Number statusCallback="${xmlEscape(statusCallbackUrl)}" statusCallbackEvent="answered" statusCallbackMethod="POST">${xmlEscape(targetE164)}</Number>`,
				"</Dial>",
				"</Response>",
			].join("");
			await postCallUpdate(providerCallSid, new URLSearchParams({ Twiml: twiml }));
		},
	};
}

async function main(): Promise<void> {
	const databaseUrl = envRequired("QORPERA_PHONE_BRIDGE_DATABASE_URL");
	const caPath = process.env.QORPERA_PHONE_BRIDGE_DATABASE_CA?.trim();
	const pool = new Pool({
		connectionString: databaseUrl,
		max: 16,
		...(caPath ? { ssl: { ca: readFileSync(caPath, "utf8"), rejectUnauthorized: true } } : {}),
	});

	const adapters: Partial<Record<"xai" | "openai", PhoneCallVoiceAdapter>> = {};
	const xaiKey = process.env.XAI_API_KEY?.trim();
	if (xaiKey) {
		adapters.xai = new XaiRealtimeVoiceAdapter({
			apiKey: xaiKey,
			...(process.env.XAI_REALTIME_URL?.trim() ? { url: process.env.XAI_REALTIME_URL.trim() } : {}),
		});
	}
	const openaiKey = process.env.OPENAI_API_KEY?.trim();
	if (openaiKey) {
		adapters.openai = new OpenAiRealtimeVoiceAdapter({
			apiKey: openaiKey,
			...(process.env.OPENAI_REALTIME_MODEL?.trim() ? { model: process.env.OPENAI_REALTIME_MODEL.trim() } : {}),
			...(process.env.OPENAI_REALTIME_URL?.trim() ? { url: process.env.OPENAI_REALTIME_URL.trim() } : {}),
		});
	}
	if (!adapters.xai && !adapters.openai) {
		throw new Error("At least one of XAI_API_KEY or OPENAI_API_KEY must be configured");
	}

	const telephony = createTwilioTelephony({
		accountSid: envRequired("TWILIO_ACCOUNT_SID"),
		authToken: envRequired("TWILIO_AUTH_TOKEN"),
		fromNumber: envRequired("TWILIO_FROM_NUMBER"),
		webhookBaseUrl: envRequired("QORPERA_PHONE_WEBHOOK_BASE_URL"),
	});

	const server = new PhoneCallBridgeServer({
		store: createPgBridgeStore(pool),
		telephony,
		adapters,
	});

	const host = process.env.QORPERA_PHONE_BRIDGE_HOST?.trim() || "127.0.0.1";
	const port = Number(process.env.QORPERA_PHONE_BRIDGE_PORT ?? "8790");
	const address = await server.listen(port, host);
	process.stdout.write(`qorpera-phone-call-bridge listening on ${address.address}:${address.port}\n`);

	const shutdown = (): void => {
		void server
			.close()
			.then(() => pool.end())
			.finally(() => process.exit(0));
	};
	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
}

main().catch((error: unknown) => {
	process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
	process.exit(1);
});
