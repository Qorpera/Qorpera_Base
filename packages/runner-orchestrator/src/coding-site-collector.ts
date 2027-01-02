import { setTimeout } from "node:timers/promises";
import { type CloudCodingCommandReceipt, type CloudCodingCommandScope, CODING_GUEST } from "@qorpera/contracts";
import type { BuiltFactsKeeper } from "./by-itself-facts-worker.ts";
import type { CodeChecksRun } from "./code-checks.ts";
import { codeAreaPath } from "./code-host-jobs.ts";
import {
	CODE_SITE_APP_COLLECT,
	CODE_SITE_COLLECT,
	CODE_SITE_DROP,
	type CodeSiteCollected,
	type CodeSiteProblem,
	codeSiteCollectAnswer,
	codeSiteDropAnswer,
} from "./code-site.ts";
import {
	CODE_CHECKS_SLACK_MS,
	type CodingChecksCommandResult,
	type CodingChecksRunInput,
	type CodingChecksSiteRun,
	codeChecksRunName,
	PREVIEW_BUILD_CHECK_NAME,
	siteBoundaryJudged,
} from "./coding-checks-runner.ts";
import type { CodingCommandSecrets } from "./coding-command-secrets.ts";
import type { CodingPreviewBuild, CodingSessionClaim } from "./coding-executor.ts";
import type {
	LxdCodingFolderCommandTransport,
	LxdCodingFolderCommandTransportOptions,
} from "./coding-folder-command-transport.ts";
import {
	type CodingFolderBoundary,
	type CodingFolderControl,
	codingFolderBoundaryChecking,
} from "./coding-folder-control.ts";
import type { GitCodingSessionClaim } from "./coding-folder-repositories.ts";
import {
	CODING_FOLDER_CHECK_RETRY_MS,
	CODING_FOLDER_SESSION_NAMES,
	type CodingHostFolderOptions,
	type CodingHostPrepared,
	digest,
	errorCodeOf,
	requireGitClaim,
} from "./coding-host-utils.ts";
import { type LxdCodingMachineBinding, lxdCodingMachineName } from "./coding-machine.ts";
import type { LxdInstanceExecPipeClient } from "./lxd-client.ts";
import type { BlobUploadFetch } from "./site-blob-upload.ts";
import { collectAndUploadPreviewBuildToEdge } from "./surface-preview-build-upload.ts";
import { previewBuildOutcome, type SurfacePreviewBuildOutcome } from "./surface-preview-runner.ts";
import { parseLeadingPackageInstall, previewWorkspaceDir, previewWorkspaceKey } from "./surface-preview-workspace.ts";

const CODE_SITE_COLLECT_MS = 120_000;
const CODE_SITE_BOUNDARY_MS = 120_000;
const CODE_SITE_DROP_MS = 60_000;

export interface CodingSiteCollectorContext {
	readonly folder: CodingHostFolderOptions | undefined;
	readonly nativeEdge?: {
		readonly routerInternalUrl: string;
		readonly controlToken: string;
		readonly fetchImpl?: BlobUploadFetch;
	};
	readonly execInstancePipe?: LxdInstanceExecPipeClient["execInstancePipe"];
	readonly builtFacts?: Pick<BuiltFactsKeeper, "take">;
	readonly active: (claim: CodingSessionClaim) => CodingHostPrepared;
	readonly runChecks: (
		claim: GitCodingSessionClaim,
		input: CodingChecksRunInput,
		signal: AbortSignal,
	) => Promise<CodeChecksRun>;
	readonly checksCommand: (
		transport: LxdCodingFolderCommandTransport,
		scope: CloudCodingCommandScope,
		command: { commandId: string; inputSha256: string; command: string; timeoutMs: number },
		copy: boolean,
		budget: AbortSignal,
		signal: AbortSignal,
		folder: CodingHostFolderOptions,
		cancel?: AbortSignal,
		onNonSuccess?: () => void,
	) => Promise<CodingChecksCommandResult>;
	readonly folderTransport: (
		folder: CodingHostFolderOptions,
		ready: CodingHostPrepared,
		session: {
			cwd: string;
			environment: Readonly<Record<string, string>>;
			allowedSecrets?: readonly string[];
			authorize: LxdCodingFolderCommandTransportOptions["authorize"];
		},
	) => LxdCodingFolderCommandTransport;
	readonly folderBoundary: (
		folder: CodingHostFolderOptions,
		machine: Readonly<LxdCodingMachineBinding>,
	) => Pick<CodingFolderControl, "boundary">;
	readonly sessionSecrets: (ready: CodingHostPrepared) => CodingCommandSecrets | undefined;
	readonly commandSecretValues: (machineId: string) => readonly string[];
	readonly report: (event: Record<string, unknown>) => void;
}

export class CodingSiteCollector {
	readonly #context: CodingSiteCollectorContext;

	constructor(context: CodingSiteCollectorContext) {
		this.#context = context;
	}

	async buildPreview(
		claim: CodingSessionClaim,
		build: CodingPreviewBuild,
		signal: AbortSignal,
	): Promise<SurfacePreviewBuildOutcome> {
		const gitClaim = requireGitClaim(claim);
		if (build.repositoryKey && `code/${build.repositoryKey.toLowerCase()}` !== codeAreaPath(gitClaim.repository)) {
			return { outcome: "failed", errorDetail: "The website repository changed. Retry the preview." };
		}
		const nativeEdge = this.#context.nativeEdge;
		const execPipeClient = this.#context.execInstancePipe;
		const builtFacts = this.#context.builtFacts;
		const useNativeEdge = Boolean(nativeEdge && this.#context.folder && execPipeClient);
		const useWarmWorkspace =
			!build.isolatedCheckout &&
			useNativeEdge &&
			build.recipe.folder !== "." &&
			build.recipe.folder !== build.recipe.cwd;
		const warmKey = useWarmWorkspace
			? previewWorkspaceKey(codeAreaPath(gitClaim.repository), build.recipe.cwd)
			: null;
		const leadingInstall = useWarmWorkspace ? parseLeadingPackageInstall(build.recipe.run) : null;
		const run = await this.#context.runChecks(
			gitClaim,
			{
				commit: build.commitSha,
				checks: [
					{
						name: PREVIEW_BUILD_CHECK_NAME,
						run: build.recipe.run,
						cwd: build.recipe.cwd,
						timeoutSeconds: build.recipe.timeoutSeconds,
						secrets: [],
					},
				],
				attempt: build.attempt,
				site: useNativeEdge ? null : { folder: build.recipe.folder, name: null, title: null },
				rootLinks: true,
				maxParallel: 1,
				failFast: true,
				caches: [],
				...(build.isolatedCheckout ? {} : { blessedCachesBranch: gitClaim.repository.baseBranch }),
				allowCacheSave: false,
				...(warmKey !== null
					? {
							warmWorkspace: {
								key: warmKey,
								cleanOutputFolder: build.recipe.folder,
								leadingInstall,
							},
						}
					: {}),
			},
			signal,
		);
		if (!useNativeEdge || !nativeEdge || !execPipeClient) {
			return previewBuildOutcome(run, build.recipe, { native: Boolean(nativeEdge) });
		}
		if (run.state !== "passed") {
			return previewBuildOutcome(run, build.recipe, { native: true });
		}
		const ready = this.#context.active(claim);
		if (!ready.folder) {
			return previewBuildOutcome(run, build.recipe, { native: true });
		}
		const uid = ready.folder.uid;
		const runName = codeChecksRunName(claim.sequence, build.attempt);
		if (runName === null) {
			return previewBuildOutcome(run, build.recipe, { native: true });
		}
		const srcDir =
			warmKey !== null
				? `${previewWorkspaceDir(uid, warmKey)}/src`
				: `/home/qorpera-${uid}/.qorpera-checks/${runName}/src`;
		const outputDir = build.recipe.folder === "." ? srcDir : `${srcDir}/${build.recipe.folder}`;
		const worker32 = claim.workerId.replaceAll("-", "").toLowerCase();
		const companyMountDir = `${CODING_GUEST.folder}/mounts/${worker32}`;
		const secretValues = this.#context.commandSecretValues(ready.machine.machineId);
		const instanceName = lxdCodingMachineName(ready.machine.machineId);
		return collectAndUploadPreviewBuildToEdge({
			execPipe: (request, execSignal) => execPipeClient(ready.machine.project, instanceName, request, execSignal),
			uid,
			gid: uid,
			outputDir,
			recipeFolder: build.recipe.folder,
			companyMountDir,
			productFolderRoots: build.productFolderRoots,
			secretValues,
			routerInternalUrl: nativeEdge.routerInternalUrl,
			controlToken: nativeEdge.controlToken,
			fetchImpl: nativeEdge.fetchImpl,
			...(builtFacts
				? {
						onBuilt: (built) =>
							builtFacts.take({ buildId: build.buildId, companyId: claim.profileId, ...built }, signal),
					}
				: {}),
			signal,
		});
	}

	async takeSite(
		ready: CodingHostPrepared,
		folder: CodingHostFolderOptions,
		run: CodingChecksSiteRun,
		signal: AbortSignal,
	): Promise<CodeSiteCollected | { problem: CodeSiteProblem }> {
		const { recipe, budget } = run;
		const missed = (code: string): CodeSiteCollected => ({ state: "missed", code });
		const isServerOnly = recipe.kind === "server";
		const useNativeLimits = Boolean(this.#context.nativeEdge);
		const own: Record<string, string> = {
			...run.base,
			QORPERA_CHECKS_REPOSITORY: run.repository,
			QORPERA_SITE_FOLDER: recipe.folder,
			QORPERA_SITE_ROOT_LINKS: run.rootLinks ? "allowed" : "refused",
			...(recipe.dockerfile ? { QORPERA_SITE_DOCKERFILE: recipe.dockerfile } : {}),
			QORPERA_SITE_NATIVE: useNativeLimits ? "1" : "0",
		};
		let names: string[];
		try {
			const secrets = this.#context.sessionSecrets(ready);
			const { environment } = secrets
				? await secrets.resolve(
						{
							companyId: ready.machine.companyId,
							workerId: ready.claim.workerId,
							machineId: ready.machine.machineId,
							commandId: run.commandId("site"),
							kind: "command",
						},
						AbortSignal.any([signal, budget]),
					)
				: { environment: {} };
			names = Object.keys(environment)
				.filter(
					(name) =>
						!Object.hasOwn(own, name) &&
						name !== "QORPERA_SITE_SECRET_NAMES" &&
						!CODING_FOLDER_SESSION_NAMES.has(name),
				)
				.sort();
		} catch (error) {
			if (signal.aborted) throw signal.reason;
			this.#context.report({ event: "code-checks-error", step: "secrets", ...run.step, error });
			return missed(budget.aborted ? "CODE_CHECKS_BUDGET" : errorCodeOf(error));
		}
		const collected = await this.#siteCommand(
			ready,
			folder,
			run,
			"collect",
			{ ...own, QORPERA_SITE_SECRET_NAMES: names.join(" ") },
			signal,
		);
		let site: CodeSiteCollected | { problem: CodeSiteProblem };
		let boundary: Pick<CodingFolderControl, "boundary"> | undefined;
		if ("code" in collected) site = missed(collected.code);
		else if (collected.receipt.state !== "succeeded" && collected.receipt.state !== "failed")
			site = missed(`CODE_SITE_COLLECT_${collected.receipt.state.toUpperCase()}`);
		else {
			const { receipt } = collected;
			const ending = codeSiteCollectAnswer(receipt.output, receipt.exitCode, {
				allowEmpty: isServerOnly,
				native: useNativeLimits,
			});
			if (ending === null)
				site = missed(
					receipt.exitCode === 0 || receipt.exitCode === 3
						? "CODE_SITE_COLLECT_ANSWER_INVALID"
						: `CODE_SITE_COLLECT_EXIT_${receipt.exitCode}`,
				);
			else if ("problem" in ending) {
				const problem = await this.#siteProblemMasked(ready, run, ending.problem, signal);
				site = { problem: useNativeLimits ? { ...problem, native: true } : problem };
			} else {
				const extra = {
					...(recipe.kind !== undefined
						? { kind: recipe.kind }
						: useNativeLimits
							? { kind: "static" as const }
							: {}),
					...(recipe.dockerfile !== undefined ? { dockerfile: recipe.dockerfile } : {}),
					...(recipe.port !== undefined ? { port: recipe.port } : {}),
					...(recipe.healthPath !== undefined ? { healthPath: recipe.healthPath } : {}),
					...(recipe.idleTimeoutSec !== undefined ? { idleTimeoutSec: recipe.idleTimeoutSec } : {}),
					...(recipe.memoryMb !== undefined ? { memoryMb: recipe.memoryMb } : {}),
					...(recipe.vcpuLimit !== undefined ? { vcpuLimit: recipe.vcpuLimit } : {}),
					...(recipe.spaFallback !== undefined ? { spaFallback: recipe.spaFallback } : {}),
				};
				if (isServerOnly)
					return {
						state: "made",
						...ending.made,
						folder: recipe.folder,
						name: recipe.name,
						title: recipe.title,
						...extra,
					};
				boundary = this.#context.folderBoundary(folder, ready.machine);
				const judged = await this.siteBoundary(boundary, ready, folder, budget, run.step, false, signal);
				if (judged === "saved")
					return {
						state: "made",
						...ending.made,
						folder: recipe.folder,
						name: recipe.name,
						title: recipe.title,
						...extra,
					};
				site =
					judged === "carries"
						? { problem: { code: "SITE_HOLDS_SECRET", path: null, variable: null } }
						: missed(judged);
			}
		}
		if (
			("code" in collected && !collected.ended) ||
			(!("code" in collected) && collected.receipt.state === "failed" && collected.receipt.exitCode === 91)
		)
			return site;
		if (signal.aborted) throw signal.reason;
		const dropped = await this.#siteCommand(
			ready,
			folder,
			run,
			"drop",
			{ ...run.base, QORPERA_CHECKS_REPOSITORY: run.repository },
			signal,
		);
		this.#context.report({
			event: "code-checks",
			step: "dropped",
			...run.step,
			dropped: "code" in dropped ? null : codeSiteDropAnswer(dropped.receipt.output, dropped.receipt.exitCode),
		});
		if (boundary) await this.siteBoundary(boundary, ready, folder, budget, run.step, true, signal);
		return site;
	}

	async siteBoundary(
		control: Pick<CodingFolderControl, "boundary">,
		ready: CodingHostPrepared,
		folder: CodingHostFolderOptions,
		budget: AbortSignal,
		step: Record<string, unknown>,
		once: boolean,
		signal: AbortSignal,
	): Promise<string> {
		const live = AbortSignal.any([
			signal,
			budget,
			AbortSignal.timeout(folder.checksBoundaryMs ?? CODE_SITE_BOUNDARY_MS),
		]);
		const pace = Math.min(CODING_FOLDER_CHECK_RETRY_MS, folder.checksPollMs ?? CODING_FOLDER_CHECK_RETRY_MS);
		let boundary: CodingFolderBoundary | undefined;
		let asked = 0;
		for (;;) {
			asked++;
			try {
				boundary = await control.boundary(ready.machine.machineId, [], live);
			} catch (error) {
				if (signal.aborted) throw signal.reason;
				boundary = undefined;
				this.#context.report({ event: "code-checks-error", step: "boundary", ...step, error });
			}
			if (once || (boundary !== undefined && !codingFolderBoundaryChecking(boundary))) break;
			try {
				await setTimeout(pace, undefined, { signal: live });
			} catch {
				if (signal.aborted) throw signal.reason;
				break;
			}
		}
		const judged = boundary === undefined ? "CODE_SITE_BOUNDARY_UNANSWERED" : siteBoundaryJudged(boundary);
		this.#context.report({ event: "code-checks", step: "boundary", ...step, again: once, asked, answer: judged });
		return judged;
	}

	async #siteProblemMasked(
		ready: CodingHostPrepared,
		run: CodingChecksSiteRun,
		problem: CodeSiteProblem,
		signal: AbortSignal,
	): Promise<CodeSiteProblem> {
		const secrets = this.#context.sessionSecrets(ready);
		if (problem.path === null || !secrets) return problem;
		try {
			const masks = await secrets.output(
				{
					companyId: ready.machine.companyId,
					workerId: ready.claim.workerId,
					machineId: ready.machine.machineId,
					commandId: run.commandId("site"),
					kind: "command",
				},
				signal,
			);
			if (masks === null) return { ...problem, path: null };
			const mask = masks();
			const masked = mask.maskText
				? mask.maskText(problem.path)
				: Buffer.concat([mask.push(Buffer.from(problem.path, "utf8")), mask.end()]).toString("utf8");
			return { ...problem, path: masked };
		} catch (error) {
			if (signal.aborted) throw signal.reason;
			this.#context.report({ event: "code-checks-error", step: "mask", ...run.step, error });
			return { ...problem, path: null };
		}
	}

	async #siteCommand(
		ready: CodingHostPrepared,
		folder: CodingHostFolderOptions,
		run: CodingChecksSiteRun,
		which: "collect" | "drop",
		environment: Readonly<Record<string, string>>,
		signal: AbortSignal,
	): Promise<{ receipt: CloudCodingCommandReceipt } | { code: string; ended: boolean }> {
		const step = { ...run.step, index: run.index + (which === "drop" ? 1 : 0), site: which };
		let transport: LxdCodingFolderCommandTransport;
		try {
			transport = this.#context.folderTransport(folder, ready, {
				cwd: `${run.dir}/src`,
				environment,
				authorize: run.authorize,
			});
		} catch (error) {
			this.#context.report({ event: "code-checks-error", step: "command", ...step, error });
			return { code: errorCodeOf(error), ended: false };
		}
		const command =
			which === "collect"
				? {
						commandId: run.commandId("site"),
						inputSha256: digest(
							JSON.stringify({
								schema: "qorpera.code-site-command/v1",
								...(this.#context.nativeEdge ? { native: true } : {}),
								commit: run.commit,
								folder: run.recipe.folder,
								...(run.rootLinks ? { rootLinks: true } : {}),
							}),
						),
						command: run.recipe.kind === "server" ? CODE_SITE_APP_COLLECT : CODE_SITE_COLLECT,
						timeoutMs: CODE_SITE_COLLECT_MS,
					}
				: {
						commandId: run.commandId("drop"),
						inputSha256: digest(JSON.stringify({ schema: "qorpera.code-site-drop/v1", commit: run.commit })),
						command: CODE_SITE_DROP,
						timeoutMs: CODE_SITE_DROP_MS,
					};
		this.#context.report({ event: "code-checks", step: "started", ...step });
		const started = performance.now();
		const bounded = AbortSignal.any([run.budget, AbortSignal.timeout(command.timeoutMs + CODE_CHECKS_SLACK_MS)]);
		const ended = await this.#context.checksCommand(transport, ready.scope, command, true, bounded, signal, folder);
		const ms = Math.round(performance.now() - started);
		if ("cancelled" in ended) return { code: "CODE_CHECKS_CANCELLED", ended: ended.ended };
		if ("why" in ended) {
			this.#context.report({
				event: "code-checks",
				step: "ended",
				...step,
				ms,
				state: "not_run",
				...(ended.stopped === undefined ? {} : { stopped: ended.stopped }),
			});
			if (ended.error !== undefined)
				this.#context.report({ event: "code-checks-error", step: "command", ...step, error: ended.error });
			return { code: ended.code, ended: ended.ended };
		}
		this.#context.report({
			event: "code-checks",
			step: "ended",
			...step,
			ms,
			state: ended.receipt.state,
			exitCode: ended.receipt.exitCode,
		});
		return { receipt: ended.receipt };
	}
}
