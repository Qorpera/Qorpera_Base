import type { SwarmMission } from "@qorpera/contracts";
import type { WebMissionsClient } from "../cloud/missions.ts";
import { t } from "../ui/preferences.ts";
import { Store, throttle } from "./state.ts";

interface Approval {
	readonly mission: SwarmMission;
	readonly busy?: boolean;
	readonly error?: string;
}

export interface ChangeApproval {
	readonly kind: "changes";
	readonly interactionId: string;
	readonly revision: string;
	readonly staffAgentId: string | null;
	readonly sessionId?: never;
	readonly othersAnswer?: never;
	readonly title: string;
	readonly changes: readonly { label: string; slug: string; sessionId: string }[];
	readonly publishNotice?: string;
	readonly busy: boolean;
	readonly error?: string;
	readonly approve: () => void;
}

interface ApprovalState {
	readonly entries: ReadonlyMap<string, Approval>;
	readonly writable: boolean;
	readonly loading: boolean;
	readonly stale: boolean;
}

export function canShipMission(mission: SwarmMission): boolean {
	return (
		mission.status === "ready" &&
		!!mission.reviewToken &&
		mission.tasks.some((task) => task.status === "ready" && task.openChangeCount > 0) &&
		mission.tasks.every(
			(task) =>
				task.missionId === mission.id &&
				(task.status === "ready" || task.status === "completed") &&
				!!task.surfaceSessionId &&
				(task.sessionState === "ready" || task.sessionState === "completed") &&
				!task.question &&
				task.checksSummary?.status !== "failed" &&
				task.checksSummary?.status !== "running",
		)
	);
}

export class MissionsStore {
	readonly store = new Store<ApprovalState>({ entries: new Map(), writable: false, loading: false, stale: false });
	readonly #companyId: string;
	readonly #client: WebMissionsClient;
	readonly #invalidate = throttle(() => {
		if (this.store.get().loading) this.#reload = true;
		else void this.refresh();
	}, 1000);
	#access?: AbortController;
	#revision = 0;
	#reload = false;
	#disposed = false;
	#retry?: ReturnType<typeof setTimeout>;

	constructor(companyId: string, client: WebMissionsClient, signal: AbortSignal) {
		this.#companyId = companyId;
		this.#client = client;
		if (signal.aborted) this.dispose();
		else signal.addEventListener("abort", () => this.dispose(), { once: true });
	}

	get approvals(): ChangeApproval[] {
		const { entries, writable, stale } = this.store.get();
		const approvals: ChangeApproval[] = [];
		if (!writable) return approvals;
		for (const { mission, busy, error } of entries.values()) {
			const token = mission.reviewToken;
			if (!token || !canShipMission(mission)) continue;
			const remaining = mission.tasks.filter((task) => task.status === "ready" && task.openChangeCount > 0);
			const publishing = new Set(remaining.filter((task) => task.autoPublish).map((task) => task.surfaceTitle));
			const issue = mission.shipError
				? mission.tasks.some((task) => task.status === "completed")
					? t("Some changes were applied. Review the remaining changes before trying again.")
					: t("These changes could not be applied. Review them and try again.")
				: undefined;
			approvals.push({
				kind: "changes",
				interactionId: `changes:${mission.id}`,
				revision: token,
				staffAgentId: mission.ownerAgentId,
				title: mission.title,
				changes: remaining.map((task) => ({
					label: remaining.some((other) => other.id !== task.id && other.surfaceTitle === task.surfaceTitle)
						? `${task.surfaceTitle} · ${task.title}`
						: task.surfaceTitle,
					slug: task.surfaceSlug,
					sessionId: task.surfaceSessionId!,
				})),
				publishNotice: publishing.size
					? t("Approval also publishes changes on {surfaces}.", { surfaces: [...publishing].join(", ") })
					: undefined,
				busy: !!busy || stale,
				error: stale ? t("Checking for the latest changes…") : (error ?? issue),
				approve: () => void this.ship(mission.id, token),
			});
		}
		return approvals;
	}

	watch(listener: () => void): () => void {
		const stop = this.store.subscribe(listener);
		if (this.store.listenerCount === 1) this.#start();
		return () => {
			stop();
			if (!this.store.listenerCount) this.#stop();
		};
	}

	setAccess(readable: boolean, writable: boolean): void {
		if (this.#disposed) return;
		this.store.set({ writable: readable && writable });
		if (readable && writable) this.#start();
		else this.#stop();
	}

	#start(): void {
		if (this.#access || !this.store.listenerCount || !this.store.get().writable || this.#disposed) return;
		this.#access = new AbortController();
		void this.refresh();
	}

	#stop(): void {
		if (!this.#access) return;
		this.#access.abort();
		this.#access = undefined;
		this.#invalidate.reset();
		this.#reload = false;
		clearTimeout(this.#retry);
		this.store.set({ entries: new Map(), loading: false, stale: false });
	}

	dispose(): void {
		this.#stop();
		this.#disposed = true;
		this.store.dispose();
	}

	hint(): void {
		if (this.#access) this.#invalidate();
	}

	#scheduleRefresh(): void {
		clearTimeout(this.#retry);
		const { entries, stale } = this.store.get();
		if (stale || [...entries.values()].some(({ mission }) => mission.status === "shipping")) {
			this.#retry = setTimeout(() => this.hint(), 8000);
		}
	}

	async refresh(): Promise<void> {
		const signal = this.#access?.signal;
		if (!signal || this.store.get().loading) return;
		const revision = this.#revision;
		this.store.set({ loading: true });
		try {
			const rows = await this.#client.listMissions(this.#companyId, 60, signal);
			if (signal.aborted) return;
			if (revision !== this.#revision) {
				this.#reload = true;
				return;
			}
			const prior = this.store.get().entries;
			const entries = new Map<string, Approval>();
			for (const [id, entry] of prior) if (entry.busy) entries.set(id, entry);
			for (const mission of rows) {
				if (mission.profileId !== this.#companyId || entries.has(mission.id)) continue;
				if (mission.status !== "shipping" && !canShipMission(mission)) continue;
				const last = prior.get(mission.id);
				const error = last?.mission.reviewToken === mission.reviewToken ? last?.error : undefined;
				entries.set(mission.id, { mission, error });
			}
			this.store.set({ entries, stale: false });
		} catch {
			if (!signal.aborted) this.store.set({ stale: true });
		} finally {
			if (!signal.aborted) {
				this.store.set({ loading: false });
				this.#scheduleRefresh();
				if (this.#reload) {
					this.#reload = false;
					this.hint();
				}
			}
		}
	}

	async ship(id: string, reviewToken: string): Promise<void> {
		const signal = this.#access?.signal;
		const { entries, writable, stale } = this.store.get();
		const entry = entries.get(id);
		if (!signal || !writable || stale || !entry || entry.busy) return;
		const { mission } = entry;
		if (mission.reviewToken !== reviewToken || !canShipMission(mission)) return;
		this.#revision++;
		this.store.set({ entries: new Map(entries).set(id, { mission, busy: true }) });
		try {
			const updated = await this.#client.shipMission(id, reviewToken, signal);
			if (signal.aborted) return;
			if (updated.id !== id || updated.profileId !== this.#companyId) throw new Error();
			this.store.set((state) => ({ entries: new Map(state.entries).set(id, { mission: updated }) }));
		} catch {
			if (signal.aborted) return;
			const latest = await this.#client.getMission(id, signal).catch(() => undefined);
			if (signal.aborted) return;
			const valid = latest?.id === id && latest.profileId === this.#companyId;
			const error =
				valid && latest.reviewToken !== reviewToken
					? t("The changes have been updated. Review them again before approving.")
					: t("Could not confirm approval. Review the changes and try again.");
			this.store.set((state) => ({
				entries: new Map(state.entries).set(id, { mission: valid ? latest : mission, error }),
				stale: !valid || state.stale,
			}));
			if (!valid) this.hint();
		} finally {
			if (!signal.aborted) {
				this.#revision++;
				this.#scheduleRefresh();
			}
		}
	}
}
