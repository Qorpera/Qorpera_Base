import { isReadBuiltFile } from "./built-file-page.ts";
import { ANYTHING, type BuiltFileFacts, keepable } from "./built-file-words.ts";
import type { SiteManifestPayload } from "./site-blob-upload.ts";

export interface SourceDifference {
	readonly path: string;
	readonly status: string;
	readonly oldMode: string;
	readonly newMode: string;
	readonly before?: string | null;
	readonly after?: string | null;
	readonly unread?: boolean;
}

export type BuiltFactsByFile = ReadonlyMap<string, BuiltFileFacts | { readonly unread: string }>;

export interface BuiltDifference {
	readonly before: Readonly<Record<string, string>> | null;
	readonly after: Readonly<Record<string, string>> | null;
	readonly styles: Readonly<Record<string, string>>;
	readonly served: readonly string[];
	readonly same: Readonly<Record<string, string>>;
	readonly steered: boolean;
}

export type BuiltLoads = Pick<BuiltFileFacts, "loads" | "loose">;
export type BuiltLoadsByFile = ReadonlyMap<string, BuiltLoads | { readonly unread: string }>;

export interface ByItselfEvidence {
	readonly source: readonly SourceDifference[];
	readonly folder: string;
	readonly built: BuiltDifference;
	readonly loads: BuiltLoadsByFile;
	readonly facts: BuiltFactsByFile;
}

export interface ByItselfFacts {
	readonly says: "nothing_found" | "waits";
	readonly why: readonly string[];
	readonly saw: string;
}

const SOURCE_FILES_MAX = 499;
const REASONS_MAX = 20;
const SAMPLES_EACH = 3;
const SAW_MAX = 4_000;
const NAMED_MAX = 12;
export const COULD_NOT_BE_KEPT = "What was read could not be kept";

const A_SCRIPT = /\.[cm]?js$/i;
const CAN_LOAD = /\.(?:html?|[cm]?js|svg)$/i;
const LOADS_UNREAD = /\.(?:xht|xhtml|xml|xsl|xslt|mht|mhtml)$/i;
const A_PLAIN_NAME = /^[\w.@+~!$-]{1,100}$/;

const PLAIN_FOLDERS =
	/^(?:src|app|pages|components|views|layouts|lib|styles|css|js|assets|public|static|images|img|icons|data|content|locales|i18n|docs?|tests?|__tests__|e2e|spec)\/./;
const PLAIN_AT_THE_TOP = /^[^/]+\.(?:html?|css|md)$/i;
const A_TEST = /(?:^|\/)(?:tests?|__tests__|e2e|spec)\/|\.(?:test|spec)\.[a-z]+$/i;
const PLAIN_KINDS = /\.(?:html?|css|m?js|jsx|m?ts|tsx|svelte|vue|json|svg|png|jpe?g|webp|avif|gif|ico|woff2?|md|txt)$/i;
const A_LOCK = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|[^/]*\.lockb?|[^/]*-lock\.(?:ya?ml|json))$/i;
const THE_BUILD =
	/(?:^|\/)(?:package\.json|build\.[a-z]+|make[^/]*|dockerfile|[^/]*\.config\.[a-z]+|[tj]sconfig[^/]*\.json|_headers|_redirects|qorpera\.json|surface\.json|vercel\.json|netlify\.toml)$|(?:^|\/)(?:scripts?|tools?|plugins?|patches|vendor|node_modules|bin|config)\/|(?:^|\/)\./i;
const SAVED = /\.sql$|(?:^|\/)(?:migrations?|supabase|prisma|drizzle|schema)(?:\/|\.)/i;
const ODD_NAME = /[^\w./@()[\]+-]|(?:^|\/)\.\.?(?:\/|$)/;
const AT_THE_BUILD =
	/\b(?:node:|child_process|worker_threads|process\s*(?:\.|\[)|import\.meta\.(?:env|glob|dirname|filename)|globalThis\s*\.\s*process|Deno\b|Bun\b|require\s*\(|createRequire|__dirname|__filename)|["'](?:fs|path|os|http|https|net|vm|crypto|module)(?:\/[a-z]+)?["']/g;
const PICTURES = /\.(?:svg|png|jpe?g|webp|avif|gif|ico|bmp|mp4|webm|mov|mp3|wav|ogg)$/i;
const FONTS = /\.(?:woff2?|ttf|otf|eot)$/i;
export const HOLDS_CODE = /\.(?:m?[jt]sx?|svelte|vue)$/i;
const A_PAGE = /\.html?$/i;

class Found {
	readonly #samples = new Map<string, string[]>();
	#notes = "";
	note(text: string): void {
		this.#notes += `${keepable(text)}\n`;
	}
	add(code: string, sample: string): void {
		const known = this.#samples.get(code) ?? [];
		if (known.length < SAMPLES_EACH && !known.includes(sample)) known.push(sample);
		this.#samples.set(code, known);
	}
	answer(): ByItselfFacts {
		const why = [...this.#samples.keys()].slice(0, REASONS_MAX);
		const saw = [...this.#samples]
			.flatMap(([code, samples]) => samples.map((sample) => `${code}: ${sample}`))
			.map(keepable)
			.join("\n");
		return {
			says: why.length > 0 ? "waits" : "nothing_found",
			why,
			saw: `${this.#notes}${saw}`
				.trim()
				.slice(0, SAW_MAX)
				.replace(/\p{Cs}/gu, ""),
		};
	}
}

function countOf(text: string | null | undefined, pattern: RegExp): Map<string, number> {
	const counts = new Map<string, number>();
	for (const found of (text ?? "").match(pattern) ?? []) counts.set(found, (counts.get(found) ?? 0) + 1);
	return counts;
}

function judgeSource(found: Found, source: readonly SourceDifference[], folder: string): void {
	if (source.length === 0) found.add("no_change", "the commit changes nothing");
	if (source.length > SOURCE_FILES_MAX) found.add("too_many_files", `${source.length} files`);
	const root = folder.replace(/^\/+|\/+$/g, "");
	for (const file of source) {
		const shown = JSON.stringify(file.path).slice(1, 120);
		const path =
			root === "" || root === "."
				? file.path
				: file.path.startsWith(`${root}/`)
					? file.path.slice(root.length + 1)
					: null;
		if (
			![file.oldMode, file.newMode].every((mode) => mode === "100644" || mode === "000000") ||
			!/^[AMD]$/.test(file.status)
		)
			found.add("a_link_or_program", `${shown} ${file.oldMode} ${file.newMode}`);
		if (path === null) {
			found.add("outside_its_folder", shown);
			continue;
		}
		if (ODD_NAME.test(path) || path.length > 300) found.add("odd_file_name", shown);
		if (A_LOCK.test(path)) found.add("the_lock_file", shown);
		else if (SAVED.test(path)) found.add("what_is_saved", shown);
		else if (THE_BUILD.test(path)) found.add("how_it_is_built", shown);
		else if (!(PLAIN_FOLDERS.test(path) || PLAIN_AT_THE_TOP.test(path)) || !PLAIN_KINDS.test(path))
			found.add("other_files", shown);
		if (A_TEST.test(path)) {
			if (file.status === "D") found.add("a_test_is_gone", shown);
			continue;
		}
		if (file.unread) found.add("cannot_read_the_source", shown);
		const earlier = countOf(file.before, AT_THE_BUILD);
		for (const [word, count] of countOf(file.after, AT_THE_BUILD))
			if (count > (earlier.get(word) ?? 0)) found.add("how_it_is_built", `${shown} ${word}`);
	}
}

function factsOf(found: Found, evidence: ByItselfEvidence, path: string, sha256: string): BuiltFileFacts | null {
	const facts = evidence.facts.get(sha256);
	if (facts === undefined) found.add("not_read", path);
	else if ("unread" in facts)
		found.add(facts.unread === COULD_NOT_BE_KEPT ? "could_not_be_kept" : "cannot_read", `${path}: ${facts.unread}`);
	else return facts;
	return null;
}

const SERVED = ["redirects", "headers", "spa_fallback", "not_found_page"] as const;
export const HOLDS_STYLES = /\.(?:css|html?)$/i;

export function builtDifference(
	before: SiteManifestPayload | null,
	after: SiteManifestPayload | null,
): BuiltDifference {
	const only = (one: SiteManifestPayload | null, other: SiteManifestPayload | null) =>
		one &&
		Object.fromEntries(
			Object.entries(one.files)
				.filter(([path, { sha256 }]) => other?.files[path]?.sha256 !== sha256)
				.map(([path, { sha256 }]) => [path, sha256]),
		);
	return {
		before: only(before, after),
		after: only(after, before),
		styles: Object.fromEntries(
			Object.entries(after?.files ?? {})
				.filter(([path]) => HOLDS_STYLES.test(path))
				.map(([path, { sha256 }]) => [path, sha256]),
		),
		same: Object.fromEntries(
			Object.entries(after?.files ?? {})
				.filter(([path, { sha256 }]) => before?.files[path]?.sha256 === sha256 && mayLoad(path))
				.map(([path, { sha256 }]) => [path, sha256]),
		),
		steered: [before, after].some((one) => (one?.redirects ?? []).length > 0),
		served: SERVED.filter((part) => JSON.stringify(before?.[part] ?? null) !== JSON.stringify(after?.[part] ?? null)),
	};
}

const mayLoad = (path: string): boolean => CAN_LOAD.test(path) || LOADS_UNREAD.test(path);
type Files = Readonly<Record<string, string>>;

// WHY: a script with neither import nor export may stand on somebody else's page, so only loose parts of a program can be found unloaded.
function notLoaded(files: Files, loads: BuiltLoadsByFile): ReadonlySet<string> {
	const loose = new Map<string, string>();
	const open: string[] = [];
	for (const [path, sha256] of Object.entries(files)) {
		if (LOADS_UNREAD.test(path)) return new Set();
		if (!CAN_LOAD.test(path)) continue;
		const known = loads.get(sha256);
		const name = path.slice(path.lastIndexOf("/") + 1);
		if (A_SCRIPT.test(path) && A_PLAIN_NAME.test(name) && known && "loose" in known && known.loose)
			loose.set(path, name.toLowerCase());
		else open.push(path);
	}
	while (open.length > 0) {
		const known = loads.get(files[open.pop() as string] as string);
		if (!known || "unread" in known || known.loads.includes(ANYTHING)) return new Set();
		for (const [path, name] of loose)
			if (known.loads.some((end) => name.endsWith(end))) {
				loose.delete(path);
				open.push(path);
			}
	}
	return new Set(loose.keys());
}

export function filesThatLoad(built: BuiltDifference): string[] {
	if (built.steered) return [];
	return [
		...new Set(
			[built.before ?? {}, built.after ?? {}, built.same].flatMap((files) =>
				Object.entries(files)
					.filter(([path]) => CAN_LOAD.test(path))
					.map(([, sha256]) => sha256),
			),
		),
	];
}

export function whatIsLoaded(
	built: BuiltDifference,
	loads: BuiltLoadsByFile,
): { readonly before: Files | null; readonly after: Files | null; readonly aside: readonly string[] } {
	const { before, after, same } = built;
	if (before === null || after === null || built.steered) return { before, after, aside: [] };
	const [had, has] = [notLoaded({ ...same, ...before }, loads), notLoaded({ ...same, ...after }, loads)];
	const loaded = (files: Files, without: ReadonlySet<string>, other: ReadonlySet<string>): Files =>
		Object.fromEntries([
			...Object.entries(files).filter(([path]) => !without.has(path)),
			...Object.entries(same).filter(([path]) => !without.has(path) && other.has(path)),
		]);
	return {
		before: loaded(before, had, has),
		after: loaded(after, has, had),
		aside: [
			...new Set([
				...Object.keys(before).filter((path) => had.has(path)),
				...Object.keys(after).filter((path) => has.has(path)),
			]),
		].sort(),
	};
}

export function filesToCompare(built: BuiltDifference, loads: BuiltLoadsByFile): string[] {
	const { before, after } = whatIsLoaded(built, loads);
	const [had, has] = [new Set(Object.values(before ?? {})), new Set(Object.values(after ?? {}))];
	const changed = [
		...Object.entries(before ?? {}).filter(([, sha256]) => !has.has(sha256)),
		...Object.entries(after ?? {}).filter(([, sha256]) => !had.has(sha256)),
	];
	return [
		...new Set([
			...changed.filter(([path]) => isReadBuiltFile(path) && !PICTURES.test(path)).map(([, sha256]) => sha256),
			...Object.values(built.styles),
		]),
	];
}

function judgeBuilt(found: Found, evidence: ByItselfEvidence): void {
	const { styles, served } = evidence.built;
	const { before, after, aside } = whatIsLoaded(evidence.built, evidence.loads);
	if (aside.length > 0)
		found.note(
			`not loaded, not compared: ${aside.slice(0, NAMED_MAX).join(", ").slice(0, 900)}${aside.length > NAMED_MAX ? ` and ${aside.length - NAMED_MAX} more` : ""}`,
		);
	if (before === null || after === null) {
		if (after === null) found.add("not_built", "no build of this commit");
		if (before === null) found.add("nothing_live_to_compare", "no record of the live version");
		return;
	}
	for (const part of served) found.add("how_it_is_served", part);
	const [had, has] = [new Set(Object.values(before)), new Set(Object.values(after))];
	for (const path of Object.keys(after)) if (A_PAGE.test(path) && !before[path]) found.add("new_page_address", path);
	for (const path of Object.keys(before)) if (A_PAGE.test(path) && !after[path]) found.add("page_address_gone", path);
	const earlierPaths = new Map(Object.entries(before).map(([path, sha256]) => [sha256, path]));
	for (const [path, sha256] of Object.entries(after)) {
		const earlier = earlierPaths.get(sha256);
		if (earlier === undefined || before[path] === undefined || before[path] === sha256) continue;
		found.add(
			PICTURES.test(path) ? "a_picture" : A_PAGE.test(path) ? "new_page_address" : "which_code_runs",
			`${earlier} now stands at ${path}`,
		);
	}
	const hadMaps = Object.keys(before).some((path) => path.endsWith(".map"));
	const counts = new Map<string, [change: number, sample: string]>();
	const worn = new Map<string, number>();
	let whole = true;
	for (const [files, others, sign] of [
		[before, has, -1],
		[after, had, 1],
	] as const) {
		const seen = new Set<string>();
		for (const [path, sha256] of Object.entries(files)) {
			if (others.has(sha256) || seen.has(sha256)) continue;
			seen.add(sha256);
			if (PICTURES.test(path)) found.add("a_picture", path);
			else if (FONTS.test(path)) found.add("a_font", path);
			else if (!isReadBuiltFile(path)) {
				if (!(path.endsWith(".map") && hadMaps)) found.add("another_kind_of_file", path);
			} else {
				const facts = factsOf(found, evidence, path, sha256);
				whole &&= facts !== null;
				for (const [id, [count, sample]] of Object.entries(facts?.facts ?? {}))
					counts.set(id, [(counts.get(id)?.[0] ?? 0) + sign * count, sample]);
				for (const [name, count] of Object.entries(facts?.classes ?? {}))
					worn.set(name, (worn.get(name) ?? 0) + sign * count);
			}
		}
	}
	if (!whole) return;
	const orders = new Map<string, { more: boolean; less: boolean }>();
	for (const [id, [change, sample]] of counts) {
		const when = id[0];
		if (when === "~") {
			const list = id.slice(0, id.lastIndexOf(":"));
			const known = orders.get(list) ?? { more: false, less: false };
			const now = { more: known.more || change > 0, less: known.less || change < 0 };
			orders.set(list, now);
			if (now.more && now.less) found.add("chooses_for_them", sample);
			continue;
		}
		if (change === 0 || (when === "+" && change < 0) || (when === "-" && change > 0)) continue;
		found.add(id.slice(1, id.indexOf(":")), sample);
	}
	if (![...worn.values()].some((count) => count > 0)) return;
	for (const [path, sha256] of Object.entries(styles))
		for (const name of factsOf(found, evidence, path, sha256)?.hiding ?? [])
			if ((worn.get(name) ?? 0) > 0) found.add("hides_something", `class ${name}`);
}

export function judgeByItself(evidence: ByItselfEvidence): ByItselfFacts {
	const found = new Found();
	judgeSource(found, evidence.source, evidence.folder);
	judgeBuilt(found, evidence);
	return found.answer();
}
