import { randomBytes, randomUUID } from "node:crypto";
import { constantTimeIncludes, jsonResponse, sha256Hex } from "../_shared/http-guards.ts";
import {
	buildStreamTwiml,
	buildTransferTwiml,
	extractWavWaveformPeaks,
	type PhoneRecordingUploader,
	TwilioApiError,
	type TwilioClient,
} from "../_shared/twilio.ts";

export interface QueuedPhoneCallJob {
	readonly callId: string;
	readonly companyId: string;
	readonly sessionId: string;
	readonly leaseId: string;
	readonly attemptCount: number;
	readonly toE164: string;
	readonly toDisplay: string;
	readonly calleeName?: string;
	readonly calleeKind: string;
	readonly agentName: string;
	readonly purpose: string;
	readonly instructions: string;
	readonly voiceProvider: string;
}

export interface PendingPhoneCallControl {
	readonly callId: string;
	readonly companyId: string;
	readonly providerCallSid?: string;
	readonly recordingSid?: string;
	readonly control: "hang_up" | "transfer" | "retry_recording";
	readonly targetE164?: string;
	readonly targetName?: string;
}

export interface PhoneCallDispatchStore {
	claimQueued(limit: number, leaseId: string): Promise<QueuedPhoneCallJob[]>;
	markDialing(callId: string, leaseId: string, providerCallSid: string, streamTokenHash: string): Promise<boolean>;
	failDial(callId: string, leaseId: string, message: string, retryable: boolean): Promise<void>;
	claimControls(limit: number): Promise<PendingPhoneCallControl[]>;
	requeueControl(
		callId: string,
		control: "hang_up" | "transfer" | "retry_recording",
		targetE164?: string,
		targetName?: string,
	): Promise<void>;
	updateStatusEnded(callId: string, endReason: string): Promise<void>;
	updateTransferFailed(callId: string): Promise<void>;
	updateRecording(
		callId: string,
		status: "ready" | "failed" | "unavailable",
		recordingSid?: string,
		storagePath?: string,
		mimeType?: string,
		peaks?: readonly number[],
	): Promise<void>;
}

export interface PhoneCallDispatchDeps {
	readonly keys: readonly string[];
	readonly fromNumber: string;
	readonly bridgeWsUrl: string;
	readonly webhookBaseUrl: string;
	readonly store: (secretKey: string) => PhoneCallDispatchStore;
	readonly uploader: (secretKey: string) => PhoneRecordingUploader;
	readonly twilio: TwilioClient;
	readonly batchSize?: number;
}

function presentedSecretKey(request: Request): string {
	const apikey = request.headers.get("apikey")?.trim();
	if (apikey) return apikey;
	const auth = request.headers.get("authorization")?.trim() ?? "";
	const match = /^Bearer\s+(.+)$/i.exec(auth);
	return match?.[1]?.trim() ?? "";
}

export async function handlePhoneCallDispatch(
	request: Request,
	deps: PhoneCallDispatchDeps,
): Promise<Response> {
	if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);
	const key = presentedSecretKey(request);
	if (!key || !constantTimeIncludes(deps.keys, key)) {
		return jsonResponse({ error: "Unauthorized" }, 401);
	}
	const store = deps.store(key);
	const uploader = deps.uploader(key);
	const limit = Math.max(1, Math.min(50, deps.batchSize ?? 10));
	const webhookBase = deps.webhookBaseUrl.replace(/\/+$/, "");
	const leaseId = randomUUID();

	const summary = {
		dialed: 0,
		dialFailed: 0,
		controlsHandled: 0,
		controlErrors: 0,
	};

	const jobs = await store.claimQueued(limit, leaseId);
	for (const job of jobs) {
		const streamToken = randomBytes(32).toString("hex");
		const streamTokenHash = await sha256Hex(streamToken);
		const twiml = buildStreamTwiml({
			streamUrl: deps.bridgeWsUrl,
			callId: job.callId,
			streamToken,
		});
		let created: { readonly sid: string };
		try {
			created = await deps.twilio.createCall({
				toE164: job.toE164,
				fromE164: deps.fromNumber,
				twiml,
				statusCallbackUrl: `${webhookBase}/status?callId=${encodeURIComponent(job.callId)}`,
				recordingStatusCallbackUrl: `${webhookBase}/recording?callId=${encodeURIComponent(job.callId)}`,
			});
		} catch (error) {
			const retryable = error instanceof TwilioApiError ? error.retryable : false;
			const message = error instanceof Error ? error.message : "Failed to initiate phone call";
			await store.failDial(job.callId, job.leaseId, message, retryable);
			summary.dialFailed += 1;
			continue;
		}
		let marked = false;
		try {
			marked = await store.markDialing(job.callId, job.leaseId, created.sid, streamTokenHash);
		} catch (error) {
			await deps.twilio.hangUpCall(created.sid).catch(() => undefined);
			const message = error instanceof Error ? error.message : "Failed to record dialing state";
			await store.failDial(job.callId, job.leaseId, message, false).catch(() => undefined);
			summary.dialFailed += 1;
			continue;
		}
		if (!marked) {
			await deps.twilio.hangUpCall(created.sid).catch(() => undefined);
			continue;
		}
		summary.dialed += 1;
	}

	const controls = await store.claimControls(limit);
	for (const ctrl of controls) {
		try {
			if (ctrl.control === "hang_up") {
				if (ctrl.providerCallSid) {
					await deps.twilio.hangUpCall(ctrl.providerCallSid);
				}
				await store.updateStatusEnded(ctrl.callId, "user_hangup");
				summary.controlsHandled += 1;
			} else if (ctrl.control === "transfer") {
				if (!ctrl.providerCallSid || !ctrl.targetE164) {
					await store.updateTransferFailed(ctrl.callId);
				} else {
					const encodedId = encodeURIComponent(ctrl.callId);
					const transferTwiml = buildTransferTwiml({
						transferToE164: ctrl.targetE164,
						callerId: deps.fromNumber,
						actionUrl: `${webhookBase}/transfer-status?callId=${encodedId}`,
						statusCallbackUrl: `${webhookBase}/transfer-status?callId=${encodedId}&event=answered`,
					});
					await deps.twilio.updateCallTwiml(ctrl.providerCallSid, transferTwiml);
				}
				summary.controlsHandled += 1;
			} else if (ctrl.control === "retry_recording") {
				if (!ctrl.recordingSid) {
					await store.updateRecording(ctrl.callId, "unavailable");
				} else {
					const wavBytes = await deps.twilio.downloadRecordingWav(ctrl.recordingSid);
					const peaks = extractWavWaveformPeaks(wavBytes);
					const storagePath = `${ctrl.companyId}/${ctrl.callId}.wav`;
					await uploader.upload(storagePath, wavBytes, "audio/wav");
					await store.updateRecording(ctrl.callId, "ready", ctrl.recordingSid, storagePath, "audio/wav", peaks);
				}
				summary.controlsHandled += 1;
			}
		} catch (error) {
			if (ctrl.control === "hang_up") {
				if (error instanceof TwilioApiError && error.retryable) {
					await store.requeueControl(ctrl.callId, "hang_up").catch(() => undefined);
				} else {
					await store.updateStatusEnded(ctrl.callId, "user_hangup").catch(() => undefined);
				}
			} else if (ctrl.control === "transfer") {
				await store.updateTransferFailed(ctrl.callId).catch(() => undefined);
			} else if (ctrl.control === "retry_recording") {
				await store.updateRecording(ctrl.callId, "failed", ctrl.recordingSid).catch(() => undefined);
			}
			summary.controlErrors += 1;
		}
	}

	return jsonResponse({ ok: true, ...summary });
}
