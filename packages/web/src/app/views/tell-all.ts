import type { StandingWord, StandingWords } from "@qorpera/contracts";
import { button, h } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";
import { clockWords } from "../company-words.ts";
import { surePress } from "./sure-press.ts";

const BACK_SHOWN_MS = 24 * 60 * 60_000;

function heardWords({ heard, of }: StandingWord): string {
	if (of === 0) return t("No agent works here now.");
	if (heard === 0) return t("Nobody has heard it yet");
	return heard === of
		? t("All {count} have heard it", { count: of })
		: t("Heard by {heard} of {count}", { heard, count: of });
}

export class TellAll {
	readonly el = h("section", { class: "tell-all", hidden: true });
	readonly #mine: (name: string) => boolean;
	readonly #takeBack: (wordId: string) => Promise<string | undefined>;
	#key = "";

	constructor(mine: (name: string) => boolean, takeBack: (wordId: string) => Promise<string | undefined>) {
		this.#mine = mine;
		this.#takeBack = takeBack;
	}

	update(view: StandingWords | undefined, now: number): void {
		const back = (view?.takenBack ?? []).filter(
			(word) => word.takenBack && now - Date.parse(word.takenBack.at) < BACK_SHOWN_MS,
		);
		const shown = [...(view?.words ?? [])].reverse();
		this.el.hidden = shown.length + back.length === 0;
		const key = JSON.stringify([
			...[...shown, ...back].map((word) => [word, this.#mine(word.by), clockWords(word.at, now)]),
		]);
		if (key === this.#key) return;
		this.#key = key;
		const open = new Set(
			[...this.el.querySelectorAll<HTMLDetailsElement>("details[open]")].map((item) => item.dataset.word),
		);
		this.el.replaceChildren(
			...shown.map((word) => this.#row(word, now, open.has(word.wordId))),
			...back.map((word) => this.#row(word, now, open.has(word.wordId))),
		);
	}

	#row(word: StandingWord, now: number, open: boolean): HTMLElement {
		const time = clockWords(word.at, now);
		const problem = h("p", { role: "status" });
		const said = this.#mine(word.by)
			? t("You told everybody {time}: “{words}”", { time, words: word.says })
			: t("{name} told everybody {time}: “{words}”", { name: word.by, time, words: word.says });
		return h(
			"details",
			{ "data-word": word.wordId, open },
			h("summary", null, h("strong", null, said), h("small", null, heardWords(word))),
			h(
				"p",
				null,
				word.takenBack
					? word.takenBack.left
						? t("{name} has left the company, so it no longer holds.", { name: word.takenBack.by })
						: t("It was taken back {time}. {count} have been told that.", {
								time: clockWords(word.takenBack.at, now),
								count: word.heard,
							})
					: t("It stands until somebody takes it back. Each agent hears it when it works next."),
			),
			word.mayTakeBack && !word.takenBack
				? surePress(
						{
							label: t("It no longer holds"),
							sure: t("Tell everybody that it no longer holds?"),
							busy: false,
							press: () =>
								void this.#takeBack(word.wordId).then((says) => {
									if (says) problem.textContent = says;
								}),
						},
						{ small: true },
					)
				: null,
			problem,
		);
	}
}

export function tellAllPress(press: () => void): HTMLButtonElement {
	return button(t("Tell everybody"), press);
}
