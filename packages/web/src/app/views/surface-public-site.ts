import { isSurfaceExternalHostUrl } from "@qorpera/contracts";
import { h } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";
import type { SurfaceMount } from "./surface-view.ts";

export function publicSiteMount(address: string): SurfaceMount {
	const el = h("div", { class: "surface-site is-alone" });
	const clear = () => el.replaceChildren();
	const unavailable = (retry?: () => void) => {
		el.replaceChildren(
			h(
				"div",
				{ class: "surface-empty", role: "status" },
				t("This website can't be shown here right now."),
				retry ? h("button", { type: "button", class: "btn btn-small", onClick: retry }, t("Try again")) : null,
			),
		);
	};
	const open = () => {
		if (!isSurfaceExternalHostUrl(address) || !URL.canParse(address)) return unavailable();
		const url = new URL(address);
		if (
			url.origin === location.origin ||
			/\.(?:\d+|localhost|local|internal)$/.test(url.hostname) ||
			/^(?:api|app|screens)\.qorpera\.com$/.test(url.hostname)
		)
			return unavailable();
		const viewer = h("iframe", {
			class: "surface-frame surface-public-site",
			title: url.host,
			src: "./site-live/",
			referrerpolicy: "no-referrer",
		});
		viewer.addEventListener("load", () => {
			if (viewer.parentElement !== el) return;
			const doc = viewer.contentDocument;
			if (doc?.body?.id !== "public-website") return unavailable(open);
			const site = doc.createElement("iframe");
			site.title = url.host;
			site.setAttribute("sandbox", "allow-scripts");
			site.setAttribute("credentialless", "");
			site.referrerPolicy = "no-referrer";
			site.style.cssText = "position:absolute;inset:0;display:block;width:100%;height:100%;border:0";
			site.src = url.href;
			doc.body.replaceChildren(site);
		});
		el.replaceChildren(viewer);
	};
	open();
	return { el, update() {}, park: clear, activate: open, deactivate: clear, dispose: clear };
}
