import type { SurfaceSummary } from "@qorpera/contracts";
import { h } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";

export function outsideChangesNote(surface: SurfaceSummary | undefined): HTMLElement | null {
	const outside = surface?.outsideChanges;
	if (!outside) return null;
	const more = outside.count > outside.titles.length ? ", …" : "";
	return h(
		"p",
		{ class: "surface-outside-changes", role: "note" },
		outside.count === 1
			? t("This version also carries 1 change that did not come from an approved session: {titles}", {
					titles: outside.titles.join(", "),
				})
			: t("This version also carries {count} changes that did not come from an approved session: {titles}", {
					count: outside.count,
					titles: outside.titles.join(", ") + more,
				}),
	);
}
