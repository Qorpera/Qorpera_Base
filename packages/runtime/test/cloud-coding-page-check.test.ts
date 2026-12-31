import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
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
const chromium = [
	process.env.QORPERA_INSPECT_CHROMIUM,
	"/usr/local/bin/chromium",
	"/usr/bin/chromium",
	"/usr/bin/google-chrome",
].find((file) => file && existsSync(file));
const wanted = process.env.QORPERA_REQUIRE_CHROMIUM === "1";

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
	...(chromium ? { QORPERA_INSPECT_CHROMIUM: chromium } : {}),
};
const page = (body: string, head = "") =>
	`<!doctype html><html><head><meta charset="utf-8"><title>Cups</title>${head}</head><body><h1>Cups</h1>${body}</body></html>`;

async function look(
	files: Record<string, string>,
	{ subpath = null, env = {} }: { subpath?: string | null; env?: Record<string, string> } = {},
): Promise<PageCheckReport | null> {
	const root = await mkdtemp(join(tmpdir(), "page-check-"));
	roots.push(root);
	const git = async (...args: string[]) => (await exec("git", args, { cwd: root, env: ENV })).stdout.trim();
	for (const [path, text] of Object.entries(files)) {
		await mkdir(dirname(join(root, path)), { recursive: true });
		await writeFile(join(root, path), text);
	}
	await git("init", "-q", "-b", "main");
	await git("add", "-A");
	await git("commit", "-q", "--allow-empty", "-m", "work");
	const command = buildPageCheckCommand({
		headSha: await git("rev-parse", "HEAD"),
		subpath,
		repositoryName: "website",
	});
	return decodePageCheckOutput((await exec("bash", ["-c", command], { cwd: root, env: { ...ENV, ...env } })).stdout);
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

	it("leaves alone what is no static page, and says when no browser is there", async () => {
		const none = { env: { QORPERA_INSPECT_CHROMIUM: "/nowhere" } };
		expect(await look({ "README.md": "words" }, none)).toBeNull();
		for (const site of [{ kind: "server" }, { kind: "hybrid" }, { folder: "missing" }])
			expect(
				await look({ ".qorpera/checks.json": JSON.stringify({ site }), "index.html": page("Shop") }, none),
			).toBeNull();
		if (!chromium) expect(await look({ "index.html": page("Shop") }, none)).toEqual({ state: "unopened" });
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
		for (const report of [null, { state: "unopened" }, opened()] as const)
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

it.runIf(wanted)("has the browser that was asked for", () => expect(chromium).toBeDefined());

describe.skipIf(!chromium && !wanted)("a website in a real browser", { timeout: 90_000 }, () => {
	const texts = async (files: Record<string, string>, subpath: string | null = null) => {
		const report = await look(files, { subpath });
		if (report?.state !== "opened") throw new Error(`The page was not opened: ${JSON.stringify(report)}`);
		return report.faults.map((fault) => `${fault.text} (${fault.pages.join(", ")})`);
	};
	const elsewhere = async (use: (address: string, reached: string[]) => Promise<void>, answers = true) => {
		const reached: string[] = [];
		const server = createServer((request, response) => {
			reached.push(`${request.method} ${request.url}`);
			if (answers) response.writeHead(200, { "access-control-allow-origin": "*" }).end("{}");
		});
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		try {
			await use(`127.0.0.1:${(server.address() as AddressInfo).port}`, reached);
		} finally {
			server.closeAllConnections();
			server.close();
		}
	};

	it("names files and links that are not there, and scripts that stop, on every page that has them", async () => {
		expect(
			await texts({
				"index.html": page(
					'<img src="cup.png"><a href="/shop">Shop</a><a href="/about">About</a><a href="#x">X</a><a href="https://example.com">Out</a><button>Dead</button><script>missing.start()</script>',
				),
				"about.html": page('<a href="/shop">Shop</a><script src="/app.js"></script>'),
				"app.js": "document.nothing.here()",
			}),
		).toEqual([
			expect.stringMatching(/^The page asks this website for \/cup\.png, and that file is not there\..* \(\/\)$/),
			"A script of the website stops with an error: ReferenceError: missing is not defined (/)",
			'The link "Shop" goes to /shop, which is not on the website. (/, /about)',
			expect.stringMatching(/^A script of the website stops with an error: TypeError: .* \(\/about\)$/),
		]);
	});

	it("names a page that stays empty, and not one that is only a picture", async () => {
		expect(await texts({ "index.html": '<!doctype html><div id="root"></div>' })).toEqual([
			"The page stays empty: a visitor sees nothing. (/)",
		]);
		expect(
			await texts({
				"index.html": "<!doctype html><style>body{background:linear-gradient(red,blue);height:90vh}</style>",
			}),
		).toEqual([]);
		expect(
			await texts({
				"index.html":
					'<!doctype html><div id="root"></div><script>setTimeout(()=>{root.textContent="Welcome to the shop"},900)</script>',
			}),
		).toEqual([]);
	});

	it("sees what stops only on a phone", async () => {
		expect(
			await texts({
				"index.html": page(
					"<script>if(innerWidth<500)menu.open()</script>",
					'<meta name="viewport" content="width=device-width">',
				),
			}),
		).toEqual(["A script of the website stops with an error: ReferenceError: menu is not defined (/)"]);
	});

	it("opens the folder that is the website, by its own rules", async () => {
		expect(
			await texts({
				".qorpera/checks.json": JSON.stringify({ site: { folder: "web", spaFallback: "/index.html" } }),
				"web/index.html": page('<a href="/room/1">Room</a>'),
			}),
		).toEqual([]);
		expect(
			await texts(
				{ "index.html": page('<a href="/gone">G</a>'), "sites/shop/index.html": page("Shop") },
				"sites/shop",
			),
		).toEqual([]);
		expect(
			await texts({
				".gitignore": "dist\n",
				".qorpera/checks.json": JSON.stringify({ preview: { run: "npm run build", folder: "dist" } }),
				"dist/index.html": page('<a href="/old">Old</a><a href="/blog">Blog</a><a href="/gone">Gone</a>'),
				"dist/blog/index.html": page("Blog"),
				"dist/_redirects": "/old /blog 301\n",
			}),
		).toEqual(['The link "Gone" goes to /gone, which is not on the website. (/)']);
	});

	it("loads the page and what it embeds, and lets nothing else leave the machine", async () => {
		await elsewhere(async (address, reached) => {
			const found = await texts({
				"sw.js": `self.addEventListener("install",()=>fetch("http://${address}/worker"))`,
				"index.html": page(
					`<img src="http://${address}/picture"><iframe src="http://${address}/frame"></iframe><form id="f" action="http://${address}/form" method="post"><input name="email" value="a@b.dk"></form><script>
					fetch("http://${address}/read").catch(()=>{});fetch("http://${address}/write",{method:"POST",body:"1"}).then((r)=>r.json()).then((r)=>r.data.items);
					navigator.sendBeacon("http://${address}/beacon","1");new WebSocket("ws://${address}/socket").onopen=()=>{};
					new Worker(URL.createObjectURL(new Blob(['fetch("http://${address}/thread",{method:"POST"})'])));
					navigator.serviceWorker.register("/sw.js");new EventSource("http://${address}/events");window.open("http://${address}/window");
					setTimeout(()=>f.submit(),200)</script>`,
				),
			});
			expect({ found, reached: [...new Set(reached)] }).toEqual({ found: [], reached: ["GET /picture"] });
		});
	});

	it("blames no page for a script elsewhere that never comes, and no script that is not the site's own", async () => {
		await elsewhere(async (address) => {
			expect(
				await texts({
					"index.html": page(`<script async src="http://${address}/kit.js"></script><script>kit()</script>`),
				}),
			).toEqual([]);
		}, false);
	});

	it("ends in time when a script never does, and tells what it saw before", async () => {
		const started = Date.now();
		expect(
			await texts({
				"index.html": page('<a href="/stuck">S</a><a href="/gone">Gone</a>'),
				"stuck.html": "<script>for(;;);</script>",
			}),
		).toEqual(['The link "Gone" goes to /gone, which is not on the website. (/)']);
		expect(Date.now() - started).toBeLessThan(50_000);
	});
});
