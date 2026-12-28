import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

const KIT = fileURLToPath(new URL("../kits/explainer/", import.meta.url));
const STUB = fileURLToPath(new URL("./fixtures/voice-playwright-stub.cjs", import.meta.url));

const folders: string[] = [];
afterEach(() => {
	for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

type Line = Record<string, unknown>;
const marked = (output: string): Line[] =>
	output
		.split("\n")
		.filter((line) => line.startsWith("QORPERA-VOICE "))
		.map((line) => JSON.parse(line.slice("QORPERA-VOICE ".length)) as Line);

function run(
	script: string,
	args: string[],
	scenario: string,
	more: Record<string, string> = {},
): Promise<{ code: number | null; lines: Line[] }> {
	return new Promise((resolve) => {
		execFile(
			process.execPath,
			[join(KIT, script), ...args],
			{
				env: { ...process.env, QORPERA_PLAYWRIGHT: STUB, QORPERA_VOICE_SCENARIO: scenario, ...more },
				timeout: 20_000,
			},
			(error, stdout) =>
				resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, lines: marked(stdout) }),
		);
	});
}

function recorded(
	scenario: string,
	stopAfterMs: number,
	finishing?: number,
	more: Record<string, string> = {},
): Promise<{ code: number | null; lines: Line[]; work: string }> {
	const work = mkdtempSync(join(tmpdir(), "voice-peer-test-"));
	folders.push(work);
	writeFileSync(join(work, "answer.sdp"), "v=0 the answer\n");
	return new Promise((resolve) => {
		const args = [join(KIT, "voice-peer.cjs"), work, "20", ...(finishing ? [String(finishing)] : [])];
		const child = spawn(process.execPath, args, {
			env: { ...process.env, QORPERA_PLAYWRIGHT: STUB, QORPERA_VOICE_SCENARIO: scenario, ...more },
			stdio: ["ignore", "pipe", "ignore"],
		});
		let output = "";
		let stop: ReturnType<typeof setTimeout> | undefined;
		child.stdout.on("data", (chunk: Buffer) => {
			output += chunk.toString("utf8");
			if (stop === undefined && output.includes('"connected":true'))
				stop = setTimeout(() => writeFileSync(join(work, "stop"), ""), stopAfterMs);
		});
		child.on("close", (code) => {
			clearTimeout(stop);
			resolve({ code, lines: marked(output), work });
		});
	});
}

it("reads the captions of a started video, and none from a page that says its video is broken", async () => {
	const read = await run("voice-captions.cjs", ["/company/apps/fee/index.html"], "captions");
	expect(read).toEqual({
		code: 0,
		lines: [
			{
				captions: [
					{ text: "Each traveller pays one fee.", hash: "0000aaaa" },
					{ text: "So four friends see it.", hash: "0000bbbb" },
				],
			},
		],
	});
	const broken = await run("voice-captions.cjs", ["/company/apps/fee/index.html"], "captions-failed");
	expect(broken.lines).toEqual([{ problem: "This video's script has a mistake (line 9): fee is not defined" }]);
	const relative = await run("voice-captions.cjs", ["apps/fee/index.html"], "captions");
	expect(relative.code).toBe(1);
	expect(relative.lines).toEqual([{ problem: "give the page's absolute path" }]);
});

it("records a turn of the voice and writes it before it goes", async () => {
	const { code, lines, work } = await recorded("turn", 3000);
	expect(code).toBe(0);
	expect(lines.map((line) => Object.keys(line)[0])).toEqual(["offer", "connected", "turn", "ended"]);
	expect(lines[0]).toEqual({ offer: "v=0 the offer\n" });
	expect(lines[2]).toMatchObject({ turn: 1, file: "1.webm", bytes: 16 });
	expect(lines[3]).toEqual({ ended: "stop" });
	expect(readFileSync(join(work, "1.webm"), "utf8")).toBe("the turn's sound");
});

it("finishes a turn whose end has come even when it is told to stop meanwhile", async () => {
	const { code, lines, work } = await recorded("turn-slow-write", 1000);
	expect(code).toBe(0);
	expect(lines.map((line) => Object.keys(line)[0])).toEqual(["offer", "connected", "turn", "ended"]);
	expect(lines[3]).toEqual({ ended: "stop" });
	expect(existsSync(join(work, "1.webm"))).toBe(true);
});

it("ends as a failure when a turn cannot be written, and says why", async () => {
	const { code, lines, work } = await recorded("turn-lost-write", 3000);
	expect(code).toBe(1);
	expect(lines.at(-1)).toEqual({ ended: "a turn could not be kept: no room left on the machine" });
	expect(lines.some((line) => "turn" in line)).toBe(false);
	expect(existsSync(join(work, "1.webm"))).toBe(false);
});

it("ends as a failure when a turn is still not written when its time to finish is up", async () => {
	const { code, lines, work } = await recorded("turn-stalled-write", 1000, 2);
	expect(code).toBe(1);
	expect(lines.at(-1)).toEqual({ ended: "a turn could not be kept: it was not written in time" });
	expect(lines.some((line) => "turn" in line)).toBe(false);
	expect(existsSync(join(work, "1.webm"))).toBe(false);
});

it("keeps a turn that is written in the last moment of its time to finish", async () => {
	const { code, lines, work } = await recorded("turn-last-moment-write", 1000, 2);
	expect(lines.map((line) => Object.keys(line)[0])).toEqual(["offer", "connected", "turn", "ended"]);
	expect(lines.at(-1)).toEqual({ ended: "stop" });
	expect(code).toBe(0);
	expect(existsSync(join(work, "1.webm"))).toBe(true);
});

it("records back-to-back turns separately when turn.created arrives during trailing silence drain", async () => {
	const { code, lines, work } = await recorded("turn-rapid", 2200);
	expect(code).toBe(0);
	const turns = lines.filter((line) => "turn" in line);
	expect(turns).toHaveLength(2);
	expect(turns[0]).toMatchObject({ turn: 1, file: "1.webm" });
	expect(turns[1]).toMatchObject({ turn: 2, file: "2.webm" });
	expect(readFileSync(join(work, "1.webm"), "utf8")).toBe("turn-1-sound");
	expect(readFileSync(join(work, "2.webm"), "utf8")).toBe("turn-2-sound");
});

it("queues a turn when turn.created precedes ontrack and survives premature inactive recorder and ICE blips", async () => {
	const early = await recorded("turn-early-created", 2000);
	expect(early.code).toBe(0);
	expect(early.lines.filter((line) => "turn" in line)).toHaveLength(1);
	expect(readFileSync(join(early.work, "1.webm"), "utf8")).toBe("the turn's sound");

	const inactive = await recorded("turn-inactive-recorder", 2000);
	expect(inactive.code).toBe(0);
	expect(inactive.lines.filter((line) => "turn" in line)).toHaveLength(1);
	expect(inactive.lines.at(-1)).toEqual({ ended: "stop" });

	const blip = await recorded("turn-blip", 2200, undefined, { QORPERA_VOICE_DISCONNECT_MS: "1000" });
	expect(blip.code).toBe(0);
	expect(blip.lines.filter((line) => "turn" in line)).toHaveLength(1);
	expect(blip.lines.at(-1)).toEqual({ ended: "stop" });
});

it("reads the captions of every language of a video that has more than one", async () => {
	const read = await run("voice-captions.cjs", ["/company/apps/fee/index.html"], "captions-languages");
	expect(read).toEqual({
		code: 0,
		lines: [
			{
				captions: [
					{ text: "Each traveller pays one fee.", hash: "hash28", lang: "en" },
					{ text: "So four friends see it.", hash: "hash23", lang: "en" },
					{ text: "Hver rejsende betaler et gebyr.", hash: "hash31", lang: "da" },
					{ text: "Fire venner ser det.", hash: "hash20", lang: "da" },
				],
			},
		],
	});
});

it("opens the agent's page in a browser that reaches nothing, encodes file URLs, and enforces isolation and timeouts", async () => {
	const folder = mkdtempSync(join(tmpdir(), "voice-captions-test-"));
	folders.push(folder);
	const asked = join(folder, "asked.json");
	const read = await run("voice-captions.cjs", ["/company/apps/fee #1 ?a/index.html"], "captions", {
		QORPERA_VOICE_ASKED: asked,
	});
	expect(read.code).toBe(0);
	const told = JSON.parse(readFileSync(asked, "utf8")) as {
		launch: { args?: string[] }[];
		initScripts: number;
		initScript: string;
		urls: string[];
	};
	expect(told.launch).toHaveLength(1);
	expect(told.launch[0]?.args).toEqual(
		expect.arrayContaining([
			"--host-resolver-rules=MAP * ~NOTFOUND",
			"--proxy-server=http://127.0.0.1:9",
			"--proxy-bypass-list=<-loopback>",
		]),
	);
	expect(told.initScripts).toBe(1);
	for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel", "WebTransport"])
		expect(told.initScript).toContain(`"${name}"`);
	expect(told.initScript).toContain("configurable: false");
	expect(told.urls[0]).toBe("file:///company/apps/fee%20%231%20%3Fa/index.html");

	const isolated = await run("voice-captions.cjs", ["/company/apps/fee/index.html"], "captions-isolation-broken");
	expect(isolated.code).toBe(1);
	expect(isolated.lines[0]).toEqual({ problem: "RTCPeerConnection locked" });

	const hung = await run("voice-captions.cjs", ["/company/apps/fee/index.html"], "captions-hang", {
		QORPERA_VOICE_EVAL_MS: "200",
	});
	expect(hung.code).toBe(1);
	expect(hung.lines[0]).toMatchObject({ problem: expect.stringContaining("timed out") });
});

it("encodes clips concurrently via ffmpeg progress pipe without ffprobe, falling back to async ffprobe when needed", async () => {
	const folder = mkdtempSync(join(tmpdir(), "voice-encode-test-"));
	folders.push(folder);
	const binDir = join(folder, "bin");
	const workDir = join(folder, "work");
	const voiceDir = join(folder, "voice");
	const stateDir = join(folder, "state");
	mkdirSync(binDir);
	mkdirSync(workDir);
	mkdirSync(voiceDir);
	mkdirSync(stateDir);

	for (const idx of [1, 2, 3, 4]) writeFileSync(join(workDir, `${idx}.webm`), `clip-${idx}`);
	const ffmpegPath = join(binDir, "ffmpeg");
	const ffprobePath = join(binDir, "ffprobe");
	writeFileSync(
		ffmpegPath,
		`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const out = args[args.length - 1];
const stateDir = process.env.ENCODE_STATE_DIR;
const activeFile = path.join(stateDir, "active-" + process.pid);
fs.writeFileSync(activeFile, "1");
const active = fs.readdirSync(stateDir).filter((n) => n.startsWith("active-")).length;
fs.appendFileSync(path.join(stateDir, "concurrency.log"), active + "\\n");
setTimeout(() => {
	fs.writeFileSync(out, "mp4-bytes");
	fs.rmSync(activeFile, { force: true });
	if (process.env.OMIT_PROGRESS !== "1") process.stdout.write("out_time_us=1250000\\nprogress=end\\n");
	process.exit(0);
}, 120);
`,
	);
	writeFileSync(
		ffprobePath,
		`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
fs.appendFileSync(path.join(process.env.ENCODE_STATE_DIR, "ffprobe.log"), "1\\n");
process.stdout.write("2.75\\n");
`,
	);
	chmodSync(ffmpegPath, 0o755);
	chmodSync(ffprobePath, 0o755);

	const envPath = `${binDir}${delimiter}${process.env.PATH || ""}`;
	const parallel = await run(
		"voice-encode.cjs",
		[workDir, voiceDir, "1:aaaa0001", "2:aaaa0002", "3:aaaa0003", "4:aaaa0004"],
		"captions",
		{ PATH: envPath, ENCODE_STATE_DIR: stateDir },
	);
	expect(parallel.code).toBe(0);
	const sorted = [...parallel.lines].sort((a, b) => String(a.clip).localeCompare(String(b.clip)));
	expect(sorted).toEqual([
		{ clip: "aaaa0001", file: "aaaa0001.mp4", seconds: 1.25 },
		{ clip: "aaaa0002", file: "aaaa0002.mp4", seconds: 1.25 },
		{ clip: "aaaa0003", file: "aaaa0003.mp4", seconds: 1.25 },
		{ clip: "aaaa0004", file: "aaaa0004.mp4", seconds: 1.25 },
	]);
	const peak = Math.max(...readFileSync(join(stateDir, "concurrency.log"), "utf8").trim().split("\n").map(Number));
	expect(peak).toBeGreaterThanOrEqual(2);
	expect(existsSync(join(stateDir, "ffprobe.log"))).toBe(false);

	const fallback = await run("voice-encode.cjs", [workDir, voiceDir, "1:bbbb0001"], "captions", {
		PATH: envPath,
		ENCODE_STATE_DIR: stateDir,
		OMIT_PROGRESS: "1",
	});
	expect(fallback.code).toBe(0);
	expect(fallback.lines).toEqual([{ clip: "bbbb0001", file: "bbbb0001.mp4", seconds: 2.75 }]);
	expect(readFileSync(join(stateDir, "ffprobe.log"), "utf8").trim().split("\n")).toHaveLength(1);
});
