import type { SurfaceExplorationSet } from "@qorpera/contracts";
import type { CompanyNeed } from "../cloud/company-sessions.ts";
import { formatTrackTitle, openExplorations, type SurfacesStore, surfaceBySlug } from "./surfaces-store.ts";

const WORK: ReadonlySet<CompanyNeed["kind"]> = new Set(["changes", "choice", "question", "failed"]);

export interface Discard {
	readonly need: CompanyNeed;
	readonly sessionId: string;
	readonly choice?: SurfaceExplorationSet;
	readonly versions: readonly string[];
}

export interface DiscardPlan {
	readonly discards: readonly Discard[];
	readonly left: readonly CompanyNeed[];
}

export function canDiscard(need: CompanyNeed): boolean {
	return need.sessionId !== null && need.surfaceSlug !== null && WORK.has(need.kind);
}

export async function planDiscards(store: SurfacesStore, needs: readonly CompanyNeed[]): Promise<DiscardPlan> {
	const discards: Discard[] = [];
	const left: CompanyNeed[] = [];
	const read = new Set<string>();
	for (const need of needs) {
		const surface = need.surfaceSlug ? surfaceBySlug(store.state, need.surfaceSlug) : undefined;
		if (surface && !read.has(surface.id)) {
			read.add(surface.id);
			await store.refreshWorkspace(surface.id).catch(() => undefined);
		}
		const session = need.sessionId ? store.session(need.sessionId) : undefined;
		if (!surface || !session || session.missionId || !canDiscard(need)) {
			left.push(need);
			continue;
		}
		const choice = openExplorations(store.workspace(surface.id)).find((item) => item.id === session.explorationId);
		if (choice && discards.some((item) => item.choice?.id === choice.id)) continue;
		const versions = (choice?.variantSessionIds ?? []).map((id) => {
			const version = store.session(id);
			return version ? (version.explorationVariantLabel ?? formatTrackTitle(version)) : id;
		});
		discards.push({ need, sessionId: session.id, versions, ...(choice ? { choice } : {}) });
	}
	return { discards, left };
}

export async function discardAll(store: SurfacesStore, discards: readonly Discard[]): Promise<readonly CompanyNeed[]> {
	const left: CompanyNeed[] = [];
	for (const { need, sessionId, choice } of discards) {
		const gone = choice ? store.discardExploration(choice) : store.discardSession(sessionId);
		if (!(await gone.catch(() => false))) left.push(need);
	}
	return left;
}
