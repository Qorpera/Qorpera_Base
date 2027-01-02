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

export function threadClashWords(
	ofThreads: readonly Pick<SurfaceSession, "id" | "clashes">[],
	leftOut: readonly SurfaceWorkLeftOut[],
): string {
	// WHY: a thread hears only of a clash with what is live, so of two that both still wait nobody is mending either.
	if (ofThreads.some(({ clashes }) => clashes?.some(({ sessionId }) => sessionId === null)))
		return t("The thread has been told.");
	const goOn = t("Switch off what is left out to go on with the rest.");
	return leftOut.every(({ sessionId }) => ofThreads.some(({ id }) => id === sessionId))
		? `${goOn} ${t("The thread brings it up to date once the rest is live.")}`
		: goOn;
}
