import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { build } from "esbuild";
import * as playwright from "playwright-core";
import { bundleOptions, pdfAssets } from "../packages/web/scripts/bundle.mjs";
import {
	listenLoopback,
	loadHeadersMatcher,
	REPOSITORY_ROOT,
	requireTestBrowser,
	WEB_ROOT,
} from "./lib/web-browser-harness.mjs";

const executablePath = requireTestBrowser();
const engine = process.env.QORPERA_WEB_TEST_ENGINE ?? "chromium";
const headersFor = await loadHeadersMatcher();
const assets = pdfAssets({ root: WEB_ROOT });

const visits = [];
const elsewhere = await listenLoopback(
	createServer((request, response) => {
		visits.push(request.url);
		response.end("elsewhere");
	}),
);

const SHAPE = "0 0 0 rg 60 60 400 300 re f";
const FONT = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
function pdf({ content = SHAPE, catalog = "", page = "", box = "0 0 595 842", resources = "", more = [], trailer = "", pages = 1 } = {}) {
	const packed = deflateSync(Buffer.from(content, "latin1"));
	const objects = [
		`<< /Type /Catalog /Pages 2 0 R ${catalog} >>`,
		`<< /Type /Pages /Kids [${"3 0 R ".repeat(pages)}] /Count ${pages} >>`,
		`<< /Type /Page /Parent 2 0 R /MediaBox [${box}] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> ${resources} >> ${page} >>`,
		Buffer.concat([Buffer.from(`<< /Length ${packed.length} /Filter /FlateDecode >>stream\n`), packed, Buffer.from("\nendstream")]),
		FONT,
		...more,
	].map((object) => (typeof object === "string" ? Buffer.from(object, "latin1") : object));
	const parts = [Buffer.from("%PDF-1.7\n")];
	let at = parts[0].length;
	const offsets = objects.map((object, index) => {
		const offset = at;
		const whole = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), object, Buffer.from("\nendobj\n")]);
		parts.push(whole);
		at += whole.length;
		return `${String(offset).padStart(10, "0")} 00000 n \n`;
	});
	const size = objects.length + 1;
	parts.push(Buffer.from(`xref\n0 ${size}\n0000000000 65535 f \n${offsets.join("")}trailer << /Size ${size} /Root 1 0 R ${trailer} >>\nstartxref\n${at}\n%%EOF\n`));
	return Buffer.concat(parts);
}
const act = (kind, entry) => `<< /S /${kind} ${entry} >>`;
const script = `app.alert("from the file"); this.submitForm("${elsewhere.origin}/sent"); app.launchURL("${elsewhere.origin}/launched", true);`;
const active = '<!doctype html><script>parent.postMessage("RAN", "*")</script>';
const form = (content, resources = "") =>
	`<< /Type /XObject /Subtype /Form /BBox [0 0 595 842] /Resources << ${resources} >> /Length ${content.length} >>stream\n${content}\nendstream`;
const nested = Array.from({ length: 8 }, (_, depth) => form("/X Do ".repeat(20), `/XObject << /X ${7 + depth} 0 R >>`));

const image = (width, height, filter, bytes) =>
	Buffer.concat([
		Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /${filter} /Length ${bytes.length} >>stream\n`),
		bytes,
		Buffer.from("\nendstream"),
	]);
const claimsToBeVast = Buffer.from("ffd8ffc0000b08ffdcffdc01011100ffda0008010100003f0000ffd9", "hex");

const NOT_A_PDF = "This file is named like a PDF, but it isn't one.";
const DAMAGED = "This PDF is damaged and can't be shown.";
const HEAVY = "This PDF is too heavy to show here.";
const cases = {
	"plain.pdf": { bytes: pdf() },
	"danish.pdf": { bytes: pdf({ content: "BT /F1 90 Tf 40 500 Td (\xc6r\xf8 B\xe5d) Tj ET" }), text: "Ærø Båd", ink: 0.005 },
	"field.pdf": {
		bytes: pdf({
			content: "",
			catalog: "/AcroForm << /Fields [6 0 R] >>",
			page: "/Annots [6 0 R]",
			more: [
				"<< /Type /Annot /Subtype /Widget /FT /Tx /T (a) /V (x) /DA (/F1 9 Tf) /F 4 /P 3 0 R /Rect [60 60 460 360] /AP << /N 7 0 R >> >>",
				form("0 0 595 842 re f"),
			],
		}),
	},
	"fields.pdf": {
		bytes: pdf({
			catalog: "/AcroForm << /Fields [6 0 R 9 0 R 12 0 R] >>",
			page: "/Annots [6 0 R 9 0 R 12 0 R]",
			more: ["Helvetica", "Arial", "ArialMT"].flatMap((name, index) => [
				`<< /Type /Annot /Subtype /Widget /FT /Tx /T (${name}) /V (x) /F 4 /P 3 0 R /Rect [60 ${400 + index * 100} 460 ${490 + index * 100}] /AP << /N ${7 + index * 3} 0 R >> >>`,
				form("BT /F 60 Tf 9 9 Td (Filled) Tj ET", `/Font << /F ${8 + index * 3} 0 R >>`),
				FONT.replace("Helvetica", name),
			]),
		}),
	},
	"script.pdf": { bytes: pdf({ catalog: `/OpenAction ${act("JavaScript", `/JS (${script.replace(/[()\\]/g, "\\$&")})`)}` }) },
	"address.pdf": { bytes: pdf({ catalog: `/OpenAction ${act("URI", `/URI (${elsewhere.origin}/opened)`)}` }) },
	"link.pdf": {
		bytes: pdf({
			page: `/Annots [<< /Type /Annot /Subtype /Link /Rect [0 0 595 842] /A ${act("URI", `/URI (${elsewhere.origin}/clicked)`)} >>]`,
		}),
	},
	"pages.pdf": {
		bytes: pdf({ pages: 1200 }),
		async uses(frame) {
			await frame.getByText("1 / 1200").waitFor();
			await frame.getByText("Only the first 1000 of 1200 pages are shown here.").waitFor({ state: "attached" });
			const width = () => frame.evaluate(() => document.querySelector("canvas").width);
			const small = await width();
			await frame.getByRole("button", { name: "Larger" }).click();
			await frame.waitForFunction((was) => document.querySelector("canvas")?.width > was * 1.4, small);
			for (let times = 0; times < 5; times++) await frame.getByRole("button", { name: "Larger" }).click();
			await frame.waitForFunction((was) => document.querySelector("canvas")?.width > was * 4.1, small);
			const pixels = await frame.evaluate(() => Math.max(...[...document.querySelectorAll("canvas")].map(({ width, height }) => width * height)));
			assert.ok(pixels <= 16_777_216, `a page is ${pixels} pixels when it is largest`);
			assert.equal(await frame.getByRole("button", { name: "Larger" }).isDisabled(), true);
			for (let times = 0; times < 6; times++) await frame.getByRole("button", { name: "Smaller" }).click();
			for (const at of [5, 9, 13, 17]) {
				await frame.evaluate((page) => {
					document.querySelector("[tabindex]").scrollTop = document.querySelector(`[aria-label^="Page ${page} of"]`).offsetTop;
				}, at);
				await frame.waitForFunction((page) => document.querySelector(`[aria-label^="Page ${page} of"] canvas`), at);
			}
			assert.ok((await frame.evaluate(() => document.querySelectorAll("canvas").length)) <= 5, "too many pages are held as pictures");
			await frame.evaluate(() => {
				const scrolled = document.querySelector("[tabindex]");
				scrolled.scrollTop = scrolled.scrollHeight;
			});
			await frame.getByText("1000 / 1200").waitFor();
			await frame.waitForFunction(() => document.querySelector('[aria-label^="Page 1000 of 1200"] canvas'));
		},
	},
	"vast.pdf": { bytes: pdf({ box: "0 0 2000000 2000000" }), ink: 0 },
	"lies.pdf": {
		bytes: pdf({ content: `q 9 0 0 9 0 0 cm /I Do Q ${SHAPE}`, resources: "/XObject << /I 6 0 R >>", more: [image(100, 100, "DCTDecode", claimsToBeVast)] }),
		incomplete: true,
	},
	"crowd.pdf": {
		bytes: pdf({
			content: `${Array.from({ length: 30 }, (_, n) => `/I${n} Do`).join(" ")} ${SHAPE}`,
			resources: `/XObject << ${Array.from({ length: 30 }, (_, n) => `/I${n} ${6 + n} 0 R`).join(" ")} >>`,
			more: Array.from({ length: 30 }, () => image(12_000, 12_000, "FlateDecode", deflateSync(Buffer.alloc(144_000_000)))),
		}),
		incomplete: true,
	},
	"locked.pdf": {
		bytes: pdf({ more: [`<< /Filter /Standard /V 1 /R 2 /P -4 /O <${"ab".repeat(32)}> /U <${"cd".repeat(32)}> >>`], trailer: "/Encrypt 6 0 R /ID [<01> <01>]" }),
		says: "This PDF asks for a password.",
	},
	"disguised.pdf": { bytes: Buffer.from(active), says: NOT_A_PDF },
	"both.pdf": { bytes: Buffer.from(`%PDF-1.7\n${active}`), says: DAMAGED },
	"flood.pdf": { bytes: pdf({ content: "0 0 m 1 1 l S\n".repeat(30_000_000) }), says: HEAVY },
	"endless.pdf": {
		bytes: pdf({ content: "/X Do", resources: "/XObject << /X 6 0 R >>", more: [...nested, form("0 0 m 9 9 l S ")] }),
		says: HEAVY,
	},
};
const only = process.argv.slice(2);
const names = Object.keys(cases).filter((name) => !only.length || only.includes(name));

const { app: options } = bundleOptions({ root: WEB_ROOT, outdir: join(WEB_ROOT, "dist-pdf-test"), define: {} });
const bundle = await build({
	stdin: {
		contents: `import { CompanyFolderBrowser } from ${JSON.stringify(join(WEB_ROOT, "src/app/views/company-folder.ts"))};
const names = ${JSON.stringify(names)};
window.ran = false;
window.stalled = 0;
let last = performance.now();
setInterval(() => { const now = performance.now(); window.stalled = Math.max(window.stalled, now - last); last = now; }, 20);
addEventListener("message", (event) => { if (event.data === "RAN") window.ran = true; });
const sizes = await (await fetch("/sizes")).json();
const reference = (path) => ({ manifestSha256: path, fileSha256: path, bytes: sizes[path], mediaType: "application/pdf", executable: false });
const entry = (path) => ({ path, kind: "file", version: "v", seq: 1, updatedAt: "2026-12-31T10:00:00Z", file: reference(path), target: null });
const client = {
	list: async () => ({ asOfSeq: 1, entries: names.map(entry), next: null }),
	read: async (path) => ({ asOfSeq: 1, entry: entry(path) }),
	readFilePieces: async (file, signal, onPiece) => onPiece(new Uint8Array(await (await fetch("/file/" + file.fileSha256, { signal })).arrayBuffer()), 0, 1),
	changes: async () => ({ asOfSeq: 1, resync: false, events: [], next: { afterSeq: 1, cursor: null }, more: false }),
};
const host = document.body.appendChild(document.createElement("section"));
window.browser = new CompanyFolderBrowser(
	host,
	{ signal: new AbortController().signal, current() {}, folder: () => client, folderHints: () => ({ close: async () => {} }) },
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
	define: options.define,
	external: options.external,
	write: false,
	logLevel: "silent",
});
const styles = await build({
	...options,
	entryPoints: options.entryPoints.filter(({ in: from }) => from.endsWith(".css")),
	metafile: false,
	plugins: options.plugins.filter(({ name }) => name !== "member-authority-boundary"),
	sourcemap: false,
	write: false,
	logLevel: "silent",
});
const served = new Map([
	["/", ["text/html; charset=utf-8", '<!doctype html><link rel="stylesheet" href="/app.css"><script type="module" src="/app.js"></script>']],
	["/app.css", ["text/css", styles.outputFiles.map(({ text }) => text).join("\n")]],
	["/app.js", ["application/javascript", bundle.outputFiles[0].contents]],
	["/sizes", ["application/json", JSON.stringify(Object.fromEntries(names.map((name) => [name, cases[name].bytes.length])))]],
	["/pdf-preview/", ["text/html; charset=utf-8", assets.html]],
	...assets.files.map(({ file, bytes }) => [`/${file}`, [file.endsWith(".js") ? "application/javascript" : "application/octet-stream", bytes]]),
	...names.map((name) => [`/file/${name}`, ["application/octet-stream", cases[name].bytes]]),
]);
const asked = [];
const app = await listenLoopback(
	createServer((request, response) => {
		const { pathname } = new URL(request.url ?? "/", "http://127.0.0.1");
		const [type, body] = served.get(pathname) ?? [];
		asked.push({ pathname, by: request.headers["sec-fetch-dest"], origin: request.headers.origin });
		response.writeHead(body === undefined ? 404 : 200, { ...headersFor(pathname), ...(type ? { "content-type": type } : {}) });
		response.end(body);
	}),
);

const browser = await playwright[engine].launch({ executablePath, headless: process.env.QORPERA_WEB_TEST_HEADED !== "1" });
try {
	for (const name of names) {
		const { says, text, uses, incomplete = false, ink = 0.05 } = cases[name];
		visits.length = asked.length = 0;
		const context = await browser.newContext({ viewport: { width: 900, height: 900 } });
		const page = await context.newPage();
		const met = { dialogs: 0, tabs: 0, refused: [] };
		page.on("dialog", (dialog) => {
			met.dialogs += 1;
			void dialog.dismiss();
		});
		page.on("console", (message) => /content.security.policy/i.test(message.text()) && /blocked|refused|violat/i.test(message.text()) && met.refused.push(message.text()));
		await page.goto(app.origin);
		await page.waitForFunction(() => window.ready === true);
		context.on("page", () => (met.tabs += 1));
		const began = Date.now();
		await page.evaluate((path) => window.browser.reveal(path), name);
		await page.getByText("Download", { exact: true }).waitFor();
		let took;
		if (says) {
			await page.getByText(says).waitFor({ timeout: 45_000 });
			took = Date.now() - began;
			assert.equal(await page.locator("iframe").count(), 0, `${name}: its frame is still there`);
		} else {
			await page.waitForFunction(() => document.querySelector(".pdf-view")?.dataset.opened === "true");
			const frame = page.frames().find((each) => each.url() === `${app.origin}/pdf-preview/`);
			const drawn = await (await frame.waitForSelector("canvas", { timeout: 45_000 })).evaluate((canvas) => {
				const { data } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
				let dark = 0;
				for (let at = 0; at < data.length; at += 4) if (data[at] < 128) dark += 1;
				return { pixels: canvas.width * canvas.height, ink: (dark * 4) / data.length };
			});
			took = Date.now() - began;
			assert.ok(drawn.ink >= ink, `${name}: the page is blank (${drawn.ink})`);
			assert.ok(drawn.pixels <= 16_777_216, `${name}: ${drawn.pixels} pixels`);
			assert.equal(await frame.getByText("Parts of this PDF could not be drawn.").isVisible(), incomplete, name);
			if (text) await frame.waitForSelector(`[aria-label*="${text}"]`);
			assert.deepEqual(
				await frame.evaluate(async () => {
					const may = (what) => {
						try {
							what();
							return true;
						} catch {
							return false;
						}
					};
					const evaluates = await new Promise((done) => setTimeout(() => done(may(() => (0, eval)("1")))));
					return {
						origin: window.origin,
						storage: may(() => localStorage.length),
						app: may(() => parent.document.title),
						evaluates,
						links: document.querySelectorAll("a, input, textarea, select, form, iframe, embed, object, img, link, style").length,
					};
				}),
				{ origin: "null", storage: false, app: false, evaluates: false, links: 0 },
			);
			const fetched = await frame.evaluate((url) => fetch(url, { mode: "no-cors" }).then(() => true, () => false), `${elsewhere.origin}/asked`);
			assert.equal(fetched, false, `${name}: the frame can send`);
			await page.waitForTimeout(200);
			if (uses) await uses(frame);
			await page.waitForTimeout(200);
			await page.waitForTimeout(200);
			met.refused.length = 0;
			await page.locator("iframe").click({ position: { x: 400, y: 400 } });
			await page.waitForTimeout(700);
		}
		assert.deepEqual(visits, [], `${name} reached another site`);
		assert.deepEqual(met, { dialogs: 0, tabs: 0, refused: [] }, name);
		assert.equal(page.url(), `${app.origin}/`, `${name} moved the app's window`);
		assert.equal(await page.evaluate(() => window.ran), false, `${name} ran as a page`);
		const stalled = Math.round(await page.evaluate(() => window.stalled));
		assert.ok(stalled < 3_000, `${name} stopped the app for ${stalled} ms`);
		const own = asked.filter(({ pathname }) => !pathname.startsWith("/file/")).map(({ pathname }) => pathname);
		console.log(`${engine} ${name}: ${says ? "refused" : "shown"} in ${took} ms, the app waited ${stalled} ms at most, ${own.length} files of ours`);
		await context.close();
	}
	console.log("test-web-pdf-browser: PASS");
} finally {
	await browser.close();
	await app.close();
	await elsewhere.close();
}
