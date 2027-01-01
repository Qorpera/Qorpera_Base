import type { Letter, LetterAnswer } from "../../cloud/letters.ts";
import { button, h } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";
import { clockWords } from "../company-words.ts";

function stateWords({ state, at }: Letter, now: number): string {
	const time = clockWords(at, now);
	switch (state) {
		case "sent":
			return t("Sent {time}", { time });
		case "sending":
			return t("Is being sent");
		case "waits":
			return t("Not sent. It waits for a yes");
		case "failed":
			return t("It could not be sent");
	}
}

function answerRow({ at, from, text, cut }: LetterAnswer, now: number): HTMLElement {
	return h(
		"div",
		{ class: "letter-answer" },
		h("strong", null, t("{name} answered {time}", { name: from, time: clockWords(at, now) })),
		h("p", { class: "letter-text" }, text ?? t("The text can not be shown here.")),
		cut
			? h(
					"p",
					{ class: "letter-none" },
					t("The answer is longer than what stands here. All of it stands in the mailbox."),
				)
			: null,
	);
}

export interface LetterOptions {
	readonly by: boolean;
	answerAt(sessionId: string): string;
	answer?(letter: Letter, yes: boolean): Promise<string | undefined>;
}

function answerPresses(letter: Letter, answer: NonNullable<LetterOptions["answer"]>, elsewhere: string): HTMLElement {
	const says = h("p", { role: "status" });
	const acts = h("div", { class: "letter-acts" });
	const send = async (yes: boolean) => {
		for (const press of acts.querySelectorAll("button")) press.disabled = true;
		says.textContent = t("Your answer is being sent.");
		const problem = await answer(letter, yes);
		if (!problem) {
			acts.remove();
			says.textContent = yes ? t("You said yes. It is sent now.") : t("You said no. It is not sent.");
			return;
		}
		for (const press of acts.querySelectorAll("button")) press.disabled = false;
		says.replaceChildren(problem, " ", h("a", { href: elsewhere }, t("Open its card")));
	};
	acts.append(
		button(t("Yes, send it"), () => void send(true), { primary: true, small: true }),
		button(t("No"), () => void send(false), { small: true }),
	);
	return h("div", { class: "letter-answers" }, acts, says);
}

function letterRow(letter: Letter, now: number, { by, answerAt, answer }: LetterOptions): HTMLElement {
	const { to, cc, bcc, subject, text, cut, answers, state, answerIn } = letter;
	return h(
		"details",
		{ class: `letter is-${state}`, "data-letter": letter.letterId },
		h(
			"summary",
			null,
			h("strong", null, t("To {names}", { names: to.join(", ") })),
			h("span", null, subject === null ? t("This letter can not be read here.") : subject || t("No subject")),
			h(
				"small",
				null,
				[
					stateWords(letter, now),
					answers.length ? t("answered") : "",
					by && letter.by ? t("written by {name}", { name: letter.by }) : "",
				]
					.filter(Boolean)
					.join(" · "),
			),
		),
		h(
			"div",
			{ class: "letter-body" },
			cc.length ? h("p", { class: "letter-cc" }, t("Copy to {names}", { names: cc.join(", ") })) : null,
			bcc.length ? h("p", { class: "letter-cc" }, t("Hidden copy to {names}", { names: bcc.join(", ") })) : null,
			h(
				"p",
				{ class: "letter-text" },
				text ??
					(state === "waits"
						? t("Its text can not be read here. Look at it before you answer.")
						: t("The text is no longer kept.")),
			),
			cut && text !== null
				? h(
						"p",
						{ class: "letter-none" },
						state === "waits"
							? t("The letter is longer than what stands here. Read all of it before you answer.")
							: t("The letter is longer than what stands here."),
					)
				: null,
			state === "waits" && answerIn
				? answer && text !== null && !cut
					? answerPresses(letter, answer, answerAt(answerIn))
					: h("a", { class: "btn btn-small btn-primary", href: answerAt(answerIn) }, t("See it and answer"))
				: null,
			answers.length
				? answers.map((answer) => answerRow(answer, now))
				: state === "sent"
					? h("p", { class: "letter-none" }, t("No answer yet"))
					: null,
		),
	);
}

export class LetterList {
	readonly el = h("div", { class: "letters" });
	readonly #rows = new Map<string, { readonly el: HTMLElement; readonly key: string }>();

	update(letters: readonly Letter[], now: number, options: LetterOptions): void {
		const kept = new Set(letters.map((letter) => letter.letterId));
		for (const [id, row] of this.#rows)
			if (!kept.has(id)) {
				row.el.remove();
				this.#rows.delete(id);
			}
		letters.forEach((letter, index) => {
			const key = JSON.stringify([letter, clockWords(letter.at, now)]);
			let row = this.#rows.get(letter.letterId);
			if (row?.key !== key) {
				const el = letterRow(letter, now, options) as HTMLDetailsElement;
				if (row) {
					el.open = (row.el as HTMLDetailsElement).open;
					row.el.replaceWith(el);
				}
				row = { el, key };
				this.#rows.set(letter.letterId, row);
			}
			if (this.el.children[index] !== row.el) this.el.insertBefore(row.el, this.el.children[index] ?? null);
		});
	}
}
