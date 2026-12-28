import {
	COMPANY_STATE_PARSER_VERSION,
	isCompanyStateName,
	osRelative,
	parseCompanyStateFile,
	WORKER_TEXT_MAX_BYTES,
	type WorkerResultsFile,
	workerTextHeading,
	workerTextNormal,
	writeWorkerResultsFile,
} from "@qorpera/cloud-client/company-state-files";
import { withDefaultTimeout } from "./abort-scope.ts";
import type { MemberCompanyAuthority } from "./member-company-authority.ts";
import { UUID } from "./native-objects.ts";
import type { FileSystemObjectStore } from "./object-store.ts";
import {
	closedFolderRecord,
	commitReasonCode,
	commitUnitOutcome,
	drainPlatformClaims,
	finishPlatformClaim,
	PlatformFolderWriter,
	platformFolderProblem,
	runPlatformClaimOnce,
	validatePlatformWorkerLease,
} from "./platform-folder-writer.ts";
import type { ObjectGatewayReplication } from "./replication.ts";

const CLAIM_KEYS = [
	"schema",
	"codingWorkerId",
	"environmentId",
	"sequence",
	"generation",
	"attempt",
	"operationKey",
	"path",
	"currentVersion",
	"outcome",
	"reportedAt",
	"summary",
	"needs",
	"pullRequest",
	"options",
	"leaseUntil",
] as const;
const OUTCOMES = new Set(["succeeded", "blocked", "failed"]);
const PULL_REQUEST = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9][0-9]{0,9}$/;
const MEDIA_TYPE = "text/markdown";
const MAX_OPTIONS = 6;
export const CODING_RESULTS_NO_SUMMARY = "The coding session reported no summary.";
export const CODING_RESULTS_UNSHOWN_SUMMARY = "This coding session's report could not be shown here.";
export const CODING_RESULTS_UNSHOWN_NEEDS = "This coding session's question could not be shown here.";

export interface CodingResultsClaim {
	readonly codingWorkerId: string;
	readonly environmentId: string;
	readonly sequence: number;
	readonly generation: number;
	readonly operationKey: string;
	readonly path: string;
	readonly currentVersion: string | null;
	readonly outcome: "succeeded" | "blocked" | "failed";
	readonly reportedAt: string;
	readonly summary: string | null;
	readonly needs: string | null;
	readonly pullRequest: string | null;
	readonly options: readonly string[] | null;
}

const problem = platformFolderProblem;
const encoder = new TextEncoder();
const byteLength = (text: string): number => Buffer.byteLength(text, "utf8");

export function codingResultsOperationKey(codingWorkerId: string, sequence: number, generation: number): string {
	return `coding-results:${codingWorkerId}:${sequence}:${generation}`;
}

function resultsPath(value: unknown): string {
	const parts = typeof value === "string" ? (osRelative(value)?.split("/") ?? []) : [];
	return parts.length === 6 &&
		parts[0] === "agents" &&
		parts[2] === "todos" &&
		parts[5] === "results.md" &&
		[parts[1], parts[3], parts[4]].every((name) => name !== undefined && isCompanyStateName(name))
		? (value as string)
		: problem("claim_invalid");
}

export function parseCodingResultsClaim(value: unknown): CodingResultsClaim | null {
	if (value === null) return null;
	const input = closedFolderRecord(value, CLAIM_KEYS, "claim_invalid");
	const whole = (field: unknown, min: number) =>
		Number.isSafeInteger(field) && (field as number) >= min ? (field as number) : problem("claim_invalid");
	const text = (field: unknown) => (typeof field === "string" ? field : problem("claim_invalid"));
	if (
		input.schema !== "qorpera.coding-results-claim/v1" ||
		typeof input.codingWorkerId !== "string" ||
		!UUID.test(input.codingWorkerId) ||
		typeof input.environmentId !== "string" ||
		!UUID.test(input.environmentId) ||
		(input.currentVersion !== null && !(typeof input.currentVersion === "string" && UUID.test(input.currentVersion)))
	)
		problem("claim_invalid");
	const sequence = whole(input.sequence, 0);
	const generation = whole(input.generation, 1);
	whole(input.attempt, 1);
	text(input.leaseUntil);
	if (input.operationKey !== codingResultsOperationKey(input.codingWorkerId as string, sequence, generation))
		problem("claim_invalid");
	const outcome = text(input.outcome);
	if (!OUTCOMES.has(outcome)) problem("claim_invalid");
	const reportedAt = text(input.reportedAt);
	if (reportedAt.length > 40) problem("claim_invalid");
	if (input.summary !== null) text(input.summary);
	if ((outcome === "blocked") !== (typeof input.needs === "string" && input.needs.trim() !== ""))
		problem("claim_invalid");
	if (input.needs !== null) text(input.needs);
	if (input.pullRequest !== null && !(typeof input.pullRequest === "string" && PULL_REQUEST.test(input.pullRequest)))
		problem("claim_invalid");
	const options = input.options;
	if (
		options !== null &&
		(!Array.isArray(options) ||
			options.length > MAX_OPTIONS ||
			options.some((option) => typeof option !== "string" || option.trim() === ""))
	)
		problem("claim_invalid");
	return {
		codingWorkerId: input.codingWorkerId as string,
		environmentId: input.environmentId as string,
		sequence,
		generation,
		operationKey: input.operationKey as string,
		path: resultsPath(input.path),
		currentVersion: input.currentVersion as string | null,
		outcome: outcome as CodingResultsClaim["outcome"],
		reportedAt,
		summary: input.summary as string | null,
		needs: input.needs as string | null,
		pullRequest: input.pullRequest as string | null,
		options: options as string[] | null,
	};
}

export function codingResultsText(text: string): string {
	return workerTextNormal(text)
		.split("\n")
		.map((line) => (workerTextHeading(line, "worker-results") === null ? line : `#${line}`))
		.join("\n");
}

function within(text: string, max: number): string {
	if (byteLength(text) <= max) return text;
	let end = 0;
	let bytes = 3;
	for (const character of text) {
		const codePoint = character.codePointAt(0)!;
		bytes += codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
		if (bytes > max) break;
		end += character.length;
	}
	return `${text.slice(0, end).trimEnd()}…`;
}

function summaryOf(summary: string | null, pullRequest: string | null): string {
	const suffix = pullRequest === null ? "" : `\n\nPull request: ${pullRequest}`;
	const text = codingResultsText(summary ?? "");
	return `${within(text || CODING_RESULTS_NO_SUMMARY, WORKER_TEXT_MAX_BYTES.summary - byteLength(suffix))}${suffix}`;
}

function needsOf(needs: string, options: readonly string[] | null): string {
	const text = codingResultsText(needs);
	const list = options?.length
		? `\n\nOptions:\n${options.map((option) => `- ${workerTextNormal(option).replace(/\s*\n\s*/g, " ")}`).join("\n")}`
		: "";
	return byteLength(`${text}${list}`) <= WORKER_TEXT_MAX_BYTES.needs
		? `${text}${list}`
		: within(text, WORKER_TEXT_MAX_BYTES.needs);
}

function written(
	file: Omit<WorkerResultsFile, "kind">,
	path: string,
): { text: string; parse: WorkerResultsFile } | null {
	let text: string;
	try {
		text = writeWorkerResultsFile(file);
	} catch {
		return null;
	}
	const parsed = parseCompanyStateFile(path, text);
	return parsed?.ok && parsed.file.kind === "worker-results" ? { text, parse: parsed.file } : null;
}

export function codingResultsFile(claim: CodingResultsClaim): { text: string; parse: WorkerResultsFile } {
	const fields = { outcome: claim.outcome, reportedAt: claim.reportedAt, decision: null, note: null, files: [] };
	return (
		written(
			{
				...fields,
				summary: summaryOf(claim.summary, claim.pullRequest),
				needs: claim.needs === null ? null : needsOf(claim.needs, claim.options),
			},
			claim.path,
		) ??
		written(
			{
				...fields,
				summary: summaryOf(CODING_RESULTS_UNSHOWN_SUMMARY, claim.pullRequest),
				needs: claim.needs === null ? null : CODING_RESULTS_UNSHOWN_NEEDS,
			},
			claim.path,
		) ??
		problem("file_invalid")
	);
}

export interface CodingResultsWriterOptions {
	readonly workerId: string;
	readonly authority: Pick<MemberCompanyAuthority, "publisher">;
	readonly store: Pick<FileSystemObjectStore, "get">;
	readonly replication: Pick<ObjectGatewayReplication, "uploadWithAuthority">;
	readonly leaseSeconds?: number;
}

export class CodingResultsWriter {
	readonly #options: CodingResultsWriterOptions;
	readonly #folder: PlatformFolderWriter;
	readonly #leaseSeconds: number;

	constructor(options: CodingResultsWriterOptions) {
		this.#leaseSeconds = validatePlatformWorkerLease(
			"Coding results writer",
			options.workerId,
			options.leaseSeconds,
			60,
		);
		this.#options = options;
		this.#folder = new PlatformFolderWriter(options);
	}

	writeDue(max = 20, signal?: AbortSignal): Promise<number> {
		return withDefaultTimeout(signal, 30_000, (scoped) =>
			drainPlatformClaims(max, () => this.writeOne(scoped), scoped),
		);
	}

	writeOne(signal?: AbortSignal): Promise<boolean> {
		return withDefaultTimeout(signal, 30_000, (scoped) => this.#writeOne(scoped));
	}

	#writeOne(signal: AbortSignal): Promise<boolean> {
		return runPlatformClaimOnce({
			authority: this.#options.authority,
			workerId: this.#options.workerId,
			leaseSeconds: this.#leaseSeconds,
			claimMethod: "qorpera_claim_coding_results_file",
			parseClaim: parseCodingResultsClaim,
			onInvalidClaim: async (answer, code) => {
				const input = answer as { codingWorkerId?: unknown; generation?: unknown } | null;
				if (
					typeof input?.codingWorkerId === "string" &&
					UUID.test(input.codingWorkerId) &&
					Number.isSafeInteger(input.generation)
				) {
					await this.#finish(input.codingWorkerId, input.generation as number, code);
				}
			},
			execute: async (claim, scoped) => {
				await this.#write(claim, scoped);
				return null;
			},
			finish: (claim, code) => this.#finish(claim.codingWorkerId, claim.generation, code),
			signal,
		});
	}

	async #write(claim: CodingResultsClaim, signal: AbortSignal): Promise<void> {
		const { text, parse } = codingResultsFile(claim);
		const file = await this.#folder.stage(
			claim.environmentId,
			encoder.encode(text),
			{ mediaType: MEDIA_TYPE, executable: false },
			signal,
		);
		const unit = commitUnitOutcome(
			await this.#folder.commit(
				claim.environmentId,
				claim.operationKey,
				[
					{
						op: "write",
						path: claim.path,
						file,
						structured: [
							{
								path: claim.path,
								kind: "worker-results",
								text,
								parse,
								parserVersion: COMPANY_STATE_PARSER_VERSION,
							},
						],
						...(claim.currentVersion ? { expectedVersion: claim.currentVersion } : {}),
					},
				],
				signal,
			),
		);
		if (unit.outcome !== "saved") problem(commitReasonCode(unit.reason ?? unit.outcome));
	}

	#finish(codingWorkerId: string, generation: number, code: string | null): Promise<void> {
		return finishPlatformClaim(
			this.#options.authority,
			"qorpera_finish_coding_results_file",
			{
				p_worker: this.#options.workerId,
				p_coding_worker_id: codingWorkerId,
				p_generation: generation,
				p_problem: code,
			},
			"qorpera.coding-results-finish/v1",
		);
	}
}
