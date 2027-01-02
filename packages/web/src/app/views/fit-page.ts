export const PAGE_WIDTH = 1280;

export function fitPage(el: HTMLElement, page: HTMLElement, signal: AbortSignal): void {
	const size = new ResizeObserver(() => {
		const width = el.clientWidth;
		if (!width) return;
		const whole = el.closest(".is-whole") !== null;
		const shrink = whole ? 1 : width / PAGE_WIDTH;
		page.style.setProperty("--shrink", String(shrink));
		page.style.width = whole ? "100%" : `${PAGE_WIDTH}px`;
		page.style.height = `${Math.ceil(el.clientHeight / shrink)}px`;
	});
	size.observe(el);
	signal.addEventListener("abort", () => size.disconnect(), { once: true });
}
