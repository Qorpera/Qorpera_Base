import { type ApplySurfaceMigrationInput, surfaceClaude } from "@qorpera/cloud-client/surfaces";
import type { SurfaceAutomationSummary, SurfaceMigrationChecklist, SurfaceSummary } from "@qorpera/contracts";
import { modelName } from "../../cloud/session-model.ts";
import { claudeCosts } from "../../ui/claude-words.ts";
import { SurfaceDialog } from "../../ui/dialog.ts";
import { h, icon } from "../../ui/dom.ts";
import { phrase, t } from "../../ui/preferences.ts";
import {
	markSurfaceFigure,
	type SurfaceFigureId,
	surfaceFigure,
	surfaceFigureChoices,
	surfaceFigureIcon,
} from "../../ui/surface-figure.ts";
import { nextRunWords, SCHEDULE_PRESETS, scheduleStored, scheduleWords, utcNote } from "../schedule-words.ts";
import { automationClosedByClaude, automationOffForKey, automationOffOnKey, offKeyNote } from "../surface-claude.ts";
import { type SurfaceKind, surfaceKindFigure, surfaceKindSubtitle } from "../surface-kinds.ts";
import { type AutomationLogin, migrationPending, type SurfacesStore } from "../surfaces-store.ts";
import { effortName } from "./composer-models.ts";
import { createCodeSourceFields } from "./surface-repo-picker.ts";

type AgentAction = ApplySurfaceMigrationInput["agentDecisions"][number]["action"];

function agentActionLabel(action: AgentAction): string {
	switch (action) {
		case "fold_to_automation":
			return t("Fold into a scheduled agent");
		case "fold_to_surface_brief":
			return t("Fold into a Surface brief");
		case "archive_readonly":
			return t("Archive, read-only");
		case "keep":
			return t("Keep as an agent");
	}
}

const AGENT_ACTIONS: readonly AgentAction[] = [
	"fold_to_automation",
	"fold_to_surface_brief",
	"archive_readonly",
	"keep",
];

export function migrationInput(
	checklist: SurfaceMigrationChecklist,
	choices: { agents: ReadonlyMap<string, AgentAction>; boards: ReadonlySet<string>; surfaces: ReadonlySet<string> },
): ApplySurfaceMigrationInput {
	return {
		activateSurfaceSlugs: checklist.proposedSurfaces
			.filter((surface) => choices.surfaces.has(surface.slug))
			.map((surface) => surface.slug),
		agentDecisions: checklist.specialistAgents.map((agent) => ({
			agentId: agent.agentId,
			action: choices.agents.get(agent.agentId) ?? agent.recommendedAction,
			targetSurfaceSlug: agent.recommendedTargetSurfaceSlug,
		})),
		archiveBoardNames: checklist.legacyBoards
			.filter((board) => choices.boards.has(board.appName))
			.map((board) => board.appName),
	};
}

export function openMigrationSheet(store: SurfacesStore): void {
	const checklist = store.state.migration;
	if (!checklist || !migrationPending(checklist)) return;
	const agents = new Map<string, AgentAction>(
		checklist.specialistAgents.map((agent) => [agent.agentId, agent.recommendedAction]),
	);
	const boards = new Set(
		checklist.legacyBoards
			.filter((board) => board.recommendedAction === "archive_to_files")
			.map((board) => board.appName),
	);
	const surfaces = new Set(checklist.proposedSurfaces.map((surface) => surface.slug));
	const status = h("p", { class: "surface-sheet-status", role: "status" });
	const dialog = new SurfaceDialog(t("Move to Surfaces"), "surface-sheet", () => undefined);
	const apply = h("button", { type: "button", class: "btn btn-primary" }, t("Apply checklist"));
	apply.addEventListener("click", async () => {
		apply.disabled = true;
		status.textContent = t("Applying…");
		const done = await store.applyMigration(migrationInput(checklist, { agents, boards, surfaces }));
		if (done) dialog.close();
		else {
			apply.disabled = false;
			status.textContent = store.state.error ?? t("That didn't work. Try again.");
		}
	});
	const sections: HTMLElement[] = [
		h("h2", null, t("Move to Surfaces")),
		h(
			"p",
			{ class: "surface-sheet-lead" },
			t(
				"Specialist agents become quiet Automations or Surface briefs, and stray boards move to Files. Keep any agent you like.",
			),
		),
	];
	if (checklist.proposedSurfaces.length)
		sections.push(
			h("h3", null, t("Surfaces")),
			h(
				"ul",
				{ class: "surface-sheet-list" },
				checklist.proposedSurfaces.map((surface) => {
					const box = h("input", { type: "checkbox", checked: true });
					box.addEventListener("change", () => {
						if (box.checked) surfaces.add(surface.slug);
						else surfaces.delete(surface.slug);
					});
					return h(
						"li",
						null,
						h("label", null, box, h("strong", null, surface.title), h("small", null, surface.slug)),
					);
				}),
			),
		);
	if (checklist.specialistAgents.length)
		sections.push(
			h("h3", null, t("Specialist agents")),
			h(
				"ul",
				{ class: "surface-sheet-list" },
				checklist.specialistAgents.map((agent) => {
					const select = h(
						"select",
						{ class: "surface-sheet-select", "aria-label": t("What happens to {name}", { name: agent.name }) },
						AGENT_ACTIONS.map((action) =>
							h(
								"option",
								{ value: action, selected: action === agent.recommendedAction },
								agentActionLabel(action),
							),
						),
					);
					select.addEventListener("change", () => agents.set(agent.agentId, select.value as AgentAction));
					return h(
						"li",
						null,
						h("div", null, h("strong", null, agent.name), agent.role ? h("small", null, agent.role) : null),
						select,
					);
				}),
			),
		);
	if (checklist.legacyBoards.length)
		sections.push(
			h("h3", null, t("Boards")),
			h(
				"ul",
				{ class: "surface-sheet-list" },
				checklist.legacyBoards.map((board) => {
					const box = h("input", { type: "checkbox", checked: boards.has(board.appName) });
					box.addEventListener("change", () => {
						if (box.checked) boards.add(board.appName);
						else boards.delete(board.appName);
					});
					return h(
						"li",
						null,
						h("label", null, box, h("strong", null, board.title), h("small", null, t("Archive to Files"))),
					);
				}),
			),
		);
	if (store.isLocalInteractive)
		sections.push(
			h(
				"p",
				{ class: "surface-local-note" },
				t("Local preview — changes stay in this browser until Surfaces migrations are deployed."),
			),
		);
	sections.push(h("div", { class: "surface-sheet-actions" }, status, apply));
	dialog.content.append(...sections);
	dialog.open();
}

interface SurfacePreset {
	readonly id: string;
	readonly slug: string | null;
	readonly kind: SurfaceKind;
	readonly title: string;
	readonly line?: string;
	readonly archetype: "live_build" | "studio";
	readonly folderRoot?: string;
}

const SURFACE_PRESETS: readonly SurfacePreset[] = [
	{
		id: "custom",
		slug: null,
		kind: "custom",
		title: phrase("Custom Surface"),
		line: phrase("A custom planning room, pricing lab, tracker, or sketching space…"),
		archetype: "studio",
	},
	{
		id: "strategy",
		slug: "strategy",
		kind: "strategy",
		title: phrase("Strategy & Planning"),
		line: phrase("Grand plan, competing bets, unit economics & hypotheses"),
		archetype: "studio",
	},
	{
		id: "identity",
		slug: "identity",
		kind: "identity",
		title: phrase("Identity"),
		archetype: "studio",
		folderRoot: "identity",
	},
	{
		id: "website",
		slug: "website",
		kind: "website",
		title: phrase("Website"),
		archetype: "live_build",
	},
	{
		id: "web_app",
		slug: "app",
		kind: "web_app",
		title: phrase("Web App"),
		archetype: "live_build",
	},
	{
		id: "mobile_app",
		slug: "mobile",
		kind: "mobile_app",
		title: phrase("Mobile App"),
		archetype: "live_build",
	},
	{
		id: "desktop_app",
		slug: "desktop",
		kind: "desktop_app",
		title: phrase("Desktop App"),
		archetype: "live_build",
	},
	{
		id: "database",
		slug: "database",
		kind: "database",
		title: phrase("Database"),
		archetype: "studio",
	},
	{
		id: "analytics",
		slug: "analytics",
		kind: "dashboard",
		title: phrase("Analytics"),
		line: phrase("Sales, money and visitors as they happen"),
		archetype: "studio",
	},
	{
		id: "dashboard",
		slug: "dashboard",
		kind: "dashboard",
		title: phrase("Financial Dashboard"),
		archetype: "live_build",
	},
	{
		id: "product",
		slug: "product",
		kind: "product",
		title: phrase("Product Studio"),
		archetype: "studio",
	},
	{
		id: "report",
		slug: "reports",
		kind: "report",
		title: phrase("Report & Analysis"),
		archetype: "studio",
	},
];

const KIND_STEPS: Readonly<Record<string, number>> = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 };

function kindLine(preset: SurfacePreset): string {
	return preset.line ? t(preset.line) : surfaceKindSubtitle(preset.kind);
}

export function openSurfaceCodeSourceSheet(store: SurfacesStore, surface: SurfaceSummary): void {
	if (surface.sourceKind !== "code_repo") return;
	const abort = new AbortController();
	const dialog = new SurfaceDialog(t("Code source"), "surface-sheet surface-source-sheet", () => abort.abort());
	const fields = createCodeSourceFields(
		(signal) => store.listCodeRepositories(signal),
		{
			repositoryKey: surface.repositoryKey,
			repositorySubpath: surface.repositorySubpath ?? null,
			defaultBranch: surface.defaultBranch ?? "main",
		},
		abort.signal,
	);
	fields.loadRepositories();
	const status = h("p", { class: "surface-sheet-status", role: "status" });
	const submit = h("button", { type: "submit", class: "btn btn-primary" }, t("Save"));
	const form = h(
		"form",
		{ class: "surface-create-form" },
		h("h2", null, t("Code source")),
		h(
			"p",
			{ class: "surface-sheet-lead" },
			t("Connect this surface to an existing repository, subfolder, and upstream branch."),
		),
		fields.el,
		h("div", { class: "surface-sheet-actions" }, status, submit),
	);
	form.addEventListener("submit", async (event) => {
		event.preventDefault();
		const parsed = fields.read();
		if (!parsed.ok) {
			status.textContent = parsed.message;
			parsed.focusEl.focus();
			return;
		}
		submit.disabled = true;
		status.textContent = "";
		const saved = await store.bindSurfaceRepository(surface.id, {
			repositoryKey: parsed.repositoryKey,
			repositorySubpath: parsed.repositorySubpath,
			defaultBranch: parsed.defaultBranch,
		});
		if (saved) {
			dialog.close(false);
		} else {
			submit.disabled = false;
			status.textContent = store.state.error ?? t("That didn't work. Try again.");
		}
	});
	dialog.content.append(form);
	dialog.open();
}

export function openCreateSurfaceSheet(
	store: SurfacesStore,
	options?: { readonly canConnectExistingRepo?: boolean },
): void {
	const canConnectExistingRepo = options?.canConnectExistingRepo !== false;
	let selected: SurfacePreset = SURFACE_PRESETS[0]!;
	let figure: SurfaceFigureId = surfaceKindFigure(selected.kind);
	let figureChosen = false;
	let customName = false;
	let sourceMode: "fresh" | "existing" = "fresh";
	const abort = new AbortController();
	const dialog = new SurfaceDialog(t("New surface"), "surface-sheet surface-create-sheet", () => abort.abort());
	const nameInput = h("input", {
		type: "text",
		class: "surface-create-name",
		value: selected.kind === "custom" ? "" : t(selected.title),
		placeholder: t("Surface name"),
		"aria-label": t("Name"),
		autocomplete: "off",
	});
	nameInput.addEventListener("input", () => {
		customName = nameInput.value.trim().length > 0;
	});
	const line = h("p", { class: "surface-create-line" }, kindLine(selected));
	const promptInput = h("textarea", {
		class: "surface-create-prompt",
		rows: 3,
		"aria-label": t("First session (optional)"),
		placeholder: t("Optional: describe the first change to start right away…"),
	});
	const descriptionInput = h("textarea", {
		class: "surface-create-prompt",
		rows: 2,
		"aria-label": t("Brief"),
		placeholder: t("What is this surface for? An agent shapes it from this brief."),
	});
	const status = h("p", { class: "surface-sheet-status", role: "status" });
	const customPanel = h(
		"div",
		{ class: "surface-create-custom", hidden: selected.kind !== "custom" },
		descriptionInput,
	);
	const sourceFields = createCodeSourceFields((signal) => store.listCodeRepositories(signal), undefined, abort.signal);
	sourceFields.el.hidden = true;
	const freshBtn = h(
		"button",
		{ type: "button", class: "surface-create-source-tab is-on", "aria-pressed": "true", "data-source-mode": "fresh" },
		t("Start fresh"),
	);
	const existingBtn = h(
		"button",
		{
			type: "button",
			class: "surface-create-source-tab",
			"aria-pressed": "false",
			"data-source-mode": "existing",
		},
		t("Connect existing repository"),
	);
	const setSourceMode = (mode: "fresh" | "existing") => {
		sourceMode = mode;
		freshBtn.classList.toggle("is-on", mode === "fresh");
		freshBtn.setAttribute("aria-pressed", String(mode === "fresh"));
		existingBtn.classList.toggle("is-on", mode === "existing");
		existingBtn.setAttribute("aria-pressed", String(mode === "existing"));
		sourceFields.el.hidden = mode !== "existing";
		if (mode === "existing") sourceFields.loadRepositories();
	};
	freshBtn.addEventListener("click", () => setSourceMode("fresh"));
	existingBtn.addEventListener("click", () => setSourceMode("existing"));
	const sourcePanel = h(
		"div",
		{ class: "surface-create-source", hidden: !canConnectExistingRepo || selected.archetype !== "live_build" },
		h(
			"div",
			{ class: "surface-create-source-tabs", role: "group", "aria-label": t("Code source") },
			freshBtn,
			existingBtn,
		),
		sourceFields.el,
	);

	const heroTile = h("span", { class: "surface-tile is-stage", "aria-hidden": "true" }, surfaceFigure(figure));
	let heroFigure = figure;
	const showFigure = (shown: SurfaceFigureId) => {
		if (shown === heroFigure) return;
		heroFigure = shown;
		heroTile.replaceChildren(surfaceFigure(shown, "rest", "now"));
	};
	const avatar = h(
		"button",
		{
			type: "button",
			class: "surface-create-avatar",
			"aria-label": t("Change figure"),
			"aria-expanded": "false",
			title: t("Change figure"),
		},
		heroTile,
		h("span", { class: "surface-create-avatar-edit", "aria-hidden": "true" }, icon("edit")),
	);
	const figures = surfaceFigureChoices(
		figure,
		(id) => {
			figure = id;
			figureChosen = true;
			setPicker(false);
			avatar.focus({ preventScroll: true });
		},
		(id) => showFigure(id ?? figure),
	);
	const picker = h("div", { class: "surface-create-figures", hidden: true }, figures);
	const setPicker = (open: boolean) => {
		picker.hidden = !open;
		avatar.setAttribute("aria-expanded", String(open));
		if (!open) showFigure(figure);
		if (open) figures.querySelector<HTMLElement>('[aria-checked="true"]')?.focus({ preventScroll: true });
	};
	avatar.addEventListener("click", () => setPicker(picker.hidden));
	const stage = h("div", { class: "surface-create-stage" }, avatar, picker);
	stage.addEventListener("keydown", (event) => {
		if (event.key !== "Escape" || picker.hidden) return;
		event.preventDefault();
		event.stopPropagation();
		setPicker(false);
		avatar.focus({ preventScroll: true });
	});

	const choose = (preset: SurfacePreset) => {
		selected = preset;
		for (const row of rows) {
			const on = row.dataset.preset === preset.id;
			row.classList.toggle("is-selected", on);
			row.setAttribute("aria-pressed", String(on));
		}
		line.textContent = kindLine(preset);
		customPanel.hidden = preset.kind !== "custom";
		sourcePanel.hidden = !canConnectExistingRepo || preset.archetype !== "live_build";
		if (!canConnectExistingRepo || preset.archetype !== "live_build") setSourceMode("fresh");
		if (!figureChosen) {
			figure = surfaceKindFigure(preset.kind);
			markSurfaceFigure(figures, figure);
			showFigure(figure);
		}
		if (!customName) nameInput.value = preset.kind === "custom" ? "" : t(preset.title);
	};
	const rows = SURFACE_PRESETS.map((preset) => {
		const row = h(
			"button",
			{
				type: "button",
				class: `surface-create-kind${preset.id === selected.id ? " is-selected" : ""}`,
				"aria-pressed": String(preset.id === selected.id),
				"data-preset": preset.id,
			},
			h(
				"span",
				{ class: "surface-tile is-kind", "aria-hidden": "true" },
				surfaceFigure(surfaceKindFigure(preset.kind)),
			),
			h("span", { class: "surface-create-kind-name" }, t(preset.title)),
		);
		row.addEventListener("click", () => {
			choose(preset);
			if (preset.kind === "custom") nameInput.focus({ preventScroll: true });
		});
		return row;
	});
	const kinds = h("div", { class: "surface-create-kinds", role: "group", "aria-label": t("Surface type") }, rows);
	kinds.addEventListener("keydown", (event) => {
		const step = KIND_STEPS[event.key];
		if (!step) return;
		const at = rows.indexOf(document.activeElement as HTMLButtonElement);
		if (at < 0) return;
		event.preventDefault();
		const index = (at + step + rows.length) % rows.length;
		choose(SURFACE_PRESETS[index]!);
		rows[index]!.focus();
	});

	const submit = h("button", { type: "submit", class: "btn btn-primary" }, t("Create surface"));
	const form = h(
		"form",
		{ class: "surface-create-form" },
		h(
			"div",
			{ class: "surface-create-side" },
			h("h2", null, t("New surface")),
			h("p", { class: "surface-create-lead" }, t("What should your sessions build?")),
			kinds,
		),
		h(
			"div",
			{ class: "surface-create-main" },
			stage,
			h(
				"div",
				{ class: "surface-create-body" },
				nameInput,
				line,
				customPanel,
				sourcePanel,
				promptInput,
				store.isLocalInteractive
					? h(
							"p",
							{ class: "surface-local-note" },
							t("Local preview — changes stay in this browser until Surfaces migrations are deployed."),
						)
					: null,
			),
			h("div", { class: "surface-sheet-actions" }, status, submit),
		),
	);
	form.addEventListener("pointerdown", (event) => {
		if (picker.hidden || !(event.target instanceof Node)) return;
		if (picker.contains(event.target) || avatar.contains(event.target)) return;
		setPicker(false);
	});
	form.addEventListener("submit", async (event) => {
		event.preventDefault();
		const title = nameInput.value.trim();
		if (!title) {
			nameInput.focus();
			return;
		}
		let sourceBinding:
			| { readonly repositoryKey: string; readonly repositorySubpath: string | null; readonly defaultBranch: string }
			| undefined;
		if (selected.archetype === "live_build" && sourceMode === "existing") {
			const parsed = sourceFields.read();
			if (!parsed.ok) {
				status.textContent = parsed.message;
				parsed.focusEl.focus();
				return;
			}
			sourceBinding = {
				repositoryKey: parsed.repositoryKey,
				repositorySubpath: parsed.repositorySubpath,
				defaultBranch: parsed.defaultBranch,
			};
		}
		submit.disabled = true;
		status.textContent = "";
		const matchesPresetTitle = title.toLowerCase() === t(selected.title).trim().toLowerCase();
		const usePresetSlug = selected.kind === "identity" || (!customName && matchesPresetTitle);
		const created = await store.createSurface({
			title,
			...(usePresetSlug && selected.slug ? { slug: selected.slug } : {}),
			archetype: selected.archetype,
			icon: surfaceFigureIcon(figure),
			kind: selected.kind,
			folderRoot: selected.kind === "identity" ? selected.folderRoot : undefined,
			description: selected.kind === "custom" ? descriptionInput.value.trim() || undefined : undefined,
			initialPrompt: promptInput.value.trim() || undefined,
			...(sourceBinding
				? {
						repositoryKey: sourceBinding.repositoryKey,
						repositorySubpath: sourceBinding.repositorySubpath,
						defaultBranch: sourceBinding.defaultBranch,
					}
				: {}),
		});
		if (created) dialog.close(false);
		else {
			submit.disabled = false;
			status.textContent = store.state.error ?? t("That didn't work. Try again.");
		}
	});
	dialog.content.append(form);
	dialog.open();
	nameInput.focus({ preventScroll: true });
	nameInput.select();
}

const runOn = (login: AutomationLogin) =>
	login === "claude"
		? t("Run on my Claude login")
		: login === "claude_key"
			? t("Run on my Claude API key")
			: t("Run on my ChatGPT login");
const runsOn = (login: AutomationLogin) =>
	login === "claude"
		? t("Runs on your Claude login.")
		: login === "claude_key"
			? t("Runs on your Claude API key.")
			: t("Runs on your ChatGPT login.");

export function openScheduleAgentSheet(
	store: SurfacesStore,
	opened?: SurfaceAutomationSummary,
	options?: { readonly onDelete?: () => void },
): void {
	const existing = opened && (store.state.automations.find((item) => item.id === opened.id) ?? opened);
	const editing = Boolean(existing);
	const titleText = editing ? t("Scheduled agent") : t("New scheduled agent");
	const dialog = new SurfaceDialog(titleText, "surface-sheet surface-schedule-sheet", () => undefined);
	const nameInput = h("input", {
		type: "text",
		class: "surface-create-input",
		value: existing?.title ?? "",
		placeholder: t("e.g. Weekly cashflow check"),
		autocomplete: "off",
	});
	const initialPrompt = existing
		? (store.state.scheduledAgentPrompts[existing.id] ?? existing.lastOutcomeSummary ?? existing.scheduleSummary)
		: "";
	const promptInput = h(
		"textarea",
		{
			class: "surface-create-prompt",
			rows: 3,
			placeholder: t("What should this agent do each time it runs?"),
		},
		initialPrompt,
	);
	const scheduleInput = h("input", {
		type: "text",
		class: "surface-create-input",
		value: scheduleWords(existing?.scheduleSummary ?? SCHEDULE_PRESETS[0]!),
		placeholder: t("Every day · 09:00"),
		autocomplete: "off",
	});
	const presets = h(
		"div",
		{ class: "surface-schedule-presets", role: "group", "aria-label": t("Schedule") },
		SCHEDULE_PRESETS.map((preset) => {
			const label = t(preset);
			return h(
				"button",
				{
					type: "button",
					class: "surface-schedule-pill",
					onclick: () => {
						if (scheduleInput.disabled) return;
						scheduleInput.value = label;
						showSchedule();
					},
				},
				label,
			);
		}),
	);
	const nextRun = h("span", { class: "surface-schedule-next" }, existing?.enabled && nextRunWords(existing.nextRunAt));
	const clockNote = h("span", { class: "surface-schedule-next" }, utcNote(scheduleInput.value));
	const showSchedule = () => {
		nextRun.hidden = scheduleStored(scheduleInput.value) !== existing?.scheduleSummary;
		clockNote.textContent = utcNote(scheduleInput.value);
	};
	scheduleInput.addEventListener("input", showSchedule);
	const surfaces = store.state.surfaces.filter((surface) => surface.status === "active");
	const targetSelect = h(
		"select",
		{ class: "surface-sheet-select surface-schedule-select", "aria-label": t("Target surface") },
		h("option", { value: "", selected: !existing?.targetSurfaceSlug }, t("Co-Founder decisions")),
		...surfaces.map((surface) =>
			h("option", { value: surface.slug, selected: existing?.targetSurfaceSlug === surface.slug }, surface.title),
		),
	);
	const closed = existing && automationClosedByClaude(existing);
	const status = h("p", { class: "surface-sheet-status", role: "status" }, closed);
	const submit = h(
		"button",
		{ type: "submit", class: "btn btn-primary", disabled: closed !== undefined },
		editing ? t("Save") : t("Create scheduled agent"),
	);
	const login = h("div", { class: "surface-schedule-login", hidden: true });
	const keyNote = h("p", { class: "surface-schedule-key", role: "status", hidden: true });
	let codesOnKey = false;
	const showKeyNote = () => {
		const off = existing !== undefined && automationOffForKey(existing, store.userId);
		const why = `${t("Switched off. It runs on your API key if you turn it on")}. ${claudeCosts()}`;
		if (existing && automationOffOnKey(existing, store.userId))
			keyNote.textContent = offKeyNote(existing) === undefined ? "" : why;
		else if (!codesOnKey || !targetSelect.value) keyNote.textContent = "";
		else if (off) keyNote.textContent = why;
		else keyNote.textContent = existing ? "" : `${t("Runs on your Claude API key.")} ${claudeCosts()}`;
		keyNote.hidden = !keyNote.textContent;
	};
	targetSelect.addEventListener("change", showKeyNote);
	void store.codesOnKeyNow().then((value) => {
		codesOnKey = value === true;
		showKeyNote();
	});
	const runs = h("div", { class: "surface-schedule-runs", hidden: true });
	const showRuns = () => {
		const now = store.state.automations.find((item) => item.id === existing?.id) ?? existing;
		const claude = now && surfaceClaude(now);
		runs.hidden = !claude?.own || claude.chosen === undefined || targetSelect.value !== "";
		if (runs.hidden || !existing || !claude) return;
		const { chosen } = claude;
		const follow = h("button", { type: "button", class: "btn btn-small" }, t("Follow my settings"));
		follow.addEventListener("click", async () => {
			if (follow.disabled) return;
			follow.disabled = true;
			status.textContent = "";
			if (await store.setAutomationLogin(existing.id, claude.kind === "api_key" ? "claude_key" : "claude")) {
				showRuns();
				return;
			}
			follow.disabled = false;
			status.textContent = store.state.error ?? t("That didn't work. Try again.");
		});
		const line = !chosen
			? t("Follows your Default models")
			: chosen.effort
				? t("{model}, {effort}, chosen in a chat", {
						model: modelName(chosen.model),
						effort: effortName(chosen.effort),
					})
				: t("{model}, chosen in a chat", { model: modelName(chosen.model) });
		runs.replaceChildren(h("p", { role: "status" }, line), ...(chosen && claude.state !== "ended" ? [follow] : []));
	};
	targetSelect.addEventListener("change", showRuns);
	showRuns();
	let canMove = false;
	const showLogin = () => {
		login.hidden = !canMove || targetSelect.value !== "";
	};
	targetSelect.addEventListener("change", showLogin);
	if (existing)
		void store.otherAutomationLogins(existing).then((others) => {
			if (!others.length || !dialog.content.isConnected) return;
			const buttons = others.map((other) => {
				const move = h("button", { type: "button", class: "btn btn-small" }, runOn(other));
				move.addEventListener("click", async () => {
					if (move.disabled) return;
					for (const item of buttons) item.disabled = true;
					status.textContent = "";
					if (await store.setAutomationLogin(existing.id, other)) {
						login.replaceChildren(h("p", { role: "status" }, runsOn(other)));
						showRuns();
						return;
					}
					for (const item of buttons) item.disabled = false;
					status.textContent = store.state.error ?? t("That didn't work. Try again.");
				});
				return move;
			});
			login.replaceChildren(...buttons, ...(others.includes("claude_key") ? [h("p", null, claudeCosts())] : []));
			canMove = true;
			showLogin();
		});
	if (closed) for (const field of [nameInput, promptInput, scheduleInput, targetSelect]) field.disabled = true;
	const remove =
		editing && existing && (options?.onDelete || (store.isLocalInteractive && existing.id.startsWith("local-")))
			? (() => {
					const button = h("button", { type: "button", class: "btn" }, t("Delete"));
					button.addEventListener("click", async () => {
						if (button.disabled) return;
						if (options?.onDelete) {
							dialog.close(false);
							options.onDelete();
							return;
						}
						button.disabled = true;
						submit.disabled = true;
						const deleted = await store.deleteScheduledAgent(existing.id);
						if (deleted) {
							dialog.close(false);
						} else {
							button.disabled = false;
							submit.disabled = false;
							status.textContent = store.state.error ?? t("That didn't work. Try again.");
						}
					});
					return button;
				})()
			: null;
	const form = h(
		"form",
		{ class: "surface-create-form" },
		h("h2", null, titleText),
		h(
			"p",
			{ class: "surface-sheet-lead" },
			t("A scheduled agent runs its prompt on a clock and surfaces its work where it belongs."),
		),
		h("label", { class: "surface-create-field" }, h("span", null, t("Name")), nameInput),
		h("label", { class: "surface-create-field" }, h("span", null, t("Prompt")), promptInput),
		h(
			"label",
			{ class: "surface-create-field" },
			h("span", null, t("Schedule")),
			scheduleInput,
			nextRun,
			clockNote,
			presets,
		),
		h("label", { class: "surface-create-field" }, h("span", null, t("Where results go")), targetSelect),
		login,
		runs,
		keyNote,
		store.isLocalInteractive
			? h(
					"p",
					{ class: "surface-local-note" },
					t("Local preview — changes stay in this browser until Surfaces migrations are deployed."),
				)
			: null,
		h("div", { class: "surface-sheet-actions" }, remove, status, submit),
	);
	form.addEventListener("submit", async (event) => {
		event.preventDefault();
		const title = nameInput.value.trim();
		const prompt = promptInput.value.trim();
		if (!title) {
			nameInput.focus();
			return;
		}
		if (!prompt) {
			promptInput.focus();
			return;
		}
		submit.disabled = true;
		const payload = {
			title,
			prompt,
			scheduleSummary: scheduleStored(scheduleInput.value) || SCHEDULE_PRESETS[0]!,
			targetSurfaceSlug: targetSelect.value || null,
		};
		const done =
			editing && existing
				? await store.updateScheduledAgent(existing.id, payload)
				: await store.createScheduledAgent(payload);
		if (done) dialog.close(false);
		else {
			submit.disabled = false;
			status.textContent = store.state.error ?? t("That didn't work. Try again.");
		}
	});
	dialog.content.append(form);
	dialog.open();
	nameInput.focus({ preventScroll: true });
}
