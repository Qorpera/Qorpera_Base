import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	closeSync,
	constants as fsConstants,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { isAbsolute, join, normalize, resolve } from "node:path";
import { promisify } from "node:util";
import { resolveFileOrCredentialPath } from "./config.mjs";
import { redactSensitiveOutput } from "./fleet.mjs";

const execFileAsync = promisify(execFile);

const SUITE_PATTERN = /^(changed|release-check|test|hosted-db|npm:[A-Za-z0-9:_.-]+|scripts\/[A-Za-z0-9_.-]+\.mjs)$/;
const REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/@^~-]{0,127}$/;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const FORBIDDEN_ENV_PATTERN =
	/^(PATH|HOME|USER|LOGNAME|SHELL|LD_.*|DYLD_.*|NODE_OPTIONS|NODE_EXTRA_CA_CERTS|SSH_.*|GIT_SSH.*|QORPERA_TEST_MACHINE.*|QORPERA_OPS_GATEWAY.*|OPS_GATEWAY_.*|PG.*)$/i;
const SECRET_FILE_PATTERN =
	/(^|\/)(\.env(\.[^/]*)?|\.envrc|\.dev\.vars|\.npmrc|\.netrc|\.pgpass|\.git-credentials|\.aws\/credentials|[^/]*\.(env|pem|p12|pfx|key|tfvars)|id_[^/.]+|credentials[^/]*\.json|service-account[^/]*\.json|[^/]*\.private\.json)$/i;
const MAX_LOG_BYTES_PER_RUN = 16 * 1024 * 1024;
const MAX_PATCH_FILES = 2000;

const HARDENED_GIT_ENV = Object.freeze({
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_COUNT: "4",
	GIT_CONFIG_KEY_0: "core.fsmonitor",
	GIT_CONFIG_VALUE_0: "false",
	GIT_CONFIG_KEY_1: "core.hooksPath",
	GIT_CONFIG_VALUE_1: "/dev/null",
	GIT_CONFIG_KEY_2: "core.symlinks",
	GIT_CONFIG_VALUE_2: "false",
	GIT_CONFIG_KEY_3: "core.sshCommand",
	GIT_CONFIG_VALUE_3: "/usr/bin/ssh",
});

function assertSafeRelativePath(relPath) {
	if (typeof relPath !== "string" || relPath.length === 0 || relPath.length > 512) {
		throw new Error("Invalid file path in patch");
	}
	if (relPath.includes("\0") || relPath.includes("\\") || isAbsolute(relPath)) {
		throw new Error(`Unsafe file path in patch: ${relPath}`);
	}
	const clean = normalize(relPath);
	const segments = clean.split("/");
	if (
		clean === "." ||
		clean === ".." ||
		clean.startsWith("../") ||
		segments.some((seg) => seg === "" || seg === "." || seg === ".." || seg === ".git")
	) {
		throw new Error(`Unsafe file path in patch: ${relPath}`);
	}
	if (SECRET_FILE_PATTERN.test(clean)) {
		throw new Error(`Secret-looking file refused in test patch: ${clean}`);
	}
	return clean;
}

function assertWorkspacePathNoSymlinks(realRoot, relPath, { createParentDirs = false } = {}) {
	const segments = relPath.split("/");
	let cur = realRoot;
	for (let i = 0; i < segments.length - 1; i++) {
		cur = join(cur, segments[i]);
		if (existsSync(cur)) {
			const st = lstatSync(cur);
			if (st.isSymbolicLink() || !st.isDirectory()) {
				throw new Error(`Symlink or non-directory component refused in test patch: ${relPath}`);
			}
		} else if (createParentDirs) {
			mkdirSync(cur, { mode: 0o755 });
		} else {
			return null;
		}
		const realCur = realpathSync(cur);
		if (realCur !== realRoot && !realCur.startsWith(`${realRoot}/`)) {
			throw new Error(`Path escapes workspace: ${relPath}`);
		}
	}
	const abs = join(cur, segments[segments.length - 1]);
	if (existsSync(abs)) {
		const targetStat = lstatSync(abs);
		if (targetStat.isSymbolicLink()) {
			throw new Error(`Symlink target refused in test patch: ${relPath}`);
		}
		if (targetStat.isDirectory()) {
			throw new Error(`Directory target refused in test patch: ${relPath}`);
		}
	}
	return abs;
}

export function validateTestRunRequest(body, config) {
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		throw new Error("Request body must be an object");
	}
	const hasSuite = typeof body.suite === "string" && body.suite.length > 0;
	const hasCommand = Array.isArray(body.command) && body.command.length > 0;
	if (hasSuite === hasCommand) {
		throw new Error("Provide exactly one of suite or command");
	}
	let suite = null;
	let command = null;
	if (hasSuite) {
		if (!SUITE_PATTERN.test(body.suite)) throw new Error(`Invalid suite: ${body.suite}`);
		suite = body.suite;
	} else {
		if (body.command.length > 32) throw new Error("command has too many arguments");
		for (const item of body.command) {
			if (typeof item !== "string" || item.length === 0 || item.length > 1024 || item.includes("\0")) {
				throw new Error("Invalid command argument");
			}
		}
		command = [...body.command];
	}

	const sourceRaw = body.source;
	if (!sourceRaw || typeof sourceRaw !== "object" || Array.isArray(sourceRaw)) {
		throw new Error("source is required");
	}
	let source;
	if (sourceRaw.kind === "git") {
		if (typeof sourceRaw.ref !== "string" || !REF_PATTERN.test(sourceRaw.ref) || sourceRaw.ref.includes("..")) {
			throw new Error("Invalid source.ref");
		}
		source = { kind: "git", ref: sourceRaw.ref };
	} else if (sourceRaw.kind === "patch") {
		const baseRef = sourceRaw.baseRef ?? null;
		if (baseRef !== null && (typeof baseRef !== "string" || !REF_PATTERN.test(baseRef) || baseRef.includes(".."))) {
			throw new Error("Invalid source.baseRef");
		}
		const filesRaw = sourceRaw.files ?? [];
		const deletedRaw = sourceRaw.deleted ?? [];
		if (!Array.isArray(filesRaw) || filesRaw.length > MAX_PATCH_FILES) {
			throw new Error(`source.files must be an array of at most ${MAX_PATCH_FILES} entries`);
		}
		if (!Array.isArray(deletedRaw) || deletedRaw.length > MAX_PATCH_FILES) {
			throw new Error(`source.deleted must be an array of at most ${MAX_PATCH_FILES} entries`);
		}
		let totalBytes = 0;
		const files = filesRaw.map((entry) => {
			if (!entry || typeof entry !== "object") throw new Error("Invalid entry in source.files");
			const path = assertSafeRelativePath(entry.path);
			if (typeof entry.contentBase64 !== "string") throw new Error(`Missing contentBase64 for ${path}`);
			const content = Buffer.from(entry.contentBase64, "base64");
			totalBytes += content.length;
			if (totalBytes > config.limits.maxPatchBundleBytes) {
				throw new Error(`Patch bundle exceeds ${config.limits.maxPatchBundleBytes} bytes`);
			}
			const executable = Boolean(entry.executable);
			return { path, content, executable };
		});
		const deleted = deletedRaw.map((item) => assertSafeRelativePath(item));
		source = { kind: "patch", baseRef, files, deleted, totalBytes };
	} else {
		throw new Error("source.kind must be 'git' or 'patch'");
	}

	const optsRaw = body.options ?? {};
	if (typeof optsRaw !== "object" || Array.isArray(optsRaw)) throw new Error("options must be an object");
	const base = optsRaw.base !== undefined ? String(optsRaw.base) : "origin/master";
	if (!REF_PATTERN.test(base) || base.includes("..")) throw new Error("Invalid options.base");
	const fromRelease = optsRaw.fromRelease ? String(optsRaw.fromRelease) : null;
	if (fromRelease && (!REF_PATTERN.test(fromRelease) || fromRelease.includes(".."))) {
		throw new Error("Invalid options.fromRelease");
	}
	const machine = optsRaw.machine ? String(optsRaw.machine) : null;
	if (machine && !/^[a-z][a-z0-9-]{0,31}$/.test(machine)) throw new Error("Invalid options.machine");

	const envEntries = [];
	if (optsRaw.env !== undefined) {
		if (!Array.isArray(optsRaw.env) || optsRaw.env.length > 32) {
			throw new Error("options.env must be an array of up to 32 [name, value] pairs");
		}
		for (const pair of optsRaw.env) {
			if (!Array.isArray(pair) || pair.length !== 2) throw new Error("Invalid options.env pair");
			const [name, value] = pair;
			if (typeof name !== "string" || !ENV_NAME_PATTERN.test(name) || FORBIDDEN_ENV_PATTERN.test(name)) {
				throw new Error(`Disallowed environment variable: ${name}`);
			}
			if (typeof value !== "string" || value.length > 4096 || value.includes("\0")) {
				throw new Error(`Invalid environment value for ${name}`);
			}
			envEntries.push([name, value]);
		}
	}

	const extraArgs = [];
	if (optsRaw.extraArgs !== undefined) {
		if (!Array.isArray(optsRaw.extraArgs) || optsRaw.extraArgs.length > 32) {
			throw new Error("options.extraArgs must be an array of up to 32 strings");
		}
		for (const arg of optsRaw.extraArgs) {
			if (typeof arg !== "string" || arg.length > 512 || arg.includes("\0")) {
				throw new Error("Invalid argument in options.extraArgs");
			}
			extraArgs.push(arg);
		}
	}

	const cores = optsRaw.cores !== undefined && optsRaw.cores !== null ? Number(optsRaw.cores) : null;
	if (cores !== null && (!Number.isSafeInteger(cores) || cores < 1 || cores > 32)) {
		throw new Error("Invalid options.cores");
	}
	const parts = optsRaw.parts !== undefined && optsRaw.parts !== null ? Number(optsRaw.parts) : null;
	if (parts !== null && (!Number.isSafeInteger(parts) || parts < 1 || parts > 8)) {
		throw new Error("Invalid options.parts");
	}

	return {
		suite,
		command,
		source,
		options: {
			base,
			fromRelease,
			machine,
			quick: Boolean(optsRaw.quick),
			front: Boolean(optsRaw.front),
			failFast: Boolean(optsRaw.failFast),
			install: optsRaw.install === undefined ? undefined : Boolean(optsRaw.install),
			build: optsRaw.build === undefined ? undefined : Boolean(optsRaw.build),
			cores,
			parts,
			extraArgs,
			env: envEntries,
		},
	};
}

export function buildRunOnNodeArgv(validated, recordPath) {
	const argv = ["--no-status", "--record", recordPath];
	const opts = validated.options;
	if (opts.install === true) argv.push("--install");
	if (opts.install === false) argv.push("--no-install");
	if (opts.build === true) argv.push("--build");
	if (opts.build === false) argv.push("--no-build");
	if (opts.quick) argv.push("--quick");
	if (opts.front) argv.push("--front");
	if (opts.failFast) argv.push("--fail-fast");
	if (opts.machine) argv.push("--machine", opts.machine);
	if (opts.base && (validated.suite === "changed" || validated.suite === "release-check")) {
		argv.push("--base", opts.base);
	}
	if (opts.fromRelease && validated.suite === "release-check") {
		argv.push("--from-release", opts.fromRelease);
	}
	if (opts.cores !== null && (validated.suite === "changed" || validated.suite === "release-check")) {
		argv.push("--cores", String(opts.cores));
	}
	if (opts.parts !== null && (validated.suite === "changed" || validated.suite === "release-check")) {
		argv.push("--parts", String(opts.parts));
	}
	for (const [k, v] of opts.env) argv.push("--env", `${k}=${v}`);
	if (validated.suite) {
		argv.push(validated.suite);
		if (opts.extraArgs.length) argv.push("--", ...opts.extraArgs);
	} else {
		argv.push("--", ...validated.command);
	}
	return argv;
}

async function materializeWorkspace(source, repoMirrorDir, workspaceDir) {
	mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });
	if (!repoMirrorDir) {
		if (source.kind === "git") {
			throw new Error("Gateway repoMirrorDir is not configured for git test runs");
		}
		if (source.baseRef) {
			throw new Error("Gateway repoMirrorDir is not configured for baseRef patch runs");
		}
	}
	const gitEnv = {
		PATH: process.env.PATH || "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
		HOME: process.env.HOME || "/tmp",
		...HARDENED_GIT_ENV,
	};
	if (source.kind === "git" || source.baseRef) {
		const targetRef = source.kind === "git" ? source.ref : source.baseRef;
		try {
			await execFileAsync("git", ["-C", repoMirrorDir, "cat-file", "-e", `${targetRef}^{commit}`], {
				timeout: 10_000,
				env: gitEnv,
			});
		} catch {
			try {
				await execFileAsync("git", ["-C", repoMirrorDir, "fetch", "--prune", "origin"], {
					timeout: 60_000,
					env: gitEnv,
				});
			} catch {}
		}
		await execFileAsync("git", ["clone", "--no-hardlinks", "-c", "core.symlinks=false", repoMirrorDir, workspaceDir], {
			timeout: 120_000,
			env: gitEnv,
		});
		await execFileAsync("git", ["-C", workspaceDir, "checkout", "--detach", targetRef], {
			timeout: 60_000,
			env: gitEnv,
		});
	}
	if (source.kind === "patch") {
		const realRoot = realpathSync(resolve(workspaceDir));
		for (const del of source.deleted) {
			const abs = assertWorkspacePathNoSymlinks(realRoot, del, { createParentDirs: false });
			if (abs) rmSync(abs, { force: true });
		}
		for (const file of source.files) {
			const abs = assertWorkspacePathNoSymlinks(realRoot, file.path, { createParentDirs: true });
			const mode = file.executable ? 0o755 : 0o644;
			const flags =
				fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW ?? 0);
			const fd = openSync(abs, flags, mode);
			try {
				writeFileSync(fd, file.content);
			} finally {
				closeSync(fd);
			}
			if (file.executable) chmodSync(abs, 0o755);
		}
	}
}

export class TestRunManager {
	#config;
	#store;
	#env;
	#runner;
	#active = new Map();
	#subscribers = new Map();

	constructor(config, store, { env = process.env, runner = null } = {}) {
		this.#config = config;
		this.#store = store;
		this.#env = env;
		this.#runner = runner;
		this.#reconcileInterrupted();
	}

	#reconcileInterrupted() {
		const nowIso = new Date().toISOString();
		for (const record of this.#store.listTestRuns(200)) {
			if (record.status === "queued" || record.status === "running") {
				record.status = "error";
				record.exitCode = 143;
				record.error = "Gateway restarted while test run was in progress";
				record.finishedAt = nowIso;
				this.#store.saveTestRun(record);
				try {
					appendFileSync(
						this.#store.testRunLogPath(record.id),
						"\n== ops-gateway: marked failed after gateway restart\n",
						"utf8",
					);
				} catch {}
			}
		}
	}

	activeCount() {
		return this.#active.size;
	}

	list(limit = 50) {
		return this.#store.listTestRuns(limit);
	}

	get(runId) {
		return this.#store.getTestRun(runId);
	}

	readLog(runId) {
		const logPath = this.#store.testRunLogPath(runId);
		if (!existsSync(logPath)) return "";
		return readFileSync(logPath, "utf8");
	}

	start(body, actor) {
		if (!this.#runner && !this.#config.testMachines) {
			throw Object.assign(new Error("Test machines are not configured on this gateway"), { statusCode: 503 });
		}
		if (this.#active.size >= this.#config.limits.maxConcurrentTestRuns) {
			throw Object.assign(
				new Error(`Too many concurrent test runs (${this.#config.limits.maxConcurrentTestRuns} max)`),
				{ statusCode: 429 },
			);
		}
		const validated = validateTestRunRequest(body, this.#config);
		const runId = `tr_${new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "")}_${randomBytes(4).toString("hex")}`;
		const nowIso = new Date().toISOString();
		const record = {
			id: runId,
			schema: "qorpera.ops-test-run/v1",
			status: "queued",
			suite: validated.suite,
			command: validated.command,
			sourceSummary:
				validated.source.kind === "git"
					? { kind: "git", ref: validated.source.ref }
					: {
							kind: "patch",
							baseRef: validated.source.baseRef,
							filesCount: validated.source.files.length,
							deletedCount: validated.source.deleted.length,
							totalBytes: validated.source.totalBytes,
						},
			options: {
				base: validated.options.base,
				machine: validated.options.machine,
				quick: validated.options.quick,
				front: validated.options.front,
			},
			requestedBy: { kind: actor.kind, id: actor.id },
			createdAt: nowIso,
			startedAt: null,
			finishedAt: null,
			exitCode: null,
			resultRecord: null,
			error: null,
		};
		this.#store.saveTestRun(record);
		writeFileSync(this.#store.testRunLogPath(runId), "", { encoding: "utf8", mode: 0o600 });

		const state = {
			record,
			child: null,
			cancelled: false,
			logBytes: 0,
			truncatedLog: false,
			donePromise: null,
		};
		this.#active.set(runId, state);
		state.donePromise = this.#execute(runId, validated, state);
		return record;
	}

	#emit(runId, event, payload) {
		const subs = this.#subscribers.get(runId);
		if (!subs) return;
		for (const listener of subs) {
			try {
				listener(event, payload);
			} catch {}
		}
	}

	#appendOutput(runId, state, chunkText) {
		const clean = redactSensitiveOutput(chunkText);
		const bytes = Buffer.byteLength(clean, "utf8");
		if (state.logBytes + bytes <= MAX_LOG_BYTES_PER_RUN) {
			appendFileSync(this.#store.testRunLogPath(runId), clean, "utf8");
			state.logBytes += bytes;
		} else if (!state.truncatedLog) {
			state.truncatedLog = true;
			const note = "\n== ops-gateway: log truncated at 16 MiB\n";
			appendFileSync(this.#store.testRunLogPath(runId), note, "utf8");
			this.#emit(runId, "chunk", { text: note });
			return;
		}
		this.#emit(runId, "chunk", { text: clean });
	}

	async #execute(runId, validated, state) {
		const tm = this.#config.testMachines;
		const workBase = tm ? tm.workDir : join(this.#config.stateDir, "test-workspaces");
		const workspaceDir = join(workBase, runId);
		const recordPath = join(workBase, `${runId}.record.json`);
		const perRunKeyPath = join(workBase, `${runId}.ssh.key`);
		try {
			state.record.status = "running";
			state.record.startedAt = new Date().toISOString();
			this.#store.saveTestRun(state.record);
			this.#emit(runId, "status", { status: "running" });

			if (this.#runner) {
				await materializeWorkspace(validated.source, this.#config.repoMirrorDir, workspaceDir);
				if (state.cancelled) {
					state.record.status = "cancelled";
					state.record.exitCode = 130;
					return;
				}
				const outcome = await this.#runner({
					runId,
					validated,
					workspaceDir,
					recordPath,
					onOutput: (text) => this.#appendOutput(runId, state, text),
					registerCancel: (cancelFn) => {
						state.cancelFn = cancelFn;
						if (state.cancelled) cancelFn();
					},
				});
				if (state.cancelled) {
					state.record.status = "cancelled";
					state.record.exitCode = outcome?.exitCode ?? 130;
				} else {
					state.record.exitCode = outcome?.exitCode ?? 0;
					state.record.status = state.record.exitCode === 0 ? "passed" : "failed";
				}
				if (outcome?.resultRecord) state.record.resultRecord = outcome.resultRecord;
			} else {
				await materializeWorkspace(validated.source, this.#config.repoMirrorDir, workspaceDir);
				if (state.cancelled) {
					state.record.status = "cancelled";
					state.record.exitCode = 130;
					return;
				}
				const scriptPath = resolve(tm.runOnNodeScript);
				const resolvedWorkspace = resolve(workspaceDir);
				if (scriptPath === resolvedWorkspace || scriptPath.startsWith(`${resolvedWorkspace}/`)) {
					throw new Error("testMachines.runOnNodeScript must not point inside a test workspace");
				}
				const scriptStat = lstatSync(scriptPath);
				if (!scriptStat.isFile() || (scriptStat.mode & 0o022) !== 0) {
					throw new Error("testMachines.runOnNodeScript must be a non-symlink file not writable by group or others");
				}
				const rawKeyPath = resolveFileOrCredentialPath(tm.sshKeyFile, "testMachines.sshKeyFile", this.#env);
				const knownHostsPath = resolveFileOrCredentialPath(tm.knownHostsFile, "testMachines.knownHostsFile", this.#env);
				let childKeyPath = rawKeyPath;
				if (tm.sshKeyFile.startsWith("credential:")) {
					copyFileSync(rawKeyPath, perRunKeyPath);
					chmodSync(perRunKeyPath, 0o600);
					childKeyPath = perRunKeyPath;
				}
				const argv = [scriptPath, ...buildRunOnNodeArgv(validated, recordPath)];
				const childEnv = {
					PATH: this.#env.PATH || "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
					HOME: this.#env.HOME || this.#config.stateDir,
					LANG: this.#env.LANG || "C.UTF-8",
					LC_ALL: this.#env.LC_ALL || "C.UTF-8",
					TMPDIR: this.#env.TMPDIR || "/tmp",
					QORPERA_TEST_MACHINE_KEY: childKeyPath,
					QORPERA_TEST_MACHINE_KNOWN_HOSTS: knownHostsPath,
					...HARDENED_GIT_ENV,
				};
				const child = spawn(process.execPath, argv, {
					cwd: workspaceDir,
					env: childEnv,
					stdio: ["ignore", "pipe", "pipe"],
					detached: true,
				});
				state.child = child;
				child.stdout.setEncoding("utf8").on("data", (chunk) => this.#appendOutput(runId, state, chunk));
				child.stderr.setEncoding("utf8").on("data", (chunk) => this.#appendOutput(runId, state, chunk));
				const exitCode = await new Promise((resolvePromise, rejectPromise) => {
					child.on("error", rejectPromise);
					child.on("close", (code, signal) => {
						resolvePromise(signal ? 128 : (code ?? 1));
					});
				});
				state.child = null;
				if (existsSync(recordPath)) {
					try {
						state.record.resultRecord = JSON.parse(readFileSync(recordPath, "utf8"));
					} catch {}
				}
				state.record.exitCode = exitCode;
				state.record.status = state.cancelled ? "cancelled" : exitCode === 0 ? "passed" : "failed";
			}
		} catch (error) {
			state.record.status = state.cancelled ? "cancelled" : "error";
			state.record.exitCode = state.cancelled ? 130 : 2;
			state.record.error = redactSensitiveOutput(error.message);
			this.#appendOutput(runId, state, `\n== ops-gateway error: ${state.record.error}\n`);
		} finally {
			state.record.finishedAt = new Date().toISOString();
			this.#store.saveTestRun(state.record);
			this.#active.delete(runId);
			this.#emit(runId, "done", state.record);
			this.#subscribers.delete(runId);
			rmSync(workspaceDir, { recursive: true, force: true });
			rmSync(recordPath, { force: true });
			rmSync(perRunKeyPath, { force: true });
		}
	}

	cancel(runId) {
		const state = this.#active.get(runId);
		if (!state) {
			const existing = this.#store.getTestRun(runId);
			if (!existing) throw Object.assign(new Error(`Unknown test run: ${runId}`), { statusCode: 404 });
			return { ok: false, alreadyFinished: true, run: existing };
		}
		state.cancelled = true;
		if (state.cancelFn) {
			try {
				state.cancelFn();
			} catch {}
		}
		if (state.child?.pid) {
			try {
				process.kill(-state.child.pid, "SIGTERM");
			} catch {}
			const pid = state.child.pid;
			setTimeout(() => {
				try {
					process.kill(-pid, "SIGKILL");
				} catch {}
			}, 5000).unref();
		}
		return { ok: true, alreadyFinished: false, run: state.record };
	}

	subscribe(runId, listener) {
		const existing = this.#store.getTestRun(runId);
		if (!existing) return null;
		const logText = this.readLog(runId);
		if (logText) listener("chunk", { text: logText });
		if (!this.#active.has(runId)) {
			listener("done", existing);
			return () => {};
		}
		let set = this.#subscribers.get(runId);
		if (!set) {
			set = new Set();
			this.#subscribers.set(runId, set);
		}
		set.add(listener);
		return () => {
			set.delete(listener);
			if (set.size === 0) this.#subscribers.delete(runId);
		};
	}

	async shutdown() {
		const pending = [];
		for (const [runId, state] of [...this.#active.entries()]) {
			if (state.donePromise) pending.push(state.donePromise);
			this.cancel(runId);
		}
		await Promise.allSettled(pending);
	}
}
