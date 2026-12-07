import { type SurfaceReportFlag, surfaceWhyPost } from "@qorpera/contracts";
import { h } from "../../../ui/dom.ts";
import { t } from "../../../ui/preferences.ts";
import type { SurfaceBlockContext } from "./context.ts";
import { flagDoubt, flagMark } from "./flag.ts";
import { postDay, sourcesLabel } from "./post-page.ts";

export interface WhyPost {
	readonly path: string;
	readonly number: string;
	readonly title: string;
	readonly claims: readonly string[];
	readonly sourceCount: number;
	readonly checked?: string;
	readonly flags: readonly SurfaceReportFlag[];
	readonly flaggedClaims: readonly number[];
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

type WhyFocus = "pill" | "read" | null;

function evidence(post: WhyPost): string {
	if (post.flags.length > 0)
		return [
			flagDoubt(post.flags, post.flaggedClaims),
			post.checked ? t("Read again {day}.", { day: postDay(post.checked) }) : "",
		]
			.filter(Boolean)
			.join(" ");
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
	#keptFocus: WhyFocus = null;
	#reopening: { readonly key: string; readonly focus: WhyFocus } | null = null;
	#place = "";
	#made = 0;

	constructor(options: SurfaceWhysOptions) {
		this.#options = options;
		options.signal.addEventListener("abort", () => this.#close(false), { once: true });
	}

	begin(place: string): void {
		const open = this.#open;
		const active = document.activeElement;
		if (this.#place !== place) {
			this.#forget();
		} else if (open) {
			this.#kept = open.key;
			this.#keptFocus = !open.wrap.contains(active)
				? null
				: active?.classList.contains("studio-why-read")
					? "read"
					: "pill";
		} else if (this.#reopening) {
			this.#kept = this.#reopening.key;
			this.#keptFocus = this.#reopening.focus;
		}
		this.#close(false);
		this.#reopening = null;
		this.#place = place;
	}

	built(): void {
		this.#forget();
	}

	pill(why: string | undefined, at: string, ctx: SurfaceBlockContext): HTMLElement | null {
		const openPost = this.#options.openPost;
		const named = surfaceWhyPost(why);
		const path = named === undefined ? undefined : ctx.companyPath(named);
		const post = path === undefined ? undefined : this.#options.post(path, ctx);
		if (!openPost || !post) return null;
		this.#made += 1;
		const key = `${at}|${post.path}`;
		const id = `studio-why-${this.#made}`;
		const flagged = post.flags.length > 0;
		const pill = h(
			"button",
			{
				type: "button",
				class: flagged ? "studio-why-pill is-flagged" : "studio-why-pill",
				"aria-expanded": "false",
				"aria-controls": id,
				...(flagged ? { "aria-label": `${t("Why")}: ${t("Source changed")}` } : {}),
			},
			t("Why"),
		);
		const wrap = h("span", { class: "studio-why", "data-why": post.path }, pill);
		const show = (): void => {
			this.#close(false);
			const panel = h(
				"span",
				{ class: "studio-why-pop", id, role: "group", "aria-label": post.title },
				h("small", null, t("From {place} · post {n}", { place: post.home, n: post.number })),
				flagged ? flagMark() : null,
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
		pill.addEventListener("click", () => {
			if (this.#open?.wrap === wrap) this.#close(false);
			else show();
		});
		if (this.#kept === key) {
			const pending = { key, focus: this.#keptFocus };
			this.#forget();
			this.#reopening = pending;
			queueMicrotask(() => this.#reopen(pending, wrap, show, REOPEN_TRIES));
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
		this.#keptFocus = null;
	}

	#reopen(
		pending: { readonly key: string; readonly focus: WhyFocus },
		wrap: HTMLElement,
		show: () => void,
		triesLeft: number,
	): void {
		if (this.#reopening !== pending || this.#options.signal.aborted) return;
		if (wrap.isConnected) {
			this.#reopening = null;
			if (this.#open) return;
			show();
			if (pending.focus)
				wrap
					.querySelector<HTMLElement>(pending.focus === "read" ? ".studio-why-read" : ".studio-why-pill")
					?.focus();
		} else if (triesLeft > 0) {
			setTimeout(() => this.#reopen(pending, wrap, show, triesLeft - 1), REOPEN_EVERY_MS);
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
