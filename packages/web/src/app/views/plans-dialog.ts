import type { AgentAtWork } from "../../cloud/agents-use.ts";
import type { WebClaudeLogin, WebClaudeLogins } from "../../cloud/native-subscription.ts";
import { button, h, icon } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";
import { length, whenWords } from "../company-words.ts";

export interface PlansHost {
	read(signal: AbortSignal): Promise<WebClaudeLogins>;
	atWork(signal: AbortSignal): Promise<readonly AgentAtWork[]>;
	agentHref(threadId: string): string;
	manage(): void;
}

function usedWords(login: WebClaudeLogin, now: number): string {
	if (login.needsSignIn) return t("It is signed out. Sign in again for agents to use it.");
	const week = login.usage?.windows.find((window) => window.id === "seven_day");
	const until = login.usedUpUntil ?? week?.resetAt;
	const again = until ? t("It starts afresh {time}.", { time: whenWords(until, now) }) : "";
	if (login.usedUpUntil) return [t("It is used up."), again].filter(Boolean).join(" ");
	if (!week) return t("How much is used is not known yet.");
	return [t("{percent}% of this week is used.", { percent: Math.round(week.usedPercent) }), again]
		.filter(Boolean)
		.join(" ");
}

function planRow(login: WebClaudeLogin, now: number): HTMLElement {
	const week = login.usage?.windows.find((window) => window.id === "seven_day");
	const used = login.usedUpUntil ? 100 : week?.usedPercent;
	return h(
		"li",
		null,
		h("strong", null, login.providerAccountEmail ?? t("A Claude plan")),
		h("p", null, usedWords(login, now)),
		used === undefined || login.needsSignIn
			? null
			: h(
					"span",
					{ class: used >= 90 ? "plans-bar is-low" : "plans-bar", "aria-hidden": "true" },
					h("i", { style: `width:${Math.min(100, Math.max(0, used))}%` }),
				),
	);
}

export class PlansDialog {
	readonly el: HTMLDialogElement;
	readonly #host: PlansHost;
	readonly #list = h("ul", { class: "plans-list" });
	readonly #says = h("p", { role: "status" });
	readonly #work = h("section", { class: "plans-work", hidden: true });
	readonly #abort = new AbortController();

	constructor(host: PlansHost) {
		this.#host = host;
		this.el = h(
			"dialog",
			{ class: "feedback-dialog plans-dialog", "aria-label": t("Claude plans"), "aria-modal": "true" },
			h(
				"header",
				null,
				h("h2", null, t("Claude plans")),
				h(
					"button",
					{ type: "button", class: "icon-button", "aria-label": t("Close"), onclick: () => this.close() },
					icon("close"),
				),
			),
			this.#says,
			this.#list,
			this.#work,
			h(
				"footer",
				null,
				button(t("Change them"), () => {
					this.close();
					host.manage();
				}),
			),
		) as HTMLDialogElement;
		this.el.addEventListener("close", () => this.#gone());
		this.el.addEventListener("click", (event) => {
			if (event.target === this.el) this.close();
		});
	}

	async open(): Promise<void> {
		document.body.append(this.el);
		this.el.showModal();
		this.#says.textContent = t("Reading how much is used.");
		void this.#readWork();
		try {
			const { logins } = await this.#host.read(this.#abort.signal);
			const plans = logins.filter((login) => login.kind !== "api_key");
			this.#says.textContent = plans.length ? "" : t("No Claude plan is connected yet.");
			this.#says.hidden = plans.length > 0;
			this.#list.replaceChildren(...plans.map((login) => planRow(login, Date.now())));
		} catch {
			if (!this.#abort.signal.aborted)
				this.#says.textContent = t("The plans could not be read just now. Try again shortly.");
		}
	}

	async #readWork(): Promise<void> {
		let agents: readonly AgentAtWork[];
		try {
			agents = await this.#host.atWork(this.#abort.signal);
		} catch {
			return;
		}
		if (this.#abort.signal.aborted || !agents.length) return;
		this.#work.replaceChildren(
			h("h3", null, t("Most at work in the last 7 days")),
			h(
				"ul",
				null,
				agents.map((agent) =>
					h(
						"li",
						null,
						h("a", { href: this.#host.agentHref(agent.threadId), onclick: () => this.close() }, agent.name),
						h("span", null, [length(agent.seconds), agent.ended ? t("ended") : ""].filter(Boolean).join(" · ")),
					),
				),
			),
			h("p", null, t("How much of a plan each one used is not known. Longer at work is usually more.")),
		);
		this.#work.hidden = false;
	}

	close(): void {
		if (this.el.open) this.el.close();
		else this.#gone();
	}

	#gone(): void {
		this.#abort.abort();
		this.el.remove();
	}
}
