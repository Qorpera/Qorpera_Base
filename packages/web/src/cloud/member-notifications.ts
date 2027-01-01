import type { TableValue } from "@qorpera/cloud-client/interfaces";
import { CLAUDE_HOLD_REASONS } from "@qorpera/cloud-client/surfaces";
import { isRecord, POSTGRES_UUID_ANY_CASE_PATTERN } from "@qorpera/contracts";
import { type Cloud, CloudRpcError } from "./client.ts";
import { parseScopedCloudOrigin, postScopedCloudRpc } from "./scoped-rpc.ts";

const KEY_REASONS = [...CLAUDE_HOLD_REASONS, "refused"] as const;
const CLAUDE_STOPS = ["sign_in", "ended", "off"] as const;

export type MemberNotificationSubject =
	| {
			schema: "claude-routine-waits";
			claude: (typeof CLAUDE_STOPS)[number];
			title: string;
			automation: boolean;
			automationId?: string;
			over?: true;
			key?: true;
	  }
	| { schema: "claude-login-ends"; account: string | null; until: string }
	| {
			schema: "claude-key-held";
			reason: (typeof KEY_REASONS)[number];
			keyHint: string | null;
			until: string | null;
	  }
	| {
			schema: "qorpera.member-notification.provider-usage-limit/v1";
			provider: string;
			resetsAt: string | null;
			runId: string;
			connectionId: string;
			accountEmail?: string | null;
			runStopped?: true;
	  }
	| {
			schema: "qorpera.member-notification.machine-capacity/v1";
			dimension: "machines";
			ceiling: number;
			used: number;
			allocationId: string;
	  }
	| {
			schema: "qorpera.member-notification.run-no-progress/v1";
			runId: string;
			staffAgentId: string;
			sessionId: string | null;
			since: string;
			minutes: number;
			worker: boolean;
	  }
	| {
			schema: "routine-needs-model-account";
			staffAgentId: string;
			routineId: string;
			title: string;
			refused?: true;
			refusal?: string;
	  }
	| {
			schema: "qorpera.member-notification.routine-payer-changed/v1";
			routineId: string;
			routineVersion: number;
			staffAgentId: string;
			payer: "member" | "company";
			payerUserId: string | null;
			changedByUserId: string | null;
			reason: "save" | "pick";
			at: string;
	  }
	| {
			schema: "qorpera.member-notification.interface-supervision-ended/v1";
			supervisionId: string;
			tableId: string;
			key: readonly TableValue[] | null;
			supervisorUserId: string;
			reason: "withdrawn" | "released" | "gone" | "left";
			byUserId: string | null;
			at: string;
	  }
	| {
			schema: "qorpera.member-notification.good-will-card-failed/v1";
			month: string;
			dueOre: number;
			invoiceUrl: string | null;
			mine: boolean;
	  }
	| {
			schema: "qorpera.member-notification.gemini-cap-reached/v1";
			month: string;
			spendMicrodollars: number;
			monthlyCapCents: number;
			runId: string;
			sessionId: string | null;
	  };
export interface MemberNotification {
	notificationId: string;
	profileId: string;
	kind:
		| "provider_usage_limit"
		| "company_ceiling_tripped"
		| "routine_needs_model_account"
		| "claude_key_held"
		| "claude_login_ends"
		| "run_no_progress"
		| "routine_payer_changed"
		| "interface_supervision_ended"
		| "good_will_card_failed"
		| "gemini_cap_reached";
	createdAt: string;
	acknowledgedAt: string | null;
	subject: MemberNotificationSubject;
}
export interface WebMemberNotifications {
	listNotifications(signal?: AbortSignal): Promise<readonly MemberNotification[]>;
	acknowledgeNotification(notificationId: string, signal?: AbortSignal): Promise<MemberNotification>;
}

const RETIRED = new Map([
	["qorpera.member-notification.company-ceiling-tripped/v1", ["company_ceiling_tripped"]],
	["qorpera.member-notification.company-execution-stop/v1", ["company_execution_paused", "company_execution_resumed"]],
]);
const UNSHOWN = new Set(["routine_suspended"]);

const invalid = () => new Error("Company notices returned an invalid response.");
class UnknownNoticeError extends Error {}
const unknown = () => new UnknownNoticeError("Company notices returned an invalid response.");
const invalidFlag = (): never => {
	throw invalid();
};
function noticeRecord(value: unknown): Record<string, unknown> {
	if (!isRecord(value)) throw invalid();
	return value;
}
function noticeUuid(value: unknown): string {
	if (typeof value !== "string" || !POSTGRES_UUID_ANY_CASE_PATTERN.test(value)) throw invalid();
	return value;
}
function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw invalid();
	return value;
}
function email(value: unknown): string | null {
	if (
		typeof value !== "string" ||
		value.length < 1 ||
		value.length > 320 ||
		[...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
	)
		return null;
	return value;
}
function date(value: unknown): string {
	if (
		typeof value !== "string" ||
		value.length > 64 ||
		!/^\d{4}-\d{2}-\d{2}T/.test(value) ||
		!Number.isFinite(Date.parse(value))
	)
		throw invalid();
	return value;
}
function keyValues(value: unknown): TableValue[] {
	if (!Array.isArray(value) || value.length === 0 || value.length > 64) throw invalid();
	return value.map((item: unknown) => {
		if (item === null || typeof item === "string" || typeof item === "boolean") return item;
		if (typeof item === "number" && Number.isFinite(item)) return item;
		if (Array.isArray(item) && item.every((entry) => typeof entry === "string")) return item as string[];
		throw invalid();
	});
}
function retired(value: unknown, profileId: string): boolean {
	const v = noticeRecord(value);
	if (
		typeof v.kind === "string" &&
		UNSHOWN.has(v.kind) &&
		v.schema === "qorpera.member-notification/v1" &&
		v.profile_id === profileId
	) {
		noticeRecord(v.subject);
		return true;
	}
	const kinds = RETIRED.get(noticeRecord(v.subject).schema as string);
	return (
		kinds !== undefined &&
		v.schema === "qorpera.member-notification/v1" &&
		v.profile_id === profileId &&
		typeof v.kind === "string" &&
		kinds.includes(v.kind)
	);
}
function notification(value: unknown, profileId: string): MemberNotification {
	const v = noticeRecord(value),
		s = noticeRecord(v.subject);
	if (v.schema !== "qorpera.member-notification/v1" || v.profile_id !== profileId) throw invalid();
	let subject: MemberNotificationSubject;
	const kind = v.kind;
	if (kind === "routine_needs_model_account" && s.schema === undefined && (s.claude ?? null) !== null) {
		const claude = CLAUDE_STOPS.find((item) => item === s.claude);
		if (!claude) throw unknown();
		if (typeof s.title !== "string" || s.title.length > 200) throw invalid();
		subject = {
			schema: "claude-routine-waits",
			claude,
			title: s.title,
			automation: typeof s.automationId === "string",
			...(typeof s.automationId === "string" ? { automationId: s.automationId } : {}),
			...(s.over === true ? { over: true as const } : {}),
			...(s.kind === "api_key" ? { key: true as const } : {}),
		};
	} else if (kind === "claude_login_ends") {
		subject = {
			schema: "claude-login-ends",
			account: (s.account ?? null) === null ? null : email(s.account),
			until: date(s.until),
		};
	} else if (kind === "claude_key_held") {
		const reason = KEY_REASONS.find((item) => item === s.reason);
		if (!reason) throw unknown();
		subject = {
			schema: "claude-key-held",
			reason,
			keyHint: typeof s.keyHint === "string" && s.keyHint.length <= 32 ? s.keyHint : null,
			until: (s.until ?? null) === null ? null : date(s.until),
		};
	} else if (kind === "provider_usage_limit" && s.schema === "qorpera.member-notification.provider-usage-limit/v1") {
		if (typeof s.provider !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(s.provider)) throw invalid();
		subject = {
			schema: s.schema,
			provider: s.provider,
			resetsAt: s.resetsAt === null ? null : date(s.resetsAt),
			runId: noticeUuid(s.runId),
			connectionId: noticeUuid(s.connectionId),
			...(s.accountEmail === undefined ? {} : { accountEmail: email(s.accountEmail) }),
			...(v.run_stopped === true ? { runStopped: true as const } : {}),
		};
	} else if (kind === "company_ceiling_tripped" && s.schema === "qorpera.member-notification.machine-capacity/v1") {
		if (s.dimension !== "machines") throw invalid();
		subject = {
			schema: s.schema,
			dimension: s.dimension,
			ceiling: integer(s.ceiling, 1),
			used: integer(s.used),
			allocationId: noticeUuid(s.allocationId),
		};
	} else if (kind === "routine_needs_model_account" && s.schema === undefined) {
		if (typeof s.title !== "string" || s.title.length > 200) throw invalid();
		subject = {
			schema: "routine-needs-model-account",
			staffAgentId: noticeUuid(s.staffAgentId),
			routineId: noticeUuid(s.routineId),
			title: s.title,
			...(s.refused === true ? { refused: true as const } : {}),
			...(typeof s.refusal === "string" && /^[a-z_]{1,64}$/.test(s.refusal) ? { refusal: s.refusal } : {}),
		};
	} else if (kind === "run_no_progress" && s.schema === "qorpera.member-notification.run-no-progress/v1") {
		subject = {
			schema: s.schema,
			runId: noticeUuid(s.runId),
			staffAgentId: noticeUuid(s.staffAgentId),
			sessionId: s.sessionId === null ? null : noticeUuid(s.sessionId),
			since: date(s.since),
			minutes: integer(s.minutes, 1, 1440),
			worker: s.worker === undefined ? false : s.worker === true ? true : s.worker === false ? false : invalidFlag(),
		};
	} else if (kind === "routine_payer_changed" && s.schema === "qorpera.member-notification.routine-payer-changed/v1") {
		const payer = s.payer,
			reason = s.reason;
		if ((payer !== "member" && payer !== "company") || (reason !== "save" && reason !== "pick")) throw invalid();
		subject = {
			schema: s.schema,
			routineId: noticeUuid(s.routineId),
			routineVersion: integer(s.routineVersion, 1),
			staffAgentId: noticeUuid(s.staffAgentId),
			payer,
			payerUserId: payer === "member" ? noticeUuid(s.payerUserId) : s.payerUserId === null ? null : invalidFlag(),
			changedByUserId: s.changedByUserId === null ? null : noticeUuid(s.changedByUserId),
			reason,
			at: date(s.at),
		};
	} else if (
		kind === "interface_supervision_ended" &&
		s.schema === "qorpera.member-notification.interface-supervision-ended/v1"
	) {
		const reason = s.reason;
		if (reason !== "withdrawn" && reason !== "released" && reason !== "gone" && reason !== "left") throw invalid();
		subject = {
			schema: s.schema,
			supervisionId: noticeUuid(s.supervisionId),
			tableId: noticeUuid(s.tableId),
			key: s.key === null ? null : keyValues(s.key),
			supervisorUserId: noticeUuid(s.supervisorUserId),
			reason,
			byUserId: s.byUserId === null ? null : noticeUuid(s.byUserId),
			at: date(s.at),
		};
	} else if (kind === "good_will_card_failed" && s.schema === "qorpera.member-notification.good-will-card-failed/v1") {
		if (typeof s.month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(s.month) || typeof s.mine !== "boolean")
			throw invalid();
		let invoiceUrl: string | null = null;
		if (typeof s.invoiceUrl === "string") {
			try {
				if (new URL(s.invoiceUrl).origin === "https://invoice.stripe.com") invoiceUrl = s.invoiceUrl;
			} catch {
				invoiceUrl = null;
			}
		} else if (s.invoiceUrl !== null) throw invalid();
		subject = {
			schema: s.schema,
			month: s.month,
			dueOre: integer(s.dueOre),
			invoiceUrl,
			mine: s.mine,
		};
	} else if (kind === "gemini_cap_reached" && s.schema === "qorpera.member-notification.gemini-cap-reached/v1") {
		if (typeof s.month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(s.month)) throw invalid();
		subject = {
			schema: s.schema,
			month: s.month,
			spendMicrodollars: integer(s.spendMicrodollars),
			monthlyCapCents: integer(s.monthlyCapCents, 100),
			runId: noticeUuid(s.runId),
			sessionId: s.sessionId === null ? null : noticeUuid(s.sessionId),
		};
	} else throw unknown();
	return {
		notificationId: noticeUuid(v.notification_id),
		profileId,
		kind: kind as MemberNotification["kind"],
		subject,
		createdAt: date(v.created_at),
		acknowledgedAt: v.acknowledged_at === null ? null : date(v.acknowledged_at),
	};
}

function knownNotification(value: unknown, profileId: string): MemberNotification[] {
	try {
		return [notification(value, profileId)];
	} catch (error) {
		if (error instanceof UnknownNoticeError) return [];
		throw error;
	}
}

export function createWebMemberNotifications(
	cloud: Cloud,
	profileId: string,
	memberId: string,
	companySignal: AbortSignal,
	current: () => void,
): WebMemberNotifications {
	noticeUuid(profileId);
	noticeUuid(memberId);
	const origin = parseScopedCloudOrigin(
		cloud.config.projectUrl,
		() => new Error("Invalid cloud notices configuration."),
	);
	let observedNotifications = new Set<string>();
	const rpc = (method: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> =>
		postScopedCloudRpc({
			cloud,
			origin,
			memberId,
			method,
			args,
			signals: [companySignal, signal],
			timeoutMs: 10000,
			checkCurrent: current,
			authErrorMessage: "Sign in again to read company notices.",
			onStatus: (response) => {
				if (response.status === 401 || response.status === 403)
					throw new CloudRpcError(
						method,
						{ message: "You do not have permission to read this company's notices.", code: "42501" },
						response.status,
					);
				throw new Error("Company notices response was unavailable.");
			},
		}).catch((error: unknown) => {
			if (error instanceof CloudRpcError && error.denied) throw error;
			throw new Error("Company notices could not be confirmed.");
		});
	const confirm = <T>(value: T, signal?: AbortSignal): T => {
		try {
			companySignal.throwIfAborted();
			signal?.throwIfAborted();
			current();
			return value;
		} catch {
			throw new Error("Company notices could not be confirmed.");
		}
	};
	return {
		listNotifications: async (signal) => {
			const value = await rpc("qorpera_list_member_notifications", { p_profile_id: profileId, p_limit: 50 }, signal);
			if (!Array.isArray(value) || value.length > 50) throw invalid();
			const notifications = value
				.filter((v: unknown) => !retired(v, profileId))
				.flatMap((v: unknown) => knownNotification(v, profileId));
			const ids = new Set(notifications.map((v) => v.notificationId));
			if (ids.size !== notifications.length) throw invalid();
			confirm(notifications, signal);
			observedNotifications = ids;
			return notifications;
		},
		acknowledgeNotification: async (notificationId, signal) => {
			if (!observedNotifications.has(noticeUuid(notificationId)))
				throw new Error("Refresh notifications before acknowledging this item.");
			const result = notification(
				await rpc("qorpera_acknowledge_member_notification", { p_notification_id: notificationId }, signal),
				profileId,
			);
			if (result.notificationId !== notificationId || result.acknowledgedAt === null) throw invalid();
			return confirm(result, signal);
		},
	};
}
