import { WireValueError } from "./wire-values.ts";

export const SURFACE_WHY_KEY = "why";
export const SURFACE_WHY_PREFIX = "post:";
export const SURFACE_WHY_PATH_CHARS = 300;
export const SURFACE_WHY_MAX_DEPTH = 64;

export const SURFACE_WHY_SHAPE = `"${SURFACE_WHY_PREFIX}<path of a *.report.json, from the interface folder>"`;

export const SURFACE_WHY_FORMAT = `A figure that rests on a research post names it: "${SURFACE_WHY_KEY}":${SURFACE_WHY_SHAPE}. It is written on the object that holds the figure: an item of facts or cards in the layout, an object in a list that facts or cards read, an entry of an economics file's "inputs" or of a plays, hypotheses or landscape file, or a chart, table or spec_list block, for all it shows. The page shows one quiet "Why" on that figure, which opens the post; a figure without "${SURFACE_WHY_KEY}" shows nothing more. A "${SURFACE_WHY_KEY}" is refused unless it names a research post in this folder, and shows on a page whose library holds that post. A post's "changes" and the figures that name it are one list kept twice: each figure a post changes carries its "${SURFACE_WHY_KEY}", and each figure that names a post is in that post's "changes" (page: the tab's title, line: the figure's label). A number no post backs carries no "${SURFACE_WHY_KEY}" and is not written as a finding. Before a figure names a post whose sources were last read more than 30 days ago, they are read again; a figure whose post is marked "Source changed" shows the mark on its "Why" (read_skill research-upkeep).`;

export interface SurfaceWhyPointer {
	readonly at: string;
	readonly post: string;
}

const REPORT_FILE = /\.report\.json$/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function postPathProblem(path: string): string | undefined {
	if (path === "" || path.trim() !== path) return `must be ${SURFACE_WHY_SHAPE}`;
	if (path.length > SURFACE_WHY_PATH_CHARS) return `names a path longer than ${SURFACE_WHY_PATH_CHARS} chars`;
	if (path.startsWith("/")) return "names a post outside this interface; write its path from the interface folder";
	if (path.includes("\\") || path.includes("\0") || /[\r\n]/.test(path)) return "has a backslash, NUL or line break";
	if (path.split("/").some((part) => part === "" || part === "." || part === ".."))
		return "has an empty part, . or .. in its path";
	if (!REPORT_FILE.test(path)) return "must name a *.report.json";
	return undefined;
}

export function parseSurfaceWhy(value: unknown, label = SURFACE_WHY_KEY): string {
	if (typeof value !== "string" || !value.startsWith(SURFACE_WHY_PREFIX))
		throw new WireValueError(label, `must be ${SURFACE_WHY_SHAPE}`);
	const problem = postPathProblem(value.slice(SURFACE_WHY_PREFIX.length));
	if (problem !== undefined) throw new WireValueError(label, problem);
	return value;
}

export function surfaceWhyPost(why: unknown): string | undefined {
	if (typeof why !== "string" || !why.startsWith(SURFACE_WHY_PREFIX)) return undefined;
	const path = why.slice(SURFACE_WHY_PREFIX.length);
	return postPathProblem(path) === undefined ? path : undefined;
}

export function readSurfaceWhy(value: unknown): string | undefined {
	return surfaceWhyPost(value) === undefined ? undefined : (value as string);
}

export function surfaceWhyPointers(value: unknown, label = ""): SurfaceWhyPointer[] {
	const found: SurfaceWhyPointer[] = [];
	const walk = (node: unknown, at: string, depth: number): void => {
		if (depth > SURFACE_WHY_MAX_DEPTH) return;
		if (Array.isArray(node)) {
			node.forEach((entry, index) => {
				walk(entry, `${at}[${index}]`, depth + 1);
			});
			return;
		}
		if (!isPlainObject(node)) return;
		for (const [key, entry] of Object.entries(node)) {
			const here = at === "" ? key : `${at}.${key}`;
			if (key === SURFACE_WHY_KEY && typeof entry === "string" && entry.startsWith(SURFACE_WHY_PREFIX)) {
				found.push({ at: here, post: parseSurfaceWhy(entry, here).slice(SURFACE_WHY_PREFIX.length) });
			} else {
				walk(entry, here, depth + 1);
			}
		}
	};
	walk(value, label, 0);
	return found;
}
