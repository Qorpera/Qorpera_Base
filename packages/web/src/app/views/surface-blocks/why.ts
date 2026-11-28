import { surfaceWhyPost } from "@qorpera/contracts";
import { h } from "../../../ui/dom.ts";
import { t } from "../../../ui/preferences.ts";
import type { SurfaceBlockContext } from "./context.ts";
import { postDay, sourcesLabel } from "./post-page.ts";

export interface WhyPost {
	readonly path: string;
	readonly number: string;
	readonly title: string;
	readonly claims: readonly string[];
	readonly sourceCount: number;
	readonly checked?: string;
	readonly changed: boolean;
	readonly home: string;
}

export interface SurfaceWhysOptions {
	readonly post: (path: string, ctx: SurfaceBlockContext) => WhyPost | undefined;
	readonly openPost?: ((path: string) => void) | undefined;
	readonly signal: AbortSignal;
}

interface OpenWhy {
	readonly key: string;
	readonly wrap: HTMLElement;
	readonly life: AbortController;
}

const CLAIMS_SHOWN = 2;
const EDGE = 8;
const REOPEN_TRIES = 40;
const REOPEN_EVERY_MS = 50;
const KEPT_PLANS = 4;

type WhyFocus = "pill" | "read" | null;

function evidence(post: WhyPost): string {
	const rests = [
		post.sourceCount > 0 ? sourcesLabel(post.sourceCount) : "",
		post.checked ? t("checked {day}", { day: postDay(post.checked) }) : "",
	].filter(Boolean);
	return [...post.claims.slice(0, CLAIMS_SHOWN), rests.length ? `${rests.join(", ")}.` : ""].filter(Boolean).join(" ");
}

export class SurfaceWhys {
	readonly #options: SurfaceWhysOptions;
	#open: OpenWhy | null = null;
	#kept: string | null = null;
	#keptPlans = 0;
	#keptFocus: WhyFocus = null;
	#reopening: string | null = null;
	#place = "";
	#seq = 0;

	constructor(options: SurfaceWhysOptions) {
		this.#options = options;
		options.signal.addEventListener("abort", () => this.#close(false), { once: true });
	}

	begin(place: string): void {
		const open = this.#open;
		const fresh = this.#place === place ? (open?.key ?? this.#reopening) : null;
		if (fresh) {
			const active = document.activeElement;
			if (open) {
				this.#keptFocus = !open.wrap.contains(active)
					? null
					: active?.classList.contains("studio-why-read")
						? "read"
						: "pill";
			}
			this.#kept = fresh;
			this.#keptPlans = KEPT_PLANS;
		} else if (this.#place !== place || this.#keptPlans <= 1) {
			this.#forget();
		} else {
			this.#keptPlans -= 1;
		}
		this.#close(false);
		this.#reopening = null;
		this.#place = place;
		this.#seq = 0;
	}

	pill(why: string | undefined, ctx: SurfaceBlockContext): HTMLElement | null {
		const openPost = this.#options.openPost;
		const named = surfaceWhyPost(why);
		const path = named === undefined ? undefined : ctx.companyPath(named);
		const post = path === undefined ? undefined : this.#options.post(path, ctx);
		if (!openPost || !post) return null;
		this.#seq += 1;
		const key = `${this.#seq}:${post.path}`;
		const id = `studio-why-${this.#seq}`;
		const pill = h(
			"button",
			{ type: "button", class: "studio-why-pill", "aria-expanded": "false", "aria-controls": id },
			t("Why"),
		);
		const wrap = h("span", { class: "studio-why", "data-why": post.path }, pill);
		const show = (): void => {
			this.#close(false);
			const panel = h(
				"span",
				{ class: "studio-why-pop", id, role: "group", "aria-label": post.title },
				h("small", null, t("From {place} · post {n}", { place: post.home, n: post.number })),
				h("b", null, post.title),
				post.changed ? h("span", { class: "studio-changed-pill" }, t("Updated")) : null,
				h("span", { class: "studio-why-text" }, evidence(post)),
				h(
					"button",
					{
						type: "button",
						class: "studio-why-read",
						onclick: () => {
							this.deactivate();
							openPost(post.path);
						},
					},
					`${t("Read the post")} →`,
				),
			);
			wrap.append(panel);
			pill.classList.add("is-on");
			pill.setAttribute("aria-expanded", "true");
			const settle = (): void => {
				panel.style.left = "";
				panel.style.maxWidth = "";
				const page = wrap.closest<HTMLElement>(".surface-studio") ?? document.documentElement;
				const frame = page.getBoundingClientRect();
				const style = getComputedStyle(page);
				const left = frame.left + Math.max(EDGE, Number.parseFloat(style.paddingLeft) || 0);
				const right = frame.right - Math.max(EDGE, Number.parseFloat(style.paddingRight) || 0);
				if (right > left) panel.style.maxWidth = `${right - left}px`;
				const at = panel.getBoundingClientRect();
				const shift = Math.min(at.right - right, at.left - left);
				if (shift > 0) panel.style.left = `${-shift}px`;
			};
			settle();
			const life = new AbortController();
			this.#open = { key, wrap, life };
			const outside = (event: Event): void => {
				const target = event.target instanceof Node ? event.target : null;
				if (!wrap.isConnected || !target || !wrap.contains(target)) this.#close(false);
			};
			document.addEventListener(
				"keydown",
				(event) => {
					if (event.key === "Escape") this.#close(wrap.contains(document.activeElement));
				},
				{ signal: life.signal },
			);
			document.addEventListener("click", outside, { capture: true, signal: life.signal });
			window.addEventListener("resize", settle, { signal: life.signal });
		};
		pill.addEventListener(
			"click",
			() => {
				if (this.#open?.wrap === wrap) this.#close(false);
				else show();
			},
			{ signal: this.#options.signal },
		);
		if (this.#kept === key) {
			this.#kept = null;
			this.#keptPlans = 0;
			this.#reopening = key;
			queueMicrotask(() => this.#reopen(key, wrap, show, REOPEN_TRIES));
		}
		return wrap;
	}

	deactivate(): void {
		this.#close(false);
		this.#forget();
		this.#reopening = null;
	}

	#forget(): void {
		this.#kept = null;
		this.#keptPlans = 0;
		this.#keptFocus = null;
	}

	#reopen(key: string, wrap: HTMLElement, show: () => void, triesLeft: number): void {
		if (this.#reopening !== key || this.#options.signal.aborted) return;
		if (wrap.isConnected) {
			this.#reopening = null;
			const focus = this.#keptFocus;
			this.#keptFocus = null;
			if (this.#open) return;
			show();
			if (focus)
				wrap.querySelector<HTMLElement>(focus === "read" ? ".studio-why-read" : ".studio-why-pill")?.focus();
		} else if (triesLeft > 0) {
			setTimeout(() => this.#reopen(key, wrap, show, triesLeft - 1), REOPEN_EVERY_MS);
		} else {
			this.#reopening = null;
		}
	}

	#close(refocus: boolean): void {
		const open = this.#open;
		if (!open) return;
		this.#open = null;
		open.life.abort();
		open.wrap.querySelector(".studio-why-pop")?.remove();
		const pill = open.wrap.querySelector<HTMLElement>(".studio-why-pill");
		pill?.classList.remove("is-on");
		pill?.setAttribute("aria-expanded", "false");
		if (refocus) pill?.focus();
	}
}
