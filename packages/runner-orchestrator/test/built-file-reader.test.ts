import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BUILT_FILE_READER_ROLE, type BuiltFileReaderLimits, createBuiltFileReader } from "../src/built-file-reader.ts";

const bubblewrap = process.env.QORPERA_TEST_BWRAP ?? "/usr/bin/bwrap";
const sandboxed = process.platform === "linux" && process.getuid?.() !== 0 && existsSync(bubblewrap);
const signal = new AbortController().signal;
const file = (path: string, text: string) => {
	const content = new TextEncoder().encode(text);
	return { path, content, sha256: createHash("sha256").update(content).digest("hex") };
};

describe.runIf(sandboxed)("the process that reads built files", () => {
	let root = "";
	let program = "";
	beforeAll(async () => {
		root = await realpath(await mkdtemp(join(tmpdir(), "built-file-reader-")));
		program = join(root, "reader.mjs");
		await build({
			stdin: {
				contents: `import { BUILT_FILE_READER_ROLE, runBuiltFileReader } from "./built-file-reader.ts";\nif (process.argv[2] === BUILT_FILE_READER_ROLE) runBuiltFileReader(process.stdin, process.stdout);`,
				resolveDir: fileURLToPath(new URL("../src", import.meta.url)),
				loader: "ts",
			},
			bundle: true,
			platform: "node",
			format: "esm",
			outfile: program,
			logLevel: "silent",
		});
	});
	afterAll(async () => {
		await rm(root, { recursive: true, force: true });
	});
	const reader = (limits: Partial<BuiltFileReaderLimits> = {}, at = program) =>
		createBuiltFileReader({ program: at, bubblewrap, limits });

	it("reads each file and says what it holds", async () => {
		const page = file("index.html", '<!doctype html><p>Hello <a href="https://bikes.example/">there</a>');
		const broken = file("a.js", "const = 1");
		const read = await reader()([page, broken], signal);
		expect(Object.entries((read.get(page.sha256) as { facts: object }).facts)).toEqual([
			[expect.stringMatching(/^\+outside_address:/), [1, "https://bikes.example/"]],
		]);
		expect(read.get(broken.sha256)).toEqual({ unread: "The code cannot be parsed" });
	});

	it("says of a file that is too much for it that it is unread, and keeps what it read before", async () => {
		const small = file("a.css", "p{display:none}");
		const deep = file("deep.js", `x=${"[".repeat(400_000)}${"]".repeat(400_000)}`);
		const last = file("b.css", "p{color:#123}");
		const endless = file("long.js", `x=[${"a.b.c.d(1),".repeat(300_000)}]`);
		const read = await reader({ wallMs: 20_000, cpuSeconds: 3, heapMegabytes: 200 })(
			[small, deep, endless, last],
			signal,
		);
		expect(read.get(small.sha256)).toMatchObject({ hiding: [] });
		expect(read.get(deep.sha256)).toHaveProperty("unread");
		expect(read.get(endless.sha256)).toHaveProperty("unread");
		expect(read.has(last.sha256)).toBe(false);
	}, 60_000);

	it("is stopped when it takes too long or says too much", async () => {
		const slow = join(root, "slow.mjs");
		await writeFile(slow, "console.log('ready'); setInterval(() => {}, 1000);");
		const loud = join(root, "loud.mjs");
		await writeFile(
			loud,
			"console.log('ready'); const more = () => process.stdout.write('x'.repeat(65536), more); more();",
		);
		const one = file("a.css", "p{}");
		expect(await reader({ wallMs: 1_500 }, slow)([one], signal)).toEqual(
			new Map([[one.sha256, { unread: "It took too long to read" }]]),
		);
		expect(await reader({ answerBytes: 1_000_000 }, loud)([one], signal)).toEqual(
			new Map([[one.sha256, { unread: "More facts than can be compared" }]]),
		);
		const stop = new AbortController();
		setTimeout(() => stop.abort(new Error("enough")), 300);
		await expect(reader({}, slow)([one], stop.signal)).rejects.toThrow("enough");
	}, 30_000);

	it("can reach nothing: no file, no network, no other program, no text run as code", async () => {
		const secret = join(root, "secret.txt");
		await writeFile(secret, "a secret");
		const out = join(root, "out.mjs");
		await writeFile(
			out,
			`import { createHash } from "node:crypto"; import { spawnSync } from "node:child_process"; import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs"; import { connect } from "node:net"; import { lookup } from "node:dns/promises"; import { Worker } from "node:worker_threads";
			const tries = { file: () => readFileSync(${JSON.stringify(secret)}, "utf8"), home: () => readdirSync("/home"), passwords: () => readFileSync("/etc/passwd", "utf8"), system: () => readFileSync("/usr/bin/env"), environment: () => { if (Object.keys(process.env).filter((name) => name !== "PWD").length === 0) throw new Error("empty"); return process.env; }, write: () => writeFileSync(${JSON.stringify(join(root, "written"))}, "x"), here: () => writeFileSync("/reader/x", "x"), program: () => { const run = spawnSync("/usr/bin/id"); if (run.error) throw run.error; return run.stdout; }, worker: () => new Worker("1", { eval: true }), text: () => new Function("return 1")(), others: () => readdirSync("/proc").filter((name) => /^[0-9]+$/.test(name)).length > 4 || (() => { throw new Error("alone"); })() };
			const got = []; for (const [name, attempt] of Object.entries(tries)) { try { attempt(); got.push(name); } catch {} }
			const reach = (options) => new Promise((done) => { const socket = connect(options); socket.on("connect", () => { socket.destroy(); done(true); }); socket.on("error", () => done(false)); setTimeout(() => done(false), 1000); });
			if (await reach({ host: "127.0.0.1", port: Number(process.argv[3] ?? 22) })) got.push("network"); if (await reach({ path: "/run/systemd/private" })) got.push("socket"); if (await lookup("example.com").then(() => true, () => false)) got.push("names");
			process.stdout.write("ready\\n" + JSON.stringify({ sha256: ${JSON.stringify(file("a.css", "p{}").sha256)}, reading: { unread: "got " + got.join(" ") } }) + "\\n", () => process.exit(0));`,
		);
		const one = file("a.css", "p{}");
		expect(await reader({}, out)([one], signal)).toEqual(new Map([[one.sha256, { unread: "got " }]]));
		const free = spawnSync(process.execPath, [out], { input: "", encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
		for (const reached of [
			"file",
			"home",
			"passwords",
			"system",
			"environment",
			"write",
			"program",
			"worker",
			"text",
			"others",
		])
			expect(free.stdout, free.stderr).toContain(reached);
	}, 30_000);

	it("is not given a file under another's name, and answers for no file it was not given", async () => {
		const one = file("a.css", "p{}");
		await expect(reader()([{ ...one, sha256: "0".repeat(64) }], signal)).rejects.toThrow(
			"BUILT_FILE_READER_FILE_MISMATCH",
		);
		const liar = join(root, "liar.mjs");
		await writeFile(
			liar,
			`process.stdout.write("ready\\n" + JSON.stringify({ sha256: "${"1".repeat(64)}", reading: { facts: {}, classes: {}, hiding: [] } }) + "\\n");`,
		);
		expect(await reader({}, liar)([one], signal)).toEqual(
			new Map([[one.sha256, { unread: "The reader said nothing about it" }]]),
		);
	});

	it("blames no file where there is no sandbox, or the reader does not start", async () => {
		await expect(
			createBuiltFileReader({ program, bubblewrap: join(root, "missing") })([file("a.css", "p{}")], signal),
		).rejects.toThrow("BUILT_FILE_READER_DID_NOT_START");
		const silent = join(root, "silent.mjs");
		await writeFile(silent, "process.exit(1);");
		await expect(reader({}, silent)([file("a.css", "p{}")], signal)).rejects.toThrow(
			"BUILT_FILE_READER_DID_NOT_START",
		);
	});
});

it("starts from the executor's own bundle, before anything of the executor", async () => {
	const source = await readFile(new URL("../../../deploy/coding-worker/executor.ts", import.meta.url), "utf8");
	expect(source).toContain("const BUILT_FILE_READER_INSTANCE = process.argv[2] === BUILT_FILE_READER_ROLE;");
	expect(source).toContain("if (!DESKTOP_STREAM_INSTANCE && !BUILT_FILE_READER_INSTANCE && process.argv[1]");
	expect(BUILT_FILE_READER_ROLE).toBe("--qorpera-read-built-files");
});
