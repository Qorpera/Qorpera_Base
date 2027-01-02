import { THREAD_LIMITS, type ThreadEntry, type ThreadHandIn, type ThreadPage } from "@qorpera/contracts";
import { button, h, icon } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";
import { clockWords } from "../company-words.ts";
import type { ResultCard } from "../thread.ts";
import {
	type EntryLook,
	entryLook,
	mayNotWriteWords,
	notHeardYet,
	outcomesOf,
	type Reader,
	type ThingFacts,
	titlesOf,
} from "../thread-words.ts";
import { type SentWord, type ThreadRoom, unseenWords } from "../threads.ts";
import { foundCard } from "./found-card.ts";
import { surePress } from "./sure-press.ts";
import { cachedSurfaceMarkdown } from "./surface-thread-shared.ts";

const NEAR_END = 60;
const AT_TOP = 120;
const TALLEST_INPUT = 180;
const ABOVE_CARD = 44;

type Asked = ThreadEntry & { readonly question: NonNullable<ThreadEntry["question"]> };

interface Drawn {
	readonly el: HTMLElement;
	readonly key: string;
}

export function openQuestion(entries: readonly ThreadEntry[], sent: readonly SentWord[]): Asked | undefined {
	const asked = entries
		.filter((entry): entry is Asked => entry.question !== null && entry.question.answeredBy === null)
		.at(-1);
	return asked && !sent.some((word) => word.answers === asked.question.askId && word.state !== "refused")
		? asked
		: undefined;
}

export class ThreadTalk {
	readonly el: HTMLElement;
	readonly cards = h("div", { class: "thread-cards" });
	readonly #room: ThreadRoom;
	readonly #earlier = button(t("Show earlier"), () => void this.#readEarlier(), { small: true });
	readonly #log = h("div", { class: "thread-log", role: "log", "aria-live": "polite" });
	readonly #sent = h("div", { class: "thread-sent" });
	readonly #notBegun = h("p", { class: "thread-not-begun", hidden: true });
	readonly #question = h("div", { class: "thread-question" });
	readonly #doing = h("p", { class: "thread-doing", role: "status", hidden: true });
	readonly #scroll: HTMLElement;
	readonly #input = h("textarea", {
		class: "thread-input",
		rows: 1,
		maxLength: THREAD_LIMITS.wordChars,
		autocomplete: "off",
	});
	readonly #send = h("button", { type: "submit", class: "surface-send is-ready" }, icon("send"));
	readonly #form: HTMLFormElement;
	readonly #mayNot = h("p", { class: "thread-may-not", hidden: true });
	readonly #drawn = new Map<number, Drawn>();
	readonly #keys = new Map<HTMLElement, string>();
	readonly #factsOf: (surfaceId: string) => ThingFacts;
	readonly #resultOf: (handIn: ThreadHandIn) => ResultCard | undefined;
	readonly #reader: () => Reader;
	#answering = false;
	#askShown: string | undefined;
	readonly #answer = h("textarea", { class: "thread-no-why", rows: 2, maxLength: THREAD_LIMITS.wordChars });
	#opened = false;

	constructor(
		room: ThreadRoom,
		factsOf: (surfaceId: string) => ThingFacts,
		resultOf: (handIn: ThreadHandIn) => ResultCard | undefined,
		reader: () => Reader,
	) {
		this.#room = room;
		this.#resultOf = resultOf;
		this.#reader = reader;
		this.#factsOf = factsOf;
		this.#scroll = h(
			"div",
			{ class: "thread-scroll", tabIndex: -1 },
			h(
				"div",
				{ class: "thread-lane" },
				this.#earlier,
				this.#notBegun,
				this.#log,
				this.#sent,
				this.#question,
				this.cards,
				this.#doing,
			),
		);
		this.#form = h("form", { class: "thread-write" }, h("div", { class: "thread-compose" }, this.#input, this.#send));
		this.el = h("div", { class: "thread-talk" }, this.#scroll, this.#form, this.#mayNot);
		this.#earlier.hidden = true;
		this.#form.hidden = true;
		this.#send.setAttribute("aria-label", t("Send"));
		this.#input.value = room.draft;
		this.#form.addEventListener("submit", (event) => {
			event.preventDefault();
			this.#write();
		});
		this.#input.addEventListener("input", () => {
			room.draft = this.#input.value;
			this.#fit();
		});
		this.#input.addEventListener("keydown", (event) => {
			if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
				event.preventDefault();
				this.#write();
			}
		});
		this.el.addEventListener("thread-opened", () => this.#toWhatWaits());
		this.#scroll.addEventListener("scroll", () => {
			if (this.#opened && this.#scroll.scrollTop < AT_TOP && room.state.earlier === "idle") void this.#readEarlier();
		});
	}

	#fit(): void {
		this.#input.style.removeProperty("height");
		if (this.#input.value) this.#input.style.height = `${Math.min(this.#input.scrollHeight, TALLEST_INPUT)}px`;
	}

	#write(): void {
		const says = this.#input.value.trim();
		if (!says || !this.#room.state.page?.mayWrite) return;
		this.#input.value = "";
		this.#room.draft = "";
		this.#fit();
		this.#room.write(says);
		this.update();
		this.#toWhatWasSaid();
	}

	#says(asked: Asked, says: string): void {
		this.#answering = false;
		this.#answer.value = "";
		this.#room.write(says, { answers: asked.question.askId });
		this.update();
		this.#toWhatWasSaid();
		this.#scroll.focus({ preventScroll: true });
	}

	#answerHere(answering: boolean): void {
		this.#answering = answering;
		this.update();
		if (answering) this.#answer.focus();
		else this.#question.querySelector<HTMLElement>("button:last-of-type")?.focus({ preventScroll: true });
	}

	#toEnd(): void {
		this.#scroll.scrollTop = this.#scroll.scrollHeight;
	}

	#toWhatWaits(): void {
		this.#to(this.#question.firstElementChild ?? this.cards.querySelector("[data-card]"));
	}

	landAt: string | undefined;

	toItem(item: string): void {
		const card = [...this.cards.querySelectorAll<HTMLElement>("[data-card]")].some(
			(one) => one.dataset.card === item,
		);
		this.toWhatWaits(card ? item : undefined);
	}

	toWhatWaits(key?: string): void {
		this.el.dispatchEvent(new CustomEvent("thread-show", { bubbles: true }));
		const card = key
			? [...this.cards.querySelectorAll<HTMLElement>("[data-card]")].find((item) => item.dataset.card === key)
			: (this.#question.querySelector<HTMLElement>(".thread-ask") ??
				this.cards.querySelector<HTMLElement>("[data-card]:not(.is-receipt)"));
		if (!card) return;
		this.#to(card);
		card.tabIndex = -1;
		card.focus({ preventScroll: true });
	}

	#toWhatWasSaid(): void {
		this.#to(this.#sent.lastElementChild ?? this.#log.lastElementChild);
	}

	#to(el: Element | null): void {
		this.#toEnd();
		if (!el) return;
		const above = el.getBoundingClientRect().top - this.#scroll.getBoundingClientRect().top - ABOVE_CARD;
		if (above < 0) this.#scroll.scrollTop += above;
	}

	async #readEarlier(): Promise<void> {
		const fromEnd = this.#scroll.scrollHeight - this.#scroll.scrollTop;
		await this.#room.readEarlier();
		this.update();
		this.#scroll.scrollTop = this.#scroll.scrollHeight - fromEnd;
	}

	#redraw(el: HTMLElement, key: unknown, build: () => readonly (Node | null)[]): void {
		const now = JSON.stringify(key) ?? "";
		if (this.#keys.get(el) === now) return;
		this.#keys.set(el, now);
		const presses = () => [...el.querySelectorAll<HTMLElement>("button")];
		const at = presses().indexOf(document.activeElement as HTMLElement);
		el.replaceChildren(...build().filter((child): child is Node => child !== null));
		if (at >= 0) presses()[Math.min(at, presses().length - 1)]?.focus({ preventScroll: true });
	}

	update(): void {
		const { page, entries, before, sent, earlier } = this.#room.state;
		if (!page) return;
		const { scrollHeight, scrollTop, clientHeight } = this.#scroll;
		const atEnd = !this.#opened || scrollHeight - scrollTop - clientHeight < NEAR_END;
		this.#earlier.hidden = before === null;
		this.#earlier.disabled = earlier === "reading";
		const earlierSays = earlier === "failed" ? t("The earlier part could not be read. Try again") : t("Show earlier");
		if (this.#earlier.textContent !== earlierSays) this.#earlier.textContent = earlierSays;
		const waiting = unseenWords(sent, entries);
		this.#drawLog(page, entries, waiting);
		this.#drawSent(waiting);
		const asked = openQuestion(entries, sent);
		const askId = asked?.question.askId;
		if (askId !== this.#askShown) {
			this.#askShown = askId;
			this.#answering = false;
		}
		this.#input.placeholder = asked
			? t("Say something. The question stays open.")
			: page.thread.now === "working"
				? t("Say something while it works")
				: t("Say something");
		this.#input.setAttribute("aria-label", this.#input.placeholder);
		this.#drawQuestion(asked, page.mayWrite);
		this.#notBegun.hidden = entries.length + sent.length > 0 || before !== null;
		const notBegun = page.mayWrite
			? t("It has not begun yet. You can write to it already, and it reads that first.")
			: t("It has not begun yet.");
		if (this.#notBegun.textContent !== notBegun) this.#notBegun.textContent = notBegun;
		const doing = page.thread.now === "working" ? (page.thread.doing ?? t("At work.")) : "";
		this.#doing.hidden = !doing;
		if (this.#doing.textContent !== doing) this.#doing.textContent = doing;
		this.#form.hidden = !page.mayWrite;
		this.#mayNot.hidden = page.mayWrite;
		if (!page.mayWrite) this.#mayNot.textContent = mayNotWriteWords(page);
		if (atEnd) this.#toEnd();
		if (!this.#opened && this.el.isConnected) {
			this.#fit();
			requestAnimationFrame(() => {
				if (this.landAt) this.toItem(this.landAt);
				else this.#toWhatWaits();
				this.#opened = true;
			});
		}
	}

	#marks(page: ThreadPage, entries: readonly ThreadEntry[]): ReadonlyMap<number, string> {
		const spoke = entries.filter((entry) => entry.kind === "said" && entry.from.kind === "member");
		const last = spoke.at(-1);
		const marks = new Map<number, string>();
		for (const entry of spoke)
			if (entry.seq > page.heardTo) marks.set(entry.seq, entry === last ? notHeardYet(page.thread.now) : t("Sent"));
		if (last && last.seq <= page.heardTo) marks.set(last.seq, t("Heard"));
		return marks;
	}

	#drawLog(page: ThreadPage, entries: readonly ThreadEntry[], sent: readonly SentWord[]): void {
		const answering = new Set(
			sent.flatMap((word) => (word.answers && word.state !== "refused" ? [word.answers] : [])),
		);
		const marks = this.#marks(page, entries);
		const titles = titlesOf(entries);
		const outcomes = outcomesOf(entries, page.handIns);
		const now = Date.now();
		const asked = new Map(
			entries.flatMap(({ question, says }) => (question?.answeredBy ? [[question.answeredBy, says]] : [])),
		);
		const withdrawn = new Set(entries.map((entry) => entry.withdraws));
		const toldAll = new Map(
			entries.flatMap(({ standing, says }) => (standing && !standing.over ? [[standing.wordId, says]] : [])),
		);
		const wanted: HTMLElement[] = [];
		const kept = new Set<number>();
		for (const entry of entries) {
			const outcome = outcomes.get(entry.seq);
			const result = outcome && this.#resultOf(outcome);
			const gone = entry.withdraws === null ? undefined : entries.find(({ seq }) => seq === entry.withdraws);
			const over = entry.standing?.over ? toldAll.get(entry.standing.wordId) : undefined;
			const look: EntryLook = gone
				? { as: "event", says: t("{name} took this back: “{words}”", { name: entry.from.name, words: gone.says }) }
				: over
					? { as: "event", says: t("It no longer holds for anybody: “{words}”", { words: over }) }
					: entryLook(entry, page, answering, titles.get(entry.seq), this.#factsOf, this.#reader());
			if (look.as === "none" && !result) continue;
			const mark = withdrawn.has(entry.seq) ? t("Taken back") : (marks.get(entry.seq) ?? "");
			const question = asked.get(entry.seq);
			const time = clockWords(entry.at, now);
			const key = JSON.stringify([look, mark, question, time, result]);
			let drawn = this.#drawn.get(entry.seq);
			if (drawn?.key !== key) {
				const el = result
					? this.#result(entry, result)
					: look.as === "none"
						? h("span")
						: this.#entry(entry, look, mark, question, time);
				if (drawn) drawn.el.replaceWith(el);
				drawn = { el, key };
				this.#drawn.set(entry.seq, drawn);
			}
			kept.add(entry.seq);
			wanted.push(drawn.el);
		}
		for (const [seq, drawn] of this.#drawn)
			if (!kept.has(seq)) {
				drawn.el.remove();
				this.#drawn.delete(seq);
			}
		wanted.forEach((el, index) => {
			if (this.#log.children[index] !== el) this.#log.insertBefore(el, this.#log.children[index] ?? null);
		});
	}

	#entry(
		entry: ThreadEntry,
		look: Exclude<EntryLook, { as: "none" }>,
		mark: string,
		question: string | undefined,
		time: string,
	): HTMLElement {
		const seq = { "data-seq": String(entry.seq) };
		switch (look.as) {
			case "prose":
				return h(
					"div",
					{ class: "thread-says", ...seq },
					cachedSurfaceMarkdown(look.says),
					h("time", { datetime: entry.at }, time),
				);
			case "bubble":
				return h(
					"div",
					{ class: "thread-word", ...seq },
					h("span", { class: "thread-who" }, look.who),
					question ? this.#answerTo(question) : null,
					h("p", null, look.says),
					h("span", { class: "thread-mark" }, [time, mark].filter(Boolean).join(" · ")),
				);
			case "event":
				return h(
					"p",
					{ class: `thread-event${look.good ? " is-good" : ""}`, ...seq },
					h("span", null, look.says, look.saw ? h("q", null, look.saw) : null),
					h("time", { datetime: entry.at }, time),
				);
			case "found": {
				const { found } = look;
				const card = found
					? foundCard({
							says: found.says,
							part: found.part,
							saw: found.saw,
							looked: found.looked
								? found.looked.same
									? t("Another agent looked, and sees the same.")
									: t("Another agent looked, and does not see it: {saw}", { saw: found.looked.saw })
								: t("Nobody else has looked yet."),
						})
					: foundCard({ says: look.says });
				card.dataset.seq = String(entry.seq);
				return card;
			}
		}
	}

	#result(entry: ThreadEntry, { thing, title, says, good, note, acts, href }: ResultCard): HTMLElement {
		return h(
			"section",
			{ class: "thread-outcome", "data-seq": String(entry.seq), "aria-label": `${thing}: ${title}` },
			h("span", { class: "thread-yes-thing" }, href ? h("a", { href }, thing) : thing),
			h("strong", null, title),
			h(
				"div",
				{ class: "thread-yes-state" },
				h("b", { class: good ? "is-good" : "", role: "status" }, says),
				...(acts ?? []).map((act) => surePress(act, { small: true })),
			),
			note ? h("p", { class: "thread-yes-note", role: "status" }, note) : null,
		);
	}

	#answerTo(question: string): HTMLElement {
		const first = question.trim().split("\n")[0]!;
		return h("span", { class: "thread-answers" }, t("Answer to: {question}", { question: first }));
	}

	#drawSent(sent: readonly SentWord[]): void {
		const { page } = this.#room.state;
		const questions = new Map(
			this.#room.state.entries.flatMap(({ question, says }) => (question ? [[question.askId, says]] : [])),
		);
		this.#redraw(this.#sent, [sent, page?.mayWrite], () =>
			sent.map((word) =>
				h(
					"div",
					{ class: `thread-word is-${word.state}` },
					word.answers && questions.has(word.answers) ? this.#answerTo(questions.get(word.answers)!) : null,
					h("p", null, word.says),
					h(
						"span",
						{ class: "thread-mark", role: word.state === "refused" ? "alert" : "status" },
						word.state === "sending"
							? t("Sending")
							: word.state === "waiting"
								? t("Not sent yet. It is tried again by itself.")
								: t("Not sent. {why}", {
										why: page && !page.mayWrite ? mayNotWriteWords(page) : (word.why ?? ""),
									}),
					),
					word.state === "refused"
						? h(
								"span",
								{ class: "thread-refused-acts" },
								button(t("Edit it"), () => this.#editAgain(word.clientId), { small: true }),
								button(t("Throw it away"), () => this.#room.takeBack(word.clientId), { small: true }),
							)
						: null,
				),
			),
		);
	}

	#editAgain(clientId: string): void {
		const back = this.#room.takeBack(clientId);
		if (!back) return;
		this.#input.value = [back.says, this.#input.value].filter(Boolean).join("\n\n");
		this.#room.draft = this.#input.value;
		this.#fit();
		this.#input.focus();
	}

	#drawQuestion(asked: Asked | undefined, mayWrite: boolean): void {
		const answering = this.#answering && mayWrite;
		this.#redraw(this.#question, asked && [asked.seq, asked.says, asked.question.options, mayWrite, answering], () =>
			asked
				? [
						h(
							"section",
							{ class: "thread-ask", "aria-label": t("It asks") },
							h("div", { class: "thread-ask-text" }, cachedSurfaceMarkdown(asked.says)),
							answering
								? this.#answerForm(asked)
								: h(
										"div",
										{ class: "thread-ask-options" },
										asked.question.options.map((option) =>
											button(option, () => this.#says(asked, option), {
												disabled: !mayWrite,
											}),
										),
										mayWrite
											? button(t("Answer in your own words"), () => this.#answerHere(true), {
													primary: asked.question.options.length === 0,
												})
											: null,
									),
						),
					]
				: [],
		);
	}

	#answerForm(asked: Asked): HTMLElement {
		this.#answer.setAttribute("aria-label", t("Your answer"));
		const send = () => {
			const says = this.#answer.value.trim();
			if (says) this.#says(asked, says);
			else this.#answer.focus();
		};
		this.#answer.onkeydown = (event) => {
			if (event.key === "Escape") this.#answerHere(false);
			else if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
				event.preventDefault();
				send();
			}
		};
		return h(
			"form",
			{
				class: "thread-no",
				onsubmit: (event: SubmitEvent) => {
					event.preventDefault();
					send();
				},
			},
			this.#answer,
			h(
				"div",
				{ class: "thread-ask-options" },
				h("button", { type: "submit", class: "btn btn-primary" }, t("Send the answer")),
				button(t("Cancel"), () => this.#answerHere(false)),
			),
		);
	}
}
