import {
	isRecord,
	type MemberPhoneSettings,
	PHONE_CALL_TERMS_VERSION,
	type PhoneCallControlAction,
	type PhoneCallRecord,
	parseMemberPhoneSettings,
	parsePhoneCallRecord,
} from "@qorpera/contracts";
import type { Cloud } from "./client.ts";

export const PHONE_RECORDINGS_BUCKET = "qorpera-phone-recordings";

export interface PhoneCallControlResult {
	readonly accepted: boolean;
	readonly call?: PhoneCallRecord;
}

export interface PhoneCallQuestionAnswerResult {
	readonly accepted: boolean;
	readonly state: string;
	readonly call?: PhoneCallRecord;
}

export interface PhoneCallContextResolutionResult {
	readonly accepted: boolean;
	readonly status: string;
	readonly call?: PhoneCallRecord;
}

export async function getMemberPhoneSettings(cloud: Cloud): Promise<MemberPhoneSettings> {
	const data = await cloud.rpc("qorpera_get_member_phone_settings");
	return parseMemberPhoneSettings(data);
}

export async function setMemberPhoneNumber(cloud: Cloud, phoneNumber: string | null): Promise<MemberPhoneSettings> {
	const data = await cloud.rpc("qorpera_set_member_phone_number", { p_phone_number: phoneNumber });
	return parseMemberPhoneSettings(data);
}

export async function acceptPhoneCallTerms(
	cloud: Cloud,
	version = PHONE_CALL_TERMS_VERSION,
): Promise<MemberPhoneSettings> {
	const data = await cloud.rpc("qorpera_accept_phone_call_terms", { p_version: version });
	return parseMemberPhoneSettings(data);
}

export async function listSessionPhoneCalls(cloud: Cloud, sessionId: string): Promise<PhoneCallRecord[]> {
	const data = await cloud.rpc("qorpera_list_session_phone_calls", { p_session_id: sessionId });
	if (!Array.isArray(data)) return [];
	return data
		.map((entry) => parsePhoneCallRecord(entry))
		.filter((entry): entry is PhoneCallRecord => entry !== undefined);
}

export async function controlPhoneCall(
	cloud: Cloud,
	callId: string,
	control: PhoneCallControlAction,
	transferPhoneNumber?: string,
): Promise<PhoneCallControlResult> {
	const data = await cloud.rpc("qorpera_control_phone_call", {
		p_call_id: callId,
		p_control: control,
		...(transferPhoneNumber ? { p_transfer_phone_number: transferPhoneNumber } : {}),
	});
	const record = isRecord(data) ? data : {};
	const call = parsePhoneCallRecord(record.call);
	return {
		accepted: record.accepted === true,
		...(call ? { call } : {}),
	};
}

export async function answerPhoneCallQuestion(
	cloud: Cloud,
	questionId: string,
	action: "send" | "skip",
	answer?: string,
): Promise<PhoneCallQuestionAnswerResult> {
	const data = await cloud.rpc("qorpera_answer_phone_call_question", {
		p_question_id: questionId,
		p_action: action,
		...(answer !== undefined ? { p_answer: answer } : {}),
	});
	const record = isRecord(data) ? data : {};
	const call = parsePhoneCallRecord(record.call);
	return {
		accepted: record.accepted === true,
		state: typeof record.state === "string" ? record.state : "open",
		...(call ? { call } : {}),
	};
}

export async function resolvePhoneCallContext(
	cloud: Cloud,
	requestId: string,
	decision: "approved" | "denied",
	context?: string,
): Promise<PhoneCallContextResolutionResult> {
	const data = await cloud.rpc("qorpera_resolve_phone_call_context", {
		p_request_id: requestId,
		p_decision: decision,
		...(context !== undefined ? { p_context: context } : {}),
	});
	const record = isRecord(data) ? data : {};
	const call = parsePhoneCallRecord(record.call);
	return {
		accepted: record.accepted === true,
		status: typeof record.status === "string" ? record.status : "pending",
		...(call ? { call } : {}),
	};
}

export async function downloadPhoneCallRecording(cloud: Cloud, storagePath: string): Promise<Blob> {
	const { data, error } = await cloud.supabase.storage.from(PHONE_RECORDINGS_BUCKET).download(storagePath);
	if (error || !data) throw new Error(error?.message || "Recording download failed");
	return data;
}
