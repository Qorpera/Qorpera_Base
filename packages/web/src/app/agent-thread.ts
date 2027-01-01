import type { SurfaceSummary, ThreadHandIn } from "@qorpera/contracts";
import { h } from "../ui/dom.ts";
import { t } from "../ui/preferences.ts";
import type { CompanyController } from "./company.ts";
import { companySessionsOf } from "./company-sessions.ts";
import { surfaceHash, thingHash } from "./router.ts";
import { surfacesOf } from "./surfaces-store.ts";
import type { AskedYes, MadeThing, MadeView, ManageThread, OpenThread, PressThing, ThreadSource } from "./thread.ts";
import { previewKey, ThreadPreview } from "./thread-preview.ts";
import { piecesOf, resultState, startedBy, type ThingFacts, threadStands, togetherWith } from "./thread-words.ts";
import type { ThreadRoom, Threads } from "./threads.ts";
import { fitPage } from "./views/fit-page.ts";
import { openQuestion, ThreadTalk } from "./views/thread-talk.ts";

const LOOK_BACK_PAGES = 20;
const HIDDEN: ReadonlySet<string> = new Set(["unchanged", "dropped"]);

export interface AgentThreadHost {
	live(surface: SurfaceSummary, shown: (shown: boolean) => void, signal: AbortSignal): HTMLElement | undefined;
	isOwner(): boolean;
	canWrite(): boolean;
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
	readonly #stop: () => void;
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
		queueMicrotask(() => this.#changed());
	}

	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#stop();
		this.#room.setActive(false);
		for (const preview of this.#previews.values()) preview.dispose();
		this.#listeners.clear();
	}

	#changed(): void {
		if (this.#disposed) return;
		if (this.#room.state.gone) {
			this.#host.gone();
			return;
		}
		this.#drawPreviews();
		for (const listener of this.#listeners) listener();
		this.#talk.update();
		void this.#readWhatWaits();
	}

	#missesPart(): boolean {
		const { page, entries, sent } = this.#room.state;
		if (!page) return false;
		const waiting = page.handIns.filter((item) => item.state === "waiting");
		if (waiting.some((item) => !this.#readBackTo(item))) return true;
		const yes = waiting.filter((item) => item.mayDecide).length;
		return page.thread.needsYou > yes && !sent.length && !openQuestion(entries, sent);
	}

	async #readWhatWaits(): Promise<void> {
		const { page } = this.#room.state;
		if (!page || this.#lookedBackFor === page.thread.changedAt || !this.#missesPart()) return;
		this.#lookedBackFor = page.thread.changedAt;
		for (let pages = 0; pages < LOOK_BACK_PAGES && !this.#disposed; pages++) {
			const room = this.#room.state;
			if (room.before === null || room.earlier === "failed" || !this.#missesPart()) return;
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
		const waiting = (this.#room.state.page?.handIns ?? []).filter(
			(item) =>
				item.state === "waiting" &&
				item.changeId !== null &&
				this.#facts(this.#surface(item.thing.surfaceId)).hasAddress,
		);
		const wanted = new Set(waiting.map(previewKey));
		for (const [key, preview] of this.#previews)
			if (!wanted.has(key)) {
				preview.dispose();
				this.#previews.delete(key);
			}
		for (const handIn of waiting)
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
		const problem = failed ? { problem: t("This thread could not be read just now. Trying again.") } : {};
		if (!page) return { title: t("Thread"), figure, yes: [], things: [], ...problem };
		const { thread } = page;
		const made = page.handIns.filter((item) => !HIDDEN.has(item.state));
		const manage: ManageThread = {
			everything: page.mayWrite,
			carries: thread.carries,
			state: thread.state,
			change: (change) => this.#room.change(change),
		};
		return {
			title: thread.name,
			figure,
			state: threadStands(thread, now),
			started: startedBy(thread),
			goal: thread.goal,
			...(thread.sign ? { sign: thread.sign } : {}),
			...(thread.state !== "ended" && (page.mayWrite || this.#host.isOwner()) ? { manage } : {}),
			yes: page.handIns.filter((item) => item.state === "waiting").map((handIn) => this.#yes(handIn)),
			things: this.#things(made),
			...(made.length ? {} : { nothing: t("Nothing yet. What it finishes shows here.") }),
			...problem,
		};
	}

	#yes(handIn: ThreadHandIn): AskedYes {
		const { goesLiveByYes, seen } = this.#facts(this.#surface(handIn.thing.surfaceId));
		const closed = goesLiveByYes && seen === false;
		const key = previewKey(handIn);
		const problem = this.#problems.get(key);
		const pieces = piecesOf(handIn, this.#room.state.entries);
		const whole = this.#readBackTo(handIn);
		const several = pieces.length > 1 || !whole;
		return {
			key,
			thing: handIn.thing.title,
			asks: closed ? t("May this be published?") : goesLiveByYes ? t("May this go live?") : t("May this be used?"),
			yes: closed ? t("Yes, publish it") : goesLiveByYes ? t("Yes, put it live") : t("Yes, use it"),
			may: handIn.mayDecide,
			...(several
				? {
						covers: whole
							? t("One yes covers these {count}.", { count: pieces.length })
							: t("One yes covers these {count}, and what came before them, which could not be read.", {
									count: pieces.length,
								}),
						discards: t("Discard all of it for good?"),
					}
				: {}),
			changes: pieces.map((piece) => ({
				title: piece.title,
				says: piece.title === handIn.title ? handIn.summary || null : null,
				...(several
					? {
							seen:
								piece.saw === undefined
									? t("Nobody has tried this one by itself.")
									: piece.saw
										? t("A stranger tried it: {saw}", { saw: piece.saw })
										: t("A stranger tried it, and it works"),
						}
					: {}),
			})),
			...(several ? {} : { tried: this.#tried(handIn) }),
			busy: this.#busy.has(key),
			...(problem ? { problem } : {}),
			say: (yes) =>
				void this.#act(key, async () => {
					const preview = this.#previews.get(key);
					const problem = await this.#room.decide(handIn, yes, preview?.shownHead);
					if (problem) preview?.again();
					return problem;
				}),
			...(this.#room.state.page?.mayWrite
				? { askForChange: () => this.#talk.askAbout({ handInId: handIn.handInId, title: handIn.title }) }
				: {}),
		};
	}

	#tried(handIn: ThreadHandIn): NonNullable<AskedYes["tried"]> {
		if (!handIn.tried) return { result: t("Nobody has tried it"), saw: [handIn.says].filter(Boolean) };
		return {
			result: handIn.tried.worked
				? t("A stranger tried it, and it works")
				: t("A stranger tried it, and it does not work yet"),
			saw: [handIn.says, handIn.tried.saw].filter(Boolean),
		};
	}

	#readBackTo(handIn: ThreadHandIn): boolean {
		const { before, entries } = this.#room.state;
		const first = entries[0];
		return before === null || (first !== undefined && first.at <= handIn.askedAt);
	}

	async #act(key: string, act: () => Promise<string | undefined>): Promise<void> {
		if (this.#busy.has(key)) return;
		this.#busy.add(key);
		this.#problems.delete(key);
		this.#changed();
		const problem = await act();
		this.#busy.delete(key);
		if (problem) this.#problems.set(key, problem);
		this.#changed();
	}

	#things(made: readonly ThreadHandIn[]): MadeThing[] {
		const by = new Map<string, ThreadHandIn[]>();
		for (const handIn of [...made].sort((a, b) => b.changedAt.localeCompare(a.changedAt)))
			by.set(handIn.thing.surfaceId, [...(by.get(handIn.thing.surfaceId) ?? []), handIn]);
		const asked = (handIns: readonly ThreadHandIn[]) =>
			made.findIndex((item) => item.state === "waiting" && handIns.includes(item));
		const order = [...by].sort(([, a], [, b]) =>
			asked(a) >= 0 && asked(b) >= 0 ? asked(a) - asked(b) : Number(asked(b) >= 0) - Number(asked(a) >= 0),
		);
		return order.map(([surfaceId, handIns]) => {
			const surface = this.#surface(surfaceId);
			const facts = this.#facts(surface);
			const { slug, title } = handIns[0]!.thing;
			const view = this.#view(surface, handIns);
			const problem = this.#problems.get(surfaceId);
			const busy = this.#busy.has(surfaceId);
			const approved = this.#host.canWrite() && handIns.some((item) => item.state === "landed");
			const toPublish = facts.hasAddress && !facts.goesLiveByYes && (surface?.unpublishedChangeCount ?? 0) > 0;
			return {
				id: surfaceId,
				title,
				href: thingHash(this.#company.profile.profileId, slug),
				view,
				changes: handIns.map((handIn) => ({
					id: handIn.handInId,
					title: handIn.title,
					says:
						[
							handIn.state === "waiting" || (view.words && view.of === handIn.handInId) ? "" : handIn.summary,
							togetherWith(piecesOf(handIn, this.#room.state.entries)) ?? "",
						]
							.filter(Boolean)
							.join(" ") || null,
					state: resultState(handIn, facts),
					...this.#takeBack(handIn, surfaceId, busy),
				})),
				...(approved && toPublish
					? {
							act: {
								label: facts.ownHost ? t("Look it through and send it") : t("Put it live"),
								busy: busy || surface?.publishStatus === "publishing",
								press: () => {
									if (facts.ownHost) location.hash = surfaceHash(this.#company.profile.profileId, slug);
									else void this.#act(surfaceId, () => this.#room.putLive(surfaceId));
								},
							},
						}
					: {}),
				...(problem ? { problem } : {}),
			};
		});
	}

	#takeBack(handIn: ThreadHandIn, surfaceId: string, busy: boolean): { readonly act?: PressThing } {
		const alone = this.#surface(surfaceId)?.sourceKind === "code_repo";
		if (handIn.state === "landed" && alone && handIn.changeId && this.#host.canWrite())
			return {
				act: {
					label: t("Take it back"),
					sure: t("Take it back for everybody?"),
					busy,
					press: () => void this.#act(surfaceId, () => this.#room.takeChangeBack(handIn)),
				},
			};
		if ((handIn.state !== "live" && handIn.state !== "landed") || !this.#room.state.page?.mayWrite) return {};
		return {
			act: {
				label: t("Ask it to take this back"),
				busy: false,
				press: () =>
					this.#talk.askAbout({ handInId: handIn.handInId, title: handIn.title }, t("Please take this back.")),
			},
		};
	}

	#view(surface: SurfaceSummary | undefined, handIns: readonly ThreadHandIn[]): MadeView & { readonly of: string } {
		const waiting = handIns.find((item) => item.state === "waiting");
		const newest = waiting ?? handIns[0]!;
		const words = { title: newest.title, says: newest.summary || null };
		const preview = waiting && this.#previews.get(previewKey(waiting));
		if (preview?.shown) {
			const sync = () => preview.shown && preview.stage.sync(preview.shown, newest.thing.title);
			return {
				of: "",
				key: `door:${preview.key}`,
				caption: preview.others
					? t("This version, together with {count} other changes that wait", { count: preview.others })
					: t("This version, as it will be"),
				draw: (view, signal) => {
					const fit = h("span", { class: "site-picture-page" }, preview.stage.el);
					view.classList.add("is-door", "is-shown");
					view.append(h("span", { class: "site-picture" }, fit));
					fitPage(view, fit, signal);
					sync();
				},
				update: sync,
			};
		}
		const live = waiting ? undefined : handIns.find((item) => item.state === "live");
		if (live && surface)
			return {
				of: "",
				key: `live:${live.handInId}`,
				words: { title: live.title, says: live.summary || null },
				caption: t("{title}, as it is right now", { title: newest.thing.title }),
				draw: (view, signal) => {
					const site = this.#host.live(surface, (shown) => view.classList.toggle("is-shown", shown), signal);
					if (site) view.append(site);
				},
			};
		const building = preview?.building
			? t("The page itself is being built, and shows here when it is ready.")
			: t("The page itself could not be built.");
		return {
			of: newest.handInId,
			key: `words:${newest.handInId}:${newest.title}:${newest.summary}`,
			words,
			...(preview ? { caption: building } : {}),
		};
	}
}
