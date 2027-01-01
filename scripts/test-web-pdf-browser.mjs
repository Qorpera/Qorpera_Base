import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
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
function pdf({ content = SHAPE, catalog = "", page = "", box = "0 0 595 842", resources = "", more = [], trailer = "", pages = 1, kids = "3 0 R ".repeat(pages) } = {}) {
	const packed = deflateSync(Buffer.from(content, "latin1"));
	const objects = [
		`<< /Type /Catalog /Pages 2 0 R ${catalog} >>`,
		`<< /Type /Pages /Kids [${kids}] /Count ${pages} >>`,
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

const scanned = (width, height) => {
	const rows = Buffer.alloc(width * height * 3, 240);
	for (let row = 200; row < height - 200; row += 60) rows.fill(30, (row * width + 200) * 3, (row * width + width - 200) * 3);
	for (let row = 200; row < height - 200; row += 60) for (let more = 1; more < 24; more++) rows.copy(rows, (row + more) * width * 3, row * width * 3, (row + 1) * width * 3);
	return rows;
};
const image = (width, height, filter, bytes, colour = "/DeviceGray") =>
	Buffer.concat([
		Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace ${colour} /BitsPerComponent 8 /Filter /${filter} /Length ${bytes.length} >>stream\n`),
		bytes,
		Buffer.from("\nendstream"),
	]);
const claimsToBeVast = Buffer.from("ffd8ffc0000b08ffdcffdc01011100ffda0008010100003f0000ffd9", "hex");

const DENSITY = 2;
const READS = `window.pixelsOf = (canvas, ...area) => {
	const copy = document.createElement("canvas");
	const [left, top, width, height] = area.length ? area.map(Math.round) : [0, 0, canvas.width, canvas.height];
	copy.width = width;
	copy.height = height;
	const context = copy.getContext("2d");
	context.drawImage(canvas, -left, -top);
	return context.getImageData(0, 0, width, height).data;
};`;
async function darkAt(frame, x, y) {
	return frame.evaluate(([x, y]) => {
		const canvas = document.querySelector("canvas");
		const scale = canvas.width / 595;
		return window.pixelsOf(canvas, x * scale, (842 - y) * scale, 1, 1)[0] < 128;
	}, [x, y]);
}
function isSharp(density) {
	const pane = document.querySelector("[tabindex]");
	const pages = [...document.querySelectorAll('[role="group"]')].map((page) => ({ page, at: page.getBoundingClientRect() }));
	const seen = pages.filter(({ at }) => at.bottom > 1 && at.top < pane.clientHeight - 1);
	return (
		window.devicePixelRatio === density &&
		seen.length > 0 &&
		seen.every(({ page, at }) =>
			[...page.querySelectorAll("canvas")].some((canvas) => {
				const box = canvas.getBoundingClientRect();
				return (
					Math.abs(canvas.width / box.width - density) < 0.001 &&
					Math.abs(canvas.height / box.height - density) < 0.001 &&
					[canvas.style.width, canvas.style.height, canvas.style.left, canvas.style.top].every((edge) => Number.isInteger(Number.parseFloat(edge))) &&
					box.left <= Math.max(0, at.left) + 1 &&
					box.top <= Math.max(0, at.top) + 1 &&
					box.right >= Math.min(pane.clientWidth, at.right) - 1 &&
					box.bottom >= Math.min(pane.clientHeight, at.bottom) - 1
				);
			}),
		)
	);
}

const IN_THE_FRAME = (hurries) => {
	window.workers = [];
	const { Worker, HTMLCanvasElement } = window;
	window.Worker = class extends Worker {
		constructor(...from) {
			super(...from);
			window.workers.push(this);
		}
		postMessage(message, ...more) {
			super.postMessage(message, ...more);
			if (message?.guard !== "page") return;
			const { stops } = window;
			if (stops?.page === message.page && stops.times > 0) {
				stops.times -= 1;
				setTimeout(() => this.dispatchEvent(new MessageEvent("message", { data: { guard: "heavy", page: message.page } })), 1);
			}
			if (hurries && message.page === 1 && !window.hurried) {
				window.hurried = true;
				setTimeout(() => {
					document.querySelector("[tabindex]").scrollTop = document.querySelector(`[aria-label^="Page ${hurries} of"]`).offsetTop;
				}, 60);
			}
		}
	};
	const context = HTMLCanvasElement.prototype.getContext;
	HTMLCanvasElement.prototype.getContext = function getContext(kind, ...more) {
		if (window.refuses && kind === "bitmaprenderer") throw new Error("Refused");
		return context.call(this, kind, ...more);
	};
};
const crowded = Array.from({ length: 50_000 }, (_, at) => `${at % 590} ${(at * 7) % 840} 2 2 re f`).join("\n");
const packedForm = (content) => {
	const packed = deflateSync(Buffer.from(content, "latin1"));
	return Buffer.concat([Buffer.from(`<< /Length ${packed.length} /Filter /FlateDecode >>stream\n`), packed, Buffer.from("\nendstream")]);
};

const NOT_A_PDF = "This file is named like a PDF, but it isn't one.";
const DAMAGED = "This PDF is damaged and can't be shown.";
const HEAVY = "This PDF is too heavy to show here.";
const cases = {
	"plain.pdf": { bytes: pdf() },
	"danish.pdf": {
		bytes: pdf({ content: "BT /F1 90 Tf 40 500 Td (\\306r\\370 B\\345d) Tj ET" }),
		ink: 0.005,
		async uses(frame) {
			const text = frame.locator(".text").getByText("Ærø Båd");
			await text.selectText();
			assert.equal(await frame.evaluate(() => getSelection().toString().trim()), "Ærø Båd");
			assert.equal(await text.evaluate((span) => getComputedStyle(span).color), "rgba(0, 0, 0, 0)");
			const over = await text.evaluate((span) => {
				const canvas = document.querySelector("canvas");
				const page = canvas.getBoundingClientRect();
				const at = span.getBoundingClientRect();
				const scale = canvas.width / page.width;
				const data = window.pixelsOf(canvas, (at.left - page.left) * scale, (at.top - page.top) * scale, at.width * scale, at.height * scale);
				let dark = 0;
				for (let pixel = 0; pixel < data.length; pixel += 4) if (data[pixel] < 128) dark += 1;
				return (dark * 4) / data.length;
			});
			assert.ok(over > 0.1, `the text does not lie over its letters (${over})`);
			for (const density of [1, DENSITY]) {
				await frame.evaluate((value) => {
					Object.defineProperty(window, "devicePixelRatio", { configurable: true, value });
				}, density);
				await frame.waitForFunction(isSharp, density, { timeout: 10_000 });
			}
		},
	},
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
	"clipped.pdf": {
		bytes: pdf({ content: "20 w 100 300 200 200 re W S 0 0 m 595 842 l S" }),
		ink: 0.02,
		async uses(frame) {
			assert.deepEqual([await darkAt(frame, 150, 212), await darkAt(frame, 250, 354), await darkAt(frame, 500, 708)], [false, true, false]);
		},
	},
	"unstarted.pdf": {
		bytes: pdf({ content: "20 w 100 100 m 300 300 l S 400 600 l S" }),
		ink: 0.005,
		async uses(frame) {
			assert.deepEqual([await darkAt(frame, 200, 200), await darkAt(frame, 350, 450)], [true, false]);
		},
	},
	"closes.pdf": {
		bytes: pdf({ content: "20 w 100 100 m 300 300 l 500 100 l S h S" }),
		ink: 0.005,
		async uses(frame) {
			assert.deepEqual([await darkAt(frame, 400, 200), await darkAt(frame, 300, 100)], [true, false]);
		},
	},
	"script.pdf": { bytes: pdf({ catalog: `/OpenAction ${act("JavaScript", `/JS (${script.replace(/[()\\]/g, "\\$&")})`)}` }) },
	"address.pdf": { bytes: pdf({ catalog: `/OpenAction ${act("URI", `/URI (${elsewhere.origin}/opened)`)}` }) },
	"link.pdf": {
		bytes: pdf({
			page: `/Annots [<< /Type /Annot /Subtype /Link /Rect [0 0 595 842] /A ${act("URI", `/URI (${elsewhere.origin}/clicked)`)} >>]`,
		}),
	},
	"pages.pdf": {
		bytes: pdf({ pages: 1200, content: `${SHAPE} BT /F1 30 Tf 60 500 Td (Only once) Tj ET` }),
		async uses(frame) {
			await frame.getByText("1 / 1200").waitFor();
			await frame.getByText("Only the first 1000 of 1200 pages are shown here.").waitFor({ state: "attached" });
			const sharp = (density) => frame.waitForFunction(isSharp, density, { timeout: 10_000 });
			const scroll = (right, down) =>
				frame.evaluate(
					([x, y]) => {
						const pane = document.querySelector("[tabindex]");
						pane.scrollLeft += pane.clientWidth * x;
						pane.scrollTop += pane.clientHeight * y;
					},
					[right, down],
				);
			await sharp(DENSITY);
			for (let step = 0; step < 6; step++) {
				await frame.getByRole("button", { name: "Larger" }).click();
				await sharp(DENSITY);
				await scroll(0.7, 0.9);
				await sharp(DENSITY);
			}
			assert.equal(await frame.getByRole("button", { name: "Larger" }).isDisabled(), true);
			const pixels = await frame.evaluate(() => [...document.querySelectorAll("canvas")].map(({ width, height }) => width * height));
			assert.ok(Math.max(...pixels) <= 16_777_216, `a picture has ${Math.max(...pixels)} pixels`);
			assert.ok(pixels.reduce((sum, each) => sum + each, 0) <= 3 * 8_500_000 + 16_777_216, `${pixels} pixels are held`);
			for (let step = 0; step < 6; step++) await frame.getByRole("button", { name: "Smaller" }).click();
			await sharp(DENSITY);
			for (const at of [5, 9, 13, 17, 1]) {
				await frame.evaluate((page) => {
					document.querySelector("[tabindex]").scrollTop = document.querySelector(`[aria-label^="Page ${page} of"]`).offsetTop;
				}, at);
				await frame.waitForFunction((page) => document.querySelector(`[aria-label^="Page ${page} of"] canvas`), at);
			}
			assert.ok((await frame.evaluate(() => document.querySelectorAll('[role="group"]:has(canvas)').length)) <= 3, "too many pages are held as pictures");
			await frame.waitForFunction(() => document.querySelector('[role="group"]').textContent.includes("Only once"));
			assert.equal((await frame.evaluate(() => document.querySelector('[role="group"]').textContent)).split("Only once").length, 2);
			await frame.waitForFunction(() => document.querySelector('[aria-label^="Page 150 of"]').textContent.includes("Only once"), null, { timeout: 20_000 });
			await frame.evaluate(() => {
				const scrolled = document.querySelector("[tabindex]");
				scrolled.scrollTop = scrolled.scrollHeight;
			});
			await frame.getByText("1000 / 1200").waitFor();
			await frame.waitForFunction(() => document.querySelector('[aria-label^="Page 1000 of 1200"] canvas'));
		},
	},
	"second.pdf": {
		bytes: pdf({
			content: `${SHAPE} BT /F1 30 Tf 60 500 Td (Kept) Tj ET`,
			pages: 2,
			kids: "3 0 R 15 0 R",
			more: [
				...nested,
				form("0 0 m 9 9 l S "),
				"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 16 0 R /Resources << /XObject << /X 6 0 R >> >> >>",
				form("/X Do"),
			],
		}),
		incomplete: true,
		async uses(frame) {
			await frame.waitForFunction(isSharp, DENSITY);
			assert.equal(await frame.evaluate(() => document.querySelectorAll('[role="group"] canvas').length), 1);
			await frame.locator(".text").getByText("Kept").waitFor();
		},
	},
	"stopped.pdf": {
		bytes: pdf({ pages: 3 }),
		async uses(frame) {
			const larger = () => frame.getByRole("button", { name: "Larger" }).click();
			const note = frame.getByText("Parts of this PDF could not be drawn.");
			const started = () => frame.evaluate(() => window.workers.length / 2);
			const page = (number) => frame.evaluate((n) => void (document.querySelector("[tabindex]").scrollTop = document.querySelector(`[aria-label^="Page ${n} of"]`).offsetTop), number);
			await frame.waitForFunction(isSharp, DENSITY);
			await frame.evaluate(() => (window.stops = { page: 1, times: 1 }));
			await larger();
			await frame.waitForFunction(() => window.stops.times === 0);
			await frame.waitForFunction(isSharp, DENSITY, { timeout: 10_000 });
			assert.deepEqual([await note.isVisible(), await started()], [false, 2]);

			await frame.evaluate(() => (window.refuses = true));
			await larger();
			await note.waitFor();
			await frame.waitForFunction(() => {
				const canvas = document.querySelector('[role="group"] canvas');
				return canvas.getBoundingClientRect().width > 0 && canvas.width > 0;
			});
			await frame.evaluate(() => (window.refuses = false));

			await frame.evaluate(() => (window.stops = { page: 3, times: Number.POSITIVE_INFINITY }));
			const before = await started();
			await page(3);
			await frame.waitForTimeout(3_000);
			assert.equal(await started(), before + 2, "a page that is too heavy is not tried once more and no oftener");
			assert.equal(await frame.evaluate(() => document.querySelectorAll('[aria-label^="Page 3 of"] canvas').length), 0);
			await page(1);
			await frame.waitForFunction(isSharp, DENSITY, { timeout: 10_000 });
		},
	},
	"neighbours.pdf": {
		bytes: pdf({
			pages: 2,
			content: crowded,
			kids: "3 0 R 6 0 R",
			more: ["<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 7 0 R /Resources << >> >>", packedForm(crowded)],
		}),
		hurries: 2,
		async uses(frame) {
			await frame.waitForFunction(isSharp, DENSITY, { timeout: 20_000 });
			assert.ok((await frame.evaluate(() => document.querySelectorAll('[aria-label^="Page 2 of"] canvas').length)) > 0);
			assert.equal(await frame.getByText("Parts of this PDF could not be drawn.").isVisible(), false);
			assert.equal(await frame.evaluate(() => window.workers.length), 2, "a page was stopped for what the one before it took");
		},
	},
	"scan.pdf": {
		bytes: pdf({
			content: "q 595 0 0 842 0 0 cm /I Do Q",
			resources: "/XObject << /I 6 0 R >>",
			more: [image(2480, 3508, "FlateDecode", deflateSync(scanned(2480, 3508)), "/DeviceRGB")],
		}),
		async uses(frame) {
			for (let step = 0; step < 4; step++) {
				await frame.waitForFunction(isSharp, DENSITY, { timeout: 10_000 });
				await frame.getByRole("button", { name: "Larger" }).click();
			}
			await frame.waitForFunction(isSharp, DENSITY, { timeout: 10_000 });
		},
	},
	"leaves.pdf": { bytes: pdf(), ends: (frame) => frame.evaluate(() => void setTimeout(() => location.assign("about:blank"))) },
	"repeats.pdf": { bytes: pdf(), ends: (frame) => frame.evaluate(() => parent.postMessage({ type: "ready" }, "*")) },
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
	"unpacks.pdf": { bytes: pdf({ content: " ".repeat(500_000_000) }), says: HEAVY },
	"flood.pdf": { bytes: pdf({ content: "0 0 m 1 1 l S\n".repeat(30_000_000) }), says: HEAVY },
	"endless.pdf": {
		bytes: pdf({ content: "/X Do", resources: "/XObject << /X 6 0 R >>", more: [...nested, form("0 0 m 9 9 l S ")] }),
		says: HEAVY,
	},
};
const only = process.argv.slice(2);
const ON_A_PHONE = new Set(["plain.pdf", "scan.pdf", "crowd.pdf", "flood.pdf", "unpacks.pdf", "endless.pdf"]);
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

const MOST_MB = {
	"plain.pdf": [338, 552],
	"danish.pdf": [366, 614],
	"field.pdf": [340, 587],
	"fields.pdf": [357, 607],
	"clipped.pdf": [335, 586],
	"unstarted.pdf": [337, 586],
	"closes.pdf": [337, 585],
	"script.pdf": [333, 586],
	"address.pdf": [334, 585],
	"link.pdf": [338, 586],
	"pages.pdf": [525, 1034],
	"second.pdf": [549, 796],
	"stopped.pdf": [397, 682],
	"neighbours.pdf": [662, 934],
	"scan.pdf": [429, 746],
	"leaves.pdf": [339, 586],
	"repeats.pdf": [337, 586],
	"vast.pdf": [317, 557],
	"lies.pdf": [333, 586],
	"crowd.pdf": [356, 612],
	"locked.pdf": [278, 450],
	"disguised.pdf": [249, 396],
	"both.pdf": [281, 450],
	"unpacks.pdf": [402, 603],
	"flood.pdf": [399, 603],
	"endless.pdf": [505, 697],
	"plain.pdf small": [261, 456],
	"scan.pdf small": [349, 525],
	"crowd.pdf small": [289, 481],
	"unpacks.pdf small": [343, 523],
	"flood.pdf small": [340, 523],
	"endless.pdf small": [406, 586],
};
const HEADED = process.env.QORPERA_WEB_TEST_HEADED === "1";
const MEASURED = engine === "webkit" && process.platform === "linux";
const pages = () =>
	MEASURED
		? readdirSync("/proc").filter((id) => {
				try {
					return /^\d+$/.test(id) && /(?:WebKit|WPE)WebProcess/.test(readFileSync(`/proc/${id}/cmdline`, "latin1"));
				} catch {
					return false;
				}
			})
		: [];
const peakOf = (ids) =>
	Math.max(0, ...ids.map((id) => Number(/VmHWM:\s+(\d+)/.exec(readFileSync(`/proc/${id}/status`, "latin1"))?.[1] ?? 0) / 1024));

const browser = await playwright[engine].launch({
	executablePath,
	headless: process.env.QORPERA_WEB_TEST_HEADED !== "1",
	args: engine === "chromium" ? [`--force-device-scale-factor=${DENSITY}`] : [],
	firefoxUserPrefs: engine === "firefox" ? { "layout.css.devPixelsPerPx": String(DENSITY) } : undefined,
});
try {
	for (const [name, small] of [...names.map((each) => [each, false]), ...names.filter((each) => ON_A_PHONE.has(each)).map((each) => [each, true])]) {
		const { says, uses, ends, hurries = 0, incomplete = false, ink = 0.05 } = cases[name];
		visits.length = asked.length = 0;
		const before = new Set(pages());
		const context = await browser.newContext({ viewport: small ? { width: 390, height: 844 } : { width: 900, height: 900 }, deviceScaleFactor: DENSITY });
		if (small) await context.addInitScript(() => Object.defineProperty(navigator, "deviceMemory", { value: 2 }));
		await context.addInitScript(IN_THE_FRAME, hurries);
		const page = await context.newPage();
		const met = { dialogs: 0, tabs: 0, refused: [] };
		page.on("dialog", (dialog) => {
			met.dialogs += 1;
			void dialog.dismiss();
		});
		page.on("console", (message) => /content.security.policy/i.test(message.text()) && /blocked|refused|violat/i.test(message.text()) && !message.text().includes(`${elsewhere.origin}/asked`) && met.refused.push(message.text()));
		await page.goto(app.origin);
		await page.waitForFunction(() => window.ready === true);
		context.on("page", () => (met.tabs += 1));
		const mine = () => pages().filter((id) => !before.has(id));
		const alone = Math.round(peakOf(mine()));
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
			await frame.evaluate(READS);
			const drawn = await (await frame.waitForSelector("canvas", { timeout: 45_000 })).evaluate((canvas) => {
				const data = window.pixelsOf(canvas);
				let dark = 0;
				for (let at = 0; at < data.length; at += 4) if (data[at] < 128) dark += 1;
				return { pixels: canvas.width * canvas.height, ink: (dark * 4) / data.length };
			});
			took = Date.now() - began;
			assert.ok(drawn.ink >= ink, `${name}: the page is blank (${drawn.ink})`);
			assert.ok(drawn.pixels <= 16_777_216, `${name}: ${drawn.pixels} pixels`);
			if (incomplete) await frame.getByText("Parts of this PDF could not be drawn.").waitFor();
			else assert.equal(await frame.getByText("Parts of this PDF could not be drawn.").isVisible(), false, name);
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
			const probed = page.waitForEvent("console", (message) => message.text() === "probed");
			await frame.evaluate(() => console.log("probed"));
			await probed;
			met.refused.length = 0;
			await page.waitForTimeout(200);
			if (uses && !small) await uses(frame);
			await page.waitForTimeout(200);
			if (ends) {
				await ends(frame);
				await page.getByText("What shows a PDF could not be loaded just now.").waitFor();
				assert.equal(await page.locator("iframe").count(), 0, `${name}: its frame is still there`);
			} else {
				await page.locator("iframe").click({ position: { x: 200, y: 300 } });
				await page.waitForTimeout(700);
				await page.keyboard.press("Escape");
				await page.locator("iframe").waitFor({ state: "detached" });
			}
		}
		assert.deepEqual(visits, [], `${name} reached another site`);
		assert.deepEqual(met, { dialogs: 0, tabs: 0, refused: [] }, name);
		assert.equal(page.url(), `${app.origin}/`, `${name} moved the app's window`);
		assert.equal(await page.evaluate(() => window.ran), false, `${name} ran as a page`);
		const stalled = Math.round(await page.evaluate(() => window.stalled));
		assert.ok(stalled < 3_000, `${name} stopped the app for ${stalled} ms`);
		const peak = Math.round(peakOf(mine()));
		if (MEASURED) {
			assert.ok(alone > 0, "no web process of this page was found, so its memory was not measured");
			const most = MOST_MB[small ? `${name} small` : name]?.[HEADED ? 0 : 1];
			if (process.env.QORPERA_WEB_TEST_PEAKS !== "print")
				assert.ok(peak <= 1.2 * most, `${name}: the app and the PDF took ${peak} MB, measured before: ${most}`);
		}
		const own = asked.filter(({ pathname }) => !pathname.startsWith("/file/")).map(({ pathname }) => pathname);
		console.log(`${engine} ${name}${small ? " on a small device" : ""}: ${says ? "refused" : "shown"} in ${took} ms, the app waited ${stalled} ms at most, ${own.length} files of ours${peak ? `, ${alone} MB before, ${peak} MB at most` : ""}`);
		await context.close();
	}
	console.log("test-web-pdf-browser: PASS");
} finally {
	await browser.close();
	await app.close();
	await elsewhere.close();
}
