import { isUuid, type SwarmMission, type SwarmTask } from "@qorpera/contracts";
import { h, replace } from "./dom.ts";
import { t } from "./preferences.ts";

export interface MissionBriefCardActions {
	readonly onShip?: (missionId: string) => void | Promise<void>;
	readonly onCancel?: (missionId: string) => void | Promise<void>;
	readonly onPostNote?: (missionId: string, body: string) => void | Promise<void>;
	readonly onOpenSurface?: (surfaceSlug: string, sessionId?: string) => void;
	readonly busy?: boolean;
	readonly loading?: boolean;
	readonly error?: string;
	readonly draft?: string;
	readonly onDraft?: (value: string) => void;
	readonly onLoadDetails?: () => void | Promise<void>;
}

const MISSION_REF_PATTERN = /\[mission:([^\]]+)\]/gi;

export function extractMissionIds(text: string): string[] {
	const ids = new Set<string>();
	for (const match of text.matchAll(MISSION_REF_PATTERN)) {
		const candidate = match[1]?.trim();
		if (candidate && isUuid(candidate)) ids.add(candidate.toLowerCase());
		if (ids.size >= 4) break;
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
	return (
		mission.status === "ready" &&
		!!mission.reviewToken &&
		mission.tasks.length > 0 &&
		mission.tasks.every(
			(task) =>
				(task.status === "ready" || task.status === "completed") &&
				!!task.surfaceSessionId &&
				(task.sessionState === "ready" || task.sessionState === "completed") &&
				!task.question &&
				task.checksSummary?.status !== "failed" &&
				task.checksSummary?.status !== "running",
		)
	);
}

export function missionPublishNotice(mission: SwarmMission): string | null {
	const titles = new Set(
		mission.tasks.filter((task) => task.autoPublish && task.openChangeCount > 0).map((task) => task.surfaceTitle),
	);
	return titles.size
		? t("Approval also publishes changes on {surfaces}.", { surfaces: [...titles].join(", ") })
		: null;
}

export function replaceMissionCards(parent: HTMLElement, ...cards: HTMLElement[]): void {
	const active = parent.ownerDocument.activeElement;
	const input =
		active instanceof HTMLInputElement && active.classList.contains("mission-note-input") && parent.contains(active)
			? active
			: null;
	const id = input?.closest<HTMLElement>(".mission-brief-card")?.dataset.missionId;
	const range = input ? ([input.selectionStart, input.selectionEnd] as const) : null;
	replace(parent, ...cards);
	if (!range || !id || !isUuid(id)) return;
	const replacement = parent.querySelector<HTMLInputElement>(`[data-mission-id="${id}"] .mission-note-input`);
	if (!replacement || replacement.disabled) return;
	replacement.focus({ preventScroll: true });
	replacement.setSelectionRange(...range);
}

export function renderMissionBriefCard(mission: SwarmMission, actions: MissionBriefCardActions = {}): HTMLElement {
	const readyCount = mission.tasks.filter((task) => task.status === "ready" || task.status === "completed").length;
	const shippable = canShipMission(mission);
	const publishNotice = shippable ? missionPublishNotice(mission) : null;
	const cancellable = !["completed", "shipping", "cancelled"].includes(mission.status);
	const busy = actions.busy === true;

	const header = h(
		"header",
		{ class: "mission-brief-head" },
		h(
			"div",
			{ class: "mission-brief-title-row" },
			h("strong", { class: "mission-brief-title" }, mission.title),
			h(
				"span",
				{ class: `mission-status-pill is-${mission.status}` },
				mission.status === "ready" && !shippable ? t("Needs attention") : missionStatusLabel(mission.status),
			),
		),
		h(
			"div",
			{ class: "mission-brief-meta" },
			h(
				"span",
				{ class: "mission-brief-progress" },
				t("{ready} of {total} tasks ready", { ready: String(readyCount), total: String(mission.tasks.length) }),
			),
			mission.tasks.length > 0
				? h("progress", {
						class: "mission-progress",
						value: String(readyCount),
						max: String(mission.tasks.length),
						"aria-label": t("{ready} of {total} tasks ready", {
							ready: String(readyCount),
							total: String(mission.tasks.length),
						}),
					})
				: null,
			h("code", { class: "mission-brief-contracts" }, mission.contractsPath),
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
					disabled: !actions.onOpenSurface,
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
					h(
						"span",
						{ class: "mission-task-key", title: task.taskKey },
						task.taskKey === `session-${task.surfaceSessionId}` ? t("Handoff") : task.taskKey,
					),
					h("span", { class: "mission-task-title" }, task.title),
					surfaceBtn,
					h("span", { class: `mission-task-status is-${task.status}` }, taskStatusLabel(task.status)),
					checksBadgeFor(task),
					changes,
				),
				task.question ? h("p", { class: "mission-task-question" }, task.question.text) : null,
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

	const recentNotes = mission.summaryOnly ? mission.boardNotes.slice(-4) : mission.boardNotes;
	const noteCount = mission.boardNoteCount ?? recentNotes.length;
	const notesSection = h("div", { class: "mission-board-notes" });
	if (recentNotes.length || (cancellable && actions.onPostNote)) {
		notesSection.append(
			h(
				"div",
				{ class: "mission-board-head" },
				h("strong", null, t("Mission notes")),
				actions.onLoadDetails && mission.summaryOnly && noteCount > recentNotes.length
					? h(
							"button",
							{
								type: "button",
								class: "mission-more",
								"data-act": "mission-more-notes",
								disabled: actions.loading,
								onclick: actions.onLoadDetails,
							},
							t("See all {count} notes", { count: String(noteCount) }),
						)
					: null,
			),
		);
		const notes = h(
			"div",
			{ class: "mission-notes-list" },
			...recentNotes.map((note) =>
				h(
					"div",
					{ class: `mission-board-note is-${note.authorKind}` },
					h("strong", { class: "mission-note-author" }, note.authorLabel),
					h("span", { class: "mission-note-topic" }, note.topic),
					h("span", { class: "mission-note-body" }, note.body),
				),
			),
		);
		if (recentNotes.length) notesSection.append(notes);
	}
	if (cancellable && actions.onPostNote) {
		const input = h("input", {
			type: "text",
			class: "mission-note-input",
			maxlength: "4000",
			value: actions.draft ?? "",
			placeholder: t("Add teammate review note…"),
			"aria-label": t("Add teammate review note…"),
			disabled: busy,
		});
		input.addEventListener("input", () => actions.onDraft?.(input.value));
		const submit = h(
			"button",
			{ type: "submit", class: "btn btn-small", "data-act": "mission-post-note", disabled: busy },
			t("Post note"),
		);
		const form = h("form", { class: "mission-note-form" }, input, submit);
		form.addEventListener("submit", (event) => {
			event.preventDefault();
			const body = input.value.trim();
			if (!body || busy) return;
			actions.onDraft?.(input.value);
			void actions.onPostNote?.(mission.id, body);
		});
		notesSection.append(form);
	}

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
		(shippable && actions.onShip) || (cancellable && actions.onCancel)
			? h(
					"footer",
					{ class: "mission-brief-actions" },
					shippable && actions.onShip
						? h(
								"button",
								{
									type: "button",
									class: "btn btn-primary btn-small",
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
									class: "btn btn-small",
									"data-act": "mission-cancel",
									"data-mission-id": mission.id,
									disabled: busy,
									onclick: (event: Event) => {
										const button = event.currentTarget as HTMLButtonElement;
										if (button.dataset.armed) {
											void actions.onCancel?.(mission.id);
											return;
										}
										button.dataset.armed = "true";
										button.textContent = t("Confirm stop");
										button.addEventListener(
											"blur",
											() => {
												delete button.dataset.armed;
												button.textContent = t("Stop All");
											},
											{ once: true },
										);
									},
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
		mission.shipError ? h("p", { class: "mission-action-error", role: "alert" }, mission.shipError) : null,
		mission.status === "shipping"
			? h(
					"p",
					{ class: "mission-shipping", role: "status" },
					t("Waiting for each merge to land in dependency order."),
				)
			: null,
		mission.status === "ready" && !shippable && !mission.shipError
			? h("p", { class: "mission-action-error", role: "status" }, t("Review outstanding tracks before shipping."))
			: null,
		mission.tasks.length ? taskList : null,
		notesSection.childElementCount ? notesSection : null,
		actions.error ? h("p", { class: "mission-action-error", role: "alert" }, actions.error) : null,
		shipSummaryEl,
		publishNotice ? h("p", { class: "mission-shipping" }, publishNotice) : null,
		footer,
	);
}
