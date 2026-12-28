import { h, icon } from "../../ui/dom.ts";
import { presentationLocale, t } from "../../ui/preferences.ts";
import type { SessionExecutionView, SessionLogin } from "./session-execution.ts";

interface LoginRenderSnapshot {
	readonly logins: readonly SessionLogin[];
	readonly disabled: boolean;
	readonly group: boolean;
	readonly onClaude: boolean;
	readonly status: string;
	readonly locale: string;
}

export class ComposerLogins {
	readonly button: HTMLButtonElement;
	readonly el: HTMLElement;
	readonly #label = h("small");
	readonly #back: HTMLButtonElement;
	readonly #list = h("div");
	readonly #scope = h("p", { class: "composer-model-scope" });
	readonly #status = h("p", { class: "composer-model-status", role: "status" });
	readonly #execution: SessionExecutionView;
	readonly #choices = new Map<string, HTMLButtonElement>();
	#returnTo: string | undefined;
	#lastRender: LoginRenderSnapshot | undefined;

	constructor(execution: SessionExecutionView, open: () => void, back: () => void) {
		this.#execution = execution;
		this.button = h(
			"button",
			{
				type: "button",
				role: "menuitem",
				"aria-haspopup": "menu",
				"aria-expanded": "false",
				hidden: true,
				onclick: open,
			},
			icon("key"),
			h("span", { class: "composer-model-label" }, t("Login"), this.#label),
			icon("chevron"),
		);
		this.#back = h("button", { type: "button", role: "menuitem", onclick: back }, icon("back"), t("Login"));
		this.el = h(
			"div",
			{ class: "composer-models composer-logins", role: "menu", "aria-label": t("Login"), hidden: true },
			this.#back,
			this.#list,
			this.#scope,
			this.#status,
		);
	}

	update(group: boolean, locked: boolean): void {
		const logins = this.#execution.logins;
		const onClaude = this.#execution.onClaude;
		const disabled = locked || this.#execution.locked;
		const status = this.#execution.error ?? "";
		const locale = presentationLocale();
		const prev = this.#lastRender;
		if (
			this.#returnTo === undefined &&
			prev &&
			prev.logins === logins &&
			prev.disabled === disabled &&
			prev.group === group &&
			prev.onClaude === onClaude &&
			prev.status === status &&
			prev.locale === locale
		)
			return;
		this.#lastRender = { logins, disabled, group, onClaude, status, locale };
		const focused = this.el.contains(document.activeElement) ? document.activeElement : null;
		const current = logins.find((login) => login.current);
		this.button.hidden = logins.length < (onClaude ? 1 : 2);
		this.button.disabled = disabled;
		this.#label.textContent = current?.account ?? "";
		this.button.setAttribute(
			"aria-label",
			current ? t("Login: {account}", { account: current.account }) : t("Login"),
		);
		const scope = onClaude
			? t("Pays for all your new Claude work, in every conversation and company.")
			: group
				? t("Pays for your messages in this group chat. Applies from your next message.")
				: t("Pays for your messages in this conversation. Applies from your next message.");
		if (this.#scope.textContent !== scope) this.#scope.textContent = scope;
		if (this.#status.textContent !== status) this.#status.textContent = status;
		for (const [connectionId, choice] of this.#choices)
			if (!logins.some((login) => login.connectionId === connectionId)) {
				choice.remove();
				this.#choices.delete(connectionId);
			}
		const choices = logins.map((login) => {
			let choice = this.#choices.get(login.connectionId);
			if (!choice) {
				choice = h(
					"button",
					{
						type: "button",
						role: "menuitemradio",
						"aria-checked": "false",
						onclick: () => this.#pick(login.connectionId),
					},
					h("span"),
					icon("check"),
				);
				this.#choices.set(login.connectionId, choice);
			}
			const name = choice.firstElementChild!;
			if (name.textContent !== login.account) name.textContent = login.account;
			choice.setAttribute("aria-checked", String(login.current));
			choice.disabled = disabled;
			return choice;
		});
		if (
			choices.length !== this.#list.children.length ||
			choices.some((choice, i) => this.#list.children[i] !== choice)
		)
			this.#list.replaceChildren(...choices);
		if (focused instanceof HTMLButtonElement && focused !== this.#back) {
			if (focused.disabled || !this.el.contains(focused)) {
				const login = [...this.#choices].find(([, choice]) => choice === focused)?.[0];
				if (login !== undefined) this.#returnTo = login;
				this.#back.focus();
			}
		} else if (this.#returnTo !== undefined && !disabled && document.activeElement === this.#back) {
			const choice = this.#choices.get(this.#returnTo);
			this.#returnTo = undefined;
			if (choice) choice.focus();
			else this.focus();
		}
	}

	focus(): void {
		this.#returnTo = undefined;
		this.el.querySelector<HTMLButtonElement>('[aria-checked="true"]:not(:disabled)')?.focus();
		if (!this.el.contains(document.activeElement)) this.#back.focus();
	}

	#pick(connectionId: string): void {
		const login = this.#execution.logins.find((item) => item.connectionId === connectionId);
		if (!login || login.current || this.button.disabled) return;
		void this.#execution.pick(connectionId);
	}
}
