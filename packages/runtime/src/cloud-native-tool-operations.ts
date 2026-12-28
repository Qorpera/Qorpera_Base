import { createHash, randomUUID } from "node:crypto";
import { isRecord, type JsonValue, parseUuid, UUID_ANY_CASE_PATTERN as UUID } from "@qorpera/contracts";
import { CloudControlRpcRefused } from "./cloud-control-errors.ts";
import {
	CLOUD_RUN_ROW_WRITE_MS,
	type CloudNativeToolBinding,
	type CloudNativeToolIdentity,
	type CloudNativeToolRun,
	cloudToolRequest,
} from "./cloud-native-tool-authority.ts";
import {
	CloudToolAuthorizeRefusal,
	type CloudToolContent,
	CloudToolOutcomeUnknown,
	CloudToolRefusal,
	cloudToolJsonText,
} from "./cloud-native-tool-boundary.ts";
import type { BeginCloudRunnerOperationInput } from "./cloud-runner-broker.ts";
import {
	CloudRuntimeDiagnosticError,
	type CloudRuntimeErrorCategory,
	type CloudRuntimeObservationSpan,
	cloudRuntimeErrorCategory,
} from "./cloud-runtime-observability.ts";

class RefusedBeforeReceipt extends Error {
	readonly refusal: CloudToolAuthorizeRefusal;
	constructor(refusal: CloudToolAuthorizeRefusal) {
		super("Cloud tool operation refused before its receipt");
		this.refusal = refusal;
	}
}

class RefusedBegin extends Error {
	readonly refused: CloudControlRpcRefused;
	readonly reason: string;
	constructor(refused: CloudControlRpcRefused, reason: string) {
		super("Cloud tool receipt begin refused");
		this.refused = refused;
		this.reason = reason;
	}
}

const BEGIN_REFUSED_AFTER_LOOKUP: ReadonlyMap<string, string> = new Map([
	[
		"run has an unresolved operation",
		"An earlier change in this run has an unconfirmed outcome, so this run cannot start another change; this call started nothing",
	],
	["run operation budget is exhausted", "The database refused to start this call, so this call started nothing"],
]);

class SettledOutcomeUnknown extends Error {
	readonly receiptId: string;
	constructor(receiptId: string) {
		super("Cloud tool receipt outcome is unknown");
		this.receiptId = receiptId;
	}
}

export class CloudToolOperationSettled extends Error {
	readonly receiptId: string;
	readonly refusal: CloudToolRefusal;
	constructor(receiptId: string, refusal: CloudToolRefusal) {
		super("Cloud tool operation settled without an effect");
		this.receiptId = receiptId;
		this.refusal = refusal;
	}
}

export async function observedCloudToolAuthority(
	observation: CloudRuntimeObservationSpan | undefined,
	check: () => Promise<void>,
	signal: AbortSignal,
): Promise<void> {
	const span = observation?.child("context_authority");
	try {
		await check();
		span?.finish("succeeded");
	} catch (error) {
		if (authorityTimedOut(error, signal)) span?.finish("unconfirmed", { errorCategory: "timeout" });
		else span?.finish("denied", { errorCategory: "authority_unavailable" });
		throw error;
	}
}

function authorityTimedOut(error: unknown, signal: AbortSignal): boolean {
	let current = error;
	for (let depth = 0; depth < 8 && current instanceof Error; depth++) {
		if (current.name === "TimeoutError") return true;
		if (current instanceof CloudRuntimeDiagnosticError && current.category === "timeout") return true;
		current = current.cause;
	}
	return signal.aborted && signal.reason instanceof Error && signal.reason.name === "TimeoutError";
}

const OPERATION_SCHEMA = "qorpera.cloud-tool-operation/v2";
const RESULT_SCHEMA = "qorpera.cloud-tool-operation-result/v1";
const OPERATION_AUTHORITY_FRESH_MS = 2_000;
export const CLOUD_NATIVE_TOOL_REMEMBERED_OPERATIONS = 65_536;

export function cloudNativeToolOperationEnvelope(
	identity: CloudNativeToolIdentity,
	operation: CloudNativeToolOperation,
): string {
	const principals = Object.fromEntries(
		Object.entries(identity).filter(
			([key]) =>
				![
					"assignmentId",
					"runnerId",
					"leaseId",
					"sponsorVersion",
					"providerConnectionId",
					"providerConnectionVersion",
				].includes(key),
		),
	);
	return cloudToolJsonText({ schema: OPERATION_SCHEMA, principals, operation });
}

export interface CloudNativeToolOperationControlPlane {
	beginToolOperation(
		binding: CloudNativeToolBinding,
		input: BeginCloudRunnerOperationInput,
		signal: AbortSignal,
	): Promise<unknown>;
	completeToolOperation(
		binding: CloudNativeToolBinding,
		input: CompleteToolOperationInput,
		signal: AbortSignal,
	): Promise<unknown>;
	completeFolderToolOperation?(
		binding: CloudNativeToolBinding,
		input: CompleteFolderToolOperationInput,
		signal: AbortSignal,
	): Promise<unknown>;
}

export interface CompleteToolOperationInput {
	receiptId: string;
	inputSha256: string;
	result: JsonValue;
}

export interface CompleteFolderToolOperationInput {
	receiptId: string;
	inputSha256: string;
	result: JsonValue;
	folderCommitId: string;
}

export interface CloudNativeToolOperation {
	readonly tool: string;
	readonly toolVersion: string;
	readonly logicalOperationKey: string;
	readonly arguments: JsonValue;
	readonly target: { [key: string]: JsonValue };
	readonly requiresCompanyRevision: boolean;
}

export interface CloudNativeToolOperationOutput {
	content: CloudToolContent;
	folderCommitId?: string;
	proposed?: true;
}

interface ConfirmedOperationResult {
	content: CloudToolContent;
	receiptId: string;
	outcome: "succeeded" | "proposed" | "replayed";
	parked?: true;
}

function receiptObject(value: unknown): Record<string, unknown> {
	if (!isRecord(value)) throw new Error("Invalid tool operation receipt");
	return value;
}

function freeze(value: JsonValue): void {
	if (value && typeof value === "object") {
		for (const child of Object.values(value)) freeze(child);
		Object.freeze(value);
	}
}

export class CloudNativeToolOperations {
	readonly #run: CloudNativeToolRun;
	readonly #control: CloudNativeToolOperationControlPlane;
	readonly #operations = new Map<
		string,
		{ digest: string; result: Promise<ConfirmedOperationResult>; receipt: { id: string | null } }
	>();
	readonly #remembered: number;
	#pending: Promise<void> = Promise.resolve();

	constructor(
		run: CloudNativeToolRun,
		control: CloudNativeToolOperationControlPlane,
		options: { rememberedOperations?: number } = {},
	) {
		const remembered = options.rememberedOperations ?? CLOUD_NATIVE_TOOL_REMEMBERED_OPERATIONS;
		if (!Number.isSafeInteger(remembered) || remembered < 1 || remembered > CLOUD_NATIVE_TOOL_REMEMBERED_OPERATIONS)
			throw new Error("Invalid remembered operation count");
		this.#run = run;
		this.#control = control;
		this.#remembered = remembered;
	}

	get completesFolderCommits(): boolean {
		return this.#control.completeFolderToolOperation !== undefined;
	}

	async execute(options: {
		operation: CloudNativeToolOperation;
		authorize: (
			operation: CloudNativeToolOperation,
			identity: CloudNativeToolIdentity,
			signal: AbortSignal,
		) => Promise<void>;
		perform: (
			operation: CloudNativeToolOperation,
			context: {
				identity: CloudNativeToolIdentity;
				receiptId: string;
				inputSha256: string;
				idempotencyKey: string;
				signal: AbortSignal;
			},
		) => Promise<CloudNativeToolOperationOutput>;
		refused?: (content: CloudToolContent) => CloudRuntimeErrorCategory | undefined;
		performMs?: number;
		signal: AbortSignal;
		observation?: CloudRuntimeObservationSpan;
	}): Promise<CloudToolContent> {
		const signal = AbortSignal.any([options.signal, this.#run.signal]);
		const { authorize, perform } = options;
		const serialized = cloudToolJsonText(options.operation);
		const operation = receiptObject(JSON.parse(serialized)) as unknown as CloudNativeToolOperation;
		if (
			Object.keys(operation).sort().join() !==
				"arguments,logicalOperationKey,requiresCompanyRevision,target,tool,toolVersion" ||
			typeof operation.tool !== "string" ||
			!/^[a-z][a-z0-9_]{0,63}$/.test(operation.tool) ||
			typeof operation.toolVersion !== "string" ||
			!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(operation.toolVersion) ||
			typeof operation.logicalOperationKey !== "string" ||
			!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,191}$/.test(operation.logicalOperationKey) ||
			typeof operation.requiresCompanyRevision !== "boolean" ||
			Object.keys(receiptObject(operation.target)).length === 0
		)
			throw new Error("Invalid cloud tool operation");
		freeze(operation as unknown as JsonValue);
		const digest = createHash("sha256")
			.update(cloudNativeToolOperationEnvelope(this.#run.identity, operation))
			.digest("hex");
		const key = `${operation.tool}:${operation.logicalOperationKey}`;
		if (key.length > 256) throw new Error("Invalid cloud tool operation key");
		const previous = this.#operations.get(key);
		if (previous && previous.digest !== digest) throw new Error("Cloud tool operation key is bound to other work");
		if (!previous && this.#operations.size >= this.#remembered) {
			const oldest = this.#operations.keys().next().value;
			if (oldest !== undefined) this.#operations.delete(oldest);
		}
		const receipt = previous?.receipt ?? { id: null };
		const result =
			previous?.result ??
			this.#pending.then(async (): Promise<ConfirmedOperationResult> => {
				await observedCloudToolAuthority(
					options.observation,
					async () => {
						// WHY: Boundary just checked live authority and beginToolOperation re-verifies in SQL; skip duplicate RPC within 2 s.
						await this.#run.assertFresh(signal, OPERATION_AUTHORITY_FRESH_MS);
						await cloudToolRequest(
							(requestSignal) => authorize(operation, this.#run.identity, requestSignal),
							signal,
						).catch((error: unknown) => {
							throw error instanceof CloudToolAuthorizeRefusal ? new RefusedBeforeReceipt(error) : error;
						});
					},
					signal,
				);
				const receiptId = randomUUID();
				const idempotencyKey = createHash("sha256")
					.update(JSON.stringify([OPERATION_SCHEMA, this.#run.identity.runId, key]))
					.digest("hex");
				let sent = 0;
				const beginRetry = await this.#run
					.retry(
						(requestSignal) => {
							sent += 1;
							return this.#control.beginToolOperation(
								this.#run.binding,
								{
									receiptId,
									logicalOperationKey: key,
									operationKind: "cloud_tool",
									inputSha256: digest,
									downstreamIdempotencyKey: idempotencyKey,
									requiresCompanyRevision: operation.requiresCompanyRevision,
								},
								requestSignal,
							);
						},
						signal,
						CLOUD_RUN_ROW_WRITE_MS,
						CLOUD_RUN_ROW_WRITE_MS,
					)
					.catch((error: unknown) => {
						if (error instanceof CloudControlRpcRefused && error.code === "55000" && sent === 1) {
							const reason = BEGIN_REFUSED_AFTER_LOOKUP.get(error.detail);
							if (reason !== undefined) throw new RefusedBegin(error, reason);
						}
						throw error;
					});
				const begun = receiptObject(beginRetry.value);
				if (
					begun.run_id !== this.#run.identity.runId ||
					typeof begun.receipt_id !== "string" ||
					!UUID.test(begun.receipt_id) ||
					Object.keys(begun).some(
						(field) =>
							![
								"run_id",
								"receipt_id",
								"state",
								"result",
								"output_snapshot_id",
								"proposal_id",
								"folder_commit_id",
							].includes(field),
					)
				)
					throw new Error("Cloud tool receipt names another run");
				this.#run.markChecked(beginRetry.started);
				if (begun.state === "completed") {
					const revisions = [begun.output_snapshot_id, begun.proposal_id, begun.folder_commit_id].filter(
						(value) => value != null,
					);
					if (
						revisions.some((value) => typeof value !== "string" || !UUID.test(value)) ||
						revisions.length > 1 ||
						(operation.requiresCompanyRevision && revisions.length === 0)
					)
						throw new Error("Cloud tool receipt revision differs");
					const stored = receiptObject(begun.result);
					if (
						stored.schema !== RESULT_SCHEMA ||
						stored.inputSha256 !== digest ||
						Object.keys(stored).sort().join() !== "content,inputSha256,schema"
					)
						throw new Error("Cloud tool receipt result differs");
					const content = receiptObject(stored.content);
					if (
						Object.keys(content).sort().join() !== "kind,value" ||
						(content.kind !== "text" && content.kind !== "json") ||
						(content.kind === "text" && typeof content.value !== "string")
					)
						throw new Error("Invalid cloud tool receipt content");
					cloudToolJsonText(content, 48 * 1024);
					receipt.id = begun.receipt_id;
					return {
						content: structuredClone(content) as unknown as CloudToolContent,
						receiptId: begun.receipt_id,
						outcome: begun.proposal_id ? "proposed" : "replayed",
					};
				}
				if (
					["executing", "ambiguous", "cancelled", "outcome_unknown"].includes(begun.state as string) &&
					begun.result == null &&
					begun.output_snapshot_id == null &&
					begun.proposal_id == null &&
					begun.folder_commit_id == null
				) {
					receipt.id = begun.receipt_id;
					options.observation?.update({ receiptId: receipt.id });
					if (begun.state === "outcome_unknown") throw new SettledOutcomeUnknown(begun.receipt_id);
				}
				if (
					begun.state !== "executing" ||
					begun.receipt_id !== receiptId ||
					begun.result != null ||
					begun.output_snapshot_id != null ||
					begun.proposal_id != null ||
					begun.folder_commit_id != null
				)
					throw new Error("Cloud tool operation requires recovery review");
				// WHY: beginToolOperation just verified live run authority in SQL; avoid a duplicate RPC within 2 s.
				await this.#run.assertFresh(signal, OPERATION_AUTHORITY_FRESH_MS);
				await cloudToolRequest((requestSignal) => authorize(operation, this.#run.identity, requestSignal), signal);
				signal.throwIfAborted();
				const output = await cloudToolRequest(
					(requestSignal) =>
						perform(operation, {
							identity: this.#run.identity,
							receiptId,
							inputSha256: digest,
							idempotencyKey,
							signal: requestSignal,
						}),
					signal,
					options.performMs ?? 30_000,
				);
				signal.throwIfAborted();
				const content = receiptObject(output.content);
				if (
					Object.keys(content).sort().join() !== "kind,value" ||
					(content.kind !== "text" && content.kind !== "json") ||
					(content.kind === "text" && typeof content.value !== "string") ||
					(output.folderCommitId !== undefined &&
						(typeof output.folderCommitId !== "string" || !UUID.test(output.folderCommitId))) ||
					(operation.requiresCompanyRevision && output.folderCommitId === undefined) ||
					(output.folderCommitId !== undefined &&
						(!operation.requiresCompanyRevision || !this.#control.completeFolderToolOperation)) ||
					(output.proposed !== undefined && (output.proposed !== true || output.folderCommitId === undefined))
				)
					throw new Error("Invalid cloud tool operation output");
				const storedResultText = cloudToolJsonText(
					{ schema: RESULT_SCHEMA, inputSha256: digest, content },
					48 * 1024,
				);
				const storedResult = JSON.parse(storedResultText) as JsonValue;
				const folderCommitId =
					output.folderCommitId === undefined ? undefined : parseUuid(output.folderCommitId, "Folder commit id");
				// WHY: complete*ToolOperation re-verifies live run authority in SQL; skip duplicate pre-complete RPC within 2 s.
				await this.#run.assertFresh(signal, OPERATION_AUTHORITY_FRESH_MS);
				const completeRetry = await this.#run.retry(
					(requestSignal) =>
						folderCommitId !== undefined && this.#control.completeFolderToolOperation
							? this.#control.completeFolderToolOperation(
									this.#run.binding,
									{ receiptId, inputSha256: digest, result: storedResult, folderCommitId },
									requestSignal,
								)
							: this.#control.completeToolOperation(
									this.#run.binding,
									{ receiptId, inputSha256: digest, result: storedResult },
									requestSignal,
								),
					signal,
					CLOUD_RUN_ROW_WRITE_MS,
					CLOUD_RUN_ROW_WRITE_MS,
				);
				const completed = receiptObject(completeRetry.value);
				const keys = Object.keys(completed).sort().join();
				if (
					completed.run_id !== this.#run.identity.runId ||
					completed.receipt_id !== receiptId ||
					completed.state !== "completed" ||
					(keys !== "receipt_id,result,run_id,state" &&
						!(
							keys === "folder_commit_id,receipt_id,result,run_id,state" &&
							completed.folder_commit_id === (folderCommitId ?? null)
						)) ||
					(folderCommitId !== undefined && completed.folder_commit_id !== folderCommitId) ||
					cloudToolJsonText(completed.result) !== storedResultText
				)
					throw new Error("Cloud tool completion was not confirmed");
				this.#run.markChecked(completeRetry.started);
				return {
					content: receiptObject(storedResult).content as CloudToolContent,
					receiptId: completed.receipt_id,
					outcome: output.proposed ? "proposed" : "succeeded",
					...(output.proposed ? { parked: true as const } : {}),
				};
			});
		if (!previous) {
			this.#operations.set(key, { digest, result, receipt });
			this.#pending = result.then(
				() => undefined,
				() => undefined,
			);
		}
		try {
			const confirmed = await result;
			const refused = options.refused?.(confirmed.content);
			options.observation?.finish(
				refused ? "denied" : previous && confirmed.outcome === "succeeded" ? "replayed" : confirmed.outcome,
				{
					receiptId: confirmed.receiptId,
					outputBytes: Buffer.byteLength(
						confirmed.content.kind === "text"
							? confirmed.content.value
							: cloudToolJsonText(confirmed.content.value),
					),
					...(refused
						? { errorCategory: refused }
						: confirmed.parked
							? { errorCategory: "protected_path" as const }
							: {}),
				},
			);
			await observedCloudToolAuthority(
				options.observation,
				async () => {
					// WHY: Fresh completion was just verified in SQL and boundary performs the live release check; cached replays still check live.
					if (previous) await this.#run.assertActive(signal);
					else await this.#run.assertFresh(signal, OPERATION_AUTHORITY_FRESH_MS);
					await cloudToolRequest(
						(requestSignal) => authorize(operation, this.#run.identity, requestSignal),
						signal,
					);
				},
				signal,
			);
			return structuredClone(confirmed.content);
		} catch (error) {
			if (error instanceof RefusedBeforeReceipt && receipt.id === null && !signal.aborted) {
				options.observation?.finish("denied", { errorCategory: "authority_unavailable" });
				throw error.refusal;
			}
			if (error instanceof RefusedBegin && receipt.id === null && !signal.aborted) {
				options.observation?.finish("denied", { errorCategory: error.refused.category });
				throw new CloudToolRefusal(error.reason);
			}
			if (
				error instanceof CloudToolOperationSettled &&
				receipt.id !== null &&
				error.receiptId === receipt.id &&
				!signal.aborted
			) {
				options.observation?.finish("failed", { receiptId: receipt.id, errorCategory: "stale_version" });
				throw error.refusal;
			}
			if (
				error instanceof SettledOutcomeUnknown &&
				receipt.id !== null &&
				error.receiptId === receipt.id &&
				!signal.aborted
			) {
				options.observation?.finish("unconfirmed", { receiptId: receipt.id, errorCategory: "ambiguous_effect" });
				throw new CloudToolOutcomeUnknown();
			}
			options.observation?.finish("unconfirmed", {
				receiptId: receipt.id,
				errorCategory: receipt.id ? "ambiguous_effect" : cloudRuntimeErrorCategory(error, signal),
			});
			throw new Error("Cloud tool operation outcome unconfirmed");
		}
	}
}
