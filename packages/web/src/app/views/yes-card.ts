import { button, h, icon } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";
import type { AskedYes, CardSide } from "../thread.ts";

type Side = "next" | "now";

interface Pane {
	readonly el: HTMLElement;
	key: string;
	stop: AbortController;
}

export class YesCard {
	readonly el = h("section", { class: "thread-yes" });
	readonly #head = h("div", { class: "thread-yes-head" });
	readonly #picture = h("div", { class: "thread-yes-picture", hidden: true });
	readonly #bar = h("div", { class: "thread-yes-picture-bar" });
	readonly #panes: Readonly<Record<Side, Pane>>;
	readonly #rest = h("div", { class: "thread-yes-rest" });
	readonly #drawn = new Map<HTMLElement, string>();
	readonly #why = h("textarea", { class: "thread-no-why", rows: 2, maxLength: 1000 });
	readonly #mayReturn = new Set<string>();
	#ask: AskedYes | undefined;
	#side: Side = "next";
	#whole = false;
	#writing: "no" | "change" | undefined;
	#answeredAt = 0;

	constructor() {
		const pane = (): Pane => ({
			el: h("div", { class: "thread-thing-view", hidden: true }),
			key: "",
			stop: new AbortController(),
		});
		this.#panes = { next: pane(), now: pane() };
		this.#picture.append(this.#panes.next.el, this.#panes.now.el, this.#bar);
		this.el.append(this.#head, this.#picture, this.#rest);
		this.#picture.addEventListener("keydown", (event) => {
			if (event.key !== "Escape" || !this.#whole) return;
			event.stopPropagation();
			this.#showWhole(false);
		});
	}

	dispose(): void {
		for (const pane of Object.values(this.#panes)) pane.stop.abort();
		this.el.remove();
	}

	update(ask: AskedYes): void {
		if (!ask.receipt) this.#answeredAt = ask.busy ? this.el.offsetHeight : 0;
		this.#leaveFree(ask.receipt ? this.#answeredAt : 0);
		this.#ask = ask;
		if (ask.receipt) this.#writing = undefined;
		const label = ask.receipt?.says ?? ask.asks;
		this.el.setAttribute("aria-label", ask.thing ? `${ask.thing}: ${label}` : label);
		this.el.classList.toggle("is-receipt", ask.receipt !== undefined);
		this.#drawHead(ask);
		this.#drawPicture(ask);
		this.#drawRest(ask);
		if (ask.receipt) this.#leaveFree(Math.max(0, this.#answeredAt - this.el.offsetHeight));
	}

	// WHY: the next card must not slide under the finger, and a page that is shorter for a moment would jump.
	#leaveFree(free: number): void {
		this.el.style.setProperty("--thread-yes-free", `${free}px`);
	}

	#again(): void {
		if (this.#ask) this.update(this.#ask);
	}

	#draw(el: HTMLElement, key: unknown, build: () => readonly (Node | null)[]): void {
		const now = JSON.stringify(key) ?? "";
		if (this.#drawn.get(el) === now) return;
		this.#drawn.set(el, now);
		const presses = () => [...el.querySelectorAll<HTMLElement>("button, a, input, textarea")];
		const at = presses().indexOf(document.activeElement as HTMLElement);
		el.replaceChildren(...build().filter((child): child is Node => child !== null));
		if (at < 0) return;
		presses()[Math.min(at, presses().length - 1)]?.focus({ preventScroll: true });
		if (el.contains(document.activeElement)) return;
		el.tabIndex = -1;
		el.focus({ preventScroll: true });
	}

	#drawHead(ask: AskedYes): void {
		const { thing, asks, covers, changes, receipt } = ask;
		this.#draw(this.#head, [thing, asks, covers, changes, receipt], () => [
			thing ? h("span", { class: "thread-yes-thing" }, thing) : null,
			receipt
				? h(
						"div",
						{ class: "thread-yes-state" },
						h("h3", { class: receipt.good ? "is-good" : "", role: "status" }, receipt.says),
						receipt.acts.map((act) => this.#press(act)),
					)
				: h("h3", null, asks),
			receipt?.note ? h("p", { class: "thread-yes-note", role: "status" }, receipt.note) : null,
			covers && !receipt ? h("p", { class: "thread-yes-covers" }, covers) : null,
			...changes.map((change) =>
				h(
					"p",
					{ class: "thread-yes-change" },
					h("strong", null, change.title),
					change.says ? h("span", null, change.says) : null,
					change.seen ? h("span", { class: "thread-yes-piece-seen" }, change.seen) : null,
				),
			),
		]);
	}

	#drawPane(side: Side, wanted: CardSide | undefined, shown: boolean): void {
		const pane = this.#panes[side];
		pane.el.hidden = !shown || !wanted;
		if (!wanted) {
			if (!pane.key) return;
			pane.key = "";
			pane.stop.abort();
			pane.el.replaceChildren();
			return;
		}
		if (pane.key === wanted.key) {
			wanted.update?.();
			return;
		}
		if (!shown) return;
		pane.key = wanted.key;
		pane.stop.abort();
		pane.stop = new AbortController();
		pane.el.className = "thread-thing-view";
		pane.el.replaceChildren(
			h(
				"span",
				{ class: "thread-yes-blank", role: "status" },
				t("The page is being opened. If nothing comes, it can not be shown here."),
			),
		);
		wanted.draw(pane.el, pane.stop.signal);
	}

	#drawPicture({ picture, thing }: AskedYes): void {
		const both = Boolean(picture?.next && picture.now);
		const side: Side = picture?.next && (this.#side === "next" || !picture.now) ? "next" : "now";
		this.#picture.hidden = !picture;
		this.#drawPane("next", picture?.next, side === "next");
		this.#drawPane("now", picture?.now, side === "now");
		const shown = picture?.[side];
		const caption = [
			picture?.next ? undefined : picture?.instead,
			both ? shown?.note : (shown?.note ?? shown?.caption),
		]
			.filter(Boolean)
			.join(" ");
		const choice = (name: Side, label: string) =>
			h(
				"button",
				{
					type: "button",
					"aria-pressed": String(side === name),
					onclick: () => {
						this.#side = name;
						this.#again();
					},
				},
				label,
			);
		const drawn = Boolean(shown);
		this.#draw(this.#bar, [both, side, caption, drawn, this.#whole, thing], () => [
			both
				? h(
						"span",
						{ class: "thread-yes-sides", role: "group", "aria-label": t("What to look at") },
						choice("now", t("Now")),
						choice("next", t("After")),
					)
				: null,
			drawn
				? h(
						"button",
						{ type: "button", class: "thread-yes-whole", onclick: () => this.#showWhole(!this.#whole) },
						this.#whole ? icon("close") : null,
						this.#whole ? t("Close") : t("Open it in full size"),
					)
				: null,
			caption ? h("span", { class: "thread-yes-caption" }, caption) : null,
		]);
	}

	#showWhole(whole: boolean): void {
		this.#whole = whole;
		this.#picture.classList.toggle("is-whole", whole);
		for (const site of this.#picture.querySelectorAll<HTMLElement>(".site-picture"))
			site.toggleAttribute("inert", !whole && site.closest(".is-door") === null);
		this.#again();
		this.#bar.querySelector<HTMLElement>(".thread-yes-whole")?.focus({ preventScroll: true });
	}

	#write(what: "no" | "change" | undefined): void {
		const before = this.#writing;
		this.#writing = what;
		this.#again();
		if (what) {
			this.#why.focus({ preventScroll: true });
			this.#rest.scrollIntoView({ block: "nearest" });
		} else this.#rest.querySelector<HTMLElement>(`[data-opens="${before}"]`)?.focus({ preventScroll: true });
	}

	#drawRest(ask: AskedYes): void {
		const { tried, receipt, may, yes, busy, problem, way, changes, asked } = ask;
		const several = changes.filter((change) => change.returns).length > 1;
		const opens = (what: "no" | "change", label: string) =>
			h(
				"button",
				{ type: "button", class: "btn", disabled: busy, "data-opens": what, onclick: () => this.#write(what) },
				label,
			);
		const key = [tried, receipt, may, yes, busy, problem, way, this.#writing, several && changes, asked];
		this.#draw(this.#rest, [...key, Boolean(ask.askForChange)], () => [
			tried
				? h(
						"div",
						{ class: "thread-yes-seen" },
						h("strong", null, tried.result),
						...tried.saw.map((saw) => h("p", null, saw)),
					)
				: null,
			asked && !receipt ? h("p", { class: "thread-yes-note", role: "status" }, asked) : null,
			receipt
				? h("p", { class: `thread-yes-told${receipt.good ? " is-good" : ""}`, role: "status" }, receipt.answered)
				: !may
					? h("p", { class: "thread-yes-may" }, t("It waits for somebody who may say yes to this."))
					: this.#writing === "no"
						? this.#no(ask, several)
						: this.#writing === "change"
							? this.#change(ask)
							: h(
									"div",
									{ class: "thread-yes-acts" },
									button(yes, () => ask.say(true), { primary: true, disabled: busy }),
									ask.askForChange ? opens("change", t("Ask for a change")) : null,
									opens("no", t("No")),
								),
			problem ? h("p", { class: "thread-yes-problem", role: "alert" }, problem) : null,
			problem && way ? h("a", { class: "thread-yes-way", href: way.href }, way.label) : null,
		]);
	}

	#change({ busy }: AskedYes): HTMLElement {
		const label = t("What should be different?");
		this.#why.setAttribute("aria-label", label);
		return h(
			"form",
			{
				class: "thread-no",
				onsubmit: (event: SubmitEvent) => {
					event.preventDefault();
					const says = this.#why.value.trim();
					if (!says) {
						this.#why.focus();
						return;
					}
					this.#why.value = "";
					this.#ask?.askForChange?.(says);
					this.#write(undefined);
				},
			},
			h("span", { class: "thread-no-label" }, label),
			this.#why,
			h(
				"div",
				{ class: "thread-yes-acts" },
				h("button", { type: "submit", class: "btn btn-primary", disabled: busy }, t("Send")),
				button(t("Cancel"), () => this.#write(undefined), { disabled: busy }),
			),
		);
	}

	#press(act: NonNullable<AskedYes["receipt"]>["acts"][number]): HTMLElement {
		const el = button(
			act.label,
			() => {
				if (!act.sure || el.dataset.sure) {
					act.press();
					return;
				}
				el.dataset.sure = "true";
				el.textContent = act.sure;
			},
			{ disabled: act.busy },
		);
		return el;
	}

	#no({ changes, busy }: AskedYes, several: boolean): HTMLElement {
		const label = t("Why not? It hears this.");
		this.#why.setAttribute("aria-label", label);
		const returning = changes.filter((change) => change.returns);
		const submit = h("button", { type: "submit", class: "btn btn-danger" });
		const hint = h("p", { class: "thread-yes-may", role: "status" });
		const sync = () => {
			const back = returning.filter((change) => this.#mayReturn.has(change.returns!)).length;
			const all = several && back === returning.length;
			submit.disabled = busy || all;
			submit.textContent = back
				? t("Say no to the rest")
				: changes.length > 1
					? t("Say no to all of it")
					: t("Say no to it");
			hint.textContent = all ? t("If all of it may come back, ask for a change instead.") : "";
			hint.hidden = !all;
		};
		sync();
		return h(
			"form",
			{
				class: "thread-no",
				onsubmit: (event: SubmitEvent) => {
					event.preventDefault();
					if (submit.disabled) return;
					const why = this.#why.value.trim();
					const mayReturn = returning.flatMap(({ returns }) => (this.#mayReturn.has(returns!) ? [returns!] : []));
					this.#ask?.say(false, { ...(why ? { why } : {}), mayReturn: several ? mayReturn : [] });
				},
			},
			several
				? h(
						"ul",
						null,
						changes.map(({ title, returns }) =>
							h(
								"li",
								null,
								h("strong", null, title),
								returns
									? h(
											"label",
											null,
											h("input", {
												type: "checkbox",
												checked: this.#mayReturn.has(returns),
												"aria-label": t("{title} may come back", { title }),
												onchange: (event: Event) => {
													if ((event.target as HTMLInputElement).checked) this.#mayReturn.add(returns);
													else this.#mayReturn.delete(returns);
													sync();
												},
											}),
											t("This one may come back"),
										)
									: null,
							),
						),
					)
				: null,
			hint,
			h("span", { class: "thread-no-label" }, label),
			this.#why,
			h(
				"div",
				{ class: "thread-yes-acts" },
				submit,
				button(t("Cancel"), () => this.#write(undefined), { disabled: busy }),
			),
		);
	}
}
