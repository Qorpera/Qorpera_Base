import type { HeldCheckIn, LoginTrouble, NamedLogin, WebLoginTroubles } from "../../cloud/login-troubles.ts";
import type { MemberNotification } from "../../cloud/member-notifications.ts";
import { claudeCosts } from "../../ui/claude-words.ts";
import { button, fmtTime, h } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";

const REFRESH_MS = 60_000;
const NAMES_SHOWN = 3;

const providerName = (login: NamedLogin): string => (login.provider === "chatgpt" ? "ChatGPT" : "Claude");
const loginName = (login: NamedLogin): string =>
	login.account ? `${providerName(login)} (${login.account})` : providerName(login);

export function loginTroubleText(trouble: LoginTrouble): string {
	const provider = providerName(trouble);
	const { account } = trouble;
	switch (trouble.trouble) {
		case "used_up": {
			const time = trouble.until && Date.parse(trouble.until) > Date.now() ? fmtTime(trouble.until) : undefined;
			const what = account
				? time
					? t("Your login {account} is used up until {time}.", { account, time })
					: t("Your login {account} is used up.", { account })
				: time
					? t("Your {provider} login is used up until {time}.", { provider, time })
					: t("Your {provider} login is used up.", { provider });
			return `${what} ${time ? t("The work goes on by itself then.") : t("The work goes on by itself when it resets.")}`;
		}
		case "signed_out":
			return `${account ? t("You are signed out of {provider} ({account}).", { provider, account }) : t("You are signed out of {provider}.", { provider })} ${t("Sign in again in Settings.")}`;
		case "works_again":
			return account
				? t("Your login {account} works again.", { account })
				: t("Your {provider} login works again.", { provider });
		case "refused":
			return refusedText(trouble);
	}
}

function refusedText(trouble: LoginTrouble): string {
	const provider = providerName(trouble);
	const { account, times } = trouble;
	switch (trouble.refusal) {
		case "model_not_allowed":
			return t("Your Claude organisation does not allow the model your check-ins use. Ask its admin to allow it.");
		case "key_no_access":
			return t("Your Claude API key can't use the model your check-ins use. Check at Anthropic what it may use.");
		case "organisation_settings":
			return t("Your Claude organisation's settings do not allow Claude to work here. Ask its admin.");
	}
	const what =
		times > 1
			? account
				? t("{provider} refused your login {account} {count} times.", { provider, account, count: times })
				: t("{provider} refused your login {count} times.", { provider, count: times })
			: account
				? t("{provider} refused your login {account}.", { provider, account })
				: t("{provider} refused your login.", { provider });
	return `${what} ${t("Your subscription may have ended.")}`;
}

function companies(checkIns: readonly HeldCheckIn[]): string {
	const names = [...new Set(checkIns.map((item) => item.company))];
	const shown = names.slice(0, NAMES_SHOWN).join(", ");
	return names.length > NAMES_SHOWN
		? t("{names} and {count} more", { names: shown, count: names.length - NAMES_SHOWN })
		: shown;
}

export function heldText(checkIns: readonly HeldCheckIn[]): string {
	const stopped = checkIns.filter((item) => item.stopped);
	const next = checkIns.filter((item) => !item.stopped);
	return [
		stopped.length > 0 && t("Stopped: {names}.", { names: companies(stopped) }),
		next.length > 0 && t("Next to stop: {names}.", { names: companies(next) }),
	]
		.filter(Boolean)
		.join(" ");
}

interface Choice {
	readonly login: NamedLogin;
	readonly automationIds: readonly string[];
}

export function choices(trouble: LoginTrouble): readonly Choice[] {
	const found = new Map<string, { login: NamedLogin; automationIds: string[] }>();
	for (const item of trouble.checkIns)
		for (const login of item.offers) {
			const choice = found.get(login.login) ?? { login, automationIds: [] };
			choice.automationIds.push(item.automationId);
			found.set(login.login, choice);
		}
	return [...found.values()].sort((a, b) => b.automationIds.length - a.automationIds.length);
}

export class LoginLine {
	readonly el = h("section", { class: "login-lines", "aria-label": t("Your logins"), hidden: true });
	readonly #client: WebLoginTroubles;
	readonly #openSubscriptions: () => void;
	readonly #onChange: (() => void) | undefined;
	readonly #lifetime = new AbortController();
	#troubles: readonly LoginTrouble[] = [];
	#told = false;
	#open = new Set<string>();
	#problem: { login: string; text: string } | undefined;
	#busy = false;
	#reading = false;
	#timer: ReturnType<typeof setInterval> | undefined;
	#drawn = "";

	constructor(client: WebLoginTroubles, signal: AbortSignal, openSubscriptions: () => void, onChange?: () => void) {
		this.#client = client;
		this.#openSubscriptions = openSubscriptions;
		this.#onChange = onChange;
		if (signal.aborted) {
			this.dispose();
			return;
		}
		const listens = { signal: this.#lifetime.signal };
		signal.addEventListener("abort", () => this.dispose(), { once: true, ...listens });
		window.addEventListener("focus", () => void this.refresh(), listens);
		window.addEventListener("online", () => void this.refresh(), listens);
		this.#timer = setInterval(() => void this.refresh(), REFRESH_MS);
		void this.refresh();
	}

	covers(item: MemberNotification): boolean {
		const { subject } = item;
		if (!this.#told) return false;
		if (subject.schema === "claude-routine-waits") return subject.automation && subject.claude !== "off";
		return (
			subject.schema === "routine-needs-model-account" &&
			subject.refused === true &&
			this.#troubles.some((trouble) => trouble.checkIns.some((row) => row.routineId === subject.routineId))
		);
	}

	async refresh(): Promise<void> {
		if (this.#lifetime.signal.aborted || this.#busy || this.#reading || document.visibilityState === "hidden") return;
		this.#reading = true;
		try {
			const troubles = await this.#client.list(this.#lifetime.signal);
			if (this.#lifetime.signal.aborted || this.#busy) return;
			if (!troubles) {
				if (this.#timer !== undefined) clearInterval(this.#timer);
				this.#timer = undefined;
				return;
			}
			this.#show(troubles);
		} catch {
			// WHY: a read that failed says nothing about the logins, so what was last known stands until the next one.
		} finally {
			this.#reading = false;
		}
	}

	dispose(): void {
		if (this.#timer !== undefined) clearInterval(this.#timer);
		this.#timer = undefined;
		this.#lifetime.abort();
		this.el.remove();
	}

	#show(troubles: readonly LoginTrouble[]): void {
		this.#told = true;
		this.#troubles = troubles;
		this.#draw();
		this.#onChange?.();
	}

	async #press(trouble: LoginTrouble, act: (signal: AbortSignal) => Promise<string | undefined>): Promise<void> {
		if (this.#busy || this.#lifetime.signal.aborted) return;
		this.#busy = true;
		this.#problem = undefined;
		this.#draw();
		let text: string | undefined;
		try {
			text = await act(this.#lifetime.signal);
		} catch {
			text = t("That didn't work. Try again.");
		} finally {
			this.#busy = false;
		}
		if (this.#lifetime.signal.aborted) return;
		this.#problem = text ? { login: trouble.login, text } : undefined;
		this.#draw();
	}

	#continueOn(trouble: LoginTrouble, choice: Choice): void {
		void this.#press(trouble, async (signal) => {
			const { troubles, continued } = await this.#client.continueOn(choice.automationIds, choice.login, signal);
			this.#show(troubles);
			return continued.length < choice.automationIds.length
				? t("Not every check-in could go on with that login. Try again.")
				: undefined;
		});
	}

	#leaveOff(trouble: LoginTrouble): void {
		const stopped = trouble.checkIns.filter((item) => item.stopped).map((item) => item.automationId);
		void this.#press(trouble, async (signal) => {
			this.#show(await this.#client.leaveOff(stopped, trouble.login, signal));
			return undefined;
		});
	}

	#choiceButton(trouble: LoginTrouble, choice: Choice, all: boolean): HTMLElement {
		const count = choice.automationIds.length;
		const name = loginName(choice.login);
		const key = choice.login.kind === "api_key";
		const label = !all
			? key
				? t("Continue on your API key")
				: t("Continue on {name}", { name })
			: count < trouble.checkIns.length
				? key
					? t("Continue {count} on your API key", { count })
					: t("Continue {count} on {name}", { count, name })
				: key
					? t("Continue all on your API key")
					: t("Continue all on {name}", { name });
		const el = button(label, () => this.#continueOn(trouble, choice), { small: true });
		el.dataset.action = `${all ? "all" : choice.automationIds[0]}:${choice.login.login}`;
		return el;
	}

	#line(trouble: LoginTrouble): HTMLElement {
		const open = this.#open.has(trouble.login);
		const offered = choices(trouble);
		const several = trouble.checkIns.length > 1;
		const plan = offered.find((choice) => choice.login.kind === "plan");
		const stopped = trouble.checkIns.some((item) => item.stopped);
		const settings = button(t("Settings"), () => this.#openSubscriptions(), { small: true });
		settings.dataset.action = "settings";
		const each = h(
			"button",
			{
				type: "button",
				class: "login-line-each",
				"aria-expanded": String(open),
				"data-action": "each",
				onclick: () => {
					if (open) this.#open.delete(trouble.login);
					else this.#open.add(trouble.login);
					this.#draw();
				},
			},
			open ? t("Show less") : t("Show each"),
		);
		const leave = button(stopped ? t("Leave them off") : t("Hide until one stops"), () => this.#leaveOff(trouble), {
			small: true,
		});
		leave.dataset.action = "leave";
		const main = plan ? this.#choiceButton(trouble, plan, several) : settings;
		const text = loginTroubleText(trouble);
		const problem = this.#problem?.login === trouble.login ? this.#problem.text : undefined;
		return h(
			"div",
			{ class: `login-line${open ? " is-open" : ""}`, role: "status", "data-login": trouble.login },
			h("p", { class: "login-line-what", title: text }, text),
			h("p", { class: "login-line-held" }, heldText(trouble.checkIns)),
			h(
				"div",
				{ class: "login-line-acts" },
				main,
				each,
				h("span", { class: "login-line-more" }, plan ? settings : null, leave),
			),
			problem ? h("p", { class: "login-line-problem", role: "alert" }, problem) : null,
			open
				? h(
						"div",
						{ class: "login-line-list" },
						offered.some((choice) => choice.login.kind === "api_key")
							? h("p", { class: "login-line-cost" }, `${t("Continue on your API key")}: ${claudeCosts()}`)
							: null,
						h(
							"ul",
							null,
							trouble.checkIns.map((item) =>
								h(
									"li",
									null,
									h("span", { class: "login-line-name" }, `${item.company} · ${item.title}`),
									h("span", { class: "login-line-state" }, item.stopped ? t("Stopped") : t("Next to stop")),
									item.offers.map((login) =>
										this.#choiceButton(trouble, { login, automationIds: [item.automationId] }, false),
									),
								),
							),
						),
						several
							? offered
									.filter((choice) => choice !== plan && choice.automationIds.length > 1)
									.map((choice) => this.#choiceButton(trouble, choice, true))
							: null,
					)
				: null,
		);
	}

	#draw(): void {
		const key = JSON.stringify([this.#troubles, [...this.#open], this.#problem, this.#busy]);
		if (key === this.#drawn) return;
		this.#drawn = key;
		const focused = this.el.contains(document.activeElement)
			? (document.activeElement as HTMLElement).dataset.action
			: undefined;
		this.el.replaceChildren(...this.#troubles.map((trouble) => this.#line(trouble)));
		this.el.hidden = this.#troubles.length === 0;
		if (this.#busy) for (const item of this.el.querySelectorAll("button")) item.setAttribute("aria-disabled", "true");
		if (focused)
			[...this.el.querySelectorAll<HTMLElement>("button[data-action]")]
				.find((item) => item.dataset.action === focused)
				?.focus({ preventScroll: true });
	}
}
