import { THREAD_LIMITS } from "@qorpera/contracts";
import { button, h, icon } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";
import type { AskedYes, CardSide } from "../thread.ts";
import { listed } from "../thread-words.ts";
import { surePress } from "./sure-press.ts";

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
	readonly #notGood = new Set<string>();
	#ask: AskedYes | undefined;
	#side: Side = "next";
	#whole = false;
	#writing: "no" | "change" | undefined;
	#tooLong = 0;
	#pressed = false;
	#told = false;
	#version: string | undefined;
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
		this.el.addEventListener("pointerdown", () => {
			this.#pressed = true;
			this.#tell();
			const done = () =>
				setTimeout(() => {
					this.#pressed = false;
					this.#tell();
				});
			for (const type of ["pointerup", "pointercancel"]) window.addEventListener(type, done, { once: true });
		});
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
		if (ask.receipt || ask.version !== this.#version) this.#notGood.clear();
		this.#version = ask.version;
		const label = ask.receipt?.says ?? ask.asks;
		this.el.setAttribute("aria-label", ask.thing ? `${ask.thing}: ${label}` : label);
		this.el.classList.toggle("is-receipt", ask.receipt !== undefined);
		this.#drawHead(ask);
		this.#drawPicture(ask);
		this.#drawRest(ask);
		this.#tell();
		if (ask.receipt) this.#leaveFree(Math.max(0, this.#answeredAt - this.el.offsetHeight));
	}

	// WHY: the next card must not slide under the finger, and a page that is shorter for a moment would jump.
	#leaveFree(free: number): void {
		this.el.style.setProperty("--thread-yes-free", `${free}px`);
	}

	#tell(): void {
		const begun = this.#pressed || this.#writing !== undefined || this.#notGood.size > 0;
		if (begun === this.#told) return;
		this.#told = begun;
		this.#ask?.answering?.(begun);
	}

	#again(): void {
		this.#tell();
		if (this.#ask) this.update(this.#ask);
	}

	#draw(el: HTMLElement, key: unknown, build: () => readonly (Node | null)[]): void {
		const now = JSON.stringify(key) ?? "";
		if (this.#drawn.get(el) === now) return;
		this.#drawn.set(el, now);
		const presses = () => [...el.querySelectorAll<HTMLElement>("button, a, input, textarea")];
		const at = presses().indexOf(document.activeElement as HTMLElement);
		const opened = at < 0 ? undefined : presses()[at]!.dataset.opens;
		el.replaceChildren(...build().filter((child): child is Node => child !== null));
		if (at < 0) return;
		const same = opened && presses().find((press) => press.dataset.opens === opened);
		if (same) {
			same.focus({ preventScroll: true });
			return;
		}
		presses()[Math.min(at, presses().length - 1)]?.focus({ preventScroll: true });
		if (el.contains(document.activeElement)) return;
		el.tabIndex = -1;
		el.focus({ preventScroll: true });
	}

	#drawHead(ask: AskedYes): void {
		const { thing, asks, covers, changes, receipt } = ask;
		const picks = this.#picks(ask);
		const marks = picks ? [...this.#notGood] : undefined;
		const waits = ask.busy || ask.seeNewer !== undefined;
		this.#draw(this.#head, [thing, asks, covers, changes, receipt, marks, waits], () => [
			thing ? h("span", { class: "thread-yes-thing" }, thing) : null,
			receipt
				? h(
						"div",
						{ class: "thread-yes-state" },
						h("h3", { class: receipt.good ? "is-good" : "", role: "status" }, receipt.says),
						receipt.acts.map((act) => surePress(act)),
					)
				: h("h3", null, asks),
			receipt?.note ? h("p", { class: "thread-yes-note", role: "status" }, receipt.note) : null,
			covers && !receipt && !marks?.length ? h("p", { class: "thread-yes-covers" }, covers) : null,
			...changes.map((change) =>
				h(
					"p",
					{ class: "thread-yes-change" },
					h("strong", null, change.title),
					change.says ? h("span", null, change.says) : null,
					change.seen ? h("span", { class: "thread-yes-piece-seen" }, change.seen) : null,
					picks ? this.#pick(change.title, waits) : null,
				),
			),
		]);
	}

	#picks({ changes, may, receipt, asked }: AskedYes): boolean {
		return may && !receipt && !asked && changes.filter((change) => change.returns).length > 1;
	}

	#pick(title: string, busy: boolean): HTMLElement {
		const good = !this.#notGood.has(title);
		const choice = (is: boolean, label: string) =>
			h(
				"button",
				{
					type: "button",
					"aria-pressed": String(good === is),
					disabled: busy,
					onclick: () => {
						if (is) this.#notGood.delete(title);
						else this.#notGood.add(title);
						this.#writing = undefined;
						this.#again();
					},
				},
				label,
			);
		return h(
			"span",
			{ class: "thread-yes-sides thread-yes-pick", role: "group", "aria-label": title },
			choice(true, t("Good")),
			choice(false, t("Not good")),
		);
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
		const {
			previewWithout,
			keys,
			tried,
			receipt,
			may,
			problem,
			way,
			changes,
			asked,
			since,
			wishes,
			behind,
			stillOpen,
			hold,
			along,
			nothing,
			cannotOpen,
			seeNewer,
		} = ask;
		const busy = ask.busy || seeNewer !== undefined;
		const without = this.#picks(ask) ? changes.filter((change) => this.#notGood.has(change.title)) : [];
		const key = [
			previewWithout,
			keys,
			tried,
			receipt,
			may,
			ask.yes,
			busy,
			problem,
			way,
			this.#writing,
			this.#tooLong,
			without,
			asked,
			since,
			wishes,
			behind,
			stillOpen,
			hold,
			ask.reach,
			along,
			nothing,
			cannotOpen,
			changes,
		];
		this.#draw(this.#rest, [...key, Boolean(ask.askForChange), Boolean(seeNewer), ask.newer], () => [
			seeNewer
				? h(
						"div",
						{ class: "thread-yes-newer", role: "status" },
						h("strong", null, ask.newer ?? t("Something newer has come.")),
						button(t("See it"), seeNewer, { primary: true, small: true }),
					)
				: null,
			previewWithout && !receipt ? h("p", { class: "thread-yes-may" }, previewWithout) : null,
			since && !receipt ? h("p", { class: "thread-yes-note", role: "status" }, since) : null,
			wishes?.length && !receipt
				? h(
						"ul",
						{ class: "thread-yes-wishes" },
						wishes.map(({ wish, answer, good, withdraw }) =>
							h(
								"li",
								null,
								h("strong", null, wish),
								h("span", { class: good ? "is-good" : "" }, answer),
								withdraw ? surePress({ ...withdraw, busy: withdraw.busy || busy }, { small: true }) : null,
							),
						),
					)
				: null,
			behind && !receipt ? h("p", { class: "thread-yes-may" }, behind) : null,
			along && !receipt ? h("p", { class: "thread-yes-may" }, along) : null,
			nothing && !receipt ? h("p", { class: "thread-yes-may" }, nothing) : null,
			cannotOpen && !receipt ? h("p", { class: "thread-yes-note", role: "status" }, cannotOpen.says) : null,
			tried
				? h(
						"div",
						{ class: "thread-yes-seen" },
						h("strong", null, tried.result),
						...tried.saw.map((saw) => h("p", null, saw)),
					)
				: null,
			keys && !receipt
				? h(
						"div",
						{ class: "thread-yes-keys" },
						keys.each.length ? h("strong", null, keys.says) : h("p", null, keys.says),
						keys.each.length ? h("ul", null, ...keys.each.map((one) => h("li", null, one))) : null,
					)
				: null,
			asked && !receipt
				? h(
						"div",
						{ class: "thread-yes-wish", role: "status" },
						...asked.flatMap(({ wish, withdraw }) => [
							h("strong", null, wish),
							withdraw ? surePress({ ...withdraw, busy: withdraw.busy || busy }, { small: true }) : null,
						]),
						h("p", null, t("The new version is on its way. What you see here is the old one.")),
					)
				: null,
			receipt
				? h("p", { class: `thread-yes-told${receipt.good ? " is-good" : ""}`, role: "status" }, receipt.answered)
				: !may
					? h("p", { class: "thread-yes-may" }, t("It waits for somebody who may say yes to this."))
					: this.#writing === "no"
						? this.#no({ ...ask, busy })
						: this.#writing === "change"
							? this.#change({ ...ask, busy })
							: without.length
								? this.#without({ ...ask, busy }, without)
								: this.#acts({ ...ask, busy }),
			...(receipt ? (stillOpen ?? []) : []).map((words) => h("p", { class: "thread-yes-may" }, words)),
			problem ? h("p", { class: "thread-yes-problem", role: "alert" }, problem) : null,
			problem && way ? h("a", { class: "thread-yes-way", href: way.href }, way.label) : null,
		]);
	}

	#acts(ask: AskedYes): HTMLElement {
		const { yes, busy, asked, old, hold, reach } = ask;
		const opens = (what: "no" | "change", label: string) =>
			h(
				"button",
				{ type: "button", class: "btn", disabled: busy, "data-opens": what, onclick: () => this.#write(what) },
				label,
			);
		if (ask.cannotOpen)
			return h(
				"div",
				{ class: "thread-yes-acts" },
				ask.cannotOpen.again
					? surePress({ ...ask.cannotOpen.again, busy: ask.cannotOpen.again.busy || busy })
					: null,
				ask.askForChange ? opens("change", t("Ask for a change")) : null,
				opens("no", t("No")),
			);
		if (asked)
			return h(
				"div",
				{ class: "thread-yes-acts is-small" },
				hold ? h("p", { class: "thread-yes-may", role: "status" }, hold) : null,
				ask.askForChange ? opens("change", t("Ask for something more")) : null,
				opens("no", t("No")),
				old && !hold
					? surePress(
							{
								label: old,
								sure: t("The old one, without what you asked for?"),
								busy,
								press: () => ask.say(true),
							},
							{ small: true },
						)
					: null,
			);
		return h(
			"div",
			{ class: "thread-yes-acts" },
			hold ? h("p", { class: "thread-yes-may", role: "status" }, hold) : null,
			reach ? h("p", { class: "thread-yes-reach" }, reach) : null,
			button(yes, () => ask.say(true), { primary: true, disabled: busy || Boolean(hold) }),
			ask.askForChange ? opens("change", t("Ask for a change")) : null,
			opens("no", t("No")),
		);
	}

	#without({ changes, busy }: AskedYes, without: AskedYes["changes"]): HTMLElement {
		const good = changes.filter((change) => !this.#notGood.has(change.title));
		const back = good.filter((change) => change.returns);
		const along = good.filter((change) => !change.returns).map((change) => change.title);
		const titles = listed(without.map((change) => change.title));
		const label = t("What is wrong with “{titles}”? It hears this.", { titles });
		this.#why.setAttribute("aria-label", label);
		return h(
			"form",
			{
				class: "thread-no",
				onsubmit: (event: SubmitEvent) => {
					event.preventDefault();
					const why = this.#why.value.trim();
					const mayReturn = (this.#ask?.changes ?? []).flatMap((change) =>
						change.returns && !this.#notGood.has(change.title) ? [change.returns] : [],
					);
					this.#ask?.say(false, { ...(why ? { why } : {}), mayReturn });
				},
			},
			h("span", { class: "thread-no-label" }, label),
			this.#why,
			h(
				"p",
				{ class: "thread-yes-may", role: "status" },
				[
					back.length
						? t("What is good comes back for your yes, without “{titles}”.", { titles })
						: t("None of it is used."),
					along.length && back.length
						? t("“{titles}” goes back with it, because nobody has tried it by itself.", { titles: listed(along) })
						: "",
				]
					.filter(Boolean)
					.join(" "),
			),
			h(
				"div",
				{ class: "thread-yes-acts" },
				h(
					"button",
					{ type: "submit", class: "btn btn-primary", disabled: busy },
					back.length ? t("Send back without “{titles}”", { titles }) : t("Say no to all of it"),
				),
			),
		);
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
					this.#tooLong = says.length > THREAD_LIMITS.wishChars ? says.length : 0;
					if (this.#tooLong) {
						this.#again();
						return;
					}
					void this.#ask?.askForChange?.(says).then((went) => {
						if (!went) return;
						this.#why.value = "";
						this.#write(undefined);
						requestAnimationFrame(() =>
							this.#rest.querySelector(".thread-yes-wish")?.scrollIntoView({ block: "center" }),
						);
					});
				},
			},
			h("span", { class: "thread-no-label" }, label),
			this.#why,
			this.#tooLong
				? h(
						"p",
						{ class: "thread-yes-problem", role: "alert" },
						t("It can be at most {count} characters, and this is {long}.", {
							count: THREAD_LIMITS.wishChars,
							long: this.#tooLong,
						}),
					)
				: null,
			h(
				"div",
				{ class: "thread-yes-acts" },
				h("button", { type: "submit", class: "btn btn-primary", disabled: busy }, t("Send")),
				button(t("Cancel"), () => this.#write(undefined), { disabled: busy }),
			),
		);
	}

	#no({ changes, busy }: AskedYes): HTMLElement {
		const label = t("Why not? It hears this.");
		this.#why.setAttribute("aria-label", label);
		return h(
			"form",
			{
				class: "thread-no",
				onsubmit: (event: SubmitEvent) => {
					event.preventDefault();
					const why = this.#why.value.trim();
					this.#ask?.say(false, { ...(why ? { why } : {}), mayReturn: [] });
				},
			},
			h("span", { class: "thread-no-label" }, label),
			this.#why,
			h(
				"div",
				{ class: "thread-yes-acts" },
				h(
					"button",
					{ type: "submit", class: "btn btn-danger", disabled: busy },
					changes.length > 1 ? t("Say no to all of it") : t("Say no to it"),
				),
				button(t("Cancel"), () => this.#write(undefined), { disabled: busy }),
			),
		);
	}
}
