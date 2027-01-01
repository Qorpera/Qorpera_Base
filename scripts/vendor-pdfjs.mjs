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
export const PUBLISHED = {
	"pdf.worker.mjs": "8336aabf764cb08c818555a2fd2545e4fed10837146de927564875c93b3c4f83",
	"pdf.renderer.mjs": "f475bc6ae3a14f33c19142bc4320c0ead37843a49d7abd0c7d18be1fd04dc089",
};
export const CHANGED = {
	"pdf.worker.mjs": [
	["const buffer2 = new Uint8Array(size);", "const buffer2 = new Uint8Array(globalThis.qorperaPdfGrow(size));"],
	[
		"frame.samplesPerLine = view.getUint16(offset);",
		"frame.samplesPerLine = globalThis.qorperaPdfImage(view.getUint16(offset), frame.scanLines, 8);",
	],
	[
		'let width = dict.get("W", "Width");\n    let height = dict.get("H", "Height");\n    if (Number.isInteger(image.width)',
		`const bits = /^DCT/.test(filterName) ? 0 : isMask || (image.bitsPerComponent ?? dict.get("BPC", "BitsPerComponent")) === 1 ? 1 : 8;\n    globalThis.qorperaPdfImage(image.width || dict.get("W", "Width"), image.height || dict.get("H", "Height"), bits);\n    let width = dict.get("W", "Width");\n    let height = dict.get("H", "Height");\n    if (Number.isInteger(image.width)`,
	],
	[
		"for (const grayColor of data) {\n          rgbaData[offset++] = grayColor;",
		"for (let at = 0; at < data.length; at++) {\n          const grayColor = data[at];\n          rgbaData[offset++] = grayColor;",
	],
	[
		"this.buffer = data;\n    this.bufferLength = data.length;\n    this.eof = true;\n    return this.buffer;\n  }\n  get canAsyncDecodeImageFromBuffer() {\n    return this.stream.isAsync;",
		"globalThis.qorperaPdfFree(...jpegImage.components.map(({ output }) => output));\n    this.buffer = data;\n    this.bufferLength = data.length;\n    this.eof = true;\n    return this.buffer;\n  }\n  get canAsyncDecodeImageFromBuffer() {\n    return this.stream.isAsync;",
	],
	],
	"pdf.renderer.mjs": [["data?.bitmap?.close();", "data?.bitmap?.close();\n      globalThis.qorperaPdfFree(data?.data);"]],
};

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
	for (const [file, changes] of Object.entries(CHANGED)) {
		let code = readFileSync(join(PDFJS_VENDOR, file), "utf8");
		if (createHash("sha256").update(code).digest("hex") !== PUBLISHED[file]) throw new Error(`${file} is not the published one`);
		for (const [was, is] of changes) {
			const parts = code.split(was);
			if (parts.length !== 2) throw new Error(`${file} must hold this once: ${was}`);
			code = parts.join(is);
		}
		writeFileSync(join(PDFJS_VENDOR, file), code);
	}
	writeFileSync(
		join(PDFJS_VENDOR, "SOURCE.json"),
		`${JSON.stringify({ package: `pdfjs-dist@${PDFJS_VERSION}`, integrity: PDFJS_INTEGRITY, changed: CHANGED, files: checksums() }, null, "\t")}\n`,
	);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	if (!process.argv[2]) throw new Error(`usage: node scripts/vendor-pdfjs.mjs <unpacked pdfjs-dist@${PDFJS_VERSION}>`);
	mkdirSync(PDFJS_VENDOR, { recursive: true });
	vendor(resolve(process.argv[2]));
}
