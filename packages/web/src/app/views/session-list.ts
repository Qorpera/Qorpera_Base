import type { CompanyNeed, CompanySessionsView, CompanyWork } from "../../cloud/company-sessions.ts";
import { agentFigure, figureElement } from "../../ui/avatar.ts";
import { h, icon } from "../../ui/dom.ts";
import { presentationLocale, t } from "../../ui/preferences.ts";
import { agreementLine } from "../agreement-words.ts";
import type { CompanyController } from "../company.ts";
import { agreementsOf } from "../company-agreements.ts";
import {
	type CompanyNames,
	elsewhereWords,
	hasWaitedLong,
	isQuiet,
	needAge,
	needLine,
	needName,
	workLine,
	workName,
} from "../company-words.ts";
import { lettersHash, mailHash, sessionHash, surfaceHash, thingHash } from "../router.ts";
import { surfaceLookOf } from "../surface-kinds.ts";
import { surfaceBySlug, surfacesOf } from "../surfaces-store.ts";
import { threadsOn } from "../threads.ts";
import { sessionCrew } from "./surface-crew.ts";
import type { ThreadRows } from "./thread-list.ts";

const FIGURE_SIZE = 26;
const NEEDS_SHOWN = 3;

export function companyNames(company: CompanyController): CompanyNames {
	return {
		me: company.userId,
		agent: (id) => company.staffById(id)?.displayName ?? t("An agent"),
		member: (id) => company.memberName(id).split(/\s+/)[0] || t("A member"),
	};
}

export function sessionFigure(
	company: CompanyController,
	of: { readonly id: string; readonly staffAgentId: string | null },
	alive: boolean,
	size = FIGURE_SIZE,
): HTMLElement {
	const activity = alive ? "Working" : "Idle";
	const agent = of.staffAgentId ? company.staffById(of.staffAgentId) : undefined;
	if (agent) return agentFigure(agent, agent.displayName, { size, activity, alive: true });
	const crew = sessionCrew(of.id);
	return figureElement(crew.figure, crew.color, { size, identity: `company-session:${of.id}`, activity, alive: true });
}

interface Target {
	readonly kind?: string;
	readonly surfaceSlug: string | null;
	readonly sessionId: string | null;
	readonly conversationId: string | null;
	readonly staffAgentId: string | null;
	readonly mailThread?: string;
}

function inboxOf(company: CompanyController): string {
	return (
		surfacesOf(company)?.state.surfaces.find(
			(surface) => surface.archetype === "ops" && (surface.slug === "inbox" || surface.icon === "mail"),
		)?.slug ?? "inbox"
	);
}

export function targetHref(company: CompanyController, target: Target): string | undefined {
	const profileId = company.profile.profileId;
	if (target.mailThread) return mailHash(profileId, inboxOf(company), target.mailThread);
	if (target.kind === "letter" || target.kind === "letter_failed" || target.kind === "letter_unsure")
		return lettersHash(profileId, target.sessionId ?? undefined);
	if (target.kind === "agreement" && target.sessionId) return `#/c/${profileId}/agreement/${target.sessionId}`;
	if (target.surfaceSlug && !threadsOn(company)) return surfaceHash(profileId, target.surfaceSlug);
	if (target.surfaceSlug && target.sessionId) return sessionHash(profileId, target.sessionId);
	if (target.surfaceSlug) return thingHash(profileId, target.surfaceSlug);
	if (target.conversationId) return `#/c/${profileId}/chat/${target.conversationId}`;
	if (target.staffAgentId) return `#/c/${profileId}/staff/${target.staffAgentId}`;
	return undefined;
}

export function openTarget(company: CompanyController, target: Target): void {
	const href = targetHref(company, target);
	if (!href) return;
	location.hash = href;
	if (threadsOn(company)) return;
	const store = surfacesOf(company);
	const surface = store && target.surfaceSlug ? surfaceBySlug(store.state, target.surfaceSlug) : undefined;
	if (store && surface && target.sessionId && !store.isDirectApply(surface))
		store.openDrawer(surface.id, target.sessionId);
}

interface Row {
	readonly shown: string;
	readonly figure: HTMLElement;
	readonly figureKey: string;
	readonly el: HTMLElement;
}

const TONES = ["needs", "working", "silent", "waiting", "resting"] as const;
export type Tone = (typeof TONES)[number];

export interface RowModel {
	readonly key: string;
	readonly id?: string;
	readonly tone: Tone;
	readonly name: string;
	readonly line: string;
	readonly tag?: string;
	readonly mine: boolean;
	readonly quiet: boolean;
	readonly alive?: boolean;
	readonly figureOf: { readonly id: string; readonly staffAgentId: string | null };
	readonly target?: Target;
	readonly href?: string;
}

function reconcile(parent: HTMLElement, children: readonly HTMLElement[]): void {
	const wanted = new Set<Element>(children);
	for (const child of [...parent.children]) if (!wanted.has(child)) child.remove();
	children.forEach((child, index) => {
		if (parent.children[index] !== child) parent.insertBefore(child, parent.children[index] ?? null);
	});
}

let lists = 0;

export class SessionList {
	readonly el = h("div", { class: "session-list" });
	readonly #company: CompanyController;
	readonly #groups: Readonly<
		Record<Tone, { el: HTMLElement; title: HTMLElement; rows: HTMLElement; none: HTMLElement }>
	>;
	readonly #more: HTMLButtonElement;
	readonly #old: HTMLButtonElement;
	readonly #ended: HTMLButtonElement;
	#rows = new Map<string, Row>();
	#allNeeds = false;
	#allEnded = false;
	#active: string | undefined;
	#shown:
		| { readonly view: CompanySessionsView | undefined; readonly now: number; readonly threads?: ThreadRows }
		| undefined;

	constructor(company: CompanyController, openOld: () => void) {
		this.#company = company;
		const id = ++lists;
		const group = (tone: Tone) => {
			const title = h("h2", { class: "session-list-title", id: `session-list-${id}-${tone}` });
			const rows = h("div", { class: "session-list-rows" });
			const none = h("p", { class: "session-list-none", hidden: true });
			return {
				title,
				rows,
				none,
				el: h(
					"section",
					{ class: `session-list-group is-${tone}`, "aria-labelledby": title.id, hidden: true },
					title,
					rows,
					none,
				),
			};
		};
		this.#groups = {
			needs: group("needs"),
			working: group("working"),
			silent: group("silent"),
			waiting: group("waiting"),
			resting: group("resting"),
		};
		this.#more = h("button", {
			type: "button",
			class: "session-list-more",
			hidden: true,
			onclick: () => {
				this.#allNeeds = !this.#allNeeds;
				this.#again();
			},
		});
		this.#old = h("button", { type: "button", class: "session-list-more", hidden: true, onclick: openOld });
		this.#groups.needs.el.append(this.#more, this.#old);
		this.#ended = h("button", {
			type: "button",
			class: "session-list-more",
			hidden: true,
			onclick: () => {
				this.#allEnded = !this.#allEnded;
				this.#again();
			},
		});
		for (const tone of TONES) this.el.append(this.#groups[tone].el);
		this.el.append(this.#ended);
	}

	#again(): void {
		const shown = this.#shown;
		if (shown) this.update(shown.view, shown.now, this.#active, shown.threads);
	}

	beside: (need: CompanyNeed) => boolean = () => false;

	update(view: CompanySessionsView | undefined, now: number, activeId?: string, threads?: ThreadRows): void {
		this.#active = activeId;
		this.#shown = { view, now, ...(threads ? { threads } : {}) };
		this.el.classList.toggle("has-threads", threads !== undefined);
		const names = companyNames(this.#company);
		const needs = openNeeds(this.#company, view).filter((need) => need.kind !== "agreement" || !this.beside(need));
		const lately = needs.filter((need) => !hasWaitedLong(need, now));
		const first = lately.length > NEEDS_SHOWN + 1 ? lately.slice(0, NEEDS_SHOWN) : lately;
		const hidden = lately.length - first.length;
		const old = needs.length - lately.length;
		const work = (item: CompanyWork, tone: Tone): RowModel => ({
			key: `${tone}:${item.id}`,
			...(item.surfaceSlug && item.sessionId ? { id: item.sessionId } : {}),
			tone,
			name: workName(item, names),
			line: workLine(item, names, now),
			mine: item.askedBy === names.me,
			quiet: tone !== "working" || isQuiet(item, now),
			figureOf: { id: item.id, staffAgentId: item.staffAgentId },
			target: item,
		});
		const next = new Map<string, Row>();
		const draw = (tone: Tone, title: string, models: readonly RowModel[], none?: string) => {
			const group = this.#groups[tone];
			if (group.title.textContent !== title) group.title.textContent = title;
			if (none && group.none.textContent !== none) group.none.textContent = none;
			group.none.hidden = !none || models.length > 0;
			group.el.hidden = models.length === 0 && !none;
			reconcile(
				group.rows,
				models.map((model) => this.#row(model, next)),
			);
		};
		draw("needs", t("Needs you"), [
			...(threads?.needs ?? []),
			...(this.#allNeeds ? lately : first).map((need) => this.#need(need, names, now)),
		]);
		this.#groups.needs.el.hidden = needs.length === 0 && !threads?.needs.length;
		this.#more.hidden = hidden === 0;
		this.#more.textContent = this.#allNeeds ? t("Show less") : t("{count} more wait for you", { count: hidden });
		this.#old.hidden = old === 0;
		this.#old.textContent =
			old === 1 ? t("1 has waited more than a week") : t("{count} have waited more than a week", { count: old });
		this.#more.setAttribute("aria-expanded", String(this.#allNeeds));
		const elsewhere = view?.workingElsewhere ?? 0;
		draw(
			"working",
			t("Working now"),
			[...(threads?.working ?? []), ...(view?.working ?? []).map((item) => work(item, "working"))],
			view ? (elsewhere ? elsewhereWords(elsewhere) : t("Nobody right now")) : undefined,
		);
		this.#groups.working.none.hidden =
			!view || (view.working.length + (threads?.working.length ?? 0) > 0 && !elsewhere);
		const waiting = view?.waiting ?? [];
		draw(
			"silent",
			t("Gone quiet"),
			waiting.filter((item) => item.waits?.for === "sign").map((item) => work(item, "silent")),
		);
		draw("waiting", t("Waiting to start"), [
			...(threads?.waiting ?? []),
			...waiting.filter((item) => item.waits?.for !== "sign").map((item) => work(item, "waiting")),
		]);
		const ended = threads?.ended ?? [];
		draw("resting", t("Not at work"), [...(threads?.resting ?? []), ...(this.#allEnded ? ended : [])]);
		this.#ended.hidden = ended.length === 0;
		this.#ended.textContent = this.#allEnded
			? t("Hide what has ended")
			: ended.length === 1
				? t("1 agent has ended")
				: t("{count} agents have ended", { count: ended.length });
		this.#ended.setAttribute("aria-expanded", String(this.#allEnded));
		this.#rows = next;
	}

	#need(need: CompanyNeed, names: CompanyNames, now: number): RowModel {
		const age = needAge(need, now);
		const id =
			need.mailThread ??
			need.sessionId ??
			need.conversationId ??
			need.surfaceSlug ??
			`${need.kind}:${need.title}:${need.since}`;
		return {
			key: `needs:${need.kind}:${id}`,
			...(need.surfaceSlug && need.sessionId ? { id: need.sessionId } : {}),
			tone: "needs",
			name: needName(need, names),
			line:
				need.kind === "agreement"
					? agreementLine(
							agreementsOf(this.#company)?.state.view?.standing.find(
								(item) => item.agreementId === need.sessionId,
							),
						)
					: needLine(need, now),
			...(age ? { tag: age } : {}),
			mine: false,
			quiet: false,
			figureOf: { id, staffAgentId: need.staffAgentId },
			target: need,
		};
	}

	#isActive(model: RowModel): boolean {
		return this.#active !== undefined && model.id === this.#active;
	}

	#row(model: RowModel, next: Map<string, Row>): HTMLElement {
		const href = model.href ?? (model.target && targetHref(this.#company, model.target));
		const kept = this.#rows.get(model.key);
		const alive = model.alive ?? (model.tone === "working" && !model.quiet);
		const figureKey = JSON.stringify([model.figureOf, alive, presentationLocale()]);
		const shown = JSON.stringify([
			figureKey,
			model.name,
			model.line,
			model.tag,
			model.mine,
			model.quiet,
			model.target,
			href,
			this.#isActive(model),
		]);
		const broken = kept?.figure.matches("[data-figure-disposed], [data-motion-unavailable]");
		if (kept?.shown === shown && !broken) {
			next.set(model.key, kept);
			return kept.el;
		}
		const figure =
			kept?.figureKey === figureKey && !broken
				? kept.figure
				: model.target?.mailThread
					? h("span", { class: "session-row-letter" }, icon("mail"))
					: sessionFigure(this.#company, model.figureOf, alive);
		const copy = h(
			"span",
			{ class: "session-row-copy" },
			h("strong", null, model.name),
			h("small", null, model.line),
		);
		const el = h(
			href ? "a" : "div",
			{
				class: `session-row rail-agent-hub-row is-${model.tone}${model.quiet ? " is-quiet" : ""}${this.#isActive(model) ? " active" : ""}`,
				...(this.#isActive(model) ? { "aria-current": "page" } : {}),
				title: `${model.name}: ${model.line}`,
				"data-session-row": model.key,
				...(href
					? {
							href,
							draggable: "false",
							onclick: (event: MouseEvent) => {
								if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
								event.preventDefault();
								if (model.target) openTarget(this.#company, model.target);
								else location.hash = href;
							},
						}
					: {}),
			},
			h("span", { class: "session-row-figure" }, figure),
			copy,
			model.mine ? h("span", { class: "session-row-mine" }, t("you")) : null,
			model.tag ? h("span", { class: "session-row-tag" }, model.tag) : null,
			h("span", { class: "session-row-dot", "aria-hidden": "true" }),
		);
		const focused = kept !== undefined && document.activeElement === kept.el;
		next.set(model.key, { shown, figure, figureKey, el });
		if (focused) queueMicrotask(() => el.isConnected && el.focus({ preventScroll: true }));
		return el;
	}
}

export function openNeeds(company: CompanyController, view: CompanySessionsView | undefined): readonly CompanyNeed[] {
	const agreed = agreementsOf(company)?.state.view;
	const answered = new Set(
		[...(agreed?.standing ?? []), ...(agreed?.past ?? [])]
			.filter((item) => !item.needsYou)
			.map((item) => item.agreementId),
	);
	return (view?.needs ?? []).filter((need) => need.kind !== "agreement" || !answered.has(need.sessionId ?? ""));
}

export function hasAgreementCard(company: CompanyController, need: CompanyNeed): boolean {
	const standing = agreementsOf(company)?.state.view?.standing ?? [];
	return need.kind === "agreement" && standing.some((item) => item.agreementId === need.sessionId);
}

export function mailboxHref(company: CompanyController): string | undefined {
	const inbox = surfacesOf(company)?.state.surfaces.find(
		(surface) => surface.status === "active" && surfaceLookOf(surface).kind === "inbox",
	);
	return inbox ? surfaceHash(company.profile.profileId, inbox.slug) : undefined;
}
