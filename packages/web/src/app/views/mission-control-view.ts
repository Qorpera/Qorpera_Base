import type { CloudMissionsClient } from "@qorpera/cloud-client";
import type { SwarmMission } from "@qorpera/contracts";
import { h, replace } from "../../ui/dom.ts";
import { canShipMission, renderMissionBriefCard } from "../../ui/mission-brief-card.ts";
import { t } from "../../ui/preferences.ts";

export type MissionControlFilter = "active" | "completed" | "all";

export interface MissionControlViewOptions {
	readonly companyId: string;
	readonly client: Pick<CloudMissionsClient, "listMissions" | "shipMission" | "cancelMission" | "postMissionNote">;
	readonly onOpenSurface?: (surfaceSlug: string, sessionId?: string) => void;
	readonly signal?: AbortSignal;
}

export class MissionControlView {
	readonly el: HTMLElement;
	readonly #companyId: string;
	readonly #client: MissionControlViewOptions["client"];
	readonly #onOpenSurface: MissionControlViewOptions["onOpenSurface"];
	readonly #summaryEl = h("div", { class: "mission-control-summary" });
	readonly #filtersEl = h("div", { class: "mission-control-filters", role: "group" });
	readonly #errorEl = h("p", { class: "mission-control-error", hidden: true });
	readonly #listEl = h("div", { class: "mission-control-list" });
	readonly #busyMissions = new Set<string>();
	#missions: SwarmMission[] = [];
	#filter: MissionControlFilter = "active";
	#loading = false;
	#error: string | null = null;
	#disposed = false;

	constructor(options: MissionControlViewOptions) {
		this.#companyId = options.companyId;
		this.#client = options.client;
		this.#onOpenSurface = options.onOpenSurface;
		const refreshBtn = h(
			"button",
			{
				type: "button",
				class: "btn btn-sm",
				"data-act": "missions-refresh",
				onclick: () => void this.refresh(),
			},
			t("Refresh"),
		);
		this.el = h(
			"section",
			{ class: "mission-control-view", "aria-label": t("Mission Control") },
			h("header", { class: "mission-control-head" }, h("h2", null, t("Mission Control")), refreshBtn),
			this.#summaryEl,
			this.#filtersEl,
			this.#errorEl,
			this.#listEl,
		);
		this.render();
		if (options.signal) {
			if (options.signal.aborted) this.dispose();
			else options.signal.addEventListener("abort", () => this.dispose(), { once: true });
		}
	}

	get missions(): readonly SwarmMission[] {
		return this.#missions;
	}

	dispose(): void {
		this.#disposed = true;
	}

	setFilter(next: MissionControlFilter): void {
		if (this.#filter === next) return;
		this.#filter = next;
		this.render();
	}

	async refresh(): Promise<void> {
		if (this.#disposed) return;
		this.#loading = true;
		this.#error = null;
		this.render();
		try {
			const loaded = await this.#client.listMissions(this.#companyId, 30);
			if (this.#disposed) return;
			this.#missions = loaded;
		} catch (error) {
			if (this.#disposed) return;
			this.#error = error instanceof Error ? error.message : t("Could not load missions.");
		} finally {
			this.#loading = false;
			if (!this.#disposed) this.render();
		}
	}

	async #withMissionAction(missionId: string, action: () => Promise<SwarmMission | undefined>): Promise<void> {
		if (this.#disposed || this.#busyMissions.has(missionId)) return;
		this.#busyMissions.add(missionId);
		this.#error = null;
		this.render();
		try {
			const updated = await action();
			if (this.#disposed) return;
			if (updated) {
				this.#missions = this.#missions.map((m) => (m.id === updated.id ? updated : m));
			} else {
				await this.refresh();
			}
		} catch (error) {
			if (this.#disposed) return;
			this.#error = error instanceof Error ? error.message : t("Mission action failed.");
		} finally {
			this.#busyMissions.delete(missionId);
			if (!this.#disposed) this.render();
		}
	}

	#visibleMissions(): SwarmMission[] {
		if (this.#filter === "active") {
			return this.#missions.filter(
				(m) =>
					m.status === "planning" ||
					m.status === "active" ||
					m.status === "verifying" ||
					m.status === "ready" ||
					m.status === "shipping",
			);
		}
		if (this.#filter === "completed") {
			return this.#missions.filter(
				(m) => m.status === "completed" || m.status === "cancelled" || m.status === "failed",
			);
		}
		return [...this.#missions];
	}

	render(): void {
		const activeCount = this.#missions.filter(
			(m) => m.status === "planning" || m.status === "active" || m.status === "verifying",
		).length;
		const readyCount = this.#missions.filter((m) => canShipMission(m)).length;
		const runningTasks = this.#missions.reduce(
			(acc, m) => acc + m.tasks.filter((task) => task.status === "running" || task.status === "queued").length,
			0,
		);
		const blockedTasks = this.#missions.reduce(
			(acc, m) => acc + m.tasks.filter((task) => task.status === "blocked" || task.status === "failed").length,
			0,
		);

		const kpi = (label: string, value: number, tone?: string) =>
			h(
				"div",
				{ class: `mission-kpi${tone ? ` is-${tone}` : ""}` },
				h("span", { class: "mission-kpi-label" }, label),
				h("strong", { class: "mission-kpi-value" }, String(value)),
			);

		replace(
			this.#summaryEl,
			kpi(t("Active missions"), activeCount),
			kpi(t("Ready to ship"), readyCount, readyCount > 0 ? "ready" : undefined),
			kpi(t("Running tasks"), runningTasks, runningTasks > 0 ? "live" : undefined),
			kpi(t("Needs attention"), blockedTasks, blockedTasks > 0 ? "warn" : undefined),
		);

		const filters: readonly { id: MissionControlFilter; label: string }[] = [
			{ id: "active", label: t("Active & ready") },
			{ id: "completed", label: t("Completed") },
			{ id: "all", label: t("All") },
		];
		replace(
			this.#filtersEl,
			...filters.map((spec) =>
				h(
					"button",
					{
						type: "button",
						class: `mission-filter${this.#filter === spec.id ? " is-active" : ""}`,
						"data-filter": spec.id,
						"aria-pressed": String(this.#filter === spec.id),
						onclick: () => this.setFilter(spec.id),
					},
					spec.label,
				),
			),
		);

		this.#errorEl.hidden = !this.#error;
		this.#errorEl.textContent = this.#error ?? "";

		const visible = this.#visibleMissions();
		if (visible.length === 0) {
			replace(
				this.#listEl,
				h(
					"p",
					{ class: "muted small mission-empty" },
					this.#loading ? t("Loading missions…") : t("No missions in this view."),
				),
			);
			return;
		}
		replace(
			this.#listEl,
			...visible.map((mission) =>
				renderMissionBriefCard(mission, {
					busy: this.#busyMissions.has(mission.id),
					onOpenSurface: this.#onOpenSurface,
					onShip: (missionId) => this.#withMissionAction(missionId, () => this.#client.shipMission(missionId)),
					onCancel: (missionId) => this.#withMissionAction(missionId, () => this.#client.cancelMission(missionId)),
					onPostNote: (missionId, body) =>
						this.#withMissionAction(missionId, async () => {
							await this.#client.postMissionNote(missionId, "review", body);
							return undefined;
						}),
				}),
			),
		);
	}
}
