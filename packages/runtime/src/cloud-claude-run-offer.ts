import type { JsonValue } from "@qorpera/contracts";
import { type CloudNativeTool, CloudToolArgumentRefusal } from "./cloud-native-tool-boundary.ts";
import { type CloudToolKind, cloudToolsOnDemand } from "./cloud-native-tools-on-demand.ts";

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
		" (or a worker). Every session runs on a full-capability coding machine with read access across the company; a worker has the tools you have.",
	],
	[
		"every dispatched agent runs on the same full-capability coding machine under the hood with read access across the company's files and Interfaces.",
		"every dispatched agent has read access across the company's files and Interfaces.",
	],
	["running on a full-capability company machine with read access", "with read access"],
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
	["to workers or a routine so members", "to workers so members"],
	["note it as a todo or routine", "note it as a todo"],
	["(a worker, a routine, or a todo)", "(a worker or a todo)"],
	["(a worker, routine, or todo)", "(a worker or a todo)"],
	["machines, routines, todos, workers)", "machines, todos, workers)"],
	["schedule or change recurring work", "list or remove your routines"],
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
	return tools.map((tool) => (tool.name === "manage_routine" ? claudeRunRoutineTool(tool) : claudeRunTool(tool)));
}

export function claudeRunToolsOnDemand(
	tools: readonly CloudNativeTool[],
	kind: CloudToolKind,
): ReturnType<typeof cloudToolsOnDemand> {
	const offered = cloudToolsOnDemand(claudeRunTools(tools), kind);
	return { ...offered, tools: offered.tools.map(claudeRunTool) };
}

export function claudeRunInstructions(has: (tool: string) => boolean): string[] {
	if (has("verify_surface_session")) return [];
	const lines = [
		"\n# This conversation is on Claude",
		"A member's Claude login pays for this run and for what follows from it: the workers, coworkers, coding sessions and Interface sessions you start here run on Claude too.",
		...(has("steer_surface_session") && has("ask_member")
			? [
					"- When an Interface session on Claude needs an answer from the member, ask on a card (ask_member), never only in your message: an answer in plain text may run on another model, which cannot steer the session.",
				]
			: []),
		...(has("manage_surface_automation")
			? [
					"- A company-wide Scheduled Agent cannot be saved from a conversation on Claude yet: give each one the Interface it works on (targetSurfaceSlug).",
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
	];
	return [lines.join("\n")];
}
