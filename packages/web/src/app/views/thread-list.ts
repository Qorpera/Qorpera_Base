import type { Agreements, ThreadSummary } from "@qorpera/contracts";
import { threadHash } from "../router.ts";
import { agreed, nowTone, threadLine } from "../thread-words.ts";
import type { RowModel, Tone } from "./session-list.ts";

export type ThreadRows = Readonly<Record<Exclude<Tone, "silent"> | "ended", readonly RowModel[]>>;

function groupOf(thread: ThreadSummary): keyof ThreadRows {
	if (thread.now === "ended") return "ended";
	if (thread.needsYou > 0) return "needs";
	switch (thread.now) {
		case "working":
		case "being_tried":
			return "working";
		case "next":
		case "waits_for_place":
			return "waiting";
		default:
			return "resting";
	}
}

export function threadRows(
	profileId: string,
	threads: readonly ThreadSummary[],
	now: number,
	agreements?: Agreements,
): ThreadRows {
	const rows: Record<keyof ThreadRows, RowModel[]> = { needs: [], working: [], waiting: [], resting: [], ended: [] };
	for (const thread of [...threads].sort((a, b) => b.changedAt.localeCompare(a.changedAt))) {
		const group = groupOf(thread);
		const works = nowTone(thread.now) === "working";
		rows[group].push({
			key: `thread:${thread.threadId}`,
			id: thread.threadId,
			tone: group === "ended" ? "resting" : group,
			name: thread.name,
			line: threadLine(thread, now, agreed(agreements, thread.threadId)),
			mine: false,
			quiet: group !== "needs" && !works,
			alive: works,
			figureOf: { id: thread.threadId, staffAgentId: null },
			href: threadHash(profileId, thread.threadId),
		});
	}
	return rows;
}
