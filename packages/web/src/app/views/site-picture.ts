import type { CompanySite, SiteMemberPass } from "../../cloud/sites.ts";
import { h } from "../../ui/dom.ts";
import type * as SiteViewModule from "./site-view.ts";

const PAGE_WIDTH = 1280;

export interface SitePictureHost {
	site(): CompanySite | undefined;
	pass(site: CompanySite, signal: AbortSignal): Promise<SiteMemberPass>;
	load(): Promise<typeof SiteViewModule>;
	shown(shown: boolean): void;
}

export function sitePicture(host: SitePictureHost, slug: string, signal: AbortSignal): HTMLElement {
	const page = h("span", { class: "site-picture-page" });
	const el = h("span", { class: "site-picture", "aria-hidden": "true", inert: true }, page);
	let begun = false;
	const begin = async () => {
		if (begun || signal.aborted) return;
		begun = true;
		const { SiteView } = await host.load();
		if (signal.aborted) return;
		const view = new SiteView(
			{
				site: () => host.site(),
				pass: (site, opening) => host.pass(site, opening),
				timeZone: () => undefined,
				siteAlone: true,
				shown: (shown) => host.shown(shown),
			},
			slug,
			signal,
		);
		page.append(view.el);
	};
	const size = new ResizeObserver(() => {
		const width = el.clientWidth;
		if (!width) return;
		const shrink = width / PAGE_WIDTH;
		page.style.setProperty("--shrink", String(shrink));
		page.style.width = `${PAGE_WIDTH}px`;
		page.style.height = `${Math.ceil(el.clientHeight / shrink)}px`;
	});
	size.observe(el);
	const near = new IntersectionObserver(
		(entries) => {
			if (!entries.some((entry) => entry.isIntersecting)) return;
			near.disconnect();
			void begin().catch(() => host.shown(false));
		},
		{ rootMargin: "200px" },
	);
	near.observe(el);
	signal.addEventListener(
		"abort",
		() => {
			size.disconnect();
			near.disconnect();
			host.shown(false);
		},
		{ once: true },
	);
	return el;
}
