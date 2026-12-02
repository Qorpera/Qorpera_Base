import {
	compareSurfaceLibraryPosts,
	readSurfaceLibrary,
	type SurfaceLibraryOpen,
	type SurfaceReportFlag,
	surfaceLibraryThemeKey,
} from "@qorpera/contracts";
import { parseReportJson, type ReportDocument } from "./report-document.ts";

export interface LibraryPost {
	readonly path: string;
	readonly doc: ReportDocument;
	readonly number: string;
	readonly themeKey?: string;
	readonly themeName?: string;
	readonly sourceCount: number;
	readonly basis?: string;
	readonly checked?: string;
	readonly claims: readonly string[];
	readonly flags: readonly SurfaceReportFlag[];
	readonly flaggedClaims: readonly number[];
	readonly cover?: { readonly path: string; readonly alt: string };
	readonly drawn: LibraryDrawnCover;
	readonly related: readonly string[];
}

export interface LibraryDrawnCover {
	readonly hue: number;
	readonly figure?: string;
	readonly say: string;
}

export const LIBRARY_COVER_HUES = 8;

export interface LibraryTheme {
	readonly key: string;
	readonly name: string;
	readonly question?: string;
	readonly lead?: string;
	readonly icon?: string;
	readonly open: readonly SurfaceLibraryOpen[];
	readonly posts: readonly LibraryPost[];
}

export interface LibraryModel {
	readonly line?: string;
	readonly themes: readonly LibraryTheme[];
	readonly posts: readonly LibraryPost[];
	readonly featured: readonly LibraryPost[];
	readonly sourceCount: number;
	readonly pictures: readonly string[];
}

export interface LibraryInput {
	readonly paths: readonly string[];
	readonly text: (path: string) => { readonly value: string | undefined; readonly base: string | undefined };
	readonly file: unknown;
	readonly resolve: (path: string) => string | undefined;
}

const SOURCE_MARKS = /\s*\[\d{1,3}(?:\s*,\s*\d{1,3})*\]/g;
const AMOUNT = String.raw`\d{1,3}(?:[., \u00a0\u202f]\d{3})+(?:[.,]\d+)?|\d+(?:[.,]\d+)?`;
const SCALE = String.raw`(?:\s?(?:mio\.?|mia\.?|mrd\.?|millioner|millions?|milliarder|billions?|trillion|tusind|thousand|bn|mn|tn|[kKmMbB]))?`;
const WHOLE = String.raw`(?:${AMOUNT})(?![.,]?\d)`;
const RANGE = String.raw`(?:${WHOLE}\s?(?:[–-]|to|til)\s?)?`;
const UNIT_BEFORE = String.raw`(?:(?:US\$|[$€£])\s?|(?:kr\.?|DKK|SEK|NOK|EUR|USD|GBP)\s)`;
const UNIT_AFTER = String.raw`(?:US\$|[$€£%]|(?:kr\.|kroner|kr|DKK|SEK|NOK|EUR|USD|GBP|euros?|dollars?|pct\.?|percent|procent)(?![\p{L}\d]))`;
const COVER_FIGURE = new RegExp(
	String.raw`(?<![\p{L}\d.,])(?:${UNIT_BEFORE}${RANGE}${WHOLE}${SCALE}(?![\p{L}\d])|${RANGE}${WHOLE}${SCALE}\s?${UNIT_AFTER})`,
	"u",
);

export function coverFigure(text: string): string | undefined {
	return COVER_FIGURE.exec(text)?.[0].replace(/\s+/g, " ");
}

function readDocument(path: string, value: string, base: string | undefined): ReportDocument | undefined {
	const parsed = parseReportJson(path, value);
	if (!parsed) return undefined;
	const parsedBase = base ? parseReportJson(path, base) : undefined;
	return { ...parsed, changed: base !== value, ...(parsedBase ? { base: { ...parsedBase, changed: false } } : {}) };
}

function mostCommon(values: readonly string[]): string | undefined {
	const counts = new Map<string, number>();
	for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
	let best: string | undefined;
	for (const [value, count] of counts) if (best === undefined || count > (counts.get(best) ?? 0)) best = value;
	return best;
}

export function buildLibraryModel(input: LibraryInput): LibraryModel {
	const file = readSurfaceLibrary(input.file);
	const documents: ReportDocument[] = [];
	for (const path of input.paths) {
		const text = input.text(path);
		const doc = text.value ? readDocument(path, text.value, text.base) : undefined;
		if (doc) documents.push(doc);
	}
	documents.sort(compareSurfaceLibraryPosts);

	const names = new Map(file.themes.map((theme) => [surfaceLibraryThemeKey(theme.name), theme.name]));
	for (const doc of documents) {
		const theme = doc.evidence?.theme;
		if (theme && !names.has(surfaceLibraryThemeKey(theme))) names.set(surfaceLibraryThemeKey(theme), theme.trim());
	}
	const themeKeys = [...names.keys()];
	const pictures = new Set<string>();
	const numbered = documents.map((doc, index): LibraryPost => {
		const evidence = doc.evidence;
		const themeKey = evidence?.theme ? surfaceLibraryThemeKey(evidence.theme) : undefined;
		const themeName = themeKey === undefined ? undefined : names.get(themeKey);
		const sources = evidence?.sources ?? [];
		const coverPath = evidence?.cover ? input.resolve(evidence.cover.src) : undefined;
		if (coverPath) pictures.add(coverPath);
		const basis = mostCommon(sources.flatMap((source) => (source.kind ? [source.kind] : [])));
		const checked = doc.standing?.read ?? "";
		const claims = (evidence?.shortAnswer ?? []).map((claim) =>
			sources.length ? claim.replace(SOURCE_MARKS, "").trim() : claim,
		);
		const metric = doc.keyMetrics[0];
		const answer = claims[0];
		const figure = answer === undefined ? metric?.value : coverFigure(answer);
		const themeAt = themeKey === undefined ? -1 : themeKeys.indexOf(themeKey);
		return {
			path: doc.path,
			doc,
			number: String(index + 1).padStart(3, "0"),
			...(themeKey !== undefined && themeName !== undefined ? { themeKey, themeName } : {}),
			sourceCount: sources.length,
			...(basis ? { basis } : {}),
			...(checked ? { checked } : {}),
			claims,
			flags: doc.standing?.flags ?? [],
			flaggedClaims: doc.standing?.claims ?? [],
			...(coverPath && evidence?.cover ? { cover: { path: coverPath, alt: evidence.cover.alt } } : {}),
			drawn: {
				hue: themeAt < 0 ? 0 : 1 + (themeAt % (LIBRARY_COVER_HUES - 1)),
				...(figure ? { figure } : {}),
				say: answer ?? (metric?.value ? metric.label : doc.subtitle),
			},
			related: (evidence?.related ?? []).flatMap((path) => {
				const resolved = input.resolve(path);
				return resolved ? [resolved] : [];
			}),
		};
	});
	const posts = [...numbered].reverse();

	const themes: LibraryTheme[] = file.themes.map((theme) => {
		const icon = theme.icon ? input.resolve(theme.icon) : undefined;
		if (icon) pictures.add(icon);
		return {
			key: surfaceLibraryThemeKey(theme.name),
			name: theme.name,
			...(theme.question ? { question: theme.question } : {}),
			...(theme.lead ? { lead: theme.lead } : {}),
			...(icon ? { icon } : {}),
			open: theme.open,
			posts: [],
		};
	});
	for (const [key, name] of names) {
		if (!themes.some((theme) => theme.key === key)) themes.push({ key, name, open: [], posts: [] });
	}
	const filled = themes.map((theme): LibraryTheme => {
		const own = posts.filter((post) => post.themeKey === theme.key);
		const open = new Map(theme.open.map((item) => [item.what.toLowerCase(), item]));
		for (const post of own) {
			for (const item of post.doc.evidence?.notFound ?? []) {
				const known = open.get(item.what.toLowerCase());
				if (!known || (!known.note && item.note)) open.set(item.what.toLowerCase(), item);
			}
		}
		return { ...theme, open: [...open.values()], posts: own };
	});

	const byPath = new Map(posts.map((post) => [post.path, post]));
	const named = file.featured.flatMap((path) => {
		const resolved = input.resolve(path);
		const post = resolved ? byPath.get(resolved) : undefined;
		return post ? [post] : [];
	});
	return {
		...(file.line ? { line: file.line } : {}),
		themes: filled,
		posts,
		featured: named.length > 0 ? named : posts.slice(0, 1),
		sourceCount: posts.reduce((sum, post) => sum + post.sourceCount, 0),
		pictures: [...pictures],
	};
}
