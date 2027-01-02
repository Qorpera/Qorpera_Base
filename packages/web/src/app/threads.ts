import type { CloudSurfacesClient } from "@qorpera/cloud-client";
import type { GoesLive, ThreadChange, ThreadEntry, ThreadHandIn, ThreadPage, ThreadSummary } from "@qorpera/contracts";
import { CloudRpcError, describeError } from "../cloud/client.ts";
import type { RealtimeResource } from "../cloud/realtime.ts";
import type { ThreadsClient, ThreadsRead } from "../cloud/threads.ts";
import { t } from "../ui/preferences.ts";
import { answerRefused, changedWords } from "./answer-refused.ts";
import { Store } from "./state.ts";
import { SteadyRead } from "./steady-read.ts";
import { isOpenChange } from "./surfaces-store.ts";
import { takeBackRefused } from "./take-back.ts";
import { type Looked, mainOf } from "./thread-preview.ts";

const PAGE = 100;
const CATCH_UP_PAGES = 20;
const TRY_AGAIN_MS = 10_000;
const WORDS_KEY = "qorpera.web.thread-words.v1";
const DRAFT_KEY = "qorpera.web.thread-draft.v1";
const START_KEY = "qorpera.web.thread-start.v1";

export type ThreadSurfaces = Pick<
	CloudSurfacesClient,
	| "answerShownWork"
	| "yesPutsItLive"
	| "readGoesLive"
	| "putLiveWhatWasShown"
	| "publishSurface"
	| "getSurfaceWorkspace"
	| "setPreviewSelection"
	| "mintPreviewPass"
	| "undoSurfaceChange"
	| "takeBackChange"
>;

export interface SentWord {
	readonly clientId: string;
	readonly says: string;
	readonly at: string;
	readonly after: number;
	readonly answers?: string;
	readonly handInId?: string;
	readonly state: "sending" | "waiting" | "refused";
	readonly why?: string;
}

export interface RoomState {
	readonly page?: ThreadPage;
	readonly entries: readonly ThreadEntry[];
	readonly before: number | null;
	readonly sent: readonly SentWord[];
	readonly earlier: "idle" | "reading" | "failed";
	readonly failed: boolean;
	readonly gone: boolean;
}

function keep(key: string, value: string | null): void {
	try {
		if (value === null) localStorage.removeItem(key);
		else localStorage.setItem(key, value);
	} catch {
		// WHY: storage can be blocked; the words then last this visit.
	}
}

function kept(key: string): string | null {
	try {
		return localStorage.getItem(key);
	} catch {
		return null;
	}
}

function keptWords(threadId: string): SentWord[] {
	const found: SentWord[] = [];
	try {
		const start = `${WORDS_KEY}:${threadId}:`;
		for (let index = 0; index < localStorage.length; index++) {
			const key = localStorage.key(index);
			if (!key?.startsWith(start)) continue;
			const word = JSON.parse(localStorage.getItem(key) ?? "null") as Partial<SentWord> | null;
			if (typeof word?.says === "string" && typeof word.clientId === "string" && typeof word.at === "string")
				found.push({
					...(word as SentWord),
					after: word.after ?? 0,
					state: word.state === "refused" ? "refused" : "waiting",
				});
		}
	} catch {
		return found;
	}
	return found.sort((a, b) => a.at.localeCompare(b.at));
}

const COMES_BACK = /^(?:08|40|53|57|58|XX|PG)|^55P03$/;

function refusedForGood(error: unknown): boolean {
	return (
		error instanceof CloudRpcError &&
		error.status !== 401 &&
		error.code !== undefined &&
		/^[0-9A-Z]{5}$/.test(error.code) &&
		!COMES_BACK.test(error.code)
	);
}

export function unseenWords(sent: readonly SentWord[], entries: readonly ThreadEntry[]): readonly SentWord[] {
	const claimed = new Set<number>();
	return sent.filter((word) => {
		const entry = entries.find(
			(item) =>
				item.seq > word.after &&
				item.kind === "said" &&
				item.from.kind === "member" &&
				item.says === word.says &&
				!claimed.has(item.seq),
		);
		if (entry) claimed.add(entry.seq);
		return !entry;
	});
}

export class ThreadRoom {
	readonly store = new Store<RoomState>({
		entries: [],
		before: null,
		sent: [],
		earlier: "idle",
		failed: false,
		gone: false,
	});
	readonly threadId: string;
	readonly #client: ThreadsClient;
	readonly #surfaces: ThreadSurfaces;
	readonly #steady: SteadyRead<ThreadPage>;
	readonly #signal: AbortSignal;
	readonly #changed: () => void;
	#delivering = false;
	#timer: ReturnType<typeof setTimeout> | undefined;

	constructor(
		threadId: string,
		client: ThreadsClient,
		surfaces: ThreadSurfaces,
		signal: AbortSignal,
		changed: () => void,
	) {
		this.threadId = threadId;
		this.#client = client;
		this.#surfaces = surfaces;
		this.#signal = signal;
		this.#changed = changed;
		this.#steady = new SteadyRead((reading) => this.#read(reading), signal, { everyMs: 30_000, betweenMs: 2_000 });
		signal.addEventListener(
			"abort",
			this.#steady.store.subscribe(() => this.#failing()),
			{ once: true },
		);
		window.addEventListener("online", () => void this.#deliver(), { signal });
		signal.addEventListener("abort", () => clearTimeout(this.#timer), { once: true });
		this.store.set({ sent: keptWords(threadId) });
	}

	get state(): RoomState {
		return this.store.get();
	}

	setActive(active: boolean): void {
		this.#steady.setActive(active);
		if (active) void this.#deliver();
	}

	hint(): void {
		this.#steady.soon();
	}

	refresh(): Promise<void> {
		return this.#steady.refresh();
	}

	#failing(): void {
		const { failed, missing } = this.#steady.state;
		if (this.state.failed !== failed) this.store.set({ failed });
		if (missing) this.store.set({ gone: true });
	}

	async #read(signal: AbortSignal): Promise<ThreadPage> {
		let page: ThreadPage;
		try {
			page = await this.#client.page(this.threadId, undefined, PAGE, signal);
		} catch (error) {
			if (error instanceof CloudRpcError && (error.code === "P0002" || error.denied)) this.store.set({ gone: true });
			throw error;
		}
		const newest = this.state.entries.at(-1)?.seq;
		let entries = page.entries;
		let { before } = page;
		let met = newest === undefined;
		for (let pages = 0; !met && pages < CATCH_UP_PAGES; pages++) {
			met = before === null || entries.some((entry) => entry.seq <= newest!);
			if (met) break;
			const older = await this.#client.page(this.threadId, before!, PAGE, signal);
			entries = [...older.entries, ...entries];
			before = older.before;
		}
		this.#merge(page, entries, before, met);
		return page;
	}

	#merge(page: ThreadPage, entries: readonly ThreadEntry[], before: number | null, met: boolean): void {
		const had = this.state.entries;
		const first = had[0]?.seq;
		const older = first === undefined || !met || (entries[0] !== undefined && entries[0].seq < first);
		const all = new Map<number, ThreadEntry>(met ? had.map((entry) => [entry.seq, entry]) : []);
		for (const entry of entries) all.set(entry.seq, entry);
		const merged = [...all.values()].sort((a, b) => a.seq - b.seq);
		this.store.set({ page, entries: merged, ...(older ? { before } : {}), failed: false, gone: false });
		this.#settle();
	}

	#settle(): void {
		const waiting = unseenWords(this.state.sent, this.state.entries);
		if (waiting.length === this.state.sent.length) return;
		for (const word of this.state.sent) if (!waiting.includes(word)) this.#forget(word.clientId);
		this.store.set({ sent: waiting });
	}

	async readEarlier(): Promise<void> {
		const { before, earlier } = this.state;
		if (before === null || earlier === "reading") return;
		this.store.set({ earlier: "reading" });
		try {
			const page = await this.#client.page(this.threadId, before, PAGE, this.#signal);
			const all = new Map(page.entries.map((entry) => [entry.seq, entry] as const));
			for (const entry of this.state.entries) all.set(entry.seq, entry);
			this.store.set({
				entries: [...all.values()].sort((a, b) => a.seq - b.seq),
				before: page.before,
				earlier: "idle",
			});
		} catch {
			if (!this.#signal.aborted) this.store.set({ earlier: "failed" });
		}
	}

	write(says: string, to: { readonly answers?: string; readonly handInId?: string } = {}): void {
		const word: SentWord = {
			clientId: crypto.randomUUID(),
			says: says.trim(),
			at: new Date().toISOString(),
			after: this.state.entries.at(-1)?.seq ?? 0,
			...to,
			state: "sending",
		};
		if (!word.says) return;
		this.#keep(word);
		this.store.set({ sent: [...this.state.sent, word] });
		void this.#deliver();
	}

	takeBack(clientId: string): SentWord | undefined {
		const word = this.state.sent.find((item) => item.clientId === clientId && item.state === "refused");
		if (!word) return undefined;
		this.#forget(clientId);
		this.store.set({ sent: this.state.sent.filter((item) => item !== word) });
		return word;
	}

	#keep(word: SentWord): void {
		keep(`${WORDS_KEY}:${this.threadId}:${word.clientId}`, JSON.stringify(word));
	}

	#forget(clientId: string): void {
		keep(`${WORDS_KEY}:${this.threadId}:${clientId}`, null);
	}

	#mark(clientId: string, change: Partial<SentWord>): void {
		this.store.set({
			sent: this.state.sent.map((word) => (word.clientId === clientId ? { ...word, ...change } : word)),
		});
	}

	async #deliver(): Promise<void> {
		if (this.#delivering || this.#signal.aborted) return;
		this.#delivering = true;
		clearTimeout(this.#timer);
		try {
			for (;;) {
				const word = this.state.sent.find((item) => item.state !== "refused");
				if (!word) return;
				this.#mark(word.clientId, { state: "sending" });
				try {
					const entry = await this.#client.write(this.threadId, word.clientId, word.says, {
						...(word.answers ? { answers: word.answers } : {}),
						...(word.handInId ? { handInId: word.handInId } : {}),
					});
					if (this.#signal.aborted) return;
					this.#forget(word.clientId);
					const all = new Map(this.state.entries.map((item) => [item.seq, item] as const));
					all.set(entry.seq, entry);
					this.store.set({
						sent: this.state.sent.filter((item) => item.clientId !== word.clientId),
						entries: [...all.values()].sort((a, b) => a.seq - b.seq),
					});
					this.#steady.soon();
				} catch (error) {
					if (this.#signal.aborted) return;
					if (refusedForGood(error)) {
						const refused = { state: "refused", why: describeError(error) } as const;
						this.#keep({ ...word, ...refused });
						this.#mark(word.clientId, refused);
						continue;
					}
					this.#mark(word.clientId, { state: "waiting" });
					this.#timer = setTimeout(() => void this.#deliver(), TRY_AGAIN_MS);
					return;
				}
			}
		} finally {
			this.#delivering = false;
		}
	}

	get draft(): string {
		return kept(`${DRAFT_KEY}:${this.threadId}`) ?? "";
	}

	set draft(says: string) {
		keep(`${DRAFT_KEY}:${this.threadId}`, says || null);
	}

	async withdraw(wish: number): Promise<string | undefined> {
		try {
			await this.#client.withdraw(this.threadId, wish);
			return undefined;
		} catch (error) {
			if (error instanceof CloudRpcError && error.code === "55000")
				return t("The version that answered it has had its yes or no already.");
			return describeError(error);
		} finally {
			await this.refresh();
		}
	}

	async change(change: ThreadChange): Promise<string | undefined> {
		try {
			const thread = await this.#client.change(this.threadId, change);
			const { page } = this.state;
			if (page) this.store.set({ page: { ...page, thread } });
			this.#changed();
			await this.refresh();
			return undefined;
		} catch (error) {
			return describeError(error);
		}
	}

	async #asShown(shown: ThreadHandIn): Promise<string | undefined> {
		const page = await this.#client.page(this.threadId, undefined, 1, this.#signal);
		const now = page.handIns.find((item) => item.handInId === shown.handInId);
		if (now?.state === "waiting" && now.changeId === shown.changeId && now.changedAt === shown.changedAt)
			return undefined;
		await this.refresh();
		return changedWords();
	}

	async wish(handIn: ThreadHandIn, says: string): Promise<string | undefined> {
		try {
			const changed = await this.#asShown(handIn);
			if (changed) return changed;
		} catch (error) {
			return answerRefused(error).says;
		}
		this.write(says, { handInId: handIn.handInId });
		return undefined;
	}

	async decide(
		handIn: ThreadHandIn,
		yes: boolean,
		looked?: Looked,
		no?: { readonly why?: string; readonly mayReturn: readonly string[] },
		along?: Readonly<Record<string, string | null>>,
	): Promise<string | undefined> {
		const { sessionId, changeId } = handIn;
		if (!sessionId || !changeId) return t("This can not be answered yet.");
		try {
			const workspace = await this.#surfaces.getSurfaceWorkspace(handIn.thing.surfaceId, this.#signal);
			const open =
				workspace.activeSessions.find((session) => session.id === sessionId)?.changes.filter(isOpenChange) ?? [];
			const [change] = open;
			const changed = await this.#asShown(handIn);
			if (changed) return changed;
			if (
				open.length !== 1 ||
				change?.id !== changeId ||
				(looked?.head !== undefined && change.headSha !== looked.head) ||
				(yes && looked?.main && mainOf(workspace) !== looked.main)
			) {
				await this.refresh();
				return changedWords();
			}
			const shown = { [changeId]: change.headSha };
			if (!yes && no?.mayReturn.length) await this.#client.refuse(handIn.handInId, shown, no.mayReturn, no.why);
			else if (yes && along) await this.#surfaces.yesPutsItLive(sessionId, shown, along);
			else await this.#surfaces.answerShownWork(sessionId, shown, yes, no?.why);
			await this.refresh();
			this.#changed();
			return undefined;
		} catch (error) {
			void this.refresh();
			return answerRefused(error).says;
		}
	}

	async takeChangeBack({ changeId, state }: ThreadHandIn): Promise<string | undefined> {
		if (!changeId) return t("This can not be taken back.");
		if (state !== "live") return this.#press(() => this.#surfaces.undoSurfaceChange(changeId));
		try {
			await this.#surfaces.takeBackChange(changeId);
			await this.refresh();
			return undefined;
		} catch (error) {
			void this.refresh();
			return takeBackRefused(error);
		}
	}

	goesLive(surfaceId: string): Promise<GoesLive> {
		return this.#surfaces.readGoesLive(surfaceId, this.#signal);
	}

	async putLive(surfaceId: string, shown?: Readonly<Record<string, string | null>>): Promise<string | undefined> {
		if (!shown) return this.#press(() => this.#surfaces.publishSurface(surfaceId));
		try {
			await this.#surfaces.putLiveWhatWasShown(surfaceId, shown);
			await this.refresh();
			return undefined;
		} catch (error) {
			void this.refresh();
			return answerRefused(error).says;
		}
	}

	async #press(act: () => Promise<unknown>): Promise<string | undefined> {
		try {
			await act();
			await this.refresh();
			return undefined;
		} catch (error) {
			void this.refresh();
			return describeError(error);
		}
	}
}

const attached = new WeakMap<object, Threads>();

export class Threads extends SteadyRead<ThreadsRead> {
	readonly surfaces: ThreadSurfaces;
	readonly #client: ThreadsClient;
	readonly #signal: AbortSignal;
	readonly #rooms = new Map<string, ThreadRoom>();
	readonly #profileId: string;

	constructor(client: ThreadsClient, surfaces: ThreadSurfaces, profileId: string, signal: AbortSignal) {
		super((reading) => client.list(reading), signal, { everyMs: 60_000, betweenMs: 5_000 });
		this.#client = client;
		this.surfaces = surfaces;
		this.#profileId = profileId;
		this.#signal = signal;
	}

	get on(): boolean {
		return this.state.view?.on === true;
	}

	hint(resource: RealtimeResource): void {
		if (resource !== "threads") return;
		this.soon();
		for (const room of this.#rooms.values()) room.hint();
	}

	room(threadId: string): ThreadRoom {
		let room = this.#rooms.get(threadId);
		if (!room) {
			room = new ThreadRoom(threadId, this.#client, this.surfaces, this.#signal, () => void this.refresh());
			this.#rooms.set(threadId, room);
		}
		return room;
	}

	get startDraft(): string {
		return kept(`${START_KEY}:${this.#profileId}`) ?? "";
	}

	set startDraft(says: string) {
		keep(`${START_KEY}:${this.#profileId}`, says || null);
	}

	async start(clientId: string, goal: string): Promise<ThreadSummary> {
		const thread = await this.#client.start(clientId, goal.trim());
		this.startDraft = "";
		void this.refresh();
		return thread;
	}

	async about(
		surfaceId: string,
		signal: AbortSignal,
	): Promise<readonly { readonly thread: ThreadSummary; readonly sessionIds: readonly string[] }[]> {
		const made = await this.#client.ofThing(surfaceId, signal);
		return made.flatMap(({ threadId, sessionIds }) => {
			const thread = this.state.view?.threads.find((item) => item.threadId === threadId);
			return thread ? [{ thread, sessionIds }] : [];
		});
	}
}

export function attachThreads(owner: object, threads: Threads): void {
	attached.set(owner, threads);
}

export function threadsOf(owner: object): Threads | undefined {
	return attached.get(owner);
}

export function threadsOn(owner: object): boolean {
	return attached.get(owner)?.on === true;
}
