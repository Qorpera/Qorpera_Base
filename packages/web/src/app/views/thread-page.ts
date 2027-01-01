import { button, h, icon } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";
import type { CompanyController } from "../company.ts";
import type { SentenceWords } from "../session-words.ts";
import type { Thread, ThreadSource, ThreadThing, ThreadYes } from "../thread.ts";
import { sessionFigure } from "./session-list.ts";

const FIGURE_SIZE = 30;
const SURE_MS = 4_500;

export interface ThreadPageNavigation {
	readonly open: () => boolean;
	readonly toggle: () => void;
}

interface ThingCard {
	readonly el: HTMLElement;
	readonly view: HTMLElement;
	readonly rest: HTMLElement;
	key: string;
	rested: string;
	stop: AbortController;
}

export function sentenceCard(sentence: SentenceWords): HTMLElement {
	return h(
		"section",
		{ class: "thread-sentence" },
		h("h3", null, t("What it set out to show")),
		h("strong", null, sentence.says),
		h("p", { class: "thread-result" }, sentence.result),
		sentence.found ? h("p", null, sentence.found) : null,
	);
}

export class ThreadPage {
	readonly #company: CompanyController;
	readonly #source: ThreadSource;
	readonly #navigation: ThreadPageNavigation | undefined;
	readonly #head = h("header", { class: "thread-page-head" });
	readonly #tabs = h("div", { class: "thread-page-tabs", role: "group" });
	readonly #problem = h("p", { class: "thread-page-problem", role: "status", hidden: true });
	readonly #things = h("div", { class: "thread-page-things" });
	readonly #extra = h("div", { class: "thread-page-extra" });
	readonly #made = h(
		"section",
		{ class: "thread-page-made" },
		h("h2", null, t("What it made")),
		this.#things,
		this.#extra,
	);
	readonly el: HTMLElement;
	readonly #cards = new Map<string, ThingCard>();
	readonly #drawn = new Map<HTMLElement, string>();
	readonly #stop: () => void;
	#sure: string | undefined;
	#sureTimer: ReturnType<typeof setTimeout> | undefined;
	#disposed = false;

	constructor(company: CompanyController, source: ThreadSource, navigation?: ThreadPageNavigation) {
		this.#company = company;
		this.#source = source;
		this.#navigation = navigation;
		this.#made.setAttribute("aria-label", t("What it made"));
		this.el = h(
			"section",
			{ class: "page thread-page" },
			this.#head,
			this.#tabs,
			h(
				"div",
				{ class: "thread-page-body" },
				h("div", { class: "thread-page-talk" }, this.#problem, source.talk),
				this.#made,
			),
		);
		this.#drawTabs("talk");
		this.#stop = source.subscribe(() => this.update());
		this.update();
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		clearTimeout(this.#sureTimer);
		this.#stop();
		for (const card of this.#cards.values()) card.stop.abort();
		this.#source.dispose();
	}

	update(): void {
		if (this.#disposed) return;
		const thread = this.#source.thread();
		this.#problem.hidden = !thread.problem;
		if (this.#problem.textContent !== (thread.problem ?? "")) this.#problem.textContent = thread.problem ?? "";
		this.#drawHead(thread);
		this.#drawYes(thread.yes);
		this.#drawThings(thread.things);
		this.#draw(this.#extra, [thread.sentence, thread.nothing], () => [
			thread.sentence ? sentenceCard(thread.sentence) : null,
			thread.nothing ? h("p", { class: "thread-page-nothing" }, thread.nothing) : null,
		]);
	}

	#draw(el: HTMLElement, key: unknown, build: () => readonly (Node | null)[]): void {
		const now = JSON.stringify(key);
		if (this.#drawn.get(el) === now) return;
		this.#drawn.set(el, now);
		const presses = () => [...el.querySelectorAll<HTMLElement>("button, a")];
		const at = presses().indexOf(document.activeElement as HTMLElement);
		el.replaceChildren(...build().filter((child): child is Node => child !== null));
		if (at >= 0) presses()[Math.min(at, presses().length - 1)]?.focus({ preventScroll: true });
	}

	#drawHead({ title, figure, state, started }: Thread): void {
		this.#draw(this.#head, [title, figure, state, started, this.#navigation?.open()], () => [
			h(
				"button",
				{
					type: "button",
					class: "icon-button mobile-navigation-toggle",
					"aria-label": t("Company navigation"),
					"aria-controls": "company-navigation",
					"aria-expanded": String(this.#navigation?.open() ?? false),
					onclick: () => this.#navigation?.toggle(),
				},
				icon("navigation"),
			),
			h(
				"span",
				{ class: "thread-page-figure", "aria-hidden": "true" },
				sessionFigure(this.#company, figure, state?.tone === "working", FIGURE_SIZE),
			),
			h("h1", { title }, title),
			state
				? h(
						"span",
						{ class: `thread-page-state is-${state.tone}`, role: "status" },
						h("b", null, state.says),
						state.doing ? h("span", null, state.doing) : null,
					)
				: null,
			started ? h("span", { class: "thread-page-started" }, started) : null,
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

	#drawYes(ask: ThreadYes | undefined): void {
		if (this.#sure !== undefined && this.#sure !== ask?.key) this.#sure = undefined;
		const sure = this.#sure !== undefined;
		this.#draw(this.#source.cards, ask && [ask, sure], () =>
			ask
				? [
						h(
							"section",
							{ class: "thread-yes", "aria-label": ask.asks },
							h("h3", null, ask.asks),
							ask.changes.map((change) =>
								h(
									"p",
									{ class: "thread-yes-change" },
									h("strong", null, change.title),
									change.says ? h("span", null, change.says) : null,
								),
							),
							ask.seen
								? h(
										"p",
										{ class: "thread-yes-seen" },
										h("strong", null, ask.seen.result),
										h("span", null, [ask.seen.says, ask.seen.found].filter(Boolean).join(". ")),
									)
								: null,
							h(
								"div",
								{ class: "thread-yes-acts" },
								button(ask.yes, () => ask.say(true), { primary: true, disabled: ask.busy }),
								button(sure ? t("Discard it for good?") : t("No, discard it"), () => this.#discard(ask), {
									disabled: ask.busy,
									danger: sure,
								}),
							),
						),
					]
				: [],
		);
	}

	#discard(ask: ThreadYes): void {
		clearTimeout(this.#sureTimer);
		if (this.#sure === ask.key) {
			this.#sure = undefined;
			ask.say(false);
			return;
		}
		this.#sure = ask.key;
		this.#sureTimer = setTimeout(() => {
			this.#sure = undefined;
			this.update();
		}, SURE_MS);
		this.update();
	}

	#drawThings(things: readonly ThreadThing[]): void {
		const wanted = new Set(things.map((thing) => thing.id));
		for (const [id, card] of this.#cards)
			if (!wanted.has(id)) {
				card.stop.abort();
				card.el.remove();
				this.#cards.delete(id);
			}
		things.forEach((thing, index) => {
			let card = this.#cards.get(thing.id);
			if (!card) {
				const view = h("div", { class: "thread-thing-view" });
				const rest = h("div", { class: "thread-thing-rest" });
				const el = h("article", { class: "thread-thing", "data-thing": thing.id }, view, rest);
				card = { el, view, rest, key: "", rested: "", stop: new AbortController() };
				this.#cards.set(thing.id, card);
			}
			if (this.#things.children[index] !== card.el)
				this.#things.insertBefore(card.el, this.#things.children[index] ?? null);
			this.#drawThing(card, thing);
		});
	}

	#drawThing(card: ThingCard, thing: ThreadThing): void {
		const { view } = thing;
		card.view.hidden = !view;
		if (card.key !== (view?.key ?? "")) {
			card.key = view?.key ?? "";
			card.stop.abort();
			card.stop = new AbortController();
			card.view.className = "thread-thing-view";
			card.view.replaceChildren(
				...(view?.words
					? [
							h(
								"span",
								{ class: "thread-thing-words" },
								h("strong", null, view.words.title),
								view.words.says ? h("span", null, view.words.says) : null,
							),
						]
					: []),
			);
			view?.draw?.(card.view, card.stop.signal);
		} else view?.update?.();
		const rested = JSON.stringify([thing.title, thing.href, view?.caption, thing.changes]);
		if (card.rested === rested) return;
		card.rested = rested;
		card.rest.replaceChildren(
			h(
				"div",
				{ class: "thread-thing-line" },
				h("a", { href: thing.href, draggable: "false" }, thing.title),
				view?.caption ? h("span", null, view.caption) : null,
			),
			h(
				"ul",
				null,
				thing.changes.map((change) =>
					h(
						"li",
						null,
						h("strong", null, change.title),
						h("span", null, change.state),
						change.says ? h("p", null, change.says) : null,
					),
				),
			),
		);
	}
}
