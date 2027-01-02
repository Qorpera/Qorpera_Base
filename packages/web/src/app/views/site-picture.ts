import type { CompanySite, SiteMemberPass } from "../../cloud/sites.ts";
import { h } from "../../ui/dom.ts";
import { fitPage } from "./fit-page.ts";
import type * as SiteViewModule from "./site-view.ts";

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
	fitPage(el, page, signal);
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
			near.disconnect();
			host.shown(false);
		},
		{ once: true },
	);
	return el;
}
