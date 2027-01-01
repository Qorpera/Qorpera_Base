import type { SurfaceExplorationSet, SurfaceSession, SurfaceSummary } from "@qorpera/contracts";
import type { SessionMade, SessionPageFacts } from "../../cloud/session-page.ts";
import { h, icon } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";
import type { CompanyController } from "../company.ts";
import { surfaceHash } from "../router.ts";
import { goesLiveWords, madeState, othersShown, sentenceWords, sessionState, startedWords } from "../session-words.ts";
import { isOpenChange, openExplorations, type SurfacesStore } from "../surfaces-store.ts";
import { fitPage } from "./fit-page.ts";
import { companyNames, sessionFigure } from "./session-list.ts";
import { SurfaceDoorStage } from "./surface-door.ts";
import { SurfaceReportView } from "./surface-report-view.ts";
import { SurfaceSessionDrawer } from "./surface-session-drawer.ts";

const REFRESH_MS = 20_000;
const FIGURE_SIZE = 30;

export interface SessionPageHost {
	read(signal: AbortSignal): Promise<SessionPageFacts>;
	live(surface: SurfaceSummary, shown: (shown: boolean) => void, signal: AbortSignal): HTMLElement | undefined;
	canWrite(): boolean;
	moved(sessionId: string): void;
	left(): void;
	navigation?: { readonly open: () => boolean; readonly toggle: () => void };
}

type Shows = "door" | "report" | "live" | "words" | "none";

export class SessionPage {
	readonly sessionId: string;
	readonly #company: CompanyController;
	readonly #store: SurfacesStore;
	readonly #host: SessionPageHost;
	readonly #abort = new AbortController();
	readonly #drawer: SurfaceSessionDrawer;
	readonly #door: SurfaceDoorStage;
	readonly #head = h("header", { class: "session-page-head" });
	readonly #tabs = h("div", { class: "session-page-tabs", role: "group" });
	readonly #talk = h("div", { class: "session-page-talk" });
	readonly #gone = h("p", { class: "session-page-gone", role: "status", hidden: true });
	readonly #view = h("div", { class: "session-page-view company-thing-view", hidden: true });
	readonly #caption = h("div", { class: "session-page-caption", hidden: true });
	readonly #facts = h("div", { class: "session-page-facts" });
	readonly #made = h(
		"section",
		{ class: "session-page-made", "aria-label": t("What this session made") },
		h("h2", null, t("What this session made")),
		this.#view,
		this.#caption,
		this.#facts,
	);
	readonly el = h(
		"section",
		{ class: "page session-page" },
		this.#head,
		this.#tabs,
		h("div", { class: "session-page-body" }, this.#talk, this.#made),
	);
	#page: SessionPageFacts | undefined;
	#failed = false;
	#opened = false;
	#leaving = false;
	#readFor = "";
	#reading = false;
	#timer: ReturnType<typeof setInterval> | undefined;
	#shown: { key: string; stop: AbortController; report?: SurfaceReportView } | undefined;
	#drawn = new Map<HTMLElement, string>();

	constructor(company: CompanyController, store: SurfacesStore, sessionId: string, host: SessionPageHost) {
		this.#company = company;
		this.#store = store;
		this.#host = host;
		this.sessionId = sessionId;
		const signal = this.#abort.signal;
		this.#drawer = new SurfaceSessionDrawer(
			store,
			signal,
			() => host.canWrite(),
			() => ({
				ask: t("Answer, or ask for a change"),
				working: t("At work. What it makes shows beside this conversation."),
			}),
		);
		this.#talk.append(this.#gone, this.#drawer.el);
		this.#door = new SurfaceDoorStage(signal, {
			onRetry: () => this.#page && void store.retryPreview(this.#page.surfaceId),
			isPassUsable: (previewId, pass) => store.isPreviewPassUsable(previewId, pass),
			onPassSent: (previewId, pass) => store.markPreviewPassConsumed(previewId, pass),
			onNeedFreshPass: (previewId, stalePass) =>
				this.#page ? store.remintPreviewPass(this.#page.surfaceId, previewId, stalePass) : Promise.resolve(false),
		});
		signal.addEventListener(
			"abort",
			store.store.subscribe(() => this.update()),
			{ once: true },
		);
		document.addEventListener("visibilitychange", () => this.#watch(), { signal });
		this.#drawTabs("talk");
		this.#watch();
		this.update();
	}

	dispose(): void {
		if (this.#abort.signal.aborted) return;
		clearInterval(this.#timer);
		this.#shown?.stop.abort();
		this.#abort.abort();
		const page = this.#page;
		if (!page || !this.#opened) return;
		if (!this.#leaving && this.#store.state.drawer?.sessionId === page.sessionId) this.#store.closeDrawer();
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
			if (page.sessionId !== this.sessionId) {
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
		if (!signal.aborted) this.update();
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

	update(): void {
		if (this.#abort.signal.aborted) return;
		const page = this.#page;
		const session = this.#session();
		const drawer = this.#store.state.drawer;
		if (this.#opened && page && session && drawer?.sessionId !== page.sessionId) {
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
		this.#gone.hidden = !(this.#failed && !page) && !(this.#opened && !session);
		this.#gone.textContent = page
			? t("This session has ended, and its conversation can no longer be opened here.")
			: t("This session could not be read. Trying again.");
		this.#drawHead(page, session);
		if (!page) return;
		this.#drawView(page, session, surface);
		this.#drawFacts(page, session);
	}

	#draw(el: HTMLElement, key: unknown, build: () => readonly (Node | null)[]): void {
		const now = JSON.stringify(key);
		if (this.#drawn.get(el) === now) return;
		this.#drawn.set(el, now);
		el.replaceChildren(...build().filter((child): child is Node => child !== null));
	}

	#drawHead(page: SessionPageFacts | undefined, session: SurfaceSession | undefined): void {
		const names = companyNames(this.#company);
		const now = Date.now();
		const choice = this.#choice(session);
		const title = choice?.title ?? session?.title ?? page?.work?.title ?? page?.surfaceTitle ?? t("A session");
		const state =
			choice && !page?.work
				? { tone: "needs" as const, says: t("Pick one of {count}", { count: choice.variantSessionIds.length }) }
				: page && sessionState(page, session, names, now);
		const started = page && startedWords(page, names, now);
		const alive = state?.tone === "working";
		this.#draw(this.#head, [title, state, started, this.#host.navigation?.open()], () => [
			h(
				"button",
				{
					type: "button",
					class: "icon-button mobile-navigation-toggle",
					"aria-label": t("Company navigation"),
					"aria-controls": "company-navigation",
					"aria-expanded": String(this.#host.navigation?.open() ?? false),
					onclick: () => this.#host.navigation?.toggle(),
				},
				icon("navigation"),
			),
			h(
				"span",
				{ class: "session-page-figure", "aria-hidden": "true" },
				sessionFigure(this.#company, { id: this.sessionId, staffAgentId: null }, alive, FIGURE_SIZE),
			),
			h("h1", { title }, title),
			state
				? h(
						"span",
						{ class: `session-page-state is-${state.tone}`, role: "status" },
						h("b", null, state.says),
						state.doing ? h("span", null, state.doing) : null,
					)
				: null,
			started ? h("span", { class: "session-page-started" }, started) : null,
		]);
	}

	#drawTabs(tab: "talk" | "made"): void {
		this.el.dataset.tab = tab;
		const choice = (name: "talk" | "made", label: string) =>
			h(
				"button",
				{ type: "button", "aria-pressed": String(tab === name), onclick: () => this.#drawTabs(name) },
				label,
			);
		const focused = this.#tabs.contains(document.activeElement);
		this.#tabs.replaceChildren(choice("talk", t("Conversation")), choice("made", t("What it made")));
		if (focused) this.#tabs.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus();
	}

	#drawView(page: SessionPageFacts, session: SurfaceSession | undefined, surface: SurfaceSummary | undefined): void {
		const state = this.#store.state;
		const frame = this.#store.workspace(page.surfaceId)?.previewState.primary;
		const others = session && frame ? othersShown(session, frame.toggledChangeIds) : undefined;
		const open = session?.changes.some(isOpenChange) ?? false;
		const last = page.made.find((made) => made.status !== "reverted");
		const shows: Shows =
			surface && state.mode === "report" && state.activeReportSlug
				? "report"
				: open && frame?.status === "ready" && others !== undefined
					? "door"
					: !open && page.seen && last?.liveAt
						? "live"
						: last
							? "words"
							: "none";
		const key = JSON.stringify([shows, shows === "words" ? [last?.title, last?.says] : null]);
		this.#view.hidden = shows === "none";
		if (this.#shown?.key !== key) {
			this.#shown?.stop.abort();
			const stop = new AbortController();
			this.#shown = { key, stop };
			this.#view.className = `session-page-view company-thing-view is-${shows}`;
			this.#view.replaceChildren();
			this.#build(shows, last, surface, stop.signal);
		}
		if (shows === "door" && frame) this.#door.sync(frame, page.surfaceTitle);
		this.#shown?.report?.update();
		const building = open && frame && ["composing", "reconciling", "building"].includes(frame.status);
		const caption =
			shows === "door"
				? others
					? t("This version, together with {count} other changes that wait", { count: others })
					: t("This version, as it will be")
				: shows === "live"
					? t("{title}, as it is right now", { title: page.surfaceTitle })
					: building
						? t("The page itself is being built, and shows here when it is ready.")
						: open && frame?.status === "failed" && others !== undefined
							? t("The page itself could not be built.")
							: undefined;
		this.#caption.hidden = shows === "none" && !caption;
		this.#draw(this.#caption, [caption, page.surfaceSlug, page.surfaceTitle, shows], () => [
			h("span", null, caption ?? ""),
			h(
				"a",
				{
					class: "session-page-open",
					href: surfaceHash(this.#company.profile.profileId, page.surfaceSlug),
					onclick: () => {
						this.#leaving = true;
					},
				},
				t("Open in {title}", { title: page.surfaceTitle }),
			),
		]);
	}

	#build(shows: Shows, last: SessionMade | undefined, surface: SurfaceSummary | undefined, signal: AbortSignal): void {
		const view = this.#view;
		const words = last
			? h(
					"span",
					{ class: "company-thing-words" },
					h("strong", null, last.title),
					last.says ? h("span", null, last.says) : null,
				)
			: null;
		if (shows === "report" && surface) {
			const report = new SurfaceReportView({ store: this.#store, surface, signal });
			signal.addEventListener("abort", () => report.dispose(), { once: true });
			this.#shown = { ...this.#shown!, report };
			view.append(report.el);
		} else if (shows === "door") {
			const fit = h("span", { class: "site-picture-page" }, this.#door.el);
			view.append(h("span", { class: "site-picture" }, fit));
			fitPage(view, fit, signal);
		} else if (shows === "live" && surface) {
			const live = this.#host.live(surface, (shown) => view.classList.toggle("is-pictured", shown), signal);
			if (words) view.append(words);
			if (live) view.append(live);
		} else if (words) view.append(words);
	}

	#drawFacts(page: SessionPageFacts, session: SurfaceSession | undefined): void {
		const now = Date.now();
		const names = companyNames(this.#company);
		this.el.dataset.answer = page.sentence?.ended ?? "";
		const goes = goesLiveWords(page);
		const sentence = sentenceWords(page, now);
		const checks = session?.checksSummary;
		const row = (label: string, value: string, note?: string | null) =>
			h("div", null, h("dt", null, label), h("dd", null, value, note ? h("small", null, note) : null));
		const made = page.made.map((item) => ({
			...item,
			state: madeState(item, page, now),
			by: item.yes && item.yesBy ? (item.yesBy === names.me ? t("you said yes") : names.member(item.yesBy)) : null,
		}));
		this.#draw(this.#facts, [made, goes, sentence, checks?.status, checks?.summary, page.work?.alive], () => [
			sentence
				? h(
						"section",
						{ class: `session-page-sentence${page.sentence?.ended ? " is-answered" : ""}` },
						h("h3", null, t("What it set out to show")),
						h("strong", null, sentence.says),
						h("p", { class: "session-page-result" }, sentence.result),
						sentence.found ? h("p", null, sentence.found) : null,
					)
				: null,
			made.length
				? h(
						"ul",
						{ class: "session-page-changes" },
						made.map((item) =>
							h(
								"li",
								null,
								h("strong", null, item.title),
								h(
									"span",
									{ class: "session-page-change-state" },
									[item.state, item.by].filter(Boolean).join(", "),
								),
								item.says ? h("p", null, item.says) : null,
							),
						),
					)
				: page.sentence?.ended
					? null
					: h(
							"p",
							{ class: "session-page-nothing" },
							page.work ? t("Nothing yet. What it hands in shows here.") : t("It handed in nothing."),
						),
			goes || checks?.status === "passed" || checks?.status === "failed"
				? h(
						"dl",
						null,
						goes ? row(t("Goes live"), goes) : null,
						checks?.status === "passed" || checks?.status === "failed"
							? row(
									t("Checked by the session itself"),
									checks.status === "passed" ? t("Passed") : t("Failed"),
									checks.summary,
								)
							: null,
					)
				: null,
		]);
	}
}
