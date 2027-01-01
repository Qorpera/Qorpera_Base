import type { NativeMemberConnection } from "@qorpera/cloud-client/cloud-native-subscription-control";
import type { ClaudeHoldReason } from "@qorpera/cloud-client/surfaces";
import {
	type ChatGptPlanReturn,
	forgetChatGptPlanSignIn,
	keepChatGptPlanSignIn,
} from "../../cloud/chatgpt-plan-sign-in.ts";
import {
	type ClaudeKeyRefusal,
	ClaudeKeyRefusedError,
	type ClaudeKeySave,
	type WebClaudeKey,
} from "../../cloud/claude-key.ts";
import { startsAsClaudeKey } from "../../cloud/claude-key-text.ts";
import { CloudRpcError } from "../../cloud/client.ts";
import type { WebDefaultModels } from "../../cloud/default-models.ts";
import { formatUsdCents, formatUsdMicrodollars } from "../../cloud/gemini-key.ts";
import {
	ChatGptPlanSignInError,
	ClaudeCodeError,
	ClaudeReadNotStarted,
	loginsAUsageRefreshReads,
	PlanSwitchBusyError,
	planLogin,
	type WebAccountLogin,
	type WebClaudeLogin,
	type WebClaudeLogins,
	type WebClaudeParallelCap,
	type WebClaudeResetEntry,
	type WebClaudeResetKind,
	type WebClaudeUsage,
	type WebExecutionConnections,
	type WebMemberConnection,
	type WebNativeProviderLogin,
	type WebNativeSubscription,
	type WebProviderCredits,
} from "../../cloud/native-subscription.ts";
import { claudeCostsMoney, paysWithClaudeKey } from "../../cloud/payer.ts";
import type { WebPlanShare, WebPlanShareChoice } from "../../cloud/plan-rooms.ts";
import { claudeCosts, claudeHoldText, claudeName } from "../../ui/claude-words.ts";
import { companyInSentence } from "../../ui/company-name.ts";
import { button, fmtDate, fmtTime, h, replace } from "../../ui/dom.ts";
import { presentationLocale, t } from "../../ui/preferences.ts";
import { ClaudeKeyForm, limitNeeded, MonthlyLimit, useClaudeByDefault } from "./settings-claude-key.ts";
import { planRoomRows, planSumRow } from "./settings-plan-room.ts";

export type ConnectionsClient = Pick<
	WebNativeSubscription,
	"listConnections" | "revokeConnection" | "createMemberSponsor"
> &
	Partial<
		Pick<
			WebNativeSubscription,
			| "onboardingAvailable"
			| "beginProviderLogin"
			| "refreshAccountMetadata"
			| "setWorkWhileAway"
			| "chatGptPlanAvailable"
			| "beginChatGptPlanSignIn"
			| "finishChatGptPlanSignIn"
			| "listAccountLogins"
			| "signOutEverywhere"
			| "listClaudeLogins"
			| "getClaudeParallelCap"
			| "setClaudeParallelCap"
			| "listPlanRooms"
			| "setPlanShare"
			| "signOutClaude"
			| "readClaude"
			| "useClaude"
		>
	>;

export interface ClaudeKeyAccess {
	readonly client: WebClaudeKey;
	readonly defaults: WebDefaultModels;
}

export type Provider = "openai" | "anthropic";
const PROVIDERS: ReadonlyArray<{ id: Provider; label: string; logo: string }> = [
	{ id: "openai", label: "ChatGPT / Codex", logo: "provider-openai.svg" },
	{ id: "anthropic", label: "Claude", logo: "provider-claude.svg" },
];
const WATCH_MS = 2000;
const USAGE_FRESH_MS = 5 * 60_000;
const UPDATED_MS = 2000;
const YEAR_KEY_RENEW_MS = 30 * 24 * 60 * 60_000;
const ENABLE_RETRY_DELAYS_MS = [5_000, 15_000, 45_000] as const;

function reconcileChildren(parent: HTMLElement, desired: readonly HTMLElement[]): void {
	const keep = new Set<ChildNode>(desired);
	for (const child of [...parent.childNodes]) {
		if (!keep.has(child)) child.remove();
	}
	for (let index = desired.length - 1; index >= 0; index -= 1) {
		const node = desired[index]!;
		const next = desired[index + 1] ?? null;
		if (node.parentNode !== parent || node.nextSibling !== next) parent.insertBefore(node, next);
	}
}

function resetCountdown(milliseconds: number): string {
	const minutes = Math.ceil(milliseconds / 60_000);
	if (minutes < 60) return t("{minutes}m", { minutes });
	const hours = Math.floor(minutes / 60);
	return hours < 24
		? t("{hours}h {minutes}m", { hours, minutes: minutes % 60 })
		: t("{days}d {hours}h", { days: Math.floor(hours / 24), hours: hours % 24 });
}

type UsageWindow = { id: string; label: string; usedPercent: number; resetAt?: string };
type UsageReading = { observedAt: string; windows: readonly UsageWindow[]; credits?: WebProviderCredits };

function formatCreditAmount(amount: number, currency: string | undefined): string {
	const fixed = Number.isInteger(amount) ? String(amount) : amount.toFixed(2);
	switch (currency) {
		case undefined:
		case "USD":
			return `$${fixed}`;
		case "EUR":
			return `€${fixed}`;
		case "GBP":
			return `£${fixed}`;
		default:
			return `${fixed} ${currency}`;
	}
}

const REFILLS: Readonly<Record<WebClaudeResetKind, readonly string[]>> = {
	session: [],
	weekly: ["seven_day"],
	fable: ["seven_day_model"],
	full: ["seven_day"],
};

interface ClaudeResetUse {
	readonly loginId: string;
	readonly kind: WebClaudeResetKind;
	readonly left: number;
	readonly startedResetsObservedAt: string | undefined;
	requestId?: string;
	settledResetsObservedAt?: string;
	settledUsageObservedAt?: string;
	phase: "using" | "reset" | "failed" | "unconfirmed";
	resetsLeft?: number | null;
}

function claudeLimitResetAt(usage: WebClaudeUsage | undefined, now: number): string | undefined {
	if (!usage) return undefined;
	if (usage.limitResetAt && Date.parse(usage.limitResetAt) > now) return usage.limitResetAt;
	return usage.windows.find(
		(window) => window.usedPercent >= 100 && window.resetAt !== undefined && Date.parse(window.resetAt) > now,
	)?.resetAt;
}

function resetCount(left: number): string {
	return left === 1 ? t("1 reset") : t("{count} resets", { count: left });
}

function kindResets(kind: WebClaudeResetKind, left: number): string {
	const words: Readonly<Record<WebClaudeResetKind, [string, string]>> = {
		session: [t("1 five-hour reset"), t("{count} five-hour resets", { count: left })],
		weekly: [t("1 weekly reset"), t("{count} weekly resets", { count: left })],
		fable: [t("1 Fable reset"), t("{count} Fable resets", { count: left })],
		full: [t("1 full reset"), t("{count} full resets", { count: left })],
	};
	return left === 1 ? words[kind][0] : words[kind][1];
}

function shortDay(iso: string): string {
	return new Date(iso).toLocaleDateString(presentationLocale(), { day: "numeric", month: "short", timeZone: "UTC" });
}

function weekday(iso: string): string {
	return new Date(iso).toLocaleDateString(presentationLocale(), { weekday: "long", timeZone: "UTC" });
}

interface Attempt {
	login?: WebNativeProviderLogin;
	error?: string;
	follows?: WebClaudeLogin;
	starting: boolean;
	code?: string;
	sending?: boolean;
	saving?: boolean;
}

export class ProviderSignIns {
	readonly attempts = new Map<Provider, Attempt>();
	readonly #listeners = new Set<() => void>();
	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}
	changed(): void {
		for (const listener of [...this.#listeners]) listener();
	}
}

const SIGN_INS = new Map<string, ProviderSignIns>();
export function memberProviderSignIns(memberId: string, profileId: string): ProviderSignIns {
	const key = `${memberId}:${profileId}`;
	let signIns = SIGN_INS.get(key);
	if (!signIns) {
		signIns = new ProviderSignIns();
		SIGN_INS.set(key, signIns);
	}
	return signIns;
}

export class PlanSignIn {
	finishing = false;
	result: { connected: true } | { connected: false; reason?: string } | undefined;
	readonly #listeners = new Set<() => void>();
	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}
	changed(): void {
		for (const listener of [...this.#listeners]) listener();
	}
}
const PLAN_SIGN_INS = new Map<string, PlanSignIn>();
export function memberPlanSignIn(memberId: string, profileId: string): PlanSignIn {
	const key = `${memberId}:${profileId}`;
	let plan = PLAN_SIGN_INS.get(key);
	if (!plan) {
		plan = new PlanSignIn();
		PLAN_SIGN_INS.set(key, plan);
	}
	return plan;
}

export async function finishPlanSignIn(
	plan: PlanSignIn,
	client: Pick<WebNativeSubscription, "finishChatGptPlanSignIn">,
	outcome: ChatGptPlanReturn,
): Promise<void> {
	forgetChatGptPlanSignIn();
	if (plan.finishing || !client.finishChatGptPlanSignIn) return;
	plan.finishing = true;
	plan.result = undefined;
	plan.changed();
	try {
		await client.finishChatGptPlanSignIn(outcome);
		plan.result = { connected: true };
	} catch (error) {
		plan.result = {
			connected: false,
			...(error instanceof ChatGptPlanSignInError ? { reason: error.reason } : {}),
		};
	} finally {
		plan.finishing = false;
		plan.changed();
	}
}
function planReason(reason: string | undefined): string {
	switch (reason) {
		case "other_plan":
			return t("Disconnect your other ChatGPT plan first.");
		case "unavailable":
			return t("Signing in with ChatGPT is not available right now.");
		case "declined":
			return t("The ChatGPT sign-in was cancelled.");
		case "expired":
		case "state_unknown":
			return t("The ChatGPT sign-in took too long. Start it again.");
		case "busy":
			return t("Too many sign-ins are under way. Try again in a few minutes.");
		default:
			return t("The ChatGPT sign-in did not finish. Try again.");
	}
}

function keyRefusal(reason: ClaudeKeyRefusal | undefined): string {
	switch (reason) {
		case "not_a_key":
			return t("That is not an Anthropic API key. A key starts with sk-ant-api03-.");
		case "wrong_kind":
			return t("That is another kind of Anthropic key. Make an ordinary API key and paste it here.");
		case "needs_workspace":
			return t("This key works in several workspaces. Make a key for one workspace and paste it here.");
		case "no_model":
			return t("This key can't use Claude Opus. Check at Anthropic what the key may use.");
		case "model_not_allowed":
			return t(
				"Your Claude organisation does not allow Opus 5.6, so the key was not saved. The model normally needs 30-day data retention. Ask the organisation's admin to allow it, then paste the key again.",
			);
		default:
			return t("Anthropic did not accept this key. Check it and paste it again.");
	}
}

const live = (connection: NativeMemberConnection) =>
	connection.connectionStatus === "active" && connection.authorizationState === "active";
const needsSignIn = (connection: WebMemberConnection, account: WebAccountLogin | undefined) =>
	connection.loginStatus === "needs_sign_in" || account?.status === "needs_sign_in";
const replaced = (login: WebAccountLogin, logins: readonly WebAccountLogin[]) =>
	login.status === "needs_sign_in" &&
	login.providerAccountEmail !== undefined &&
	logins.some(
		(other) =>
			other.status === "active" &&
			other.providerAccountEmail?.toLowerCase() === login.providerAccountEmail?.toLowerCase(),
	);
const lookalike = (connection: NativeMemberConnection) =>
	`${connection.provider}\n${connection.providerAccountEmail?.toLowerCase() ?? ""}`;

export class ConnectionsView {
	readonly el = h("div");
	readonly #heading = h("div", { class: "connection-section-heading" });
	readonly #notes = h("div", { class: "connection-notes" });
	readonly #list = h("div", { class: "connection-list" });
	readonly #section = h("section", { class: "settings-group" }, this.#heading, this.#notes, this.#list);
	readonly #attemptCards = new Map<Provider, { key: string; attempt: Attempt; el: HTMLElement }>();
	readonly #client: ConnectionsClient;
	readonly #lifetime = new AbortController();
	readonly #begin: WebNativeSubscription["beginProviderLogin"] | undefined;
	readonly #signIns: ProviderSignIns;
	readonly #attempts: Map<Provider, Attempt>;
	readonly #offered: ReadonlyArray<(typeof PROVIDERS)[number]>;
	readonly #enabling = new Set<string>();
	readonly #enabled = new Set<string>();
	readonly #enableRetries = new Map<string, { attempts: number; nextAt: number }>();
	#enableRetryTimer: ReturnType<typeof setTimeout> | undefined;
	#connections: WebExecutionConnections | undefined;
	#accountLogins = new Map<string, WebAccountLogin>();
	#logins: readonly WebAccountLogin[] = [];
	#claude: WebClaudeLogins | undefined;
	#claudeParallelCap: WebClaudeParallelCap | undefined;
	#claudeCapSaving = false;
	#planShares: readonly WebPlanShare[] = [];
	#planShareSaving = false;
	#claudeLeaving: string | undefined;
	#claudeAsking: string | undefined;
	readonly #claudeCostly = new Set<string>();
	#claudeLimit: { readonly loginId: string; readonly field: MonthlyLimit; error?: string } | undefined;
	#keyForm: ClaudeKeyForm | undefined;
	#byKey = paysWithClaudeKey();
	readonly #key: ClaudeKeyAccess | undefined;
	#claudeReset: ClaudeResetUse | undefined;
	readonly #accountWide: { companyName: string } | undefined;
	#outcome: string | undefined;
	#loading = true;
	#adding = false;
	#working: string | undefined;
	#error: string | undefined;
	#watch: ReturnType<typeof setTimeout> | undefined;
	#usageClock: ReturnType<typeof setTimeout> | undefined;
	#updatedClock: ReturnType<typeof setTimeout> | undefined;
	#updated = false;
	#refreshing: Promise<void> | undefined;
	#refreshAgain = false;
	#metadataRefresh: Promise<void> | undefined;
	#metadataForced = false;
	#forcedTaken = false;
	#forcedNext: Promise<void> | undefined;
	readonly #claudeAsked = new Map<string, number>();
	#memberRefreshing = false;
	#usageError: string | undefined;
	#unansweredByOwnRefresh: ReadonlyMap<string, string | undefined> = new Map();
	#planChecked = false;
	#planAvailable = false;
	#planStarting = false;
	#planMessage: string | undefined;
	readonly #plan: PlanSignIn | undefined;
	readonly #navigate: (url: string) => void;
	readonly #onProvidersChanged: (() => void) | undefined;
	constructor(
		client: ConnectionsClient,
		signal: AbortSignal,
		signIns = new ProviderSignIns(),
		begin: WebNativeSubscription["beginProviderLogin"] | undefined = client.beginProviderLogin?.bind(client),
		offered: readonly Provider[] = PROVIDERS.map((provider) => provider.id),
		navigate: (url: string) => void = (url) => location.assign(url),
		plan?: PlanSignIn,
		accountWide?: { companyName: string },
		onProvidersChanged?: () => void,
		key?: ClaudeKeyAccess,
	) {
		this.#client = client;
		this.#key = key;
		this.#accountWide = accountWide;
		this.#navigate = navigate;
		this.#onProvidersChanged = onProvidersChanged;
		this.#plan = offered.includes("openai") ? plan : undefined;
		this.#offered = PROVIDERS.filter((provider) => offered.includes(provider.id));
		this.#signIns = signIns;
		this.#attempts = signIns.attempts;
		this.#begin = begin;
		this.el.append(this.#section);
		const stop = signIns.subscribe(() => {
			if (this.#lifetime.signal.aborted) return;
			this.#draw();
			if ([...this.#attempts.values()].some((attempt) => attempt.login)) void this.#refresh();
		});
		this.#lifetime.signal.addEventListener("abort", stop, { once: true });
		if (signal.aborted) this.#lifetime.abort();
		else signal.addEventListener("abort", () => this.dispose(), { once: true, signal: this.#lifetime.signal });
		const resume = () => {
			if (document.hidden || this.#lifetime.signal.aborted) return;
			if (!this.el.isConnected) {
				this.#armUsageClock();
				return;
			}
			if (
				[...this.#attempts.values()].some((attempt) => attempt.login) ||
				this.#shown().some(live) ||
				this.#claudeReadable()
			)
				void this.#refreshUsage();
		};
		window.addEventListener("focus", resume, { signal: this.#lifetime.signal });
		document.addEventListener("visibilitychange", resume, { signal: this.#lifetime.signal });
		if (plan) {
			const stopPlan = plan.subscribe(() => {
				if (!this.#lifetime.signal.aborted) this.#takePlanResult();
			});
			this.#lifetime.signal.addEventListener("abort", stopPlan, { once: true });
			window.addEventListener(
				"pageshow",
				(event) => {
					if (!event.persisted || !this.#planStarting) return;
					this.#planStarting = false;
					this.#draw();
				},
				{ signal: this.#lifetime.signal },
			);
		}
		this.#takePlanResult(false);
		void this.#refreshUsage();
	}
	#takePlanResult(read = true): void {
		const plan = this.#plan;
		const result = plan?.finishing ? undefined : plan?.result;
		if (plan && result) {
			plan.result = undefined;
			this.#planMessage = result.connected ? t("Your ChatGPT plan is connected.") : planReason(result.reason);
		}
		this.#draw();
		if (result && read) void this.#refresh();
	}
	async #checkPlan(): Promise<void> {
		if (this.#planChecked || !this.#plan) return;
		this.#planChecked = true;
		try {
			this.#planAvailable = (await this.#client.chatGptPlanAvailable?.(this.#lifetime.signal)) === true;
		} catch {
			this.#planAvailable = false;
		}
		if (!this.#lifetime.signal.aborted && this.#planAvailable) this.#draw();
	}
	async #connectPlan(): Promise<void> {
		if (this.#planStarting || this.#plan?.finishing || this.#lifetime.signal.aborted) return;
		if (!this.#client.beginChatGptPlanSignIn) return;
		this.#planStarting = true;
		this.#planMessage = undefined;
		this.#adding = false;
		this.#draw();
		try {
			const { url, signIn } = await this.#client.beginChatGptPlanSignIn("My model account", this.#lifetime.signal);
			if (keepChatGptPlanSignIn(signIn, location.hash)) {
				this.#navigate(url);
				return;
			}
			this.#planMessage = t("The ChatGPT sign-in could not be started. Try again.");
		} catch (error) {
			if (this.#lifetime.signal.aborted) return;
			this.#planMessage =
				error instanceof ChatGptPlanSignInError
					? planReason(error.reason)
					: t("The ChatGPT sign-in could not be started. Try again.");
		}
		this.#planStarting = false;
		this.#draw();
	}
	dispose(): void {
		this.#lifetime.abort();
		clearTimeout(this.#watch);
		clearTimeout(this.#usageClock);
		clearTimeout(this.#updatedClock);
		clearTimeout(this.#enableRetryTimer);
		this.#closeKeyForm();
		this.#attemptCards.clear();
		this.#connections = undefined;
		this.el.replaceChildren();
		this.el.remove();
	}
	#refresh(): Promise<void> {
		if (this.#lifetime.signal.aborted) return Promise.resolve();
		clearTimeout(this.#watch);
		this.#refreshAgain = true;
		this.#refreshing ??= this.#readUntilCurrent();
		return this.#refreshing;
	}
	#refreshUsage(force = false): Promise<void> {
		if (this.#lifetime.signal.aborted) return Promise.resolve();
		if (!this.#client.refreshAccountMetadata && !this.#client.readClaude) return this.#refresh();
		const running = this.#metadataRefresh;
		if (force && running && this.#forcedTaken && !this.#metadataForced) {
			this.#forcedNext ??= running.then(() => {
				this.#forcedNext = undefined;
				return this.#refreshUsage(true);
			});
			return this.#forcedNext;
		}
		this.#metadataForced = (this.#metadataRefresh !== undefined && this.#metadataForced) || force;
		this.#metadataRefresh ??= this.#readUsage();
		return this.#metadataRefresh;
	}
	async #refreshNow(): Promise<void> {
		clearTimeout(this.#updatedClock);
		this.#updated = false;
		if (this.#claudeReset && this.#claudeReset.phase !== "using") this.#claudeReset = undefined;
		this.#memberRefreshing = true;
		this.#draw();
		try {
			await this.#refreshUsage(true);
		} finally {
			this.#memberRefreshing = false;
		}
		if (this.#lifetime.signal.aborted) return;
		if (this.#error || this.#usageError) {
			this.#draw();
			return;
		}
		clearTimeout(this.#updatedClock);
		this.#updated = true;
		this.#draw();
		this.#updatedClock = setTimeout(() => {
			this.#updated = false;
			if (!this.#lifetime.signal.aborted) this.#draw();
		}, UPDATED_MS);
	}
	async #readUsage(): Promise<void> {
		this.#usageError = undefined;
		clearTimeout(this.#updatedClock);
		if (this.#updated) {
			this.#updated = false;
			this.#draw();
		}
		try {
			await this.#refresh();
			if (this.#lifetime.signal.aborted) return;
			const resetting = this.#claudeReset?.phase === "using";
			const codex = !resetting && this.#shown().some(live) && this.#client.refreshAccountMetadata;
			const claude = !resetting && this.#claudeReadable() ? this.#client.readClaude : undefined;
			const forced = this.#metadataForced;
			this.#forcedTaken = true;
			const now = Date.now();
			const logins = (this.#claude?.logins ?? []).filter(
				(login) =>
					login.kind === undefined &&
					(forced || now - (this.#claudeAsked.get(login.loginId) ?? 0) >= USAGE_FRESH_MS),
			);
			if (!codex && !(claude && logins.length)) return;
			let failed = false;
			let codexAnswered = false;
			const before = new Map(
				this.#refreshReads().map((connection) => [
					connection.connectionId,
					connection.providerAccountUsage?.observedAt,
				]),
			);
			// WHY: the ChatGPT refresh and every Claude read share the member's one pending refresh; asked together, all but one answer busy.
			if (codex)
				codexAnswered = await this.#client.refreshAccountMetadata!(this.#lifetime.signal, forced).then(
					() => true,
					() => {
						failed = true;
						return false;
					},
				);
			let claudeSucceeded = false;
			for (const login of claude ? logins : []) {
				if (this.#lifetime.signal.aborted) return;
				this.#claudeAsked.set(login.loginId, Date.now());
				await claude!({ loginId: login.loginId, force: forced }, this.#lifetime.signal).then(
					() => {
						claudeSucceeded = true;
					},
					() => {
						failed = true;
					},
				);
			}
			if ((codexAnswered || claudeSucceeded) && !this.#lifetime.signal.aborted) await this.#refresh();
			if (forced && codexAnswered && !this.#lifetime.signal.aborted)
				this.#unansweredByOwnRefresh = new Map(
					this.#refreshReads()
						.filter(
							(connection) =>
								before.has(connection.connectionId) &&
								before.get(connection.connectionId) === connection.providerAccountUsage?.observedAt,
						)
						.map((connection) => [connection.connectionId, connection.providerAccountUsage?.observedAt]),
				);
			if (failed) throw new Error("Usage could not be refreshed");
		} catch {
			if (!this.#lifetime.signal.aborted) this.#usageError = t("Usage could not be refreshed. Try again.");
		} finally {
			this.#forcedTaken = false;
			this.#metadataRefresh = undefined;
			if (!this.#lifetime.signal.aborted) this.#draw();
		}
	}
	async #readUntilCurrent(): Promise<void> {
		try {
			do {
				this.#refreshAgain = false;
				await this.#readConnections();
			} while (this.#refreshAgain && !this.#lifetime.signal.aborted);
		} finally {
			this.#refreshing = undefined;
			if (!this.#lifetime.signal.aborted && [...this.#attempts.values()].some((attempt) => attempt.login))
				this.#watch = setTimeout(() => void this.#refresh(), WATCH_MS);
		}
	}
	async #readConnections(): Promise<void> {
		const signal = this.#lifetime.signal;
		try {
			const connectionsPromise = this.#client.listConnections(signal);
			const accountPromise = this.#client.listAccountLogins
				? this.#client.listAccountLogins(signal).then(
						(value) => ({ ok: true as const, value }),
						() => ({ ok: false as const }),
					)
				: undefined;
			const claudePromise =
				this.#client.listClaudeLogins && !this.#accountWide
					? this.#client.listClaudeLogins(signal).then(
							(value) => ({ ok: true as const, value }),
							() => ({ ok: false as const }),
						)
					: undefined;
			const claudeCapPromise =
				this.#client.getClaudeParallelCap && !this.#accountWide
					? this.#client.getClaudeParallelCap(signal).then(
							(value) => ({ ok: true as const, value }),
							() => ({ ok: false as const }),
						)
					: undefined;
			const planSharesPromise =
				this.#client.listPlanRooms && !this.#accountWide
					? this.#client.listPlanRooms(signal).catch(() => undefined)
					: undefined;
			const observed = await connectionsPromise;
			if (signal.aborted) return;
			const [accountResult, claudeResult, claudeCapResult, planShares] = await Promise.all([
				accountPromise,
				claudePromise,
				claudeCapPromise,
				planSharesPromise,
			]);
			if (signal.aborted) return;
			const latest = new Map<string, WebMemberConnection>();
			for (const connection of observed.connections) {
				const current = latest.get(connection.connectionId);
				if (!current || connection.connectionVersion > current.connectionVersion)
					latest.set(connection.connectionId, connection);
			}
			const connections = { ...observed, connections: [...latest.values()] };
			let accountRead = false;
			if (accountResult?.ok) {
				const account = accountResult.value;
				this.#accountLogins = new Map(
					account.logins.flatMap((login) => login.connectionIds.map((id) => [id, login] as const)),
				);
				const listed = new Set(this.#logins.map((login) => login.loginId));
				if (account.logins.some((login) => !listed.has(login.loginId))) this.#outcome = undefined;
				this.#logins = account.logins;
				accountRead = true;
			}
			if (claudeResult?.ok) {
				this.#claude = claudeResult.value;
				this.#reconcileClaudeReset();
				if (this.#keyForm?.replacing && !this.#claude.logins.some((login) => login.kind === "api_key")) {
					this.#closeKeyForm();
					this.#outcome = t("The key you were replacing is gone. Add the new one with Add account.");
				}
				if (this.#byKey !== paysWithClaudeKey()) {
					this.#byKey = paysWithClaudeKey();
					this.#onProvidersChanged?.();
				}
			}
			if (claudeCapResult?.ok) {
				this.#claudeParallelCap = claudeCapResult.value;
			}
			if (planShares) this.#planShares = planShares;
			this.#connections = connections;
			this.#error = undefined;
			for (const [provider, attempt] of this.#attempts) {
				const finished = connections.connections.find(
					(item) =>
						item.provider === provider &&
						item.clientConnectionId === attempt.login?.clientConnectionId &&
						live(item),
				);
				const claudeFinished =
					provider === "anthropic" &&
					Boolean(
						this.#claude?.logins.some((login) => login.clientConnectionId === attempt.login?.clientConnectionId),
					);
				if (attempt.sending && !claudeFinished) continue;
				if (attempt.login && (finished || claudeFinished || Date.parse(attempt.login.expiresAt) <= Date.now())) {
					this.#attempts.delete(provider);
					if (claudeFinished) {
						this.#outcome = this.#claudeAdded(attempt.login.clientConnectionId);
						this.#onProvidersChanged?.();
					}
					if (this.#accountWide && provider === "openai" && !finished)
						this.#outcome = t("The ChatGPT sign-in did not finish. Try again.");
					else if (
						this.#accountWide &&
						provider === "openai" &&
						finished &&
						accountRead &&
						!this.#accountLogins.has(finished.connectionId)
					)
						this.#outcome = t("This subscription was added to {company} only. Open that company to see it.", {
							company: companyInSentence(this.#accountWide.companyName),
						});
				}
			}
			void this.#enable();
		} catch {
			if (signal.aborted) return;
			this.#error = t("Your model accounts could not be read.");
		} finally {
			this.#loading = false;
			if (!signal.aborted) this.#draw();
		}
	}
	#reconcileClaudeReset(): void {
		const use = this.#claudeReset;
		if (!use || use.phase === "using") return;
		const login = this.#claude?.logins.find((each) => each.loginId === use.loginId);
		if (!login) {
			this.#claudeReset = undefined;
			return;
		}
		if (use.requestId && login.lastReset && login.lastReset.requestId !== use.requestId) {
			this.#claudeReset = undefined;
			return;
		}
		if (login.resets?.observedAt !== use.settledResetsObservedAt) {
			this.#claudeReset = undefined;
			return;
		}
		if (use.phase === "unconfirmed" && login.usage?.observedAt !== use.settledUsageObservedAt) {
			this.#claudeReset = undefined;
		}
	}
	#scheduleEnableRetry(): void {
		clearTimeout(this.#enableRetryTimer);
		this.#enableRetryTimer = undefined;
		if (this.#lifetime.signal.aborted) return;
		let earliest: number | undefined;
		for (const retry of this.#enableRetries.values()) {
			if (retry.attempts > ENABLE_RETRY_DELAYS_MS.length) continue;
			if (earliest === undefined || retry.nextAt < earliest) earliest = retry.nextAt;
		}
		if (earliest === undefined) return;
		const delay = Math.max(0, earliest - Date.now());
		this.#enableRetryTimer = setTimeout(() => {
			this.#enableRetryTimer = undefined;
			if (!this.#lifetime.signal.aborted) void this.#enable();
		}, delay);
	}
	async #enable(): Promise<void> {
		const connections = this.#connections;
		if (this.#accountWide || !connections || connections.computeIdentity?.status !== "active") return;
		const activeKeys = new Set(
			connections.connections.map((connection) => `${connection.connectionId}:${connection.connectionVersion}`),
		);
		for (const key of [...this.#enableRetries.keys()]) {
			if (!activeKeys.has(key)) this.#enableRetries.delete(key);
		}
		for (const key of [...this.#enabled]) {
			if (!activeKeys.has(key)) this.#enabled.delete(key);
		}
		const now = Date.now();
		for (const connection of connections.connections) {
			const key = `${connection.connectionId}:${connection.connectionVersion}`;
			if (connection.sponsorBindingId) {
				this.#enabled.add(key);
				this.#enableRetries.delete(key);
				continue;
			}
			const retry = this.#enableRetries.get(key);
			if (
				!live(connection) ||
				connection.policy.implementationStatus !== "supported" ||
				connection.policy.enablementStatus !== "enabled" ||
				this.#enabling.has(key) ||
				this.#enabled.has(key) ||
				(retry && (retry.attempts > ENABLE_RETRY_DELAYS_MS.length || now < retry.nextAt))
			)
				continue;
			this.#enabling.add(key);
			try {
				await this.#client.createMemberSponsor(
					{
						providerConnectionId: connection.connectionId,
						providerConnectionVersion: connection.connectionVersion,
						allowAutonomous: false,
						...(planLogin(connection) ? { planLogin: true } : {}),
					},
					this.#lifetime.signal,
				);
				this.#enabled.add(key);
				this.#enableRetries.delete(key);
				if (!this.#lifetime.signal.aborted) void this.#refresh();
			} catch {
				if (!this.#lifetime.signal.aborted) {
					const attempts = (this.#enableRetries.get(key)?.attempts ?? 0) + 1;
					const delay = ENABLE_RETRY_DELAYS_MS[attempts - 1];
					this.#enableRetries.set(key, {
						attempts,
						nextAt: delay !== undefined ? Date.now() + delay : Number.POSITIVE_INFINITY,
					});
					this.#scheduleEnableRetry();
				}
			} finally {
				this.#enabling.delete(key);
			}
		}
	}
	async #connect(provider: Provider, follows?: WebClaudeLogin): Promise<void> {
		const begin = this.#begin;
		const attempts = this.#attempts,
			signIns = this.#signIns;
		if (
			this.#lifetime.signal.aborted ||
			!this.#client.onboardingAvailable ||
			!begin ||
			attempts.get(provider)?.starting ||
			attempts.get(provider)?.login
		)
			return;
		const attempt: Attempt = { starting: true, ...(follows ? { follows } : {}) };
		this.#adding = false;
		this.#outcome = undefined;
		attempts.set(provider, attempt);
		signIns.changed();
		this.el.querySelector<HTMLElement>(`[data-focus-key="status:${provider}"]`)?.focus();
		try {
			attempt.login = await begin({
				provider,
				displayName: "My model account",
				clientIdentityId: crypto.randomUUID(),
				clientLoginId: crypto.randomUUID(),
				clientConnectionId: crypto.randomUUID(),
				...(provider === "anthropic" && this.#claude?.yearKeys
					? { yearKey: follows ? { follows: follows.loginId } : {} }
					: {}),
			});
		} catch {
			attempt.error = t(
				"Sign-in could not be started. If you started one a moment ago, give it a few minutes to clear.",
			);
		} finally {
			attempt.starting = false;
		}
		if (attempts.get(provider) === attempt) signIns.changed();
	}
	async #sendCode(attempt: Attempt): Promise<void> {
		const login = attempt.login;
		const code = attempt.code?.trim() ?? "";
		let added = false;
		if (!login?.submitCode || attempt.sending || this.#lifetime.signal.aborted) return;
		if (!code) {
			attempt.error = t("Paste the code from Claude first.");
			this.#signIns.changed();
			return;
		}
		if (startsAsClaudeKey(code)) {
			attempt.code = undefined;
			attempt.error = this.#keyOffered()
				? t("That is an API key, not the code from Claude. Add it with Add account, Claude API key.")
				: t("That is an API key, not the code from Claude.");
			this.#attemptCards.delete("anthropic");
			this.#signIns.changed();
			return;
		}
		attempt.sending = true;
		attempt.error = undefined;
		this.#signIns.changed();
		try {
			if ((await login.submitCode(code)) === "saving") attempt.saving = true;
			else {
				if (this.#attempts.get("anthropic") === attempt) this.#attempts.delete("anthropic");
				added = true;
			}
		} catch (error) {
			attempt.login = undefined;
			attempt.error =
				error instanceof ClaudeCodeError
					? t("That code did not work. Start the sign-in again.")
					: t("The Claude sign-in could not be finished. Try again.");
		} finally {
			attempt.code = undefined;
			attempt.sending = false;
		}
		this.#signIns.changed();
		if (this.#lifetime.signal.aborted) return;
		await this.#refresh();
		if (added && !this.#lifetime.signal.aborted) {
			this.#outcome = this.#claudeAdded(login.clientConnectionId);
			this.#onProvidersChanged?.();
			this.#draw();
		}
	}
	#claudeAdded(clientConnectionId: string): string {
		const added = this.#claude?.logins.find((login) => login.clientConnectionId === clientConnectionId);
		if (added?.validUntil && added.inUse)
			return t("Claude is connected until {date}. Nobody has to sign in again before then.", {
				date: fmtDate(added.validUntil),
			});
		const inUse = this.#claude?.logins.find((login) => login.inUse);
		return inUse && inUse.clientConnectionId !== clientConnectionId
			? t("Claude login added. {email} stays in use until you pick another.", {
					email: claudeName(inUse) ?? inUse.providerAccountEmail ?? t("Your other Claude login"),
				})
			: t("Claude is connected. New Claude work in all your companies uses it.");
	}
	#costs(login: WebClaudeLogin): boolean {
		return login.kind !== undefined || this.#claudeCostly.has(login.loginId);
	}
	#keyOffered(): boolean {
		return Boolean(
			this.#key &&
				!this.#accountWide &&
				this.#claude?.keyOpen &&
				!this.#claude.logins.some((login) => login.kind === "api_key"),
		);
	}
	#closeKeyForm(): void {
		this.#keyForm?.dispose();
		this.#keyForm = undefined;
	}
	#openKeyForm(replacing = false): void {
		const key = this.#key;
		if (!key || this.#lifetime.signal.aborted) return;
		this.#closeKeyForm();
		this.#adding = false;
		this.#outcome = undefined;
		const inUse = this.#claude?.logins.find((login) => login.inUse && login.kind === undefined);
		const form = new ClaudeKeyForm({
			replacing,
			...(inUse ? { insteadOf: inUse.providerAccountEmail ?? t("Your Claude login") } : {}),
			defaults: key.defaults,
			signal: this.#lifetime.signal,
			save: (input) => this.#saveKey(input),
			cancel: () => {
				this.#closeKeyForm();
				this.#draw();
				this.el.querySelector<HTMLButtonElement>(".connection-add")?.focus();
			},
		});
		this.#keyForm = form;
		this.#draw();
		form.focus();
	}
	async #saveKey(input: ClaudeKeySave): Promise<string | undefined> {
		const key = this.#key!;
		const signal = this.#lifetime.signal;
		const before = new Set(this.#claude?.logins.map((login) => login.loginId));
		let checked = true;
		try {
			checked = (await key.client.save(input, signal)).checked;
		} catch (error) {
			if (signal.aborted) return undefined;
			if (error instanceof ClaudeKeyRefusedError) return keyRefusal(error.reason);
			if (error instanceof CloudRpcError) {
				void this.#refresh();
				return error.code === "23505"
					? t("You already have a Claude API key, so this one was not saved. Use Replace key on it instead.")
					: t("The key could not be saved. Paste it and try again.");
			}
			const hint = `…${input.apiKey.trim().slice(-4)}`;
			let made: boolean;
			try {
				made = (await this.#client.listClaudeLogins!(signal)).logins.some(
					(login) => login.kind === "api_key" && !before.has(login.loginId) && login.keyHint === hint,
				);
			} catch {
				return t("Qorpera could not see whether the key was saved. Press Refresh before you try again.");
			}
			if (signal.aborted) return undefined;
			if (!made) return t("The key could not be saved. Paste it and try again.");
		}
		let defaulted = true;
		if (input.use && !input.replace) defaulted = await useClaudeByDefault(key.defaults, signal).catch(() => false);
		if (signal.aborted) return undefined;
		this.#closeKeyForm();
		await this.#refresh();
		if (signal.aborted) return undefined;
		this.#outcome = !defaulted
			? t("The key is saved and in use. Choose Claude under Default models to use it for new chats and coding.")
			: checked
				? t("The key is saved.")
				: t("The key is saved. Anthropic could not check it yet.");
		this.#onProvidersChanged?.();
		this.#draw();
		return undefined;
	}
	async #changeKey(work: string, change: (client: WebClaudeKey) => Promise<WebClaudeLogin>, failure: string) {
		if (this.#working || this.#lifetime.signal.aborted || !this.#key) return;
		this.#working = work;
		this.#error = undefined;
		this.#draw();
		let failed = false;
		try {
			await change(this.#key.client);
			this.#claudeLimit = undefined;
		} catch {
			failed = true;
		} finally {
			this.#working = undefined;
			if (!this.#lifetime.signal.aborted) await this.#refresh();
		}
		if (failed && !this.#lifetime.signal.aborted && !this.#error) {
			this.#error = failure;
			this.#draw();
		}
	}
	async #useClaude(login: WebClaudeLogin, agreed = false): Promise<void> {
		if (this.#working || this.#lifetime.signal.aborted || !this.#client.useClaude) return;
		if (this.#costs(login) && !agreed) {
			this.#claudeAsking = login.loginId;
			this.#draw();
			return;
		}
		this.#claudeAsking = undefined;
		this.#working = `claude-use:${login.loginId}`;
		this.#error = undefined;
		this.#draw();
		let failed = false;
		try {
			await (agreed
				? this.#client.useClaude(login.loginId, this.#lifetime.signal, true)
				: this.#client.useClaude(login.loginId, this.#lifetime.signal));
		} catch (error) {
			if (claudeCostsMoney(error)) {
				this.#claudeCostly.add(login.loginId);
				this.#claudeAsking = login.loginId;
			} else failed = true;
		} finally {
			this.#working = undefined;
			if (!this.#lifetime.signal.aborted) await this.#refresh();
		}
		if (failed && !this.#lifetime.signal.aborted && !this.#error) {
			this.#error = t("The Claude login could not be switched. Try again.");
			this.#draw();
		}
	}
	async #signOutClaude(login: WebClaudeLogin, next?: WebClaudeLogin, none = false): Promise<void> {
		if (this.#working || this.#lifetime.signal.aborted || !this.#client.signOutClaude) return;
		if ((login.inUse || login.kind !== undefined) && !next && this.#claudeLeaving !== login.loginId) {
			this.#claudeLeaving = login.loginId;
			this.#draw();
			return;
		}
		this.#claudeLeaving = undefined;
		this.#working = `claude:${login.loginId}`;
		this.#error = undefined;
		this.#draw();
		let failed = false;
		try {
			const signal = this.#lifetime.signal;
			if (next && this.#costs(next))
				await this.#client.signOutClaude(login.loginId, signal, next.loginId, { costsMoney: true });
			else if (none) await this.#client.signOutClaude(login.loginId, signal, undefined, { none: true });
			else await this.#client.signOutClaude(login.loginId, signal, next?.loginId);
			if (login.validUntil)
				this.#outcome = t(
					"Signed out, and Qorpera's copy is erased. To end it at Claude too, remove it at claude.ai/settings/claude-code.",
				);
			this.#onProvidersChanged?.();
		} catch (error) {
			if (next && claudeCostsMoney(error)) {
				this.#claudeCostly.add(next.loginId);
				this.#claudeLeaving = login.loginId;
			} else failed = true;
		} finally {
			this.#working = undefined;
			if (!this.#lifetime.signal.aborted) await this.#refresh();
		}
		if (failed && !this.#lifetime.signal.aborted && !this.#error) {
			this.#error = t("The account could not be disconnected. Try again.");
			this.#draw();
		}
	}
	#claudeReadable(): boolean {
		return Boolean(
			this.#client.readClaude &&
				this.#claude?.readable &&
				this.#claude.logins.some((login) => login.kind === undefined) &&
				!this.#accountWide,
		);
	}
	async #useClaudeReset(login: WebClaudeLogin, entry: WebClaudeResetEntry): Promise<void> {
		const read = this.#client.readClaude;
		if (!read || !entry.kind || this.#claudeReset?.phase === "using" || this.#lifetime.signal.aborted) return;
		const use: ClaudeResetUse = {
			loginId: login.loginId,
			kind: entry.kind,
			left: entry.left,
			startedResetsObservedAt: login.resets?.observedAt,
			phase: "using",
		};
		this.#claudeReset = use;
		this.#draw();
		try {
			const requestId = await read({ loginId: login.loginId, reset: entry.kind }, this.#lifetime.signal);
			use.requestId = requestId;
			await this.#refresh();
			const updated = this.#claude?.logins.find((each) => each.loginId === login.loginId);
			const last = updated?.lastReset;
			use.phase = last?.requestId === requestId ? last.outcome : "unconfirmed";
			use.resetsLeft = last?.requestId === requestId ? last.left : null;
			use.settledResetsObservedAt = updated?.resets?.observedAt;
			use.settledUsageObservedAt = updated?.usage?.observedAt;
		} catch (error) {
			const updated = this.#claude?.logins.find((each) => each.loginId === login.loginId);
			use.phase = error instanceof ClaudeReadNotStarted ? "failed" : "unconfirmed";
			use.settledResetsObservedAt = updated?.resets?.observedAt;
			use.settledUsageObservedAt = updated?.usage?.observedAt;
		}
		if (this.#lifetime.signal.aborted) return;
		this.#draw();
		await this.#metadataRefresh;
		if (!this.#lifetime.signal.aborted) void this.#refreshUsage(true);
	}
	#claudeResetRows(login: WebClaudeLogin, entries: readonly WebClaudeResetEntry[], limited: boolean): HTMLElement[] {
		const several = entries.length > 1;
		return entries.map((entry) => {
			const useBy = entry.useBy ? t("use by {date}", { date: shortDay(entry.useBy) }) : null;
			if (entry.usable === "at_limit" || !entry.kind)
				return h(
					"div",
					{ class: "connection-resets" },
					h(
						"div",
						{ class: "settings-copy" },
						h("strong", null, resetCount(entry.left)),
						h("small", null, [t("Usable once you reach a limit"), useBy].filter(Boolean).join(" · ")),
					),
				);
			const refills = entry.refills ? t("refills your {limits}", { limits: entry.refills }) : null;
			const title = several ? kindResets(entry.kind, entry.left) : resetCount(entry.left);
			const action = button(t("Use a reset"), () => void this.#useClaudeReset(login, entry), {
				disabled: Boolean(this.#working) || this.#claudeReset?.phase === "using",
			});
			action.dataset.focusKey = `claude-reset:${login.loginId}:${entry.kind}`;
			if (limited) action.classList.add("btn-primary");
			return h(
				"div",
				{ class: `connection-resets${limited ? " is-ready" : ""}` },
				h(
					"div",
					{ class: "settings-copy" },
					h("strong", null, limited ? t("Keep going now with a reset") : title),
					h(
						"small",
						null,
						(limited
							? [title, refills, useBy]
							: [
									entry.refills ? t("Refills your {limits}", { limits: entry.refills }) : null,
									entry.weekStays
										? t("your weekly reset day stays {day}", { day: weekday(entry.weekStays) })
										: null,
									useBy,
								]
						)
							.filter(Boolean)
							.join(" · "),
					),
				),
				action,
			);
		});
	}
	#claudeResets(login: WebClaudeLogin, limited: boolean): HTMLElement[] {
		const use = this.#claudeReset?.loginId === login.loginId ? this.#claudeReset : undefined;
		if (use?.phase === "using") return [];
		const rawEntries = login.resets?.entries ?? [];
		if (use?.phase === "reset") {
			const done = h(
				"div",
				{ class: "connection-resets" },
				h(
					"span",
					{ class: "reset-done", role: "status" },
					h("span", { class: "reset-tick", "aria-hidden": "true" }, "✓"),
					use.resetsLeft === 0
						? t("Reset used · no resets left")
						: use.resetsLeft === null || use.resetsLeft === undefined
							? t("Reset used")
							: t("Reset used · {resets} left", { resets: resetCount(use.resetsLeft) }),
				),
			);
			const remaining = rawEntries
				.map((entry) =>
					entry.kind === use.kind &&
					login.resets?.observedAt === use.startedResetsObservedAt &&
					use.resetsLeft !== null &&
					use.resetsLeft !== undefined
						? { ...entry, left: use.resetsLeft }
						: entry,
				)
				.filter((entry) => entry.left > 0 && !(entry.kind === use.kind && use.resetsLeft === 0));
			return [done, ...this.#claudeResetRows(login, remaining, limited)];
		}
		if (use?.phase === "failed") {
			const again = button(
				t("Try again"),
				() =>
					void this.#useClaudeReset(login, {
						kind: use.kind,
						left: use.left,
						refills: null,
						weekStays: null,
						useBy: null,
						usable: "now",
					}),
			);
			again.classList.add("btn-primary");
			again.dataset.focusKey = `claude-reset:${login.loginId}`;
			const failed = h(
				"div",
				{ class: "connection-resets is-ready", role: "status" },
				h(
					"div",
					{ class: "settings-copy" },
					h("strong", null, t("Couldn't reset your limits")),
					h(
						"small",
						null,
						t("Nothing was used · {resets} · try again in a moment", { resets: resetCount(use.left) }),
					),
				),
				again,
			);
			const others = rawEntries.filter((entry) => entry.left > 0 && entry.kind !== use.kind);
			return [failed, ...this.#claudeResetRows(login, others, limited)];
		}
		if (use?.phase === "unconfirmed")
			return [
				h(
					"div",
					{ class: "connection-resets is-ready", role: "status" },
					h(
						"div",
						{ class: "settings-copy" },
						h("strong", null, t("Couldn't confirm the reset went through")),
						h("small", null, t("Check the bars above in a moment before you use another reset.")),
					),
				),
			];
		const entries = rawEntries.filter((entry) => entry.left > 0);
		return this.#claudeResetRows(login, entries, limited);
	}
	async #setClaudeParallelCap(cap: number | null): Promise<void> {
		if (!this.#client.setClaudeParallelCap || this.#claudeCapSaving || this.#lifetime.signal.aborted) return;
		this.#claudeCapSaving = true;
		this.#error = undefined;
		this.#draw();
		try {
			this.#claudeParallelCap = await this.#client.setClaudeParallelCap(cap, this.#lifetime.signal);
		} catch {
			if (!this.#lifetime.signal.aborted)
				this.#error = t("Parallel Claude session limit could not be saved. Try again.");
		} finally {
			this.#claudeCapSaving = false;
			if (!this.#lifetime.signal.aborted) this.#draw();
		}
	}
	async #setPlanShare(loginId: string, choice: WebPlanShareChoice): Promise<void> {
		if (!this.#client.setPlanShare || this.#planShareSaving || this.#lifetime.signal.aborted) return;
		this.#planShareSaving = true;
		this.#error = undefined;
		this.#draw();
		try {
			this.#planShares = await this.#client.setPlanShare(loginId, choice, this.#lifetime.signal);
		} catch {
			if (!this.#lifetime.signal.aborted) this.#error = t("The plan's share could not be saved. Try again.");
		} finally {
			this.#planShareSaving = false;
			if (!this.#lifetime.signal.aborted) this.#draw();
		}
	}
	#fills(login: WebClaudeLogin): boolean {
		return this.#planShares.some((plan) => plan.loginId === login.loginId && plan.fills);
	}
	#planRoom(loginId: string | undefined): HTMLElement[] {
		const plan = this.#planShares.find((each) => each.loginId === loginId);
		return plan && this.#client.setPlanShare
			? planRoomRows(
					plan,
					this.#planShareSaving || Boolean(this.#working),
					(choice) => void this.#setPlanShare(plan.loginId, choice),
				)
			: [];
	}
	#claudeParallelCapControl(login: WebClaudeLogin, logins: readonly WebClaudeLogin[]): HTMLElement | null {
		const cap = this.#claudeParallelCap;
		if (!cap || !this.#client.setClaudeParallelCap) return null;
		const primary = logins.find((item) => item.inUse) ?? logins[0];
		if (primary?.loginId !== login.loginId) return null;
		const presets = [1, 2, 4, 8, 12, 16, 24, 32, 48, 64].filter((n) => n >= cap.minCap && n <= cap.maxCap);
		const values = [...new Set([...presets, cap.globalDefaultCap, cap.effectiveCap])].sort((a, b) => a - b);
		const select = h(
			"select",
			{
				class: "settings-select",
				"aria-label": t("Parallel Claude sessions"),
				disabled: this.#claudeCapSaving || Boolean(this.#working),
				dataset: { focusKey: "claude-parallel-cap" },
				onchange: (event: Event) => {
					const raw = Number((event.target as HTMLSelectElement).value);
					if (!Number.isSafeInteger(raw) || raw < cap.minCap || raw > cap.maxCap) return;
					void this.#setClaudeParallelCap(raw === cap.globalDefaultCap ? null : raw);
				},
			},
			...values.map((n) =>
				h(
					"option",
					{ value: String(n), selected: n === cap.effectiveCap },
					n === cap.globalDefaultCap ? t("{count} (default)", { count: n }) : String(n),
				),
			),
		);
		return h(
			"div",
			{ class: "connection-away" },
			h("div", { class: "settings-copy" }, h("strong", null, t("Parallel Claude sessions"))),
			select,
		);
	}
	#costQuestion(login: WebClaudeLogin): HTMLElement | null {
		if (this.#claudeAsking !== login.loginId || login.inUse) return null;
		return h(
			"div",
			{ class: "connection-resets is-ready", role: "group" },
			h(
				"div",
				{ class: "settings-copy" },
				h("strong", null, t("Use your API key for new Claude work?")),
				h("small", null, claudeCosts()),
			),
			h(
				"div",
				{ class: "connection-actions" },
				button(t("Use the key"), () => void this.#useClaude(login, true), {
					primary: true,
					disabled: Boolean(this.#working),
				}),
				button(t("Cancel"), () => {
					this.#claudeAsking = undefined;
					this.#draw();
				}),
			),
		);
	}
	#keySpend(login: WebClaudeLogin): HTMLElement {
		const busy = Boolean(this.#working);
		const limit = this.#claudeLimit?.loginId === login.loginId ? this.#claudeLimit : undefined;
		if (limit) {
			limit.field.disabled = busy;
			return h(
				"form",
				{
					class: "connection-away claude-key-limit",
					novalidate: true,
					onsubmit: (event: Event) => {
						event.preventDefault();
						const cents = limit.field.value;
						if (cents === undefined) {
							limit.error = limitNeeded();
							this.#draw();
							return;
						}
						void this.#changeKey(
							`claude-limit:${login.loginId}`,
							(client) => client.setCap(login.loginId, cents, this.#lifetime.signal),
							t("The monthly limit could not be saved. Try again."),
						);
					},
				},
				h(
					"div",
					{ class: "settings-copy" },
					limit.field.el,
					limit.error ? h("small", { role: "status" }, limit.error) : null,
				),
				h(
					"div",
					{ class: "connection-actions" },
					(() => {
						const save = button(busy ? t("Saving…") : t("Save"), () => undefined, {
							primary: true,
							disabled: busy,
						});
						save.type = "submit";
						return save;
					})(),
					button(
						t("Cancel"),
						() => {
							this.#claudeLimit = undefined;
							this.#draw();
						},
						{ disabled: busy },
					),
				),
			);
		}
		const used = formatUsdMicrodollars(login.monthSpendMicrousd ?? 0);
		const change = button(
			t("Change limit"),
			() => {
				this.#claudeLimit = { loginId: login.loginId, field: new MonthlyLimit(login.monthlyCapCents) };
				this.#draw();
			},
			{ disabled: busy },
		);
		change.dataset.focusKey = `claude-limit:${login.loginId}`;
		return h(
			"div",
			{ class: "connection-away" },
			h(
				"div",
				{ class: "settings-copy" },
				h(
					"span",
					null,
					typeof login.monthlyCapCents === "number"
						? t("{used} of {limit} this month (Qorpera's estimate)", {
								used,
								limit: formatUsdCents(login.monthlyCapCents),
							})
						: t("{used} this month (Qorpera's estimate)", { used }),
				),
			),
			this.#key ? change : null,
		);
	}
	#keyCard(login: WebClaudeLogin): HTMLElement {
		const busy = Boolean(this.#working);
		const logins = this.#claude?.logins ?? [];
		const plans = logins.filter((item) => !this.#costs(item) && !item.needsSignIn);
		const leaving = this.#claudeLeaving === login.loginId;
		const { hold, trouble } = login;
		const waits = new Set<string>();
		const say = (reason: ClaudeHoldReason, until?: string) => waits.add(claudeHoldText(reason, until, true));
		if (login.needsSignIn) waits.add(t("This key no longer works. Replace it with a new one."));
		else {
			if (hold) say(hold.reason, hold.until);
			if (trouble && trouble !== hold?.reason) say(trouble);
		}
		const act = (label: string, key: string, onclick: () => void, disabled = false) => {
			const control = button(label, onclick, { disabled: busy || disabled });
			control.dataset.focusKey = `${key}:${login.loginId}`;
			return control;
		};
		const moves = login.inUse ? plans : [];
		return h(
			"article",
			{ class: "connection-card", dataset: { claudeLoginId: login.loginId } },
			h("img", { class: "connection-logo", src: "./assets/provider-claude.svg", alt: "" }),
			h(
				"div",
				{ class: "settings-copy" },
				h(
					"strong",
					null,
					t("Claude API key"),
					login.inUse ? [" ", h("span", { class: "badge badge-ok" }, t("In use"))] : null,
				),
				login.keyHint ? h("small", { class: "connection-email" }, t("Key {hint}", { hint: login.keyHint })) : null,
				login.inUse ? null : h("small", { class: "connection-scope" }, t("Not in use.")),
				...[...waits].map((line) => h("small", { role: "status" }, line)),
			),
			h(
				"div",
				{ class: "connection-actions" },
				!login.inUse && !login.needsSignIn && this.#claude?.keyOpen && this.#client.useClaude
					? act(
							t("Use this"),
							"claude-use",
							() => void this.#useClaude(login),
							this.#claudeAsking === login.loginId,
						)
					: null,
				this.#key && !login.needsSignIn && ((hold && hold.reason !== "cap") || trouble)
					? act(
							t("Try again"),
							"claude-retry",
							() =>
								void this.#changeKey(
									`claude-retry:${login.loginId}`,
									(client) => client.retry(login.loginId, this.#lifetime.signal),
									t("That didn't work. Try again."),
								),
						)
					: null,
				this.#key && this.#claude?.keyOpen
					? act(t("Replace key"), "claude-replace", () => this.#openKeyForm(true))
					: null,
				act(
					t("Remove key"),
					"claude",
					() => void this.#signOutClaude(login),
					!this.#client.signOutClaude || leaving,
				),
			),
			this.#keySpend(login),
			this.#claudeParallelCapControl(login, logins),
			this.#costQuestion(login),
			leaving
				? h(
						"div",
						{ class: "connection-resets is-ready", role: "group" },
						h(
							"div",
							{ class: "settings-copy" },
							h("strong", null, t("Remove this key?")),
							h(
								"small",
								null,
								[
									moves.length === 1
										? t("New Claude work moves to {email}.", {
												email: moves[0]!.providerAccountEmail ?? t("your other Claude login"),
											})
										: moves.length
											? t("Pick the login new Claude work uses.")
											: "",
									t(
										"Chats, routines and waiting work on this key stop. Routines stay paused until you turn them on again.",
									),
									t("The key still exists at Anthropic. Delete it there too."),
								]
									.filter(Boolean)
									.join(" "),
							),
						),
						h(
							"div",
							{ class: "connection-actions" },
							...(moves.length > 1 ? moves : [moves[0]]).map((next) =>
								button(
									moves.length > 1
										? t("Use {email}", {
												email: next!.providerAccountEmail ?? t("your other Claude login"),
											})
										: t("Remove key"),
									() => void this.#signOutClaude(login, next),
									{ primary: true, disabled: busy },
								),
							),
							button(t("Cancel"), () => {
								this.#claudeLeaving = undefined;
								this.#draw();
							}),
						),
					)
				: null,
		);
	}
	#claudeCard(login: WebClaudeLogin): HTMLElement {
		if (login.kind === "api_key") return this.#keyCard(login);
		const logins = this.#claude?.logins ?? [];
		const several = logins.length > 1;
		const working = this.#working === `claude:${login.loginId}`;
		const using = this.#claudeReset?.loginId === login.loginId && this.#claudeReset.phase === "using";
		const usable = logins.filter((item) => item.loginId !== login.loginId && !item.needsSignIn);
		const others = usable.filter((item) => !this.#costs(item));
		const key = usable.find(
			(item) => this.#costs(item) && item.kind !== "other" && (item.kind === undefined || this.#claude?.keyOpen),
		);
		const idle = login.inUse === false || (several && !login.inUse);
		const leaving = this.#claudeLeaving === login.loginId && login.inUse === true;
		const signOut = button(working ? t("Signing out…") : t("Sign out"), () => void this.#signOutClaude(login), {
			disabled: Boolean(this.#working) || !this.#client.signOutClaude || using || leaving,
		});
		signOut.dataset.focusKey = `claude:${login.loginId}`;
		const switching = this.#working === `claude-use:${login.loginId}`;
		const use =
			idle && !login.needsSignIn && login.kind === undefined
				? button(switching ? t("Switching…") : t("Use this"), () => void this.#useClaude(login), {
						disabled: Boolean(this.#working) || !this.#client.useClaude,
					})
				: null;
		if (use) use.dataset.focusKey = `claude-use:${login.loginId}`;
		const leave = leaving
			? h(
					"div",
					{ class: "connection-resets is-ready", role: "group" },
					h(
						"div",
						{ class: "settings-copy" },
						h("strong", null, t("Sign out of this Claude login?")),
						h(
							"small",
							null,
							!others.length
								? t(
										"Chats, routines and waiting work on this login stop. Routines stay paused until you turn them on again. Claude Code work already running may finish first.",
									)
								: others.length === 1
									? t(
											"New Claude work moves to {email}. Chats, routines and waiting work on this login stop. Routines stay paused until you turn them on again. Claude Code work already running may finish first.",
											{ email: others[0]!.providerAccountEmail ?? t("your other Claude login") },
										)
									: t(
											"Pick the login new Claude work uses. Chats, routines and waiting work on this login stop. Routines stay paused until you turn them on again. Claude Code work already running may finish first.",
										),
							key ? [" ", t("You can use your API key for new Claude work instead."), " ", claudeCosts()] : null,
						),
					),
					h(
						"div",
						{ class: "connection-actions" },
						...(others.length
							? []
							: [
									button(
										t("Sign out"),
										() =>
											void this.#signOutClaude(
												login,
												undefined,
												usable.some((item) => item.kind === "api_key"),
											),
										{
											primary: true,
											disabled: Boolean(this.#working),
										},
									),
								]),
						...others.map((other) =>
							button(
								others.length === 1
									? t("Sign out")
									: t("Use {email}", { email: other.providerAccountEmail ?? t("your other Claude login") }),
								() => void this.#signOutClaude(login, other),
								{ primary: true, disabled: Boolean(this.#working) },
							),
						),
						key
							? button(t("Sign out and use the key"), () => void this.#signOutClaude(login, key), {
									disabled: Boolean(this.#working),
								})
							: null,
						button(t("Cancel"), () => {
							this.#claudeLeaving = undefined;
							this.#draw();
						}),
					),
				)
			: null;
		return h(
			"article",
			{ class: "connection-card", dataset: { claudeLoginId: login.loginId } },
			h("img", { class: "connection-logo", src: "./assets/provider-claude.svg", alt: "" }),
			h(
				"div",
				{ class: "settings-copy" },
				h(
					"strong",
					null,
					t("Claude"),
					several && login.inUse ? [" ", h("span", { class: "badge badge-ok" }, t("In use"))] : null,
				),
				h(
					"small",
					{ class: "connection-email" },
					login.providerAccountEmail ??
						(login.validUntil
							? t("Signed in {date}", { date: fmtDate(login.createdAt) })
							: t("Email unavailable")),
				),
				login.validUntil && !login.needsSignIn
					? h("small", null, t("Works until {date}.", { date: fmtDate(login.validUntil) }))
					: null,
				login.otherAccount
					? h("small", { role: "status" }, t("This looks like another Claude account than before."))
					: null,
				h(
					"small",
					{ class: "connection-scope" },
					idle
						? this.#fills(login)
							? t("For work this company starts by itself. What you start goes to the login marked In use.")
							: logins.some((item) => item.inUse)
								? t("Not in use. New Claude work goes to the login marked In use.")
								: t("Not in use.")
						: t("Claude chats, Claude Code work and the routines you put on it, in all your companies."),
				),
				login.needsSignIn ? h("small", { role: "status" }, t("Claude no longer accepts this sign-in.")) : null,
			),
			h(
				"div",
				{ class: "connection-actions" },
				login.needsSignIn ? this.#signInAgain("anthropic", login) : use,
				this.#signInForYear(login),
				signOut,
			),
			...(!login.needsSignIn && (this.#claudeReadable() || login.usage) ? this.#claudeUsage(login, using) : []),
			...(login.needsSignIn ? [] : this.#planRoom(login.loginId)),
			this.#claudeParallelCapControl(login, logins),
			this.#costQuestion(login),
			leave,
		);
	}
	#claudeUsage(login: WebClaudeLogin, using: boolean): HTMLElement[] {
		const limitResetAt = claudeLimitResetAt(login.usage, Date.now());
		const refilling = new Set(using && this.#claudeReset ? REFILLS[this.#claudeReset.kind] : []);
		const shown = login.usage?.windows.length || login.usage?.credits ? login.usage : undefined;
		const unmarked = using && !shown?.windows.some((window) => refilling.has(window.id));
		const status = () => h("span", { class: "muted", role: "status" }, t("Using a reset…"));
		const bars =
			unmarked && !shown
				? h("div", { class: "connection-usage" }, status())
				: this.#bars(shown, true, using ? undefined : limitResetAt, refilling, false);
		if (unmarked && shown) bars.prepend(status());
		// WHY: an idle sign-in's key lapses after hours and only a Claude task renews it; till then a read finds nothing new.
		if (
			!using &&
			!this.#memberRefreshing &&
			!(login.usage && Date.now() - Date.parse(login.usage.observedAt) <= USAGE_FRESH_MS)
		)
			bars.append(
				h(
					"span",
					{ class: "muted" },
					(this.#claude?.logins.length ?? 0) > 1 && !login.inUse && !this.#fills(login)
						? t("Usage updates once this login is in use and Claude works on a task.")
						: t("Usage updates the next time Claude works on a task."),
				),
			);
		return [bars, ...this.#claudeResets(login, limitResetAt !== undefined)];
	}
	async #disconnect(connection: NativeMemberConnection): Promise<void> {
		if (this.#working || this.#lifetime.signal.aborted) return;
		this.#working = connection.connectionId;
		this.#draw();
		let failed = false;
		try {
			await this.#client.revokeConnection({ providerConnectionId: connection.connectionId }, this.#lifetime.signal);
		} catch {
			failed = true;
		} finally {
			this.#working = undefined;
			if (!this.#lifetime.signal.aborted) await this.#refresh();
		}
		if (
			failed &&
			!this.#lifetime.signal.aborted &&
			!this.#error &&
			this.#connections?.connections.some(
				(item) => item.connectionId === connection.connectionId && item.connectionStatus !== "revoked",
			)
		) {
			this.#error = t("The account could not be disconnected. Try again.");
			this.#draw();
		}
	}
	async #signOutEverywhere(login: WebAccountLogin): Promise<void> {
		if (this.#working || this.#lifetime.signal.aborted || !this.#client.signOutEverywhere) return;
		this.#working = `everywhere:${login.loginId}`;
		this.#error = undefined;
		this.#draw();
		let failed = false;
		try {
			await this.#client.signOutEverywhere(login.loginId, this.#lifetime.signal);
		} catch {
			failed = true;
		} finally {
			this.#working = undefined;
			if (!this.#lifetime.signal.aborted) await this.#refresh();
		}
		if (failed && !this.#lifetime.signal.aborted && !this.#error) {
			this.#error = t("You could not be signed out everywhere. Try again.");
			this.#draw();
		}
	}
	async #setAway(connection: WebMemberConnection): Promise<void> {
		if (this.#working || !this.#client.setWorkWhileAway) return;
		this.#working = connection.connectionId;
		this.#error = undefined;
		this.#draw();
		let failed = false;
		let busy = false;
		try {
			await this.#client.setWorkWhileAway(
				connection.connectionId,
				connection.allowAutonomous !== true,
				this.#lifetime.signal,
			);
		} catch (error) {
			failed = true;
			busy = error instanceof PlanSwitchBusyError;
		}
		if (this.#lifetime.signal.aborted) return;
		await this.#refresh();
		if (this.#lifetime.signal.aborted) return;
		this.#working = undefined;
		if (failed)
			this.#error = busy
				? t("Busy right now. Try again in a moment.")
				: t("“Work while you're away” could not be changed. Try again.");
		this.#draw();
	}
	#away(connection: WebMemberConnection): HTMLElement | null {
		if (!planLogin(connection) || !live(connection) || !this.#client.setWorkWhileAway) return null;
		const on = connection.allowAutonomous === true;
		const lever = h("button", {
			type: "button",
			role: "switch",
			class: "routine-switch",
			"aria-checked": String(on),
			"aria-label": t("Work while you're away"),
			onclick: () => void this.#setAway(connection),
		});
		if (this.#working) lever.setAttribute("aria-disabled", "true");
		if (this.#working === connection.connectionId) lever.setAttribute("aria-busy", "true");
		lever.dataset.focusKey = `away:${connection.connectionId}`;
		return h(
			"div",
			{ class: "connection-away" },
			h(
				"div",
				{ class: "settings-copy" },
				h("strong", null, t("Work while you're away")),
				h(
					"small",
					null,
					t(
						"Your agents may use this plan for routines while you're away. Routines that start on a webhook or a file change never use it.",
					),
				),
			),
			lever,
		);
	}
	#account(connection: WebMemberConnection, showAdded: boolean): HTMLElement {
		const provider = PROVIDERS.find((item) => item.id === connection.provider)!;
		const email = connection.providerAccountEmail;
		const account = this.#accountLogins.get(connection.connectionId);
		const signOut = button(
			this.#working === connection.connectionId
				? account
					? t("Stopping…")
					: t("Signing out…")
				: account
					? t("Stop using here")
					: t("Sign out"),
			() => void this.#disconnect(connection),
			{ disabled: Boolean(this.#working) },
		);
		signOut.dataset.focusKey = `signout:${connection.connectionId}`;
		const everywhere =
			account && this.#client.signOutEverywhere
				? button(
						this.#working === `everywhere:${account.loginId}`
							? t("Signing out everywhere…")
							: t("Sign out everywhere"),
						() => void this.#signOutEverywhere(account),
						{ disabled: Boolean(this.#working) },
					)
				: null;
		if (everywhere) everywhere.dataset.focusKey = `everywhere:${account?.loginId}`;
		const refused = needsSignIn(connection, account);
		return h(
			"article",
			{ class: "connection-card", dataset: { connectionId: connection.connectionId } },
			h("img", { class: "connection-logo", src: `./assets/${provider.logo}`, alt: "" }),
			h(
				"div",
				{ class: "settings-copy" },
				h("strong", null, planLogin(connection) ? t("ChatGPT plan") : provider.label),
				h("small", { class: "connection-email" }, email ?? t("Email unavailable")),
				showAdded
					? h(
							"small",
							{ class: "connection-identity", title: t("Connection {id}", { id: connection.connectionId }) },
							t("Added {time} · {id}", {
								time: fmtTime(connection.consentedAt),
								id: connection.connectionId.slice(-8),
							}),
						)
					: null,
				account ? h("small", { class: "connection-scope" }, t("Used in all your companies")) : null,
				refused
					? h("small", { role: "status" }, t("ChatGPT no longer accepts this sign-in."))
					: !live(connection)
						? h("small", { role: "status" }, t("Sign out and add this account again to reconnect."))
						: null,
			),
			h("div", { class: "connection-actions" }, refused ? this.#signInAgain() : null, signOut, everywhere),
			refused ? null : this.#usage(connection),
			...(refused || !live(connection) ? [] : this.#planRoom(account?.loginId)),
			this.#away(connection),
		);
	}
	#login(login: WebAccountLogin): HTMLElement {
		const connection = this.#connections?.connections.find(
			(item) => login.connectionIds.includes(item.connectionId) && item.connectionStatus !== "revoked",
		);
		const working = this.#working === `everywhere:${login.loginId}`;
		const everywhere = button(
			working ? t("Signing out everywhere…") : t("Sign out everywhere"),
			() => void this.#signOutEverywhere(login),
			{ disabled: Boolean(this.#working) || !this.#client.signOutEverywhere },
		);
		everywhere.dataset.focusKey = `everywhere:${login.loginId}`;
		const usable = login.status === "active" && (!connection || live(connection));
		const refused = login.status === "needs_sign_in";
		return h(
			"article",
			{ class: "connection-card", dataset: { loginId: login.loginId } },
			h("img", { class: "connection-logo", src: "./assets/provider-openai.svg", alt: "" }),
			h(
				"div",
				{ class: "settings-copy" },
				h("strong", null, PROVIDERS[0]!.label),
				h("small", { class: "connection-email" }, login.providerAccountEmail ?? t("Email unavailable")),
				h("small", { class: "connection-scope" }, t("Used in all your companies")),
				refused
					? h("small", { role: "status" }, t("ChatGPT no longer accepts this sign-in."))
					: usable
						? null
						: h("small", { role: "status" }, t("Sign out and add this account again to reconnect.")),
			),
			h("div", { class: "connection-actions" }, refused ? this.#signInAgain() : null, everywhere),
			refused
				? null
				: connection
					? this.#usage(connection)
					: h("div", { class: "connection-usage muted" }, t("Usage unavailable")),
		);
	}
	#signInForYear(login: WebClaudeLogin): HTMLElement | null {
		if (!this.#claude?.yearKeys || login.needsSignIn || login.kind !== undefined) return null;
		const ends = login.validUntil ? Date.parse(login.validUntil) : undefined;
		if (ends !== undefined && ends - Date.now() > YEAR_KEY_RENEW_MS && !login.otherAccount) return null;
		const renew = this.#signInAgain("anthropic", login);
		if (ends === undefined) renew.textContent = t("Sign in for a year");
		return renew;
	}
	#signInAgain(provider: Provider = "openai", follows?: WebClaudeLogin): HTMLElement {
		const attempt = this.#attempts.get(provider);
		const again = button(t("Sign in again"), () => void this.#connect(provider, follows), {
			disabled:
				this.#loading ||
				!this.#client.onboardingAvailable ||
				!this.#begin ||
				Boolean(attempt?.starting || attempt?.login),
		});
		again.dataset.action = "sign-in-again";
		again.dataset.focusKey =
			provider === "openai" ? "sign-in-again" : `sign-in-again:${follows?.loginId ?? provider}`;
		return again;
	}
	#shown(): readonly WebMemberConnection[] {
		const connections = this.#connections?.connections ?? [];
		return this.#accountWide
			? connections.filter((connection) => this.#accountLogins.has(connection.connectionId))
			: connections;
	}
	#refreshReads(): WebMemberConnection[] {
		const shown = new Set(this.#shown().map((connection) => connection.connectionId));
		return loginsAUsageRefreshReads(this.#connections ?? { connections: [] }).filter((connection) =>
			shown.has(connection.connectionId),
		);
	}
	#usage(connection: NativeMemberConnection): HTMLElement {
		const unanswered =
			live(connection) &&
			this.#unansweredByOwnRefresh.has(connection.connectionId) &&
			this.#unansweredByOwnRefresh.get(connection.connectionId) === connection.providerAccountUsage?.observedAt
				? h(
						"span",
						{ class: "connection-usage-limit", role: "status" },
						t(
							"ChatGPT did not answer for this account just now. If this stays, sign out and add this account again.",
						),
					)
				: null;
		return this.#bars(
			connection.providerAccountUsage,
			live(connection),
			connection.usageLimitResetAt,
			new Set(),
			true,
			unanswered,
		);
	}
	#credits(credits: WebProviderCredits | undefined, stale: boolean): HTMLElement | null {
		if (!credits) return null;
		const currency = credits.currency;
		let summary: string | undefined;
		if (credits.unlimited === true) {
			summary = t("Unlimited");
		} else if (credits.balance !== undefined && credits.limit !== undefined) {
			summary = t("{balance} left of {limit}", {
				balance: formatCreditAmount(credits.balance, currency),
				limit: formatCreditAmount(credits.limit, currency),
			});
		} else if (credits.used !== undefined && credits.limit !== undefined) {
			summary = t("{used} of {limit} used", {
				used: formatCreditAmount(credits.used, currency),
				limit: formatCreditAmount(credits.limit, currency),
			});
		} else if (credits.balance !== undefined) {
			summary = t("{balance} available", { balance: formatCreditAmount(credits.balance, currency) });
		} else if (credits.hasCredits === false) {
			summary = t("No credits available");
		} else if (credits.hasCredits === true) {
			summary = t("Credits active");
		}
		if (!summary) return null;
		let remainingPercent: number | undefined;
		if (credits.limit !== undefined && credits.limit > 0) {
			if (credits.balance !== undefined) {
				remainingPercent = Math.max(0, Math.min(100, Math.round((credits.balance / credits.limit) * 100)));
			} else if (credits.used !== undefined) {
				remainingPercent = Math.max(
					0,
					Math.min(100, Math.round(((credits.limit - credits.used) / credits.limit) * 100)),
				);
			}
		}
		const fill = remainingPercent !== undefined ? h("span") : null;
		if (fill && remainingPercent !== undefined) fill.style.width = `${remainingPercent}%`;
		return h(
			"div",
			{ class: "connection-usage-window connection-usage-credits" },
			h(
				"div",
				{ class: "connection-usage-heading" },
				h("span", { class: "connection-usage-label" }, t("API credits")),
				h("span", null, summary),
			),
			fill && remainingPercent !== undefined
				? h(
						"div",
						{
							class: `connection-usage-meter${remainingPercent <= 15 ? " is-low" : ""}${stale ? " is-stale" : ""}`,
							role: "meter",
							"aria-label": t("API credits"),
							"aria-valuemin": 0,
							"aria-valuemax": 100,
							"aria-valuenow": remainingPercent,
							"aria-valuetext": summary,
						},
						fill,
					)
				: null,
		);
	}
	#bars(
		usage: UsageReading | undefined,
		usable: boolean,
		limitResetAt: string | undefined,
		refilling: ReadonlySet<string> = new Set(),
		limitDatesReading = true,
		unanswered: HTMLElement | null = null,
	): HTMLElement {
		const now = Date.now();
		const limitResetIn = limitResetAt ? Date.parse(limitResetAt) - now : 0;
		const limitReached = usable && limitResetIn > 0;
		const limitNotice = limitReached
			? h(
					"span",
					{ class: "connection-usage-limit" },
					t("Usage limit reached · resets in {time}", { time: resetCountdown(limitResetIn) }),
				)
			: null;
		if (!usage || !usable)
			return h("div", { class: "connection-usage muted" }, limitNotice ?? t("Usage unavailable"), unanswered);
		const stale =
			(limitDatesReading && limitReached) ||
			now - Date.parse(usage.observedAt) > USAGE_FRESH_MS ||
			Date.parse(usage.observedAt) > now;
		const checked = fmtTime(usage.observedAt);
		const dated = Date.parse(usage.observedAt) <= now;
		const named = usage.windows.length > 1;
		return h(
			"div",
			{ class: "connection-usage" },
			limitNotice,
			unanswered,
			...usage.windows.map((window) => {
				if (refilling.has(window.id))
					return h(
						"div",
						{ class: "connection-usage-window" },
						named ? h("span", { class: "connection-usage-label", "aria-hidden": "true" }, window.label) : null,
						h(
							"div",
							{ class: "connection-usage-heading" },
							h("span", { role: "status" }, t("Using a reset…")),
							h("span"),
						),
						h(
							"div",
							{
								class: "connection-usage-meter refilling",
								role: "meter",
								"aria-label": t("{label} remaining usage", { label: window.label }),
								"aria-valuemin": 0,
								"aria-valuemax": 100,
								"aria-valuetext": t("Using a reset…"),
							},
							h("span"),
						),
					);
				const resetIn = window.resetAt ? Date.parse(window.resetAt) - now : undefined;
				const expired = resetIn !== undefined && resetIn <= 0;
				const remaining = Math.round((100 - window.usedPercent) * 10) / 10;
				const value = expired
					? t("Usage unavailable")
					: stale
						? dated
							? t("{percent}% left at last check · {time}", { percent: remaining, time: checked })
							: t("{percent}% left at last check", { percent: remaining })
						: t("{percent}% left", { percent: remaining });
				const fill = h("span");
				fill.style.width = `${remaining}%`;
				return h(
					"div",
					{ class: "connection-usage-window" },
					named ? h("span", { class: "connection-usage-label", "aria-hidden": "true" }, window.label) : null,
					h(
						"div",
						{ class: "connection-usage-heading" },
						h(
							"span",
							{ class: "connection-usage-reset", title: window.resetAt ? fmtTime(window.resetAt) : undefined },
							expired
								? t("Reset passed · awaiting updated usage")
								: resetIn === undefined
									? t("Reset time unavailable")
									: t("Resets in {time}", { time: resetCountdown(resetIn) }),
						),
						h("span", { title: t("Last checked {time}", { time: checked }) }, value),
					),
					expired
						? null
						: h(
								"div",
								{
									class: `connection-usage-meter${remaining <= 20 ? " is-low" : ""}${stale ? " is-stale" : ""}`,
									role: "meter",
									"aria-label": t("{label} remaining usage", { label: window.label }),
									"aria-valuemin": 0,
									"aria-valuemax": 100,
									"aria-valuenow": remaining,
									"aria-valuetext": value,
								},
								fill,
							),
				);
			}),
			this.#credits(usage.credits, stale),
		);
	}
	#yearKeyWords(attempt: Attempt): string | undefined {
		if (!this.#claude?.yearKeys) return undefined;
		const email = attempt.follows?.providerAccountEmail;
		if (email)
			return t(
				"Sign in on Claude's page as {email}, then paste the code here. It lasts a year, and your chats, routines and companies stay on it.",
				{ email },
			);
		if (attempt.follows)
			return t(
				"Sign in on Claude's page with the same account, then paste the code here. It lasts a year, and your chats, routines and companies stay on it.",
			);
		return this.#claude.logins.some((login) => login.kind === undefined)
			? t(
					"Sign in on Claude's page with an account that is not here yet, then paste the code here. It lasts a year.",
				)
			: t("Sign in on Claude's page, then paste the code here. It lasts a year.");
	}
	#attempt(provider: (typeof PROVIDERS)[number], attempt: Attempt): HTMLElement {
		const canConnect = Boolean(this.#client.onboardingAvailable && this.#begin);
		const claude = Boolean(attempt.login?.submitCode);
		const inUse = provider.id === "anthropic" ? this.#claude?.logins.find((login) => login.inUse) : undefined;
		const status = attempt.starting
			? t("Preparing sign-in. The first time can take a minute or two.")
			: attempt.sending || attempt.saving
				? t("Connecting Claude…")
				: attempt.login && claude
					? (attempt.error ??
						this.#yearKeyWords(attempt) ??
						(inUse
							? t(
									"Sign in on Claude's page with the other account, then paste the code here. {email} stays in use until you pick the new one.",
									{ email: claudeName(inUse) ?? inUse.providerAccountEmail ?? t("Your Claude login") },
								)
							: t("Sign in on Claude's page, then paste the code it shows you here.")))
					: attempt.login
						? t("Waiting for you to finish signing in…")
						: (attempt.error ?? t("Sign-in has not finished."));
		const action = attempt.login
			? button(t("Cancel"), () => {
					this.#attempts.delete(provider.id);
					this.#signIns.changed();
					this.el.querySelector<HTMLButtonElement>(".connection-add")?.focus();
				})
			: button(
					attempt.starting ? t("Connecting…") : t("Try again"),
					() => void this.#connect(provider.id, attempt.follows),
					{
						disabled: !canConnect || this.#loading || attempt.starting,
					},
				);
		action.dataset.focusKey = `attempt:${provider.id}`;
		if (attempt.sending) action.setAttribute("aria-disabled", "true");
		const login = attempt.login;
		const codeForm =
			login && claude && !attempt.saving
				? h(
						"form",
						{
							class: "connection-code",
							onsubmit: (event: Event) => {
								event.preventDefault();
								void this.#sendCode(attempt);
							},
						},
						h("label", { for: `connection-code-${provider.id}` }, t("Paste the code from Claude")),
						h("input", {
							id: `connection-code-${provider.id}`,
							type: "text",
							autocomplete: "off",
							autocapitalize: "off",
							spellcheck: "false",
							maxlength: "600",
							value: attempt.code ?? "",
							disabled: attempt.sending === true,
							dataset: { focusKey: `code:${provider.id}` },
							oninput: (event: Event) => {
								attempt.code = (event.target as HTMLInputElement).value;
								if (startsAsClaudeKey(attempt.code)) void this.#sendCode(attempt);
							},
						}),
						(() => {
							const connect = button(attempt.sending ? t("Connecting…") : t("Connect"), () => undefined, {
								disabled: attempt.sending === true,
							});
							connect.type = "submit";
							connect.dataset.focusKey = `connect:${provider.id}`;
							return connect;
						})(),
						h("small", null, t("Claude chats, Claude Code work and the routines you put on it.")),
					)
				: null;
		return h(
			"article",
			{ class: "connection-card connection-attempt" },
			h("img", { class: "connection-logo", src: `./assets/${provider.logo}`, alt: "" }),
			h(
				"div",
				{ class: "settings-copy" },
				h(
					"strong",
					null,
					attempt.follows
						? t("New Claude sign-in")
						: inUse && !inUse.kind
							? t("Another Claude login")
							: provider.label,
				),
				h("small", { role: "status", tabindex: -1, dataset: { focusKey: `status:${provider.id}` } }, status),
			),
			action,
			login && (login.interactionUrl || login.userCode)
				? h(
						"div",
						{ class: "connection-sign-in" },
						login.userCode ? h("p", null, `${t("Your code:")} `, h("code", null, login.userCode)) : null,
						login.interactionUrl
							? h(
									"a",
									{
										class: "btn btn-primary",
										href: login.interactionUrl,
										target: "_blank",
										rel: "noopener noreferrer",
										referrerpolicy: "no-referrer",
										dataset: { focusKey: `login:${provider.id}` },
									},
									claude
										? t("Open Claude sign-in")
										: t("Open {provider} sign-in", {
												provider: provider.id === "openai" ? "OpenAI" : "Anthropic",
											}),
								)
							: null,
						claude ? codeForm : h("small", null, t("This page updates by itself when you are done.")),
					)
				: null,
		);
	}
	#armUsageClock(): void {
		clearTimeout(this.#usageClock);
		// WHY: Skip hidden polls while keeping a detached cached panel armed so reattaching resumes refreshes.
		if (this.#lifetime.signal.aborted || document.hidden) return;
		if (!this.#shown().some(live) && !this.#claudeReadable()) return;
		this.#usageClock = setTimeout(() => {
			if (this.#lifetime.signal.aborted || document.hidden) return;
			if (!this.el.isConnected) {
				this.#armUsageClock();
				return;
			}
			void this.#refreshUsage();
		}, 60_000);
	}
	#attemptCard(provider: (typeof PROVIDERS)[number], attempt: Attempt): HTMLElement {
		const canConnect = Boolean(this.#client.onboardingAvailable && this.#begin);
		const inUseEmail =
			provider.id === "anthropic"
				? this.#claude?.logins.find((login) => login.inUse)?.providerAccountEmail
				: undefined;
		const key = [
			presentationLocale(),
			provider.id,
			attempt.starting ? "1" : "0",
			attempt.sending ? "1" : "0",
			attempt.saving ? "1" : "0",
			attempt.error ?? "",
			attempt.login?.clientConnectionId ?? "",
			attempt.login?.interactionUrl ?? "",
			attempt.login?.userCode ?? "",
			attempt.login?.submitCode ? "1" : "0",
			inUseEmail ?? "",
			this.#claude?.yearKeys ? "1" : "0",
			attempt.follows?.loginId ?? "",
			canConnect ? "1" : "0",
			this.#loading ? "1" : "0",
		].join("\0");
		const kept = this.#attemptCards.get(provider.id);
		if (kept && kept.attempt === attempt && kept.key === key) return kept.el;
		const el = this.#attempt(provider, attempt);
		this.#attemptCards.set(provider.id, { key, attempt, el });
		return el;
	}
	#draw(): void {
		this.#armUsageClock();
		if (this.el.firstChild !== this.#section) replace(this.el, this.#section);
		const focusKey = this.el.contains(document.activeElement)
			? (document.activeElement as HTMLElement).dataset.focusKey
			: undefined;
		const accounts = (this.#connections?.connections ?? []).filter(
			(connection) =>
				connection.connectionStatus !== "revoked" &&
				PROVIDERS.some((provider) => provider.id === connection.provider) &&
				![...this.#attempts.values()].some(
					(attempt) => attempt.login?.clientConnectionId === connection.clientConnectionId && !live(connection),
				),
		);
		const refused = (connection: WebMemberConnection) =>
			needsSignIn(connection, this.#accountLogins.get(connection.connectionId));
		const cardAccounts = accounts.filter(
			(connection) =>
				!refused(connection) ||
				connection.providerAccountEmail === undefined ||
				!accounts.some((other) => lookalike(other) === lookalike(connection) && live(other) && !refused(other)),
		);
		const lookalikes = new Map<string, number>();
		for (const key of cardAccounts.map(lookalike)) lookalikes.set(key, (lookalikes.get(key) ?? 0) + 1);
		const canConnect = Boolean(this.#client.onboardingAvailable && this.#begin);
		const keyOffered = this.#keyOffered();
		const accountWide = Boolean(this.#accountWide);
		const cards = accountWide
			? this.#logins.filter((login) => !replaced(login, this.#logins)).map((login) => this.#login(login))
			: [
					...cardAccounts.map((connection) =>
						this.#account(connection, (lookalikes.get(lookalike(connection)) ?? 0) > 1),
					),
					...[...(this.#claude?.logins ?? [])]
						.sort((a, b) => Number(Boolean(b.inUse)) - Number(Boolean(a.inUse)))
						.map((login) => this.#claudeCard(login)),
				];
		const signedOut = new Set(
			(this.#claude?.logins ?? []).filter((login) => login.needsSignIn).map((login) => login.loginId),
		);
		const sum = accountWide ? null : planSumRow(this.#planShares.filter((plan) => !signedOut.has(plan.loginId)));
		if (sum) cards.unshift(sum);
		const busy = this.#loading || this.#memberRefreshing || this.#claudeReset?.phase === "using";
		const refresh = button(
			this.#memberRefreshing ? t("Refreshing…") : this.#updated ? t("Updated") : t("Refresh"),
			() => {
				if (!busy) void this.#refreshNow();
			},
			{ small: true },
		);
		if (busy) refresh.setAttribute("aria-disabled", "true");
		refresh.dataset.focusKey = "refresh";
		const openai = this.#attempts.get("openai");
		const straightToChatGpt =
			!keyOffered && !this.#plan && this.#offered.length === 1 && this.#offered[0]?.id === "openai";
		const add = accountWide
			? button(t("Add ChatGPT subscription"), () => void this.#connect("openai"), {
					disabled: this.#loading || !canConnect || Boolean(openai?.starting || openai?.login),
				})
			: button(
					straightToChatGpt ? t("Add ChatGPT subscription") : t("Add account"),
					() => {
						if (straightToChatGpt) {
							void this.#connect("openai");
							return;
						}
						this.#adding = !this.#adding;
						if (this.#adding) void this.#checkPlan();
						this.#draw();
						this.el
							.querySelector<HTMLButtonElement>(
								this.#adding ? ".connection-provider-picker button:not(:disabled)" : ".connection-add",
							)
							?.focus();
					},
					{
						disabled:
							this.#loading ||
							!(canConnect || keyOffered) ||
							(straightToChatGpt && Boolean(openai?.starting || openai?.login)),
					},
				);
		add.classList.add("connection-add");
		add.dataset.focusKey = "add";
		if (!accountWide && !straightToChatGpt) {
			add.setAttribute("aria-expanded", String(this.#adding));
			add.setAttribute("aria-controls", "connection-provider-picker");
		}
		replace(this.#heading, h("h2", null, t("Model accounts")), refresh);
		const notes = [
			accountWide
				? h(
						"p",
						{ class: "connection-note muted" },
						t("A ChatGPT subscription you add here is used in all your companies."),
					)
				: null,
			this.#usageError ? h("p", { class: "muted", role: "status" }, this.#usageError) : null,
			this.#outcome ? h("p", { class: "muted", role: "status" }, this.#outcome) : null,
			this.#error
				? h(
						"p",
						{ class: "muted", role: "status" },
						this.#error,
						" ",
						button(t("Try again"), () => void this.#refresh(), { small: true }),
					)
				: null,
		].filter((node): node is HTMLParagraphElement => node !== null);
		this.#notes.hidden = notes.length === 0;
		replace(this.#notes, ...notes);
		const activeAttempts = new Set<Provider>();
		const attemptElements = PROVIDERS.flatMap((provider) => {
			const attempt = this.#attempts.get(provider.id);
			if (!attempt || (accountWide && provider.id !== "openai")) return [];
			activeAttempts.add(provider.id);
			return [this.#attemptCard(provider, attempt)];
		});
		for (const provider of [...this.#attemptCards.keys()]) {
			if (!activeAttempts.has(provider)) this.#attemptCards.delete(provider);
		}
		const listItems: HTMLElement[] = [
			...cards,
			...attemptElements,
			...(this.#keyForm ? [this.#keyForm.el] : []),
			...(this.#planStarting || this.#plan?.finishing || this.#planMessage
				? [
						h(
							"p",
							{ class: "connection-plan muted", role: "status" },
							this.#planStarting
								? t("Opening ChatGPT…")
								: this.#plan?.finishing
									? t("Finishing your ChatGPT sign-in…")
									: this.#planMessage,
						),
					]
				: []),
			...(this.#loading
				? [h("p", { class: "connection-empty muted", role: "status" }, t("Checking…"))]
				: !cards.length && !(accountWide ? openai : this.#attempts.size) && !this.#keyForm && !this.#error
					? [h("p", { class: "connection-empty muted" }, t("No model accounts connected."))]
					: []),
			h(
				"div",
				{ class: "connection-add-area" },
				add,
				!canConnect && !keyOffered
					? h("small", { class: "muted" }, t("Adding accounts is not available yet."))
					: null,
				accountWide
					? null
					: h(
							"div",
							{
								id: "connection-provider-picker",
								class: "connection-provider-picker",
								hidden: !this.#adding,
							},
							h("p", null, t("Choose a model provider")),
							...this.#offered
								.filter((provider) => provider.id !== "anthropic" || this.#claude?.signInOpen === true)
								.map((provider) => {
									const choice = button(
										[
											h("img", {
												class: "connection-logo",
												src: `./assets/${provider.logo}`,
												alt: "",
											}),
											provider.id === "anthropic" && this.#claude?.logins.some((login) => !login.kind)
												? t("Another Claude login")
												: provider.label,
										],
										() => void this.#connect(provider.id),
										{
											disabled: Boolean(
												!canConnect ||
													this.#attempts.get(provider.id)?.starting ||
													this.#attempts.get(provider.id)?.login,
											),
										},
									);
									choice.dataset.focusKey = `provider:${provider.id}`;
									return choice;
								}),
							keyOffered
								? (() => {
										const choice = button(
											[
												h("img", {
													class: "connection-logo",
													src: "./assets/provider-claude.svg",
													alt: "",
												}),
												t("Claude API key"),
											],
											() => this.#openKeyForm(),
											{ disabled: this.#keyForm !== undefined },
										);
										choice.dataset.focusKey = "provider:claude-key";
										return choice;
									})()
								: null,
							this.#planAvailable && !accounts.some((connection) => planLogin(connection) && live(connection))
								? (() => {
										const choice = button(
											[
												h("img", {
													class: "connection-logo",
													src: "./assets/provider-openai.svg",
													alt: "",
												}),
												t("Continue with ChatGPT"),
											],
											() => void this.#connectPlan(),
											{ disabled: this.#planStarting || this.#plan?.finishing === true },
										);
										choice.dataset.focusKey = "provider:chatgpt-plan";
										return choice;
									})()
								: null,
						),
			),
		];
		reconcileChildren(this.#list, listItems);
		if (focusKey) {
			const target = [...this.el.querySelectorAll<HTMLElement>("[data-focus-key]")].find(
				(item) => item.dataset.focusKey === focusKey,
			);
			const next =
				target && !target.closest("[hidden]") && !target.matches(":disabled")
					? target
					: this.el.querySelector<HTMLButtonElement>(".connection-add");
			if (next && document.activeElement !== next) next.focus();
		}
	}
}
