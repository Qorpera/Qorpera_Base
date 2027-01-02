import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import type { Readable, Writable } from "node:stream";
import { readBuiltFile } from "./built-file-page.ts";
import { type BuiltFileFacts, BuiltFileUnreadable } from "./built-file-words.ts";
import { codingGitSocketFilter } from "./coding-git-sandbox.ts";

export const BUILT_FILE_READER_ROLE = "--qorpera-read-built-files";
export const BUILT_FILE_READER_VERSION = "built-files/1";

export type BuiltFileReading = BuiltFileFacts | { readonly unread: string };

export interface BuiltFileToRead {
	readonly path: string;
	readonly sha256: string;
	readonly content: Uint8Array;
}

export interface BuiltFileReaderLimits {
	readonly heapMegabytes: number;
	readonly dataBytes: number;
	readonly cpuSeconds: number;
	readonly wallMs: number;
	readonly answerBytes: number;
}

export const BUILT_FILE_READER_LIMITS: BuiltFileReaderLimits = {
	heapMegabytes: 1_024,
	dataBytes: 2_684_354_560,
	cpuSeconds: 60,
	wallMs: 90_000,
	answerBytes: 64 * 1024 * 1024,
};

const SHA256 = /^[0-9a-f]{64}$/;
const READY = "ready";

export async function runBuiltFileReader(input: Readable, output: Writable): Promise<void> {
	output.write(`${READY}\n`);
	const chunks: Buffer[] = [];
	for await (const chunk of input) chunks.push(chunk as Buffer);
	const all = Buffer.concat(chunks);
	const head = all.indexOf(0x0a);
	const files = JSON.parse(all.toString("utf8", 0, head)) as { path: string; sha256: string; bytes: number }[];
	let at = head + 1;
	for (const { path, sha256, bytes } of files) {
		const content = all.subarray(at, at + bytes);
		at += bytes;
		let reading: BuiltFileReading;
		try {
			reading = readBuiltFile(path, content);
		} catch (error) {
			reading = { unread: error instanceof BuiltFileUnreadable ? error.message : "The file cannot be read" };
		}
		await new Promise<void>((resolve, reject) => {
			output.write(`${JSON.stringify({ sha256, reading })}\n`, (error) => (error ? reject(error) : resolve()));
		});
	}
}

async function sandboxArguments(program: string, node: string, limits: BuiltFileReaderLimits): Promise<string[]> {
	const roots: string[] = [];
	for (const path of ["/usr", "/bin", "/lib", "/lib64"]) {
		try {
			await lstat(path);
			roots.push("--ro-bind", path, path);
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
		}
	}
	return [
		...["--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-net", "--disable-userns"],
		...["--die-with-parent", "--new-session", "--cap-drop", "ALL", ...roots],
		...[
			"--ro-bind",
			await realpath(node),
			"/reader/node",
			"--ro-bind",
			await realpath(program),
			"/reader/reader.mjs",
		],
		...["--proc", "/proc", "--dev", "/dev", "--chdir", "/reader", "--seccomp", "3", "--"],
		...["/usr/bin/prlimit", "--nproc=64", "--"],
		...[
			"/reader/node",
			"--permission",
			"--allow-fs-read=/reader/reader.mjs",
			"--disallow-code-generation-from-strings",
		],
		...[`--max-old-space-size=${limits.heapMegabytes}`, "/reader/reader.mjs", BUILT_FILE_READER_ROLE],
	];
}

export interface BuiltFileReaderOptions {
	readonly program: string;
	readonly node?: string;
	readonly bubblewrap?: string;
	readonly limits?: Partial<BuiltFileReaderLimits>;
}

export type BuiltFileReader = (
	files: readonly BuiltFileToRead[],
	signal: AbortSignal,
) => Promise<ReadonlyMap<string, BuiltFileReading>>;

export function createBuiltFileReader(options: BuiltFileReaderOptions): BuiltFileReader {
	const limits = { ...BUILT_FILE_READER_LIMITS, ...options.limits };
	return async (files, signal) => {
		signal.throwIfAborted();
		if (process.platform !== "linux" || process.getuid?.() === 0)
			throw new Error("BUILT_FILE_READER_REQUIRES_UNPRIVILEGED_LINUX");
		for (const { sha256, content } of files)
			if (createHash("sha256").update(content).digest("hex") !== sha256)
				throw new Error("BUILT_FILE_READER_FILE_MISMATCH");
		const sandbox = await sandboxArguments(options.program, options.node ?? process.execPath, limits);
		const answer = await new Promise<{ readonly lines: string; readonly ended: string | null }>((resolve, reject) => {
			const child = spawn(
				"/usr/bin/prlimit",
				[
					`--data=${limits.dataBytes}`,
					`--cpu=${limits.cpuSeconds}`,
					...["--fsize=0", "--nofile=64", "--core=0", "--"],
					options.bubblewrap ?? "/usr/bin/bwrap",
					...sandbox,
				],
				{ cwd: "/", env: {}, shell: false, detached: true, stdio: ["pipe", "pipe", "ignore", "pipe"] },
			);
			const chunks: Buffer[] = [];
			let bytes = 0;
			let ended: string | null = null;
			const kill = (why: string): void => {
				ended ??= why;
				try {
					if (child.pid) process.kill(-child.pid, "SIGKILL");
				} catch {
					child.kill("SIGKILL");
				}
			};
			const timer = setTimeout(() => kill("It took too long to read"), limits.wallMs);
			const stop = (): void => kill("Stopped");
			signal.addEventListener("abort", stop, { once: true });
			const settle = (): void => {
				clearTimeout(timer);
				signal.removeEventListener("abort", stop);
			};
			child.stdout?.on("data", (chunk: Buffer) => {
				bytes += chunk.byteLength;
				if (bytes > limits.answerBytes) kill("More facts than can be compared");
				else chunks.push(chunk);
			});
			for (const pipe of [child.stdin, child.stdio[3] as Writable]) pipe?.on("error", () => undefined);
			(child.stdio[3] as Writable).end(codingGitSocketFilter());
			child.stdin?.write(
				`${JSON.stringify(files.map(({ path, sha256, content }) => ({ path, sha256, bytes: content.byteLength })))}\n`,
			);
			for (const { content } of files) child.stdin?.write(content);
			child.stdin?.end();
			child.once("error", (error) => {
				settle();
				reject(new Error("BUILT_FILE_READER_DID_NOT_START", { cause: error }));
			});
			child.once("close", (status) => {
				settle();
				resolve({
					lines: Buffer.concat(chunks).toString("utf8"),
					ended: ended ?? (status === 0 ? null : "It took more than the reader is given"),
				});
			});
		});
		signal.throwIfAborted();
		const wanted = new Set(files.map((file) => file.sha256));
		const read = new Map<string, BuiltFileReading>();
		const [ready, ...lines] = answer.lines.split("\n").slice(0, -1);
		if (ready !== READY) throw new Error("BUILT_FILE_READER_DID_NOT_START");
		for (const line of lines) {
			const one = JSON.parse(line) as { sha256: string; reading: BuiltFileReading };
			if (SHA256.test(one.sha256) && wanted.has(one.sha256)) read.set(one.sha256, one.reading);
		}
		const unread = files.find((file) => !read.has(file.sha256));
		if (unread) read.set(unread.sha256, { unread: answer.ended ?? "The reader said nothing about it" });
		return read;
	};
}
