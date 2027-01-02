import type { Letter, LetterRetry, Letters, LettersAskedFirst } from "../../cloud/letters.ts";
import type { RealtimeResource } from "../../cloud/realtime.ts";
import { h, icon } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";
import { clockWords } from "../company-words.ts";
import { SteadyRead } from "../steady-read.ts";
import { LetterList, type LetterOptions } from "./letters.ts";
import type { ThreadPageNavigation } from "./thread-page.ts";

export interface LettersPageHost {
	read(signal: AbortSignal): Promise<Letters>;
	answerAt(sessionId: string): string;
	answer(letter: Letter, yes: boolean, words?: string): Promise<string | undefined>;
	correct(letter: Letter, sendId: string, subject: string, text: string): Promise<string | undefined>;
	retry(letter: Letter, sendId: string, retry: LetterRetry): Promise<string | undefined>;
	askFirst(on: boolean): Promise<LettersAskedFirst>;
	mine(name: string): boolean;
	mailbox(): string | undefined;
	changed(): void;
	readonly navigation?: ThreadPageNavigation;
}

export class LettersPage {
	readonly el: HTMLElement;
	readonly #host: LettersPageHost;
	readonly #stop = new AbortController();
	readonly #read: SteadyRead<Letters>;
	readonly #waiting = new LetterList();
	readonly #rest = new LetterList();
	readonly #waits = h("section", { class: "letters-waiting", hidden: true });
	readonly #sent = h("section", null);
	readonly #waitsTitle = h("h2");
	readonly #sentTitle = h("h2");
	readonly #first = h("div", { class: "letters-first" });
	readonly #note = h("p", { class: "letters-note", role: "status" });
	#wanted: string | undefined;
	#asking = false;
	#problem = "";

	constructor(host: LettersPageHost) {
		this.#host = host;
		this.#read = new SteadyRead((signal) => host.read(signal), this.#stop.signal, {
			everyMs: 30_000,
			betweenMs: 2_000,
		});
		this.#waits.append(this.#waitsTitle, this.#waiting.el);
		this.#sent.append(this.#sentTitle, this.#note, this.#rest.el);
		this.el = h(
			"section",
			{ class: "page thread-page letters-page" },
			h(
				"header",
				{ class: "thread-page-head thing-page-head" },
				h(
					"button",
					{
						type: "button",
						class: "icon-button mobile-navigation-toggle",
						"aria-label": t("Company navigation"),
						"aria-controls": "company-navigation",
						onclick: () => host.navigation?.toggle(),
					},
					icon("navigation"),
				),
				h("h1", null, t("Letters")),
			),
			h(
				"div",
				{ class: "letters-body" },
				this.#waits,
				this.#first,
				this.#sent,
				h(
					"div",
					{ class: "letters-foot" },
					h(
						"p",
						{ class: "letters-note" },
						t("The letters from the company's own addresses stand here. What an app sends by itself does not."),
					),
					h(
						"details",
						{ class: "letters-note" },
						h("summary", null, t("What else does not stand here?")),
						h(
							"p",
							null,
							t(
								"What went out from a connected mailbox has its text there. What an agent does on a website or with a command stands here only when one of you said yes to it or its check found that it reaches outside.",
							),
						),
					),
				),
			),
		);
		this.#read.store.subscribe(() => this.update());
		this.#read.setActive(true);
		this.update();
	}

	hint(resource: RealtimeResource): void {
		if (resource === "threads") this.#read.soon();
	}

	show(letterId: string | undefined): void {
		this.#wanted = letterId;
		this.update();
	}

	dispose(): void {
		this.#stop.abort();
	}

	async #askFirst(on: boolean): Promise<void> {
		if (this.#asking) return;
		this.#asking = true;
		this.#problem = "";
		this.update();
		try {
			await this.#host.askFirst(on);
		} catch {
			this.#problem = t("It was not changed. Try again shortly.");
		} finally {
			this.#asking = false;
			await this.#read.refresh();
			this.update();
		}
	}

	update(): void {
		if (this.#stop.signal.aborted) return;
		const { view, failed } = this.#read.state;
		const now = Date.now();
		const letters = view?.letters ?? [];
		const waits = letters.filter((letter) => letter.state === "waits" || letter.retry !== null);
		const rest = letters.filter((letter) => !waits.includes(letter));
		const options: LetterOptions = {
			by: true,
			answerAt: this.#host.answerAt,
			mine: this.#host.mine,
			answer: (letter, yes, words) => this.#after(this.#host.answer(letter, yes, words)),
			retry: (letter, sendId, retry) => this.#after(this.#host.retry(letter, sendId, retry)),
			correct: (letter, sendId, subject, text) => this.#after(this.#host.correct(letter, sendId, subject, text)),
		};
		this.#waiting.update(waits, now, options);
		this.#rest.update(rest, now, options);
		this.#waits.hidden = waits.length === 0 && this.#waiting.el.childElementCount === 0;
		this.#waitsTitle.textContent = t("Needs you");
		const went = rest.filter((letter) => letter.state === "sent").length;
		this.#sentTitle.textContent =
			went === 1 ? t("1 went out in the last 30 days") : t("{count} went out in the last 30 days", { count: went });
		this.#note.textContent = !view
			? failed
				? t("The letters could not be read just now. Trying again.")
				: t("Opening the letters.")
			: view.more
				? t("Only the newest 100 stand here.")
				: "";
		this.#note.hidden = !this.#note.textContent;
		this.#drawFirst(view?.askFirst ?? null, now);
		if (this.#wanted && view) {
			const id = this.#wanted;
			this.#wanted = undefined;
			requestAnimationFrame(() => this.#waiting.open(id) || this.#rest.open(id));
		}
	}

	async #after(act: Promise<string | undefined>): Promise<string | undefined> {
		const problem = await act;
		if (!problem) this.#host.changed();
		setTimeout(() => void this.#read.refresh(), 3_000);
		return problem;
	}

	#drawFirst(first: LettersAskedFirst | null, now: number): void {
		const key = JSON.stringify([first, this.#asking, this.#problem, this.#host.mailbox()]);
		if (this.#first.dataset.shown === key) return;
		this.#first.dataset.shown = key;
		const mailbox = this.#host.mailbox();
		const said = first?.by && first.at ? { name: first.by, time: clockWords(first.at, now) } : undefined;
		this.#first.replaceChildren(
			...(first
				? [
						h(
							"label",
							null,
							h("input", {
								type: "checkbox",
								role: "switch",
								checked: first.on,
								disabled: !first.mayChange || this.#asking,
								onchange: (event: Event) =>
									void this.#askFirst((event.currentTarget as HTMLInputElement).checked),
							}),
							h("strong", null, t("Ask me before every letter")),
						),
						h(
							"p",
							null,
							first.on
								? t(
										"Every letter of an agent waits for an owner or an admin. Letters that are on their way already still go out. So does unsubscribing from a mailing list.",
									)
								: t(
										"An agent answers by itself those who wrote first, and asks before it writes to somebody new.",
									),
							said
								? ` ${first.on ? t("{name} switched it on {time}.", said) : t("{name} switched it off {time}.", said)}`
								: "",
						),
					]
				: []),
			...(this.#problem ? [h("p", { role: "alert" }, this.#problem)] : []),
			...(mailbox ? [h("a", { href: mailbox }, t("Open the whole mailbox"))] : []),
		);
	}
}
