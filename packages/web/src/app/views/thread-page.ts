import { THREAD_CARRIES, THREAD_LIMITS, type ThreadChange } from "@qorpera/contracts";
import { reviveFigures } from "../../ui/avatar.ts";
import { button, h, icon } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";
import type { CompanyController } from "../company.ts";
import type { SentenceWords } from "../session-words.ts";
import type { AskedYes, MadeThing, ManageThread, OpenThread, PressThing, ThreadSource } from "../thread.ts";
import { carriesWords } from "../thread-words.ts";
import { foundCard } from "./found-card.ts";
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
	stop: AbortController;
}

function sentenceCard(sentence: SentenceWords): HTMLElement {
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
	readonly #head = h("div", { class: "thread-page-line" });
	readonly #goal = h("div", { class: "thread-goal", hidden: true });
	readonly #settings = h("section", { class: "thread-settings", hidden: true });
	readonly #tabs = h("div", { class: "thread-page-tabs", role: "group" });
	readonly #problem = h("p", { class: "thread-page-problem", role: "status", hidden: true });
	readonly #things = h("div", { class: "thread-page-things" });
	readonly #extra = h("div", { class: "thread-page-extra" });
	readonly el: HTMLElement;
	readonly #cards = new Map<string, ThingCard>();
	readonly #drawn = new Map<HTMLElement, string>();
	readonly #stop: () => void;
	#sure: string | undefined;
	#sureTimer: ReturnType<typeof setTimeout> | undefined;
	#editing = false;
	#settingsOpen = false;
	#settingsProblem: string | undefined;
	#disposed = false;

	constructor(company: CompanyController, source: ThreadSource, navigation?: ThreadPageNavigation) {
		this.#company = company;
		this.#source = source;
		this.#navigation = navigation;
		this.el = h(
			"section",
			{ class: "page thread-page" },
			h("header", { class: "thread-page-head" }, this.#head, this.#goal, this.#settings),
			this.#tabs,
			h(
				"div",
				{ class: "thread-page-body" },
				h("div", { class: "thread-page-talk" }, this.#problem, source.talk),
				h(
					"section",
					{ class: "thread-page-made", "aria-label": t("What it has made") },
					h("h2", null, t("What it has made")),
					this.#things,
					this.#extra,
				),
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

	focus(): void {
		this.el.tabIndex = -1;
		this.el.focus({ preventScroll: true });
	}

	update(): void {
		if (this.#disposed) return;
		const thread = this.#source.thread();
		if (this.el.getAttribute("aria-label") !== thread.title) this.el.setAttribute("aria-label", thread.title);
		this.#problem.hidden = !thread.problem;
		if (this.#problem.textContent !== (thread.problem ?? "")) this.#problem.textContent = thread.problem ?? "";
		this.#drawHead(thread);
		this.#drawGoal(thread);
		this.#drawSettings(thread);
		this.#drawCards(thread);
		this.#drawThings(thread.things);
		this.#draw(this.#extra, [thread.sentence, thread.nothing], () => [
			thread.sentence ? sentenceCard(thread.sentence) : null,
			thread.nothing ? h("p", { class: "thread-page-nothing" }, thread.nothing) : null,
		]);
		if (this.el.isConnected) reviveFigures(this.#head);
	}

	#draw(el: HTMLElement, key: unknown, build: () => readonly (Node | null)[]): void {
		const now = JSON.stringify(key) ?? "";
		if (this.#drawn.get(el) === now) return;
		this.#drawn.set(el, now);
		const presses = () => [...el.querySelectorAll<HTMLElement>("button, a")];
		const at = presses().indexOf(document.activeElement as HTMLElement);
		el.replaceChildren(...build().filter((child): child is Node => child !== null));
		if (at < 0) return;
		presses()[Math.min(at, presses().length - 1)]?.focus({ preventScroll: true });
		if (el.contains(document.activeElement)) return;
		el.tabIndex = -1;
		el.focus({ preventScroll: true });
	}

	#drawHead({ title, figure, state, started, manage }: OpenThread): void {
		const open = this.#settingsOpen;
		this.#draw(this.#head, [title, figure, state, started, Boolean(manage), open, this.#navigation?.open()], () => [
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
						state.doing ? h("span", { title: state.doing }, state.doing) : null,
					)
				: null,
			started ? h("span", { class: "thread-page-started" }, started) : null,
			manage
				? h(
						"button",
						{
							type: "button",
							class: "icon-button thread-page-more",
							"aria-label": t("Settings of this thread"),
							title: t("Settings of this thread"),
							"aria-expanded": String(open),
							onclick: () => {
								this.#settingsOpen = !open;
								this.#settingsProblem = undefined;
								this.update();
							},
						},
						icon("more"),
					)
				: null,
		]);
	}

	#drawGoal({ goal, sign, manage }: OpenThread): void {
		this.#goal.hidden = goal === undefined;
		if (goal === undefined || this.#editing) return;
		const change = manage?.everything ? manage.change : undefined;
		this.#draw(this.#goal, [goal, sign, Boolean(change)], () => [
			h("p", null, goal, sign ? h("span", null, t("Reached when: {sign}", { sign })) : null),
			change
				? h(
						"button",
						{
							type: "button",
							class: "icon-button",
							"aria-label": t("Change the goal"),
							title: t("Change the goal"),
							onclick: () => this.#editGoal(goal, change),
						},
						icon("edit"),
					)
				: null,
		]);
	}

	#editGoal(goal: string, change: ManageThread["change"]): void {
		this.#editing = true;
		const input = h("textarea", { rows: 2, maxLength: THREAD_LIMITS.goalChars, "aria-label": t("The goal") });
		input.value = goal;
		const problem = h("span", { class: "thread-goal-problem", role: "alert" });
		const done = () => {
			this.#editing = false;
			this.#drawn.delete(this.#goal);
			this.update();
			this.#goal.querySelector("button")?.focus();
		};
		const save = async () => {
			const says = input.value.trim();
			if (!says || says === goal) {
				done();
				return;
			}
			press.disabled = true;
			const refused = await change({ goal: says });
			press.disabled = false;
			if (refused) problem.textContent = refused;
			else done();
		};
		const press = button(t("Save"), () => void save(), { small: true, primary: true });
		input.addEventListener("keydown", (event) => {
			if (event.key === "Escape") done();
			else if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
				event.preventDefault();
				void save();
			}
		});
		this.#goal.replaceChildren(input, press, button(t("Cancel"), done, { small: true }), problem);
		input.focus();
		input.select();
	}

	async #manage(manage: ManageThread, change: ThreadChange): Promise<void> {
		this.#settings.inert = true;
		this.#settingsProblem = await manage.change(change);
		this.#settings.inert = false;
		if (!this.#settingsProblem && change.state === "ended") this.#settingsOpen = false;
		this.#drawn.delete(this.#settings);
		this.update();
	}

	#drawSettings({ title, manage }: OpenThread): void {
		const shown = this.#settingsOpen && manage !== undefined;
		this.#settings.hidden = !shown;
		if (!shown) return;
		const { everything, state, carries } = manage;
		const ending = this.#sure === "end";
		this.#settings.setAttribute("aria-label", t("Settings of this thread"));
		this.#draw(this.#settings, [title, everything, state, carries, ending, this.#settingsProblem], () => {
			const name = h("input", { maxLength: THREAD_LIMITS.nameChars, "aria-label": t("Name"), value: title });
			return [
				everything
					? h(
							"form",
							{
								class: "thread-name",
								onsubmit: (event: SubmitEvent) => {
									event.preventDefault();
									const says = name.value.trim();
									if (says && says !== title) void this.#manage(manage, { name: says });
								},
							},
							h("span", null, t("Name")),
							name,
							h("button", { type: "submit", class: "btn btn-small" }, t("Save")),
						)
					: null,
				everything
					? h(
							"fieldset",
							{ class: "thread-carries" },
							h("legend", null, t("What it remembers")),
							THREAD_CARRIES.map((choice) => {
								const words = carriesWords(choice);
								return h(
									"label",
									null,
									h("input", {
										type: "radio",
										name: "thread-carries",
										checked: choice === carries,
										onchange: () => void this.#manage(manage, { carries: choice }),
									}),
									h("span", null, h("strong", null, words.name), h("span", null, words.says)),
								);
							}),
						)
					: null,
				h(
					"div",
					{ class: "thread-settings-acts" },
					state === "at_work"
						? button(t("Pause it"), () => void this.#manage(manage, { state: "paused" }), { small: true })
						: button(t("Let it go on"), () => void this.#manage(manage, { state: "at_work" }), { small: true }),
					button(
						ending ? t("End it for good?") : t("End it"),
						() => this.#press("end", true, () => void this.#manage(manage, { state: "ended" })),
						{ small: true, danger: ending },
					),
				),
				this.#settingsProblem ? h("p", { role: "alert" }, this.#settingsProblem) : null,
			];
		});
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
		this.#tabs.replaceChildren(choice("talk", t("Conversation")), choice("made", t("What it has made")));
		if (focused) this.#tabs.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus();
	}

	#press(key: string, needsSure: boolean, act: () => void): void {
		clearTimeout(this.#sureTimer);
		if (!needsSure || this.#sure === key) {
			this.#sure = undefined;
			act();
			this.update();
			return;
		}
		this.#sure = key;
		this.#sureTimer = setTimeout(() => {
			this.#sure = undefined;
			this.update();
		}, SURE_MS);
		this.update();
	}

	#drawCards({ yes, found }: OpenThread): void {
		const sure = yes.find((ask) => ask.key === this.#sure)?.key;
		const key = yes.length || found ? [yes, found, sure, yes.map((ask) => Boolean(ask.askForChange))] : undefined;
		this.#draw(this.#source.cards, key, () => [
			found ? foundCard(found) : null,
			...yes.map((ask) => this.#yes(ask, sure === ask.key)),
		]);
	}

	#yes(ask: AskedYes, sure: boolean): HTMLElement {
		return h(
			"section",
			{ class: "thread-yes", "aria-label": ask.thing ? `${ask.thing}: ${ask.asks}` : ask.asks },
			ask.thing ? h("span", { class: "thread-yes-thing" }, ask.thing) : null,
			h("h3", null, ask.asks),
			ask.covers ? h("p", { class: "thread-yes-covers" }, ask.covers) : null,
			ask.changes.map((change) =>
				h(
					"p",
					{ class: "thread-yes-change" },
					h("strong", null, change.title),
					change.says ? h("span", null, change.says) : null,
					change.seen ? h("span", { class: "thread-yes-piece-seen" }, change.seen) : null,
				),
			),
			ask.tried
				? h(
						"div",
						{ class: "thread-yes-seen" },
						h("strong", null, ask.tried.result),
						ask.tried.saw.map((saw) => h("p", null, saw)),
					)
				: null,
			ask.may
				? h(
						"div",
						{ class: "thread-yes-acts" },
						button(ask.yes, () => ask.say(true), { primary: true, disabled: ask.busy }),
						ask.askForChange
							? button(t("Ask for a change"), () => ask.askForChange?.(), { disabled: ask.busy })
							: null,
						button(
							sure ? (ask.discards ?? t("Discard it for good?")) : t("No, discard it"),
							() => this.#press(ask.key, true, () => ask.say(false)),
							{ disabled: ask.busy, danger: sure },
						),
					)
				: h("p", { class: "thread-yes-may" }, t("It waits for somebody who may say yes to this.")),
			ask.problem ? h("p", { class: "thread-yes-problem", role: "alert" }, ask.problem) : null,
			ask.problem && ask.way ? h("a", { class: "thread-yes-way", href: ask.way.href }, ask.way.label) : null,
		);
	}

	#drawThings(things: readonly MadeThing[]): void {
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
				card = { el, view, rest, key: "", stop: new AbortController() };
				this.#cards.set(thing.id, card);
			}
			if (this.#things.children[index] !== card.el)
				this.#things.insertBefore(card.el, this.#things.children[index] ?? null);
			this.#drawThing(card, thing);
		});
	}

	#act(key: string, act: PressThing): HTMLButtonElement {
		const sure = this.#sure === key;
		return button(
			sure && act.sure ? act.sure : act.label,
			() => this.#press(key, act.sure !== undefined, () => act.press()),
			{ small: true, disabled: act.busy, danger: sure && act.sure !== undefined },
		);
	}

	#drawThing(card: ThingCard, thing: MadeThing): void {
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
		const sure = [`live:${thing.id}`, ...thing.changes.map((change) => change.id)].find((key) => key === this.#sure);
		const { title, href, changes, act, problem } = thing;
		this.#draw(card.rest, [title, href, view?.caption, changes, act, problem, sure], () => [
			h(
				"div",
				{ class: "thread-thing-line" },
				h("a", { href, draggable: "false" }, title),
				view?.caption ? h("span", null, view.caption) : null,
				act ? this.#act(`live:${thing.id}`, act) : null,
			),
			problem ? h("p", { class: "thread-yes-problem", role: "alert" }, problem) : null,
			h(
				"ul",
				null,
				changes.map((change) =>
					h(
						"li",
						null,
						h("strong", null, change.title),
						h("span", null, change.state),
						change.says ? h("p", null, change.says) : null,
						change.act ? this.#act(change.id, change.act) : null,
					),
				),
			),
		]);
	}
}
