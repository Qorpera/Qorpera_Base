import type { SwarmMission } from "@qorpera/contracts";
import { h, replace } from "../../ui/dom.ts";
import { canShipMission, renderMissionBriefCard, replaceMissionCards } from "../../ui/mission-brief-card.ts";
import { t } from "../../ui/preferences.ts";
import type { MissionsStore } from "../missions-store.ts";

export type MissionControlFilter = "active" | "completed" | "all";

export interface MissionControlViewOptions {
	readonly missions: MissionsStore;
	readonly onOpenSurface?: (surfaceSlug: string, sessionId?: string) => void;
	readonly signal?: AbortSignal;
}

export class MissionControlView {
	readonly el: HTMLElement;
	readonly #missions: MissionsStore;
	readonly #stop: () => void;
	readonly #onOpenSurface: MissionControlViewOptions["onOpenSurface"];
	readonly #summaryEl = h("div", { class: "mission-control-summary" });
	readonly #filtersEl = h("div", { class: "mission-control-filters", role: "group" });
	readonly #errorEl = h("p", { class: "mission-control-error", role: "alert", hidden: true });
	readonly #listEl = h("div", { class: "mission-control-list" });
	#filter: MissionControlFilter = "active";
	#disposed = false;

	constructor(options: MissionControlViewOptions) {
		this.#missions = options.missions;
		this.#stop = this.#missions.store.subscribe(() => this.render());
		this.#onOpenSurface = options.onOpenSurface;
		const refreshBtn = h(
			"button",
			{
				type: "button",
				class: "btn btn-small",
				"data-act": "missions-refresh",
				onclick: () => void this.#missions.refresh(),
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
		if (!this.#missions.store.get().loading) this.#missions.hint();
		if (options.signal) {
			if (options.signal.aborted) this.dispose();
			else options.signal.addEventListener("abort", () => this.dispose(), { once: true });
		}
	}

	get missions(): readonly SwarmMission[] {
		return this.#missions.missions;
	}

	dispose(): void {
		this.#disposed = true;
		this.#stop();
	}

	setFilter(next: MissionControlFilter): void {
		if (this.#filter === next) return;
		this.#filter = next;
		this.render();
	}

	#visibleMissions(): readonly SwarmMission[] {
		if (this.#filter === "active") return this.missions.filter((m) => !["completed", "cancelled"].includes(m.status));
		if (this.#filter === "completed") return this.missions.filter((m) => m.status === "completed");
		return this.missions;
	}

	render(): void {
		if (this.#disposed) return;
		const state = this.#missions.store.get();
		const open = this.missions.filter((m) => !["completed", "cancelled"].includes(m.status));
		const activeCount = open.filter((m) => ["planning", "active", "verifying", "shipping"].includes(m.status)).length;
		const readyCount = open.filter(canShipMission).length;
		const runningTasks = open.reduce(
			(acc, m) => acc + m.tasks.filter((task) => ["running", "queued"].includes(task.status)).length,
			0,
		);
		const blockedTasks = open.filter(
			(m) =>
				m.shipError ||
				(m.status === "ready" && !canShipMission(m)) ||
				m.status === "failed" ||
				m.tasks.some((task) => task.status === "failed" || (task.status === "blocked" && m.status !== "verifying")),
		).length;
		this.#listEl.setAttribute("aria-busy", String(state.loading));
		const refresh = this.el.querySelector<HTMLButtonElement>('[data-act="missions-refresh"]');
		if (refresh) refresh.disabled = state.loading;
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

		this.#errorEl.hidden = !state.error;
		this.#errorEl.textContent = state.error ?? "";

		const visible = this.#visibleMissions();
		if (visible.length === 0) {
			replace(
				this.#listEl,
				h(
					"p",
					{ class: "muted small mission-empty" },
					state.loading ? t("Loading missions…") : t("No missions in this view."),
				),
			);
			return;
		}
		replaceMissionCards(
			this.#listEl,
			...visible.map((mission) =>
				renderMissionBriefCard(mission, {
					...this.#missions.cardActions(mission.id),
					onOpenSurface: this.#onOpenSurface,
				}),
			),
		);
	}
}
