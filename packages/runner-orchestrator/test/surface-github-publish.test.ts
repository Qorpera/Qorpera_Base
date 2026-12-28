import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CodeGitHubSyncOutcome, CodeGitHubSyncRequest } from "../src/code-github-sync.ts";
import { type CodeHostCommand, type CodeHostJob, startCodeArea } from "../src/code-host-jobs.ts";
import { parseClaimedSurfaceJobs } from "../src/orchestrator-surface-wire.ts";
import { type SurfaceCodeHostControl, SurfaceCodeHostWorker } from "../src/surface-code-host-worker.ts";
import { createSurfaceExecutionHandlers } from "../src/surface-execution-bridge.ts";
import { localShell } from "./helpers/code-host-shell.ts";

const JOB_ID = "11111111-1111-4111-8111-111111111111";
const SURFACE_ID = "22222222-2222-4222-8222-222222222222";
const PROFILE_ID = "33333333-3333-4333-8333-333333333333";
const ENVIRONMENT_ID = "44444444-4444-4444-8444-444444444444";
const LEASE_TOKEN = "55555555-5555-4555-8555-555555555555";
const CHANGE_ID = "66666666-6666-4666-8666-666666666666";
const GIT = "/usr/bin/git";
const roots: string[] = [];

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function createGitFixture() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "surface-github-publish-")));
	roots.push(root);
	const companyRoot = join(root, "folder");
	const scratchRoot = join(root, "scratch");
	await mkdir(companyRoot, { recursive: true });
	await mkdir(scratchRoot, { recursive: true });
	const log: CodeHostCommand[] = [];
	const shell = localShell(log);
	const job: CodeHostJob = {
		shell,
		layout: { companyRoot, scratchRoot, git: GIT },
		signal: new AbortController().signal,
	};
	const repository = { host: "qorpera" as const, owner: "qorpera", name: "qorpera_website", baseBranch: "main" };
	const started = await startCodeArea(job, { repository });
	const headSha = started.baseSha;
	const hosts = {
		run: vi.fn(async (_companyId, _envId, signal, fn) => {
			return await fn({
				shell,
				layout: { companyRoot, scratchRoot, git: GIT },
				signal,
			});
		}),
	};
	return { headSha, hosts };
}

function makePublishRow(headSha: string, overrides: Record<string, unknown> = {}) {
	return {
		jobId: JOB_ID,
		surfaceId: SURFACE_ID,
		profileId: PROFILE_ID,
		environmentId: ENVIRONMENT_ID,
		sourceKind: "code_repo",
		liveHeadSha: headSha,
		leaseToken: LEASE_TOKEN,
		repositoryKey: "qorpera/qorpera_website",
		defaultBranch: "main",
		surfaceSlug: "website",
		surfaceTitle: "Qorpera Website",
		publishTarget: "github_pr",
		externalHostUrl: "https://qorpera.com",
		githubRepository: "Qorpera/Qorpera_Website",
		siteId: null,
		payload: {},
		...overrides,
	};
}

describe("surface GitHub publish targets", () => {
	it("parses publishTarget, externalHostUrl, and githubRepository from claimed publish jobs", () => {
		const headSha = "a".repeat(40);
		const claimed = parseClaimedSurfaceJobs({
			sessions: [],
			previews: [],
			merges: [],
			publishes: [makePublishRow(headSha)],
			cleanups: [],
		});
		expect(claimed.publishes).toHaveLength(1);
		expect(claimed.publishes?.[0]).toMatchObject({
			publishTarget: "github_pr",
			externalHostUrl: "https://qorpera.com",
			githubRepository: "Qorpera/Qorpera_Website",
			surfaceSlug: "website",
			surfaceTitle: "Qorpera Website",
		});
	});

	it("resolves merge jobs against Qorpera main when the imported GitHub branch is master", async () => {
		const completeSurfaceMerge = vi.fn(async () => ({}));
		const undoCodeRepoChange = vi.fn(async () => ({
			status: "landed" as const,
			mainBefore: "b".repeat(40),
			mainAfter: "a".repeat(40),
		}));
		const handlers = createSurfaceExecutionHandlers({
			controlPlane: { completeSurfaceMerge, completeSurfacePreview: vi.fn(), completeSurfacePublish: vi.fn() },
			undoCodeRepoChange,
		});
		await handlers.runMergeJob(
			{
				jobId: JOB_ID,
				kind: "undo_change",
				surfaceId: SURFACE_ID,
				sessionId: null,
				profileId: PROFILE_ID,
				sourceKind: "code_repo",
				repositoryKey: "company/site",
				defaultBranch: "master",
				folderRoot: null,
				payload: { changeId: CHANGE_ID, landedMainBefore: "a".repeat(40), landedMainAfter: "b".repeat(40) },
			},
			new AbortController().signal,
		);
		expect(undoCodeRepoChange).toHaveBeenCalledWith(
			expect.objectContaining({
				repository: { host: "qorpera", owner: "company", name: "site", baseBranch: "main" },
			}),
			expect.any(AbortSignal),
		);
		expect(completeSurfaceMerge).toHaveBeenCalledWith(
			expect.objectContaining({ status: "landed" }),
			expect.any(AbortSignal),
		);
	});

	it("pushes a release branch from Qorpera main and opens a PR against GitHub master", async () => {
		const { headSha, hosts } = await createGitFixture();
		const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
		const control: SurfaceCodeHostControl = {
			call: vi.fn(async (method, args) => {
				calls.push({ method, args });
				if (method === "qorpera_surface_claim_pending_jobs_for_lane") {
					return {
						sessions: [],
						previews: [],
						merges: [],
						publishes: [makePublishRow(headSha, { publishTarget: "github_pr", defaultBranch: "master" })],
						cleanups: [],
					};
				}
				return { jobId: JOB_ID, status: "published" };
			}),
		};
		const syncCalls: CodeGitHubSyncRequest[] = [];
		const githubSync = {
			run: vi.fn(async (request: CodeGitHubSyncRequest): Promise<CodeGitHubSyncOutcome> => {
				syncCalls.push(request);
				if (request.op === "push") {
					return {
						schema: "qorpera.code-request-outcome/v1",
						state: "done",
						result: "pushed",
						githubRepo: request.githubRepo,
						localRef: headSha,
						remoteBranch: request.remoteBranch ?? `qorpera/website-${headSha.slice(0, 8)}`,
						headSha,
						previousRemoteSha: null,
						created: true,
					};
				}
				return {
					schema: "qorpera.code-request-outcome/v1",
					state: "done",
					result: "pr_created",
					githubRepo: request.githubRepo,
					number: 42,
					url: "https://github.com/Qorpera/Qorpera_Website/pull/42",
					prState: "open",
					headBranch: request.headBranch ?? `qorpera/website-${headSha.slice(0, 8)}`,
					baseBranch: "master",
					title: request.title ?? "Publish Qorpera Website",
					headSha,
					draft: false,
					updatedAt: "2026-12-11T15:00:00Z",
				};
			}),
		};
		const worker = new SurfaceCodeHostWorker({ control, hosts, githubSync });
		const result = await worker.pass(new AbortController().signal);
		expect(result).toMatchObject({ publishes: 1, failed: 0 });
		expect(syncCalls.map((item) => item.op)).toEqual(["push", "create_pr"]);
		expect(syncCalls[0]).toMatchObject({
			githubRepo: "Qorpera/Qorpera_Website",
			remoteBranch: `qorpera/website-${headSha.slice(0, 8)}`,
			localRef: headSha,
			allowDefaultBranch: false,
		});
		expect(syncCalls[1]).toMatchObject({
			requestId: JOB_ID,
			token: LEASE_TOKEN,
			githubRepo: "Qorpera/Qorpera_Website",
			headBranch: `qorpera/website-${headSha.slice(0, 8)}`,
			baseBranch: "master",
		});
		const completion = calls.find((entry) => entry.method === "qorpera_surface_complete_publish");
		expect(completion?.args).toMatchObject({
			p_job_id: JOB_ID,
			p_status: "published",
			p_published_head_sha: headSha,
			p_pr_number: 42,
		});
	});

	it("pushes directly to defaultBranch when publishTarget is github_push", async () => {
		const { headSha, hosts } = await createGitFixture();
		const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
		const control: SurfaceCodeHostControl = {
			call: vi.fn(async (method, args) => {
				calls.push({ method, args });
				if (method === "qorpera_surface_claim_pending_jobs_for_lane") {
					return {
						sessions: [],
						previews: [],
						merges: [],
						publishes: [makePublishRow(headSha, { publishTarget: "github_push", defaultBranch: "production" })],
						cleanups: [],
					};
				}
				return { jobId: JOB_ID, status: "published" };
			}),
		};
		const syncCalls: CodeGitHubSyncRequest[] = [];
		const githubSync = {
			run: vi.fn(async (request: CodeGitHubSyncRequest): Promise<CodeGitHubSyncOutcome> => {
				syncCalls.push(request);
				return {
					schema: "qorpera.code-request-outcome/v1",
					state: "done",
					result: "pushed",
					githubRepo: request.githubRepo,
					localRef: headSha,
					remoteBranch: request.remoteBranch ?? "production",
					headSha,
					previousRemoteSha: null,
					created: false,
				};
			}),
		};
		const worker = new SurfaceCodeHostWorker({ control, hosts, githubSync });
		const result = await worker.pass(new AbortController().signal);
		expect(result).toMatchObject({ publishes: 1, failed: 0 });
		expect(syncCalls).toHaveLength(1);
		expect(syncCalls[0]).toMatchObject({
			op: "push",
			githubRepo: "Qorpera/Qorpera_Website",
			remoteBranch: "production",
			localRef: headSha,
			allowDefaultBranch: true,
		});
		const completion = calls.find((entry) => entry.method === "qorpera_surface_complete_publish");
		expect(completion?.args).toMatchObject({
			p_job_id: JOB_ID,
			p_status: "published",
			p_published_head_sha: headSha,
		});
	});

	it("fails cleanly when GitHub refuses a direct push to a protected branch", async () => {
		const { headSha, hosts } = await createGitFixture();
		const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
		const control: SurfaceCodeHostControl = {
			call: vi.fn(async (method, args) => {
				calls.push({ method, args });
				if (method === "qorpera_surface_claim_pending_jobs_for_lane") {
					return {
						sessions: [],
						previews: [],
						merges: [],
						publishes: [makePublishRow(headSha, { publishTarget: "github_push" })],
						cleanups: [],
					};
				}
				return { jobId: JOB_ID, status: "failed" };
			}),
		};
		const githubSync = {
			run: vi.fn(
				async (): Promise<CodeGitHubSyncOutcome> => ({
					schema: "qorpera.code-request-outcome/v1",
					state: "refused",
					code: "GITHUB_SYNC_DEFAULT_BRANCH_PROTECTED",
				}),
			),
		};
		const worker = new SurfaceCodeHostWorker({ control, hosts, githubSync });
		await worker.pass(new AbortController().signal);
		const completion = calls.find((entry) => entry.method === "qorpera_surface_complete_publish");
		expect(completion?.args).toMatchObject({
			p_job_id: JOB_ID,
			p_status: "failed",
			p_error_detail: "Default branch is protected on GitHub. Switch publish target to GitHub PR.",
		});
	});
});
