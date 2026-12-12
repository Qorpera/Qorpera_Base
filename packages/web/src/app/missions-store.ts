import type { SwarmMission } from "@qorpera/contracts";
import type { WebMissionsClient } from "../cloud/missions.ts";
import { canShipMission, type MissionBriefCardActions } from "../ui/mission-brief-card.ts";
import { t } from "../ui/preferences.ts";
import { Store, throttle } from "./state.ts";

interface MissionEntry {
	readonly mission?: SwarmMission;
	readonly busy?: boolean;
	readonly loading?: boolean;
	readonly error?: string;
}

interface MissionsState {
	readonly ids: readonly string[];
	readonly entries: ReadonlyMap<string, MissionEntry>;
	readonly writable: boolean;
	readonly loading: boolean;
	readonly error?: string;
}

export class MissionsStore {
	readonly store = new Store<MissionsState>({ ids: [], entries: new Map(), writable: false, loading: false });
	readonly #companyId: string;
	readonly #client: WebMissionsClient;
	readonly #drafts = new Map<string, string>();
	readonly #invalidate = throttle(() => {
		if (this.store.get().loading) this.#reload = true;
		else void this.refresh();
	}, 1000);
	#access?: AbortController;
	#revision = 0;
	#reload = false;
	#disposed = false;
	#shipping?: ReturnType<typeof setTimeout>;

	constructor(companyId: string, client: WebMissionsClient, signal: AbortSignal) {
		this.#companyId = companyId;
		this.#client = client;
		if (signal.aborted) this.dispose();
		else signal.addEventListener("abort", () => this.dispose(), { once: true });
	}

	get missions(): readonly SwarmMission[] {
		const { ids, entries } = this.store.get();
		return ids.flatMap((id) => entries.get(id)?.mission ?? []);
	}

	entry(id: string): MissionEntry | undefined {
		return this.store.get().entries.get(id);
	}

	setAccess(readable: boolean, writable: boolean): void {
		if (this.#disposed) return;
		if (!readable) {
			if (!this.#access) return;
			this.#access.abort();
			this.#access = undefined;
			this.#invalidate.reset();
			this.#reload = false;
			clearTimeout(this.#shipping);
			this.#drafts.clear();
			this.store.set({ ids: [], entries: new Map(), loading: false, writable: false, error: undefined });
			return;
		}
		this.store.set({ writable });
		if (this.#access) return;
		this.#access = new AbortController();
		void this.refresh();
	}

	dispose(): void {
		this.setAccess(false, false);
		this.#disposed = true;
		this.store.dispose();
	}

	hint(): void {
		if (this.#access) this.#invalidate();
	}

	#watchShipping(): void {
		clearTimeout(this.#shipping);
		if ([...this.store.get().entries.values()].some((entry) => entry.mission?.status === "shipping")) {
			this.#shipping = setTimeout(() => this.hint(), 8000);
		}
	}

	async refresh(): Promise<void> {
		const signal = this.#access?.signal;
		if (!signal || this.store.get().loading) return;
		const revision = this.#revision;
		this.store.set({ loading: true, error: undefined });
		try {
			const rows = await this.#client.listMissions(this.#companyId, 30, signal);
			if (signal.aborted) return;
			if (revision !== this.#revision) {
				this.#reload = true;
				return;
			}
			const entries = new Map(this.store.get().entries);
			const ids: string[] = [];
			for (const mission of rows) {
				if (mission.profileId !== this.#companyId) continue;
				ids.push(mission.id);
				const current = entries.get(mission.id);
				if (current?.busy) continue;
				const prior = current?.mission;
				if (
					prior &&
					!prior.summaryOnly &&
					prior.updatedAt === mission.updatedAt &&
					prior.reviewToken === mission.reviewToken &&
					prior.status === mission.status &&
					mission.summaryOnly
				)
					continue;
				entries.set(mission.id, { mission, error: prior ? current?.error : undefined });
			}
			this.store.set({ ids, entries });
			for (const [id, entry] of entries) {
				if (entry.mission?.status === "shipping" && !ids.includes(id)) void this.load(id, true);
			}
		} catch (error) {
			if (!signal.aborted)
				this.store.set({ error: error instanceof Error ? error.message : t("Could not load missions.") });
		} finally {
			if (!signal.aborted) {
				this.store.set({ loading: false });
				this.#watchShipping();
				if (this.#reload) {
					this.#reload = false;
					this.hint();
				}
			}
		}
	}

	#set(id: string, entry: MissionEntry): void {
		this.store.set((state) => ({ entries: new Map(state.entries).set(id, entry) }));
	}

	async load(id: string, details = false): Promise<void> {
		const signal = this.#access?.signal;
		const current = this.entry(id);
		if (!signal || current?.busy || current?.loading || (!details && current)) return;
		const request = { mission: current?.mission, loading: true };
		this.#set(id, request);
		try {
			const mission = await this.#client.getMission(id, signal);
			if (signal.aborted || this.entry(id) !== request) return;
			if (mission.id !== id || mission.profileId !== this.#companyId) throw new Error();
			this.#set(id, { mission });
			this.#watchShipping();
		} catch {
			if (!signal.aborted && this.entry(id) === request)
				this.#set(id, { mission: current?.mission, error: t("Mission unavailable in this company.") });
		}
	}

	async #change(
		id: string,
		operation: (mission: SwarmMission, signal: AbortSignal) => Promise<SwarmMission>,
		reloadAfterFailure = false,
	): Promise<void> {
		const signal = this.#access?.signal;
		const current = this.entry(id);
		if (!signal || !this.store.get().writable || current?.busy || !current?.mission) return;
		const mission = current.mission;
		if (mission.profileId !== this.#companyId || ["shipping", "completed", "cancelled"].includes(mission.status))
			return;
		this.#revision++;
		this.#set(id, { mission, busy: true });
		try {
			const updated = await operation(mission, signal);
			if (signal.aborted) return;
			if (updated.id !== id || updated.profileId !== this.#companyId)
				throw new Error(t("Mission unavailable in this company."));
			this.#set(id, { mission: updated });
		} catch (error) {
			if (signal.aborted) return;
			const refreshed = reloadAfterFailure
				? await this.#client.getMission(id, signal).catch(() => undefined)
				: undefined;
			if (signal.aborted) return;
			const latest = refreshed?.id === id && refreshed.profileId === this.#companyId ? refreshed : mission;
			const settled = latest.status === "shipping" || latest.status === "completed";
			this.#set(id, {
				mission: latest,
				error: settled ? undefined : error instanceof Error ? error.message : t("Mission action failed."),
			});
		} finally {
			if (!signal.aborted) {
				this.#revision++;
				this.#watchShipping();
			}
		}
	}

	async ship(id: string, reviewToken: string | null): Promise<void> {
		const entry = this.entry(id);
		if (
			!entry?.mission ||
			entry.busy ||
			!reviewToken ||
			reviewToken !== entry.mission.reviewToken ||
			!canShipMission(entry.mission)
		)
			return;
		await this.#change(id, (_, signal) => this.#client.shipMission(id, reviewToken, signal), true);
	}

	cardActions(id: string): MissionBriefCardActions {
		const entry = this.entry(id);
		return {
			busy: entry?.busy,
			loading: entry?.loading,
			error: entry?.error,
			onLoadDetails: () => this.load(id, true),
			...(this.store.get().writable
				? {
						draft: this.#drafts.get(id),
						onDraft: (value: string) => {
							if (value) this.#drafts.set(id, value);
							else this.#drafts.delete(id);
						},
						onShip: () => this.ship(id, entry?.mission?.reviewToken ?? null),
						onCancel: () => this.#change(id, (_, signal) => this.#client.cancelMission(id, signal)),
						onPostNote: (_: string, body: string) =>
							this.#change(id, async (mission, signal) => {
								const receipt = await this.#client.postMissionNote(id, "review", body, signal);
								if (receipt.missionId !== id) throw new Error(t("Mission action failed."));
								if (!signal.aborted) this.#drafts.delete(id);
								return {
									...mission,
									boardNotes: [...mission.boardNotes, receipt.note].slice(-200),
									boardNoteCount: receipt.totalNotes,
								};
							}),
					}
				: {}),
		};
	}
}
