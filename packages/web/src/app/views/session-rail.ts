import { figureElement } from "../../ui/avatar.ts";
import { h, icon } from "../../ui/dom.ts";
import { interfaceEmblem } from "../../ui/interface-emblem.ts";
import { t } from "../../ui/preferences.ts";
import type { CompanyController } from "../company.ts";
import { companySessionsOf } from "../company-sessions.ts";
import { surfaceHash } from "../router.ts";
import { surfaceKindEmblem, surfaceLookOf } from "../surface-kinds.ts";
import { surfacesOf } from "../surfaces-store.ts";
import { askForSession, openOldNeeds } from "./company-home.ts";
import { SessionList } from "./session-list.ts";

const SQUARES = 24;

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
	#plainShown = "";
	#placesShown = "";

	constructor(company: CompanyController, openPlans: () => void) {
		this.#company = company;
		this.#list = new SessionList(company, () => openOldNeeds(company));
		this.#fresh = h(
			"button",
			{ type: "button", class: "session-new", onclick: () => askForSession(company) },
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
		this.el = h("nav", { class: "session-rail" }, this.#fresh, this.#home, this.#list.el);
	}

	update(
		place: { readonly home: boolean; readonly sessionId?: string; readonly slug?: string },
		now = Date.now(),
	): void {
		this.#drawPlain(place.slug);
		const atHome = place.home;
		const view = companySessionsOf(this.#company)?.state.view;
		this.el.setAttribute("aria-label", t("Sessions"));
		this.#freshLabel.textContent = t("New session");
		this.#fresh.hidden = this.#company.store.get().team?.capabilities.write === false;
		this.#fresh.title = t("New session");
		this.#homeLabel.textContent = t("The company");
		this.#home.title = t("The company");
		this.#home.classList.toggle("active", atHome);
		if (atHome) this.#home.setAttribute("aria-current", "page");
		else this.#home.removeAttribute("aria-current");
		this.#list.update(view, now, place.sessionId);
		const working = (view?.working.length ?? 0) + (view?.workingElsewhere ?? 0);
		const places = view?.places ?? null;
		const plans = view?.plans ?? 0;
		const key = JSON.stringify([view !== undefined, working, places, plans, t("The company")]);
		if (key === this.#placesShown) return;
		this.#placesShown = key;
		this.places.hidden = !view;
		if (!view) return;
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
								? t("1 plan")
								: plans > 1
									? t("{count} plans", { count: plans })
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

	#drawPlain(active: string | undefined): void {
		const profileId = this.#company.profile.profileId;
		const pages = (surfacesOf(this.#company)?.state.surfaces ?? [])
			.filter((surface) => surface.status === "active" && surface.archetype === "ops")
			.map((surface) => ({
				slug: surface.slug,
				title: surface.icon === "mail" || surface.slug === "inbox" ? t("Mail") : surface.title,
				emblem: surfaceKindEmblem(surfaceLookOf(surface).kind),
			}));
		const key = JSON.stringify([pages, active, t("Mail")]);
		if (key === this.#plainShown) return;
		this.#plainShown = key;
		this.plain.setAttribute("aria-label", t("Mail and files"));
		this.plain.hidden = pages.length === 0;
		this.plain.replaceChildren(
			...pages.map((page) =>
				h(
					"a",
					{
						href: surfaceHash(profileId, page.slug),
						draggable: "false",
						title: page.title,
						...(page.slug === active ? { "aria-current": "page" } : {}),
					},
					interfaceEmblem(page.emblem, 15),
					h("span", null, page.title),
				),
			),
		);
	}
}
