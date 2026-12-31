import {
	formatPhoneNumberDisplay,
	isEmergencyPhoneInput,
	isPhoneNumberAllowedByAllowlist,
	isRecord,
	isUuid,
	type JsonValue,
	normalizeE164PhoneNumber,
	OPENAI_PHONE_VOICES,
	PHONE_CALL_CALLEE_KINDS,
	PHONE_CALL_POLICY_URL,
	PHONE_CALL_TERMS_URL,
	PHONE_CALL_TERMS_VERSION,
	PHONE_CALL_VOICE_PROVIDERS,
	type PhoneCallCalleeKind,
	type PhoneCallRecord,
	type PhoneCallVoiceProvider,
	parsePhoneCallRecord,
	XAI_PHONE_VOICES,
} from "@qorpera/contracts";
import { cloudActionReviewArgumentSha256 } from "./cloud-action-review.ts";
import type { CloudCompanyPathControl } from "./cloud-company-path-gateway.ts";
import {
	type CloudNativeToolBinding,
	type CloudNativeToolIdentity,
	cloudToolRequest,
	parseCloudNativeToolBinding,
} from "./cloud-native-tool-authority.ts";
import {
	CloudControlRefusalRelay,
	type CloudNativeTool,
	CloudToolArgumentRefusal,
	type CloudToolContext,
	CloudToolRefusal,
	cloudToolJsonText,
	relayControlRefusal,
} from "./cloud-native-tool-boundary.ts";
import type { CloudRuntimeToolOperation } from "./cloud-runtime-observability.ts";

const OPERATION_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,191}$/;
const LANGUAGE_TAG = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/;
const PLACE_KEYS = new Set([
	"operationKey",
	"to",
	"calleeName",
	"calleeKind",
	"purpose",
	"instructions",
	"voiceProvider",
	"voice",
	"language",
	"waitSeconds",
]);
const READ_KEYS = new Set(["callId", "waitSeconds"]);
const PLACE_MAX_WAIT_SECONDS = 600;
const PLACE_DEFAULT_WAIT_SECONDS = 300;
const READ_MAX_WAIT_SECONDS = 300;
const DEFAULT_POLL_MS = 2_000;

export const CLOUD_PLACE_PHONE_CALL_TOOL_DESCRIPTION = [
	"Place an outbound phone call on behalf of the member to a real business or consenting person.",
	"Every call asks the member for explicit confirmation on a phone call card before dialing (and on their very first call, asks them to accept phone calling terms first — if terms_accepted is returned, call place_phone_call again with the same arguments to raise the call confirmation card).",
	"Emergency numbers (such as 911, 112, 999) are blocked. Provide a valid phone number (prefer E.164 such as +14155550199 or +4512345678), a concise purpose shown on the confirmation card, and clear instructions for the live voice agent covering what to say, what information to gather, any IVR options to press, and when to ask the member or hang up.",
	"By default, place_phone_call waits up to 300 seconds for the call to finish and returns the outcome, summary, and full transcript. If stillActive is true when waitSeconds elapses, follow up with read_phone_call.",
].join("\n");

export const CLOUD_READ_PHONE_CALL_TOOL_DESCRIPTION = [
	"Read the latest live status, transcript, action notes, outcome, and summary of a phone call placed in this company by its callId.",
	"Optionally set waitSeconds (up to 300) to wait for an in-progress call to finish before returning.",
].join("\n");

export interface CloudPhoneToolsOptions {
	readonly allowlist?: string;
	readonly defaultVoiceProvider?: PhoneCallVoiceProvider;
	readonly pollIntervalMs?: number;
}

interface ParsedPlacePhoneCall {
	readonly operationKey: string;
	readonly toE164: string;
	readonly toDisplay: string;
	readonly calleeName?: string;
	readonly calleeKind: PhoneCallCalleeKind;
	readonly purpose: string;
	readonly instructions: string;
	readonly voiceProvider: PhoneCallVoiceProvider;
	readonly voice?: string;
	readonly language?: string;
	readonly waitSeconds: number;
	readonly termsAccepted?: boolean;
	readonly termsVersion?: string;
	readonly hasTransferNumber?: boolean;
	readonly transferToDisplay?: string;
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) return reject(signal.reason);
		const stop = (): void => {
			clearTimeout(timer);
			reject(signal.reason);
		};
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", stop);
			resolve();
		}, ms);
		signal.addEventListener("abort", stop, { once: true });
	});
}

function assertContext(context: CloudToolContext, identity: CloudNativeToolIdentity): void {
	if (
		context.companyId !== identity.companyId ||
		context.runId !== identity.runId ||
		(context.identity &&
			(context.identity.companyId !== identity.companyId ||
				context.identity.runId !== identity.runId ||
				context.identity.staffAgentId !== identity.staffAgentId))
	)
		throw new Error("Phone tool context mismatch");
}

function defaultVoiceProviderFromEnv(override?: PhoneCallVoiceProvider): PhoneCallVoiceProvider {
	if (override === "xai" || override === "openai") return override;
	const raw = process.env.QORPERA_PHONE_DEFAULT_VOICE_PROVIDER?.trim().toLowerCase();
	return raw === "openai" ? "openai" : "xai";
}

function formatCallToolResult(call: PhoneCallRecord): Record<string, JsonValue> {
	return {
		schema: "qorpera.phone-call-result/v1",
		callId: call.callId,
		status: call.status,
		stillActive: call.status !== "ended",
		...(call.outcome ? { outcome: call.outcome } : {}),
		...(call.endReason ? { endReason: call.endReason } : {}),
		...(call.name ? { calleeName: call.name } : {}),
		calleeKind: call.calleeKind,
		toDisplay: call.toDisplay,
		toE164: call.toE164,
		purpose: call.purpose,
		voiceProvider: call.voiceProvider,
		...(call.durationMs !== undefined ? { durationMs: call.durationMs } : {}),
		...(call.transfer ? { transfer: call.transfer as unknown as JsonValue } : {}),
		...(call.summary ? { summary: call.summary } : {}),
		...(call.failureMessage ? { failureMessage: call.failureMessage } : {}),
		transcript: call.transcript as unknown as JsonValue,
	};
}

function readCleanString(value: unknown, min: number, max: number, label: string, allowNewlines = false): string {
	if (typeof value !== "string") throw new CloudToolArgumentRefusal(`${label} must be a string`);
	const trimmed = value.trim();
	const chars = [...trimmed].length;
	if (chars < min || chars > max) {
		throw new CloudToolArgumentRefusal(`${label} must be between ${min} and ${max} characters`);
	}
	if (!allowNewlines && /[\r\n\p{Cc}]/u.test(trimmed)) {
		throw new CloudToolArgumentRefusal(`${label} must be a single line of plain text`);
	}
	if (allowNewlines && /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(trimmed)) {
		throw new CloudToolArgumentRefusal(`${label} contains invalid control characters`);
	}
	return trimmed;
}

export function cloudPhoneTools(
	binding: CloudNativeToolBinding,
	identity: CloudNativeToolIdentity,
	control: CloudCompanyPathControl,
	options: CloudPhoneToolsOptions = {},
): CloudNativeTool[] {
	const admitted = parseCloudNativeToolBinding(binding);
	const pollIntervalMs = Math.max(50, options.pollIntervalMs ?? DEFAULT_POLL_MS);
	const allowlist = options.allowlist ?? process.env.QORPERA_PHONE_ALLOWLIST ?? "*";
	const defaultProvider = defaultVoiceProviderFromEnv(options.defaultVoiceProvider);
	const refusals = new CloudControlRefusalRelay("Nobody was called.");
	let pendingTermsUserId: string | undefined;

	async function pollUntilEnded(
		call: PhoneCallRecord,
		waitSeconds: number,
		context: CloudToolContext,
	): Promise<PhoneCallRecord> {
		let current = call;
		if (waitSeconds <= 0 || current.status === "ended") return current;
		const deadline = Date.now() + waitSeconds * 1000;
		while (current.status !== "ended") {
			const remaining = deadline - Date.now();
			if (remaining <= 0) break;
			await pause(Math.min(pollIntervalMs, remaining), context.signal);
			assertContext(context, identity);
			const nextRaw = await cloudToolRequest(
				(requestSignal) =>
					control.call(
						"qorpera_get_phone_call",
						{ p_binding: admitted, p_phone_call_id: current.callId },
						requestSignal,
					),
				context.signal,
			);
			const parsed = parsePhoneCallRecord(nextRaw);
			if (parsed) current = parsed;
		}
		return current;
	}

	const placePhoneCall: CloudNativeTool = {
		name: "place_phone_call" satisfies CloudRuntimeToolOperation,
		source: "runtime",
		description: CLOUD_PLACE_PHONE_CALL_TOOL_DESCRIPTION,
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["operationKey", "to", "purpose", "instructions"],
			properties: {
				operationKey: {
					type: "string",
					pattern: OPERATION_KEY.source,
					description: "Stable key identifying this specific call so retries never dial twice.",
				},
				to: {
					type: "string",
					minLength: 7,
					maxLength: 32,
					description: "Destination phone number in E.164 format (for example +14155550199 or +4512345678).",
				},
				calleeName: {
					type: "string",
					minLength: 1,
					maxLength: 160,
					description: "Business or person name shown on the call confirmation card and transcript header.",
				},
				calleeKind: {
					type: "string",
					enum: [...PHONE_CALL_CALLEE_KINDS],
					description: "Whether the callee is a business or a person. Defaults to business.",
				},
				purpose: {
					type: "string",
					minLength: 1,
					maxLength: 400,
					description: "Short plain-language reason for the call shown on the confirmation card.",
				},
				instructions: {
					type: "string",
					minLength: 1,
					maxLength: 4000,
					description:
						"Complete instructions for the live voice agent: goal, key details to share, questions to ask, IVR menu navigation, and when to ask the member or hang up.",
				},
				voiceProvider: {
					type: "string",
					enum: [...PHONE_CALL_VOICE_PROVIDERS],
					description: "Realtime voice model provider (xai default, or openai).",
				},
				voice: {
					type: "string",
					minLength: 1,
					maxLength: 64,
					description:
						"Optional provider voice name (xai: ara, rex, sal, eve, leo; openai: alloy, ash, ballad, coral, echo, sage, shimmer, verse).",
				},
				language: {
					type: "string",
					pattern: LANGUAGE_TAG.source,
					description: "Optional BCP-47 language tag (for example en or da).",
				},
				waitSeconds: {
					type: "integer",
					minimum: 0,
					maximum: PLACE_MAX_WAIT_SECONDS,
					description: `Seconds to wait for the call to finish before returning (0 to ${PLACE_MAX_WAIT_SECONDS}, default ${PLACE_DEFAULT_WAIT_SECONDS}).`,
				},
			},
		},
		parseArguments(value) {
			if (!isRecord(value)) throw new CloudToolArgumentRefusal("place_phone_call takes a JSON object");
			if (Object.keys(value).some((key) => !PLACE_KEYS.has(key))) {
				throw new CloudToolArgumentRefusal(`place_phone_call accepts only ${[...PLACE_KEYS].join(", ")}`);
			}
			const operationKey = value.operationKey;
			if (typeof operationKey !== "string" || !OPERATION_KEY.test(operationKey)) {
				throw new CloudToolArgumentRefusal(
					"operationKey must be 1 to 192 letters, digits, dots, underscores, colons, or hyphens",
				);
			}
			const rawTo = readCleanString(value.to, 3, 32, "to");
			if (isEmergencyPhoneInput(rawTo)) {
				throw new CloudToolArgumentRefusal("Emergency phone numbers cannot be called");
			}
			const toE164 = normalizeE164PhoneNumber(rawTo);
			if (!toE164) {
				throw new CloudToolArgumentRefusal(
					"to must be a valid international phone number in E.164 format (for example +14155550199 or +4512345678)",
				);
			}
			if (!isPhoneNumberAllowedByAllowlist(toE164, allowlist)) {
				throw new CloudToolArgumentRefusal(
					"Destination phone number is not permitted by the configured phone allowlist",
				);
			}
			const calleeName =
				value.calleeName === undefined ? undefined : readCleanString(value.calleeName, 1, 160, "calleeName");
			const calleeKind = value.calleeKind === undefined ? "business" : value.calleeKind;
			if (calleeKind !== "business" && calleeKind !== "person") {
				throw new CloudToolArgumentRefusal("calleeKind must be business or person");
			}
			const purpose = readCleanString(value.purpose, 1, 400, "purpose");
			const instructions = readCleanString(value.instructions, 1, 4000, "instructions", true);
			const voiceProvider = value.voiceProvider === undefined ? defaultProvider : value.voiceProvider;
			if (voiceProvider !== "xai" && voiceProvider !== "openai") {
				throw new CloudToolArgumentRefusal("voiceProvider must be xai or openai");
			}
			let voice: string | undefined;
			if (value.voice !== undefined) {
				const candidate = readCleanString(value.voice, 1, 64, "voice").toLowerCase();
				const allowedVoices: readonly string[] =
					voiceProvider === "openai" ? OPENAI_PHONE_VOICES : XAI_PHONE_VOICES;
				if (!allowedVoices.includes(candidate)) {
					throw new CloudToolArgumentRefusal(
						`voice for ${voiceProvider} must be one of: ${allowedVoices.join(", ")}`,
					);
				}
				voice = candidate;
			}
			let language: string | undefined;
			if (value.language !== undefined) {
				const candidate = readCleanString(value.language, 2, 32, "language");
				if (!LANGUAGE_TAG.test(candidate)) {
					throw new CloudToolArgumentRefusal("language must be a valid BCP-47 language tag such as en or da");
				}
				language = candidate;
			}
			const waitSeconds = value.waitSeconds === undefined ? PLACE_DEFAULT_WAIT_SECONDS : value.waitSeconds;
			if (
				!Number.isSafeInteger(waitSeconds) ||
				(waitSeconds as number) < 0 ||
				(waitSeconds as number) > PLACE_MAX_WAIT_SECONDS
			) {
				throw new CloudToolArgumentRefusal(`waitSeconds must be an integer from 0 to ${PLACE_MAX_WAIT_SECONDS}`);
			}
			const parsed: ParsedPlacePhoneCall = {
				operationKey,
				toE164,
				toDisplay: formatPhoneNumberDisplay(toE164),
				...(calleeName ? { calleeName } : {}),
				calleeKind,
				purpose,
				instructions,
				voiceProvider,
				...(voice ? { voice } : {}),
				...(language ? { language } : {}),
				waitSeconds: waitSeconds as number,
			};
			return parsed as unknown as JsonValue;
		},
		reviewIdentity(parsed) {
			const args = isRecord(parsed) ? parsed : {};
			return args.termsAccepted === false
				? `phone-call-terms:${PHONE_CALL_TERMS_VERSION}`
				: `phone-call-confirm:${typeof args.operationKey === "string" ? args.operationKey : ""}`;
		},
		async prepare(parsed, context) {
			assertContext(context, identity);
			const args = parsed as unknown as ParsedPlacePhoneCall;
			const termsRaw = await cloudToolRequest(
				(requestSignal) =>
					control.call(
						"qorpera_check_phone_call_terms",
						{
							p_binding: admitted,
							...(pendingTermsUserId ? { p_user_id: pendingTermsUserId } : {}),
							p_call_id: args.operationKey,
						},
						requestSignal,
					),
				context.signal,
			).catch(relayControlRefusal);
			const terms = isRecord(termsRaw) ? termsRaw : {};
			const termsAccepted = terms.termsAccepted === true;
			const hasTransferNumber = terms.hasTransferNumber === true;
			const transferToDisplay = typeof terms.transferToDisplay === "string" ? terms.transferToDisplay : undefined;
			return {
				...args,
				termsAccepted,
				termsVersion: PHONE_CALL_TERMS_VERSION,
				termsUrl: PHONE_CALL_TERMS_URL,
				policyUrl: PHONE_CALL_POLICY_URL,
				hasTransferNumber,
				...(transferToDisplay ? { transferToDisplay } : {}),
			} as unknown as JsonValue;
		},
		async execute(value, context) {
			assertContext(context, identity);
			const args = value as unknown as ParsedPlacePhoneCall;
			if (!context.actionReviewId) {
				throw new CloudToolRefusal("Member confirmation on the phone call card is required before dialing");
			}
			if (args.termsAccepted === false) {
				const recordedRaw = await cloudToolRequest(
					(requestSignal) =>
						control.call(
							"qorpera_record_phone_call_terms_acceptance",
							{
								p_binding: admitted,
								p_review_id: context.actionReviewId,
								p_version: PHONE_CALL_TERMS_VERSION,
							},
							requestSignal,
						),
					context.signal,
				);
				const recorded = isRecord(recordedRaw) ? recordedRaw : {};
				pendingTermsUserId =
					typeof recorded.acceptedByUserId === "string" && isUuid(recorded.acceptedByUserId)
						? recorded.acceptedByUserId
						: undefined;
				return {
					kind: "text",
					value: cloudToolJsonText({
						schema: "qorpera.phone-call-terms-accepted/v1",
						status: "terms_accepted",
						termsVersion: PHONE_CALL_TERMS_VERSION,
						message:
							"The member accepted phone calling terms. Call place_phone_call again with the exact same arguments so the member can confirm this phone call.",
					}),
				};
			}
			const reviewArgumentSha256 = cloudActionReviewArgumentSha256(
				context.argumentSha256,
				placePhoneCall.reviewIdentity?.(value),
			);
			const placedRaw = await refusals.call(args.operationKey, () =>
				cloudToolRequest(
					(requestSignal) =>
						control.call(
							"qorpera_place_phone_call",
							{
								p_binding: admitted,
								p_call_id: args.operationKey,
								p_review_id: context.actionReviewId,
								p_request: {
									argumentSha256: reviewArgumentSha256,
									toE164: args.toE164,
									toDisplay: args.toDisplay,
									...(args.calleeName ? { calleeName: args.calleeName } : {}),
									calleeKind: args.calleeKind,
									purpose: args.purpose,
									instructions: args.instructions,
									voiceProvider: args.voiceProvider,
									...(args.voice ? { voice: args.voice } : {}),
									...(args.language ? { language: args.language } : {}),
								},
							},
							requestSignal,
						),
					context.signal,
				),
			);
			const placed = isRecord(placedRaw) ? placedRaw : {};
			if (placed.status === "terms_required") {
				pendingTermsUserId =
					typeof placed.approverUserId === "string" && isUuid(placed.approverUserId)
						? placed.approverUserId
						: undefined;
				return {
					kind: "text",
					value: cloudToolJsonText({
						schema: "qorpera.phone-call-terms-required/v1",
						status: "terms_required",
						termsVersion: PHONE_CALL_TERMS_VERSION,
						message:
							"The approving member must accept phone calling terms before dialing. Call place_phone_call again with the exact same arguments to show the terms card.",
					}),
				};
			}
			pendingTermsUserId = undefined;
			const initialCall = parsePhoneCallRecord(placed.call);
			if (!initialCall) throw new Error("Phone call response is invalid");
			const finalCall = await pollUntilEnded(initialCall, args.waitSeconds, context);
			return { kind: "text", value: cloudToolJsonText(formatCallToolResult(finalCall)) };
		},
	};

	const readPhoneCall: CloudNativeTool = {
		name: "read_phone_call" satisfies CloudRuntimeToolOperation,
		source: "runtime",
		parallelRead: true,
		description: CLOUD_READ_PHONE_CALL_TOOL_DESCRIPTION,
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["callId"],
			properties: {
				callId: {
					type: "string",
					description: "UUID of the phone call returned by place_phone_call.",
				},
				waitSeconds: {
					type: "integer",
					minimum: 0,
					maximum: READ_MAX_WAIT_SECONDS,
					description: `Optional seconds to wait for an active call to finish (0 to ${READ_MAX_WAIT_SECONDS}, default 0).`,
				},
			},
		},
		parseArguments(value) {
			if (!isRecord(value)) throw new CloudToolArgumentRefusal("read_phone_call takes a JSON object");
			if (Object.keys(value).some((key) => !READ_KEYS.has(key))) {
				throw new CloudToolArgumentRefusal("read_phone_call accepts only callId and waitSeconds");
			}
			const callId = typeof value.callId === "string" ? value.callId.trim().toLowerCase() : "";
			if (!isUuid(callId)) throw new CloudToolArgumentRefusal("callId must be a valid phone call UUID");
			const waitSeconds = value.waitSeconds === undefined ? 0 : value.waitSeconds;
			if (
				!Number.isSafeInteger(waitSeconds) ||
				(waitSeconds as number) < 0 ||
				(waitSeconds as number) > READ_MAX_WAIT_SECONDS
			) {
				throw new CloudToolArgumentRefusal(`waitSeconds must be an integer from 0 to ${READ_MAX_WAIT_SECONDS}`);
			}
			return { callId, waitSeconds: waitSeconds as number };
		},
		async execute(value, context) {
			assertContext(context, identity);
			const { callId, waitSeconds } = value as { callId: string; waitSeconds: number };
			const raw = await cloudToolRequest(
				(requestSignal) =>
					control.call("qorpera_get_phone_call", { p_binding: admitted, p_phone_call_id: callId }, requestSignal),
				context.signal,
			);
			const call = parsePhoneCallRecord(raw);
			if (!call) throw new Error("Phone call response is invalid");
			const finalCall = await pollUntilEnded(call, waitSeconds, context);
			return { kind: "text", value: cloudToolJsonText(formatCallToolResult(finalCall)) };
		},
	};

	return [placePhoneCall, readPhoneCall];
}
