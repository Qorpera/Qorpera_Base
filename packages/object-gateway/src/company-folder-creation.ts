import {
	COMPANY_STATE_COFOUNDER_HANDLE,
	COMPANY_STATE_PARSER_VERSION,
	type CompanyStateSeedEntry,
	companyStateSeedTree,
	osPath,
	osRelative,
	parseCompanyStateFile,
} from "@qorpera/cloud-client/company-state-files";
import { withDefaultTimeout } from "./abort-scope.ts";
import type { MemberCompanyAuthority } from "./member-company-authority.ts";
import { UUID } from "./native-objects.ts";
import type { FileSystemObjectStore } from "./object-store.ts";
import {
	closedFolderRecord,
	drainPlatformClaims,
	mapBounded,
	PLATFORM_STAGE_CONCURRENCY,
	type PlatformFileReference,
	PlatformFolderWriter,
	platformClaimCall,
	platformFolderProblem,
	runPlatformClaimOnce,
	validatePlatformWorkerLease,
} from "./platform-folder-writer.ts";
import type { ObjectGatewayReplication } from "./replication.ts";

const CLAIM_KEYS = [
	"schema",
	"creationId",
	"profileId",
	"environmentId",
	"generation",
	"attempt",
	"leaseUntil",
	"operationKey",
	"cofounderId",
	"firstTodoId",
	"kickoffRequestedBy",
	"input",
] as const;
const INPUT_KEYS = ["schema", "companyName", "vision", "kickoffRequestedBy", "founders"] as const;
const FOUNDER_KEYS = ["userId", "displayName", "role"] as const;
const ANSWERS = new Set(["completed", "failed", "retry", "stale"]);

function mediaType(path: string): string {
	if (path.endsWith(".md")) return "text/markdown";
	if (path.endsWith(".json")) return "application/json";
	if (path.endsWith(".css")) return "text/css";
	return "text/plain";
}

const FINAL = new Set(["seed_invalid", "stage_invalid"]);

export interface CompanyCreationClaim {
	readonly creationId: string;
	readonly profileId: string;
	readonly environmentId: string;
	readonly generation: number;
	readonly cofounderId: string;
	readonly firstTodoId: string;
	readonly kickoffRequestedBy: string | null;
	readonly companyName: string;
	readonly vision: string;
	readonly founders: readonly { readonly userId: string; readonly displayName: string; readonly role: string }[];
}

export function parseCompanyCreationClaim(value: unknown): CompanyCreationClaim | null {
	if (value === null) return null;
	const claim = closedFolderRecord(value, CLAIM_KEYS, "claim_invalid");
	const input = closedFolderRecord(claim.input, INPUT_KEYS, "claim_invalid");
	const founders = Array.isArray(input.founders)
		? input.founders.map((entry) => closedFolderRecord(entry, FOUNDER_KEYS, "claim_invalid"))
		: platformFolderProblem("claim_invalid");
	const ids = [claim.creationId, claim.profileId, claim.environmentId, claim.cofounderId, claim.firstTodoId];
	if (
		claim.schema !== "qorpera.company-creation-claim/v1" ||
		input.schema !== "qorpera.company-seed-input/v1" ||
		!Number.isSafeInteger(claim.generation) ||
		(claim.generation as number) < 1 ||
		claim.operationKey !== `company-create:${claim.creationId}` ||
		typeof input.companyName !== "string" ||
		typeof input.vision !== "string" ||
		(claim.kickoffRequestedBy !== null && claim.kickoffRequestedBy !== input.kickoffRequestedBy) ||
		![...ids, ...(claim.kickoffRequestedBy === null ? [] : [claim.kickoffRequestedBy])].every(
			(id) => typeof id === "string" && UUID.test(id),
		) ||
		founders.some(
			(founder) =>
				typeof founder.userId !== "string" ||
				!UUID.test(founder.userId) ||
				typeof founder.displayName !== "string" ||
				typeof founder.role !== "string",
		)
	)
		platformFolderProblem("claim_invalid");
	return {
		creationId: claim.creationId as string,
		profileId: claim.profileId as string,
		environmentId: claim.environmentId as string,
		generation: claim.generation as number,
		cofounderId: claim.cofounderId as string,
		firstTodoId: claim.firstTodoId as string,
		kickoffRequestedBy: claim.kickoffRequestedBy as string | null,
		companyName: input.companyName as string,
		vision: input.vision as string,
		founders: founders.map((founder) => ({
			userId: founder.userId as string,
			displayName: founder.displayName as string,
			role: founder.role as string,
		})),
	};
}

export function creationUnits(
	tree: readonly CompanyStateSeedEntry[],
	files: ReadonlyMap<string, PlatformFileReference>,
): unknown[] {
	const cofounder = osPath(`agents/${COMPANY_STATE_COFOUNDER_HANDLE}`);
	const whole = new Set(
		tree
			.filter(
				(entry) =>
					entry.kind === "folder" &&
					(entry.path === cofounder || /^(interfaces|tables)\/[^/]+$/.test(osRelative(entry.path) ?? "")),
			)
			.map((entry) => entry.path),
	);
	const inWhole = (path: string) => [...whole].some((folder) => path.startsWith(`${folder}/`));
	const structured = (entry: CompanyStateSeedEntry) => {
		const parsed = parseCompanyStateFile(entry.path, entry.text ?? "");
		if (!parsed) return null;
		if (!parsed.ok) return platformFolderProblem("seed_invalid");
		return {
			path: entry.path,
			kind: parsed.file.kind,
			text: entry.text ?? "",
			parse: parsed.file,
			parserVersion: COMPANY_STATE_PARSER_VERSION,
		};
	};
	const file = (path: string) => files.get(path) ?? platformFolderProblem("stage_incomplete");
	const units: unknown[] = [];
	for (const entry of tree) {
		if (whole.has(entry.path)) {
			const inside = tree.filter((other) => other.path.startsWith(`${entry.path}/`));
			units.push({
				op: "new_folder",
				path: entry.path,
				contents: inside.map((other) => ({
					path: other.path.slice(entry.path.length + 1),
					kind: other.kind,
					...(other.kind === "file" ? { file: file(other.path) } : {}),
				})),
				structured: inside.flatMap((other) => {
					const parse = other.kind === "file" ? structured(other) : null;
					return parse ? [parse] : [];
				}),
			});
		} else if (!inWhole(entry.path)) {
			if (entry.kind === "folder") {
				units.push({ op: "mkdir", path: entry.path });
			} else {
				const parse = structured(entry);
				units.push({
					op: "write",
					path: entry.path,
					file: file(entry.path),
					...(parse ? { structured: [parse] } : {}),
				});
			}
		}
	}
	return units;
}

export interface CompanyFolderCreatorOptions {
	readonly workerId: string;
	readonly authority: Pick<MemberCompanyAuthority, "publisher">;
	readonly store: Pick<FileSystemObjectStore, "get">;
	readonly replication: Pick<ObjectGatewayReplication, "uploadWithAuthority">;
	readonly leaseSeconds?: number;
	readonly surfaceFirst?: boolean;
}

export class CompanyFolderCreator {
	readonly #options: CompanyFolderCreatorOptions;
	readonly #folder: PlatformFolderWriter;
	readonly #leaseSeconds: number;

	constructor(options: CompanyFolderCreatorOptions) {
		this.#leaseSeconds = validatePlatformWorkerLease(
			"Company creation worker",
			options.workerId,
			options.leaseSeconds,
			300,
		);
		this.#options = options;
		this.#folder = new PlatformFolderWriter(options);
	}

	createDue(max = 5, signal?: AbortSignal): Promise<number> {
		return withDefaultTimeout(signal, 240_000, (scoped) =>
			drainPlatformClaims(max, () => this.createOne(scoped), scoped),
		);
	}

	createOne(signal?: AbortSignal): Promise<boolean> {
		return withDefaultTimeout(signal, 120_000, (scoped) => this.#createOne(scoped));
	}

	#createOne(signal: AbortSignal): Promise<boolean> {
		return runPlatformClaimOnce({
			authority: this.#options.authority,
			workerId: this.#options.workerId,
			leaseSeconds: this.#leaseSeconds,
			claimMethod: "qorpera_folder_company_creation_claim",
			parseClaim: parseCompanyCreationClaim,
			onInvalidClaim: async (answer, code) => {
				const input = answer as { creationId?: unknown; generation?: unknown } | null;
				if (
					typeof input?.creationId === "string" &&
					UUID.test(input.creationId) &&
					Number.isSafeInteger(input.generation)
				) {
					await this.#close(input.creationId, input.generation as number, code);
				}
			},
			execute: (claim, scoped) => this.#create(claim, scoped),
			finish: async (claim, code) => {
				if (code) await this.#close(claim.creationId, claim.generation, code);
			},
			signal,
		});
	}

	async #create(claim: CompanyCreationClaim, signal: AbortSignal): Promise<string | null> {
		let tree: CompanyStateSeedEntry[];
		try {
			tree = companyStateSeedTree({
				companyName: claim.companyName,
				cofounderId: claim.cofounderId,
				vision: claim.vision,
				founders: claim.founders,
				firstTodo: { id: claim.firstTodoId, requestedBy: claim.kickoffRequestedBy },
				...(this.#options.surfaceFirst ? { surfaceFirst: true } : {}),
			});
		} catch {
			return "seed_invalid";
		}
		const fileEntries = tree.filter((entry) => entry.kind === "file");
		// WHY: Stage chunk and manifest objects concurrently per seed file (2 objects per small file) to halve seed-tree RPC depth.
		const objectConcurrency = fileEntries.length > 1 ? 2 : PLATFORM_STAGE_CONCURRENCY;
		const staged = await mapBounded(
			fileEntries,
			PLATFORM_STAGE_CONCURRENCY,
			(entry, _index, stepSignal) =>
				this.#folder.stage(
					claim.environmentId,
					new TextEncoder().encode(entry.text ?? ""),
					{ mediaType: mediaType(entry.path), executable: false },
					stepSignal,
					{ profileId: claim.profileId, objectConcurrency },
				),
			signal,
		);
		const files = new Map<string, PlatformFileReference>();
		for (let i = 0; i < fileEntries.length; i++) files.set(fileEntries[i]!.path, staged[i]!);
		const units = creationUnits(tree, files);
		const answer = (await this.#options.authority.publisher(
			"qorpera_folder_company_create",
			{
				p_worker: this.#options.workerId,
				p_creation_id: claim.creationId,
				p_generation: claim.generation,
				p_units: units,
			},
			signal,
		)) as { schema?: unknown; state?: unknown; problem?: unknown } | null;
		if (
			answer?.schema !== "qorpera.company-creation/v1" ||
			typeof answer.state !== "string" ||
			!ANSWERS.has(answer.state)
		)
			return "create_invalid";
		if (answer.state === "completed") await this.#followUp(claim);
		return answer.state === "retry" ? "bytes_unverified" : null;
	}

	async #followUp(claim: CompanyCreationClaim): Promise<void> {
		try {
			await platformClaimCall(this.#options.authority, "qorpera_folder_follow_up_now", {
				p_environment_id: claim.environmentId,
				p_subject_kind: "agent",
				p_subject_id: claim.cofounderId,
			});
		} catch {
			// WHY: Best-effort immediate convergence; the background follow-up queue retries within seconds.
		}
	}

	async #close(creationId: string, generation: number, code: string): Promise<void> {
		const fail = FINAL.has(code);
		const answer = (await platformClaimCall(
			this.#options.authority,
			fail ? "qorpera_folder_company_creation_fail" : "qorpera_folder_company_creation_release",
			{
				p_worker: this.#options.workerId,
				p_creation_id: creationId,
				p_generation: generation,
				...(fail ? { p_code: code } : { p_problem: code }),
			},
		)) as { schema?: unknown } | null;
		if (answer?.schema !== (fail ? "qorpera.company-creation-fail/v1" : "qorpera.company-creation-release/v1"))
			platformFolderProblem("close_invalid");
	}
}
