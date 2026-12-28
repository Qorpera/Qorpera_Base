import type { CloudCodingRepository } from "@qorpera/contracts";
import {
	authority,
	type CloudCompanyFolderCommitResult,
	type CloudCompanyFolderOp,
	type CloudCompanyFolderRelease,
	compileKeySpec,
	counter,
	folderRecord,
	folderRecordSpec,
	folderUuid,
	invalid,
	linkTarget,
	nullableString,
	OPS_SET,
	unitResult,
} from "./cloud-folder-client-schema.ts";

export const CODING_QUESTION_STALE = "The session has a new turn since you were asked; leave it";
export const CODING_ARCHIVE_REFUSALS: ReadonlyMap<string, string> = new Map([
	["Only a coding session can be archived", "22023"],
	[CODING_QUESTION_STALE, "55000"],
]);

export const PROPOSAL_NOT_OPEN = "This proposal is not open for this run";
export const PROPOSAL_STATUSES = ["applied", "not_applied", "declined", "discarded"] as const;
export const WAKE_REFUSALS: ReadonlyMap<string, "acknowledgement" | "final" | "paused"> = new Map([
	["Wake requires an acknowledgement before work", "acknowledgement"],
	["Wake public output is already final", "final"],
	["Company execution is paused", "paused"],
]);

const ROUTINE_STATUSES = ["active", "paused", "concluded", "expired", "retired"] as const;
const ROUTINE_SPEC = compileKeySpec(
	[
		"routineKey",
		"routineId",
		"version",
		"status",
		"pauseReason",
		"title",
		"trigger",
		"effort",
		"expiresAt",
		"maxOccurrences",
		"quietHours",
		"occurrences",
		"nextRunAt",
		"conclusion",
		"concludedAt",
		"path",
		"folderVersion",
		"cursor",
		"file",
	],
	["instructionsTruncated", "claude", "refusal"],
);
const ROUTINE_CLAUDE_STATES = ["ok", "used_up", "sign_in", "ended", "off"] as const;
const WORKER_SPEC = compileKeySpec(
	[
		"workerKey",
		"title",
		"state",
		"sequence",
		"access",
		"revival",
		"outcome",
		"summary",
		"needs",
		"outputs",
		"reportedAt",
		"decision",
		"folder",
	],
	["cursor"],
);
const WORKER_DECISION_SPEC = compileKeySpec(["decision", "note", "at"]);
const TODO_SPEC = compileKeySpec(
	["todoKey", "title", "state", "detail", "path", "version", "updatedAt", "cursor"],
	["detailTruncated"],
);
const PROPOSAL_SPEC = compileKeySpec([
	"proposalId",
	"createdAt",
	"viewKind",
	"effect",
	"createsAgent",
	"unitCount",
	"units",
	"moreUnits",
	"reads",
]);
const PROPOSAL_UNIT_SPEC = compileKeySpec(["unit", "op", "path"], ["to", "items", "contains", "structured"]);
const PROPOSAL_CONTAINED_SPEC = compileKeySpec(["path", "kind"], ["target"]);
const PROPOSAL_STRUCTURED_SPEC = compileKeySpec(["path", "kind", "parse"]);
const PROPOSAL_READ_SPEC = compileKeySpec(["path", "authority"]);

export interface CloudCompanyFolderTodo {
	readonly todoKey: string;
	readonly title: string;
	readonly state: "open" | "blocked" | "done" | "cancelled";
	readonly detail: string;
	readonly detailTruncated?: true;
	readonly path: string;
	readonly version: string;
	readonly updatedAt: string;
	readonly cursor: string;
}

export interface CloudCompanyFolderTodoPage {
	readonly todos: readonly CloudCompanyFolderTodo[];
	readonly moreTodos: number;
	readonly nextCursor: string | null;
}

export interface CloudCompanyFolderRoutine {
	readonly routineKey: string;
	readonly routineId: string;
	readonly status: "active" | "paused" | "concluded" | "expired" | "retired";
	readonly pauseReason: string | null;
	readonly refusal?: string;
	readonly nextRunAt: string | null;
	readonly occurrences: number;
	readonly path: string;
	readonly folderVersion: string;
	readonly file: Readonly<Record<string, unknown>> | null;
	readonly instructionsTruncated?: true;
	readonly claude?: CloudCompanyFolderRoutineClaude;
	readonly cursor: string;
}

export interface CloudCompanyFolderRoutineClaude {
	readonly own: boolean;
	readonly state: (typeof ROUTINE_CLAUDE_STATES)[number];
}

export interface CloudCompanyFolderRoutinePage {
	readonly routines: readonly CloudCompanyFolderRoutine[];
	readonly moreRoutines: number;
	readonly nextCursor: string | null;
}

export interface CloudCompanyFolderProposalUnit {
	readonly unit: number;
	readonly op: CloudCompanyFolderOp;
	readonly path: string;
	readonly to: string | null;
	readonly items: number | null;
	readonly contains: readonly {
		readonly path: string;
		readonly kind: "file" | "folder" | "symlink";
		readonly target?: string;
	}[];
	readonly structured: readonly {
		readonly path: string;
		readonly kind: string;
		readonly parse: Readonly<Record<string, unknown>>;
	}[];
}

export interface CloudCompanyFolderProposal {
	readonly proposalId: string;
	readonly createdAt: string;
	readonly viewKind: string;
	readonly effect: "delegation" | "destructive";
	readonly createsAgent: boolean;
	readonly unitCount: number;
	readonly units: readonly CloudCompanyFolderProposalUnit[];
	readonly moreUnits: number;
	readonly reads: readonly CloudCompanyFolderRelease[];
}

export interface CloudCompanyFolderProposalPage {
	readonly proposals: readonly CloudCompanyFolderProposal[];
	readonly moreProposals: number;
	readonly nextCursor: string | null;
}

export type CloudCompanyFolderRoutineLogin =
	| { readonly login: { readonly bindingId: string; readonly version: number } | null }
	| { readonly refused: "acknowledgement" | "final" | "paused" };

export interface CloudCompanyFolderProposalUnapplied {
	readonly unapplied: "applied" | "not_applied" | "declined" | "discarded" | "erased";
}

export type CloudCompanyFolderWorkerRequest =
	| {
			readonly action: "dispatch";
			readonly folder: string;
			readonly title: string;
			readonly access: "read" | "write";
			readonly revival: "each" | "batch";
			readonly goal: string;
			readonly doneWhen: string;
			readonly context: string | null;
			readonly sources: readonly string[];
			readonly species?: "in-house" | "coding";
			readonly harness?: string;
			readonly repository?: CloudCodingRepository;
			readonly owner?: string;
			readonly claimedPaths?: readonly string[];
			readonly allowSubworkers?: boolean;
	  }
	| {
			readonly action: "followup";
			readonly folder: string;
			readonly text: string;
			readonly resultsVersion: string | null;
	  }
	| {
			readonly action: "decide";
			readonly folder: string;
			readonly decision: "accepted" | "rejected";
			readonly note: string | null;
	  }
	| { readonly action: "report"; readonly folder: string };

export interface CloudCompanyFolderWorker {
	readonly workerKey: string;
	readonly title: string;
	readonly state: string;
	readonly sequence: number;
	readonly access: "read" | "write";
	readonly revival: "each" | "batch";
	readonly outcome: string | null;
	readonly summary: string | null;
	readonly needs: string | null;
	readonly outputs: readonly string[];
	readonly reportedAt: string | null;
	readonly decision: { readonly decision: string; readonly note: string | null; readonly at: string | null } | null;
	readonly folder: string;
}

export interface CloudCompanyFolderWorkerPage {
	readonly workers: readonly (CloudCompanyFolderWorker & { readonly cursor: string })[];
	readonly moreWorkers: number;
	readonly nextCursor: string | null;
}

export function folderWorker(value: unknown): CloudCompanyFolderWorker {
	const worker = folderRecordSpec(value, WORKER_SPEC);
	const outputs = Array.isArray(worker.outputs)
		? worker.outputs.map((output) =>
				output && typeof output === "object" && !Array.isArray(output) && typeof output.path === "string"
					? (output.path as string)
					: null,
			)
		: null;
	const decision = worker.decision === null ? null : folderRecordSpec(worker.decision, WORKER_DECISION_SPEC);
	if (
		typeof worker.workerKey !== "string" ||
		typeof worker.title !== "string" ||
		typeof worker.state !== "string" ||
		(worker.access !== "read" && worker.access !== "write") ||
		(worker.revival !== "each" && worker.revival !== "batch") ||
		!nullableString(worker.outcome) ||
		!nullableString(worker.summary) ||
		!nullableString(worker.needs) ||
		outputs === null ||
		outputs.some((path) => path === null) ||
		!nullableString(worker.reportedAt) ||
		typeof worker.folder !== "string" ||
		(decision !== null &&
			(typeof decision.decision !== "string" || !nullableString(decision.note) || !nullableString(decision.at)))
	)
		invalid();
	return {
		workerKey: worker.workerKey as string,
		title: worker.title as string,
		state: worker.state as string,
		sequence: counter(worker.sequence),
		access: worker.access as "read" | "write",
		revival: worker.revival as "each" | "batch",
		outcome: worker.outcome as string | null,
		summary: worker.summary as string | null,
		needs: worker.needs as string | null,
		outputs: outputs as string[],
		reportedAt: worker.reportedAt as string | null,
		decision:
			decision === null
				? null
				: {
						decision: decision.decision as string,
						note: decision.note as string | null,
						at: decision.at as string | null,
					},
		folder: worker.folder as string,
	};
}

export function parseAgentTodos(raw: unknown): CloudCompanyFolderTodoPage {
	const input = folderRecord(raw, ["schema", "todos", "moreTodos", "nextCursor"]);
	if (input.schema !== "qorpera.folder-agent-todos/v1" || !Array.isArray(input.todos) || input.todos.length > 32)
		invalid();
	const todos = input.todos.map((value) => {
		const todo = folderRecordSpec(value, TODO_SPEC);
		if (
			typeof todo.todoKey !== "string" ||
			typeof todo.title !== "string" ||
			!["open", "blocked", "done", "cancelled"].includes(todo.state as string) ||
			typeof todo.detail !== "string" ||
			typeof todo.path !== "string" ||
			typeof todo.updatedAt !== "string" ||
			(todo.detailTruncated !== undefined && todo.detailTruncated !== true)
		)
			invalid();
		return {
			todoKey: todo.todoKey,
			title: todo.title,
			state: todo.state as CloudCompanyFolderTodo["state"],
			detail: todo.detail,
			...(todo.detailTruncated ? { detailTruncated: true as const } : {}),
			path: todo.path,
			version: folderUuid(todo.version),
			updatedAt: todo.updatedAt,
			cursor: folderUuid(todo.cursor),
		};
	});
	const moreTodos = counter(input.moreTodos);
	const nextCursor = input.nextCursor === null ? null : folderUuid(input.nextCursor);
	if (moreTodos > 0 !== (nextCursor !== null) || (nextCursor !== null && nextCursor !== todos.at(-1)?.cursor))
		invalid();
	return { todos, moreTodos, nextCursor };
}

export function parseAgentWorkers(raw: unknown, expectedTodoKey: string): CloudCompanyFolderWorkerPage {
	const input = folderRecord(raw, ["schema", "todoKey", "workers", "moreWorkers", "nextCursor"]);
	if (
		input.schema !== "qorpera.folder-agent-workers/v1" ||
		input.todoKey !== expectedTodoKey ||
		!Array.isArray(input.workers) ||
		input.workers.length > 16
	)
		invalid();
	const workers = input.workers.map((value) => {
		const worker = folderWorker(value);
		return { ...worker, cursor: folderUuid((value as { cursor?: unknown }).cursor) };
	});
	const moreWorkers = counter(input.moreWorkers);
	const nextCursor = input.nextCursor === null ? null : folderUuid(input.nextCursor);
	if (moreWorkers > 0 !== (nextCursor !== null) || (nextCursor !== null && nextCursor !== workers.at(-1)?.cursor))
		invalid();
	return { workers, moreWorkers, nextCursor };
}

function routineClaude(value: unknown): CloudCompanyFolderRoutineClaude {
	const { own, state } = folderRecord(value, ["own", "state"]);
	const known = ROUTINE_CLAUDE_STATES.find((name) => name === state);
	if (typeof own !== "boolean" || !known) invalid();
	return { own, state: known };
}

export function parseAgentRoutines(
	raw: unknown,
	expectedRoutineKey: string | undefined,
): CloudCompanyFolderRoutinePage {
	const input = folderRecord(raw, ["schema", "routines", "moreRoutines", "nextCursor"]);
	if (
		input.schema !== "qorpera.folder-agent-routines/v1" ||
		!Array.isArray(input.routines) ||
		input.routines.length > 32 ||
		(expectedRoutineKey !== undefined && input.routines.length > 1)
	)
		invalid();
	const routines = input.routines.map((value) => {
		const routine = folderRecordSpec(value, ROUTINE_SPEC);
		if (
			typeof routine.routineKey !== "string" ||
			(expectedRoutineKey !== undefined && routine.routineKey !== expectedRoutineKey) ||
			!ROUTINE_STATUSES.includes(routine.status as (typeof ROUTINE_STATUSES)[number]) ||
			(routine.pauseReason !== null && typeof routine.pauseReason !== "string") ||
			(routine.refusal !== undefined && routine.refusal !== null && typeof routine.refusal !== "string") ||
			(routine.nextRunAt !== null && typeof routine.nextRunAt !== "string") ||
			typeof routine.path !== "string" ||
			(routine.file !== null &&
				(!routine.file || typeof routine.file !== "object" || Array.isArray(routine.file))) ||
			(routine.instructionsTruncated !== undefined && routine.instructionsTruncated !== true) ||
			routine.cursor !== routine.routineId
		)
			invalid();
		return {
			routineKey: routine.routineKey,
			routineId: folderUuid(routine.routineId),
			status: routine.status as CloudCompanyFolderRoutine["status"],
			pauseReason: routine.pauseReason as string | null,
			...(routine.refusal ? { refusal: routine.refusal as string } : {}),
			nextRunAt: routine.nextRunAt as string | null,
			occurrences: counter(routine.occurrences),
			path: routine.path,
			folderVersion: folderUuid(routine.folderVersion),
			file: routine.file as Readonly<Record<string, unknown>> | null,
			...(routine.instructionsTruncated ? { instructionsTruncated: true as const } : {}),
			...(routine.claude === undefined ? {} : { claude: routineClaude(routine.claude) }),
			cursor: folderUuid(routine.cursor),
		};
	});
	const moreRoutines = counter(input.moreRoutines);
	const nextCursor = input.nextCursor === null ? null : folderUuid(input.nextCursor);
	if (moreRoutines > 0 !== (nextCursor !== null) || (nextCursor !== null && nextCursor !== routines.at(-1)?.cursor))
		invalid();
	return { routines, moreRoutines, nextCursor };
}

export function parseAgentProposals(raw: unknown): CloudCompanyFolderProposalPage {
	const input = folderRecord(raw, ["schema", "proposals", "moreProposals", "nextCursor"]);
	if (
		input.schema !== "qorpera.folder-agent-proposals/v1" ||
		!Array.isArray(input.proposals) ||
		input.proposals.length > 4
	)
		invalid();
	const proposals = input.proposals.map((value): CloudCompanyFolderProposal => {
		const proposal = folderRecordSpec(value, PROPOSAL_SPEC);
		if (
			!Array.isArray(proposal.reads) ||
			proposal.reads.length < 1 ||
			typeof proposal.createdAt !== "string" ||
			typeof proposal.viewKind !== "string" ||
			(proposal.effect !== "delegation" && proposal.effect !== "destructive") ||
			typeof proposal.createsAgent !== "boolean" ||
			!Array.isArray(proposal.units) ||
			proposal.units.length < 1 ||
			proposal.units.length > 50
		)
			invalid();
		const units = proposal.units.map((item, index): CloudCompanyFolderProposalUnit => {
			const unit = folderRecordSpec(item, PROPOSAL_UNIT_SPEC);
			if (
				unit.unit !== index + 1 ||
				typeof unit.op !== "string" ||
				!OPS_SET.has(unit.op) ||
				typeof unit.path !== "string" ||
				(unit.to !== undefined && typeof unit.to !== "string") ||
				(unit.contains !== undefined && (unit.op !== "new_folder" || !Array.isArray(unit.contains))) ||
				(unit.structured !== undefined && !Array.isArray(unit.structured))
			)
				invalid();
			return {
				unit: index + 1,
				op: unit.op as CloudCompanyFolderOp,
				path: unit.path,
				to: (unit.to as string | undefined) ?? null,
				items: unit.items === undefined ? null : counter(unit.items),
				contains: ((unit.contains as unknown[] | undefined) ?? []).map((entryItem) => {
					const contained = folderRecordSpec(entryItem, PROPOSAL_CONTAINED_SPEC);
					if (
						typeof contained.path !== "string" ||
						!contained.path ||
						(contained.kind !== "file" && contained.kind !== "folder" && contained.kind !== "symlink") ||
						(contained.kind === "symlink") !== (contained.target !== undefined) ||
						(contained.target !== undefined && !linkTarget(contained.target))
					)
						invalid();
					return contained.kind === "symlink"
						? { path: contained.path, kind: "symlink", target: contained.target as string }
						: { path: contained.path, kind: contained.kind };
				}),
				structured: ((unit.structured as unknown[] | undefined) ?? []).map((file) => {
					const entryItem = folderRecordSpec(file, PROPOSAL_STRUCTURED_SPEC);
					if (
						typeof entryItem.path !== "string" ||
						typeof entryItem.kind !== "string" ||
						!entryItem.parse ||
						typeof entryItem.parse !== "object" ||
						Array.isArray(entryItem.parse)
					)
						invalid();
					return {
						path: entryItem.path,
						kind: entryItem.kind,
						parse: entryItem.parse as Readonly<Record<string, unknown>>,
					};
				}),
			};
		});
		const moreUnits = counter(proposal.moreUnits);
		const unitCount = counter(proposal.unitCount);
		if (unitCount !== units.length + moreUnits) invalid();
		const reads = (proposal.reads as unknown[]).map((item): CloudCompanyFolderRelease => {
			const read = folderRecordSpec(item, PROPOSAL_READ_SPEC);
			if (typeof read.path !== "string" || !read.path) invalid();
			return { path: read.path, version: null, authority: authority(read.authority) };
		});
		return {
			proposalId: folderUuid(proposal.proposalId),
			createdAt: proposal.createdAt,
			viewKind: proposal.viewKind,
			effect: proposal.effect,
			createsAgent: proposal.createsAgent,
			unitCount,
			units,
			moreUnits,
			reads,
		};
	});
	const moreProposals = counter(input.moreProposals);
	const nextCursor = input.nextCursor === null ? null : folderUuid(input.nextCursor);
	if (
		moreProposals > 0 !== (nextCursor !== null) ||
		(nextCursor !== null && nextCursor !== proposals.at(-1)?.proposalId)
	)
		invalid();
	return { proposals, moreProposals, nextCursor };
}

export function parseApplyProposal(
	answer: unknown,
	proposal: Pick<CloudCompanyFolderProposal, "proposalId" | "unitCount" | "units">,
	receiptId: string,
): CloudCompanyFolderCommitResult | CloudCompanyFolderProposalUnapplied {
	if ((answer as { schema?: unknown } | null)?.schema === "qorpera.folder-proposal-unapplied/v1") {
		const unapplied = folderRecord(answer, ["schema", "proposalId", "status", "receiptId"]);
		const status = unapplied.status as CloudCompanyFolderProposalUnapplied["unapplied"];
		if (
			unapplied.proposalId !== proposal.proposalId ||
			unapplied.receiptId !== receiptId ||
			!(status === "erased" || (PROPOSAL_STATUSES as readonly unknown[]).includes(status))
		)
			invalid();
		return { unapplied: status };
	}
	const input = folderRecord(answer, ["schema", "commitId", "seq", "replay", "units"]);
	if (
		input.schema !== "qorpera.folder-commit/v1" ||
		typeof input.replay !== "boolean" ||
		!Array.isArray(input.units) ||
		input.units.length !== proposal.unitCount
	)
		invalid();
	const results = input.units.map((value, index) => unitResult(value, index, proposal.units[index]?.op));
	const seq = input.seq === null ? null : counter(input.seq);
	if ((seq === null) !== results.every((unit) => unit.outcome !== "saved")) invalid();
	return { commitId: folderUuid(input.commitId), seq, replay: input.replay, units: results };
}
