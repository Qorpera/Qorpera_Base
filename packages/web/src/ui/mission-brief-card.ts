import { isUuid, type SwarmMission, type SwarmTask } from "@qorpera/contracts";
import { h } from "./dom.ts";
import { t } from "./preferences.ts";

export interface MissionBriefCardActions {
	readonly onShip?: (missionId: string) => void | Promise<void>;
	readonly onCancel?: (missionId: string) => void | Promise<void>;
	readonly onPostNote?: (missionId: string, body: string) => void | Promise<void>;
	readonly onOpenSurface?: (surfaceSlug: string, sessionId?: string) => void;
	readonly busy?: boolean;
}

const MISSION_REF_PATTERN = /\[mission:([^\]]+)\]/gi;

export function extractMissionIds(text: string): string[] {
	const ids = new Set<string>();
	for (const match of text.matchAll(MISSION_REF_PATTERN)) {
		const candidate = match[1]?.trim();
		if (candidate && isUuid(candidate)) ids.add(candidate.toLowerCase());
	}
	return [...ids];
}

function missionStatusLabel(status: SwarmMission["status"]): string {
	switch (status) {
		case "planning":
			return t("Planning");
		case "active":
			return t("Active");
		case "verifying":
			return t("Verifying");
		case "ready":
			return t("Ready to ship");
		case "shipping":
			return t("Shipping");
		case "completed":
			return t("Shipped");
		case "cancelled":
			return t("Cancelled");
		case "failed":
			return t("Failed");
	}
}

function taskStatusLabel(status: SwarmTask["status"]): string {
	switch (status) {
		case "pending":
			return t("Waiting");
		case "queued":
			return t("Queued");
		case "running":
			return t("Running");
		case "ready":
			return t("Ready");
		case "blocked":
			return t("Needs reply");
		case "completed":
			return t("Shipped");
		case "failed":
			return t("Failed");
		case "cancelled":
			return t("Cancelled");
	}
}

function checksBadgeFor(task: SwarmTask): HTMLElement | null {
	const checks = task.checksSummary;
	if (!checks) return null;
	if (checks.status === "passed") {
		return h("span", { class: "mission-check-badge is-passed" }, t("Checks passed"));
	}
	if (checks.status === "failed") {
		return h("span", { class: "mission-check-badge is-failed" }, t("Checks failed"));
	}
	if (checks.status === "running") {
		return h("span", { class: "mission-check-badge is-running" }, t("Checking"));
	}
	return null;
}

export function canShipMission(mission: SwarmMission): boolean {
	if (mission.status === "completed" || mission.status === "cancelled" || mission.status === "shipping") {
		return false;
	}
	const activeTasks = mission.tasks.filter((task) => task.status !== "cancelled");
	if (activeTasks.length === 0) return false;
	return activeTasks.every((task) => task.status === "ready" || task.status === "completed");
}

export function renderMissionBriefCard(mission: SwarmMission, actions: MissionBriefCardActions = {}): HTMLElement {
	const activeTasks = mission.tasks.filter((task) => task.status !== "cancelled");
	const readyCount = activeTasks.filter((task) => task.status === "ready" || task.status === "completed").length;
	const shippable = canShipMission(mission);
	const cancellable =
		mission.status === "planning" ||
		mission.status === "active" ||
		mission.status === "verifying" ||
		mission.status === "ready";
	const busy = actions.busy === true;

	const header = h(
		"header",
		{ class: "mission-brief-head" },
		h(
			"div",
			{ class: "mission-brief-title-row" },
			h("strong", { class: "mission-brief-title" }, mission.title),
			h("span", { class: `mission-status-pill is-${mission.status}` }, missionStatusLabel(mission.status)),
		),
		h(
			"div",
			{ class: "mission-brief-meta" },
			h(
				"span",
				{ class: "mission-brief-progress" },
				t("{ready} of {total} tasks ready", { ready: String(readyCount), total: String(activeTasks.length) }),
			),
			h("span", { class: "mission-brief-contracts" }, mission.contractsPath),
		),
	);

	const taskList = h(
		"div",
		{ class: "mission-task-tree" },
		...mission.tasks.map((task) => {
			const surfaceBtn = h(
				"button",
				{
					type: "button",
					class: "mission-task-surface",
					"data-act": "mission-open-surface",
					"data-surface-slug": task.surfaceSlug,
					onclick: () => actions.onOpenSurface?.(task.surfaceSlug, task.surfaceSessionId ?? undefined),
				},
				task.surfaceTitle,
			);
			const deps =
				task.dependsOn.length > 0
					? h("span", { class: "mission-task-deps" }, t("After: {deps}", { deps: task.dependsOn.join(", ") }))
					: null;
			const claims =
				task.claimedPaths.length > 0
					? h("span", { class: "mission-task-paths" }, task.claimedPaths.slice(0, 3).join(", "))
					: null;
			const changes =
				task.openChangeCount > 0
					? h(
							"span",
							{ class: "mission-task-changes" },
							t("{count} staged", { count: String(task.openChangeCount) }),
						)
					: null;
			return h(
				"div",
				{ class: `mission-task-row is-${task.status}`, "data-task-key": task.taskKey },
				h(
					"div",
					{ class: "mission-task-main" },
					h("span", { class: "mission-task-key" }, task.taskKey),
					h("span", { class: "mission-task-title" }, task.title),
					surfaceBtn,
					h("span", { class: `mission-task-status is-${task.status}` }, taskStatusLabel(task.status)),
					checksBadgeFor(task),
					changes,
				),
				deps || claims || task.outputSummary
					? h(
							"div",
							{ class: "mission-task-sub" },
							deps,
							claims,
							task.outputSummary ? h("span", { class: "mission-task-summary" }, task.outputSummary) : null,
						)
					: null,
			);
		}),
	);

	const recentNotes = mission.boardNotes.slice(-4);
	const notesSection =
		recentNotes.length > 0 || actions.onPostNote
			? (() => {
					const form = actions.onPostNote
						? (() => {
								const input = h("input", {
									type: "text",
									class: "mission-note-input",
									placeholder: t("Add teammate review note…"),
									"aria-label": t("Add teammate review note…"),
									disabled: busy,
								}) as HTMLInputElement;
								const submit = h(
									"button",
									{ type: "submit", class: "btn btn-sm", "data-act": "mission-post-note", disabled: busy },
									t("Post note"),
								);
								const formEl = h("form", { class: "mission-note-form" }, input, submit);
								formEl.addEventListener("submit", (event) => {
									event.preventDefault();
									const text = input.value.trim();
									if (!text) return;
									input.value = "";
									void actions.onPostNote?.(mission.id, text);
								});
								return formEl;
							})()
						: null;
					return h(
						"div",
						{ class: "mission-board-notes" },
						...recentNotes.map((note) =>
							h(
								"div",
								{ class: `mission-board-note is-${note.authorKind}` },
								h("strong", { class: "mission-note-author" }, note.authorLabel),
								h("span", { class: "mission-note-topic" }, note.topic),
								h("span", { class: "mission-note-body" }, note.body),
							),
						),
						form,
					);
				})()
			: null;

	const shipSummaryEl =
		mission.shipSummary && mission.shipSummary.orderedTasks.length > 0
			? h(
					"div",
					{ class: "mission-ship-summary" },
					t("Shipped in order: {order}", {
						order: mission.shipSummary.orderedTasks.map((entry) => entry.taskKey).join(" -> "),
					}),
				)
			: null;

	const footer =
		shippable || cancellable
			? h(
					"footer",
					{ class: "mission-brief-actions" },
					shippable && actions.onShip
						? h(
								"button",
								{
									type: "button",
									class: "btn btn-primary btn-sm",
									"data-act": "mission-ship",
									"data-mission-id": mission.id,
									disabled: busy,
									onclick: () => void actions.onShip?.(mission.id),
								},
								t("Approve & Ship Mission"),
							)
						: null,
					cancellable && actions.onCancel
						? h(
								"button",
								{
									type: "button",
									class: "btn btn-sm",
									"data-act": "mission-cancel",
									"data-mission-id": mission.id,
									disabled: busy,
									onclick: () => void actions.onCancel?.(mission.id),
								},
								t("Stop All"),
							)
						: null,
				)
			: null;

	return h(
		"article",
		{ class: `mission-brief-card is-${mission.status}`, "data-mission-id": mission.id },
		header,
		h("p", { class: "mission-brief-goal" }, mission.goal),
		taskList,
		notesSection,
		shipSummaryEl,
		footer,
	);
}
