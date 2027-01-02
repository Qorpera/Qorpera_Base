// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { fitPage } from "../src/app/views/fit-page.ts";

afterEach(() => vi.unstubAllGlobals());

it.each([
	["a desktop, where a whole page is made small", false, 640, "1280px", "0.5"],
	["a phone, where one could read nothing of that", true, 351, "390px", "0.9"],
])("shows a page as wide as it is seen on %s", (_where, phone, width, wide, shrink) => {
	let look = () => {};
	vi.stubGlobal(
		"ResizeObserver",
		class {
			constructor(seen: () => void) {
				look = seen;
			}
			observe() {}
			disconnect() {}
		},
	);
	vi.stubGlobal("matchMedia", () => ({ matches: phone, addEventListener() {}, removeEventListener() {} }));
	const [el, page] = [document.createElement("div"), document.createElement("div")];
	Object.defineProperties(el, { clientWidth: { value: width }, clientHeight: { value: 360 } });
	fitPage(el, page, new AbortController().signal);
	look();
	expect([page.style.width, page.style.getPropertyValue("--shrink"), page.style.height]).toEqual([
		wide,
		shrink,
		`${Math.ceil(360 / Number(shrink))}px`,
	]);
	el.className = "is-whole";
	look();
	expect([page.style.width, page.style.getPropertyValue("--shrink")]).toEqual(["100%", "1"]);
});
