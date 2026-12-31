export const PAGE_CHECK_OUTPUT_PREFIX = "QORPERA_PAGE_CHECK:";

export const PAGE_CHECK_SCRIPT = String.raw`
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const [headSha, subpath, repoName, budgetRaw] = process.argv.slice(1);
const budget = Number(budgetRaw) || 40000;
const startedAt = Date.now();
const left = () => budget - (Date.now() - startedAt);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const emit = (value) => process.stdout.write("QORPERA_PAGE_CHECK:" + JSON.stringify(value) + "\n");
const git = (args) => spawnSync("git", args, { maxBuffer: 256 * 1024 * 1024 });
const gitText = (args) => {
	const { status, stdout } = git(args);
	return status === 0 ? stdout.toString("utf8") : null;
};
const TYPES = {
	html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", css: "text/css; charset=utf-8",
	js: "application/javascript; charset=utf-8", mjs: "application/javascript; charset=utf-8", cjs: "application/javascript; charset=utf-8",
	json: "application/json", map: "application/json", webmanifest: "application/manifest+json", txt: "text/plain; charset=utf-8",
	csv: "text/csv; charset=utf-8", vtt: "text/vtt; charset=utf-8", md: "text/markdown; charset=utf-8", xml: "application/xml",
	rss: "application/rss+xml", atom: "application/atom+xml", svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
	gif: "image/gif", webp: "image/webp", avif: "image/avif", ico: "image/x-icon", woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf",
	otf: "font/otf", mp4: "video/mp4", webm: "video/webm", mp3: "audio/mpeg", m4a: "audio/mp4", ogg: "audio/ogg", wav: "audio/wav",
	pdf: "application/pdf", wasm: "application/wasm", glb: "model/gltf-binary", gltf: "model/gltf+json",
};
const typeOf = (name) => TYPES[path.posix.extname(name).slice(1).toLowerCase()];
const servable = (name) => !/(^|\/)\./.test(name) && (name === "_redirects" || Boolean(typeOf(name)));
const LEFT_OUT = /(^|\/)(node_modules|vendor|target|coverage|__pycache__)\//;
const inFolder = (base, name) => [base, name].filter((part) => part && part !== ".").join("/");
const decoded = (text) => {
	try {
		return decodeURIComponent(text);
	} catch {
		return text;
	}
};
const clean = (text, most) => {
	const line = String(text == null ? "" : text).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
	return line.length > most ? line.slice(0, most - 1) + "…" : line;
};

function readChecks(folder) {
	try {
		const value = JSON.parse(gitText(["show", headSha + ":" + inFolder(folder, ".qorpera/checks.json")]));
		return value && typeof value === "object" ? value : null;
	} catch {
		return null;
	}
}
function committedFiles(folder) {
	const listed = gitText(["ls-tree", "-r", "-z", "--full-tree", folder ? headSha + ":" + folder : headSha]);
	const files = new Map();
	for (const row of (listed || "").split("\0")) {
		const found = /^100(?:644|755) blob ([0-9a-f]{40})\t([\s\S]+)$/.exec(row);
		if (found && servable(found[2]) && !LEFT_OUT.test(found[2])) files.set(found[2], { blob: found[1] });
	}
	return files;
}
const builtFiles = (folder) => new Map(
	(fs.existsSync(folder) ? fs.readdirSync(folder, { recursive: true, withFileTypes: true }) : []).flatMap((entry) => {
		const disk = path.join(entry.parentPath, entry.name);
		const name = path.relative(folder, disk);
		return entry.isFile() && servable(name) ? [[name, { disk }]] : [];
	}),
);
function notJudged(files, folder) {
	const sources = ["--", subpath || ".", ":(exclude)" + folder];
	const never = (gitText(["ls-files", "--others", "--exclude-standard", "-z", ...sources]) || "").split("\0").filter(Boolean);
	if (never.length) return { state: "uncommitted", files: never.slice(0, 5).map((name) => clean(name, 120)), more: Math.max(0, never.length - 5) };
	if (!files.has("index.html") || gitText(["diff", "--quiet", headSha, ...sources]) === null) return { state: "stale" };
	const newest = (paths) => paths.reduce((latest, name) => Math.max(latest, fs.lstatSync(name).mtimeMs), 0);
	const committed = gitText(["ls-files", "-z", ...sources]).split("\0").filter((name) => name && !name.endsWith(".md"));
	return newest(committed) > newest([...files.values()].map((file) => file.disk)) + 1000 ? { state: "stale" } : null;
}
function findSite(top) {
	const scope = subpath && readChecks(subpath) ? subpath : "";
	const checks = readChecks(scope) || {};
	const site = checks.site || {};
	const preview = checks.preview || {};
	if (site.kind === "server" || site.kind === "hybrid") return null;
	const configured = typeof site.folder === "string" ? site.folder.trim() : null;
	const fallback = typeof site.spaFallback === "string" ? site.spaFallback.replace(/^\/+/, "") : null;
	if (typeof preview.run === "string" && preview.run.trim() !== "true") {
		const named = typeof preview.folder === "string" ? preview.folder : configured;
		if (!named) return null;
		const folder = inFolder(scope, named);
		const files = builtFiles(path.join(top, folder));
		return { files, fallback, instead: notJudged(files, folder) };
	}
	const base = scope || subpath || "";
	if (configured) return { files: committedFiles(inFolder(base, configured)), fallback };
	if (gitText(["cat-file", "-e", headSha + ":" + inFolder(base, "vercel.json")]) !== null) return null;
	const all = committedFiles(base);
	const apps = [...new Set([...all.keys()].flatMap((name) => (name.startsWith("apps/") ? [name.split("/")[1]] : [])))];
	const own = apps.filter((name) => name.toLowerCase().startsWith(repoName.toLowerCase()));
	const pool = own.length ? own : apps.length === 1 ? apps : [];
	const folders = ["", "dist/", "build/", "out/", "public/"];
	const chosen = [...folders, ...pool.flatMap((app) => folders.map((inner) => "apps/" + app + "/" + inner))].find((folder) => all.has(folder + "index.html"));
	if (chosen === undefined) return null;
	return { files: new Map([...all].filter(([name]) => name.startsWith(chosen)).map(([name, file]) => [name.slice(chosen.length), file])), fallback };
}

const bytesOf = (file) => (file.disk ? fs.readFileSync(file.disk) : git(["cat-file", "blob", file.blob]).stdout);
function router(files, fallback) {
	const rules = (files.has("_redirects") ? bytesOf(files.get("_redirects")).toString("utf8") : "").split("\n").flatMap((line) => {
		const [from, to, written] = line.trim().split(/\s+/);
		if (from.startsWith("#") || !from.startsWith("/") || !/^(\/(?!\/)|https:\/\/)/.test(to || "")) return [];
		const status = Number.parseInt(written || "301", 10);
		return [{ from, to, status: [200, 301, 302, 303, 307, 308].includes(status) ? status : 301 }];
	}).slice(0, 200);
	const redirected = ({ from, to }, asked) => {
		if (!from.endsWith("*")) return from === asked ? to : null;
		return asked.startsWith(from.slice(0, -1)) ? to.replaceAll(":splat", () => asked.slice(from.length - 1)) : null;
	};
	return (raw) => {
		const name = decoded(raw).replace(/^\/+/, "");
		if (/(^|\/)qorpera-identity\.css$/.test(name)) return { status: 200, empty: "text/css" };
		if (/^(__qorpera|\.qorpera)(\/|$)/.test(name)) return { status: 200, empty: "text/plain" };
		for (const rule of rules) {
			const to = redirected(rule, "/" + name);
			if (to === null) continue;
			if (rule.status !== 200) return { status: rule.status, location: to };
			if (files.has(to.replace(/^\/+/, ""))) return { status: 200, name: to.replace(/^\/+/, "") };
		}
		if (name === "" || name.endsWith("/")) {
			if (files.has(name + "index.html")) return { status: 200, name: name + "index.html" };
		} else {
			if (files.has(name)) return { status: 200, name };
			if (files.has(name + ".html")) return { status: 200, name: name + ".html" };
			if (files.has(name + "/index.html")) return { status: 308, location: "/" + name + "/" };
		}
		if (fallback && !name.split("/").pop().includes(".") && files.has(fallback)) return { status: 200, name: fallback };
		return files.has("404.html") ? { status: 404, name: "404.html" } : { status: 404 };
	};
}

const BEFORE_PAGE = "(" + (() => {
	const seen = { held: false };
	Object.defineProperty(window, "__qorperaSeen", { value: seen });
	const silent = { construct() {
		seen.held = true;
		return Object.assign(new EventTarget(), { send() {}, postMessage() {}, close() {}, terminate() {} });
	} };
	for (const name of ["WebSocket", "WebSocketStream", "WebTransport", "RTCPeerConnection", "Worker", "SharedWorker"]) if (window[name]) window[name] = new Proxy(window[name], silent);
	if (navigator.serviceWorker) Object.defineProperty(navigator.serviceWorker, "register", { value: () => new Promise(() => {}) });
}) + ")()";
const FACTS = "(" + (() => ({
	place: location.href,
	held: window.__qorperaSeen.held,
	empty: !document.body || (document.body.innerText.trim().length < 2 && !document.querySelector("img,svg,canvas,video,audio,iframe,object,embed,input,button")),
	links: [...document.querySelectorAll("a[href]")].map((link) => ({ href: link.href, written: link.getAttribute("href"), words: (link.innerText || link.getAttribute("aria-label") || "").trim() })),
})) + ")()";
const PLAIN = "(" + (async (picture) => {
	const image = new Image();
	image.src = "data:image/png;base64," + picture;
	await image.decode();
	const context = Object.assign(document.createElement("canvas"), { width: image.width, height: image.height }).getContext("2d");
	context.drawImage(image, 0, 0);
	const { data } = context.getImageData(0, 0, image.width, image.height);
	return data.every((value, at) => Math.abs(value - data[at % 4]) <= 6);
}) + ")";

async function openBrowser(profile, alarm) {
	const chrome = [process.env.QORPERA_INSPECT_CHROMIUM, "/usr/local/bin/chromium", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"].find((file) => file && fs.existsSync(file));
	if (!chrome || typeof WebSocket !== "function") return null;
	const flags = ["--headless=new", "--disable-gpu", "--enable-unsafe-swiftshader", "--disable-dev-shm-usage", "--disable-breakpad", "--disable-crash-reporter", "--disable-background-networking", "--disable-component-update", "--disable-sync", "--dns-prefetch-disable", "--disable-features=Prerender2,NoStatePrefetch", "--hide-scrollbars", "--mute-audio", "--no-first-run", "--remote-debugging-port=0", "--user-data-dir=" + profile, "about:blank"];
	const child = spawn(chrome, flags, { stdio: ["ignore", "ignore", "pipe"], detached: true, env: { ...process.env, HOME: profile } });
	const close = () => {
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch {}
	};
	process.on("exit", close);
	const starting = AbortSignal.any([alarm, AbortSignal.timeout(20000)]);
	let started = false;
	alarm.addEventListener("abort", close);
	starting.addEventListener("abort", () => started || close());
	const address = await new Promise((done) => {
		let said = "";
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (part) => {
			said = (said + part).slice(-4096);
			const found = /DevTools listening on (ws:\/\/\S+)/.exec(said);
			if (found) done(found[1]);
		});
		child.on("error", () => done(null));
		child.on("exit", () => done(null));
	});
	if (!address) return null;
	const base = address.replace(/^ws:/, "http:").replace(/\/devtools\/.*/, "");
	let target;
	while (!target && !starting.aborted) {
		const list = await fetch(base + "/json/list", { signal: starting }).then((answer) => answer.json()).catch(() => []);
		target = list.find((item) => item.type === "page");
		if (!target) await sleep(50);
	}
	if (!target) return null;
	const socket = new WebSocket(target.webSocketDebuggerUrl);
	const waiting = new Map();
	const heard = new Map();
	let last = 0;
	const opened = new Promise((done, failed) => {
		socket.onopen = done;
		socket.onclose = () => {
			failed(new Error("the browser closed"));
			for (const wait of waiting.values()) wait.failed(new Error("the browser closed"));
		};
	});
	socket.onmessage = (event) => {
		const message = JSON.parse(String(event.data));
		const wait = waiting.get(message.id);
		if (message.method) (heard.get(message.method) || (() => {}))(message.params);
		else if (wait) (message.error ? wait.failed(new Error(message.error.message)) : wait.done(message.result));
		waiting.delete(message.id);
	};
	await opened;
	started = true;
	return {
		on: (name, listen) => heard.set(name, listen),
		send: (method, params) => new Promise((done, failed) => {
			if (socket.readyState !== 1) throw new Error("the browser closed");
			const timer = setTimeout(() => failed(new Error(method + " took too long")), 8000);
			const ended = (settle) => (value) => {
				clearTimeout(timer);
				settle(value);
			};
			waiting.set(++last, { done: ended(done), failed: ended(failed) });
			socket.send(JSON.stringify({ id: last, method, params: params || {} }));
		}),
		close,
	};
}

async function look({ files, fallback }, profile, alarm) {
	const resolveAt = router(files, fallback);
	const server = http.createServer((request, response) => {
		const found = resolveAt(request.url.split("?")[0]);
		if (found.location) response.writeHead(found.status, { location: found.location }).end();
		else response.writeHead(found.status, { "content-type": (found.name && typeOf(found.name)) || found.empty || "text/plain" }).end(found.name ? bytesOf(files.get(found.name)) : "");
	});
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	const origin = "http://127.0.0.1:" + server.address().port;
	const result = { state: "unopened", pages: [], short: false, faults: [] };
	const add = (kind, page, text) => {
		const known = result.faults.find((fault) => fault.text === text);
		if (!known && result.faults.length < 16) result.faults.push({ kind, text, pages: [page] });
		else if (known && !known.pages.includes(page) && known.pages.length < 4) known.pages.push(page);
	};
	let here;
	let patience = 8000;
	let browser = null;
	const arrive = () => { here = { errors: [], missing: [], asked: 0, loaded: false, held: false, pending: new Set(), lost: false }; };
	try {
		browser = await openBrowser(profile, alarm);
		if (!browser) return result;
		const { send, on } = browser;
		arrive();
		on("Fetch.requestPaused", ({ requestId, request, resourceType }) => {
			const own = request.url.startsWith(origin + "/");
			const plain = /^(GET|HEAD)$/.test(request.method);
			if (plain && (own || /^(Stylesheet|Image|Font|Script|Media|Manifest)$/.test(resourceType))) {
				send("Fetch.continueRequest", { requestId }).catch(() => {});
				return;
			}
			if (resourceType !== "Ping" && resourceType !== "Document") here.held = true;
			(resourceType === "Document"
				? send("Fetch.fulfillRequest", { requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "text/html" }], body: Buffer.from('<!doctype html><link rel="icon" href="data:,">').toString("base64") })
				: send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" })).catch(() => {});
		});
		on("Network.requestWillBeSent", ({ requestId, request, type }) => {
			here.asked++;
			if (type === "Script" && !request.url.startsWith(origin + "/")) here.pending.add(requestId);
		});
		on("Network.loadingFinished", ({ requestId }) => here.pending.delete(requestId));
		on("Network.loadingFailed", ({ requestId }) => {
			if (here.pending.has(requestId)) here.lost = true;
		});
		on("Network.responseReceived", ({ requestId, response, type }) => {
			if (response.status >= 400 && here.pending.has(requestId)) here.lost = true;
			if ((response.status === 404 || response.status === 410) && type !== "Document" && response.url.startsWith(origin + "/") && !/\/favicon\.ico$/.test(response.url)) here.missing.push(response.url.slice(origin.length));
		});
		on("Runtime.exceptionThrown", ({ exceptionDetails }) => {
			const frames = (exceptionDetails.stackTrace && exceptionDetails.stackTrace.callFrames) || [];
			const from = exceptionDetails.url || (frames[0] && frames[0].url) || "";
			const text = clean((exceptionDetails.exception && exceptionDetails.exception.description) || exceptionDetails.text, 240).split(" at ")[0];
			if (from.startsWith(origin + "/") && !/WebGL|WebGPU|GPUAdapter|Failed to fetch|NetworkError|Load failed|ERR_|AbortError|NotAllowedError/i.test(text)) here.errors.push(text);
		});
		on("Page.loadEventFired", () => { here.loaded = true; });
		on("Page.javascriptDialogOpening", () => { send("Page.handleJavaScriptDialog", { accept: false }).catch(() => {}); });
		const ask = async (expression) => ((await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result || {}).value;
		for (const domain of ["Page", "Runtime", "Network"]) await send(domain + ".enable");
		await send("Network.setCacheDisabled", { cacheDisabled: true });
		await send("Network.setBypassServiceWorker", { bypass: true });
		await send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
		await send("Browser.setDownloadBehavior", { behavior: "deny" });
		await send("Page.addScriptToEvaluateOnNewDocument", { source: BEFORE_PAGE });
		const queue = ["/"];
		const widths = [{ width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }];
		for (const screen of widths) {
			await send("Emulation.setDeviceMetricsOverride", screen);
			for (let at = 0; at < queue.length && at < 12; at++) {
				if (left() < (screen.mobile ? 4000 : budget * 0.4)) {
					result.short = true;
					break;
				}
				const page = queue[at];
				arrive();
				await send("Page.navigate", { url: origin + page });
				const until = Date.now() + patience;
				while (!here.loaded && Date.now() < until) await sleep(25);
				if (!here.loaded) patience = 2500;
				for (let round = 0, asked = -1; round < 10 && asked !== here.asked; round++) {
					asked = here.asked;
					await sleep(150);
				}
				const seen = await ask(FACTS);
				result.state = "opened";
				if (!result.pages.includes(page)) result.pages.push(page);
				for (const file of here.missing) add("file", page, "The page asks this website for " + clean(file, 160) + ", and that file is not there. Is it committed, in the folder that is served, and written in the same upper and lower case?");
				const held = here.held || seen.held;
				const lost = here.lost || here.pending.size > 0;
				if (!lost) for (const error of here.errors) if (!held || /^(Uncaught )?(ReferenceError|SyntaxError)/.test(error)) add("error", page, "A script of the website stops with an error: " + error);
				if (!seen.place.startsWith(origin + "/")) continue;
				if (seen.empty && !held && !lost) {
					await sleep(1500);
					const { data } = await send("Page.captureScreenshot", { format: "png" });
					if ((await ask(FACTS)).empty && (await ask(PLAIN + "(" + JSON.stringify(data) + ")").catch(() => false))) add("empty", page, "The page stays empty: a visitor sees nothing.");
				}
				for (const link of seen.links) {
					if (!link.href.startsWith(origin + "/")) continue;
					let found = resolveAt(new URL(link.href).pathname);
					for (let hop = 0; hop < 5 && found.location && found.location.startsWith("/"); hop++) found = resolveAt(found.location.split(/[?#]/)[0]);
					const target = new URL(link.href).pathname;
					if (found.status === 404) add("link", page, 'The link "' + clean(link.words, 60) + '" goes to ' + clean(link.written, 120) + ", which is not on the website.");
					else if (found.name && /\.html?$/.test(found.name) && !queue.includes(target) && queue.length < 40) queue.push(target);
				}
			}
		}
		if (queue.length > 12) result.short = true;
	} catch {
		result.short = true;
	} finally {
		if (browser) browser.close();
		server.closeAllConnections();
		server.close();
	}
	return result;
}

(async () => {
	const top = gitText(["rev-parse", "--show-toplevel"]);
	if (top === null) return emit({ state: "no_page" });
	process.chdir(top.trim());
	const site = findSite(top.trim());
	if (site && site.instead) return emit(site.instead);
	if (!site || !site.files.has("index.html")) return emit({ state: "no_page" });
	const profile = fs.mkdtempSync(path.join(os.tmpdir(), "qorpera-page-check-"));
	process.on("exit", () => fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
	emit(await look(site, profile, AbortSignal.timeout(budget + 5000)));
})().then(() => process.exit(0), () => process.exit(1));
`;
