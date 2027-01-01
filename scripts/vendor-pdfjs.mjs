#!/usr/bin/env node
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const PDFJS_VERSION = "6.5.438";
export const PDFJS_INTEGRITY =
	"sha512-vg8Pw1x+AFKy4AMDvhuWl5cOYV8d698UoEANoFFhc79hqXDnZQqnOXoxw3HG907WHOg1JYOvLhP756boddFxpA==";
export const PDFJS_VENDOR = resolve(dirname(fileURLToPath(import.meta.url)), "../packages/web/src/vendor/pdfjs");

const SCRIPTS = { "legacy/build/pdf.mjs": "pdf.mjs", "legacy/build/pdf.worker.mjs": "pdf.worker.mjs", "legacy/build/pdf.renderer.mjs": "pdf.renderer.mjs" };
const CHANGED = [
	["const buffer2 = new Uint8Array(size);", "const buffer2 = new Uint8Array(globalThis.qorperaPdfGrow(size));"],
	[
		"frame.samplesPerLine = view.getUint16(offset);",
		"frame.samplesPerLine = globalThis.qorperaPdfImage(view.getUint16(offset), frame.scanLines);",
	],
	[
		'let width = dict.get("W", "Width");\n    let height = dict.get("H", "Height");\n    if (Number.isInteger(image.width)',
		'let width = globalThis.qorperaPdfImage(dict.get("W", "Width"), dict.get("H", "Height"));\n    let height = dict.get("H", "Height");\n    if (Number.isInteger(image.width)',
	],
];

export function vendoredFiles(root = PDFJS_VENDOR) {
	return readdirSync(root, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && !["SOURCE.json", "pdf.d.mts"].includes(entry.name))
		.map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"))
		.sort();
}

export function checksums(root = PDFJS_VENDOR) {
	return Object.fromEntries(
		vendoredFiles(root).map((file) => [file, createHash("sha256").update(readFileSync(join(root, file))).digest("hex")]),
	);
}

function vendor(from) {
	const { name, version } = JSON.parse(readFileSync(join(from, "package.json"), "utf8"));
	if (name !== "pdfjs-dist" || version !== PDFJS_VERSION) throw new Error(`${from} holds ${name}@${version}`);
	for (const file of vendoredFiles()) rmSync(join(PDFJS_VENDOR, file));
	const put = (source, target) => {
		mkdirSync(dirname(join(PDFJS_VENDOR, target)), { recursive: true });
		copyFileSync(join(from, source), join(PDFJS_VENDOR, target));
	};
	for (const [source, target] of Object.entries(SCRIPTS)) put(source, target);
	put("LICENSE", "LICENSE");
	for (const file of readdirSync(join(from, "cmaps"))) put(`cmaps/${file}`, `data/cmaps/${file}`);
	for (const file of readdirSync(join(from, "standard_fonts"))) put(`standard_fonts/${file}`, `data/fonts/${file}`);
	for (const file of readdirSync(join(from, "wasm")))
		if (/^(jbig2|openjpeg|qcms_bg)\.wasm$|^LICENSE_(?!.*QUICKJS)/.test(file)) put(`wasm/${file}`, `data/wasm/${file}`);
	const worker = join(PDFJS_VENDOR, "pdf.worker.mjs");
	let code = readFileSync(worker, "utf8");
	for (const [was, is] of CHANGED) {
		const parts = code.split(was);
		if (parts.length !== 2) throw new Error(`pdf.worker.mjs must hold this once: ${was}`);
		code = parts.join(is);
	}
	writeFileSync(worker, code);
	writeFileSync(
		join(PDFJS_VENDOR, "SOURCE.json"),
		`${JSON.stringify({ package: `pdfjs-dist@${PDFJS_VERSION}`, integrity: PDFJS_INTEGRITY, changed: { "pdf.worker.mjs": CHANGED }, files: checksums() }, null, "\t")}\n`,
	);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	if (!process.argv[2]) throw new Error(`usage: node scripts/vendor-pdfjs.mjs <unpacked pdfjs-dist@${PDFJS_VERSION}>`);
	mkdirSync(PDFJS_VENDOR, { recursive: true });
	vendor(resolve(process.argv[2]));
}
