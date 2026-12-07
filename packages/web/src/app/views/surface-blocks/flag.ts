import type { SurfaceReportFlag } from "@qorpera/contracts";
import { h } from "../../../ui/dom.ts";
import { t } from "../../../ui/preferences.ts";

export function flagMark(): HTMLElement {
	return h("span", { class: "studio-flag-mark" }, t("Source changed"));
}

function sentence(text: string): string {
	const trimmed = text.trim();
	return /[.!?…]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

export function flagCount(flags: readonly SurfaceReportFlag[], claims: readonly number[]): string {
	const count = claims.length || flags.length;
	if (flags.every((flag) => flag.reason === "gone"))
		return count === 1
			? t("One claim rests on a source that could not be read.")
			: t("{count} claims rest on sources that could not be read.", { count });
	return count === 1 ? t("One claim no longer holds.") : t("{count} claims no longer hold.", { count });
}

export function flagNow(flag: SurfaceReportFlag): HTMLElement {
	const link = h("a", { href: flag.url, target: "_blank", rel: "noopener noreferrer" }, t("Open the source"));
	return flag.reason === "gone"
		? h(
				"span",
				{ class: "studio-flag-now" },
				h("b", null, t("The source could not be read")),
				` ${t("at three looks in a row.")} `,
				link,
			)
		: h(
				"span",
				{ class: "studio-flag-now" },
				h("b", null, t("The page now says")),
				` ${sentence(flag.now ?? "")} `,
				link,
			);
}

export function flagDoubt(flags: readonly SurfaceReportFlag[], claims: readonly number[]): string {
	const first = flags[0];
	if (flags.length !== 1 || !first) {
		const count = claims.length || flags.length;
		return count === 1
			? t("One claim in this post no longer holds. The post shows what each source says now.")
			: t("{count} claims in this post no longer hold. The post shows what each source says now.", { count });
	}
	if (first.reason === "gone")
		return t("One claim in this post rests on a source that could not be read at three looks in a row.");
	return t("One claim in this post no longer holds: the source now says “{now}”, the post says “{was}”.", {
		now: (first.now ?? "").replace(/[.\s]+$/, ""),
		was: first.was ?? "",
	});
}
