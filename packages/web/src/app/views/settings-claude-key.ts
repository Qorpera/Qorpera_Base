import {
	CLAUDE_KEY_MAX_CAP_CENTS,
	CLAUDE_KEY_MIN_CAP_CENTS,
	CLAUDE_KEYS_URL,
	type ClaudeKeySave,
} from "../../cloud/claude-key.ts";
import {
	DefaultModelsStaleError,
	defaultModelEfforts,
	type MemberDefaultModelsUpdate,
	type WebDefaultModels,
} from "../../cloud/default-models.ts";
import { modelName, modelProvider } from "../../cloud/session-model.ts";
import { claudeCosts } from "../../ui/claude-words.ts";
import { button, h, replace } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";

export function limitCents(raw: string): number | undefined {
	const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(raw.trim());
	if (!match) return undefined;
	const cents = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
	return Number.isSafeInteger(cents) && cents >= CLAUDE_KEY_MIN_CAP_CENTS && cents <= CLAUDE_KEY_MAX_CAP_CENTS
		? cents
		: undefined;
}

export class MonthlyLimit {
	readonly #amount: HTMLInputElement;
	readonly #none: HTMLInputElement;
	readonly el: HTMLElement;
	constructor(cents?: number | null) {
		this.#amount = h("input", {
			type: "number",
			class: "gemini-cap-input",
			min: "1",
			max: "100000",
			step: "0.01",
			"aria-label": t("Monthly limit (USD)"),
			value: typeof cents === "number" ? String(cents / 100) : "",
			disabled: cents === null,
		});
		this.#none = h("input", { type: "checkbox", checked: cents === null });
		this.#none.addEventListener("change", () => {
			this.#amount.disabled = this.#none.checked;
		});
		this.el = h(
			"div",
			{ class: "gemini-cap-field" },
			h("span", null, t("Monthly limit (USD)")),
			h("div", { class: "gemini-cap-controls" }, this.#amount, h("label", null, this.#none, " ", t("No limit"))),
		);
	}
	get value(): number | null | undefined {
		return this.#none.checked ? null : limitCents(this.#amount.value);
	}
	set disabled(value: boolean) {
		this.#none.disabled = value;
		this.#amount.disabled = value || this.#none.checked;
	}
}

export function limitNeeded(): string {
	return t("Set a monthly limit from $1 to $100,000, or choose No limit.");
}

const isClaude = (model: string | null) => model !== null && modelProvider(model) === "anthropic";

export async function useClaudeByDefault(models: WebDefaultModels, signal: AbortSignal): Promise<boolean> {
	for (let attempt = 0; attempt < 2; attempt += 1) {
		const state = await models.read(signal);
		const patch: Omit<MemberDefaultModelsUpdate, "expectedVersion"> = {};
		if (!isClaude(state.storedConversationModel)) {
			const model = state.conversationModels.find(isClaude);
			if (!model) return false;
			const efforts = defaultModelEfforts(state, "conversation", model);
			patch.conversationModel = model;
			if (!efforts.includes(state.conversationEffort)) patch.conversationEffort = efforts.at(-1)!;
		}
		if (!isClaude(state.storedCodingModel)) {
			const model = state.codingModels.find(isClaude);
			if (!model) return false;
			const efforts = defaultModelEfforts(state, "coding", model);
			patch.codingModel = model;
			if (!efforts.includes(state.codingEffort)) patch.codingEffort = efforts.at(-1)!;
		}
		if (!Object.keys(patch).length) return true;
		try {
			await models.set({ ...patch, expectedVersion: state.version }, signal);
			return true;
		} catch (error) {
			if (!(error instanceof DefaultModelsStaleError)) throw error;
		}
	}
	return false;
}

export interface ClaudeKeyFormOptions {
	readonly replacing?: { readonly monthlyCapCents: number | null; readonly inUse: boolean };
	readonly insteadOf?: string;
	readonly defaults?: WebDefaultModels;
	readonly signal: AbortSignal;
	readonly save: (input: ClaudeKeySave) => Promise<string | undefined>;
	readonly cancel: () => void;
}

export class ClaudeKeyForm {
	readonly el: HTMLElement;
	readonly #options: ClaudeKeyFormOptions;
	readonly #key: HTMLInputElement;
	readonly #limit = new MonthlyLimit();
	readonly #use = h("input", { type: "checkbox" });
	readonly #useNote = h("small", null);
	readonly #status = h("small", { role: "status" });
	readonly #save: HTMLButtonElement;
	readonly #cancel: HTMLButtonElement;
	#busy = false;

	constructor(options: ClaudeKeyFormOptions) {
		this.#options = options;
		this.#key = h("input", {
			type: "password",
			class: "service-token",
			autocomplete: "off",
			autocapitalize: "off",
			spellcheck: "false",
			maxlength: "500",
			placeholder: t("Paste your key, sk-ant-api03-…"),
			"aria-label": t("Claude API key"),
			dataset: { focusKey: "claude-key" },
		});
		this.#save = button(t("Save"), () => undefined, { primary: true });
		this.#save.type = "submit";
		this.#cancel = button(t("Cancel"), () => {
			if (!this.#busy) options.cancel();
		});
		const instead = options.insteadOf
			? t("New Claude work then uses the key instead of {account}.", { account: options.insteadOf })
			: "";
		this.#useNote.textContent = instead;
		this.el = h(
			"article",
			{ class: "connection-card connection-attempt claude-key-form" },
			h("img", { class: "connection-logo", src: "./assets/provider-claude.svg", alt: "" }),
			h(
				"form",
				{
					class: "settings-copy",
					novalidate: true,
					onsubmit: (event: Event) => {
						event.preventDefault();
						void this.#submit();
					},
				},
				h("strong", null, options.replacing ? t("New Claude API key") : t("Claude API key")),
				this.#key,
				options.replacing
					? null
					: [
							this.#limit.el,
							h("label", null, this.#use, " ", t("Use Claude for new chats and coding")),
							this.#useNote,
						],
				h(
					"small",
					null,
					claudeCosts(),
					" ",
					t("The key is not shown again."),
					" ",
					h(
						"a",
						{ href: CLAUDE_KEYS_URL, target: "_blank", rel: "noopener noreferrer" },
						t("Make a key at Anthropic"),
					),
				),
				this.#status,
				h("div", { class: "hook-form-actions" }, this.#save, this.#cancel),
			),
		);
		if (!options.replacing) void this.#nameDefaults(instead);
	}

	focus(): void {
		this.#key.focus();
	}

	dispose(): void {
		this.#key.value = "";
		this.el.remove();
	}

	async #nameDefaults(instead: string): Promise<void> {
		const { defaults, signal } = this.#options;
		if (!defaults) return;
		const state = await defaults.read(signal).catch(() => undefined);
		if (!state || signal.aborted) return;
		const chats = isClaude(state.storedConversationModel) ? modelName(state.storedConversationModel!) : undefined;
		const coding = isClaude(state.storedCodingModel) ? modelName(state.storedCodingModel!) : undefined;
		const named =
			chats && coding
				? t("The key then pays for {chats} in new chats and {coding} for coding, which you already chose.", {
						chats,
						coding,
					})
				: chats
					? t("The key then pays for {model} in new chats, which you already chose.", { model: chats })
					: coding
						? t("The key then pays for {model} for coding, which you already chose.", { model: coding })
						: "";
		this.#useNote.textContent = [instead, named].filter(Boolean).join(" ");
	}

	async #submit(): Promise<void> {
		if (this.#busy || this.#options.signal.aborted) return;
		const { replacing } = this.#options;
		const apiKey = this.#key.value.trim();
		const monthlyCapCents = replacing ? replacing.monthlyCapCents : this.#limit.value;
		if (!apiKey) {
			this.#status.textContent = t("Paste your key first.");
			this.#key.focus();
			return;
		}
		if (monthlyCapCents === undefined) {
			this.#status.textContent = limitNeeded();
			return;
		}
		this.#key.value = "";
		this.#hold(true);
		const problem = await this.#options.save({
			apiKey,
			monthlyCapCents,
			use: replacing ? replacing.inUse : this.#use.checked,
			replace: replacing !== undefined,
		});
		if (this.#options.signal.aborted || problem === undefined) return;
		this.#hold(false);
		this.#status.textContent = problem;
		this.#key.focus();
	}

	#hold(busy: boolean): void {
		this.#busy = busy;
		this.#key.disabled = busy;
		this.#limit.disabled = busy;
		this.#use.disabled = busy;
		this.#save.disabled = busy;
		this.#cancel.disabled = busy;
		replace(this.#save, busy ? t("Saving…") : t("Save"));
		if (busy) this.#status.textContent = "";
	}
}
