import type { CompanyNeed } from "../cloud/company-sessions.ts";
import { type SurfacesStore, surfaceBySlug } from "./surfaces-store.ts";

const WORK: ReadonlySet<CompanyNeed["kind"]> = new Set(["changes", "choice", "question", "failed"]);

export function canDiscard(need: CompanyNeed): boolean {
	return need.sessionId !== null && need.surfaceSlug !== null && WORK.has(need.kind);
}

async function discardNeed(store: SurfacesStore, need: CompanyNeed): Promise<boolean> {
	const surface = need.surfaceSlug ? surfaceBySlug(store.state, need.surfaceSlug) : undefined;
	if (!surface || !need.sessionId || !canDiscard(need)) return false;
	const workspace = await store.refreshWorkspace(surface.id);
	const session = store.session(need.sessionId);
	if (!session) return false;
	const choice = workspace?.explorations.find((item) => item.id === session.explorationId && item.status === "open");
	return choice ? store.discardExploration(choice) : store.discardSession(session.id);
}

export async function discardNeeds(
	store: SurfacesStore,
	needs: readonly CompanyNeed[],
): Promise<readonly CompanyNeed[]> {
	const left: CompanyNeed[] = [];
	for (const need of needs) if (!(await discardNeed(store, need).catch(() => false))) left.push(need);
	return left;
}
