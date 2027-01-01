import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { build } from "esbuild";
import * as playwright from "playwright-core";
import { listenLoopback, REPOSITORY_ROOT, requireTestBrowser, WEB_ROOT } from "./lib/web-browser-harness.mjs";

const executablePath = requireTestBrowser();
const engine = process.env.QORPERA_WEB_TEST_ENGINE ?? "chromium";
const SEED = Number(process.env.QORPERA_PDF_STROKES_SEED ?? 20270101);
const FILES = Number(process.env.QORPERA_PDF_STROKES_FILES ?? 20);
const PAGES = 100;
const SIDE = 200;
// WHY: a browser sets the soft edge of a long path in quarters, and edges that lie on each other get darker one by one, so
// single pixels may differ by much. A line too many or too few differs along its length, in the open of one drawing or in
// a busy place. In the open of both drawings nothing may differ. Right ones have 17 busy pixels and 1 lone one at most.
const LONE = { apart: 96, pixels: 4 };
const BUSY = { apart: 72, pixels: 24 };
const BEYOND = "9".repeat(45);
const STROKES = join(WEB_ROOT, "src/pdf-frame/strokes.ts");

function random(seed) {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
	};
}

function pageOf(next) {
	const some = (list) => list[Math.floor(next() * list.length)];
	const upTo = (most) => Math.floor(next() * most) + 1;
	const at = () => `${(next() * 240 - 20).toFixed(1)} ${(next() * 240 - 20).toFixed(1)}`;
	const colour = () => some(["1 0 0", "0 0 1", "0 0.5 0", "0 0 0", "0.8 0 0.8"]);
	const more = () =>
		some([() => `${at()} l`, () => `${at()} l`, () => `${at()} ${at()} ${at()} c`, () => `${at()} ${at()} v`, () => `${at()} ${at()} y`])();
	const rect = () => `${at()} ${(next() * 160 - 60).toFixed(1)} ${(next() * 160 - 60).toFixed(1)} re`;
	const line = () => `${at()} m ${at()} l`;
	const whole = () => some([line, line, rect, () => `${at()} m ${Array.from({ length: upTo(4) }, more).join(" ")}`, () => `${line()} ${line()}`, () => `${line()} ${more()} h`])();
	const path = () =>
		some([
			...Array(20).fill(whole),
			() => `${at()} m ${Array.from({ length: upTo(4) }, more).join(" ")}`,
			() => `${line()} ${line()}`,
			rect,
			() => `${line()} ${more()} h`,
			() => `${line()} h ${more()}`,
			() => more(),
			() => "h",
			() => `${at()} m`,
			() => `h ${line()}`,
			() => `${line()} ${at()} m`,
			() => `${rect()} ${more()}`,
			() => `${at()} m h`,
			() => ((point) => `${point} m ${point} l`)(at()),
			() => ((point) => `${line()} ${point} m ${point} l h`)(at()),
			() => "",
			() => `${BEYOND} ${BEYOND} m ${more()}`,
		])();
	const strokes = () => Array.from({ length: upTo(12) }, () => `${path()} ${some(["S", "S", "S", "S", "S", "s"])}`).join("\n");
	const inside = [
		strokes,
		strokes,
		strokes,
		strokes,
		() => `${path()} ${some(["W", "W*"])} ${some(["S", "S", "n", "f", "B"])}`,
		() => `${some(["W", "W*"])} ${some(["3 w", "1 0 0 RG", "q Q"])} ${strokes()}`,
		() => `${path()} ${some(["f", "f*", "B", "B*", "b", "n"])}`,
		() => `${some([0, 0.3, 1, 2, 5, 12])} w`,
		// WHY: joining no dashes is caution: without that rule only a few pixels at their ends differ, and this test passes.
		() => `${some(["[] 0", "[6 3] 0", "[2 4 8] 3", "[0 7] 0"])} d`,
		() => `${some([0, 1, 2])} J ${some([0, 1, 2])} j ${some([1, 4, 10])} M`,
		() => `${colour()} ${some(["RG", "RG", "rg"])}`,
		() => `${some([0, 0.2, 0.4])} ${some(["G", "g"])}`,
		() => `${some(["0 1 1 0 K", "1 0 0 0 K"])}`,
		() => `/${some(["Opaque", "Opaque", "Normal", "Half", "Multiply", "Mask"])} gs`,
		() => `/Half gs 12 w ${strokes()}`,
		() => `/Pattern CS /${some(["Tiles", "Shade"])} SCN`,
		() => `${some(["0.7 0 0 0.7 20 20", "1 0.2 -0.2 1 10 0", "1.3 0 0 0.6 0 40", "-1 0 0 1 200 0"])} cm`,
		() => `/${some(["Form", "Group"])} Do`,
		() => `/Span BMC ${strokes()} EMC`,
	];
	const steps = (most, depth) =>
		Array.from({ length: upTo(most) }, () =>
			depth < 3 && next() < 0.15 ? `q\n${steps(6, depth + 1)}\nQ` : some(inside)(),
		).join("\n");
	return `2 w\n${strokes()}\n${steps(10, 0)}`;
}

const SHOWN = [
	["100 100 60 60 re W S 0 0 m 200 200 l S", "a clip that waits"],
	["20 20 m 90 30 l S 150 180 l S", "a path that does not start itself"],
	["20 20 m 90 30 l 90 90 l S h S", "a path that only closes"],
	[`20 20 m 90 30 l S ${BEYOND} ${BEYOND} m 150 180 l S`, "a start out of bounds"],
	["2 J 20 w 20 20 m 90 30 l S 150 150 m h S", "a point that is closed"],
];

function pdf(contents) {
	const stream = (bytes, entry = "") => `<< ${entry} /Length ${Buffer.byteLength(bytes, "latin1")} >>stream\n${bytes}\nendstream`;
	const form = (bytes, entry = "") => stream(bytes, `/Type /XObject /Subtype /Form /BBox [0 0 200 200] /Resources << >> ${entry}`);
	const marks = "1 0 0 RG 4 w 10 10 m 190 60 l S 190 60 m 20 150 l S 30 30 90 90 re S";
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		`<< /Type /Pages /Kids [${contents.map((_, index) => `${10 + 2 * index} 0 R`).join(" ")}] /Count ${contents.length} >>`,
		`<< /XObject << /Form 4 0 R /Group 5 0 R >> /Pattern << /Tiles 6 0 R /Shade 7 0 R >> /ExtGState << /Opaque << /CA 1 >> /Normal << /BM /Normal >> /Half << /CA 0.4 >> /Multiply << /BM /Multiply >> /Mask << /SMask << /Type /Mask /S /Luminosity /G 8 0 R >> >> >> >>`,
		form(marks),
		form(marks, "/Group << /S /Transparency /I true /K true >>"),
		stream("0 0 1 rg 0 0 4 4 re f", "/Type /Pattern /PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 8 8] /XStep 8 /YStep 8 /Resources << >>"),
		"<< /Type /Pattern /PatternType 2 /Shading << /ShadingType 2 /ColorSpace /DeviceRGB /Coords [0 0 200 200] /Extend [true true] /Function << /FunctionType 2 /Domain [0 1] /C0 [1 0 0] /C1 [0 0 1] /N 1 >> >> >>",
		form("0.6 g 0 0 200 200 re f", "/Group << /S /Transparency /CS /DeviceGray >>"),
		"<< >>",
		...contents.flatMap((content, index) => [
			`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${SIDE} ${SIDE}] /Contents ${11 + 2 * index} 0 R /Resources 3 0 R >>`,
			stream(content),
		]),
	];
	let body = "%PDF-1.7\n";
	const offsets = objects.map((object, index) => {
		const offset = body.length;
		body += `${index + 1} 0 obj\n${object}\nendobj\n`;
		return `${String(offset).padStart(10, "0")} 00000 n \n`;
	});
	const size = objects.length + 1;
	return Buffer.from(
		`${body}xref\n0 ${size}\n0000000000 65535 f \n${offsets.join("")}trailer << /Size ${size} /Root 1 0 R >>\nstartxref\n${body.length}\n%%EOF\n`,
		"latin1",
	);
}

const bundle = async (entry, options = {}) =>
	(
		await build({
			...(typeof entry === "string" ? { entryPoints: [entry] } : { stdin: { ...entry, resolveDir: REPOSITORY_ROOT, loader: "ts" } }),
			bundle: true,
			format: "iife",
			platform: "browser",
			target: "es2022",
			write: false,
			logLevel: "silent",
			...options,
		})
	).outputFiles[0].contents;
const reader = (joins) =>
	bundle(join(WEB_ROOT, "src/pdf-frame/reader.ts"), {
		plugins: [
			{
				name: "strokes",
				setup(run) {
					run.onLoad({ filter: /pdf-frame[\\/]strokes\.ts$/ }, () => {
						const source = readFileSync(STROKES, "utf8");
						const renamed = source.replace("export function joinStrokes<", "function joinTheStrokes<");
						assert.notEqual(renamed, source);
						return {
							loader: "ts",
							contents: joins
								? `${renamed}
const say = globalThis.postMessage.bind(globalThis);
export function joinStrokes(steps: any, drawn: any) {
	const joined = joinTheStrokes(steps, drawn);
	say({ guard: "joined", away: steps.length - joined.length });
	return joined;
}`
								: `${renamed}\nexport const joinStrokes = (steps: any) => steps;`,
						};
					});
				},
			},
		],
	});
const page = {
	contents: `import { AnnotationMode, getDocument, GlobalWorkerOptions } from ${JSON.stringify(join(WEB_ROOT, "src/vendor/pdfjs/pdf.mjs"))};
const code = async (name) => URL.createObjectURL(new Blob([await (await fetch(name)).arrayBuffer()], { type: "text/javascript" }));
let away = 0;
async function open(bytes, name) {
	const reader = new Worker(await code(name));
	const painter = new Worker(await code("/painter.js"));
	reader.addEventListener("message", ({ data }) => { if (data?.guard === "joined") away += data.away; if (data?.guard === "heavy") throw new Error("heavy"); });
	reader.postMessage({ guard: "page", limit: 1e12 });
	GlobalWorkerOptions.workerPort = reader;
	GlobalWorkerOptions.rendererPorts = [painter];
	const pdf = await getDocument({ data: bytes.slice(), useWorkerFetch: false, useSystemFonts: false, verbosity: 0 }).promise;
	return { pdf, end() { reader.terminate(); painter.terminate(); } };
}
async function draw({ pdf }, number, scale) {
	const page = await pdf.getPage(number);
	const viewport = page.getViewport({ scale });
	const canvas = document.createElement("canvas");
	canvas.width = viewport.width;
	canvas.height = viewport.height;
	await page.render({ canvas, viewport, annotationMode: AnnotationMode.ENABLE, background: "#ffffff" }).promise;
	page.cleanup();
	return canvas;
}
const pixels = (canvas) => canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
function outermost(data, width, at) {
	const column = (at / 4) % width;
	const row = (at / 4 - column) / width;
	return column === 0 || row === 0 || column === width - 1 || row === data.length / 4 / width - 1;
}
function inTheOpen(data, width, at) {
	for (const down of [-width, 0, width])
		for (const right of [-1, 0, 1]) {
			const other = at + (down + right) * 4;
			for (let part = 0; part < 3; part++) if (Math.abs(data[other + part] - data[at + part]) > 8) return false;
		}
	return true;
}
function compare(one, two, width) {
	let soft = 0, most = 0, plain = 0, lone = 0, busy = 0, where;
	for (let at = 0; at < one.length; at += 4) {
		const apart = Math.max(Math.abs(one[at] - two[at]), Math.abs(one[at + 1] - two[at + 1]), Math.abs(one[at + 2] - two[at + 2]));
		if (!apart) continue;
		soft++;
		most = Math.max(most, apart);
		if (outermost(one, width, at)) continue;
		const open = Number(inTheOpen(one, width, at)) + Number(inTheOpen(two, width, at));
		if (open === 2 && apart > 8) plain++;
		if (open === 1 && apart > ${LONE.apart}) lone++;
		if (apart > ${BUSY.apart}) busy++;
		if (open && apart > ${LONE.apart}) where ??= [(at / 4) % width, Math.floor(at / 4 / width), apart];
	}
	return { soft, most, lone, busy, where, wrong: plain || (lone > ${LONE.pixels} ? lone : 0) || (busy > ${BUSY.pixels} ? busy : 0) };
}
window.run = async (url, scale) => {
	const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
	away = 0;
	const joined = await open(bytes, "/joined.js");
	const single = await open(bytes, "/single.js");
	const found = [];
	try {
		for (let number = 1; number <= joined.pdf.numPages; number++) {
			const [one, two] = [await draw(joined, number, scale), await draw(single, number, scale)];
			const result = compare(pixels(one), pixels(two), one.width);
			found.push({ ...result, ...(result.wrong ? { pictures: [one.toDataURL(), two.toDataURL()] } : {}) });
		}
	} finally {
		joined.end();
		single.end();
	}
	return { away, found };
};
window.ready = true;`,
};
const served = new Map([
	["/", ["text/html", '<!doctype html><script src="/page.js"></script>']],
	["/page.js", ["text/javascript", await bundle(page)]],
	["/joined.js", ["text/javascript", await reader(true)]],
	["/single.js", ["text/javascript", await reader(false)]],
	["/painter.js", ["text/javascript", await bundle(join(WEB_ROOT, "src/pdf-frame/painter.ts"))]],
]);
const files = Array.from({ length: FILES }, (_, file) => {
	const next = random(SEED + file);
	const contents = Array.from({ length: PAGES }, () => pageOf(next));
	if (file === 0) contents.splice(0, SHOWN.length, ...SHOWN.map(([content]) => content));
	served.set(`/${file}.pdf`, ["application/pdf", pdf(contents)]);
	return contents;
});
const app = await listenLoopback(
	createServer((request, response) => {
		const [type, body] = served.get(request.url) ?? [];
		response.writeHead(body ? 200 : 404, type ? { "content-type": type } : {});
		response.end(body);
	}),
);
const browser = await playwright[engine].launch({ executablePath, headless: process.env.QORPERA_WEB_TEST_HEADED !== "1" });
try {
	const tab = await browser.newPage();
	tab.on("pageerror", (error) => console.log("page:", String(error).slice(0, 200)));
	await tab.goto(app.origin);
	await tab.waitForFunction(() => window.ready === true);
	let drawings = 0, away = 0, differ = 0, most = 0, pixels = 0, busy = 0, lone = 0;
	const wrong = [];
	for (const [file, contents] of files.entries()) {
		const result = await tab.evaluate(([url, scale]) => window.run(url, scale), [`/${file}.pdf`, file % 2 ? 1 : 2]);
		away += result.away;
		for (const [index, found] of result.found.entries()) {
			drawings++;
			if (found.soft) differ++;
			pixels += found.soft;
			most = Math.max(most, found.most);
			busy = Math.max(busy, found.busy);
			lone = Math.max(lone, found.lone);
			if (found.wrong) wrong.push({ file, index, ...found, content: contents[index] });
		}
	}
	console.log(`${engine}: ${drawings} drawings from seed ${SEED}, ${away} strokes joined into others, ${differ} drawings differ at soft edges (${pixels} pixels, by ${most} at most, ${busy} a drawing by more than ${BUSY.apart}, ${lone} in the open), ${wrong.length} are wrong`);
	for (const each of wrong.slice(0, 5)) {
		console.log(`file ${each.file}, page ${each.index + 1}: ${each.wrong} pixels, first at ${each.where}${each.file === 0 && SHOWN[each.index] ? `: ${SHOWN[each.index][1]}` : ""}\n${each.content}`);
		if (process.env.QORPERA_PDF_STROKES_OUT)
			for (const [which, picture] of each.pictures.entries())
				writeFileSync(join(process.env.QORPERA_PDF_STROKES_OUT, `strokes-${engine}-${each.file}-${each.index}-${which ? "single" : "joined"}.png`), Buffer.from(picture.split(",")[1], "base64"));
	}
	assert.equal(wrong.length, 0, "joined strokes show something else than single ones");
	assert.ok(away > drawings, "hardly any stroke was joined: the test shows nothing");
	console.log("test-web-pdf-strokes-browser: PASS");
} finally {
	await browser.close();
	await app.close();
}
