import type { Letter, LetterAnswer, LetterReceived } from "../../cloud/letters.ts";
import { button, h } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";
import { clockWords } from "../company-words.ts";
import { letterWhyWords } from "../letter-words.ts";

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
	retry?(letter: Letter, sendId: string, again: boolean): Promise<string | undefined>;
	correct?(letter: Letter, sendId: string, subject: string, text: string): Promise<string | undefined>;
	mine(name: string): boolean;
}

interface Row {
	readonly el: HTMLDetailsElement;
	said(words: string): void;
}

function settling(letter: Letter, elsewhere: string | undefined, said: (words: string) => void) {
	const says = h("p", { role: "status" });
	const acts = h("div", { class: "letter-acts" });
	const box = h("div", { class: "letter-answers" }, acts, says);
	const fields = () =>
		box.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLTextAreaElement>("button, input, textarea");
	const settle = async (act: () => Promise<string | undefined>, done: string) => {
		for (const field of fields()) field.disabled = true;
		says.textContent = t("Your answer is being sent.");
		const problem = await act();
		if (!problem) {
			box.replaceChildren(says);
			says.textContent = done;
			said(done);
			box.closest("details")?.querySelector<HTMLElement>("summary")?.focus({ preventScroll: true });
			return;
		}
		for (const field of fields()) field.disabled = false;
		says.replaceChildren(problem, ...(elsewhere ? [" ", h("a", { href: elsewhere }, t("Open its card"))] : []));
	};
	return { letter, box, acts, settle, sendId: crypto.randomUUID() };
}

function retryPresses(
	letter: Letter,
	retry: NonNullable<LetterOptions["retry"]>,
	said: (words: string) => void,
): HTMLElement {
	const { box, acts, settle, sendId } = settling(letter, undefined, said);
	acts.append(
		button(t("Send it again"), () => void settle(() => retry(letter, sendId, true), t("It is being sent again.")), {
			primary: true,
			small: true,
		}),
		button(
			t("Leave it"),
			() => void settle(() => retry(letter, sendId, false), t("It was not sent, and you left it at that.")),
			{
				small: true,
			},
		),
	);
	return box;
}

function answerPresses(
	letter: Letter,
	{ answer, correct }: LetterOptions & { readonly answer: NonNullable<LetterOptions["answer"]> },
	elsewhere: string,
	said: (words: string) => void,
): HTMLElement {
	const { box, acts, settle, sendId } = settling(letter, elsewhere, said);
	const form = () => {
		const subject = h("input", {
			type: "text",
			maxLength: 200,
			value: letter.subject ?? "",
			"aria-label": t("Subject"),
		});
		const words = h("textarea", { rows: 9, "aria-label": t("The letter") });
		words.value = letter.text ?? "";
		const el = h(
			"form",
			{
				class: "letter-correct",
				onsubmit: (event: SubmitEvent) => {
					event.preventDefault();
					if (!correct || !subject.value.trim() || !words.value.trim()) return;
					void settle(
						() => correct(letter, sendId, subject.value.trim(), words.value.trim()),
						t("You changed it. It is being sent in your name."),
					);
				},
			},
			subject,
			words,
			h(
				"p",
				null,
				t(
					"It goes out in your own name, and without the line that an AI agent wrote it. The agent is told what you send instead.",
				),
			),
			h(
				"div",
				{ class: "letter-acts" },
				h("button", { type: "submit", class: "btn btn-small btn-primary" }, t("Send it as mine")),
				button(
					t("Cancel"),
					() => {
						el.replaceWith(acts);
						acts.querySelector("button")?.focus();
					},
					{ small: true },
				),
			),
		);
		acts.replaceWith(el);
		words.focus();
	};
	acts.append(
		button(t("Yes, send it"), () => void settle(() => answer(letter, true), t("You said yes. It is sent now.")), {
			primary: true,
			small: true,
		}),
		...(correct && letter.mayCorrect ? [button(t("Change it first"), form, { small: true })] : []),
		button(t("No"), () => void settle(() => answer(letter, false), t("You said no. It is not sent.")), {
			small: true,
		}),
	);
	return box;
}

function receivedRow(received: LetterReceived, now: number): HTMLElement {
	return h(
		"details",
		{ class: "letter-received" },
		h(
			"summary",
			null,
			t("It answers what {name} wrote {time}", { name: received.from, time: clockWords(received.at, now) }),
		),
		h("p", { class: "letter-text" }, received.text ?? t("The text can not be shown here.")),
		received.cut
			? h(
					"p",
					{ class: "letter-none" },
					t("The answer is longer than what stands here. All of it stands in the mailbox."),
				)
			: null,
	);
}

function letterRow(letter: Letter, now: number, options: LetterOptions): Row {
	const { by, answerAt, answer, mine } = options;
	const { to, cc, bcc, subject, text, cut, answers, state, answerIn } = letter;
	const stands = h(
		"small",
		null,
		[
			stateWords(letter, now),
			answers.length ? t("answered") : "",
			by && letter.by ? t("written by {name}", { name: letter.by }) : "",
		]
			.filter(Boolean)
			.join(" · "),
	);
	const el = h(
		"details",
		{ class: `letter is-${state}${letter.mayRetry ? " may-retry" : ""}`, "data-letter": letter.letterId },
		h(
			"summary",
			null,
			h("strong", null, t("To {names}", { names: to.join(", ") })),
			h("span", null, subject === null ? t("This letter can not be read here.") : subject || t("No subject")),
			stands,
		),
		h(
			"div",
			{ class: "letter-body" },
			h("p", { class: "letter-why" }, letterWhyWords(letter, mine, now)),
			letter.answersTo ? receivedRow(letter.answersTo, now) : null,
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
			letter.mayRetry && options.retry ? retryPresses(letter, options.retry, (words) => row.said(words)) : null,
			state === "waits" && answerIn
				? answer && text !== null && !cut
					? answerPresses(letter, { ...options, answer }, answerAt(answerIn), (words) => row.said(words))
					: h("a", { class: "btn btn-small btn-primary", href: answerAt(answerIn) }, t("See it and answer"))
				: null,
			answers.length
				? answers.map((answer) => answerRow(answer, now))
				: state === "sent"
					? h("p", { class: "letter-none" }, t("No answer yet"))
					: null,
		),
	) as HTMLDetailsElement;
	const row: Row = {
		el,
		said: (words) => {
			stands.textContent = words;
			el.classList.remove("is-waits");
		},
	};
	return row;
}

export class LetterList {
	readonly el = h("div", { class: "letters" });
	readonly #rows = new Map<string, { readonly el: HTMLElement; readonly key: string }>();

	open(letterId: string): boolean {
		const row = this.#rows.get(letterId)?.el as HTMLDetailsElement | undefined;
		if (!row) return false;
		row.open = true;
		row.scrollIntoView({ block: "center" });
		row.querySelector<HTMLElement>("summary")?.focus({ preventScroll: true });
		return true;
	}

	update(letters: readonly Letter[], now: number, options: LetterOptions): void {
		const kept = new Set(letters.map((letter) => letter.letterId));
		for (const [id, row] of this.#rows)
			if (!kept.has(id)) {
				const form = row.el.querySelector(".letter-correct");
				if (form) {
					for (const press of form.querySelectorAll<HTMLButtonElement>("button")) press.disabled = true;
					const says = row.el.querySelector(".letter-answers > [role=status]");
					if (says) says.textContent = t("Somebody has answered it meanwhile. Your words still stand here.");
					continue;
				}
				row.el.remove();
				this.#rows.delete(id);
			}
		letters.forEach((letter, index) => {
			const key = JSON.stringify([letter, clockWords(letter.at, now), letterWhyWords(letter, options.mine, now)]);
			let row = this.#rows.get(letter.letterId);
			if (row?.key !== key && !row?.el.querySelector(".letter-correct")) {
				const { el } = letterRow(letter, now, options);
				if (row) {
					el.open = (row.el as HTMLDetailsElement).open;
					row.el.replaceWith(el);
				}
				row = { el, key };
				this.#rows.set(letter.letterId, row);
			}
			if (row && this.el.children[index] !== row.el) this.el.insertBefore(row.el, this.el.children[index] ?? null);
		});
	}
}
