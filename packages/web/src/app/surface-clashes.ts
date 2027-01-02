import type { SurfaceSession, SurfaceWorkLeftOut } from "@qorpera/contracts";
import { t } from "../ui/preferences.ts";

export function clashLine(session: Pick<SurfaceSession, "state" | "clashes">): string | undefined {
	const clashes = session.clashes ?? [];
	const [first] = clashes;
	if (!first || (session.state !== "ready" && session.state !== "completed")) return undefined;
	if (clashes.some((clash) => clash.sessionId === null)) return t("No longer fits the app as it is now");
	const title = first.title ?? "";
	return clashes.length === 1
		? t("Can't be combined with {title}", { title })
		: t("Can't be combined with {title} and {count} more", { title, count: clashes.length - 1 });
}

export function leftOutLine(leftOut: readonly SurfaceWorkLeftOut[] | undefined): string | undefined {
	const [first, second] = leftOut ?? [];
	if (!leftOut || !first) return undefined;
	if (!second) return t("{title} is left out, because it can't be combined with the rest.", { title: first.title });
	if (leftOut.length === 2)
		return t("{title} and {other} are left out, because they can't be combined with the rest.", {
			title: first.title,
			other: second.title,
		});
	return t("{title} and {count} more are left out, because they can't be combined with the rest.", {
		title: first.title,
		count: leftOut.length - 1,
	});
}

export function gaveUpLine({ gaveUp }: Pick<SurfaceSession, "gaveUp">): string | undefined {
	if (!gaveUp) return undefined;
	return gaveUp.same === true
		? t("It does not hold: another agent saw the same")
		: t("Its agent writes that it does not hold");
}
