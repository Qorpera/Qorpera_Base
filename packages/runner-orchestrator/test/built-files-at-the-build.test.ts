import { spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	type CollectAndUploadPreviewBuildOptions,
	collectAndUploadPreviewBuildToEdge,
} from "../src/surface-preview-build-upload.ts";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const execPipe: CollectAndUploadPreviewBuildOptions["execPipe"] = (request) =>
	new Promise((resolve, reject) => {
		const child = spawn(request.command[0] as string, request.command.slice(1), {
			env: request.environment,
			cwd: request.cwd,
		});
		const [out, err]: [Buffer[], Buffer[]] = [[], []];
		child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
		child.on("error", reject);
		child.on("close", (code) =>
			resolve({ exitCode: code ?? 1, stdout: Buffer.concat(out), stderrTail: Buffer.concat(err) }),
		);
		child.stdin.end(request.stdin ? Buffer.from(request.stdin as Uint8Array) : undefined);
	});

async function collected(files: Record<string, string>, onBuilt?: CollectAndUploadPreviewBuildOptions["onBuilt"]) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "built-files-")));
	roots.push(root);
	for (const [path, text] of Object.entries(files)) {
		await mkdir(dirname(join(root, path)), { recursive: true });
		await writeFile(join(root, path), text);
	}
	return collectAndUploadPreviewBuildToEdge({
		execPipe,
		uid: process.getuid?.() ?? 1000,
		gid: process.getgid?.() ?? 1000,
		outputDir: join(root, "dist"),
		recipeFolder: "dist",
		companyMountDir: join(root, "company"),
		productFolderRoots: ["products/bike"],
		routerInternalUrl: "http://127.0.0.1:8094",
		controlToken: "test-token",
		fetchImpl: async (url, init) =>
			url.endsWith("/exists")
				? {
						status: 200,
						json: async () => ({
							existing: (
								JSON.parse(Buffer.from(init.body ?? new Uint8Array()).toString("utf8")) as { hashes: string[] }
							).hashes,
						}),
					}
				: { status: 404 },
		...(onBuilt ? { onBuilt } : {}),
		signal: new AbortController().signal,
	});
}

describe.skipIf(process.platform === "win32")("the files of a build, while they are at hand", () => {
	it("are given as they were counted, also where the edge has them all already", async () => {
		const read: Record<string, string> = {};
		const outcome = await collected(
			{
				"dist/index.html": "<!doctype html><p>æ</p>",
				"dist/assets/a b.js": "let a\n",
				"company/products/bike/specs.json": '{"size":52}',
			},
			async (built) => {
				const shared = Object.keys(built.manifest.files).find((path) => path.endsWith("specs.json")) ?? "";
				for (const [path, content] of await built.read(["index.html", "assets/a b.js", shared, "not/there.js"]))
					read[path] = Buffer.from(content).toString("utf8");
				expect(Object.keys(read)).toContain(shared);
				expect(read[shared]).toBe('{"size":52}');
			},
		);
		expect(outcome.outcome).toBe("built");
		expect(read).toMatchObject({ "index.html": "<!doctype html><p>æ</p>", "assets/a b.js": "let a\n" });
		expect(Object.keys(read)).toHaveLength(3);
	});

	it("are not asked for when the build failed", async () => {
		let asked = 0;
		const outcome = await collected({ "dist/about.html": "x" }, async () => {
			asked += 1;
		});
		expect(outcome.outcome).toBe("failed");
		expect(asked).toBe(0);
	});
});
