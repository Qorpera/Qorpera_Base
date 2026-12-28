import { SHA256_HEX_PATTERN as SHA256 } from "@qorpera/contracts";
import { withDefaultTimeout } from "./abort-scope.ts";
import { ObjectDependencyError } from "./dependency.ts";
import type { MemberCompanyAuthority, MemberCompanyPublisherRpc } from "./member-company-authority.ts";
import { UUID } from "./native-objects.ts";
import type { FileSystemObjectStore } from "./object-store.ts";
import {
	closedFolderRecord,
	mapBounded,
	PLATFORM_STAGE_CONCURRENCY,
	type PlatformFileReference,
	PlatformFolderWriter,
	platformFolderProblem,
	platformFolderProblemCode,
} from "./platform-folder-writer.ts";
import type { ObjectGatewayReplication } from "./replication.ts";

type EraseState = "pending" | "open" | "rewritten" | "requested" | "done" | "refused";
type DueState = Exclude<EraseState, "done" | "refused">;

const STATES = new Set<string>(["pending", "open", "rewritten", "requested", "done", "refused"]);
const DUE_STATES = new Set<string>(["pending", "open", "rewritten", "requested"]);
const DUE_KEYS = ["environment_id", "erase_id", "state"] as const;
const REPLY_KEYS = ["schema", "eraseId", "state", "sessionId", "eventId", "blocks", "runsPending"] as const;
const PLAN_KEYS = ["schema", "eraseId", "planSha256", "blocks"] as const;
const BLOCK_KEYS = ["path", "text", "fileSha256", "bytes", "expectedVersion"] as const;
const MEDIA_TYPE = "application/jsonl";
const MAX_DUE = 1000;
const STEPS_PER_ERASE = 4;
const REST_MS = 60_000;

type EraseRpc = Extract<
	MemberCompanyPublisherRpc,
	| "qorpera_memory_message_erase_open"
	| "qorpera_memory_message_erase_plan"
	| "qorpera_memory_message_erase_rewrite"
	| "qorpera_memory_message_erase_ask"
	| "qorpera_memory_message_erase_scrub"
>;
const STEP_RPCS = {
	pending: "qorpera_memory_message_erase_open",
	rewritten: "qorpera_memory_message_erase_ask",
	requested: "qorpera_memory_message_erase_scrub",
} as const;

interface DueErase {
	readonly environmentId: string;
	readonly eraseId: string;
	readonly state: DueState;
}

interface PlanBlock {
	readonly path: string;
	readonly text: string;
	readonly fileSha256: string;
	readonly bytes: number;
}

const problem = platformFolderProblem;
const encoder = new TextEncoder();

function dueErases(value: unknown): DueErase[] {
	if (!Array.isArray(value)) return problem("due_invalid");
	return value.map((item) => {
		const row = closedFolderRecord(item, DUE_KEYS, "due_invalid");
		if (
			typeof row.environment_id !== "string" ||
			!UUID.test(row.environment_id) ||
			typeof row.erase_id !== "string" ||
			!UUID.test(row.erase_id) ||
			typeof row.state !== "string" ||
			!DUE_STATES.has(row.state)
		)
			problem("due_invalid");
		return {
			environmentId: row.environment_id as string,
			eraseId: row.erase_id as string,
			state: row.state as DueState,
		};
	});
}

function stepState(value: unknown, eraseId: string): EraseState {
	const reply = closedFolderRecord(value, REPLY_KEYS, "reply_invalid");
	if (
		reply.schema !== "qorpera.memory-message-erase/v1" ||
		reply.eraseId !== eraseId ||
		typeof reply.state !== "string" ||
		!STATES.has(reply.state) ||
		typeof reply.sessionId !== "string" ||
		!UUID.test(reply.sessionId) ||
		typeof reply.eventId !== "string" ||
		!UUID.test(reply.eventId) ||
		!Number.isSafeInteger(reply.blocks) ||
		!Number.isSafeInteger(reply.runsPending)
	)
		problem("reply_invalid");
	return reply.state as EraseState;
}

function erasePlan(value: unknown, eraseId: string): { planSha256: string; blocks: PlanBlock[] } {
	const plan = closedFolderRecord(value, PLAN_KEYS, "plan_invalid");
	if (
		plan.schema !== "qorpera.memory-message-erase-plan/v1" ||
		plan.eraseId !== eraseId ||
		typeof plan.planSha256 !== "string" ||
		!SHA256.test(plan.planSha256) ||
		!Array.isArray(plan.blocks)
	)
		problem("plan_invalid");
	const blocks = (plan.blocks as unknown[]).map((item) => {
		const block = closedFolderRecord(item, BLOCK_KEYS, "plan_invalid");
		if (
			typeof block.path !== "string" ||
			typeof block.text !== "string" ||
			typeof block.fileSha256 !== "string" ||
			!SHA256.test(block.fileSha256) ||
			!Number.isSafeInteger(block.bytes) ||
			(block.bytes as number) < 0 ||
			(block.expectedVersion !== null &&
				!(typeof block.expectedVersion === "string" && UUID.test(block.expectedVersion)))
		)
			problem("plan_invalid");
		return {
			path: block.path as string,
			text: block.text as string,
			fileSha256: block.fileSha256 as string,
			bytes: block.bytes as number,
		};
	});
	return { planSha256: plan.planSha256 as string, blocks };
}

export interface MemoryMessageEraserOptions {
	readonly authority: Pick<MemberCompanyAuthority, "publisher">;
	readonly store: Pick<FileSystemObjectStore, "get">;
	readonly replication: Pick<ObjectGatewayReplication, "uploadWithAuthority">;
}

export class MemoryMessageEraser {
	readonly #options: MemoryMessageEraserOptions;
	readonly #folder: PlatformFolderWriter;
	readonly #rests = new Map<string, number>();

	constructor(options: MemoryMessageEraserOptions) {
		this.#options = options;
		this.#folder = new PlatformFolderWriter(options);
	}

	eraseDue(max = 20, signal?: AbortSignal): Promise<number> {
		return withDefaultTimeout(signal, 30_000, (scoped) => this.#eraseDue(max, scoped));
	}

	async #eraseDue(max: number, signal: AbortSignal): Promise<number> {
		if (signal.aborted || !Number.isSafeInteger(max) || max < 1) return 0;
		const now = Date.now();
		for (const [eraseId, until] of this.#rests) if (until <= now) this.#rests.delete(eraseId);
		const queue = dueErases(
			await this.#options.authority.publisher(
				"qorpera_memory_message_erase_due",
				{ p_limit: Math.min(max, MAX_DUE), p_resting: [...this.#rests.keys()] },
				signal,
			),
		);
		let taken = 0;
		let failed: string | null = null;
		for (const erase of queue) {
			if (signal.aborted || taken >= max) break;
			try {
				if (!(await this.#take(erase, signal))) continue;
				taken++;
				await this.#carry(erase, signal);
			} catch (error) {
				if (signal.aborted) break;
				this.#rest(erase.eraseId);
				const code = platformFolderProblemCode(error);
				if (code === "unavailable") break;
				const notNow = error instanceof ObjectDependencyError && error.status === 423;
				if (code !== "lock_conflict" && !notNow) failed ??= code;
			}
		}
		if (failed !== null) problem(failed);
		return taken;
	}

	async #take(erase: DueErase, signal: AbortSignal): Promise<boolean> {
		const answer = await this.#options.authority.publisher(
			"qorpera_memory_message_erase_take",
			{ p_erase_id: erase.eraseId },
			signal,
		);
		return typeof answer === "boolean" ? answer : problem("take_invalid");
	}

	#rest(eraseId: string): void {
		this.#rests.delete(eraseId);
		this.#rests.set(eraseId, Date.now() + REST_MS);
		if (this.#rests.size > MAX_DUE) this.#rests.delete(this.#rests.keys().next().value as string);
	}

	async #carry(erase: DueErase, signal: AbortSignal): Promise<void> {
		let state: EraseState = erase.state;
		for (let steps = 0; steps < STEPS_PER_ERASE && !signal.aborted; steps++) {
			if (state === "done" || state === "refused") return;
			const next: EraseState =
				state === "open"
					? await this.#rewrite(erase, signal)
					: stepState(await this.#call(STEP_RPCS[state], erase, {}, signal), erase.eraseId);
			if (next === state) return;
			state = next;
		}
	}

	async #rewrite(erase: DueErase, signal: AbortSignal): Promise<EraseState> {
		for (let attempt = 1; ; attempt++) {
			const plan = erasePlan(
				await this.#call("qorpera_memory_message_erase_plan", erase, {}, signal),
				erase.eraseId,
			);
			const files = await mapBounded(
				plan.blocks,
				PLATFORM_STAGE_CONCURRENCY,
				async (block, _index, stepSignal): Promise<{ path: string; file: PlatformFileReference }> => {
					const file = await this.#folder.stage(
						erase.environmentId,
						encoder.encode(block.text),
						{ mediaType: MEDIA_TYPE, executable: false },
						stepSignal,
					);
					if (file.fileSha256 !== block.fileSha256 || file.bytes !== block.bytes) problem("plan_invalid");
					return { path: block.path, file };
				},
				signal,
			);
			try {
				return stepState(
					await this.#call(
						"qorpera_memory_message_erase_rewrite",
						erase,
						{ p_plan_sha256: plan.planSha256, p_files: files },
						signal,
					),
					erase.eraseId,
				);
			} catch (error) {
				if (attempt > 1 || !(error instanceof ObjectDependencyError) || error.status !== 423) throw error;
			}
		}
	}

	#call(method: EraseRpc, erase: DueErase, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
		return this.#options.authority.publisher(
			method,
			{ p_environment_id: erase.environmentId, p_erase_id: erase.eraseId, ...args },
			signal,
		);
	}
}
