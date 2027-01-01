import { figureElement } from "../../ui/avatar.ts";
import { h, icon } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";
import type { CompanyController } from "../company.ts";
import { companySessionsOf } from "../company-sessions.ts";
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

	update(place: { readonly home: boolean; readonly sessionId?: string }, now = Date.now()): void {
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
}
