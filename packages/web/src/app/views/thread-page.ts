import { THREAD_CARRIES, THREAD_LIMITS, type ThreadChange } from "@qorpera/contracts";
import { reviveFigures } from "../../ui/avatar.ts";
import { button, h, icon } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";
import type { CompanyController } from "../company.ts";
import { threadHash } from "../router.ts";
import type { SentenceWords } from "../session-words.ts";
import type { MadeThing, ManageThread, OpenThread, ThreadSource } from "../thread.ts";
import { carriesWords } from "../thread-words.ts";
import { AgreementCards } from "./agreements.ts";
import { foundCard } from "./found-card.ts";
import { LetterList } from "./letters.ts";
import { sessionFigure } from "./session-list.ts";
import { surePress } from "./sure-press.ts";
import { YesCard } from "./yes-card.ts";

const FIGURE_SIZE = 30;
const SURE_MS = 10_000;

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
	readonly #letters = h("section", { class: "thread-page-letters", hidden: true });
	readonly #letterNote = h("p", { class: "thread-page-nothing", role: "status", hidden: true });
	readonly #letterList = new LetterList();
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
	readonly #ahead = h("div", { class: "thread-cards-ahead" });
	readonly #agreements = new AgreementCards({
		answer: async (agreement, answer, says) => this.#source.thread().agreements?.answer(agreement, answer, says),
		threadHref: (threadId) => threadHash(this.#company.profile.profileId, threadId),
		mailbox: () => undefined,
	});
	readonly #yes = new Map<string, YesCard>();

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
					this.#letters,
					this.#extra,
				),
			),
		);
		this.#letters.append(h("h3", null, t("Letters")), this.#letterNote, this.#letterList.el);
		this.#drawTabs("talk");
		this.el.addEventListener("thread-show", () => this.#drawTabs("talk"));
		this.#stop = source.subscribe(() => this.update());
		this.update();
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		clearTimeout(this.#sureTimer);
		this.#stop();
		for (const card of this.#cards.values()) card.stop.abort();
		for (const card of this.#yes.values()) card.dispose();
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
		this.#drawLetters(thread.letters);
		this.#draw(this.#extra, [thread.sentence, thread.nothing], () => [
			thread.sentence ? sentenceCard(thread.sentence) : null,
			thread.nothing ? h("p", { class: "thread-page-nothing" }, thread.nothing) : null,
		]);
		if (this.el.isConnected) reviveFigures(this.#head);
	}

	#drawLetters(letters: OpenThread["letters"]): void {
		this.#letters.hidden = !letters;
		if (!letters) return;
		const note = letters.problem ?? (letters.more ? t("Only the newest 100 stand here.") : "");
		this.#letterNote.hidden = !note;
		if (this.#letterNote.textContent !== note) this.#letterNote.textContent = note;
		this.#letterList.update(letters.letters, Date.now(), {
			by: false,
			answerAt: letters.answerAt,
			answer: letters.answer,
			correct: letters.correct,
			mine: letters.mine,
		});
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

	#drawHead({ title, figure, state, started, manage, pause }: OpenThread): void {
		const open = this.#settingsOpen;
		this.#draw(
			this.#head,
			[
				title,
				figure,
				state,
				Boolean(state?.go),
				pause?.label,
				pause?.busy,
				started,
				Boolean(manage),
				open,
				this.#navigation?.open(),
			],
			() => [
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
				state || pause
					? h(
							"span",
							{ class: "thread-page-now" },
							state
								? h(
										"span",
										{ class: `thread-page-state is-${state.tone}`, role: "status" },
										h("b", null, state.says),
										state.doing ? h("i", { "aria-hidden": "true" }, "·") : null,
										state.doing
											? state.go
												? h(
														"button",
														{ type: "button", title: state.doing, onclick: () => state.go?.() },
														state.doing,
													)
												: h("span", { title: state.doing }, state.doing)
											: null,
									)
								: null,
							pause ? h("span", { class: "thread-page-pause" }, surePress(pause, { small: true })) : null,
						)
					: null,
				started ? h("span", { class: "thread-page-started" }, started) : null,
				manage
					? h(
							"button",
							{
								type: "button",
								class: "icon-button thread-page-more",
								"aria-label": t("Settings of this agent"),
								title: t("Settings of this agent"),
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
			],
		);
	}

	#drawGoal({ title, goal, sign, asksGoal, manage }: OpenThread): void {
		this.#goal.hidden = goal === undefined && asksGoal === undefined;
		if (this.#goal.hidden || this.#editing) return;
		const change = manage?.everything ? manage.change : undefined;
		const repeats = goal !== undefined && goal.trim() === title.trim();
		this.#draw(this.#goal, [goal, sign, asksGoal, repeats, Boolean(change)], () => [
			h(
				"p",
				null,
				goal === undefined
					? t("It has a name, but nobody has said what it should achieve.")
					: repeats
						? null
						: h("em", { class: "thread-goal-says" }, h("b", null, t("Goal:")), " ", goal),
				sign ? h("span", null, t("Reached when: {sign}", { sign })) : null,
			),
			!change
				? null
				: goal === undefined
					? button(t("Write its goal"), () => this.#editGoal("", change), { small: true })
					: h(
							"button",
							{
								type: "button",
								class: "icon-button",
								"aria-label": t("Change the goal"),
								title: t("Change the goal"),
								onclick: () => this.#editGoal(goal, change),
							},
							icon("edit"),
						),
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
		this.#settings.setAttribute("aria-label", t("Settings of this agent"));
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
				),
				h(
					"div",
					{ class: "thread-settings-end" },
					h("p", null, t("When it ends, it works no more. What it has made stays.")),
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
				{
					type: "button",
					"aria-pressed": String(tab === name),
					onclick: () => {
						this.#drawTabs(name);
						if (name === "talk") this.#source.talk.dispatchEvent(new CustomEvent("thread-opened"));
					},
				},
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

	#drawCards({ yes, found, stands, manage, agreements }: OpenThread): void {
		const { cards } = this.#source;
		if (this.#ahead.parentElement !== cards) cards.prepend(this.#ahead);
		if (this.#agreements.el.parentElement !== cards) cards.append(this.#agreements.el);
		this.#agreements.update(agreements?.view, Date.now());
		if (agreements) this.#agreements.el.dataset.card = "agreements";
		else delete this.#agreements.el.dataset.card;
		this.#draw(this.#ahead, found || stands ? [found, stands] : undefined, () => [
			found ? foundCard(found) : null,
			stands
				? h(
						"section",
						{ class: "thread-ask", "data-card": "stands" },
						h("h3", null, stands.title),
						stands.says ? h("p", null, stands.says) : null,
						h(
							"div",
							{ class: "thread-ask-options" },
							stands.newGoal && manage?.everything
								? button(t("Give it a new goal"), () => this.#editGoal("", manage.change), { primary: true })
								: null,
							stands.acts.map((act) => surePress(act, { small: true })),
						),
					)
				: null,
		]);
		const wanted = new Set(yes.map((ask) => ask.key));
		for (const [key, card] of this.#yes)
			if (!wanted.has(key)) {
				card.dispose();
				this.#yes.delete(key);
			}
		yes.forEach((ask, index) => {
			let card = this.#yes.get(ask.key);
			if (!card) {
				card = new YesCard();
				card.el.dataset.card = ask.key;
				this.#yes.set(ask.key, card);
			}
			if (cards.children[index + 1] !== card.el) cards.insertBefore(card.el, cards.children[index + 1] ?? null);
			card.update(ask);
		});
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
		const { title, href, changes, act, problem } = thing;
		this.#draw(card.rest, [title, href, view?.caption, changes, act, problem], () => [
			h(
				"div",
				{ class: "thread-thing-line" },
				h("a", { href, draggable: "false" }, title),
				view?.caption ? h("span", null, view.caption) : null,
				act ? surePress(act, { small: true }) : null,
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
						change.note ? h("p", { class: "thread-thing-note", role: "status" }, change.note) : null,
						change.act ? surePress(change.act, { small: true }) : null,
					),
				),
			),
		]);
	}
}
