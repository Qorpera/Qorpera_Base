import type { CompanyNeed } from "../../cloud/company-sessions.ts";
import { confirmDialog, formatPresentationDate, h } from "../../ui/dom.ts";
import { presentationLocale, t } from "../../ui/preferences.ts";
import type { CompanyController } from "../company.ts";
import { companySessionsOf } from "../company-sessions.ts";
import { type CompanyNames, needLine, needName } from "../company-words.ts";
import { canDiscard, type Discard, discardAll, planDiscards } from "../old-needs.ts";
import { surfacesOf } from "../surfaces-store.ts";
import { companyNames, sessionFigure, targetHref } from "./session-list.ts";

export class OldList {
	readonly el = h("details", { class: "company-old", hidden: true });
	readonly #company: CompanyController;
	readonly #signal: AbortSignal;
	#needs: readonly CompanyNeed[] = [];
	#writable = false;
	#busy = false;
	#left: readonly CompanyNeed[] = [];
	#drawn = "";

	constructor(company: CompanyController, signal: AbortSignal) {
		this.#company = company;
		this.#signal = signal;
	}

	open(): void {
		if (this.el.hidden) return;
		this.el.open = true;
		this.el.scrollIntoView?.({ block: "nearest" });
		this.el.querySelector<HTMLElement>("summary")?.focus({ preventScroll: true });
	}

	update(needs: readonly CompanyNeed[], writable: boolean): void {
		this.#needs = needs;
		this.#writable = writable;
		this.#draw();
	}

	#draw(): void {
		const needs = this.#needs;
		const key = JSON.stringify([presentationLocale(), needs, this.#writable, this.#busy, this.#left]);
		if (key === this.#drawn) return;
		this.#drawn = key;
		this.el.hidden = needs.length === 0;
		if (!needs.length) {
			this.el.open = false;
			this.el.replaceChildren();
			return;
		}
		const names = companyNames(this.#company);
		const work = needs.filter(canDiscard);
		const press = (label: string, name: string, chosen: readonly CompanyNeed[]) =>
			h(
				"button",
				{
					type: "button",
					class: "btn btn-small",
					"aria-label": name,
					disabled: this.#busy,
					onclick: () => void this.#discard(chosen, names),
				},
				label,
			);
		const at = [...this.el.querySelectorAll<HTMLElement>("button, a, summary")].indexOf(
			document.activeElement as HTMLElement,
		);
		this.el.replaceChildren(
			h(
				"summary",
				null,
				needs.length === 1
					? t("1 has waited more than a week")
					: t("{count} have waited more than a week", { count: needs.length }),
			),
			this.#writable && work.length > 1
				? h("div", { class: "company-old-all" }, press(t("Discard all"), t("Discard all"), work))
				: "",
			this.#left.length
				? h(
						"p",
						{ class: "company-old-left", role: "alert" },
						t("Could not be discarded: {names}", {
							names: this.#left.map((need) => needName(need, names)).join(", "),
						}),
					)
				: "",
			h(
				"ul",
				null,
				needs.map((need) => {
					const name = needName(need, names);
					const href = targetHref(this.#company, need);
					const line = [
						needLine(need),
						need.surfaceTitle && need.surfaceTitle !== name ? need.surfaceTitle : "",
						formatPresentationDate(new Date(need.since), "short-date"),
					]
						.filter(Boolean)
						.join(" · ");
					return h(
						"li",
						null,
						h(
							"span",
							{ class: "session-row-figure" },
							sessionFigure(
								this.#company,
								{ id: need.sessionId ?? need.surfaceSlug ?? need.kind, staffAgentId: need.staffAgentId },
								false,
							),
						),
						h(
							"span",
							{ class: "company-old-copy" },
							href ? h("a", { href, draggable: "false" }, name) : h("strong", null, name),
							h("span", null, line),
						),
						this.#writable && canDiscard(need)
							? press(t("Discard"), t("Discard {title}", { title: name }), [need])
							: null,
					);
				}),
			),
		);
		if (at >= 0) {
			const presses = [...this.el.querySelectorAll<HTMLElement>("button, a, summary")];
			presses[Math.min(at, presses.length - 1)]?.focus({ preventScroll: true });
		}
	}

	async #discard(chosen: readonly CompanyNeed[], names: CompanyNames): Promise<void> {
		const store = surfacesOf(this.#company);
		if (!store || !chosen.length || this.#busy) return;
		this.#work(true, []);
		const { discards, left } = await planDiscards(store, chosen);
		if (this.#signal.aborted) return;
		const [only, ...others] = discards;
		const end = t("What was made is deleted soon afterwards, and then nobody can bring it back.");
		const goes = ({ need, versions }: Discard) =>
			versions.length
				? t("{title}, all {count} versions: {names}", {
						title: needName(need, names),
						count: versions.length,
						names: versions.join(", "),
					})
				: needName(need, names);
		const agreed =
			only !== undefined &&
			(await confirmDialog(
				others.length
					? `${t("Discard these {count}?", { count: discards.length })} ${end}`
					: `${t("Discard {title}?", { title: needName(only.need, names) })} ${end}`,
				others.length ? t("Discard all") : t("Discard"),
				true,
				undefined,
				this.#signal,
				others.length || only.versions.length ? discards.map(goes) : undefined,
			));
		const kept = agreed ? [...left, ...(await discardAll(store, discards))] : only ? [] : left;
		if (agreed) await companySessionsOf(this.#company)?.refresh();
		if (this.#signal.aborted) return;
		this.#work(false, kept);
		if (document.activeElement === document.body) this.el.querySelector<HTMLElement>("summary")?.focus();
	}

	#work(busy: boolean, left: readonly CompanyNeed[]): void {
		this.#busy = busy;
		this.#left = left;
		this.#draw();
	}
}
