import {
	isSurfaceSlug,
	isUuid,
	type JsonValue,
	parseBoundedText,
	parseInteger,
	parseRecord,
	parseUuid,
	SURFACE_REVIEW_POLICIES,
	SWARM_MISSION_STATUSES,
	WireValueError,
} from "@qorpera/contracts";
import { cloudCommandFits } from "./cloud-command-page-fit.ts";
import type { CloudCompanyPathControl } from "./cloud-company-path-gateway.ts";
import { type CloudNativeToolBinding, parseCloudNativeToolBinding } from "./cloud-native-tool-authority.ts";
import {
	type CloudNativeTool,
	CloudToolArgumentRefusal,
	type CloudToolContext,
	cloudToolJsonText,
	relayControlRefusal,
} from "./cloud-native-tool-boundary.ts";
import type { CloudRuntimeToolOperation } from "./cloud-runtime-observability.ts";

const TASK_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const TOPIC_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,63}$/;
const MANAGE_MISSION_ACTIONS = ["create", "add_tasks", "inspect", "list", "cancel"] as const;

type MissionRpcName =
	| "qorpera_native_mission_create"
	| "qorpera_native_mission_add_tasks"
	| "qorpera_native_mission_inspect"
	| "qorpera_native_mission_post_note"
	| "qorpera_native_mission_read_board"
	| "qorpera_native_mission_cancel"
	| "qorpera_native_spawn_cross_surface_session";

export interface CloudMissionToolsOptions {
	readonly binding: CloudNativeToolBinding;
	readonly companyId: string;
	readonly control: Pick<CloudCompanyPathControl, "call">;
	readonly agentId: string;
	readonly agentLabel?: string;
	readonly defaultMissionId?: string | null;
	readonly defaultSurfaceSlug?: string | null;
}

function asArgumentRefusal(error: unknown): never {
	if (error instanceof CloudToolArgumentRefusal) throw error;
	if (error instanceof WireValueError) throw new CloudToolArgumentRefusal(error.message);
	if (error instanceof Error) throw new CloudToolArgumentRefusal(error.message);
	throw new CloudToolArgumentRefusal("Invalid mission tool arguments");
}

function parseClaimedPaths(raw: unknown): string[] {
	if (raw === undefined) return [];
	if (!Array.isArray(raw) || raw.length > 32) {
		throw new CloudToolArgumentRefusal("claimedPaths must be an array of at most 32 relative paths");
	}
	const out: string[] = [];
	const seen = new Set<string>();
	for (const entry of raw) {
		if (typeof entry !== "string") throw new CloudToolArgumentRefusal("Each claimedPath must be a string");
		const trimmed = entry.trim();
		if (
			!trimmed ||
			Buffer.byteLength(trimmed) > 256 ||
			/\p{Cc}/u.test(trimmed) ||
			seen.has(trimmed.toLowerCase()) ||
			trimmed.startsWith("/") ||
			trimmed.includes("\\") ||
			trimmed.split("/").some((part) => !part || part === "." || part === "..")
		) {
			throw new CloudToolArgumentRefusal(`Invalid claimedPath: ${entry}`);
		}
		seen.add(trimmed.toLowerCase());
		out.push(trimmed);
	}
	return out;
}

function parseTaskList(raw: unknown): Record<string, JsonValue>[] {
	if (!Array.isArray(raw) || raw.length < 1 || raw.length > 32) {
		throw new CloudToolArgumentRefusal("tasks must be an array of 1 to 32 task objects");
	}
	return raw.map((item, idx) => {
		const rec = parseRecord(item, `tasks[${idx}]`);
		const allowed = [
			"taskKey",
			"title",
			"prompt",
			"surfaceId",
			"surfaceSlug",
			"claimedPaths",
			"dependsOn",
			"reviewPolicy",
		];
		if (Object.keys(rec).some((k) => !allowed.includes(k))) {
			throw new CloudToolArgumentRefusal(`tasks[${idx}] has unsupported fields`);
		}
		const taskKey = typeof rec.taskKey === "string" ? rec.taskKey.trim().toLowerCase() : "";
		if (!TASK_KEY_PATTERN.test(taskKey)) {
			throw new CloudToolArgumentRefusal(`tasks[${idx}].taskKey must match ${TASK_KEY_PATTERN.source}`);
		}
		const title = parseBoundedText(rec.title, `tasks[${idx}].title`, 160);
		const prompt = parseBoundedText(rec.prompt, `tasks[${idx}].prompt`, 16000);
		const surfaceId =
			rec.surfaceId !== undefined && rec.surfaceId !== null && rec.surfaceId !== ""
				? parseUuid(rec.surfaceId, `tasks[${idx}].surfaceId`)
				: undefined;
		const surfaceSlug =
			rec.surfaceSlug !== undefined && rec.surfaceSlug !== null && rec.surfaceSlug !== ""
				? String(rec.surfaceSlug).trim().toLowerCase()
				: undefined;
		if (!surfaceId && !surfaceSlug) {
			throw new CloudToolArgumentRefusal(`tasks[${idx}] requires surfaceId or surfaceSlug`);
		}
		if (surfaceSlug && !isSurfaceSlug(surfaceSlug)) {
			throw new CloudToolArgumentRefusal(`tasks[${idx}].surfaceSlug is invalid`);
		}
		const claimedPaths = parseClaimedPaths(rec.claimedPaths);
		let dependsOn: string[] = [];
		if (rec.dependsOn !== undefined) {
			if (!Array.isArray(rec.dependsOn) || rec.dependsOn.length > 32) {
				throw new CloudToolArgumentRefusal(`tasks[${idx}].dependsOn must be an array of taskKeys`);
			}
			dependsOn = rec.dependsOn.map((dep) => {
				if (typeof dep !== "string" || !TASK_KEY_PATTERN.test(dep.trim().toLowerCase())) {
					throw new CloudToolArgumentRefusal(`tasks[${idx}].dependsOn contains invalid taskKey`);
				}
				return dep.trim().toLowerCase();
			});
		}
		let reviewPolicy = "checks_only";
		if (rec.reviewPolicy !== undefined) {
			if (
				typeof rec.reviewPolicy !== "string" ||
				!(SURFACE_REVIEW_POLICIES as readonly string[]).includes(rec.reviewPolicy)
			) {
				throw new CloudToolArgumentRefusal(`tasks[${idx}].reviewPolicy is invalid`);
			}
			reviewPolicy = rec.reviewPolicy;
		}
		return {
			taskKey,
			title,
			prompt,
			...(surfaceId ? { surfaceId } : {}),
			...(surfaceSlug ? { surfaceSlug } : {}),
			claimedPaths,
			dependsOn,
			reviewPolicy,
		};
	});
}

async function callMissionRpc(
	control: Pick<CloudCompanyPathControl, "call">,
	rpc: MissionRpcName,
	args: Record<string, JsonValue>,
	signal: AbortSignal,
): Promise<JsonValue> {
	try {
		return (await control.call(rpc, args, signal)) as JsonValue;
	} catch (error) {
		signal.throwIfAborted();
		relayControlRefusal(error);
	}
}

function missionReceipt(data: JsonValue): string {
	if (cloudCommandFits(data)) return cloudToolJsonText(data);
	const result = parseRecord(data, "mission receipt");
	if (Array.isArray(result.missions)) {
		return cloudToolJsonText({
			compact: true,
			missions: result.missions.map((entry) => {
				const { id, status, title } = parseRecord(entry, "mission");
				return { id, status, title: Array.from(String(title)).slice(0, 48).join("") };
			}),
		});
	}
	if (result.sessionId) {
		return cloudToolJsonText({
			compact: true,
			sessionId: result.sessionId,
			sourceSurfaceId: result.sourceSurfaceId,
			targetSurfaceId: result.targetSurfaceId,
			targetSurfaceSlug: result.targetSurfaceSlug,
		});
	}
	const mission = result.mission ? parseRecord(result.mission, "mission") : result;
	const tasks = Array.isArray(mission.tasks) ? mission.tasks : [];
	const summary = {
		compact: true,
		id: mission.id,
		title: mission.title,
		status: mission.status,
		shipError: mission.shipError ?? null,
		contractsPath: mission.contractsPath,
		boardNoteCount: mission.boardNoteCount ?? 0,
		tasks: tasks.map((entry) => {
			const task = parseRecord(entry, "mission task");
			return {
				taskKey: task.taskKey,
				surfaceSessionId: task.surfaceSessionId,
				surfaceSlug: task.surfaceSlug,
				status: task.status,
				reviewPolicy: task.reviewPolicy,
			};
		}),
	};
	return cloudToolJsonText(result.mission ? { mission: summary } : summary);
}

function buildBoardTools(options: CloudMissionToolsOptions): CloudNativeTool[] {
	const defaultMissionId =
		options.defaultMissionId && isUuid(options.defaultMissionId) ? options.defaultMissionId : null;
	const defaultSurfaceSlug = options.defaultSurfaceSlug?.trim().toLowerCase() || null;
	const authorLabel = options.agentLabel?.trim() || "Agent";
	function resolveMissionId(value: unknown): string {
		const id =
			value === undefined || value === null || value === "" ? defaultMissionId : parseUuid(value, "missionId");
		if (!id) throw new CloudToolArgumentRefusal("missionId is required");
		if (defaultMissionId && id !== defaultMissionId) {
			throw new CloudToolArgumentRefusal("This session can only access its own mission board");
		}
		return id;
	}

	const postNoteTool: CloudNativeTool = {
		name: "swarm_post_note" satisfies CloudRuntimeToolOperation,
		source: "runtime",
		description:
			"Post a structured note to a Mission's shared blackboard (e.g. API contracts, schema changes, discoveries, or handoffs) so parallel sibling sessions across Surfaces stay coordinated.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["topic", "body"],
			properties: {
				missionId: { type: "string" },
				topic: { type: "string", pattern: TOPIC_PATTERN.source },
				body: { type: "string", minLength: 1, maxLength: 4000 },
				taskKey: { type: "string", pattern: TASK_KEY_PATTERN.source },
				surfaceSlug: { type: "string" },
			},
		},
		parseArguments(value): Record<string, JsonValue> {
			try {
				const rec = parseRecord(value, "swarm_post_note");
				const allowed = ["missionId", "topic", "body", "taskKey", "surfaceSlug"];
				if (Object.keys(rec).some((k) => !allowed.includes(k))) {
					throw new CloudToolArgumentRefusal("swarm_post_note received unsupported fields");
				}
				const missionId = resolveMissionId(rec.missionId);
				const topic = typeof rec.topic === "string" ? rec.topic.trim().toLowerCase() : "";
				if (!TOPIC_PATTERN.test(topic)) {
					throw new CloudToolArgumentRefusal("topic must be 1..64 slug characters");
				}
				const body = parseBoundedText(rec.body, "body", 4000);
				const taskKey =
					rec.taskKey !== undefined && rec.taskKey !== null && rec.taskKey !== ""
						? String(rec.taskKey).trim().toLowerCase()
						: undefined;
				if (taskKey && !TASK_KEY_PATTERN.test(taskKey)) {
					throw new CloudToolArgumentRefusal("taskKey is invalid");
				}
				const surfaceSlug =
					defaultSurfaceSlug ??
					(typeof rec.surfaceSlug === "string" ? rec.surfaceSlug.trim().toLowerCase() : undefined);
				if (surfaceSlug && !isSurfaceSlug(surfaceSlug))
					throw new CloudToolArgumentRefusal("surfaceSlug is invalid");
				return {
					missionId,
					topic,
					body,
					...(taskKey ? { taskKey } : {}),
					...(surfaceSlug ? { surfaceSlug } : {}),
				};
			} catch (error) {
				asArgumentRefusal(error);
			}
		},
		async execute(value, context: CloudToolContext) {
			const parsed = postNoteTool.parseArguments(value) as Record<string, JsonValue>;
			const data = await callMissionRpc(
				options.control,
				"qorpera_native_mission_post_note",
				{
					p_profile_id: options.companyId,
					p_mission_id: parsed.missionId!,
					p_topic: parsed.topic!,
					p_body: parsed.body!,
					p_author_label: authorLabel,
					p_author_kind: "agent",
					p_author_id: options.agentId,
					p_task_key: parsed.taskKey ?? null,
					p_surface_slug: parsed.surfaceSlug ?? null,
				},
				context.signal,
			);
			return { kind: "text", value: cloudToolJsonText(data) };
		},
	};

	const readBoardTool: CloudNativeTool = {
		name: "swarm_read_board" satisfies CloudRuntimeToolOperation,
		source: "runtime",
		parallelRead: true,
		description:
			"Read the latest shared mission notes and contractsPath. To read older notes, pass nextBeforeNoteId as beforeNoteId with the same topic.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			properties: {
				missionId: { type: "string" },
				topic: { type: "string", pattern: TOPIC_PATTERN.source },
				limit: { type: "integer", minimum: 1, maximum: 200 },
				beforeNoteId: { type: "string" },
			},
		},
		parseArguments(value): Record<string, JsonValue> {
			try {
				const rec = parseRecord(value, "swarm_read_board");
				const allowed = ["missionId", "topic", "limit", "beforeNoteId"];
				if (Object.keys(rec).some((k) => !allowed.includes(k))) {
					throw new CloudToolArgumentRefusal("swarm_read_board received unsupported fields");
				}
				const missionId = resolveMissionId(rec.missionId);
				const topic =
					rec.topic !== undefined && rec.topic !== null && rec.topic !== ""
						? String(rec.topic).trim().toLowerCase()
						: undefined;
				if (topic && !TOPIC_PATTERN.test(topic)) {
					throw new CloudToolArgumentRefusal("topic must be 1..64 slug characters");
				}
				const limit = rec.limit !== undefined ? parseInteger(rec.limit, "limit", 1, 200) : 50;
				return {
					missionId,
					...(topic ? { topic } : {}),
					...(rec.beforeNoteId !== undefined ? { beforeNoteId: parseUuid(rec.beforeNoteId, "beforeNoteId") } : {}),
					limit,
				};
			} catch (error) {
				asArgumentRefusal(error);
			}
		},
		async execute(value, context: CloudToolContext) {
			const parsed = readBoardTool.parseArguments(value) as Record<string, JsonValue>;
			const data = await callMissionRpc(
				options.control,
				"qorpera_native_mission_read_board",
				{
					p_profile_id: options.companyId,
					p_mission_id: parsed.missionId!,
					p_topic: parsed.topic ?? null,
					p_limit: parsed.limit ?? 50,
					p_before_note_id: parsed.beforeNoteId ?? null,
				},
				context.signal,
			);
			return { kind: "text", value: cloudToolJsonText(data) };
		},
	};

	return [postNoteTool, readBoardTool];
}

export function cloudMissionBoardTools(options: CloudMissionToolsOptions): CloudNativeTool[] {
	parseCloudNativeToolBinding(options.binding);
	return buildBoardTools(options);
}

export function cloudMissionTools(options: CloudMissionToolsOptions): CloudNativeTool[] {
	parseCloudNativeToolBinding(options.binding);
	const boardTools = buildBoardTools(options);

	const manageMissionTool: CloudNativeTool = {
		name: "manage_mission" satisfies CloudRuntimeToolOperation,
		source: "runtime",
		description:
			"Coordinate related changes across Surfaces in the background when a goal needs them. Use a short title, goal and task titles describing the outcome in the member's language. Create up to 32 tasks in total. Add tasks in batches for long prompts. Independent tasks run in parallel and dependent tasks start as prerequisites become ready. Use inspect for task states, swarm_read_board for notes and inspect_surface_session for details. Handle handoffs and follow up on failures yourself. Keep internal IDs and board notes out of member messages. Report the result in chat. The Co-Founder chat requests one approval for linked changes when ready.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["action"],
			properties: {
				action: { type: "string", enum: [...MANAGE_MISSION_ACTIONS] },
				missionId: { type: "string" },
				title: { type: "string", minLength: 1, maxLength: 160 },
				goal: { type: "string", minLength: 1, maxLength: 8000 },
				status: { type: "string", enum: [...SWARM_MISSION_STATUSES] },
				limit: { type: "integer", minimum: 1, maximum: 50 },
				tasks: {
					type: "array",
					minItems: 1,
					maxItems: 32,
					items: {
						type: "object",
						additionalProperties: false,
						required: ["taskKey", "title", "prompt"],
						properties: {
							taskKey: { type: "string", pattern: TASK_KEY_PATTERN.source },
							title: { type: "string", minLength: 1, maxLength: 160 },
							prompt: { type: "string", minLength: 1, maxLength: 16000 },
							surfaceId: { type: "string" },
							surfaceSlug: { type: "string" },
							claimedPaths: { type: "array", maxItems: 32, items: { type: "string", maxLength: 256 } },
							dependsOn: { type: "array", items: { type: "string" } },
							reviewPolicy: { type: "string", enum: [...SURFACE_REVIEW_POLICIES] },
						},
					},
				},
			},
		},
		parseArguments(value): Record<string, JsonValue> {
			try {
				const rec = parseRecord(value, "manage_mission");
				const allowed = ["action", "missionId", "title", "goal", "status", "limit", "tasks"];
				if (Object.keys(rec).some((k) => !allowed.includes(k))) {
					throw new CloudToolArgumentRefusal("manage_mission received unsupported fields");
				}
				const action = rec.action;
				if (typeof action !== "string" || !(MANAGE_MISSION_ACTIONS as readonly string[]).includes(action)) {
					throw new CloudToolArgumentRefusal(`action must be one of ${MANAGE_MISSION_ACTIONS.join(", ")}`);
				}
				if (action === "create") {
					const title = parseBoundedText(rec.title, "title", 160);
					const goal = parseBoundedText(rec.goal, "goal", 8000);
					return { action, title, goal, ...(rec.tasks !== undefined ? { tasks: parseTaskList(rec.tasks) } : {}) };
				}
				if (action === "add_tasks") {
					const missionId = parseUuid(rec.missionId, "missionId");
					const tasks = parseTaskList(rec.tasks);
					return { action, missionId, tasks };
				}
				if (action === "inspect" || action === "cancel") {
					const missionId = parseUuid(rec.missionId, "missionId");
					return { action, missionId };
				}
				const status =
					rec.status !== undefined && rec.status !== null && rec.status !== "" ? String(rec.status) : undefined;
				if (status && !(SWARM_MISSION_STATUSES as readonly string[]).includes(status)) {
					throw new CloudToolArgumentRefusal("status filter is invalid");
				}
				const limit = rec.limit !== undefined ? parseInteger(rec.limit, "limit", 1, 50) : 20;
				return {
					action,
					...(status ? { status } : {}),
					limit,
				};
			} catch (error) {
				asArgumentRefusal(error);
			}
		},
		async execute(value, context: CloudToolContext) {
			const parsed = manageMissionTool.parseArguments(value) as Record<string, JsonValue>;
			const action = String(parsed.action);
			if (action === "create") {
				const data = await callMissionRpc(
					options.control,
					"qorpera_native_mission_create",
					{
						p_profile_id: options.companyId,
						p_title: parsed.title!,
						p_goal: parsed.goal!,
						p_owner_agent_id: options.agentId,
						p_tasks: parsed.tasks ?? [],
						p_run_id: options.binding.runId,
					},
					context.signal,
				);
				return { kind: "text", value: missionReceipt(data) };
			}
			if (action === "add_tasks") {
				const data = await callMissionRpc(
					options.control,
					"qorpera_native_mission_add_tasks",
					{
						p_profile_id: options.companyId,
						p_mission_id: parsed.missionId!,
						p_tasks: parsed.tasks!,
						p_run_id: options.binding.runId,
					},
					context.signal,
				);
				return { kind: "text", value: missionReceipt(data) };
			}
			if (action === "cancel") {
				const data = await callMissionRpc(
					options.control,
					"qorpera_native_mission_cancel",
					{
						p_profile_id: options.companyId,
						p_mission_id: parsed.missionId!,
					},
					context.signal,
				);
				return { kind: "text", value: missionReceipt(data) };
			}
			if (action === "inspect") {
				const data = await callMissionRpc(
					options.control,
					"qorpera_native_mission_inspect",
					{
						p_profile_id: options.companyId,
						p_mission_id: parsed.missionId!,
						p_status: null,
						p_limit: 1,
					},
					context.signal,
				);
				return { kind: "text", value: missionReceipt(data) };
			}
			const data = await callMissionRpc(
				options.control,
				"qorpera_native_mission_inspect",
				{
					p_profile_id: options.companyId,
					p_mission_id: null,
					p_status: parsed.status ?? null,
					p_limit: parsed.limit ?? 20,
				},
				context.signal,
			);
			return { kind: "text", value: missionReceipt(data) };
		},
	};

	const crossSurfaceTool: CloudNativeTool = {
		name: "spawn_cross_surface_session" satisfies CloudRuntimeToolOperation,
		source: "runtime",
		description:
			"Start a follow-up session on another company Surface. Include missionId to add it as a required task for that mission. Use claimedPaths to flag overlapping edits.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["sourceSurfaceId", "targetSurfaceSlug", "prompt"],
			properties: {
				sourceSurfaceId: { type: "string" },
				targetSurfaceSlug: { type: "string" },
				prompt: { type: "string", minLength: 1, maxLength: 16000 },
				title: { type: "string", minLength: 1, maxLength: 160 },
				missionId: { type: "string" },
				claimedPaths: { type: "array", maxItems: 32, items: { type: "string", maxLength: 256 } },
				reviewPolicy: { type: "string", enum: [...SURFACE_REVIEW_POLICIES] },
			},
		},
		parseArguments(value): Record<string, JsonValue> {
			try {
				const rec = parseRecord(value, "spawn_cross_surface_session");
				const allowed = [
					"sourceSurfaceId",
					"targetSurfaceSlug",
					"prompt",
					"title",
					"missionId",
					"claimedPaths",
					"reviewPolicy",
				];
				if (Object.keys(rec).some((k) => !allowed.includes(k))) {
					throw new CloudToolArgumentRefusal("spawn_cross_surface_session received unsupported fields");
				}
				const sourceSurfaceId = parseUuid(rec.sourceSurfaceId, "sourceSurfaceId");
				const targetSurfaceSlug =
					typeof rec.targetSurfaceSlug === "string" ? rec.targetSurfaceSlug.trim().toLowerCase() : "";
				if (!isSurfaceSlug(targetSurfaceSlug)) {
					throw new CloudToolArgumentRefusal("targetSurfaceSlug is invalid");
				}
				const prompt = parseBoundedText(rec.prompt, "prompt", 16000);
				const title =
					rec.title !== undefined && rec.title !== null && rec.title !== ""
						? parseBoundedText(rec.title, "title", 160)
						: undefined;
				const missionId =
					rec.missionId !== undefined && rec.missionId !== null && rec.missionId !== ""
						? parseUuid(rec.missionId, "missionId")
						: undefined;
				const claimedPaths = parseClaimedPaths(rec.claimedPaths);
				let reviewPolicy = "checks_only";
				if (rec.reviewPolicy !== undefined) {
					if (
						typeof rec.reviewPolicy !== "string" ||
						!(SURFACE_REVIEW_POLICIES as readonly string[]).includes(rec.reviewPolicy)
					) {
						throw new CloudToolArgumentRefusal("reviewPolicy is invalid");
					}
					reviewPolicy = rec.reviewPolicy;
				}
				return {
					sourceSurfaceId,
					targetSurfaceSlug,
					prompt,
					...(title ? { title } : {}),
					...(missionId ? { missionId } : {}),
					claimedPaths,
					reviewPolicy,
				};
			} catch (error) {
				asArgumentRefusal(error);
			}
		},
		async execute(value, context: CloudToolContext) {
			const parsed = crossSurfaceTool.parseArguments(value) as Record<string, JsonValue>;
			const data = await callMissionRpc(
				options.control,
				"qorpera_native_spawn_cross_surface_session",
				{
					p_profile_id: options.companyId,
					p_source_surface_id: parsed.sourceSurfaceId!,
					p_target_surface_slug: parsed.targetSurfaceSlug!,
					p_prompt: parsed.prompt!,
					p_title: parsed.title ?? null,
					p_mission_id: parsed.missionId ?? null,
					p_callback_agent_id: options.agentId,
					p_claimed_paths: parsed.claimedPaths ?? [],
					p_review_policy: parsed.reviewPolicy ?? "checks_only",
					p_run_id: options.binding.runId,
				},
				context.signal,
			);
			return { kind: "text", value: missionReceipt(data) };
		},
	};

	return [manageMissionTool, ...boardTools, crossSurfaceTool];
}
