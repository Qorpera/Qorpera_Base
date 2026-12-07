import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, open, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { type CloudCodingRepository, parseGitHubCodingRepository, UUID_PATTERN } from "@qorpera/contracts";
import { redactCodingErrorText } from "./coding-error-detail.ts";
import { type CodingPushCarrier, CodingPushRefused } from "./coding-executor.ts";
import { type CodingGitSandboxOptions, codingGitSandboxPlan, codingGitSocketFilter } from "./coding-git-sandbox.ts";
import type { CodingSecretMask, CodingSecretMaskStream } from "./coding-secret-mask.ts";
import { checkDirectory, code, publish, readRecord } from "./lxd-office-journal-files.ts";

const SHA = /^[0-9a-f]{40}$/;
const MAX_BUNDLE = 64 * 1024 ** 2;
const MAX_PREREQUISITES = 64;
export const CODING_PUSH_CONFIRM_PAUSES_MS: readonly number[] = Object.freeze([250, 500, 1000, 2000, 4000]);
export const CODING_GIT_CHECKED_OBJECTS = 100_000;
export const CODING_GIT_CHECKED_NAME_BYTES = 16 * 1024 ** 2;
export const CODING_GIT_CHECKED_BYTES = 256 * 1024 ** 2;

export function bundlePrerequisites(bytes: Buffer): string[] {
	const signature = bytes.subarray(0, 16).toString("latin1");
	if (signature !== "# v2 git bundle\n" && signature !== "# v3 git bundle\n") return [];
	const end = bytes.indexOf("\n\n");
	if (end < 0) return [];
	const found = new Set<string>();
	for (const line of bytes.subarray(16, end).toString("latin1").split("\n")) {
		if (!line.startsWith("-")) continue;
		const sha = line.slice(1, 41);
		if (!SHA.test(sha) || (line.length > 41 && line[41] !== " ")) throw new Error("INVALID_CODING_GIT_PUSH");
		found.add(sha);
	}
	if (found.size > MAX_PREREQUISITES) throw new Error("INVALID_CODING_GIT_PUSH");
	return [...found];
}

export interface CodingGitPush {
	repository: CloudCodingRepository;
	workerId: string;
	headSha: string;
	baseSha: string;
	expectedRemoteHeadSha: string | null;
}
export interface CodingBrokerGitCommand {
	readonly cwd: string;
	readonly scratchRoot: string;
	readonly network: boolean;
	readonly args: readonly string[];
	readonly env: Readonly<Record<string, string>>;
	readonly signal: AbortSignal;
	readonly long?: boolean;
	readonly input?: Uint8Array;
	readonly output?: CodingBrokerGitOutput;
}
export interface CodingBrokerGitOutput {
	readonly limit: number;
	write(chunk: Buffer): void;
}
export type CodingBrokerGitRunner = (command: CodingBrokerGitCommand) => Promise<string>;
export interface CodingGitPushOptions {
	journalRoot: string;
	signal: AbortSignal;
	assertAuthorized(input: Readonly<CodingGitPush>, signal: AbortSignal): Promise<void>;
	withRepositoryToken<T>(
		repository: CloudCodingRepository,
		use: (token: string) => Promise<T>,
		signal: AbortSignal,
	): Promise<T>;
	runGit?: CodingBrokerGitRunner;
	secrets?: CodingSecretMask;
	confirmPausesMs?: readonly number[];
}

export function createCodingBrokerGitRunner(options: CodingGitSandboxOptions = {}): CodingBrokerGitRunner {
	return async ({ cwd, scratchRoot, network, args, env, signal, long = false, input, output }) => {
		signal.throwIfAborted();
		if (process.platform !== "linux" || process.getuid?.() === 0)
			throw new Error("CODING_GIT_BROKER_REQUIRES_UNPRIVILEGED_LINUX");
		const sandbox = await codingGitSandboxPlan({ cwd, scratchRoot, network }, options);
		if (
			env.HOME !== scratchRoot ||
			env.XDG_CONFIG_HOME !== scratchRoot ||
			(!network && Object.keys(env).some((key) => key.startsWith("GIT_CONFIG_VALUE_")))
		)
			throw new Error("CODING_GIT_SANDBOX_ENV_INVALID");
		const filterPath = join(scratchRoot, `.seccomp-${randomUUID()}`);
		await writeFile(filterPath, codingGitSocketFilter(), { flag: "wx", mode: 0o600 });
		const filter = await open(filterPath, "r");
		try {
			return await new Promise<string>((resolve, reject) => {
				const child = spawn(
					"/usr/bin/prlimit",
					[
						"--as=1073741824",
						long ? "--cpu=240" : "--cpu=30",
						"--fsize=268435456",
						"--nofile=64",
						"--core=0",
						"--",
						sandbox.executable,
						...sandbox.args,
						// WHY: RLIMIT_NPROC counts every task of the uid in the user namespace that forks. Set before bwrap, its
						// own clone counts all the host user's tasks and fails on a busy host; set inside, only the sandbox's.
						"/usr/bin/prlimit",
						"--nproc=512",
						"--",
						"/usr/bin/git",
						// WHY: pack-objects starts a thread per CPU, each reserving a stack and a malloc arena; on a 32-CPU node
						// that is past --as and `git bundle create` dies "unable to create thread" (Stifteren pull, 4 Dec).
						"-c",
						"pack.threads=2",
						...args,
					],
					{
						cwd,
						env: { ...env },
						shell: false,
						detached: true,
						stdio: [input ? "pipe" : "ignore", "pipe", "pipe", filter.fd],
					},
				);
				const chunks: Buffer[] = [];
				let bytes = 0,
					streamed = 0,
					stderr = Buffer.alloc(0),
					killed: string | null = null;
				const kill = (why: string): void => {
					killed ??= why;
					try {
						if (child.pid) process.kill(-child.pid, "SIGKILL");
					} catch {
						child.kill("SIGKILL");
					}
				};
				const timeout = long ? 300_000 : 60_000;
				const checked = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
				const stop = (): void => kill(signal.aborted ? "cancelled" : `timeout after ${timeout / 1000} s`);
				checked.addEventListener("abort", stop, { once: true });
				if (checked.aborted) stop();
				child.stdout?.on("data", (value: Buffer) => {
					if (output) {
						if (killed) return;
						streamed += value.length;
						if (streamed > output.limit) kill("output over its limit");
						else
							try {
								output.write(value);
							} catch {
								kill("output refused");
							}
						return;
					}
					bytes += value.length;
					if (bytes > 65536) kill("output over 64 KiB");
					else chunks.push(value);
				});
				child.stderr?.on("data", (value: Buffer) => {
					bytes += value.length;
					stderr = Buffer.concat([stderr, value]).subarray(-4096);
					if (bytes > 65536) kill("output over 64 KiB");
				});
				child.stdin?.on("error", () => kill("input not read"));
				child.stdin?.end(input);
				child.once("error", (error) => {
					checked.removeEventListener("abort", stop);
					reject(
						new Error("CODING_GIT_PROCESS_UNCONFIRMED", {
							cause: new Error(`git did not start: ${code(error, "ENOENT") ? "ENOENT" : "spawn failed"}`),
						}),
					);
				});
				child.once("close", (status, exitSignal) => {
					checked.removeEventListener("abort", stop);
					if (!killed && status === 0) resolve(Buffer.concat(chunks).toString("utf8"));
					else
						reject(
							new Error("CODING_GIT_PROCESS_UNCONFIRMED", {
								cause: new Error(codingBrokerGitFailure({ args, status, signal: exitSignal, killed, stderr })),
							}),
						);
				});
			});
		} finally {
			await filter.close();
			await unlink(filterPath);
		}
	};
}

export const runCodingBrokerGit = createCodingBrokerGitRunner();

const LIMIT_SIGNALS: Readonly<Record<number, string>> = {
	9: "SIGKILL",
	24: "SIGXCPU: CPU time limit",
	25: "SIGXFSZ: file size limit",
};

export function codingBrokerGitFailure(ended: {
	readonly args: readonly string[];
	readonly status: number | null;
	readonly signal: NodeJS.Signals | null;
	readonly killed: string | null;
	readonly stderr: Buffer;
}): string {
	let command = "?";
	for (let at = 0; at < ended.args.length; at++) {
		const arg = ended.args[at] as string;
		if (arg === "-c" || arg === "-C") at++;
		else if (!arg.startsWith("-")) {
			command = /^[a-z][a-z-]{0,39}$/.test(arg) ? arg : "?";
			break;
		}
	}
	const how = ended.killed
		? `killed (${ended.killed})`
		: ended.signal
			? `signal ${ended.signal}`
			: ended.status !== null && ended.status > 128 && LIMIT_SIGNALS[ended.status - 128]
				? `exit ${ended.status} (${LIMIT_SIGNALS[ended.status - 128]})`
				: `exit ${ended.status ?? "?"}`;
	const said = ended.stderr
		.toString("utf8")
		.split(/[\r\n]+/)
		.map((line) => line.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim())
		.filter(Boolean)
		.slice(-2)
		.join(" | ");
	const last = redactCodingErrorText(said);
	return `git ${command}: ${how}${last ? `: ${last.length > 400 ? `...${last.slice(-400)}` : last}` : ""}`;
}

const LF = 0x0a;
const SPACE = 0x20;
export type StreamedGitObjectType = "blob" | "tree" | "commit";

export interface StreamedGitObjectHeader {
	readonly oid: string;
	readonly type: StreamedGitObjectType;
	readonly size: number;
	readonly path: Buffer | null;
}

export interface StreamGitPushObjectsOptions {
	readonly head: string;
	readonly excluded: readonly string[];
	readonly filterBlobsOnly?: boolean;
	readonly maxObjects?: number;
	readonly maxNameBytes?: number;
	readonly maxBytes?: number;
	step(args: string[], output: CodingBrokerGitOutput, input?: Uint8Array): Promise<boolean>;
	onObjectListed?: (entry: { readonly oid: string; readonly path: Buffer | null }) => boolean;
	onObjectStart(entry: StreamedGitObjectHeader): ((chunk: Buffer) => void) | null;
	onObjectEnd?: (entry: StreamedGitObjectHeader) => void;
}

export function maskedSafeDisplayText(mask: CodingSecretMask, bytes: Uint8Array): string | null {
	const stream = mask.stream();
	const text = Buffer.concat([stream.push(bytes), stream.end()]).toString("utf8");
	return text.length <= 200 && !/[\x00-\x1f\x7f�]/.test(text) ? text : null;
}

export async function streamGitPushObjects(
	options: StreamGitPushObjectsOptions,
): Promise<"ok" | "stopped" | "invalid"> {
	const maxObjects = options.maxObjects ?? CODING_GIT_CHECKED_OBJECTS;
	const maxNameBytes = options.maxNameBytes ?? CODING_GIT_CHECKED_NAME_BYTES;
	const maxBytes = options.maxBytes ?? CODING_GIT_CHECKED_BYTES;
	const listed: Buffer[] = [];
	const list: CodingBrokerGitOutput = { limit: maxNameBytes, write: (chunk: Buffer) => void listed.push(chunk) };
	const revListArgs = [
		"rev-list",
		"--objects",
		...(options.filterBlobsOnly ? ["--filter=object:type=blob"] : []),
		"--end-of-options",
		options.head,
		...options.excluded.map((sha) => `^${sha}`),
	];
	if (!(await options.step(revListArgs, list))) return "invalid";
	const lines = Buffer.concat(listed);
	const names: string[] = [];
	const paths: (Buffer | null)[] = [];
	const seen = new Set<string>();
	let listedCount = 0;
	for (let at = 0; at < lines.length; ) {
		const end = lines.indexOf(LF, at);
		const name = lines.toString("latin1", at, at + 40);
		if (
			end < at + 40 ||
			!SHA.test(name) ||
			(end > at + 40 && lines[at + 40] !== SPACE) ||
			seen.has(name) ||
			listedCount === maxObjects
		)
			return "invalid";
		seen.add(name);
		listedCount++;
		const path = end > at + 40 ? lines.subarray(at + 41, end) : null;
		const include = options.onObjectListed ? options.onObjectListed({ oid: name, path }) : true;
		if (include) {
			names.push(name);
			paths.push(path);
		}
		at = end + 1;
	}
	if (names.length === 0) return "ok";
	let index = 0;
	let header = Buffer.alloc(0);
	let current: {
		readonly entry: StreamedGitObjectHeader;
		left: number;
		readonly writeChunk: ((chunk: Buffer) => void) | null;
	} | null = null;
	let closing = false;
	let stoppedByCaller = false;
	const output: CodingBrokerGitOutput = {
		limit: maxBytes,
		write(chunk) {
			for (let at = 0; at < chunk.length; ) {
				if (closing) {
					if (chunk[at] !== LF) throw new Error("CODING_PUSH_UNCHECKED");
					at++;
					closing = false;
					index++;
					continue;
				}
				if (current === null) {
					const end = chunk.indexOf(LF, at);
					header = Buffer.concat([header, chunk.subarray(at, end < 0 ? chunk.length : end)]);
					if (header.length > 80) throw new Error("CODING_PUSH_UNCHECKED");
					if (end < 0) return;
					at = end + 1;
					const match = /^([0-9a-f]{40}) (blob|tree|commit) ([0-9]{1,10})$/.exec(header.toString("latin1"));
					header = Buffer.alloc(0);
					if (!match || match[1] !== names[index]) throw new Error("CODING_PUSH_UNCHECKED");
					const size = Number(match[3]);
					const entry: StreamedGitObjectHeader = {
						oid: match[1],
						type: match[2] as StreamedGitObjectType,
						size,
						path: paths[index] ?? null,
					};
					let writeChunk: ((piece: Buffer) => void) | null;
					try {
						writeChunk = options.onObjectStart(entry);
					} catch (error) {
						stoppedByCaller = true;
						throw error;
					}
					current = { entry, left: size, writeChunk };
				} else {
					const take = Math.min(current.left, chunk.length - at);
					if (current.writeChunk !== null) {
						try {
							current.writeChunk(chunk.subarray(at, at + take));
						} catch (error) {
							stoppedByCaller = true;
							throw error;
						}
					}
					current.left -= take;
					at += take;
				}
				if (current.left > 0) continue;
				const finishedEntry = current.entry;
				current = null;
				closing = true;
				if (options.onObjectEnd) {
					try {
						options.onObjectEnd(finishedEntry);
					} catch (error) {
						stoppedByCaller = true;
						throw error;
					}
				}
			}
		},
	};
	const read = await options.step(
		["cat-file", "--batch"],
		output,
		Buffer.from(names.map((name) => `${name}\n`).join("")),
	);
	if (stoppedByCaller) return "stopped";
	if (!read || index !== names.length || closing || current !== null || header.length > 0) return "invalid";
	return "ok";
}

async function checkPush(
	mask: CodingSecretMask,
	head: string,
	excluded: readonly string[],
	step: (args: string[], output: CodingBrokerGitOutput, input?: Uint8Array) => Promise<boolean>,
): Promise<void> {
	let carrier: CodingPushCarrier | null = null;
	let activeStream: CodingSecretMaskStream | null = null;
	const outcome = await streamGitPushObjects({
		head,
		excluded,
		step,
		onObjectStart(entry) {
			const stream = mask.stream();
			activeStream = stream;
			return (piece) => {
				stream.scan(piece);
				if (stream.matched) {
					carrier =
						entry.type === "commit"
							? { kind: "commit", sha: maskedSafeDisplayText(mask, Buffer.from(entry.oid.slice(0, 12))) }
							: {
									kind: entry.type === "blob" ? "file" : "folder",
									path: entry.path === null ? null : maskedSafeDisplayText(mask, entry.path),
								};
					throw new Error("CODING_PUSH_CARRIES_SECRET");
				}
			};
		},
		onObjectEnd() {
			activeStream?.end();
			activeStream = null;
		},
	});
	if (carrier) throw new CodingPushRefused(carrier);
	if (outcome !== "ok") throw new CodingPushRefused(null);
}

export async function pushCloudCodingBundle(
	value: CodingGitPush,
	bundle: Uint8Array,
	options: CodingGitPushOptions,
): Promise<{ branch: string; headSha: string }> {
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).sort().join() !== "baseSha,expectedRemoteHeadSha,headSha,repository,workerId" ||
		typeof value.workerId !== "string" ||
		!UUID_PATTERN.test(value.workerId) ||
		![value.headSha, value.baseSha].every((sha) => typeof sha === "string" && SHA.test(sha)) ||
		(value.expectedRemoteHeadSha !== null &&
			(typeof value.expectedRemoteHeadSha !== "string" || !SHA.test(value.expectedRemoteHeadSha))) ||
		!(bundle instanceof Uint8Array) ||
		bundle.byteLength < 1 ||
		bundle.byteLength > MAX_BUNDLE
	)
		throw new Error("INVALID_CODING_GIT_PUSH");
	const input = Object.freeze({ ...value, repository: parseGitHubCodingRepository(value.repository) });
	const bytes = Buffer.from(bundle);
	const prerequisites = bundlePrerequisites(bytes);
	const branch = `qorpera/coding/${input.workerId}`,
		ref = `refs/heads/${branch}`,
		baseRef = `refs/heads/${input.repository.baseBranch}`;
	if (branch === input.repository.baseBranch) throw new Error("INVALID_CODING_GIT_PUSH");
	const remote = `https://github.com/${input.repository.owner}/${input.repository.name}.git`;
	const authorize = async (): Promise<void> => {
		options.signal.throwIfAborted();
		try {
			await options.assertAuthorized(input, options.signal);
		} catch {
			throw new Error("CODING_GIT_AUTHORITY_UNAVAILABLE");
		}
		options.signal.throwIfAborted();
	};
	await authorize();
	await checkDirectory(options.journalRoot);
	const target = {
		schema: "qorpera.coding-git-target/v2",
		baseSha: input.baseSha,
		workerId: input.workerId,
		repository: input.repository,
		branch,
	};
	const targetName = `${input.workerId}.git-target.json`;
	await publish(options.journalRoot, targetName, Buffer.from(JSON.stringify(target)));
	if (!isDeepStrictEqual((await readRecord(join(options.journalRoot, targetName))).value, target))
		throw new Error("CODING_GIT_TARGET_CONFLICT");
	const claim = {
		...target,
		headSha: input.headSha,
		baseSha: input.baseSha,
		expectedRemoteHeadSha: input.expectedRemoteHeadSha,
		bundleSha256: createHash("sha256").update(bytes).digest("hex"),
	};
	const claimName = `${input.workerId}.${input.expectedRemoteHeadSha ?? "unborn"}.git-push.json`;
	let claimed = false;
	try {
		const saved = await readRecord(join(options.journalRoot, claimName));
		if (!isDeepStrictEqual(saved.value, claim)) throw new Error("CODING_GIT_PUSH_CONFLICT");
		claimed = true;
	} catch (error) {
		if (!code(error, "ENOENT")) throw error;
	}
	const scratch = await mkdtemp(join(options.journalRoot, ".git-broker-"));
	try {
		await checkDirectory(scratch);
		const cwd = join(scratch, "repo.git"),
			bundlePath = join(scratch, "input.bundle");
		await writeFile(bundlePath, bytes, { flag: "wx", mode: 0o600 });
		const baseEnv: Record<string, string> = {
			PATH: "/usr/bin:/bin",
			HOME: scratch,
			XDG_CONFIG_HOME: scratch,
			LANG: "C",
			LC_ALL: "C",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_SYSTEM: "/dev/null",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_TERMINAL_PROMPT: "0",
			GIT_ASKPASS: "/bin/false",
			GIT_NO_REPLACE_OBJECTS: "1",
			GIT_ALLOW_PROTOCOL: "https",
			GIT_OPTIONAL_LOCKS: "0",
		};
		const configs = [
			"core.hooksPath=/dev/null",
			"credential.helper=",
			"credential.interactive=false",
			"http.followRedirects=false",
			"http.sslVerify=true",
			"protocol.allow=never",
			"protocol.https.allow=always",
			"submodule.recurse=false",
			"fetch.recurseSubmodules=false",
			"fetch.writeCommitGraph=false",
			"maintenance.auto=false",
			"gc.auto=0",
			"transfer.fsckObjects=true",
			"fetch.fsckObjects=true",
			"receive.fsckObjects=true",
		];
		const prefix = ["--no-replace-objects", ...configs.flatMap((config) => ["-c", config])];
		const run = async (
			args: string[],
			network = false,
			directory = cwd,
			long = false,
			stream?: { input?: Uint8Array; output: CodingBrokerGitOutput },
		): Promise<string> => {
			await authorize();
			const invoke = async (token?: string): Promise<string> => {
				await authorize();
				const env = { ...baseEnv };
				if (token !== undefined) {
					if (!/^[A-Za-z0-9_]{20,512}$/.test(token)) throw new Error("CODING_GIT_CREDENTIAL_UNAVAILABLE");
					env.GIT_CONFIG_COUNT = "1";
					env.GIT_CONFIG_KEY_0 = `http.${remote}.extraHeader`;
					env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
				}
				const output = await (options.runGit ?? runCodingBrokerGit)({
					cwd: directory,
					scratchRoot: scratch,
					network,
					args: [...prefix, ...args],
					env,
					signal: options.signal,
					...(long ? { long } : {}),
					...stream,
				});
				await authorize();
				return output;
			};
			try {
				return network
					? await options.withRepositoryToken(input.repository, invoke, options.signal)
					: await invoke();
			} catch {
				throw new Error("CODING_GIT_OPERATION_UNCONFIRMED");
			}
		};
		await run(["init", "--bare", "--template=", cwd], false, scratch);
		const inspectRemote = async (): Promise<{ base: string; head: string | null }> => {
			const output = await run(["ls-remote", "--refs", "--heads", remote, baseRef, ref], true);
			const found = new Map<string, string>();
			for (const line of output.trimEnd().split("\n")) {
				const match = /^([0-9a-f]{40})\t(refs\/heads\/.+)$/.exec(line);
				if (!match || ![baseRef, ref].includes(match[2]) || found.has(match[2]))
					throw new Error("CODING_GIT_REMOTE_UNCONFIRMED");
				found.set(match[2], match[1]);
			}
			const base = found.get(baseRef);
			if (base === undefined) throw new Error("CODING_GIT_BASE_UNAVAILABLE");
			return { base, head: found.get(ref) ?? null };
		};
		const observed = await inspectRemote();
		if (observed.head === input.headSha) return { branch, headSha: input.headSha };
		if (claimed) throw new Error("CODING_GIT_RECONCILIATION_REQUIRED");
		if (observed.head !== input.expectedRemoteHeadSha) throw new Error("CODING_GIT_HEAD_CHANGED");
		const expectedHead = `${input.headSha} ${ref}\n`;
		if ((await run(["bundle", "list-heads", bundlePath])) !== expectedHead)
			throw new Error("CODING_GIT_BUNDLE_TARGET_MISMATCH");
		const depthOne = ["fetch", "--depth=1", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", remote];
		if (prerequisites.length > 0)
			await run(
				[...depthOne, ...prerequisites.map((sha, index) => `${sha}:refs/qorpera/prerequisite/${index}`)],
				true,
				cwd,
				true,
			);
		await run(["bundle", "verify", bundlePath]);
		if ((await run(["bundle", "unbundle", bundlePath])) !== expectedHead)
			throw new Error("CODING_GIT_BUNDLE_TARGET_MISMATCH");
		if ((await run(["cat-file", "-t", input.headSha])) !== "commit\n")
			throw new Error("CODING_GIT_BUNDLE_TARGET_MISMATCH");
		await run(["fsck", "--strict", "--no-reflogs", "--no-dangling", input.headSha]);
		await run(["merge-base", "--is-ancestor", input.baseSha, input.headSha]);
		if (input.expectedRemoteHeadSha !== null)
			await run(["merge-base", "--is-ancestor", input.expectedRemoteHeadSha, input.headSha]);
		if (options.secrets && options.secrets.size > 0) {
			const excluded = [
				input.baseSha,
				...(input.expectedRemoteHeadSha === null ? [] : [input.expectedRemoteHeadSha]),
			];
			await checkPush(options.secrets, input.headSha, excluded, async (args, output, stdin) => {
				try {
					await run(args, false, cwd, true, { output, ...(stdin ? { input: stdin } : {}) });
					return true;
				} catch {
					await authorize();
					return false;
				}
			});
		}
		if (prerequisites.length > 0 && (await run(["rev-list", "--no-walk", "--ignore-missing", observed.base])) === "")
			await run([...depthOne, `${observed.base}:refs/qorpera/base`], true, cwd, true);
		await authorize();
		if (!(await publish(options.journalRoot, claimName, Buffer.from(JSON.stringify(claim)))))
			throw new Error("CODING_GIT_RECONCILIATION_REQUIRED");
		await run(
			["push", "--porcelain", "--no-verify", "--recurse-submodules=no", remote, `${input.headSha}:${ref}`],
			true,
		);
		// WHY: GitHub ls-remote can briefly lag behind a landed push; re-read before flagging reconciliation.
		for (const pause of [...(options.confirmPausesMs ?? CODING_PUSH_CONFIRM_PAUSES_MS), null]) {
			const after = (await inspectRemote()).head;
			if (after === input.headSha) return { branch, headSha: input.headSha };
			if (after !== observed.head || pause === null) break;
			await setTimeout(pause, undefined, { signal: options.signal });
		}
		throw new Error("CODING_GIT_RECONCILIATION_REQUIRED");
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}
