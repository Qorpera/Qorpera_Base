import type { SkillSuggestion } from "../cloud/skills.ts";
import { h } from "./dom.ts";
import { matchesKey } from "./keys.ts";
import { t } from "./preferences.ts";

const TRIGGER = /(?:^|\s)\/([a-z0-9-]{0,64})$/i;
const NAME_CHARACTER = /^[a-z0-9-]/i;
const TOKEN = /(^|\s)\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=$|[\s.,;:!?)])/g;
const MAY_NAME_SKILL = /(?:^|\s)\/[a-z0-9]/;
const SHOWN = 8;
const FRESH_MS = 20_000;
const RETRY_MS = 10_000;
const EMPTY_NAMES: ReadonlySet<string> = new Set();
let menus = 0;

export type SkillLoader = (signal: AbortSignal) => Promise<readonly SkillSuggestion[]>;

export interface SkillMentionOptions {
	readonly load: SkillLoader | undefined;
	readonly signal: AbortSignal;
	readonly ownerName: () => string | undefined;
	readonly opened?: () => void;
	readonly listed?: () => void;
	readonly quotes?: () => readonly { readonly from: number; readonly to: number }[];
	readonly replacing?: (start: number, end: number) => void;
}

const WORD_BLOCKS = "p, li, div, h1, h2, h3, h4, h5, h6, blockquote, td, th, dd, dt, pre";

export function markSkillNames(root: ParentNode, names: ReadonlySet<string>): void {
	if (!names.size) return;
	const texts: (Text | "\n")[] = [];
	let hasSlash = false;
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		if (node instanceof Text) {
			texts.push(node);
			if (!hasSlash && node.data.includes("/")) hasSlash = true;
		} else if (node instanceof HTMLBRElement) {
			texts.push("\n");
		}
	}
	if (!hasSlash) return;
	const block = (node: Node) => node.parentElement?.closest(WORD_BLOCKS) ?? null;
	const edge = (neighbour: Text | "\n" | undefined, text: Text, end: boolean) =>
		neighbour === "\n"
			? neighbour
			: neighbour && block(neighbour) === block(text)
				? end
					? neighbour.data.slice(-1)
					: neighbour.data.slice(0, 1)
				: "";
	for (let index = 0; index < texts.length; index++) {
		const text = texts[index]!;
		if (text === "\n" || !text.data.includes("/")) continue;
		if (text.parentElement?.closest("code, pre, a, kbd, .mention, .message-skill, .message-quote")) continue;
		const value = text.data;
		let before: string | undefined;
		let after: string | undefined;
		const parts: (Node | string)[] = [];
		let last = 0;
		for (const match of value.matchAll(TOKEN)) {
			const [, lead = "", name = ""] = match;
			if (!names.has(name)) continue;
			const start = match.index + lead.length;
			const end = start + name.length + 1;
			if (start === 0) {
				before ??= edge(texts[index - 1], text, true);
				if (before !== "" && !/\s/.test(before)) continue;
			}
			if (end === value.length) {
				after ??= edge(texts[index + 1], text, false);
				if (after !== "" && !/[\s.,;:!?)]/.test(after)) continue;
			}
			parts.push(value.slice(last, start), h("span", { class: "message-skill" }, value.slice(start, end)));
			last = end;
		}
		if (parts.length) text.replaceWith(...parts, value.slice(last));
	}
}

interface Ranked {
	readonly skill: SkillSuggestion;
	readonly rank: number;
}

export class SkillMentions {
	readonly field: HTMLElement;
	readonly menu: HTMLElement;
	readonly #list: HTMLElement;
	readonly #note: HTMLElement;
	readonly #input: HTMLTextAreaElement;
	readonly #highlight: HTMLElement;
	readonly #load: SkillLoader | undefined;
	readonly #signal: AbortSignal;
	readonly #ownerName: () => string | undefined;
	readonly #opened: () => void;
	readonly #listed: () => void;
	readonly #quotes: () => readonly { readonly from: number; readonly to: number }[];
	readonly #replacing: (start: number, end: number) => void;
	#skills: readonly SkillSuggestion[] | undefined;
	#skillNames: ReadonlySet<string> = EMPTY_NAMES;
	#hasHighlight = false;
	#scrollbarWidth: number | undefined;
	#appliedRight: string | undefined;
	#loadedAt = 0;
	#failedAt = Number.NEGATIVE_INFINITY;
	#loading: Promise<void> | undefined;
	#trigger: { start: number; query: string } | undefined;
	#dismissed: number | undefined;
	#options: Ranked[] = [];
	#active = -1;
	#drawn: { skills: readonly SkillSuggestion[] | undefined; query: string; loading: boolean } | undefined;

	constructor(input: HTMLTextAreaElement, options: SkillMentionOptions) {
		const { load, signal } = options;
		this.#input = input;
		this.#load = load;
		this.#signal = signal;
		this.#ownerName = options.ownerName;
		this.#opened = options.opened ?? (() => {});
		this.#listed = options.listed ?? (() => {});
		this.#quotes = options.quotes ?? (() => []);
		this.#replacing = options.replacing ?? (() => {});
		this.#highlight = h("div", { class: "composer-highlight", "aria-hidden": "true" });
		this.field = h("div", { class: "composer-field" }, this.#highlight, input);
		const id = `skill-menu-${++menus}`;
		this.#list = h("div", { class: "skill-list", id, role: "listbox", "aria-label": t("Skills") });
		this.#note = h("p", { class: "skill-menu-note", hidden: true });
		this.menu = h("div", { class: "skill-menu", hidden: true }, this.#list, this.#note);
		if (typeof ResizeObserver === "function") {
			const observer = new ResizeObserver(() => {
				this.#scrollbarWidth = Math.max(0, input.offsetWidth - input.clientWidth);
				if (this.#hasHighlight) this.#applyScrollbarRight();
			});
			observer.observe(input);
			signal.addEventListener("abort", () => observer.disconnect(), { once: true });
		}
		input.addEventListener(
			"scroll",
			() => {
				if (this.#hasHighlight) this.#highlight.scrollTop = input.scrollTop;
			},
			{ signal },
		);
		if (!load) return;
		input.addEventListener(
			"input",
			() => {
				this.sync();
				this.#update();
			},
			{ signal },
		);
		for (const type of ["click", "keyup", "focus"]) input.addEventListener(type, () => this.#update(), { signal });
		input.addEventListener("blur", () => this.close(), { signal });
		this.menu.addEventListener("mousedown", (event) => event.preventDefault(), { signal });
	}

	sync(): void {
		const text = this.#input.value;
		const rawQuotes = this.#quotes();
		const quotes = rawQuotes.length ? rawQuotes.filter((quote) => quote.from >= 0 && quote.to <= text.length) : [];
		const hasSlash = this.#load !== undefined && text.includes("/");
		if (!quotes.length && !hasSlash) {
			if (this.#hasHighlight) {
				this.#hasHighlight = false;
				this.field.classList.remove("has-skills", "has-quotes");
				this.#highlight.replaceChildren();
			}
			return;
		}
		const known = this.#load ? this.#skillNames : EMPTY_NAMES;
		const marks: { from: number; to: number; className: string }[] = quotes.map((quote) => ({
			...quote,
			className: "composer-quote",
		}));
		let hasSkills = false;
		if (hasSlash && known.size) {
			for (const match of text.matchAll(TOKEN)) {
				const [, before = "", name = ""] = match;
				if (!known.has(name)) continue;
				const start = match.index + before.length;
				const end = start + name.length + 1;
				if (!quotes.some((quote) => start < quote.to && end > quote.from)) {
					marks.push({ from: start, to: end, className: "composer-skill" });
					hasSkills = true;
				}
			}
		}
		this.field.classList.toggle("has-skills", hasSkills);
		this.field.classList.toggle("has-quotes", quotes.length > 0);
		if (!marks.length) {
			if (this.#hasHighlight) {
				this.#hasHighlight = false;
				this.#highlight.replaceChildren();
			}
			if (this.#load && this.#skills === undefined && MAY_NAME_SKILL.test(text)) void this.#fetch();
			return;
		}
		if (marks.length > 1) marks.sort((a, b) => a.from - b.from);
		const parts: (Node | string)[] = [];
		let last = 0;
		for (const mark of marks) {
			parts.push(text.slice(last, mark.from), h("span", { class: mark.className }, text.slice(mark.from, mark.to)));
			last = mark.to;
		}
		const scrollTop = this.#input.scrollTop;
		if (this.#scrollbarWidth === undefined) {
			this.#scrollbarWidth = Math.max(0, this.#input.offsetWidth - this.#input.clientWidth);
		}
		this.#hasHighlight = true;
		this.#applyScrollbarRight();
		this.#highlight.replaceChildren(...parts, `${text.slice(last)} `);
		this.#highlight.scrollTop = scrollTop;
	}

	#applyScrollbarRight(): void {
		const right = `${this.#scrollbarWidth ?? 0}px`;
		if (this.#appliedRight === right) return;
		this.#appliedRight = right;
		this.#highlight.style.right = right;
	}

	names(): ReadonlySet<string> {
		return this.#skillNames;
	}

	want(text: string): void {
		if (this.#skills === undefined && MAY_NAME_SKILL.test(text)) void this.#fetch();
	}

	keydown(event: KeyboardEvent): boolean {
		if (this.menu.hidden) return false;
		const consume = () => {
			event.preventDefault();
			event.stopPropagation();
			return true;
		};
		if (matchesKey(event, "dismiss")) {
			this.#dismissed = this.#trigger?.start;
			this.close();
			return consume();
		}
		if (!this.#options.length) return false;
		if (matchesKey(event, "next") || matchesKey(event, "previous")) {
			const count = this.#options.length;
			const from = this.#active < 0 ? (matchesKey(event, "next") ? -1 : 0) : this.#active;
			this.#select((from + (matchesKey(event, "next") ? 1 : -1) + count) % count);
			return consume();
		}
		const active = this.#options[this.#active];
		if (active && (matchesKey(event, "accept") || matchesKey(event, "tab")) && !event.shiftKey) {
			this.#accept(active.skill);
			return consume();
		}
		return false;
	}

	refresh(): void {
		if (!this.menu.hidden) this.#update();
	}

	close(): void {
		this.#trigger = undefined;
		this.#options = [];
		this.#drawn = undefined;
		if (this.menu.hidden) return;
		this.menu.hidden = true;
		for (const name of ["aria-activedescendant", "aria-controls", "aria-autocomplete"])
			this.#input.removeAttribute(name);
	}

	#fetch(): Promise<void> {
		const now = Date.now();
		if (
			!this.#load ||
			this.#loading ||
			now - this.#failedAt < RETRY_MS ||
			(this.#skills !== undefined && now - this.#loadedAt < FRESH_MS)
		)
			return this.#loading ?? Promise.resolve();
		const load = this.#load;
		this.#loading = Promise.resolve()
			.then(() => load(this.#signal))
			.then(
				(skills) => {
					const before = this.#skillNames;
					const after = new Set(skills.map((skill) => skill.name));
					const changed =
						this.#skills === undefined ||
						after.size !== before.size ||
						[...after].some((name) => !before.has(name));
					this.#skills = skills;
					this.#skillNames = after;
					this.#loadedAt = Date.now();
					if (changed && !this.#signal.aborted) this.#listed();
				},
				() => {
					this.#failedAt = Date.now();
				},
			)
			.finally(() => {
				this.#loading = undefined;
				if (this.#signal.aborted) return;
				this.sync();
				if (document.activeElement === this.#input) this.#update();
			});
		return this.#loading;
	}

	#update(): void {
		const caret = this.#input.selectionStart;
		const value = this.#input.value;
		const match =
			!this.#input.disabled && document.activeElement === this.#input && caret === this.#input.selectionEnd
				? TRIGGER.exec(value.slice(0, caret))
				: null;
		if (!match) {
			this.#dismissed = undefined;
			this.close();
			return;
		}
		const query = (match[1] ?? "").toLowerCase();
		const start = caret - query.length - 1;
		if (this.#dismissed === start || NAME_CHARACTER.test(value.slice(caret))) {
			this.close();
			return;
		}
		this.#trigger = { start, query };
		void this.#fetch();
		this.#render();
	}

	#render(): void {
		const query = this.#trigger?.query ?? "";
		const skills = this.#skills;
		const loading = skills === undefined && this.#loading !== undefined;
		if (
			this.#drawn &&
			this.#drawn.skills === skills &&
			this.#drawn.query === query &&
			this.#drawn.loading === loading
		)
			return;
		this.#drawn = { skills, query, loading };
		this.#note.hidden = true;
		this.#list.hidden = false;
		if (skills === undefined) {
			if (!loading) {
				this.close();
				return;
			}
			this.#options = [];
			this.#active = -1;
			this.#list.setAttribute("aria-busy", "true");
			this.#list.replaceChildren(
				...[0, 1].map(() =>
					h(
						"div",
						{ class: "skill-option is-loading", "aria-hidden": "true" },
						h("span", { class: "skeleton skeleton-line" }),
						h("span", { class: "skeleton skeleton-line skeleton-small" }),
					),
				),
			);
			this.#open();
			return;
		}
		this.#list.removeAttribute("aria-busy");
		const words = query.replaceAll("-", " ");
		this.#options = skills
			.map((skill) => ({
				skill,
				rank: skill.name.startsWith(query)
					? 0
					: skill.name.includes(query)
						? 1
						: skill.description?.toLowerCase().includes(words)
							? 2
							: 3,
			}))
			.filter((item) => item.rank < 3)
			.sort(
				(a, b) =>
					a.rank - b.rank ||
					(a.skill.scope === b.skill.scope ? 0 : a.skill.scope === "agent" ? -1 : 1) ||
					(a.skill.name < b.skill.name ? -1 : a.skill.name > b.skill.name ? 1 : 0),
			)
			.slice(0, SHOWN);
		if (!this.#options.length) {
			if (query || skills.length) {
				this.close();
				return;
			}
			this.#list.replaceChildren();
			this.#list.hidden = true;
			this.#note.textContent = t("No skills yet. Agents save skills as they learn how the company works.");
			this.#note.hidden = false;
			this.#active = -1;
			this.#open();
			return;
		}
		this.#active = this.#options[0]?.rank === 0 ? 0 : -1;
		const owner = this.#ownerName() ?? t("Agent");
		this.#list.replaceChildren(
			...this.#options.map(({ skill }, index) =>
				h(
					"div",
					{
						class: "skill-option",
						id: `${this.#list.id}-${index}`,
						role: "option",
						"aria-selected": String(index === this.#active),
						onclick: () => this.#accept(skill),
						onmousemove: () => {
							if (index !== this.#active) this.#select(index);
						},
					},
					h("span", { class: "skill-option-name" }, `/${skill.name}`),
					h("span", { class: "skill-option-scope" }, skill.scope === "agent" ? owner : t("Company")),
					...(skill.description ? [h("span", { class: "skill-option-description" }, skill.description)] : []),
				),
			),
		);
		this.#open();
	}

	#select(index: number): void {
		this.#active = index;
		for (const [position, option] of [...this.#list.children].entries())
			option.setAttribute("aria-selected", String(position === index));
		const option = this.#list.children[index];
		option?.scrollIntoView?.({ block: "nearest" });
		if (option) this.#input.setAttribute("aria-activedescendant", option.id);
	}

	#accept(skill: SkillSuggestion): void {
		const trigger = this.#trigger;
		const value = this.#input.value;
		let end = trigger ? trigger.start + 1 + trigger.query.length : -1;
		if (!trigger || value.slice(trigger.start, end).toLowerCase() !== `/${trigger.query}`) {
			this.close();
			return;
		}
		while (end < value.length && NAME_CHARACTER.test(value.slice(end))) end++;
		const after = value.slice(end);
		this.#input.focus();
		this.#replacing(trigger.start, end);
		this.#input.setRangeText(`/${skill.name}${/^\s/.test(after) ? "" : " "}`, trigger.start, end, "end");
		this.#dismissed = trigger.start;
		this.close();
		this.#input.dispatchEvent(new Event("input", { bubbles: true }));
	}

	#open(): void {
		if (this.menu.hidden) this.#opened();
		this.menu.hidden = false;
		this.#input.setAttribute("aria-autocomplete", "list");
		this.#input.setAttribute("aria-controls", this.#list.id);
		const active = this.#active >= 0 ? this.#list.children[this.#active] : undefined;
		if (active) this.#input.setAttribute("aria-activedescendant", active.id);
		else this.#input.removeAttribute("aria-activedescendant");
	}
}
