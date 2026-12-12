import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { type CloudCodingRepository, isRecord, isSurfaceRepositorySubpath } from "@qorpera/contracts";
import {
	CODE_AREA_IN_QORPERA_REF,
	type CodeHostJob,
	CodeHostJobFailure,
	CodeHostRefusal,
	closed,
	keptRepositoryOf,
	MAX_LISTING,
	type Run,
	SHA,
	withJob,
} from "./code-host-jobs.ts";
import {
	CODE_SITE_MAX_FOLDERS,
	type CodeSiteProblem,
	codeSiteFolderValid,
	codeSiteManifest,
	codeSiteTreeProblem,
} from "./code-site.ts";
import { parseCodingJson } from "./coding-setup.ts";
import { isNativeServableSitePath, NATIVE_SITE_MAX_FILES, nativeSiteTreeProblem } from "./site-blob-upload.ts";
import {
	readSurfaceAppSpec,
	readSurfacePreviewRecipe,
	type SurfaceAppSpec,
	type SurfacePreviewPlan,
} from "./surface-preview-runner.ts";

export interface CodeSiteTreeFile {
	readonly path: string;
	readonly bytes: number;
	readonly sha256: string;
	readonly content: Uint8Array;
}

export class CodeSiteTreeInvalid extends CodeHostRefusal {
	readonly problem: CodeSiteProblem;
	constructor(problem: CodeSiteProblem) {
		super("CODE_HOST_SITE_TREE_INVALID", problem.path === null ? [] : [problem.path]);
		this.name = "CodeSiteTreeInvalid";
		this.message = `CODE_HOST_SITE_TREE_INVALID: ${problem.code}${problem.path === null ? "" : ` ${problem.path}`}`;
		this.problem = problem;
	}
}

const READ_FAILED = "CODE_HOST_SITE_READ_FAILED";

// WHY: git cat-file never re-hashes returned objects, so verify each SHA-1 against its header+bytes to defeat planted loose/packed objects.
async function readObjects(
	run: Run,
	kind: "tree" | "blob",
	ids: readonly string[],
	maximumOutputBytes: number,
	named: (id: string) => string,
): Promise<Map<string, Buffer>> {
	const out = await run.gitOk(run.repo, ["cat-file", "--batch"], READ_FAILED, {
		stdin: Buffer.from(ids.map((id) => `${id}\n`).join("")),
		maximumOutputBytes,
	});
	const read = new Map<string, Buffer>();
	let at = 0;
	for (const id of ids) {
		const end = out.indexOf(0x0a, at),
			head = end < 0 ? "" : out.toString("latin1", at, end),
			size = head.startsWith(`${id} ${kind} `) ? head.slice(id.length + kind.length + 2) : "";
		if (!/^\d{1,10}$/.test(size))
			throw new CodeHostJobFailure(
				READ_FAILED,
				`${named(id)}: ${kind === "tree" ? "its folder" : "its file version"} is not here`,
			);
		const start = end + 1,
			stop = start + Number(size);
		if (stop >= out.length || out[stop] !== 0x0a)
			throw new CodeHostJobFailure(READ_FAILED, "cat-file's answer is not git's");
		const bytes = out.subarray(start, stop);
		if (createHash("sha1").update(`${kind} ${size}\0`).update(bytes).digest("hex") !== id)
			throw new CodeHostJobFailure(
				READ_FAILED,
				`${id}: its bytes are not the ${kind === "tree" ? "folder's" : "file version's"}`,
			);
		read.set(id, bytes);
		at = stop + 1;
	}
	if (at !== out.length) throw new CodeHostJobFailure(READ_FAILED, "cat-file's answer is not git's");
	return read;
}

export async function readCodeSiteTree(
	job: CodeHostJob,
	value: { repository: CloudCodingRepository; tree: string },
): Promise<{ files: CodeSiteTreeFile[]; manifestSha256: string }> {
	const input = closed(value, ["repository", "tree"]);
	const repository = keptRepositoryOf(input.repository),
		tree = input.tree;
	if (typeof tree !== "string" || !SHA.test(tree)) throw new Error("INVALID_CODE_HOST_JOB");
	return withJob(job, repository, async (run) => {
		if (job.preparedKeptArea !== run.area) {
			if (!(await run.prepare(undefined, { readOnly: true })).seeded)
				throw new CodeHostRefusal("CODE_HOST_NOT_SEEDED", [run.area]);
			if ((await run.ref(CODE_AREA_IN_QORPERA_REF)) === null)
				throw new CodeHostRefusal("CODE_HOST_AREA_FROM_GITHUB", [run.area]);
		}
		const kind = (
			await run.gitOk(run.repo, ["cat-file", "--batch-check"], READ_FAILED, { stdin: Buffer.from(`${tree}\n`) })
		).toString("latin1");
		if (kind !== `${tree} missing\n` && !/^[0-9a-f]{40} [a-z]+ \d+\n$/.test(kind))
			throw new CodeHostJobFailure(READ_FAILED, "cat-file's line is not git's");
		if (!kind.startsWith(`${tree} tree `)) throw new CodeHostRefusal("CODE_HOST_SITE_TREE_UNKNOWN", [tree]);
		const entries: { mode: string; type: string; name: string; path: string; bytes: number }[] = [];
		let level = [{ id: tree, path: "" }],
			folders = 0;
		while (level.length) {
			const paths = new Map(level.map((folder) => [folder.id, folder.path || tree]));
			const trees = await readObjects(run, "tree", [...paths.keys()], MAX_LISTING, (id) => paths.get(id) ?? id);
			const next: typeof level = [];
			for (const folder of level) {
				const bytes = trees.get(folder.id) as Buffer;
				for (let at = 0; at < bytes.length; ) {
					const space = bytes.indexOf(0x20, at),
						end = space < 0 ? -1 : bytes.indexOf(0, space + 1);
					if (end < 0 || end + 21 > bytes.length)
						throw new CodeHostJobFailure(READ_FAILED, `${folder.path || tree}: its entries are not git's`);
					const mode = bytes.toString("latin1", at, space),
						name = bytes.subarray(space + 1, end).toString("utf8"),
						id = bytes.toString("hex", end + 1, end + 21),
						path = folder.path ? `${folder.path}/${name}` : name;
					at = end + 21;
					if (mode === "40000") next.push({ id, path });
					else
						entries.push({
							mode,
							type: mode === "100644" || mode === "100755" ? "blob" : "other",
							name: id,
							path,
							bytes: 0,
						});
				}
			}
			folders += next.length;
			if (folders > CODE_SITE_MAX_FOLDERS)
				throw new CodeSiteTreeInvalid({ code: "SITE_TOO_MANY_FOLDERS", path: null, variable: null });
			level = next;
		}
		entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
		const blobs = entries.filter((entry) => entry.type === "blob");
		if (blobs.length) {
			const sized = (
				await run.gitOk(run.repo, ["cat-file", "--batch-check"], READ_FAILED, {
					stdin: Buffer.from(blobs.map((entry) => `${entry.name}\n`).join("")),
					maximumOutputBytes: MAX_LISTING,
				})
			)
				.toString("latin1")
				.split("\n");
			if (sized.pop() !== "" || sized.length !== blobs.length)
				throw new CodeHostJobFailure(READ_FAILED, "cat-file's lines are not git's");
			blobs.forEach((entry, index) => {
				const size = (sized[index] as string).startsWith(`${entry.name} blob `)
					? (sized[index] as string).slice(entry.name.length + 6)
					: "";
				if (!/^\d{1,10}$/.test(size))
					throw new CodeHostJobFailure(READ_FAILED, `${entry.path}: its file version is not here`);
				entry.bytes = Number(size);
			});
		}
		const problem = codeSiteTreeProblem(entries);
		if (problem) throw new CodeSiteTreeInvalid(problem);
		const versions = [...new Map(entries.map((entry) => [entry.name, entry.bytes])).entries()],
			length = versions.reduce((sum, [name, bytes]) => sum + `${name} blob ${bytes}\n`.length + bytes + 1, 0);
		const read = await readObjects(
			run,
			"blob",
			versions.map(([name]) => name),
			length,
			(id) => id,
		);
		const digests = new Map(
			[...read].map(([name, bytes]) => [name, createHash("sha256").update(bytes).digest("hex")]),
		);
		const files = entries.map(({ name, path, bytes }): CodeSiteTreeFile => {
			const content = read.get(name) as Buffer;
			return {
				path,
				bytes,
				sha256: digests.get(name) as string,
				content: new Uint8Array(content.buffer, content.byteOffset, content.length),
			};
		});
		return { files, manifestSha256: codeSiteManifest(files) };
	});
}

const SURFACE_SITE_FALLBACK_FOLDERS = ["dist", "build", "out", "public"] as const;
const SURFACE_SKIP_DIRS = new Set(["node_modules", "vendor", "target", "coverage", "__pycache__"]);
const SURFACE_ROOT_CONFIG_FILES = new Set([
	"package.json",
	"package-lock.json",
	"tsconfig.json",
	"jsconfig.json",
	"biome.json",
	"biome.jsonc",
	"eslint.config.js",
	"eslint.config.mjs",
	"eslint.config.cjs",
	"vite.config.js",
	"vite.config.mjs",
	"vite.config.cjs",
	"vitest.config.js",
	"vitest.config.mjs",
	"vitest.config.cjs",
	"webpack.config.js",
	"webpack.config.mjs",
	"webpack.config.cjs",
	"rollup.config.js",
	"rollup.config.mjs",
	"postcss.config.js",
	"postcss.config.mjs",
	"postcss.config.cjs",
	"tailwind.config.js",
	"tailwind.config.mjs",
	"tailwind.config.cjs",
	"next.config.js",
	"next.config.mjs",
	"next.config.cjs",
]);
const SURFACE_TSCONFIG_FILE = /^tsconfig\.[^/]+\.json$/i;
const MAX_SURFACE_CONFIG_BYTES = 64 * 1024;
const MAX_VITE_LOCKFILE_BYTES = 1024 * 1024;
const MAX_SURFACE_WALK_FOLDERS = NATIVE_SITE_MAX_FILES;

interface ParsedGitTreeEntry {
	readonly mode: string;
	readonly name: string;
	readonly id: string;
}

function parseGitTreeEntries(bytes: Buffer, label: string): ParsedGitTreeEntry[] {
	const parsed: ParsedGitTreeEntry[] = [];
	for (let at = 0; at < bytes.length; ) {
		const space = bytes.indexOf(0x20, at),
			end = space < 0 ? -1 : bytes.indexOf(0, space + 1);
		if (end < 0 || end + 21 > bytes.length)
			throw new CodeHostJobFailure(READ_FAILED, `${label}: its entries are not git's`);
		parsed.push({
			mode: bytes.toString("latin1", at, space),
			name: bytes.subarray(space + 1, end).toString("utf8"),
			id: bytes.toString("hex", end + 1, end + 21),
		});
		at = end + 21;
	}
	return parsed;
}

function isRegularBlobMode(mode: string): boolean {
	return mode === "100644" || mode === "100755";
}

function hasIndexHtml(entries: readonly ParsedGitTreeEntry[]): boolean {
	return entries.some((entry) => entry.name === "index.html" && isRegularBlobMode(entry.mode));
}

async function resolveTreeFolder(run: Run, rootTreeId: string, folder: string): Promise<string | null> {
	let currentId = rootTreeId;
	let currentLabel = rootTreeId;
	for (const segment of folder.split("/")) {
		const trees = await readObjects(run, "tree", [currentId], MAX_LISTING, () => currentLabel);
		const entries = parseGitTreeEntries(trees.get(currentId) as Buffer, currentLabel);
		const match = entries.find((entry) => entry.mode === "40000" && entry.name === segment);
		if (!match) return null;
		currentId = match.id;
		currentLabel = currentLabel === rootTreeId ? segment : `${currentLabel}/${segment}`;
	}
	return currentId;
}

async function readSurfaceChecksText(run: Run, rootEntries: readonly ParsedGitTreeEntry[]): Promise<string | null> {
	const qorperaDir = rootEntries.find((entry) => entry.mode === "40000" && entry.name === ".qorpera");
	if (!qorperaDir) return null;
	const dirTrees = await readObjects(run, "tree", [qorperaDir.id], MAX_LISTING, () => ".qorpera");
	const dirEntries = parseGitTreeEntries(dirTrees.get(qorperaDir.id) as Buffer, ".qorpera");
	return readSurfaceConfigText(run, dirEntries, "checks.json");
}

async function readSurfaceConfigText(
	run: Run,
	entries: readonly ParsedGitTreeEntry[],
	name: string,
	maxBytes = MAX_SURFACE_CONFIG_BYTES,
): Promise<string | null> {
	const entry = entries.find((item) => item.name === name && isRegularBlobMode(item.mode));
	if (!entry) return null;
	const meta = (
		await run.gitOk(run.repo, ["cat-file", "--batch-check"], READ_FAILED, {
			stdin: Buffer.from(`${entry.id}\n`),
		})
	).toString("latin1");
	const sizeText = meta.startsWith(`${entry.id} blob `) ? meta.slice(entry.id.length + 6).trim() : "";
	if (!/^\d{1,10}$/.test(sizeText)) return null;
	const size = Number(sizeText);
	if (size <= 0 || size > maxBytes) return null;
	const blobs = await readObjects(run, "blob", [entry.id], `${entry.id} blob ${size}\n`.length + size + 1, () => name);
	return (blobs.get(entry.id) as Buffer).toString("utf8");
}

async function readSurfaceConfigObject(
	run: Run,
	entries: readonly ParsedGitTreeEntry[],
	name: string,
	maxBytes?: number,
): Promise<Record<string, unknown> | null> {
	const text = await readSurfaceConfigText(run, entries, name, maxBytes);
	if (!text) return null;
	try {
		const parsed = parseCodingJson(text, false);
		return isRecord(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

function parseChecksSiteFolder(text: string | null): string | null {
	if (text === null) return null;
	let parsed: unknown;
	try {
		parsed = parseCodingJson(text, false);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
	const site = (parsed as { site?: unknown }).site;
	if (!site || typeof site !== "object" || Array.isArray(site)) return null;
	const folder = (site as { folder?: unknown }).folder;
	if (typeof folder !== "string") return null;
	const trimmed = folder.trim();
	return codeSiteFolderValid(trimmed) ? trimmed : null;
}

async function resolveFallbackWebTree(
	run: Run,
	entries: readonly ParsedGitTreeEntry[],
	labelPrefix: string,
): Promise<string | null> {
	for (const candidate of SURFACE_SITE_FALLBACK_FOLDERS) {
		const dir = entries.find((entry) => entry.mode === "40000" && entry.name === candidate);
		if (!dir) continue;
		const label = labelPrefix ? `${labelPrefix}/${candidate}` : candidate;
		const subTrees = await readObjects(run, "tree", [dir.id], MAX_LISTING, () => label);
		const subEntries = parseGitTreeEntries(subTrees.get(dir.id) as Buffer, label);
		if (hasIndexHtml(subEntries)) return dir.id;
	}
	return null;
}

async function resolveMonorepoAppSiteTree(
	run: Run,
	rootEntries: readonly ParsedGitTreeEntry[],
	repoName: string,
): Promise<string | null> {
	const appsDir = rootEntries.find((entry) => entry.mode === "40000" && entry.name === "apps");
	if (!appsDir) return null;
	const appsTrees = await readObjects(run, "tree", [appsDir.id], MAX_LISTING, () => "apps");
	const appSubdirs = parseGitTreeEntries(appsTrees.get(appsDir.id) as Buffer, "apps")
		.filter((entry) => entry.mode === "40000" && !entry.name.startsWith("."))
		.sort((a, b) => a.name.localeCompare(b.name));
	if (appSubdirs.length === 0) return null;
	const repoLower = repoName.toLowerCase();
	const prioritized = [
		...appSubdirs.filter((entry) => entry.name.toLowerCase() === repoLower),
		...appSubdirs.filter((entry) => {
			const lower = entry.name.toLowerCase();
			return lower !== repoLower && (lower.startsWith(`${repoLower}-`) || lower.startsWith(`${repoLower}_`));
		}),
	];
	const candidates = prioritized.length > 0 ? prioritized : appSubdirs;
	const matches: string[] = [];
	for (const subdir of candidates) {
		const label = `apps/${subdir.name}`;
		const subTrees = await readObjects(run, "tree", [subdir.id], MAX_LISTING, () => label);
		const subEntries = parseGitTreeEntries(subTrees.get(subdir.id) as Buffer, label);
		if (hasIndexHtml(subEntries)) {
			if (prioritized.length > 0) return subdir.id;
			matches.push(subdir.id);
			continue;
		}
		const nested = await resolveFallbackWebTree(run, subEntries, label);
		if (nested) {
			if (prioritized.length > 0) return nested;
			matches.push(nested);
		}
	}
	return matches.length === 1 ? (matches[0] as string) : null;
}

async function readSurfaceSiteTreeInRun(
	run: Run,
	repository: CloudCodingRepository,
	tree: string,
	rootEntries: readonly ParsedGitTreeEntry[],
	configuredFolder: string | null,
): Promise<{ files: CodeSiteTreeFile[]; manifestSha256: string }> {
	let siteTreeId = tree;
	if (configuredFolder && configuredFolder !== ".") {
		const resolved = await resolveTreeFolder(run, tree, configuredFolder);
		if (!resolved) {
			throw new CodeSiteTreeInvalid({ code: "SITE_FOLDER_MISSING", path: configuredFolder, variable: null });
		}
		siteTreeId = resolved;
	} else if (!configuredFolder && !hasIndexHtml(rootEntries)) {
		const fallbackTree =
			(await resolveFallbackWebTree(run, rootEntries, "")) ??
			(await resolveMonorepoAppSiteTree(run, rootEntries, repository.name));
		if (fallbackTree) siteTreeId = fallbackTree;
	}

	const servingRepoRoot = siteTreeId === tree;
	const entries: { mode: string; type: string; name: string; path: string; bytes: number }[] = [];
	let level = [{ id: siteTreeId, path: "" }],
		walkedFolders = 0;
	while (level.length) {
		const paths = new Map(level.map((folder) => [folder.id, folder.path || siteTreeId]));
		const trees = await readObjects(run, "tree", [...paths.keys()], MAX_LISTING, (id) => paths.get(id) ?? id);
		const next: typeof level = [];
		for (const folder of level) {
			for (const item of parseGitTreeEntries(trees.get(folder.id) as Buffer, folder.path || siteTreeId)) {
				if (item.name.startsWith(".")) continue;
				if (item.mode === "40000") {
					if (SURFACE_SKIP_DIRS.has(item.name)) continue;
					next.push({ id: item.id, path: folder.path ? `${folder.path}/${item.name}` : item.name });
					continue;
				}
				if (!isRegularBlobMode(item.mode)) continue;
				if (
					servingRepoRoot &&
					folder.path === "" &&
					(SURFACE_ROOT_CONFIG_FILES.has(item.name.toLowerCase()) || SURFACE_TSCONFIG_FILE.test(item.name))
				)
					continue;
				const path = folder.path ? `${folder.path}/${item.name}` : item.name;
				const isRootControlFile = folder.path === "" && (item.name === "_redirects" || item.name === "_headers");
				if (!isRootControlFile && !isNativeServableSitePath(path)) continue;
				entries.push({ mode: item.mode, type: "blob", name: item.id, path, bytes: 0 });
			}
		}
		walkedFolders += next.length;
		if (walkedFolders > MAX_SURFACE_WALK_FOLDERS)
			throw new CodeSiteTreeInvalid({ code: "SITE_TOO_MANY_FOLDERS", path: null, variable: null });
		level = next;
	}

	entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	if (entries.length) {
		const sized = (
			await run.gitOk(run.repo, ["cat-file", "--batch-check"], READ_FAILED, {
				stdin: Buffer.from(entries.map((entry) => `${entry.name}\n`).join("")),
				maximumOutputBytes: Math.max(MAX_LISTING, entries.length * 80),
			})
		)
			.toString("latin1")
			.split("\n");
		if (sized.pop() !== "" || sized.length !== entries.length)
			throw new CodeHostJobFailure(READ_FAILED, "cat-file's lines are not git's");
		entries.forEach((entry, index) => {
			const size = (sized[index] as string).startsWith(`${entry.name} blob `)
				? (sized[index] as string).slice(entry.name.length + 6)
				: "";
			if (!/^\d{1,10}$/.test(size))
				throw new CodeHostJobFailure(READ_FAILED, `${entry.path}: its file version is not here`);
			entry.bytes = Number(size);
		});
	}
	const problem = nativeSiteTreeProblem(entries);
	if (problem) throw new CodeSiteTreeInvalid(problem);
	const versions = [...new Map(entries.map((entry) => [entry.name, entry.bytes])).entries()],
		length = versions.reduce((sum, [name, bytes]) => sum + `${name} blob ${bytes}\n`.length + bytes + 1, 0);
	const read = await readObjects(
		run,
		"blob",
		versions.map(([name]) => name),
		length,
		(id) => id,
	);
	const digests = new Map([...read].map(([name, bytes]) => [name, createHash("sha256").update(bytes).digest("hex")]));
	const files = entries.map(({ name, path, bytes }): CodeSiteTreeFile => {
		const content = read.get(name) as Buffer;
		return {
			path,
			bytes,
			sha256: digests.get(name) as string,
			content: new Uint8Array(content.buffer, content.byteOffset, content.length),
		};
	});
	return { files, manifestSha256: codeSiteManifest(files) };
}

function parseOptionalSurfaceSubpath(value: unknown): string | null {
	if (value === undefined || value === null) return null;
	if (typeof value !== "string" || !isSurfaceRepositorySubpath(value)) throw new Error("INVALID_CODE_HOST_JOB");
	return value;
}

function joinSubpath(subpath: string, relative: string): string {
	return relative === "." ? subpath : `${subpath}/${relative}`;
}

function pathWithinSubpath(path: string, subpath: string): boolean {
	return path === subpath || path.startsWith(`${subpath}/`);
}

async function resolveScopedChecksAndTree(
	run: Run,
	tree: string,
	rootEntries: readonly ParsedGitTreeEntry[],
	subpath: string | null,
): Promise<{
	readonly scopedTreeId: string;
	readonly scopedEntries: readonly ParsedGitTreeEntry[];
	readonly checksText: string | null;
	readonly checksFromSubpath: boolean;
}> {
	if (!subpath) {
		return {
			scopedTreeId: tree,
			scopedEntries: rootEntries,
			checksText: await readSurfaceChecksText(run, rootEntries),
			checksFromSubpath: false,
		};
	}
	const scopedTreeId = await resolveTreeFolder(run, tree, subpath);
	if (!scopedTreeId) {
		throw new CodeSiteTreeInvalid({ code: "SITE_FOLDER_MISSING", path: subpath, variable: null });
	}
	const scopedTrees = await readObjects(run, "tree", [scopedTreeId], MAX_LISTING, () => subpath);
	const scopedEntries = parseGitTreeEntries(scopedTrees.get(scopedTreeId) as Buffer, subpath);
	const subpathChecks = await readSurfaceChecksText(run, scopedEntries);
	if (subpathChecks !== null) {
		return {
			scopedTreeId,
			scopedEntries,
			checksText: subpathChecks,
			checksFromSubpath: true,
		};
	}
	return {
		scopedTreeId,
		scopedEntries,
		checksText: await readSurfaceChecksText(run, rootEntries),
		checksFromSubpath: false,
	};
}

function resolveConfiguredSiteFolderForScope(
	checksText: string | null,
	subpath: string | null,
	checksFromSubpath: boolean,
): { readonly baseTreeMode: "root" | "scoped"; readonly folder: string | null } {
	const configured = parseChecksSiteFolder(checksText);
	if (!subpath) return { baseTreeMode: "root", folder: configured };
	if (checksFromSubpath) return { baseTreeMode: "scoped", folder: configured };
	if (configured && pathWithinSubpath(configured, subpath)) {
		return { baseTreeMode: "root", folder: configured };
	}
	return { baseTreeMode: "scoped", folder: null };
}

function resolveAppSpecForScope(
	checksText: string | null,
	subpath: string | null,
	checksFromSubpath: boolean,
): ReturnType<typeof readSurfaceAppSpec> {
	const read = readSurfaceAppSpec(checksText);
	if (read.kind !== "app" || !subpath) return read;
	if (checksFromSubpath) {
		return {
			kind: "app",
			app: {
				...read.app,
				buildContext: subpath,
				folder: joinSubpath(subpath, read.app.folder),
				recipe: read.app.recipe
					? {
							...read.app.recipe,
							cwd: joinSubpath(subpath, read.app.recipe.cwd),
							folder: joinSubpath(subpath, read.app.recipe.folder),
						}
					: null,
			},
		};
	}
	const matchesSubpath =
		pathWithinSubpath(read.app.folder, subpath) ||
		(read.app.dockerfile !== null && pathWithinSubpath(read.app.dockerfile, subpath)) ||
		(read.app.recipe !== null &&
			(pathWithinSubpath(read.app.recipe.cwd, subpath) || pathWithinSubpath(read.app.recipe.folder, subpath)));
	return matchesSubpath ? read : { kind: "none" };
}

function resolvePreviewRecipeForScope(
	checksText: string | null,
	subpath: string | null,
	checksFromSubpath: boolean,
): ReturnType<typeof readSurfacePreviewRecipe> {
	const read = readSurfacePreviewRecipe(checksText);
	if (read.kind !== "recipe" || !subpath) return read;
	if (checksFromSubpath) {
		return {
			kind: "recipe",
			recipe: {
				...read.recipe,
				cwd: joinSubpath(subpath, read.recipe.cwd),
				folder: joinSubpath(subpath, read.recipe.folder),
			},
		};
	}
	if (pathWithinSubpath(read.recipe.cwd, subpath) || pathWithinSubpath(read.recipe.folder, subpath)) {
		return read;
	}
	return { kind: "none" };
}

// WHY: Surface previews and publishes compose a full repository tree (including .qorpera/checks.json and non-web source files); filter to servable web assets under the resolved site folder while keeping cryptographic git object verification.
export async function readSurfaceSiteTree(
	job: CodeHostJob,
	value: { repository: CloudCodingRepository; tree: string; subpath?: string | null },
): Promise<{ files: CodeSiteTreeFile[]; manifestSha256: string }> {
	const hasSubpath = typeof value === "object" && value !== null && "subpath" in value && value.subpath !== undefined;
	let rawRepo: unknown;
	let tree: unknown;
	let rawSubpath: unknown;
	if (hasSubpath) {
		const input = closed(value, ["repository", "tree", "subpath"]);
		rawRepo = input.repository;
		tree = input.tree;
		rawSubpath = input.subpath;
	} else {
		const input = closed(value, ["repository", "tree"]);
		rawRepo = input.repository;
		tree = input.tree;
	}
	const repository = keptRepositoryOf(rawRepo);
	const subpath = hasSubpath ? parseOptionalSurfaceSubpath(rawSubpath) : null;
	if (typeof tree !== "string" || !SHA.test(tree)) throw new Error("INVALID_CODE_HOST_JOB");
	return withJob(job, repository, async (run) => {
		if (job.preparedKeptArea !== run.area) {
			if (!(await run.prepare(undefined, { readOnly: true })).seeded)
				throw new CodeHostRefusal("CODE_HOST_NOT_SEEDED", [run.area]);
			if ((await run.ref(CODE_AREA_IN_QORPERA_REF)) === null)
				throw new CodeHostRefusal("CODE_HOST_AREA_FROM_GITHUB", [run.area]);
		}
		const kind = (
			await run.gitOk(run.repo, ["cat-file", "--batch-check"], READ_FAILED, { stdin: Buffer.from(`${tree}\n`) })
		).toString("latin1");
		if (kind !== `${tree} missing\n` && !/^[0-9a-f]{40} [a-z]+ \d+\n$/.test(kind))
			throw new CodeHostJobFailure(READ_FAILED, "cat-file's line is not git's");
		if (!kind.startsWith(`${tree} tree `)) throw new CodeHostRefusal("CODE_HOST_SITE_TREE_UNKNOWN", [tree]);

		const rootTrees = await readObjects(run, "tree", [tree], MAX_LISTING, () => tree);
		const rootEntries = parseGitTreeEntries(rootTrees.get(tree) as Buffer, tree);
		const scoped = await resolveScopedChecksAndTree(run, tree, rootEntries, subpath);
		const resolvedFolder = resolveConfiguredSiteFolderForScope(scoped.checksText, subpath, scoped.checksFromSubpath);
		return readSurfaceSiteTreeInRun(
			run,
			repository,
			resolvedFolder.baseTreeMode === "scoped" ? scoped.scopedTreeId : tree,
			resolvedFolder.baseTreeMode === "scoped" ? scoped.scopedEntries : rootEntries,
			resolvedFolder.folder,
		);
	});
}

async function readProjectEntries(
	run: Run,
	tree: string,
	rootEntries: readonly ParsedGitTreeEntry[],
	cwd: string,
): Promise<readonly ParsedGitTreeEntry[]> {
	if (cwd === ".") return rootEntries;
	const cwdTree = await resolveTreeFolder(run, tree, cwd);
	if (!cwdTree) return [];
	const cwdTrees = await readObjects(run, "tree", [cwdTree], MAX_LISTING, () => cwd);
	return parseGitTreeEntries(cwdTrees.get(cwdTree) as Buffer, cwd);
}

async function hasPackageJsonInCwd(
	run: Run,
	tree: string,
	rootEntries: readonly ParsedGitTreeEntry[],
	cwd: string,
): Promise<boolean> {
	const cwdEntries = await readProjectEntries(run, tree, rootEntries, cwd);
	return cwdEntries.some((entry) => entry.name === "package.json" && isRegularBlobMode(entry.mode));
}

async function readSurfaceBuildPlan(
	run: Run,
	tree: string,
	rootEntries: readonly ParsedGitTreeEntry[],
	subpath: string | null,
	scoped: Awaited<ReturnType<typeof resolveScopedChecksAndTree>>,
): Promise<Extract<SurfacePreviewPlan, { kind: "build" | "invalid" }> | null> {
	if (scoped.checksText !== null) {
		const read = resolvePreviewRecipeForScope(scoped.checksText, subpath, scoped.checksFromSubpath);
		if (read.kind === "invalid") return read;
		return read.kind === "recipe" && (await hasPackageJsonInCwd(run, tree, rootEntries, read.recipe.cwd))
			? { kind: "build", recipe: read.recipe }
			: null;
	}
	if (rootEntries.some((entry) => entry.name === ".qorpera")) return null;
	const config = await readSurfaceConfigObject(run, rootEntries, "vercel.json");
	if (
		!config ||
		(config.framework != null && config.framework !== "vite") ||
		typeof config.buildCommand !== "string"
	) {
		return null;
	}
	const build = /^(?:cd ([A-Za-z0-9_./-]+) && )?(?:npx )?vite build$/.exec(config.buildCommand);
	if (!build || (build[1] !== undefined && !isSurfaceRepositorySubpath(build[1]))) return null;
	const cwd = build[1] ?? ".";
	if (subpath && subpath !== cwd) return null;
	const prefix = cwd === "." ? "" : `cd ${cwd} && `;
	if (config.installCommand !== `${prefix}npm install` && config.installCommand !== `${prefix}npm ci`) return null;
	const dist = cwd === "." ? "dist" : `${cwd}/dist`;
	const folder = config.outputDirectory;
	if (folder !== dist && folder !== `${dist}/client`) return null;

	const entries = subpath ? scoped.scopedEntries : await readProjectEntries(run, tree, rootEntries, cwd);
	if (entries.some((entry) => entry.name === ".qorpera" || entry.name === "npm-shrinkwrap.json")) return null;
	const pkg = await readSurfaceConfigObject(run, entries, "package.json");
	if (
		![pkg?.dependencies, pkg?.devDependencies].some(
			(deps) => isRecord(deps) && typeof deps.vite === "string" && /^[~^]?\d+\.\d+\.\d+$/.test(deps.vite),
		)
	)
		return null;
	const lock = await readSurfaceConfigObject(run, entries, "package-lock.json", MAX_VITE_LOCKFILE_BYTES);
	if (!lock || (lock.lockfileVersion !== 2 && lock.lockfileVersion !== 3) || !isRecord(lock.packages)) return null;
	const vite = lock.packages["node_modules/vite"];
	if (!isRecord(vite) || typeof vite.version !== "string" || !/^\d+\.\d+\.\d+$/.test(vite.version)) return null;
	return {
		kind: "build",
		recipe: {
			run: "npm ci --ignore-scripts --no-audit --no-fund && node node_modules/vite/bin/vite.js build",
			cwd,
			folder,
			timeoutSeconds: 300,
		},
	};
}

export async function readSurfacePreviewPlan(
	job: CodeHostJob,
	value: { repository: CloudCodingRepository; tree: string; subpath?: string | null },
): Promise<SurfacePreviewPlan> {
	const hasSubpath = typeof value === "object" && value !== null && "subpath" in value && value.subpath !== undefined;
	let rawRepo: unknown;
	let tree: unknown;
	let rawSubpath: unknown;
	if (hasSubpath) {
		const input = closed(value, ["repository", "tree", "subpath"]);
		rawRepo = input.repository;
		tree = input.tree;
		rawSubpath = input.subpath;
	} else {
		const input = closed(value, ["repository", "tree"]);
		rawRepo = input.repository;
		tree = input.tree;
	}
	const repository = keptRepositoryOf(rawRepo);
	const subpath = hasSubpath ? parseOptionalSurfaceSubpath(rawSubpath) : null;
	if (typeof tree !== "string" || !SHA.test(tree)) throw new Error("INVALID_CODE_HOST_JOB");
	return withJob(job, repository, async (run) => {
		if (job.preparedKeptArea !== run.area) {
			if (!(await run.prepare(undefined, { readOnly: true })).seeded)
				throw new CodeHostRefusal("CODE_HOST_NOT_SEEDED", [run.area]);
			if ((await run.ref(CODE_AREA_IN_QORPERA_REF)) === null)
				throw new CodeHostRefusal("CODE_HOST_AREA_FROM_GITHUB", [run.area]);
		}
		const rootTrees = await readObjects(run, "tree", [tree], MAX_LISTING, () => tree);
		const rootEntries = parseGitTreeEntries(rootTrees.get(tree) as Buffer, tree);
		const scoped = await resolveScopedChecksAndTree(run, tree, rootEntries, subpath);
		const appRead = resolveAppSpecForScope(scoped.checksText, subpath, scoped.checksFromSubpath);
		if (appRead.kind === "invalid") return appRead;
		if (appRead.kind === "app") {
			const recipe =
				appRead.app.recipe && (await hasPackageJsonInCwd(run, tree, rootEntries, appRead.app.recipe.cwd))
					? appRead.app.recipe
					: null;
			return { kind: "app", app: { ...appRead.app, recipe } };
		}
		return (await readSurfaceBuildPlan(run, tree, rootEntries, subpath, scoped)) ?? { kind: "static" };
	});
}

export type SurfacePreviewPlanAndTree =
	| { readonly kind: "invalid"; readonly detail: string }
	| { readonly kind: "build"; readonly recipe: Extract<SurfacePreviewPlan, { readonly kind: "build" }>["recipe"] }
	| {
			readonly kind: "app";
			readonly app: SurfaceAppSpec;
			readonly files?: CodeSiteTreeFile[];
			readonly manifestSha256?: string;
	  }
	| { readonly kind: "static"; readonly files: CodeSiteTreeFile[]; readonly manifestSha256: string };

// WHY: Reads the preview plan and static site tree in one withJob pass so .qorpera/checks.json and the root git tree are never fetched twice.
export async function readSurfacePreviewPlanAndTree(
	job: CodeHostJob,
	value: { repository: CloudCodingRepository; tree: string; subpath?: string | null },
): Promise<SurfacePreviewPlanAndTree> {
	const hasSubpath = typeof value === "object" && value !== null && "subpath" in value && value.subpath !== undefined;
	let rawRepo: unknown;
	let tree: unknown;
	let rawSubpath: unknown;
	if (hasSubpath) {
		const input = closed(value, ["repository", "tree", "subpath"]);
		rawRepo = input.repository;
		tree = input.tree;
		rawSubpath = input.subpath;
	} else {
		const input = closed(value, ["repository", "tree"]);
		rawRepo = input.repository;
		tree = input.tree;
	}
	const repository = keptRepositoryOf(rawRepo);
	const subpath = hasSubpath ? parseOptionalSurfaceSubpath(rawSubpath) : null;
	if (typeof tree !== "string" || !SHA.test(tree)) throw new Error("INVALID_CODE_HOST_JOB");
	return withJob(job, repository, async (run) => {
		if (job.preparedKeptArea !== run.area) {
			if (!(await run.prepare(undefined, { readOnly: true })).seeded)
				throw new CodeHostRefusal("CODE_HOST_NOT_SEEDED", [run.area]);
			if ((await run.ref(CODE_AREA_IN_QORPERA_REF)) === null)
				throw new CodeHostRefusal("CODE_HOST_AREA_FROM_GITHUB", [run.area]);
		}
		const rootTrees = await readObjects(run, "tree", [tree], MAX_LISTING, () => tree);
		const rootEntries = parseGitTreeEntries(rootTrees.get(tree) as Buffer, tree);
		const scoped = await resolveScopedChecksAndTree(run, tree, rootEntries, subpath);
		const appRead = resolveAppSpecForScope(scoped.checksText, subpath, scoped.checksFromSubpath);
		if (appRead.kind === "invalid") return appRead;
		if (appRead.kind === "app") {
			const recipe =
				appRead.app.recipe && (await hasPackageJsonInCwd(run, tree, rootEntries, appRead.app.recipe.cwd))
					? appRead.app.recipe
					: null;
			const app = { ...appRead.app, recipe };
			if (app.kind === "hybrid" && recipe === null) {
				const resolvedFolder = resolveConfiguredSiteFolderForScope(
					scoped.checksText,
					subpath,
					scoped.checksFromSubpath,
				);
				try {
					const siteTree = await readSurfaceSiteTreeInRun(
						run,
						repository,
						resolvedFolder.baseTreeMode === "scoped" ? scoped.scopedTreeId : tree,
						resolvedFolder.baseTreeMode === "scoped" ? scoped.scopedEntries : rootEntries,
						resolvedFolder.baseTreeMode === "scoped"
							? (resolvedFolder.folder ?? ".")
							: (resolvedFolder.folder ?? app.folder),
					);
					return { kind: "app", app, ...siteTree };
				} catch (error) {
					if (
						error instanceof CodeSiteTreeInvalid &&
						(error.problem.code === "SITE_FOLDER_MISSING" || error.problem.code === "SITE_NO_INDEX")
					) {
						return { kind: "app", app, files: [] };
					}
					throw error;
				}
			}
			return { kind: "app", app };
		}
		const buildPlan = await readSurfaceBuildPlan(run, tree, rootEntries, subpath, scoped);
		if (buildPlan) return buildPlan;
		const resolvedFolder = resolveConfiguredSiteFolderForScope(scoped.checksText, subpath, scoped.checksFromSubpath);
		const siteTree = await readSurfaceSiteTreeInRun(
			run,
			repository,
			resolvedFolder.baseTreeMode === "scoped" ? scoped.scopedTreeId : tree,
			resolvedFolder.baseTreeMode === "scoped" ? scoped.scopedEntries : rootEntries,
			resolvedFolder.folder,
		);
		return { kind: "static", ...siteTree };
	});
}

export const CODE_SITE_REF_PREFIX = "refs/qorpera/sites/change-";

export async function pinCodeSiteTree(
	job: CodeHostJob,
	value: { repository: CloudCodingRepository; change: number; tree: string },
): Promise<{ pinned: boolean; ref: string }> {
	const input = closed(value, ["repository", "change", "tree"]);
	const repository = keptRepositoryOf(input.repository);
	const change = input.change;
	const tree = input.tree;
	if (!Number.isSafeInteger(change) || (change as number) < 1 || typeof tree !== "string" || !SHA.test(tree))
		throw new Error("INVALID_CODE_HOST_JOB");
	const ref = `${CODE_SITE_REF_PREFIX}${change}`;
	return withJob(job, repository, async (run) => {
		if (job.preparedKeptArea !== run.area) {
			if (!(await run.prepare()).seeded) throw new CodeHostRefusal("CODE_HOST_NOT_SEEDED", [run.area]);
			if ((await run.ref(CODE_AREA_IN_QORPERA_REF)) === null)
				throw new CodeHostRefusal("CODE_HOST_AREA_FROM_GITHUB", [run.area]);
		}
		const kind = (
			await run.gitOk(run.repo, ["cat-file", "--batch-check"], "CODE_HOST_SITE_PIN_FAILED", {
				stdin: Buffer.from(`${tree}\n`),
			})
		).toString("latin1");
		if (!kind.startsWith(`${tree} tree `)) return { pinned: false, ref };
		await run.gitOk(run.repo, ["update-ref", "--no-deref", ref, tree], "CODE_HOST_SITE_PIN_FAILED");
		return { pinned: true, ref };
	});
}

const MAX_APP_SOURCE_TAR_BYTES = 128 * 1024 * 1024;
const MAX_TAR_PAX_BYTES = 64 * 1024;
const TAR_BLOCK_BYTES = 512;
const EXPORT_FAILED = "CODE_HOST_SITE_EXPORT_FAILED";

function normalizeSafeExportRelativePath(rawPath: string, allowRoot: boolean): string | null {
	if (rawPath.includes("\0")) return null;
	let trimmed = rawPath;
	while (trimmed.startsWith("./")) trimmed = trimmed.slice(2);
	while (trimmed.endsWith("/")) trimmed = trimmed.slice(0, -1);
	if (trimmed === "" || trimmed === ".") return allowRoot ? "" : null;
	if (trimmed.startsWith("/")) return null;
	const parts = trimmed.split("/");
	for (const part of parts) {
		if (!part || part === "." || part === "..") return null;
	}
	return parts.join("/");
}

function parseTarOctal(block: Buffer, start: number, length: number): number {
	const raw = block
		.subarray(start, start + length)
		.toString("latin1")
		.replace(/\0.*$/, "")
		.trim();
	if (!raw) return 0;
	if (!/^[0-7]+$/.test(raw)) throw new CodeHostJobFailure(EXPORT_FAILED, "invalid tar header numeric field");
	return Number.parseInt(raw, 8);
}

function parseTarSize(block: Buffer, start: number, length: number): number {
	const first = block[start] ?? 0;
	if ((first & 0x80) !== 0) {
		let value = 0;
		for (let i = 1; i < length; i++) {
			value = value * 256 + (block[start + i] ?? 0);
			if (!Number.isSafeInteger(value)) throw new CodeHostJobFailure(EXPORT_FAILED, "tar size overflow");
		}
		return value;
	}
	return parseTarOctal(block, start, length);
}

function parseTarString(block: Buffer, start: number, length: number): string {
	const slice = block.subarray(start, start + length);
	const nul = slice.indexOf(0);
	return (nul >= 0 ? slice.subarray(0, nul) : slice).toString("utf8");
}

function isZeroTarBlock(block: Buffer): boolean {
	for (let i = 0; i < TAR_BLOCK_BYTES; i++) {
		if (block[i] !== 0) return false;
	}
	return true;
}

function verifyTarChecksum(block: Buffer): void {
	const expected = parseTarOctal(block, 148, 8);
	let unsignedSum = 0;
	for (let i = 0; i < TAR_BLOCK_BYTES; i++) {
		unsignedSum += i >= 148 && i < 156 ? 0x20 : (block[i] ?? 0);
	}
	if (unsignedSum !== expected) throw new CodeHostJobFailure(EXPORT_FAILED, "tar header checksum mismatch");
}

function parsePaxRecords(payload: Buffer): { path?: string; size?: number } {
	const out: { path?: string; size?: number } = {};
	let offset = 0;
	while (offset < payload.length) {
		const space = payload.indexOf(0x20, offset);
		if (space <= offset) throw new CodeHostJobFailure(EXPORT_FAILED, "malformed pax header");
		const lenText = payload.subarray(offset, space).toString("latin1");
		const recordLen = Number(lenText);
		if (!Number.isSafeInteger(recordLen) || recordLen <= space - offset + 1 || offset + recordLen > payload.length) {
			throw new CodeHostJobFailure(EXPORT_FAILED, "invalid pax record length");
		}
		const record = payload.subarray(space + 1, offset + recordLen);
		if (record[record.length - 1] !== 0x0a) throw new CodeHostJobFailure(EXPORT_FAILED, "unterminated pax record");
		const body = record.subarray(0, record.length - 1).toString("utf8");
		const eq = body.indexOf("=");
		if (eq > 0) {
			const key = body.slice(0, eq);
			const value = body.slice(eq + 1);
			if (key === "path") out.path = value;
			else if (key === "size") {
				const parsed = Number(value);
				if (!Number.isSafeInteger(parsed) || parsed < 0) {
					throw new CodeHostJobFailure(EXPORT_FAILED, "invalid pax size");
				}
				out.size = parsed;
			}
		}
		offset += recordLen;
	}
	return out;
}

class TarChunkReader {
	readonly #iterator: AsyncIterator<Buffer>;
	readonly #signal: AbortSignal;
	readonly #queue: Buffer[] = [];
	#offset = 0;
	#buffered = 0;
	#eof = false;

	constructor(stream: AsyncIterable<Buffer>, signal: AbortSignal) {
		this.#iterator = stream[Symbol.asyncIterator]();
		this.#signal = signal;
	}

	async #fill(minBytes: number): Promise<boolean> {
		while (this.#buffered < minBytes && !this.#eof) {
			this.#signal.throwIfAborted();
			const next = await this.#iterator.next();
			this.#signal.throwIfAborted();
			if (next.done) {
				this.#eof = true;
				break;
			}
			if (next.value.length > 0) {
				this.#queue.push(next.value);
				this.#buffered += next.value.length;
			}
		}
		return this.#buffered >= minBytes;
	}

	async readExact(bytes: number): Promise<Buffer | null> {
		if (bytes === 0) return Buffer.alloc(0);
		if (!(await this.#fill(bytes))) {
			if (this.#buffered === 0) return null;
			throw new CodeHostJobFailure(EXPORT_FAILED, "unexpected end of tar stream");
		}
		const first = this.#queue[0]!;
		if (first.length - this.#offset >= bytes) {
			const slice = first.subarray(this.#offset, this.#offset + bytes);
			this.#offset += bytes;
			this.#buffered -= bytes;
			if (this.#offset === first.length) {
				this.#queue.shift();
				this.#offset = 0;
			}
			return slice;
		}
		const out = Buffer.allocUnsafe(bytes);
		let copied = 0;
		while (copied < bytes) {
			const head = this.#queue[0]!;
			const avail = head.length - this.#offset;
			const take = Math.min(avail, bytes - copied);
			head.copy(out, copied, this.#offset, this.#offset + take);
			copied += take;
			this.#offset += take;
			this.#buffered -= take;
			if (this.#offset === head.length) {
				this.#queue.shift();
				this.#offset = 0;
			}
		}
		return out;
	}

	async pipeExact(bytes: number, write: (chunk: Buffer) => Promise<void>): Promise<void> {
		let remaining = bytes;
		while (remaining > 0) {
			if (!(await this.#fill(1))) throw new CodeHostJobFailure(EXPORT_FAILED, "truncated tar file entry");
			const head = this.#queue[0]!;
			const avail = head.length - this.#offset;
			const take = Math.min(avail, remaining);
			const slice = head.subarray(this.#offset, this.#offset + take);
			this.#offset += take;
			this.#buffered -= take;
			if (this.#offset === head.length) {
				this.#queue.shift();
				this.#offset = 0;
			}
			remaining -= take;
			await write(slice);
		}
	}

	async discardExact(bytes: number): Promise<void> {
		if (bytes === 0) return;
		await this.pipeExact(bytes, async () => undefined);
	}
}

async function ensureSubdirectories(targetDir: string, relativeDir: string, createdDirs: Set<string>): Promise<void> {
	if (!relativeDir || relativeDir === ".") return;
	const segments = relativeDir.split("/");
	let currentRel = "";
	for (const segment of segments) {
		currentRel = currentRel ? `${currentRel}/${segment}` : segment;
		if (createdDirs.has(currentRel)) continue;
		const full = join(targetDir, currentRel);
		await mkdir(full, { recursive: true });
		await chmod(full, 0o755);
		createdDirs.add(currentRel);
	}
}

async function extractSafeTarStream(
	stream: AsyncIterable<Buffer>,
	targetDir: string,
	signal: AbortSignal,
): Promise<void> {
	const resolvedRoot = resolve(targetDir);
	const reader = new TarChunkReader(stream, signal);
	const createdDirs = new Set<string>();
	let pendingPax: { path?: string; size?: number } | null = null;
	let zeroBlocks = 0;
	for (;;) {
		signal.throwIfAborted();
		const header = await reader.readExact(TAR_BLOCK_BYTES);
		if (header === null) break;
		if (isZeroTarBlock(header)) {
			zeroBlocks += 1;
			if (zeroBlocks >= 2) break;
			continue;
		}
		zeroBlocks = 0;
		verifyTarChecksum(header);
		const name = parseTarString(header, 0, 100);
		const prefix = parseTarString(header, 345, 155);
		const rawPath = prefix ? `${prefix}/${name}` : name;
		const mode = parseTarOctal(header, 100, 8);
		const headerSize = parseTarSize(header, 124, 12);
		const typeFlag = String.fromCharCode(header[156] ?? 0);
		const padding = (size: number) => (TAR_BLOCK_BYTES - (size % TAR_BLOCK_BYTES)) % TAR_BLOCK_BYTES;

		if (typeFlag === "g" || typeFlag === "x") {
			if (headerSize > MAX_TAR_PAX_BYTES) {
				throw new CodeHostJobFailure(EXPORT_FAILED, "tar pax header exceeds limit");
			}
			const payload = await reader.readExact(headerSize);
			if (payload === null) throw new CodeHostJobFailure(EXPORT_FAILED, "truncated tar pax header");
			await reader.discardExact(padding(headerSize));
			if (typeFlag === "x") {
				const parsed = parsePaxRecords(payload);
				pendingPax = { ...(pendingPax ?? {}), ...parsed };
			}
			continue;
		}
		if (typeFlag === "L") {
			if (headerSize > 4096) throw new CodeHostJobFailure(EXPORT_FAILED, "tar longname exceeds limit");
			const payload = await reader.readExact(headerSize);
			if (payload === null) throw new CodeHostJobFailure(EXPORT_FAILED, "truncated tar longname");
			await reader.discardExact(padding(headerSize));
			const nul = payload.indexOf(0);
			const longPath = (nul >= 0 ? payload.subarray(0, nul) : payload).toString("utf8");
			pendingPax = { ...(pendingPax ?? {}), path: longPath };
			continue;
		}

		const effectivePath = pendingPax?.path ?? rawPath;
		const effectiveSize = pendingPax?.size ?? headerSize;
		pendingPax = null;

		if (typeFlag === "1" || typeFlag === "2") {
			throw new CodeHostRefusal("CODE_HOST_SITE_SYMLINK_REFUSED", [effectivePath]);
		}
		if (typeFlag === "5") {
			if (effectiveSize !== 0) throw new CodeHostJobFailure(EXPORT_FAILED, "tar directory has non-zero size");
			const safeDir = normalizeSafeExportRelativePath(effectivePath, true);
			if (safeDir === null) throw new CodeHostRefusal("CODE_HOST_SITE_UNSUPPORTED_ENTRY", [effectivePath]);
			if (safeDir !== "") {
				const destDir = resolve(resolvedRoot, safeDir);
				if (!destDir.startsWith(`${resolvedRoot}/`)) {
					throw new CodeHostRefusal("CODE_HOST_SITE_UNSUPPORTED_ENTRY", [effectivePath]);
				}
				await ensureSubdirectories(resolvedRoot, safeDir, createdDirs);
			}
			continue;
		}
		if (typeFlag !== "0" && typeFlag !== "\0") {
			throw new CodeHostRefusal("CODE_HOST_SITE_UNSUPPORTED_ENTRY", [effectivePath]);
		}
		if (!Number.isSafeInteger(effectiveSize) || effectiveSize < 0 || effectiveSize > MAX_APP_SOURCE_TAR_BYTES) {
			throw new CodeHostJobFailure(EXPORT_FAILED, "tar file size out of range");
		}
		const safePath = normalizeSafeExportRelativePath(effectivePath, false);
		if (safePath === null) throw new CodeHostRefusal("CODE_HOST_SITE_UNSUPPORTED_ENTRY", [effectivePath]);
		const destFile = resolve(resolvedRoot, safePath);
		if (!destFile.startsWith(`${resolvedRoot}/`)) {
			throw new CodeHostRefusal("CODE_HOST_SITE_UNSUPPORTED_ENTRY", [effectivePath]);
		}
		const parentRel = dirname(safePath);
		if (parentRel !== ".") await ensureSubdirectories(resolvedRoot, parentRel, createdDirs);
		const fileMode = (mode & 0o100) !== 0 ? 0o755 : 0o644;
		const handle = await open(destFile, "wx", 0o600);
		try {
			await reader.pipeExact(effectiveSize, async (piece) => {
				let offset = 0;
				while (offset < piece.length) {
					const written = await handle.write(piece, offset, piece.length - offset);
					if (written.bytesWritten <= 0) throw new CodeHostJobFailure(EXPORT_FAILED, "short write");
					offset += written.bytesWritten;
				}
			});
			await handle.chmod(fileMode);
		} finally {
			await handle.close();
		}
		await reader.discardExact(padding(effectiveSize));
	}
}

async function assertSafeExportTreeEntries(run: Run, archiveSpec: string): Promise<void> {
	const listing = await run.gitOk(run.repo, ["ls-tree", "-r", "-z", "--", archiveSpec], EXPORT_FAILED, {
		maximumOutputBytes: MAX_LISTING,
	});
	for (let at = 0; at < listing.length; ) {
		const end = listing.indexOf(0, at);
		if (end < 0) throw new CodeHostJobFailure(EXPORT_FAILED, "truncated ls-tree entry");
		const entry = listing.subarray(at, end);
		at = end + 1;
		const tab = entry.indexOf(0x09);
		if (tab < 0) throw new CodeHostJobFailure(EXPORT_FAILED, "malformed ls-tree entry");
		const meta = entry.subarray(0, tab).toString("latin1");
		const path = entry.subarray(tab + 1).toString("utf8");
		const mode = meta.slice(0, meta.indexOf(" "));
		if (mode === "120000") {
			throw new CodeHostRefusal("CODE_HOST_SITE_SYMLINK_REFUSED", [path]);
		}
		if (mode !== "100644" && mode !== "100755") {
			throw new CodeHostRefusal("CODE_HOST_SITE_UNSUPPORTED_ENTRY", [path]);
		}
		if (normalizeSafeExportRelativePath(path, false) === null) {
			throw new CodeHostRefusal("CODE_HOST_SITE_UNSUPPORTED_ENTRY", [path]);
		}
	}
}

export async function exportCodeSiteSource(
	job: CodeHostJob,
	value: {
		repository: CloudCodingRepository;
		tree: string;
		kind?: "static" | "server" | "hybrid";
		useTreeDirectly?: boolean;
		subpath?: string | null;
	},
): Promise<{ sourceDir: string; cleanup: () => Promise<void> }> {
	const allowedKeys: string[] = ["repository", "tree"];
	if (typeof value === "object" && value !== null && "kind" in value && value.kind !== undefined) {
		allowedKeys.push("kind");
	}
	if (
		typeof value === "object" &&
		value !== null &&
		"useTreeDirectly" in value &&
		value.useTreeDirectly !== undefined
	) {
		allowedKeys.push("useTreeDirectly");
	}
	const hasSubpath = typeof value === "object" && value !== null && "subpath" in value && value.subpath !== undefined;
	if (hasSubpath) {
		allowedKeys.push("subpath");
	}
	const input = closed(value, allowedKeys);
	const rawRepo = input.repository;
	const tree = input.tree;
	const kind = input.kind;
	const useTreeDirectly = input.useTreeDirectly;
	const subpath = hasSubpath ? parseOptionalSurfaceSubpath(input.subpath) : null;
	const repository = keptRepositoryOf(rawRepo);
	if (typeof tree !== "string" || !SHA.test(tree)) throw new Error("INVALID_CODE_HOST_JOB");
	if (kind !== undefined && kind !== "static" && kind !== "server" && kind !== "hybrid") {
		throw new Error("INVALID_CODE_HOST_JOB");
	}
	if (useTreeDirectly !== undefined && typeof useTreeDirectly !== "boolean") {
		throw new Error("INVALID_CODE_HOST_JOB");
	}
	const sourceDir = await mkdtemp(join(tmpdir(), "qorpera-app-src-"));
	try {
		await withJob(job, repository, async (run) => {
			if (job.preparedKeptArea !== run.area) {
				if (!(await run.prepare(undefined, { readOnly: true })).seeded)
					throw new CodeHostRefusal("CODE_HOST_NOT_SEEDED", [run.area]);
				if ((await run.ref(CODE_AREA_IN_QORPERA_REF)) === null) {
					throw new CodeHostRefusal("CODE_HOST_AREA_FROM_GITHUB", [run.area]);
				}
			}
			const target = tree;
			const probeInput = subpath !== null ? `${target}\n${target}:${subpath}\n` : `${target}\n`;
			const probe = (
				await run.gitOk(run.repo, ["cat-file", "--batch-check"], EXPORT_FAILED, {
					stdin: Buffer.from(probeInput),
				})
			)
				.toString("latin1")
				.split("\n");
			if (!/^[0-9a-f]{40} (commit|tree) \d+$/.test(probe[0] ?? "")) {
				throw new CodeHostRefusal("CODE_HOST_SITE_TREE_UNKNOWN", [target]);
			}
			let archiveSpec = target;
			if (subpath !== null) {
				const subLine = probe[1] ?? "";
				if (!/^[0-9a-f]{40} tree \d+$/.test(subLine)) {
					throw new CodeSiteTreeInvalid({ code: "SITE_FOLDER_MISSING", path: subpath, variable: null });
				}
				archiveSpec = subLine.slice(0, 40);
			}
			await assertSafeExportTreeEntries(run, archiveSpec);

			const extractAbort = new AbortController();
			const onJobAbort = () => extractAbort.abort(job.signal.reason);
			if (job.signal.aborted) extractAbort.abort(job.signal.reason);
			else job.signal.addEventListener("abort", onJobAbort, { once: true });

			const stream = new PassThrough();
			let totalArchiveBytes = 0;
			let streamFailure: unknown;
			const extractPromise = extractSafeTarStream(stream, sourceDir, extractAbort.signal).catch((error) => {
				if (streamFailure === undefined) streamFailure = error;
				extractAbort.abort(error);
				throw error;
			});

			let archiveResult: Awaited<ReturnType<Run["git"]>> | undefined;
			let archiveError: unknown;
			try {
				archiveResult = await run.git(run.repo, ["archive", "--format=tar", archiveSpec], {
					maximumOutputBytes: MAX_APP_SOURCE_TAR_BYTES,
					signal: extractAbort.signal,
					onStdout(chunk) {
						totalArchiveBytes += chunk.length;
						if (totalArchiveBytes > MAX_APP_SOURCE_TAR_BYTES) {
							const overflow = new CodeHostJobFailure(EXPORT_FAILED, "app source archive exceeds 128 MB limit");
							if (streamFailure === undefined) streamFailure = overflow;
							stream.destroy(overflow);
							extractAbort.abort(overflow);
							return;
						}
						stream.write(Buffer.from(chunk));
					},
				});
			} catch (error) {
				archiveError = error;
				stream.destroy(error instanceof Error ? error : new Error(String(error)));
			} finally {
				job.signal.removeEventListener("abort", onJobAbort);
				if (!stream.destroyed) stream.end();
			}

			const [extractOutcome] = await Promise.allSettled([extractPromise]);
			if (streamFailure !== undefined) throw streamFailure;
			if (extractOutcome.status === "rejected") throw extractOutcome.reason;
			if (archiveError !== undefined) throw archiveError;
			if (!archiveResult || archiveResult.status !== 0) {
				throw new CodeHostJobFailure(EXPORT_FAILED, archiveResult?.stderr.trim() || "git archive failed");
			}
		});
	} catch (error) {
		await rm(sourceDir, { recursive: true, force: true }).catch(() => undefined);
		throw error;
	}
	return {
		sourceDir,
		cleanup: async () => {
			await rm(sourceDir, { recursive: true, force: true });
		},
	};
}

export async function readRepoDeployConfig(
	job: CodeHostJob,
	value: { repository: CloudCodingRepository; commitSha: string },
): Promise<{ rawConfig: string; paths: string[] } | null> {
	const input = closed(value, ["repository", "commitSha"]);
	const repository = keptRepositoryOf(input.repository);
	const commitSha = input.commitSha;
	if (typeof commitSha !== "string" || !SHA.test(commitSha)) throw new Error("INVALID_CODE_HOST_JOB");
	return withJob(job, repository, async (run) => {
		if (!(await run.prepare()).seeded) return null;
		if ((await run.ref(CODE_AREA_IN_QORPERA_REF)) === null) return null;
		const spec = `${commitSha}:.qorpera/deploy.json`;
		const probe = (
			await run.gitOk(run.repo, ["cat-file", "--batch-check"], READ_FAILED, {
				stdin: Buffer.from(`${spec}\n`),
			})
		)
			.toString("latin1")
			.trim();
		const parts = probe.split(" ");
		if (parts.length < 3 || parts[1] !== "blob") return null;
		const size = Number(parts[2]);
		if (!Number.isSafeInteger(size) || size <= 0 || size > 64 * 1024) return null;
		const rawConfig = (
			await run.gitOk(run.repo, ["cat-file", "blob", spec], READ_FAILED, {
				maximumOutputBytes: 64 * 1024,
			})
		).toString("utf8");
		const diffOut = (
			await run.gitOk(
				run.repo,
				[
					"-c",
					"core.quotePath=false",
					"diff-tree",
					"--no-commit-id",
					"--name-only",
					"-r",
					"-m",
					"--first-parent",
					"-z",
					commitSha,
				],
				READ_FAILED,
				{ maximumOutputBytes: 256 * 1024 },
			)
		).toString("utf8");
		const paths = diffOut.split("\0").filter((entry) => entry.length > 0);
		return { rawConfig, paths };
	});
}
