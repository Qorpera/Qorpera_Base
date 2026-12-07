import type { CloudApi } from "../cloud/api.ts";
import { CloudRpcError, describeError } from "../cloud/client.ts";
import {
	type CompanyFounding,
	CompanyFoundingApi,
	FOUNDING_NAME_MAX_CHARACTERS,
	FOUNDING_ROLE_MAX_CHARACTERS,
} from "../cloud/company-founding.ts";
import type {
	FoundingField,
	FoundingLive,
	FoundingPresenceHandle,
	FoundingPresenceTab,
} from "../cloud/founding-presence.ts";
import { createWebNativeSubscription } from "../cloud/native-subscription.ts";
import { UUID_PATTERN } from "../cloud/parse.ts";
import type { HostedFriend } from "../cloud/types.ts";
import { isUnnamed } from "../ui/company-name.ts";
import { t } from "../ui/preferences.ts";
import { deepEqual } from "./deep-equal.ts";
import { type FoundingIntent, lobbyError, setFoundingIntent, takeFoundingIntent } from "./founding-intent.ts";
import { Store } from "./state.ts";
import { ConnectionsView, memberProviderSignIns } from "./views/settings-connections.ts";

export { type FoundingIntent, lobbyError, setFoundingIntent };

const POLL_MS = 2500;
// WHY: Poll rapidly while founding is actively in flight (company setup or shared-vault login linking) so ready detection does not add 1.25s average wait.
const ACTIVE_POLL_MS = 500;
const CONNECT_POLL_MS = 1500;
const CONNECT_GRACE_MS = 8000;
const FIRST_RUN_WATCH_MS = 120_000;

export const FOUNDING_WRITING_MS = 4000;
const LIVE_SEND_MS = 200;
const LIVE_REPEAT_MS = 5000;
const LIVE_HOLD_MS = 6000;

export interface FounderPresence {
	userId: string;
	here: boolean;
	writing: boolean;
}

export interface FounderLive {
	userId: string;
	field: FoundingField;
	text: string;
	caret: number | null;
	unsaved: boolean;
	typedAt: number;
}

export type FoundingAction = "name" | "vision" | "ready" | "invite" | "remove" | "respond" | "start" | "close";

export interface FoundingState {
	table?: CompanyFounding;
	beforeStart?: CompanyFounding;
	loading: boolean;
	error?: string;
	readError?: string;
	busy?: FoundingAction;
	gone?: "declined" | "left" | "closed" | "unavailable";
	friendsOpen?: boolean;
	friends?: HostedFriend[];
	friendsError?: string;
	addingFriend?: boolean;
	friendAdded?: string;
	connectOpen?: boolean;
	live?: boolean;
	present?: FounderPresence[];
	autoStart?: boolean;
	spectators?: readonly string[];
	liveText?: FounderLive[];
}

export interface FoundingOptions {
	currentUserId: () => string | undefined;
	onSeatChanged?: () => void;
	onCompanyReady?: () => void;
	accountSignal?: AbortSignal;
}

const VISION_TRIES = 3;
const FOUNDER_TRIES = 3;
const SPECTATOR_TRIES = 3;

export function cofounderArrivalKey(profileId: string): string {
	return `qorpera:cofounder-arrival:${profileId}`;
}

function stale(error: unknown): boolean {
	return error instanceof CloudRpcError && error.code === "PT412";
}

function unavailable(error: unknown): boolean {
	return error instanceof CloudRpcError && error.code === "42501";
}

export class FoundingController {
	readonly store = new Store<FoundingState>({ loading: true });
	readonly profileId: string;
	readonly userId: string;
	readonly #api: CloudApi;
	readonly #founding: CompanyFoundingApi;
	readonly #options: FoundingOptions;
	readonly #lifetime = new AbortController();
	readonly #startKey: string;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#readyAt: number | undefined;
	#opened = false;
	#reading: Promise<void> | undefined;
	#connections: ConnectionsView | undefined;
	#queue: Promise<void> = Promise.resolve();
	#epoch = 0;
	readonly #ownRevisions = new Map<number, number>();
	#pendingVision: string | undefined;
	#visionTries = 0;
	#savingVision = false;
	#autoStart = false;
	#autoStarting = false;
	#founders: string[] = [];
	#invitingFounders = false;
	#founderTries = 0;
	#spectators: string[] = [];
	#spectatorsSending = false;
	#spectatorTries = 0;
	#spectatorsRead = false;
	readonly #openedAt = Date.now();
	#waitingForLogin = false;
	#unsaved: (() => boolean) | undefined;
	#presence: FoundingPresenceHandle | undefined;
	#presenceOver = false;
	#tabs: FoundingPresenceTab[] = [];
	readonly #lives = new Map<
		string,
		{ live: FoundingLive; seenAt: number; typedAt: number; leftAt: number | undefined }
	>();
	#presenceTimer: ReturnType<typeof setTimeout> | undefined;
	#myField: FoundingField | null = null;
	#pendingLive: Omit<FoundingLive, "clientId" | "userId"> | undefined;
	#lastLive: Omit<FoundingLive, "clientId" | "userId"> | undefined;
	#lastSentAt = 0;
	#sendTimer: ReturnType<typeof setTimeout> | undefined;
	#repeatTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(api: CloudApi, userId: string, profileId: string, options: FoundingOptions) {
		this.#api = api;
		this.#founding = new CompanyFoundingApi(api.cloud);
		this.userId = userId;
		this.#options = options;
		this.profileId = profileId;
		this.#startKey = `qorpera-web-founding-start/v1/${api.cloud.config.projectUrl}/${userId}/${profileId}`;
		const intent = takeFoundingIntent(profileId);
		this.#pendingVision = intent?.vision?.trim() || undefined;
		this.#autoStart = intent?.start === true;
		this.#founders = intent?.founders ?? [];
		this.#spectators = intent?.spectators ?? [];
		this.#keepIntent();
		if (this.#autoStart) this.store.set({ autoStart: true });
		if (intent?.friends) this.openFriends(true);
		const resume = () => {
			this.#presence?.setState(!document.hidden, this.#myField);
			if (document.hidden) clearTimeout(this.#timer);
			else void this.refresh();
		};
		window.addEventListener("focus", resume, { signal: this.#lifetime.signal });
		document.addEventListener("visibilitychange", resume, { signal: this.#lifetime.signal });
		// WHY: Hydrate directly from the table just returned by open/update so auto-start and initial render skip a redundant qorpera_read_company_founding round trip.
		if (intent?.table && intent.table.profileId === profileId) {
			this.#show(intent.table);
			this.#schedule();
		} else {
			void this.refresh();
		}
	}

	get disposed(): boolean {
		return this.#lifetime.signal.aborted;
	}

	dispose(): void {
		this.#lifetime.abort();
		clearTimeout(this.#timer);
		this.#closeConnections();
		this.#leavePresence();
		this.store.dispose();
	}

	refresh(): Promise<void> {
		if (this.disposed || this.store.get().gone) return Promise.resolve();
		this.#reading ??= this.#read().finally(() => {
			this.#reading = undefined;
		});
		return this.#reading;
	}

	async #read(): Promise<void> {
		clearTimeout(this.#timer);
		const epoch = this.#epoch;
		try {
			const table = await this.#founding.read(this.profileId);
			if (epoch === this.#epoch) this.#show(table);
			if (!this.disposed) this.store.set({ loading: false, readError: undefined });
		} catch (error) {
			if (this.disposed) return;
			if (unavailable(error)) this.#gone(this.store.get().gone ?? "unavailable");
			else this.store.set({ loading: false, readError: describeError(error) });
		}
		this.#schedule();
	}

	#schedule(): void {
		clearTimeout(this.#timer);
		const { table, gone, connectOpen } = this.store.get();
		if (this.disposed || gone) return;
		if (table?.start?.companyReady) {
			this.#readyAt ??= Date.now();
			if (table.start.firstRun !== "queued" || Date.now() - this.#readyAt > FIRST_RUN_WATCH_MS) return;
		}
		if (document.hidden) return;
		const inFlightFounding = (table?.phase === "started" && !table.start?.companyReady) || this.#waitingForLogin;
		this.#timer = setTimeout(
			() => {
				if (!document.hidden) void this.refresh();
			},
			inFlightFounding ? ACTIVE_POLL_MS : connectOpen ? CONNECT_POLL_MS : POLL_MS,
		);
	}

	#show(table: CompanyFounding): void {
		if (this.disposed) return;
		const current = this.store.get().table;
		if (current?.phase === "started" && table.phase === "open") return;
		if (current?.phase === "open" && table.phase === "open" && table.revision < current.revision) return;
		const connected = table.seats.some((seat) => seat.userId === this.userId && seat.modelLoginReady);
		const panelDone = (this.store.get().connectOpen && connected) || table.phase === "started";
		this.store.set({
			table,
			loading: false,
			...(table.phase === "open" ? { beforeStart: table } : {}),
			...(panelDone ? { connectOpen: false } : {}),
		});
		if (panelDone) this.#closeConnections();
		if (table.phase === "open") this.#joinPresence();
		else this.#leavePresence();
		this.#showPresence();
		this.#savePendingVision(table);
		this.#inviteFounders(table);
		this.#keepSpectators(table);
		this.#startByItself(table);
		const firstRun = table.start?.firstRun;
		if (
			table.start?.companyReady &&
			!this.#opened &&
			!table.start.firstRunWaitsUntil &&
			(firstRun === null || firstRun === undefined || firstRun === "queued" || firstRun === "started")
		) {
			this.#opened = true;
			this.#options.onCompanyReady?.();
		}
	}

	#savePendingVision(table: CompanyFounding): void {
		const vision = this.#pendingVision;
		if (vision === undefined || this.#savingVision || table.phase !== "open" || table.me.state !== "joined") return;
		if (table.vision) {
			this.#forgetPendingVision();
			return;
		}
		if (this.#visionTries >= VISION_TRIES) return;
		this.#visionTries++;
		this.#savingVision = true;
		void this.#act("vision", async (current) => {
			let base = current;
			for (let attempt = 0; ; attempt++) {
				if (base.vision || this.#pendingVision === undefined) return base === current ? null : base;
				try {
					const next = await this.#founding.update(this.profileId, base.revision, base.companyName, vision);
					if (next.revision !== base.revision) this.#ownRevisions.set(next.revision, base.revision);
					return next;
				} catch (error) {
					if (!stale(error) || attempt > 0) throw error;
					base = await this.#founding.read(this.profileId);
				}
			}
		}).then(() => {
			this.#savingVision = false;
			if (!this.disposed && this.store.get().table?.vision) this.#forgetPendingVision();
		});
	}

	#forgetPendingVision(): void {
		this.#pendingVision = undefined;
		this.#keepIntent();
	}

	#keepIntent(): void {
		setFoundingIntent(this.profileId, {
			...(this.#pendingVision ? { vision: this.#pendingVision } : {}),
			...(this.#autoStart ? { start: true } : {}),
			...(this.#founders.length ? { founders: this.#founders } : {}),
			...(this.#spectators.length ? { spectators: this.#spectators } : {}),
		});
	}

	#keepSpectators(table: CompanyFounding): void {
		if (this.#spectators.length && !this.#spectatorsSending && table.me.canManage) {
			this.#spectatorsSending = true;
			const picked = [...this.#spectators];
			void this.#api.addPendingSpectators(this.profileId, picked).then(
				(spectators) => {
					this.#spectatorsSending = false;
					this.#spectators = [];
					this.#keepIntent();
					if (this.disposed) return;
					this.store.set({ spectators });
					void this.refresh();
				},
				(error: unknown) => {
					this.#spectatorsSending = false;
					this.#spectatorTries++;
					if (this.disposed) return;
					const missing = error instanceof CloudRpcError && error.missing;
					if (missing || this.#spectatorTries >= SPECTATOR_TRIES) {
						this.#spectators = [];
						this.#keepIntent();
						if (!missing) this.#endAutoStart();
						void this.refresh();
					}
					if (!missing)
						this.store.set({
							error: t(
								"{emails} could not be kept to follow the company. Invite them from the team page once it starts.",
								{ emails: picked.join(", ") },
							),
						});
				},
			);
			return;
		}
		if (this.#spectatorsRead || this.#spectators.length) return;
		this.#spectatorsRead = true;
		void this.#api.listPendingSpectators(this.profileId).then(
			(spectators) => {
				if (!this.disposed && spectators.length) this.store.set({ spectators });
			},
			() => undefined,
		);
	}

	#inviteFounders(table: CompanyFounding): void {
		if (!this.#founders.length || this.#invitingFounders || table.phase !== "open" || !table.me.canManage) return;
		const asked = this.#founders.filter((userId) => !table.seats.some((seat) => seat.userId === userId));
		if (!asked.length) {
			this.#founders = [];
			this.#keepIntent();
			return;
		}
		if (this.#founderTries >= FOUNDER_TRIES) return;
		this.#invitingFounders = true;
		void (async () => {
			let failed = false;
			try {
				for (const userId of asked) {
					if (this.disposed) return;
					const invited = await this.#act("invite", () => this.#founding.invite(this.profileId, userId));
					if (invited) {
						this.#founders = this.#founders.filter((id) => id !== userId);
						this.#keepIntent();
					} else {
						failed = true;
					}
				}
			} finally {
				this.#invitingFounders = false;
				if (failed && !this.disposed) {
					this.#founderTries++;
					if (this.#founderTries >= FOUNDER_TRIES) {
						this.#founders = [];
						this.#keepIntent();
					}
				}
			}
		})();
	}

	#startByItself(table: CompanyFounding): void {
		if (!this.#autoStart || this.#autoStarting) return;
		const mine = table.seats.find((seat) => seat.userId === this.userId);
		if (table.phase !== "open" || table.me.state !== "joined" || table.seats.length > 1 || !mine) {
			this.#endAutoStart();
			return;
		}
		if (this.#pendingVision !== undefined) {
			if (!this.#savingVision && this.#visionTries >= VISION_TRIES) this.#endAutoStart();
			return;
		}
		if (this.#spectators.length && table.me.canManage) return;
		if (!mine.modelLoginReady) {
			// WHY: an account login is linked into a new company by the vault a few seconds after it is made (2 s on
			// 16 Nov 2026), so the first reads say "not connected" for a member who is.
			this.#waitingForLogin = Date.now() - this.#openedAt < CONNECT_GRACE_MS;
			if (!this.#waitingForLogin && !this.store.get().connectOpen) this.openConnect(true);
			return;
		}
		this.#waitingForLogin = false;
		this.#autoStarting = true;
		void this.startAlone(table.revision, (now) => now.seats.length === 1).then(() => {
			this.#autoStarting = false;
			if (this.disposed) return;
			this.#endAutoStart();
		});
	}

	#endAutoStart(): void {
		if (!this.#autoStart) return;
		this.#autoStart = false;
		this.#keepIntent();
		this.store.set({ autoStart: false });
	}

	get pendingVision(): string | undefined {
		return this.#pendingVision;
	}

	watchUnsaved(check: () => boolean): void {
		this.#unsaved = check;
	}

	async #editsSaved(): Promise<boolean> {
		await this.#queue;
		return !(this.#unsaved?.() ?? false);
	}

	#act(action: FoundingAction, run: (table: CompanyFounding) => Promise<CompanyFounding | null>): Promise<boolean> {
		const next = this.#queue.then(() => this.#run(action, run));
		this.#queue = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	async #run(
		action: FoundingAction,
		run: (table: CompanyFounding) => Promise<CompanyFounding | null>,
	): Promise<boolean> {
		const table = this.store.get().table;
		if (this.disposed || !table || this.store.get().gone) return false;
		this.store.set({ busy: action, error: undefined });
		try {
			const next = await run(table);
			this.#epoch++;
			if (next) {
				this.#show(next);
				this.#schedule();
			}
			return true;
		} catch (error) {
			if (this.disposed) return false;
			this.#epoch++;
			if (stale(error)) {
				await this.#reading?.catch(() => undefined);
				await this.refresh();
				this.store.set({ error: t("The table changed while you were editing. Check it and try again.") });
			} else this.store.set({ error: lobbyError(error) });
			return false;
		} finally {
			if (!this.disposed) this.store.set({ busy: undefined });
		}
	}

	#edit(action: "name" | "vision", run: (table: CompanyFounding) => Promise<CompanyFounding>): Promise<boolean> {
		return this.#act(action, async (table) => {
			let base = table;
			let next: CompanyFounding;
			try {
				next = await run(base);
			} catch (error) {
				if (!stale(error)) throw error;
				base = await this.#founding.read(this.profileId);
				next = await run(base);
			}
			if (next.revision !== base.revision) this.#ownRevisions.set(next.revision, base.revision);
			return next;
		});
	}

	rename(name: string): Promise<boolean> {
		const trimmed = name.trim();
		if (!trimmed) return Promise.resolve(false);
		return this.#edit("name", (table) =>
			trimmed === table.companyName
				? Promise.resolve(table)
				: this.#founding.update(this.profileId, table.revision, trimmed, table.vision),
		);
	}

	describe(vision: string): Promise<boolean> {
		const trimmed = vision.trim();
		return this.#edit("vision", (table) =>
			trimmed === table.vision
				? Promise.resolve(table)
				: this.#founding.update(this.profileId, table.revision, table.companyName, trimmed),
		);
	}

	async setReady(seenRevision: number, ready: boolean): Promise<void> {
		if (ready && !(await this.#editsSaved())) return;
		await this.#act("ready", (table) => {
			let revision = table.revision;
			while (revision !== seenRevision && this.#ownRevisions.has(revision))
				revision = this.#ownRevisions.get(revision)!;
			const expected = revision === seenRevision ? table.revision : seenRevision;
			return this.#founding.setReady(this.profileId, expected, ready);
		});
	}

	async startAlone(seenRevision: number, onlyIf?: (table: CompanyFounding) => boolean): Promise<void> {
		if (!(await this.#editsSaved())) return;
		if (!this.store.get().table?.seats.find((seat) => seat.userId === this.userId)?.ready)
			await this.setReady(seenRevision, true);
		const table = this.store.get().table;
		if (table?.me.canStart && (!onlyIf || onlyIf(table))) await this.start();
	}

	async invite(friendUserId: string): Promise<void> {
		await this.#act("invite", () => this.#founding.invite(this.profileId, friendUserId));
	}

	async removeSeat(userId: string): Promise<void> {
		await this.#act("remove", () => this.#founding.remove(this.profileId, userId));
	}

	async leave(): Promise<boolean> {
		const left = await this.#act("remove", async () => {
			await this.#founding.leave(this.profileId, this.userId);
			return null;
		});
		if (left) this.#gone("left");
		return left;
	}

	async respond(accept: boolean): Promise<void> {
		const answered = await this.#act("respond", () => this.#founding.respond(this.profileId, accept));
		if (!answered) return;
		if (accept) this.#options.onSeatChanged?.();
		else this.#gone("declined");
	}

	async close(): Promise<boolean> {
		const closed = await this.#act("close", async () => {
			await this.#api.deleteProfile(this.profileId);
			return null;
		});
		if (closed) this.#gone("closed");
		return closed;
	}

	async start(): Promise<void> {
		if (!(await this.#editsSaved())) return;
		let clientStartId: string = crypto.randomUUID();
		try {
			const saved = sessionStorage.getItem(this.#startKey);
			if (saved && UUID_PATTERN.test(saved)) clientStartId = saved;
			else sessionStorage.setItem(this.#startKey, clientStartId);
		} catch {}
		const started = await this.#act("start", (table) =>
			this.#founding.start(this.profileId, table.revision, clientStartId),
		);
		if (!started) return;
		try {
			sessionStorage.setItem(cofounderArrivalKey(this.profileId), String(Date.now()));
		} catch {}
	}

	dismissError(): void {
		this.store.set({ error: undefined });
	}

	openFriends(open: boolean): void {
		this.store.set({ friendsOpen: open, friendAdded: undefined, friendsError: undefined });
		if (open) void this.#loadFriends();
	}

	async #loadFriends(): Promise<void> {
		try {
			const friends = await this.#api.listFriends();
			if (!this.disposed) this.store.set({ friends, friendsError: undefined });
		} catch (error) {
			if (!this.disposed) this.store.set({ friendsError: describeError(error) });
		}
	}

	async addFriend(email: string): Promise<boolean> {
		const address = email.trim();
		if (!address || this.store.get().addingFriend) return false;
		this.store.set({ addingFriend: true, friendsError: undefined, friendAdded: undefined });
		try {
			await this.#api.sendFriendRequest(address);
			if (this.disposed) return false;
			this.store.set({ friendAdded: address });
			await this.#loadFriends();
			return true;
		} catch (error) {
			if (!this.disposed) this.store.set({ friendsError: describeError(error) });
			return false;
		} finally {
			if (!this.disposed) this.store.set({ addingFriend: false });
		}
	}

	openConnect(open: boolean): void {
		if (!open) this.#closeConnections();
		if (!open) this.#endAutoStart();
		this.store.set({ connectOpen: open });
		this.#schedule();
	}

	connections(): ConnectionsView {
		if (this.#connections) return this.#connections;
		const signal = this.#lifetime.signal;
		const userId = this.userId;
		const currentUserId = this.#options.currentUserId;
		const signInSignal = this.#options.accountSignal ?? signal;
		const signIn = createWebNativeSubscription(this.#api.cloud, this.profileId, userId, signInSignal, () => {
			signInSignal.throwIfAborted();
			if (currentUserId() !== userId) throw new Error("The account changed.");
		});
		this.#connections = new ConnectionsView(
			createWebNativeSubscription(this.#api.cloud, this.profileId, userId, signal, () => {
				signal.throwIfAborted();
				if (currentUserId() !== userId) throw new Error("The account changed.");
			}),
			signal,
			memberProviderSignIns(userId, this.profileId),
			(input) => signIn.beginProviderLogin(input),
			["openai"],
		);
		return this.#connections;
	}

	#closeConnections(): void {
		this.#connections?.dispose();
		this.#connections = undefined;
	}

	#joinPresence(): void {
		if (this.#presence || this.#presenceOver || this.disposed) return;
		try {
			this.#presence = this.#api.joinFoundingPresence(this.profileId, {
				tabs: (tabs) => {
					this.#tabs = tabs;
					this.#showPresence();
				},
				live: (live) => this.#takeLive(live),
				health: (health) => {
					if (health === "unavailable") this.#presenceOver = true;
					if (this.disposed) return;
					const live = health === "connected";
					if (this.store.get().live !== live) this.store.set({ live });
				},
			});
		} catch {
			this.#presenceOver = true;
			return;
		}
		this.#presence.setState(!document.hidden, this.#myField);
	}

	#leavePresence(): void {
		this.#presenceOver = true;
		const presence = this.#presence;
		this.#presence = undefined;
		void presence?.stop().catch(() => undefined);
		clearTimeout(this.#presenceTimer);
		clearTimeout(this.#sendTimer);
		clearTimeout(this.#repeatTimer);
		this.#sendTimer = undefined;
		this.#tabs = [];
		this.#lives.clear();
		if (
			!this.disposed &&
			(this.store.get().live || this.store.get().present?.length || this.store.get().liveText?.length)
		)
			this.store.set({ live: false, present: [], liveText: [] });
	}

	#takeLive(live: FoundingLive): void {
		if (this.disposed || live.userId === this.userId) return;
		const limit =
			live.field === "name"
				? FOUNDING_NAME_MAX_CHARACTERS
				: live.field === "role"
					? FOUNDING_ROLE_MAX_CHARACTERS
					: Number.POSITIVE_INFINITY;
		if ([...live.text].length > limit) return;
		const seat = this.store.get().table?.seats.find((item) => item.userId === live.userId);
		if (seat?.state !== "joined") return;
		const now = Date.now();
		const key = `${live.clientId}:${live.field}`;
		const prior = this.#lives.get(key);
		const typedAt = live.typing ? now : (prior?.typedAt ?? 0);
		this.#lives.set(key, { live, seenAt: now, typedAt, leftAt: prior?.leftAt });
		this.#showPresence();
	}

	#showPresence(): void {
		clearTimeout(this.#presenceTimer);
		if (this.disposed) return;
		const table = this.store.get().table;
		if (!table || table.phase !== "open") return;
		const now = Date.now();
		const seats = new Map(table.seats.map((seat) => [seat.userId, seat]));
		const tabs = new Map(this.#tabs.map((tab) => [tab.clientId, tab]));
		let next = Number.POSITIVE_INFINITY;
		const writers = new Set<string>();
		const texts = new Map<string, FounderLive & { seenAt: number }>();
		for (const [entryKey, entry] of this.#lives) {
			const { live } = entry;
			if (tabs.get(live.clientId)?.field === live.field) entry.leftAt = undefined;
			else entry.leftAt ??= now;
			const writing = now - entry.typedAt < FOUNDING_WRITING_MS;
			const held = entry.leftAt === undefined || now - entry.leftAt < LIVE_HOLD_MS;
			if (seats.get(live.userId)?.state !== "joined" || (!writing && !held)) {
				this.#lives.delete(entryKey);
				continue;
			}
			if (writing) {
				writers.add(live.userId);
				next = Math.min(next, entry.typedAt + FOUNDING_WRITING_MS);
			}
			if (!held) continue;
			if (entry.leftAt !== undefined) next = Math.min(next, entry.leftAt + LIVE_HOLD_MS);
			const saved =
				live.field === "vision"
					? table.vision
					: live.field === "name"
						? isUnnamed(table.companyName)
							? ""
							: table.companyName
						: (seats.get(live.userId)?.role ?? "");
			const key = `${live.userId}:${live.field}`;
			const prior = texts.get(key);
			if (prior && prior.seenAt > entry.seenAt) continue;
			texts.set(key, {
				userId: live.userId,
				field: live.field,
				text: live.text,
				caret: entry.leftAt === undefined ? live.caret : null,
				unsaved: live.own && live.text.trim() !== saved,
				typedAt: entry.typedAt,
				seenAt: entry.seenAt,
			});
		}
		const here = new Set(this.#tabs.filter((tab) => tab.visible).map((tab) => tab.userId));
		const people = new Set([...this.#tabs.map((tab) => tab.userId), ...writers]);
		const present = table.seats
			.filter((seat) => seat.userId !== this.userId && people.has(seat.userId))
			.map((seat) => ({ userId: seat.userId, here: here.has(seat.userId), writing: writers.has(seat.userId) }));
		const liveText = [...texts.values()]
			.sort((a, b) => b.typedAt - a.typedAt || b.seenAt - a.seenAt)
			.map(({ seenAt: _seenAt, ...live }) => live);
		const state = this.store.get();
		if (!deepEqual(present, state.present ?? []) || !deepEqual(liveText, state.liveText ?? []))
			this.store.set({ present, liveText });
		if (Number.isFinite(next))
			this.#presenceTimer = setTimeout(() => this.#showPresence(), Math.max(0, next - now) + 1);
	}

	noteField(field: FoundingField | null): void {
		if (this.#myField === field) return;
		const pending = this.#pendingLive;
		if (pending) this.#presence?.sendLive(pending.field, pending.text, pending.caret, pending.typing, pending.own);
		this.#myField = field;
		this.#presence?.setState(!document.hidden, field);
		clearTimeout(this.#sendTimer);
		clearTimeout(this.#repeatTimer);
		this.#sendTimer = undefined;
		this.#pendingLive = undefined;
		this.#lastLive = undefined;
		this.#lastSentAt = 0;
	}

	noteLive(field: FoundingField, text: string, caret: number | null, typing: boolean, own: boolean): void {
		if (!this.#presence || this.store.get().table?.me.state !== "joined" || this.#myField !== field) return;
		const typed = typing || (this.#pendingLive?.field === field && this.#pendingLive.typing);
		this.#pendingLive = { field, text, caret, typing: typed, own };
		this.#sendLive();
	}

	#sendLive(): void {
		if (this.#sendTimer || !this.#pendingLive) return;
		const wait = this.#lastSentAt + LIVE_SEND_MS - Date.now();
		if (wait > 0) {
			this.#sendTimer = setTimeout(() => {
				this.#sendTimer = undefined;
				this.#sendLive();
			}, wait);
			return;
		}
		const live = this.#pendingLive;
		this.#pendingLive = undefined;
		this.#lastSentAt = Date.now();
		this.#presence?.sendLive(live.field, live.text, live.caret, live.typing, live.own);
		this.#lastLive = { ...live, typing: false };
		clearTimeout(this.#repeatTimer);
		this.#repeatTimer = setTimeout(() => {
			if (!this.#lastLive || this.#myField !== this.#lastLive.field) return;
			this.#pendingLive ??= this.#lastLive;
			this.#sendLive();
		}, LIVE_REPEAT_MS);
	}

	#gone(reason: NonNullable<FoundingState["gone"]>): void {
		clearTimeout(this.#timer);
		this.#closeConnections();
		this.#leavePresence();
		this.store.set({ gone: reason, connectOpen: false, friendsOpen: false, loading: false });
		this.#options.onSeatChanged?.();
	}
}
