import { execFile, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	CodeGitHubSync,
	type CodeGitHubSyncRequest,
	codeGitHubSyncOutcomeOf,
	codeGitHubSyncRequestOf,
} from "../src/code-github-sync.ts";
import {
	CODE_AREA_IN_QORPERA_REF,
	type CodeHostCommand,
	type CodeHostGcBlock,
	type CodeHostLayout,
	startCodeArea,
} from "../src/code-host-jobs.ts";
import type { CodeHostJobs } from "../src/code-host-views.ts";
import { codingErrorDetail } from "../src/coding-error-detail.ts";
import type { CodingRepositoryCredentials } from "../src/coding-executor-host.ts";
import { type CodingBrokerGitCommand, codingBrokerGitFailure } from "../src/coding-git.ts";
import { CodingSecretMask } from "../src/coding-secret-mask.ts";
import { localShell } from "./helpers/code-host-shell.ts";

const exec = promisify(execFile);
const GIT = "/usr/bin/git";
const COMPANY = "11111111-1111-4111-8111-111111111111";
const ENVIRONMENT = "22222222-2222-4222-8222-222222222222";
const REQUEST = "33333333-3333-4333-8333-333333333333";
const TOKEN = "44444444-4444-4444-8444-444444444444";
const GH_TOKEN = "ghp_1234567890abcdef1234567890abcdef1234";
const BLOCK: CodeHostGcBlock = {
	begin: async () => ({ state: "blocking", held: 0 }),
	end: async () => undefined,
};
const roots: string[] = [];
const FETCH_STEP = ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head"];

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function gitEnv(home: string): Record<string, string> {
	return {
		PATH: "/usr/bin:/bin",
		HOME: home,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_SYSTEM: "/dev/null",
		GIT_AUTHOR_NAME: "Test",
		GIT_AUTHOR_EMAIL: "test@example.invalid",
		GIT_COMMITTER_NAME: "Test",
		GIT_COMMITTER_EMAIL: "test@example.invalid",
	};
}

async function runBrokerGitLocally(remoteBareDir: string, command: CodingBrokerGitCommand): Promise<string> {
	const args = command.args.map((arg) =>
		arg === "https://github.com/acme/shop.git" ? `file://${remoteBareDir}` : arg,
	);
	const env = command.network ? { ...command.env, GIT_ALLOW_PROTOCOL: "file" } : command.env;
	return new Promise<string>((resolve, reject) => {
		const child = spawn(GIT, args, {
			cwd: command.cwd,
			env,
			stdio: [command.input ? "pipe" : "ignore", "pipe", "pipe"],
			signal: command.signal,
		});
		const out: Buffer[] = [];
		let errText = "";
		let failed = false;
		child.stdout?.on("data", (chunk: Buffer) => {
			if (command.output) {
				try {
					command.output.write(chunk);
				} catch {
					failed = true;
					child.kill("SIGKILL");
				}
				return;
			}
			out.push(chunk);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			errText += chunk.toString("utf8");
		});
		child.stdin?.on("error", () => undefined);
		child.stdin?.end(command.input);
		child.once("error", reject);
		child.once("close", (status) => {
			if (failed || status !== 0) reject(new Error(errText.trim() || `git exited ${status ?? 1}`));
			else resolve(Buffer.concat(out).toString("utf8"));
		});
	});
}

function gitStep(command: CodingBrokerGitCommand): string[] {
	let at = 0;
	while (at < command.args.length && command.args[at]?.startsWith("-")) at += command.args[at] === "-c" ? 2 : 1;
	return command.args.slice(at);
}

function prerequisitesOf(bundle: Buffer): string[] {
	const header = bundle.subarray(0, bundle.indexOf("\n\n")).toString("latin1");
	return header
		.split("\n")
		.filter((line) => line.startsWith("-"))
		.map((line) => line.slice(1, 41))
		.sort();
}

async function shallowOf(gitDir: string): Promise<string[]> {
	return readFile(join(gitDir, "shallow"), "latin1")
		.then((text) => text.split("\n").filter(Boolean))
		.catch(() => []);
}

class History {
	readonly #lines: string[] = [];
	#mark = 0;
	#time = 1_700_000_000;

	commit(ref: string, from: string | null, file: string, merge?: string): string {
		const mark = `:${++this.#mark}`;
		const message = `${file} ${this.#mark}\n`;
		const content = `${file} at ${this.#mark}\n`;
		this.#lines.push(
			`commit ${ref}\nmark ${mark}\ncommitter Test <test@example.invalid> ${this.#time++} +0000\n`,
			`data ${Buffer.byteLength(message)}\n${message}`,
			...(from ? [`from ${from}\n`] : []),
			...(merge ? [`merge ${merge}\n`] : []),
			`M 100644 inline ${file}\ndata ${Buffer.byteLength(content)}\n${content}\n`,
		);
		return mark;
	}

	async write(gitDir: string, env: Record<string, string>): Promise<Map<string, string>> {
		const marks = join(gitDir, "fixture-marks");
		await new Promise<void>((resolve, reject) => {
			const child = spawn(
				GIT,
				["--git-dir", gitDir, "fast-import", "--quiet", "--force", `--export-marks=${marks}`],
				{
					env,
					stdio: ["pipe", "ignore", "inherit"],
				},
			);
			child.once("error", reject);
			child.once("close", (status) => (status === 0 ? resolve() : reject(new Error(`fast-import ${status}`))));
			child.stdin.end(this.#lines.join(""));
		});
		this.#lines.length = 0;
		const text = await readFile(marks, "utf8");
		await rm(marks);
		return new Map(
			text
				.split("\n")
				.filter(Boolean)
				.map((line) => line.split(" ") as [string, string]),
		);
	}
}

async function setupFixture(
	options: { onGit?: (command: CodingBrokerGitCommand) => Promise<void>; fetchDepths?: readonly number[] } = {},
) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "code-github-sync-test-")));
	roots.push(root);
	const companyRoot = join(root, "company");
	const scratchRoot = join(root, "scratch");
	const brokerRoot = join(root, "broker");
	const remoteBare = join(root, "remote.git");
	const workDir = join(root, "work");
	await Promise.all([mkdir(companyRoot), mkdir(scratchRoot), mkdir(brokerRoot, { mode: 0o700 }), mkdir(workDir)]);
	const env = gitEnv(root);
	const layout: CodeHostLayout = { companyRoot, scratchRoot, git: GIT };
	const shellLog: CodeHostCommand[] = [];
	const baseShell = localShell(shellLog);
	const shell =
		process.platform === "darwin"
			? {
					run(command: CodeHostCommand, signal: AbortSignal) {
						let argv = command.argv.filter((arg) => arg !== "--ref-format=files");
						if (argv[0] === "/usr/bin/mkdir") argv[0] = "/bin/mkdir";
						else if (argv[0] === "/usr/bin/rm") argv[0] = "/bin/rm";
						else if (argv[0] === "/usr/bin/chmod") argv[0] = "/bin/chmod";
						else if (argv[0] === "/usr/bin/dd") argv[0] = "/bin/dd";
						else if (argv[0] === "/usr/bin/find" && argv.includes("-printf")) {
							argv = [
								"/bin/sh",
								"-c",
								'for p in "$1"/pack-*.pack; do [ -f "$p" ] || continue; printf "%s %s\\n" "$(stat -f %z "$p")" "$p"; done',
								"sh",
								argv[1]!,
							];
						} else if (argv[0] === "/bin/sh" && argv[1] === "-c" && typeof argv[2] === "string") {
							argv[2] = argv[2]
								.replaceAll("mv -fT", "mv -f")
								.replaceAll("sha256sum", "shasum -a 256")
								.replaceAll("/usr/bin/mkdir", "/bin/mkdir")
								.replaceAll("/usr/bin/rm", "/bin/rm");
						}
						return baseShell.run({ ...command, argv }, signal);
					},
				}
			: baseShell;

	const hosts: Pick<CodeHostJobs, "run"> = {
		run: async (_companyId, _environmentId, signal, fn) => fn({ shell, layout, signal }, BLOCK),
	};

	await startCodeArea(
		{ shell, layout, signal: new AbortController().signal },
		{ repository: { host: "qorpera", owner: "company", name: "shop", baseBranch: "main" } },
	);

	const localRepo = join(companyRoot, "code/company/shop/repo.git");
	const initClone = await mkdtemp(join(root, "local-init-"));
	await exec(GIT, ["clone", "--quiet", `file://${localRepo}`, initClone], {
		cwd: root,
		env: { ...env, GIT_ALLOW_PROTOCOL: "file" },
	});
	await writeFile(join(initClone, "README.md"), "initial\n", "utf8");
	await exec(GIT, ["-C", initClone, "add", "README.md"], { cwd: root, env });
	await exec(GIT, ["-C", initClone, "commit", "--quiet", "-m", "Initial commit"], { cwd: root, env });
	const initialMain = (await exec(GIT, ["-C", initClone, "rev-parse", "HEAD"], { cwd: root, env })).stdout.trim();
	await exec(GIT, ["-C", initClone, "push", "--quiet", `file://${localRepo}`, "main:refs/heads/main"], {
		cwd: root,
		env: { ...env, GIT_ALLOW_PROTOCOL: "file" },
	});

	await exec(GIT, ["init", "--bare", "--template=", "--initial-branch=main", remoteBare], { cwd: root, env });
	await exec(GIT, ["--git-dir", remoteBare, "config", "uploadpack.allowAnySHA1InWant", "true"], { cwd: root, env });
	await exec(
		GIT,
		["--git-dir", localRepo, "push", "--quiet", `file://${remoteBare}`, "refs/heads/main:refs/heads/main"],
		{
			cwd: root,
			env: { ...env, GIT_ALLOW_PROTOCOL: "file" },
		},
	);
	await exec(GIT, ["clone", "--quiet", `file://${remoteBare}`, workDir], {
		cwd: root,
		env: { ...env, GIT_ALLOW_PROTOCOL: "file" },
	});

	const commitOnRemote = async (branch: string, files: Record<string, string>, message: string): Promise<string> => {
		await exec(GIT, ["-C", workDir, "fetch", "--quiet", "origin"], {
			cwd: root,
			env: { ...env, GIT_ALLOW_PROTOCOL: "file" },
		});
		const remoteExists = await exec(GIT, ["-C", workDir, "show-ref", "--verify", `refs/remotes/origin/${branch}`], {
			cwd: root,
			env,
		}).catch(() => null);
		if (remoteExists) {
			await exec(GIT, ["-C", workDir, "checkout", "--quiet", "-B", branch, `origin/${branch}`], { cwd: root, env });
		} else {
			await exec(GIT, ["-C", workDir, "checkout", "--quiet", "-B", branch], { cwd: root, env });
		}
		for (const [rel, content] of Object.entries(files)) {
			const full = join(workDir, rel);
			await mkdir(join(full, ".."), { recursive: true });
			await writeFile(full, content, "utf8");
		}
		await exec(GIT, ["-C", workDir, "add", "-A"], { cwd: root, env });
		await exec(GIT, ["-C", workDir, "commit", "--quiet", "-m", message], { cwd: root, env });
		await exec(GIT, ["-C", workDir, "push", "--quiet", "origin", `${branch}:${branch}`], {
			cwd: root,
			env: { ...env, GIT_ALLOW_PROTOCOL: "file" },
		});
		return (await exec(GIT, ["-C", workDir, "rev-parse", "HEAD"], { cwd: root, env })).stdout.trim();
	};

	const commitOnLocal = async (branch: string, files: Record<string, string>, message: string): Promise<string> => {
		const scratchClone = await mkdtemp(join(root, "local-edit-"));
		await exec(GIT, ["clone", "--quiet", `file://${localRepo}`, scratchClone], {
			cwd: root,
			env: { ...env, GIT_ALLOW_PROTOCOL: "file" },
		});
		const exists = await exec(GIT, ["-C", scratchClone, "show-ref", "--verify", `refs/heads/${branch}`], {
			cwd: root,
			env,
		}).catch(() => null);
		if (exists) {
			await exec(GIT, ["-C", scratchClone, "checkout", "--quiet", branch], { cwd: root, env });
		} else {
			await exec(GIT, ["-C", scratchClone, "checkout", "--quiet", "-b", branch], { cwd: root, env });
		}
		for (const [rel, content] of Object.entries(files)) {
			const full = join(scratchClone, rel);
			await mkdir(join(full, ".."), { recursive: true });
			await writeFile(full, content, "utf8");
		}
		await exec(GIT, ["-C", scratchClone, "add", "-A"], { cwd: root, env });
		await exec(GIT, ["-C", scratchClone, "commit", "--quiet", "-m", message], { cwd: root, env });
		const sha = (await exec(GIT, ["-C", scratchClone, "rev-parse", "HEAD"], { cwd: root, env })).stdout.trim();
		await exec(
			GIT,
			["-C", scratchClone, "push", "--quiet", `file://${localRepo}`, `${branch}:refs/heads/${branch}`],
			{
				cwd: root,
				env: { ...env, GIT_ALLOW_PROTOCOL: "file" },
			},
		);
		return sha;
	};

	const credentials: CodingRepositoryCredentials = {
		withRepositoryToken: vi.fn(async (_scope, _repo, use) => use(GH_TOKEN)),
	};

	const fetchMock = vi.fn<typeof fetch>();
	const gitCommands: CodingBrokerGitCommand[] = [];
	const steps: string[][] = [];
	const bundles: { prerequisites: string[]; shallow: string[] }[] = [];
	const reports: Record<string, unknown>[] = [];
	const runGit = async (command: CodingBrokerGitCommand) => {
		gitCommands.push(command);
		const step = gitStep(command);
		steps.push(step);
		await options.onGit?.(command);
		const output = await runBrokerGitLocally(remoteBare, command);
		if (step[0] === "bundle" && step[1] === "create") {
			bundles.push({
				prerequisites: prerequisitesOf(await readFile(step[3] as string)),
				shallow: await shallowOf(command.cwd),
			});
		}
		return output;
	};
	const syncer = new CodeGitHubSync({
		hosts,
		credentials,
		scratchRoot: brokerRoot,
		runGit,
		fetch: fetchMock,
		report: (event) => reports.push(event),
		...(options.fetchDepths ? { fetchDepths: options.fetchDepths } : {}),
	});

	const baseRequest = {
		kind: "github_sync" as const,
		requestId: REQUEST,
		token: TOKEN,
		companyId: COMPANY,
		environmentId: ENVIRONMENT,
		owner: "company",
		name: "shop",
		githubRepo: "acme/shop",
		githubOwner: "acme",
		githubName: "shop",
	};

	const remoteHead = async (branch: string): Promise<string> =>
		(
			await exec(GIT, ["--git-dir", remoteBare, "rev-parse", `refs/heads/${branch}`], { cwd: root, env })
		).stdout.trim();
	const keptHead = async (ref: string): Promise<string> =>
		(await exec(GIT, ["--git-dir", localRepo, "rev-parse", ref], { cwd: root, env })).stdout.trim();
	const writeRemote = (history: History) => history.write(remoteBare, env);
	const setKeptMain = async (sha: string) => {
		await exec(GIT, ["--git-dir", remoteBare, "push", "--quiet", `file://${localRepo}`, `${sha}:refs/heads/main`], {
			cwd: root,
			env: { ...env, GIT_ALLOW_PROTOCOL: "file" },
		});
	};

	return {
		syncer,
		hosts,
		runGit,
		gitCommands,
		steps,
		bundles,
		reports,
		brokerRoot,
		remoteHead,
		keptHead,
		writeRemote,
		setKeptMain,
		localRepo,
		remoteBare,
		initialMain,
		commitOnRemote,
		commitOnLocal,
		credentials,
		fetchMock,
		baseRequest,
		inQorperaRef: CODE_AREA_IN_QORPERA_REF,
	};
}

describe("codeGitHubSyncRequestOf / codeGitHubSyncOutcomeOf", () => {
	it("parses valid requests for all four ops and rejects invalid shapes", () => {
		const common = {
			kind: "github_sync",
			requestId: REQUEST,
			token: TOKEN,
			companyId: COMPANY,
			environmentId: ENVIRONMENT,
			owner: "company",
			name: "shop",
		};
		expect(
			codeGitHubSyncRequestOf({
				...common,
				op: "sync",
				githubSync: { githubRepo: "acme/shop", remoteBranch: "main" },
			}),
		).toMatchObject({ op: "sync", githubRepo: "acme/shop", remoteBranch: "main" });
		expect(
			codeGitHubSyncRequestOf({
				...common,
				op: "push",
				githubSync: { githubRepo: "acme/shop", remoteBranch: "feat/a", localRef: "refs/heads/main" },
			}),
		).toMatchObject({ op: "push", allowDefaultBranch: false });
		expect(
			codeGitHubSyncRequestOf({
				...common,
				op: "create_pr",
				githubSync: { githubRepo: "acme/shop", headBranch: "feat/a", baseBranch: "main", title: "Ship feature" },
			}),
		).toMatchObject({ op: "create_pr", draft: false });
		expect(() =>
			codeGitHubSyncRequestOf({ ...common, op: "sync", githubSync: { githubRepo: "bad", remoteBranch: "main" } }),
		).toThrow("CODE_REQUEST_INVALID");
		for (const badLocalRef of [
			"--all",
			"-n",
			"refs/qorpera/in-qorpera",
			"refs/qorpera/sites/change-1",
			"refs/heads/a..b",
			"refs/heads/feat a",
			"refs/heads/feat\n--all",
			"HEAD",
			"refs/remotes/origin/main",
		]) {
			expect(
				() =>
					codeGitHubSyncRequestOf({
						...common,
						op: "push",
						githubSync: { githubRepo: "acme/shop", remoteBranch: "feat/a", localRef: badLocalRef },
					}),
				badLocalRef,
			).toThrow("CODE_REQUEST_INVALID");
		}
		expect(
			codeGitHubSyncRequestOf({
				...common,
				op: "push",
				githubSync: { githubRepo: "acme/shop", remoteBranch: "feat/a", localRef: "refs/tags/v1.0.0" },
			}),
		).toMatchObject({ op: "push", localRef: "refs/tags/v1.0.0" });
		expect(
			codeGitHubSyncRequestOf({
				...common,
				op: "push",
				githubSync: { githubRepo: "acme/shop", remoteBranch: "feat/a", localRef: "a".repeat(40) },
			}),
		).toMatchObject({ op: "push", localRef: "a".repeat(40) });
		expect(() => codeGitHubSyncOutcomeOf({ schema: "bad", state: "busy" })).toThrow(
			"CODE_GITHUB_SYNC_OUTCOME_INVALID",
		);
		for (const badOutcome of [
			{ schema: "qorpera.code-request-outcome/v1", state: "done", result: "synced" },
			{
				schema: "qorpera.code-request-outcome/v1",
				state: "done",
				result: "synced",
				githubRepo: "acme/shop",
				remoteBranch: "main",
				remoteSha: "not-a-sha",
				mainSha: "a".repeat(40),
				ahead: 0,
				behind: 0,
				diverged: false,
			},
			{
				schema: "qorpera.code-request-outcome/v1",
				state: "done",
				result: "pulled",
				githubRepo: "acme/shop",
				remoteBranch: "main",
				mainBefore: "a".repeat(40),
				mainAfter: "b".repeat(40),
				remoteSha: "b".repeat(40),
				mode: "rebased",
				commitsPulled: 1,
			},
			{
				schema: "qorpera.code-request-outcome/v1",
				state: "done",
				result: "pushed",
				githubRepo: "acme/shop",
				localRef: "--all",
				remoteBranch: "feat/a",
				headSha: "a".repeat(40),
				previousRemoteSha: null,
				created: true,
			},
			{
				schema: "qorpera.code-request-outcome/v1",
				state: "done",
				result: "pr_created",
				githubRepo: "acme/shop",
				number: 0,
				url: "http://insecure.example/1",
			},
		]) {
			expect(() => codeGitHubSyncOutcomeOf(badOutcome), JSON.stringify(badOutcome)).toThrow(
				"CODE_GITHUB_SYNC_OUTCOME_INVALID",
			);
		}
	});
});

describe("CodeGitHubSync", () => {
	it("syncs remote branch status, reports ahead/behind/diverged, and handles missing remote branch", async () => {
		const f = await setupFixture();
		const remoteSha = await f.commitOnRemote("main", { "remote.txt": "from github\n" }, "Remote change");
		const localSha = await f.commitOnLocal("main", { "local.txt": "from qorpera\n" }, "Local change");

		const synced = await f.syncer.run(
			{ ...f.baseRequest, op: "sync", remoteBranch: "main" },
			new AbortController().signal,
		);
		expect(synced).toEqual({
			schema: "qorpera.code-request-outcome/v1",
			state: "done",
			result: "synced",
			githubRepo: "acme/shop",
			remoteBranch: "main",
			remoteSha,
			mainSha: localSha,
			ahead: 1,
			behind: 1,
			diverged: true,
		});

		const missing = await f.syncer.run(
			{ ...f.baseRequest, op: "sync", remoteBranch: "does-not-exist" },
			new AbortController().signal,
		);
		expect(missing).toMatchObject({
			state: "done",
			result: "synced",
			remoteBranch: "does-not-exist",
			remoteSha: null,
			behind: 0,
			diverged: false,
		});
	});

	it("pulls fast-forward, merges non-conflicting divergence, and refuses conflicting pulls", async () => {
		const f = await setupFixture();
		const remoteFf = await f.commitOnRemote("main", { "a.txt": "ff\n" }, "Remote FF");

		const ff = await f.syncer.run(
			{ ...f.baseRequest, op: "pull", remoteBranch: "main" },
			new AbortController().signal,
		);
		expect(ff).toEqual({
			schema: "qorpera.code-request-outcome/v1",
			state: "done",
			result: "pulled",
			githubRepo: "acme/shop",
			remoteBranch: "main",
			mainBefore: f.initialMain,
			mainAfter: remoteFf,
			remoteSha: remoteFf,
			mode: "fast-forward",
			commitsPulled: 1,
		});

		const unchanged = await f.syncer.run(
			{ ...f.baseRequest, op: "pull", remoteBranch: "main" },
			new AbortController().signal,
		);
		expect(unchanged).toMatchObject({ state: "done", result: "pulled", mode: "unchanged", commitsPulled: 0 });

		await f.commitOnLocal("main", { "local-only.txt": "local\n" }, "Local side");
		const remoteDiv = await f.commitOnRemote("main", { "remote-only.txt": "remote\n" }, "Remote side");
		const merged = await f.syncer.run(
			{ ...f.baseRequest, op: "pull", remoteBranch: "main" },
			new AbortController().signal,
		);
		expect(merged).toMatchObject({
			state: "done",
			result: "pulled",
			mode: "merged",
			remoteSha: remoteDiv,
			commitsPulled: 1,
		});

		await f.commitOnLocal("main", { "README.md": "local edit\n" }, "Local conflict");
		await f.commitOnRemote("main", { "README.md": "remote edit\n" }, "Remote conflict");
		const conflict = await f.syncer.run(
			{ ...f.baseRequest, op: "pull", remoteBranch: "main" },
			new AbortController().signal,
		);
		expect(conflict).toMatchObject({
			state: "refused",
			code: "GITHUB_SYNC_CONFLICT",
			paths: ["README.md"],
		});
	});

	it("guards default branch, enforces fast-forward, scans for secrets and .env files, and pushes clean branches", async () => {
		const f = await setupFixture();
		const featSha = await f.commitOnLocal("feat/clean", { "feature.ts": "export const ok = true;\n" }, "Add feature");

		const protectedDefault = await f.syncer.run(
			{
				...f.baseRequest,
				op: "push",
				localRef: "refs/heads/feat/clean",
				remoteBranch: "main",
				allowDefaultBranch: false,
			},
			new AbortController().signal,
		);
		expect(protectedDefault).toMatchObject({
			state: "refused",
			code: "GITHUB_SYNC_DEFAULT_BRANCH_PROTECTED",
		});

		const pushed = await f.syncer.run(
			{
				...f.baseRequest,
				op: "push",
				localRef: "refs/heads/feat/clean",
				remoteBranch: "feat/clean",
				allowDefaultBranch: false,
			},
			new AbortController().signal,
		);
		expect(pushed).toEqual({
			schema: "qorpera.code-request-outcome/v1",
			state: "done",
			result: "pushed",
			githubRepo: "acme/shop",
			localRef: "refs/heads/feat/clean",
			remoteBranch: "feat/clean",
			headSha: featSha,
			previousRemoteSha: null,
			created: true,
		});

		await f.commitOnRemote("feat/clean", { "remote-ahead.txt": "diverged\n" }, "Remote moved");
		const nonFf = await f.syncer.run(
			{
				...f.baseRequest,
				op: "push",
				localRef: "refs/heads/feat/clean",
				remoteBranch: "feat/clean",
				allowDefaultBranch: false,
			},
			new AbortController().signal,
		);
		expect(nonFf).toMatchObject({ state: "refused", code: "GITHUB_SYNC_NON_FAST_FORWARD" });

		await f.commitOnLocal("feat/env-leak", { ".env": "API_KEY=plain\n" }, "Accidentally commit env");
		const envLeak = await f.syncer.run(
			{
				...f.baseRequest,
				op: "push",
				localRef: "refs/heads/feat/env-leak",
				remoteBranch: "feat/env-leak",
				allowDefaultBranch: false,
			},
			new AbortController().signal,
		);
		expect(envLeak).toMatchObject({
			state: "refused",
			code: "GITHUB_SYNC_SECRET_DETECTED",
			paths: [".env"],
		});

		await f.commitOnLocal("feat/key-leak", { "config.ts": `export const k = "${GH_TOKEN}";\n` }, "Leak token");
		const keyLeak = await f.syncer.run(
			{
				...f.baseRequest,
				op: "push",
				localRef: "refs/heads/feat/key-leak",
				remoteBranch: "feat/key-leak",
				allowDefaultBranch: false,
			},
			new AbortController().signal,
		);
		expect(keyLeak).toMatchObject({
			state: "refused",
			code: "GITHUB_SYNC_SECRET_DETECTED",
			paths: ["config.ts"],
		});
	});

	it("scans blobs larger than 64 KiB, catches non-ASCII .env paths, enforces vault secret masks, and short-circuits no-op syncs without fetching", async () => {
		const f = await setupFixture();
		const bigContent = `${"x".repeat(120_000)}\nconst key = "AKIAIOSFODNN7EXAMPLE";\n${"y".repeat(40_000)}\n`;
		await f.commitOnLocal("feat/large-secret", { "dist/bundle.js": bigContent }, "Large bundle leak");
		const largeLeak = await f.syncer.run(
			{
				...f.baseRequest,
				op: "push",
				localRef: "refs/heads/feat/large-secret",
				remoteBranch: "feat/large-secret",
				allowDefaultBranch: false,
			},
			new AbortController().signal,
		);
		expect(largeLeak).toMatchObject({
			state: "refused",
			code: "GITHUB_SYNC_SECRET_DETECTED",
			paths: ["dist/bundle.js"],
		});

		await f.commitOnLocal("feat/unicode-env", { "café/.env": "SECRET=1\n" }, "Unicode env leak");
		const unicodeEnvLeak = await f.syncer.run(
			{
				...f.baseRequest,
				op: "push",
				localRef: "refs/heads/feat/unicode-env",
				remoteBranch: "feat/unicode-env",
				allowDefaultBranch: false,
			},
			new AbortController().signal,
		);
		expect(unicodeEnvLeak).toMatchObject({
			state: "refused",
			code: "GITHUB_SYNC_SECRET_DETECTED",
			paths: ["café/.env"],
		});

		const vaultSecret = "vault-super-secret-value-9876543210";
		const maskedSyncer = new CodeGitHubSync({
			hosts: f.hosts,
			credentials: f.credentials,
			scratchRoot: f.brokerRoot,
			runGit: f.runGit,
			fetch: f.fetchMock,
			secrets: new CodingSecretMask([vaultSecret]),
		});
		await f.commitOnLocal(
			"feat/vault-secret",
			{ "dump.sql": `${"a".repeat(90_000)}\nINSERT INTO t VALUES ('${vaultSecret}');\n` },
			"Large vault leak",
		);
		const vaultLeak = await maskedSyncer.run(
			{
				...f.baseRequest,
				op: "push",
				localRef: "refs/heads/feat/vault-secret",
				remoteBranch: "feat/vault-secret",
				allowDefaultBranch: false,
			},
			new AbortController().signal,
		);
		expect(vaultLeak).toMatchObject({
			state: "refused",
			code: "GITHUB_SYNC_SECRET_DETECTED",
			paths: ["dump.sql"],
		});
		expect(JSON.stringify(vaultLeak)).not.toContain(vaultSecret);

		f.gitCommands.length = 0;
		const noopSync = await f.syncer.run(
			{ ...f.baseRequest, op: "sync", remoteBranch: "main" },
			new AbortController().signal,
		);
		expect(noopSync).toMatchObject({
			state: "done",
			result: "synced",
			remoteSha: f.initialMain,
			mainSha: f.initialMain,
			ahead: 0,
			behind: 0,
			diverged: false,
		});
		expect(f.gitCommands.some((c) => c.args.includes("fetch"))).toBe(false);
		expect(f.gitCommands.some((c) => c.args.includes("bundle"))).toBe(false);
	});

	it("creates GitHub pull requests, recovers idempotently on 422 already-exists, and surfaces other 422 refusals", async () => {
		const f = await setupFixture();
		f.fetchMock
			.mockResolvedValueOnce(
				Response.json(
					{
						number: 23,
						html_url: "https://github.com/acme/shop/pull/23",
						state: "open",
						title: "Ship billing",
						draft: true,
						head: { ref: "feat/billing", sha: "a".repeat(40) },
						base: { ref: "main" },
						updated_at: "2026-11-27T14:00:00Z",
					},
					{ status: 201 },
				),
			)
			.mockResolvedValueOnce(
				Response.json(
					{
						message: "Validation Failed",
						errors: [{ message: "A pull request already exists for acme:feat/billing." }],
					},
					{ status: 422 },
				),
			)
			.mockResolvedValueOnce(
				Response.json(
					[
						{
							number: 23,
							html_url: "https://github.com/acme/shop/pull/23",
							state: "open",
							title: "Ship billing",
							draft: true,
							head: { ref: "feat/billing", sha: "a".repeat(40) },
							base: { ref: "main" },
							updated_at: "2026-11-27T14:00:00Z",
						},
					],
					{ status: 200 },
				),
			)
			.mockResolvedValueOnce(
				Response.json(
					{
						message: "Validation Failed",
						errors: [{ message: "A pull request already exists for acme:feat/billing." }],
					},
					{ status: 422 },
				),
			)
			.mockResolvedValueOnce(new Response("<html>not json</html>", { status: 200 }))
			.mockResolvedValueOnce(
				Response.json(
					{ message: "Validation Failed", errors: [{ message: "No commits between main and feat/empty" }] },
					{ status: 422 },
				),
			);

		const req: CodeGitHubSyncRequest = {
			...f.baseRequest,
			op: "create_pr",
			headBranch: "feat/billing",
			baseBranch: "main",
			title: "Ship billing",
			body: "Details",
			draft: true,
			sessionId: "93800000-0000-4000-8000-000000000009",
		};
		const created = await f.syncer.run(req, new AbortController().signal);
		expect(created).toEqual({
			schema: "qorpera.code-request-outcome/v1",
			state: "done",
			result: "pr_created",
			githubRepo: "acme/shop",
			number: 23,
			url: "https://github.com/acme/shop/pull/23",
			prState: "open",
			headBranch: "feat/billing",
			baseBranch: "main",
			title: "Ship billing",
			headSha: "a".repeat(40),
			draft: true,
			updatedAt: "2026-11-27T14:00:00Z",
			sessionId: "93800000-0000-4000-8000-000000000009",
		});

		const retried = await f.syncer.run(req, new AbortController().signal);
		expect(retried).toEqual(created);

		const badLookupJson = await f.syncer.run(req, new AbortController().signal);
		expect(badLookupJson).toEqual({
			schema: "qorpera.code-request-outcome/v1",
			state: "refused",
			code: "GITHUB_SYNC_PR_REFUSED",
			messages: ["A pull request already exists for acme:feat/billing."],
		});

		const refused = await f.syncer.run(
			{ ...req, headBranch: "feat/empty", sessionId: undefined },
			new AbortController().signal,
		);
		expect(refused).toEqual({
			schema: "qorpera.code-request-outcome/v1",
			state: "refused",
			code: "GITHUB_SYNC_PR_REFUSED",
			messages: ["No commits between main and feat/empty"],
		});
	});
	it("pulls only what the kept copy lacks, 300+ commits behind with a merge, from a shallow fetch", async () => {
		const f = await setupFixture();
		const history = new History();
		let old = f.initialMain;
		const oldMarks: string[] = [];
		for (let index = 0; index < 600; index++) {
			old = history.commit("refs/heads/main", old, "old.txt");
			oldMarks.push(old);
		}
		const oldShas = await f.writeRemote(history);
		const forkSha = oldShas.get(oldMarks[9] as string) as string;
		const keptSha = oldShas.get(oldMarks[599] as string) as string;
		await f.setKeptMain(keptSha);

		let side: string = forkSha;
		for (let index = 0; index < 3; index++) side = history.commit("refs/fixture/side", side, "side.txt");
		let main: string = keptSha;
		for (let index = 0; index < 320; index++) main = history.commit("refs/heads/main", main, "new.txt");
		main = history.commit("refs/heads/main", main, "merged.txt", side);
		for (let index = 0; index < 5; index++) main = history.commit("refs/heads/main", main, "new.txt");
		await f.writeRemote(history);
		const tip = await f.remoteHead("main");

		const pulled = await f.syncer.run(
			{ ...f.baseRequest, op: "pull", remoteBranch: "main" },
			new AbortController().signal,
		);
		expect(pulled).toEqual({
			schema: "qorpera.code-request-outcome/v1",
			state: "done",
			result: "pulled",
			githubRepo: "acme/shop",
			remoteBranch: "main",
			mainBefore: keptSha,
			mainAfter: tip,
			remoteSha: tip,
			mode: "fast-forward",
			commitsPulled: 329,
		});
		const fetches = f.steps.filter((step) => step[0] === "fetch");
		expect(fetches.map((step) => step.find((arg) => arg.startsWith("--depth=")))).toEqual([
			"--depth=16",
			"--depth=32",
			"--depth=64",
			"--depth=128",
			"--depth=256",
			"--depth=512",
		]);
		expect(fetches.every((step) => step.at(-1) === `+${tip}:refs/heads/main`)).toBe(true);
		expect(f.bundles).toHaveLength(1);
		const [bundle] = f.bundles;
		expect(bundle?.prerequisites).toEqual([forkSha, keptSha].sort());
		expect(bundle?.shallow.length).toBeGreaterThan(0);
		expect(bundle?.shallow.some((sha) => bundle.prerequisites.includes(sha))).toBe(false);
		expect(await f.keptHead("refs/remotes/github/main")).toBe(tip);

		f.steps.length = 0;
		const unchanged = await f.syncer.run(
			{ ...f.baseRequest, op: "pull", remoteBranch: "main" },
			new AbortController().signal,
		);
		expect(unchanged).toMatchObject({ state: "done", result: "pulled", mode: "unchanged", commitsPulled: 0 });
		expect(f.steps.map((step) => step[0])).toEqual(["init", "ls-remote"]);

		f.steps.length = 0;
		const feature = await f.commitOnLocal("feat/big", { "feature.txt": "on top\n" }, "Feature on top");
		const pushed = await f.syncer.run(
			{ ...f.baseRequest, op: "push", localRef: "refs/heads/feat/big", remoteBranch: "feat/big" },
			new AbortController().signal,
		);
		expect(pushed).toMatchObject({ state: "done", result: "pushed", headSha: feature, created: true });
		expect(f.steps.filter((step) => step[0] === "fetch")).toEqual([
			[...FETCH_STEP, "--depth=1", "https://github.com/acme/shop.git", `${tip}:refs/qorpera/prerequisite/0`],
		]);
		expect(await f.remoteHead("feat/big")).toBe(feature);

		f.steps.length = 0;
		const mirrored = await f.syncer.run(
			{ ...f.baseRequest, op: "push", localRef: "refs/heads/main", remoteBranch: "mirror" },
			new AbortController().signal,
		);
		expect(mirrored).toMatchObject({ state: "done", result: "pushed", headSha: tip, created: true });
		expect(f.steps.filter((step) => step[0] === "fetch")).toEqual([
			[...FETCH_STEP, "--depth=1", "https://github.com/acme/shop.git", `${tip}:refs/qorpera/head`],
		]);
		expect(await f.remoteHead("mirror")).toBe(tip);
	});

	it("falls back to the whole branch when GitHub's history was replaced, and refuses a missing branch", async () => {
		const f = await setupFixture();
		const history = new History();
		let root: string | null = null;
		for (let index = 0; index < 1100; index++) root = history.commit("refs/heads/main", root, "rewritten.txt");
		await f.writeRemote(history);
		const tip = await f.remoteHead("main");

		const synced = await f.syncer.run(
			{ ...f.baseRequest, op: "sync", remoteBranch: "main" },
			new AbortController().signal,
		);
		expect(synced).toEqual({
			schema: "qorpera.code-request-outcome/v1",
			state: "done",
			result: "synced",
			githubRepo: "acme/shop",
			remoteBranch: "main",
			remoteSha: tip,
			mainSha: f.initialMain,
			ahead: 2,
			behind: 1100,
			diverged: true,
		});
		const fetches = f.steps.filter((step) => step[0] === "fetch");
		expect(fetches.map((step) => step.find((arg) => /^--(depth=\d+|unshallow)$/.test(arg)))).toEqual([
			"--depth=16",
			"--depth=32",
			"--depth=64",
			"--depth=128",
			"--depth=256",
			"--depth=512",
			"--depth=1024",
			"--depth=2048",
		]);
		expect(f.bundles).toEqual([{ prerequisites: [], shallow: [] }]);

		f.steps.length = 0;
		const missing = await f.syncer.run(
			{ ...f.baseRequest, op: "pull", remoteBranch: "gone" },
			new AbortController().signal,
		);
		expect(missing).toMatchObject({ state: "refused", code: "GITHUB_SYNC_REMOTE_BRANCH_MISSING" });
		expect(f.steps.map((step) => step[0])).toEqual(["init", "ls-remote"]);
	});

	it("unshallows once its deepest fetch reaches no known commit", async () => {
		const f = await setupFixture({ fetchDepths: [16, 32] });
		const history = new History();
		let root: string | null = null;
		for (let index = 0; index < 100; index++) root = history.commit("refs/heads/main", root, "rewritten.txt");
		await f.writeRemote(history);
		const tip = await f.remoteHead("main");
		const synced = await f.syncer.run(
			{ ...f.baseRequest, op: "sync", remoteBranch: "main" },
			new AbortController().signal,
		);
		expect(synced).toMatchObject({ state: "done", result: "synced", remoteSha: tip, behind: 100, diverged: true });
		expect(
			f.steps
				.filter((step) => step[0] === "fetch")
				.map((step) => step.find((arg) => /^--(depth=\d+|unshallow)$/.test(arg))),
		).toEqual(["--depth=16", "--depth=32", "--unshallow"]);
		expect(f.bundles).toEqual([{ prerequisites: [], shallow: [] }]);
	});

	it.runIf(process.getuid?.() !== 0)(
		"keeps the sync's own outcome when its scratch cannot be removed, and logs the cleanup",
		async () => {
			let held = "";
			const f = await setupFixture({
				onGit: async (command) => {
					if (held || gitStep(command)[0] !== "ls-remote") return;
					held = join(command.scratchRoot, "held");
					await mkdir(held);
					await writeFile(join(held, "file"), "kept\n");
					await chmod(held, 0o500);
				},
			});
			const remoteSha = await f.commitOnRemote("main", { "remote.txt": "from github\n" }, "Remote change");
			try {
				const synced = await f.syncer.run(
					{ ...f.baseRequest, op: "sync", remoteBranch: "main" },
					new AbortController().signal,
				);
				expect(synced).toMatchObject({ state: "done", result: "synced", remoteSha, behind: 1 });
				expect(f.reports).toEqual([
					expect.objectContaining({
						event: "code-github-sync-cleanup-error",
						requestId: REQUEST,
						op: "sync",
						error: expect.any(Error),
					}),
				]);
			} finally {
				if (held) await chmod(held, 0o700);
			}
		},
	);

	it("logs why git failed without the credential it was given", async () => {
		const f = await setupFixture();
		const failing = new CodeGitHubSync({
			hosts: f.hosts,
			credentials: f.credentials,
			scratchRoot: f.brokerRoot,
			runGit: async (command) => {
				if (gitStep(command)[0] === "init") return runBrokerGitLocally(f.remoteBare, command);
				throw new Error("CODING_GIT_PROCESS_UNCONFIRMED", {
					cause: new Error(
						codingBrokerGitFailure({
							args: command.args,
							status: 128,
							signal: null,
							killed: null,
							stderr: Buffer.from(
								`fatal: unable to access 'https://x-access-token:${GH_TOKEN}@github.com/acme/shop.git/': The requested URL returned error: 403\n`,
							),
						}),
					),
				});
			},
			report: (event) => f.reports.push(event),
		});
		const failed = await failing.run(
			{ ...f.baseRequest, op: "pull", remoteBranch: "main" },
			new AbortController().signal,
		);
		expect(failed).toEqual({
			schema: "qorpera.code-request-outcome/v1",
			state: "failed",
			code: "CODING_GIT_PROCESS_UNCONFIRMED",
		});
		const [event] = f.reports;
		expect(event).toMatchObject({ event: "code-github-sync-error", op: "pull" });
		const detail = codingErrorDetail(event?.error);
		expect(detail).toBe(
			"git ls-remote: exit 128: fatal: unable to access 'https://[redacted]@github.com/acme/shop.git/': The requested URL returned error: 403",
		);
		expect(detail).not.toContain(GH_TOKEN);
	});
});
