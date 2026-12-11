import { type JsonValue, UUID_ANY_CASE_PATTERN as UUID } from "@qorpera/contracts";
import { type CloudNativeTool, CloudToolArgumentRefusal } from "./cloud-native-tool-boundary.ts";
import type { CloudRuntimeToolOperation } from "./cloud-runtime-observability.ts";
import {
	type CloudSubagentManager,
	type CloudSubagentRole,
	type CloudSubagentTaskSpec,
	MAX_SPAWN_BATCH,
	MAX_SUBAGENT_DEPTH,
	MAX_SUBAGENT_TIMEOUT_MS,
	MIN_SUBAGENT_TIMEOUT_MS,
	SUBAGENT_ROLES,
} from "./cloud-subagent-runner.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseSafeRelativePaths(value: unknown, field: string, maxItems: number): string[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || value.length > maxItems) {
		throw new CloudToolArgumentRefusal(`${field} must be an array of at most ${maxItems} relative paths`);
	}
	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of value) {
		if (typeof item !== "string") {
			throw new CloudToolArgumentRefusal(`${field} entries must be non-empty relative paths`);
		}
		const trimmed = item.trim().replace(/^\/+|\/+$/g, "");
		if (
			!trimmed ||
			Buffer.byteLength(trimmed) > 300 ||
			trimmed.includes("\\") ||
			trimmed.includes("\0") ||
			trimmed.split("/").some((part) => !part || part === "." || part === "..")
		) {
			throw new CloudToolArgumentRefusal(`${field} entries must be safe relative paths`);
		}
		if (!seen.has(trimmed)) {
			seen.add(trimmed);
			out.push(trimmed);
		}
	}
	return out;
}

function parseTaskSpec(raw: unknown, allowEditor: boolean): CloudSubagentTaskSpec {
	if (!isRecord(raw)) throw new CloudToolArgumentRefusal("Each subagent task must be an object");
	const allowedKeys = ["title", "prompt", "role", "claimedPaths", "contextFiles", "worktreePath", "timeoutMs"];
	if (Object.keys(raw).some((key) => !allowedKeys.includes(key))) {
		throw new CloudToolArgumentRefusal(`Subagent task takes only: ${allowedKeys.join(", ")}`);
	}
	const title = typeof raw.title === "string" ? raw.title.trim() : "";
	if (!title || title.length > 120 || /[\r\n\0]/.test(title)) {
		throw new CloudToolArgumentRefusal("title must be 1 to 120 single-line characters");
	}
	const prompt = typeof raw.prompt === "string" ? raw.prompt.trim() : "";
	if (!prompt || prompt.length > 8000 || prompt.includes("\0")) {
		throw new CloudToolArgumentRefusal("prompt must be 1 to 8000 characters");
	}
	const roleRaw = raw.role === undefined ? "scout" : raw.role;
	if (typeof roleRaw !== "string" || !(SUBAGENT_ROLES as readonly string[]).includes(roleRaw)) {
		throw new CloudToolArgumentRefusal(`role must be one of: ${SUBAGENT_ROLES.join(", ")}`);
	}
	const role = roleRaw as CloudSubagentRole;
	if (role === "editor" && !allowEditor) {
		throw new CloudToolArgumentRefusal("role 'editor' is not enabled in this read-only subagent scope");
	}
	const claimedPaths = parseSafeRelativePaths(raw.claimedPaths, "claimedPaths", 32);
	const contextFiles = parseSafeRelativePaths(raw.contextFiles, "contextFiles", 16);
	let worktreePath: string | undefined;
	if (raw.worktreePath !== undefined) {
		if (
			typeof raw.worktreePath !== "string" ||
			!raw.worktreePath.trim() ||
			raw.worktreePath.length > 400 ||
			raw.worktreePath.includes("\0") ||
			raw.worktreePath.includes("..")
		) {
			throw new CloudToolArgumentRefusal("worktreePath must be a clean path");
		}
		worktreePath = raw.worktreePath.trim();
	}
	let timeoutMs: number | undefined;
	if (raw.timeoutMs !== undefined) {
		if (
			typeof raw.timeoutMs !== "number" ||
			!Number.isSafeInteger(raw.timeoutMs) ||
			raw.timeoutMs < MIN_SUBAGENT_TIMEOUT_MS ||
			raw.timeoutMs > MAX_SUBAGENT_TIMEOUT_MS
		) {
			throw new CloudToolArgumentRefusal(
				`timeoutMs must be an integer between ${MIN_SUBAGENT_TIMEOUT_MS} and ${MAX_SUBAGENT_TIMEOUT_MS}`,
			);
		}
		timeoutMs = raw.timeoutMs;
	}
	return {
		title,
		prompt,
		role,
		...(claimedPaths && claimedPaths.length > 0 ? { claimedPaths } : {}),
		...(contextFiles && contextFiles.length > 0 ? { contextFiles } : {}),
		...(worktreePath ? { worktreePath } : {}),
		...(timeoutMs !== undefined ? { timeoutMs } : {}),
	};
}

const SUBAGENT_TASK_SCHEMA: { [key: string]: JsonValue } = {
	type: "object",
	additionalProperties: false,
	required: ["title", "prompt"],
	properties: {
		title: { type: "string", minLength: 1, maxLength: 120 },
		prompt: { type: "string", minLength: 1, maxLength: 8000 },
		role: { type: "string", enum: [...SUBAGENT_ROLES] },
		claimedPaths: { type: "array", items: { type: "string", minLength: 1, maxLength: 300 }, maxItems: 32 },
		contextFiles: { type: "array", items: { type: "string", minLength: 1, maxLength: 300 }, maxItems: 16 },
		worktreePath: { type: "string", minLength: 1, maxLength: 400 },
		timeoutMs: { type: "integer", minimum: MIN_SUBAGENT_TIMEOUT_MS, maximum: MAX_SUBAGENT_TIMEOUT_MS },
	},
};

export function createCloudSubagentTools(
	manager: CloudSubagentManager,
	options: { readonly depth?: number; readonly allowEditor?: boolean } = {},
): CloudNativeTool[] {
	const depth = options.depth ?? 0;
	if (depth >= MAX_SUBAGENT_DEPTH) return [];
	const allowEditor = options.allowEditor !== false && depth + 1 < MAX_SUBAGENT_DEPTH;

	const spawnTool: CloudNativeTool = {
		name: "subagent_spawn" satisfies CloudRuntimeToolOperation,
		source: "runtime",
		parallelIsolated: true,
		description:
			"Spawn 1 to 6 parallel ephemeral subagents sharing this run's authority (zero extra worker slots, depth <= 2). Use role 'scout' for parallel codebase/company exploration, 'verifier' for independent audit/QA, 'analyst' for parallel synthesis, or 'editor' with disjoint claimedPaths/worktreePath. Set wait:true (default) to fan out and return all results in one call, or wait:false to continue working and collect later with subagent_wait.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			properties: {
				tasks: { type: "array", minItems: 1, maxItems: MAX_SPAWN_BATCH, items: SUBAGENT_TASK_SCHEMA },
				title: { type: "string", minLength: 1, maxLength: 120 },
				prompt: { type: "string", minLength: 1, maxLength: 8000 },
				role: { type: "string", enum: [...SUBAGENT_ROLES] },
				claimedPaths: { type: "array", items: { type: "string", minLength: 1, maxLength: 300 }, maxItems: 32 },
				contextFiles: { type: "array", items: { type: "string", minLength: 1, maxLength: 300 }, maxItems: 16 },
				worktreePath: { type: "string", minLength: 1, maxLength: 400 },
				timeoutMs: { type: "integer", minimum: MIN_SUBAGENT_TIMEOUT_MS, maximum: MAX_SUBAGENT_TIMEOUT_MS },
				wait: { type: "boolean" },
			},
		},
		parseArguments(value) {
			if (!isRecord(value)) throw new CloudToolArgumentRefusal("subagent_spawn arguments must be an object");
			const wait = value.wait === undefined ? true : value.wait;
			if (typeof wait !== "boolean") throw new CloudToolArgumentRefusal("wait must be a boolean");
			let timeoutMs: number | undefined;
			if (value.timeoutMs !== undefined) {
				if (
					typeof value.timeoutMs !== "number" ||
					!Number.isSafeInteger(value.timeoutMs) ||
					value.timeoutMs < MIN_SUBAGENT_TIMEOUT_MS ||
					value.timeoutMs > MAX_SUBAGENT_TIMEOUT_MS
				) {
					throw new CloudToolArgumentRefusal(
						`timeoutMs must be an integer between ${MIN_SUBAGENT_TIMEOUT_MS} and ${MAX_SUBAGENT_TIMEOUT_MS}`,
					);
				}
				timeoutMs = value.timeoutMs;
			}
			if (value.tasks !== undefined) {
				const allowedTop = ["tasks", "wait", "timeoutMs"];
				if (Object.keys(value).some((key) => !allowedTop.includes(key))) {
					throw new CloudToolArgumentRefusal("When passing tasks, only tasks, wait, and timeoutMs are allowed");
				}
				if (!Array.isArray(value.tasks) || value.tasks.length < 1 || value.tasks.length > MAX_SPAWN_BATCH) {
					throw new CloudToolArgumentRefusal(`tasks must be an array of 1 to ${MAX_SPAWN_BATCH} items`);
				}
				const tasks = value.tasks.map((entry) => parseTaskSpec(entry, allowEditor));
				return {
					tasks: tasks as unknown as JsonValue,
					wait,
					...(timeoutMs !== undefined ? { timeoutMs } : {}),
				};
			}
			const { wait: _w, ...single } = value;
			const task = parseTaskSpec(single, allowEditor);
			return {
				tasks: [task] as unknown as JsonValue,
				wait,
				...(timeoutMs !== undefined ? { timeoutMs } : {}),
			};
		},
		async execute(value, context) {
			const parsed = spawnTool.parseArguments(value) as unknown as {
				tasks: CloudSubagentTaskSpec[];
				wait: boolean;
				timeoutMs?: number;
			};
			const subagents = await manager.spawn(parsed.tasks, {
				depth,
				wait: parsed.wait,
				...(parsed.timeoutMs !== undefined ? { waitTimeoutMs: parsed.timeoutMs } : {}),
				signal: context.signal,
			});
			return {
				kind: "json",
				value: {
					schema: "qorpera.subagent-spawn/v1",
					waited: parsed.wait,
					subagents: subagents as unknown as JsonValue,
				},
			};
		},
	};

	const waitTool: CloudNativeTool = {
		name: "subagent_wait" satisfies CloudRuntimeToolOperation,
		source: "runtime",
		parallelIsolated: true,
		description:
			"Wait for previously spawned async subagents to finish and return their structured summaries, findings, and changedPaths.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			properties: {
				subagentIds: {
					type: "array",
					minItems: 1,
					maxItems: 16,
					items: { type: "string", pattern: UUID.source },
				},
				timeoutMs: { type: "integer", minimum: MIN_SUBAGENT_TIMEOUT_MS, maximum: MAX_SUBAGENT_TIMEOUT_MS },
			},
		},
		parseArguments(value) {
			if (!isRecord(value)) throw new CloudToolArgumentRefusal("subagent_wait arguments must be an object");
			const allowed = ["subagentIds", "timeoutMs"];
			if (Object.keys(value).some((key) => !allowed.includes(key))) {
				throw new CloudToolArgumentRefusal("subagent_wait accepts only subagentIds and timeoutMs");
			}
			let subagentIds: string[] | undefined;
			if (value.subagentIds !== undefined) {
				if (
					!Array.isArray(value.subagentIds) ||
					value.subagentIds.length < 1 ||
					value.subagentIds.length > 16 ||
					value.subagentIds.some((id) => typeof id !== "string" || !UUID.test(id))
				) {
					throw new CloudToolArgumentRefusal("subagentIds must be 1 to 16 UUIDs");
				}
				subagentIds = [...new Set(value.subagentIds as string[])];
			}
			let timeoutMs: number | undefined;
			if (value.timeoutMs !== undefined) {
				if (
					typeof value.timeoutMs !== "number" ||
					!Number.isSafeInteger(value.timeoutMs) ||
					value.timeoutMs < MIN_SUBAGENT_TIMEOUT_MS ||
					value.timeoutMs > MAX_SUBAGENT_TIMEOUT_MS
				) {
					throw new CloudToolArgumentRefusal(
						`timeoutMs must be an integer between ${MIN_SUBAGENT_TIMEOUT_MS} and ${MAX_SUBAGENT_TIMEOUT_MS}`,
					);
				}
				timeoutMs = value.timeoutMs;
			}
			return {
				...(subagentIds ? { subagentIds } : {}),
				...(timeoutMs !== undefined ? { timeoutMs } : {}),
			};
		},
		async execute(value, context) {
			const parsed = waitTool.parseArguments(value) as { subagentIds?: string[]; timeoutMs?: number };
			const subagents = await manager.wait(parsed.subagentIds, parsed.timeoutMs, context.signal);
			return {
				kind: "json",
				value: {
					schema: "qorpera.subagent-wait/v1",
					subagents: subagents as unknown as JsonValue,
				},
			};
		},
	};

	const statusTool: CloudNativeTool = {
		name: "subagent_status" satisfies CloudRuntimeToolOperation,
		source: "runtime",
		parallelRead: true,
		description:
			"List the live status and results of all subagents spawned in this run (or one specific subagentId).",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			properties: {
				subagentId: { type: "string", pattern: UUID.source },
			},
		},
		parseArguments(value): Record<string, JsonValue> {
			if (!isRecord(value)) throw new CloudToolArgumentRefusal("subagent_status arguments must be an object");
			if (Object.keys(value).some((key) => key !== "subagentId")) {
				throw new CloudToolArgumentRefusal("subagent_status accepts only subagentId");
			}
			if (value.subagentId !== undefined && (typeof value.subagentId !== "string" || !UUID.test(value.subagentId))) {
				throw new CloudToolArgumentRefusal("subagentId must be a UUID");
			}
			return value.subagentId !== undefined ? { subagentId: value.subagentId } : {};
		},
		async execute(value) {
			const parsed = statusTool.parseArguments(value) as { subagentId?: string };
			const subagents = manager.status(parsed.subagentId);
			return {
				kind: "json",
				value: {
					schema: "qorpera.subagent-status/v1",
					subagents: subagents as unknown as JsonValue,
				},
			};
		},
	};

	const cancelTool: CloudNativeTool = {
		name: "subagent_cancel" satisfies CloudRuntimeToolOperation,
		source: "runtime",
		description: "Cancel a running ephemeral subagent cleanly without aborting the parent turn.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["subagentId"],
			properties: {
				subagentId: { type: "string", pattern: UUID.source },
			},
		},
		parseArguments(value) {
			if (!isRecord(value)) throw new CloudToolArgumentRefusal("subagent_cancel arguments must be an object");
			if (Object.keys(value).some((key) => key !== "subagentId")) {
				throw new CloudToolArgumentRefusal("subagent_cancel accepts only subagentId");
			}
			if (typeof value.subagentId !== "string" || !UUID.test(value.subagentId)) {
				throw new CloudToolArgumentRefusal("subagentId must be a UUID");
			}
			return { subagentId: value.subagentId };
		},
		async execute(value) {
			const parsed = cancelTool.parseArguments(value) as { subagentId: string };
			const subagent = manager.cancel(parsed.subagentId);
			return {
				kind: "json",
				value: {
					schema: "qorpera.subagent-cancel/v1",
					subagent: subagent as unknown as JsonValue,
				},
			};
		},
	};

	return [spawnTool, waitTool, statusTool, cancelTool];
}
