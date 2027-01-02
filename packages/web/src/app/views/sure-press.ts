import { button } from "../../ui/dom.ts";
import type { PressThing } from "../thread.ts";

const SURE_MS = 10_000;
const SETTLES_MS = 300;

export function surePress(act: PressThing, options: { readonly small?: boolean } = {}): HTMLButtonElement {
	let askedAt = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const rest = () => {
		if (!askedAt) return;
		askedAt = 0;
		clearTimeout(timer);
		window.removeEventListener("scroll", scrolled, true);
		el.textContent = act.label;
		el.classList.remove("btn-danger");
	};
	const scrolled = () => {
		if (Date.now() - askedAt > SETTLES_MS) rest();
	};
	const el = button(
		act.label,
		() => {
			if (!act.sure || askedAt) {
				rest();
				act.press();
				return;
			}
			askedAt = Date.now();
			el.textContent = act.sure;
			el.classList.add("btn-danger");
			timer = setTimeout(rest, SURE_MS);
			window.addEventListener("scroll", scrolled, true);
		},
		{ small: options.small ?? false, disabled: act.busy, primary: act.primary ?? false },
	);
	return el;
}
