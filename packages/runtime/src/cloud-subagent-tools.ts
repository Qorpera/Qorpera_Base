import { type JsonValue, UUID_ANY_CASE_PATTERN as UUID } from "@qorpera/contracts";
import { cloudCommandFits } from "./cloud-command-page-fit.ts";
import { type CloudNativeTool, CloudToolArgumentRefusal } from "./cloud-native-tool-boundary.ts";
import type { CloudRuntimeToolOperation } from "./cloud-runtime-observability.ts";
import {
	type CloudSubagentRole,
	type CloudSubagentScope,
	type CloudSubagentSnapshot,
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
		const trimmed = item.trim().replace(/\/+$/g, "").normalize("NFC");
		if (
			!trimmed ||
			Buffer.byteLength(trimmed) > 300 ||
			trimmed.includes("\\") ||
			trimmed.includes("\0") ||
			/[\r\n*?[\]{}:]/.test(trimmed) ||
			trimmed.split("/").some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")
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
			!/^\/tmp\/qc-[a-f0-9]{12}\/subworktrees\/[a-z0-9][a-z0-9_-]{0,31}$/.test(raw.worktreePath)
		) {
			throw new CloudToolArgumentRefusal("worktreePath must come from coding_subworktree_create");
		}
		worktreePath = raw.worktreePath;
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

function reportsForParent(subagents: readonly CloudSubagentSnapshot[], page = 1): JsonValue[] {
	if (cloudCommandFits({ subagents, reserve: " ".repeat(512) })) {
		if (page !== 1) throw new CloudToolArgumentRefusal("No such report page");
		return subagents.map((report) => ({
			...report,
			claimedPaths: [...report.claimedPaths],
			changedPaths: [...report.changedPaths],
			findings: [...report.findings],
		}));
	}
	if (subagents.length > 1) {
		for (const length of [512, 128, 48, 0]) {
			const summaries = subagents.map(({ subagentId, role, status, title, summary, durationMs }) => ({
				subagentId,
				role,
				status,
				title,
				summary: summary?.slice(0, length) ?? null,
				durationMs,
				more: "Call subagent_status with this subagentId for the full report.",
			}));
			if (cloudCommandFits({ subagents: summaries, reserve: " ".repeat(512) })) return summaries;
		}
		throw new CloudToolArgumentRefusal("Ask for a single subagentId");
	}
	const { summary, findings, changedPaths, claimedPaths, ...details } = subagents[0];
	const empty = () => ({
		...details,
		summary: "",
		findings: [] as string[],
		changedPaths: [] as string[],
		claimedPaths: [] as string[],
	});
	const pages = [empty()];
	const append = (key: "summary" | "findings" | "changedPaths" | "claimedPaths", item: string): void => {
		const current = pages[pages.length - 1];
		const next = key === "summary" ? current.summary + item : [...current[key], item];
		if (cloudCommandFits({ subagents: [{ ...current, [key]: next }], reserve: " ".repeat(512) })) {
			Object.assign(current, { [key]: next });
		} else {
			pages.push({ ...empty(), [key]: key === "summary" ? item : [item] });
		}
	};
	for (const part of summary?.match(/[\s\S]{1,2048}/gu) ?? []) append("summary", part);
	for (const item of findings) append("findings", item);
	for (const item of changedPaths) append("changedPaths", item);
	for (const item of claimedPaths) append("claimedPaths", item);
	if (page > pages.length) throw new CloudToolArgumentRefusal("No such report page");
	return [{ ...pages[page - 1], page, nextPage: page < pages.length ? page + 1 : null }];
}

export function createCloudSubagentTools(
	manager: CloudSubagentScope,
	options: { readonly depth?: number; readonly allowEditor?: boolean } = {},
): CloudNativeTool[] {
	const depth = Math.max(manager.depth, options.depth ?? 0);
	if (depth >= MAX_SUBAGENT_DEPTH) return [];
	const allowEditor = options.allowEditor !== false && depth + 1 < MAX_SUBAGENT_DEPTH;

	const taskFields = {
		title: { type: "string", minLength: 1, maxLength: 120 },
		prompt: { type: "string", minLength: 1, maxLength: 8000 },
		role: { type: "string", enum: SUBAGENT_ROLES.filter((role) => allowEditor || role !== "editor") },
		claimedPaths: { type: "array", items: { type: "string", minLength: 1, maxLength: 300 }, maxItems: 32 },
		contextFiles: { type: "array", items: { type: "string", minLength: 1, maxLength: 300 }, maxItems: 16 },
		worktreePath: { type: "string", minLength: 1, maxLength: 400 },
		timeoutMs: { type: "integer", minimum: MIN_SUBAGENT_TIMEOUT_MS, maximum: MAX_SUBAGENT_TIMEOUT_MS },
	};
	const spawnTool: CloudNativeTool = {
		name: "subagent_spawn" satisfies CloudRuntimeToolOperation,
		source: "runtime",
		parallelIsolated: true,
		description: [
			"Spawn up to six parallel subagents sharing this run's authority. Use a scout to explore, a verifier to audit, or an analyst to synthesize evidence.",
			"Use subagents when independent work can run in parallel or a second check would help. Coordinate them in the background and verify their findings before giving the member one answer.",
			...(allowEditor
				? ["Editors may write only in disjoint claimedPaths or a worktreePath from coding_subworktree_create."]
				: []),
			"Set wait:false to continue and collect results later with subagent_wait. Otherwise this call waits for reports.",
		].join(" "),
		inputSchema: {
			type: "object",
			additionalProperties: false,
			properties: {
				tasks: {
					type: "array",
					minItems: 1,
					maxItems: MAX_SPAWN_BATCH,
					items: {
						type: "object",
						additionalProperties: false,
						required: ["title", "prompt"],
						properties: taskFields,
					},
				},
				...taskFields,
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
				wait: parsed.wait,
				...(parsed.timeoutMs !== undefined ? { waitTimeoutMs: parsed.timeoutMs } : {}),
				signal: context.signal,
			});
			return {
				kind: "json",
				value: {
					schema: "qorpera.subagent-spawn/v1",
					waited: parsed.wait,
					subagents: reportsForParent(subagents),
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
					subagents: reportsForParent(subagents),
				},
			};
		},
	};

	const statusTool: CloudNativeTool = {
		name: "subagent_status" satisfies CloudRuntimeToolOperation,
		source: "runtime",
		parallelRead: true,
		description:
			"List direct subagents or read one subagentId. For large reports, pass nextPage back as page with that ID and combine the parts in order.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			properties: {
				subagentId: { type: "string", pattern: UUID.source },
				page: { type: "integer", minimum: 1 },
			},
		},
		parseArguments(value): Record<string, JsonValue> {
			if (!isRecord(value)) throw new CloudToolArgumentRefusal("subagent_status arguments must be an object");
			if (Object.keys(value).some((key) => key !== "subagentId" && key !== "page")) {
				throw new CloudToolArgumentRefusal("subagent_status accepts only subagentId and page");
			}
			if (value.subagentId !== undefined && (typeof value.subagentId !== "string" || !UUID.test(value.subagentId))) {
				throw new CloudToolArgumentRefusal("subagentId must be a UUID");
			}
			if (
				value.page !== undefined &&
				(value.subagentId === undefined ||
					typeof value.page !== "number" ||
					!Number.isSafeInteger(value.page) ||
					value.page < 1)
			)
				throw new CloudToolArgumentRefusal("A page requires a subagentId and a positive page number");
			return value.subagentId !== undefined
				? { subagentId: value.subagentId, ...(value.page ? { page: value.page } : {}) }
				: {};
		},
		async execute(value) {
			const parsed = statusTool.parseArguments(value) as { subagentId?: string; page?: number };
			const subagents = manager.status(parsed.subagentId);
			return {
				kind: "json",
				value: {
					schema: "qorpera.subagent-status/v1",
					subagents: reportsForParent(subagents, parsed.page),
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
					subagent: reportsForParent([subagent])[0],
				},
			};
		},
	};

	return [spawnTool, waitTool, statusTool, cancelTool];
}
