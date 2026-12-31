import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { SurfaceSessionChecksSummary } from "@qorpera/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	buildPageCheckCommand,
	createFinishPageGate,
	decodePageCheckOutput,
	type PageCheckReport,
	pageCheckRemark,
	pageCheckReturn,
} from "../src/cloud-coding-page-check.ts";
import type { CloudToolContext } from "../src/cloud-native-tool-boundary.ts";

const exec = promisify(execFile);
const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const ENV = {
	PATH: process.env.PATH ?? "/usr/bin:/bin",
	TMPDIR: tmpdir(),
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_AUTHOR_NAME: "Tester",
	GIT_AUTHOR_EMAIL: "tester@example.invalid",
	GIT_COMMITTER_NAME: "Tester",
	GIT_COMMITTER_EMAIL: "tester@example.invalid",
};
const page = "<!doctype html><title>Cups</title><h1>Cups</h1>";

async function look(
	files: Record<string, string>,
	chromium = "/nowhere",
	touch: (root: string) => Promise<void> = async () => undefined,
): Promise<PageCheckReport | null> {
	const root = await mkdtemp(join(tmpdir(), "page-check-"));
	roots.push(root);
	const env = { ...ENV, QORPERA_INSPECT_CHROMIUM: chromium };
	const git = async (...args: string[]) => (await exec("git", args, { cwd: root, env })).stdout.trim();
	for (const [path, text] of Object.entries(files)) {
		await mkdir(dirname(join(root, path)), { recursive: true });
		await writeFile(join(root, path), text, { mode: 0o755 });
	}
	await git("init", "-q", "-b", "main");
	await git("add", "-A");
	await git("commit", "-q", "--allow-empty", "-m", "work");
	const command = buildPageCheckCommand({ headSha: await git("rev-parse", "HEAD"), repositoryName: "website" });
	await touch(root);
	return decodePageCheckOutput((await exec("bash", ["-c", command], { cwd: root, env })).stdout);
}

const opened = (...texts: string[]): PageCheckReport => ({
	state: "opened",
	short: false,
	faults: texts.map((text) => ({ text, pages: ["/"] })),
});
const headSha = "b".repeat(40);
const context = { signal: new AbortController().signal } as CloudToolContext;

describe("a website that is handed in, without a browser", () => {
	it("fits one command of the coding machine", () => {
		const command = buildPageCheckCommand({ headSha, subpath: "a/".repeat(150), repositoryName: "n".repeat(100) });
		expect(Buffer.byteLength(command)).toBeLessThanOrEqual(16_384);
		expect(() => buildPageCheckCommand({ headSha: "x", repositoryName: "a" })).toThrow();
	});

	it("leaves alone what is no static page", async () => {
		expect(await look({ "README.md": "words" })).toBeNull();
		for (const site of [{ kind: "server" }, { kind: "hybrid" }, { folder: "missing" }])
			expect(await look({ ".qorpera/checks.json": JSON.stringify({ site }), "index.html": page })).toBeNull();
	});

	it("gives a browser that never starts ten seconds", async () => {
		const started = Date.now();
		expect(await look({ "index.html": page, "never.sh": "#!/bin/sh\nexec sleep 60\n" }, "./never.sh")).toEqual({
			state: "unopened",
		});
		expect(Date.now() - started).toBeGreaterThan(9_000);
		expect(Date.now() - started).toBeLessThan(20_000);
	}, 30_000);

	it("does not judge a built folder that does not hold what was handed in", async () => {
		const files = {
			".gitignore": "dist\n",
			".qorpera/checks.json": JSON.stringify({ preview: { run: "npm run build", folder: "dist" } }),
			"src/page.js": "1",
			"README.md": "words",
			"dist/index.html": page,
		};
		const aged = async (root: string, built: number, source: number, words = 0) => {
			await utimes(join(root, "dist/index.html"), built, built);
			for (const name of [".gitignore", ".qorpera/checks.json", "src/page.js"])
				await utimes(join(root, name), source, source);
			await utimes(join(root, "README.md"), words, words);
		};
		expect(await look(files, undefined, (root) => aged(root, 1_000, 2_000))).toEqual({ state: "stale" });
		expect(
			await look(files, undefined, async (root) => {
				await writeFile(join(root, "src/page.js"), "2");
				await aged(root, 3_000, 2_000);
			}),
		).toEqual({ state: "stale" });
		if (!existsSync("/usr/bin/chromium") && !existsSync("/usr/local/bin/chromium"))
			expect(await look(files, undefined, (root) => aged(root, 2_000, 1_000, 3_000))).toEqual({ state: "unopened" });
	});

	it("takes nothing from output that is not the check's own", () => {
		for (const output of ["", "QORPERA_PAGE_CHECK:{", 'QORPERA_PAGE_CHECK:{"state":"opened"}'])
			expect(decodePageCheckOutput(output)).toEqual({ state: "unopened" });
		const faults = [{ kind: "file", text: `a\nb${"x".repeat(900)}`, pages: ["/\n", "/2", "/3", "/4", "/5"] }];
		const read = decodePageCheckOutput(`noise\nQORPERA_PAGE_CHECK:${JSON.stringify({ state: "opened", faults })}\n`);
		expect(read).toMatchObject({ state: "opened", faults: [{ pages: ["/ ", "/2", "/3", "/4"] }] });
		expect(read?.state === "opened" && read.faults[0]?.text).toMatch(/^a bx{397}$/);
	});

	it("tells the agent once, then hands in the same commit or another, and leaves a remark", async () => {
		for (const next of ["1", "2"]) {
			const looked = vi.fn(async () => opened("The file /cup.png is not there."));
			const checks = vi.fn(async (request: { checksSummary?: SurfaceSessionChecksSummary }) =>
				request.checksSummary ? request.checksSummary : ({ status: "passed", summary: "Built." } as const),
			);
			const gate = createFinishPageGate({ look: looked, checks });
			expect(await gate("1", "k", context)).toContain("look_again");
			expect(checks).not.toHaveBeenCalled();
			expect(await gate(next, "k2", context)).toBeNull();
			expect(looked).toHaveBeenCalledTimes(Number(next));
			expect(checks.mock.calls.map(([request]) => request)).toEqual([
				{},
				{
					checksSummary: {
						status: "passed",
						summary: "Built. Opened by Qorpera: this remained. The file /cup.png is not there.",
					},
				},
			]);
		}
	});

	it("holds nothing back when there was no page, no browser or no way to leave a remark", async () => {
		const checks = vi.fn(async () => {
			throw new Error("down");
		});
		for (const report of [null, { state: "unopened" }, { state: "stale" }, opened()] as const)
			expect(await createFinishPageGate({ look: async () => report, checks })("1", "k", context)).toBeNull();
	});

	it("never changes what the session's checks say, and replaces only its own remark", () => {
		const commands = [{ name: "test", status: "passed" }] as const;
		for (const status of ["passed", "failed"] as const)
			expect(pageCheckRemark(opened("Gone."), { status, summary: "Tests.", commands })).toEqual({
				status,
				summary: "Tests. Opened by Qorpera: this remained. Gone.",
				commands,
			});
		expect(pageCheckRemark(opened("Gone."), null)?.status).toBe("skipped");
		expect(pageCheckRemark(opened(), null)).toBeNull();
		expect(pageCheckRemark(opened(), { status: "passed", summary: "Tests." })).toBeNull();
		const before = pageCheckRemark({ state: "unopened" }, { status: "passed", summary: "Tests." })!;
		expect(before.summary).toMatch(/^Tests\. Opened by Qorpera: no\. /);
		expect(pageCheckRemark(opened(), before)?.summary).toBe("Tests.");
		expect(pageCheckRemark({ state: "stale" }, before)).toMatchObject({
			status: "passed",
			summary: expect.stringMatching(/^Tests\. Opened by Qorpera: no\. The built folder /),
		});
		const long = pageCheckRemark(opened("x".repeat(400), "y".repeat(400)), {
			status: "passed",
			summary: "t".repeat(500),
		});
		expect(long?.summary).toHaveLength(500);
		expect(long?.summary).toMatch(/^t{200} Opened by Qorpera: /);
	});

	it("says in the return that it comes once and that the work may stay as it is", () => {
		const answer = JSON.parse(pageCheckReturn(opened("Gone."), headSha)!) as Record<string, string>;
		expect(answer).toMatchObject({ schema: "qorpera.coding-finish-page/v1", state: "look_again", headSha });
		expect(answer.summary).toMatch(/1\. Gone\. \(\/\)[\s\S]*You are told this once\./);
		expect(pageCheckReturn(opened(), headSha)).toBeNull();
		expect(pageCheckReturn({ state: "unopened" }, headSha)).toBeNull();
	});
});
