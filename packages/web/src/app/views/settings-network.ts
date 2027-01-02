import { NETWORK_RULES_MAX_NAMES, type NetworkRulesFile } from "@qorpera/cloud-client/network-rules";
import { describeError } from "../../cloud/client.ts";
import {
	type NetworkRulesShown,
	type NetworkRulesState,
	NetworkRulesUnreadableError,
} from "../../cloud/network-rules.ts";
import { button, h, icon, notice, replace } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";
import {
	buildsFromParts,
	covers,
	nameProblemWords,
	namesIn,
	READY_NAMES,
	type ReadyNames,
	STARTERS,
} from "../network-names.ts";
import { asWritten } from "../punycode.ts";

const LOOK_MS = 10_000;

type Rules = Pick<NetworkRulesFile, "mode" | "allow">;

export interface NetworkRulesHost {
	canManage(): boolean;
	read(signal: AbortSignal): Promise<NetworkRulesShown>;
	state(signal: AbortSignal): Promise<NetworkRulesState | undefined>;
	save(shown: NetworkRulesShown, rules: Rules, signal: AbortSignal): Promise<"saved" | "changed">;
}

export type NetworkStanding = "open" | "held" | "soon" | "not_everywhere" | "not_held";

// WHY: whatever is not known for certain counts as not in force, for somebody relies on it.
export function networkStanding(shown: NetworkRulesShown, state: NetworkRulesState | undefined): NetworkStanding {
	const { mode, block } = shown.rules;
	if (mode === "open" && !block.length) return "open";
	if (!state?.hosts) return "not_held";
	if (state.version !== shown.version) return "not_everywhere";
	return state.held ? "held" : state.soon ? "soon" : "not_everywhere";
}

function atDots(name: string): (string | HTMLElement)[] {
	return name
		.split(/(?<=\.)/)
		.flatMap((part) => [part, h("wbr")])
		.slice(0, -1);
}

function standingLine(standing: NetworkStanding): HTMLElement | null {
	switch (standing) {
		case "open":
			return null;
		case "held":
			return notice("ok", t("In force. Every server your agents run on holds it."));
		case "soon":
			return notice("neutral", t("Saved. It is in force within a minute."));
		case "not_everywhere":
			return notice(
				"danger",
				t("Saved, but not in force on every server. Do not count on it until it says so here."),
			);
		case "not_held":
			return notice(
				"danger",
				t("Saved, but not in force. The servers do not hold it yet, so the agents can still reach all websites."),
			);
	}
}

export class NetworkRulesView {
	readonly el = h("section", {
		class: "settings-group settings-network",
		"aria-labelledby": "settings-network-title",
	});
	readonly #host: NetworkRulesHost;
	readonly #lifetime = new AbortController();
	readonly #input = h("input", {
		type: "text",
		placeholder: t("example.com"),
		autocomplete: "off",
		autocapitalize: "off",
		spellcheck: "false",
		"aria-label": t("Add a website"),
	});
	readonly #body = h("div", { class: "settings-network-body" });
	#shown: NetworkRulesShown | undefined;
	#state: NetworkRulesState | undefined;
	#draft: Rules | undefined;
	#unreadable: readonly string[] | undefined;
	#problem: string | undefined;
	#said: readonly string[] = [];
	#busy = false;
	#manages: boolean | undefined;

	constructor(host: NetworkRulesHost, signal: AbortSignal) {
		this.#host = host;
		this.el.append(h("h2", { id: "settings-network-title" }, t("Websites the agents may reach")), this.#body);
		this.#input.onkeydown = (event: KeyboardEvent) => {
			if (event.key !== "Enter" || event.isComposing) return;
			event.preventDefault();
			this.#add(this.#input.value);
		};
		if (signal.aborted) this.#lifetime.abort();
		else signal.addEventListener("abort", () => this.dispose(), { once: true, signal: this.#lifetime.signal });
		const timer = setInterval(() => void this.#look(), LOOK_MS);
		this.#lifetime.signal.addEventListener("abort", () => clearInterval(timer), { once: true });
		void this.refresh();
	}

	dispose(): void {
		this.#lifetime.abort();
	}

	update(): void {
		if (this.#manages !== this.#host.canManage()) this.#draw();
	}

	async refresh(): Promise<void> {
		const { signal } = this.#lifetime;
		if (signal.aborted) return;
		try {
			[this.#shown, this.#state] = await Promise.all([
				this.#host.read(signal),
				this.#host.state(signal).catch(() => undefined),
			]);
			this.#unreadable = undefined;
			this.#problem = undefined;
		} catch (error) {
			if (signal.aborted) return;
			this.#shown = undefined;
			this.#unreadable = error instanceof NetworkRulesUnreadableError ? error.problems : undefined;
			this.#problem = error instanceof NetworkRulesUnreadableError ? undefined : describeError(error);
		}
		this.#draw();
	}

	async #look(): Promise<void> {
		const shown = this.#shown;
		if (!shown || this.#busy || document.visibilityState === "hidden" || this.#lifetime.signal.aborted) return;
		const before = JSON.stringify(this.#state);
		const state = await this.#host.state(this.#lifetime.signal).catch(() => undefined);
		if (this.#lifetime.signal.aborted || this.#busy || this.#shown !== shown) return;
		this.#state = state;
		if (JSON.stringify(state) !== before) this.#draw();
	}

	#change(draft: Rules, said: readonly string[] = []): void {
		const saved = this.#shown!.rules;
		const same = draft.mode === saved.mode && JSON.stringify(draft.allow) === JSON.stringify(saved.allow);
		this.#draft = same ? undefined : draft;
		this.#said = said;
		this.#problem = undefined;
		this.#draw();
	}

	#now(): Rules {
		return this.#draft ?? this.#shown!.rules;
	}

	#add(typed: string): void {
		const { mode, allow } = this.#now();
		const { block } = this.#shown!.rules;
		const next = [...allow];
		const said: string[] = [];
		const left: string[] = [];
		for (const found of namesIn(typed)) {
			if ("problem" in found) {
				said.push(nameProblemWords(found));
				left.push(found.typed);
			} else if (covers(block, found.name)) {
				said.push(t("“{name}” is refused by what stands in the file by hand.", { name: found.name }));
				left.push(found.name);
			} else if (covers(next, found.name)) said.push(t("“{name}” is on the list already.", { name: found.name }));
			else if (next.length >= NETWORK_RULES_MAX_NAMES)
				said.push(t("The list takes at most {count} names.", { count: NETWORK_RULES_MAX_NAMES }));
			else next.push(found.name);
		}
		this.#input.value = left.join(" ");
		this.#change({ mode, allow: next }, said);
		this.#input.focus();
	}

	#pick(mode: Rules["mode"]): void {
		const { allow } = this.#now();
		const saved = this.#shown!.rules.allow;
		const untouched = !saved.length && JSON.stringify(allow) === JSON.stringify(STARTERS);
		this.#change({
			mode,
			allow: mode === "only-listed" && !allow.length ? STARTERS : mode === "open" && untouched ? saved : allow,
		});
	}

	#tick(ready: ReadyNames, on: boolean): void {
		const { mode, allow } = this.#now();
		this.#change({
			mode,
			allow: on
				? [...allow, ...ready.names.filter((name) => !covers(allow, name))]
				: allow.filter((listed) => !ready.names.some((name) => covers([listed], name))),
		});
	}

	async #save(): Promise<void> {
		const [shown, draft] = [this.#shown, this.#draft];
		if (!shown || !draft) return;
		this.#busy = true;
		this.#problem = undefined;
		this.#draw();
		let outcome: "saved" | "changed" | undefined;
		try {
			outcome = await this.#host.save(shown, draft, this.#lifetime.signal);
		} catch (error) {
			this.#problem = describeError(error);
		}
		this.#busy = false;
		if (this.#lifetime.signal.aborted) return;
		if (!outcome) {
			this.#draw();
			return;
		}
		this.#draft = undefined;
		this.#said = outcome === "changed" ? [t("Somebody has changed it meanwhile. This is how it stands now.")] : [];
		await this.refresh();
	}

	#before(draft: Rules): string[] {
		const saved = this.#shown!.rules;
		if (draft.mode !== "only-listed") return [];
		const narrower = saved.mode === "open" || saved.allow.some((name) => !draft.allow.includes(name));
		return [
			!this.#state?.hosts
				? t("The servers do not hold such a list yet. Once you save it, it stops nothing until they do.")
				: narrower
					? t("When you save, work that is going on is cut off from everything else at once.")
					: "",
			draft.allow.length ? "" : t("The list is empty. Then the agents can reach no website at all."),
		].filter(Boolean);
	}

	#draw(): void {
		if (this.#lifetime.signal.aborted) return;
		const typing = document.activeElement === this.#input;
		const manages = this.#host.canManage();
		this.#manages = manages;
		const shown = this.#shown;
		if (!shown) {
			replace(
				this.#body,
				this.#unreadable
					? notice(
							"danger",
							t(
								"What is written in QorperaOS/rules/network.toml can not be read, so it can not be changed here.",
							),
							" ",
							this.#unreadable.join(" "),
						)
					: this.#problem
						? notice("danger", this.#problem)
						: h("p", { class: "settings-network-note" }, t("Reading which websites the agents may reach.")),
				this.#unreadable || this.#problem ? button(t("Retry"), () => void this.refresh(), { small: true }) : null,
			);
			return;
		}
		const now = this.#now();
		const before = this.#draft ? this.#before(this.#draft) : [];
		replace(
			this.#body,
			h(
				"p",
				{ class: "settings-network-note" },
				t("It goes for the machines your agents work on: their browser, their programs and their code."),
			),
			standingLine(networkStanding(shown, this.#state)),
			this.#choices(now, manages),
			now.mode === "only-listed" ? this.#list(now, manages) : null,
			shown.rules.block.length
				? h(
						"p",
						{ class: "settings-network-note" },
						t("Always refused, written in the file by hand: {names}", { names: shown.rules.block.join(", ") }),
					)
				: null,
			now.mode === "only-listed" ? this.#honest() : null,
			now.mode === "only-listed" ? null : this.#saidLines(),
			this.#problem ? notice("danger", this.#problem) : null,
			!manages
				? h("p", { class: "settings-network-note" }, t("Only an owner or an admin changes this."))
				: this.#draft
					? h(
							"div",
							{ class: "settings-network-save" },
							...before.map((line) => h("p", { class: "settings-network-before" }, line)),
							h(
								"div",
								{ class: "settings-network-acts" },
								button(t("Save"), () => void this.#save(), { primary: true, disabled: this.#busy }),
								button(t("Undo"), () => this.#change(shown.rules), { disabled: this.#busy }),
							),
						)
					: null,
		);
		if (typing && this.#input.isConnected) this.#input.focus();
	}

	#choices(now: Rules, manages: boolean): HTMLElement {
		const choice = (mode: Rules["mode"], label: string) =>
			h(
				"label",
				null,
				h("input", {
					type: "radio",
					name: "settings-network-mode",
					value: mode,
					checked: now.mode === mode,
					disabled: !manages || this.#busy,
					onchange: () => this.#pick(mode),
				}),
				h("span", null, label),
			);
		return h(
			"div",
			{ class: "settings-network-choices", role: "radiogroup", "aria-labelledby": "settings-network-title" },
			choice("open", t("All websites")),
			choice("only-listed", t("Only those on the list")),
		);
	}

	#list(now: Rules, manages: boolean): HTMLElement {
		return h(
			"div",
			{ class: "settings-network-list" },
			now.allow.length
				? h(
						"ul",
						{ "aria-label": t("The list") },
						now.allow.map((name) =>
							h(
								"li",
								null,
								h("span", null, ...atDots(asWritten(name) ?? name)),
								asWritten(name) ? h("small", null, ...atDots(name)) : null,
								name.startsWith("*.") ? h("small", null, t("only what is under it")) : null,
								manages
									? h(
											"button",
											{
												type: "button",
												class: "icon-button",
												"aria-label": t("Remove {name}", { name }),
												disabled: this.#busy,
												onclick: () =>
													this.#change({ ...now, allow: now.allow.filter((listed) => listed !== name) }),
											},
											icon("close"),
										)
									: null,
							),
						),
					)
				: h("p", { class: "settings-network-note" }, t("There is nothing on the list.")),
			manages
				? h(
						"div",
						{ class: "settings-network-add" },
						this.#input,
						button(t("Add"), () => this.#add(this.#input.value)),
					)
				: null,
			this.#saidLines(),
			h(
				"p",
				{ class: "settings-network-note" },
				t("A name goes for everything under it as well: example.com also opens shop.example.com."),
			),
			buildsFromParts(now.allow)
				? null
				: h(
						"p",
						{ class: "settings-network-before" },
						t(
							"The agents can not fetch the parts the projects are built from, and work that needs them does not get through.",
						),
					),
			manages
				? h(
						"fieldset",
						{ class: "settings-network-ready" },
						h("legend", null, t("Often needed by a company that builds websites")),
						READY_NAMES.map((ready) =>
							h(
								"label",
								null,
								h("input", {
									type: "checkbox",
									checked: ready.names.every((name) => covers(now.allow, name)),
									disabled: this.#busy,
									onchange: (event: Event) =>
										this.#tick(ready, (event.currentTarget as HTMLInputElement).checked),
								}),
								h("span", null, h("strong", null, ready.title()), h("small", null, ready.without())),
							),
						),
					)
				: null,
		);
	}

	#saidLines(): HTMLElement | null {
		return this.#said.length
			? h("div", { class: "settings-network-said", role: "status" }, ...this.#said.map((line) => h("p", null, line)))
			: null;
	}

	#honest(): HTMLElement {
		return h(
			"div",
			{ class: "settings-network-honest" },
			h("h3", null, t("What that means")),
			h(
				"ul",
				null,
				h("li", null, t("The agents can open no other pages and fetch nothing from them.")),
				h(
					"li",
					null,
					t(
						"Only https works. Git over SSH and packages over plain http, as apt often fetches them, stop also on a website on the list.",
					),
				),
				h(
					"li",
					null,
					t(
						"Searching the web still works, because the AI's provider does it. So do mail and the accounts you have connected: the list does not hold them back.",
					),
				),
				h("li", null, t("A website that shares its address with one on the list can still be reached.")),
				h("li", null, t("A page where anybody can write is still a way out, GitHub and npm too.")),
			),
		);
	}
}
