import { createAbortScope } from "../../cloud/abort-scope.ts";
import type { HostedConnectorConnection, HostedConnectorReturn, WebConnectors } from "../../cloud/connectors.ts";
import type { HostedStaffAgent } from "../../cloud/types.ts";
import { agentFigure, figureElement } from "../../ui/avatar.ts";
import { SurfaceDialog } from "../../ui/dialog.ts";
import { h, replace, spinner } from "../../ui/dom.ts";
import { presentationLocale, t } from "../../ui/preferences.ts";
import { BANK_SUMMARY_PATH } from "../bank-page.ts";
import { BANK_SETUP_PATH, type BankSetup, parseBankSetup } from "../bank-setup.ts";
import {
	type BankCategory,
	type BankPoint,
	type BankRhythm,
	type BankSummary,
	parseBankSummary,
} from "../bank-summary.ts";
import type { CompanyController } from "../company.ts";

export type BankConnectionClient = Pick<WebConnectors, "list" | "beginSignIn" | "finishSignIn">;

const BANKS = [
	"Danske Bank",
	"Nordea",
	"Jyske Bank",
	"Sydbank",
	"Nykredit Bank",
	"Arbejdernes Landsbank",
	"Spar Nord Bank",
	"Lunar",
] as const;

function returnReason(reason: unknown): string {
	switch (reason) {
		case "declined":
			return t("No account was shared with Qorpera.");
		case "expired":
			return t("The sign-in took too long. Try again.");
		case "browser_mismatch":
			return t("The sign-in was finished in another browser. Start it again here.");
		case "state_unknown":
			return t("This sign-in link is no longer valid. Try again.");
		default:
			return t("The bank did not complete the sign-in. Try again.");
	}
}

function startReason(reason: unknown): string {
	switch (reason) {
		case "bank_service_inactive":
			return t("Not available yet: Qorpera's bank connection is not active yet.");
		case "bank_unavailable":
			return t("This bank is not available for that account type right now.");
		case "rate_limited":
			return t("The bank is busy right now. Wait a moment and try again.");
		default:
			return t("The sign-in could not be started. Try again.");
	}
}

let pendingReturn: HostedConnectorReturn | undefined;

export function noteBankReturn(outcome: HostedConnectorReturn | undefined): void {
	pendingReturn = outcome?.connector === "bank" ? outcome : undefined;
}

type Tab = "overview" | "in" | "out";
type Range = "quarter" | "year";

const IN_COLOURS = ["#00c878", "#2f80ed", "#00bfb3", "#f59e0b", "#7868d7", "#87674c", "#b3afaa"];
const OUT_COLOURS = ["#f26b5e", "#f59e0b", "#3d86df", "#b45cf0", "#00bfb3", "#87674c", "#7868d7", "#b3afaa"];
const CHART_WIDTH = 812;
const CHART_HEIGHT = 230;
const CHART_TOP = 18;
const CHART_BOTTOM = 204;

const kroner = new Intl.NumberFormat("da-DK", { maximumFractionDigits: 0 });
const kronerExact = new Intl.NumberFormat("da-DK", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money = (amount: number) => t("{amount} kr", { amount: kroner.format(Math.round(amount)) });
const exactMoney = (amount: number) =>
	t("{amount} kr", {
		amount: (Number.isInteger(amount) ? kroner : kronerExact).format(amount),
	});

export function parseKroner(value: string): number | null {
	const match = /^(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d{1,2}))?$/.exec(value.replace(/\s/g, ""));
	if (!match) return null;
	const whole = Number((match[1] ?? "").replace(/\./g, ""));
	const ore = Number((match[2] ?? "").padEnd(2, "0"));
	const amount = whole + ore / 100;
	return Number.isFinite(amount) && amount > 0 && amount < 1e12 ? amount : null;
}

function axisStep(range: number): number {
	const raw = range / 5;
	if (!(raw > 0)) return 1;
	const power = 10 ** Math.floor(Math.log10(raw));
	return ([1, 2, 2.5, 5, 10].find((multiple) => multiple * power >= raw) ?? 10) * power;
}

function day(value: string): Date {
	return new Date(`${value}T12:00:00Z`);
}

// WHY: Cache Intl.DateTimeFormat instances per locale so chart pointermove and month labels avoid repeated formatter allocations.
const dateFormatters = new Map<string, Intl.DateTimeFormat>();
const compactFormatters = new Map<string, Intl.NumberFormat>();

function cachedDateFormatter(key: string, create: () => Intl.DateTimeFormat): Intl.DateTimeFormat {
	let formatter = dateFormatters.get(key);
	if (!formatter) {
		formatter = create();
		dateFormatters.set(key, formatter);
	}
	return formatter;
}

function cachedCompactFormatter(locale: string, decimals: number): Intl.NumberFormat {
	const key = `${locale}:${decimals}`;
	let formatter = compactFormatters.get(key);
	if (!formatter) {
		formatter = new Intl.NumberFormat(locale, {
			notation: "compact",
			minimumFractionDigits: 0,
			maximumFractionDigits: decimals,
		});
		compactFormatters.set(key, formatter);
	}
	return formatter;
}

function shortDate(value: string): string {
	const locale = presentationLocale();
	return cachedDateFormatter(
		`${locale}:shortDate`,
		() => new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", timeZone: "UTC" }),
	).format(day(value));
}

function monthName(value: string, style: "long" | "short"): string {
	const locale = presentationLocale();
	return cachedDateFormatter(
		`${locale}:month:${style}`,
		() => new Intl.DateTimeFormat(locale, { month: style, timeZone: "UTC" }),
	).format(day(`${value}-15`));
}

function updatedDate(iso: string): string {
	const locale = presentationLocale();
	return cachedDateFormatter(
		`${locale}:updated`,
		() => new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }),
	).format(new Date(iso));
}

function rhythmLabel(rhythm: BankRhythm): string {
	const labels: Record<BankRhythm, () => string> = {
		once: () => t("Once"),
		daily: () => t("Every day"),
		weekdays: () => t("Weekdays"),
		weekly: () => t("Weekly"),
		monthly: () => t("Monthly"),
		quarterly: () => t("Every quarter"),
		yearly: () => t("Every year"),
		"each-payout": () => t("Each payout"),
		"now-and-then": () => t("Now and then"),
	};
	return labels[rhythm]();
}

function smoothed(points: readonly BankPoint[]): number[] {
	const weights = [1, 2, 3, 2, 1];
	return points.map((_, index) => {
		let sum = 0;
		let total = 0;
		weights.forEach((weight, offset) => {
			const point = points[index + offset - 2];
			if (!point) return;
			sum += point.saldo * weight;
			total += weight;
		});
		return sum / total;
	});
}

function curve(points: readonly (readonly [number, number])[]): string {
	const first = points[0];
	if (!first) return "";
	let path = `M${first[0].toFixed(1)},${first[1].toFixed(1)}`;
	for (let index = 0; index < points.length - 1; index++) {
		const p1 = points[index] ?? first;
		const p0 = points[index - 1] ?? p1;
		const p2 = points[index + 1] ?? p1;
		const p3 = points[index + 2] ?? p2;
		const c1 = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6];
		const c2 = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6];
		path += ` C${c1[0]?.toFixed(1)},${c1[1]?.toFixed(1)} ${c2[0]?.toFixed(1)},${c2[1]?.toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`;
	}
	return path;
}

const SVG = "http://www.w3.org/2000/svg";
function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string>): SVGElementTagNameMap[K] {
	const element = document.createElementNS(SVG, tag);
	for (const [name, value] of Object.entries(attrs)) element.setAttribute(name, value);
	return element;
}

class BankView {
	readonly el = h("section", { class: "page bank" });
	readonly company: CompanyController;
	readonly #container: HTMLElement;
	#disposed = false;
	#text: string | undefined;
	#summary: BankSummary | null = null;
	#setupText: string | undefined;
	#setup: BankSetup | null = null;
	#opening = false;
	#tab: Tab = "overview";
	#range: Range = "year";
	#hover = -1;
	#open = "";
	#hovered = "";
	#categoriesShown = true;
	#monthsShown = true;
	#dialog: SurfaceDialog | null = null;
	readonly #closed = () => this.dispose();
	#hoverLine: HTMLElement | null = null;
	#hoverRaf: number | null = null;
	#drawScope: AbortController | null = null;
	#connection: BankConnectionClient | undefined;
	readonly #navigate: (url: string) => void;
	readonly #lifetime = new AbortController();
	#readSeq = 0;
	#connectionReadStarted = false;
	#bank: HostedConnectorConnection | null | undefined;
	#bankUnread = false;
	#finishing = false;
	#note: { tone: "ok" | "error"; text: string } | undefined;

	constructor(container: HTMLElement, company: CompanyController, options: BankPageOptions = {}) {
		this.#container = container;
		this.company = company;
		this.#connection = options.connection?.();
		this.#navigate = options.navigate ?? ((url) => location.assign(url));
		company.signal.addEventListener("abort", this.#closed, { once: true });
		if (company.signal.aborted) {
			this.dispose();
		}
	}

	get disposed(): boolean {
		return this.#disposed;
	}

	#isActive(): boolean {
		return !this.#disposed && !this.#lifetime.signal.aborted && !this.company.signal.aborted;
	}

	#cancelHoverRaf(): void {
		if (this.#hoverRaf !== null) {
			cancelAnimationFrame(this.#hoverRaf);
			this.#hoverRaf = null;
		}
	}

	tryConsumePendingReturn(): boolean {
		if (!this.#isActive() || !pendingReturn || !this.#connection || this.#finishing) return false;
		if (pendingReturn.signIn.companyId.toLowerCase() !== this.company.profile.profileId.toLowerCase()) return false;
		const outcome = pendingReturn;
		pendingReturn = undefined;
		void this.#finish(outcome);
		return true;
	}

	#canConnect(): boolean {
		const role = this.company.store.get().team?.role;
		return this.#connection !== undefined && (role === "owner" || role === "admin");
	}

	async #readConnection(): Promise<void> {
		const client = this.#connection;
		if (!client || !this.#isActive()) return;
		const seq = ++this.#readSeq;
		try {
			const connections = await client.list(this.#lifetime.signal);
			if (!this.#isActive() || seq !== this.#readSeq) return;
			this.#bank =
				connections
					.filter(
						(item) => item.connectorId === "bank" && item.status === "active" && item.ownerKind === "company",
					)
					.sort((left, right) => right.version - left.version)[0] ?? null;
			this.#bankUnread = false;
		} catch {
			if (!this.#isActive() || seq !== this.#readSeq) return;
			this.#bank = undefined;
			this.#bankUnread = true;
		}
		this.#redraw();
	}

	#connectionLines(): HTMLElement[] {
		const lines: HTMLElement[] = [];
		if (this.#finishing)
			lines.push(h("div", { class: "bank-note-line" }, spinner(t("Finishing the bank connection"))));
		if (this.#note)
			lines.push(h("p", { class: `bank-note-line is-${this.#note.tone}`, role: "status" }, this.#note.text));
		if (this.#bankUnread && this.#canConnect())
			lines.push(
				h(
					"p",
					{ class: "bank-note-line is-error", role: "status" },
					t("The bank connection could not be read."),
					" ",
					h(
						"button",
						{
							type: "button",
							class: "btn btn-small",
							onclick: () => {
								this.#bankUnread = false;
								this.#redraw();
								void this.#readConnection();
							},
						},
						t("Try again"),
					),
				),
			);
		return lines;
	}

	async #finish(outcome: HostedConnectorReturn): Promise<void> {
		const client = this.#connection;
		if (!client || !this.#isActive()) return;
		if (outcome.signIn.companyId.toLowerCase() !== this.company.profile.profileId.toLowerCase()) return;
		if (outcome.connection === "failed") {
			this.#note = { tone: "error", text: `${t("The bank was not connected.")} ${returnReason(outcome.reason)}` };
			await this.#readConnection();
			return;
		}
		this.#finishing = true;
		this.#redraw();
		try {
			await client.finishSignIn(outcome, this.#lifetime.signal);
			if (!this.#isActive()) return;
			this.#note = { tone: "ok", text: t("The bank is connected. Its numbers arrive here within a few minutes.") };
		} catch (error) {
			if (!this.#isActive()) return;
			const reason = (error as { reason?: unknown } | undefined)?.reason;
			this.#note = { tone: "error", text: `${t("The bank was not connected.")} ${returnReason(reason)}` };
		} finally {
			this.#finishing = false;
		}
		if (!this.#isActive()) return;
		await this.#readConnection();
	}

	update(text: string | undefined, setupText: string | undefined, loading: boolean, options?: BankPageOptions): void {
		if (!this.#isActive()) return;
		if (!this.#connection && options?.connection) {
			this.#connection = options.connection();
		}
		if (this.tryConsumePendingReturn()) {
			this.#connectionReadStarted = true;
		} else if (this.#connection && !this.#connectionReadStarted) {
			this.#connectionReadStarted = true;
			void this.#readConnection();
		}
		if (setupText !== this.#setupText) {
			this.#setupText = setupText;
			this.#setup = parseBankSetup(setupText);
		}
		const state = this.company.store.get();
		const role = state.team?.role ?? null;
		const finance = this.#financeAgent();
		const cofounder = this.company.staffById(this.company.cofounderId());
		const team = [
			finance?.id,
			finance?.displayName,
			finance?.appearance,
			cofounder?.displayName,
			state.team?.capabilities.write ?? false,
		];
		const key = JSON.stringify([text ?? null, setupText ?? null, loading, presentationLocale(), role, team]);
		if (key === this.el.dataset.drawn) return;
		this.el.dataset.drawn = key;
		if (text !== this.#text) {
			this.#text = text;
			this.#summary = text === undefined ? null : parseBankSummary(text);
			this.#hover = -1;
		}
		this.#draw(loading);
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#cancelHoverRaf();
		this.#drawScope?.abort();
		this.#drawScope = null;
		this.company.signal.removeEventListener("abort", this.#closed);
		this.#lifetime.abort();
		this.#dialog?.close(false);
		this.#dialog = null;
		if (views.get(this.#container) === this) views.delete(this.#container);
	}

	#redraw(): void {
		if (!this.#isActive()) return;
		this.#draw(this.el.dataset.loading === "true");
	}

	#draw(loading: boolean): void {
		if (!this.#isActive()) return;
		this.#cancelHoverRaf();
		this.#drawScope?.abort();
		this.#drawScope = new AbortController();
		this.el.dataset.loading = String(loading);
		if (loading) {
			replace(this.el, h("div", { class: "bank-waiting" }, spinner(t("Opening company"))));
			return;
		}
		const summary = this.#summary;
		if (!summary) {
			replace(this.el, this.#empty(this.#text !== undefined));
			return;
		}
		const tabs = h(
			"div",
			{ class: "bank-tabs", role: "tablist", "aria-label": t("Bank") },
			(
				[
					["overview", t("Overview")],
					["in", t("Money in")],
					["out", t("Money out")],
				] as const
			).map(([tab, label]) =>
				h(
					"button",
					{
						type: "button",
						role: "tab",
						class: "bank-tab",
						dataset: { focusKey: `tab:${tab}` },
						"aria-selected": String(this.#tab === tab),
						onclick: () => {
							this.#tab = tab;
							this.#open = "";
							this.#redraw();
						},
					},
					label,
				),
			),
		);
		const scrolled = this.el.querySelector<HTMLElement>(".bank-scroll");
		const keep = scrolled !== null && scrolled.dataset.tab === this.#tab ? scrolled.scrollTop : 0;
		const active = document.activeElement;
		const focusKey = active instanceof HTMLElement && this.el.contains(active) ? active.dataset.focusKey : undefined;
		const body =
			this.#tab === "overview" ? this.#overview(summary) : this.#detail(summary, this.#tab === "in" ? "in" : "out");
		replace(
			this.el,
			tabs,
			h(
				"div",
				{ class: "bank-scroll", "data-scroll-key": "bank", dataset: { tab: this.#tab } },
				h(
					"div",
					{ class: "bank-column" },
					...this.#connectionLines(),
					summary.pausedSince ? this.#paused(summary) : null,
					h("div", { class: summary.pausedSince ? "bank-dimmed" : "" }, body),
				),
			),
		);
		const scroller = this.el.querySelector<HTMLElement>(".bank-scroll");
		if (scroller && keep > 0) scroller.scrollTop = keep;
		if (focusKey !== undefined)
			[...this.el.querySelectorAll<HTMLElement>("[data-focus-key]")]
				.find((control) => control.dataset.focusKey === focusKey)
				?.focus({ preventScroll: true });
	}

	#empty(unreadable: boolean): HTMLElement {
		const note = this.#connectionLines();
		if (unreadable)
			return h(
				"div",
				{ class: "bank-empty" },
				h("h1", null, t("The bank summary can't be read")),
				h("p", null, t("Its file in the company folder doesn't follow the bank summary format.")),
			);
		if (this.#finishing) return h("div", { class: "bank-empty" }, ...note);
		if (this.#bank)
			return h(
				"div",
				{ class: "bank-empty" },
				h("h1", null, t("The bank is connected")),
				...note,
				h("p", null, t("Its saldo and what comes in and goes out show here within a few minutes.")),
			);
		return this.#setupPage(note);
	}

	#financeAgent(): HostedStaffAgent | undefined {
		const active = this.company.store.get().staff.filter((agent) => agent.employmentStatus === "active");
		const named = this.#setup?.agent?.toLocaleLowerCase();
		return (
			(named ? active.find((agent) => agent.displayName.trim().toLocaleLowerCase() === named) : undefined) ??
			active
				.filter((agent) => agent.templateId === "financial-officer")
				.sort((left, right) => left.createdAt.localeCompare(right.createdAt))[0]
		);
	}

	#setupPage(note: HTMLElement[]): HTMLElement {
		const state = this.company.store.get();
		const finance = this.#financeAgent();
		const cofounder = this.company.staffById(this.company.cofounderId());
		const cofounderName =
			cofounder && cofounder.displayName.trim().toLowerCase() !== "co-founder" ? cofounder.displayName : undefined;
		const setup = this.#setup;
		const mayWrite = state.team?.capabilities.write === true && !state.accessLost;
		const agentName = finance?.displayName ?? setup?.agent ?? t("The finance agent");
		const companyDone = setup?.company.status === "done";
		const accountDone = setup?.account.status === "done";
		const hired = finance !== undefined || setup !== null;
		const done = [hired, companyDone, accountDone, false];
		const here = done.indexOf(false);
		const status = here === 1 ? setup?.company.status : here === 2 ? setup?.account.status : undefined;
		const talk = (agent: HostedStaffAgent, label: string, text: string | undefined, primary = true) =>
			h(
				"button",
				{
					type: "button",
					class: primary ? "btn btn-primary" : "btn",
					disabled: this.#opening,
					onclick: () => void this.#talk(agent, text),
				},
				label,
			);
		const actions: (HTMLElement | null)[] = [];
		if (here === 0 && cofounder && mayWrite)
			actions.push(
				talk(
					cofounder,
					cofounderName
						? t("Ask {name} to hire one", { name: cofounderName })
						: t("Ask the Co-Founder to hire one"),
					t(
						"Please hire a finance agent for the company. I'd like them to register the company with a CVR number and open a business bank account that Qorpera can read.",
					),
				),
			);
		if ((here === 1 || here === 2) && finance && mayWrite) {
			if (status === "working" || status === "your_turn")
				actions.push(
					talk(
						finance,
						t("Open {name}'s thread", { name: finance.displayName }),
						undefined,
						status === "your_turn",
					),
				);
			else
				actions.push(
					talk(
						finance,
						t("Ask {name} to start", { name: finance.displayName }),
						here === 1
							? t(
									"Please register the company with a CVR number and open a business bank account that Qorpera can read. Tell me when I need to sign with MitID.",
								)
							: t(
									"Please open a business bank account for the company that Qorpera can read. Tell me when I need to sign with MitID.",
								),
					),
				);
		}
		if (here === 3) {
			if (this.#canConnect() && this.#bank === null)
				actions.push(
					h(
						"button",
						{ type: "button", class: "btn btn-primary", onclick: () => this.#openConnect(undefined, undefined) },
						t("Connect the bank"),
					),
				);
			else if (this.#connection !== undefined && !this.#canConnect())
				actions.push(h("p", { class: "bank-setup-hint" }, t("An owner or admin can connect the company's bank.")));
		}
		const progress =
			status === "your_turn"
				? h(
						"div",
						{ class: "bank-setup-turn", role: "status" },
						h("span", { class: "bank-setup-pill" }, t("Your turn")),
						h("span", null, setup?.yourTurn ?? t("{name} has something for you to sign.", { name: agentName })),
					)
				: status === "working"
					? h(
							"div",
							{ class: "bank-setup-working", role: "status" },
							h("span", { class: "bank-setup-dots", "aria-hidden": "true" }, h("i"), h("i"), h("i")),
							t("{name} is on it", { name: agentName }),
						)
					: null;
		const steps: { title: string; text: string; result: string }[] = [
			{
				title: t("Hire a finance agent"),
				text: cofounderName
					? t("{name} finds one for the company. Getting the bank in place is their job.", {
							name: cofounderName,
						})
					: t("The Co-Founder finds one for the company. Getting the bank in place is their job."),
				result: t("{name} is on the team.", { name: agentName }),
			},
			{
				title: t("Register the company"),
				text: t(
					"{name} helps you choose between ApS and sole trader, and prepares the registration on virk.dk. You sign with MitID.",
					{ name: agentName },
				),
				result: setup?.company.cvr ? t("CVR {number}", { number: setup.company.cvr }) : t("Registered"),
			},
			{
				title: t("Open a business account"),
				text: t("{name} finds a bank Qorpera can read and fills in the application. You sign with MitID.", {
					name: agentName,
				}),
				result: setup?.account.bank ?? t("Opened"),
			},
			{
				title: t("Connect it here"),
				text: t("Half a minute with MitID on the bank's own page. Then the saldo shows here."),
				result: "",
			},
		];
		const figure = finance
			? agentFigure(finance, finance.displayName, { size: 76, className: "bank-setup-figure" })
			: hired
				? figureElement("acorn", undefined, { size: 76, className: "bank-setup-figure" })
				: figureElement("acorn", undefined, { size: 76, still: true, className: "bank-setup-figure is-waiting" });
		return h(
			"div",
			{ class: "bank-setup" },
			this.#canConnect() && this.#bank === null && here !== 3
				? h(
						"button",
						{
							type: "button",
							class: "bank-setup-have",
							onclick: () => this.#openConnect(undefined, undefined),
						},
						t("Already have a bank account?"),
					)
				: null,
			h(
				"div",
				{ class: "bank-setup-column" },
				h(
					"div",
					{ class: "bank-setup-hero" },
					figure,
					h("h1", null, t("Let's get the company a bank account")),
					h(
						"p",
						null,
						t("{name} does the paperwork. You only sign with MitID when it's your turn.", { name: agentName }),
					),
				),
				...note,
				h(
					"div",
					{ class: "bank-setup-progress" },
					h("span", null, t("Step {step} of {steps}", { step: here + 1, steps: steps.length })),
					h(
						"span",
						{
							class: "bank-setup-bar",
							role: "progressbar",
							"aria-label": t("Bank setup"),
							"aria-valuemin": "0",
							"aria-valuemax": String(steps.length),
							"aria-valuenow": String(here),
						},
						h("i", { style: `--done: ${here / steps.length}` }),
					),
				),
				h(
					"ol",
					{ class: "bank-setup-steps" },
					steps.map((step, index) =>
						h(
							"li",
							{
								class: `bank-setup-step ${index < here ? "is-done" : index === here ? "is-here" : "is-next"}`,
								style: `--i: ${index}`,
								...(index === here ? { "aria-current": "step" } : {}),
							},
							h(
								"span",
								{ class: "bank-setup-mark", "aria-hidden": "true" },
								index < here ? "✓" : String(index + 1),
							),
							h(
								"div",
								{ class: "bank-setup-body" },
								h("h2", null, step.title),
								h("p", null, index < here ? step.result : step.text),
								index === here ? progress : null,
								index === here && actions.length ? h("div", { class: "bank-setup-actions" }, ...actions) : null,
							),
						),
					),
				),
			),
		);
	}

	async #talk(agent: HostedStaffAgent, text: string | undefined): Promise<void> {
		if (this.#opening || !this.#isActive()) return;
		const company = this.company;
		const profileId = company.profile.profileId;
		const from = location.hash;
		const isCofounder = agent.id === company.cofounderId();
		this.#opening = true;
		this.#note = undefined;
		this.#redraw();
		try {
			let sessionId: string;
			if (isCofounder) {
				const opened = await company.openCofounderConversation();
				if (!opened.sessionId) throw new Error(opened.reason ?? t("The Co-Founder's thread can't be opened here."));
				sessionId = opened.sessionId;
			} else sessionId = await company.openStaffConversation(agent);
			if (!this.#isActive()) return;
			if (text && !(company.conversation(sessionId).get().draft ?? "").includes(text))
				company.addToDraft(sessionId, { text, quotes: [] });
			if (location.hash === from)
				location.hash = isCofounder ? `#/c/${profileId}` : `#/c/${profileId}/staff/${agent.id}`;
		} catch (error) {
			if (!this.#isActive()) return;
			this.#note = {
				tone: "error",
				text: error instanceof Error && error.message ? error.message : t("The thread could not be opened."),
			};
		} finally {
			this.#opening = false;
		}
		if (this.#isActive()) this.#redraw();
	}

	#paused(summary: BankSummary): HTMLElement {
		return h(
			"div",
			{ class: "bank-paused", role: "status" },
			h(
				"strong",
				null,
				t("{bank} paused sharing on {date}.", { bank: summary.bank, date: shortDate(summary.pausedSince ?? "") }),
			),
			" ",
			h("span", null, t("Banks ask again every 180 days. It takes half a minute with MitID.")),
			this.#canConnect() && this.#bank
				? h(
						"button",
						{
							type: "button",
							class: "btn btn-small",
							onclick: () => this.#openConnect(this.#bank?.secretId, summary.bank),
						},
						t("Connect again"),
					)
				: null,
		);
	}

	#openConnect(existingSecretId: string | undefined, bank: string | undefined): void {
		const client = this.#connection;
		if (!client || !this.#isActive()) return;
		this.#dialog?.close(false);
		let chosen: string = BANKS.find((name) => name === bank) ?? "Danske Bank";
		let personal = false;
		let step = 1;
		let starting = false;
		let failedMessage: string | null = null;
		const attempt = new AbortController();
		const dialog = new SurfaceDialog(t("Connect the company's bank"), "bank-connect-dialog", () => {
			attempt.abort();
			if (this.#dialog === dialog) this.#dialog = null;
		});
		this.#dialog = dialog;
		const start = async () => {
			if (!this.#isActive()) return;
			starting = true;
			failedMessage = null;
			draw();
			const scope = createAbortScope([this.#lifetime.signal, this.company.signal, attempt.signal]);
			const signal = scope.signal;
			try {
				const url = await client.beginSignIn("bank", existingSecretId, signal, {
					name: chosen,
					country: "DK",
					psuType: personal ? "personal" : "business",
				});
				if (signal.aborted || !this.#isActive()) return;
				this.#navigate(url);
			} catch (error) {
				if (signal.aborted || !this.#isActive()) return;
				starting = false;
				failedMessage = startReason((error as { reason?: unknown } | undefined)?.reason);
				draw();
			} finally {
				scope.dispose();
			}
		};
		const draw = () => {
			const body =
				step === 1
					? h(
							"div",
							{ class: "bank-put-step" },
							h("p", null, t("Which bank does the company use?")),
							h(
								"div",
								{ class: "bank-connect-banks", role: "radiogroup", "aria-label": t("Bank") },
								BANKS.map((name) =>
									h(
										"button",
										{
											type: "button",
											role: "radio",
											class: "bank-put-kind",
											"aria-checked": String(chosen === name),
											onclick: () => {
												chosen = name;
												draw();
											},
										},
										h("span", { class: "bank-put-radio", "aria-hidden": "true" }),
										h("span", null, h("strong", null, name)),
									),
								),
							),
							h(
								"label",
								{ class: "bank-connect-personal" },
								h("input", {
									type: "checkbox",
									checked: personal,
									onchange: (event: Event) => {
										if (event.target instanceof HTMLInputElement) personal = event.target.checked;
									},
								}),
								h("span", null, t("The account is in my own name, not the company's")),
							),
						)
					: h(
							"div",
							{ class: "bank-put-step" },
							h("p", null, h("strong", null, t("Next, you log in at {bank}", { bank: chosen }))),
							h(
								"ul",
								{ class: "bank-connect-points" },
								h("li", null, t("You use your MitID on the bank's own page.")),
								h("li", null, t("Qorpera never sees your login.")),
								h("li", null, t("You choose which accounts to share.")),
								h("li", null, t("Agents can read balances and payments. They can't pay.")),
							),
							failedMessage ? h("p", { class: "bank-put-wrong", role: "alert" }, failedMessage) : null,
						);
			replace(
				dialog.content,
				h("h2", { class: "bank-put-title" }, t("Connect the company's bank")),
				body,
				h(
					"div",
					{ class: "bank-put-actions" },
					step === 2
						? h(
								"button",
								{
									type: "button",
									class: "btn",
									disabled: starting,
									onclick: () => {
										step = 1;
										failedMessage = null;
										draw();
									},
								},
								t("Back"),
							)
						: h("span"),
					h(
						"button",
						{
							type: "button",
							class: "btn btn-primary",
							disabled: starting,
							onclick: () => {
								if (step === 1) {
									step = 2;
									draw();
								} else void start();
							},
						},
						step === 1
							? t("Continue")
							: starting
								? t("Opening {bank}…", { bank: chosen })
								: t("Go to {bank}", { bank: chosen }),
					),
				),
			);
		};
		draw();
		dialog.open();
	}

	#overview(summary: BankSummary): HTMLElement {
		const hoverLine = h("span", { class: "bank-hover" }, this.#hoverText(summary));
		this.#hoverLine = hoverLine;
		const updated = updatedDate(summary.updatedAt);
		return h(
			"div",
			{ class: "bank-overview" },
			h(
				"section",
				{ class: "bank-saldo", "aria-label": t("Saldo") },
				h(
					"div",
					{ class: "bank-saldo-head" },
					h(
						"div",
						null,
						h("span", { class: "bank-label" }, t("Saldo")),
						h("div", { class: "bank-amount" }, money(summary.saldo)),
						h(
							"div",
							{ class: "bank-sub" },
							h("span", null, t("Disponibel"), " ", h("strong", null, money(summary.disponibel))),
							h("span", null, t("Reserveret"), " ", money(summary.reserveret)),
							hoverLine,
						),
					),
					h(
						"button",
						{ type: "button", class: "btn btn-primary bank-put", onclick: () => this.#openPut(summary) },
						t("Put in money"),
					),
				),
				this.#chart(summary),
				h(
					"div",
					{ class: "bank-range", role: "group", "aria-label": t("Range") },
					(
						[
							["quarter", t("3 months")],
							["year", t("1 year")],
						] as const
					).map(([range, label]) =>
						h(
							"button",
							{
								type: "button",
								dataset: { focusKey: `range:${range}` },
								"aria-pressed": String(this.#range === range),
								onclick: () => {
									this.#range = range;
									this.#hover = -1;
									this.#redraw();
								},
							},
							label,
						),
					),
				),
				h("small", { class: "bank-updated" }, t("{bank} · updated {when}", { bank: summary.bank, when: updated })),
			),
			this.#inAndOut(summary),
		);
	}

	#points(summary: BankSummary): { points: BankPoint[]; today: number; expected: Set<number> } {
		const last = summary.history[summary.history.length - 1];
		const days = this.#range === "year" ? 365 : 91;
		const from = last ? new Date(day(last.date).getTime() - days * 86_400_000).toISOString().slice(0, 10) : "";
		const history = summary.history.filter((point) => point.date >= from);
		const points = [...history, ...summary.expected];
		return {
			points,
			today: history.length - 1,
			expected: new Set(summary.expected.map((_, index) => history.length + index)),
		};
	}

	#hoverText(summary: BankSummary, series = this.#points(summary)): string {
		const { points, today, expected } = series;
		const point = points[this.#hover];
		if (this.#hover < 0 || this.#hover === today || !point) return "";
		return expected.has(this.#hover)
			? t("Expected around {date}: {amount}", { date: shortDate(point.date), amount: money(point.saldo) })
			: t("{date}: {amount}", { date: shortDate(point.date), amount: money(point.saldo) });
	}

	#chart(summary: BankSummary): HTMLElement {
		const series = this.#points(summary);
		const { points, today, expected } = series;
		const wrap = h("div", { class: "bank-chart" });
		if (points.length < 2 || today < 0) {
			wrap.append(
				h("p", { class: "bank-note" }, t("The saldo over time shows once the bank has shared a few days.")),
			);
			return wrap;
		}
		const drawn = smoothed(points);
		const least = Math.min(...drawn);
		const most = Math.max(...drawn);
		const step = Math.max(1, axisStep(most - least || Math.abs(most) || 1));
		const low = Math.floor(least / step) * step;
		const high = Math.max(low + step, Math.ceil(most / step) * step);
		const x = (index: number) => (index / (points.length - 1)) * CHART_WIDTH;
		const y = (value: number) => CHART_BOTTOM - ((value - low) / (high - low || 1)) * (CHART_BOTTOM - CHART_TOP);
		const xy = drawn.map((value, index) => [x(index), y(value)] as const);
		const line = curve(xy.slice(0, today + 1));
		const ahead = curve(xy.slice(today));
		const chart = svg("svg", {
			viewBox: `0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`,
			role: "img",
			"aria-label": t("The saldo over the last {range}, with what is expected ahead dotted", {
				range: this.#range === "year" ? t("year") : t("3 months"),
			}),
		});
		const gradient = svg("linearGradient", { id: "bank-area", x1: "0", x2: "0", y1: "0", y2: "1" });
		gradient.append(
			svg("stop", { offset: "0", "stop-color": "#00c878", "stop-opacity": "0.16" }),
			svg("stop", { offset: "1", "stop-color": "#00c878", "stop-opacity": "0" }),
		);
		const defs = svg("defs", {});
		defs.append(gradient);
		let grid = "";
		const plot = h("div", { class: "bank-chart-plot" });
		const labels: HTMLElement[] = [];
		const values = Array.from({ length: Math.round((high - low) / step) + 1 }, (_, line) => low + line * step);
		const unit = [1e12, 1e9, 1e6, 1e3].find((each) => Math.max(Math.abs(low), Math.abs(high)) >= each) ?? 1;
		const decimals = Math.min(3, Math.max(0, Math.ceil(Math.log10(unit / step))));
		const compact = cachedCompactFormatter(presentationLocale(), decimals);
		let names = values.map((value) => compact.format(value));
		if (new Set(names).size !== names.length) names = values.map((value) => kroner.format(value));
		values.forEach((value, index) => {
			grid += `M0,${y(value).toFixed(1)} L${CHART_WIDTH},${y(value).toFixed(1)} `;
			plot.append(
				h(
					"span",
					{ class: "bank-axis bank-axis-y", style: `top:${((y(value) / CHART_HEIGHT) * 100).toFixed(2)}%` },
					names[index],
				),
			);
		});
		const cursor = svg("line", { y1: "0", y2: String(CHART_BOTTOM), class: "bank-cursor" });
		const dot = svg("circle", { r: "5", class: "bank-dot" });
		chart.append(
			defs,
			svg("path", { d: grid, class: "bank-grid" }),
			svg("path", { d: `${line} L${x(today)},${CHART_BOTTOM} L0,${CHART_BOTTOM} Z`, fill: "url(#bank-area)" }),
			svg("path", { d: line, class: "bank-line" }),
			svg("path", { d: ahead, class: "bank-ahead" }),
			cursor,
			dot,
		);
		const place = () => {
			const shown = this.#hover >= 0 && this.#hover < xy.length ? this.#hover : today;
			const at = xy[shown];
			if (!at) return;
			cursor.setAttribute("x1", at[0].toFixed(1));
			cursor.setAttribute("x2", at[0].toFixed(1));
			cursor.classList.toggle("is-shown", shown !== today);
			dot.setAttribute("cx", at[0].toFixed(1));
			dot.setAttribute("cy", at[1].toFixed(1));
			dot.classList.toggle("bank-dot-ahead", expected.has(shown));
			if (this.#hoverLine) this.#hoverLine.textContent = this.#hoverText(summary, series);
		};
		place();
		let lastMonth = "";
		points.forEach((each, index) => {
			const month = each.date.slice(0, 7);
			if (month === lastMonth) return;
			lastMonth = month;
			if (index === 0 || (this.#range === "year" && Number(month.slice(5)) % 2 === 0)) return;
			labels.push(
				h(
					"span",
					{ class: "bank-axis bank-axis-x", style: `left:${((x(index) / CHART_WIDTH) * 100).toFixed(2)}%` },
					monthName(month, "short"),
				),
			);
		});
		plot.prepend(chart);
		wrap.append(plot, ...labels);
		let cachedBox: DOMRect | null = null;
		let pendingClientX = 0;
		const signal = this.#drawScope?.signal;
		window.addEventListener(
			"resize",
			() => {
				cachedBox = null;
			},
			signal ? { signal } : undefined,
		);
		wrap.addEventListener("pointerenter", () => {
			cachedBox = chart.getBoundingClientRect();
		});
		wrap.addEventListener("pointermove", (event) => {
			pendingClientX = event.clientX;
			if (this.#hoverRaf !== null) return;
			this.#hoverRaf = requestAnimationFrame(() => {
				this.#hoverRaf = null;
				if (!this.#isActive() || !chart.isConnected) return;
				cachedBox ??= chart.getBoundingClientRect();
				if (cachedBox.width <= 0) return;
				const index = Math.round(((pendingClientX - cachedBox.left) / cachedBox.width) * (points.length - 1));
				const next = Math.max(0, Math.min(points.length - 1, index));
				if (next === this.#hover) return;
				this.#hover = next;
				place();
			});
		});
		wrap.addEventListener("pointerleave", () => {
			this.#cancelHoverRaf();
			cachedBox = null;
			if (this.#hover === -1) return;
			this.#hover = -1;
			place();
		});
		return wrap;
	}

	#inAndOut(summary: BankSummary): HTMLElement {
		const months = summary.months.slice(-6);
		const top = Math.max(1, ...months.flatMap((month) => [month.in, month.out]));
		return h(
			"section",
			{ class: "bank-flow", "aria-label": t("In and out") },
			h(
				"div",
				{ class: "bank-flow-head" },
				h("h2", null, t("In and out")),
				h(
					"div",
					{ class: "bank-flow-links" },
					h("button", { type: "button", class: "btn", onclick: () => this.#go("in") }, t("Money in")),
					h("button", { type: "button", class: "btn", onclick: () => this.#go("out") }, t("Money out")),
				),
			),
			h(
				"div",
				{ class: "bank-bars" },
				months.map((month) => {
					const net = month.in - month.out;
					return h(
						"div",
						{ class: "bank-bar-month" },
						h(
							"div",
							{ class: "bank-bar-pair" },
							h("span", {
								class: "bank-bar bank-bar-in",
								style: `height:${((month.in / top) * 100).toFixed(1)}%`,
								title: t("{month} in: {amount}", {
									month: monthName(month.month, "long"),
									amount: money(month.in),
								}),
							}),
							h("span", {
								class: "bank-bar bank-bar-out",
								style: `height:${((month.out / top) * 100).toFixed(1)}%`,
								title: t("{month} out: {amount}", {
									month: monthName(month.month, "long"),
									amount: money(month.out),
								}),
							}),
						),
						h("span", { class: "bank-bar-label" }, monthName(month.month, "short")),
						h(
							"span",
							{ class: net >= 0 ? "bank-net bank-net-up" : "bank-net bank-net-down" },
							`${net >= 0 ? "+" : "−"}${money(Math.abs(net))}`,
						),
					);
				}),
			),
		);
	}

	#go(tab: Tab): void {
		this.#tab = tab;
		this.#open = "";
		this.#redraw();
	}

	#detail(summary: BankSummary, side: "in" | "out"): HTMLElement {
		const part = side === "in" ? summary.moneyIn : summary.moneyOut;
		const colours = side === "in" ? IN_COLOURS : OUT_COLOURS;
		const total = part.categories.reduce((sum, category) => sum + category.total, 0);
		const months = summary.months.slice(-12);
		const average = months.length ? months.reduce((sum, month) => sum + month[side], 0) / months.length : 0;
		const repeating = side === "out" ? summary.moneyOut.repeating : null;
		return h(
			"div",
			{ class: `bank-detail bank-detail-${side}` },
			h(
				"div",
				{ class: "bank-detail-head" },
				h(
					"div",
					null,
					h("span", { class: "bank-label" }, monthName(part.month, "long")),
					h("div", { class: "bank-amount bank-amount-side" }, money(total)),
				),
				h(
					"div",
					{ class: "bank-detail-side" },
					h(
						"span",
						{ class: "bank-label" },
						side === "out" && repeating !== null ? t("Repeats every month") : t("Average a month"),
					),
					h(
						"div",
						{ class: "bank-amount-small" },
						money(side === "out" && repeating !== null ? repeating : average),
					),
				),
			),
			this.#categories(part.categories, colours, total, side),
			this.#months(months, side),
			side === "out"
				? summary.moneyOut.later.map((later) =>
						h(
							"div",
							{ class: "bank-later" },
							h("span", null, t("Also coming: {name}", { name: later.name })),
							h(
								"span",
								null,
								h("strong", null, money(later.amount)),
								" ",
								t("on {date}", { date: shortDate(later.date) }),
							),
						),
					)
				: null,
		);
	}

	#fold(title: string, shown: boolean, toggle: () => void): HTMLButtonElement {
		return h(
			"button",
			{
				type: "button",
				class: "bank-fold",
				dataset: { focusKey: `fold:${title}` },
				"aria-expanded": String(shown),
				onclick: toggle,
			},
			h("span", { class: "bank-chevron", "aria-hidden": "true" }),
			title,
		);
	}

	#categories(
		categories: readonly BankCategory[],
		colours: readonly string[],
		total: number,
		side: "in" | "out",
	): HTMLElement {
		const section = h(
			"section",
			{ class: "bank-section" },
			this.#fold(side === "in" ? t("Where it comes from") : t("Where it goes"), this.#categoriesShown, () => {
				this.#categoriesShown = !this.#categoriesShown;
				this.#redraw();
			}),
		);
		if (!this.#categoriesShown) return section;
		if (categories.length === 0) {
			section.append(h("p", { class: "bank-note" }, t("Nothing this month yet.")));
			return section;
		}
		const colour = (index: number) => colours[index % colours.length] ?? "#b3afaa";
		const disc = h("div", {
			class: "bank-ring",
			role: "img",
			"aria-label": categories
				.map((category) => `${category.name} ${Math.round((category.total / (total || 1)) * 100)}%`)
				.join(", "),
		});
		const holeName = h("span");
		const holeAmount = h("strong");
		const paint = () => {
			let at = 0;
			const stops: string[] = [];
			categories.forEach((category, index) => {
				const from = (at / (total || 1)) * 100;
				const to = ((at + category.total) / (total || 1)) * 100;
				const gap = Math.max(from, to - 0.6);
				const tint = this.#hovered && this.#hovered !== category.name ? `${colour(index)}40` : colour(index);
				stops.push(
					`${tint} ${from.toFixed(2)}% ${gap.toFixed(2)}%`,
					`var(--bg) ${gap.toFixed(2)}% ${to.toFixed(2)}%`,
				);
				at += category.total;
			});
			disc.style.background = `conic-gradient(${stops.join(", ")})`;
			const focus = categories.find((category) => category.name === this.#hovered);
			holeName.textContent = focus ? focus.name : t("Total");
			holeAmount.textContent = money(focus ? focus.total : total);
		};
		paint();
		const ring = h(
			"div",
			{ class: "bank-ring-wrap" },
			disc,
			h("div", { class: "bank-ring-hole" }, holeName, holeAmount),
		);
		const list = h(
			"div",
			{ class: "bank-categories" },
			categories.map((category, index) => {
				const open = this.#open === category.name;
				const row = h(
					"div",
					{ class: "bank-category" },
					h(
						"button",
						{
							type: "button",
							class: "bank-category-row",
							dataset: { focusKey: `category:${category.name}` },
							"aria-expanded": String(open),
							onclick: () => {
								this.#open = open ? "" : category.name;
								this.#redraw();
							},
							onpointerenter: () => {
								if (this.#hovered === category.name) return;
								this.#hovered = category.name;
								paint();
							},
						},
						h("span", { class: "bank-swatch", style: `background:${colour(index)}` }),
						h(
							"span",
							{ class: "bank-category-name" },
							category.name,
							category.items.length > 1 ? h("small", null, ` ${category.items.length}`) : null,
						),
						h("span", { class: "bank-share" }, `${Math.round((category.total / (total || 1)) * 100)}%`),
						h("span", { class: "bank-category-amount" }, money(category.total)),
						h("span", { class: "bank-chevron bank-chevron-down", "aria-hidden": "true" }),
					),
				);
				if (open)
					row.append(
						h(
							"div",
							{ class: "bank-items" },
							category.items.map((item) =>
								h(
									"div",
									{ class: "bank-item" },
									h("span", { class: "bank-item-name" }, item.name),
									h("span", null, rhythmLabel(item.rhythm)),
									h("span", null, item.next ? shortDate(item.next) : "—"),
									h("span", { class: "bank-item-amount" }, money(item.amount)),
								),
							),
						),
					);
				return row;
			}),
		);
		list.addEventListener("pointerleave", () => {
			if (!this.#hovered) return;
			this.#hovered = "";
			paint();
		});
		section.append(h("div", { class: "bank-split" }, ring, list));
		return section;
	}

	#months(months: readonly BankSummary["months"][number][], side: "in" | "out"): HTMLElement {
		const section = h(
			"section",
			{ class: "bank-section" },
			this.#fold(t("Each month"), this.#monthsShown, () => {
				this.#monthsShown = !this.#monthsShown;
				this.#redraw();
			}),
		);
		if (!this.#monthsShown) return section;
		const top = Math.max(1, ...months.map((month) => month[side]));
		section.append(
			h(
				"div",
				{ class: "bank-year" },
				months.map((month, index) =>
					h(
						"div",
						{ class: "bank-year-month" },
						h("span", {
							class: `bank-year-bar bank-year-${side}${index === months.length - 1 ? " bank-year-now" : ""}`,
							style: `height:${((month[side] / top) * 100).toFixed(1)}%`,
							title: `${monthName(month.month, "long")}: ${money(month[side])}`,
						}),
						h("span", { class: "bank-bar-label" }, monthName(month.month, "short")),
					),
				),
			),
		);
		return section;
	}

	#openPut(summary: BankSummary): void {
		if (!this.#isActive()) return;
		this.#dialog?.close(false);
		const state = this.company.store.get();
		const cofounder =
			state.staff.find((agent) => agent.id === this.company.cofounderId())?.displayName ?? t("the Co-Founder");
		const member = state.team?.members.find((each) => each.userId === this.company.userId)?.displayName ?? "";
		let kind: "loan" | "shares" = "loan";
		let amount = "";
		let step = 1;
		let wrong = false;
		const dialog = new SurfaceDialog(t("Put in money"), "bank-put-dialog", () => {
			if (this.#dialog === dialog) this.#dialog = null;
		});
		this.#dialog = dialog;
		const draw = () => {
			const amountText = exactMoney(parseKroner(amount) ?? 0);
			const transferText =
				kind === "loan"
					? t("Loan from {name}", { name: member || t("the owner") })
					: t("Share capital, {name}", { name: member || t("the owner") });
			const copy = (value: string) =>
				h(
					"button",
					{
						type: "button",
						class: "btn btn-small",
						onclick: (event: MouseEvent) => {
							const target = event.currentTarget;
							void navigator.clipboard?.writeText(value).then(
								() => {
									if (target instanceof HTMLButtonElement && target.isConnected)
										target.textContent = t("Copied");
								},
								() => {},
							);
						},
					},
					t("Copy"),
				);
			const body =
				step === 1
					? h(
							"div",
							{ class: "bank-put-step" },
							h(
								"label",
								{ class: "bank-put-amount" },
								h("span", null, t("How much")),
								h(
									"span",
									{ class: "bank-put-field" },
									h("input", {
										type: "text",
										inputmode: "decimal",
										value: amount,
										"aria-label": t("Amount in kroner"),
										"aria-invalid": wrong ? "true" : null,
										oninput: (event: Event) => {
											if (event.target instanceof HTMLInputElement) amount = event.target.value;
										},
									}),
									h("span", null, t("kr")),
								),
								wrong
									? h(
											"small",
											{ class: "bank-put-wrong", role: "alert" },
											t("Write an amount like 50.000 or 1.250,50."),
										)
									: null,
							),
							h(
								"div",
								{ class: "bank-put-kinds", role: "radiogroup", "aria-label": t("How the money goes in") },
								(
									[
										[
											"loan",
											t("A loan to the company"),
											t("You can take it back later. {agent} writes a short loan paper for the books.", {
												agent: cofounder,
											}),
										],
										[
											"shares",
											t("More share capital"),
											t(
												"It stays in the company for good, and has to be registered with the Danish Business Authority. {agent} prepares it, and you sign with MitID.",
												{ agent: cofounder },
											),
										],
									] as const
								).map(([value, title, about]) =>
									h(
										"button",
										{
											type: "button",
											role: "radio",
											class: "bank-put-kind",
											"aria-checked": String(kind === value),
											onclick: () => {
												kind = value;
												draw();
											},
										},
										h("span", { class: "bank-put-radio", "aria-hidden": "true" }),
										h("span", null, h("strong", null, title), h("small", null, about)),
									),
								),
							),
						)
					: h(
							"div",
							{ class: "bank-put-step" },
							h(
								"p",
								null,
								t(
									"Send {amount} from your own bank to the company's account, with this text on the transfer:",
									{ amount: amountText },
								),
							),
							h(
								"div",
								{ class: "bank-put-details" },
								h("span", null, t("To")),
								summary.payTo
									? h("strong", null, `${summary.bank} · ${summary.payTo.reg} ${summary.payTo.account}`)
									: h("span", null, t("The account number shows once the bank shares it.")),
								summary.payTo ? copy(`${summary.payTo.reg} ${summary.payTo.account}`) : h("span"),
								h("span", null, t("Text")),
								h("strong", null, transferText),
								copy(transferText),
							),
							h(
								"p",
								{ class: "bank-note" },
								kind === "loan"
									? t(
											"It shows here as money in when it arrives. Tell {agent}, so the books keep it as a loan from you.",
											{
												agent: cofounder,
											},
										)
									: t(
											"It shows here as money in when it arrives. Tell {agent}, so the registration can be prepared.",
											{
												agent: cofounder,
											},
										),
							),
						);
			replace(
				dialog.content,
				h("h2", { class: "bank-put-title" }, t("Put in money")),
				body,
				h(
					"div",
					{ class: "bank-put-actions" },
					step === 2
						? h(
								"button",
								{
									type: "button",
									class: "btn",
									onclick: () => {
										step = 1;
										draw();
									},
								},
								t("Back"),
							)
						: h("span"),
					h(
						"button",
						{
							type: "button",
							class: "btn btn-primary",
							onclick: () => {
								if (step === 1) {
									wrong = parseKroner(amount) === null;
									if (!wrong) step = 2;
									draw();
								} else dialog.close();
							},
						},
						step === 1 ? t("Continue") : t("Done"),
					),
				),
			);
		};
		draw();
		dialog.open();
	}
}

const views = new WeakMap<HTMLElement, BankView>();

export interface BankPageOptions {
	readonly connection?: () => BankConnectionClient;
	readonly navigate?: (url: string) => void;
}

export function disposeBank(container: HTMLElement): void {
	const view = views.get(container);
	if (!view) return;
	views.delete(container);
	view.dispose();
}

export function renderBank(container: HTMLElement, company: CompanyController, options: BankPageOptions = {}): void {
	const state = company.store.get();
	let view = views.get(container);
	if (!view || view.el.parentElement !== container || view.company !== company || view.disposed) {
		view?.dispose();
		view = new BankView(container, company, options);
		views.set(container, view);
		replace(container, view.el);
	}
	view.update(
		state.interfaceFolder?.files.get(BANK_SUMMARY_PATH),
		state.interfaceFolder?.files.get(BANK_SETUP_PATH),
		state.interfaceFolder === undefined,
		options,
	);
}
