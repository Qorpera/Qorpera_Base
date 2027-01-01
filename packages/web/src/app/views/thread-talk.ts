import { THREAD_LIMITS, type ThreadEntry, type ThreadPage } from "@qorpera/contracts";
import { button, formatPresentationDate, h, icon } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";
import { type EntryLook, entryLook, mayNotWriteWords, notHeardYet, titlesOf } from "../thread-words.ts";
import { type SentWord, type ThreadRoom, unseenWords } from "../threads.ts";
import { foundCard } from "./found-card.ts";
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
	readonly #question = h("div", { class: "thread-question" });
	readonly #doing = h("p", { class: "thread-doing", role: "status", hidden: true });
	readonly #scroll: HTMLElement;
	readonly #about = h("div", { class: "thread-about", hidden: true });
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
	#aboutResult: { readonly handInId: string; readonly title: string } | undefined;
	#opened = false;

	constructor(room: ThreadRoom) {
		this.#room = room;
		this.#scroll = h(
			"div",
			{ class: "thread-scroll", tabIndex: -1 },
			h(
				"div",
				{ class: "thread-lane" },
				this.#earlier,
				this.#log,
				this.#sent,
				this.#question,
				this.cards,
				this.#doing,
			),
		);
		this.#form = h(
			"form",
			{ class: "thread-write" },
			this.#about,
			h("div", { class: "thread-compose" }, this.#input, this.#send),
		);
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
			} else if (event.key === "Escape" && this.#aboutResult) this.askAbout(undefined);
		});
		this.#scroll.addEventListener("scroll", () => {
			if (this.#opened && this.#scroll.scrollTop < AT_TOP && room.state.earlier === "idle") void this.#readEarlier();
		});
	}

	askAbout(result: { readonly handInId: string; readonly title: string } | undefined, says?: string): void {
		this.#aboutResult = result;
		if (says && !this.#input.value.trim()) {
			this.#input.value = says;
			this.#room.draft = says;
			this.#fit();
		}
		this.#about.hidden = !result;
		this.#about.replaceChildren(
			...(result
				? [
						h("span", null, t("About {title}", { title: result.title })),
						h(
							"button",
							{
								type: "button",
								class: "icon-button",
								"aria-label": t("Write about something else"),
								onclick: () => this.askAbout(undefined),
							},
							icon("close"),
						),
					]
				: []),
		);
		this.#input.focus();
	}

	#fit(): void {
		this.#input.style.removeProperty("height");
		if (this.#input.value) this.#input.style.height = `${Math.min(this.#input.scrollHeight, TALLEST_INPUT)}px`;
	}

	#write(): void {
		const says = this.#input.value.trim();
		if (!says || !this.#room.state.page?.mayWrite) return;
		const about = this.#aboutResult;
		const asked = about ? undefined : openQuestion(this.#room.state.entries, this.#room.state.sent);
		this.#input.value = "";
		this.#room.draft = "";
		this.#fit();
		if (about) this.askAbout(undefined);
		this.#room.write(says, {
			...(about ? { handInId: about.handInId } : {}),
			...(asked ? { answers: asked.question.askId } : {}),
		});
		this.update();
		this.#toEnd();
	}

	#toEnd(): void {
		this.#scroll.scrollTop = this.#scroll.scrollHeight;
	}

	#toWhatWaits(): void {
		this.#toEnd();
		const first = this.cards.firstElementChild ?? this.#question.firstElementChild;
		if (!first) return;
		const above = first.getBoundingClientRect().top - this.#scroll.getBoundingClientRect().top - ABOVE_CARD;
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
		this.#drawQuestion(asked, page.mayWrite);
		const doing = page.thread.now === "working" ? (page.thread.doing ?? t("At work.")) : "";
		this.#doing.hidden = !doing;
		if (this.#doing.textContent !== doing) this.#doing.textContent = doing;
		this.#form.hidden = !page.mayWrite;
		this.#mayNot.hidden = page.mayWrite;
		if (!page.mayWrite) this.#mayNot.textContent = mayNotWriteWords(page);
		this.#input.placeholder = asked
			? t("Answer, or say something else")
			: page.thread.now === "working"
				? t("Say something while it works")
				: t("Say something");
		this.#input.setAttribute("aria-label", this.#input.placeholder);
		if (atEnd) this.#toEnd();
		if (!this.#opened && this.el.isConnected) {
			this.#fit();
			requestAnimationFrame(() => {
				this.#toWhatWaits();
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
		const wanted: HTMLElement[] = [];
		const kept = new Set<number>();
		for (const entry of entries) {
			const look = entryLook(entry, page, answering, titles.get(entry.seq));
			if (look.as === "none") continue;
			const mark = marks.get(entry.seq) ?? "";
			const key = JSON.stringify([look, mark]);
			let drawn = this.#drawn.get(entry.seq);
			if (drawn?.key !== key) {
				const el = this.#entry(entry, look, mark);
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

	#entry(entry: ThreadEntry, look: Exclude<EntryLook, { as: "none" }>, mark: string): HTMLElement {
		const time = formatPresentationDate(new Date(entry.at), "time");
		const seq = { "data-seq": String(entry.seq) };
		switch (look.as) {
			case "prose":
				return h("div", { class: "thread-says", title: time, ...seq }, cachedSurfaceMarkdown(look.says));
			case "bubble":
				return h(
					"div",
					{ class: "thread-word", ...seq },
					h("span", { class: "thread-who" }, look.who),
					h("p", { title: time }, look.says),
					mark ? h("span", { class: "thread-mark" }, mark) : null,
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
									? t("A stranger looked, and sees the same.")
									: t("A stranger looked, and does not see it: {saw}", { saw: found.looked.saw })
								: t("Nobody else has looked yet."),
						})
					: foundCard({ says: look.says });
				card.dataset.seq = String(entry.seq);
				return card;
			}
		}
	}

	#drawSent(sent: readonly SentWord[]): void {
		this.#redraw(this.#sent, sent, () =>
			sent.map((word) =>
				h(
					"div",
					{ class: `thread-word is-${word.state}` },
					h("p", null, word.says),
					h(
						"span",
						{ class: "thread-mark", role: word.state === "refused" ? "alert" : "status" },
						word.state === "sending"
							? t("Sending")
							: word.state === "waiting"
								? t("Not sent yet. It is tried again by itself.")
								: t("Not sent. {why}", { why: word.why ?? "" }),
					),
					word.state === "refused"
						? button(t("Edit it"), () => this.#editAgain(word.clientId), { small: true })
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
		this.#redraw(this.#question, asked && [asked.seq, asked.says, asked.question.options, mayWrite], () =>
			asked
				? [
						h(
							"section",
							{ class: "thread-ask", "aria-label": t("It asks") },
							h("div", { class: "thread-ask-text" }, cachedSurfaceMarkdown(asked.says)),
							asked.question.options.length
								? h(
										"div",
										{ class: "thread-ask-options" },
										asked.question.options.map((option, index) =>
											button(
												option,
												() => {
													this.#room.write(option, { answers: asked.question.askId });
													this.#toEnd();
												},
												{ primary: index === 0, disabled: !mayWrite },
											),
										),
									)
								: null,
						),
					]
				: [],
		);
	}
}
