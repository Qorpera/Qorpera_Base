import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { CHANGED, checksums, PDFJS_INTEGRITY, PDFJS_VENDOR, PDFJS_VERSION, PUBLISHED } from "../../../scripts/vendor-pdfjs.mjs";
import { bundleLayout, bundleOptions, pdfAssets, rewriteIndex, siteDoorAssets, VENDORED_SCRIPTS } from "./bundle.mjs";
import { prepareDeployment } from "./deployment.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Never written to: these builds keep their files in memory.
const outdir = join(root, "dist-bundle-test");
const { define } = prepareDeployment({ headersTemplate: readFileSync(join(root, "public/_headers"), "utf8") });

/** The production bundle, built as scripts/build.mjs builds it. */
async function bundle(plugins = []) {
	const { app, theme } = bundleOptions({ root, outdir, define });
	const quiet = { write: false, logLevel: "silent" };
	const [appResult, themeResult] = await Promise.all([
		build({ ...app, ...quiet, plugins: [...plugins, ...app.plugins] }),
		build({ ...theme, ...quiet }),
	]);
	const layout = bundleLayout(
		{ inputs: {}, outputs: { ...appResult.metafile.outputs, ...themeResult.metafile.outputs } },
		{ root, outdir },
	);
	const text = Object.fromEntries(
		[...appResult.outputFiles, ...themeResult.outputFiles].map((file) => [file.path.slice(outdir.length + 1).split(sep).join("/"), file.text]),
	);
	return { layout, text };
}
const built = bundle();

/** The inputs that put bytes into these output files. */
function inputsOf(layout, files) {
	return files.flatMap((file) =>
		Object.entries(layout.outputs[file].inputs)
			.filter(([, input]) => input.bytesInOutput > 0)
			.map(([path]) => path),
	);
}
// The figures' motion sampler and its eye tracks (the recorded clips left with the drawn eyes, 13 Nov 2026).
const MOTION_DATA = /status-2d-v1\/(?:motion|eye-tracks)\.mjs$/;
const VENDOR = /node_modules\/(?:@supabase\/|marked\/)/;

test("the first screen never downloads the figures' motion data or Danish dictionary; main.js imports them on demand", async () => {
	const { layout } = await built;
	const first = [layout.script, ...layout.preload];
	assert.deepEqual(inputsOf(layout, first).filter((path) => MOTION_DATA.test(path)), []);
	assert.deepEqual(inputsOf(layout, first).filter((path) => /src\/ui\/danish\//.test(path)), []);
	assert.deepEqual(inputsOf(layout, first).filter((path) => /surface-local-sandbox\.ts$/.test(path)), []);
	assert.deepEqual(
		inputsOf(layout, first).filter((path) =>
			/\/(?:founding|company-folder|program-add|program-page|surface-migration-sheet|settings|agent-routines|computer|search-window)\.ts$|lexer\.asm\.mjs$/.test(
				path,
			),
		),
		[],
	);
	const lazy = inputsOf(layout, layout.lazy);
	assert.equal(lazy.filter((path) => MOTION_DATA.test(path)).length, 2);
	assert.ok(lazy.some((path) => /src\/ui\/danish\/index\.ts$/.test(path)));
	const dynamic = first.flatMap((file) =>
		(layout.outputs[file]?.imports ?? []).filter((item) => item.kind === "dynamic-import"),
	);
	assert.ok(dynamic.length >= 1);
	assert.deepEqual(
		layout.lazy.filter((file) => /^build\/figure-motion-data-[A-Z0-9]+\.js$/.test(file)).length,
		1,
	);
	// WHY: surface-view must not statically pull dev-only surface-local-sandbox into production surface loads.
	const surfaceViews = layout.lazy.filter((file) => /^build\/surface-view-[A-Z0-9]+\.js$/.test(file));
	assert.equal(surfaceViews.length, 1);
	const surfaceStatic = [
		...surfaceViews,
		...surfaceViews.flatMap((file) =>
			(layout.outputs[file]?.imports ?? [])
				.filter((item) => item.kind !== "dynamic-import")
				.map((item) => item.path.slice(item.path.indexOf("build/"))),
		),
	];
	assert.deepEqual(inputsOf(layout, surfaceStatic).filter((path) => /surface-local-sandbox\.ts$/.test(path)), []);
	// WHY: Keep boot preloads bounded and ensure Cmd+K's lazy-quick barrel never drags in settings, founding, or heavy ops views.
	assert.ok(layout.preload.length <= 15, `expected <= 15 preload chunks, got ${layout.preload.length}`);
	for (const barrel of ["lazy-quick", "lazy-ops", "lazy-settings", "lazy-founding"]) {
		assert.equal(
			layout.lazy.filter((file) => new RegExp(`^build/${barrel}-[A-Z0-9]+\\.js$`).test(file)).length,
			1,
			`missing ${barrel} lazy barrel`,
		);
	}
	const quickChunk = layout.lazy.find((file) => /^build\/lazy-quick-[A-Z0-9]+\.js$/.test(file));
	assert.ok(quickChunk);
	const quickLazyFiles = [
		quickChunk,
		...(layout.outputs[quickChunk]?.imports ?? [])
			.filter((item) => item.kind !== "dynamic-import")
			.map((item) => item.path.slice(item.path.indexOf("build/")))
			.filter((file) => !layout.preload.includes(file)),
	];
	assert.deepEqual(
		inputsOf(layout, quickLazyFiles).filter((path) =>
			/\/(?:settings|settings-connections|founding|company-folder|mailbox|bank|data|program-page|agent-routines)\.ts$/.test(
				path,
			),
		),
		[],
	);
	// WHY: Surface view-only CSS stays in deferred.css while boot-critical rail rules remain in app.css.
	assert.deepEqual(inputsOf(layout, [layout.style]).filter((path) => /src\/styles\/surfaces\.css$/.test(path)), []);
	assert.ok(inputsOf(layout, [layout.style]).some((path) => /src\/styles\/surface-rail\.css$/.test(path)));
	assert.ok(inputsOf(layout, [layout.deferredStyle]).some((path) => /src\/styles\/surfaces\.css$/.test(path)));
});

test("the first screen never downloads the sample 3D model; the sandbox fetches its file only when its stage asks", async () => {
	const { layout, text } = await built;
	const first = [layout.script, ...layout.preload];
	assert.deepEqual(inputsOf(layout, first).filter((path) => /surface-sample-headband|\.glb$/.test(path)), []);
	assert.deepEqual(inputsOf(layout, layout.files.filter((file) => file.endsWith(".js"))).filter((path) => /\.glb$/.test(path)), []);
	assert.ok(layout.lazy.some((file) => text[file].includes("./assets/surfaces/samples/headband.glb")));
	for (const file of layout.files.filter((item) => item.endsWith(".js"))) assert.ok(!text[file].includes("Z2xURgIAAAA"), file);
});

test("vendor code has its own preloaded chunk, and an app-only change renames only main.js", async () => {
	const { layout } = await built;
	const vendorChunk = layout.vendor.filter((file) => inputsOf(layout, [file]).some((path) => VENDOR.test(path)));
	assert.ok(vendorChunk.length >= 1);
	const vendored = inputsOf(layout, vendorChunk);
	assert.ok(vendored.some((path) => /node_modules\/@supabase\/supabase-js\//.test(path)));
	assert.ok(vendored.some((path) => /node_modules\/marked\//.test(path)));
	// An import src/vendor.ts does not list would land here instead.
	const elsewhere = [layout.script, ...layout.preload, ...layout.lazy].filter((file) => !vendorChunk.includes(file));
	assert.deepEqual(inputsOf(layout, elsewhere).filter((path) => VENDOR.test(path)), []);
	for (const file of layout.vendor) assert.ok(layout.preload.includes(file), file);
	// A deploy that changes only app code: main.js is renamed, the vendor chunk is not, and a tab
	// left open across it still finds the on-demand chunks (Pages serves only the new deployment).
	const changed = await bundle([
		{
			name: "app-change",
			setup(build) {
				build.onLoad({ filter: /[\\/]src[\\/]main\.ts$/ }, ({ path }) => ({
					contents: `${readFileSync(path, "utf8")}\nconsole.info("changed");\n`,
					loader: "ts",
				}));
			},
		},
	]);
	assert.notEqual(changed.layout.script, layout.script);
	assert.deepEqual(changed.layout.vendor, layout.vendor);
	assert.deepEqual(changed.layout.lazy, layout.lazy);
});

test("theme.js restores appearance before paint without the dictionary", async () => {
	const { layout, text } = await built;
	const inputs = inputsOf(layout, [layout.theme]);
	assert.deepEqual(inputs.filter((path) => /src\/ui\/(?:danish\/|preferences\.ts$)/.test(path)), []);
	// About 1.2 KB of appearance and 2 KB that picks index.html's first screen with the app's own router and keeps its
	// shapes' breath (src/ui/boot.ts); about 1.4 KB on the wire, one packet either way.
	assert.ok(text[layout.theme].length < 3584, `theme.js is ${text[layout.theme].length} bytes`);
	const stored = { "qorpera.web.theme": "dark", "qorpera.web.composer-color": "green", "qorpera.web.ui-size": "small" };
	const root = { dataset: {} };
	const context = {
		localStorage: { getItem: (key) => stored[key] ?? null },
		document: { documentElement: root, querySelectorAll: () => [] },
		window: { matchMedia: () => ({ matches: false }), dispatchEvent() {} },
		Event: class {},
	};
	runInNewContext(text[layout.theme], context);
	assert.deepEqual(root.dataset, { theme: "dark", composerColor: "green", uiSize: "small" });
	// With nothing stored it follows the device.
	const device = { dataset: {} };
	runInNewContext(text[layout.theme], {
		...context,
		localStorage: { getItem: () => null },
		document: { documentElement: device, querySelectorAll: () => [] },
		window: { matchMedia: () => ({ matches: true }), dispatchEvent() {} },
	});
	assert.deepEqual(device.dataset, { theme: "dark", composerColor: "blue", uiSize: "big" });
	// It also names index.html's first screen (src/ui/boot.ts): a stored session at a company's address is its thread,
	// with the member's rail width; nothing stored is the sign-in page.
	const company = "0f8fad5b-d9cb-469f-a165-70867728950e";
	const member = { dataset: {}, style: { setProperty(name, value) { this[name] = value; } } };
	const listened = [];
	runInNewContext(text[layout.theme], {
		...context,
		URL,
		URLSearchParams,
		location: { href: `https://app.example/#/c/${company}` },
		localStorage: { getItem: (key) => ({ "qorpera-web-auth/v1": "{}", "qorpera.web.rail-width.v6": "400" })[key] ?? null },
		document: { documentElement: member, querySelectorAll: () => [], addEventListener: (type) => listened.push(type) },
	});
	assert.equal(member.dataset.boot, "thread");
	assert.equal(member.style["--boot-rail"], "400");
	// Its shapes breathe on the document's clock (the app's own rule, src/ui/skeleton.ts).
	assert.deepEqual(listened, ["animationstart"]);
	const visitor = { dataset: {}, style: { setProperty() {} } };
	runInNewContext(text[layout.theme], {
		...context,
		URL,
		URLSearchParams,
		location: { href: "https://app.example/" },
		document: { documentElement: visitor, querySelectorAll: () => [], addEventListener() {} },
	});
	assert.equal(visitor.dataset.boot, "sign-in");
});

test("index.html points at the hashed files and preloads what main.js imports", async () => {
	const { layout } = await built;
	const template = readFileSync(join(root, "public/index.html"), "utf8");
	const versions = Object.fromEntries(VENDORED_SCRIPTS.map((file, index) => [file, `${index}`.repeat(12)]));
	const api = "https://api.example.test";
	const html = rewriteIndex(template, layout, versions, api);
	const head = html.slice(0, html.indexOf("</head>"));
	// The API's connection starts with the page, not after main.js has run.
	assert.ok(head.includes(`<link rel="preconnect" href="${api}" crossorigin>`));
	assert.throws(() => rewriteIndex(template, layout, versions, `${api}/rest`), /Not an origin/);
	assert.throws(() => rewriteIndex(template, layout, versions), /Not an origin/);
	assert.ok(layout.preload.length > 0);
	for (const file of layout.preload) assert.ok(head.includes(`<link rel="modulepreload" href="./${file}">`), file);
	for (const file of layout.lazy) assert.ok(!html.includes(file), file);
	assert.ok(head.includes(`<script src="./${layout.theme}"></script>`));
	assert.ok(head.includes(`<link rel="stylesheet" href="./${layout.style}">`));
	assert.ok(head.includes(`<meta name="qorpera-deferred-css" content="./${layout.deferredStyle}">`));
	assert.ok(!head.includes(`<link rel="stylesheet" href="./${layout.deferredStyle}">`));
	assert.ok(html.includes(`<script type="module" src="./${layout.script}"></script>`));
	// The avatar globals still come before the module that uses them, each
	// fetched by its content hash: /assets/ is cached for a day.
	for (const file of VENDORED_SCRIPTS) assert.ok(html.includes(`<script defer src="./${file}?v=${versions[file]}"></script>`), file);
	assert.ok(html.indexOf("avatar-appearance.js") < html.indexOf(layout.script));
	// avatar-appearance.js reads the light field's global as it loads.
	assert.ok(html.indexOf("light-field.js") < html.indexOf("avatar-appearance.js"));
	assert.throws(() => rewriteIndex(template.replace('src="./main.js"', ""), layout, versions, api), /main\.js/);
	assert.throws(() => rewriteIndex(template, layout, { ...versions, [VENDORED_SCRIPTS[2]]: undefined }, api), /avatar-appearance\.js/);
});

test("the app requests the current site door and the door requests the current preview script", async () => {
	const { layout, text } = await built;
	const { shell, script, url, html } = siteDoorAssets({ root });
	const version = (bytes) => createHash("sha256").update(bytes).digest("hex").slice(0, 12);
	const js = readFileSync(join(root, "public", script));
	const template = readFileSync(join(root, "public", shell), "utf8");
	assert.equal(html, template.replace("./door.js", `./door.js?v=${version(js)}`));
	assert.equal(url, `./site-door/?v=${version(html)}`);
	assert.ok(layout.files.some((file) => file.endsWith(".js") && text[file].includes(url)));
	const dev = siteDoorAssets({ root, serve: true });
	assert.equal(dev.url, "./site-door/");
	assert.equal(dev.html, template);
});

test("the PDF library is the pinned release, without its script engine, and no page of the app holds it", async () => {
	const { layout, text } = await built;
	const source = JSON.parse(readFileSync(join(root, "src/vendor/pdfjs/SOURCE.json"), "utf8"));
	assert.equal(source.package, `pdfjs-dist@${PDFJS_VERSION}`);
	assert.equal(source.integrity, PDFJS_INTEGRITY);
	assert.deepEqual(source.files, checksums());
	assert.deepEqual(source.changed, CHANGED);
	assert.deepEqual(Object.keys(PUBLISHED), Object.keys(CHANGED));
	for (const [file, changes] of Object.entries(CHANGED)) {
		let code = readFileSync(join(PDFJS_VENDOR, file), "utf8");
		for (const [was, is] of [...changes].reverse()) {
			const parts = code.split(is);
			assert.equal(parts.length, 2, `${file} must hold this once: ${is}`);
			code = parts.join(was);
		}
		assert.equal(createHash("sha256").update(code).digest("hex"), PUBLISHED[file], `${file} is not the published one`);
	}
	assert.deepEqual(Object.keys(source.files).filter((file) => /quickjs|sandbox/i.test(file)), []);
	assert.deepEqual(inputsOf(layout, layout.files).filter((path) => /vendor\/pdfjs|pdf-frame\/(?:frame|guard|reader|painter)/.test(path)), []);
	const pdf = pdfAssets({ root });
	assert.ok(pdf.files.every(({ file }) => /^build\/pdf-(?:frame|reader|painter|data)-[\da-f]{12}(?:\.js$|\/)/.test(file)));
	const [frame, reader, painter] = pdf.files;
	assert.ok(pdf.html.includes(`<script src="../${frame.file}"></script>`));
	assert.ok(layout.files.some((file) => file.endsWith(".js") && text[file].includes(reader.file) && text[file].includes(painter.file)));
	assert.ok(["qorperaPdfGrow", "qorperaPdfImage", "qorperaPdfFree"].every((name) => Buffer.from(reader.bytes).includes(name)));
	assert.ok(Buffer.from(painter.bytes).includes("qorperaPdfFree"));
	for (const { bytes } of [frame, reader, painter]) assert.doesNotMatch(Buffer.from(bytes).toString("utf8"), /\beval\(|new Function\(|importScripts/);
});

test("the deployment manifest checksums every script and stylesheet the build made", async () => {
	const { layout } = await built;
	const expected = [layout.script, layout.style, layout.deferredStyle, layout.theme, ...layout.preload, ...layout.lazy];
	for (const file of expected) assert.ok(layout.files.includes(file), file);
	assert.deepEqual(
		layout.files,
		Object.keys(layout.outputs)
			.filter((file) => !file.endsWith(".map"))
			.sort(),
	);
	assert.ok(layout.files.every((file) => file.startsWith("build/")));
});
