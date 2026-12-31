import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	buildPageCheckCommand,
	CODING_FINISH_PAGE_SCHEMA,
	createFinishPageGate,
	decodePageCheckOutput,
	type OpenedPageReport,
	PAGE_CHECK_NAME,
	type PageFault,
	pageCheckReturn,
	pageCheckSummary,
} from "../src/cloud-coding-page-check.ts";
import type { CloudToolContext } from "../src/cloud-native-tool-boundary.ts";

const exec = promisify(execFile);
const roots: string[] = [];
const chromium = [
	process.env.QORPERA_INSPECT_CHROMIUM,
	"/usr/local/bin/chromium",
	"/usr/bin/chromium",
	"/usr/bin/chromium-browser",
	"/usr/bin/google-chrome",
].find((file) => file && existsSync(file));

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

const git = async (cwd: string, ...args: string[]): Promise<string> =>
	(await exec("git", args, { cwd, env: ENV })).stdout.trim();

const page = (body: string, head = '<meta name="viewport" content="width=device-width">') =>
	`<!doctype html><html><head><meta charset="utf-8"><title>Cups</title>${head}</head><body><h1>Cups</h1>${body}</body></html>`;

async function repository(first: Record<string, string> = {}) {
	const root = await mkdtemp(join(tmpdir(), "page-check-"));
	roots.push(root);
	await git(root, "init", "-q", "-b", "main");
	const put = async (files: Record<string, string>) => {
		for (const [path, text] of Object.entries(files)) {
			await mkdir(dirname(join(root, path)), { recursive: true });
			await writeFile(join(root, path), text);
		}
	};
	const commit = async (files: Record<string, string>) => {
		await put(files);
		await git(root, "add", "-A");
		await git(root, "commit", "-q", "--allow-empty", "-m", "work");
		return git(root, "rev-parse", "HEAD");
	};
	const baseSha = await commit(first);
	const look = async (headSha: string, subpath: string | null = null) => {
		const command = buildPageCheckCommand({ headSha, baseSha, subpath, repositoryName: "website" });
		return (await exec("bash", ["-c", command], { cwd: root, env: ENV })).stdout;
	};
	return { root, baseSha, put, commit, look };
}

const fault = (kind: PageFault["kind"], text: string, older = false): PageFault => ({
	kind,
	text,
	pages: ["/"],
	more: 0,
	...(older ? { older } : {}),
});
const opened = (faults: PageFault[]): OpenedPageReport => ({
	state: "opened",
	pages: ["/", "/about"],
	pressed: 3,
	forms: 1,
	short: false,
	committed: true,
	faults,
});
const headSha = "b".repeat(40);
const context = { signal: new AbortController().signal } as CloudToolContext;

describe("the page a session hands in, before a browser opens it", () => {
	it("fits one command of the coding machine, also with the longest folder", () => {
		const command = buildPageCheckCommand({
			headSha,
			baseSha: headSha,
			subpath: "a/".repeat(150),
			repositoryName: "n".repeat(100),
		});
		expect(Buffer.byteLength(command)).toBeLessThanOrEqual(16_384);
		expect(() => buildPageCheckCommand({ headSha: "x", baseSha: headSha, repositoryName: "a" })).toThrow();
	});

	it("says when the folder Preview shows is not built, or older than the last edit", async () => {
		const f = await repository();
		const sha = await f.commit({
			".gitignore": "dist\n",
			".qorpera/checks.json": JSON.stringify({ preview: { run: "npm run build", folder: "dist" } }),
			"src/app.js": "1",
			"README.md": "words",
		});
		expect(decodePageCheckOutput(await f.look(sha))).toEqual({
			state: "not_built",
			folder: "dist",
			run: "npm run build",
			newer: "",
		});
		await f.put({ "dist/index.html": page("built") });
		await utimes(join(f.root, "dist/index.html"), 1000, 1000);
		expect(decodePageCheckOutput(await f.look(sha))).toMatchObject({ state: "stale", folder: "dist" });
		for (const source of [".gitignore", ".qorpera/checks.json", "src/app.js"])
			await utimes(join(f.root, source), 900, 900);
		expect(decodePageCheckOutput(await f.look(sha))?.state).not.toBe("stale");
	});

	it("says when the folder the checks file names is not in the commit", async () => {
		const f = await repository();
		const sha = await f.commit({
			".gitignore": "dist\n",
			".qorpera/checks.json": JSON.stringify({ site: { folder: "dist" } }),
			"dist/index.html": page("only on this machine"),
		});
		expect(decodePageCheckOutput(await f.look(sha))).toEqual({ state: "not_committed", folder: "dist" });
	});

	it("leaves out what is not a static page: a server, a repository without one, an unknown commit", async () => {
		const f = await repository();
		const server = await f.commit({
			".qorpera/checks.json": JSON.stringify({ site: { kind: "server", folder: "dist" } }),
		});
		expect(await f.look(server)).toContain('"state":"server"');
		expect(decodePageCheckOutput(await f.look(server))).toBeNull();
		expect(await f.look(f.baseSha)).toContain('"state":"no_page"');
		expect(await f.look(headSha)).toContain('"state":"no_page"');
	});
});

describe("what the agent and the record are told", () => {
	it("returns the work with the faults of this change first and the older ones apart", () => {
		const answer = JSON.parse(
			pageCheckReturn(
				opened([fault("form", "The form sends nothing."), fault("link", "Old link.", true)]),
				headSha,
			)!,
		) as Record<string, string>;
		expect(answer).toMatchObject({ schema: CODING_FINISH_PAGE_SCHEMA, state: "look_again", headSha });
		expect(answer.summary).toMatch(
			/1\. The form sends nothing\. \(\/\)[\s\S]*before your change[\s\S]*1\. Old link\./,
		);
		expect(answer.summary).toContain("this same headSha");
		expect(pageCheckReturn(opened([]), headSha)).toBeNull();
		expect(pageCheckReturn(opened([fault("link", "Old link.", true)]), headSha)).toBeNull();
	});

	it("records a fault as a failed check, beside what the agent reported itself", () => {
		const reported = {
			status: "passed",
			summary: "Tests pass.",
			commands: [{ name: "test", status: "passed" }],
		} as const;
		expect(pageCheckSummary(opened([fault("form", "The form sends nothing.")]), reported, "none")).toEqual({
			status: "failed",
			summary: "Opened in a browser, and this does not work for a visitor: The form sends nothing.",
			commands: [
				{ name: "test", status: "passed" },
				{ name: PAGE_CHECK_NAME, status: "failed" },
			],
		});
		const fine = pageCheckSummary(opened([]), reported, "critic")!;
		expect(fine.status).toBe("passed");
		expect(fine.summary).toBe("Tests pass. Opened in a browser: 2 pages, 3 buttons pressed, 1 forms tried.");
		expect(pageCheckSummary(opened([]), { status: "failed" }, "none")?.status).toBe("failed");
	});

	it("never speaks for an agent that owes its own checks, and keeps small and older findings in sight", () => {
		expect(pageCheckSummary(opened([]), null, "checks_only")).toBeNull();
		expect(pageCheckSummary(opened([]), null, "none")?.status).toBe("passed");
		const kept = pageCheckSummary(opened([fault("button", "Nothing happens.")]), null, "none")!;
		expect(kept).toMatchObject({
			status: "passed",
			summary: expect.stringContaining("Handed in as it is: Nothing happens."),
		});
		const older = pageCheckSummary(opened([fault("form", "Old form.", true)]), null, "none")!;
		expect(older).toMatchObject({
			status: "passed",
			summary: expect.stringContaining("Broken before this change: Old form."),
		});
		const long = pageCheckSummary(
			opened(Array.from({ length: 16 }, () => fault("form", "x".repeat(400)))),
			null,
			"none",
		)!;
		expect(long.summary!.length).toBeLessThanOrEqual(500);
		expect(pageCheckSummary({ state: "not_built", folder: "dist", run: "x", newer: "" }, null, "none")).toBeNull();
		expect(pageCheckSummary({ state: "not_committed", folder: "dist" }, null, "checks_only")?.status).toBe("failed");
	});

	it("says that nobody opened the page when no browser started, and holds nothing back", async () => {
		const report = decodePageCheckOutput('QORPERA_PAGE_CHECK:{"state":"no_browser"}')!;
		expect(pageCheckReturn(report, headSha)).toBeNull();
		expect(pageCheckSummary(report, null, "none")).toEqual({
			status: "skipped",
			summary: "No browser started here, so Qorpera has not opened the page.",
			commands: [{ name: PAGE_CHECK_NAME, status: "skipped" }],
		});
		expect(pageCheckSummary(report, { status: "passed", summary: "Built." }, "critic")).toMatchObject({
			status: "passed",
			summary: "Built. No browser started here, so Qorpera has not opened the page.",
		});
		expect(pageCheckSummary(report, null, "checks_only")).toBeNull();
		const record = vi.fn(async () => undefined);
		expect(await createFinishPageGate({ look: async () => report, record })("1", "k", context)).toBeNull();
		expect(record).toHaveBeenCalledWith(report, context);
	});

	it("takes nothing from output that is not the check's own", () => {
		expect(decodePageCheckOutput("")).toBeNull();
		expect(decodePageCheckOutput("QORPERA_PAGE_CHECK:{")).toBeNull();
		expect(decodePageCheckOutput('QORPERA_PAGE_CHECK:{"state":"opened"}')).toBeNull();
		const read = decodePageCheckOutput(
			`noise\nQORPERA_PAGE_CHECK:${JSON.stringify({
				state: "opened",
				pages: ["/"],
				faults: [
					{ kind: "made-up", text: "x", pages: [] },
					{ kind: "link", text: "a\nb", pages: ["/"] },
				],
			})}\n`,
		) as OpenedPageReport;
		expect(read.faults).toEqual([{ kind: "link", text: "a b", pages: ["/"], more: 0 }]);
	});

	it("returns a commit once, looks again at a new one, and lets the work go after three", async () => {
		const look = vi.fn(async () => opened([fault("form", "The form sends nothing.")]));
		const record = vi.fn(async () => undefined);
		const gate = createFinishPageGate({ look, record });
		expect(await gate("1", "k", context)).toContain("look_again");
		expect(await gate("1", "k2", context)).toBeNull();
		expect(look).toHaveBeenCalledTimes(1);
		expect(record).toHaveBeenCalledTimes(1);
		expect(await gate("2", "k", context)).toContain("look_again");
		expect(await gate("3", "k", context)).toContain("look_again");
		expect(await gate("4", "k", context)).toBeNull();
		expect(look).toHaveBeenCalledTimes(4);
	});

	it("looks again at the same commit once the page is built", async () => {
		const look = vi
			.fn()
			.mockResolvedValueOnce({ state: "not_built", folder: "dist", run: "npm run build", newer: "" })
			.mockResolvedValueOnce(opened([]));
		const record = vi.fn(async () => undefined);
		const gate = createFinishPageGate({ look, record });
		expect(await gate("1", "k", context)).toContain("npm run build");
		expect(await gate("1", "k", context)).toBeNull();
		expect(new Set(look.mock.calls.map((call) => call[1])).size).toBe(2);
		expect(record).toHaveBeenCalledWith(opened([]), context);
	});

	it("asks for a build once for each commit, so an agent that cannot build is not held", async () => {
		const look = vi.fn(
			async () => ({ state: "not_built", folder: "dist", run: "npm run build", newer: "" }) as const,
		);
		const gate = createFinishPageGate({ look, record: vi.fn(async () => undefined) });
		expect(await gate("1", "k", context)).toContain("npm run build");
		expect(await gate("1", "k2", context)).toBeNull();
	});

	it("holds nothing back when the page could not be looked at", async () => {
		const record = vi.fn(async () => undefined);
		expect(await createFinishPageGate({ look: async () => null, record })("1", "k", context)).toBeNull();
		expect(record).not.toHaveBeenCalled();
	});
});

describe.skipIf(!chromium)("the page in a real browser", { timeout: 120_000 }, () => {
	const texts = async (files: Record<string, string>, subpath?: string) => {
		const f = await repository();
		const report = decodePageCheckOutput(await f.look(await f.commit(files), subpath)) as OpenedPageReport;
		expect(report.state).toBe("opened");
		return { ...report, texts: report.faults.map((item) => item.text) };
	};

	it("finds what a visitor would run into", async () => {
		const { texts: found } = await texts({
			".gitignore": "cup.png\n",
			"cup.png": "x",
			"vendor/kit.css": "h1{color:red}",
			"index.html": page(
				`<link rel="stylesheet" href="vendor/kit.css"><img src="cup.png"><a href="/">Home</a><a href="/shop">Shop</a><a href="#prices">Prices</a><a href="#">Facebook</a><a href="/about">About</a>
				<a href="https://example.com/terms">Terms</a><p>Lorem ipsum dolor</p><button>Order now</button><button onclick="nope()">Add</button><div style="width:900px;height:1500px" class="wide">wide</div><a href="#">Instagram</a>`,
			),
			"about.html": page("About us", ""),
		});
		expect(found).toEqual([
			expect.stringContaining("The file /vendor/kit.css is not on the website (404)"),
			expect.stringContaining("The file /cup.png is not on the website (404)"),
			'The link "Facebook" goes nowhere.',
			'Nothing happens when "Order now" is pressed.',
			'Pressing "Add" stops with an error: ReferenceError: nope is not defined',
			'The link "Instagram" goes nowhere.',
			'The link "Shop" goes to /shop, which is not on the website.',
			'The link "Terms" goes to a made-up address: https://example.com/terms.',
			'The link "Prices" goes to #prices, and nothing on that page has that name.',
			expect.stringMatching(/slides sideways by \d+ px; the widest part is <div class=wide>/),
			expect.stringContaining("shrunken desktop page"),
			expect.stringContaining("Filler text"),
		]);
	});

	it("tells a form that reaches somebody from one that only says so", async () => {
		const form = (id: string, extra = "") =>
			`<form id="${id}" ${extra}><input name="email" type="email" required><button>${id}</button><p class="note"></p></form>`;
		const send = (id: string, body: string) =>
			`document.getElementById("${id}").onsubmit=async(e)=>{e.preventDefault();const note=(t)=>{e.target.querySelector(".note").textContent=t};${body}};`;
		const post =
			'await fetch("https://api.cups.invalid/letter",{method:"POST",headers:{"content-type":"application/json"},body:"{}"})';
		const { texts: found, forms } = await texts({
			"index.html": page(
				`${form("honest")}${form("silent")}${form("blind")}${form("mute")}${form("posted", 'action="/send" method="post"')}${form("letter", 'action="mailto:hi@cups.dk"')}<script>
				${send("honest", `try{const r=${post};if(!(await r.json()).received)throw 0;note("Thank you")}catch{note("That was not sent")}`)}
				${send("silent", 'note("Thank you, we will write")')}
				${send("blind", `try{${post}}catch{}note("Thank you so much")`)}
				${send("mute", post)}</script>`,
			),
		});
		expect(forms).toBe(6);
		expect(found.filter((text) => text.includes('"honest"') || text.includes('"letter"'))).toEqual([]);
		expect(found.sort()).toEqual([
			'The form with the button "blind" says the same whether or not the message arrived: "Thank you so much".',
			'The form with the button "mute" says nothing to the visitor after sending.',
			'The form with the button "posted" sends to /send on this website, which only serves files and cannot take it.',
			'The form with the button "silent" sends nothing: it was filled in and sent, and no request left the page, though the visitor was told "Thank you, we will write".',
		]);
	});

	it("finds nothing on a page whose parts work in unusual ways", async () => {
		const { texts: found, pressed } = await texts({
			_redirects: "/old /about 301\n",
			"about.html": page(
				'<style>body{overflow-x:hidden}</style><section id="team">Team</section><div style="width:900px">drawn to the edge</div>',
			),
			"blog/index.html": page("Blog"),
			"index.html": page(
				`<link rel="stylesheet" href="/qorpera-identity.css"><style>.drop ul{display:none}.drop:focus-within ul{display:block}.scroll{overflow-x:auto}.scroll div{width:1400px}</style>
				<a href="#"><svg width="20" height="20"></svg></a><a href="/about#team">Team</a><a href="/old">Old</a><a href="/blog">Blog</a><a href="tel:+4512345678">Call</a>
				<div class="drop"><button>Menu</button><ul><li>One</li></ul></div><button popovertarget="pop">Info</button><div id="pop" popover>Hello</div>
				<button onclick="qty.value=+qty.value+1">More</button><button onclick="qty.value=Math.max(1,qty.value-1)">−</button><input id="qty" type="number" value="1">
				<button onclick="navigator.clipboard.writeText('x')">Copy</button><button onclick="localStorage.setItem('cart','1')">Keep</button><button onclick="alert('Hi')">Greet</button>
				<button onclick="location.href='mailto:hi@cups.dk'">Write</button><button onclick="open('https://pay.invalid')">Pay</button><button onclick="end.scrollIntoView()">Down</button>
				<button class="tab active">Day</button><button aria-pressed="true">Red</button><button disabled>Sold out</button>
				<input type="radio" name="size"><button onclick="document.querySelector('[name=size]:checked')&&(answer.textContent='Right')">Answer</button><p id="answer"></p>
				<div class="scroll"><div>table</div></div><form role="search" action="/blog"><input name="q"><button>Find</button></form><div style="height:1500px"></div><a id="end" href="#">Back to top</a>`,
			),
		});
		expect(found).toEqual([]);
		expect(pressed).toBe(10);
	});

	it("lets nothing leave the machine that a visitor would send", async () => {
		const reached: string[] = [];
		const elsewhere = createServer((request, response) => {
			reached.push(`${request.method} ${request.url}`);
			response.end();
		});
		await new Promise<void>((done) => elsewhere.listen(0, "127.0.0.1", done));
		const address = `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}`;
		try {
			const { forms, pressed } = await texts({
				"index.html": page(
					`<form action="${address}/plain" method="post" target="_blank"><input type="email" name="email"><button>Post</button></form>
					<form action="${address}/get"><input type="email" name="email"><button>Get</button></form>
					<form id="script"><input type="email" name="email"><button>Script</button></form>
					<p><input id="field" type="email"><button onclick="field.value&&fetch('${address}/join?email='+encodeURIComponent(field.value))">Join</button></p>
					<button onclick="open('${address}/window')">Window</button><button onclick="fetch('${address}/buy',{method:'POST',body:'1'})">Buy</button>
					<button onclick="navigator.sendBeacon('${address}/beacon','1')">Beacon</button><button onclick="location.href='${address}/page'">Page</button>
					<script>script.onsubmit=(e)=>{e.preventDefault();fetch("${address}/script",{method:"PUT",headers:{"x-key":"1"},body:"{}"})}</script>`,
				),
			});
			expect({ forms, pressed, reached }).toEqual({ forms: 3, pressed: 5, reached: [] });
		} finally {
			elsewhere.close();
		}
	});

	it("answers a form that sends by GET itself, and judges what the page then says", async () => {
		const reached: string[] = [];
		const elsewhere = createServer((request, response) => {
			reached.push(String(request.url));
			response.end("{}");
		});
		await new Promise<void>((done) => elsewhere.listen(0, "127.0.0.1", done));
		const address = `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}`;
		const form = (id: string) =>
			`<form id="${id}"><input name="email" type="email" required><button>${id}</button><p class="note"></p></form>`;
		const on = (id: string, body: string) =>
			`document.getElementById("${id}").onsubmit=async(e)=>{e.preventDefault();const note=(t)=>{e.target.querySelector(".note").textContent=t};const url="${address}/${id}?email="+encodeURIComponent(e.target.email.value);${body}};`;
		try {
			const { texts: found, forms } = await texts({
				"index.html": page(
					`${form("asks")}${form("script")}${form("pixel")}<button onclick="fetch('${address}/basket',{method:'POST'}).then((r)=>r.json()).then((r)=>r.items.length)">Basket</button><script>
					${on("asks", 'const r=await fetch(url);note(r.ok&&(await r.json()).result!=="error"?"Thank you":"Not sent")')}
					${on("script", 'window.said=(r)=>note(r.result==="success"?"Welcome":"Not sent");const s=document.createElement("script");s.src=url+"&c=said";document.body.append(s)')}
					${on("pixel", 'new Image().src=url;note("Thanks a lot")')}</script>`,
				),
			});
			expect({ found, forms, reached }).toEqual({
				found: [
					'The form with the button "pixel" says the same whether or not the message arrived: "Thanks a lot".',
				],
				forms: 3,
				reached: [],
			});
		} finally {
			elsewhere.close();
		}
	});

	it("opens the part of a repository that is the website, its single-page fallback and its built folder", async () => {
		const spa = await texts({
			".qorpera/checks.json": JSON.stringify({ site: { folder: "web", spaFallback: "index.html" } }),
			"web/index.html": page('<a href="/room/1">Room</a>'),
		});
		expect(spa.texts).toEqual([]);
		const part = await texts(
			{ "index.html": page('<a href="/gone">Gone</a>'), "sites/shop/index.html": page("Shop") },
			"sites/shop",
		);
		expect(part).toMatchObject({ pages: ["/"], texts: [] });
		const built = await texts({
			".gitignore": "dist\n",
			".qorpera/checks.json": JSON.stringify({ preview: { run: "npm run build", folder: "dist" } }),
			"dist/index.html": page('<a href="/gone">Gone</a>'),
		});
		expect(built).toMatchObject({
			committed: false,
			texts: ['The link "Gone" goes to /gone, which is not on the website.'],
		});
	});

	it("names one cause and not what follows from it, and an empty page as empty", async () => {
		const broken = await texts({ "index.html": page("<button>Buy</button><script>missing.start()</script>") });
		expect(broken.texts).toEqual([
			"A script on the page stops with an error: ReferenceError: missing is not defined",
		]);
		const empty = await texts({
			"index.html": '<!doctype html><meta name="viewport" content="width=device-width"><div id="root"></div>',
		});
		expect(empty.texts).toEqual(["The page is empty: a visitor sees nothing."]);
		const picture = await texts({
			"index.html":
				'<!doctype html><meta name="viewport" content="width=device-width"><style>body{background:linear-gradient(red,blue);height:90vh}</style>',
		});
		expect(picture.texts).toEqual([]);
	});

	it("tells a page that never answers, looks at the others, and ends in time", async () => {
		const started = Date.now();
		const { texts: found, pages } = await texts({
			"index.html": page('<a href="/stuck">Stuck</a><a href="/about">About</a>'),
			"stuck.html": page("<script>for(;;);</script>"),
			"about.html": page('<a href="/gone">Gone</a>'),
		});
		expect(pages).toEqual(["/", "/stuck", "/about"]);
		expect(found).toEqual([
			expect.stringContaining("The page stops answering"),
			'The link "Gone" goes to /gone, which is not on the website.',
		]);
		expect(Date.now() - started).toBeLessThan(55_000);
	});

	it("does not blame a page for a script elsewhere that never comes, or for the answers given here", async () => {
		const silent = createServer((request, response) => {
			if (!request.url?.startsWith("/never")) response.end("{}");
		});
		await new Promise<void>((done) => silent.listen(0, "127.0.0.1", done));
		const address = `http://127.0.0.1:${(silent.address() as AddressInfo).port}`;
		try {
			const waiting = await texts({
				"index.html": page(`<button>Open</button><script async src="${address}/never.js"></script>`),
			});
			expect(waiting.texts).toEqual([]);
			const asks = await texts({
				"index.html": page(
					`<script>fetch("${address}/graphql",{method:"POST",body:"{}"}).then((r)=>r.json()).then((r)=>r.data.items.length)</script>`,
				),
			});
			expect(asks.texts).toEqual([]);
		} finally {
			silent.closeAllConnections();
			silent.close();
		}
	});

	it("knows a tool, a slow answer and a next step from a form that lies", async () => {
		const post = 'await fetch("https://api.cups.invalid/x",{method:"POST",body:"{}"})';
		const pause = "await new Promise((done)=>setTimeout(done,1200))";
		const only = (field: string, body: string) =>
			page(
				`<form id="f">${field}<button>Go</button></form><p id="note"></p><script>f.onsubmit=async(e)=>{e.preventDefault();${body}}</script>`,
			);
		const area = '<textarea name="words" required></textarea>';
		const email = '<input name="email" type="email" required>';
		for (const honest of [
			only(area, 'note.textContent=f.words.value.split(" ").length+" words"'),
			only(email, `const r=${post};${pause};note.textContent=r.ok?"Thank you":"Not sent"`),
			only(email, `note.textContent="Wait";const r=${post};${pause};note.textContent=r.ok?"Thank you":"Not sent"`),
			only(email, 'f.hidden=true;note.innerHTML="When? <input type=date>"'),
			only(`${email}<div class="cf-turnstile"></div>`, 'note.textContent="Tick the box first"'),
		])
			expect((await texts({ "index.html": honest })).texts).toEqual([]);
		expect((await texts({ "index.html": only(area, 'note.textContent="Tak for din besked"') })).texts).toEqual([
			expect.stringContaining("sends nothing"),
		]);
	});

	it("sees what a button does also when nothing on the page changes", async () => {
		const { texts: found, pressed } = await texts({
			"index.html": page(
				`<button onclick="scrollTo(0,0)">Top</button><button onclick="history.back()">Back</button><button onclick="document.documentElement.requestFullscreen()">Large</button>
				<button onclick="document.cookie='a=1'">Remember</button><button onclick="localStorage.removeItem('a')">Forget</button><button onclick="this.animate([{opacity:0},{opacity:1}],200)">Shake</button>
				<button onclick="file.click()">Upload</button><input id="file" type="file" hidden><a href="#menu">Menu</a><a href="#100%">Deal</a><script>addEventListener("hashchange",()=>{document.title=location.hash})</script>`,
			),
		});
		expect(found).toEqual([]);
		expect(pressed).toBe(7);
	});
});
