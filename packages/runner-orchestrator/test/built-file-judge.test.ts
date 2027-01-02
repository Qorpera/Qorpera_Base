import { describe, expect, it } from "vitest";
import {
	type BuiltDifference,
	builtDifference,
	filesToCompare,
	judgeByItself,
	type SourceDifference,
} from "../src/built-file-judge.ts";

const same: BuiltDifference = { before: {}, after: {}, styles: {}, served: [], same: {}, steered: false };
const file = (path: string, over: Partial<SourceDifference> = {}): SourceDifference => ({
	path,
	status: "M",
	oldMode: "100644",
	newMode: "100644",
	before: "",
	after: "",
	...over,
});
const why = (source: readonly SourceDifference[], folder = "") =>
	judgeByItself({ source, folder, built: same, facts: new Map(), loads: new Map() }).why;

describe("what a commit touches", () => {
	it.each([
		"src/app.js",
		"src/parts/card.tsx",
		"assets/style.css",
		"index.html",
		"README.md",
		"test/card.test.js",
		"public/data/bikes.json",
		"pages/about.html",
	])("lets %s pass", (path) => {
		expect(why([file(path)])).toEqual([]);
	});

	it.each([
		["package-lock.json", "the_lock_file"],
		["pnpm-lock.yaml", "the_lock_file"],
		["bun.lockb", "the_lock_file"],
		["package.json", "how_it_is_built"],
		["tsconfig.json", "how_it_is_built"],
		["tsconfig.build.json", "how_it_is_built"],
		["build.mjs", "how_it_is_built"],
		["vite.config.ts", "how_it_is_built"],
		["scripts/make.js", "how_it_is_built"],
		["src/plugins/pages.js", "how_it_is_built"],
		[".env", "how_it_is_built"],
		["src/.npmrc", "how_it_is_built"],
		[".github/workflows/go.yml", "how_it_is_built"],
		["public/_redirects", "how_it_is_built"],
		["make-pages.js", "how_it_is_built"],
		["render.js", "other_files"],
		["notes/plan.html", "other_files"],
		["src/run.sh", "other_files"],
		["src/page.php", "other_files"],
		["supabase/migrations/1_a.sql", "what_is_saved"],
		["src/schema.ts", "what_is_saved"],
		["src/a\u202egpj.js", "odd_file_name"],
		["src/../../x.js", "odd_file_name"],
	])("makes %s wait: %s", (path, reason) => {
		expect(why([file(path)])).toContain(reason);
	});

	it("goes by what the code does where a name says nothing", () => {
		const now = (after: string, before = "") => why([file("src/render.js", { before, after })]);
		for (const code of [
			'import fs from "node:fs";',
			'import { readFileSync } from "fs";',
			"const key = process.env.KEY;",
			"const key = process['env'].KEY;",
			'const x = require("./x");',
			"const key = import.meta.env.VITE_KEY;",
			'import { exec } from "child_process";',
		])
			expect(now(code), code).toEqual(["how_it_is_built"]);
		expect(now('import { a } from "./a.js";\nconst processed = "fs";')).toEqual(["how_it_is_built"]);
		expect(now('import { a } from "./a.js";\nconst processed = 1;')).toEqual([]);
		expect(now("const a = process.env.KEY; const b = 2;", "const a = process.env.KEY;")).toEqual([]);
		expect(why([file("src/render.test.js", { after: 'import fs from "node:fs";' })])).toEqual([]);
		expect(why([file("src/render.js", { unread: true })])).toEqual(["cannot_read_the_source"]);
	});

	it("waits for links, programs, parts of other repositories and tests that go", () => {
		expect(why([file("src/a.js", { status: "A", oldMode: "000000", newMode: "120000" })])).toContain(
			"a_link_or_program",
		);
		expect(why([file("src/a.js", { newMode: "100755" })])).toContain("a_link_or_program");
		expect(why([file("src/other", { status: "A", oldMode: "000000", newMode: "160000" })])).toContain(
			"a_link_or_program",
		);
		expect(why([file("src/a.js", { status: "T" })])).toContain("a_link_or_program");
		expect(why([file("test/a.test.js", { status: "D", newMode: "000000", after: null })])).toEqual([
			"a_test_is_gone",
		]);
	});

	it("waits for nothing at all, for too much, and for what lies outside the app's own folder", () => {
		expect(why([])).toEqual(["no_change"]);
		expect(why(Array.from({ length: 500 }, (_, index) => file(`src/${index}.js`)))).toEqual(["too_many_files"]);
		expect(why([file("apps/shop/src/a.js")], "apps/shop")).toEqual([]);
		expect(why([file("apps/shop/src/a.js"), file("apps/other/src/a.js")], "apps/shop/")).toEqual([
			"outside_its_folder",
		]);
		expect(why([file("apps/shop-two/src/a.js")], "apps/shop")).toEqual(["outside_its_folder"]);
	});
});

describe("which built files are compared", () => {
	const site = (files: Record<string, string>, over = {}) => ({
		files: Object.fromEntries(
			Object.entries(files).map(([path, sha256]) => [
				path,
				{ sha256, bytes: 1, content_type: "", immutable: false },
			]),
		),
		redirects: [],
		headers: [],
		spa_fallback: null,
		not_found_page: null,
		...over,
	});
	it("only what differs, and everything that can hide something", () => {
		const built = builtDifference(
			site({ "index.html": "a", "app-1.js": "b", "style.css": "c", "bike.png": "d" }),
			site({ "index.html": "a", "app-2.js": "e", "style.css": "c", "bike.png": "f", "moved/bike.js": "b" }),
		);
		expect(built).toEqual({
			before: { "app-1.js": "b", "bike.png": "d" },
			after: { "app-2.js": "e", "bike.png": "f", "moved/bike.js": "b" },
			styles: { "index.html": "a", "style.css": "c" },
			served: [],
			same: { "index.html": "a" },
			steered: false,
		});
		expect(filesToCompare(built, new Map()).sort()).toEqual(["a", "c", "e"]);
	});
	it("says what is served another way, and what is missing", () => {
		expect(
			builtDifference(
				site({ a: "1" }),
				site({ a: "1" }, { headers: [{ path_prefix: "/", headers: {} }], spa_fallback: "a" }),
			).served,
		).toEqual(["headers", "spa_fallback"]);
		expect(builtDifference(null, site({ a: "1" }))).toMatchObject({ before: null, after: { a: "1" } });
		expect(builtDifference(site({ a: "1" }), null)).toMatchObject({ after: null, styles: {} });
	});
	it("gives at most twenty reasons and a short sight of each", () => {
		const answer = judgeByItself({
			source: Array.from({ length: 300 }, (_, index) => file(`odd/${index}${"x".repeat(200)}.php`)),
			folder: "",
			built: same,
			facts: new Map(),
			loads: new Map(),
		});
		expect(answer.why).toEqual(["other_files"]);
		expect(answer.saw.split("\n")).toHaveLength(3);
		expect(answer.saw.length).toBeLessThan(4_000);
	});
});
