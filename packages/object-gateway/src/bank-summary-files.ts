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
	"profileId",
	"environmentId",
	"generation",
	"attempt",
	"operationKey",
	"folderPresent",
	"currentVersion",
	"summary",
	"leaseUntil",
] as const;
export const BANK_SUMMARY_FOLDER = "bank";
export const BANK_SUMMARY_PATH = "bank/summary.json";
const MEDIA_TYPE = "application/json";
export const BANK_SUMMARY_MAX_BYTES = 256 * 1024;

export interface BankSummaryClaim {
	readonly profileId: string;
	readonly environmentId: string;
	readonly generation: number;
	readonly operationKey: string;
	readonly folderPresent: boolean;
	readonly currentVersion: string | null;
	readonly summary: Record<string, unknown>;
}

const problem = platformFolderProblem;

export function parseBankSummaryClaim(value: unknown): BankSummaryClaim | null {
	if (value === null) return null;
	const input = closedFolderRecord(value, CLAIM_KEYS, "claim_invalid");
	const whole = (field: unknown) =>
		Number.isSafeInteger(field) && (field as number) >= 1 ? (field as number) : problem("claim_invalid");
	const generation = whole(input.generation);
	const attempt = whole(input.attempt);
	const summary = input.summary as Record<string, unknown> | null;
	if (
		input.schema !== "qorpera.bank-summary-claim/v1" ||
		typeof input.profileId !== "string" ||
		!UUID.test(input.profileId) ||
		typeof input.environmentId !== "string" ||
		!UUID.test(input.environmentId) ||
		input.operationKey !== `bank-summary:${input.profileId}:${generation}:${attempt}` ||
		typeof input.folderPresent !== "boolean" ||
		(input.currentVersion !== null &&
			!(typeof input.currentVersion === "string" && UUID.test(input.currentVersion))) ||
		typeof input.leaseUntil !== "string" ||
		!summary ||
		typeof summary !== "object" ||
		Array.isArray(summary) ||
		summary.schema !== "qorpera.bank-summary/v1"
	)
		problem("claim_invalid");
	return {
		profileId: input.profileId as string,
		environmentId: input.environmentId as string,
		generation,
		operationKey: input.operationKey as string,
		folderPresent: input.folderPresent as boolean,
		currentVersion: input.currentVersion as string | null,
		summary: summary as Record<string, unknown>,
	};
}

export function bankSummaryText(summary: Record<string, unknown>): string {
	return `${JSON.stringify(summary)}\n`;
}

export interface BankSummaryWriterOptions {
	readonly workerId: string;
	readonly authority: Pick<MemberCompanyAuthority, "publisher">;
	readonly store: Pick<FileSystemObjectStore, "get">;
	readonly replication: Pick<ObjectGatewayReplication, "uploadWithAuthority">;
	readonly leaseSeconds?: number;
}

export class BankSummaryWriter {
	readonly #options: BankSummaryWriterOptions;
	readonly #folder: PlatformFolderWriter;
	readonly #leaseSeconds: number;

	constructor(options: BankSummaryWriterOptions) {
		this.#leaseSeconds = validatePlatformWorkerLease(
			"Bank summary writer",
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
			claimMethod: "qorpera_claim_bank_summary_file",
			parseClaim: parseBankSummaryClaim,
			onInvalidClaim: async (answer, code) => {
				const input = answer as { profileId?: unknown; generation?: unknown } | null;
				if (
					typeof input?.profileId === "string" &&
					UUID.test(input.profileId) &&
					Number.isSafeInteger(input.generation)
				) {
					await this.#finish(input.profileId, input.generation as number, code);
				}
			},
			execute: async (claim, scoped) => {
				await this.#write(claim, scoped);
				return null;
			},
			finish: (claim, code) => this.#finish(claim.profileId, claim.generation, code),
			signal,
		});
	}

	async #write(claim: BankSummaryClaim, signal: AbortSignal): Promise<void> {
		if (!claim.folderPresent) {
			const made = commitUnitOutcome(
				await this.#folder.commit(
					claim.environmentId,
					`${claim.operationKey}:folder`,
					[{ op: "mkdir", path: BANK_SUMMARY_FOLDER }],
					signal,
				),
			);
			if (made.outcome !== "saved" && made.reason !== "exists")
				problem(commitReasonCode(made.reason ?? made.outcome));
		}
		const bytes = new TextEncoder().encode(bankSummaryText(claim.summary));
		if (bytes.byteLength > BANK_SUMMARY_MAX_BYTES) problem("file_too_large");
		const file = await this.#folder.stage(
			claim.environmentId,
			bytes,
			{ mediaType: MEDIA_TYPE, executable: false },
			signal,
			{ profileId: claim.profileId },
		);
		const unit = commitUnitOutcome(
			await this.#folder.commit(
				claim.environmentId,
				claim.operationKey,
				[
					{
						op: "write",
						path: BANK_SUMMARY_PATH,
						file,
						...(claim.currentVersion ? { expectedVersion: claim.currentVersion } : {}),
					},
				],
				signal,
			),
		);
		if (unit.outcome !== "saved") problem(commitReasonCode(unit.reason ?? unit.outcome));
	}

	#finish(profileId: string, generation: number, code: string | null): Promise<void> {
		return finishPlatformClaim(
			this.#options.authority,
			"qorpera_finish_bank_summary_file",
			{ p_worker: this.#options.workerId, p_profile_id: profileId, p_generation: generation, p_problem: code },
			"qorpera.bank-summary-finish/v1",
		);
	}
}
