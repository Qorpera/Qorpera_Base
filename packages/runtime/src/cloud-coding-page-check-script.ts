export const PAGE_CHECK_OUTPUT_PREFIX = "QORPERA_PAGE_CHECK:";

export const PAGE_CHECK_SCRIPT = String.raw`
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const [headSha, baseSha, subpath, repoName, budgetRaw] = process.argv.slice(1);
const budget = Number(budgetRaw) || 50000;
const startedAt = Date.now();
const left = () => budget - (Date.now() - startedAt);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const emit = (value) => process.stdout.write("QORPERA_PAGE_CHECK:" + JSON.stringify(value) + "\n");
const git = (args) => spawnSync("git", args, { maxBuffer: 256 * 1024 * 1024 });
const gitText = (args) => {
	const result = git(args);
	return result.status === 0 ? result.stdout.toString("utf8") : null;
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
const SKIPPED = new Set(["node_modules", "vendor", "target", "coverage", "__pycache__"]);
const servable = (name, committed) => {
	const parts = name.split("/");
	if (parts.some((part) => !part || part.startsWith("."))) return false;
	if (committed && parts.slice(0, -1).some((part) => SKIPPED.has(part))) return false;
	return name === "_redirects" || Boolean(typeOf(name));
};
const decoded = (text) => {
	try {
		return decodeURIComponent(text);
	} catch {
		return text;
	}
};
const inFolder = (base, name) => [base, name].filter((part) => part && part !== ".").join("/");
const clean = (text, most) => {
	const line = String(text == null ? "" : text).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
	return line.length > most ? line.slice(0, most - 1) + "…" : line;
};

function readChecks(folder) {
	const text = gitText(["show", headSha + ":" + inFolder(folder, ".qorpera/checks.json")]);
	if (text === null) return null;
	try {
		const value = JSON.parse(text);
		return value && typeof value === "object" ? value : null;
	} catch {
		return null;
	}
}
function committedFiles(folder) {
	const listed = gitText(["ls-tree", "-r", "-z", "--full-tree", folder ? headSha + ":" + folder : headSha]);
	const files = new Map();
	if (listed === null) return files;
	for (const row of listed.split("\0")) {
		const found = /^100(?:644|755) blob ([0-9a-f]{40})\t([\s\S]+)$/.exec(row);
		if (found && servable(found[2], true)) files.set(found[2], { blob: found[1] });
	}
	return files;
}
function builtFiles(root) {
	const files = new Map();
	const walk = (folder, prefix) => {
		let entries = [];
		try {
			entries = fs.readdirSync(folder, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (files.size >= 10000) return;
			const name = prefix + entry.name;
			if (entry.isDirectory() && !entry.name.startsWith(".")) walk(path.join(folder, entry.name), name + "/");
			else if (entry.isFile() && servable(name, false)) files.set(name, { disk: path.join(folder, entry.name) });
		}
	};
	walk(root, "");
	return files;
}
function newerThanBuild(top, files, built) {
	let builtAt = 0;
	for (const file of files.values()) builtAt = Math.max(builtAt, fs.statSync(file.disk).mtimeMs);
	const changed = gitText(["diff", "--name-only", "-z", "--diff-filter=AM", baseSha, headSha]);
	for (const name of (changed || "").split("\0")) {
		if (!name || name.startsWith(built + "/") || /\.md$/i.test(name) || /(^|\/)(\.[^/]+|tests?|docs)\//.test(name)) continue;
		try {
			if (fs.statSync(path.join(top, name)).mtimeMs > builtAt + 1000) return name;
		} catch {}
	}
	return null;
}
function findSite(top) {
	const scope = subpath && readChecks(subpath) ? subpath : "";
	const checks = readChecks(scope);
	const site = checks && checks.site && typeof checks.site === "object" ? checks.site : null;
	if (site && (site.kind === "server" || site.kind === "hybrid")) return { state: "server" };
	const fallback = site && typeof site.spaFallback === "string" ? site.spaFallback : null;
	const preview = checks && checks.preview && typeof checks.preview === "object" ? checks.preview : null;
	const configured = site && typeof site.folder === "string" ? site.folder.trim() : null;
	if (preview && typeof preview.run === "string" && preview.run.trim() !== "true") {
		const named = typeof preview.folder === "string" ? preview.folder : configured;
		if (!named) return { state: "no_page" };
		const folder = inFolder(scope, named);
		const files = builtFiles(path.join(top, folder));
		const run = clean(preview.run, 200);
		if (!files.has("index.html")) return { state: "not_built", folder, run };
		const newer = newerThanBuild(top, files, folder);
		return newer ? { state: "stale", folder, run, newer: clean(newer, 200) } : { files, fallback };
	}
	const base = scope || subpath || "";
	if (!checks && gitText(["cat-file", "-e", headSha + ":" + inFolder(base, "vercel.json")]) !== null) return { state: "no_page" };
	if (configured && configured !== ".") {
		const folder = inFolder(scope, configured);
		const files = committedFiles(folder);
		return files.has("index.html") ? { files, fallback, committed: true } : { state: "not_committed", folder: clean(folder, 200) };
	}
	const all = committedFiles(base);
	const choices = ["", "dist", "build", "out", "public"];
	if (!configured) {
		const apps = [...new Set([...all.keys()].flatMap((name) => (name.startsWith("apps/") ? [name.split("/")[1]] : [])))];
		const own = apps.filter((name) => name.toLowerCase().startsWith(repoName.toLowerCase()));
		const pool = own.length ? own : apps.length === 1 ? apps : [];
		for (const app of pool) for (const inner of ["", "/dist", "/build", "/out", "/public"]) choices.push("apps/" + app + inner);
	}
	const chosen = choices.find((folder) => all.has(folder ? folder + "/index.html" : "index.html"));
	if (chosen === undefined) return { state: "no_page" };
	if (!chosen) return { files: all, fallback, committed: true };
	const files = new Map();
	for (const [name, file] of all) if (name.startsWith(chosen + "/")) files.set(name.slice(chosen.length + 1), file);
	return { files, fallback, committed: true };
}

const bytesOf = (file) => (file.disk ? fs.readFileSync(file.disk) : git(["cat-file", "blob", file.blob]).stdout);
function router(files, fallback) {
	const rules = files.has("_redirects")
		? bytesOf(files.get("_redirects")).toString("utf8").split("\n").flatMap((line) => {
				const [from, to, status] = line.replace(/#.*$/, "").trim().split(/\s+/);
				if (!from || !to || !from.startsWith("/")) return [];
				const pattern = from.replace(/[.+?^$()|[\]{}\\]/g, "\\$&").replace(/\\?:[A-Za-z]\w*/g, "[^/]+").replace(/\/\*$/, "(?:/.*)?").replace(/\*/g, ".*");
				return [{ pattern: new RegExp("^" + pattern + "/?$"), to, status: Number.parseInt(status || "301", 10) }];
			})
		: [];
	return (raw) => {
		const name = decoded(raw).replace(/^\/+/, "");
		if (/(^|\/)qorpera-identity\.css$/.test(name)) return { status: 200, empty: "text/css" };
		if (/^(__qorpera|\.qorpera)(\/|$)/.test(name)) return { status: 200, empty: "text/plain" };
		for (const rule of rules) {
			if (!rule.pattern.test("/" + name)) continue;
			if (rule.status !== 200) return { status: rule.status, location: rule.to };
			const target = rule.to.replace(/^\/+/, "");
			if (files.has(target)) return { status: 200, name: target };
			if (/^https?:/.test(rule.to)) return { status: 200, empty: "text/plain" };
		}
		if (name === "" || name.endsWith("/")) {
			if (files.has(name + "index.html")) return { status: 200, name: name + "index.html" };
		} else {
			if (files.has(name)) return { status: 200, name };
			if (files.has(name + ".html")) return { status: 200, name: name + ".html" };
			if (files.has(name + "/index.html")) return { status: 308, location: "/" + name + "/" };
		}
		if (fallback && !name.split("/").pop().includes(".") && files.has(fallback.replace(/^\/+/, ""))) return { status: 200, name: fallback.replace(/^\/+/, "") };
		return files.has("404.html") ? { status: 404, name: "404.html" } : { status: 404 };
	};
}

const BEFORE_PAGE = "(" + (() => {
	const seen = { count: 0, hashes: false };
	Object.defineProperty(window, "__qorperaSeen", { value: seen });
	const mark = (owner, name, result) => {
		if (!owner || typeof owner[name] !== "function") return;
		const real = owner[name];
		owner[name] = function (...args) {
			seen.count++;
			return result ? result() : real.apply(this, args);
		};
	};
	mark(window, "open", () => ({ closed: false, close() {}, focus() {}, postMessage() {}, location: {}, document: { write() {}, close() {} } }));
	mark(window, "print", () => undefined);
	mark(window.HTMLMediaElement && HTMLMediaElement.prototype, "play");
	mark(window.HTMLMediaElement && HTMLMediaElement.prototype, "pause");
	mark(window.HTMLAnchorElement && HTMLAnchorElement.prototype, "click");
	mark(window.speechSynthesis, "speak", () => undefined);
	for (const name of ["setItem", "removeItem", "clear"]) mark(window.Storage && Storage.prototype, name);
	for (const name of ["scroll", "scrollTo", "scrollBy", "scrollIntoView", "animate", "requestFullscreen"]) mark(Element.prototype, name, name === "requestFullscreen" && (() => Promise.resolve()));
	for (const name of ["scroll", "scrollTo", "scrollBy"]) mark(window, name);
	for (const name of ["back", "forward", "go", "replaceState"]) mark(history, name);
	for (const name of ["click", "showPicker"]) mark(HTMLInputElement.prototype, name);
	const cookie = Object.getOwnPropertyDescriptor(Document.prototype, "cookie");
	Object.defineProperty(document, "cookie", { get: () => cookie.get.call(document), set: (value) => { seen.count++; cookie.set.call(document, value); } });
	const listen = window.addEventListener;
	window.addEventListener = function (name, ...rest) {
		if (name === "hashchange") seen.hashes = true;
		return listen.call(this, name, ...rest);
	};
	mark(navigator.clipboard, "writeText", () => Promise.resolve());
	mark(navigator, "share", () => Promise.resolve());
	mark(history, "pushState");
}) + ")()";

const HELPERS = "(" + (() => {
	const say = (element) => (element.getAttribute("aria-label") || element.innerText || element.value || element.title || (element.querySelector("img[alt]") || {}).alt || "").replace(/\s+/g, " ").trim();
	const shown = (element) => {
		const box = element.getBoundingClientRect();
		const style = getComputedStyle(element);
		return box.width > 1 && box.height > 1 && box.right > 0 && box.bottom + scrollY > 0 && style.visibility !== "hidden" && style.display !== "none" && Number(style.opacity) > 0.05 && !element.closest("[inert],[aria-hidden=true]");
	};
	const typed = "input,select,textarea";
	const chosen = /(^|[-_\s])(active|selected|current|checked)($|[-_\s])/i;
	const stepsBack = /^[-−–‹«<←❮]$|decrease|minus|færre|previous|forrige|\bprev\b/i;
	const upward = /\btop\b|\bup\b|toppen|^[↑▲⌃]/i;
	const isSubmit = (element) => Boolean(element.form) && /^(submit|image|reset)$/.test(element.type);
	const buttons = () => {
		const firstLink = document.querySelector("a");
		return [...document.querySelectorAll("button,[role=button],input[type=button],a[href='#'],a[href=''],a[href^='javascript:']")].filter((element) => {
			if (!shown(element) || element.disabled || element.getAttribute("aria-disabled") === "true" || isSubmit(element)) return false;
			if (["aria-pressed", "aria-selected", "aria-checked"].some((name) => element.getAttribute(name) === "true")) return false;
			if (element.getAttribute("aria-current") && element.getAttribute("aria-current") !== "false") return false;
			if (chosen.test(element.getAttribute("class") || "") || /^(active|on|checked)$/.test(element.dataset.state || "")) return false;
			const words = say(element);
			if (stepsBack.test(words)) return false;
			return !(element.tagName === "A" && (element === firstLink || upward.test(words)));
		});
	};
	const values = () => [...document.querySelectorAll(typed)].map((field) => (field.type === "checkbox" || field.type === "radio" ? field.checked : field.value)).join("\u0001");
	const words = () => (document.body ? document.body.innerText : "").replace(/\s+/g, " ").trim();
	const place = (element) => {
		element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
		return new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => {
			const box = element.getBoundingClientRect();
			const x = box.left + box.width / 2;
			const y = box.top + box.height / 2;
			const hit = document.elementFromPoint(x, y);
			done({ x, y, covered: !hit || !(element === hit || element.contains(hit)) });
		})));
	};
	const forms = () => [...document.querySelectorAll("form")].filter((form) => {
		const fields = [...form.elements].filter(shown);
		return !fields.some((field) => field.type === "password") && fields.some((field) => field.type === "email" || field.type === "tel" || field.tagName === "TEXTAREA");
	});
	const submitOf = (form) => [...form.elements].find((element) => isSubmit(element) && element.type !== "reset" && !element.disabled && shown(element));
	window.__qorperaPage = {
		facts() {
			const text = words();
			const ids = [...document.querySelectorAll("[id],a[name]")].flatMap((element) => [element.id, element.getAttribute("name")]).filter(Boolean);
			return {
				empty: text.length < 2 && !document.querySelector("img,svg,canvas,video,iframe,object"),
				dummy: (/lorem ipsum[^.]{0,30}/i.exec(text) || [null])[0],
				viewport: Boolean(document.querySelector("meta[name=viewport i]")),
				canvas: Boolean(document.querySelector("canvas")),
				ids,
				hashes: window.__qorperaSeen.hashes || Boolean(window.onhashchange),
				links: [...document.querySelectorAll("a[href]")].filter((link) => !/^(#?|javascript:.*)$/i.test(link.getAttribute("href").trim())).map((link) => ({ href: link.href, written: link.getAttribute("href"), words: say(link) })),
				buttons: buttons().map((element) => ({ words: say(element) || element.id || element.className || element.tagName.toLowerCase(), link: element.tagName === "A", key: element.tagName + "|" + say(element) + "|" + (element.getAttribute("class") || "") + "|" + (element.getAttribute("href") || "") })),
				forms: forms().map((form) => ({ words: form.getAttribute("aria-label") || (submitOf(form) ? say(submitOf(form)) : ""), key: form.id + "|" + (form.getAttribute("action") || "") + "|" + (submitOf(form) ? say(submitOf(form)) : "") + "|" + [...form.elements].map((field) => field.name || field.id || field.type).join(","), ready: Boolean(submitOf(form)) })),
			};
		},
		async aim(index, key) {
			const element = buttons()[index];
			if (!element || element.tagName + "|" + say(element) + "|" + (element.getAttribute("class") || "") + "|" + (element.getAttribute("href") || "") !== key) return null;
			const spot = await place(element);
			const watch = { element, changed: false, scrolled: false, url: location.href, count: window.__qorperaSeen.count, values: values(), words: words(), focus: document.activeElement, link: element.tagName === "A" };
			const observer = new MutationObserver(() => { watch.changed = true; });
			const options = { subtree: true, childList: true, attributes: true, characterData: true };
			observer.observe(document, options);
			for (const host of document.querySelectorAll("*")) if (host.shadowRoot) observer.observe(host.shadowRoot, options);
			addEventListener("scroll", () => { watch.scrolled = true; }, { capture: true, passive: true });
			await new Promise((done) => setTimeout(done, 200));
			const restless = watch.changed;
			watch.changed = false;
			watch.scrolled = false;
			window.__qorperaWatch = watch;
			return { x: spot.x, y: spot.y, covered: spot.covered, restless };
		},
		click() {
			window.__qorperaWatch.element.click();
		},
		moved() {
			const watch = window.__qorperaWatch;
			if (!watch) return true;
			const focus = document.activeElement;
			const elsewhere = focus !== watch.focus && focus !== document.body && focus !== watch.element && !watch.element.contains(focus);
			const went = location.href.replace(/#$/, "") !== watch.url.replace(/#$/, "");
			return watch.changed || (watch.scrolled && !watch.link) || went || window.__qorperaSeen.count !== watch.count || values() !== watch.values || words() !== watch.words || elsewhere;
		},
		fields(fields) {
			const tomorrow = new Date(Date.now() + 86400000).toISOString();
			const guess = (field) => {
				const least = Number(field.min) || 1;
				return { email: "visitor@example.com", tel: "+4520304050", url: "https://example.com", number: String(least), range: String(least), date: field.min || tomorrow.slice(0, 10), time: "12:00", "datetime-local": tomorrow.slice(0, 16), month: tomorrow.slice(0, 7), week: "2027-W10", color: "#336699" }[field.type] || "Test visitor";
			};
			const radios = new Set();
			for (const field of fields) {
				if (!shown(field) && field.type !== "checkbox" && field.type !== "radio") continue;
				if (field.disabled || field.readOnly || /^(submit|button|reset|image|file|hidden|fieldset)$/.test(field.type)) continue;
				if (field.type === "checkbox") {
					if (field.required && !field.checked) field.click();
				} else if (field.type === "radio") {
					if (!radios.has(field.name) && !fields.some((other) => other.name === field.name && other.checked)) field.click();
					radios.add(field.name);
				} else {
					const value = field.tagName === "SELECT" ? ([...field.options].find((option) => option.value && !option.disabled) || { value: field.value }).value : field.value || guess(field);
					Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value").set.call(field, field.maxLength > 0 ? value.slice(0, field.maxLength) : value);
					field.dispatchEvent(new Event("input", { bubbles: true }));
					field.dispatchEvent(new Event("change", { bubbles: true }));
				}
			}
		},
		answerAll() {
			this.fields([...document.querySelectorAll(typed)]);
		},
		async fill(index) {
			const form = forms()[index];
			const submit = form && submitOf(form);
			if (!submit) return null;
			form.removeAttribute("target");
			this.fields([...form.elements]);
			await new Promise((done) => setTimeout(done, 100));
			if (!form.noValidate && !form.checkValidity()) return null;
			const spot = await place(submit);
			window.__qorperaSubmit = submit;
			window.__qorperaWords = document.body.innerText;
			window.__qorperaFields = new Set([...document.querySelectorAll(typed)].filter(shown));
			window.__qorperaTool = !this.reaches(form);
			return { x: spot.x, y: spot.y, covered: spot.covered, words: say(submit) };
		},
		reaches: (form) => [...form.elements].some((field) => shown(field) && /^(email|tel)$/.test(field.type)),
		submit() {
			window.__qorperaSubmit.click();
		},
		answer() {
			if (window.__qorperaWords === undefined) return null;
			const before = new Set(window.__qorperaWords.split("\n").map((line) => line.trim()));
			return {
				words: document.body.innerText.replace(/\s+/g, " ").trim(),
				fresh: document.body.innerText.split("\n").map((line) => line.trim()).filter((line) => line && !before.has(line)).join(" "),
				same: document.body.innerText === window.__qorperaWords,
				unsure: Boolean(document.querySelector("[aria-invalid=true],:user-invalid,[class*=captcha i],[class*=turnstile i],[src*=captcha i]")) || [...document.querySelectorAll(typed)].some((field) => shown(field) && !window.__qorperaFields.has(field)),
				tool: window.__qorperaTool,
			};
		},
		async plain(picture) {
			const image = new Image();
			image.src = "data:image/png;base64," + picture;
			await image.decode();
			const canvas = document.createElement("canvas");
			canvas.width = image.width;
			canvas.height = image.height;
			const context = canvas.getContext("2d");
			context.drawImage(image, 0, 0);
			const { data } = context.getImageData(0, 0, image.width, image.height);
			for (let at = 0; at < data.length; at += 4) if ([0, 1, 2].some((part) => Math.abs(data[at + part] - data[part]) > 6)) return false;
			return true;
		},
		slides() {
			const viewport = [document.documentElement, document.body].map((element) => getComputedStyle(element).overflowX).find((value) => value !== "visible");
			if (viewport === "hidden" || viewport === "clip") return null;
			const { scrollWidth, clientWidth } = document.scrollingElement;
			const over = scrollWidth - clientWidth;
			if (over <= 2) return null;
			let widest = null;
			for (const element of document.body.querySelectorAll("*")) {
				const box = element.getBoundingClientRect();
				if (box.width > 0 && box.right > clientWidth + 1 && (!widest || box.right > widest.right + 1)) widest = { right: box.right, element };
			}
			const element = widest && widest.element;
			return { over, widest: element ? "<" + element.tagName.toLowerCase() + (element.id ? " id=" + element.id : "") + (element.getAttribute("class") ? " class=" + element.getAttribute("class") : "") + ">" : null };
		},
	};
}) + ")()";

function findChrome() {
	const named = [process.env.QORPERA_INSPECT_CHROMIUM, "/usr/local/bin/chromium", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"];
	return named.find((file) => file && fs.existsSync(file)) || null;
}
async function openBrowser(profile) {
	const chrome = findChrome();
	if (!chrome || typeof WebSocket !== "function") return null;
	const flags = ["--headless=new", "--disable-gpu", "--enable-unsafe-swiftshader", "--no-sandbox", "--disable-dev-shm-usage", "--hide-scrollbars", "--mute-audio", "--no-first-run", "--remote-debugging-port=0", "--user-data-dir=" + profile, "about:blank"];
	const child = spawn(chrome, flags, { stdio: ["ignore", "ignore", "pipe"], detached: true });
	let address = null;
	let said = "";
	child.on("error", () => { said = "failed"; });
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (part) => {
		said = (said + part).slice(-4096);
		const found = /DevTools listening on (ws:\/\/\S+)/.exec(said);
		if (found) address = found[1];
	});
	const close = () => {
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch {}
	};
	process.on("exit", close);
	const until = Date.now() + 15000;
	while (!address && child.exitCode === null && said !== "failed" && Date.now() < until) await sleep(50);
	if (!address) {
		close();
		return null;
	}
	const base = address.replace(/^ws:/, "http:").replace(/\/devtools\/.*/, "");
	let target = null;
	for (let at = 0; at < 60 && !target; at++) {
		const list = await fetch(base + "/json/list").then((answer) => answer.json()).catch(() => []);
		target = list.find((item) => item.type === "page") || null;
		if (!target) await sleep(50);
	}
	if (!target) {
		close();
		return null;
	}
	const socket = new WebSocket(target.webSocketDebuggerUrl);
	await new Promise((done, failed) => {
		socket.onopen = done;
		socket.onerror = () => failed(new Error("no browser"));
	});
	let last = 0;
	const waiting = new Map();
	const heard = new Map();
	socket.onclose = () => {
		for (const wait of waiting.values()) wait.failed(new Error("the browser closed"));
		waiting.clear();
	};
	socket.onmessage = (event) => {
		const message = JSON.parse(String(event.data));
		if (message.id && waiting.has(message.id)) {
			const wait = waiting.get(message.id);
			waiting.delete(message.id);
			clearTimeout(wait.timer);
			if (message.error) wait.failed(new Error(message.error.message));
			else wait.done(message.result);
		} else if (message.method && heard.has(message.method)) heard.get(message.method)(message.params);
	};
	return {
		on: (name, listen) => heard.set(name, listen),
		send: (method, params, most) => new Promise((done, failed) => {
			if (socket.readyState !== 1) throw new Error("the browser closed");
			const id = ++last;
			const timer = setTimeout(() => {
				waiting.delete(id);
				failed(new Error(method + " took too long"));
			}, most || 8000);
			waiting.set(id, { done, failed, timer });
			socket.send(JSON.stringify({ id, method, params: params || {} }));
		}),
		close,
	};
}

async function look(files, fallback, profile) {
	const resolveAt = router(files, fallback);
	const server = http.createServer((request, response) => {
		const found = resolveAt(request.url.split("?")[0]);
		if (found.location) {
			response.writeHead(found.status, { location: found.location });
			response.end();
			return;
		}
		const body = found.name ? bytesOf(files.get(found.name)) : "";
		response.writeHead(found.status, { "content-type": found.name ? typeOf(found.name) || "text/plain" : found.empty || "text/plain" });
		response.end(body);
	});
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	const origin = "http://127.0.0.1:" + server.address().port;
	const browser = await openBrowser(profile);
	if (!browser) {
		server.close();
		return { state: "no_browser" };
	}
	const alarm = setTimeout(browser.close, Math.max(0, left()) + 5000);
	const faults = [];
	const add = (kind, page, text) => {
		const known = faults.find((fault) => fault.kind === kind && fault.text === text);
		if (known) known.pages.add(page);
		else if (faults.length < 60) faults.push({ kind, text, pages: new Set([page]) });
	};
	const here = { errors: [], missing: [], unreachable: false, asked: 0, made: 0, guessed: false, sent: [], dialogs: [], loaded: false, answer: null };
	const urls = new Map();
	const { send, on } = browser;
	const cors = [{ name: "access-control-allow-origin", value: "*" }, { name: "access-control-allow-headers", value: "*, content-type, authorization, apikey" }, { name: "access-control-allow-methods", value: "*, POST, PUT, PATCH, DELETE" }];
	const fulfil = (requestId, status, type, body) => send("Fetch.fulfillRequest", { requestId, responseCode: status, responseHeaders: [...cors, { name: "content-type", value: type }], body: Buffer.from(body).toString("base64") }).catch(() => {});
	on("Fetch.requestPaused", ({ requestId, request, resourceType }) => {
		const own = request.url.startsWith(origin + "/");
		const reading = /^(GET|HEAD)$/.test(request.method);
		const preflight = request.method === "OPTIONS";
		const typed = /visitor(%40|@)example\.com|Test(\+|%20| )visitor|20304050/.test(request.url);
		if (here.answer && !preflight && resourceType !== "Ping" && (!reading || typed || (resourceType === "Document" && !own))) here.sent.push({ method: request.method, own, url: request.url, document: resourceType === "Document" });
		if (!reading || (!own && (typed || resourceType === "Document"))) {
			here.asked++;
			here.made++;
			const refused = here.answer === "refused";
			const words = refused ? '{"received":false,"ok":false,"success":false,"result":"error","error":"unavailable"}' : '{"received":true,"ok":true,"success":true,"result":"success"}';
			const call = resourceType === "Script" && /[?&](?:callback|jsonp|cb|c)=([\w.$]+)/.exec(request.url);
			if (resourceType === "Document") fulfil(requestId, 200, "text/html", '<!doctype html><link rel="icon" href="data:,"><title>elsewhere</title>');
			else if (call) fulfil(requestId, 200, "text/javascript", call[1] + "(" + words + ")");
			else if (resourceType === "Image" && !refused) fulfil(requestId, 200, "image/svg+xml", '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
			else {
				if (resourceType !== "Ping") here.guessed = true;
				fulfil(requestId, refused ? 503 : reading ? 200 : 202, "application/json", words);
			}
			return;
		}
		send("Fetch.continueRequest", { requestId }).catch(() => {});
	});
	on("Network.requestWillBeSent", ({ requestId, request, type }) => {
		here.asked++;
		urls.set(requestId, { url: request.url, type });
		if (type === "Script" && !request.url.startsWith(origin)) pending.add(requestId);
	});
	on("Network.responseReceived", ({ response, type }) => {
		const asked = type === "Fetch" || type === "XHR";
		const gone = response.status === 404 || response.status === 410;
		if (gone && type !== "Document" && !here.answer && (response.url.startsWith(origin) || !asked) && !/\/favicon\.ico$/.test(response.url)) here.missing.push({ url: response.url, status: response.status, asked });
	});
	const pending = new Set();
	on("Network.loadingFinished", ({ requestId }) => pending.delete(requestId));
	on("Network.loadingFailed", ({ requestId, canceled, errorText }) => {
		const request = urls.get(requestId);
		pending.delete(requestId);
		if (request && !canceled && request.type === "Script" && !request.url.startsWith(origin) && /ERR_/.test(errorText)) here.unreachable = true;
	});
	on("Runtime.exceptionThrown", ({ exceptionDetails }) => {
		const text = clean((exceptionDetails.exception && exceptionDetails.exception.description) || exceptionDetails.text, 240).split(" at ")[0];
		if (/WebGL|WebGPU|GPUAdapter/i.test(text)) here.unreachable = true;
		else if (!/Failed to fetch|NetworkError|Load failed|ERR_|AbortError|NotAllowedError/.test(text)) here.errors.push(text);
	});
	on("Page.loadEventFired", () => { here.loaded = true; });
	on("Page.javascriptDialogOpening", ({ message }) => {
		here.asked++;
		here.dialogs.push(message);
		send("Page.handleJavaScriptDialog", { accept: true, promptText: "Test visitor" }).catch(() => {});
	});
	const leaves = ({ url }) => {
		if (!/^(mailto|tel|sms):/i.test(url)) return;
		here.asked++;
		if (here.answer) here.sent.push({ method: "MAIL", own: false, url, document: true });
	};
	on("Page.frameRequestedNavigation", leaves);
	on("Page.frameScheduledNavigation", leaves);
	const ask = async (expression) => {
		const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
		return result && result.result ? result.result.value : undefined;
	};
	const inPage = (name, ...args) => ask("window.__qorperaPage&&window.__qorperaPage." + name + "(" + args.map((value) => JSON.stringify(value)).join(",") + ")");
	let patience = 8000;
	const open = async (page) => {
		pending.clear();
		Object.assign(here, { errors: [], missing: [], unreachable: false, guessed: false, sent: [], dialogs: [], loaded: false, answer: null });
		await send("Page.navigate", { url: origin + page });
		const until = Date.now() + patience;
		while (!here.loaded && Date.now() < until) await sleep(25);
		if (!here.loaded) patience = 2500;
		if (here.loaded) await ask("document.fonts?document.fonts.ready.then(()=>1):1").catch(() => {});
		let quiet = here.asked;
		for (let at = 0; at < 10; at++) {
			await sleep(150);
			if (quiet === here.asked && at > 0) break;
			quiet = here.asked;
		}
		if (pending.size) here.unreachable = true;
		await ask(HELPERS);
	};
	const looksPlain = async () => {
		const shot = await send("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: 1280, height: 800, scale: 0.25 } });
		return (await inPage("plain", shot.data).catch(() => false)) === true;
	};
	const press = async (spot, instead) => {
		if (spot.covered) {
			await inPage(instead);
			return;
		}
		const at = { x: spot.x, y: spot.y, button: "left", clickCount: 1 };
		await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: spot.x, y: spot.y });
		await send("Input.dispatchMouseEvent", { type: "mousePressed", ...at });
		await send("Input.dispatchMouseEvent", { type: "mouseReleased", ...at });
	};
	const pressed = async (index, button) => {
		const spot = await inPage("aim", index, button.key).catch(() => null);
		if (!spot) return { state: "gone" };
		const asked = here.asked;
		const errors = here.errors.length;
		const made = here.made;
		await press(spot, "click");
		let moved = spot.restless;
		for (let at = 0; at < 8 && !moved; at++) {
			await sleep(100);
			moved = here.asked !== asked || (await inPage("moved").catch(() => true)) !== false;
		}
		await sleep(50);
		return { state: here.errors.length > errors && here.made === made ? "error" : moved ? "works" : "nothing", error: here.errors[errors] };
	};

	const result = { state: "opened", pages: [], pressed: 0, forms: 0, short: false };
	try {
		await send("Page.enable");
		await send("Runtime.enable");
		await send("Network.enable");
		await send("Network.setCacheDisabled", { cacheDisabled: true });
		await send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
		await send("Browser.setDownloadBehavior", { behavior: "deny" }).catch(() => {});
		await send("Page.addScriptToEvaluateOnNewDocument", { source: BEFORE_PAGE });
		const desk = { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false };
		await send("Emulation.setDeviceMetricsOverride", desk);
		const queue = ["/"];
		const facts = new Map();
		const anchors = [];
		while (queue.length && facts.size < 12) {
			if (left() < budget * 0.55) {
				result.short = true;
				break;
			}
			const page = queue.shift();
			let seen = null;
			try {
				await open(page);
				seen = await inPage("facts");
			} catch (error) {
				if (!/too long/.test(error.message)) throw error;
				result.pages.push(page);
				add("busy", page, "The page stops answering: a script on it kept the browser busy for more than ten seconds.");
				await send("Runtime.terminateExecution").catch(() => {});
				await send("Page.navigate", { url: "about:blank" });
				continue;
			}
			if (!seen) continue;
			facts.set(page, { ...seen, limited: here.unreachable, broken: here.errors.length > 0 });
			result.pages.push(page);
			for (const file of here.missing) {
				const own = file.url.startsWith(origin);
				add("file", page, own && file.asked ? "The page asks this website for " + clean(file.url.slice(origin.length), 160) + " and gets " + file.status + ": the website only serves files, and that one is not there." : own ? "The file " + clean(file.url.slice(origin.length), 160) + " is not on the website (" + file.status + "). Is it committed, in the folder that is served, and written in the same upper and lower case?" : "The file " + clean(file.url, 160) + " answers " + file.status + ".");
			}
			if (!here.unreachable) for (const error of here.errors.filter((text) => !(here.guessed && /^TypeError/.test(text))).slice(0, 3)) add("error", page, "A script on the page stops with an error: " + error);
			if (seen.empty && !here.unreachable && (await looksPlain())) add("empty", page, "The page is empty: a visitor sees nothing.");
			if (seen.dummy) add("dummy", page, 'Filler text is still on the page: "' + clean(seen.dummy, 60) + '".');
			for (const link of seen.links) {
				if (/^https?:\/\/(www\.)?(example\.(com|org|net)|yourdomain\.|your-)/i.test(link.href) || /^mailto:[^?]*@(example|yourdomain|your-)/i.test(link.href)) {
					add("link", page, 'The link "' + clean(link.words, 60) + '" goes to a made-up address: ' + clean(link.href, 120) + ".");
					continue;
				}
				if (!link.href.startsWith(origin + "/")) continue;
				const address = new URL(link.href);
				let found = resolveAt(address.pathname);
				if (found.location && found.location.startsWith("/")) {
					address.pathname = found.location.split(/[?#]/)[0];
					found = resolveAt(address.pathname);
				}
				if (found.status === 404) {
					add("link", page, 'The link "' + clean(link.words, 60) + '" goes to ' + clean(link.written, 120) + ", which is not on the website.");
					continue;
				}
				if (address.hash.length > 1 && address.hash !== "#top") anchors.push({ page, to: address.pathname, hash: decoded(address.hash.slice(1)), words: link.words, written: link.written });
				if (found.name && /\.html?$/.test(found.name) && !queue.includes(address.pathname) && !facts.has(address.pathname) && queue.length < 40) queue.push(address.pathname);
			}
		}
		if (queue.length) result.short = true;
		for (const anchor of anchors) {
			const target = facts.get(anchor.to);
			if (target && !target.limited && !target.hashes && !/^[!/]/.test(anchor.hash) && !target.ids.includes(anchor.hash)) add("link", anchor.page, 'The link "' + clean(anchor.words, 60) + '" goes to ' + clean(anchor.written, 120) + ", and nothing on that page has that name.");
		}

		const triedForms = new Set();
		for (const [page, seen] of facts) {
			for (const [index, form] of seen.forms.entries()) {
				if (triedForms.has(form.key) || !form.ready || seen.limited || seen.broken || triedForms.size >= 6) continue;
				if (left() < budget * 0.2) {
					result.short = true;
					break;
				}
				triedForms.add(form.key);
				const answers = [];
				let name = form.words;
				for (const mode of ["received", "refused"]) {
					await open(page);
					const spot = await inPage("fill", index).catch(() => null);
					if (!spot) break;
					name = spot.words || name;
					here.answer = mode;
					await press(spot, "submit");
					let waited = 0;
					for (; waited < 2500 && !here.sent.length; waited += 100) await sleep(100);
					await sleep(here.sent.length ? 900 : 100);
					let after = null;
					for (let at = 0; at < 15; at++) {
						after = await inPage("answer").catch(() => null);
						if (!here.sent.length || !after || here.sent.some((request) => request.document) || (answers.length ? !answers[0].after || after.words !== answers[0].after.words : !after.same || here.dialogs.length)) break;
						await sleep(200);
					}
					answers.push({ sent: here.sent.slice(), after, said: here.dialogs.join(" ") });
					if (!here.sent.length || here.sent.some((request) => request.document)) break;
				}
				if (!answers.length) continue;
				result.forms++;
				const called = 'The form with the button "' + clean(name, 60) + '"';
				const [first, second] = answers;
				const elsewhere = first.sent.find((request) => !request.own);
				const own = first.sent.find((request) => request.own);
				if (!first.sent.length) {
					const told = first.after ? first.after.fresh + first.said : "";
					const unsure = !first.after || first.after.unsure || (first.after.tool && told && !/tak\b|thank|sendt|\bsent\b|modtaget|received|vender tilbage|in touch/i.test(told)) || /captcha|robot|invalid|error|fejl|ugyldig|required|udfyld|påkrævet|missing|mangler/i.test(first.after.fresh);
					if (!unsure) add("form", page, called + " sends nothing: it was filled in and sent, and no request left the page" + (first.after.fresh || first.said ? ', though the visitor was told "' + clean(first.after.fresh || first.said, 100) + '"' : "") + ".");
				} else if (!elsewhere && own) {
					add("form", page, called + (own.method === "GET" ? " only puts what the visitor wrote in the page's address and sends it to nobody." : " sends to " + clean(own.url.slice(origin.length), 120) + " on this website, which only serves files and cannot take it."));
				} else if (elsewhere && !elsewhere.document && first.after) {
					if (first.after.same && !first.said) add("form", page, called + " says nothing to the visitor after sending.");
					else if (second && second.after && second.after.words + second.said === first.after.words + first.said) add("form", page, called + ' says the same whether or not the message arrived: "' + clean(first.after.fresh || first.said, 100) + '".');
				}
			}
		}

		const tried = new Map();
		for (const [page, seen] of facts) {
			if (seen.limited || seen.broken || seen.canvas) continue;
			let fresh = false;
			let many = 0;
			for (const [index, button] of seen.buttons.entries()) {
				if (tried.has(button.key) || many >= 25 || tried.size >= 60) continue;
				if (left() < budget * 0.12) {
					result.short = true;
					break;
				}
				if (!fresh) await open(page);
				fresh = true;
				many++;
				let outcome = await pressed(index, button);
				if (outcome.state === "gone" || outcome.state === "nothing") {
					await open(page);
					await inPage("answerAll");
					outcome = await pressed(index, button);
				}
				if (outcome.state === "gone") continue;
				tried.set(button.key, outcome.state);
				result.pressed++;
				if (outcome.state === "nothing") add("button", page, button.link ? 'The link "' + clean(button.words, 60) + '" goes nowhere.' : 'Nothing happens when "' + clean(button.words, 60) + '" is pressed.');
				if (outcome.state === "error") add("button", page, 'Pressing "' + clean(button.words, 60) + '" stops with an error: ' + outcome.error);
				const stays = await ask("location.pathname+location.search").catch(() => null);
				if (stays !== page) fresh = false;
			}
		}

		await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
		for (const [page, seen] of [...facts].slice(0, 8)) {
			if (left() < 1500) {
				result.short = true;
				break;
			}
			if (!seen.viewport) {
				add("phone", page, 'On a phone the page is shown as a shrunken desktop page: it has no <meta name="viewport">.');
				continue;
			}
			await open(page);
			const slide = await inPage("slides");
			if (slide) add("phone", page, "On a phone (390 px wide) the page slides sideways by " + slide.over + " px" + (slide.widest ? "; the widest part is " + clean(slide.widest, 120) : "") + ".");
		}
	} catch (error) {
		if (!result.pages.length) return { state: "no_browser" };
		result.short = true;
	} finally {
		clearTimeout(alarm);
		browser.close();
		server.close();
	}
	const order = ["empty", "busy", "file", "error", "form", "button", "link", "phone", "dummy"];
	faults.sort((one, other) => order.indexOf(one.kind) - order.indexOf(other.kind));
	return { ...result, found: faults.length, faults: faults.slice(0, 16).map((fault) => ({ kind: fault.kind, text: fault.text, pages: [...fault.pages].slice(0, 4).map((page) => clean(page, 120)), more: Math.max(0, fault.pages.size - 4) })) };
}

(async () => {
	const top = gitText(["rev-parse", "--show-toplevel"]);
	if (top === null || gitText(["cat-file", "-e", headSha + "^{commit}"]) === null) {
		emit({ state: "no_page" });
		return;
	}
	process.chdir(top.trim());
	const site = findSite(top.trim());
	if (!site.files) {
		emit(site);
		return;
	}
	const profile = fs.mkdtempSync(path.join(os.tmpdir(), "qorpera-page-check-"));
	try {
		emit({ ...(await look(site.files, site.fallback, profile)), committed: site.committed === true });
	} finally {
		for (let at = 0; at < 5; at++) {
			try {
				fs.rmSync(profile, { recursive: true, force: true });
				break;
			} catch {
				await sleep(100);
			}
		}
	}
})().then(() => process.exit(0), () => process.exit(1));
`;
