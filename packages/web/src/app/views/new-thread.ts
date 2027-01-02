import type { StandingWord } from "@qorpera/contracts";
import { THREAD_LIMITS } from "@qorpera/contracts";
import { describeError } from "../../cloud/client.ts";
import { h, icon } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";
import type { Threads } from "../threads.ts";
import { everybodyKnows } from "./everybody-dialog.ts";
import type { ThreadPageNavigation } from "./thread-page.ts";

export class NewThread {
	readonly el: HTMLElement;
	readonly #input = h("textarea", { rows: 3, maxLength: THREAD_LIMITS.goalChars, id: "new-thread-goal" });
	readonly #start = h("button", { type: "submit", class: "btn btn-primary" }, t("Start the agent"));
	readonly #problem = h("p", { class: "new-thread-problem", role: "alert" });
	#clientId = crypto.randomUUID();
	#starting = false;

	constructor(
		threads: Threads,
		started: (threadId: string) => void,
		navigation?: ThreadPageNavigation,
		knows: readonly StandingWord[] = [],
	) {
		this.#input.value = threads.startDraft;
		const sync = () => {
			this.#start.disabled = this.#starting || !this.#input.value.trim();
		};
		const start = async () => {
			if (this.#starting || !this.#input.value.trim()) return;
			this.#starting = true;
			this.#problem.textContent = "";
			sync();
			try {
				const thread = await threads.start(this.#clientId, this.#input.value);
				started(thread.threadId);
			} catch (error) {
				this.#problem.textContent = describeError(error);
			} finally {
				this.#starting = false;
				sync();
			}
		};
		this.#input.addEventListener("input", () => {
			threads.startDraft = this.#input.value;
			this.#clientId = crypto.randomUUID();
			sync();
		});
		this.#input.addEventListener("keydown", (event) => {
			if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
			event.preventDefault();
			void start();
		});
		const mayStart = threads.state.view?.mayStart === true;
		this.el = h(
			"section",
			{ class: "page thread-page new-thread" },
			h(
				"button",
				{
					type: "button",
					class: "icon-button mobile-navigation-toggle",
					"aria-label": t("Company navigation"),
					"aria-controls": "company-navigation",
					onclick: () => navigation?.toggle(),
				},
				icon("navigation"),
			),
			mayStart
				? h(
						"form",
						{
							onsubmit: (event: SubmitEvent) => {
								event.preventDefault();
								void start();
							},
						},
						h("label", { for: "new-thread-goal" }, t("What should it care about?")),
						this.#input,
						h(
							"p",
							null,
							t(
								"One or two sentences. It works on this by itself until you end it, and asks when it needs you.",
							),
							everybodyKnows(knows),
						),
						this.#problem,
						this.#start,
					)
				: h("p", { class: "thread-page-nothing" }, t("You cannot start agents in this company.")),
		);
		sync();
	}

	focus(): void {
		this.#input.focus();
	}
}
