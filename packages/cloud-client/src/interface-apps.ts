import { POSTGRES_UUID_PATTERN as UUID } from "@qorpera/contracts";
import { CLOUD_MEMBER_DATA_DATABASE, CLOUD_MEMBER_DATA_QUESTION } from "./cloud-member-data.ts";
import { AGENT_COLOURS, type AgentColour, companyPathKey } from "./company-state-shared.ts";
import { INTERFACE_EMBLEMS, type InterfaceEmblem, isInterfaceName } from "./interfaces.ts";
import { parseTomlSubset, TomlSubsetError } from "./toml-subset.ts";

export const APPS_FOLDER = "apps";
export const APP_MANIFEST = "app.toml";
export const APP_MANIFEST_MAX_BYTES = 4 * 1024;
export const APP_NAME_MAX_CHARS = 60;
export const APP_ABOUT_MAX_CHARS = 200;
export const APP_DEFAULT_ENTRY = "index.html";
export const APP_DEFAULT_EMBLEM: InterfaceEmblem = "page";
export const OWED_APPS = Object.freeze(["products", "money", "ads"] as const);
export const APP_READS = Object.freeze([
	"files",
	"tables",
	"todos",
	"agents",
	"questions",
	"data",
	"reading",
	"money",
	"site",
] as const);
export type AppRead = (typeof APP_READS)[number];
export const APP_NUMBERS_DATABASE = "qorpera";

export function appNumbersRead(question: string): "money" | "site" | null {
	if (/^money-[a-z0-9]/.test(question)) return "money";
	if (question === "sites" || /^site-[a-z0-9]/.test(question) || /^app-[a-z0-9]/.test(question)) return "site";
	return null;
}
export const APP_CLOSED_FOLDERS: readonly string[] = Object.freeze([
	"qorperaos",
	"hooks",
	"digital-post",
	"bank",
	"members",
	"code",
]);
export const APP_WRITE_ANSWERS = "answers";
export const APP_WRITE_TABLE = "table:";
export const APP_WRITE_DATA = "data:";
export type AppWrite =
	| typeof APP_WRITE_ANSWERS
	| `${typeof APP_WRITE_TABLE}${string}`
	| `${typeof APP_WRITE_DATA}${string}/${string}`;
export const APP_WRITES_MAX = 16;
export const APP_WRITE_KEPT_TABLES: readonly string[] = Object.freeze(["areas"]);
export const APP_WRITES_SHAPE = `a list of at most ${APP_WRITES_MAX} of ${APP_WRITE_ANSWERS}, ${APP_WRITE_TABLE}<name>, and ${APP_WRITE_DATA}<database>/<change>`;

export function appWriteTable(write: string): string | null {
	return write.startsWith(APP_WRITE_TABLE) ? write.slice(APP_WRITE_TABLE.length) : null;
}

export function appWriteData(write: string): { readonly database: string; readonly change: string } | null {
	if (!write.startsWith(APP_WRITE_DATA)) return null;
	const parts = write.slice(APP_WRITE_DATA.length).split("/");
	const [database = "", change = ""] = parts;
	if (
		parts.length !== 2 ||
		database === APP_NUMBERS_DATABASE ||
		!CLOUD_MEMBER_DATA_DATABASE.test(database) ||
		!CLOUD_MEMBER_DATA_QUESTION.test(change)
	)
		return null;
	return { database, change };
}

export function parseAppWrites(
	value: unknown,
): { readonly writes: readonly AppWrite[] } | { readonly problem: string } {
	if (!Array.isArray(value) || value.length > APP_WRITES_MAX) return { problem: `writes must be ${APP_WRITES_SHAPE}` };
	const writes: AppWrite[] = [];
	for (const write of value) {
		const table = typeof write === "string" ? appWriteTable(write) : null;
		const data = typeof write === "string" ? appWriteData(write) : null;
		if (write !== APP_WRITE_ANSWERS && (table === null || !isInterfaceName(table)) && data === null)
			return { problem: `writes must be ${APP_WRITES_SHAPE}` };
		if (table !== null && APP_WRITE_KEPT_TABLES.includes(table))
			return { problem: `writes may not name the table ${table}: members change it on its own page` };
		if (!writes.includes(write as AppWrite)) writes.push(write as AppWrite);
	}
	return { writes };
}

export const APP_KITS = Object.freeze([
	"explainer",
	"model",
	"board",
	"path",
	"object",
	"curve",
	"stack",
	"shelf",
	"map",
	"ring",
	"flow",
	"program",
] as const);
export type AppKit = (typeof APP_KITS)[number];

export const APP_FILE_TYPES: Readonly<Record<string, string>> = Object.freeze({
	html: "text/html",
	htm: "text/html",
	css: "text/css",
	js: "text/javascript",
	mjs: "text/javascript",
	json: "application/json",
	txt: "text/plain",
	md: "text/markdown",
	csv: "text/csv",
	xml: "application/xml",
	map: "application/json",
	svg: "image/svg+xml",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	avif: "image/avif",
	bmp: "image/bmp",
	ico: "image/x-icon",
	mp4: "video/mp4",
	webm: "video/webm",
	mov: "video/quicktime",
	m4v: "video/mp4",
	mp3: "audio/mpeg",
	m4a: "audio/mp4",
	aac: "audio/aac",
	wav: "audio/wav",
	ogg: "audio/ogg",
	oga: "audio/ogg",
	opus: "audio/ogg",
	flac: "audio/flac",
	woff2: "font/woff2",
	woff: "font/woff",
	ttf: "font/ttf",
	otf: "font/otf",
	glb: "model/gltf-binary",
	gltf: "model/gltf+json",
	bin: "application/octet-stream",
	obj: "model/obj",
	usdz: "model/vnd.usdz+zip",
	hdr: "image/vnd.radiance",
	exr: "image/x-exr",
	ktx2: "image/ktx2",
	wasm: "application/wasm",
	pdf: "application/pdf",
});
export const APP_BINARY_KINDS: ReadonlySet<string> = new Set([
	"png",
	"jpg",
	"jpeg",
	"gif",
	"webp",
	"avif",
	"bmp",
	"ico",
	"mp4",
	"webm",
	"mov",
	"m4v",
	"mp3",
	"m4a",
	"aac",
	"wav",
	"ogg",
	"oga",
	"opus",
	"flac",
	"woff2",
	"woff",
	"ttf",
	"otf",
	"glb",
	"bin",
	"usdz",
	"hdr",
	"exr",
	"ktx2",
	"wasm",
	"pdf",
]);

export function appMediaType(path: string): string {
	return APP_FILE_TYPES[appFileKind(path)] ?? "application/octet-stream";
}

export interface AppManifest {
	readonly name: string;
	readonly about: string | null;
	readonly emblem: InterfaceEmblem;
	readonly colour: AgentColour | null;
	readonly entry: string;
	readonly owner: string | null;
	readonly posted: boolean;
	readonly reads: readonly AppRead[];
	readonly writes: readonly AppWrite[];
	readonly concept: boolean;
	readonly cover: string | null;
	readonly kit: AppKit | null;
}

export interface AppProblem {
	readonly line: number | null;
	readonly message: string;
}

export type AppManifestParse =
	| { readonly ok: true; readonly manifest: AppManifest }
	| { readonly ok: false; readonly problems: readonly AppProblem[] };

const KEYS = [
	"name",
	"about",
	"emblem",
	"colour",
	"entry",
	"owner",
	"posted",
	"reads",
	"writes",
	"concept",
	"cover",
	"kit",
];
export const APP_COVER_KINDS: ReadonlySet<string> = new Set(["png", "jpg", "jpeg", "webp"]);

export function appFileKind(path: string): string {
	const name = path.slice(path.lastIndexOf("/") + 1);
	const dot = name.lastIndexOf(".");
	return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export function appRelativePath(value: string): string | null {
	if (value.length === 0 || value.length > 1024 || /[\\\0?#]/.test(value) || /^[a-z][a-z0-9+.-]*:/i.test(value))
		return null;
	const path = value.startsWith("./") ? value.slice(2) : value;
	const parts = path.split("/");
	if (parts.some((part) => part === "" || part === "." || part === "..")) return null;
	return path;
}

export function appFolder(name: string): string | null {
	return isInterfaceName(name) ? `${APPS_FOLDER}/${name}` : null;
}

export function appPath(path: string): { readonly name: string; readonly inner: string } | null {
	const key = companyPathKey(path);
	if (!key.startsWith(`${APPS_FOLDER}/`)) return null;
	const rest = key.slice(APPS_FOLDER.length + 1);
	const slash = rest.indexOf("/");
	const name = slash === -1 ? rest : rest.slice(0, slash);
	if (!isInterfaceName(name)) return null;
	return { name, inner: slash === -1 ? "" : rest.slice(slash + 1) };
}

export function isAppManifestPath(path: string): boolean {
	const app = appPath(path);
	return app !== null && app.inner === APP_MANIFEST;
}

export function parseAppManifest(text: string): AppManifestParse {
	if (new TextEncoder().encode(text).byteLength > APP_MANIFEST_MAX_BYTES)
		return {
			ok: false,
			problems: [{ line: null, message: `app.toml is larger than ${APP_MANIFEST_MAX_BYTES} bytes` }],
		};
	let document: ReturnType<typeof parseTomlSubset>;
	try {
		document = parseTomlSubset(text);
	} catch (error) {
		if (error instanceof TomlSubsetError)
			return { ok: false, problems: [{ line: error.line, message: error.message }] };
		throw error;
	}
	const value = document.value;
	const problems: AppProblem[] = [];
	const line = (key: string) => document.lines.get(key) ?? null;
	const problem = (key: string, message: string) => problems.push({ line: line(key), message });
	for (const key of Object.keys(value))
		if (!KEYS.includes(key)) problem(key, `${key} is not a key of app.toml (it has ${KEYS.join(", ")})`);
	const text_ = (key: string, max: number, required: boolean): string | null => {
		const raw = value[key];
		if (raw === undefined) {
			if (required) problem(key, `${key} is missing`);
			return null;
		}
		if (typeof raw !== "string") {
			problem(key, `${key} must be text`);
			return null;
		}
		const trimmed = raw.trim();
		if ((required && trimmed.length === 0) || [...trimmed].length > max || /[\0-\x1f\x7f]/.test(trimmed)) {
			problem(key, `${key} must be one line of ${required ? "1–" : "at most "}${max} characters`);
			return null;
		}
		return trimmed.length === 0 ? null : trimmed;
	};
	const choice = <T extends string>(key: string, options: readonly T[]): T | null => {
		const raw = value[key];
		if (raw === undefined) return null;
		if (typeof raw !== "string" || !(options as readonly string[]).includes(raw)) {
			problem(key, `${key} must be one of ${options.join(", ")}`);
			return null;
		}
		return raw as T;
	};
	const name = text_("name", APP_NAME_MAX_CHARS, true);
	const about = text_("about", APP_ABOUT_MAX_CHARS, false);
	const emblem = choice("emblem", INTERFACE_EMBLEMS) ?? APP_DEFAULT_EMBLEM;
	const colour = choice("colour", AGENT_COLOURS);
	let entry = APP_DEFAULT_ENTRY;
	if (value.entry !== undefined) {
		const relative = typeof value.entry === "string" ? appRelativePath(value.entry) : null;
		const kind = relative === null ? "" : appFileKind(relative);
		if (relative === null || (kind !== "html" && kind !== "htm"))
			problem("entry", "entry must be a relative path to an .html file in the app's folder");
		else entry = relative;
	}
	let owner: string | null = null;
	if (value.owner !== undefined) {
		if (typeof value.owner !== "string" || !UUID.test(value.owner.toLowerCase()))
			problem("owner", "owner must be the id of the agent that made the app");
		else owner = value.owner.toLowerCase();
	}
	let posted = false;
	if (value.posted !== undefined) {
		if (typeof value.posted !== "boolean") problem("posted", "posted must be true or false");
		else posted = value.posted;
	}
	let concept = false;
	if (value.concept !== undefined) {
		if (typeof value.concept !== "boolean") problem("concept", "concept must be true or false");
		else concept = value.concept;
	}
	let cover: string | null = null;
	if (value.cover !== undefined) {
		const relative = typeof value.cover === "string" ? appRelativePath(value.cover) : null;
		if (relative === null || !APP_COVER_KINDS.has(appFileKind(relative)))
			problem("cover", "cover must be a relative path to a .png, .jpg or .webp picture in the app's folder");
		else cover = relative;
	}
	const reads: AppRead[] = [];
	if (value.reads !== undefined) {
		if (!Array.isArray(value.reads)) problem("reads", `reads must be a list of ${APP_READS.join(", ")}`);
		else
			for (const read of value.reads) {
				if (typeof read !== "string" || !(APP_READS as readonly string[]).includes(read))
					problem("reads", `reads must be a list of ${APP_READS.join(", ")}`);
				else if (!reads.includes(read as AppRead)) reads.push(read as AppRead);
			}
	}
	let writes: readonly AppWrite[] = [];
	if (value.writes !== undefined) {
		const parsed = parseAppWrites(value.writes);
		if ("problem" in parsed) problem("writes", parsed.problem);
		else writes = parsed.writes;
	}
	const kit = choice("kit", APP_KITS);
	if (kit !== null && entry !== APP_DEFAULT_ENTRY)
		problem("entry", `an app made from a kit opens ${APP_DEFAULT_ENTRY}: leave entry out`);
	if (problems.length > 0 || name === null) return { ok: false, problems };
	return {
		ok: true,
		manifest: { name, about, emblem, colour, entry, owner, posted, reads, writes, concept, cover, kit },
	};
}

export function tomlString(value: string): string {
	return `"${value.replace(/[\\"]/g, (char) => `\\${char}`).replace(/[\0-\x1f\x7f]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)}"`;
}

export function writeAppManifest(manifest: AppManifest): string {
	const lines = [`name = ${tomlString(manifest.name)}`];
	if (manifest.about) lines.push(`about = ${tomlString(manifest.about)}`);
	lines.push(`emblem = ${tomlString(manifest.emblem)}`);
	if (manifest.colour) lines.push(`colour = ${tomlString(manifest.colour)}`);
	lines.push(`entry = ${tomlString(manifest.entry)}`);
	if (manifest.owner) lines.push(`owner = ${tomlString(manifest.owner)}`);
	lines.push(`posted = ${manifest.posted}`);
	if (manifest.reads.length > 0) lines.push(`reads = [${manifest.reads.map(tomlString).join(", ")}]`);
	if (manifest.writes.length > 0) lines.push(`writes = [${manifest.writes.map(tomlString).join(", ")}]`);
	if (manifest.concept) lines.push("concept = true");
	if (manifest.cover) lines.push(`cover = ${tomlString(manifest.cover)}`);
	if (manifest.kit) lines.push(`kit = ${tomlString(manifest.kit)}`);
	return `${lines.join("\n")}\n`;
}

export function setAppPosted(text: string, posted: boolean): string | null {
	const parsed = parseAppManifest(text);
	if (!parsed.ok) return null;
	const at = /^([ \t]*posted[ \t]*=[ \t]*)(true|false)([ \t]*(?:#.*)?)$/m;
	const next = at.test(text)
		? text.replace(at, (_line, head: string, _old: string, tail: string) => `${head}${posted}${tail}`)
		: `${text}${text.length === 0 || text.endsWith("\n") ? "" : "\n"}posted = ${posted}\n`;
	const check = parseAppManifest(next);
	return check.ok && check.manifest.posted === posted ? next : null;
}

export function appLinkName(href: string): string | undefined {
	if (!href.startsWith("app:")) return undefined;
	const name = href.slice(4);
	return isInterfaceName(name) ? name : undefined;
}
