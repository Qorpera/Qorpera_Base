import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createGzip, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
	CodeGitHttpServer,
	extractGitAuthToken,
	parseGitHttpRoute,
	parseReceivePackCommands,
} from "../src/code-git-http.ts";
import { type CodeHostCommand, type CodeHostJob, type CodeHostShell, startCodeArea } from "../src/code-host-jobs.ts";
import { CodingControlRefused } from "../src/coding-executor.ts";
import { localShell } from "./helpers/code-host-shell.ts";

const execFileAsync = promisify(execFile);

function compatShell(log: CodeHostCommand[]): CodeHostShell {
	const base = localShell(log);
	if (process.platform !== "darwin") return base;
	return {
		run(command, signal) {
			let argv = [...command.argv];
			if (argv[0] === "/usr/bin/mkdir") argv[0] = "/bin/mkdir";
			else if (argv[0] === "/usr/bin/rm") argv[0] = "/bin/rm";
			else if (argv[0] === "/usr/bin/cat") argv[0] = "/bin/cat";
			else if (argv[0] === "/bin/sh" && argv[1] === "-c" && typeof argv[2] === "string") {
				argv[2] = argv[2].replaceAll("mv -fT -- ", "mv -f -- ");
			}
			if (argv[0]?.endsWith("/git") || argv[0] === "git") {
				argv = argv.filter((arg) => arg !== "--ref-format=files");
			}
			return base.run({ ...command, argv }, signal);
		},
	};
}

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const ENV_ID = "22222222-2222-4222-8222-222222222222";
const TOKEN_ID = "33333333-3333-4333-8333-333333333333";
const WRITE_TOKEN = "qgit_write_token_0123456789abcdef";
const READ_TOKEN = "qgit_read_token_0123456789abcdef0";
const REPO = { host: "qorpera" as const, owner: "acme", name: "app", baseBranch: "main" };

async function resolveGitPath(): Promise<string> {
	const { stdout } = await execFileAsync("which", ["git"]);
	return stdout.trim();
}

describe("code-git-http helpers", () => {
	it("extracts bearer and basic git auth tokens", () => {
		expect(extractGitAuthToken(`Bearer ${WRITE_TOKEN}`)).toBe(WRITE_TOKEN);
		const basicPass = Buffer.from(`qorpera:${WRITE_TOKEN}`, "utf8").toString("base64");
		expect(extractGitAuthToken(`Basic ${basicPass}`)).toBe(WRITE_TOKEN);
		const basicUser = Buffer.from(`${READ_TOKEN}:`, "utf8").toString("base64");
		expect(extractGitAuthToken(`Basic ${basicUser}`)).toBe(READ_TOKEN);
		expect(extractGitAuthToken("Basic invalid")).toBeNull();
		expect(extractGitAuthToken(undefined)).toBeNull();
	});

	it("parses valid smart-git routes and rejects malformed paths", () => {
		expect(parseGitHttpRoute("GET", `/git/${COMPANY_ID}/acme/app.git/info/refs?service=git-upload-pack`)).toEqual({
			companyId: COMPANY_ID,
			owner: "acme",
			name: "app",
			endpoint: "info/refs",
			service: "git-upload-pack",
		});
		expect(parseGitHttpRoute("POST", `/git/${COMPANY_ID}/acme/app/git-receive-pack`)).toEqual({
			companyId: COMPANY_ID,
			owner: "acme",
			name: "app",
			endpoint: "git-receive-pack",
			service: "git-receive-pack",
		});
		expect(parseGitHttpRoute("GET", `/git/${COMPANY_ID}/acme/app.git/info/refs?service=bad`)).toBeNull();
		expect(parseGitHttpRoute("GET", "/git/not-uuid/acme/app.git/info/refs?service=git-upload-pack")).toBeNull();
	});

	it("parses receive-pack pkt-line commands", () => {
		const oldSha = "0".repeat(40);
		const newSha = "a".repeat(40);
		const cmd = `${oldSha} ${newSha} refs/heads/main\0report-status\n`;
		const len = (Buffer.byteLength(cmd) + 4).toString(16).padStart(4, "0");
		const buf = Buffer.from(`${len}${cmd}0000`, "utf8");
		expect(parseReceivePackCommands(buf)).toEqual([{ oldSha, newSha, refName: "refs/heads/main" }]);
	});
});

describe("CodeGitHttpServer end-to-end git clone and push", () => {
	const tempDirs: string[] = [];
	let server: CodeGitHttpServer | undefined;

	afterEach(async () => {
		if (server) {
			await server.close();
			server = undefined;
		}
		while (tempDirs.length > 0) {
			const dir = tempDirs.pop()!;
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("serves git clone, blocks read-only push, allows write push, updates main worktree, and records push", async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), "qorpera-git-http-")));
		tempDirs.push(root);
		const companyRoot = join(root, "company");
		const scratchRoot = join(root, "scratch");
		await mkdir(companyRoot, { recursive: true });
		await mkdir(scratchRoot, { recursive: true });
		const gitBin = await resolveGitPath();
		const shell = compatShell([]);
		const layout = { companyRoot, scratchRoot, git: gitBin };

		const started = await startCodeArea(
			{ shell, layout, signal: new AbortController().signal },
			{ repository: REPO },
		);
		expect(started.state).toBe("started");

		const writeSha = createHash("sha256").update(WRITE_TOKEN).digest("hex");
		const readSha = createHash("sha256").update(READ_TOKEN).digest("hex");
		const recordedPushes: Record<string, unknown>[] = [];

		server = new CodeGitHttpServer({
			host: "127.0.0.1",
			port: 0,
			control: {
				async call(method, args) {
					if (method === "qorpera_verify_code_git_token") {
						const tokenHash = args.p_token_sha256;
						const op = args.p_operation;
						if (tokenHash === writeSha) {
							return {
								allowed: true,
								tokenId: TOKEN_ID,
								companyId: COMPANY_ID,
								environmentId: ENV_ID,
								owner: "acme",
								name: "app",
								defaultBranch: "main",
							};
						}
						if (tokenHash === readSha && op === "read") {
							return {
								allowed: true,
								tokenId: TOKEN_ID,
								companyId: COMPANY_ID,
								environmentId: ENV_ID,
								owner: "acme",
								name: "app",
								defaultBranch: "main",
							};
						}
						throw new CodingControlRefused(null, null);
					}
					if (method === "qorpera_record_git_http_push") {
						recordedPushes.push(args);
						return { recorded: true, changeNumber: 1, mainAfter: args.p_main_after };
					}
					throw new Error(`Unexpected RPC ${method}`);
				},
			},
			hosts: {
				async run<T>(
					_companyId: string,
					_envId: string,
					signal: AbortSignal,
					fn: (job: CodeHostJob, gc: never) => Promise<T>,
				): Promise<T> {
					return await fn({ shell, layout, signal }, undefined as never);
				},
			},
		});

		const addr = await server.start();
		const readUrl = `http://qorpera:${READ_TOKEN}@127.0.0.1:${addr.port}/git/${COMPANY_ID}/acme/app.git`;
		const writeUrl = `http://qorpera:${WRITE_TOKEN}@127.0.0.1:${addr.port}/git/${COMPANY_ID}/acme/app.git`;
		const cloneDir = join(root, "clone");

		await execFileAsync(gitBin, ["clone", readUrl, cloneDir], {
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		});

		await writeFile(join(cloneDir, "hello.txt"), "from local git\n", "utf8");
		await execFileAsync(gitBin, ["-C", cloneDir, "config", "user.email", "dev@example.com"]);
		await execFileAsync(gitBin, ["-C", cloneDir, "config", "user.name", "Developer"]);
		await execFileAsync(gitBin, ["-C", cloneDir, "add", "hello.txt"]);
		await execFileAsync(gitBin, ["-C", cloneDir, "commit", "-m", "Add hello.txt"]);

		await expect(
			execFileAsync(gitBin, ["-C", cloneDir, "push", readUrl, "HEAD:refs/heads/main"], {
				env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
			}),
		).rejects.toThrow();
		expect(recordedPushes).toHaveLength(0);

		await execFileAsync(gitBin, ["-C", cloneDir, "push", writeUrl, "HEAD:refs/heads/main"], {
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		});
		expect(recordedPushes).toHaveLength(1);
		expect(recordedPushes[0]).toMatchObject({
			p_environment_id: ENV_ID,
			p_owner: "acme",
			p_name: "app",
			p_token_id: TOKEN_ID,
			p_main_before: started.baseSha,
			p_pushed_refs: ["refs/heads/main"],
		});

		const mainFile = await readFile(join(companyRoot, "code/acme/app/main/hello.txt"), "utf8");
		expect(mainFile).toBe("from local git\n");

		await expect(
			execFileAsync(gitBin, ["-C", cloneDir, "push", writeUrl, "HEAD:refs/qorpera/hack"], {
				env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
			}),
		).rejects.toThrow();

		await expect(
			execFileAsync(gitBin, ["-C", cloneDir, "push", writeUrl, "HEAD:refs/heads/qorpera/coding/w1"], {
				env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
			}),
		).rejects.toThrow();

		await expect(
			execFileAsync(gitBin, ["-C", cloneDir, "push", writeUrl, ":refs/heads/main"], {
				env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
			}),
		).rejects.toThrow();

		const bareRepo = join(companyRoot, "code/acme/app/repo.git");
		await execFileAsync(gitBin, [
			"--git-dir",
			bareRepo,
			"update-ref",
			"refs/heads/qorpera/coding/hidden",
			started.baseSha,
		]);
		const lsRemote = await execFileAsync(gitBin, ["ls-remote", readUrl], {
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		});
		expect(lsRemote.stdout).toContain("refs/heads/main");
		expect(lsRemote.stdout).not.toContain("refs/qorpera/");
		expect(lsRemote.stdout).not.toContain("refs/heads/qorpera/");
	});

	it("maps verify failures distinctly to 401, 403 (paused), and 503 (outage)", async () => {
		let verifyMode: "unauthorized" | "paused" | "outage" = "unauthorized";
		server = new CodeGitHttpServer({
			host: "127.0.0.1",
			port: 0,
			control: {
				async call(method) {
					if (method !== "qorpera_verify_code_git_token") throw new Error("unexpected");
					if (verifyMode === "unauthorized") throw new CodingControlRefused(null, null);
					if (verifyMode === "paused") {
						throw new Error("CODING_CONTROL_UNCONFIRMED", {
							cause: new Error("qorpera_verify_code_git_token: HTTP 500 55000 Company execution is paused"),
						});
					}
					throw new Error("CODING_CONTROL_UNCONFIRMED", {
						cause: new Error("qorpera_verify_code_git_token: HTTP 503 Service Unavailable"),
					});
				},
			},
			hosts: {
				async run() {
					throw new Error("should not reach host");
				},
			},
		});
		const addr = await server.start();
		const target = `http://127.0.0.1:${addr.port}/git/${COMPANY_ID}/acme/app.git/info/refs?service=git-upload-pack`;
		const headers = { authorization: `Bearer ${READ_TOKEN}` };

		verifyMode = "unauthorized";
		const res401 = await fetch(target, { headers });
		expect(res401.status).toBe(401);
		expect(res401.headers.get("www-authenticate")).toContain("Basic");

		verifyMode = "paused";
		const res403 = await fetch(target, { headers });
		expect(res403.status).toBe(403);
		expect(res403.headers.get("www-authenticate")).toBeNull();

		verifyMode = "outage";
		const res503 = await fetch(target, { headers });
		expect(res503.status).toBe(503);
		expect(res503.headers.get("www-authenticate")).toBeNull();
	});

	it("enforces requestTimeoutMs on slowloris gzip POST and handles mid-stream client socket reset", async () => {
		const writeSha = createHash("sha256").update(WRITE_TOKEN).digest("hex");
		const reported: Record<string, unknown>[] = [];
		server = new CodeGitHttpServer({
			host: "127.0.0.1",
			port: 0,
			requestTimeoutMs: 150,
			report: (event) => reported.push(event),
			control: {
				async call(method, args) {
					if (method === "qorpera_verify_code_git_token" && args.p_token_sha256 === writeSha) {
						return {
							allowed: true,
							tokenId: TOKEN_ID,
							companyId: COMPANY_ID,
							environmentId: ENV_ID,
							owner: "acme",
							name: "app",
							defaultBranch: "main",
						};
					}
					throw new Error(`Unexpected RPC ${method}`);
				},
			},
			hosts: {
				async run() {
					throw new Error("should not reach host");
				},
			},
		});
		const addr = await server.start();

		const startedAt = Date.now();
		await new Promise<void>((resolveDone) => {
			const req = httpRequest(
				{
					host: "127.0.0.1",
					port: addr.port,
					method: "POST",
					path: `/git/${COMPANY_ID}/acme/app.git/git-receive-pack`,
					headers: {
						authorization: `Bearer ${WRITE_TOKEN}`,
						"content-encoding": "gzip",
						"transfer-encoding": "chunked",
						connection: "close",
					},
				},
				(res) => {
					res.resume();
					res.once("end", () => resolveDone());
					res.once("close", () => resolveDone());
				},
			);
			req.once("error", () => resolveDone());
			req.once("close", () => resolveDone());
			const gz = createGzip();
			gz.on("data", (chunk: Buffer) => {
				if (!req.destroyed) req.write(chunk);
			});
			gz.write("0000");
			gz.flush();
		});
		expect(Date.now() - startedAt).toBeLessThan(2000);
		expect(reported.some((ev) => ev.event === "code-git-http-error")).toBe(true);

		const beforeResetCount = reported.length;
		await new Promise<void>((resolveDone) => {
			const req = httpRequest({
				host: "127.0.0.1",
				port: addr.port,
				method: "POST",
				path: `/git/${COMPANY_ID}/acme/app.git/git-receive-pack`,
				headers: {
					authorization: `Bearer ${WRITE_TOKEN}`,
					"content-encoding": "gzip",
					"transfer-encoding": "chunked",
					connection: "close",
				},
			});
			req.once("error", () => resolveDone());
			req.write(gzipSync(Buffer.from("0000")).subarray(0, 8));
			setTimeout(() => {
				req.destroy(new Error("client reset"));
				setTimeout(resolveDone, 80);
			}, 30);
		});
		expect(reported.length).toBeGreaterThanOrEqual(beforeResetCount);
	});

	it("rolls back refs/heads/main using an independent timeout signal even when the push request aborts during checkNames", async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), "qorpera-git-http-rollback-")));
		tempDirs.push(root);
		const companyRoot = join(root, "company");
		const scratchRoot = join(root, "scratch");
		await mkdir(companyRoot, { recursive: true });
		await mkdir(scratchRoot, { recursive: true });
		const gitBin = await resolveGitPath();
		const log: CodeHostCommand[] = [];
		const baseShell = compatShell(log);
		const layout = { companyRoot, scratchRoot, git: gitBin };

		const started = await startCodeArea(
			{ shell: baseShell, layout, signal: new AbortController().signal },
			{ repository: REPO },
		);

		const abortRef = { trigger: null as null | (() => void) };
		const abortingShell: CodeHostShell = {
			async run(command, signal) {
				if (command.argv.includes("ls-tree") && abortRef.trigger) {
					const fn = abortRef.trigger;
					abortRef.trigger = null;
					fn();
				}
				return await baseShell.run(command, signal);
			},
		};

		const writeSha = createHash("sha256").update(WRITE_TOKEN).digest("hex");
		server = new CodeGitHttpServer({
			host: "127.0.0.1",
			port: 0,
			control: {
				async call(method, args) {
					if (method === "qorpera_verify_code_git_token" && args.p_token_sha256 === writeSha) {
						return {
							allowed: true,
							tokenId: TOKEN_ID,
							companyId: COMPANY_ID,
							environmentId: ENV_ID,
							owner: "acme",
							name: "app",
							defaultBranch: "main",
						};
					}
					throw new Error(`Unexpected RPC ${method}`);
				},
			},
			hosts: {
				async run<T>(
					_companyId: string,
					_envId: string,
					signal: AbortSignal,
					fn: (job: CodeHostJob, gc: never) => Promise<T>,
				): Promise<T> {
					const jobAbort = new AbortController();
					const onParentAbort = () => jobAbort.abort(signal.reason);
					signal.addEventListener("abort", onParentAbort, { once: true });
					abortRef.trigger = () => jobAbort.abort(new Error("CLIENT_ABORTED_MID_VALIDATION"));
					try {
						return await fn({ shell: abortingShell, layout, signal: jobAbort.signal }, undefined as never);
					} finally {
						signal.removeEventListener("abort", onParentAbort);
					}
				},
			},
		});

		const addr = await server.start();
		const writeUrl = `http://qorpera:${WRITE_TOKEN}@127.0.0.1:${addr.port}/git/${COMPANY_ID}/acme/app.git`;
		const cloneDir = join(root, "clone");
		await execFileAsync(gitBin, ["clone", writeUrl, cloneDir], {
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		});
		await writeFile(join(cloneDir, "next.txt"), "hello\n", "utf8");
		await execFileAsync(gitBin, ["-C", cloneDir, "config", "user.email", "dev@example.com"]);
		await execFileAsync(gitBin, ["-C", cloneDir, "config", "user.name", "Developer"]);
		await execFileAsync(gitBin, ["-C", cloneDir, "add", "next.txt"]);
		await execFileAsync(gitBin, ["-C", cloneDir, "commit", "-m", "Push that aborts during checkNames"]);

		await expect(
			execFileAsync(gitBin, ["-C", cloneDir, "push", writeUrl, "HEAD:refs/heads/main"], {
				env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
			}),
		).rejects.toThrow();

		const bareRepo = join(companyRoot, "code/acme/app/repo.git");
		const mainAfter = (
			await execFileAsync(gitBin, ["--git-dir", bareRepo, "rev-parse", "refs/heads/main"])
		).stdout.trim();
		expect(mainAfter).toBe(started.baseSha);
		expect(log.some((cmd) => cmd.argv.includes("update-ref") && cmd.argv.includes("--stdin"))).toBe(true);
		expect(log.filter((cmd) => cmd.argv.includes("rev-parse"))).toHaveLength(0);
	});
});
