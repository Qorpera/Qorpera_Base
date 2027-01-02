import { type StandingWord, THREAD_LIMITS } from "@qorpera/contracts";
import { button, h, icon } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";
import { clockWords } from "../company-words.ts";
import type { Everybody } from "../everybody.ts";
import { surePress } from "./sure-press.ts";

const BACK_SHOWN_MS = 24 * 60 * 60_000;

export interface EverybodyHost {
	readonly everybody: Everybody;
	mine(name: string): boolean;
}

function heardWords({ heard, of }: StandingWord): string {
	if (of === 0) return t("No agent works here now.");
	if (heard === 0) return t("Nobody has heard it yet");
	return heard === of
		? t("All {count} have heard it", { count: of })
		: t("Heard by {heard} of {count}", { heard, count: of });
}

function saidWords(word: StandingWord, mine: boolean, now: number): string {
	const time = clockWords(word.at, now);
	return mine ? t("You said it {time}", { time }) : t("{name} said it {time}", { name: word.by, time });
}

export function everybodyKnows(words: readonly StandingWord[]): HTMLElement | null {
	if (!words.length) return null;
	return h(
		"section",
		{ class: "everybody-knows" },
		h("h2", null, t("It knows this from the start")),
		h("ul", null, ...words.map((word) => h("li", null, word.says))),
	);
}

export class EverybodyDialog {
	readonly el: HTMLDialogElement;
	readonly #host: EverybodyHost;
	readonly #stop = new AbortController();
	readonly #list = h("ul", { class: "everybody-list" });
	readonly #new = h("textarea", { rows: 2, maxLength: THREAD_LIMITS.standingChars, id: "everybody-new" });
	readonly #tell = h("button", { type: "submit", class: "btn btn-primary" }, t("Tell everybody"));
	readonly #who = h("p", { class: "everybody-who" });
	readonly #problem = h("p", { role: "alert" });
	readonly #form: HTMLFormElement;
	#writing: string | undefined;
	#busy = false;
	#shown = "";

	constructor(host: EverybodyHost) {
		this.#host = host;
		this.#form = h(
			"form",
			{
				onsubmit: (event: SubmitEvent) => {
					event.preventDefault();
					void this.#say();
				},
			},
			h("label", { for: "everybody-new" }, t("Write something all of them must know")),
			this.#new,
			this.#who,
			this.#tell,
		);
		this.el = h(
			"dialog",
			{
				class: "feedback-dialog plans-dialog everybody-dialog",
				"aria-label": t("What everybody knows"),
				"aria-modal": "true",
			},
			h(
				"header",
				null,
				h("h2", null, t("What everybody knows")),
				h(
					"button",
					{ type: "button", class: "icon-button", "aria-label": t("Close"), onclick: () => this.close() },
					icon("close"),
				),
			),
			this.#form,
			this.#problem,
			this.#list,
		) as HTMLDialogElement;
		this.#new.addEventListener("input", () => this.#sync());
		this.el.addEventListener("close", () => this.#gone());
		this.el.addEventListener("click", (event) => {
			if (event.target === this.el) this.close();
		});
		this.#stop.signal.addEventListener(
			"abort",
			host.everybody.store.subscribe(() => this.update()),
			{ once: true },
		);
	}

	open(): void {
		document.body.append(this.el);
		this.update();
		this.el.showModal();
		if (!this.#form.hidden) this.#new.focus();
		void this.#host.everybody.refresh();
	}

	close(): void {
		if (this.el.open) this.el.close();
		else this.#gone();
	}

	#gone(): void {
		this.#stop.abort();
		this.el.remove();
	}

	#sync(): void {
		this.#tell.disabled = this.#busy || !this.#new.value.trim();
	}

	async #act(act: () => Promise<string | undefined>): Promise<boolean> {
		if (this.#busy) return false;
		this.#busy = true;
		this.#problem.textContent = "";
		this.#sync();
		const problem = await act();
		this.#busy = false;
		this.#problem.textContent = problem ?? "";
		this.#sync();
		this.update();
		return !problem;
	}

	async #say(): Promise<void> {
		const says = this.#new.value.trim();
		if (says && (await this.#act(() => this.#host.everybody.say(says)))) {
			this.#new.value = "";
			this.#sync();
		}
	}

	update(): void {
		if (this.#stop.signal.aborted) return;
		const view = this.#host.everybody.state.view;
		const now = Date.now();
		this.#form.hidden = view?.maySay !== true;
		const agents = view?.words[0]?.of ?? this.#host.everybody.agents();
		this.#who.textContent =
			agents === 1
				? t("Your 1 agent, and those who come later. Not customers.")
				: t("Your {count} agents, and those who come later. Not customers.", { count: agents });
		const back = (view?.takenBack ?? []).filter(
			(word) => word.takenBack && now - Date.parse(word.takenBack.at) < BACK_SHOWN_MS,
		);
		const words = [...(view?.words ?? [])].reverse();
		const key = JSON.stringify([
			words,
			back,
			this.#writing,
			this.#busy,
			[...words, ...back].map((word) => clockWords(word.at, now)),
		]);
		if (key === this.#shown) return;
		const midway = this.#writing !== undefined && this.#list.querySelector("form") !== null;
		if (midway && this.#shown && words.some((word) => word.wordId === this.#writing)) return;
		this.#shown = key;
		const open = new Set(
			[...this.#list.querySelectorAll<HTMLDetailsElement>("details[open]")].map((item) => item.dataset.word),
		);
		this.#list.replaceChildren(
			...(words.length || back.length
				? [...words, ...back].map((word) => this.#row(word, now, open.has(word.wordId)))
				: [h("li", null, h("p", null, view ? t("Nothing stands yet.") : t("Reading what stands.")))]),
		);
	}

	#write(wordId: string | undefined): void {
		this.#writing = wordId;
		this.#shown = "";
		this.update();
		if (wordId) this.#list.querySelector<HTMLTextAreaElement>("textarea")?.focus();
	}

	#row(word: StandingWord, now: number, open: boolean): HTMLElement {
		const over = word.takenBack;
		const names = (heard: boolean) => word.threads.filter((thread) => thread.heard === heard).map(({ name }) => name);
		const correcting = this.#writing === word.wordId;
		const field = h("textarea", {
			rows: 2,
			maxLength: THREAD_LIMITS.standingChars,
			"aria-label": t("What is right instead"),
		});
		field.value = word.says;
		return h(
			"li",
			{ class: over ? "is-over" : "" },
			correcting
				? h(
						"form",
						{
							onsubmit: (event: SubmitEvent) => {
								event.preventDefault();
								const says = field.value.trim();
								if (!says || says === word.says) return;
								void this.#act(() => this.#host.everybody.correct(word.wordId, says)).then((done) => {
									if (done) this.#write(undefined);
								});
							},
						},
						field,
						h("p", null, t("What stood before falls, and this stands instead. Everybody is told both.")),
						h(
							"div",
							{ class: "letter-acts" },
							h(
								"button",
								{ type: "submit", class: "btn btn-small btn-primary", disabled: this.#busy },
								t("Put this instead"),
							),
							button(t("Cancel"), () => this.#write(undefined), { small: true }),
						),
					)
				: h("p", { class: "everybody-says" }, word.says),
			h(
				"details",
				{ "data-word": word.wordId, open },
				h(
					"summary",
					null,
					[
						saidWords(word, this.#host.mine(word.by), now),
						over
							? over.left
								? t("{name} has left the company, so it no longer holds.", { name: over.by })
								: t("No longer holds since {time}", { time: clockWords(over.at, now) })
							: heardWords(word),
					].join(" · "),
				),
				names(true).length ? h("p", null, t("Heard by: {names}", { names: names(true).join(", ") })) : null,
				names(false).length
					? h(
							"p",
							null,
							t("Not yet: {names}. They hear it when they work next.", { names: names(false).join(", ") }),
						)
					: null,
			),
			word.mayTakeBack && !over && !correcting
				? h(
						"div",
						{ class: "letter-acts" },
						button(t("Correct it"), () => this.#write(word.wordId), { small: true, disabled: this.#busy }),
						surePress(
							{
								label: t("It no longer holds"),
								sure: t("Tell everybody that it no longer holds?"),
								busy: this.#busy,
								press: () => void this.#act(() => this.#host.everybody.takeBack(word.wordId)),
							},
							{ small: true },
						),
					)
				: null,
		);
	}
}
