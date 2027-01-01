import {
	type CreateMemberSponsorInput,
	type NativeExecutionConnections,
	type NativeMemberConnection,
	type NativeProviderAccountCredits,
	type NativeProviderLoginAuthorization,
	NativeSubscriptionControlPlane,
	type RequestSponsoredSessionTurnInput,
	type RevokeNativeProviderConnectionInput,
	type SessionTurnRequestResult,
} from "@qorpera/cloud-client/cloud-native-subscription-control";
import { readBoundedCloudResponse, withCloudDeadline } from "@qorpera/cloud-client/cloud-request";
import {
	type NativeAccountRefreshDescription,
	type NativeAccountRefreshRequest,
	nativeAccountRefreshBody,
	parseNativeAccountRefreshDescription,
	parseNativeAccountRefreshResult,
} from "@qorpera/cloud-client/native-account-refresh";
import { HttpNativeProviderIdentityBridge } from "@qorpera/cloud-client/native-provider-login";
import { type ClaudeHoldReason, claudeHoldReason, claudeKeyPayer } from "@qorpera/cloud-client/surfaces";
import { t } from "../ui/preferences.ts";
import { withAbortScopes, withScopedCloudDeadline } from "./abort-scope.ts";
import type { ChatGptPlanReturn, ChatGptPlanSignIn } from "./chatgpt-plan-sign-in.ts";
import { startsAsClaudeKey } from "./claude-key-text.ts";
import { type Cloud, CloudRpcError } from "./client.ts";
import { parseCloudConfig } from "./deployment-config.ts";
import { UUID_PATTERN } from "./parse.ts";
import { claudeCostsMoney, claudeRefused, noteClaudeLogins, parseSessionClaude, type SessionClaude } from "./payer.ts";
import { parsePlanRooms, type WebPlanShare, type WebPlanShareChoice } from "./plan-rooms.ts";
import { parseScopedCloudOrigin, postScopedCloudRpc } from "./scoped-rpc.ts";

export interface WebNativeProviderLoginInput {
	provider: "openai" | "anthropic";
	displayName: string;
	clientIdentityId: string;
	clientLoginId: string;
	clientConnectionId: string;
	yearKey?: { follows?: string };
}

export interface WebNativeProviderLogin {
	loginId: string;
	clientConnectionId: string;
	status: "awaiting_member" | "completed" | "preparing";
	interactionUrl?: string;
	userCode?: string;
	expiresAt: string;
	submitCode?: (code: string, signal?: AbortSignal) => Promise<"completed" | "saving">;
}

export interface WebClaudeLogin {
	loginId: string;
	providerAccountEmail?: string;
	createdAt: string;
	clientConnectionId: string;
	inUse?: boolean;
	needsSignIn?: boolean;
	validUntil?: string;
	otherAccount?: true;
	usedUpUntil?: string;
	kind?: "api_key" | "other";
	keyHint?: string;
	monthlyCapCents?: number | null;
	monthSpendMicrousd?: number;
	hold?: { reason: ClaudeHoldReason; until?: string };
	trouble?: ClaudeHoldReason;
	usage?: WebClaudeUsage;
	resets?: WebClaudeResets;
	lastReset?: WebClaudeLastReset;
}
export interface WebClaudeLogins {
	signInOpen: boolean;
	readable?: boolean;
	keyOpen?: boolean;
	yearKeys?: true;
	logins: readonly WebClaudeLogin[];
}

export type WebClaudeResetKind = "session" | "weekly" | "fable" | "full";
export type WebProviderCredits = NativeProviderAccountCredits;
export interface WebClaudeUsage {
	observedAt: string;
	windows: readonly {
		id: "seven_day" | "seven_day_model";
		label: string;
		usedPercent: number;
		resetAt?: string;
	}[];
	credits?: WebProviderCredits;
	limitResetAt?: string;
}
export interface WebClaudeResetEntry {
	kind: WebClaudeResetKind | null;
	left: number;
	refills: string | null;
	weekStays: string | null;
	useBy: string | null;
	usable: "now" | "at_limit";
}
export interface WebClaudeResets {
	observedAt: string;
	entries: readonly WebClaudeResetEntry[];
}
export interface WebClaudeLastReset {
	requestId: string;
	kind: WebClaudeResetKind;
	outcome: "reset" | "failed" | "unconfirmed";
	left: number | null;
	at: string;
}

const CLAUDE_RESET_KINDS: readonly WebClaudeResetKind[] = ["session", "weekly", "fable", "full"];
const instant = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));
const shortText = (value: unknown): value is string =>
	typeof value === "string" && value.length > 0 && value.length <= 120;

function parseClaudeCredits(value: unknown): WebProviderCredits | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const input = value as Record<string, unknown>;
	const amount = (raw: unknown): number | undefined =>
		typeof raw === "number" && Number.isFinite(raw) && raw >= 0 && raw <= 10_000_000 ? raw : undefined;
	const hasCredits = typeof input.hasCredits === "boolean" ? input.hasCredits : undefined;
	const unlimited = typeof input.unlimited === "boolean" ? input.unlimited : undefined;
	const balance = amount(input.balance);
	const used = amount(input.used);
	const limit = amount(input.limit);
	const currency =
		typeof input.currency === "string" && /^[A-Z]{3}$/.test(input.currency) ? input.currency : undefined;
	if (
		hasCredits === undefined &&
		unlimited === undefined &&
		balance === undefined &&
		used === undefined &&
		limit === undefined
	) {
		return undefined;
	}
	return {
		...(hasCredits !== undefined ? { hasCredits } : {}),
		...(unlimited !== undefined ? { unlimited } : {}),
		...(balance !== undefined ? { balance } : {}),
		...(used !== undefined ? { used } : {}),
		...(limit !== undefined ? { limit } : {}),
		...(currency !== undefined ? { currency } : {}),
	};
}

function parseClaudeUsage(value: unknown): WebClaudeUsage | undefined {
	const input = value as Record<string, unknown> | null;
	if (!input || typeof input !== "object" || !instant(input.observedAt) || !Array.isArray(input.windows))
		return undefined;
	const windows: WebClaudeUsage["windows"][number][] = [];
	for (const item of input.windows.slice(0, 4)) {
		const window = item as Record<string, unknown> | null;
		if (
			!window ||
			!["five_hour", "seven_day", "seven_day_model"].includes(window.id as string) ||
			!shortText(window.label) ||
			typeof window.usedPercent !== "number" ||
			!(window.usedPercent >= 0 && window.usedPercent <= 100)
		)
			return undefined;
		// WHY: Claude plans have no 5-hour limit since 20 Nov 2026; readings stored before then still name one.
		if (window.id === "five_hour") continue;
		windows.push({
			id: window.id as WebClaudeUsage["windows"][number]["id"],
			label: window.label,
			usedPercent: window.usedPercent,
			...(instant(window.resetAt) ? { resetAt: window.resetAt } : {}),
		});
	}
	const credits = parseClaudeCredits(input.credits);
	return windows.length || instant(input.limitResetAt) || credits
		? {
				observedAt: input.observedAt,
				windows,
				...(credits ? { credits } : {}),
				...(instant(input.limitResetAt) ? { limitResetAt: input.limitResetAt } : {}),
			}
		: undefined;
}

function parseClaudeResets(value: unknown): WebClaudeResets | undefined {
	const input = value as Record<string, unknown> | null;
	if (!input || typeof input !== "object" || !instant(input.observedAt) || !Array.isArray(input.entries))
		return undefined;
	const entries: WebClaudeResetEntry[] = [];
	for (const item of input.entries.slice(0, 4)) {
		const entry = item as Record<string, unknown> | null;
		if (
			!entry ||
			(entry.kind !== null && !CLAUDE_RESET_KINDS.includes(entry.kind as WebClaudeResetKind)) ||
			!Number.isSafeInteger(entry.left) ||
			(entry.left as number) < 0 ||
			(entry.usable !== "now" && entry.usable !== "at_limit")
		)
			return undefined;
		entries.push({
			kind: entry.kind as WebClaudeResetKind | null,
			left: entry.left as number,
			refills: shortText(entry.refills) ? entry.refills : null,
			weekStays: instant(entry.weekStays) ? entry.weekStays : null,
			useBy: instant(entry.useBy) ? entry.useBy : null,
			usable: entry.usable,
		});
	}
	return { observedAt: input.observedAt, entries };
}

function parseClaudeLastReset(value: unknown): WebClaudeLastReset | undefined {
	const input = value as Record<string, unknown> | null;
	if (
		!input ||
		typeof input !== "object" ||
		typeof input.requestId !== "string" ||
		!UUID_PATTERN.test(input.requestId) ||
		!CLAUDE_RESET_KINDS.includes(input.kind as WebClaudeResetKind) ||
		!["reset", "failed", "unconfirmed"].includes(input.outcome as string) ||
		!(input.left === null || (Number.isSafeInteger(input.left) && (input.left as number) >= 0)) ||
		!instant(input.at)
	)
		return undefined;
	return {
		requestId: input.requestId,
		kind: input.kind as WebClaudeResetKind,
		outcome: input.outcome as WebClaudeLastReset["outcome"],
		left: input.left as number | null,
		at: input.at,
	};
}

export class ClaudeReadNotStarted extends Error {
	constructor() {
		super("The Claude read was not started.");
	}
}

export class ClaudeCodeError extends Error {
	constructor() {
		super("The code was not accepted.");
	}
}

const CLAUDE_SIGN_IN_HOSTS = new Set(["claude.com", "claude.ai", "platform.claude.com"]);

function claudeKeyFields(entry: Record<string, unknown>): Partial<WebClaudeLogin> {
	if (entry.kind === undefined || entry.kind === null || entry.kind === "plan") return {};
	if (entry.kind !== "api_key") return { kind: "other" };
	const cents = entry.monthlyCapCents;
	const spent = entry.monthSpendMicrousd;
	const hold = entry.hold as Record<string, unknown> | null | undefined;
	const reason = hold && typeof hold === "object" ? claudeHoldReason(hold.reason) : undefined;
	const until = instant(hold?.until) ? hold.until : undefined;
	const trouble = claudeHoldReason(entry.trouble);
	return {
		kind: "api_key",
		...(claudeKeyPayer(entry).keyHint ? { keyHint: claudeKeyPayer(entry).keyHint } : {}),
		...(cents === null || (Number.isSafeInteger(cents) && (cents as number) > 0)
			? { monthlyCapCents: cents as number | null }
			: {}),
		...(Number.isSafeInteger(spent) && (spent as number) >= 0 ? { monthSpendMicrousd: spent as number } : {}),
		...(reason ? { hold: { reason, ...(until ? { until } : {}) } } : {}),
		...(reason && until ? { usedUpUntil: until } : {}),
		...(trouble ? { trouble } : {}),
	};
}

export function parseClaudeLogin(item: unknown): WebClaudeLogin {
	const entry = item as Record<string, unknown> | null;
	if (
		!entry ||
		typeof entry.loginId !== "string" ||
		!UUID_PATTERN.test(entry.loginId) ||
		typeof entry.clientConnectionId !== "string" ||
		!UUID_PATTERN.test(entry.clientConnectionId) ||
		typeof entry.createdAt !== "string" ||
		(entry.providerAccountEmail !== null && typeof entry.providerAccountEmail !== "string") ||
		(entry.usedUpUntil !== undefined &&
			entry.usedUpUntil !== null &&
			(typeof entry.usedUpUntil !== "string" || !Number.isFinite(Date.parse(entry.usedUpUntil))))
	)
		throw new Error("Invalid cloud response");
	const usage = parseClaudeUsage(entry.usage);
	const resets = parseClaudeResets(entry.resets);
	const lastReset = parseClaudeLastReset(entry.lastReset);
	return {
		loginId: entry.loginId,
		clientConnectionId: entry.clientConnectionId,
		createdAt: entry.createdAt,
		...(typeof entry.providerAccountEmail === "string" ? { providerAccountEmail: entry.providerAccountEmail } : {}),
		...(usage ? { usage } : {}),
		...(resets ? { resets } : {}),
		...(lastReset ? { lastReset } : {}),
		...(typeof entry.inUse === "boolean" ? { inUse: entry.inUse } : {}),
		...(entry.status === "needs_sign_in" ? { needsSignIn: true } : {}),
		...(instant(entry.validUntil) ? { validUntil: entry.validUntil } : {}),
		...(entry.otherAccount === true ? { otherAccount: true as const } : {}),
		...(typeof entry.usedUpUntil === "string" ? { usedUpUntil: entry.usedUpUntil } : {}),
		...claudeKeyFields(entry),
	};
}

function parseClaudeLogins(value: unknown): WebClaudeLogins {
	const input = value as Record<string, unknown> | null;
	if (!input || input.schema !== "qorpera.claude-logins/v1" || !Array.isArray(input.logins))
		throw new Error("Invalid cloud response");
	return {
		signInOpen: input.signInOpen === true,
		readable: input.readable === true,
		...(input.keyOpen === true ? { keyOpen: true } : {}),
		...(input.yearKeys === true ? { yearKeys: true as const } : {}),
		logins: input.logins.map(parseClaudeLogin),
	};
}

export type WebMemberConnection = NativeMemberConnection & {
	loginKind?: "codex" | "chatgpt_plan";
	allowAutonomous?: boolean;
	routineOfferShownAt?: string;
	recentTurns?: { refused: boolean; completed: boolean };
	loginStatus?: "active" | "needs_sign_in" | "revoked";
};
export interface WebExecutionConnections extends NativeExecutionConnections {
	connections: readonly WebMemberConnection[];
}
export interface WebAccountLogin {
	loginId: string;
	status: "active" | "needs_sign_in";
	providerAccountEmail?: string;
	companies: number;
	connectionIds: readonly string[];
}
export interface WebAccountLogins {
	enabled: boolean;
	logins: readonly WebAccountLogin[];
}

export function parseAccountLogins(value: unknown): WebAccountLogins {
	const input = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
	if (input.schema !== "qorpera.account-model-logins/v1" || !Array.isArray(input.logins))
		throw new Error("Invalid cloud response");
	const logins: WebAccountLogin[] = [];
	for (const item of input.logins) {
		const entry = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
		if (
			typeof entry.loginId !== "string" ||
			!UUID_PATTERN.test(entry.loginId) ||
			(entry.status !== "active" && entry.status !== "needs_sign_in") ||
			typeof entry.companies !== "number" ||
			!Number.isSafeInteger(entry.companies) ||
			!Array.isArray(entry.connectionIds) ||
			!entry.connectionIds.every((connection) => typeof connection === "string" && UUID_PATTERN.test(connection))
		)
			throw new Error("Invalid cloud response");
		logins.push({
			loginId: entry.loginId,
			status: entry.status,
			...(typeof entry.providerAccountEmail === "string"
				? { providerAccountEmail: entry.providerAccountEmail }
				: {}),
			companies: entry.companies,
			connectionIds: entry.connectionIds as string[],
		});
	}
	return { enabled: input.enabled === true, logins };
}

function sessionCount(value: unknown): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
		throw new Error("Invalid conversation account response.");
	return value;
}

export interface WebClaudeParallelCap {
	readonly effectiveCap: number;
	readonly globalDefaultCap: number;
	readonly overrideCap: number | null;
	readonly activeCount: number;
	readonly minCap: number;
	readonly maxCap: number;
}

function parseClaudeParallelCap(value: unknown): WebClaudeParallelCap {
	const input =
		value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
	if (!input || input.schema !== "qorpera.member-claude-parallel-cap/v1") {
		throw new Error("Invalid Claude parallel cap response.");
	}
	const whole = (value: unknown, min: number, max: number): number => {
		if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
			throw new Error("Invalid Claude parallel cap response.");
		}
		return value;
	};
	const minCap = whole(input.minCap, 1, 64);
	const maxCap = whole(input.maxCap, minCap, 64);
	const effectiveCap = whole(input.effectiveCap, minCap, maxCap);
	const globalDefaultCap = whole(input.globalDefaultCap, minCap, maxCap);
	const overrideCap = input.overrideCap === null ? null : whole(input.overrideCap, minCap, maxCap);
	const activeCount = whole(input.activeCount, 0, Number.MAX_SAFE_INTEGER);
	return { effectiveCap, globalDefaultCap, overrideCap, activeCount, minCap, maxCap };
}

export const planLogin = (connection: WebMemberConnection): boolean => connection.loginKind === "chatgpt_plan";

export interface WebNativeSubscription {
	readonly onboardingAvailable: boolean;
	beginProviderLogin(input: WebNativeProviderLoginInput, signal?: AbortSignal): Promise<WebNativeProviderLogin>;
	listConnections(signal?: AbortSignal): Promise<WebExecutionConnections>;
	refreshAccountMetadata?(signal?: AbortSignal, force?: boolean, known?: NativeExecutionConnections): Promise<void>;
	sessionClaude?(sessionId: string, signal?: AbortSignal): Promise<SessionClaude | undefined>;
	selectSessionAccount?(sessionId: string, signal?: AbortSignal): Promise<string | undefined>;
	chooseSessionAccount?(sessionId: string, connectionId: string, signal?: AbortSignal): Promise<string>;
	countSessionsOnAccount?(connectionId: string, signal?: AbortSignal): Promise<number>;
	chooseSessionsAccount?(fromConnectionId: string, connectionId: string, signal?: AbortSignal): Promise<number>;
	requestSessionTurn(input: RequestSponsoredSessionTurnInput, signal?: AbortSignal): Promise<SessionTurnRequestResult>;
	createMemberSponsor(
		input: Omit<CreateMemberSponsorInput, "profileId"> & { planLogin?: boolean },
		signal?: AbortSignal,
	): Promise<{ bindingId: string; version: number }>;
	setWorkWhileAway?(connectionId: string, on: boolean, signal?: AbortSignal): Promise<void>;
	recordRoutineOffer?(connectionId: string, signal?: AbortSignal): Promise<string>;
	chatGptPlanAvailable?(signal?: AbortSignal): Promise<boolean>;
	listClaudeLogins?(signal?: AbortSignal): Promise<WebClaudeLogins>;
	getClaudeParallelCap?(signal?: AbortSignal): Promise<WebClaudeParallelCap>;
	setClaudeParallelCap?(cap: number | null, signal?: AbortSignal): Promise<WebClaudeParallelCap>;
	listPlanRooms?(signal?: AbortSignal): Promise<readonly WebPlanShare[]>;
	setPlanShare?(loginId: string, choice: WebPlanShareChoice, signal?: AbortSignal): Promise<readonly WebPlanShare[]>;
	signOutClaude?(
		loginId: string,
		signal?: AbortSignal,
		nextLoginId?: string,
		choice?: { costsMoney?: true; none?: true },
	): Promise<void>;
	useClaude?(loginId: string, signal?: AbortSignal, costsMoney?: true): Promise<void>;
	readClaude?(
		options: { loginId: string; force?: boolean; reset?: WebClaudeResetKind },
		signal?: AbortSignal,
	): Promise<string>;
	beginChatGptPlanSignIn?(
		displayName: string,
		signal?: AbortSignal,
	): Promise<{ url: string; signIn: Omit<ChatGptPlanSignIn, "returnRoute"> }>;
	finishChatGptPlanSignIn?(outcome: ChatGptPlanReturn, signal?: AbortSignal): Promise<void>;
	revokeConnection(
		input: Omit<RevokeNativeProviderConnectionInput, "profileId">,
		signal?: AbortSignal,
	): Promise<{ connectionId: string; status: "revoked" }>;
	listAccountLogins?(signal?: AbortSignal): Promise<WebAccountLogins>;
	signOutEverywhere?(loginId: string, signal?: AbortSignal): Promise<void>;
}

export function loginsAUsageRefreshReads<T extends NativeMemberConnection>(accounts: {
	computeIdentity?: NativeExecutionConnections["computeIdentity"];
	connections: readonly T[];
}): T[] {
	if (!accounts.computeIdentity) return [];
	return accounts.connections.filter(
		(account) =>
			account.provider === "openai" &&
			account.nativeHarness === "codex-cli" &&
			account.connectionStatus === "active" &&
			account.authorizationState === "active",
	);
}
function usageStale(account: NativeMemberConnection, now: number, held: boolean): boolean {
	const usage = account.providerAccountUsage;
	if (!usage) return !held;
	if (!held) {
		const observedAt = Date.parse(usage.observedAt);
		if (!(observedAt > now - 60_000) || observedAt > now + 30_000) return true;
	}
	return usage.windows.some((window) => window.resetAt !== undefined && Date.parse(window.resetAt) <= now);
}

export class ChatGptPlanSignInError extends Error {
	readonly reason: string;
	constructor(reason: string) {
		super("ChatGPT plan sign-in did not go through.");
		this.reason = reason;
	}
}
const CONFIRM_DEADLINE_MS = 45_000;

export class PlanSwitchBusyError extends Error {
	constructor() {
		super("The ChatGPT plan switch is busy.");
	}
}

function withPlanFields(connection: NativeMemberConnection, answer: unknown): WebMemberConnection {
	const entries =
		answer && typeof answer === "object" && Array.isArray((answer as { connections?: unknown }).connections)
			? ((answer as { connections: unknown[] }).connections as unknown[])
			: [];
	const entry = entries.find(
		(item): item is Record<string, unknown> =>
			Boolean(item) &&
			typeof item === "object" &&
			(item as Record<string, unknown>).connection_id === connection.connectionId &&
			(item as Record<string, unknown>).connection_version === connection.connectionVersion,
	);
	if (!entry) return connection;
	const kind = entry.login_kind;
	const shown = entry.routine_offer_shown_at;
	const turns = entry.recent_turns;
	const refused = turns && typeof turns === "object" ? (turns as Record<string, unknown>).refused : undefined;
	const completed = turns && typeof turns === "object" ? (turns as Record<string, unknown>).completed : undefined;
	const status = entry.login_status;
	return {
		...connection,
		...(kind === "codex" || kind === "chatgpt_plan" ? { loginKind: kind } : {}),
		...(typeof entry.allow_autonomous === "boolean" ? { allowAutonomous: entry.allow_autonomous } : {}),
		...(typeof shown === "string" && Number.isFinite(Date.parse(shown)) ? { routineOfferShownAt: shown } : {}),
		...(typeof refused === "boolean" && typeof completed === "boolean"
			? { recentTurns: { refused, completed } }
			: {}),
		...(status === "active" || status === "needs_sign_in" || status === "revoked" ? { loginStatus: status } : {}),
	};
}

export function createWebNativeSubscription(
	cloud: Cloud,
	profileId: string,
	memberId: string,
	companySignal: AbortSignal,
	current: (sessionId?: string) => void,
): WebNativeSubscription {
	const origin = parseScopedCloudOrigin(
		cloud.config.projectUrl,
		() => new Error("Invalid cloud execution configuration."),
	);
	const loginBase =
		cloud.config.nativeProviderLoginUrl === undefined
			? undefined
			: parseCloudConfig(cloud.config).nativeProviderLoginUrl;
	const rpc = (method: string, args: Readonly<Record<string, unknown>>, signal?: AbortSignal, sessionId?: string) =>
		postScopedCloudRpc({
			cloud,
			origin,
			memberId,
			method,
			args,
			signals: [companySignal, signal],
			timeoutMs: 10000,
			checkCurrent: () => current(sessionId),
			authErrorMessage: "Sign in again to manage cloud execution.",
			onStatus: async (response, readError) => {
				if (response.status === 401 || response.status === 403)
					throw new CloudRpcError(
						method,
						{ message: "You do not have permission to manage this cloud execution.", code: "42501" },
						response.status,
					);
				if (method === "qorpera_begin_native_account_refresh") {
					const failure = await readError();
					if (failure.code === "55000")
						throw new CloudRpcError(
							method,
							{ message: "Account refresh is in progress", code: "55000" },
							response.status,
						);
				}
				if (method === "qorpera_request_session_turn_v2") {
					const failure = await readError();
					if (failure.code === "QRC04")
						throw new CloudRpcError(
							method,
							{ message: "Claude is not available to you in this conversation.", code: failure.code },
							response.status,
						);
				}
				if (method === "qorpera_use_claude_login" || method === "qorpera_sign_out_claude_login") {
					const failure = await readError();
					if (failure.code === "QRC05")
						throw new CloudRpcError(
							method,
							{ message: "Moving to the API key costs money.", code: failure.code },
							response.status,
						);
				}
				if (method === "qorpera_begin_claude_login_read") {
					const failure = await readError();
					if (failure.code && /^[0-9A-Z]{5}$/.test(failure.code))
						throw new CloudRpcError(
							method,
							{
								message: (failure.message ?? "").slice(0, 200),
								code: failure.code,
							},
							response.status,
						);
				}
				throw new Error("Cloud execution response was unavailable.");
			},
		}).catch((error: unknown) => {
			if (
				error instanceof CloudRpcError &&
				(error.denied ||
					claudeRefused(error) ||
					claudeCostsMoney(error) ||
					(method === "qorpera_begin_native_account_refresh" && error.code === "55000") ||
					method === "qorpera_begin_claude_login_read")
			)
				throw error;
			throw new Error("Cloud execution could not be confirmed. Refresh its status before trying again.");
		});
	const client = (signal?: AbortSignal, sessionId?: string) =>
		new NativeSubscriptionControlPlane({ rpc: (method, args) => rpc(method, args, signal, sessionId) });
	const callCloud = (name: string, args: Record<string, unknown>, signal?: AbortSignal) =>
		signal ? cloud.rpc(name, args, signal) : cloud.rpc(name, args);
	const consent = async (
		connectionId: string,
		allow: boolean,
		plan = false,
		signal?: AbortSignal,
	): Promise<number> => {
		const value = (
			plan
				? await callCloud(
						"qorpera_set_chatgpt_plan_work_while_away",
						{
							p_profile_id: profileId,
							p_connection_id: connectionId,
							p_on: allow,
						},
						signal,
					).catch((error: unknown) => {
						if (error instanceof CloudRpcError && error.code === "55P03") throw new PlanSwitchBusyError();
						throw error;
					})
				: await callCloud(
						"qorpera_consent_provider_connection_autonomous",
						{
							p_profile_id: profileId,
							p_connection_id: connectionId,
							p_allow_autonomous: allow,
						},
						signal,
					)
		) as { connection_id?: unknown; version?: unknown; allow_autonomous?: unknown } | null;
		if (
			value?.connection_id !== connectionId ||
			value.allow_autonomous !== allow ||
			!Number.isSafeInteger(value.version)
		)
			throw new Error("Invalid cloud response");
		return value.version as number;
	};
	let pendingMetadataRefresh: Promise<void> | undefined;
	let metadataAdmission:
		| { clientRequestId: string; capability: string; expiresAt: number; completed: boolean; requestId?: string }
		| undefined;
	const admit = () => {
		const bytes = crypto.getRandomValues(new Uint8Array(32));
		const capability = btoa(String.fromCharCode(...bytes))
			.replaceAll("+", "-")
			.replaceAll("/", "_")
			.replace(/=+$/, "");
		metadataAdmission = {
			clientRequestId: crypto.randomUUID(),
			capability,
			expiresAt: Date.now() + 300_000,
			completed: false,
		};
		return metadataAdmission;
	};
	return {
		onboardingAvailable: loginBase !== undefined,
		beginProviderLogin: (input, signal) => {
			const request = { ...input };
			return withScopedCloudDeadline(
				[companySignal, signal],
				async (deadline) => {
					const check = () => {
						deadline.throwIfAborted();
						current();
					};
					check();
					if (!loginBase) throw new Error("Native provider login is not configured.");
					if (
						(request.provider !== "openai" && request.provider !== "anthropic") ||
						!request.displayName.trim() ||
						request.displayName.length > 120 ||
						/[\0\r\n]/.test(request.displayName) ||
						![request.clientIdentityId, request.clientLoginId, request.clientConnectionId].every((value) =>
							UUID_PATTERN.test(value),
						)
					)
						throw new Error("Native provider login input is invalid.");
					const control = client(deadline);
					const existing = await control.listConnections(profileId);
					check();
					const identity =
						existing.computeIdentity ??
						(await control.createMemberComputeIdentity({
							profileId,
							clientIdentityId: request.clientIdentityId,
							displayName: request.displayName,
							policy: { credentialExport: false, operatorBlindnessClaimed: false },
						}));
					check();
					if (
						identity.ownerUserId !== memberId ||
						identity.ownershipKind !== "member" ||
						identity.status !== "active"
					)
						throw new Error("Native provider login identity does not match this member.");
					const harness = request.provider === "openai" ? "codex-cli" : "claude-code";
					const authorization = await control.beginNativeProviderLogin({
						profileId,
						computeIdentityId: identity.computeIdentityId,
						provider: request.provider,
						nativeHarness: harness,
						clientLoginId: request.clientLoginId,
						clientConnectionId: request.clientConnectionId,
					});
					check();
					if (
						authorization.computeIdentityId !== identity.computeIdentityId ||
						authorization.computeIdentityOwnershipKind !== "member" ||
						authorization.computeIdentityOwnerUserId !== memberId ||
						authorization.provider !== request.provider ||
						authorization.nativeHarness !== harness ||
						authorization.clientLoginId !== request.clientLoginId ||
						authorization.clientConnectionId !== request.clientConnectionId
					)
						throw new Error("Native provider login authority does not match this request.");
					if (request.yearKey) {
						await rpc(
							"qorpera_ask_claude_year_key",
							{
								p_profile_id: profileId,
								p_login_id: authorization.loginId,
								p_follows_login_id: request.yearKey.follows ?? null,
							},
							deadline,
						);
						check();
					}
					const endpoint = new URL("login", loginBase).href;
					const bridge = new HttpNativeProviderIdentityBridge(
						loginBase,
						async (url, init) => {
							const checkBridge = () => {
								check();
								init?.signal?.throwIfAborted();
							};
							checkBridge();
							if (String(url) !== endpoint || init?.method !== "POST")
								throw new Error("Unexpected native login destination.");
							const { data, error } = await cloud.supabase.auth.getSession();
							checkBridge();
							if (error || data.session?.user.id !== memberId) throw new Error("Native login account changed.");
							const response = await fetch(endpoint, {
								...init,
								credentials: "omit",
								cache: "no-store",
								redirect: "error",
							});
							try {
								checkBridge();
								if (response.status === 401 || response.status === 403)
									throw new CloudRpcError(
										"native-provider-login",
										{ message: "You do not have permission to start this provider login.", code: "42501" },
										response.status,
									);
								return response;
							} catch (error) {
								if (!response.body?.locked) void response.body?.cancel().catch(() => undefined);
								throw error;
							}
						},
						{ signal: deadline },
					);
					let prompt = await bridge.beginLogin(authorization);
					check();
					while (prompt.status === "preparing") {
						await new Promise<void>((resolve, reject) => {
							const interrupted = () => {
								clearTimeout(timer);
								reject(new Error("Provider login preparation was interrupted."));
							};
							const timer = setTimeout(() => {
								deadline.removeEventListener("abort", interrupted);
								resolve();
							}, 1000);
							deadline.addEventListener("abort", interrupted, { once: true });
						});
						check();
						prompt = await bridge.beginLogin(authorization);
						check();
					}
					if (request.provider !== "anthropic")
						return {
							...prompt,
							clientConnectionId: request.clientConnectionId,
							expiresAt: authorization.expiresAt,
						};
					if (
						prompt.status === "awaiting_member" &&
						(!prompt.interactionUrl || !CLAUDE_SIGN_IN_HOSTS.has(new URL(prompt.interactionUrl).hostname))
					)
						throw new Error("Claude sign-in did not answer with Anthropic's address.");
					const capability = authorization.capability;
					let sent = false;
					const submitCode = async (code: string, codeSignal?: AbortSignal): Promise<"completed" | "saving"> => {
						if (sent || startsAsClaudeKey(code)) throw new ClaudeCodeError();
						sent = true;
						return await withAbortScopes(
							[companySignal, codeSignal],
							async (checked) => {
								current();
								const response = await fetch(new URL("claude-code", loginBase).href, {
									method: "POST",
									headers: { authorization: `Bearer ${capability}`, "content-type": "application/json" },
									body: JSON.stringify({
										schema: "qorpera.claude-sign-in-code/v1",
										login_id: authorization.loginId,
										code,
									}),
									signal: checked,
									credentials: "omit",
									cache: "no-store",
									redirect: "error",
								});
								let value: Record<string, unknown> = {};
								try {
									const read: unknown = JSON.parse(
										new TextDecoder().decode(await readBoundedCloudResponse(response, 64 * 1024, checked)),
									);
									if (read && typeof read === "object") value = read as Record<string, unknown>;
								} catch {
								} finally {
									if (!response.body?.locked) void response.body?.cancel?.().catch(() => undefined);
								}
								current();
								if (response.status === 403 && value.schema === "qorpera.claude-sign-in-code-failed/v1")
									throw new ClaudeCodeError();
								if (
									response.status !== 200 ||
									value.login_id !== authorization.loginId ||
									(value.status !== "completed" && value.status !== "preparing")
								)
									throw new Error("The Claude sign-in could not be finished.");
								return value.status === "completed" ? "completed" : "saving";
							},
							CONFIRM_DEADLINE_MS,
						);
					};
					return {
						...prompt,
						clientConnectionId: request.clientConnectionId,
						expiresAt: authorization.expiresAt,
						...(prompt.status === "awaiting_member" ? { submitCode } : {}),
					};
				},
				120000,
			)
				.then((result) => {
					companySignal.throwIfAborted();
					signal?.throwIfAborted();
					current();
					return result;
				})
				.catch((error: unknown) => {
					if (error instanceof CloudRpcError && error.denied) throw error;
					throw new Error(
						"Provider login could not be confirmed. Refresh connections before starting a new sign-in attempt.",
					);
				});
		},
		listConnections: async (signal) => {
			let answer: unknown;
			const listed = await new NativeSubscriptionControlPlane({
				rpc: async (method, args) => {
					const value = await rpc(method, args, signal);
					if (method === "qorpera_list_member_native_execution_connections") answer = value;
					return value;
				},
			}).listConnections(profileId);
			return { ...listed, connections: listed.connections.map((connection) => withPlanFields(connection, answer)) };
		},
		refreshAccountMetadata: async (signal, force = false, known) =>
			withAbortScopes([companySignal, signal], async (checked) => {
				checked.throwIfAborted();
				current();
				if (!pendingMetadataRefresh) {
					const work = withScopedCloudDeadline(
						[companySignal],
						async (deadline) => {
							const accounts = known ?? (await client(deadline).listConnections(profileId));
							const eligible = loginsAUsageRefreshReads(accounts);
							if (!accounts.computeIdentity || !eligible.length) return;
							const held = metadataAdmission?.completed === true && metadataAdmission.expiresAt > Date.now();
							if (!force) {
								const now = Date.now();
								if (!eligible.some((account) => usageStale(account, now, held))) return;
							}
							const admission =
								!metadataAdmission || held || metadataAdmission.expiresAt <= Date.now()
									? admit()
									: metadataAdmission;
							const settle = (expiresAt: string) => {
								admission.expiresAt = Date.parse(expiresAt);
								admission.completed = true;
							};
							if (!loginBase) throw new Error("Account refresh is not configured");
							const digest = await crypto.subtle.digest(
								"SHA-256",
								new TextEncoder().encode(admission.capability),
							);
							const pause = (milliseconds: number) =>
								new Promise<void>((resolve, reject) => {
									deadline.throwIfAborted();
									const stop = () => {
										clearTimeout(timer);
										reject(new Error("Account refresh interrupted"));
									};
									const timer = setTimeout(() => {
										deadline.removeEventListener("abort", stop);
										resolve();
									}, milliseconds);
									deadline.addEventListener("abort", stop, { once: true });
								});
							const args = {
								p_profile_id: profileId,
								p_client_request_id: admission.clientRequestId,
								p_capability_sha256: Array.from(new Uint8Array(digest), (byte) =>
									byte.toString(16).padStart(2, "0"),
								).join(""),
							};
							let authority: NativeAccountRefreshDescription;
							let wait = 2000;
							let watched = false;
							let busy = false;
							for (;;) {
								const receipt = await rpc(
									"qorpera_get_native_account_refresh",
									{ p_profile_id: profileId },
									deadline,
								);
								let pending = false;
								if (receipt !== null) {
									const observed = parseNativeAccountRefreshDescription(receipt);
									if (
										observed.profileId !== profileId ||
										observed.requestedByUserId !== memberId ||
										observed.computeIdentityId !== accounts.computeIdentity.computeIdentityId
									)
										throw new Error("Account refresh authority changed");
									if (Date.parse(observed.expiresAt) > Date.now()) {
										if (observed.status === "completed" && watched) {
											settle(observed.expiresAt);
											return;
										}
										pending = observed.status !== "completed" && observed.requestId !== admission.requestId;
									}
								}
								if (pending || busy) {
									watched = true;
									busy = false;
									await pause(wait);
									wait = Math.min(Math.round(wait * 1.5), 10_000);
									if (pending) continue;
								}
								try {
									authority = parseNativeAccountRefreshDescription(
										await rpc("qorpera_begin_native_account_refresh", args, deadline),
									);
									break;
								} catch (error) {
									if (!(error instanceof CloudRpcError) || error.code !== "55000") throw error;
									watched = true;
									busy = true;
								}
							}
							if (
								authority.profileId !== profileId ||
								authority.computeIdentityId !== accounts.computeIdentity.computeIdentityId ||
								authority.requestedByUserId !== memberId ||
								Date.parse(authority.expiresAt) <= Date.now()
							)
								throw new Error("Account refresh authority changed");
							admission.expiresAt = Date.parse(authority.expiresAt);
							admission.requestId = authority.requestId;
							if (authority.status === "completed") {
								settle(authority.expiresAt);
								return;
							}
							const request: NativeAccountRefreshRequest = { ...authority, capability: admission.capability };
							const body = JSON.stringify(nativeAccountRefreshBody(request));
							let poll = 1000;
							for (;;) {
								deadline.throwIfAborted();
								current();
								const { data, error } = await cloud.supabase.auth.getSession();
								deadline.throwIfAborted();
								current();
								if (error || data.session?.user.id !== memberId)
									throw new Error("Account refresh member changed");
								const response = await fetch(new URL("account-refresh", loginBase).href, {
									method: "POST",
									headers: {
										authorization: `Bearer ${admission.capability}`,
										"content-type": "application/json",
									},
									body,
									signal: deadline,
									redirect: "error",
									cache: "no-store",
									credentials: "omit",
								});
								try {
									if (!response.ok) throw new Error("Account refresh unavailable");
									const value: unknown = JSON.parse(
										new TextDecoder("utf-8", { fatal: true }).decode(
											await readBoundedCloudResponse(response, 64 * 1024, deadline),
										),
									);
									deadline.throwIfAborted();
									current();
									if (parseNativeAccountRefreshResult(value, authority.requestId) === "completed") {
										settle(authority.expiresAt);
										return;
									}
								} finally {
									if (!response.body?.locked) void response.body?.cancel().catch(() => undefined);
								}
								await pause(poll);
								poll = Math.min(Math.round(poll * 1.5), 4000);
							}
						},
						120_000,
					).catch(() => {
						throw new Error(t("Account usage could not be refreshed. Try again shortly."));
					});
					pendingMetadataRefresh = work;
					void work
						.finally(() => {
							if (pendingMetadataRefresh === work) pendingMetadataRefresh = undefined;
						})
						.catch(() => undefined);
				}
				await withCloudDeadline(() => pendingMetadataRefresh!, 120_000, checked);
				checked.throwIfAborted();
				current();
			}),
		sessionClaude: async (sessionId, signal) => {
			if (!UUID_PATTERN.test(sessionId)) throw new Error("Invalid conversation account request.");
			const value = await rpc("qorpera_get_session_model", { p_session_id: sessionId }, signal, sessionId);
			if (!value || typeof value !== "object" || (value as Record<string, unknown>).session_id !== sessionId)
				throw new Error("Invalid conversation model response.");
			return parseSessionClaude((value as Record<string, unknown>).claude);
		},
		selectSessionAccount: async (sessionId, signal) => {
			if (!UUID_PATTERN.test(sessionId)) throw new Error("Invalid conversation account request.");
			const value = await rpc(
				"qorpera_select_member_session_account",
				{
					p_profile_id: profileId,
					p_session_id: sessionId,
				},
				signal,
				sessionId,
			);
			if (value === null) return undefined;
			if (typeof value !== "string" || !UUID_PATTERN.test(value))
				throw new Error("Invalid conversation account response.");
			return value;
		},
		chooseSessionAccount: async (sessionId, connectionId, signal) => {
			if (!UUID_PATTERN.test(sessionId) || !UUID_PATTERN.test(connectionId))
				throw new Error("Invalid conversation account request.");
			const value = await rpc(
				"qorpera_choose_member_session_account",
				{ p_profile_id: profileId, p_session_id: sessionId, p_connection_id: connectionId },
				signal,
				sessionId,
			);
			if (value !== connectionId) throw new Error("Invalid conversation account response.");
			return value;
		},
		countSessionsOnAccount: async (connectionId, signal) => {
			if (!UUID_PATTERN.test(connectionId)) throw new Error("Invalid conversation account request.");
			return sessionCount(
				await rpc(
					"qorpera_count_member_sessions_on_account",
					{ p_profile_id: profileId, p_connection_id: connectionId },
					signal,
				),
			);
		},
		chooseSessionsAccount: async (fromConnectionId, connectionId, signal) => {
			if (!UUID_PATTERN.test(fromConnectionId) || !UUID_PATTERN.test(connectionId))
				throw new Error("Invalid conversation account request.");
			return sessionCount(
				await rpc(
					"qorpera_choose_member_sessions_account",
					{ p_profile_id: profileId, p_from_connection_id: fromConnectionId, p_connection_id: connectionId },
					signal,
				),
			);
		},
		requestSessionTurn: (input, signal) => client(signal, input.sessionId).requestSessionTurn(input),
		createMemberSponsor: async ({ planLogin: plan, ...input }, signal) => {
			signal?.throwIfAborted();
			if (plan) return client(signal).createMemberSponsor({ ...input, allowAutonomous: false, profileId });
			const version = await consent(input.providerConnectionId, true, false, signal);
			return client(signal).createMemberSponsor({
				...input,
				providerConnectionVersion: version,
				allowAutonomous: true,
				profileId,
			});
		},
		setWorkWhileAway: async (connectionId, on, signal) => {
			signal?.throwIfAborted();
			const version = await consent(connectionId, on, true, signal);
			await client(signal).createMemberSponsor({
				providerConnectionId: connectionId,
				providerConnectionVersion: version,
				allowAutonomous: on,
				profileId,
			});
		},
		chatGptPlanAvailable: async (signal) => {
			signal?.throwIfAborted();
			try {
				return (await callCloud("qorpera_chatgpt_plan_available", { p_profile_id: profileId }, signal)) === true;
			} catch (error) {
				if (error instanceof CloudRpcError && error.missing) return false;
				throw error;
			}
		},
		recordRoutineOffer: async (connectionId, signal) => {
			signal?.throwIfAborted();
			const value = (await callCloud(
				"qorpera_record_chatgpt_plan_routine_offer",
				{
					p_profile_id: profileId,
					p_connection_id: connectionId,
				},
				signal,
			)) as { connection_id?: unknown; shown_at?: unknown } | null;
			if (
				value?.connection_id !== connectionId ||
				typeof value.shown_at !== "string" ||
				!Number.isFinite(Date.parse(value.shown_at))
			)
				throw new Error("Invalid cloud response");
			return value.shown_at;
		},
		beginChatGptPlanSignIn: (displayName, signal) =>
			withScopedCloudDeadline(
				[companySignal, signal],
				async (deadline) => {
					const check = () => {
						deadline.throwIfAborted();
						current();
					};
					check();
					if (!loginBase) throw new Error("Native provider login is not configured.");
					const control = client(deadline);
					const existing = await control.listConnections(profileId);
					check();
					const identity =
						existing.computeIdentity ??
						(await control.createMemberComputeIdentity({
							profileId,
							clientIdentityId: crypto.randomUUID(),
							displayName,
							policy: { credentialExport: false, operatorBlindnessClaimed: false },
						}));
					check();
					if (
						identity.ownerUserId !== memberId ||
						identity.ownershipKind !== "member" ||
						identity.status !== "active"
					)
						throw new Error("Native provider login identity does not match this member.");
					const capability = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
						.replaceAll("+", "-")
						.replaceAll("/", "_")
						.replace(/=+$/, "");
					const digest = new Uint8Array(
						await crypto.subtle.digest("SHA-256", new TextEncoder().encode(capability)),
					);
					const clientLoginId = crypto.randomUUID();
					const clientConnectionId = crypto.randomUUID();
					let begun: Record<string, unknown> | null;
					try {
						begun = (await cloud.rpc(
							"qorpera_begin_chatgpt_plan_sign_in",
							{
								p_profile_id: profileId,
								p_client_login_id: clientLoginId,
								p_client_connection_id: clientConnectionId,
								p_compute_identity_id: identity.computeIdentityId,
								p_capability_sha256: Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(""),
							},
							deadline,
						)) as Record<string, unknown> | null;
					} catch (error) {
						if (error instanceof CloudRpcError && error.code === "55000")
							throw new ChatGptPlanSignInError(
								/other ChatGPT plan/.test(error.message) ? "other_plan" : "unavailable",
							);
						throw error;
					}
					check();
					if (
						typeof begun?.login_id !== "string" ||
						!UUID_PATTERN.test(begun.login_id) ||
						begun.compute_identity_id !== identity.computeIdentityId ||
						begun.compute_identity_owner_user_id !== memberId ||
						begun.model_login_kind !== "chatgpt_plan" ||
						typeof begun.expires_at !== "string" ||
						!Number.isFinite(Date.parse(begun.expires_at))
					)
						throw new Error("ChatGPT plan sign-in authority does not match this request.");
					const authorization: NativeProviderLoginAuthorization = {
						loginId: begun.login_id,
						clientLoginId,
						clientConnectionId,
						computeIdentityId: identity.computeIdentityId,
						computeIdentityOwnershipKind: "member",
						computeIdentityOwnerUserId: memberId,
						provider: "openai",
						nativeHarness: "codex-cli",
						capability,
						expiresAt: begun.expires_at,
					};
					const endpoint = new URL("login", loginBase).href;
					const prompt = await new HttpNativeProviderIdentityBridge(
						loginBase,
						async (url, init) => {
							check();
							if (String(url) !== endpoint || init?.method !== "POST")
								throw new Error("Unexpected native login destination.");
							return fetch(endpoint, { ...init, credentials: "omit", cache: "no-store", redirect: "error" });
						},
						{ signal: deadline },
					).beginLogin(authorization);
					check();
					const url = prompt.status === "awaiting_member" ? prompt.interactionUrl : undefined;
					if (!url || new URL(url).origin !== "https://auth.openai.com")
						throw new Error("ChatGPT sign-in did not answer with OpenAI's address.");
					return {
						url,
						signIn: {
							companyId: profileId,
							memberId,
							loginId: begun.login_id,
							clientConnectionId,
							capability,
							expiresAt: begun.expires_at,
							startedAt: Date.now(),
						},
					};
				},
				120000,
			),
		finishChatGptPlanSignIn: async (outcome, signal) => {
			const signIn = outcome.signIn;
			if (outcome.outcome !== "confirm") throw new ChatGptPlanSignInError(outcome.reason ?? "provider_error");
			if (!loginBase || !outcome.confirmation || signIn.companyId !== profileId)
				throw new Error("This sign-in cannot be finished here.");
			await withAbortScopes(
				[companySignal, signal],
				async (checked) => {
					const response = await fetch(new URL("chatgpt-plan-confirm", loginBase).href, {
						method: "POST",
						headers: { authorization: `Bearer ${signIn.capability}`, "content-type": "application/json" },
						body: JSON.stringify({
							schema: "qorpera.chatgpt-plan-confirm/v1",
							login_id: signIn.loginId,
							confirmation: outcome.confirmation,
						}),
						signal: checked,
						credentials: "omit",
						cache: "no-store",
						redirect: "error",
					});
					let value: Record<string, unknown> = {};
					try {
						const read: unknown = JSON.parse(
							new TextDecoder().decode(await readBoundedCloudResponse(response, 64 * 1024, checked)),
						);
						if (read && typeof read === "object") value = read as Record<string, unknown>;
					} catch {
					} finally {
						if (!response.body?.locked) void response.body?.cancel?.().catch(() => undefined);
					}
					current();
					if (response.status === 200 && value.status === "completed" && value.login_id === signIn.loginId) return;
					throw new ChatGptPlanSignInError(
						value.schema === "qorpera.chatgpt-plan-confirm-failed/v1" && typeof value.reason === "string"
							? value.reason
							: "provider_error",
					);
				},
				CONFIRM_DEADLINE_MS,
			);
		},
		revokeConnection: (input, signal) => client(signal).revokeConnection({ ...input, profileId }),
		listClaudeLogins: async (signal) => {
			const listed = parseClaudeLogins(await rpc("qorpera_list_claude_logins", { p_profile_id: profileId }, signal));
			noteClaudeLogins(listed.logins);
			return listed;
		},
		getClaudeParallelCap: async (signal) =>
			parseClaudeParallelCap(await rpc("qorpera_get_my_claude_parallel_cap", {}, signal)),
		setClaudeParallelCap: async (cap, signal) =>
			parseClaudeParallelCap(await rpc("qorpera_set_my_claude_parallel_cap", { p_cap: cap }, signal)),
		listPlanRooms: async (signal) =>
			parsePlanRooms(await rpc("qorpera_read_plan_rooms", { p_profile_id: profileId }, signal)),
		setPlanShare: async (loginId, choice, signal) =>
			parsePlanRooms(
				await rpc(
					"qorpera_set_plan_share",
					{
						p_profile_id: profileId,
						p_login_id: loginId,
						p_share_percent: choice.sharePercent,
						p_early: choice.early,
						p_by_day: choice.byDay,
					},
					signal,
				),
			),
		readClaude: async ({ loginId, force = false, reset }, signal) =>
			withScopedCloudDeadline(
				[companySignal, signal],
				async (deadline) => {
					current();
					if (!loginBase) throw new Error("Account refresh is not configured");
					if (!UUID_PATTERN.test(loginId)) throw new Error("Invalid Claude login.");
					const capability = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
						.replaceAll("+", "-")
						.replaceAll("/", "_")
						.replace(/=+$/, "");
					const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(capability));
					const args = {
						p_profile_id: profileId,
						p_claude_login_id: loginId,
						p_client_request_id: crypto.randomUUID(),
						p_capability_sha256: Array.from(new Uint8Array(digest), (byte) =>
							byte.toString(16).padStart(2, "0"),
						).join(""),
						p_force: force,
						p_reset_kind: reset ?? null,
					};
					const pause = (milliseconds: number) =>
						new Promise<void>((resolve, reject) => {
							if (deadline.aborted) {
								reject(new Error("Claude read interrupted"));
								return;
							}
							const stop = () => {
								clearTimeout(timer);
								reject(new Error("Claude read interrupted"));
							};
							const timer = setTimeout(() => {
								deadline.removeEventListener("abort", stop);
								resolve();
							}, milliseconds);
							deadline.addEventListener("abort", stop, { once: true });
						});
					let authority: NativeAccountRefreshDescription | undefined;
					for (let wait = 1500; !authority; wait = Math.min(Math.round(wait * 1.5), 8000)) {
						try {
							authority = parseNativeAccountRefreshDescription(
								await rpc("qorpera_begin_claude_login_read", args, deadline),
							);
						} catch (error) {
							const busy =
								error instanceof CloudRpcError &&
								error.code === "55000" &&
								(!reset || error.message === "Account refresh already in progress");
							if (!busy) throw reset ? new ClaudeReadNotStarted() : error;
							await pause(wait).catch(() => {
								throw reset ? new ClaudeReadNotStarted() : new Error("Claude read interrupted");
							});
						}
					}
					if (authority.profileId !== profileId || authority.requestedByUserId !== memberId)
						throw new Error("Account refresh authority changed");
					if (authority.status === "completed") return authority.requestId;
					const body = JSON.stringify(nativeAccountRefreshBody({ ...authority, capability }));
					for (let poll = 1000; ; poll = Math.min(Math.round(poll * 1.5), 4000)) {
						current();
						const response = await fetch(new URL("account-refresh", loginBase).href, {
							method: "POST",
							headers: { authorization: `Bearer ${capability}`, "content-type": "application/json" },
							body,
							signal: deadline,
							redirect: "error",
							cache: "no-store",
							credentials: "omit",
						});
						try {
							if (response.ok) {
								const value: unknown = JSON.parse(
									new TextDecoder("utf-8", { fatal: true }).decode(
										await readBoundedCloudResponse(response, 64 * 1024, deadline),
									),
								);
								if (parseNativeAccountRefreshResult(value, authority.requestId) === "completed")
									return authority.requestId;
							}
						} finally {
							if (!response.body?.locked) void response.body?.cancel().catch(() => undefined);
						}
						await pause(poll);
					}
				},
				reset ? 120_000 : 60_000,
			),
		useClaude: async (loginId, signal, costsMoney) => {
			if (!UUID_PATTERN.test(loginId)) throw new Error("Invalid Claude login.");
			const value = (await rpc(
				"qorpera_use_claude_login",
				{ p_login_id: loginId, ...(costsMoney ? { p_costs_money: true } : {}) },
				signal,
			)) as {
				loginId?: unknown;
			} | null;
			if (value?.loginId !== loginId) throw new Error("Invalid cloud response");
		},
		signOutClaude: async (loginId, signal, nextLoginId, choice) => {
			if (!UUID_PATTERN.test(loginId) || (nextLoginId !== undefined && !UUID_PATTERN.test(nextLoginId)))
				throw new Error("Invalid Claude login.");
			const value = (await rpc(
				"qorpera_sign_out_claude_login",
				{
					p_login_id: loginId,
					...(nextLoginId ? { p_next_login_id: nextLoginId } : {}),
					...(choice?.costsMoney ? { p_costs_money: true } : {}),
					...(choice?.none ? { p_none: true } : {}),
				},
				signal,
			)) as {
				loginId?: unknown;
				status?: unknown;
			} | null;
			if (value?.loginId !== loginId || value.status !== "revoked") throw new Error("Invalid cloud response");
		},
		listAccountLogins: async (signal) =>
			parseAccountLogins(await rpc("qorpera_list_account_model_logins", { p_profile_id: profileId }, signal)),
		signOutEverywhere: async (loginId, signal) => {
			if (!UUID_PATTERN.test(loginId)) throw new Error("Invalid account login.");
			const value = (await rpc("qorpera_sign_out_account_model_login", { p_login_id: loginId }, signal)) as {
				loginId?: unknown;
				status?: unknown;
			} | null;
			if (value?.loginId !== loginId || value.status !== "revoked") throw new Error("Invalid cloud response");
		},
	};
}
