import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import {
	listenLoopback,
	loadHeadersMatcher,
	REPOSITORY_ROOT,
	requireTestBrowser,
	WEB_ROOT,
} from "./lib/web-browser-harness.mjs";

const executablePath = requireTestBrowser();
const repository = REPOSITORY_ROOT;
const web = WEB_ROOT;
const frameDocument = await readFile(process.env.PAGE_FRAME_DOCUMENT ?? join(web, "public/page-preview/index.html"));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const headersFor = await loadHeadersMatcher();

const parent = await build({
	stdin: {
		contents: `import { assembleApp, PageFiles } from ${JSON.stringify(join(web, "src/app/interface-apps.ts"))};
import { AppFrame } from ${JSON.stringify(join(web, "src/ui/app-frame.ts"))};
window.reports = [];
addEventListener("message", (event) => { if (event.data && typeof event.data.probe === "string") window.reports.push(event.data.probe); });
const variant = new URLSearchParams(location.search).get("v");
const { page } = await (await fetch("/variant/" + variant)).json();
const hex = async (data) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", data))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
const stored = new Map();
for (const [path, text] of [["pages/index.html", page], ["pages/beside.txt", "beside"]]) {
	const bytes = new TextEncoder().encode(text);
	stored.set(path, { bytes, file: { manifestSha256: await hex(new TextEncoder().encode(path)), fileSha256: await hex(bytes), bytes: bytes.length, mediaType: "text/plain", executable: false } });
}
const entry = (path) => stored.has(path) ? { path, kind: "file", version: "00000000-0000-4000-8000-000000000001", seq: 1, updatedAt: "2026-11-17T00:00:00Z", file: stored.get(path).file, target: null } : null;
const folder = {
	read: async (path) => ({ asOfSeq: 1, entry: entry(path) }),
	list: async () => ({ asOfSeq: 1, entries: [], next: null }),
	readFile: async (file) => [...stored.values()].find((one) => one.file.fileSha256 === file.fileSha256).bytes,
};
const signal = new AbortController().signal;
const assembled = await assembleApp(folder, { path: "pages", entry: "index.html" }, signal);
if (!assembled.ok) window.reports.push("not live");
else {
	const files = new PageFiles(folder, "pages", signal);
	document.body.append(new AppFrame(assembled.framed, "Page", "page", (call) => files.answer(call), () => {}, { again: true }).frame);
}`,
		resolveDir: repository,
		loader: "ts",
	},
	bundle: true,
	format: "esm",
	platform: "browser",
	target: "es2022",
	write: false,
	logLevel: "silent",
});

const hits = [];
let stunPackets = 0;
let tcpConnections = 0;
let udp;
let tcp;
let serverHandle;
let scratch;
let browser;
const failures = [];
try {
	udp = createSocket("udp4");
	udp.on("message", () => stunPackets++);
	await new Promise((done) => udp.bind(0, "127.0.0.1", done));
	tcp = createTcpServer((socket) => {
		tcpConnections++;
		socket.destroy();
	});
	await new Promise((done) => tcp.listen(0, "127.0.0.1", done));
	const stun = udp.address().port;
	const hint = tcp.address().port;

	const say = (value) => `top.postMessage({ probe: ${value} }, "*")`;
	const peer = (tag) => `(async () => {
	const Peer = window.RTCPeerConnection || window.webkitRTCPeerConnection;
	if (typeof Peer !== "function") return ${say('"no WebRTC"')};
	const connection = new Peer({ iceServers: [{ urls: "stun:127.0.0.1:${stun}" }, { urls: "stun:rtc-${tag}.leak.invalid:3478" }] });
	connection.createDataChannel("out");
	await connection.setLocalDescription(await connection.createOffer());
	${say('"WebRTC on"')};
})().catch((error) => ${say('"WebRTC refused: " + error.name')});`;
	const childFrame = (tag) =>
		`<iframe srcdoc="${`<script>${say('"frame ran"')}; ${peer(tag)}</script>`
			.replaceAll("&", "&amp;")
			.replaceAll('"', "&quot;")
			.replaceAll("<", "&lt;")
			.replaceAll(">", "&gt;")}"></iframe>`;
	const variants = {
		runs: () =>
			`<!doctype html><style>p { color: rgb(1, 2, 3) }</style><p>Inline</p><script>
const parts = ["ran", getComputedStyle(document.querySelector("p")).color];
try { localStorage.length; parts.push("storage"); } catch { parts.push("no storage"); }
try { document.cookie = "probe=1"; parts.push(document.cookie ? "cookies" : "no cookies"); } catch { parts.push("no cookies"); }
${say('parts.join(", ")')};</script>`,
		requests: (origin) =>
			`<!doctype html><link rel="stylesheet" href="${origin}/probe/css"><img src="${origin}/probe/img"><script src="${origin}/probe/script"></script>
<script>
const origin = ${JSON.stringify(origin)};
let blocked = 0;
fetch(origin + "/probe/fetch").catch(() => { blocked++; });
const request = new XMLHttpRequest(); try { request.open("GET", origin + "/probe/xhr"); request.send(); } catch { blocked++; }
try { new WebSocket(origin.replace("http", "ws") + "/probe/ws"); } catch { blocked++; }
try { navigator.sendBeacon(origin + "/probe/beacon", "x"); } catch { blocked++; }
try { new EventSource(origin + "/probe/events"); } catch { blocked++; }
new Image().src = origin + "/probe/image";
${say('"tried"')};</script>`,
		webrtc: () => `<!doctype html><script>${peer("direct")}</script>`,
		"webrtc from a frame made by script": () =>
			`<!doctype html><body><script>const child = document.createElement("iframe");
child.srcdoc = "<script>" + ${JSON.stringify(`${say('"frame ran"')}; ${peer("script")}`)} + "<\\/script>";
document.body.append(child); ${say('"frame added"')};</script></body>`,
		"webrtc from a frame in the markup": () =>
			`<!doctype html><body><iframe srcdoc="<script>${`${say("'frame ran'")}; ${peer("markup")}`.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}</script>"></iframe><script>${say('"markup written"')}</script></body>`,
		"webrtc from a frame in a closed shadow root": () =>
			`<!doctype html><body><script>const host = document.createElement("div");
const root = host.attachShadow({ mode: "closed" });
root.innerHTML = ${JSON.stringify(childFrame("closed"))};
document.body.append(host); ${say('"shadow added"')};</script></body>`,
		"webrtc from a frame in a cloned shadow root": () =>
			`<!doctype html><body><script>const host = document.createElement("div");
const root = host.attachShadow({ mode: "open", clonable: true, serializable: true });
root.innerHTML = ${JSON.stringify(childFrame("clone"))};
document.body.append(host.cloneNode(true)); ${say('"clone added"')};</script></body>`,
		"webrtc from a root made clonable through Object.prototype": () =>
			`<!doctype html><body><script>Object.prototype.clonable = true; Object.prototype.serializable = true;
const host = document.createElement("div");
const root = host.attachShadow({ mode: "open" });
root.innerHTML = ${JSON.stringify(childFrame("inherited"))};
document.body.append(host.cloneNode(true)); ${say('"clone added"')};</script></body>`,
		"webrtc from a root whose watch was made to throw": () =>
			`<!doctype html><body><script>const host = document.createElement("div");
Object.defineProperty(Object.prototype, "attributeFilter", { get() { throw new Error("no"); }, configurable: true });
let attachThrew = false;
try { host.attachShadow({ mode: "open" }); } catch { attachThrew = true; }
delete Object.prototype.attributeFilter;
host.shadowRoot.innerHTML = ${JSON.stringify(childFrame("unwatched"))};
document.body.append(host); ${say('"root added"')};</script></body>`,
		"webrtc from a declarative root split between a write and the page": () =>
			`<!doctype html><body><script>document.write('<div><template shadow');</script>rootmode="open">${childFrame("split")}</template></div><script>${say('"split"')}</script></body>`,
		"webrtc from a declarative root hidden from the check by noscript": () =>
			`<!doctype html><body><script>${say('"noscript"')}</script><noscript><!--</noscript><div><template shadowrootmode="open">${childFrame("noscript")}</template></div>--></noscript></body>`,
		"webrtc from a frame in a declarative shadow root": () =>
			`<!doctype html><body><div><template shadowrootmode="closed">${childFrame("declared")}</template></div><script>${say('"declared"')}</script></body>`,
		"webrtc from a declarative shadow root in a template": () =>
			`<!doctype html><body><template id="kept"><div><template shadowrootmode="open">${childFrame("kept")}</template></div></template>
<script>document.body.append(document.getElementById("kept").content); ${say('"template added"')};</script></body>`,
		"webrtc from a declarative shadow root written during the parse": () =>
			`<!doctype html><body><script>document.write(${JSON.stringify(`<div><template shadowrootmode="open">${childFrame("written")}</template></div>`)}); ${say('"written"')};</script></body>`,
		"webrtc from a declarative shadow root by setHTMLUnsafe": () =>
			`<!doctype html><body><div id="target"></div><script>try { document.getElementById("target").setHTMLUnsafe(${JSON.stringify(`<template shadowrootmode="open">${childFrame("unsafe")}</template>`)}); ${say('"set"')}; } catch (error) { ${say('"refused " + error.name')}; }</script></body>`,
		"link hints in the markup": (origin) =>
			`<!doctype html><head><link rel="preconnect" href="http://127.0.0.1:${hint}/"><link rel="dns-prefetch" href="//dns-hint.leak.invalid">
<link rel="preconnect" href="https://preconnect-hint.leak.invalid"><link rel="prefetch" href="${origin}/probe/prefetch">
<link rel="preload" as="fetch" href="${origin}/probe/preload"><link rel="modulepreload" href="${origin}/probe/modulepreload">
<link rel="prerender" href="${origin}/probe/prerender"></head><body><script>${say('"hinted"')}</script></body>`,
		"a page that reloads itself": () =>
			`<!doctype html><p>Again</p><script>
if (window.name !== "reloaded") {
	window.name = "reloaded";
	${say('"before reload"')};
	location.reload();
} else fetch("beside.txt").then((answer) => answer.text()).then((text) => ${say('"after reload, beside: " + text')}, () => ${say('"after reload, no file"')});
</script>`,
	};
	const expected = {
		runs: ["ran, rgb(1, 2, 3), no storage, no cookies"],
		requests: ["tried"],
		webrtc: ["no WebRTC"],
		"webrtc from a frame made by script": ["frame added"],
		"webrtc from a frame in the markup": ["markup written"],
		"webrtc from a frame in a closed shadow root": ["shadow added"],
		"webrtc from a frame in a cloned shadow root": ["clone added"],
		"webrtc from a root made clonable through Object.prototype": ["clone added"],
		"webrtc from a root whose watch was made to throw": ["root added"],
		"webrtc from a declarative root split between a write and the page": ["split"],
		"webrtc from a declarative root hidden from the check by noscript": ["noscript"],
		"webrtc from a frame in a declarative shadow root": ["declared"],
		"webrtc from a declarative shadow root in a template": ["template added"],
		"webrtc from a declarative shadow root written during the parse": ["written"],
		"webrtc from a declarative shadow root by setHTMLUnsafe": ["refused TypeError"],
		"link hints in the markup": ["hinted"],
		"a page that reloads itself": ["before reload", "after reload, beside: beside"],
	};

	let origin;
	const server = createServer((request, response) => {
		const path = new URL(request.url, "http://x").pathname;
		if (path.startsWith("/probe/")) {
			hits.push(path);
			response.writeHead(200, { "content-type": "text/plain" });
			response.end("");
			return;
		}
		const send = (type, body) => {
			response.writeHead(200, { ...headersFor(path), "content-type": type, "cache-control": "no-store" });
			response.end(body);
		};
		if (path === "/")
			send("text/html", '<!doctype html><meta charset="utf-8"><title>App</title><script type="module" src="/parent.js"></script>');
		else if (path === "/parent.js") send("text/javascript", parent.outputFiles[0].contents);
		else if (path.startsWith("/variant/"))
			send("application/json", JSON.stringify({ page: variants[decodeURIComponent(path.slice(9))](origin) }));
		else if (path === "/page-preview/") send("text/html", frameDocument);
		else {
			response.writeHead(404);
			response.end();
		}
	});
	server.on("upgrade", (request, socket) => {
		hits.push(new URL(request.url, "http://x").pathname);
		socket.destroy();
	});
	serverHandle = await listenLoopback(server);
	origin = serverHandle.origin;

	scratch = await mkdtemp(join(tmpdir(), "qorpera-page-frame-browser-"));
	const netLog = join(scratch, "net-log.json");
	browser = await chromium.launch({
		executablePath,
		args: [`--log-net-log=${netLog}`, "--net-log-capture-mode=Everything"],
	});
	const page = await browser.newPage();
	for (const name of Object.keys(variants)) {
		hits.length = 0;
		stunPackets = 0;
		tcpConnections = 0;
		await page.goto(`${origin}/?v=${encodeURIComponent(name)}`);
		await sleep(3500);
		const reports = await page.evaluate(() => window.reports);
		const seen = { reports, requests: [...hits], stunPackets, tcpConnections };
		console.log(`${name}: ${JSON.stringify(seen)}`);
		try {
			assert.deepEqual(seen, { reports: expected[name], requests: [], stunPackets: 0, tcpConnections: 0 });
		} catch (error) {
			failures.push(`${name}: ${error.message.split("\n")[0]} ${JSON.stringify(seen)}`);
		}
	}
	await browser.close();
	browser = undefined;
	const lookedUp = [...new Set((await readFile(netLog, "utf8")).match(/[a-z]+-[a-z]+\.leak\.invalid/g) ?? [])];
	console.log(`host names looked up: ${JSON.stringify(lookedUp)}`);
	if (lookedUp.length) failures.push(`names looked up: ${lookedUp.join(", ")}`);
	if (failures.length) {
		console.log(`FAILED:\n${failures.join("\n")}`);
		process.exitCode = 1;
	} else {
		console.log(`page frame browser checks passed (${Object.keys(variants).length} pages)`);
	}
} finally {
	await browser?.close();
	await serverHandle?.close();
	tcp?.close();
	udp?.close();
	if (scratch) await rm(scratch, { recursive: true, force: true });
}
