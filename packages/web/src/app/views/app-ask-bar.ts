import type { HostedStaffAgent } from "../../cloud/types.ts";
import { agentFigure } from "../../ui/avatar.ts";
import { h, icon, replace } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";
import { AppActionRefused, type AppAsk, type AppGate, type AppGateOutcome, type PreparedAsk } from "../app-actions.ts";

export interface AppAskBarHost {
	readonly emblem: () => Node;
	readonly agent: (agentId: string) => HostedStaffAgent | undefined;
	readonly open: (open: boolean) => void;
}

export const ASK_ALLOW_AFTER_MS = 1_000;
export const ASK_DECLINES_BEFORE_QUIET = 3;
const SAVED_MS = 1_800;
const FAILED_MS = 8_000;
const QUIET_MS = 6_000;

let bars = 0;

const oneLine = (value: string) => value.replace(/\s*[\r\n]+\s*/g, " ↵ ").replace(/\t/g, " ");

const TWO_LEVEL = new Set([
	"co.uk",
	"org.uk",
	"ac.uk",
	"gov.uk",
	"me.uk",
	"ltd.uk",
	"plc.uk",
	"net.uk",
	"com.au",
	"net.au",
	"org.au",
	"edu.au",
	"gov.au",
	"co.nz",
	"org.nz",
	"co.jp",
	"ne.jp",
	"or.jp",
	"ac.jp",
	"com.br",
	"org.br",
	"co.za",
	"org.za",
	"com.cn",
	"org.cn",
	"com.mx",
	"co.in",
	"co.kr",
	"com.tw",
	"com.hk",
	"com.sg",
	"com.tr",
	"com.ar",
	"co.il",
	"com.pl",
]);

function site(url: URL): HTMLElement {
	const host = url.hostname;
	const root = host.endsWith(".") ? "." : "";
	const labels = (root ? host.slice(0, -1) : host).split(".");
	const numeric = host.startsWith("[") || /^[\d.]+$/.test(host);
	const kept = numeric ? labels.length : TWO_LEVEL.has(labels.slice(-2).join(".")) ? 3 : 2;
	const lead = labels.slice(0, Math.max(0, labels.length - kept));
	return h(
		"span",
		{ class: "app-ask-site" },
		lead.length ? h("span", { class: "app-ask-site-lead" }, `${lead.join(".")}.`) : null,
		h("span", { class: "app-ask-site-name" }, `${labels.slice(-kept).join(".")}${root}`),
		url.port ? h("span", { class: "app-ask-site-port" }, `:${url.port}`) : null,
	);
}

interface Pending {
	readonly settle: (outcome: AppGateOutcome) => void;
	working: boolean;
}

export class AppAskBar implements AppGate {
	readonly el: HTMLElement;
	readonly #host: AppAskBarHost;
	readonly #titleId = `app-ask-${++bars}`;
	#pending: Pending | undefined;
	#declines = 0;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#stopWaking: (() => void) | undefined;
	#disposed = false;

	constructor(host: AppAskBarHost) {
		this.#host = host;
		this.el = h("section", { class: "app-ask", role: "group", "aria-labelledby": this.#titleId, hidden: true });
	}

	closed(): "busy" | "quiet" | null {
		return this.#pending ? "busy" : this.#declines >= ASK_DECLINES_BEFORE_QUIET ? "quiet" : null;
	}

	ask(ask: AppAsk, perform: PreparedAsk["perform"], keep?: PreparedAsk["keep"]): Promise<AppGateOutcome> {
		const closed = this.#disposed ? "gone" : this.closed();
		if (closed) return Promise.resolve({ outcome: closed });
		return new Promise((resolve) => {
			const pending: Pending = {
				settle: (outcome) => {
					if (this.#pending === pending) this.#pending = undefined;
					resolve(outcome);
				},
				working: false,
			};
			this.#pending = pending;
			this.#show(ask, perform, pending, keep);
		});
	}

	cancel(): void {
		const pending = this.#pending;
		if (!pending || pending.working) return;
		pending.settle({ outcome: "gone" });
		this.#hide();
	}

	reset(): void {
		this.cancel();
		this.#declines = 0;
		if (!this.#pending && !this.el.hidden) this.#hide();
	}

	dispose(): void {
		this.#disposed = true;
		this.#pending?.settle({ outcome: "gone" });
		this.#clear();
		this.el.remove();
	}

	#clear(): void {
		clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#stopWaking?.();
		this.#stopWaking = undefined;
	}

	#hide(): void {
		if (this.#disposed) return;
		this.#clear();
		const within = this.el.contains(document.activeElement);
		this.el.hidden = true;
		replace(this.el);
		this.#host.open(false);
		if (within) this.el.parentElement?.querySelector<HTMLElement>("iframe")?.focus({ preventScroll: true });
	}

	#lines(ask: AppAsk, field: HTMLTextAreaElement | undefined): HTMLElement {
		const line = (label: Node | string, ...value: (Node | string)[]) => [
			h("dt", null, label),
			h("dd", null, ...value),
		];
		const cell = (value: string | null) =>
			value === null
				? h("span", { class: "app-ask-empty" }, t("empty"))
				: h("span", { class: "app-ask-value" }, oneLine(value));
		if (ask.kind === "link") {
			const url = new URL(ask.href);
			return h(
				"dl",
				{ class: "app-ask-lines is-link" },
				...line(t("Site"), site(url)),
				...line(t("Address"), h("span", { class: "app-ask-address", tabindex: "0" }, url.href)),
			);
		}
		if (ask.kind === "answer")
			return h(
				"dl",
				{ class: "app-ask-lines" },
				...line(t("Question"), oneLine(ask.question)),
				...line(t("Your answer"), oneLine(ask.answers.join(", "))),
			);
		if (ask.kind === "tell")
			return h(
				"dl",
				{ class: "app-ask-lines" },
				...line(
					t("About"),
					h("span", { class: "app-ask-value" }, oneLine(ask.app)),
					h("span", { class: "app-ask-dot", "aria-hidden": "true" }, " · "),
					h("span", { class: "app-ask-value" }, ask.about),
				),
				...line(h("label", { for: field?.id }, t("Your note")), field ?? ""),
			);
		return h(
			"dl",
			{ class: "app-ask-lines" },
			...line(t("Table"), oneLine(ask.table)),
			...(ask.row === null ? [] : line(t("Row"), oneLine(ask.row))),
			...ask.changes.flatMap((change) =>
				line(
					change.column,
					...(ask.add
						? [cell(change.after)]
						: [
								h("span", { class: "app-ask-was" }, cell(change.before)),
								h("span", { class: "app-ask-arrow", "aria-label": t("becomes") }, "→"),
								cell(change.after),
							]),
				),
			),
		);
	}

	#field(ask: Extract<AppAsk, { kind: "tell" }>): HTMLTextAreaElement {
		const field = h("textarea", {
			class: "app-ask-field",
			id: `${this.#titleId}-note`,
			rows: "2",
			placeholder: t("Write your note"),
			value: ask.draft,
		});
		const pressed = new Set<string>();
		field.addEventListener("keydown", (event) => {
			if (!event.repeat) pressed.add(event.code);
			else if (!pressed.has(event.code)) event.preventDefault();
		});
		field.addEventListener("keyup", (event) => pressed.delete(event.code));
		const fit = () => {
			if (this.#disposed) return;
			field.style.height = "auto";
			field.style.height = `${field.scrollHeight + field.offsetHeight - field.clientHeight}px`;
		};
		field.addEventListener("input", fit);
		queueMicrotask(fit);
		return field;
	}

	#show(ask: AppAsk, perform: PreparedAsk["perform"], pending: Pending, keep?: PreparedAsk["keep"]): void {
		this.#clear();
		const agent = ask.kind === "answer" || ask.kind === "tell" ? this.#host.agent(ask.agentId) : undefined;
		const name = agent?.displayName ?? t("The agent");
		const title = h(
			"strong",
			{ class: "app-ask-title", id: this.#titleId },
			ask.kind === "answer"
				? t("This app wants to send your answer to {name}", { name })
				: ask.kind === "tell"
					? t("This app wants to send your note to {name}", { name })
					: ask.kind === "link"
						? t("This app wants to open a web page")
						: ask.add
							? t("This app wants to add a row to a company table")
							: t("This app wants to change a row in a company table"),
		);
		const field = ask.kind === "tell" ? this.#field(ask) : undefined;
		const later = h("button", { type: "button", class: "app-ask-button" }, t("Not now"));
		const yes = h(
			"button",
			{ type: "button", class: "app-ask-button is-yes", disabled: true },
			ask.kind === "answer"
				? t("Send answer")
				: ask.kind === "tell"
					? t("Send note")
					: ask.kind === "link"
						? t("Open")
						: ask.add
							? t("Add row")
							: t("Change row"),
		);
		let woke = false;
		let awake = Number.POSITIVE_INFINITY;
		let pressed = -1;
		const ready = () => {
			if (this.#disposed) return;
			const can = woke && !pending.working && (!field || field.value.trim() !== "");
			if (can === !yes.disabled) return;
			yes.disabled = !can;
			yes.classList.toggle("is-awake", can);
			if (can) awake = Date.now();
		};
		const wake = () => {
			clearTimeout(this.#timer);
			if (this.#disposed || document.visibilityState === "hidden") return;
			this.#timer = setTimeout(() => {
				if (this.#disposed) return;
				woke = true;
				ready();
			}, ASK_ALLOW_AFTER_MS);
		};
		document.addEventListener("visibilitychange", wake);
		this.#stopWaking = () => document.removeEventListener("visibilitychange", wake);
		field?.addEventListener("input", ready);
		let holding = ask.kind === "tell" && ask.held === true;
		field?.addEventListener("input", () => {
			if (holding) keep?.(field.value);
		});
		yes.addEventListener("pointerdown", (event) => {
			if ((event as PointerEvent).button === 0) pressed = Date.now();
		});
		yes.addEventListener("keydown", (event) => {
			if ((event.key === "Enter" || event.key === " ") && !event.repeat) pressed = Date.now();
		});
		later.addEventListener("keydown", (event) => {
			if (event.repeat) event.preventDefault();
		});
		const decline = () => {
			if (this.#disposed || this.#pending !== pending || pending.working) return;
			if (holding) keep?.(undefined);
			this.#declines++;
			pending.settle({ outcome: "declined" });
			if (this.#declines < ASK_DECLINES_BEFORE_QUIET) return this.#hide();
			this.#settled(
				h(
					"p",
					{ class: "app-ask-note", role: "status" },
					t("This app asked three times. It can ask again after you reload it."),
				),
				QUIET_MS,
			);
		};
		later.addEventListener("click", decline);
		yes.addEventListener("click", () => {
			if (this.#disposed || this.#pending !== pending || pending.working || yes.disabled || pressed < awake) return;
			const words = field?.value ?? "";
			pending.working = true;
			this.#clear();
			yes.disabled = true;
			later.disabled = true;
			if (field) field.readOnly = true;
			yes.textContent = ask.kind === "row" ? t("Saving…") : ask.kind === "link" ? t("Opening…") : t("Sending…");
			void perform(words).then(
				(note) => {
					if (this.#disposed) return;
					this.#declines = 0;
					if (ask.kind === "link") {
						pending.settle({ outcome: "opened" });
						this.#hide();
						return;
					}
					if (ask.kind === "tell" && note?.held) {
						holding = true;
						pending.working = false;
						later.disabled = false;
						if (field) field.readOnly = false;
						yes.textContent = t("Send note");
						replace(
							held,
							t("{name}'s thread has a message started. Send or clear it there, then send this note.", { name }),
							" ",
							h("a", { class: "app-ask-link", href: note.href }, t("Open")),
						);
						held.setAttribute("role", "status");
						held.hidden = false;
						ready();
						field?.focus({ preventScroll: true });
						return;
					}
					if (ask.kind === "tell" && note && !note.sent) {
						pending.settle({ outcome: "told", sent: false });
						this.#settled(
							h(
								"p",
								{ class: "app-ask-note is-waiting", role: "status" },
								icon("clock"),
								t("Your note waits in {name}'s thread", { name }),
							),
							null,
							h("a", { class: "app-ask-button is-go", href: note.href, onclick: () => this.#hide() }, t("Open")),
						);
						return;
					}
					pending.settle(ask.kind === "tell" ? { outcome: "told", sent: true } : { outcome: "saved" });
					this.#settled(
						h(
							"p",
							{ class: "app-ask-note is-saved", role: "status" },
							icon("check"),
							ask.kind === "row" ? t("Saved") : t("Sent to {name}", { name }),
						),
						SAVED_MS,
					);
				},
				(error: unknown) => {
					if (this.#disposed) return;
					const message =
						error instanceof AppActionRefused ? error.message : t("That could not be saved. Try again.");
					if (ask.kind === "tell" && holding) {
						pending.working = false;
						later.disabled = false;
						if (field) field.readOnly = false;
						yes.textContent = t("Send note");
						replace(held, message);
						held.setAttribute("role", "alert");
						held.hidden = false;
						ready();
						field?.focus({ preventScroll: true });
						return;
					}
					pending.settle({ outcome: "failed", message });
					this.#settled(h("p", { class: "app-ask-note is-failed", role: "alert" }, message), FAILED_MS);
				},
			);
		});
		const lines = this.#lines(ask, field);
		const held = h("p", { class: "app-ask-held", role: "status", hidden: true });
		replace(
			this.el,
			h(
				"span",
				{ class: "app-ask-figure", "aria-hidden": "true" },
				ask.kind === "answer"
					? agentFigure(agent, name, { size: 30, activity: "Waiting", ask: "question" })
					: ask.kind === "tell"
						? agentFigure(agent, name, { size: 30 })
						: this.#host.emblem(),
			),
			h("div", { class: "app-ask-copy" }, title, lines, held),
			h("div", { class: "app-ask-buttons" }, later, yes),
		);
		this.el.onkeydown = (event) => {
			if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
			event.preventDefault();
			event.stopPropagation();
			if (!event.repeat) decline();
		};
		this.el.hidden = false;
		this.el.classList.remove("is-settled");
		this.el.classList.toggle("is-note", ask.kind === "tell");
		if (lines.scrollHeight > lines.clientHeight) lines.tabIndex = 0;
		this.#host.open(true);
		if (field) {
			field.focus({ preventScroll: true });
			field.setSelectionRange(field.value.length, field.value.length);
		} else later.focus({ preventScroll: true });
		wake();
	}

	#settled(note: HTMLElement, ms: number | null, ...ways: HTMLElement[]): void {
		if (this.#disposed) return;
		this.#clear();
		this.el.onkeydown = null;
		const close = h(
			"button",
			{ type: "button", class: "app-ask-button", onclick: () => this.#pending === undefined && this.#hide() },
			t("Close"),
		);
		const within = this.el.contains(document.activeElement);
		replace(this.el, note, h("div", { class: "app-ask-buttons" }, close, ...ways));
		this.el.classList.add("is-settled");
		this.el.classList.remove("is-note");
		this.#host.open(false);
		if (within) (ways[0] ?? close).focus({ preventScroll: true });
		if (ms !== null)
			this.#timer = setTimeout(() => {
				if (!this.#disposed && this.#pending === undefined) this.#hide();
			}, ms);
	}
}
