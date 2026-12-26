import { randomInt } from "node:crypto";
import { parseCloudCompanyPath } from "@qorpera/cloud-client/company-path-schema";
import type { CloudFileReference } from "@qorpera/cloud-client/node/cloud-object-store";
import { type CloudCodingRepository, POSTGRES_UUID_PATTERN as UUID } from "@qorpera/contracts";
import { withAbortScopes } from "./abort-scope.ts";
import {
	type CloudCompanyPathControl,
	CloudCompanyPathNotText,
	type CloudCompanyPathRpc,
} from "./cloud-company-path-gateway.ts";
import { CloudCompanyFolderRpcError } from "./cloud-company-path-refusal.ts";
import { type EventHookAnswer, type EventHookCreate, isEventHookRefusal } from "./cloud-event-hook-vault.ts";
import {
	type CloudCompanyCodeClaimOverlap,
	type CloudCompanyCodeDescribed,
	type CloudCompanyCodeGitHubSyncAsked,
	type CloudCompanyCodeHistoryPage,
	type CloudCompanyCodeImport,
	type CloudCompanyCodeImportAsked,
	type CloudCompanyCodeImportSource,
	type CloudCompanyCodeLifecycleAnswer,
	type CloudCompanyCodeQueryAsked,
	type CloudCompanyCodeRefusal,
	type CloudCompanyCodeRepositoryStatus,
	type CloudCompanyCodeRequestV2,
	type CloudCompanyCodeUndo,
	CODE_REFUSALS,
	parseCodeClaimOverlaps,
	parseCodeGitHubSyncAnswer,
	parseCodeHistory,
	parseCodeImport,
	parseCodeImportAsked,
	parseCodeLifecycleAnswer,
	parseCodeQueryAnswer,
	parseCodeRepositoryStatus,
	parseCodeRequestV2,
	parseCodeUndoAnswer,
	parseDescribeCodeChangeAnswer,
} from "./cloud-folder-client-code-ops.ts";
import {
	CLOUD_HOOK_REFUSALS,
	type CloudCompanyDataPass,
	type CloudCompanyFolderHookAnswer,
	type CloudCompanyFolderHookRequest,
	type CloudCompanyFolderRunView,
	type CloudCompanyFolderSignedHooks,
	type CloudCompanyNumbersAnswer,
	type CloudCompanyNumbersParam,
	parseCompanyNumbers,
	parseDataPass,
	parseManageHook,
	parseOpenRunView,
	SIGNED_HOOK_MS,
} from "./cloud-folder-client-hooks-data.ts";
import {
	type CloudCompanyFolderProposal,
	type CloudCompanyFolderProposalPage,
	type CloudCompanyFolderProposalUnapplied,
	type CloudCompanyFolderRoutineLogin,
	type CloudCompanyFolderRoutinePage,
	type CloudCompanyFolderTodoPage,
	type CloudCompanyFolderWorker,
	type CloudCompanyFolderWorkerPage,
	type CloudCompanyFolderWorkerRequest,
	CODING_ARCHIVE_REFUSALS,
	CODING_QUESTION_STALE,
	folderWorker,
	PROPOSAL_NOT_OPEN,
	PROPOSAL_STATUSES,
	parseAgentProposals,
	parseAgentRoutines,
	parseAgentTodos,
	parseAgentWorkers,
	parseApplyProposal,
	WAKE_REFUSALS,
} from "./cloud-folder-client-indexes.ts";
import {
	ATTEMPTS,
	type CloudCompanyFolderBytes,
	type CloudCompanyFolderCommitResult,
	type CloudCompanyFolderEntry,
	CloudCompanyFolderError,
	type CloudCompanyFolderFile,
	type CloudCompanyFolderFileEntry,
	type CloudCompanyFolderPage,
	type CloudCompanyFolderReadResult,
	type CloudCompanyFolderRelease,
	type CloudCompanyFolderReleaseResult,
	type CloudCompanyFolderRunActor,
	type CloudCompanyFolderStagedChangeSet,
	type CloudCompanyFolderUnit,
	COMMIT_RETRY,
	checkCommit,
	cloudCompanyFolderFailure,
	cloudCompanyFolderRunActor,
	counter,
	entry,
	folderRecord,
	folderUuid,
	invalid,
	LIST_PAGE,
	MAX_RELEASED,
	MAX_UNITS,
	type PlannedFile,
	plan,
	RECORD_RETRY,
	RELEASE_RETRY,
	RUN_EFFECTS,
	SHA,
	STAGE_CONCURRENCY,
	sha256Hex,
	structured,
	UTF8_TEXT,
	unitNeedsFollowUp,
	unitResult,
} from "./cloud-folder-client-schema.ts";
import {
	type CloudNativeToolBinding,
	type CloudNativeToolIdentity,
	cloudToolRequest,
	parseCloudNativeToolBinding,
} from "./cloud-native-tool-authority.ts";
import { recordCloudRunLogRelease } from "./cloud-run-log.ts";
import { CloudRuntimeDiagnosticError } from "./cloud-runtime-observability.ts";

export type {
	CloudCompanyCodeClaimOverlap,
	CloudCompanyCodeDescribed,
	CloudCompanyCodeGitHubSyncAsked,
	CloudCompanyCodeHistoryPage,
	CloudCompanyCodeImport,
	CloudCompanyCodeImportAsked,
	CloudCompanyCodeImportLook,
	CloudCompanyCodeImportSource,
	CloudCompanyCodeLifecycleAnswer,
	CloudCompanyCodeQueryAsked,
	CloudCompanyCodeRefusal,
	CloudCompanyCodeRepositoryStatus,
	CloudCompanyCodeRequestV2,
	CloudCompanyCodeUndo,
} from "./cloud-folder-client-code-ops.ts";
export {
	CLOUD_HOOK_REFUSALS,
	type CloudCompanyDataPass,
	type CloudCompanyFolderHookAnswer,
	type CloudCompanyFolderHookRequest,
	type CloudCompanyFolderRunView,
	type CloudCompanyFolderSignedHooks,
	type CloudCompanyNumbersAnswer,
	type CloudCompanyNumbersParam,
} from "./cloud-folder-client-hooks-data.ts";
export {
	type CloudCompanyFolderProposal,
	type CloudCompanyFolderProposalPage,
	type CloudCompanyFolderProposalUnapplied,
	type CloudCompanyFolderProposalUnit,
	type CloudCompanyFolderRoutine,
	type CloudCompanyFolderRoutineClaude,
	type CloudCompanyFolderRoutineLogin,
	type CloudCompanyFolderRoutinePage,
	type CloudCompanyFolderTodo,
	type CloudCompanyFolderTodoPage,
	type CloudCompanyFolderWorker,
	type CloudCompanyFolderWorkerPage,
	type CloudCompanyFolderWorkerRequest,
	CODING_ARCHIVE_REFUSALS,
	CODING_QUESTION_STALE,
} from "./cloud-folder-client-indexes.ts";
export {
	type CloudCompanyFolderAuthority,
	type CloudCompanyFolderBytes,
	type CloudCompanyFolderCommitResult,
	type CloudCompanyFolderContent,
	type CloudCompanyFolderEntry,
	CloudCompanyFolderError,
	type CloudCompanyFolderFailure,
	type CloudCompanyFolderFile,
	type CloudCompanyFolderFileEntry,
	type CloudCompanyFolderNewEntry,
	type CloudCompanyFolderOp,
	type CloudCompanyFolderOutcome,
	type CloudCompanyFolderPage,
	type CloudCompanyFolderReadResult,
	type CloudCompanyFolderRelease,
	type CloudCompanyFolderReleaseResult,
	type CloudCompanyFolderRunActor,
	type CloudCompanyFolderStagedChangeSet,
	type CloudCompanyFolderUnit,
	type CloudCompanyFolderUnitResult,
	cloudCompanyFolderFailure,
	cloudCompanyFolderRelease,
	cloudCompanyFolderRunActor,
	sha256Hex,
} from "./cloud-folder-client-schema.ts";

const STAGED = new WeakMap<
	CloudCompanyFolderStagedChangeSet,
	{
		readonly client: CloudCompanyFolderClient;
		readonly units: readonly CloudCompanyFolderUnit[];
		readonly sent: unknown[];
	}
>();

export class CloudCompanyFolderClient {
	readonly #binding: CloudNativeToolBinding;
	readonly #identity: CloudNativeToolIdentity;
	readonly #control: CloudCompanyPathControl;
	readonly #bytes: CloudCompanyFolderBytes;
	readonly #actor: CloudCompanyFolderRunActor;
	readonly #signedHooks: CloudCompanyFolderSignedHooks | undefined;
	readonly #uncertainHooks = new Set<string>();
	readonly #uncertainCode = new Set<string>();

	constructor(options: {
		binding: CloudNativeToolBinding;
		identity: CloudNativeToolIdentity;
		control: CloudCompanyPathControl;
		bytes: CloudCompanyFolderBytes;
		signedHooks?: CloudCompanyFolderSignedHooks;
	}) {
		this.#binding = parseCloudNativeToolBinding(options.binding);
		if (
			Object.entries(this.#binding).some(
				([key, value]) =>
					key !== "credentialCapsuleId" && options.identity[key as keyof CloudNativeToolIdentity] !== value,
			) ||
			!UUID.test(options.identity.companyId) ||
			!UUID.test(options.identity.environmentId)
		)
			throw new Error("Company folder client does not match the admitted run");
		this.#identity = Object.freeze({ ...options.identity });
		this.#control = options.control;
		this.#bytes = options.bytes;
		this.#signedHooks = options.signedHooks;
		this.#actor = cloudCompanyFolderRunActor(this.#binding);
	}

	get actor(): CloudCompanyFolderRunActor {
		return this.#actor;
	}

	#call(method: CloudCompanyPathRpc, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
		const sent = RUN_EFFECTS.has(method)
			? args
			: { p_environment_id: this.#identity.environmentId, p_actor: this.#actor, ...args };
		return cloudToolRequest((requestSignal) => this.#control.call(method, sent, requestSignal), signal);
	}

	async #once(method: CloudCompanyPathRpc, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
		try {
			return await this.#call(method, args, signal);
		} catch (error) {
			throw cloudCompanyFolderFailure(error);
		}
	}

	#retried(
		method: CloudCompanyPathRpc,
		args: Record<string, unknown>,
		retryable: ReadonlySet<string>,
		signal: AbortSignal,
		kept?: (error: CloudCompanyFolderRpcError) => boolean,
	): Promise<unknown> {
		return this.#resent((trySignal) => this.#call(method, args, trySignal), retryable, signal, kept);
	}

	#signedHook(request: EventHookCreate, signal: AbortSignal): Promise<unknown> {
		const hooks = this.#signedHooks;
		if (!hooks) return Promise.reject(new CloudCompanyFolderError("unavailable"));
		return cloudToolRequest(
			async (requestSignal) => {
				let answer: EventHookAnswer;
				try {
					answer = await hooks.eventHook({ binding: this.#binding, request }, requestSignal);
				} catch (error) {
					if (error instanceof CloudRuntimeDiagnosticError) throw error;
					throw new CloudRuntimeDiagnosticError("transport_unavailable", "Cloud tool authority unavailable");
				}
				if (isEventHookRefusal(answer)) throw new CloudCompanyFolderRpcError(answer.code, answer.message);
				return answer;
			},
			signal,
			SIGNED_HOOK_MS,
		);
	}

	async #resent(
		send: (signal: AbortSignal) => Promise<unknown>,
		retryable: ReadonlySet<string>,
		signal: AbortSignal,
		kept?: (error: CloudCompanyFolderRpcError) => boolean,
	): Promise<unknown> {
		let uncertain = false;
		for (let attempt = 1; ; attempt++) {
			if (signal.aborted) {
				if (uncertain) throw new CloudCompanyFolderError("unknown");
				throw new CloudRuntimeDiagnosticError("cancelled", "Cloud tool authority unavailable");
			}
			try {
				return await send(signal);
			} catch (error) {
				if (error instanceof CloudRuntimeDiagnosticError && error.category === "cancelled" && signal.aborted)
					throw new CloudCompanyFolderError("unknown");
				const lost =
					error instanceof CloudRuntimeDiagnosticError &&
					!(error instanceof CloudCompanyFolderRpcError) &&
					(error.category === "timeout" || error.category === "transport_unavailable");
				if (error instanceof CloudCompanyFolderRpcError && kept?.(error))
					throw uncertain ? new CloudCompanyFolderError("unknown") : error;
				if (!lost && !(error instanceof CloudCompanyFolderRpcError && retryable.has(error.code)))
					throw cloudCompanyFolderFailure(error);
				uncertain ||= lost;
				if (attempt === ATTEMPTS) throw new CloudCompanyFolderError(uncertain ? "unknown" : "contended");
				await new Promise((resolve) => setTimeout(resolve, 20 * attempt + randomInt(20)));
			}
		}
	}

	async read(path: string, signal: AbortSignal): Promise<CloudCompanyFolderReadResult> {
		const input = folderRecord(
			await this.#once("qorpera_folder_read", { p_path: parseCloudCompanyPath(path) }, signal),
			["schema", "asOfSeq", "found", "entry"],
		);
		if (input.schema !== "qorpera.folder-read/v1" || typeof input.found !== "boolean") invalid();
		if (!input.found) {
			if (input.entry !== null) invalid();
			return { asOfSeq: counter(input.asOfSeq), entry: null };
		}
		return { asOfSeq: counter(input.asOfSeq), entry: entry(input.entry) };
	}

	async openRunView(signal: AbortSignal): Promise<CloudCompanyFolderRunView> {
		return parseOpenRunView(await this.#once("qorpera_folder_run_view_open", {}, signal));
	}

	async dataPass(database: string | null, signal: AbortSignal, reviewId?: string): Promise<CloudCompanyDataPass> {
		if (database !== null && !/^[a-z][a-z0-9_]{0,39}$/.test(database))
			throw new Error("Invalid company database name");
		if (reviewId !== undefined && (database === null || !UUID.test(reviewId)))
			throw new Error("Invalid approved data pass");
		let value: unknown;
		try {
			if (reviewId === undefined)
				value = await this.#once("qorpera_run_data_pass", { p_database: database }, signal);
			else
				try {
					value = await this.#call(
						"qorpera_run_data_pass_approved",
						{ p_database: database, p_review_id: reviewId },
						signal,
					);
				} catch (error) {
					if (
						error instanceof CloudCompanyFolderRpcError &&
						error.code === "42501" &&
						error.detail.startsWith("DATA_APPROVAL_REQUIRED")
					)
						return { state: "not_approved" };
					throw cloudCompanyFolderFailure(error);
				}
		} catch (error) {
			if (error instanceof CloudCompanyFolderRpcError) {
				if (error.code === "P0002" && error.detail === "Data pass has no such database")
					return { state: "no_database" };
				if (error.code === "54000" && error.detail === "Data pass would keep more than 1,000 files")
					return { state: "too_many_files" };
				if (
					error.code === "54000" &&
					error.detail === "Data pass would look through more than 5,000 folders under data/"
				)
					return { state: "too_many_folders" };
			}
			throw error;
		}
		return parseDataPass(value);
	}

	async companyNumbers(
		question: string,
		params: Readonly<Record<string, CloudCompanyNumbersParam>>,
		signal: AbortSignal,
	): Promise<CloudCompanyNumbersAnswer> {
		if (!/^(?=.{1,60}$)[a-z0-9]+(?:-[a-z0-9]+)*$/.test(question)) throw new Error("Invalid company numbers question");
		let value: unknown;
		try {
			value = await this.#call("qorpera_run_company_numbers", { p_question: question, p_params: params }, signal);
		} catch (error) {
			if (error instanceof CloudCompanyFolderRpcError) {
				const words = error.detail.slice(0, 300);
				if (error.code === "P0002") return { state: "refused", words };
				if (error.code === "22023") return { state: "invalid", words };
				if (error.code === "0A000") return { state: "not_counted", words };
				// WHY: 55000 is otherwise "company work is stopped"; a source the company has not connected is not that.
				if (error.code === "55000" && words.startsWith("Not connected:")) return { state: "not_connected", words };
			}
			throw cloudCompanyFolderFailure(error);
		}
		return parseCompanyNumbers(value);
	}

	async runReceiptExists(logicalOperationKey: string, signal: AbortSignal): Promise<boolean> {
		const answer = await this.#once(
			"qorpera_folder_run_receipt_exists",
			{ p_logical_operation_key: logicalOperationKey },
			signal,
		);
		if (typeof answer !== "boolean") invalid();
		return answer as boolean;
	}

	async agentTodos(
		request: { includeClosed?: boolean; state?: string; search?: string; cursor?: string },
		signal: AbortSignal,
	): Promise<CloudCompanyFolderTodoPage> {
		return parseAgentTodos(await this.#once("qorpera_folder_agent_todos", { p_request: request }, signal));
	}

	async agentWorkers(
		request: {
			readonly todoKey: string;
			readonly workerKey?: string;
			readonly state?: string;
			readonly search?: string;
			readonly cursor?: string;
		},
		signal: AbortSignal,
	): Promise<CloudCompanyFolderWorkerPage> {
		return parseAgentWorkers(
			await this.#once("qorpera_folder_agent_workers", { p_request: request }, signal),
			request.todoKey,
		);
	}

	async cancelWorker(
		request: { readonly folder: string; readonly operationKey: string },
		signal: AbortSignal,
	): Promise<{ readonly receiptId: string; readonly worker: CloudCompanyFolderWorker }> {
		const input = folderRecord(
			await this.#retried(
				"qorpera_folder_cancel_agent_worker",
				{ p_binding: this.#binding, p_request: { folder: request.folder, operationKey: request.operationKey } },
				RELEASE_RETRY,
				signal,
				(error) => error.code === "P0002" || (error.code === "55000" && error.detail === CODING_QUESTION_STALE),
			),
			["schema", "runId", "receiptId", "action", "folder", "worker"],
		);
		if (
			input.schema !== "qorpera.agent-worker-receipt/v1" ||
			input.runId !== this.#identity.runId ||
			input.action !== "cancel" ||
			input.folder !== request.folder
		)
			invalid();
		return {
			receiptId: folderUuid(input.receiptId),
			worker: folderWorker({ ...(input.worker as Record<string, unknown>), folder: request.folder }),
		};
	}

	async manageHook(
		request: CloudCompanyFolderHookRequest,
		signal: AbortSignal,
	): Promise<CloudCompanyFolderHookAnswer> {
		const refusal = (error: unknown) =>
			error instanceof CloudCompanyFolderRpcError
				? CLOUD_HOOK_REFUSALS.get(`${error.code} ${error.detail}`)
				: undefined;
		const kept = (error: CloudCompanyFolderRpcError) => refusal(error) !== undefined;
		const signed = request.action === "create" && request.kind === "hook" && "proof" in request ? request : undefined;
		if (signed && !this.#signedHooks) throw new CloudCompanyFolderError("unavailable");
		try {
			const raw = await (signed
				? this.#resent((trySignal) => this.#signedHook(signed, trySignal), RELEASE_RETRY, signal, kept)
				: this.#retried(
						"qorpera_folder_manage_hook",
						{ p_binding: this.#binding, p_request: request },
						RELEASE_RETRY,
						signal,
						kept,
					));
			return parseManageHook(raw, request, signed, this.#identity);
		} catch (error) {
			const refused = refusal(error);
			if (refused !== undefined && !this.#uncertainHooks.has(request.operationKey)) return { refused };
			this.#uncertainHooks.add(request.operationKey);
			throw refused === undefined ? error : new CloudCompanyFolderError("unknown");
		}
	}

	async archiveCodingWorker(
		request: { readonly folder: string; readonly operationKey: string },
		signal: AbortSignal,
	): Promise<{
		readonly receiptId: string;
		readonly archived: boolean;
		readonly phase: string;
		readonly worker: CloudCompanyFolderWorker;
	}> {
		const input = folderRecord(
			await this.#retried(
				"qorpera_folder_archive_coding_worker",
				{ p_binding: this.#binding, p_request: { folder: request.folder, operationKey: request.operationKey } },
				RELEASE_RETRY,
				signal,
				(error) => error.code === "P0002" || CODING_ARCHIVE_REFUSALS.get(error.detail) === error.code,
			),
			["schema", "runId", "receiptId", "action", "folder", "archived", "worker", "phase"],
		);
		if (
			input.schema !== "qorpera.agent-worker-receipt/v1" ||
			input.runId !== this.#identity.runId ||
			input.action !== "archive" ||
			input.folder !== request.folder ||
			typeof input.archived !== "boolean" ||
			typeof input.phase !== "string"
		)
			invalid();
		return {
			receiptId: folderUuid(input.receiptId),
			archived: input.archived,
			phase: input.phase,
			worker: folderWorker({ ...(input.worker as Record<string, unknown>), folder: request.folder }),
		};
	}

	async #codeEffect<T>(
		method:
			| "qorpera_folder_request_code_undo_v2"
			| "qorpera_folder_code_lifecycle"
			| "qorpera_folder_code_github_sync"
			| "qorpera_folder_describe_code_change"
			| "qorpera_folder_request_code_import",
		request: { readonly operationKey: string } & Readonly<Record<string, unknown>>,
		signal: AbortSignal,
		read: (answer: unknown) => T,
	): Promise<T | { readonly state: "refused"; readonly reason: CloudCompanyCodeRefusal }> {
		const refusal = (error: unknown) =>
			error instanceof CloudCompanyFolderRpcError ? CODE_REFUSALS.get(`${error.code} ${error.detail}`) : undefined;
		try {
			return read(
				await this.#retried(
					method,
					{ p_binding: this.#binding, p_request: request },
					RELEASE_RETRY,
					signal,
					(error) => refusal(error) !== undefined,
				),
			);
		} catch (error) {
			const reason = refusal(error);
			if (reason !== undefined && !this.#uncertainCode.has(request.operationKey))
				return { state: "refused", reason };
			this.#uncertainCode.add(request.operationKey);
			throw reason === undefined ? error : new CloudCompanyFolderError("unknown");
		}
	}

	async requestCodeUndoV2(
		request: {
			readonly operationKey: string;
			readonly owner: string;
			readonly name: string;
			readonly change?: number;
			readonly toChange?: number;
			readonly changes?: readonly number[];
			readonly andLater?: boolean;
			readonly dryRun?: boolean;
			readonly runChecks?: boolean;
			readonly force?: boolean;
			readonly reason: string;
			readonly notice?: string;
		},
		signal: AbortSignal,
	): Promise<CloudCompanyCodeUndo> {
		return this.#codeEffect(
			"qorpera_folder_request_code_undo_v2",
			{
				operationKey: request.operationKey,
				owner: request.owner,
				name: request.name,
				...(request.change === undefined ? {} : { change: request.change }),
				...(request.toChange === undefined ? {} : { toChange: request.toChange }),
				...(request.changes === undefined ? {} : { changes: [...request.changes] }),
				...(request.andLater === undefined ? {} : { andLater: request.andLater }),
				...(request.dryRun === undefined ? {} : { dryRun: request.dryRun }),
				...(request.runChecks === undefined ? {} : { runChecks: request.runChecks }),
				...(request.force === undefined ? {} : { force: request.force }),
				reason: request.reason,
				...(request.notice === undefined ? {} : { notice: request.notice }),
			},
			signal,
			parseCodeUndoAnswer,
		);
	}

	async codeRequestV2(requestId: string, signal: AbortSignal): Promise<CloudCompanyCodeRequestV2> {
		return parseCodeRequestV2(
			await this.#once(
				"qorpera_folder_code_request_v2",
				{ p_binding: this.#binding, p_request_id: folderUuid(requestId) },
				signal,
			),
			requestId,
		);
	}

	async codeRepositoryStatus(
		owner: string,
		name: string,
		signal: AbortSignal,
	): Promise<CloudCompanyCodeRepositoryStatus> {
		return parseCodeRepositoryStatus(
			await this.#once(
				"qorpera_folder_code_status",
				{ p_binding: this.#binding, p_owner: owner, p_name: name },
				signal,
			),
		);
	}

	async codeClaimOverlaps(
		request: {
			readonly repository: CloudCodingRepository;
			readonly claimedPaths: readonly string[];
			readonly excludeWorkerId?: string;
		},
		signal: AbortSignal,
	): Promise<readonly CloudCompanyCodeClaimOverlap[]> {
		return parseCodeClaimOverlaps(
			await this.#once(
				"qorpera_folder_code_claim_overlaps",
				{
					p_binding: this.#binding,
					p_request: {
						repository: request.repository,
						claimedPaths: [...request.claimedPaths],
						...(request.excludeWorkerId === undefined ? {} : { excludeWorkerId: request.excludeWorkerId }),
					},
				},
				signal,
			),
		);
	}

	async codeHistory(
		request: {
			readonly owner: string;
			readonly name: string;
			readonly state?: string;
			readonly workerId?: string;
			readonly path?: string;
			readonly cursor?: number;
			readonly limit?: number;
		},
		signal: AbortSignal,
	): Promise<CloudCompanyCodeHistoryPage> {
		return parseCodeHistory(
			await this.#once(
				"qorpera_folder_code_history",
				{
					p_binding: this.#binding,
					p_request: {
						owner: request.owner,
						name: request.name,
						...(request.state === undefined ? {} : { state: request.state }),
						...(request.workerId === undefined ? {} : { workerId: request.workerId }),
						...(request.path === undefined ? {} : { path: request.path }),
						...(request.cursor === undefined ? {} : { cursor: request.cursor }),
						...(request.limit === undefined ? {} : { limit: request.limit }),
					},
				},
				signal,
			),
		);
	}

	async codeQuery(request: Record<string, unknown>, signal: AbortSignal): Promise<CloudCompanyCodeQueryAsked> {
		const refusal = (error: unknown): CloudCompanyCodeRefusal | undefined =>
			error instanceof CloudCompanyFolderRpcError ? CODE_REFUSALS.get(`${error.code} ${error.detail}`) : undefined;
		try {
			return parseCodeQueryAnswer(
				await this.#once("qorpera_folder_code_query", { p_binding: this.#binding, p_request: request }, signal),
			);
		} catch (error) {
			const reason = refusal(error);
			if (reason !== undefined) return { state: "refused", reason };
			throw error;
		}
	}

	async codeLifecycle(
		request: Record<string, unknown> & { readonly operationKey: string },
		signal: AbortSignal,
	): Promise<CloudCompanyCodeLifecycleAnswer> {
		return this.#codeEffect("qorpera_folder_code_lifecycle", request, signal, parseCodeLifecycleAnswer);
	}

	async codeGitHubSync(
		request: Record<string, unknown> & { readonly operationKey: string },
		signal: AbortSignal,
	): Promise<CloudCompanyCodeGitHubSyncAsked> {
		return this.#codeEffect("qorpera_folder_code_github_sync", request, signal, parseCodeGitHubSyncAnswer);
	}

	async describeCodeChange(
		request: {
			readonly operationKey: string;
			readonly owner: string;
			readonly name: string;
			readonly change: number;
			readonly notice?: string;
			readonly picture?: string;
		},
		signal: AbortSignal,
	): Promise<CloudCompanyCodeDescribed> {
		return this.#codeEffect(
			"qorpera_folder_describe_code_change",
			{
				operationKey: request.operationKey,
				owner: request.owner,
				name: request.name,
				change: request.change,
				...(request.notice === undefined ? {} : { notice: request.notice }),
				...(request.picture === undefined ? {} : { picture: request.picture }),
			},
			signal,
			(answer) => parseDescribeCodeChangeAnswer(answer, request.change),
		);
	}

	async requestCodeImport(
		request: {
			readonly operationKey: string;
			readonly owner: string;
			readonly name: string;
			readonly from: CloudCompanyCodeImportSource;
			readonly look: boolean;
		},
		signal: AbortSignal,
	): Promise<CloudCompanyCodeImportAsked> {
		const from = request.from;
		const branch = from.branch === undefined ? {} : { branch: from.branch };
		return this.#codeEffect(
			"qorpera_folder_request_code_import",
			{
				operationKey: request.operationKey,
				owner: request.owner,
				name: request.name,
				from: "github" in from ? { github: from.github, ...branch } : { file: from.file, ...branch },
				look: request.look,
			},
			signal,
			parseCodeImportAsked,
		);
	}

	async codeImport(requestId: string, signal: AbortSignal): Promise<CloudCompanyCodeImport> {
		return parseCodeImport(
			await this.#once(
				"qorpera_folder_code_import",
				{ p_binding: this.#binding, p_request_id: folderUuid(requestId) },
				signal,
			),
			requestId,
		);
	}

	async agentRoutines(
		request: { routineKey?: string; cursor?: string },
		signal: AbortSignal,
	): Promise<CloudCompanyFolderRoutinePage> {
		return parseAgentRoutines(
			await this.#once("qorpera_folder_agent_routines", { p_request: request }, signal),
			request.routineKey,
		);
	}

	async prepareRoutineLogin(signal: AbortSignal): Promise<CloudCompanyFolderRoutineLogin> {
		let value: unknown;
		try {
			value = await this.#retried(
				"qorpera_prepare_routine_login",
				{ p_binding: this.#binding },
				RECORD_RETRY,
				signal,
				(error) => error.code === "55000" && WAKE_REFUSALS.has(error.detail),
			);
		} catch (error) {
			const refused = error instanceof CloudCompanyFolderRpcError ? WAKE_REFUSALS.get(error.detail) : undefined;
			if (refused) return { refused };
			throw error;
		}
		const input = folderRecord(value, ["schema", "runId", "login"]);
		if (input.schema !== "qorpera.routine-login/v1" || input.runId !== this.#binding.runId) invalid();
		if (input.login === null) return { login: null };
		const login = folderRecord(input.login, ["bindingId", "version"]);
		return { login: { bindingId: folderUuid(login.bindingId), version: counter(login.version) } };
	}

	async agentProposals(request: { cursor?: string }, signal: AbortSignal): Promise<CloudCompanyFolderProposalPage> {
		return parseAgentProposals(await this.#once("qorpera_folder_agent_proposals", { p_request: request }, signal));
	}

	async recordProposalReview(
		approval: { readonly actionReviewId: string; readonly argumentSha256: string },
		proposal: Pick<CloudCompanyFolderProposal, "proposalId" | "unitCount">,
		signal: AbortSignal,
	): Promise<string | null> {
		if (!UUID.test(approval.actionReviewId) || !SHA.test(approval.argumentSha256) || !UUID.test(proposal.proposalId))
			throw new Error("Invalid action review");
		const notOpen = (error: unknown) =>
			error instanceof CloudCompanyFolderRpcError && error.code === "42501" && error.detail === PROPOSAL_NOT_OPEN;
		let value: unknown;
		try {
			value = await this.#retried(
				"qorpera_folder_record_review",
				{
					p_binding: this.#binding,
					p_request: {
						actionReviewId: approval.actionReviewId,
						tool: "apply_proposal",
						argumentSha256: approval.argumentSha256,
						proposalId: proposal.proposalId,
					},
				},
				RECORD_RETRY,
				signal,
				notOpen,
			);
		} catch (error) {
			if (notOpen(error)) return null;
			throw error;
		}
		const input = folderRecord(value, ["schema", "reviewId", "approvedBy", "units"]);
		if (
			input.schema !== "qorpera.folder-review/v1" ||
			input.units !== proposal.unitCount ||
			(input.approvedBy !== null && (typeof input.approvedBy !== "string" || !UUID.test(input.approvedBy)))
		)
			invalid();
		return folderUuid(input.reviewId);
	}

	async applyProposal(
		operationKey: string,
		proposal: Pick<CloudCompanyFolderProposal, "proposalId" | "unitCount" | "units">,
		options: { readonly reviewId: string; readonly receiptId: string },
		signal: AbortSignal,
	): Promise<CloudCompanyFolderCommitResult | CloudCompanyFolderProposalUnapplied> {
		checkCommit(operationKey, options);
		if (!UUID.test(proposal.proposalId)) throw new Error("Invalid Company folder proposal");
		const answer = await this.#retried(
			"qorpera_folder_apply_proposal",
			{
				p_operation_key: operationKey,
				p_proposal_id: proposal.proposalId,
				p_review_id: options.reviewId,
				p_receipt_id: options.receiptId,
			},
			COMMIT_RETRY,
			signal,
		);
		return parseApplyProposal(answer, proposal, options.receiptId);
	}

	async closeProposal(
		proposalId: string,
		actionReviewId: string | undefined,
		signal: AbortSignal,
	): Promise<(typeof PROPOSAL_STATUSES)[number] | null> {
		if (!UUID.test(proposalId) || (actionReviewId !== undefined && !UUID.test(actionReviewId)))
			throw new Error("Invalid Company folder proposal");
		const unavailable = (error: unknown) => error instanceof CloudCompanyFolderRpcError && error.code === "P0002";
		let value: unknown;
		try {
			value = await this.#retried(
				"qorpera_folder_close_proposal",
				{
					p_binding: this.#binding,
					p_request: { proposalId, ...(actionReviewId === undefined ? {} : { actionReviewId }) },
				},
				RECORD_RETRY,
				signal,
				unavailable,
			);
		} catch (error) {
			if (unavailable(error)) return null;
			throw error;
		}
		const input = folderRecord(value, ["schema", "proposalId", "status"]);
		if (
			input.schema !== "qorpera.folder-proposal/v1" ||
			input.proposalId !== proposalId ||
			!PROPOSAL_STATUSES.includes(input.status as (typeof PROPOSAL_STATUSES)[number])
		)
			invalid();
		return input.status as (typeof PROPOSAL_STATUSES)[number];
	}

	async noteInterfaceChanges(signal: AbortSignal): Promise<number> {
		const value = await this.#retried(
			"qorpera_folder_note_interface_changes",
			{ p_binding: this.#binding, p_request: {} },
			RECORD_RETRY,
			signal,
		);
		const input = folderRecord(value, ["schema", "noted"]);
		if (
			input.schema !== "qorpera.interface-change-notes/v1" ||
			!Number.isSafeInteger(input.noted) ||
			(input.noted as number) < 0
		)
			invalid();
		return input.noted as number;
	}

	async readText(
		path: string,
		maxBytes: number,
		signal: AbortSignal,
	): Promise<{ entry: CloudCompanyFolderFileEntry; text: string } | null> {
		if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error("Invalid Company folder text bound");
		const { entry: found } = await this.read(path, signal);
		if (!found) return null;
		if (found.kind === "symlink") throw new CloudCompanyPathNotText("Company folder path is a link");
		if (found.kind !== "file") throw new CloudCompanyPathNotText("Company folder path is a folder");
		if (found.file.bytes > maxBytes)
			throw new CloudCompanyPathNotText("Company folder file is larger than text here");
		const bytes = await this.#bytes.get(found.file, signal);
		// WHY: HttpCloudCompanyFolderBytes.get already verified sha256Hex(bytes) === found.file.fileSha256; skip rehashing.
		if (
			bytes.byteLength !== found.file.bytes ||
			(!this.#bytes.verifiesBytes && sha256Hex(bytes) !== found.file.fileSha256)
		)
			throw new CloudRuntimeDiagnosticError("invalid_response", "Company folder bytes do not match their entry");
		let text: string;
		try {
			text = UTF8_TEXT.decode(bytes);
		} catch {
			throw new CloudCompanyPathNotText("Company folder file is not UTF-8 text");
		}
		return { entry: found, text };
	}

	async readRange(
		file: CloudCompanyFolderFileEntry,
		offset: number,
		length: number,
		signal: AbortSignal,
	): Promise<Uint8Array> {
		if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0)
			throw new Error("Invalid Company folder byte range");
		const expected = Math.max(0, Math.min(file.file.bytes, offset + length) - offset);
		const bytes = await this.#bytes.range(file.file, offset, length, signal);
		if (bytes.byteLength !== expected)
			throw new CloudRuntimeDiagnosticError("invalid_response", "Company folder bytes do not match their entry");
		return bytes;
	}

	async list(
		parent: string,
		options: { after?: string; limit?: number; recursive?: boolean },
		signal: AbortSignal,
	): Promise<CloudCompanyFolderPage> {
		const limit = options.limit ?? LIST_PAGE;
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > LIST_PAGE)
			throw new Error("Invalid Company folder page");
		const input = folderRecord(
			await this.#once(
				"qorpera_folder_list",
				{
					p_parent: parseCloudCompanyPath(parent, true),
					p_after: options.after === undefined ? null : parseCloudCompanyPath(options.after),
					p_limit: limit,
					p_recursive: options.recursive ?? false,
				},
				signal,
			),
			["schema", "asOfSeq", "entries", "next"],
		);
		if (
			input.schema !== "qorpera.folder-list/v1" ||
			!Array.isArray(input.entries) ||
			input.entries.length > limit ||
			(input.next !== null && typeof input.next !== "string") ||
			(input.next !== null && input.entries.length !== limit)
		)
			invalid();
		return {
			asOfSeq: counter(input.asOfSeq),
			entries: input.entries.map(entry),
			next: input.next as string | null,
		};
	}

	async listAll(
		parent: string,
		options: { recursive?: boolean; maxEntries: number },
		signal: AbortSignal,
	): Promise<{ asOfSeq: number; entries: CloudCompanyFolderEntry[] }> {
		if (!Number.isSafeInteger(options.maxEntries) || options.maxEntries < 1)
			throw new Error("Invalid Company folder listing bound");
		const entries: CloudCompanyFolderEntry[] = [];
		let asOfSeq: number | null = null;
		let after: string | undefined;
		for (;;) {
			const page = await this.list(parent, { after, recursive: options.recursive }, signal);
			asOfSeq ??= page.asOfSeq;
			entries.push(...page.entries);
			if (entries.length > options.maxEntries)
				throw new Error("Company folder listing has more entries than its bound");
			if (page.next === null) return { asOfSeq, entries };
			after = page.next;
		}
	}

	async stageBytes(bytes: Uint8Array, mediaType: string, signal: AbortSignal): Promise<CloudFileReference> {
		if (!bytes.byteLength) throw new Error("Cannot stage empty binary file");
		const hash = sha256Hex(bytes);
		return this.#stageUnique({ path: "staged-binary", bytes, mediaType, executable: false }, hash, signal);
	}

	async #stageUnique(file: PlannedFile, hash: string, signal: AbortSignal): Promise<CloudFileReference> {
		const reference = await this.#bytes.put(file.bytes, file.mediaType, file.executable, signal);
		if (
			!SHA.test(reference.manifestSha256) ||
			reference.fileSha256 !== hash ||
			reference.bytes !== file.bytes.byteLength ||
			reference.mediaType !== file.mediaType
		)
			throw new CloudRuntimeDiagnosticError("invalid_response", "Company folder bytes were stored differently");
		return reference;
	}

	async #stageAll(
		groups: readonly (readonly { readonly key: string; readonly hash: string; readonly file: PlannedFile }[])[],
		signal: AbortSignal,
	): Promise<Map<string, CloudFileReference>> {
		const staged = new Map<string, CloudFileReference>();
		if (groups.length === 0) return staged;
		if (groups.length === 1) {
			for (const item of groups[0]!) {
				staged.set(item.key, await this.#stageUnique(item.file, item.hash, signal));
			}
			return staged;
		}
		let cursor = 0;
		if (signal.aborted) {
			for (const item of groups[0]!) {
				staged.set(item.key, await this.#stageUnique(item.file, item.hash, signal));
			}
			cursor = 1;
		}
		const abort = new AbortController();
		let firstError: unknown;
		let failed = false;
		await withAbortScopes([signal, abort.signal], async (stageSignal) => {
			const worker = async (): Promise<void> => {
				while (!failed) {
					const index = cursor++;
					if (index >= groups.length) return;
					for (const item of groups[index]!) {
						if (failed) return;
						try {
							staged.set(item.key, await this.#stageUnique(item.file, item.hash, stageSignal));
						} catch (error) {
							if (!failed) {
								failed = true;
								firstError = error;
								abort.abort();
							}
							return;
						}
					}
				}
			};
			await Promise.allSettled(
				Array.from({ length: Math.min(STAGE_CONCURRENCY, groups.length - cursor) }, () => worker()),
			);
		});
		if (failed) throw firstError;
		return staged;
	}

	async commit(
		operationKey: string,
		units: readonly CloudCompanyFolderUnit[],
		options: { reviewId?: string; receiptId?: string },
		signal: AbortSignal,
	): Promise<CloudCompanyFolderCommitResult> {
		checkCommit(operationKey, options);
		return this.commitStaged(operationKey, await this.stage(units, signal), options, signal);
	}

	async commitStaged(
		operationKey: string,
		changeSet: CloudCompanyFolderStagedChangeSet,
		options: { reviewId?: string; receiptId?: string },
		signal: AbortSignal,
	): Promise<CloudCompanyFolderCommitResult> {
		return this.#commitStaged("qorpera_folder_commit", {}, operationKey, changeSet, options, signal);
	}

	async workerCommitStaged(
		operationKey: string,
		changeSet: CloudCompanyFolderStagedChangeSet,
		request: CloudCompanyFolderWorkerRequest,
		options: { reviewId?: string; receiptId?: string },
		signal: AbortSignal,
	): Promise<CloudCompanyFolderCommitResult> {
		return this.#commitStaged(
			"qorpera_folder_worker_commit",
			{ p_request: request },
			operationKey,
			changeSet,
			options,
			signal,
		);
	}

	async memoryCommitStaged(
		operationKey: string,
		changeSet: CloudCompanyFolderStagedChangeSet,
		preconditions: {
			readonly runLog: { readonly run: string; readonly path: string };
			readonly runGenerations?: readonly { readonly runId: string; readonly generation: number }[];
		},
		signal: AbortSignal,
	): Promise<CloudCompanyFolderCommitResult> {
		if (preconditions.runLog.run !== this.#actor.runId) throw new Error("Run log belongs to another run");
		const runLog = { run: preconditions.runLog.run, path: parseCloudCompanyPath(preconditions.runLog.path) };
		const runGenerations = preconditions.runGenerations?.map(({ runId, generation }) => {
			if (!UUID.test(runId) || !Number.isSafeInteger(generation) || generation < 0)
				throw new Error("Invalid run log generation");
			return { runId, generation };
		});
		return this.#commitStaged(
			"qorpera_folder_memory_commit",
			{ p_preconditions: { runLog, ...(runGenerations === undefined ? {} : { runGenerations }) } },
			operationKey,
			changeSet,
			{},
			signal,
		);
	}

	async memorySessionCommitStaged(
		operationKey: string,
		changeSet: CloudCompanyFolderStagedChangeSet,
		session: { readonly sessionId: string; readonly generation: number },
		signal: AbortSignal,
	): Promise<CloudCompanyFolderCommitResult> {
		const { sessionId, generation } = session;
		if (!UUID.test(sessionId) || !Number.isSafeInteger(generation) || generation < 0)
			throw new Error("Invalid conversation tree generation");
		return this.#commitStaged(
			"qorpera_folder_memory_commit",
			{ p_preconditions: { sessionGenerations: [{ sessionId, generation }] } },
			operationKey,
			changeSet,
			{},
			signal,
		);
	}

	async #commitStaged(
		method: "qorpera_folder_commit" | "qorpera_folder_worker_commit" | "qorpera_folder_memory_commit",
		extra: Record<string, unknown>,
		operationKey: string,
		changeSet: CloudCompanyFolderStagedChangeSet,
		options: { reviewId?: string; receiptId?: string },
		signal: AbortSignal,
	): Promise<CloudCompanyFolderCommitResult> {
		checkCommit(operationKey, options);
		const { units, sent } = this.#staged(changeSet);
		const input = folderRecord(
			await this.#retried(
				method,
				{
					p_operation_key: operationKey,
					p_units: sent,
					...extra,
					...(options.reviewId === undefined ? {} : { p_review_id: options.reviewId }),
					...(options.receiptId === undefined ? {} : { p_receipt_id: options.receiptId }),
				},
				COMMIT_RETRY,
				signal,
			),
			["schema", "commitId", "seq", "replay", "units"],
		);
		if (
			input.schema !== "qorpera.folder-commit/v1" ||
			typeof input.replay !== "boolean" ||
			!Array.isArray(input.units) ||
			input.units.length !== units.length
		)
			invalid();
		const results = input.units.map((value, index) => unitResult(value, index, units[index]!.op));
		const seq = input.seq === null ? null : counter(input.seq);
		if ((seq === null) !== results.every((unit) => unit.outcome !== "saved")) invalid();
		const commitId = folderUuid(input.commitId);
		if (
			method === "qorpera_folder_commit" &&
			seq !== null &&
			!input.replay &&
			results.some((unit, index) => unit.outcome === "saved" && unitNeedsFollowUp(units[index]!))
		) {
			await this.#kickFollowUps(commitId, signal);
		}
		return { commitId, seq, replay: input.replay, units: results };
	}

	// WHY: Converge runtime hire/archive/vision follow-up marks immediately after commit instead of waiting for the 10s cron backstop.
	async #kickFollowUps(commitId: string, signal: AbortSignal): Promise<void> {
		const deadline = Date.now() + 3_000;
		for (let attempt = 0; attempt < 4; attempt++) {
			const remaining = deadline - Date.now();
			if (signal.aborted || remaining <= 100) return;
			try {
				const answer = await this.#control.call(
					"qorpera_folder_follow_up_run_commit",
					{
						p_environment_id: this.#identity.environmentId,
						p_actor: this.#actor,
						p_commit_id: commitId,
					},
					signal,
					Math.min(remaining, 3_000),
				);
				if (
					!answer ||
					typeof answer !== "object" ||
					Array.isArray(answer) ||
					(answer as Record<string, unknown>).more !== true
				)
					return;
			} catch {
				return;
			}
		}
	}

	async stage(
		units: readonly CloudCompanyFolderUnit[],
		signal: AbortSignal,
	): Promise<CloudCompanyFolderStagedChangeSet> {
		if (!Array.isArray(units) || units.length < 1 || units.length > MAX_UNITS)
			throw new Error("Invalid Company folder change set");
		const plans = units.map(plan);
		const groups: { readonly key: string; readonly hash: string; readonly file: PlannedFile }[][] = [];
		const byHash = new Map<string, { readonly key: string; readonly hash: string; readonly file: PlannedFile }[]>();
		const seen = new Set<string>();
		const fileKeys = new Map<PlannedFile, string>();
		const track = (file: PlannedFile): void => {
			const hash = sha256Hex(file.bytes);
			const key = `${hash}:${file.mediaType}:${file.executable}`;
			fileKeys.set(file, key);
			if (!seen.has(key)) {
				seen.add(key);
				// WHY: Serialize identical-byte files onto one worker so metadata variants do not race on the same file objects.
				let group = byHash.get(hash);
				if (!group) {
					group = [];
					byHash.set(hash, group);
					groups.push(group);
				}
				group.push({ key, hash, file });
			}
		};
		for (const unit of plans) {
			if (unit.op === "write") track(unit.file);
			else if (unit.op === "new_folder") {
				for (const item of unit.contents) {
					if ("file" in item) track(item.file);
				}
			}
		}
		const staged = await this.#stageAll(groups, signal);
		const fileOf = (file: PlannedFile): CloudCompanyFolderFile => {
			const reference = staged.get(fileKeys.get(file)!)!;
			return {
				manifestSha256: reference.manifestSha256,
				fileSha256: reference.fileSha256,
				bytes: reference.bytes,
				mediaType: file.mediaType,
				executable: file.executable,
			};
		};
		const sent: Record<string, unknown>[] = [];
		for (const unit of plans) {
			if (unit.op === "write") {
				const file = fileOf(unit.file);
				const entryValue = structured(unit.file.path, unit.file.bytes);
				sent.push({ ...unit.sql, file, ...(entryValue ? { structured: [entryValue] } : {}) });
			} else if (unit.op === "new_folder") {
				const contents: Record<string, unknown>[] = [];
				const entries: Record<string, unknown>[] = [];
				for (const item of unit.contents) {
					if (!("file" in item)) {
						contents.push({ path: item.path, kind: "folder" });
						continue;
					}
					contents.push({ path: item.path, kind: "file", file: fileOf(item.file) });
					const entryValue = structured(item.file.path, item.file.bytes);
					if (entryValue) entries.push(entryValue);
				}
				sent.push({ ...unit.sql, contents, ...(entries.length ? { structured: entries } : {}) });
			} else sent.push(unit.sql);
		}
		const changeSet: CloudCompanyFolderStagedChangeSet = Object.freeze({ unitCount: units.length });
		STAGED.set(changeSet, { client: this, units: [...units], sent });
		return changeSet;
	}

	#staged(changeSet: CloudCompanyFolderStagedChangeSet): {
		units: readonly CloudCompanyFolderUnit[];
		sent: unknown[];
	} {
		const staged = STAGED.get(changeSet);
		if (staged?.client !== this) throw new Error("Company folder change set was not staged by this client");
		return staged;
	}

	async recordReview(
		approval: { readonly actionReviewId: string; readonly tool: string; readonly argumentSha256: string },
		changeSet: CloudCompanyFolderStagedChangeSet,
		signal: AbortSignal,
	): Promise<string> {
		if (
			!UUID.test(approval.actionReviewId) ||
			!/^[a-z][a-z0-9_]{0,63}$/.test(approval.tool) ||
			!SHA.test(approval.argumentSha256)
		)
			throw new Error("Invalid action review");
		const { sent } = this.#staged(changeSet);
		const input = folderRecord(
			await this.#retried(
				"qorpera_folder_record_review",
				{
					p_binding: this.#binding,
					p_request: {
						actionReviewId: approval.actionReviewId,
						tool: approval.tool,
						argumentSha256: approval.argumentSha256,
						units: sent,
					},
				},
				RECORD_RETRY,
				signal,
			),
			["schema", "reviewId", "approvedBy", "units"],
		);
		if (
			input.schema !== "qorpera.folder-review/v1" ||
			input.units !== sent.length ||
			(input.approvedBy !== null && (typeof input.approvedBy !== "string" || !UUID.test(input.approvedBy)))
		)
			invalid();
		return folderUuid(input.reviewId);
	}

	async release(
		releaseId: string,
		reads: readonly CloudCompanyFolderRelease[],
		outputSha256: string,
		signal: AbortSignal,
	): Promise<CloudCompanyFolderReleaseResult> {
		if (!UUID.test(releaseId) || !SHA.test(outputSha256) || reads.length > MAX_RELEASED)
			throw new Error("Invalid Company folder release");
		const sent = reads.map((read) => {
			if (
				(read.version !== null && !UUID.test(read.version)) ||
				(read.fileSha256 !== undefined && !SHA.test(read.fileSha256))
			)
				throw new Error("Invalid Company folder release");
			return {
				path: parseCloudCompanyPath(read.path),
				version: read.version,
				authority: {
					resourceId: read.authority.resourceId,
					resourceRevision: read.authority.resourceRevision,
					grantId: read.authority.grantId,
					grantRevision: read.authority.grantRevision,
				},
				...(read.fileSha256 === undefined ? {} : { fileSha256: read.fileSha256 }),
			};
		});
		const input = folderRecord(
			await this.#retried(
				"qorpera_folder_record_release",
				{ p_release_id: releaseId, p_reads: sent, p_output_sha256: outputSha256 },
				RELEASE_RETRY,
				signal,
			),
			["schema", "releaseId", "reads", "replay"],
		);
		if (
			input.schema !== "qorpera.folder-release/v1" ||
			input.releaseId !== releaseId ||
			input.reads !== reads.length ||
			typeof input.replay !== "boolean"
		)
			invalid();
		recordCloudRunLogRelease(releaseId, reads);
		return { releaseId, reads: reads.length, replay: input.replay };
	}
}
