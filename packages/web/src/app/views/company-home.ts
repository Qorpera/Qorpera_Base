import { connectionLost, describeError } from "../../cloud/client.ts";
import type { CompanySessionsView, CompanyThing, CompanyWentLive } from "../../cloud/company-sessions.ts";
import { button, fmtTime, h, icon, notice } from "../../ui/dom.ts";
import { matchesKey } from "../../ui/keys.ts";
import { isPhoneLayout } from "../../ui/layout.ts";
import { presentationLocale, t } from "../../ui/preferences.ts";
import type { CompanyController } from "../company.ts";
import { needsModelAccount } from "../company.ts";
import { agreementsOf } from "../company-agreements.ts";
import { companyNow } from "../company-now.ts";
import { companySessionsOf } from "../company-sessions.ts";
import {
	atWorkWords,
	clockWords,
	dayWords,
	hasWaitedLong,
	loginWords,
	type StillWords,
	stateWords,
	stillWords,
	type ThingGroup,
	thingGroup,
	thingLine,
	undoneLine,
	wentLiveLine,
	whenWords,
} from "../company-words.ts";
import { decidedAndTakenBack, tookBackWords } from "../decided-words.ts";
import { everybodyOf } from "../everybody.ts";
import { lettersHash, navigate, siteHash, surfaceHash, thingHash, threadHash } from "../router.ts";
import { surfaceBySlug, surfacesOf } from "../surfaces-store.ts";
import { calledAs } from "../thread-words.ts";
import { threadsOf, threadsOn } from "../threads.ts";
import { AgreementCards, type AgreementsHost } from "./agreements.ts";
import { OldList } from "./old-list.ts";
import { openEverybody } from "./open-everybody.ts";
import { companyNames, mailboxHref, openNeeds, openTarget, SessionList, sessionFigure } from "./session-list.ts";
import { threadRows } from "./thread-list.ts";

const SHOWN_AT_FIRST = 12;
const PICTURES = 6;
const WRITTEN_LONG_AGO_MS = 24 * 60 * 60_000;
const TICK_MS = 30_000;
const LONG_AIM = 70;

export interface CompanyHomeHost {
	readonly companyName: string;
	send(text: string, signal: AbortSignal): Promise<string>;
	pictured(thing: CompanyThing): boolean;
	picture(thing: CompanyThing, shown: (shown: boolean) => void, signal: AbortSignal): HTMLElement;
	openLogins(): void;
	turnCheckInOn(): void;
	answerAgreement: AgreementsHost["answer"];
	newInterface?: () => void;
}

const asked = new WeakSet<CompanyController>();
const open = new Map<CompanyController, CompanyHome>();

export function askForSession(company: CompanyController): void {
	const home = open.get(company);
	if (home) {
		home.ask();
		return;
	}
	asked.add(company);
	navigate({ name: "company", profileId: company.profile.profileId, section: "home" });
}

const wantsOld = new WeakSet<CompanyController>();

export function openOldNeeds(company: CompanyController): void {
	const home = open.get(company);
	if (home) {
		home.openOld();
		return;
	}
	wantsOld.add(company);
	navigate({ name: "company", profileId: company.profile.profileId, section: "home" });
}

interface Card {
	readonly el: HTMLElement;
	readonly view: HTMLElement;
	readonly words: HTMLElement;
	readonly foot: HTMLElement;
	shown: string;
	site: string | undefined;
	stop: AbortController;
}

function place(grid: HTMLElement, cards: readonly Card[]): void {
	const wanted = new Set<Element>(cards.map((card) => card.el));
	for (const child of [...grid.children]) if (!wanted.has(child)) child.remove();
	const framed = new Set<Element>(cards.filter((card) => card.site).map((card) => card.el));
	cards.forEach(({ el }, index) => {
		let there = grid.children[index];
		// WHY: moving a live frame loads its page again, so the other cards move around it.
		while (there && there !== el && framed.has(el) && el.parentElement === grid && !framed.has(there)) {
			grid.append(there);
			there = grid.children[index];
		}
		if (there !== el) grid.insertBefore(el, there ?? null);
	});
}

export class CompanyHome {
	readonly el: HTMLElement;
	readonly loginSlot = h("div", { class: "company-still-login" });
	readonly #company: CompanyController;
	readonly #host: CompanyHomeHost;
	readonly #lifetime = new AbortController();
	readonly #title = h("h1", { class: "company-aim" });
	readonly #line = h("p", { class: "company-aim-line" });
	readonly #newAgent = button(
		t("New agent"),
		() => navigate({ name: "company", profileId: this.#company.profile.profileId, section: "thread", id: "new" }),
		{ primary: true },
	);
	readonly #writeAim = button(
		t("Write what you want to achieve"),
		() => this.ask(`${t("This is what we want to achieve:")} `),
		{ small: true },
	);
	readonly #stale = h("div", { class: "company-stale", hidden: true });
	readonly #still = h("section", { class: "company-still", hidden: true });
	readonly #keys = h("div", { class: "company-stale", hidden: true });
	readonly #day = h("section", { class: "company-day", hidden: true });
	readonly #each = h("details", { class: "company-each", hidden: true });
	readonly #agreements: AgreementCards;
	readonly #knows = h("section", { class: "company-knows", hidden: true });
	readonly #input: HTMLTextAreaElement;
	readonly #sendButton: HTMLButtonElement;
	readonly #chips = h("div", { class: "company-ask-chips" });
	readonly #problem = h("div", { class: "company-ask-problem", role: "alert" });
	readonly #sessions: SessionList;
	readonly #old: OldList;
	readonly #madeTitle = h("h2");
	readonly #tabs = h("div", { class: "company-made-tabs", role: "group" });
	readonly #grid = h("div", { class: "company-made-grid" });
	readonly #more = h("div", { class: "company-made-more" });
	readonly #cards = new Map<string, Card>();
	readonly #tick: ReturnType<typeof setInterval>;
	#group: ThingGroup | "all" = "all";
	#all = false;
	#sending = false;
	#drawn = new Map<string, string>();
	#loginStill = false;
	#writable = false;
	readonly #inner = h("div", { class: "company-home-inner" });
	readonly #parts: Readonly<Record<"head" | "ask" | "sessions" | "made", HTMLElement>>;
	#phone: boolean | undefined;

	constructor(company: CompanyController, host: CompanyHomeHost) {
		this.#company = company;
		this.#host = host;
		this.#sessions = new SessionList(company, () => this.openOld());
		this.#old = new OldList(company, this.#lifetime.signal);
		this.#agreements = new AgreementCards({
			answer: (agreement, answer, says) => host.answerAgreement(agreement, answer, says),
			threadHref: (threadId) => threadHash(company.profile.profileId, threadId),
			mailbox: () => mailboxHref(company),
		});
		const label = t("Ask, or start something new");
		this.#input = h("textarea", {
			class: "company-ask-input",
			rows: 1,
			placeholder: label,
			"aria-label": label,
			oninput: () => this.#syncAsk(),
			onkeydown: (event: KeyboardEvent) => {
				if (!matchesKey(event, "accept") || event.shiftKey || event.isComposing) return;
				event.preventDefault();
				void this.#send();
			},
		});
		this.#sendButton = h(
			"button",
			{ type: "submit", class: "company-ask-send", "aria-label": t("Send"), disabled: true },
			icon("arrow_up"),
		);
		this.el = h("section", { class: "page company-home" }, this.#inner);
		this.#parts = {
			head: h("header", { class: "company-home-head" }, this.#title, this.#line, this.#writeAim),
			ask: h(
				"section",
				{ class: "company-ask", "aria-label": label },
				h(
					"form",
					{
						class: "company-ask-form",
						onsubmit: (event: Event) => {
							event.preventDefault();
							void this.#send();
						},
					},
					this.#input,
					this.#sendButton,
				),
				this.#problem,
				this.#chips,
			),
			sessions: h("div", { class: "company-home-sessions" }, this.#sessions.el, this.#newAgent),
			made: h(
				"section",
				{ class: "company-made" },
				h("div", { class: "company-made-head" }, this.#madeTitle, this.#tabs),
				this.#grid,
				this.#more,
			),
		};
		this.#arrange(isPhoneLayout());
		const sessions = companySessionsOf(company);
		sessions?.store.subscribe(() => this.update());
		this.#tick = setInterval(() => this.update(), TICK_MS);
		window.addEventListener("resize", () => this.update(), { signal: this.#lifetime.signal });
		open.set(company, this);
		this.update();
		if (asked.delete(company)) queueMicrotask(() => this.ask());
	}

	#arrange(phone: boolean): void {
		if (this.#phone === phone) return;
		this.#phone = phone;
		const { head, ask, sessions, made } = this.#parts;
		const day = [this.#day, this.#each];
		const order = phone
			? [
					this.#stale,
					head,
					this.#still,
					sessions,
					this.#old.el,
					this.#agreements.el,
					this.#keys,
					...day,
					this.#knows,
					ask,
					made,
				]
			: [
					this.#stale,
					head,
					this.#agreements.el,
					this.#still,
					this.#keys,
					...day,
					this.#old.el,
					ask,
					this.#knows,
					sessions,
					made,
				];
		const active = document.activeElement;
		this.#inner.replaceChildren(...order);
		if (active instanceof HTMLElement && this.#inner.contains(active)) active.focus({ preventScroll: true });
	}

	openOld(): void {
		this.#old.open();
	}

	ask(text?: string): void {
		if (text !== undefined) this.#input.value = text;
		this.#syncAsk();
		this.#input.focus();
		this.#input.setSelectionRange(this.#input.value.length, this.#input.value.length);
	}

	get showsLogin(): boolean {
		return this.#loginStill;
	}

	dispose(): void {
		if (open.get(this.#company) === this) open.delete(this.#company);
		clearInterval(this.#tick);
		this.#lifetime.abort();
		for (const card of this.#cards.values()) card.stop.abort();
		this.#cards.clear();
	}

	update(): void {
		if (this.#lifetime.signal.aborted) return;
		const now = Date.now();
		const failed = companySessionsOf(this.#company)?.state.failed ?? false;
		const view = companyNow(this.#company);
		const writable = this.#company.store.get().team?.capabilities.write !== false;
		this.#writable = writable;
		this.#input.disabled = !writable || this.#sending;
		this.#redraw("stale", this.#stale, [failed, view?.at], () =>
			failed
				? [
						notice(
							"neutral",
							view
								? t("This is how it was {time}. Reading it again…", { time: fmtTime(view.at) })
								: t("Can't read what the company is doing right now. Trying again…"),
						),
					]
				: [],
		);
		this.#drawHead(view, now);
		const keys = threadsOf(this.#company)?.state.view?.secretsNotReleased ?? [];
		this.#redraw("keys", this.#keys, keys, () =>
			keys.length
				? [
						notice(
							"neutral",
							...keys.map(({ name, changed }) =>
								h(
									"p",
									null,
									changed
										? t(
												"{name} has been changed. Your agents don't get the new one before Qorpera has looked at it.",
												{ name },
											)
										: t("Your agents don't get {name} yet. Qorpera looks at each new key first.", { name }),
								),
							),
						),
					]
				: [],
		);
		this.#drawStill(view, now);
		this.#drawDay(view, now);
		this.#old.update(
			openNeeds(this.#company, view).filter((need) => hasWaitedLong(need, now)),
			writable,
		);
		if (view && wantsOld.delete(this.#company)) queueMicrotask(() => this.openOld());
		this.#drawChips(view, writable);
		this.#agreements.update(agreementsOf(this.#company)?.state.view, now);
		this.#drawKnows();
		this.#arrange(isPhoneLayout());
		if (this.#phone) {
			const threads = threadsOf(this.#company)?.state.view;
			this.#newAgent.hidden = !(threads?.on && threads.mayStart);
			this.#sessions.update(
				view,
				now,
				undefined,
				threads?.on
					? threadRows(
							this.#company.profile.profileId,
							threads.threads,
							now,
							agreementsOf(this.#company)?.state.view,
						)
					: undefined,
			);
		}
		this.#drawMade(view, now);
	}

	#redraw(part: string, el: HTMLElement, model: unknown, build: () => readonly (Node | null)[]): void {
		const key = JSON.stringify([presentationLocale(), model]);
		if (this.#drawn.get(part) === key) return;
		this.#drawn.set(part, key);
		const children = build().filter((child): child is Node => child !== null);
		const presses = () => [...el.querySelectorAll<HTMLElement>("button, a, summary")];
		const focused = presses().indexOf(document.activeElement as HTMLElement);
		el.replaceChildren(...children);
		el.hidden = children.length === 0;
		if (focused >= 0) presses()[focused]?.focus({ preventScroll: true });
	}

	#drawHead(view: CompanySessionsView | undefined, now: number): void {
		const aim = view?.aim;
		const title = aim?.says ?? this.#host.companyName;
		if (this.#title.textContent !== title) this.#title.textContent = title;
		this.#title.classList.toggle("is-long", title.length > LONG_AIM);
		const old = aim && now - Date.parse(aim.at) > WRITTEN_LONG_AGO_MS;
		const line = [
			!view ? "" : !aim ? t("You have not written yet what you want to achieve.") : aim.line,
			old ? t("Written {time}.", { time: whenWords(aim.at, now) }) : "",
			view && !threadsOn(this.#company) && view.working.length + view.workingElsewhere > 0 ? atWorkWords(view) : "",
		]
			.filter(Boolean)
			.join(" ");
		if (this.#line.textContent !== line) this.#line.textContent = line;
		this.#line.hidden = !line;
		this.#writeAim.hidden = !view || Boolean(aim) || !this.#writable;
	}

	#drawStill(view: CompanySessionsView | undefined, now: number): void {
		const names = companyNames(this.#company);
		const words: StillWords | undefined = view && stillWords(view, names, now);
		const login = view?.checkIn && !view.still ? loginWords(view.checkIn, names, now) : undefined;
		this.#loginStill = Boolean(
			view?.still && ["refused", "signed_out", "used_up", "none"].includes(view.still.why) && view.checkIn,
		);
		this.#redraw("still", this.#still, [words, login, this.#loginStill, this.#writable], () => {
			if (words)
				return [
					h("h2", null, words.title),
					this.loginSlot,
					h(
						"div",
						{ class: "company-still-own" },
						h("p", null, words.why),
						words.next ? h("p", { class: "company-still-next" }, words.next) : null,
						this.#act(words.act),
					),
				];
			if (login)
				return [
					h("h2", null, t("It cannot look for new work")),
					h(
						"div",
						{ class: "company-still-own" },
						h("p", null, login.why),
						login.next ? h("p", { class: "company-still-next" }, login.next) : null,
						this.#act(login.act),
					),
				];
			return [];
		});
		this.#still.classList.toggle("is-calm", ["between", "starting", "new"].includes(view?.still?.why ?? ""));
	}

	#act(act: StillWords["act"]): HTMLElement | null {
		switch (act) {
			case "logins":
				return button(t("See your logins"), () => this.#host.openLogins());
			case "check-in":
				return this.#writable ? button(t("Switch its check-in on"), () => this.#host.turnCheckInOn()) : null;
			case "needs":
				return button(t("See what waits for you"), () => {
					const [first] = openNeeds(this.#company, companySessionsOf(this.#company)?.state.view);
					if (first) openTarget(this.#company, first);
				});
			default:
				return null;
		}
	}

	showAgreement(agreementId: string | undefined): void {
		this.#agreements.show(agreementId);
		this.update();
	}

	// WHY: the page is there before the database that knows the letters, and a press that leads nowhere is worse than none.
	#letterPlace(): string | undefined {
		return companySessionsOf(this.#company)?.state.view?.day.lettersOpen
			? lettersHash(this.#company.profile.profileId)
			: mailboxHref(this.#company);
	}

	#letterLink(words: string): HTMLElement {
		const href = this.#letterPlace();
		return href ? h("a", { href }, words) : h("strong", null, words);
	}

	#drawKnows(): void {
		const everybody = everybodyOf(this.#company);
		const view = everybody?.state.view;
		const words = view?.words ?? [];
		this.#redraw("knows", this.#knows, [words, view?.maySay, Boolean(everybody)], () =>
			everybody && view && (view.maySay || words.length)
				? [
						h("h2", null, t("What everybody knows")),
						words.length
							? h(
									"ul",
									null,
									...[...words]
										.reverse()
										.slice(0, 3)
										.map((word) => h("li", null, word.says)),
								)
							: h("p", null, t("Nothing stands yet.")),
						button(
							view.maySay ? t("Write something all of them must know") : t("See all of it"),
							() => openEverybody(this.#company),
							{ small: true },
						),
					]
				: [],
		);
	}

	#drawDay(view: CompanySessionsView | undefined, now: number): void {
		const day = view?.day;
		const words = day && dayWords(day, companyNames(this.#company));
		this.#redraw("day", this.#day, words, () =>
			words
				? [
						h("h2", null, words.title),
						h(
							"div",
							{ class: "company-day-facts" },
							h(
								"dl",
								null,
								words.facts.map((fact) =>
									h(
										"div",
										null,
										h("dt", null, fact.label),
										h(
											"dd",
											null,
											fact.letters ? this.#letterLink(fact.value) : h("strong", null, fact.value),
											fact.note ? h("small", null, fact.note) : null,
										),
									),
								),
							),
							words.nothing ? h("p", null, words.nothing) : null,
						),
					]
				: [],
		);
		const others = day?.strangerCan.slice(1) ?? [];
		const mails = words?.facts.find((fact) => fact.letters);
		this.#redraw("each", this.#each, [day?.live, day?.undone, others, words?.more, Boolean(mails)], () => {
			if (!day) return [];
			const unseen = h(
				"div",
				{ class: "company-unseen" },
				h("p", null, t("Qorpera does not see everything an agent does on its own machine.")),
				h(
					"details",
					null,
					h("summary", null, t("Read more")),
					h(
						"p",
						null,
						t(
							"Everything from the company's own addresses stands here. What went out from a connected mailbox has its text there. What an agent does on a website or with a command stands here only when one of you said yes to it or its check found that it reaches outside. What an app sends by itself does not stand here.",
						),
					),
				),
			);
			if (!day.live.length && !day.undone.length && !others.length && !words?.more.length && !mails)
				return [h("summary", null, t("What Qorpera does not see")), unseen];
			if (day.live.some((item) => item.withoutYes > 0)) this.#each.open = true;
			return [
				h("summary", null, t("See details")),
				h(
					"ul",
					{ class: "company-live" },
					day.live.map((item) => this.#wentLive(item, now)),
					day.undone.map((item) =>
						h(
							"li",
							null,
							h("span", null, [item.title, item.what].filter(Boolean).join(": ")),
							h("span", { class: "company-live-when" }, undoneLine(item, companyNames(this.#company), now)),
						),
					),
					others.map((says) =>
						h(
							"li",
							null,
							h("span", null, says),
							h("span", { class: "company-live-when" }, t("Tried by another agent, and it works")),
						),
					),
					words?.more.map((fact) =>
						h("li", null, h("span", null, fact.label), h("span", { class: "company-live-when" }, fact.value)),
					),
					mails ? h("li", null, this.#letterLink(`${mails.label}: ${mails.value}`)) : null,
				),
				unseen,
			];
		});
	}

	#wentLive(live: CompanyWentLive, now: number): HTMLElement {
		const profileId = this.#company.profile.profileId;
		const href = live.surfaceSlug
			? (threadsOn(this.#company) ? thingHash : surfaceHash)(profileId, live.surfaceSlug)
			: live.siteSlug
				? siteHash(profileId, live.siteSlug)
				: undefined;
		const more = live.changes - live.what.length;
		const what = [...live.what, ...(more > 0 && live.what.length ? [t("and {count} more", { count: more })] : [])];
		const names = companyNames(this.#company);
		return h(
			"li",
			null,
			href ? h("a", { href }, live.title) : h("span", null, live.title),
			live.pieces.length
				? null
				: h("span", { class: "company-live-when" }, wentLiveLine(live, companyNames(this.#company), now)),
			live.pieces.length
				? h(
						"ul",
						{ class: "company-live-pieces" },
						...live.pieces.map((piece) =>
							h(
								"li",
								null,
								h("strong", null, piece.title),
								h(
									"span",
									null,
									[
										t("Went live {time}", { time: clockWords(piece.at, now) }),
										decidedAndTakenBack(piece.decided, names, now),
										piece.undone && !piece.decided?.takenBack ? t("It has been taken back.") : "",
									]
										.filter(Boolean)
										.join(" · "),
								),
							),
						),
					)
				: what.length
					? h("span", { class: "company-live-what" }, what.join(" · "))
					: null,
		);
	}

	#drawChips(view: CompanySessionsView | undefined, writable: boolean): void {
		const thing = view?.made.find((item) => item.state === "live") ?? view?.made[0];
		const chips = writable
			? [
					...(thing && thing.kind !== "mail"
						? [thing.look === "website" ? t("Show me the website") : t("Show me {title}", { title: thing.title })]
						: []),
					...(view?.still?.worked ? [t("Why does it stand still?")] : []),
					...(view && view.day.atWorkSeconds > 0 ? [t("What did you do today?")] : []),
				]
			: [];
		const cofounder = this.#company.cofounderId();
		this.#redraw("chips", this.#chips, [chips, cofounder], () => [
			...chips.map((text) => h("button", { type: "button", onclick: () => this.#sendThis(text) }, text)),
			cofounder
				? h(
						"a",
						{ href: `#/c/${this.#company.profile.profileId}/staff/${cofounder}` },
						t("Your talk with the Co-Founder"),
					)
				: null,
		]);
	}

	#sendThis(text: string): void {
		this.ask(text);
		void this.#send();
	}

	#syncAsk(): void {
		this.#input.style.height = "auto";
		this.#input.style.height = `${this.#input.scrollHeight}px`;
		this.#sendButton.disabled = this.#sending || !this.#input.value.trim();
	}

	async #send(): Promise<void> {
		const text = this.#input.value.trim();
		if (!text || this.#sending) return;
		this.#sending = true;
		this.#input.disabled = true;
		this.#sendButton.disabled = true;
		this.#problem.replaceChildren();
		try {
			const sessionId = await this.#host.send(text, this.#lifetime.signal);
			if (this.#lifetime.signal.aborted) return;
			this.#input.value = "";
			navigate({ name: "company", profileId: this.#company.profile.profileId, section: "chat", id: sessionId });
		} catch (error) {
			if (this.#lifetime.signal.aborted) return;
			this.#problem.replaceChildren(
				notice(
					"danger",
					needsModelAccount(error) || connectionLost(error)
						? describeError(error)
						: t("Your message was not sent. It still stands here. Try again shortly."),
				),
			);
		} finally {
			this.#sending = false;
			if (!this.#lifetime.signal.aborted) {
				this.#input.disabled = false;
				this.#syncAsk();
			}
		}
	}

	#drawMade(view: CompanySessionsView | undefined, now: number): void {
		const made = view?.made ?? [];
		this.#madeTitle.textContent = t("What the company has made");
		const groups = new Set(made.map(thingGroup));
		if (this.#group !== "all" && !groups.has(this.#group)) this.#group = "all";
		const names: Readonly<Record<ThingGroup | "all", string>> = {
			all: t("All"),
			pages: t("Pages"),
			documents: t("Documents"),
			mail: t("Letters"),
		};
		const tabs =
			groups.size > 1
				? (["all", "pages", "documents", "mail"] as const).filter((group) => group === "all" || groups.has(group))
				: [];
		const newInterface = threadsOn(this.#company) ? undefined : this.#host.newInterface;
		this.#redraw("tabs", this.#tabs, [tabs, this.#group, Boolean(newInterface)], () => [
			...tabs.map((group) =>
				h(
					"button",
					{
						type: "button",
						"aria-pressed": String(this.#group === group),
						onclick: () => {
							this.#group = group;
							this.#all = false;
							this.update();
							this.#tabs.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus();
						},
					},
					names[group],
				),
			),
			newInterface
				? h(
						"button",
						{
							type: "button",
							class: "company-made-new",
							title: t("New interface"),
							"aria-label": t("New interface"),
							onclick: newInterface,
						},
						icon("plus"),
					)
				: null,
		]);
		const listed = made.filter((thing) => this.#group === "all" || thingGroup(thing) === this.#group);
		const shown = this.#all ? listed : listed.slice(0, SHOWN_AT_FIRST);
		const pictured = new Set(
			made
				.filter((thing) => this.#host.pictured(thing))
				.slice(0, PICTURES)
				.map((thing) => thing.id),
		);
		const cards = shown.map((thing) => this.#card(thing, pictured.has(thing.id), now));
		for (const [id, card] of this.#cards)
			if (!made.some((thing) => thing.id === id)) {
				card.stop.abort();
				this.#cards.delete(id);
			}
		place(this.#grid, cards);
		this.#redraw("more", this.#more, [view !== undefined, listed.length, shown.length], () =>
			view && !listed.length
				? [h("p", null, t("Nothing yet. What the company makes stands here once there is something to see."))]
				: listed.length > shown.length
					? [
							button(t("Show all {count}", { count: listed.length }), () => {
								this.#all = true;
								this.update();
							}),
						]
					: [],
		);
	}

	#hrefOf(thing: CompanyThing): string | undefined {
		const profileId = this.#company.profile.profileId;
		if (thing.kind === "interface")
			return threadsOn(this.#company) ? thingHash(profileId, thing.slug) : surfaceHash(profileId, thing.slug);
		if (thing.kind === "site") return thing.site ? siteHash(profileId, thing.slug) : (thing.address ?? undefined);
		return this.#letterPlace();
	}

	#card(thing: CompanyThing, pictured: boolean, now: number): Card {
		const href = this.#hrefOf(thing);
		const mayDecide = this.#company.store.get().team?.capabilities.write === true;
		const maker = threadsOf(this.#company)?.state.view?.threads.find((item) => item.threadId === thing.threadId);
		const made = maker && calledAs(maker);
		const line = thingLine(thing, now, mayDecide, made);
		const names = companyNames(this.#company);
		const { gone } = thing;
		const decided =
			thing.decided !== undefined &&
			(thing.decided || gone || ["live", "elsewhere"].includes(thing.state)) &&
			thing.kind !== "mail" &&
			thing.at
				? [
						thing.decided || !gone ? decidedAndTakenBack(thing.decided, names, now) : "",
						gone ? tookBackWords(gone, names, now, gone.title) : "",
					]
						.filter(Boolean)
						.join(" ")
				: "";
		const known = surfacesOf(this.#company);
		const title =
			thing.kind === "interface" && known
				? (surfaceBySlug(known.state, thing.slug)?.title ?? thing.title)
				: thing.title;
		const card = this.#blankCard(thing.id, href);
		const shown = JSON.stringify([presentationLocale(), thing, title, href, mayDecide, made]);
		if (card.shown === shown) {
			for (const [part, words] of [
				[".company-thing-line-words", line],
				[".company-thing-decided", decided],
			] as const) {
				const there = card.foot.querySelector(part);
				if (there && there.textContent !== words) there.textContent = words;
			}
		} else {
			card.shown = shown;
			if (href) {
				card.el.setAttribute("href", href);
				const outside = !href.startsWith("#");
				card.el.toggleAttribute("target", outside);
				card.el.toggleAttribute("rel", outside);
				if (outside) {
					card.el.setAttribute("target", "_blank");
					card.el.setAttribute("rel", "noopener noreferrer");
				}
			}
			card.words.replaceChildren(
				...[
					thing.kind === "mail" || !thing.lastTitle ? null : h("strong", null, thing.lastTitle),
					thing.lastSummary && thing.lastSummary !== thing.lastTitle ? h("span", null, thing.lastSummary) : null,
				].filter((part) => part !== null),
			);
			const made =
				thing.sessionId || thing.staffAgentId
					? sessionFigure(
							this.#company,
							{ id: maker?.threadId ?? thing.sessionId ?? thing.id, staffAgentId: thing.staffAgentId },
							false,
							20,
						)
					: null;
			card.foot.replaceChildren(
				h(
					"span",
					{ class: "company-thing-name" },
					h("strong", null, title),
					h("span", { class: `company-thing-state is-${thing.state}` }, stateWords(thing.state, mayDecide)),
				),
				h("span", { class: "company-thing-line" }, made, h("span", { class: "company-thing-line-words" }, line)),
				decided ? h("span", { class: "company-thing-decided" }, decided) : "",
			);
		}
		const site = pictured ? thing.site?.id : undefined;
		if (card.site !== site) {
			card.stop.abort();
			card.stop = new AbortController();
			card.site = site;
			card.view.classList.remove("is-pictured");
			card.view.replaceChildren(card.words);
			if (site)
				card.view.append(
					this.#host.picture(thing, (seen) => card.view.classList.toggle("is-pictured", seen), card.stop.signal),
				);
		}
		return card;
	}

	#blankCard(id: string, href: string | undefined): Card {
		const kept = this.#cards.get(id);
		if (kept && kept.el.hasAttribute("href") === (href !== undefined)) return kept;
		kept?.stop.abort();
		const words = h("span", { class: "company-thing-words" });
		const view = h("span", { class: "company-thing-view" }, words);
		const foot = h("span", { class: "company-thing-foot" });
		const el = h(
			href ? "a" : "div",
			{ class: "company-thing", "data-thing": id, ...(href ? { href, draggable: "false" } : {}) },
			view,
			foot,
		);
		const card = { el, view, words, foot, shown: "", site: undefined, stop: new AbortController() };
		this.#cards.set(id, card);
		return card;
	}
}
