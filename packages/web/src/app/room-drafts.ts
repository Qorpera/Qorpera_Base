import type { CloudApi } from "../cloud/api.ts";
import { holdsClaudeKey } from "../cloud/claude-key-text.ts";
import { CloudRpcError } from "../cloud/client.ts";
import { type MessageQuote, sameQuotes } from "../cloud/quotes.ts";
import type { RealtimePhase } from "../cloud/realtime.ts";
import {
	DraftQuotesError,
	ROOM_DRAFT_BYTES,
	type RoomDraft,
	type RoomDraftSubscription,
	type RoomDraftWrite,
} from "../cloud/room-drafts.ts";
import { mergeQuoted } from "./quotes.ts";
import { Store } from "./state.ts";
import { applyEdit, diffText, editAfter, type TextEdit, transform } from "./text-merge.ts";

export const DRAFT_TYPING_MS = 4000;
const WRITE_DELAY_MS = 300;
const RETRY_MAX_MS = 8000;
const LIVE_POLL_MS = 30_000;
const FALLBACK_POLL_MS = 4000;
const LINGER_MS = 60_000;
const REFUSED_RETRY_MS = 60_000;

function wellFormed(text: string): string {
	return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
}

export type DraftStatus = "saved" | "retrying" | "too-long" | "quote-limit" | "refused" | "broken-quote" | "api-key";

const givenUp = (status: DraftStatus) => status !== "saved" && status !== "retrying";

export interface DraftHost {
	text(): string;
	quotes?(): readonly MessageQuote[];
	caret(): number | undefined;
	show(text: string, edit: TextEdit, quotes: readonly MessageQuote[]): void;
	gone(): void;
	busy?(): boolean;
	status?(status: DraftStatus): void;
	dropped?(): void;
	broken?(): boolean;
}

export interface ConfirmedDraft {
	revision: number;
	body: string;
	quotes: readonly MessageQuote[];
}

export class DraftSync {
	readonly roomId: string;
	readonly ownerUserId: string;
	readonly #write: (base: number, body: string, quotes: readonly MessageQuote[]) => Promise<RoomDraftWrite>;
	readonly #written: (draft: RoomDraft) => void;
	#host: DraftHost;
	#server: ConfirmedDraft;
	#writing = false;
	#newest: RoomDraft | undefined;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#failures = 0;
	#status: DraftStatus = "saved";
	#stopped = false;
	#settled: (() => void)[] = [];
	leaving = false;

	constructor(
		roomId: string,
		ownerUserId: string,
		start: { revision: number; body: string; quotes?: readonly MessageQuote[] },
		host: DraftHost,
		write: (base: number, body: string, quotes: readonly MessageQuote[]) => Promise<RoomDraftWrite>,
		written: (draft: RoomDraft) => void,
	) {
		this.roomId = roomId;
		this.ownerUserId = ownerUserId;
		this.#server = { revision: start.revision, body: start.body, quotes: start.quotes ?? [] };
		this.#host = host;
		this.#write = write;
		this.#written = written;
	}

	get revision(): number {
		return this.#server.revision;
	}

	get confirmed(): ConfirmedDraft {
		return { ...this.#server };
	}

	get stopped(): boolean {
		return this.#stopped;
	}

	get status(): DraftStatus {
		return this.#status;
	}

	get failing(): boolean {
		return this.#status === "retrying";
	}

	get settled(): boolean {
		return !this.#writing && !this.#timer && !this.#newest && this.#confirmed();
	}

	text(): string {
		return this.#host.text();
	}

	quotes(): readonly MessageQuote[] {
		return this.#host.quotes?.() ?? [];
	}

	#confirmed(): boolean {
		return wellFormed(this.#host.text()) === this.#server.body && sameQuotes(this.quotes(), this.#server.quotes);
	}

	rehost(host: DraftHost): void {
		this.#host = host;
		this.leaving = false;
		host.status?.(this.#status);
	}

	changed(): void {
		this.#mergeHeld();
		this.#schedule(WRITE_DELAY_MS);
	}

	remote(draft: RoomDraft): void {
		if (this.#stopped || draft.revision <= this.#server.revision) return;
		if (this.#writing || this.#host.busy?.()) {
			if (!this.#newest || draft.revision > this.#newest.revision) this.#newest = draft;
			return;
		}
		this.#merge(draft);
	}

	flushed(): Promise<void> {
		if (this.#stopped || this.settled || this.#waiting()) return Promise.resolve();
		return new Promise((resolve) => this.#settled.push(resolve));
	}

	#waiting(): boolean {
		return givenUp(this.#status) && !this.#timer && !this.#writing;
	}

	stop(): void {
		this.#stopped = true;
		clearTimeout(this.#timer);
		this.#timer = undefined;
		for (const resolve of this.#settled.splice(0)) resolve();
	}

	#mergeHeld(): void {
		const newest = this.#newest;
		if (!newest || this.#writing || this.#host.busy?.()) return;
		this.#newest = undefined;
		if (newest.revision > this.#server.revision) this.#merge(newest);
	}

	#merge(draft: { revision: number; body: string; quotes?: readonly MessageQuote[] }): void {
		const shown = this.#host.text();
		const mine = this.quotes();
		const merged = mergeQuoted(
			{ text: this.#server.body, quotes: this.#server.quotes },
			{ text: shown, quotes: mine },
			{ text: draft.body, quotes: draft.quotes ?? [] },
			this.#host.caret(),
		);
		this.#server = { revision: draft.revision, body: draft.body, quotes: draft.quotes ?? [] };
		if (!merged) {
			this.#schedule(0);
			return;
		}
		if (merged.text !== shown || !sameQuotes(merged.quotes, mine))
			this.#host.show(merged.text, merged.edit, merged.quotes);
		if (merged.dropped) this.#host.dropped?.();
		if (!this.#confirmed()) this.#schedule(0);
	}

	#schedule(delay: number): void {
		if (this.#stopped || this.#writing || this.#timer) return;
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			void this.#flush();
		}, delay);
	}

	#resolveSettled(): void {
		if (this.settled) for (const resolve of this.#settled.splice(0)) resolve();
	}

	#setStatus(status: DraftStatus): void {
		if (status !== this.#status) {
			this.#status = status;
			this.#host.status?.(status);
		}
		if (this.#waiting()) for (const resolve of this.#settled.splice(0)) resolve();
	}

	async #flush(): Promise<void> {
		if (this.#stopped || this.#writing || this.#host.busy?.()) return;
		this.#mergeHeld();
		const body = wellFormed(this.#host.text());
		const quotes = this.quotes();
		if (this.#confirmed()) {
			this.#setStatus("saved");
			this.#resolveSettled();
			return;
		}
		if (this.#host.broken?.()) {
			this.#setStatus("broken-quote");
			return;
		}
		if (holdsClaudeKey([body, quotes])) {
			this.#setStatus("api-key");
			return;
		}
		if (new TextEncoder().encode(body).length > ROOM_DRAFT_BYTES) {
			this.#setStatus("too-long");
			return;
		}
		this.#writing = true;
		let result: RoomDraftWrite | undefined;
		let refused: DraftStatus | undefined;
		try {
			result = await this.#write(this.#server.revision, body, quotes);
			this.#failures = 0;
		} catch (error) {
			if (error instanceof CloudRpcError && (error.denied || error.missing)) result = { status: "gone" };
			else if (error instanceof CloudRpcError && error.code === "22023")
				refused = quotes.length ? "refused" : "too-long";
			else if (error instanceof DraftQuotesError) refused = error.tooMany ? "quote-limit" : "refused";
			else this.#failures += 1;
		} finally {
			this.#writing = false;
		}
		if (this.#stopped) return;
		if (refused) {
			const changed = wellFormed(this.#host.text()) !== body || !sameQuotes(this.quotes(), quotes);
			if (changed) this.#schedule(WRITE_DELAY_MS);
			this.#setStatus(refused);
			return;
		}
		this.#setStatus(result ? "saved" : "retrying");
		if (!result) {
			this.#schedule(Math.min(RETRY_MAX_MS, 500 * 2 ** (this.#failures - 1)));
			return;
		}
		if (result.status === "gone") {
			this.stop();
			this.#host.gone();
			return;
		}
		this.#written(result.draft);
		let head = this.#newest;
		this.#newest = undefined;
		if (result.status === "ok") {
			this.#server = {
				revision: result.draft.revision,
				body: result.draft.body,
				quotes: result.draft.quotes ?? [],
			};
			if (head && head.revision <= this.#server.revision) head = undefined;
		} else if (!head || result.draft.revision >= head.revision) head = result.draft;
		if (head) {
			if (this.#host.busy?.()) {
				this.#newest = head;
				return;
			}
			this.#merge(head);
		}
		if (!this.#confirmed()) this.#schedule(WRITE_DELAY_MS);
		else this.#resolveSettled();
	}
}

export interface RoomDraftsState {
	drafts: readonly RoomDraft[];
	activity: Readonly<Record<string, { editorUserId: string; at: number }>>;
	phase: RealtimePhase;
	unavailable: boolean;
}

export class RoomDraftRoom {
	readonly roomId: string;
	readonly store = new Store<RoomDraftsState>({ drafts: [], activity: {}, phase: "stopped", unavailable: false });
	readonly #api: CloudApi;
	readonly #signal: AbortSignal;
	readonly #missing: () => void;
	readonly #onInactive?: () => void;
	readonly syncs = new Map<string, DraftSync>();
	#subscription: RoomDraftSubscription | undefined;
	#closing: Promise<void> | undefined;
	#refs = 0;
	#paused = false;
	#linger: ReturnType<typeof setTimeout> | undefined;
	#poll: ReturnType<typeof setTimeout> | undefined;
	#listing = 0;
	#changes = 0;
	readonly #touched = new Map<string, number>();
	readonly #seen = new Map<string, { revision: number; at: number }>();
	#retryAt = 0;

	constructor(api: CloudApi, roomId: string, signal: AbortSignal, missing: () => void, onInactive?: () => void) {
		this.#api = api;
		this.roomId = roomId;
		this.#signal = signal;
		this.#missing = missing;
		this.#onInactive = onInactive;
		signal.addEventListener("abort", () => this.#close(), { once: true });
	}

	get idleClosed(): boolean {
		if (this.#paused || this.#refs > 0 || this.#subscription !== undefined) return false;
		for (const sync of this.syncs.values()) {
			if (!sync.stopped && !sync.settled) return false;
		}
		return true;
	}

	draft(ownerUserId: string): RoomDraft | undefined {
		return this.store.get().drafts.find((draft) => draft.ownerUserId === ownerUserId);
	}

	watch(): () => void {
		this.#refs += 1;
		clearTimeout(this.#linger);
		this.#linger = undefined;
		if (!this.#paused) void this.#open();
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.#refs -= 1;
			if (this.#refs === 0) this.#linger = setTimeout(() => this.#close(), LINGER_MS);
		};
	}

	pause(): void {
		if (this.#paused) return;
		this.#paused = true;
		this.#close();
	}

	resume(): void {
		if (!this.#paused || this.#signal.aborted) return;
		this.#paused = false;
		if (this.#refs > 0) void this.#open();
	}

	usable(): boolean {
		const state = this.store.get();
		if (state.unavailable && Number.isFinite(this.#retryAt) && Date.now() >= this.#retryAt)
			this.store.set({ unavailable: false });
		return !this.store.get().unavailable;
	}

	apply(draft: RoomDraft, source: "live" | "listing" | "own"): void {
		if (this.#signal.aborted) return;
		const seen = this.#seen.get(draft.ownerUserId);
		const at = Date.parse(draft.updatedAt);
		if (seen && draft.revision <= seen.revision && at <= seen.at) return;
		this.#seen.set(draft.ownerUserId, { revision: draft.revision, at });
		this.#touched.set(draft.ownerUserId, ++this.#changes);
		const current = this.draft(draft.ownerUserId);
		const changed = current ? current.body !== draft.body : Boolean(draft.body);
		const typing = changed && source !== "own" && (source === "live" || current !== undefined);
		this.store.set((state) => ({
			drafts: [...state.drafts.filter((item) => item.ownerUserId !== draft.ownerUserId), draft],
			activity: typing
				? { ...state.activity, [draft.ownerUserId]: { editorUserId: draft.editorUserId, at: Date.now() } }
				: state.activity,
		}));
		if (source !== "own") this.syncs.get(draft.ownerUserId)?.remote(draft);
	}

	async refresh(): Promise<void> {
		if (this.#paused || this.#signal.aborted || this.store.get().unavailable) return;
		const listing = ++this.#listing;
		const asked = this.#changes;
		try {
			const drafts = await this.#api.listRoomDrafts(this.roomId);
			if (this.#paused || this.#signal.aborted || listing !== this.#listing) return;
			for (const draft of drafts) this.apply(draft, "listing");
			const listed = new Set(drafts.map((draft) => draft.ownerUserId));
			const keep = (draft: RoomDraft) =>
				listed.has(draft.ownerUserId) || (this.#touched.get(draft.ownerUserId) ?? 0) > asked;
			if (!this.store.get().drafts.every(keep)) this.store.set((state) => ({ drafts: state.drafts.filter(keep) }));
		} catch (error) {
			if (this.#paused || this.#signal.aborted) return;
			if (error instanceof CloudRpcError && (error.missing || error.denied)) {
				this.#retryAt = error.missing ? Number.POSITIVE_INFINITY : Date.now() + REFUSED_RETRY_MS;
				this.store.set({ unavailable: true });
				if (error.missing) this.#missing();
				this.#close();
			}
		}
	}

	async #open(): Promise<void> {
		if (this.#paused || this.#subscription || this.#signal.aborted || this.store.get().unavailable) return;
		await this.#closing;
		if (this.#paused || this.#subscription || this.#signal.aborted || this.#refs === 0) return;
		this.#subscription = this.#api.subscribeRoomDrafts(
			this.roomId,
			(draft) => this.apply(draft, "live"),
			(phase) => {
				if (this.#paused || this.#signal.aborted) return;
				const was = this.store.get().phase;
				this.store.set({ phase });
				if (phase === "connected" && was !== "connected") void this.refresh();
				this.#schedulePoll();
			},
		);
		void this.refresh();
		this.#schedulePoll();
	}

	#schedulePoll(): void {
		clearTimeout(this.#poll);
		if (this.#paused || !this.#subscription || this.#signal.aborted) return;
		this.#poll = setTimeout(
			() => {
				if (typeof document === "undefined" || !document.hidden) void this.refresh();
				this.#schedulePoll();
			},
			this.store.get().phase === "connected" ? LIVE_POLL_MS : FALLBACK_POLL_MS,
		);
	}

	#close(): void {
		clearTimeout(this.#linger);
		clearTimeout(this.#poll);
		this.#linger = undefined;
		this.#poll = undefined;
		const subscription = this.#subscription;
		this.#subscription = undefined;
		if (subscription) this.#closing = subscription.stop().catch(() => {});
		if (this.#signal.aborted) for (const sync of this.syncs.values()) sync.stop();
		if (!this.#signal.aborted) this.store.set({ phase: "stopped" });
		if (!this.#signal.aborted && this.idleClosed) this.#onInactive?.();
	}
}

export type OwnDraftNote = { readonly kind: "status"; readonly status: DraftStatus } | { readonly kind: "dropped" };

export interface DraftEditor {
	caret(): number | undefined;
	busy(): boolean;
}

export interface RoomDraftsHooks {
	sharedRoom(sessionId: string): string | undefined;
	draft(sessionId: string): string;
	quotes(sessionId: string): readonly MessageQuote[];
	broken(sessionId: string): boolean;
	lead(text: string): number;
	setDraft(sessionId: string, text: string, quotes: readonly MessageQuote[]): void;
}

export class RoomDrafts {
	readonly #api: CloudApi;
	readonly #userId: string;
	readonly #signal: AbortSignal;
	readonly #hooks: RoomDraftsHooks;
	readonly #rooms = new Map<string, RoomDraftRoom>();
	readonly #roomUnsubs = new Map<string, () => void>();
	readonly #shown = new Map<string, Set<(text: string, edit: TextEdit) => void>>();
	readonly #sending = new Map<string, TextEdit[]>();
	readonly #editors = new Map<string, DraftEditor>();
	readonly #ownNotes = new Map<string, Set<(note: OwnDraftNote) => void>>();
	#missing = false;
	#paused = false;

	constructor(api: CloudApi, userId: string, signal: AbortSignal, hooks: RoomDraftsHooks) {
		this.#api = api;
		this.#userId = userId;
		this.#signal = signal;
		this.#hooks = hooks;
		signal.addEventListener(
			"abort",
			() => {
				for (const unsub of this.#roomUnsubs.values()) unsub();
				this.#roomUnsubs.clear();
				for (const room of this.#rooms.values()) room.store.dispose();
				this.#rooms.clear();
				this.#shown.clear();
				this.#sending.clear();
				this.#editors.clear();
				this.#ownNotes.clear();
			},
			{ once: true },
		);
	}

	pause(): void {
		if (this.#paused) return;
		this.#paused = true;
		for (const room of this.#rooms.values()) room.pause();
	}

	resume(): void {
		if (!this.#paused || this.#signal.aborted) return;
		this.#paused = false;
		for (const room of this.#rooms.values()) room.resume();
	}

	get userId(): string {
		return this.#userId;
	}

	#evictIfInactive(roomId: string, room: RoomDraftRoom): void {
		if (this.#rooms.get(roomId) !== room || !room.idleClosed || room.store.listenerCount > 1) return;
		this.#roomUnsubs.get(roomId)?.();
		this.#roomUnsubs.delete(roomId);
		this.#rooms.delete(roomId);
		for (const sync of room.syncs.values()) sync.stop();
		room.syncs.clear();
		room.store.dispose();
	}

	room(sessionId: string): RoomDraftRoom | undefined {
		if (this.#missing || this.#signal.aborted) return undefined;
		const roomId = this.#hooks.sharedRoom(sessionId);
		if (!roomId) return undefined;
		let room = this.#rooms.get(roomId);
		if (!room) {
			const created = new RoomDraftRoom(
				this.#api,
				roomId,
				this.#signal,
				() => {
					this.#missing = true;
				},
				() => this.#evictIfInactive(roomId, created),
			);
			room = created;
			if (this.#paused) room.pause();
			this.#rooms.set(roomId, room);
			const own = room;
			const unsub = own.store.subscribe((state) => {
				const draft = state.drafts.find((item) => item.ownerUserId === this.#userId);
				if (draft && !own.syncs.has(this.#userId)) {
					const session = this.#sessionFor(own.roomId);
					if (session) this.#own(session, own)?.remote(draft);
				}
			});
			this.#roomUnsubs.set(roomId, unsub);
		}
		return room.usable() ? room : undefined;
	}

	watch(sessionId: string, editor: DraftEditor): (() => void) | undefined {
		const room = this.room(sessionId);
		if (!room) return undefined;
		this.#editors.set(sessionId, editor);
		const release = room.watch();
		return () => {
			if (this.#editors.get(sessionId) === editor) this.#editors.delete(sessionId);
			release();
		};
	}

	onShown(sessionId: string, listener: (text: string, edit: TextEdit) => void): () => void {
		let listeners = this.#shown.get(sessionId);
		if (!listeners) {
			listeners = new Set();
			this.#shown.set(sessionId, listeners);
		}
		listeners.add(listener);
		return () => {
			listeners.delete(listener);
			if (listeners.size === 0 && this.#shown.get(sessionId) === listeners) this.#shown.delete(sessionId);
		};
	}

	onOwnDraft(sessionId: string, listener: (note: OwnDraftNote) => void): () => void {
		let listeners = this.#ownNotes.get(sessionId);
		if (!listeners) {
			listeners = new Set();
			this.#ownNotes.set(sessionId, listeners);
		}
		listeners.add(listener);
		return () => {
			listeners.delete(listener);
			if (listeners.size === 0 && this.#ownNotes.get(sessionId) === listeners) this.#ownNotes.delete(sessionId);
		};
	}

	ownStatus(sessionId: string): DraftStatus {
		const room = this.room(sessionId);
		const sync = room?.syncs.get(this.#userId);
		return sync && !sync.stopped ? sync.status : "saved";
	}

	input(sessionId: string): void {
		const room = this.room(sessionId);
		if (room) this.#own(sessionId, room)?.changed();
	}

	follow(sessionId: string): void {
		const room = this.room(sessionId);
		if (room) this.#own(sessionId, room);
	}

	sending(sessionId: string): void {
		if (this.room(sessionId)) this.#sending.set(sessionId, []);
	}

	sent(sessionId: string, text: string, current: string, delivered: boolean): string {
		const edits = this.#sending.get(sessionId);
		this.#sending.delete(sessionId);
		if (!delivered) return current;
		if (!edits) return current === text ? "" : current;
		let own: TextEdit = diffText(text, "");
		try {
			for (const edit of edits) own = transform(own, edit)[0];
			return applyEdit(current, own);
		} catch {
			return current === text ? "" : current;
		}
	}

	settle(sessionId: string): void {
		const room = this.room(sessionId);
		if (room) this.#own(sessionId, room)?.changed();
	}

	edit(
		sessionId: string,
		ownerUserId: string,
		host: DraftHost,
	): { sync: DraftSync; text: string; quotes: readonly MessageQuote[] } | undefined {
		const room = this.room(sessionId);
		const draft = room?.draft(ownerUserId);
		if (!room || !draft || ownerUserId === this.#userId) return undefined;
		const current = room.syncs.get(ownerUserId);
		if (current && !current.stopped) {
			const text = current.text();
			const quotes = current.quotes();
			current.rehost(host);
			return { sync: current, text, quotes };
		}
		const sync = new DraftSync(
			room.roomId,
			ownerUserId,
			draft,
			host,
			(base, body, quotes) => this.#api.putRoomDraft(room.roomId, ownerUserId, base, body, quotes),
			(written) => room.apply(written, "own"),
		);
		room.syncs.set(ownerUserId, sync);
		return { sync, text: draft.body, quotes: draft.quotes ?? [] };
	}

	async leave(sync: DraftSync): Promise<void> {
		sync.leaving = true;
		await sync.flushed();
		if (!sync.leaving) return;
		sync.stop();
		const room = this.#rooms.get(sync.roomId);
		if (room?.syncs.get(sync.ownerUserId) === sync) {
			room.syncs.delete(sync.ownerUserId);
			this.#evictIfInactive(sync.roomId, room);
		}
	}

	#sessionFor(roomId: string): string | undefined {
		for (const sessionId of this.#editors.keys()) if (this.#hooks.sharedRoom(sessionId) === roomId) return sessionId;
		return undefined;
	}

	#own(sessionId: string, room: RoomDraftRoom): DraftSync | undefined {
		const existing = room.syncs.get(this.#userId);
		if (existing && !existing.stopped) return existing;
		const sync = new DraftSync(
			room.roomId,
			this.#userId,
			existing?.confirmed ?? { revision: 0, body: "" },
			{
				text: () => this.#hooks.draft(sessionId),
				quotes: () => this.#hooks.quotes(sessionId),
				broken: () => this.#hooks.broken(sessionId),
				caret: () => {
					const caret = this.#editors.get(sessionId)?.caret();
					return caret === undefined ? undefined : caret + this.#hooks.lead(this.#hooks.draft(sessionId));
				},
				busy: () => this.#editors.get(sessionId)?.busy() ?? false,
				show: (text, edit, quotes) => {
					const before = this.#hooks.draft(sessionId);
					const from = this.#hooks.lead(before);
					const to = this.#hooks.lead(text);
					const shown =
						from === 0 && to === 0
							? edit
							: (editAfter(edit, from, to) ?? diffText(before.slice(from), text.slice(to)));
					this.#sending.get(sessionId)?.push(shown);
					for (const listener of this.#shown.get(sessionId) ?? []) listener(text.slice(to), shown);
					this.#hooks.setDraft(sessionId, text, quotes);
				},
				gone: () => {},
				status: (status) => {
					for (const listener of this.#ownNotes.get(sessionId) ?? []) listener({ kind: "status", status });
				},
				dropped: () => {
					for (const listener of this.#ownNotes.get(sessionId) ?? []) listener({ kind: "dropped" });
				},
			},
			(base, body, quotes) => this.#api.putRoomDraft(room.roomId, this.#userId, base, body, quotes),
			(written) => room.apply(written, "own"),
		);
		room.syncs.set(this.#userId, sync);
		const known = room.draft(this.#userId);
		if (known) sync.remote(known);
		return sync;
	}
}
