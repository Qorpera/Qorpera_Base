import type { Agreement, AgreementAnswer, Agreements } from "@qorpera/contracts";
import { button, h } from "../../ui/dom.ts";
import { presentationLocale, t } from "../../ui/preferences.ts";
import { placeWords, standsWords } from "../agreement-words.ts";
import { clockWords } from "../company-words.ts";
import { surePress } from "./sure-press.ts";

const BETWEEN_ANSWERS_MS = 1_000;

export interface AgreementsHost {
	answer(agreement: Agreement, answer: AgreementAnswer, says?: string): Promise<string | undefined>;
	threadHref(threadId: string): string;
	mailbox(): string | undefined;
}

interface Card {
	readonly el: HTMLElement;
	readonly key: string;
}

export class AgreementCards {
	readonly el = h("section", { class: "agreements", hidden: true });
	readonly #title = h("h2");
	readonly #list = h("div");
	readonly #host: AgreementsHost;
	readonly #cards = new Map<string, Card>();
	readonly #resting = new Set<string>();
	#wanted: string | undefined;

	constructor(host: AgreementsHost) {
		this.#host = host;
		this.el.append(this.#title, this.#list);
	}

	show(agreementId: string | undefined): void {
		this.#wanted = agreementId;
	}

	update(view: Agreements | undefined, now: number): void {
		const standing = view?.standing ?? [];
		this.el.hidden = standing.length === 0;
		const title = t("What we have promised somebody outside");
		if (this.#title.textContent !== title) this.#title.textContent = title;
		const shown = [...standing].sort((a, b) => Number(b.needsYou) - Number(a.needsYou));
		const kept = new Set(shown.map((agreement) => agreement.agreementId));
		for (const [id, card] of this.#cards)
			if (!kept.has(id)) {
				card.el.remove();
				this.#cards.delete(id);
			}
		shown.forEach((agreement, index) => {
			const key = JSON.stringify([agreement, view?.mails, presentationLocale()]);
			let card = this.#cards.get(agreement.agreementId);
			if (card?.key !== key && !card?.el.querySelector("form")) {
				const el = this.#card(agreement, view?.mails === true, now);
				card?.el.replaceWith(el);
				card = { el, key };
				this.#cards.set(agreement.agreementId, card);
			}
			if (card && this.#list.children[index] !== card.el)
				this.#list.insertBefore(card.el, this.#list.children[index] ?? null);
		});
		const wanted = this.#wanted && this.#cards.get(this.#wanted);
		if (wanted) {
			this.#wanted = undefined;
			requestAnimationFrame(() => {
				wanted.el.scrollIntoView({ block: "center" });
				wanted.el.focus({ preventScroll: true });
			});
		}
	}

	#open(card: HTMLElement | undefined): void {
		for (const press of card?.querySelectorAll<HTMLButtonElement>("button") ?? []) press.disabled = false;
	}

	#card(agreement: Agreement, mails: boolean, now: number): HTMLElement {
		const { what, said, letter, thread, loud, nobodyAnswers, mayAnswer, state, happened } = agreement;
		const says = h("p", { role: "status" });
		const acts = h("div", { class: "letter-acts" });
		const mailbox = this.#host.mailbox();
		const answer = async (given: AgreementAnswer, words?: string) => {
			for (const press of el.querySelectorAll<HTMLButtonElement | HTMLTextAreaElement>("button, textarea"))
				press.disabled = true;
			says.textContent = t("Your answer is being sent.");
			// WHY: the next answer lies where the last one was pressed, and a second tap would take the word back.
			this.#resting.add(agreement.agreementId);
			const problem = await this.#host.answer(agreement, given, words);
			setTimeout(() => {
				this.#resting.delete(agreement.agreementId);
				this.#open(this.#cards.get(agreement.agreementId)?.el);
			}, BETWEEN_ANSWERS_MS);
			says.textContent = problem ?? "";
			el.querySelector("form")?.replaceWith(acts);
			if (problem) this.#open(el);
		};
		const cannot = () => {
			const word = h("textarea", { rows: 2, maxLength: 600, "aria-label": t("Why not? You need not say.") });
			const form = h(
				"form",
				{
					onsubmit: (event: SubmitEvent) => {
						event.preventDefault();
						void answer("cannot", word.value.trim() || undefined);
					},
				},
				h("span", null, t("Why not? You need not say.")),
				word,
				h(
					"div",
					{ class: "letter-acts" },
					h("button", { type: "submit", class: "btn btn-small btn-primary" }, t("I can not")),
					button(t("Cancel"), () => form.replaceWith(acts), { small: true }),
				),
			);
			acts.replaceWith(form);
			word.focus();
		};
		const labels: Readonly<Record<AgreementAnswer, () => HTMLElement>> = {
			seen: () =>
				button(state === "cancelled" ? t("Seen") : t("Seen, I do it"), () => void answer("seen"), {
					primary: true,
					small: true,
				}),
			cannot: () => button(t("I can not"), cannot, { small: true }),
			done: () => button(t("It is done"), () => void answer("done"), { small: true }),
			fell_through: () =>
				surePress(
					{
						label: t("It came to nothing"),
						sure: t("Say that it came to nothing?"),
						busy: false,
						press: () => void answer("fell_through"),
					},
					{ small: true },
				),
		};
		acts.append(...mayAnswer.map((given) => labels[given]()));
		if (this.#resting.has(agreement.agreementId))
			for (const press of acts.querySelectorAll<HTMLButtonElement>("button")) press.disabled = true;
		const made = happened.find(({ kind }) => kind === "made");
		const el = h(
			"article",
			{
				class: `agreement${loud ? " is-loud" : ""}${agreement.needsYou ? " is-yours" : ""}`,
				tabindex: "-1",
				"data-agreement": agreement.agreementId,
			},
			h("h3", null, what),
			h("p", { class: "agreement-when" }, placeWords(agreement)),
			agreement.with.reach ? h("p", null, agreement.with.reach) : null,
			h("p", { class: "agreement-stands" }, standsWords(agreement)),
			loud ? h("p", { class: "agreement-loud" }, t("It is a day away or less, and nobody has taken it.")) : null,
			nobodyAnswers
				? h(
						"p",
						{ class: "agreement-loud" },
						t("{name} waits for an answer, and no agent can write to them. Somebody here has to.", {
							name: agreement.with.name,
						}),
					)
				: null,
			h(
				"details",
				null,
				h("summary", null, t("Where this comes from")),
				h(
					"p",
					null,
					t("The agent “{name}” wrote it down {time}. These are its words, not those of the one outside.", {
						name: thread.name,
						time: made ? clockWords(made.at, now) : "",
					}),
				),
				...said.map((line) =>
					h("p", null, h("strong", null, `${line.by}: `), t("“{words}”", { words: line.says })),
				),
				letter
					? h(
							"p",
							null,
							t("The letter it names: {from}, “{subject}”, {time}.", {
								from: letter.from,
								subject: letter.subject ?? t("No subject"),
								time: clockWords(letter.at, now),
							}),
							mailbox ? " " : "",
							mailbox ? h("a", { href: mailbox }, t("Open the whole mailbox")) : null,
						)
					: h("p", null, t("No letter stands behind this.")),
				h("a", { href: this.#host.threadHref(thread.threadId) }, t("Open the agent")),
			),
			acts,
			says,
			mails ? null : h("p", { class: "letters-note" }, t("We do not remind you of it by mail yet.")),
		);
		return el;
	}
}
