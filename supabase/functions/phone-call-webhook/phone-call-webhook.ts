import { jsonResponse, readBoundedText } from "../_shared/http-guards.ts";
import {
	extractWavWaveformPeaks,
	type PhoneRecordingUploader,
	type TwilioClient,
	verifyTwilioSignature,
} from "../_shared/twilio.ts";

export interface WebhookPhoneCallRow {
	readonly callId: string;
	readonly companyId: string;
	readonly sessionId: string;
	readonly providerCallSid?: string;
	readonly status: string;
	readonly transferTargetName?: string;
}

export interface PhoneCallWebhookStore {
	getCall(callId: string): Promise<WebhookPhoneCallRow | null>;
	updateStatus(input: {
		readonly callId: string;
		readonly status: "dialing" | "in_progress" | "ended";
		readonly outcome?: "answered" | "no_answer" | "failed";
		readonly endReason?: "completed" | "callee_hangup" | "agent_hangup" | "user_hangup" | "handed_off" | "timeout" | "failed";
		readonly durationMs?: number;
		readonly failureMessage?: string;
	}): Promise<void>;
	updateTransfer(callId: string, state: "ringing" | "answered" | "failed", targetName?: string): Promise<void>;
	updateRecording(input: {
		readonly callId: string;
		readonly status: "processing" | "ready" | "unavailable" | "failed";
		readonly recordingSid?: string;
		readonly storagePath?: string;
		readonly mimeType?: string;
		readonly peaks?: readonly number[];
	}): Promise<void>;
}

export interface PhoneCallWebhookDeps {
	readonly authToken: string;
	readonly publicBaseUrl: string;
	readonly store: PhoneCallWebhookStore;
	readonly twilio: Pick<TwilioClient, "downloadRecordingWav">;
	readonly uploader: PhoneRecordingUploader;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function twimlResponse(xml: string, status = 200): Response {
	return new Response(xml, {
		status,
		headers: {
			"content-type": "text/xml; charset=utf-8",
			"cache-control": "no-store",
		},
	});
}

function parseFormBody(raw: string): Record<string, string> {
	const params: Record<string, string> = {};
	const search = new URLSearchParams(raw);
	for (const [key, value] of search.entries()) {
		params[key] = value;
	}
	return params;
}

function routeName(pathname: string): "status" | "transfer-status" | "recording" | null {
	const clean = pathname.replace(/\/+$/, "");
	if (clean.endsWith("/status")) return "status";
	if (clean.endsWith("/transfer-status")) return "transfer-status";
	if (clean.endsWith("/recording")) return "recording";
	return null;
}

function canonicalWebhookUrl(publicBaseUrl: string, requestUrl: URL, route: string): string {
	return `${publicBaseUrl.replace(/\/+$/, "")}/${route}${requestUrl.search}`;
}

export async function handlePhoneCallWebhook(
	request: Request,
	deps: PhoneCallWebhookDeps,
): Promise<Response> {
	if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);
	const requestUrl = new URL(request.url);
	const route = routeName(requestUrl.pathname);
	if (!route) return jsonResponse({ error: "Not found" }, 404);
	const callId = requestUrl.searchParams.get("callId")?.trim() ?? "";
	if (!callId || !UUID_PATTERN.test(callId)) return jsonResponse({ error: "Invalid callId" }, 400);

	const rawBody = await readBoundedText(request, 256 * 1024);
	const params = parseFormBody(rawBody);
	const signature = request.headers.get("x-twilio-signature");
	const expectedUrl = canonicalWebhookUrl(deps.publicBaseUrl, requestUrl, route);
	if (!verifyTwilioSignature(deps.authToken, expectedUrl, params, signature)) {
		return jsonResponse({ error: "Invalid Twilio signature" }, 403);
	}

	const call = await deps.store.getCall(callId);
	if (!call) return jsonResponse({ error: "Call not found" }, 404);
	const isTransferAnsweredCallback =
		route === "transfer-status" && requestUrl.searchParams.get("event") === "answered";
	const callSid = isTransferAnsweredCallback
		? (params.ParentCallSid?.trim() || params.CallSid?.trim())
		: params.CallSid?.trim();
	if (call.providerCallSid && callSid && call.providerCallSid !== callSid) {
		return jsonResponse({ error: "Call SID mismatch" }, 403);
	}

	if (route === "status") {
		const rawStatus = (params.CallStatus ?? "").trim().toLowerCase();
		const durationSec = Number(params.CallDuration ?? params.Duration ?? "");
		const durationMs =
			Number.isFinite(durationSec) && durationSec >= 0 ? Math.round(durationSec * 1000) : undefined;
		if (rawStatus === "queued" || rawStatus === "initiated" || rawStatus === "ringing") {
			await deps.store.updateStatus({ callId, status: "dialing" });
		} else if (rawStatus === "in-progress") {
			await deps.store.updateStatus({ callId, status: "in_progress" });
		} else if (rawStatus === "completed") {
			await deps.store.updateStatus({
				callId,
				status: "ended",
				outcome: "answered",
				endReason: "completed",
				...(durationMs !== undefined ? { durationMs } : {}),
			});
		} else if (rawStatus === "no-answer" || rawStatus === "busy") {
			await deps.store.updateStatus({
				callId,
				status: "ended",
				outcome: "no_answer",
				endReason: "timeout",
				durationMs: 0,
			});
		} else if (rawStatus === "canceled") {
			await deps.store.updateStatus({
				callId,
				status: "ended",
				outcome: "failed",
				endReason: "user_hangup",
				durationMs: 0,
			});
		} else if (rawStatus === "failed") {
			await deps.store.updateStatus({
				callId,
				status: "ended",
				outcome: "failed",
				endReason: "failed",
				durationMs: 0,
				failureMessage: params.ErrorMessage?.trim() || "Call failed to connect",
			});
		}
		return jsonResponse({ ok: true });
	}

	if (route === "transfer-status") {
		if (isTransferAnsweredCallback) {
			const legStatus = (params.CallStatus ?? "").trim().toLowerCase();
			if (legStatus === "in-progress" || legStatus === "answered") {
				await deps.store.updateTransfer(callId, "answered", call.transferTargetName);
			}
			return jsonResponse({ ok: true });
		}
		const dialStatus = (params.DialCallStatus ?? "").trim().toLowerCase();
		if (dialStatus === "completed" || dialStatus === "answered") {
			await deps.store.updateTransfer(callId, "answered", call.transferTargetName);
			await deps.store.updateStatus({
				callId,
				status: "ended",
				outcome: "answered",
				endReason: "handed_off",
			});
			return twimlResponse('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
		}
		await deps.store.updateTransfer(callId, "failed", call.transferTargetName);
		return twimlResponse(
			'<?xml version="1.0" encoding="UTF-8"?><Response><Say>Sorry, we could not connect the transfer right now.</Say><Hangup/></Response>',
		);
	}

	const recordingStatus = (params.RecordingStatus ?? "").trim().toLowerCase();
	const recordingSid = params.RecordingSid?.trim() || undefined;
	if (recordingStatus === "absent" || recordingStatus === "failed") {
		await deps.store.updateRecording({
			callId,
			status: recordingStatus === "absent" ? "unavailable" : "failed",
			...(recordingSid ? { recordingSid } : {}),
		});
		return jsonResponse({ ok: true });
	}
	if (recordingStatus === "completed" && recordingSid) {
		try {
			const wavBytes = await deps.twilio.downloadRecordingWav(recordingSid);
			const peaks = extractWavWaveformPeaks(wavBytes);
			const storagePath = `${call.companyId}/${callId}.wav`;
			await deps.uploader.upload(storagePath, wavBytes, "audio/wav");
			await deps.store.updateRecording({
				callId,
				status: "ready",
				recordingSid,
				storagePath,
				mimeType: "audio/wav",
				peaks,
			});
		} catch {
			await deps.store.updateRecording({
				callId,
				status: "failed",
				recordingSid,
			});
		}
	}
	return jsonResponse({ ok: true });
}
