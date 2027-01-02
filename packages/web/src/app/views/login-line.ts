import type {
	HeldCheckIn,
	LoginTrouble,
	LoginTroubleOwn,
	NamedLogin,
	WebLoginTroubles,
} from "../../cloud/login-troubles.ts";
import type { MemberNotification } from "../../cloud/member-notifications.ts";
import { modelName } from "../../cloud/session-model.ts";
import { claudeCosts } from "../../ui/claude-words.ts";
import { button, fmtTime, h } from "../../ui/dom.ts";
import { presentationLocale, presentationTimeZone, t } from "../../ui/preferences.ts";

const REFRESH_MS = 60_000;
const NAMES_SHOWN = 3;

const keyOf = (trouble: LoginTrouble): string => `${trouble.login ?? "none"}:${trouble.trouble}:${trouble.model ?? ""}`;
const providerName = (login: NamedLogin): string => (login.provider === "chatgpt" ? "ChatGPT" : "Claude");

function companies(checkIns: readonly HeldCheckIn[]): readonly string[] {
	return [...new Set(checkIns.map((item) => item.company))];
}

function listed(names: readonly string[]): string {
	const shown = names.slice(0, NAMES_SHOWN).join(", ");
	return names.length > NAMES_SHOWN
		? t("{names} and {count} more", { names: shown, count: names.length - NAMES_SHOWN })
		: shown;
}

const stoppedOf = (trouble: LoginTrouble) => companies(trouble.checkIns.filter((item) => item.stopped));
const nextOf = (trouble: LoginTrouble) => companies(trouble.checkIns.filter((item) => !item.stopped && !item.goesOn));
const fewerOf = (trouble: LoginTrouble) => companies(trouble.checkIns.filter((item) => item.goesOn));

function resetsAt(trouble: LoginTrouble): string | undefined {
	return trouble.until && Date.parse(trouble.until) > Date.now() ? fmtTime(trouble.until) : undefined;
}

function reason(trouble: LoginTrouble): string {
	if (trouble.trouble === "no_login") return t("no login of yours pays for it yet.");
	const provider = providerName(trouble);
	const time = resetsAt(trouble);
	const key = trouble.kind === "api_key";
	const model = trouble.model ? modelName(trouble.model) : t("the model");
	switch (trouble.trouble) {
		case "used_up":
			if (key)
				return time
					? t("your Claude API key is held back until {time}.", { time })
					: t("your Claude API key is held back.");
			return time
				? t("your {provider} login is used up until {time}.", { provider, time })
				: t("your {provider} login is used up.", { provider });
		case "signed_out":
			return key ? t("your Claude API key no longer works.") : t("you are signed out of {provider}.", { provider });
		case "works_again":
			if (trouble.model) return t("another model is chosen now.");
			return key ? t("Claude takes your API key again.") : t("{provider} takes your login again.", { provider });
		case "refused":
			switch (trouble.refusal) {
				case "model_not_allowed":
					return t("your Claude organisation does not allow {model}.", { model });
				case "key_no_access":
					return t("your Claude API key can't use {model}.", { model });
				case "organisation_settings":
					return t("your Claude organisation does not let Claude work here.");
			}
			return key ? t("Claude refuses your API key.") : t("{provider} refuses your login.", { provider });
	}
}

export function loginTroubleText(trouble: LoginTrouble): string {
	const why = reason(trouble);
	const stopped = stoppedOf(trouble);
	if (stopped.length === 0) {
		const first =
			trouble.trouble === "refused" && trouble.kind === "plan" && trouble.refusal === "chatgpt"
				? t("{provider} refused your login.", { provider: providerName(trouble) })
				: why.charAt(0).toLocaleUpperCase() + why.slice(1);
		const next = nextOf(trouble);
		const fewer = fewerOf(trouble);
		return [
			first,
			next.length > 0 && t("Next to stop: {names}.", { names: listed(next) }),
			fewer.length > 0 && t("Goes on with fewer agents: {names}.", { names: listed(fewer) }),
		]
			.filter(Boolean)
			.join(" ");
	}
	const [name] = stopped;
	if (trouble.trouble === "works_again")
		return stopped.length === 1
			? t("{name} is still off: {why}", { name: name!, why })
			: t("{count} companies are still off: {why}", { count: stopped.length, why });
	return stopped.length === 1
		? t("{name} has stopped: {why}", { name: name!, why })
		: t("{count} companies have stopped: {why}", { count: stopped.length, why });
}

function advice(trouble: LoginTrouble): string | false {
	const key = trouble.trouble !== "no_login" && trouble.kind === "api_key";
	switch (trouble.trouble) {
		case "no_login":
			return false;
		case "used_up":
			if (key) return t("See why in Settings.");
			return resetsAt(trouble)
				? t("The work goes on by itself then.")
				: t("The work goes on by itself when it resets.");
		case "signed_out":
			return key ? t("Add a new one in Settings.") : t("Sign in again in Settings.");
		case "works_again":
			return false;
		case "refused":
			switch (trouble.refusal) {
				case "model_not_allowed":
				case "organisation_settings":
					return t("Ask the organisation's admin to allow it.");
				case "key_no_access":
					return t("Check at Anthropic what the key may use.");
			}
			return !key && t("Your subscription may have ended.");
	}
}

export function loginTroubleMore(trouble: LoginTrouble): string {
	const stopped = stoppedOf(trouble);
	const next = nextOf(trouble);
	const fewer = fewerOf(trouble);
	return [
		trouble.trouble !== "no_login" &&
			trouble.kind === "plan" &&
			trouble.account &&
			t("Login: {account}.", { account: trouble.account }),
		trouble.trouble === "refused" && trouble.times > 1 && t("Refused {count} times.", { count: trouble.times }),
		advice(trouble),
		stopped.length > 1 && t("Stopped: {names}.", { names: listed(stopped) }),
		stopped.length > 0 && next.length > 0 && t("Next to stop: {names}.", { names: listed(next) }),
		stopped.length > 0 && fewer.length > 0 && t("Goes on with fewer agents: {names}.", { names: listed(fewer) }),
	]
		.filter(Boolean)
		.join(" ");
}

function signsInAgain(trouble: LoginTroubleOwn): boolean {
	return (
		trouble.trouble === "signed_out" ||
		(trouble.trouble === "refused" && !trouble.model && trouble.refusal !== "organisation_settings")
	);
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
	#missing = false;
	#language: "en" | "da" | "missing" | undefined;
	#telling = false;
	#timeZone: string | undefined;
	#timeZoneTold: "missing" | "telling" | undefined;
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
		window.addEventListener("qorpera-language-change", () => void this.#tellLanguage(), listens);
		window.addEventListener("qorpera-time-zone-change", () => void this.#tellTimeZone(), listens);
		this.#timer = setInterval(() => void this.refresh(), REFRESH_MS);
		void this.refresh();
	}

	covers(item: MemberNotification): boolean {
		const { subject } = item;
		if (!this.#told) return false;
		if (subject.schema === "claude-routine-waits")
			return this.#troubles.some((trouble) =>
				trouble.checkIns.some((row) => row.automationId === subject.automationId),
			);
		return (
			subject.schema === "routine-needs-model-account" &&
			subject.refused === true &&
			this.#troubles.some((trouble) => trouble.checkIns.some((row) => row.routineId === subject.routineId))
		);
	}

	async refresh(): Promise<void> {
		if (
			this.#missing ||
			this.#lifetime.signal.aborted ||
			this.#busy ||
			this.#reading ||
			document.visibilityState === "hidden"
		)
			return;
		this.#reading = true;
		try {
			const troubles = await this.#client.list(this.#lifetime.signal);
			if (this.#lifetime.signal.aborted || this.#busy) return;
			if (!troubles) {
				this.#missing = true;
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

	async #tellLanguage(): Promise<void> {
		const language = presentationLocale();
		if (!this.#told || this.#telling || this.#language === "missing" || this.#language === language) return;
		this.#telling = true;
		try {
			this.#language = (await this.#client.tellLanguage(language)) ? language : "missing";
		} catch {
			// WHY: it is told again with the next read of the logins.
		} finally {
			this.#telling = false;
		}
	}

	async #tellTimeZone(): Promise<void> {
		const timeZone = presentationTimeZone();
		if (!this.#told || this.#timeZoneTold || this.#timeZone === timeZone) return;
		this.#timeZoneTold = "telling";
		try {
			const known = await this.#client.tellTimeZone(timeZone);
			this.#timeZone = timeZone;
			this.#timeZoneTold = known ? undefined : "missing";
		} catch {
			// WHY: it is told again with the next read of the logins.
			this.#timeZoneTold = undefined;
		}
	}

	#show(troubles: readonly LoginTrouble[]): void {
		const changed = !this.#told || JSON.stringify(troubles) !== JSON.stringify(this.#troubles);
		this.#told = true;
		void this.#tellLanguage();
		void this.#tellTimeZone();
		this.#troubles = troubles;
		this.#draw();
		if (changed) this.#onChange?.();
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
		this.#problem = text ? { login: keyOf(trouble), text } : undefined;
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
		const all = trouble.checkIns.map((item) => item.automationId);
		void this.#press(trouble, async (signal) => {
			this.#show(await this.#client.leaveOff(all, trouble.login, signal));
			return undefined;
		});
	}

	#choiceButton(trouble: LoginTrouble, choice: Choice, all: boolean, primary = false): HTMLElement {
		const count = choice.automationIds.length;
		const several = all && trouble.checkIns.length > 1;
		const every = count === trouble.checkIns.length;
		const { login } = choice;
		const rivals = choices(trouble).filter(
			(other) => other.login.kind === "plan" && other.login.provider === login.provider,
		);
		const same = trouble.login !== null && trouble.login !== login.login && trouble.provider === login.provider;
		const name =
			(rivals.length > 1 || same) && login.account
				? `${providerName(login)} (${login.account})`
				: providerName(login);
		const label =
			login.kind === "api_key"
				? !several
					? t("Continue on your API key")
					: every
						? t("Continue all on your API key")
						: t("Continue {count} on your API key", { count })
				: !several
					? t("Continue on {name}", { name })
					: every
						? t("Continue all on {name}", { name })
						: t("Continue {count} on {name}", { count, name });
		const el = button(label, () => this.#continueOn(trouble, choice), { small: true, primary });
		el.dataset.action = `${keyOf(trouble)}/${all ? "all" : choice.automationIds[0]}:${login.login}`;
		return el;
	}

	#line(trouble: LoginTrouble): HTMLElement {
		const open = this.#open.has(keyOf(trouble));
		const offered = choices(trouble);
		const plan = offered.find((choice) => choice.login.kind === "plan");
		const others = offered.filter((choice) => choice !== plan);
		const stopped = trouble.checkIns.some((item) => item.stopped);
		const again = trouble.trouble !== "no_login" && trouble.kind === "plan" && signsInAgain(trouble);
		const settings = button(
			again ? t("Sign in again") : trouble.trouble === "no_login" ? t("Add a login") : t("Settings"),
			() => this.#openSubscriptions(),
			{ small: true, primary: !plan },
		);
		settings.dataset.action = `${keyOf(trouble)}/settings`;
		const plain = (label: string, action: string, onclick: () => void) =>
			h(
				"button",
				{ type: "button", class: "login-line-plain", "data-action": `${keyOf(trouble)}/${action}`, onclick },
				label,
			);
		const each = plain(open ? t("Show less") : t("Show each"), "each", () => {
			if (open) this.#open.delete(keyOf(trouble));
			else this.#open.add(keyOf(trouble));
			this.#draw();
		});
		each.setAttribute("aria-expanded", String(open));
		const leave = plain(
			!stopped ? t("Hide until one stops") : trouble.checkIns.length === 1 ? t("Leave it off") : t("Leave them off"),
			"leave",
			() => this.#leaveOff(trouble),
		);
		leave.classList.add("login-line-leave");
		const problem = this.#problem?.login === keyOf(trouble) ? this.#problem.text : undefined;
		return h(
			"div",
			{ class: `login-line${open ? " is-open" : ""}`, role: "status", "data-login": keyOf(trouble) },
			h("p", { class: "login-line-what" }, loginTroubleText(trouble)),
			h("p", { class: "login-line-held" }, loginTroubleMore(trouble)),
			h(
				"div",
				{ class: "login-line-acts" },
				plan ? this.#choiceButton(trouble, plan, true, true) : null,
				plan && !again ? null : settings,
				trouble.checkIns.length > 1 || others.length > 0 ? each : null,
				leave,
			),
			problem ? h("p", { class: "login-line-problem", role: "alert" }, problem) : null,
			open
				? h(
						"div",
						{ class: "login-line-list" },
						h(
							"ul",
							null,
							trouble.checkIns.map((item) => {
								const login =
									item.offers.find((offer) => offer.login === plan?.login.login) ??
									item.offers.find((offer) => offer.kind === "plan");
								return h(
									"li",
									null,
									h("span", { class: "login-line-name" }, `${item.company} · ${item.title}`),
									h(
										"span",
										{ class: "login-line-state" },
										item.stopped
											? t("Stopped")
											: item.goesOn
												? t("Goes on with fewer agents")
												: t("Next to stop"),
									),
									login
										? this.#choiceButton(trouble, { login, automationIds: [item.automationId] }, false)
										: null,
								);
							}),
						),
						others.map((choice) =>
							h(
								"div",
								{ class: "login-line-other" },
								this.#choiceButton(trouble, choice, true),
								choice.login.kind === "api_key" ? h("span", null, claudeCosts()) : null,
							),
						),
						plan && !again ? h("div", { class: "login-line-other" }, settings) : null,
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
