import { interfaceCell } from "@qorpera/cloud-client/interface-query";
import {
	INTERFACE_OUTSIDE_VALUES_MAX,
	INTERFACE_QUOTE_SOURCES,
	type InterfaceBlock,
	type InterfaceFile,
	interfaceOutsideColumns,
	type TableRow,
} from "@qorpera/cloud-client/interfaces";
import { type MessageQuote, QUOTE_MAX_CHARACTERS, quoteRefFits } from "../../cloud/quotes.ts";
import { button, h, notice, replace, spinner } from "../../ui/dom.ts";
import { interfaceEmblem } from "../../ui/interface-emblem.ts";
import { markdown } from "../../ui/markdown.ts";
import { presentationLocale, t } from "../../ui/preferences.ts";
import type { CompanyController } from "../company.ts";
import { DATA_PAGE } from "../data-page.ts";
import type { InterfaceWrites } from "../interface-claims.ts";
import { companyInterface, interfaceViews, QUOTE_RECORD_COLUMNS, viewBlocks } from "../interfaces.ts";
import type { QuotedText } from "../quotes.ts";
import { disposeBank, renderBank } from "./bank.ts";
import { disposeData, renderData } from "./data.ts";
import { disposeMailbox, renderMailbox } from "./mailbox.ts";

const shownIn = new WeakMap<HTMLElement, { key: string; element: Element }>();

export function shownKey(container: HTMLElement, key: string): void {
	const shown = shownIn.get(container);
	if (shown && container.firstElementChild === shown.element) shown.key = key;
}

export function isShown(container: HTMLElement, key: string): boolean {
	const shown = shownIn.get(container);
	return shown?.key === key && container.firstElementChild === shown.element && shown.element.isConnected;
}

const BLOCK_TITLE = ".interface-block > h2";

function parseFocusThen(raw: string | undefined): string[] {
	if (!raw) return [];
	try {
		const parsed: unknown = JSON.parse(raw);
		return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
	} catch {
		return [];
	}
}

export function show(container: HTMLElement, key: string, build: () => HTMLElement, moveFocus?: string): void {
	const shown = shownIn.get(container);
	if (shown?.key === key && container.firstElementChild === shown.element && shown.element.isConnected) return;
	const active = document.activeElement;
	const focused = active instanceof HTMLElement && container.contains(active) ? active : null;
	const focusKey = focused?.dataset.focusKey;
	const caret =
		active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement
			? ([active.selectionStart, active.selectionEnd] as const)
			: undefined;
	const scrollers = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>("[data-scroll-key]")];
	const scrolled =
		shown && container.firstElementChild === shown.element
			? scrollers(shown.element).map((each) => [each.dataset.scrollKey, each.scrollTop] as const)
			: [];
	const element = build();
	const drawn = scrollers(element);
	const sameView = scrolled[0] !== undefined && drawn[0]?.dataset.scrollKey === scrolled[0][0];
	const keyed = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>("[data-focus-key]")];
	const controls = new Map<string, HTMLElement>();
	for (const each of keyed(element)) {
		const named = each.dataset.focusKey;
		if (named !== undefined && !controls.has(named)) controls.set(named, each);
	}
	const control = (named: string | undefined) => (named === undefined ? undefined : controls.get(named));
	let again = control(moveFocus) ?? control(focusKey);
	if (!again && focused && focusKey !== undefined && sameView) {
		const then = parseFocusThen(focused.dataset.focusThen);
		const old = keyed(container);
		const at = old.indexOf(focused);
		const near = [...old.slice(at + 1), ...old.slice(0, at).reverse()]
			.filter((each) => !each.matches(BLOCK_TITLE))
			.map((each) => each.dataset.focusKey);
		const block = focused.closest(".interface-block");
		const title = old.find((each) => each.parentElement === block && each.matches(BLOCK_TITLE))?.dataset.focusKey;
		again = [...then, ...near, title].map(control).find((each) => each !== undefined && !each.matches(":disabled"));
	}
	replace(container, element);
	shownIn.set(container, { key, element });
	again?.focus({ preventScroll: true });
	const same = again?.dataset.focusKey === focusKey;
	const field = again instanceof HTMLInputElement || again instanceof HTMLTextAreaElement ? again : undefined;
	if (field && same && caret && field === document.activeElement) field.setSelectionRange(caret[0], caret[1]);
	if (scrolled.length > 0) {
		const scrolledByKey = new Map(scrolled);
		for (const each of drawn) {
			const top = scrolledByKey.get(each.dataset.scrollKey);
			if (top !== undefined) each.scrollTop = top;
		}
	}
}

function domId(...parts: string[]): string {
	return `iface-${parts.join("-").replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

export function disposeInterface(container: HTMLElement): void {
	disposeData(container);
	disposeMailbox(container);
	disposeBank(container);
}

export function renderInterface(
	container: HTMLElement,
	company: CompanyController,
	name: string,
	writes?: InterfaceWrites,
): void {
	const state = company.store.get();
	const profileId = company.profile.profileId;
	const locale = presentationLocale();
	if (state.connectionLost && (!state.team || !state.staff.length)) {
		disposeInterface(container);
		show(container, JSON.stringify(["reconnecting", profileId, locale]), () =>
			h("section", { class: "page interface-waiting" }, spinner(t("Can't reach Qorpera. Trying again…"))),
		);
		return;
	}
	if (state.loading && !state.staff.length) {
		disposeInterface(container);
		show(container, JSON.stringify(["loading", profileId, locale]), () =>
			h("section", { class: "page interface-waiting" }, spinner(t("Opening company"))),
		);
		return;
	}
	if (state.error && !state.staff.length) {
		disposeInterface(container);
		show(container, JSON.stringify(["error", profileId, locale, state.error]), () =>
			h(
				"section",
				{ class: "page interface-waiting" },
				notice(
					"danger",
					state.error ?? "",
					button(t("Retry company"), () => void company.refreshAll(), { small: true }),
				),
			),
		);
		return;
	}
	const entry = companyInterface(company, name);
	if (!entry) {
		disposeInterface(container);
		show(container, JSON.stringify(["missing", profileId, locale, name]), () =>
			h(
				"section",
				{ class: "page interface-missing" },
				h("p", null, t("This page isn't available here yet.")),
				h("a", { href: `#/c/${profileId}` }, t("Back to the company")),
			),
		);
		return;
	}
	if (entry.name !== DATA_PAGE) disposeData(container);
	if (entry.name !== "mailbox") disposeMailbox(container);
	if (entry.name !== "bank") disposeBank(container);
	if (entry.name === "mailbox") {
		renderMailbox(container, company, name, writes?.mailManage ? { manage: writes.mailManage } : {});
		return;
	}
	if (entry.name === "bank") {
		renderBank(container, company, writes?.bankConnection ? { connection: writes.bankConnection } : {});
		return;
	}
	const databases = entry.name === DATA_PAGE ? writes?.data?.() : undefined;
	if (databases) {
		renderData(container, company, databases, writes?.dataAsk);
		return;
	}
	disposeData(container);
	renderInterfaceFile(container, company, name, entry.file);
}

const definitions = new WeakMap<InterfaceFile, string>();
function definitionKey(file: InterfaceFile): string {
	let key = definitions.get(file);
	if (key === undefined) {
		key = JSON.stringify(file);
		definitions.set(file, key);
	}
	return key;
}

function interfaceHeader(file: InterfaceFile, realtime: string, live: boolean): HTMLElement {
	return h(
		"header",
		{ class: "interface-head" },
		interfaceEmblem(file.emblem, 30),
		h(
			"div",
			{ class: "interface-title" },
			h("h1", null, file.name),
			file.about ? h("small", null, file.about) : null,
		),
		h(
			"span",
			{ class: `interface-live${live ? "" : " is-degraded"}`, role: "status" },
			h("span", { class: "interface-live-dot", "aria-hidden": "true" }),
			live ? t("Live") : realtime === "connecting" ? t("connecting") : t("live updates degraded"),
		),
	);
}

function renderInterfaceFile(
	container: HTMLElement,
	company: CompanyController,
	name: string,
	file: InterfaceFile,
): void {
	const state = company.store.get();
	const profileId = company.profile.profileId;
	const live = state.realtime === "connected";
	const view = interfaceViews(file)
		.map((each) => ({ name: each.name, blocks: viewBlocks(each, company) }))
		.find((each) => each.blocks.length > 0);
	if (!view) {
		const key = JSON.stringify([
			"empty",
			profileId,
			company.userId,
			presentationLocale(),
			name,
			definitionKey(file),
			live ? "live" : [state.realtime, state.realtimeError ?? ""],
		]);
		show(container, key, () =>
			h(
				"section",
				{ class: "interface", "data-interface": name, "data-profile": profileId },
				interfaceHeader(file, state.realtime, live),
				h(
					"div",
					{
						class: "interface-page interface-empty",
						id: "interface-view-panel",
						"data-scroll-key": JSON.stringify([profileId, name, "empty"]),
					},
					h("p", { class: "interface-empty-note" }, t("This page isn't available here yet.")),
				),
			),
		);
		return;
	}
	const blocks = view.blocks.flatMap(({ block }, index) =>
		block.kind === "text" && block.text !== null ? [{ block, key: block.id ?? `${view.name}#${index}` }] : [],
	);
	const widths = blocks.map(({ block }, index) => {
		if (block.width === "full") return "full";
		const partner = (at: number) => blocks[at] !== undefined && blocks[at]?.block.width !== "full";
		return partner(index - 1) || partner(index + 1) ? block.width : "full";
	});
	const key = JSON.stringify([
		profileId,
		company.userId,
		presentationLocale(),
		name,
		definitionKey(file),
		live ? "live" : [state.realtime, state.realtimeError ?? ""],
		widths,
	]);
	show(container, key, () =>
		h(
			"section",
			{ class: "interface", "data-interface": name, "data-profile": profileId },
			interfaceHeader(file, state.realtime, live),
			h(
				"div",
				{
					class: "interface-page",
					id: "interface-view-panel",
					"data-scroll-key": JSON.stringify([profileId, name, view.name]),
				},
				...blocks.map(({ block, key }, index) => textBlock({ ...block, width: widths[index] ?? "full" }, key)),
			),
		),
	);
}

function textBlock(block: InterfaceBlock, key: string): HTMLElement {
	const text = block.text ?? "";
	const prose = text.trim()
		? markdown(text, { links: false, firstParagraph: block.show === "first-paragraph" })
		: undefined;
	return blockFrame(block, key, " interface-text", block.title, prose?.hasChildNodes() ? prose : null);
}

function blockFrame(
	block: InterfaceBlock,
	key: string,
	extra: string,
	title: string | HTMLElement | null,
	...children: (Node | null)[]
): HTMLElement {
	return h(
		"section",
		{ class: `interface-block interface-width-${block.width}${extra}` },
		title ? h("h2", { id: domId("title", key), tabindex: "-1", "data-focus-key": `title:${key}` }, title) : null,
		...children,
	);
}

const TEMPLATE_COLUMN = /\{([a-z][a-z0-9_]{0,39})\}/g;

function quotedWords(shown: string): string {
	const flat = shown
		.replace(/«/g, "‹")
		.replace(/»/g, "›")
		.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
	const characters = [...flat];
	return characters.length > QUOTE_MAX_CHARACTERS
		? `${characters
				.slice(0, QUOTE_MAX_CHARACTERS - 1)
				.join("")
				.trimEnd()}…`
		: flat;
}

export function messageText(
	text: string,
	row: TableRow,
	source: string,
	nameOf: (column: string, value: unknown) => string,
	quotable: (ref: string) => boolean = () => true,
): QuotedText | undefined {
	const outside = interfaceOutsideColumns(source);
	const recordColumn = Object.hasOwn(QUOTE_RECORD_COLUMNS, source) ? QUOTE_RECORD_COLUMNS[source] : undefined;
	const ref = recordColumn === undefined ? undefined : interfaceCell(row, recordColumn);
	const quotes: MessageQuote[] = [];
	let filled = "";
	let characters = 0;
	const add = (words: string) => {
		filled += words;
		characters += [...words].length;
	};
	let last = 0;
	for (const match of text.matchAll(TEMPLATE_COLUMN)) {
		add(text.slice(last, match.index));
		last = match.index + match[0].length;
		const column = match[1] ?? "";
		const value = interfaceCell(row, column);
		if (value === undefined) continue;
		if (!outside.includes(column)) {
			add(nameOf(column, value));
			continue;
		}
		const words = quotedWords(nameOf(column, value));
		if (!words) continue;
		if (
			!INTERFACE_QUOTE_SOURCES.includes(source) ||
			typeof ref !== "string" ||
			!quoteRefFits(source, ref) ||
			!quotable(ref) ||
			quotes.length >= INTERFACE_OUTSIDE_VALUES_MAX
		)
			return undefined;
		add("«");
		const start = characters;
		add(words);
		quotes.push({ start, end: characters, source, ref });
		add("»");
	}
	add(text.slice(last));
	return { text: filled, quotes };
}
