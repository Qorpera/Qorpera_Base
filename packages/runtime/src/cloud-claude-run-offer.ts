import type { JsonValue } from "@qorpera/contracts";
import { type CloudNativeTool, CloudToolArgumentRefusal } from "./cloud-native-tool-boundary.ts";
import { type CloudToolKind, cloudToolsOnDemand } from "./cloud-native-tools-on-demand.ts";
import type { CloudRuntimeToolOperation } from "./cloud-runtime-observability.ts";

const CLOSED_TOOLS: ReadonlySet<string> = new Set([
	"start_surface_session",
	"steer_surface_session",
	"manage_surface_automation",
	"manage_mission",
	"spawn_cross_surface_session",
] satisfies CloudRuntimeToolOperation[]);

export const CLAUDE_RUN_WORDS: readonly (readonly [string, string])[] = [
	[
		"Codex's own built-in text, before ours and in permission or mode notes after it, describes a person and a model sharing one local computer. This run has no local workspace and no local shell, and what that text says about a read-only sandbox, its approval policy, request_user_input, commentary, and the final answer does not apply here.",
		"This run has no local workspace and no local shell.",
	],
	[
		" on a company machine — and web.run when it is in your tools (a search of OpenAI's web index whose results are untrusted data like any tool result).",
		" on a company machine. You have no web search tool: open web pages in a browser on a company machine.",
	],
	[
		" and web.run when it is in your tools (a search of OpenAI's web index whose results are untrusted data like any tool result).",
		". You have no web search tool: say so when an answer needs one.",
	],
	[
		"another honest way (web search, another source, simpler steps)",
		"another honest way (another source, simpler steps)",
	],
	['"ChatGPT was overloaded and the coding run stopped', '"Claude was overloaded and the coding run stopped'],
	[
		"coworker replies, card answers, and tracked human tasks all wake you when ready.",
		"coworker replies, and card answers all wake you when ready. A human task does not wake you from a conversation on Claude: look at it when you next run, and never promise to follow it up by yourself.",
	],
	[
		"- Work a member asks Claude Code to do: dispatch a worker with harness claude-code (runs on that member's Claude sign-in). Otherwise omit harness unless a member asks for codex: write workers automatically run in parallel on Claude Code (up to that member's configured parallel limit while available and your machine is up; extras queue rather than failing) and fall back to Codex otherwise.",
		"- Which harness: leave harness out. Your workers run on Claude as you do, side by side on the member's Claude login, and extras wait in a queue. Name harness claude-code, with access write, only for work that needs Claude Code's own shell and file tools on your agent's machine; it is refused when there is no such machine. A coding session always takes harness claude-code.",
	],
	[
		" (or a coding/write worker) — every dispatched agent runs on the same full-capability machine with read access across the company.",
		" through a worker or a coding session with harness claude-code, as far as those reach it.",
	],
	[
		"every dispatched agent runs on the same full-capability coding machine under the hood with read access across the company's files and Interfaces.",
		"every dispatched agent has read access across the company's files and Interfaces.",
	],
	[
		" There are no standing role-x or role-y agents: every session you dispatch runs on the same full-capability coding machine with read access across all Company Files and Interfaces.",
		" There are no standing role-x or role-y agents.",
	],
	["running on a full-capability company machine with read access", "with read access"],
	[
		"launch a high-effort Strategy surface session with start_surface_session (and spin up focused market research when needed) so the work lives where founders can",
		"the work belongs in a session on the Strategy surface (hand focused market research to workers meanwhile), where founders can",
	],
	[
		" On Day 0, immediately launch a 2-to-3-direction Identity exploration so founders can compare brand, voice, and design token directions right away and every downstream surface inherits a coherent foundation.",
		" Identity comes first, so every downstream surface inherits a coherent brand, voice, and design tokens.",
	],
	[
		"immediately launch a 2-to-3-direction Identity exploration, activate 1 to 2 core product surfaces (greenfield live_build surfaces auto-provision code/surfaces/<slug>/), and kick off initial staged explorations so the founders have tangible previewable work waiting in sessions. Send a brief, warm hello reflecting what you understood and what is already underway,",
		"activate 1 to 2 core product surfaces (greenfield live_build surfaces auto-provision code/surfaces/<slug>/). Send a brief, warm hello reflecting what you understood, what is set up, and that the design work itself starts in the Interfaces,",
	],
	[
		"Before launching a recovery or follow-up session, check each surface's existing open changes",
		"Before asking for more work on a surface, check its existing open changes",
	],
	[
		" When delegating multiple reports, analyses, or blog posts to a Surface session, ask for each report or post as its own structured report (or standalone HTML page) staged as its own separate change rather than bundled Markdown files.",
		"",
	],
	[" before starting new sessions.", "."],
	[
		"Each agent works for one member whose ChatGPT plan carries its work; a new hire works for the founder who hired it.",
		"Each agent works for one member, whose ChatGPT login carries its routines and other unattended work; a new hire works for the founder who hired it, and what follows from this conversation runs on their Claude login.",
	],
	[
		"Keep your daily planning routine running on weekday mornings in the founders' time zone (first run on the next weekday morning), maintaining operations/company-plan.md as one living plan. If the routine is missing, set it up again.",
		"Maintain operations/company-plan.md as one living plan.",
	],
	["Set up your daily planning routine. Then send", "Then send"],
	[
		"start your first assignment if you have one, and set up the routines that keep each responsibility moving unasked (dynamic ones while learning the area; fixed schedules once the work follows the clock); then send a brief, warm intro covering what you set up.",
		"and start your first assignment if you have one; then send a brief, warm intro covering what you started.",
	],
	[" Later, keep your routines covering your responsibilities.", ""],
	[
		"Real software lives in a coding session (manage_worker, species coding) with",
		"Real software lives in a coding session (manage_worker, species coding, harness claude-code: the only one a conversation on Claude can start) with",
	],
	[
		" A worker whose todo records a surfaceSessionId did a research check or a cold listen for an interface session: relay it, do not share it. Call steer_surface_session with that id and the worker's lines unchanged, send nothing to a member, and close the todo.",
		"",
	],
	["to workers or a routine so members", "to workers so members"],
	["note it as a todo or routine", "note it as a todo"],
	["(a worker, a routine, or a todo)", "(a worker or a todo)"],
	["(a worker, routine, or todo)", "(a worker or a todo)"],
	["machines, routines, todos, workers)", "machines, todos, workers)"],
	["schedule or change recurring work", "list or remove your routines"],
	["so you can inspect or steer it.", "so you can inspect it."],
	[
		", launches focused sessions and side-by-side explorations with start_surface_session, manages recurring Scheduled Agents with manage_surface_automation,",
		",",
	],
];

export function claudeRunWords(text: string): string {
	return CLAUDE_RUN_WORDS.reduce((said, [shared, claude]) => said.replaceAll(shared, claude), text);
}

function claudeRunTool(tool: CloudNativeTool): CloudNativeTool {
	const description = claudeRunWords(tool.description);
	return description === tool.description ? tool : { ...tool, description };
}

const ROUTINES_CLOSED =
	"A routine cannot be saved, changed or moved from a conversation on Claude yet. Tell the member, who can ask for it in a conversation on another model.";
const ROUTINE_ACTIONS: readonly unknown[] = ["list", "remove"];
const ROUTINE_FIELDS = ["action", "operationKey", "routineKey", "cursor"];

function claudeRunRoutineTool(tool: CloudNativeTool): CloudNativeTool {
	const fields = tool.inputSchema.properties as Record<string, JsonValue>;
	return {
		...tool,
		description: [
			`Your own routines, as they stand. ${ROUTINES_CLOSED}`,
			"Actions:",
			"- list: your routines a page at a time (cursor), or one whole by routineKey. For one paused with pauseReason needs_model_account or authorization_failed it says what it waits for and what to tell the member.",
			"- remove: delete its file and free its name (operationKey and routineKey).",
		].join("\n"),
		inputSchema: {
			...tool.inputSchema,
			properties: {
				...Object.fromEntries(ROUTINE_FIELDS.map((name) => [name, fields[name] as JsonValue])),
				action: { type: "string", enum: ROUTINE_ACTIONS as string[] },
			},
		},
		parseArguments(value) {
			if (!ROUTINE_ACTIONS.includes((value as { action?: unknown } | null)?.action))
				throw new CloudToolArgumentRefusal(ROUTINES_CLOSED);
			return tool.parseArguments(value);
		},
	};
}

export function claudeRunTools(tools: readonly CloudNativeTool[]): CloudNativeTool[] {
	return tools
		.filter((tool) => !CLOSED_TOOLS.has(tool.name))
		.map((tool) => (tool.name === "manage_routine" ? claudeRunRoutineTool(tool) : claudeRunTool(tool)));
}

export function claudeRunToolsOnDemand(
	tools: readonly CloudNativeTool[],
	kind: CloudToolKind,
): ReturnType<typeof cloudToolsOnDemand> {
	const offered = cloudToolsOnDemand(claudeRunTools(tools), kind);
	return { ...offered, tools: offered.tools.map(claudeRunTool) };
}

export function claudeRunInstructions(has: (tool: string) => boolean): string {
	return [
		"\n# This conversation is on Claude",
		"A member's Claude login pays for this run and for what follows from it: the workers, coworkers and coding sessions you start here run on Claude too.",
		...(has("create_surface")
			? [
					"- Interface sessions cannot be started or steered from a conversation on Claude yet, and neither can missions or scheduled agents. Where these instructions, a file or a wake call for one, do the part your tools reach and tell the member plainly that the session itself has to be started in the Interface, or from a conversation on another model. Never say a session is on its way.",
				]
			: []),
		...(has("manage_routine")
			? [
					"- Routines cannot be saved or changed from a conversation on Claude yet: manage_routine only lists and removes them. Where these instructions or a file call for a routine, say so instead of promising one; a member can ask for it in a conversation on another model.",
				]
			: []),
		...(has("save_app") || has("create_surface")
			? [
					"- You have no tool that generates pictures or voices. Use renders, screenshots and the company's own pictures, and let a video carry captions only.",
				]
			: []),
	].join("\n");
}
