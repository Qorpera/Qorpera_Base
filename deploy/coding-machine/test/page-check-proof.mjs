import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { it } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const { PAGE_CHECK_SCRIPT, PAGE_CHECK_OUTPUT_PREFIX } = await import(pathToFileURL(resolve(process.env.QORPERA_PAGE_CHECK_SCRIPT)).href);
const run = promisify(execFile);
const VIEWPORT = '<meta name="viewport" content="width=device-width">';
const page = (body, head = "") =>
	`<!doctype html><html><head><meta charset="utf-8"><title>Cups</title>${head}</head><body><h1>Cups</h1>${body}</body></html>`;

async function faults(files, subpath = "") {
	const root = mkdtempSync(join(tmpdir(), "page-check-"));
	try {
		for (const [path, text] of Object.entries(files)) {
			mkdirSync(dirname(join(root, path)), { recursive: true });
			writeFileSync(join(root, path), text);
		}
		const git = (...args) => {
			const done = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: root, encoding: "utf8" });
			assert.equal(done.status, 0, done.stderr);
			return done.stdout.trim();
		};
		git("init", "-q", "-b", "main");
		git("add", "-A");
		git("commit", "-q", "-m", "work");
		const { stdout } = await run(process.execPath, ["-e", PAGE_CHECK_SCRIPT, "--", git("rev-parse", "HEAD"), subpath, "website", "40000"], { cwd: root });
		const report = JSON.parse(stdout.slice(PAGE_CHECK_OUTPUT_PREFIX.length));
		assert.equal(report.state, "opened", stdout);
		return report.faults.map((fault) => `${fault.text} (${fault.pages.join(", ")})`);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

async function elsewhere(use, answers = true) {
	const reached = [];
	const server = createServer((request, response) => {
		reached.push(`${request.method} ${request.url}`);
		if (answers) response.writeHead(200, { "access-control-allow-origin": "*" }).end("{}");
	});
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	try {
		await use(server.address().port, reached);
	} finally {
		server.closeAllConnections();
		server.close();
	}
}

it("names files and links that are not there, and scripts that stop, on every page that has them", async () => {
	const [file, script, link, app, ...more] = await faults({
		"index.html": page(
			'<img src="cup.png"><a href="/shop">Shop</a><a href="/about">About</a><a href="#x">X</a><a href="https://example.com">Out</a><button>Dead</button><script>missing.start()</script>',
		),
		"about.html": page('<a href="/shop">Shop</a><script src="/app.js"></script>'),
		"app.js": "document.nothing.here()",
	});
	assert.match(file, /^The page asks this website for \/cup\.png, and that file is not there\..* \(\/\)$/);
	assert.equal(script, "A script of the website stops with an error: ReferenceError: missing is not defined (/)");
	assert.equal(link, 'The link "Shop" goes to /shop, which is not on the website. (/, /about)');
	assert.match(app, /^A script of the website stops with an error: TypeError: .* \(\/about\)$/);
	assert.deepEqual(more, []);
});

it("names a page that stays empty, and not one that is a picture or fills itself", async () => {
	assert.deepEqual(await faults({ "index.html": '<!doctype html><div id="root"></div>' }), [
		"The page stays empty: a visitor sees nothing. (/)",
	]);
	assert.deepEqual(
		await faults({ "index.html": "<!doctype html><style>body{background:linear-gradient(red,blue);height:90vh}</style>" }),
		[],
	);
	assert.deepEqual(
		await faults({
			"index.html": '<!doctype html><div id="root"></div><script>setTimeout(()=>{root.textContent="Welcome to the shop"},900)</script>',
		}),
		[],
	);
});

it("sees what stops only on a phone", async () => {
	assert.deepEqual(await faults({ "index.html": page("<script>if(innerWidth<500)menu.open()</script>", VIEWPORT) }), [
		"A script of the website stops with an error: ReferenceError: menu is not defined (/)",
	]);
});

it("opens the folder that is the website, and follows its redirects as the web router does", async () => {
	assert.deepEqual(
		await faults({
			".qorpera/checks.json": JSON.stringify({ site: { folder: "web", spaFallback: "/index.html" } }),
			"web/index.html": page('<a href="/room/1">Room</a>'),
		}),
		[],
	);
	assert.deepEqual(await faults({ "index.html": page('<a href="/gone">G</a>'), "sites/shop/index.html": page("Shop") }, "sites/shop"), []);
	assert.deepEqual(
		await faults({
			"index.html": page(
				'<img src="/pictures/cup.svg"><a href="/old/page">Page</a><a href="/two">Two</a><a href="/docs/a">Docs</a><a href="/odd">Odd</a><a href="/out/x">Out</a><a href="/old">Bare</a><a href="/exact/more">More</a>',
			),
			"new/page.html": page("New"),
			"kept/a": "",
			"kept/a.html": page("A"),
			"images/cup.svg": '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>',
			_redirects: [
				"# comment",
				"/old/* /new/:splat 301",
				"/two /old/page",
				"/docs/* /kept/:splat.html 200",
				"/odd /new/page 418",
				"/pictures/* /images/:splat 302",
				"/out/* https://example.com/:splat",
				"/exact /new/page",
				"/evil/* //example.com/:splat",
			].join("\n"),
		}),
		[
			'The link "Bare" goes to /old, which is not on the website. (/)',
			'The link "More" goes to /exact/more, which is not on the website. (/)',
		],
	);
});

it("judges a built folder that holds what was handed in", async () => {
	assert.deepEqual(
		await faults({
			".gitignore": "dist\n",
			".qorpera/checks.json": JSON.stringify({ preview: { run: "npm run build", folder: "dist" } }),
			"dist/index.html": page('<a href="/blog">Blog</a><a href="/gone">Gone</a>'),
			"dist/blog/index.html": page("Blog"),
		}),
		['The link "Gone" goes to /gone, which is not on the website. (/)'],
	);
});

it("loads the page and what it embeds, and lets nothing else leave the machine, also from a frame of another site", async () => {
	await elsewhere(async (port, reached) => {
		const near = `127.0.0.1:${port}`;
		const found = await faults({
			"sw.js": `self.addEventListener("install",()=>fetch("http://${near}/worker"))`,
			"index.html": page(
				`<img src="http://${near}/picture"><iframe src="http://localhost:${port}/frame"></iframe><form id="f" action="http://${near}/form" method="post"><input name="email" value="a@b.dk"></form><script>
				fetch("http://${near}/read").catch(()=>{});fetch("http://${near}/write",{method:"POST",body:"1"}).then((r)=>r.json()).then((r)=>r.data.items);
				navigator.sendBeacon("http://${near}/beacon","1");new WebSocket("ws://${near}/socket").onopen=()=>{};
				new Worker(URL.createObjectURL(new Blob(['fetch("http://${near}/thread",{method:"POST"})'])));
				navigator.serviceWorker.register("/sw.js");new EventSource("http://${near}/events");window.open("http://${near}/window");
				const late=document.createElement("iframe");late.srcdoc='<script>fetch("http://localhost:${port}/inner",{method:"POST"})<\\/script>';document.body.append(late);
				setTimeout(()=>f.submit(),200)</script>`,
			),
		});
		assert.deepEqual({ found, reached: [...new Set(reached)] }, { found: [], reached: ["GET /picture"] });
	});
});

it("blames no page for a script elsewhere that never comes, and no script that is not the site's own", async () => {
	await elsewhere(async (port) => {
		const kit = `<script async src="http://127.0.0.1:${port}/kit.js"></script><script>kit()</script>`;
		assert.deepEqual(await faults({ "index.html": page(kit) }), []);
	}, false);
});

it("ends in time when a script never does, and tells what it saw before", async () => {
	const started = Date.now();
	assert.deepEqual(
		await faults({ "index.html": page('<a href="/stuck">S</a><a href="/gone">Gone</a>'), "stuck.html": "<script>for(;;);</script>" }),
		['The link "Gone" goes to /gone, which is not on the website. (/)'],
	);
	assert.ok(Date.now() - started < 50_000);
});
