import type { SurfaceExplorationSet, SurfaceSession, SurfaceSummary } from "@qorpera/contracts";
import type { SessionMade, SessionPageFacts } from "../cloud/session-page.ts";
import { h } from "../ui/dom.ts";
import { t } from "../ui/preferences.ts";
import { type AnswerRefused, answerRefused } from "./answer-refused.ts";
import { Answering } from "./answering.ts";
import type { CompanyController } from "./company.ts";
import { clockWords } from "./company-words.ts";
import { decidedWords } from "./decided-words.ts";
import { thingHash } from "./router.ts";
import { madeState, othersShown, sentenceWords, sessionState, startedWords } from "./session-words.ts";
import { isOpenChange, isRunningSession, openExplorations, type SurfacesStore } from "./surfaces-store.ts";
import { takeBackRefused, takeBackState, takesBackNow } from "./take-back.ts";
import type {
	AskedYes,
	CardPicture,
	CardSide,
	FoundFalse,
	MadeView,
	OpenThread,
	PressThing,
	ThreadSource,
} from "./thread.ts";
import { fitPage } from "./views/fit-page.ts";
import { companyNames } from "./views/session-list.ts";
import { SurfaceDoorStage } from "./views/surface-door.ts";
import { SurfaceReportView } from "./views/surface-report-view.ts";
import { SurfaceSessionDrawer } from "./views/surface-session-drawer.ts";

const REFRESH_MS = 20_000;

const PICTURE_MS = 60_000;

export interface SessionThreadHost {
	read(signal: AbortSignal): Promise<SessionPageFacts>;
	live(surface: SurfaceSummary, shown: (shown: boolean) => void, signal: AbortSignal): HTMLElement | undefined;
	hasLive(surface: SurfaceSummary): boolean;
	canWrite(): boolean;
	takeBack(changeId: string): Promise<void>;
	moved(sessionId: string): void;
	left(): void;
}

export class SessionThread implements ThreadSource {
	readonly talk: HTMLElement;
	readonly cards = h("div", { class: "thread-cards" });
	readonly #sessionId: string;
	readonly #company: CompanyController;
	readonly #store: SurfacesStore;
	readonly #host: SessionThreadHost;
	readonly #abort = new AbortController();
	readonly #drawer: SurfaceSessionDrawer;
	readonly #door: SurfaceDoorStage;
	readonly #listeners = new Set<() => void>();
	#page: SessionPageFacts | undefined;
	#failed = false;
	#opened = false;
	#keep = false;
	#readFor = "";
	#reading = false;
	readonly #pictureFrom = new Map<string, number>();
	readonly #answering = new Answering(() => this.#changed());
	#refused: (AnswerRefused & { readonly key: string }) | undefined;
	#taking = false;
	#notTaken: string | undefined;
	#answered: { readonly yes: boolean; readonly at: string; readonly card: AskedYes } | undefined;
	#timer: ReturnType<typeof setInterval> | undefined;

	constructor(company: CompanyController, store: SurfacesStore, sessionId: string, host: SessionThreadHost) {
		this.#company = company;
		this.#store = store;
		this.#sessionId = sessionId;
		this.#host = host;
		const signal = this.#abort.signal;
		this.#drawer = new SurfaceSessionDrawer(store, signal, () => host.canWrite(), {
			cards: this.cards,
			words: () => ({
				ask: t("Answer, or ask for a change"),
				working: t("At work. What it makes shows beside this conversation."),
				...this.#stoppedWords(),
			}),
		});
		this.talk = this.#drawer.el;
		this.#door = new SurfaceDoorStage(signal, {
			onRetry: () => this.#page && void store.retryPreview(this.#page.surfaceId),
			isPassUsable: (previewId, pass) => store.isPreviewPassUsable(previewId, pass),
			onPassSent: (previewId, pass) => store.markPreviewPassConsumed(previewId, pass),
			onNeedFreshPass: (previewId, stalePass) =>
				this.#page ? store.remintPreviewPass(this.#page.surfaceId, previewId, stalePass) : Promise.resolve(false),
		});
		signal.addEventListener(
			"abort",
			store.store.subscribe(() => this.#changed()),
			{ once: true },
		);
		document.addEventListener("visibilitychange", () => this.#watch(), { signal });
		this.#watch();
	}

	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	dispose(): void {
		if (this.#abort.signal.aborted) return;
		clearInterval(this.#timer);
		this.#abort.abort();
		this.#listeners.clear();
		const page = this.#page;
		if (!page || !this.#opened) return;
		if (!this.#keep && this.#store.state.drawer?.sessionId === page.sessionId) this.#store.closeDrawer();
		this.#store.clearActiveSurface(page.surfaceId);
	}

	#watch(): void {
		clearInterval(this.#timer);
		if (document.visibilityState === "hidden") return;
		void this.#refresh();
		this.#timer = setInterval(() => void this.#refresh(), REFRESH_MS);
	}

	async #refresh(): Promise<void> {
		const signal = this.#abort.signal;
		if (this.#reading || signal.aborted) return;
		this.#reading = true;
		try {
			const page = await this.#host.read(signal);
			if (signal.aborted) return;
			this.#page = page;
			this.#failed = false;
			if (page.sessionId !== this.#sessionId) {
				this.#host.moved(page.sessionId);
				return;
			}
			if (!this.#opened) await this.#open(page);
		} catch {
			if (signal.aborted) return;
			this.#failed = true;
		} finally {
			this.#reading = false;
		}
		if (!signal.aborted) this.#changed();
	}

	async #open(page: SessionPageFacts): Promise<void> {
		const store = this.#store;
		store.useLayers(page.surfaceId, false);
		if (store.state.mode === "report") store.setMode("preview");
		await store.openSurface(page.surfaceSlug);
		if (this.#abort.signal.aborted) return;
		const session = store.session(page.sessionId);
		const choice = this.#choice(session);
		if (choice) {
			if (store.pickedVariant(choice) !== page.sessionId)
				await store.pickVariant(page.surfaceId, choice.id, page.sessionId);
			if (this.#abort.signal.aborted) return;
			store.openExplorationDrawer(page.surfaceId, choice.id);
		} else if (session) store.openDrawer(page.surfaceId, page.sessionId);
		this.#opened = true;
	}

	#session(): SurfaceSession | undefined {
		return this.#page ? this.#store.session(this.#page.sessionId) : undefined;
	}

	#choice(session: SurfaceSession | undefined): SurfaceExplorationSet | undefined {
		if (!session?.explorationId) return undefined;
		return openExplorations(this.#store.workspace(session.surfaceId)).find(
			(item) => item.id === session.explorationId,
		);
	}

	#changed(): void {
		if (this.#abort.signal.aborted) return;
		const page = this.#page;
		const session = this.#session();
		const drawer = this.#store.state.drawer;
		if (this.#opened && page && session && drawer?.sessionId !== page.sessionId) {
			if (this.#answered) {
				this.#store.openDrawer(page.surfaceId, page.sessionId);
				return;
			}
			this.#keep = true;
			if (drawer?.explorationId && drawer.explorationId === session.explorationId)
				this.#host.moved(drawer.sessionId);
			else this.#host.left();
			return;
		}
		const surface = page && this.#store.state.surfaces.find((item) => item.id === page.surfaceId);
		if (surface) this.#drawer.update(surface);
		const readFor = JSON.stringify([
			session?.state,
			session?.updatedAt,
			session?.changes.map((change) => [change.id, change.status, change.headSha]),
		]);
		if (this.#opened && readFor !== this.#readFor) {
			const first = this.#readFor === "";
			this.#readFor = readFor;
			if (!first) void this.#refresh();
		}
		for (const listener of this.#listeners) listener();
	}

	thread(): OpenThread {
		const page = this.#page;
		const session = this.#session();
		const now = Date.now();
		const names = companyNames(this.#company);
		const choice = this.#choice(session);
		const title = choice?.title ?? session?.title ?? page?.work?.title ?? page?.surfaceTitle ?? t("A session");
		const figure = { id: this.#sessionId, staffAgentId: null };
		if (!page)
			return {
				title,
				figure,
				yes: [],
				things: [],
				...(this.#failed ? { problem: t("This conversation could not be read. Trying again.") } : {}),
			};
		const sentence = sentenceWords(page, now);
		const receipt = this.#receipt(page, now);
		const asked = receipt ?? this.#yes(page, session, choice);
		const open = (session?.changes ?? []).filter(isOpenChange).map((change) => [change.id, change.headSha]);
		const yes = this.#answering.shown(asked ? [{ version: JSON.stringify(open), ask: asked }] : []);
		const found = this.#found(page);
		const surface = this.#store.state.surfaces.find((item) => item.id === page.surfaceId);
		const view = this.#view(page, session, surface, choice !== undefined);
		return {
			title,
			figure,
			state:
				choice && !page.work
					? { tone: "needs", says: t("Pick one of {count}", { count: choice.variantSessionIds.length }) }
					: sessionState(page, session, names, now, this.#host.canWrite()),
			started: startedWords(page, names, now),
			...(sentence && !yes.length && !found ? { sentence } : {}),
			...(found ? { found } : {}),
			yes,
			things: page.made.length
				? [
						{
							id: page.surfaceId,
							title: page.surfaceTitle,
							href: thingHash(this.#company.profile.profileId, page.surfaceSlug),
							...(view ? { view } : {}),
							...(this.#notTaken ? { problem: this.#notTaken } : {}),
							changes: page.made.map((made) => ({
								id: made.changeId,
								title: made.title,
								says: made.says,
								...this.#whatCameOfIt(made),
								state: madeState(made, page, now, this.#host.canWrite()),
							})),
						},
					]
				: [],
			...(page.made.length || page.sentence?.ended
				? {}
				: {
						nothing: page.work ? t("Nothing yet. What it hands in shows here.") : t("It handed in nothing."),
					}),
			...(this.#opened && !session && !this.#answered
				? { problem: t("This conversation has ended, and can no longer be opened here.") }
				: {}),
		};
	}

	#yes(
		page: SessionPageFacts,
		session: SurfaceSession | undefined,
		choice: SurfaceExplorationSet | undefined,
	): AskedYes | undefined {
		if (!session || choice || session.question || session.approvalBlock) return undefined;
		if (isRunningSession(session) || session.state === "needs_input") return undefined;
		const waiting = session.changes.filter(isOpenChange);
		if (!waiting.length || waiting.some((change) => change.status === "merging")) return undefined;
		const goesLive = page.goesLive === "after_yes" || page.goesLive === "by_itself";
		const busy = this.#store.state.busy;
		const key = session.id;
		const refusal = this.#refused?.key === key ? this.#refused : undefined;
		const picture = this.#picture(page, session);
		return {
			key,
			...(refusal ? { problem: refusal.says } : {}),
			...(refusal?.look
				? {
						way: {
							label: t("See what waits for {thing}", { thing: page.surfaceTitle }),
							href: thingHash(this.#company.profile.profileId, page.surfaceSlug),
						},
					}
				: {}),
			asks: goesLive ? t("May this go live?") : t("May this be used?"),
			yes: goesLive ? t("Yes, put it live") : t("Yes, use it"),
			changes: waiting.map((change) => {
				const made = page.made.find((item) => item.changeId === change.id);
				return { title: made?.title ?? change.title, says: made?.says ?? null };
			}),
			may: this.#host.canWrite(),
			tried: this.#tried(page),
			...(picture ? { picture } : {}),
			...(this.#pictureComes(key, picture)
				? { hold: t("The picture is on its way. You can say yes once you have seen it.") }
				: {}),
			busy: Boolean(busy[`session:${session.id}`] || busy[`discard-session:${session.id}`]),
			say: (yes, no) => void this.#answer(session, waiting, yes, no?.why),
		};
	}

	async #answer(
		session: SurfaceSession,
		waiting: SurfaceSession["changes"],
		yes: boolean,
		why: string | undefined,
	): Promise<void> {
		const page = this.#page;
		const card = page && this.#yes(page, session, undefined);
		if (!card) return;
		this.#refused = undefined;
		const options = {
			shown: Object.fromEntries(waiting.map((change) => [change.id, change.headSha])),
			refused: (error: unknown) => {
				this.#refused = { key: card.key, ...answerRefused(error) };
			},
			...(why ? { reason: why } : {}),
		};
		this.#answered = { yes, at: new Date().toISOString(), card };
		const done = yes
			? await this.#store.approveAll(session.id, options)
			: await this.#store.discardSession(session.id, options);
		if (!done) this.#answered = undefined;
		await this.#refresh();
		this.#changed();
	}

	#pictureComes(key: string, picture: CardPicture | undefined): boolean {
		if (!picture || picture.next) return false;
		const frame = this.#page && this.#store.workspace(this.#page.surfaceId)?.previewState.primary;
		if (frame?.status === "failed") return false;
		const from = this.#pictureFrom.get(key);
		if (from !== undefined) return Date.now() - from < PICTURE_MS;
		this.#pictureFrom.set(key, Date.now());
		setTimeout(() => this.#changed(), PICTURE_MS);
		return true;
	}

	#receipt(page: SessionPageFacts, now: number): AskedYes | undefined {
		const answered = this.#answered;
		if (!answered) return undefined;
		const { card, yes, at } = answered;
		const { picture: _picture, problem: _problem, ...rest } = card;
		const surface = this.#store.state.surfaces.find((item) => item.id === page.surfaceId);
		const made = page.made.filter((item) => item.status === "merged" || item.status === "merging");
		const live = made.find((item) => item.status === "merged" && item.liveAt);
		const back = made.length === 1 && live ? this.#takeBack(live) : {};
		const going = made.length === 1 && live ? takeBackState(live.takeBack) : undefined;
		const undone = yes && page.made.length > 0 && page.made.every((item) => item.status === "reverted");
		const time = clockWords(live?.liveAt ?? at, now);
		const says = !yes
			? t("Not used")
			: undone
				? t("Taken back")
				: going
					? going
					: page.goesLive === null
						? t("Approved, and in use {time}", { time })
						: !live
							? page.goesLive === "after_publish"
								? t("Approved, not live yet")
								: page.seen
									? t("Approved. It goes live now.")
									: t("Approved. It goes on the page now.")
							: page.ownHost
								? t("Sent to the company's own host {time}", { time })
								: page.seen
									? t("Live since {time}", { time })
									: t("On the page since {time}, but the page is not public", { time });
		return {
			...rest,
			...(surface && this.#host.hasLive(surface) && (live || !yes)
				? { picture: { now: this.#liveSide(surface, `receipt:${live?.liveAt ?? ""}`) } }
				: {}),
			receipt: {
				says,
				good: yes && !undone && !going,
				acts: back.act ? [back.act] : [],
				...(back.note ? { note: back.note } : {}),
				answered: yes
					? t("You said yes {time}.", { time: clockWords(at, now) })
					: t("You said no {time}. It has been told.", { time: clockWords(at, now) }),
			},
		};
	}

	#liveSide(surface: SurfaceSummary, key: string): CardSide {
		return {
			key,
			caption: t("{title}, as it is right now", { title: surface.title }),
			draw: (view, signal) => {
				const live = this.#host.live(surface, (shown) => view.classList.toggle("is-shown", shown), signal);
				if (live) view.append(live);
			},
		};
	}

	#picture(page: SessionPageFacts, session: SurfaceSession): CardPicture | undefined {
		const surface = this.#store.state.surfaces.find((item) => item.id === page.surfaceId);
		if (!surface || page.goesLive === null) return undefined;
		const now = this.#host.hasLive(surface) ? { now: this.#liveSide(surface, "now") } : {};
		const frame = this.#store.workspace(page.surfaceId)?.previewState.primary;
		const others = frame ? othersShown(session, frame.toggledChangeIds) : undefined;
		if (frame?.status !== "ready" || others === undefined)
			return {
				...now,
				instead:
					frame?.status === "failed" && others !== undefined
						? t("There is no picture of this version. The page could not be built for a look.")
						: Date.now() - (this.#pictureFrom.get(session.id) ?? Date.now()) < PICTURE_MS
							? t("The page is being built, and shows here when it is ready.")
							: t("There is no picture of this version yet. It is still being built."),
			};
		return {
			...now,
			next: {
				key: "next",
				caption: t("How it will look"),
				...(others
					? { note: t("How it will look, together with {count} other changes that wait", { count: others }) }
					: {}),
				draw: (view, signal) => {
					const fit = h("span", { class: "site-picture-page" }, this.#door.el);
					view.classList.add("is-door", "is-shown");
					view.append(h("span", { class: "site-picture" }, fit));
					fitPage(view, fit, signal);
					this.#door.sync(frame, page.surfaceTitle);
				},
				update: () => this.#door.sync(frame, page.surfaceTitle),
			},
		};
	}

	#whatCameOfIt(made: SessionMade): { readonly act?: PressThing; readonly note?: string } {
		const { act, note } = this.#takeBack(made);
		const names = companyNames(this.#company);
		const before = made.yes && made.yesBy ? { how: "yes" as const, byUserId: made.yesBy, at: null } : null;
		const decided = made.decided ?? before;
		const who = decided ? decidedWords(decided, names, Date.now()) : "";
		const said = [note, who].filter(Boolean).join(" ");
		return { ...(act ? { act } : {}), ...(said ? { note: said } : {}) };
	}

	#takeBack({ changeId, takeBack, takesBack }: SessionMade): { readonly act?: PressThing; readonly note?: string } {
		if (!this.#host.canWrite()) return {};
		const { press, note } = takesBackNow(takeBack, takesBack, false);
		return {
			...(note ? { note } : {}),
			...(press ? { act: { ...press, busy: this.#taking, press: () => void this.#takeItBack(changeId) } } : {}),
		};
	}

	async #takeItBack(changeId: string): Promise<void> {
		if (this.#taking) return;
		this.#taking = true;
		this.#notTaken = undefined;
		this.#changed();
		try {
			await this.#host.takeBack(changeId);
		} catch (error) {
			this.#notTaken = takeBackRefused(error);
		}
		this.#taking = false;
		await this.#refresh();
		this.#changed();
	}

	#stoppedWords(): { readonly stopped?: string | null } {
		const page = this.#page;
		if (page?.sentence?.ended === "false") return { stopped: null };
		return page?.made.length ? { stopped: t("It stopped before anybody confirmed what it made.") } : {};
	}

	#found(page: SessionPageFacts): FoundFalse | undefined {
		const { sentence } = page;
		if (sentence?.ended !== "false") return undefined;
		return { says: sentence.says, ...(sentence.note ? { saw: sentence.note } : {}) };
	}

	#tried(page: SessionPageFacts): AskedYes["tried"] {
		const { sentence, tried } = page;
		const saw = (...words: (string | null | undefined)[]) => words.filter((word): word is string => Boolean(word));
		if (sentence && sentence.ended !== "false") {
			const words = sentenceWords(page, Date.now());
			if (words) return { result: words.result, saw: saw(words.says, words.found) };
		}
		if (!tried?.current) return { result: t("Nobody has tried it"), saw: [] };
		return {
			result: tried.passed
				? t("Another agent tried it as a newcomer would, and it works")
				: t("Another agent tried it as a newcomer would, and it does not work yet"),
			saw: saw(tried.saw),
		};
	}

	#view(
		page: SessionPageFacts,
		session: SurfaceSession | undefined,
		surface: SurfaceSummary | undefined,
		choosing: boolean,
	): MadeView | undefined {
		const state = this.#store.state;
		const last = page.made.find((made) => made.status !== "reverted");
		if (!last || !surface) return undefined;
		const words = { title: last.title, says: last.says };
		if (state.mode === "report" && state.activeReportSlug) {
			let report: SurfaceReportView | undefined;
			return {
				key: `report:${state.activeReportSlug}`,
				draw: (view, signal) => {
					report = new SurfaceReportView({ store: this.#store, surface, signal });
					signal.addEventListener("abort", () => report?.dispose(), { once: true });
					view.classList.add("is-report", "is-shown");
					view.append(report.el);
				},
				update: () => report?.update(),
			};
		}
		const frame = this.#store.workspace(page.surfaceId)?.previewState.primary;
		const others = session && frame ? othersShown(session, frame.toggledChangeIds) : undefined;
		if (choosing && frame?.status === "ready" && others !== undefined)
			return {
				key: "door",
				caption: others
					? t("How it will look, together with {count} other changes that wait", { count: others })
					: t("How it will look"),
				draw: (view, signal) => {
					const fit = h("span", { class: "site-picture-page" }, this.#door.el);
					view.classList.add("is-door", "is-shown");
					view.append(h("span", { class: "site-picture" }, fit));
					fitPage(view, fit, signal);
					this.#door.sync(frame, page.surfaceTitle);
				},
				update: () => this.#door.sync(frame, page.surfaceTitle),
			};
		if (page.goesLive !== null && this.#host.hasLive(surface))
			return { ...this.#liveSide(surface, `live:${page.made.find((made) => made.liveAt)?.liveAt ?? ""}`), words };
		return {
			key: `words:${last.changeId}:${last.title}:${last.says}`,
			words,
		};
	}
}
