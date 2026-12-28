import type {
	NativeExecutionConnections,
	NativeMemberConnection,
} from "@qorpera/cloud-client/cloud-native-subscription-control";
import { withAbortScopes } from "../../cloud/abort-scope.ts";
import { claudeKeyRefusal, claudeRefusal } from "../../cloud/client.ts";
import type {
	WebClaudeLogin,
	WebExecutionConnections,
	WebMemberConnection,
	WebNativeSubscription,
} from "../../cloud/native-subscription.ts";
import {
	CLAUDE_PAYER,
	claudeCanPay,
	claudeCostsMoney,
	type SessionClaude,
	sameSessionClaude,
} from "../../cloud/payer.ts";
import { type SessionPayer, selectSessionExecutionSponsor } from "../../cloud/session-input.ts";
import { withReply } from "../../cloud/wall-reply.ts";
import { claudeCosts, claudeHold, claudeName } from "../../ui/claude-words.ts";
import { button, fmtTime, h, replace } from "../../ui/dom.ts";
import { presentationLocale, t } from "../../ui/preferences.ts";
import type { RunPayer } from "../../ui/run-failure.ts";
import type { CompanyController } from "../company.ts";

function currentWindows(
	connection: NativeMemberConnection,
	now: number,
): NonNullable<NativeMemberConnection["providerAccountUsage"]>["windows"] | "limit" | undefined {
	if (connection.usageLimitResetAt && Date.parse(connection.usageLimitResetAt) > now) return "limit";
	const observedAt = Date.parse(connection.providerAccountUsage?.observedAt ?? "");
	if (!Number.isFinite(observedAt) || observedAt < now - 5 * 60_000 || observedAt > now + 60_000) return undefined;
	const windows =
		connection.providerAccountUsage?.windows.filter(
			(window) => !window.resetAt || Date.parse(window.resetAt) > now,
		) ?? [];
	return windows.length ? windows : undefined;
}

function remainingAllowance(connection: NativeMemberConnection, now: number): number | undefined {
	const windows = currentWindows(connection, now);
	if (windows === "limit") return 0;
	return windows ? Math.min(...windows.map((window) => 100 - window.usedPercent)) : undefined;
}

function pacedRoom(connection: NativeMemberConnection, now: number): number | undefined {
	const windows = currentWindows(connection, now);
	if (windows === "limit") return 0;
	if (!windows) return undefined;
	return Math.min(
		...windows.map((window) => {
			const reset = Date.parse(window.resetAt ?? "");
			const share =
				window.windowSeconds && window.windowSeconds > 0 && Number.isFinite(reset)
					? (reset - now) / (window.windowSeconds * 1000)
					: 1;
			return (100 - window.usedPercent) / Math.max(0.05, Math.min(1, share));
		}),
	);
}

function loginRank(connection: WebMemberConnection, now: number): readonly number[] {
	const remaining = remainingAllowance(connection, now);
	return [
		connection.recentTurns?.refused === true ? 1 : 0,
		remaining === 0 ? 1 : 0,
		(remaining === undefined || remaining >= 20) && connection.recentTurns?.completed === true ? 0 : 1,
		-(pacedRoom(connection, now) ?? -1),
	];
}

const refusedSignIn = (connection: NativeMemberConnection): boolean =>
	(connection as WebMemberConnection).loginStatus === "needs_sign_in";

function compareRanks(a: readonly number[], b: readonly number[]): number {
	for (let index = 0; index < a.length; index++) {
		const difference = (a[index] ?? 0) - (b[index] ?? 0);
		if (difference) return difference;
	}
	return 0;
}

function sameSponsor(a: SessionPayer | undefined, b: SessionPayer | undefined): boolean {
	if (a === b) return true;
	if (!a || !b || a === CLAUDE_PAYER || b === CLAUDE_PAYER) return false;
	return (
		a.connectionId === b.connectionId &&
		a.provider === b.provider &&
		a.nativeHarness === b.nativeHarness &&
		a.sponsorBindingId === b.sponsorBindingId &&
		a.sponsorVersion === b.sponsorVersion &&
		a.computeIdentityId === b.computeIdentityId &&
		a.workerClass === b.workerClass
	);
}

const SVG = "http://www.w3.org/2000/svg";

function usageRing(done: boolean): SVGSVGElement {
	const ring = document.createElementNS(SVG, "svg");
	ring.setAttribute("class", done ? "usage-wall-ring done" : "usage-wall-ring");
	ring.setAttribute("viewBox", "0 0 24 24");
	ring.setAttribute("aria-hidden", "true");
	const shapes: [string, Record<string, string>][] = [
		["circle", { cx: "12", cy: "12", r: "9", class: "track" }],
		done
			? ["path", { d: "m8 12.5 2.6 2.6L16 9.6", class: "tick" }]
			: ["circle", { cx: "12", cy: "12", r: "9", class: "fill" }],
	];
	for (const [tag, attributes] of shapes) {
		const shape = document.createElementNS(SVG, tag);
		for (const [attribute, value] of Object.entries(attributes)) shape.setAttribute(attribute, value);
		ring.append(shape);
	}
	return ring;
}

export function usageCard(
	title: string,
	detail: string | undefined,
	done: boolean,
	actions: readonly HTMLElement[],
): HTMLElement {
	return h(
		"div",
		{ class: "usage-wall" },
		usageRing(done),
		h(
			"div",
			{ class: "usage-wall-text" },
			h("p", { class: "usage-wall-title" }, title),
			detail ? h("p", { class: "usage-wall-sub" }, detail) : null,
		),
		actions.length ? h("div", { class: "usage-wall-actions" }, ...actions) : null,
	);
}

export const ACCOUNT_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000, 10_000, 30_000, 60_000];

const CLAUDE_READ_EVERY_MS = 60_000;
const EXECUTION_CACHE_TTL_MS = 30_000;

interface ExecutionCache {
	connections?: { value: WebExecutionConnections; at: number };
	sessionAccounts: Map<string, { connectionId: string | undefined; at: number }>;
}

interface RenderSnapshot {
	readonly spectator: boolean;
	readonly room: boolean;
	readonly observed: WebExecutionConnections | undefined;
	readonly error: string | undefined;
	readonly selected: SessionPayer | undefined;
	readonly serverConnectionId: string | undefined;
	readonly locked: boolean;
	readonly canWrite: boolean;
	readonly busy: boolean;
	readonly sending: boolean;
	readonly hasRetry: boolean;
	readonly canSend: boolean;
	readonly available: readonly string[];
	readonly waiting: string | undefined;
	readonly sameLogin: { connectionId: string; count: number } | undefined;
	readonly moved:
		| { login: string | undefined; stuck: boolean; done: boolean; title: string; detail?: string }
		| undefined;
	readonly claudeOut: { login: WebClaudeLogin; until: string; next: WebClaudeLogin } | undefined;
	readonly claudeMoved: { loginId: string; account: string } | undefined;
	readonly claudeSwitching: boolean;
	readonly claudeAsk: WebClaudeLogin | undefined;
	readonly claudeLogins: readonly WebClaudeLogin[] | undefined;
	readonly claude: SessionClaude | undefined;
	readonly refusalShown: boolean;
	readonly modelReading: boolean;
	readonly locale: string;
}

const executionCaches = new WeakMap<CompanyController, ExecutionCache>();

function executionCacheFor(company: CompanyController): ExecutionCache {
	let cache = executionCaches.get(company);
	if (!cache) {
		cache = { sessionAccounts: new Map() };
		executionCaches.set(company, cache);
		if (company.signal.aborted) executionCaches.delete(company);
		else company.signal.addEventListener("abort", () => executionCaches.delete(company), { once: true });
	}
	return cache;
}

function invalidateExecutionCache(company: CompanyController, sessionId?: string): void {
	const cache = executionCaches.get(company);
	if (!cache) return;
	cache.connections = undefined;
	if (sessionId) cache.sessionAccounts.delete(sessionId);
	else cache.sessionAccounts.clear();
}

export interface SessionLogin {
	readonly connectionId: string;
	readonly account: string;
	readonly current: boolean;
}

export interface SessionModelReads {
	readonly reading: boolean;
	recheck(): void;
}

export class SessionExecutionView {
	readonly el = h("div", { class: "session-execution" });
	readonly #company: CompanyController;
	readonly #sessionId: string;
	readonly #native: WebNativeSubscription;
	readonly #changed: () => void;
	readonly #model: (() => SessionModelReads) | undefined;
	readonly #lifetime = new AbortController();
	#request: AbortController | undefined;
	#observed: WebExecutionConnections | undefined;
	#started = false;
	#busy = false;
	#inFlight: "blocking" | "background" | undefined;
	#generation = 0;
	#error: string | undefined;
	#lastRender: RenderSnapshot | undefined;
	#availableCache:
		| {
				readonly observed: WebExecutionConnections;
				readonly userId: string;
				readonly at: number;
				readonly validUntil: number;
				readonly ids: readonly string[];
		  }
		| undefined;
	#loginsCache:
		| {
				readonly observed: WebExecutionConnections;
				readonly available: readonly string[];
				readonly own: string | undefined;
				readonly locale: string;
				readonly list: readonly SessionLogin[];
		  }
		| undefined;
	#room = false;
	#serverSelection = false;
	#serverConnectionId: string | undefined;
	#usageHydratedAt: number | undefined;
	#usageRequest: AbortController | undefined;
	#refreshTimer: ReturnType<typeof setTimeout> | undefined;
	#failures = 0;
	#sameLogin: { connectionId: string; count: number } | undefined;
	#countedFor: string | undefined;
	#countRequest: AbortController | undefined;
	#moved: { login: string | undefined; stuck: boolean; done: boolean; title: string; detail?: string } | undefined;
	#claudeOut: { login: WebClaudeLogin; until: string; next: WebClaudeLogin } | undefined;
	#claudeMoved: { loginId: string; account: string } | undefined;
	#claudeSwitching = false;
	#claudeAsk: WebClaudeLogin | undefined;
	readonly #claudeCostly = new Set<string>();
	#claudeReadAt: number | undefined;
	#claudeLogins: readonly WebClaudeLogin[] | undefined;
	#claudeError: string | undefined;
	#claudeLoginsCache:
		| {
				readonly logins: readonly WebClaudeLogin[] | undefined;
				readonly claude: SessionClaude;
				readonly locale: string;
				readonly list: readonly SessionLogin[];
		  }
		| undefined;

	constructor(
		company: CompanyController,
		sessionId: string,
		native: WebNativeSubscription,
		changed: () => void,
		signal: AbortSignal,
		model?: () => SessionModelReads,
	) {
		this.#company = company;
		this.#sessionId = sessionId;
		this.#native = native;
		this.#changed = changed;
		this.#model = model;
		if (signal.aborted) this.dispose();
		else signal.addEventListener("abort", () => this.dispose(), { signal: this.#lifetime.signal, once: true });
		window.addEventListener("online", () => void this.refresh(), { signal: this.#lifetime.signal });
		window.addEventListener("focus", () => void this.refresh(), { signal: this.#lifetime.signal });
		document.addEventListener(
			"visibilitychange",
			() => {
				if (document.visibilityState === "visible") void this.refresh();
			},
			{ signal: this.#lifetime.signal },
		);
		window.addEventListener("pageshow", () => void this.refresh(), { signal: this.#lifetime.signal });
	}

	#cancelInFlight(): number {
		clearTimeout(this.#refreshTimer);
		this.#refreshTimer = undefined;
		this.#request?.abort();
		this.#request = undefined;
		this.#inFlight = undefined;
		return ++this.#generation;
	}

	get canSend(): boolean {
		const conversation = this.#company.conversation(this.#sessionId).get();
		const retry = conversation.retrySend;
		const files = conversation.attachments ?? [];
		if (retry)
			return (
				retry.text === withReply(conversation.answering, (conversation.draft ?? "").trim(), files.length) &&
				retry.files.length === files.length &&
				retry.files.every((file, index) => file === files[index])
			);
		return conversation.claude?.runs ? claudeCanPay(conversation.claude) : this.#accountCanSend();
	}

	#accountCanSend(): boolean {
		const conversation = this.#company.conversation(this.#sessionId).get();
		if (!conversation.executionSponsor || !this.#observed || this.#busy) return false;
		const connectionId = conversation.executionSponsor.connectionId;
		if (this.#serverSelection && connectionId !== this.#serverConnectionId) return false;
		if (!this.#available().includes(connectionId) && this.#waiting() !== connectionId) return false;
		try {
			const current = selectSessionExecutionSponsor(this.#observed, connectionId, this.#company.userId);
			return sameSponsor(current, conversation.executionSponsor);
		} catch {
			return false;
		}
	}

	update(): void {
		if (this.#lifetime.signal.aborted) return;
		const company = this.#company.store.get();
		const room =
			typeof company.sessions.find((s) => s.sessionId === this.#sessionId)?.executionScope?.roomId === "string";
		if (room !== this.#room) {
			this.#cancelInFlight();
			this.#busy = false;
			this.#started = false;
			this.#room = room;
			executionCaches.get(this.#company)?.sessionAccounts.delete(this.#sessionId);
		}
		const canRead =
			!company.accessLost &&
			company.team?.capabilities.read &&
			company.sessions.some((s) => s.sessionId === this.#sessionId);
		if (!canRead) {
			this.#cancelInFlight();
			this.#observed = undefined;
			this.#availableCache = undefined;
			this.#loginsCache = undefined;
			this.#started = false;
			this.#busy = false;
			if (company.accessLost) executionCaches.delete(this.#company);
			this.#usageHydratedAt = undefined;
			this.#usageRequest?.abort();
			this.#usageRequest = undefined;
			this.el.replaceChildren();
			this.#lastRender = undefined;
			return;
		}
		if (!this.#started) {
			this.#started = true;
			const cache = executionCacheFor(this.#company);
			const now = Date.now();
			const cachedConnections =
				cache.connections && now - cache.connections.at < EXECUTION_CACHE_TTL_MS
					? cache.connections.value
					: undefined;
			const conversation = this.#company.conversation(this.#sessionId).get();
			const serverSelection = Boolean(
				this.#native.selectSessionAccount && !conversation.retrySend && !conversation.sending,
			);
			const cachedAccount = cache.sessionAccounts.get(this.#sessionId);
			const freshAccount = cachedAccount !== undefined && now - cachedAccount.at < EXECUTION_CACHE_TTL_MS;
			if (cachedConnections && (!serverSelection || freshAccount)) {
				// WHY: Hydrate synchronously from the company cache so switching back to a thread unlocks Send at 0 ms.
				this.#observed = cachedConnections;
				this.#serverSelection = serverSelection;
				this.#serverConnectionId = serverSelection ? cachedAccount?.connectionId : undefined;
				this.#choose();
				void this.refresh({ background: true, useCachedConnections: true });
			} else if (cachedConnections) {
				void this.refresh({ useCachedConnections: true });
			} else {
				void this.refresh();
			}
		}
		this.#render();
	}

	async refresh(options?: { background?: boolean; useCachedConnections?: boolean }): Promise<void> {
		if (this.#lifetime.signal.aborted) return;
		this.#model?.().recheck();
		if (this.#busy) return;
		if (this.#inFlight === "background" && options?.background) return;
		const company = this.#company.store.get();
		if (
			company.accessLost ||
			!company.team?.capabilities.read ||
			!company.sessions.some((s) => s.sessionId === this.#sessionId)
		)
			return;
		const generation = this.#cancelInFlight();
		const request = new AbortController();
		this.#request = request;
		const background = options?.background === true && this.#observed !== undefined;
		let readClaude = false;
		await withAbortScopes([request.signal, this.#lifetime.signal], async (signal) => {
			this.#inFlight = background ? "background" : "blocking";
			if (!background) {
				this.#busy = true;
				if (!this.#failures) this.#error = undefined;
				this.#claudeError = undefined;
				this.#render();
				this.#changed();
			}
			const conversation = this.#company.conversation(this.#sessionId).get();
			this.#serverSelection = Boolean(
				this.#native.selectSessionAccount && !conversation.retrySend && !conversation.sending,
			);
			const cache = executionCacheFor(this.#company);
			const cachedConnections =
				options?.useCachedConnections &&
				cache.connections &&
				Date.now() - cache.connections.at < EXECUTION_CACHE_TTL_MS
					? cache.connections.value
					: undefined;
			let serverConnectionId: string | undefined;
			let fetchedConnections = false;
			const readConnections = async (): Promise<WebExecutionConnections> => {
				if (!this.#serverSelection) {
					if (cachedConnections) return cachedConnections;
					fetchedConnections = true;
					return this.#native.listConnections(signal);
				}
				if (cachedConnections) {
					serverConnectionId = await this.#native.selectSessionAccount!(this.#sessionId, signal);
					signal.throwIfAborted();
					if (
						!serverConnectionId ||
						cachedConnections.connections.some((connection) => connection.connectionId === serverConnectionId)
					)
						return cachedConnections;
					fetchedConnections = true;
					return this.#native.listConnections(signal);
				}
				// WHY: selectSessionAccount only reads bindings on steady state, so fetch selection and connections in parallel.
				fetchedConnections = true;
				const [selected, connections] = await Promise.all([
					this.#native.selectSessionAccount!(this.#sessionId, signal),
					this.#native.listConnections(signal),
				]);
				signal.throwIfAborted();
				serverConnectionId = selected;
				return connections;
			};
			const connections = await readConnections().catch(() => undefined);
			if (signal.aborted || this.#generation !== generation) {
				if (this.#generation === generation && this.#request === request) {
					this.#busy = false;
					this.#inFlight = undefined;
					this.#request = undefined;
				}
				return;
			}
			this.#serverConnectionId = serverConnectionId;
			const observedAt = Date.now();
			if (connections) {
				this.#observed = connections;
				if (fetchedConnections) cache.connections = { value: connections, at: observedAt };
				if (this.#serverSelection)
					cache.sessionAccounts.set(this.#sessionId, { connectionId: serverConnectionId, at: observedAt });
				if (this.#failures) this.#error = undefined;
				this.#failures = 0;
			} else {
				this.#observed = undefined;
				this.#availableCache = undefined;
				this.#loginsCache = undefined;
				invalidateExecutionCache(this.#company, this.#sessionId);
				this.#failures++;
				this.#error = t("Model accounts are unavailable. Trying again…");
			}
			this.#busy = false;
			this.#inFlight = undefined;
			this.#request = undefined;
			this.#choose();
			this.#settleMoved();
			void this.#countSameLogin();
			this.#render();
			this.#changed();
			this.#scheduleRefresh(
				this.#failures
					? ACCOUNT_RETRY_DELAYS_MS[Math.min(this.#failures, ACCOUNT_RETRY_DELAYS_MS.length) - 1]
					: undefined,
			);
			void this.#hydrateUsage();
			readClaude = this.#claudeReadAt === undefined || Date.now() - this.#claudeReadAt >= CLAUDE_READ_EVERY_MS;
		});
		if (readClaude && this.#generation === generation && !request.signal.aborted && !this.#lifetime.signal.aborted)
			void this.#readClaude(request.signal);
	}

	async #readClaude(requestSignal: AbortSignal): Promise<void> {
		if (!this.#native.listClaudeLogins) return;
		this.#claudeReadAt = Date.now();
		await withAbortScopes([requestSignal, this.#lifetime.signal], async (signal) => {
			let logins: readonly WebClaudeLogin[];
			try {
				const listed = await this.#native.listClaudeLogins!(signal);
				logins = listed.logins.filter((login) => login.kind !== "api_key" || login.inUse || listed.keyOpen);
			} catch {
				return;
			}
			if (signal.aborted) return;
			const listed = JSON.stringify(logins) !== JSON.stringify(this.#claudeLogins);
			if (listed) this.#claudeLogins = logins;
			const now = Date.now();
			const usedUp = (login: WebClaudeLogin) =>
				login.usedUpUntil !== undefined && Date.parse(login.usedUpUntil) > now;
			const inUse = logins.find((login) => login.inUse);
			const ready =
				inUse && usedUp(inUse)
					? logins.filter(
							(login) => login !== inUse && !usedUp(login) && !login.needsSignIn && login.kind !== "other",
						)
					: [];
			const next = ready.find((login) => login.kind === undefined) ?? ready[0];
			this.#claudeOut = inUse?.usedUpUntil && next ? { login: inUse, until: inUse.usedUpUntil, next } : undefined;
			if (this.#claudeMoved && (inUse?.loginId !== this.#claudeMoved.loginId || usedUp(inUse)))
				this.#claudeMoved = undefined;
			this.#render();
			if (listed && this.onClaude) this.#changed();
		});
	}

	#costs(login: WebClaudeLogin): boolean {
		return login.kind !== undefined || this.#claudeCostly.has(login.loginId);
	}

	async #useClaude(next: WebClaudeLogin, agreed = false): Promise<void> {
		if (!this.#native.useClaude || this.#claudeSwitching || this.#lifetime.signal.aborted) return;
		if (this.#costs(next) && !agreed) {
			this.#claudeAsk = next;
			this.#render();
			return;
		}
		this.#claudeAsk = undefined;
		this.#claudeSwitching = true;
		this.#claudeError = undefined;
		this.#render();
		if (this.onClaude) this.#changed();
		try {
			if (agreed) await this.#native.useClaude(next.loginId, this.#lifetime.signal, true);
			else await this.#native.useClaude(next.loginId, this.#lifetime.signal);
			this.#claudeMoved = {
				loginId: next.loginId,
				account: claudeName(next) ?? next.providerAccountEmail ?? t("your other Claude login"),
			};
			this.#claudeOut = undefined;
			this.#claudeLogins = this.#claudeLogins?.map((login) => ({
				...login,
				inUse: login.loginId === next.loginId,
			}));
			this.#model?.().recheck();
		} catch (error) {
			if (claudeCostsMoney(error)) {
				this.#claudeCostly.add(next.loginId);
				this.#claudeAsk = next;
			} else this.#claudeError = t("The Claude login could not be switched. Try again.");
		} finally {
			this.#claudeSwitching = false;
		}
		if (this.#lifetime.signal.aborted) return;
		this.#render();
		if (this.onClaude) this.#changed();
	}

	#claudeCard(): HTMLElement | null {
		const ask = this.#claudeAsk;
		if (ask)
			return usageCard(t("Use your API key for new Claude work?"), claudeCosts(), false, [
				button(t("Use the key"), () => void this.#useClaude(ask, true), {
					small: true,
					primary: true,
					disabled: this.#claudeSwitching,
				}),
				button(
					t("Cancel"),
					() => {
						this.#claudeAsk = undefined;
						this.#render();
					},
					{ small: true },
				),
			]);
		if (this.#claudeMoved) {
			const card = usageCard(
				t("New Claude work now uses {account}", { account: this.#claudeMoved.account }),
				undefined,
				true,
				[],
			);
			card.setAttribute("role", "status");
			return card;
		}
		const out = this.#claudeOut;
		if (!out) return null;
		const other = claudeName(out.next) ?? out.next.providerAccountEmail ?? t("your other Claude login");
		const costs = this.#costs(out.next);
		const held = out.login.kind === "api_key" ? claudeHold(out.login.hold?.reason, out.until) : undefined;
		return usageCard(
			held?.title ?? t("Claude is out of usage until {time}", { time: fmtTime(out.until) }),
			held
				? `${held.detail} ${t("Or keep going with {other}.", { other })}`
				: costs
					? `${t("Keep going with your API key?")} ${claudeCosts()}`
					: t("{account} is used up. Keep going with {other}", {
							account: out.login.providerAccountEmail ?? t("Your Claude login"),
							other,
						}),
			false,
			[
				button(t("Continue"), () => void this.#useClaude(out.next, costs), {
					small: true,
					primary: true,
					disabled: this.#claudeSwitching,
					title: t("Use {account}", { account: other }),
				}),
			],
		);
	}

	async #hydrateUsage(): Promise<void> {
		const company = this.#company.store.get();
		const conversation = this.#company.conversation(this.#sessionId).get();
		if (
			!this.#native.refreshAccountMetadata ||
			!this.#serverSelection ||
			!this.#observed ||
			this.#usageRequest ||
			this.#lifetime.signal.aborted ||
			company.accessLost ||
			!company.team?.capabilities.read ||
			company.sessions.find((session) => session.sessionId === this.#sessionId)?.status !== "open" ||
			conversation.sending ||
			conversation.retrySend ||
			!this.#usageDue(Date.now())
		)
			return;
		const request = new AbortController();
		this.#usageRequest = request;
		await withAbortScopes([request.signal, this.#lifetime.signal], async (signal) => {
			let refreshed = false;
			try {
				await this.#native.refreshAccountMetadata!(signal, false, this.#observed);
				signal.throwIfAborted();
				refreshed = true;
			} catch {
			} finally {
				if (this.#usageRequest === request) {
					this.#usageRequest = undefined;
					this.#usageHydratedAt = Date.now();
				}
			}
			if (signal.aborted || !refreshed) return;
			const current = this.#company.conversation(this.#sessionId).get();
			if (!this.#busy && !current.sending && !current.retrySend) this.#scheduleRefresh(1000);
		});
	}

	#usageDue(now: number): boolean {
		const hydratedAt = this.#usageHydratedAt;
		if (hydratedAt === undefined) return true;
		return this.#resets().some((reset) => reset > hydratedAt && reset <= now);
	}

	#resets(): number[] {
		return (this.#observed?.connections ?? [])
			.flatMap((connection) => [
				connection.usageLimitResetAt,
				...(connection.providerAccountUsage?.windows.map((window) => window.resetAt) ?? []),
			])
			.map((reset) => Date.parse(reset ?? ""))
			.filter((reset) => Number.isFinite(reset));
	}

	#scheduleRefresh(maxDelay = 30_000): void {
		clearTimeout(this.#refreshTimer);
		const company = this.#company.store.get();
		if (
			this.#lifetime.signal.aborted ||
			company.accessLost ||
			!company.team?.capabilities.read ||
			company.sessions.find((session) => session.sessionId === this.#sessionId)?.status !== "open"
		)
			return;
		const now = Date.now();
		const nextReset = Math.min(...this.#resets().filter((reset) => reset > now));
		const delay = Math.max(1000, Math.min(maxDelay, nextReset - now + 250));
		this.#refreshTimer = setTimeout(() => {
			this.#refreshTimer = undefined;
			const conversation = this.#company.conversation(this.#sessionId).get();
			if (conversation.sending || conversation.retrySend) {
				this.#scheduleRefresh();
				return;
			}
			if (document.visibilityState === "hidden") {
				this.#scheduleRefresh();
				return;
			}
			void this.refresh();
		}, delay);
	}

	#available(): readonly string[] {
		const observed = this.#observed;
		if (!observed) return [];
		const now = Date.now();
		const userId = this.#company.userId;
		const cached = this.#availableCache;
		if (
			cached &&
			cached.observed === observed &&
			cached.userId === userId &&
			now >= cached.at &&
			now < cached.validUntil
		)
			return cached.ids;
		let validUntil = now + 1000;
		const clamp = (at: number) => {
			if (Number.isFinite(at) && at > now && at < validUntil) validUntil = at;
		};
		for (const connection of observed.connections) {
			if (connection.usageLimitResetAt) clamp(Date.parse(connection.usageLimitResetAt));
			const observedAt = Date.parse(connection.providerAccountUsage?.observedAt ?? "");
			if (Number.isFinite(observedAt)) {
				clamp(observedAt + 5 * 60_000);
				clamp(observedAt - 60_000);
			}
			for (const window of connection.providerAccountUsage?.windows ?? []) {
				if (window.resetAt) clamp(Date.parse(window.resetAt));
			}
		}
		const seen = new Set<string>();
		const ids = observed.connections
			.filter((connection) => {
				if (seen.has(connection.connectionId)) return false;
				seen.add(connection.connectionId);
				if (remainingAllowance(connection, now) === 0 || refusedSignIn(connection)) return false;
				try {
					selectSessionExecutionSponsor(observed, connection.connectionId, userId);
					return true;
				} catch {
					return false;
				}
			})
			.sort(
				(a, b) =>
					compareRanks(loginRank(a, now), loginRank(b, now)) || a.connectionId.localeCompare(b.connectionId),
			)
			.map((connection) => connection.connectionId);
		this.#availableCache = { observed, userId, at: now, validUntil, ids };
		return ids;
	}

	#waiting(): string | undefined {
		const observed = this.#observed;
		const own = this.#own();
		if (!observed || !own || !this.#keeps(own)) return undefined;
		const connection = observed.connections.find((candidate) => candidate.connectionId === own);
		if (!connection || refusedSignIn(connection) || remainingAllowance(connection, Date.now()) !== 0)
			return undefined;
		try {
			selectSessionExecutionSponsor(observed, own, this.#company.userId);
			return own;
		} catch {
			return undefined;
		}
	}

	#sendable(): readonly string[] {
		const available = this.#available();
		const waiting = this.#waiting();
		return waiting && !available.includes(waiting) ? [...available, waiting] : available;
	}

	#choose(): void {
		const conversation = this.#company.conversation(this.#sessionId).get();
		if (!this.#observed || conversation.sending || conversation.retrySend) return;
		if (
			this.#accountCanSend() &&
			(!this.#serverSelection || conversation.executionSponsor?.connectionId === this.#serverConnectionId) &&
			(this.#serverSelection || this.#waiting() === undefined)
		)
			return;
		const available = this.#available();
		const sendable = this.#sendable();
		const kept = conversation.executionSponsor;
		const keeps = kept !== undefined && this.#keeps(kept.connectionId);
		const handedOff =
			kept &&
			this.#observed.connections
				.filter(
					(connection) =>
						connection.sponsorBindingId === kept.sponsorBindingId &&
						(connection.sponsorVersion ?? 0) > kept.sponsorVersion &&
						available.includes(connection.connectionId),
				)
				.sort((a, b) => (b.sponsorVersion ?? 0) - (a.sponsorVersion ?? 0))[0];
		const next = this.#serverSelection
			? this.#serverConnectionId && sendable.includes(this.#serverConnectionId)
				? this.#serverConnectionId
				: undefined
			: (handedOff?.connectionId ??
				(kept ? (keeps && sendable.includes(kept.connectionId) ? kept.connectionId : undefined) : available[0]));
		if (
			!next &&
			this.#serverSelection &&
			conversation.claude !== undefined &&
			claudeCanPay(conversation.claude) &&
			this.#observed.connections.some(
				(connection) => connection.connectionId === kept?.connectionId && refusedSignIn(connection),
			)
		) {
			this.#company.setExecutionSponsor(this.#sessionId, this.#observed);
			return;
		}
		if (!next || (next === kept?.connectionId && !handedOff && this.#accountCanSend())) return;
		try {
			this.#company.setExecutionSponsor(this.#sessionId, this.#observed, next);
			this.#error = undefined;
		} catch {}
	}

	payer(sponsorBindingId: string | undefined, now = Date.now()): RunPayer {
		let own = false;
		let resetsAt: string | undefined;
		for (const connection of this.#observed?.connections ?? []) {
			if (!sponsorBindingId || connection.sponsorBindingId !== sponsorBindingId) continue;
			own = true;
			for (const window of connection.providerAccountUsage?.windows ?? []) {
				const at = Date.parse(window.resetAt ?? "");
				if (window.usedPercent >= 100 && at > now && (resetsAt === undefined || at > Date.parse(resetsAt)))
					resetsAt = window.resetAt;
			}
		}
		return own ? { own, ...(resetsAt ? { resetsAt } : {}) } : {};
	}

	#keeps(connectionId: string): boolean {
		return (this.#observed?.connections ?? []).some(
			(connection) => connection.connectionId === connectionId && connection.connectionStatus !== "revoked",
		);
	}

	#unchosen(available: readonly string[]): boolean {
		if (!available.length) return false;
		if (this.#serverSelection) return Boolean(this.#native.chooseSessionAccount) && !this.#serverConnectionId;
		const kept = this.#company.conversation(this.#sessionId).get().executionSponsor;
		return kept !== undefined && !this.#keeps(kept.connectionId);
	}

	get onClaude(): boolean {
		return this.#company.conversation(this.#sessionId).get().claude?.runs === true;
	}

	get logins(): readonly SessionLogin[] {
		const claude = this.#company.conversation(this.#sessionId).get().claude;
		return claude?.runs ? this.#claudeSessionLogins(claude) : this.#accountLogins();
	}

	#claudeSessionLogins(claude: SessionClaude): readonly SessionLogin[] {
		const logins = this.#claudeLogins;
		const locale = presentationLocale();
		const cached = this.#claudeLoginsCache;
		if (cached && cached.logins === logins && sameSessionClaude(cached.claude, claude) && cached.locale === locale)
			return cached.list;
		const usable = (logins ?? []).filter((login) => login.inUse || !login.needsSignIn);
		const list = usable.length
			? usable.map((login) => ({
					connectionId: login.loginId,
					account: claudeName(login) ?? login.providerAccountEmail ?? t("Your Claude login"),
					current: login.inUse === true,
				}))
			: claude.state === "none"
				? []
				: [
						{
							connectionId: CLAUDE_PAYER,
							account: claudeName(claude) ?? claude.email ?? t("Your Claude login"),
							current: true,
						},
					];
		this.#claudeLoginsCache = { logins, claude, locale, list };
		return list;
	}

	#accountLogins(): readonly SessionLogin[] {
		const observed = this.#observed;
		if (
			!observed ||
			(this.#native.selectSessionAccount && (!this.#serverSelection || !this.#native.chooseSessionAccount))
		)
			return [];
		const available = this.#available();
		const own = this.#own();
		const locale = presentationLocale();
		const cached = this.#loginsCache;
		if (
			cached &&
			cached.observed === observed &&
			cached.available === available &&
			cached.own === own &&
			cached.locale === locale
		)
			return cached.list;
		const list = available.map((connectionId) => ({
			connectionId,
			account: this.#account(observed, connectionId, available),
			current: connectionId === own,
		}));
		this.#loginsCache = { observed, available, own, locale, list };
		return list;
	}

	get locked(): boolean {
		const conversation = this.#company.conversation(this.#sessionId).get();
		return (
			(conversation.claude?.runs ? this.#claudeSwitching : this.#busy) ||
			conversation.sending ||
			Boolean(conversation.retrySend) ||
			!this.#canWrite()
		);
	}

	get error(): string | undefined {
		return this.onClaude ? this.#claudeError : (this.#error ?? this.#claudeError);
	}

	async pick(connectionId: string): Promise<void> {
		if (this.locked || !this.logins.some((login) => login.connectionId === connectionId)) return;
		if (this.onClaude) {
			const login = this.#claudeLogins?.find((item) => item.loginId === connectionId);
			if (login) await this.#useClaude(login);
			return;
		}
		await this.#pick(connectionId);
	}

	continueLogins(
		sponsorBindingId: string | undefined,
		accepts: (connection: WebMemberConnection) => boolean = () => true,
	): readonly SessionLogin[] {
		const connections = this.#observed?.connections ?? [];
		const paid = new Set(
			connections
				.filter((connection) => sponsorBindingId !== undefined && connection.sponsorBindingId === sponsorBindingId)
				.map((connection) => connection.connectionId),
		);
		if (!paid.size) return [];
		return this.#accountLogins().filter((login) => {
			const connection = connections.find((candidate) => candidate.connectionId === login.connectionId);
			return !paid.has(login.connectionId) && connection !== undefined && accepts(connection);
		});
	}

	async continueWith(connectionId: string): Promise<boolean> {
		if (this.locked || !this.logins.some((login) => login.connectionId === connectionId)) return false;
		if (this.#own() !== connectionId && !(await this.#pick(connectionId))) return false;
		return !this.#lifetime.signal.aborted && this.#own() === connectionId && this.canSend;
	}

	#stuckLogin(): string | undefined {
		const own = this.#own();
		const available = this.#available();
		if (
			!own ||
			!this.#serverSelection ||
			!this.#native.chooseSessionAccount ||
			!this.#native.countSessionsOnAccount ||
			!this.#native.chooseSessionsAccount ||
			!this.#observed?.connections.some((connection) => connection.connectionId === own) ||
			available.includes(own) ||
			!available.length
		)
			return undefined;
		return own;
	}

	async #countSameLogin(): Promise<void> {
		const own = this.#stuckLogin();
		if (own === this.#countedFor) return;
		this.#countRequest?.abort();
		this.#countRequest = undefined;
		this.#countedFor = own;
		this.#sameLogin = undefined;
		if (!own || !this.#native.countSessionsOnAccount) return;
		const request = new AbortController();
		this.#countRequest = request;
		await withAbortScopes([request.signal, this.#lifetime.signal], async (signal) => {
			let count: number | undefined;
			try {
				count = await this.#native.countSessionsOnAccount!(own, signal);
			} catch {
				count = undefined;
			}
			if (signal.aborted) return;
			this.#countRequest = undefined;
			if (count === undefined) this.#countedFor = undefined;
			else this.#sameLogin = { connectionId: own, count };
			this.#render();
		});
	}

	#own(): string | undefined {
		return this.#serverSelection
			? this.#serverConnectionId
			: this.#company.conversation(this.#sessionId).get().executionSponsor?.connectionId;
	}

	#account(observed: NativeExecutionConnections, connectionId: string, available: readonly string[]): string {
		return (
			observed.connections.find((candidate) => candidate.connectionId === connectionId)?.providerAccountEmail ??
			t("Model account {number}", { number: available.indexOf(connectionId) + 1 })
		);
	}

	#canWrite(): boolean {
		const company = this.#company.store.get();
		return (
			company.team?.capabilities.write === true &&
			company.sessions.find((s) => s.sessionId === this.#sessionId)?.status === "open"
		);
	}

	async #pick(connectionId: string): Promise<boolean> {
		if (this.#lifetime.signal.aborted || this.#busy || !this.#observed) return false;
		this.#moved = undefined;
		if (!this.#serverSelection) {
			this.#cancelInFlight();
			let picked = false;
			try {
				this.#company.setExecutionSponsor(this.#sessionId, this.#observed, connectionId);
				this.#error = undefined;
				picked = true;
			} catch {
				this.#error = t("The login could not be chosen. Try again.");
			}
			this.#render();
			this.#changed();
			return picked;
		}
		const generation = this.#cancelInFlight();
		this.#busy = true;
		this.#render();
		this.#changed();
		let picked = false;
		try {
			await this.#native.chooseSessionAccount!(this.#sessionId, connectionId, this.#lifetime.signal);
			if (this.#generation !== generation) return false;
			invalidateExecutionCache(this.#company, this.#sessionId);
			picked = true;
		} catch {
			if (this.#generation === generation) this.#error = t("The login could not be chosen. Try again.");
		} finally {
			if (this.#generation === generation) this.#busy = false;
		}
		if (this.#lifetime.signal.aborted || this.#generation !== generation) return false;
		if (picked) await this.refresh();
		else {
			this.#render();
			this.#changed();
		}
		return picked;
	}

	async #pickAll(fromConnectionId: string, connectionId: string, account: string): Promise<void> {
		if (this.locked || this.#lifetime.signal.aborted || !this.#native.chooseSessionsAccount) return;
		const generation = this.#cancelInFlight();
		this.#busy = true;
		this.#moved = undefined;
		this.#render();
		this.#changed();
		let moved: number | undefined;
		try {
			moved = await this.#native.chooseSessionsAccount(fromConnectionId, connectionId, this.#lifetime.signal);
			if (this.#generation !== generation) return;
			invalidateExecutionCache(this.#company);
		} catch {
			if (this.#generation === generation) this.#error = t("The chats could not be moved. Try again.");
		} finally {
			if (this.#generation === generation) this.#busy = false;
		}
		if (this.#lifetime.signal.aborted || this.#generation !== generation) return;
		if (moved === undefined) {
			this.#render();
			this.#changed();
			return;
		}
		this.#sameLogin = undefined;
		this.#countedFor = undefined;
		await this.refresh();
		if (this.#lifetime.signal.aborted || this.#busy) return;
		const login = this.#own();
		const stuck = login === fromConnectionId;
		const title =
			moved === 0
				? stuck
					? this.#outOfUsage(fromConnectionId)
					: t("No chats were waiting on that login any more.")
				: stuck
					? moved === 1
						? t("{count} other chat moved to {account}", { count: moved, account })
						: t("{count} other chats moved to {account}", { count: moved, account })
					: moved === 1
						? t("{count} chat moved to {account}", { count: moved, account })
						: t("{count} chats moved to {account}", { count: moved, account });
		this.#moved = {
			login,
			stuck,
			done: moved > 0 || !stuck,
			title,
			...(stuck
				? {
						detail: t("This chat stays on its login: the work waiting in it can't move to {account}.", {
							account,
						}),
					}
				: {}),
		};
		this.#render();
	}

	#render(): void {
		const spectator = this.#company.store.get().team?.role === "viewer";
		if (spectator) {
			if (!this.#lastRender?.spectator) replace(this.el);
			this.#lastRender = {
				spectator: true,
				room: this.#room,
				observed: undefined,
				error: undefined,
				selected: undefined,
				serverConnectionId: undefined,
				locked: false,
				canWrite: false,
				busy: false,
				sending: false,
				hasRetry: false,
				canSend: false,
				available: [],
				waiting: undefined,
				sameLogin: undefined,
				moved: undefined,
				claudeOut: undefined,
				claudeMoved: undefined,
				claudeSwitching: false,
				claudeAsk: undefined,
				claudeLogins: undefined,
				claude: undefined,
				refusalShown: false,
				modelReading: false,
				locale: presentationLocale(),
			};
			return;
		}
		const conversation = this.#company.conversation(this.#sessionId).get();
		const canWrite = this.#canWrite();
		const selected = conversation.retrySend?.executionSponsor ?? conversation.executionSponsor;
		const locked = this.locked;
		const available = this.#available();
		const waiting = this.#waiting();
		const canSend = this.canSend;
		const hasRetry = Boolean(conversation.retrySend);
		const sending = Boolean(conversation.sending);
		const claude = conversation.claude?.runs ? conversation.claude : undefined;
		const refusalShown = conversation.sendError === claudeRefusal() || conversation.sendError === claudeKeyRefusal();
		const modelReading = !conversation.claude && this.#model?.().reading === true;
		const error = this.error;
		const locale = presentationLocale();
		const prev = this.#lastRender;
		if (
			prev &&
			!prev.spectator &&
			prev.room === this.#room &&
			prev.observed === this.#observed &&
			prev.error === error &&
			sameSponsor(prev.selected, selected) &&
			prev.serverConnectionId === this.#serverConnectionId &&
			prev.locked === locked &&
			prev.canWrite === canWrite &&
			prev.busy === this.#busy &&
			prev.sending === sending &&
			prev.hasRetry === hasRetry &&
			prev.canSend === canSend &&
			prev.available === available &&
			prev.waiting === waiting &&
			prev.sameLogin === this.#sameLogin &&
			prev.moved === this.#moved &&
			prev.claudeOut === this.#claudeOut &&
			prev.claudeMoved === this.#claudeMoved &&
			prev.claudeSwitching === this.#claudeSwitching &&
			prev.claudeAsk === this.#claudeAsk &&
			prev.claudeLogins === this.#claudeLogins &&
			prev.claude === claude &&
			prev.refusalShown === refusalShown &&
			prev.modelReading === modelReading &&
			prev.locale === locale
		)
			return;
		this.#lastRender = {
			spectator: false,
			room: this.#room,
			observed: this.#observed,
			error,
			selected,
			serverConnectionId: this.#serverConnectionId,
			locked,
			canWrite,
			busy: this.#busy,
			sending,
			hasRetry,
			canSend,
			available,
			waiting,
			sameLogin: this.#sameLogin,
			moved: this.#moved,
			claudeOut: this.#claudeOut,
			claudeMoved: this.#claudeMoved,
			claudeSwitching: this.#claudeSwitching,
			claudeAsk: this.#claudeAsk,
			claudeLogins: this.#claudeLogins,
			claude,
			refusalShown,
			modelReading,
			locale,
		};

		replace(
			this.el,
			error ? h("p", { class: "muted" }, error) : null,
			conversation.retrySend
				? h(
						"div",
						null,
						h(
							"p",
							{ class: "muted" },
							t(
								"Retry keeps the original model account and message request. The earlier message may already have been accepted. Starting a new request can send it again.",
							),
						),
						button(
							t("Start a new message request"),
							() => {
								if (this.#lifetime.signal.aborted) return;
								try {
									this.#company.discardSendRetry(this.#sessionId);
									if (this.#native.selectSessionAccount) void this.refresh();
									else this.#choose();
									this.#error = undefined;
								} catch {
									this.#error = t("This conversation is unavailable for a new request.");
								}
								this.#render();
								this.#changed();
							},
							{ small: true, disabled: conversation.sending || !canWrite },
						),
					)
				: claude
					? this.#claudeLine(claude, refusalShown)
					: (this.#movedCard() ??
						(this.#observed && !this.#error && canSend && !this.#busy && waiting !== undefined
							? this.#usageWall(this.#observed, locked, true)
							: this.#observed && !this.#error && !canSend && !this.#busy
								? modelReading
									? null
									: this.#unchosen(available)
										? this.#choice(this.#observed, !canWrite)
										: (this.#usageWall(this.#observed, locked, false) ??
											h("p", { class: "muted" }, this.#unavailableReason(this.#observed)))
								: this.#claudeCard())),
		);
	}

	#claudeLine(claude: SessionClaude, refusalShown: boolean): HTMLElement | null {
		if (this.#claudeAsk) return this.#claudeCard();
		if (!claudeCanPay(claude)) {
			const idle = this.#claudeLogins?.some((login) => login.kind === "api_key") && !this.#claudeInUse();
			if (refusalShown && !idle) return null;
			const reason =
				claude.state === "none"
					? idle
						? t(
								"Your Claude API key is not in use. Press Use this in Settings → AI subscriptions, or choose another model for this conversation.",
							)
						: claudeRefusal()
					: claude.kind === "api_key"
						? t(
								"Your Claude API key no longer works. Add a new one in Settings → AI subscriptions, or choose another model for this conversation.",
							)
						: claude.email
							? t(
									"Claude no longer accepts the sign-in for {email}. Sign in again in Settings → AI subscriptions, or choose another model for this conversation.",
									{ email: claude.email },
								)
							: t(
									"Claude no longer accepts your sign-in. Sign in again in Settings → AI subscriptions, or choose another model for this conversation.",
								);
			return h("p", { class: "muted" }, reason);
		}
		const card = this.#claudeCard();
		if (card || claude.state !== "used_up") return card;
		if (claude.kind === "api_key") {
			const held = claudeHold(claude.holdReason, claude.resetsAt);
			return usageCard(held.title, held.detail, false, []);
		}
		return usageCard(
			claude.resetsAt && Date.parse(claude.resetsAt) > Date.now()
				? t("Claude is out of usage until {time}", { time: fmtTime(claude.resetsAt) })
				: t("Claude is out of usage"),
			t("A message you send now goes on when it resets."),
			false,
			[],
		);
	}

	#claudeInUse(): boolean {
		return this.#claudeLogins?.some((login) => login.inUse) === true;
	}

	#choice(observed: NativeExecutionConnections, disabled: boolean): HTMLElement {
		const available = this.#available();
		return h(
			"div",
			{ class: "session-execution-choice" },
			h("p", { class: "muted" }, t("Choose a login to continue.")),
			...available.map((connectionId) =>
				button(
					t("Use {account}", { account: this.#account(observed, connectionId, available) }),
					() => void this.#pick(connectionId),
					{ small: true, disabled },
				),
			),
		);
	}

	#outOfUsage(connectionId: string): string {
		const connection = this.#observed?.connections.find((candidate) => candidate.connectionId === connectionId);
		const reset = connection ? this.payer(connection.sponsorBindingId).resetsAt : undefined;
		return reset ? t("Out of usage until {time}", { time: fmtTime(reset) }) : t("Out of usage");
	}

	#usageWall(observed: NativeExecutionConnections, disabled: boolean, waiting: boolean): HTMLElement[] | null {
		const own = this.#own();
		const connection = observed.connections.find((candidate) => candidate.connectionId === own);
		if (!own || !connection || !this.#keeps(own)) return null;
		const atLimit = !refusedSignIn(connection) && remainingAllowance(connection, Date.now()) === 0;
		const available = this.#available();
		const name = (connectionId: string) => this.#account(observed, connectionId, available);
		const [first, ...rest] =
			this.#serverSelection && !this.#native.chooseSessionAccount
				? []
				: available.filter((connectionId) => connectionId !== own);
		const count = this.#sameLogin?.connectionId === own ? this.#sameLogin.count : 0;
		const actions = !first
			? []
			: count > 1 && this.#stuckLogin() === own
				? [
						button(t("All {count} chats", { count }), () => void this.#pickAll(own, first, name(first)), {
							small: true,
							primary: true,
							disabled,
							title: t("Use {account} for all {count} chats waiting on this login", {
								account: name(first),
								count,
							}),
						}),
						button(t("Just this one"), () => void this.#pick(first), {
							small: true,
							disabled,
							title: t("Use {account}", { account: name(first) }),
						}),
					]
				: [
						button(t("Continue"), () => void this.#pick(first), {
							small: true,
							primary: true,
							disabled,
							title: t("Use {account}", { account: name(first) }),
						}),
					];
		const detail = first
			? t("Keep going with {account}", { account: name(first) })
			: atLimit
				? waiting
					? t("A message you send now goes on when it resets.")
					: t("Sending resumes when it resets.")
				: undefined;
		const [before = "", after = ""] = t("Or use {accounts}").split("{accounts}");
		return [
			usageCard(atLimit ? this.#outOfUsage(own) : this.#unavailableReason(observed), detail, false, actions),
			rest.length
				? h(
						"p",
						{ class: "usage-wall-more" },
						before,
						...rest.flatMap((connectionId, index) => [
							index ? ", " : null,
							h(
								"button",
								{
									type: "button",
									class: "usage-wall-link",
									disabled,
									onclick: () => void this.#pick(connectionId),
								},
								name(connectionId),
							),
						]),
						after,
					)
				: null,
		].filter((element): element is HTMLElement => element !== null);
	}

	#settleMoved(): void {
		const moved = this.#moved;
		if (!moved) return;
		const stuck = this.#stuckLogin();
		if (
			moved.login !== this.#own() ||
			(moved.stuck ? stuck !== moved.login : stuck !== undefined || !this.canSend || this.#waiting() !== undefined)
		)
			this.#moved = undefined;
	}

	#movedCard(): HTMLElement | null {
		const moved = this.#moved;
		if (
			!moved ||
			moved.login !== this.#own() ||
			(moved.stuck ? this.#stuckLogin() !== moved.login : !this.canSend || this.#waiting() !== undefined)
		)
			return null;
		const card = usageCard(moved.title, moved.detail, moved.done, []);
		card.setAttribute("role", "status");
		return card;
	}

	#unavailableReason(observed: NativeExecutionConnections): string {
		const now = Date.now();
		const own = this.#own();
		const atLimit = observed.connections.filter((connection) => remainingAllowance(connection, now) === 0);
		const refused = observed.connections.filter(
			(connection) => connection.connectionStatus !== "revoked" && refusedSignIn(connection),
		);
		const signIn = refused.find((connection) => connection.connectionId === own) ?? refused[0];
		const signInAgain = signIn?.providerAccountEmail
			? t("ChatGPT no longer accepts the sign-in for {email}. Sign in again in Settings → AI subscriptions.", {
					email: signIn.providerAccountEmail,
				})
			: t("ChatGPT no longer accepts this login's sign-in. Sign in again in Settings → AI subscriptions.");
		if (signIn && signIn.connectionId === own) return signInAgain;
		if (own && this.#keeps(own))
			return t(
				"This conversation's model account can't be used right now. Check it in Settings → AI subscriptions.",
			);
		if (signIn) return signInAgain;
		if (atLimit.length)
			return t("Your model accounts have reached their usage limits. Sending resumes when an account resets.");
		const key = this.#claudeLogins?.find((login) => login.kind === "api_key" && !login.needsSignIn);
		if (key && !this.#claudeInUse())
			return t(
				"Your Claude API key is not in use. Press Use this in Settings → AI subscriptions, or connect ChatGPT there.",
			);
		if (key?.inUse)
			return t(
				"This conversation runs on ChatGPT. Choose Claude as its model to use your API key, or connect ChatGPT in Settings → AI subscriptions.",
			);
		return t("Connect a model account in Settings → AI subscriptions to send messages.");
	}

	dispose(): void {
		this.#cancelInFlight();
		this.#lifetime.abort();
		this.#usageRequest?.abort();
		this.#usageRequest = undefined;
		this.#countRequest?.abort();
		this.#countRequest = undefined;
		this.#observed = undefined;
		this.#availableCache = undefined;
		this.#loginsCache = undefined;
		this.#lastRender = undefined;
		this.el.replaceChildren();
	}
}
