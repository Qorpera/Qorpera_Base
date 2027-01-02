import { h } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";
import type { FoundFalse } from "../thread.ts";

export function foundCard(found: FoundFalse): HTMLElement {
	return h(
		"section",
		{ class: "thread-found" },
		h("p", { class: "thread-found-set" }, t("It set out to show this:")),
		h("strong", null, found.says),
		h(
			"p",
			{ class: "thread-found-not" },
			found.part && found.part !== found.says
				? t("This part is not so: {part}", { part: found.part })
				: t("That is not so."),
		),
		found.saw ? h("p", null, found.saw) : null,
		found.looked ? h("p", { class: "thread-found-looked" }, found.looked) : null,
	);
}
