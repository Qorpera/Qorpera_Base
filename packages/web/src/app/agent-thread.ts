import type { SurfaceSummary, ThreadHandIn, ThreadSummary } from "@qorpera/contracts";
import { h } from "../ui/dom.ts";
import { t } from "../ui/preferences.ts";
import type { CompanyController } from "./company.ts";
import { companySessionsOf } from "./company-sessions.ts";
import { clockWords } from "./company-words.ts";
import { surfaceHash, thingHash } from "./router.ts";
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
	SaidNo,
	StandsCard,
	ThreadSource,
} from "./thread.ts";
import { previewKey, ThreadPreview } from "./thread-preview.ts";
import {
	askedBackAt,
	askedForChangeAt,
	backWords,
	listed,
	onlyName,
	piecesOf,
	resultState,
	startedBy,
	type ThingFacts,
	threadStands,
	togetherWith,
	triedWords,
} from "./thread-words.ts";
import type { ThreadRoom, Threads } from "./threads.ts";
import { fitPage } from "./views/fit-page.ts";
import { openQuestion, ThreadTalk } from "./views/thread-talk.ts";

const LOOK_BACK_PAGES = 20;
const BETWEEN_ANSWERS_MS = 1_000;
const HIDDEN: ReadonlySet<string> = new Set(["unchanged", "dropped"]);

export interface AgentThreadHost {
	live(surface: SurfaceSummary, shown: (shown: boolean) => void, signal: AbortSignal): HTMLElement | undefined;
	hasLive(surface: SurfaceSummary): boolean;
	isOwner(): boolean;
	canWrite(): boolean;
	openLogins(): void;
	gone(): void;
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
	readonly #stop: () => void;
	#answeredAt = Number.NEGATIVE_INFINITY;
	#restTimer: ReturnType<typeof setTimeout> | undefined;
	#lookedBackFor = "";
	#disposed = false;

	constructor(company: CompanyController, threads: Threads, threadId: string, host: AgentThreadHost) {
		this.#company = company;
		this.#threads = threads;
		this.#room = threads.room(threadId);
		this.#host = host;
		this.#talk = new ThreadTalk(this.#room, (surfaceId) => this.#facts(this.#surface(surfaceId)));
		this.talk = this.#talk.el;
		this.cards = this.#talk.cards;
		this.#stop = this.#room.store.subscribe(() => this.#changed());
		this.#room.setActive(true);
		window.addEventListener("online", this.#backOnline);
		queueMicrotask(() => this.#changed());
	}

	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		clearTimeout(this.#restTimer);
		this.#stop();
		window.removeEventListener("online", this.#backOnline);
		this.#room.setActive(false);
		for (const preview of this.#previews.values()) preview.dispose();
		this.#listeners.clear();
	}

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
	}

	async #findQuestion(): Promise<void> {
		const { page, entries, sent } = this.#room.state;
		if (!page || this.#lookedBackFor === page.thread.changedAt || openQuestion(entries, sent)) return;
		const yes = page.handIns.filter((item) => item.state === "waiting" && item.mayDecide).length;
		if (page.thread.needsYou <= yes || sent.length) return;
		this.#lookedBackFor = page.thread.changedAt;
		for (let pages = 0; pages < LOOK_BACK_PAGES && !this.#disposed; pages++) {
			const room = this.#room.state;
			if (room.before === null || room.earlier === "failed" || openQuestion(room.entries, room.sent)) return;
			await this.#room.readEarlier();
		}
	}

	#surface(surfaceId: string): SurfaceSummary | undefined {
		return surfacesOf(this.#company)?.state.surfaces.find((item) => item.id === surfaceId);
	}

	#facts(surface: SurfaceSummary | undefined): ThingFacts {
		const hasAddress = surface?.archetype === "live_build";
		const ownHost = hasAddress && (surface?.publishTarget ?? "qorpera_edge") !== "qorpera_edge";
		const made = companySessionsOf(this.#company)?.state.view?.made.find((item) => item.id === surface?.id);
		return {
			hasAddress,
			ownHost,
			goesLiveByYes: hasAddress && !ownHost && surface?.autoPublish === true,
			seen: made && made.state === "live",
		};
	}

	#drawPreviews(): void {
		const pictured = (this.#room.state.page?.handIns ?? []).filter(
			(item) =>
				item.state === "waiting" &&
				item.changeId !== null &&
				this.#facts(this.#surface(item.thing.surfaceId)).hasAddress,
		);
		const wanted = new Set(pictured.map(previewKey));
		for (const [key, preview] of this.#previews)
			if (!wanted.has(key) && !this.#answered.has(preview.handInId)) {
				preview.dispose();
				this.#previews.delete(key);
			}
		for (const handIn of pictured)
			if (!this.#previews.has(previewKey(handIn)))
				this.#previews.set(
					previewKey(handIn),
					new ThreadPreview(this.#threads.surfaces, handIn, () => this.#changed()),
				);
	}

	thread(): OpenThread {
		const { page, failed } = this.#room.state;
		const now = Date.now();
		const figure = { id: this.#room.threadId, staffAgentId: null };
		const problem = failed ? { problem: t("This agent could not be read just now. Trying again.") } : {};
		if (!page) return { title: t("Agent"), figure, yes: [], things: [], ...problem };
		const { thread } = page;
		const made = page.handIns.filter((item) => !HIDDEN.has(item.state));
		const manage: ManageThread = {
			everything: page.mayWrite,
			carries: thread.carries,
			state: thread.state,
			change: (change) => this.#room.change(change),
		};
		const yes = this.#cardsOf(page.handIns).map((handIn) => this.#yes(handIn));
		const stands = this.#standsCard(thread, page.mayWrite);
		return {
			title: thread.name,
			figure,
			state: {
				...threadStands(thread, now),
				...(thread.waits.length && thread.now !== "working" && thread.now !== "stopping"
					? { go: () => this.#talk.toWhatWaits() }
					: {}),
			},
			started: startedBy(thread),
			...(onlyName(thread) ? { asksGoal: page.mayWrite } : { goal: thread.goal }),
			...(thread.sign ? { sign: thread.sign } : {}),
			...(thread.state !== "ended" && (page.mayWrite || this.#host.isOwner()) ? { manage } : {}),
			...(stands ? { stands } : {}),
			yes,
			things: this.#things(made),
			...(made.length ? {} : { nothing: t("Nothing yet. What it finishes shows here.") }),
			...problem,
		};
	}

	#standsCard(thread: ThreadSummary, mayWrite: boolean): StandsCard | undefined {
		if (!mayWrite) return undefined;
		const act = (label: string, press: () => void): PressThing => ({ label, busy: this.#busy.has("stands"), press });
		if (thread.now === "back")
			return {
				title: t("It gives its goal back to you"),
				...(thread.nowWhy ? { says: thread.nowWhy } : {}),
				newGoal: true,
				acts: [
					act(
						t("Let it try again"),
						() => void this.#act("stands", () => this.#room.change({ state: "at_work" })),
					),
				],
			};
		if (thread.now === "stopped" && /\blogin\b|\bplan\b/i.test(thread.nowWhy ?? ""))
			return {
				title: t("It can not work right now"),
				says: thread.nowWhy!,
				acts: [act(t("See your logins"), () => this.#host.openLogins())],
			};
		return undefined;
	}

	#cardsOf(handIns: readonly ThreadHandIn[]): readonly ThreadHandIn[] {
		for (const { handInId, state } of handIns) {
			if (state !== "waiting") continue;
			if (!this.#busy.has(handInId)) this.#answered.delete(handInId);
			if (!this.#order.includes(handInId)) this.#order.push(handInId);
		}
		return handIns
			.filter((item) => item.state === "waiting" || this.#answered.has(item.handInId))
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
		const preview = this.#previewOf(handIn);
		if (!preview?.shown)
			return {
				...(now ? { now } : {}),
				instead: preview?.building
					? t("The page itself is being built, and shows here when it is ready.")
					: t("The page itself could not be built."),
			};
		const sync = () => preview.shown && preview.stage.sync(preview.shown, handIn.thing.title);
		return {
			...(now ? { now } : {}),
			next: {
				key: `next:${preview.key}`,
				caption: t("How it will look"),
				...(preview.others
					? {
							note: t("How it will look, together with {count} other changes that wait", {
								count: preview.others,
							}),
						}
					: {}),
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

	#yes(handIn: ThreadHandIn): AskedYes {
		const { goesLiveByYes, seen } = this.#facts(this.#surface(handIn.thing.surfaceId));
		const closed = goesLiveByYes && seen === false;
		const key = handIn.handInId;
		const problem = this.#problems.get(key);
		const pieces = piecesOf(handIn);
		const several = pieces.length > 1;
		const answered = handIn.state !== "waiting";
		const picture = this.#picture(handIn);
		const asked = askedForChangeAt(handIn, this.#room.state.entries, this.#room.state.sent);
		return {
			key,
			thing: handIn.thing.title,
			asks: closed ? t("May this go on the page?") : goesLiveByYes ? t("May this go live?") : t("May this be used?"),
			yes: closed ? t("Yes, put it on the page") : goesLiveByYes ? t("Yes, put it live") : t("Yes, use it"),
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
				...(several ? { seen: triedWords(piece) } : {}),
				...(several && piece.headSha ? { returns: piece.headSha } : {}),
			})),
			...(several ? {} : { tried: this.#tried(handIn) }),
			...(picture ? { picture } : {}),
			busy: this.#busy.has(key) || Date.now() - this.#answeredAt < BETWEEN_ANSWERS_MS,
			...(problem ? { problem } : {}),
			...(asked && !answered
				? {
						asked: t("You asked for a change {time}. The yes is still open.", {
							time: clockWords(asked, Date.now()),
						}),
					}
				: {}),
			...(answered ? { receipt: { ...this.#receipt(handIn), answered: this.#answeredWords(handIn) } } : {}),
			say: (yes, no) => void this.#answer(handIn, yes, no),
			...(this.#room.state.page?.mayWrite
				? { askForChange: (says: string) => this.#room.write(says, { handInId: handIn.handInId }) }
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
		const done = await this.#act(handIn.handInId, () => this.#room.decide(handIn, yes, preview?.shownHead, no));
		if (done) return;
		this.#answered.delete(handIn.handInId);
		preview?.again();
		this.#changed();
	}

	#answeredWords({ handInId }: ThreadHandIn): string {
		const answer = this.#answered.get(handInId);
		if (!answer) return "";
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
		switch (handIn.state) {
			case "landing":
				return {
					says: facts.goesLiveByYes ? t("Approved. It goes live now.") : t("Approved. It is on its way in."),
					good: true,
					acts,
				};
			case "landed":
				if (facts.goesLiveByYes) return { says: t("Approved. It goes live now."), good: true, acts, ...note };
				if (!facts.hasAddress)
					return { says: t("Approved, and in use {time}", { time }), good: true, acts, ...note };
				return {
					says: t("Approved, not live yet"),
					good: true,
					acts: [...this.#putLive(surface), ...acts],
					...note,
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
									? t("On the page since {time}, but the page is not public", { time })
									: t("Live since {time}", { time }),
					good: !takeBackState(handIn.takeBack),
					acts,
					...note,
				};
			case "undone":
				return { says: t("Taken back {time}", { time }), good: false, acts: [] };
			case "dropped":
				return { says: t("Not used"), good: false, acts: [] };
			case "sent_back":
				return { says: t("It no longer fitted. The agent is mending it."), good: false, acts: [] };
			default:
				return { says: resultState(handIn, facts), good: false, acts: [] };
		}
	}

	#tried(handIn: ThreadHandIn): NonNullable<AskedYes["tried"]> {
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
		const problem = await act();
		this.#busy.delete(key);
		if (problem) this.#problems.set(key, problem);
		this.#changed();
		return !problem;
	}

	#putLive(surface: SurfaceSummary | undefined): PressThing[] {
		if (!surface || !this.#host.canWrite() || !(surface.unpublishedChangeCount > 0)) return [];
		const facts = this.#facts(surface);
		if (!facts.hasAddress || facts.goesLiveByYes) return [];
		return [
			{
				label: facts.ownHost ? t("Look it through and send it") : t("Put it live"),
				busy: this.#busy.has(surface.id) || surface.publishStatus === "publishing",
				press: () => {
					if (facts.ownHost) location.hash = surfaceHash(this.#company.profile.profileId, surface.slug);
					else void this.#act(surface.id, () => this.#room.putLive(surface.id));
				},
			},
		];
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
							]
								.filter(Boolean)
								.join(" ") || null,
						state: resultState(handIn, facts),
						...(back.asked ? { note: back.asked } : {}),
						...(waits
							? {
									act: {
										label: t("See it and answer"),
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
