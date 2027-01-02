import { figureElement } from "../../ui/avatar.ts";
import { button, h, icon } from "../../ui/dom.ts";
import { interfaceEmblem } from "../../ui/interface-emblem.ts";
import { t } from "../../ui/preferences.ts";
import type { CompanyController } from "../company.ts";
import { agreementsOf } from "../company-agreements.ts";
import { companyNow } from "../company-now.ts";
import { lettersHash, navigate, surfaceHash } from "../router.ts";
import { surfaceKindEmblem, surfaceLookOf } from "../surface-kinds.ts";
import { surfacesOf } from "../surfaces-store.ts";
import { nowTone } from "../thread-words.ts";
import { threadsOf, threadsOn } from "../threads.ts";
import { askForSession, openOldNeeds } from "./company-home.ts";
import { hasAgreementCard, SessionList } from "./session-list.ts";
import { threadRows } from "./thread-list.ts";

const SQUARES = 24;

export interface RailMembers {
	readonly people: number;
	readonly unread: number;
	readonly active: boolean;
}

export function threadsFailed(company: CompanyController): boolean {
	const state = threadsOf(company)?.state;
	return state?.failed === true && !state.missing && state.view?.on !== false;
}

export function threadsUnread(company: CompanyController): HTMLElement {
	const again = button(
		t("Try again"),
		() => {
			again.disabled = true;
			void threadsOf(company)
				?.refresh()
				.finally(() => {
					again.disabled = false;
				});
		},
		{ small: true },
	);
	return h("p", { class: "threads-unread", role: "status" }, t("The agents could not be read just now."), " ", again);
}

export class SessionRail {
	readonly el: HTMLElement;
	readonly #company: CompanyController;
	readonly #list: SessionList;
	readonly #fresh: HTMLButtonElement;
	readonly #freshLabel = h("span");
	readonly #home: HTMLAnchorElement;
	readonly #homeLabel = h("strong");
	readonly places: HTMLButtonElement;
	readonly plain = h("nav", { class: "rail-plain" });
	readonly #unread: HTMLElement;
	#membersOpen = false;
	#plainShown = "";
	#placesShown = "";

	constructor(company: CompanyController, openPlans: () => void) {
		this.#company = company;
		this.#list = new SessionList(company, () => openOldNeeds(company));
		this.#fresh = h(
			"button",
			{ type: "button", class: "session-new", onclick: () => this.#startNew() },
			icon("plus"),
			this.#freshLabel,
		);
		this.#home = h(
			"a",
			{
				class: "session-home rail-agent-hub-row",
				href: `#/c/${company.profile.profileId}`,
				draggable: "false",
			},
			h(
				"span",
				{ class: "session-row-figure" },
				figureElement("crown", undefined, { size: 26, activity: "Idle", identity: "company-home" }),
			),
			h("span", { class: "session-row-copy" }, this.#homeLabel),
		);
		this.places = h("button", { type: "button", class: "session-places", hidden: true, onclick: openPlans });
		this.#unread = threadsUnread(company);
		this.el = h("nav", { class: "session-rail" }, this.#fresh, this.#home, this.#unread, this.#list.el);
	}

	get membersOpen(): boolean {
		return this.#membersOpen;
	}

	#startNew(): void {
		if (!threadsOn(this.#company)) {
			askForSession(this.#company);
			return;
		}
		navigate({ name: "company", profileId: this.#company.profile.profileId, section: "thread", id: "new" });
	}

	update(
		place: { readonly home: boolean; readonly id?: string; readonly slug?: string; readonly members?: RailMembers },
		now = Date.now(),
	): void {
		const threads = threadsOf(this.#company)?.state.view;
		const on = threads?.on === true;
		this.#unread.hidden = !threadsFailed(this.#company);
		if (on) this.#drawPlain(place.slug, place.members);
		const atHome = place.home;
		const view = companyNow(this.#company);
		const fresh = on ? t("New agent") : t("New session");
		this.el.setAttribute("aria-label", on ? t("Agents") : t("Sessions"));
		this.#freshLabel.textContent = fresh;
		this.#fresh.hidden = on ? !threads.mayStart : this.#company.store.get().team?.capabilities.write === false;
		this.#fresh.title = fresh;
		this.#homeLabel.textContent = t("The company");
		this.#home.title = t("The company");
		this.#home.classList.toggle("active", atHome);
		if (atHome) this.#home.setAttribute("aria-current", "page");
		else this.#home.removeAttribute("aria-current");
		this.#list.beside = (need) => atHome && hasAgreementCard(this.#company, need);
		this.#list.update(
			view,
			now,
			place.id,
			on
				? threadRows(this.#company.profile.profileId, threads.threads, now, agreementsOf(this.#company)?.state.view)
				: undefined,
		);
		const sessions = (view?.working.length ?? 0) + (view?.workingElsewhere ?? 0);
		const working = sessions + (on ? threads.threads.filter(({ now }) => nowTone(now) === "working").length : 0);
		const places = (on ? threads.places.places : view?.places) ?? null;
		const plans = view?.plans ?? 0;
		const key = JSON.stringify([view !== undefined, on, working, places, plans, t("The company")]);
		if (key === this.#placesShown) return;
		this.#placesShown = key;
		this.places.hidden = !view && !on;
		if (!view && !on) return;
		const filled = places === null ? 0 : Math.min(working, places);
		this.places.replaceChildren(
			h(
				"span",
				{ class: "session-places-line" },
				h(
					"strong",
					null,
					!places || working > places
						? t("{count} at work", { count: working })
						: t("{count} of {places} at work", { count: working, places }),
				),
				h(
					"span",
					null,
					places === 0
						? t("no room right now")
						: places !== null && working > places
							? t("room for {places}", { places })
							: plans === 1
								? t("1 Claude plan")
								: plans > 1
									? t("{count} Claude plans", { count: plans })
									: "",
				),
			),
			...(places !== null && places > 0 && places <= SQUARES
				? [
						h(
							"span",
							{ class: "session-places-squares", "aria-hidden": "true" },
							Array.from({ length: places }, (_, index) => h("i", { class: index < filled ? "is-filled" : "" })),
						),
					]
				: []),
		);
	}

	#drawPlain(active: string | undefined, members: RailMembers | undefined): void {
		const profileId = this.#company.profile.profileId;
		const pages = (surfacesOf(this.#company)?.state.surfaces ?? [])
			.filter((surface) => surface.status === "active" && surface.archetype === "ops")
			.map((surface) => {
				const { kind } = surfaceLookOf(surface);
				const own: Readonly<Record<string, string>> = {
					inbox: t("Mail"),
					money: t("Money"),
					data: t("Databases"),
					files: t("Files"),
				};
				const letters = kind === "inbox" && threadsOn(this.#company);
				return {
					slug: letters ? "letters" : surface.slug,
					href: letters ? lettersHash(profileId) : surfaceHash(profileId, surface.slug),
					title: letters ? t("Letters") : (own[kind] ?? surface.title),
					emblem: surfaceKindEmblem(kind),
				};
			});
		const people = members && members.people > 0 ? members : undefined;
		if (!people) this.#membersOpen = false;
		const key = JSON.stringify([pages, active, people, this.#membersOpen, t("Members")]);
		if (key === this.#plainShown) return;
		this.#plainShown = key;
		this.plain.setAttribute("aria-label", t("Mail and files"));
		this.plain.hidden = pages.length === 0 && !people;
		this.plain.replaceChildren(
			...pages.map((page) =>
				h(
					"a",
					{
						href: page.href,
						draggable: "false",
						title: page.title,
						...(page.slug === active ? { "aria-current": "page" } : {}),
					},
					interfaceEmblem(page.emblem, 15),
					h("span", null, page.title),
				),
			),
			...(people
				? [
						h(
							"button",
							{
								type: "button",
								title: t("Members"),
								class: people.active ? "is-active" : "",
								"aria-expanded": String(this.#membersOpen),
								onclick: () => {
									this.#membersOpen = !this.#membersOpen;
									threadsOf(this.#company)?.store.notify();
								},
							},
							icon("person"),
							h("span", null, t("Members")),
							people.unread ? h("b", null, String(people.unread)) : null,
						),
					]
				: []),
		);
	}
}
