import type { SurfaceSession, SurfaceSummary } from "@qorpera/contracts";
import { CloudRpcError } from "../../cloud/client.ts";
import type { Decided, TakenBack } from "../../cloud/decided.ts";
import type { ThingHistory } from "../../cloud/thing-history.ts";
import { button, h, icon } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";
import type { CompanyController } from "../company.ts";
import { companySessionsOf } from "../company-sessions.ts";
import { ago, clockWords, stateWords, whenWords } from "../company-words.ts";
import { decidedWords, tookBackWords } from "../decided-words.ts";
import { sessionHash, surfaceHash, threadHash } from "../router.ts";
import { formatTrackTitle, isOpenChange, isRunningSession, type SurfacesStore, showsAlone } from "../surfaces-store.ts";
import { nowTone, threadLine } from "../thread-words.ts";
import { type Threads, threadsOf } from "../threads.ts";
import { fitPage } from "./fit-page.ts";
import { type OwnInstructionsHost, OwnInstructionsRow } from "./own-instructions.ts";
import { companyNames, sessionFigure } from "./session-list.ts";
import { SurfaceAddress, type SurfaceSiteHosting, surfaceAddressBindings } from "./surface-address-sheet.ts";
import { SurfaceDoorStage } from "./surface-door.ts";
import { sessionMark } from "./surface-session-drawer.ts";
import { type SurfaceContentHost, type SurfaceMount, surfaceContent } from "./surface-view.ts";

const EARLIER = 6;

export interface ThingPageHost extends SurfaceContentHost {
	address(surface: SurfaceSummary): string | undefined;
	siteHosting(surface: SurfaceSummary): SurfaceSiteHosting | undefined;
	managesSites(): boolean;
	putLive?(surface: SurfaceSummary): Promise<string | undefined>;
	history?(surfaceId: string, signal: AbortSignal): Promise<ThingHistory>;
	readonly ownInstructions?: OwnInstructionsHost;
	readonly navigation?: { readonly open: () => boolean; readonly toggle: () => void };
}

export class ThingPage {
	readonly slug: string;
	readonly #company: CompanyController;
	readonly #host: ThingPageHost;
	readonly #abort = new AbortController();
	readonly #door: SurfaceDoorStage;
	readonly #address: SurfaceAddress;
	readonly #own: OwnInstructionsRow | undefined;
	readonly #head = h("header", { class: "thread-page-head thing-page-head" });
	readonly #view = h("div", { class: "thing-page-view" });
	readonly #caption = h("p", { class: "thing-page-caption", role: "status" });
	readonly #side = h("aside", { class: "thing-page-side" });
	readonly el = h(
		"section",
		{ class: "page thread-page thing-page" },
		this.#head,
		h(
			"div",
			{ class: "thing-page-body" },
			h("div", { class: "thing-page-main" }, this.#view, this.#caption),
			this.#side,
		),
	);
	#picked: string | undefined;
	#shown: { readonly key: string; readonly stop: AbortController; readonly mount?: SurfaceMount } | undefined;
	#opened = false;
	#publishing = false;
	#problem: string | undefined;
	#history: ThingHistory | undefined;
	#historyAt = "";
	#threads: Awaited<ReturnType<Threads["about"]>> = [];
	#drawn = new Map<HTMLElement, string>();

	constructor(company: CompanyController, slug: string, host: ThingPageHost) {
		this.#company = company;
		this.#host = host;
		this.slug = slug;
		const { store } = host;
		const signal = this.#abort.signal;
		this.#door = new SurfaceDoorStage(signal, {
			onRetry: () => this.#surface && void store.retryPreview(this.#surface.id),
			isPassUsable: (previewId, pass) => store.isPreviewPassUsable(previewId, pass),
			onPassSent: (previewId, pass) => store.markPreviewPassConsumed(previewId, pass),
			onNeedFreshPass: (previewId, stalePass) =>
				this.#surface ? store.remintPreviewPass(this.#surface.id, previewId, stalePass) : Promise.resolve(false),
		});
		this.#own = host.ownInstructions && new OwnInstructionsRow(host.ownInstructions, signal, "where a file was read");
		this.#address = new SurfaceAddress({
			container: this.el,
			canManage: () => host.managesSites(),
			changed: () => this.update(),
			beforePublic: async () => {
				const surface = this.#surface;
				if (!surface || !host.putLive || !(surface.unpublishedChangeCount > 0)) return true;
				return (await host.putLive(surface)) === undefined;
			},
			slugChanged: ({ slug: name, url }) => {
				if (this.#surface) store.noteSiteSlug(this.#surface.id, name, url);
			},
			...surfaceAddressBindings(
				{
					store,
					plain: () => true,
					...(host.ownInstructions
						? { ownInstructions: host.ownInstructions, ownInstructionsWhere: "where none was" }
						: {}),
				},
				() => this.#surface,
			),
			signal,
		});
		signal.addEventListener(
			"abort",
			store.store.subscribe(() => this.update()),
			{ once: true },
		);
		void store.openSurface(slug).then(() => {
			this.#opened = true;
			this.update();
			const id = this.#surface?.id;
			if (!id) return;
			void threadsOf(company)
				?.about(id, signal)
				.then((threads) => {
					this.#threads = threads;
					this.update();
				});
		});
		const surface = this.#surface;
		if (surface) store.useLayers(surface.id, false);
		this.update();
	}

	get #mayDecide(): boolean {
		return this.#company.store.get().team?.capabilities.write === true;
	}

	get #store(): SurfacesStore {
		return this.#host.store;
	}

	get #surface(): SurfaceSummary | undefined {
		return this.#store.state.surfaces.find((item) => item.slug === this.slug && item.status === "active");
	}

	dispose(): void {
		if (this.#abort.signal.aborted) return;
		this.#abort.abort();
		this.#shown?.stop.abort();
		this.#shown?.mount?.dispose();
		const surface = this.#surface;
		if (!surface) return;
		if (this.#picked && this.#store.state.drawer?.sessionId === this.#picked) this.#store.closeDrawer();
		this.#store.clearActiveSurface(surface.id);
	}

	#pick(sessionId: string | undefined): void {
		const surface = this.#surface;
		if (!surface) return;
		this.#picked = sessionId;
		if (sessionId) this.#store.openDrawer(surface.id, sessionId);
		else if (this.#store.state.drawer) this.#store.closeDrawer();
		this.update();
	}

	update(): void {
		if (this.#abort.signal.aborted) return;
		const surface = this.#surface;
		const workspace = surface && this.#store.workspace(surface.id);
		const sessions = (workspace?.activeSessions ?? []).filter((session) => session.state !== "discarded");
		const waiting = sessions.filter((session) => !isRunningSession(session) && session.changes.some(isOpenChange));
		if (this.#picked && !waiting.some((session) => session.id === this.#picked)) this.#picked = undefined;
		const thing = companySessionsOf(this.#company)?.state.view?.made.find((item) => item.slug === this.slug);
		const live = thing?.state === "live";
		if (this.#opened && !live && !this.#picked && surface?.archetype === "live_build" && waiting[0]) {
			this.#pick(waiting[0].id);
			return;
		}
		this.#address.sync(
			Boolean(surface?.liveUrl),
			surface && this.#host.siteHosting(surface),
			surface?.liveUrl ?? null,
		);
		this.#drawHead(surface, this.#picked ? "waits" : thing?.state);
		if (surface) this.#drawView(surface, waiting);
		this.#drawSide(surface, live, sessions, waiting, workspace?.recentHistory ?? []);
		if (surface)
			void this.#readHistory(surface, JSON.stringify([thing?.at, thing?.publishedAt, surface.publishStatus]));
	}

	#draw(el: HTMLElement, key: unknown, build: () => readonly (Node | null)[]): void {
		const now = JSON.stringify(key);
		if (this.#drawn.get(el) === now) return;
		this.#drawn.set(el, now);
		const presses = () => [...el.querySelectorAll<HTMLElement>("button, a")];
		const at = presses().indexOf(document.activeElement as HTMLElement);
		el.replaceChildren(...build().filter((child): child is Node => child !== null));
		if (at >= 0) presses()[at]?.focus({ preventScroll: true });
	}

	async #readHistory(surface: SurfaceSummary, of: string): Promise<void> {
		if (this.#historyAt === of || !this.#host.history) return;
		this.#historyAt = of;
		try {
			this.#history = await this.#host.history(surface.id, this.#abort.signal);
			this.update();
		} catch (error) {
			if (error instanceof CloudRpcError && error.missing) return;
			setTimeout(() => {
				if (this.#historyAt === of) this.#historyAt = "";
			}, 30_000);
		}
	}

	#pieces(now: number): HTMLElement | null {
		const pieces = this.#history?.pieces ?? [];
		if (!pieces.length) return null;
		const names = companyNames(this.#company);
		// WHY: gone has the minute the piece was out, and the yes beside it the minute of the press, which is what every other page says.
		const back = (gone: TakenBack | null, decided: Decided | null) => {
			const taken = decided?.takenBack ?? gone;
			if (!taken) return null;
			return h("span", null, taken.byUserId || taken.at ? tookBackWords(taken, names, now) : t("No longer live."));
		};
		return h(
			"section",
			{ class: "thing-page-pieces" },
			h("h2", null, t("What has gone live, and who decided")),
			h(
				"ul",
				null,
				...pieces.map(({ title, liveAt, gone, decided }) =>
					h(
						"li",
						{ class: gone ? "is-gone" : "" },
						h("strong", null, title),
						h("span", null, t("Live since {time}", { time: clockWords(liveAt, now) })),
						h("span", null, decidedWords(decided, names, now)),
						back(gone, decided),
					),
				),
			),
		);
	}

	#drawHead(surface: SurfaceSummary | undefined, state: Parameters<typeof stateWords>[0] | undefined): void {
		const title = surface?.title ?? t("This is no longer here");
		const address = surface && state === "live" ? this.#host.address(surface) : undefined;
		const navigation = this.#host.navigation;
		this.#draw(
			this.#head,
			[title, state, address, navigation?.open(), this.#address.isOpen, !surface?.liveUrl],
			() => [
				h(
					"button",
					{
						type: "button",
						class: "icon-button mobile-navigation-toggle",
						"aria-label": t("Company navigation"),
						"aria-controls": "company-navigation",
						"aria-expanded": String(navigation?.open() ?? false),
						onclick: () => navigation?.toggle(),
					},
					icon("navigation"),
				),
				h("h1", { title }, title),
				state
					? h(
							"span",
							{
								class: `thread-page-state is-${state === "live" ? "working" : state === "waits" ? "needs" : "plain"}`,
							},
							h("b", null, stateWords(state, this.#mayDecide)),
						)
					: null,
				address
					? h(
							"a",
							{ class: "thing-page-address", href: address, target: "_blank", rel: "noopener noreferrer" },
							address.replace(/^https:\/\//, "").replace(/\/$/, ""),
						)
					: null,
				surface?.liveUrl
					? h(
							"button",
							{
								type: "button",
								class: "thing-page-more",
								"aria-haspopup": "dialog",
								"aria-expanded": String(this.#address.isOpen),
								onclick: (event: MouseEvent) => {
									if (this.#address.isOpen) this.#address.close(true);
									else
										this.#address.open(
											event.detail === 0,
											this.#head.querySelector<HTMLElement>(".thing-page-more"),
										);
								},
							},
							t("Address and settings"),
						)
					: null,
			],
		);
	}

	#drawView(surface: SurfaceSummary, waiting: readonly SurfaceSession[]): void {
		const picked = waiting.find((session) => session.id === this.#picked);
		const frame = this.#store.workspace(surface.id)?.previewState.primary;
		const exact = picked && frame && showsAlone(picked, this.#store.workspace(surface.id), frame.toggledChangeIds);
		const ready = frame?.status === "ready" && exact;
		const key = picked ? (ready ? "door" : `waits:${picked.id}:${frame?.status}`) : "thing";
		if (this.#shown?.key !== key) {
			this.#shown?.stop.abort();
			this.#shown?.mount?.dispose();
			const stop = new AbortController();
			this.#view.className = `thing-page-view is-${key.split(":")[0]}`;
			this.#view.replaceChildren();
			if (key === "door") {
				const fit = h("span", { class: "site-picture-page" }, this.#door.el);
				this.#view.append(h("span", { class: "site-picture" }, fit));
				fitPage(this.#view, fit, stop.signal);
				this.#shown = { key, stop };
			} else if (picked) {
				const change = picked.changes.find(isOpenChange);
				this.#view.append(
					h(
						"span",
						{ class: "thread-thing-words" },
						h("strong", null, change?.title ?? formatTrackTitle(picked)),
						change?.summary ? h("span", null, change.summary) : null,
					),
				);
				this.#shown = { key, stop };
			} else {
				const mount = surfaceContent(this.#host, surface, stop.signal);
				this.#view.append(
					mount?.el ?? h("p", { class: "thread-page-nothing" }, t("There is nothing to see here yet.")),
				);
				this.#shown = { key: mount ? key : "", stop, ...(mount ? { mount } : {}) };
			}
		}
		if (key === "door" && frame) this.#door.sync(frame, surface.title);
		this.#shown?.mount?.update();
		const caption = picked
			? ready
				? t("How it will look")
				: frame?.status === "failed" && exact
					? t("The page itself could not be built.")
					: t("Being built, it takes a few minutes.")
			: "";
		this.#caption.hidden = !caption;
		if (this.#caption.textContent !== caption) this.#caption.textContent = caption;
	}

	#answerLink(sessionId: string): HTMLElement {
		const profileId = this.#company.profile.profileId;
		const maker = this.#threads.find((item) => item.sessionIds.includes(sessionId))?.thread.threadId;
		const href = maker ? threadHash(profileId, maker) : sessionHash(profileId, sessionId);
		return h("a", { class: "btn btn-primary thing-page-answer", href }, t("See it and answer"));
	}

	#toPublish(surface: SurfaceSummary | undefined): HTMLElement | null {
		const count = surface?.unpublishedChangeCount ?? 0;
		if (!surface || !count || surface.archetype !== "live_build" || surface.autoPublish) return null;
		if (!this.#mayDecide || !this.#host.putLive) return null;
		const own = (surface.publishTarget ?? "qorpera_edge") !== "qorpera_edge";
		const busy = this.#publishing || surface.publishStatus === "publishing";
		return h(
			"section",
			{ class: "thread-ask" },
			h(
				"h2",
				null,
				count === 1
					? t("1 change is approved, and not live yet")
					: t("{count} changes are approved, and not live yet", { count }),
			),
			own
				? h(
						"a",
						{ class: "btn", href: surfaceHash(this.#company.profile.profileId, surface.slug) },
						t("Look it through and send it"),
					)
				: button(busy ? t("It goes live now") : t("Put it live"), () => void this.#putLive(surface), {
						primary: true,
						disabled: busy,
					}),
			this.#problem ? h("p", { class: "thread-yes-problem", role: "alert" }, this.#problem) : null,
		);
	}

	async #putLive(surface: SurfaceSummary): Promise<void> {
		if (this.#publishing || !this.#host.putLive) return;
		this.#publishing = true;
		this.#problem = undefined;
		this.update();
		this.#problem = await this.#host.putLive(surface);
		this.#publishing = false;
		this.update();
	}

	#drawSide(
		surface: SurfaceSummary | undefined,
		live: boolean,
		sessions: readonly SurfaceSession[],
		waiting: readonly SurfaceSession[],
		history: readonly SurfaceSession[],
	): void {
		const now = Date.now();
		this.#own?.show(surface);
		const website = surface?.archetype === "live_build";
		const version = (id: string | undefined, name: string, line: string) =>
			h(
				"button",
				{ type: "button", "aria-pressed": String(this.#picked === id), onclick: () => this.#pick(id) },
				h("strong", null, name),
				h("span", null, line),
			);
		const thread = (session: SurfaceSession) => {
			const title = formatTrackTitle(session);
			const mark = sessionMark(session);
			const running = isRunningSession(session);
			return h(
				"a",
				{
					class: "thing-page-thread",
					href: sessionHash(this.#company.profile.profileId, session.id),
					draggable: "false",
				},
				sessionFigure(this.#company, { id: session.id, staffAgentId: null }, running, 24),
				h(
					"span",
					null,
					h("strong", null, title),
					h(
						"span",
						null,
						!running && session.changes.some(isOpenChange)
							? stateWords("waits", this.#mayDecide)
							: mark.label || (running ? t("Working") : ago(session.updatedAt, now)),
					),
				),
			);
		};
		const inThreads = new Set(this.#threads.flatMap((item) => item.sessionIds));
		const open = sessions.filter((session) => !inThreads.has(session.id));
		const earlier = history
			.filter((session) => !inThreads.has(session.id) && !open.some((item) => item.id === session.id))
			.slice(0, EARLIER);
		const madeIn = this.#threads.map(({ thread: item }) =>
			h(
				"a",
				{
					class: "thing-page-thread",
					href: threadHash(this.#company.profile.profileId, item.threadId),
					draggable: "false",
				},
				sessionFigure(
					this.#company,
					{ id: item.threadId, staffAgentId: null },
					nowTone(item.now) === "working",
					24,
				),
				h("span", null, h("strong", null, item.name), h("span", null, threadLine(item, now))),
			),
		);
		this.#draw(
			this.#side,
			[
				website,
				live,
				this.#history,
				companyNames(this.#company).me,
				surface?.unpublishedChangeCount,
				surface?.publishStatus,
				this.#publishing,
				this.#problem,
				this.#picked,
				this.#opened,
				sessions.map((session) => [
					session.id,
					session.title,
					session.state,
					session.updatedAt,
					session.openChangeCount,
				]),
				earlier.map((session) => session.id),
				this.#threads.map(({ thread: item }) => [item.threadId, item.name, threadLine(item, now)]),
			],
			() => [
				this.#toPublish(surface),
				website && (live || waiting.length)
					? h(
							"section",
							{ class: "thing-page-versions" },
							h("h2", null, t("Versions")),
							live
								? version(
										undefined,
										t("Live"),
										this.#history?.publishedAt
											? t("Last published {time}", { time: whenWords(this.#history.publishedAt, now) })
											: "",
									)
								: null,
							waiting.map((session) =>
								version(
									session.id,
									session.changes.find(isOpenChange)?.title ?? formatTrackTitle(session),
									stateWords("waits", this.#mayDecide),
								),
							),
							this.#picked && this.#mayDecide ? this.#answerLink(this.#picked) : null,
						)
					: null,
				this.#pieces(now),
				h(
					"section",
					null,
					h("h2", null, t("Agents that work on it")),
					madeIn,
					open.map(thread),
					earlier.map(thread),
					this.#opened && !madeIn.length && !open.length && !earlier.length
						? h("p", { class: "thread-page-nothing" }, t("None yet."))
						: null,
				),
				this.#own?.el ?? null,
			],
		);
	}
}
