import type { SurfaceChangeUnit, SurfaceSession, SurfaceWorkspace } from "@qorpera/contracts";
import { presentationLocale, t } from "../ui/preferences.ts";
import { isLayerUpdating, isOpenChange } from "./surfaces-store.ts";

type Needs = "yes" | "answer" | "wait" | "fix" | "unknown";

// WHY: a picture of a change without a waiting one it shares a file with cannot be put together, and asking for it makes the server pay an agent to fit it in.
export function waitingBases(
	{ activeSessions }: Pick<SurfaceWorkspace, "activeSessions">,
	changeId: string,
): readonly SurfaceSession[] {
	const open = new Map(
		activeSessions.flatMap((session) =>
			session.changes.filter(isOpenChange).map((change) => [change.id, { session, change }] as const),
		),
	);
	const top = open.get(changeId);
	if (!top) return [];
	const below = (change: SurfaceChangeUnit) => [
		...(change.dependsOnChangeIds ?? []),
		...(change.previewBaseChangeIds ?? []),
	];
	const needed = new Set(top.change.dependsOnChangeIds ?? []);
	const paths = new Set(top.change.affectedPaths ?? []);
	const seen = new Set([changeId]);
	const next = below(top.change);
	const found = new Set<SurfaceSession>();
	while (next.length) {
		const id = next.pop()!;
		const base = open.get(id);
		if (!base || seen.has(id)) continue;
		seen.add(id);
		next.push(...below(base.change));
		if (base.session === top.session || base.change.status === "merging") continue;
		const shares = base.change.affectedPaths ?? [];
		if (needed.has(id) || !paths.size || !shares.length || shares.some((path) => paths.has(path)))
			found.add(base.session);
	}
	return [...found];
}

function needsOf(base: SurfaceSession): Needs {
	if (isLayerUpdating(base)) return "wait";
	if (base.question) return "answer";
	if (
		base.state === "failed" ||
		base.changes.some((change) => change.status === "conflicted") ||
		base.clashes?.some((clash) => clash.sessionId === null)
	)
		return "fix";
	return base.state === "ready" || base.state === "completed" ? "yes" : "unknown";
}

export function buildsOnWords(bases: readonly SurfaceSession[]): string {
	if (!bases.length) return "";
	const by = new Map<Needs, Set<string>>();
	for (const base of bases) {
		const needs = needsOf(base);
		by.set(needs, (by.get(needs) ?? new Set()).add(`“${base.title || base.prompt}”`));
	}
	const say = (needs: Needs, words: (titles: string) => string) => {
		const titles = by.get(needs);
		return titles ? words(new Intl.ListFormat(presentationLocale(), { type: "conjunction" }).format(titles)) : "";
	};
	return [
		t("It builds on another change."),
		say("yes", (titles) => t("Say yes to {titles} first.", { titles })),
		say("answer", (titles) => t("Answer what {titles} asks first.", { titles })),
		say("wait", (titles) => t("It can be seen once {titles} is finished.", { titles })),
		say("fix", (titles) => t("{titles} has to be fixed first.", { titles })),
		say("unknown", (titles) => t("It cannot be seen yet, because of {titles}.", { titles })),
	]
		.filter(Boolean)
		.join(" ");
}
