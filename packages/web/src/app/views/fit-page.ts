import { isPhoneLayout } from "../../ui/layout.ts";

export const PAGE_WIDTH = 1280;
export const PHONE_WIDTH = 390;

export function fitPage(el: HTMLElement, page: HTMLElement, signal: AbortSignal): void {
	const size = new ResizeObserver(() => {
		const width = el.clientWidth;
		if (!width) return;
		const whole = el.closest(".is-whole") !== null;
		const wide = isPhoneLayout() ? PHONE_WIDTH : PAGE_WIDTH;
		const shrink = whole ? 1 : width / wide;
		page.style.setProperty("--shrink", String(shrink));
		page.style.width = whole ? "100%" : `${wide}px`;
		page.style.height = `${Math.ceil(el.clientHeight / shrink)}px`;
	});
	size.observe(el);
	signal.addEventListener("abort", () => size.disconnect(), { once: true });
}
