import assert from "node:assert/strict";
import { createServer } from "node:http";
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
const headersFor = await loadHeadersMatcher();

const visits = [];
const elsewhere = await listenLoopback(
	createServer((request, response) => {
		if (request.url !== "/favicon.ico") visits.push(request.url);
		response.writeHead(200, { "content-type": "text/html" });
		response.end("<!doctype html><title>Elsewhere</title>");
	}),
);

function pdf({ catalog = "", page = "" } = {}) {
	const objects = [
		`<< /Type /Catalog /Pages 2 0 R ${catalog} >>`,
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 600] /Contents 4 0 R ${page} >>`,
		"<< /Length 8 >>stream\n0 0 m  S\nendstream",
	];
	let text = "%PDF-1.7\n";
	const offsets = objects.map((object, index) => {
		const offset = text.length;
		text += `${index + 1} 0 obj\n${object}\nendobj\n`;
		return `${String(offset).padStart(10, "0")} 00000 n \n`;
	});
	const start = text.length;
	const size = objects.length + 1;
	return `${text}xref\n0 ${size}\n0000000000 65535 f \n${offsets.join("")}trailer << /Size ${size} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
}
const action = (kind, entry) => `<< /S /${kind} ${entry} >>`;
const script = `app.alert("from the file"); this.submitForm("${elsewhere.origin}/sent"); app.launchURL("${elsewhere.origin}/launched", true);`;
const active = '<!doctype html><script>(window.opener ?? window.top).postMessage("RAN", "*")</script>';
const files = {
	"plain.pdf": pdf(),
	"script.pdf": pdf({
		catalog: `/OpenAction ${action("JavaScript", `/JS (${script.replace(/[()\\]/g, "\\$&")})`)}`,
	}),
	"address.pdf": pdf({ catalog: `/OpenAction ${action("URI", `/URI (${elsewhere.origin}/opened)`)}` }),
	"link.pdf": pdf({
		page: `/Annots [<< /Type /Annot /Subtype /Link /Rect [0 0 600 600] /A ${action("URI", `/URI (${elsewhere.origin}/clicked)`)} >>]`,
	}),
	"disguised.pdf": active,
	"both.pdf": `%PDF-1.7\n${active}`,
};

const bundle = await build({
	stdin: {
		contents: `import { CompanyFolderBrowser } from ${JSON.stringify(join(WEB_ROOT, "src/app/views/company-folder.ts"))};
const files = ${JSON.stringify(files)};
window.ran = false;
addEventListener("message", (event) => { if (event.data === "RAN") window.ran = true; });
const reference = (path) => ({ manifestSha256: path, fileSha256: path, bytes: files[path].length, mediaType: "application/pdf", executable: false });
const entry = (path) => ({ path, kind: "file", version: "v", seq: 1, updatedAt: "2026-12-31T10:00:00Z", file: reference(path), target: null });
const client = {
	list: async () => ({ asOfSeq: 1, entries: Object.keys(files).map(entry), next: null }),
	read: async (path) => ({ asOfSeq: 1, entry: entry(path) }),
	readFilePieces: async (file, _signal, onPiece) => onPiece(new TextEncoder().encode(files[file.fileSha256]), 0, 1),
	changes: async () => ({ asOfSeq: 1, resync: false, events: [], next: { afterSeq: 1, cursor: null }, more: false }),
};
const host = document.body.appendChild(document.createElement("section"));
const signal = new AbortController().signal;
window.browser = new CompanyFolderBrowser(
	host,
	{ signal, current() {}, folder: () => client, folderHints: () => ({ close: async () => {} }) },
	() => ({ me: "me", members: [], staff: [] }),
);
await window.browser.open();
window.ready = true;`,
		resolveDir: REPOSITORY_ROOT,
		loader: "ts",
	},
	bundle: true,
	format: "esm",
	platform: "browser",
	target: "es2022",
	define: { __QORPERA_SITE_DOOR_URL__: '"./site-door/"', __QORPERA_THREE_SRC__: '""', __QORPERA_EXPLAINER_SRC__: '""' },
	external: ["*.woff2", "*.png", "*.svg"],
	write: false,
	logLevel: "silent",
});
const app = await listenLoopback(
	createServer((request, response) => {
		const { pathname } = new URL(request.url ?? "/", "http://127.0.0.1");
		const asset = pathname === "/app.js";
		response.writeHead(200, {
			...headersFor(pathname),
			"content-type": asset ? "application/javascript" : "text/html; charset=utf-8",
		});
		response.end(
			asset ? bundle.outputFiles[0].contents : '<!doctype html><script type="module" src="/app.js"></script>',
		);
	}),
);

const browser = await chromium.launch({ executablePath, headless: true });
try {
	for (const path of Object.keys(files)) {
		visits.length = 0;
		const context = await browser.newContext();
		const page = await context.newPage();
		const dialogs = { app: 0, tab: 0 };
		const refused = [];
		page.on("dialog", (dialog) => {
			dialogs.app += 1;
			void dialog.dismiss();
		});
		page.on("console", (message) => message.type() === "error" && refused.push(message.text()));
		await page.goto(app.origin);
		await page.waitForFunction(() => window.ready === true);
		await page.evaluate((name) => window.browser.reveal(name), path);
		if (path === "disguised.pdf") {
			await page.getByText("This file is named like a PDF, but it isn't one.").waitFor();
			assert.equal(await page.locator(".files-preview-actions a").count(), 0, `${path} is offered as a PDF`);
			await context.close();
			continue;
		}
		const opening = context.waitForEvent("page");
		await page.getByText("Open PDF").click();
		const tab = await opening;
		tab.on("dialog", (dialog) => {
			dialogs.tab += 1;
			void dialog.dismiss();
		});
		await tab.waitForTimeout(2000);
		assert.ok(tab.url().startsWith(`blob:${app.origin}/`), `${path}: ${tab.url()}`);
		assert.ok(
			tab.frames().some((frame) => frame.url().startsWith("chrome-extension://")),
			`${path} is not in the browser's own viewer`,
		);
		assert.equal(await tab.evaluate(() => window.opener), null, `${path} holds the app's window`);
		assert.deepEqual(visits, [], `${path} left the browser by itself`);
		if (path === "link.pdf") {
			await tab.mouse.click(700, 400);
			await tab.waitForURL(`${elsewhere.origin}/clicked`);
		}
		if (path === "script.pdf") assert.equal(dialogs.tab, 1, "the file's script did not run, so this proves nothing");
		assert.equal(dialogs.app, 0, `${path} spoke in the app's window`);
		assert.equal(page.url(), `${app.origin}/`, `${path} moved the app's window`);
		assert.equal(await page.evaluate(() => window.ran), false, `${path} ran as a page`);
		assert.equal(page.frames().length, 1, `${path} is framed in the app`);
		assert.deepEqual(refused, [], `${path}: the site's rules stand in the way`);
		await context.close();
	}
	console.log("test-web-folder-pdf-browser: PASS");
} finally {
	await browser.close();
	await app.close();
	await elsewhere.close();
}
