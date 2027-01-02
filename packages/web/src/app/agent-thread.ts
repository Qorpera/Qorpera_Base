import type {
	Agreement,
	AgreementAnswer,
	GoesLive,
	SurfaceSummary,
	ThreadCannotOpen,
	ThreadHandIn,
	ThreadSummary,
	ThreadWishOnCard,
} from "@qorpera/contracts";
import { CloudRpcError } from "../cloud/client.ts";
import type { Letter, Letters } from "../cloud/letters.ts";
import { h } from "../ui/dom.ts";
import { phrase, t } from "../ui/preferences.ts";
import { addressRefusal } from "./address-refusal.ts";
import { Answering } from "./answering.ts";
import type { CompanyController } from "./company.ts";
import { agreementsOf } from "./company-agreements.ts";
import { companySessionsOf } from "./company-sessions.ts";
import { clockWords } from "./company-words.ts";
import { decidedAndTakenBack } from "./decided-words.ts";
import { isOwnName, youWhoDid } from "./own-name.ts";
import { sessionHash, surfaceHash, thingHash, threadItem } from "./router.ts";
import { surfacesOf } from "./surfaces-store.ts";
import { takeBackState, takesBackNow } from "./take-back.ts";
import type {
	AskedYes,
	CardPicture,
	CardSide,
	MadeThing,
	MadeView,
	ManageThread,
	OpenThread,
	PressThing,
	Receipt,
	ResultCard,
	SaidNo,
	StandsCard,
	ThreadSource,
} from "./thread.ts";
import { previewKey, ThreadPreview } from "./thread-preview.ts";
import {
	askedBackAt,
	askedForChange,
	asksSomething,
	backWords,
	cannotOpenWords,
	keysWords,
	listed,
	madeAfter,
	needsALogin,
	noLongerFitted,
	onlyName,
	piecesOf,
	resultState,
	sawWords,
	startedBy,
	stillOpenAfter,
	type ThingFacts,
	threadStands,
	togetherWith,
	triedWords,
	untriedWords,
	whyWords,
	wishAnswer,
} from "./thread-words.ts";
import type { ThreadRoom, Threads } from "./threads.ts";
import { fitPage } from "./views/fit-page.ts";
import { companyNames } from "./views/session-list.ts";
import { openQuestion, ThreadTalk } from "./views/thread-talk.ts";

const LOOK_BACK_PAGES = 20;
const BETWEEN_ANSWERS_MS = 1_000;
const READ_MS = 60_000;
const ANSWER_MS = 60_000;
const PICTURE_COMES = () => t("The picture is on its way. You can say yes once you have seen it.");
const LETTERS_AGAIN_MS = 60_000;
const GOES_AGAIN_MS = 15_000;
const HIDDEN: ReadonlySet<string> = new Set(["unchanged", "dropped"]);

function missingInDatabase(error: unknown): boolean {
	return error instanceof CloudRpcError && error.code === "PGRST202";
}

export interface AgentThreadHost {
	live(surface: SurfaceSummary, shown: (shown: boolean) => void, signal: AbortSignal): HTMLElement | undefined;
	hasLive(surface: SurfaceSummary): boolean;
	isOwner(): boolean;
	mayOpen(): boolean;
	canWrite(): boolean;
	openLogins(): void;
	letters(threadId: string, signal: AbortSignal): Promise<Letters>;
	answerLetter(letter: Letter, yes: boolean): Promise<string | undefined>;
	correctLetter(letter: Letter, sendId: string, subject: string, text: string): Promise<string | undefined>;
	answerAgreement(agreement: Agreement, answer: AgreementAnswer, says?: string): Promise<string | undefined>;
	openToEverybody(siteId: string): Promise<void>;
	gone(): void;
}

function alongWords(titles: readonly string[]): string {
	return titles.length === 1
		? t("Together with: {titles}, which already has a yes.", { titles: titles[0]! })
		: t("Together with: {titles}, which already have a yes.", { titles: listed(titles) });
}

function othersWords(goes: GoesLive["goes"]): string {
	const titles = (takenBack: boolean) => goes.filter((one) => one.takenBack === takenBack).map(({ title }) => title);
	const [with_, without] = [titles(false), titles(true)];
	return [
		with_.length ? alongWords(with_) : "",
		without.length ? t("It also takes away what was taken back: {titles}.", { titles: listed(without) }) : "",
	]
		.filter(Boolean)
		.join(" ");
}

function besideWords({ beyond: { first, fromGitHub, apps, other } }: GoesLive): string {
	return [
		first ? t("The page has not been live before, so all of it goes live.") : "",
		fromGitHub ? t("The page also follows GitHub. What has come from there since last time goes live too.") : "",
		apps.length
			? t("It shares its code with {titles}. What has come from there since last time can go live too.", {
					titles: listed(apps),
				})
			: "",
		other ? t("Something else has come into the code since last time. It goes live too.") : "",
	]
		.filter(Boolean)
		.join(" ");
}

function headsOf({ goes }: GoesLive): Readonly<Record<string, string | null>> {
	return Object.fromEntries(goes.map(({ changeId, headSha }) => [changeId, headSha]));
}

function reachWords({ goesLiveByYes, ownHost, seen }: ThingFacts): string {
	if (ownHost) return t("After that you look it through and send it to the company's own host.");
	if (!goesLiveByYes) return t("It goes live only when somebody presses “Put it live” after that.");
	if (seen === undefined) return t("Everybody who can open the page sees it at once.");
	return seen
		? t("The page is public, so everybody sees it at once.")
		: t("Only you in the company can see the page so far.");
}

// WHY: the cloud's client has no limit of its own, and a press that never hears back would leave the card shut until somebody reloads.
async function answered(act: Promise<string | undefined>): Promise<string | undefined> {
	let end: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<string>((done) => {
		end = setTimeout(
			() => done(t("No answer came within a minute. Look whether it went through before you try again.")),
			ANSWER_MS,
		);
	});
	try {
		return await Promise.race([act, late]);
	} finally {
		clearTimeout(end);
	}
}

export class AgentThread implements ThreadSource {
	readonly talk: HTMLElement;
	readonly cards: HTMLElement;
	readonly #company: CompanyController;
	readonly #threads: Threads;
	readonly #room: ThreadRoom;
	readonly #host: AgentThreadHost;
	readonly #talk: ThreadTalk;
	readonly #previews = new Map<string, ThreadPreview>();
	readonly #listeners = new Set<() => void>();
	readonly #busy = new Set<string>();
	readonly #problems = new Map<string, string>();
	readonly #answered = new Map<string, { readonly yes: boolean; readonly at: string; readonly back: string }>();
	readonly #order: string[] = [];
	readonly #left = new Set<string>();
	readonly #answering = new Answering(() => this.#changed());
	readonly #stop: () => void;
	#answeredAt = Number.NEGATIVE_INFINITY;
	#restTimer: ReturnType<typeof setTimeout> | undefined;
	#lookedBackFor = "";
	readonly #openedAgain = new Set<string>();
	readonly #goes = new Map<
		string,
		{ readonly key: string; readonly at: number; readonly view?: GoesLive; readonly failed?: true }
	>();
	readonly #abort = new AbortController();
	#letters: Letters | undefined;
	#lettersFailed = false;
	#lettersFor = "";
	#lettersAt = Number.NEGATIVE_INFINITY;
	#disposed = false;
	#headsSeen = "";
	readonly #began = Date.now();
	#handInsSeen = "";

	constructor(company: CompanyController, threads: Threads, threadId: string, host: AgentThreadHost) {
		this.#company = company;
		this.#threads = threads;
		this.#room = threads.room(threadId);
		this.#host = host;
		this.#talk = new ThreadTalk(
			this.#room,
			(surfaceId) => this.#facts(this.#surface(surfaceId)),
			(handIn) => (this.#answered.has(handIn.handInId) ? undefined : this.#result(handIn)),
			() => ({ id: companyNames(company).me, named: (name) => isOwnName(company, name) }),
		);
		this.talk = this.#talk.el;
		this.#talk.landAt = threadItem(location.hash, threadId);
		this.cards = this.#talk.cards;
		const stopRoom = this.#room.store.subscribe(() => this.#changed());
		const stopThings = surfacesOf(company)?.store.subscribe(() => {
			const heads = this.#heads();
			if (heads === this.#headsSeen) return;
			this.#headsSeen = heads;
			this.#changed();
		});
		const stopAgreements = agreementsOf(company)?.store.subscribe(() => this.#changed());
		this.#headsSeen = this.#heads();
		this.#stop = () => {
			stopRoom();
			stopAgreements?.();
			stopThings?.();
		};
		this.#room.setActive(true);
		window.addEventListener("online", this.#backOnline);
		window.addEventListener("hashchange", this.#toItem);
		queueMicrotask(() => this.#changed());
	}

	#heads(): string {
		return JSON.stringify(
			(surfacesOf(this.#company)?.state.surfaces ?? []).map((surface) => [
				surface.id,
				surface.liveHeadSha,
				surface.unpublishedChangeCount,
				surface.publishStatus,
				surface.pendingChangeCount,
			]),
		);
	}

	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		clearTimeout(this.#restTimer);
		this.#abort.abort();
		this.#stop();
		window.removeEventListener("online", this.#backOnline);
		window.removeEventListener("hashchange", this.#toItem);
		this.#room.setActive(false);
		for (const preview of this.#previews.values()) preview.dispose();
		this.#listeners.clear();
	}

	readonly #toItem = (): void => {
		const item = threadItem(location.hash, this.#room.threadId);
		if (item) this.#talk.toItem(item);
	};

	readonly #backOnline = (): void => {
		this.#problems.clear();
		this.#changed();
	};

	#changed(): void {
		if (this.#disposed) return;
		if (this.#room.state.gone) {
			this.#host.gone();
			return;
		}
		this.#drawPreviews();
		for (const listener of this.#listeners) listener();
		this.#talk.update();
		void this.#findQuestion();
		void this.#readLetters();
		void this.#readGoes();
	}

	async #answerLetter(act: () => Promise<string | undefined>): Promise<string | undefined> {
		const problem = await act();
		if (!problem) this.#lettersAt = Number.NEGATIVE_INFINITY;
		return problem;
	}

	async #readLetters(): Promise<void> {
		const changedAt = this.#room.state.page?.thread.changedAt;
		if (!changedAt) return;
		if (this.#lettersFor === changedAt && Date.now() - this.#lettersAt < LETTERS_AGAIN_MS) return;
		this.#lettersFor = changedAt;
		this.#lettersAt = Date.now();
		try {
			this.#letters = await this.#host.letters(this.#room.threadId, this.#abort.signal);
			this.#lettersFailed = false;
		} catch (error) {
			this.#lettersFailed = !missingInDatabase(error);
		}
		if (!this.#disposed) this.#changed();
	}

	async #findQuestion(): Promise<void> {
		const { page, entries, sent } = this.#room.state;
		if (!page || this.#lookedBackFor === page.thread.changedAt || openQuestion(entries, sent)) return;
		const shut = new Set(page.thread.cannotOpen?.map(({ handInId }) => handInId));
		const yes = page.handIns.filter(
			(item) => item.state === "waiting" && item.mayDecide && !shut.has(item.handInId),
		).length;
		const back = page.thread.now === "back" ? 1 : 0;
		const asks = page.thread.wordOf === undefined ? page.thread.needsYou > yes + back : asksSomething(page.thread);
		if (!asks || sent.length) return;
		this.#lookedBackFor = page.thread.changedAt;
		for (let pages = 0; pages < LOOK_BACK_PAGES && !this.#disposed; pages++) {
			const room = this.#room.state;
			if (room.before === null || room.earlier === "failed" || openQuestion(room.entries, room.sent)) return;
			await this.#room.readEarlier();
		}
	}

	#asked(surface: SurfaceSummary | undefined): surface is SurfaceSummary {
		return surface?.yesPutsLive === true && surface.autoPublish !== true;
	}

	async #readGoes(): Promise<void> {
		const open = (this.#room.state.page?.handIns ?? []).filter(
			({ state }) => state === "waiting" || state === "landed",
		);
		for (const surfaceId of new Set(open.map(({ thing }) => thing.surfaceId))) {
			const surface = this.#surface(surfaceId);
			if (!this.#asked(surface)) continue;
			const key = JSON.stringify([
				surface.liveHeadSha,
				surface.unpublishedChangeCount,
				surface.pendingChangeCount,
				surface.publishStatus,
			]);
			const before = this.#goes.get(surfaceId);
			if (before?.key === key && Date.now() - before.at < GOES_AGAIN_MS) continue;
			this.#goes.set(surfaceId, { ...before, key, at: Date.now() });
			let next: { readonly view: GoesLive } | { readonly failed: true };
			try {
				next = { view: await this.#room.goesLive(surfaceId) };
			} catch {
				next = { failed: true };
			}
			if (this.#disposed) return;
			this.#goes.set(surfaceId, { key, at: Date.now(), ...next });
			this.#changed();
		}
	}

	#surface(surfaceId: string): SurfaceSummary | undefined {
		return surfacesOf(this.#company)?.state.surfaces.find((item) => item.id === surfaceId);
	}

	#facts(surface: SurfaceSummary | undefined): ThingFacts {
		const hasAddress = surface?.archetype === "live_build";
		const ownHost = hasAddress && (surface?.publishTarget ?? "qorpera_edge") !== "qorpera_edge";
		const made = companySessionsOf(this.#company)?.state.view?.made.find((item) => item.id === surface?.id);
		const goes = surface && this.#goes.get(surface.id);
		return {
			hasAddress,
			ownHost,
			goesLiveByYes:
				hasAddress && !ownHost && (surface?.autoPublish === true || (this.#asked(surface) && !goes?.failed)),
			...(this.#asked(surface) && !goes?.failed ? { yesPutsLive: true } : {}),
			seen: goes?.view ? goes.view.public : made && made.state === "live",
		};
	}

	#drawPreviews(): void {
		const pictured = (this.#room.state.page?.handIns ?? []).filter(
			(item) =>
				item.state === "waiting" &&
				item.changeId !== null &&
				!this.#stuck(item) &&
				this.#facts(this.#surface(item.thing.surfaceId)).hasAddress,
		);
		const wanted = new Set(pictured.map(previewKey));
		const seen = JSON.stringify(this.#room.state.page?.handIns.map(({ handInId, state }) => [handInId, state]) ?? []);
		if (seen !== this.#handInsSeen) for (const preview of this.#previews.values()) preview.lookAtOthers();
		this.#handInsSeen = seen;
		for (const [key, preview] of this.#previews)
			if (!wanted.has(key) && !this.#answered.has(preview.handInId) && !this.#answering.keeps(key)) {
				preview.dispose();
				this.#previews.delete(key);
			}
		for (const handIn of pictured) {
			const key = previewKey(handIn);
			this.#previews.get(key)?.mainIs(this.#surface(handIn.thing.surfaceId)?.liveHeadSha);
			if (this.#previews.has(key)) continue;
			this.#previews.set(
				key,
				new ThreadPreview(this.#threads.surfaces, handIn, () => {
					this.#changed();
					void this.#opened(handIn);
				}),
			);
		}
	}

	#stuck(handIn: ThreadHandIn): ThreadCannotOpen | undefined {
		return handIn.state === "waiting" && !this.#openedAgain.has(handIn.handInId) ? handIn.cannotOpen : undefined;
	}

	#openAgain(handIn: ThreadHandIn): void {
		const key = previewKey(handIn);
		this.#openedAgain.add(handIn.handInId);
		this.#previews.get(key)?.dispose();
		this.#previews.delete(key);
		this.#changed();
	}

	async #opened(handIn: ThreadHandIn): Promise<void> {
		if (!this.#openedAgain.has(handIn.handInId) || this.#previews.get(previewKey(handIn))?.building !== false) return;
		await this.#room.refresh();
		this.#openedAgain.delete(handIn.handInId);
		this.#changed();
	}

	thread(): OpenThread {
		const { page, failed } = this.#room.state;
		const now = Date.now();
		const figure = { id: this.#room.threadId, staffAgentId: null };
		const refused = this.#problems.get("pause");
		const problem = failed
			? { problem: t("This agent could not be read just now. Trying again.") }
			: refused
				? { problem: refused }
				: {};
		if (!page) return { title: t("Agent"), figure, yes: [], things: [], ...problem };
		const { thread } = page;
		const made = page.handIns.filter((item) => !HIDDEN.has(item.state));
		const manage: ManageThread = {
			everything: page.mayWrite,
			carries: thread.carries,
			state: thread.state,
			change: (change) => this.#room.change(change),
		};
		const yes = this.#answering.shown(
			this.#cardsOf(page.handIns).map((handIn) => ({ version: previewKey(handIn), ask: this.#yes(handIn) })),
			{
				says: (key) => this.#leftWords(page.handIns.find((handIn) => handIn.handInId === key)),
				seen: (key) => this.#left.add(key),
			},
		);
		const stands = this.#standsCard(thread, page.mayWrite);
		const agreements = agreementsOf(this.#company)?.state.view;
		const promises =
			agreements?.standing.filter((item) => item.needsYou && item.thread.threadId === thread.threadId) ?? [];
		return {
			title: thread.name,
			figure,
			state: {
				...threadStands(thread, now, promises.length),
				...(thread.needsYou > 0 || (thread.waits.length && thread.now === "needs_you")
					? { go: () => this.#talk.toWhatWaits() }
					: {}),
			},
			...(page.mayWrite || this.#host.isOwner() ? this.#pause(thread) : {}),
			started: startedBy(thread),
			...(onlyName(thread) ? { asksGoal: page.mayWrite } : { goal: thread.goal }),
			...(thread.sign ? { sign: thread.sign } : {}),
			...(thread.state !== "ended" && (page.mayWrite || this.#host.isOwner()) ? { manage } : {}),
			...(stands ? { stands } : {}),
			yes,
			...(agreements && promises.length
				? {
						agreements: {
							view: { ...agreements, standing: promises },
							answer: (agreement, answer, says) => this.#host.answerAgreement(agreement, answer, says),
						},
					}
				: {}),
			things: this.#things(made),
			...(this.#letters?.letters.length || this.#lettersFailed
				? {
						letters: {
							letters: this.#letters?.letters ?? [],
							more: this.#letters?.more ?? false,
							...(this.#lettersFailed
								? { problem: t("Its letters could not be read just now. Trying again.") }
								: {}),
							answerAt: (sessionId) => sessionHash(this.#company.profile.profileId, sessionId),
							answer: (letter, yes) => this.#answerLetter(() => this.#host.answerLetter(letter, yes)),
							correct: (letter, sendId, subject, text) =>
								this.#answerLetter(() => this.#host.correctLetter(letter, sendId, subject, text)),
							mine: (name) => isOwnName(this.#company, name),
						},
					}
				: {}),
			...(made.length || this.#letters?.letters.length || this.#lettersFailed
				? {}
				: { nothing: t("Nothing yet. What it finishes shows here.") }),
			...problem,
		};
	}

	#pause({ state, now }: ThreadSummary): { readonly pause?: PressThing } {
		const press = (label: string, to: "paused" | "at_work"): { readonly pause: PressThing } => ({
			pause: {
				label,
				busy: this.#busy.has("pause"),
				press: () => void this.#act("pause", () => this.#room.change({ state: to })),
			},
		});
		if (state === "paused") return press(t("Let it go on"), "at_work");
		return state === "at_work" && now === "working" ? press(t("Put it on pause"), "paused") : {};
	}

	#standsCard(thread: ThreadSummary, mayWrite: boolean): StandsCard | undefined {
		if (!mayWrite) return undefined;
		const act = (label: string, press: () => void): PressThing => ({ label, busy: this.#busy.has("stands"), press });
		if (thread.now === "back" && thread.whyCode === "back_not_starting")
			return {
				title: t("It needs a word from you"),
				says: [whyWords(thread), t("Write to it what it should try, and it goes on.")].filter(Boolean).join(" "),
				acts: [],
			};
		if (thread.now === "back")
			return {
				title: t("It gives its goal back to you"),
				...(whyWords(thread) ? { says: whyWords(thread)! } : {}),
				newGoal: true,
				acts: [
					act(
						t("Let it try again"),
						() => void this.#act("stands", () => this.#room.change({ state: "at_work" })),
					),
				],
			};
		if (thread.now === "stopped" && needsALogin(thread))
			return {
				title: t("It can not work right now"),
				says: whyWords(thread) ?? "",
				acts: [act(t("See your logins"), () => this.#host.openLogins())],
			};
		return undefined;
	}

	#cardsOf(handIns: readonly ThreadHandIn[]): readonly ThreadHandIn[] {
		for (const { handInId, state } of handIns) {
			if (state !== "waiting") continue;
			if (!this.#busy.has(handInId)) this.#answered.delete(handInId);
			this.#left.delete(handInId);
			if (!this.#order.includes(handInId)) this.#order.push(handInId);
		}
		return handIns
			.filter(
				({ handInId, state }) => state === "waiting" || this.#answered.has(handInId) || this.#left.has(handInId),
			)
			.sort((a, b) => this.#order.indexOf(a.handInId) - this.#order.indexOf(b.handInId));
	}

	#previewOf(handIn: ThreadHandIn): ThreadPreview | undefined {
		return (
			this.#previews.get(previewKey(handIn)) ??
			[...this.#previews.values()].find((preview) => preview.handInId === handIn.handInId)
		);
	}

	#liveSide(surface: SurfaceSummary, key: string): CardSide {
		return {
			key: `now:${key}`,
			caption: t("{title}, as it is right now", { title: surface.title }),
			draw: (view, signal) => {
				const site = this.#host.live(surface, (shown) => view.classList.toggle("is-shown", shown), signal);
				if (site) view.append(site);
			},
		};
	}

	#picture(handIn: ThreadHandIn): CardPicture | undefined {
		const surface = this.#surface(handIn.thing.surfaceId);
		if (!surface || !this.#facts(surface).hasAddress) return undefined;
		const now = this.#host.hasLive(surface)
			? this.#liveSide(
					surface,
					`${handIn.handInId}:${handIn.state === "live" || handIn.state === "undone" ? handIn.changedAt : ""}`,
				)
			: undefined;
		if (this.#answered.has(handIn.handInId) && ["live", "undone", "dropped"].includes(handIn.state))
			return now ? { now } : undefined;
		if (this.#stuck(handIn)) return now ? { now } : undefined;
		const preview = this.#previewOf(handIn);
		if (!preview?.shown)
			return {
				...(now ? { now } : {}),
				instead: preview?.buildsOn
					? ""
					: preview?.building
						? t("Being built, it takes a few minutes.")
						: t("There is no picture of this version. The page could not be built for a look."),
			};
		const sync = () => preview.shown && preview.stage.sync(preview.shown, handIn.thing.title);
		return {
			...(now ? { now } : {}),
			next: {
				key: `next:${preview.key}`,
				caption: t("How it will look"),
				draw: (view, signal) => {
					const fit = h("span", { class: "site-picture-page" }, preview.stage.el);
					view.classList.add("is-door", "is-shown");
					view.append(h("span", { class: "site-picture" }, fit));
					fitPage(view, fit, signal);
					sync();
				},
				update: sync,
			},
		};
	}

	#withdraw({ handInId }: ThreadHandIn, { wish, mayWithdraw }: ThreadWishOnCard): { readonly withdraw?: PressThing } {
		if (!mayWithdraw) return {};
		return {
			withdraw: {
				label: t("Take the wish back"),
				sure: t("Take back what you asked for?"),
				busy: this.#busy.has(handInId),
				press: () => void this.#act(handInId, () => this.#room.withdraw(wish)),
			},
		};
	}

	#wishes(handIn: ThreadHandIn): AskedYes["wishes"] {
		return handIn.wishes
			.filter(({ stands }) => stands === "in" || stands === "answered")
			.map((wish) => ({
				wish: isOwnName(this.#company, wish.by)
					? t("You asked: “{words}”", { words: wish.says })
					: t("{name} asked: “{words}”", { name: wish.by, words: wish.says }),
				...wishAnswer(wish),
				...(wish.met === "met" ? {} : this.#withdraw(handIn, wish)),
			}));
	}

	#notIn(handIn: ThreadHandIn): NonNullable<AskedYes["asked"]> {
		const { entries, sent } = this.#room.state;
		const words = (says: string) => t("Not in this version yet: “{words}”", { words: says });
		const after = handIn.wishes.filter(({ stands }) => stands === "after");
		const newest = askedForChange(handIn, entries, sent);
		return [
			...after.map((wish) => ({ wish: words(wish.says), ...this.#withdraw(handIn, wish) })),
			...(newest && !after.some(({ says }) => says === newest.says) ? [{ wish: words(newest.says) }] : []),
		];
	}

	#unread(handIn: ThreadHandIn): Pick<AskedYes, "hold" | "cannotOpen"> {
		if (Date.now() - this.#began < READ_MS) return { hold: PICTURE_COMES() };
		return {
			cannotOpen: {
				says: t("{title} could not be read, so this can not be answered yet.", { title: handIn.thing.title }),
				again: {
					label: t("Try again"),
					busy: this.#busy.has("things"),
					press: () =>
						void this.#act("things", async () => {
							await surfacesOf(this.#company)?.refreshSurfaces();
							return undefined;
						}),
				},
			},
		};
	}

	#without(
		handIn: ThreadHandIn,
	): { readonly hold?: string; readonly nothing?: string } & Pick<AskedYes, "cannotOpen"> {
		const surface = this.#surface(handIn.thing.surfaceId);
		if (!surface) return this.#unread(handIn);
		if (!handIn.changeId)
			return { hold: t("Its change is not there, so it can be neither shown nor answered. Ask for it again.") };
		if (!this.#facts(surface).hasAddress) return { nothing: t("There is nothing to look at in this one.") };
		const again: PressThing = {
			label: t("Open it again"),
			busy: this.#busy.has(handIn.handInId),
			press: () => this.#openAgain(handIn),
		};
		const stuck = this.#stuck(handIn);
		if (stuck)
			return { cannotOpen: { says: cannotOpenWords(stuck), ...(stuck.kind === "does_not_start" ? {} : { again }) } };
		const preview = this.#previews.get(previewKey(handIn));
		if (preview?.shown) return {};
		if (preview?.buildsOn) return { hold: preview.buildsOn };
		if (!preview || preview.comes) return { hold: PICTURE_COMES() };
		return { cannotOpen: { says: t("There is no picture of this version, so there is no yes to it yet."), again } };
	}

	#yes(handIn: ThreadHandIn): AskedYes {
		const facts = this.#facts(this.#surface(handIn.thing.surfaceId));
		const { goesLiveByYes, hasAddress } = facts;
		const key = handIn.handInId;
		const problem = this.#problems.get(key);
		const pieces = piecesOf(handIn);
		const several = pieces.length > 1;
		const answered = handIn.state !== "waiting";
		const picture = this.#picture(handIn);
		const goes = facts.yesPutsLive ? this.#goes.get(handIn.thing.surfaceId)?.view : undefined;
		const others = goes ? [othersWords(goes.goes), besideWords(goes)].filter(Boolean).join(" ") : "";
		const along = goesLiveByYes ? [] : (this.#previewOf(handIn)?.along ?? []);
		const { entries } = this.#room.state;
		const asked = this.#notIn(handIn);
		const after = asked.length ? undefined : madeAfter(handIn, entries);
		const wishes = this.#wishes(handIn) ?? [];
		const behind = handIn.wishes.filter(({ stands }) => stands === "behind").length;
		const stillOpen = stillOpenAfter(handIn, entries);
		const clock = (at: string) => clockWords(at, Date.now());
		return {
			key,
			thing: handIn.thing.title,
			asks: goesLiveByYes
				? t("May this go live?")
				: hasAddress
					? t("May this be approved?")
					: t("May this be used?"),
			yes: goesLiveByYes ? t("Yes, put it live") : hasAddress ? t("Yes, approve it") : t("Yes, use it"),
			...(hasAddress ? { reach: [others, reachWords(facts)].filter(Boolean).join(" ") } : {}),
			may: handIn.mayDecide,
			...(several
				? {
						covers:
							pieces.length === 2
								? t("One yes covers both.")
								: t("One yes covers all {count}.", { count: pieces.length }),
					}
				: {}),
			changes: pieces.map((piece) => ({
				title: piece.title,
				says: piece.title === handIn.title ? handIn.summary || null : null,
				...(several
					? {
							seen:
								handIn.untried && piece.title === handIn.title
									? untriedWords(handIn.untried).result
									: triedWords(piece),
						}
					: {}),
				...(several && piece.headSha ? { returns: piece.headSha } : {}),
			})),
			...(several && !handIn.untried ? {} : { tried: this.#tried(handIn) }),
			...(handIn.previewWithout?.length || handIn.previewWithoutDatabase
				? {
						previewWithout: [
							handIn.previewWithout?.length
								? t("The preview runs without {keys}: not released for agents.", {
										keys: listed(handIn.previewWithout),
									})
								: "",
							handIn.previewWithoutDatabase
								? t("The preview runs without the database {name}: nobody has allowed it for agents yet.", {
										name: handIn.previewWithoutDatabase,
									})
								: "",
						]
							.filter(Boolean)
							.join(" "),
					}
				: {}),
			...(handIn.liveGets ? { keys: keysWords(handIn.liveGets, (name) => isOwnName(this.#company, name)) } : {}),
			...(picture ? { picture } : {}),
			busy: this.#busy.has(key) || Date.now() - this.#answeredAt < BETWEEN_ANSWERS_MS,
			...(problem ? { problem } : {}),
			...(behind && !answered
				? {
						behind:
							behind === 1
								? t("Nobody has looked at 1 more wish yet.")
								: t("Nobody has looked at {count} more wishes yet.", { count: behind }),
					}
				: {}),
			...(stillOpen.length
				? { stillOpen: stillOpen.map((words) => t("Still open, for a later version: “{words}”", { words })) }
				: {}),
			...(asked.length && !answered
				? {
						asked,
						old: goesLiveByYes ? t("Put the old one live anyway") : t("Use the old one anyway"),
					}
				: {}),
			...(wishes.length && !answered
				? { since: t("New version {time}", { time: clock(handIn.changedAt) }), wishes }
				: after && !answered
					? {
							since: t("New version {time}, after you asked: “{words}”", {
								time: clock(handIn.changedAt),
								words: after.says,
							}),
						}
					: {}),
			...(along.length && !answered ? { along: alongWords(along) } : {}),
			...(answered ? {} : this.#without(handIn)),
			...(facts.yesPutsLive && !goes && !answered ? { hold: t("Looking at what else goes live with it.") } : {}),
			...(answered ? { receipt: { ...this.#receipt(handIn), answered: this.#answeredWords(handIn) } } : {}),
			say: (yes, no) => void this.#answer(handIn, yes, no),
			...(this.#room.state.page?.mayWrite
				? { askForChange: (says: string) => this.#act(key, () => this.#room.wish(handIn, says)) }
				: {}),
		};
	}

	async #answer(handIn: ThreadHandIn, yes: boolean, no: SaidNo | undefined): Promise<void> {
		if (Date.now() - this.#answeredAt < BETWEEN_ANSWERS_MS) return;
		const preview = this.#previews.get(previewKey(handIn));
		this.#answeredAt = Date.now();
		clearTimeout(this.#restTimer);
		this.#restTimer = setTimeout(() => this.#changed(), BETWEEN_ANSWERS_MS);
		const back = piecesOf(handIn).flatMap((piece) =>
			!yes && piece.headSha && no?.mayReturn.includes(piece.headSha) ? [piece.title] : [],
		);
		this.#answered.set(handIn.handInId, { yes, at: new Date().toISOString(), back: listed(back) });
		const { surfaceId } = handIn.thing;
		const { yesPutsLive } = this.#facts(this.#surface(surfaceId));
		const along = yesPutsLive ? this.#goes.get(surfaceId)?.view : undefined;
		const done = await this.#act(handIn.handInId, () =>
			this.#room.decide(handIn, yes, preview?.looked, no, along && headsOf(along)),
		);
		this.#goes.delete(surfaceId);
		if (done) return;
		this.#answered.delete(handIn.handInId);
		preview?.again();
		this.#changed();
	}

	#leftWords(handIn: ThreadHandIn | undefined): string {
		const answered = handIn?.answered;
		if (!answered?.at) return t("It no longer waits.");
		const time = clockWords(answered.at, Date.now());
		const { me, member } = companyNames(this.#company);
		if (!answered.byUserId)
			return answered.yes
				? t("Somebody has answered meanwhile: yes, {time}.", { time })
				: t("Somebody has answered meanwhile: no, {time}.", { time });
		const name = answered.byUserId === me ? youWhoDid() : member(answered.byUserId);
		return answered.yes
			? t("{name} answered meanwhile: yes, {time}.", { name, time })
			: t("{name} answered meanwhile: no, {time}.", { name, time });
	}

	#answeredWords(handIn: ThreadHandIn): string {
		const answer = this.#answered.get(handIn.handInId);
		if (!answer) return this.#leftWords(handIn);
		const time = clockWords(answer.at, Date.now());
		if (answer.yes) return t("You said yes {time}.", { time });
		const told = t("You said no {time}. It has been told.", { time });
		return answer.back ? `${told} ${t("This may come back: {titles}.", { titles: answer.back })}` : told;
	}

	#receipt(handIn: ThreadHandIn): Omit<Receipt, "answered"> {
		const surface = this.#surface(handIn.thing.surfaceId);
		const facts = this.#facts(surface);
		const time = clockWords(handIn.changedAt, Date.now());
		const back = this.#takeBack(handIn, this.#busy.has(handIn.handInId), handIn.handInId);
		const acts = back.act ? [back.act] : [];
		const note = back.asked ? { note: back.asked } : {};
		const goes =
			facts.seen === false
				? t("Approved. It goes live now, for you in the company only.")
				: t("Approved. It goes live now.");
		switch (handIn.state) {
			case "landing":
				return { says: facts.goesLiveByYes ? goes : t("Approved. It is on its way in."), good: true, acts };
			case "landed":
				if (surface?.publishStatus === "failed")
					return {
						says: t("Approved, but it could not be put live"),
						good: false,
						acts: [...this.#putLive(surface), ...acts],
						...note,
					};
				if ((facts.goesLiveByYes && !facts.yesPutsLive) || surface?.publishStatus === "publishing")
					return { says: goes, good: true, acts, ...note };
				if (!facts.hasAddress)
					return { says: t("Approved, and in use {time}", { time }), good: true, acts, ...note };
				return {
					says: t("Approved, not live yet"),
					good: true,
					acts: [...this.#putLive(surface), ...acts],
					...this.#withOthers(handIn, note),
				};
			case "live":
				return {
					says: takeBackState(handIn.takeBack)
						? takeBackState(handIn.takeBack)!
						: !facts.hasAddress
							? t("In use since {time}", { time })
							: facts.ownHost
								? t("Sent to the company's own host {time}", { time })
								: facts.seen === false
									? t("Live since {time}, for you in the company only", { time })
									: t("Live since {time}", { time }),
					good: !takeBackState(handIn.takeBack),
					acts: takeBackState(handIn.takeBack) ? acts : [...this.#openToEverybody(surface, facts), ...acts],
					...note,
				};
			case "undone":
				return { says: t("Gone since {time}", { time }), good: false, acts: [] };
			case "dropped":
				return { says: t("Not used"), good: false, acts: [] };
			case "sent_back":
				return { says: noLongerFitted(this.#room.state.page?.thread), good: false, acts: [] };
			default:
				return { says: resultState(handIn, facts, this.#room.state.page?.thread), good: false, acts: [] };
		}
	}

	#result(handIn: ThreadHandIn): ResultCard {
		const { says, good, note, acts } = this.#receipt(handIn);
		return {
			thing: handIn.thing.title,
			title: listed(piecesOf(handIn).map((piece) => piece.title)),
			says,
			good,
			href: thingHash(this.#company.profile.profileId, handIn.thing.slug),
			...(note ? { note } : {}),
			...(acts.length ? { acts } : {}),
		};
	}

	#tried(handIn: ThreadHandIn): NonNullable<AskedYes["tried"]> {
		if (handIn.untried) {
			const { result, saw } = untriedWords(handIn.untried);
			return { result, saw: [handIn.says, ...saw].filter(Boolean) };
		}
		if (!handIn.tried) return { result: t("Nobody has tried it"), saw: [handIn.says].filter(Boolean) };
		return {
			result: handIn.tried.worked
				? t("Another agent tried it as a newcomer would, and it works")
				: t("Another agent tried it as a newcomer would, and it does not work yet"),
			saw: [handIn.says, handIn.tried.saw].filter(Boolean),
		};
	}

	async #act(key: string, act: () => Promise<string | undefined>): Promise<boolean> {
		if (this.#busy.has(key)) return false;
		this.#busy.add(key);
		this.#problems.delete(key);
		this.#changed();
		const problem = await answered(act());
		this.#busy.delete(key);
		if (problem) this.#problems.set(key, problem);
		this.#changed();
		return !problem;
	}

	#withOthers({ thing, changeId }: ThreadHandIn, { note }: { readonly note?: string }): { readonly note?: string } {
		const view = this.#goes.get(thing.surfaceId)?.view;
		const others = view ? [othersWords(view.goes.filter((one) => one.changeId !== changeId)), besideWords(view)] : [];
		const says = [note, ...others].filter(Boolean).join(" ");
		return says ? { note: says } : {};
	}

	#openToEverybody(surface: SurfaceSummary | undefined, { seen, ownHost }: ThingFacts): PressThing[] {
		const site = companySessionsOf(this.#company)?.state.view?.made.find((item) => item.id === surface?.id)?.site;
		if (seen !== false || ownHost || !surface || !site || !this.#host.mayOpen()) return [];
		return [
			{
				label: t("Make it public for everybody"),
				sure: t("Open it to everybody on the internet?"),
				busy: this.#busy.has(surface.id),
				press: () =>
					void this.#act(surface.id, () =>
						this.#host.openToEverybody(site.id).then(
							() => undefined,
							(error) => addressRefusal(error, phrase("It is not public yet. Try again.")),
						),
					),
			},
		];
	}

	#putLive(surface: SurfaceSummary | undefined): PressThing[] {
		if (!surface || !this.#host.canWrite() || !(surface.unpublishedChangeCount > 0)) return [];
		const facts = this.#facts(surface);
		if (!facts.hasAddress || (facts.goesLiveByYes && !facts.yesPutsLive && surface.publishStatus !== "failed"))
			return [];
		if (facts.yesPutsLive) {
			const goes = this.#goes.get(surface.id)?.view;
			const count = goes?.goes.filter(({ takenBack }) => !takenBack).length ?? 0;
			if (!goes || !count) return [];
			return [
				{
					label: count > 1 ? t("Put {count} changes live", { count }) : t("Put it live"),
					busy:
						this.#busy.has(surface.id) ||
						surface.publishStatus === "publishing" ||
						goes.goes.some(({ landed }) => !landed),
					press: () =>
						void this.#act(surface.id, () => this.#room.putLive(surface.id, headsOf(goes))).then(() => {
							this.#goes.delete(surface.id);
							this.#changed();
						}),
				},
			];
		}
		return [
			{
				label: facts.ownHost
					? t("Look it through and send it")
					: surface.unpublishedChangeCount > 1
						? t("Put {count} changes live", { count: surface.unpublishedChangeCount })
						: t("Put it live"),
				busy: this.#busy.has(surface.id) || surface.publishStatus === "publishing",
				press: () => {
					if (facts.ownHost) location.hash = surfaceHash(this.#company.profile.profileId, surface.slug);
					else void this.#act(surface.id, () => this.#room.putLive(surface.id));
				},
			},
		];
	}

	#whoSaid({ yes, ...said }: NonNullable<ThreadHandIn["answered"]>): string {
		return decidedAndTakenBack({ how: yes ? "yes" : "no", ...said }, companyNames(this.#company), Date.now());
	}

	#things(made: readonly ThreadHandIn[]): MadeThing[] {
		const by = new Map<string, ThreadHandIn[]>();
		for (const handIn of [...made].sort((a, b) => b.changedAt.localeCompare(a.changedAt)))
			by.set(handIn.thing.surfaceId, [...(by.get(handIn.thing.surfaceId) ?? []), handIn]);
		return [...by].map(([surfaceId, handIns]) => {
			const surface = this.#surface(surfaceId);
			const facts = this.#facts(surface);
			const { slug, title } = handIns[0]!.thing;
			const view = this.#view(surface, handIns);
			const problem = this.#problems.get(surfaceId);
			const busy = this.#busy.has(surfaceId);
			const [act] = handIns.some((item) => item.state === "landed") ? this.#putLive(surface) : [];
			return {
				id: surfaceId,
				title,
				href: thingHash(this.#company.profile.profileId, slug),
				view,
				changes: handIns.map((handIn) => {
					const back = this.#takeBack(handIn, busy, surfaceId);
					const waits = handIn.state === "waiting";
					return {
						id: handIn.handInId,
						title: handIn.title,
						says:
							[
								waits || (view.words && view.of === handIn.handInId) ? "" : handIn.summary,
								togetherWith(piecesOf(handIn)) ?? "",
								handIn.state === "sent_back" && handIn.cannotOpen?.saw ? sawWords(handIn.cannotOpen.saw) : "",
							]
								.filter(Boolean)
								.join(" ") || null,
						state:
							handIn.state !== "landed" || !facts.hasAddress
								? resultState(handIn, facts, this.#room.state.page?.thread)
								: surface?.publishStatus === "failed"
									? t("Approved, but it could not be put live")
									: surface?.publishStatus === "publishing" || (facts.goesLiveByYes && !facts.yesPutsLive)
										? t("Goes live now")
										: resultState(handIn, facts, this.#room.state.page?.thread),
						...(back.asked || (handIn.answered && !waits)
							? {
									note: [back.asked, handIn.answered ? this.#whoSaid(handIn.answered) : ""]
										.filter(Boolean)
										.join(" "),
								}
							: {}),
						...(waits
							? {
									act: {
										label: handIn.mayDecide ? t("See it and answer") : t("See it"),
										primary: handIn.mayDecide,
										busy: false,
										press: () => this.#talk.toWhatWaits(handIn.handInId),
									},
								}
							: back.act
								? { act: back.act }
								: {}),
					};
				}),
				...(act ? { act } : {}),
				...(problem ? { problem } : {}),
			};
		});
	}

	#takeBack(handIn: ThreadHandIn, busy: boolean, key: string): { readonly act?: PressThing; readonly asked?: string } {
		if (handIn.state !== "live" && handIn.state !== "landed") return {};
		const alone = this.#surface(handIn.thing.surfaceId)?.sourceKind === "code_repo";
		if (handIn.state === "landed" && alone && handIn.changeId && this.#host.canWrite())
			return {
				act: {
					label: t("Take it back"),
					sure: t("Take it back for everybody?"),
					busy,
					press: () => void this.#act(key, () => this.#room.takeChangeBack(handIn)),
				},
			};
		const now =
			handIn.state === "live" && this.#host.canWrite()
				? takesBackNow(handIn.takeBack, handIn.takesBack, this.#room.state.page?.thread.state !== "ended")
				: { alone: false };
		const noted = now.note ? { asked: now.note } : {};
		if (now.press)
			return {
				...noted,
				act: { ...now.press, busy, press: () => void this.#act(key, () => this.#room.takeChangeBack(handIn)) },
			};
		if (now.alone) return noted;
		const { entries, sent, page } = this.#room.state;
		const at = askedBackAt(handIn, entries, sent);
		if (at) return { asked: t("Asked to take this back {time}.", { time: clockWords(at, Date.now()) }) };
		if (!page?.mayWrite) return noted;
		return {
			...noted,
			act: {
				label: t("Take it back"),
				sure: t("Ask the agent to take it back?"),
				busy,
				press: () => this.#room.write(backWords(handIn.title), { handInId: handIn.handInId }),
			},
		};
	}

	#view(surface: SurfaceSummary | undefined, handIns: readonly ThreadHandIn[]): MadeView & { readonly of: string } {
		const newest = handIns[0]!;
		const settled = handIns.find((item) => item.state === "live" || item.state === "undone");
		if (surface && this.#facts(surface).hasAddress && this.#host.hasLive(surface)) {
			const side = this.#liveSide(surface, `thing:${settled?.handInId ?? ""}:${settled?.changedAt ?? ""}`);
			return { of: "", ...side, words: { title: newest.title, says: newest.summary || null } };
		}
		return {
			of: newest.handInId,
			key: `words:${newest.handInId}:${newest.title}:${newest.summary}`,
			words: { title: newest.title, says: newest.summary || null },
		};
	}
}
