import { describeError } from "../../cloud/client.ts";
import type { MailChoices } from "../../cloud/mail-choices.ts";
import { button, h, notice, replace } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";

export interface MailChoicesHost {
	read(signal: AbortSignal): Promise<MailChoices | undefined>;
	choose(on: boolean): Promise<MailChoices | undefined>;
}

export class MailChoicesView {
	readonly el = h("section", { class: "settings-group", hidden: true });
	readonly #host: MailChoicesHost;
	readonly #lifetime = new AbortController();
	#choices: MailChoices | undefined;
	#busy = false;
	#problem: string | undefined;

	constructor(host: MailChoicesHost, signal: AbortSignal) {
		this.#host = host;
		if (signal.aborted) this.#lifetime.abort();
		else signal.addEventListener("abort", () => this.dispose(), { once: true, signal: this.#lifetime.signal });
		void this.refresh();
	}

	dispose(): void {
		this.#lifetime.abort();
	}

	async refresh(): Promise<void> {
		if (this.#busy) return;
		try {
			this.#choices = await this.#host.read(this.#lifetime.signal);
			this.#problem = undefined;
		} catch (error) {
			this.#problem = describeError(error);
		}
		this.#draw();
	}

	async #choose(on: boolean): Promise<void> {
		this.#busy = true;
		this.#problem = undefined;
		this.#draw();
		try {
			this.#choices = await this.#host.choose(on);
		} catch {
			this.#problem = t("It was not changed. Try again shortly.");
		}
		this.#busy = false;
		this.#draw();
		if (!this.#lifetime.signal.aborted) this.el.querySelector<HTMLElement>("[role=switch]")?.focus();
	}

	#draw(): void {
		if (this.#lifetime.signal.aborted) return;
		const choices = this.#choices;
		this.el.hidden = !choices && !this.#problem;
		if (this.el.hidden) {
			this.el.replaceChildren();
			return;
		}
		replace(
			this.el,
			h("h2", null, t("Mails from Qorpera")),
			this.#problem ? notice("danger", this.#problem) : null,
			choices
				? h(
						"div",
						{ class: "settings-rows" },
						h(
							"div",
							{ class: "settings-preference-row" },
							h(
								"div",
								{ class: "settings-copy" },
								h("span", { id: "mail-waiting-label" }, t("Mail about what waits for you")),
								h(
									"small",
									{ id: "mail-waiting-says" },
									t("At most one a day, never between 10 PM and 7 AM. It holds for all your companies."),
								),
							),
							h("button", {
								type: "button",
								role: "switch",
								class: "routine-switch",
								"aria-checked": String(choices.waiting),
								"aria-labelledby": "mail-waiting-label",
								"aria-describedby": "mail-waiting-says",
								disabled: this.#busy,
								onclick: () => void this.#choose(!choices.waiting),
							}),
						),
					)
				: button(t("Retry"), () => void this.refresh(), { small: true }),
		);
	}
}
