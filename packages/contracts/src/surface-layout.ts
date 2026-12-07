import {
	SURFACE_LIBRARY_DEFAULT_FILE,
	SURFACE_LIBRARY_DEFAULT_MATCH,
	SURFACE_LIBRARY_FORMAT,
} from "./surface-library.ts";
import { SURFACE_REPORT_FORMAT } from "./surface-report.ts";
import { SURFACE_TALK_FORMAT, SURFACE_TALKS_DEFAULT_MATCH } from "./surface-talk.ts";
import { parseSurfaceWhy, SURFACE_WHY_FORMAT } from "./surface-why.ts";
import { isRecord, utf8ByteLength, WireValueError } from "./wire-values.ts";

export const SURFACE_LAYOUT_PATH = "layout.json";
export const SURFACE_LAYOUT_SCHEMA = "qorpera.surface-layout/v1";
export const SURFACE_LAYOUT_MAX_BYTES = 64 * 1024;
export const SURFACE_LAYOUT_MAX_TABS = 12;
export const SURFACE_LAYOUT_MAX_TAB_NODES = 24;
export const SURFACE_LAYOUT_MAX_BLOCKS = 64;
export const SURFACE_LAYOUT_TAB_TITLE_CHARS = 40;
export const SURFACE_LAYOUT_HEADING_CHARS = 80;
export const SURFACE_LAYOUT_LABEL_CHARS = 40;
export const SURFACE_LAYOUT_CAPTION_CHARS = 160;
export const SURFACE_LAYOUT_ID_CHARS = 40;
export const SURFACE_LAYOUT_KEY_CHARS = 64;
export const SURFACE_LAYOUT_BINDING_CHARS = 600;
export const SURFACE_LAYOUT_GLOB_CHARS = 128;
export const SURFACE_LAYOUT_MAX_KEYS = 16;
export const SURFACE_LAYOUT_MAX_GLOBS = 16;
export const SURFACE_GLOB_MAX_PARTS = 16;
export const SURFACE_GLOB_MAX_DEEP_PARTS = 4;
export const SURFACE_GLOB_MAX_STARS_PER_PART = 4;
export const SURFACE_LAYOUT_MAX_COLUMNS = 12;
export const SURFACE_FACTS_MAX = 8;
export const SURFACE_CARDS_MAX = 6;
export const SURFACE_SOURCE_MIN_CHOICES = 2;
export const SURFACE_SOURCE_MAX_CHOICES = 6;
export const SURFACE_FACTS_DEFAULT_TAKE = 4;
export const SURFACE_FACT_FIGURE_CHARS = 18;
export const SURFACE_STAGE_DEFAULT_MODEL = "object.json";
export const SURFACE_MODULE_MIN_HEIGHT = 120;
export const SURFACE_MODULE_MAX_HEIGHT = 1600;
export const SURFACE_ROW_MIN_BLOCKS = 2;
export const SURFACE_ROW_MAX_BLOCKS = 3;
export const SURFACE_BRAND_GROUNDS = ["light", "dark"] as const;
export const SURFACE_PICTURE_EXTENSIONS = [".svg", ".png", ".webp", ".jpg", ".jpeg"] as const;

export const SURFACE_ASK_DATABASE_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;
export const SURFACE_ASK_QUESTION_PATTERN = /^(?=.{1,60}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SURFACE_ASK_PARAM_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;
export const SURFACE_ASK_MAX_PARAMS = 16;
export const SURFACE_ASK_PARAM_CHARS = 200;
export const SURFACE_ASK_MAX_Y = 8;
export const SURFACE_ASK_FIELDS = [
	"ask",
	"params",
	"pick",
	"x",
	"y",
	"series",
	"kind",
	"stacked",
	"unit",
	"against",
	"estimate",
] as const;
export const SURFACE_ASK_AGAINST = ["previous"] as const;
export const SURFACE_ASK_DAY_RANGE_QUESTIONS = [
	"qorpera/orders-days",
	"qorpera/site-days",
	"qorpera/money-balance",
] as const;
const SURFACE_ASK_DAY = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
export const SURFACE_ASK_CHART_KINDS = ["line", "area", "bar", "pie", "funnel"] as const;
export const SURFACE_ASK_UNIT_CHARS = 12;
export const SURFACE_COLOR_PRESETS = ["company", "one-colour", "calm", "bright"] as const;
export const SURFACE_COLOR_JOBS = ["main", "compare", "up", "down"] as const;
export const SURFACE_COLORS_MAX_SERIES = 8;
export const SURFACE_CHART_COLORS_MAX = 16;
export const SURFACE_CHART_COLOR_JOBS = [
	...SURFACE_COLOR_JOBS,
	"series-1",
	"series-2",
	"series-3",
	"series-4",
	"series-5",
	"series-6",
	"series-7",
	"series-8",
] as const;
const LAYOUT_HEX_PATTERN = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

const SURFACE_LAYOUT_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const SURFACE_BLOCK_TYPES = [
	"stage_3d",
	"title",
	"swatch_row",
	"palette",
	"brand_mark",
	"type_specimen",
	"facts",
	"spec_list",
	"table",
	"cards",
	"plays",
	"economics",
	"hypotheses",
	"landscape",
	"chart",
	"report",
	"library",
	"talks",
	"explainer",
	"artifacts",
	"module",
] as const;
export type SurfaceBlockType = (typeof SURFACE_BLOCK_TYPES)[number];
export type SurfaceLayoutNodeType = SurfaceBlockType | "row";

export type SurfaceSourceChoice = string | { readonly value: unknown };
export type SurfaceSource = SurfaceSourceChoice | readonly SurfaceSourceChoice[];
export type SurfaceAskParam = string | number | boolean | null;

export interface SurfaceAskSource {
	readonly ask: string;
	readonly params?: Readonly<Record<string, SurfaceAskParam>>;
	readonly pick?: string;
	readonly x?: string;
	readonly y?: string | readonly string[];
	readonly series?: string;
	readonly kind?: SurfaceAskChartKind;
	readonly stacked?: boolean;
	readonly unit?: string;
	readonly against?: SurfaceAskAgainst;
	readonly estimate?: boolean;
}

export type SurfaceAskAgainst = (typeof SURFACE_ASK_AGAINST)[number];

export type SurfaceAskChartKind = (typeof SURFACE_ASK_CHART_KINDS)[number];
export type SurfaceLiveSource = SurfaceSource | SurfaceAskSource;
export type SurfaceAskUse = "chart" | "figure" | "row" | "rows";
export type SurfaceColorPreset = (typeof SURFACE_COLOR_PRESETS)[number];
export type SurfaceColorJob = (typeof SURFACE_COLOR_JOBS)[number];
export type SurfaceChartColorJob = (typeof SURFACE_CHART_COLOR_JOBS)[number];

export interface SurfaceLayoutColors {
	readonly preset?: SurfaceColorPreset;
	readonly main?: string;
	readonly compare?: string;
	readonly up?: string;
	readonly down?: string;
	readonly series?: readonly string[];
}

export type SurfaceChartColors = Readonly<Record<string, string>>;
export type SurfaceBrandGround = (typeof SURFACE_BRAND_GROUNDS)[number];

interface SurfaceBlockBase {
	readonly id?: string;
}

export interface SurfaceStage3dBlock extends SurfaceBlockBase {
	readonly type: "stage_3d";
	readonly model: SurfaceSource;
	readonly tint?: SurfaceSource;
}

export interface SurfaceTitleBlock extends SurfaceBlockBase {
	readonly type: "title";
	readonly name?: SurfaceSource;
	readonly line?: SurfaceSource;
}

export interface SurfaceSwatchRowBlock extends SurfaceBlockBase {
	readonly type: "swatch_row";
	readonly from: SurfaceSource;
	readonly tints?: string;
}

export interface SurfacePaletteBlock extends SurfaceBlockBase {
	readonly type: "palette";
	readonly from: SurfaceSource;
	readonly heading?: string;
}

export interface SurfaceBrandMarkBlock extends SurfaceBlockBase {
	readonly type: "brand_mark";
	readonly from: string;
	readonly grounds: readonly SurfaceBrandGround[];
	readonly heading?: string;
}

export interface SurfaceTypeSpecimenBlock extends SurfaceBlockBase {
	readonly type: "type_specimen";
	readonly from: SurfaceSource;
	readonly heading?: string;
}

export interface SurfaceFactItem {
	readonly label: string;
	readonly from: SurfaceLiveSource;
	readonly why?: string;
}

export interface SurfaceFactsItemsBlock extends SurfaceBlockBase {
	readonly type: "facts";
	readonly items: readonly SurfaceFactItem[];
	readonly heading?: string;
}

export interface SurfaceFactsFromBlock extends SurfaceBlockBase {
	readonly type: "facts";
	readonly from: SurfaceLiveSource;
	readonly take: number;
	readonly skip: readonly string[];
	readonly heading?: string;
}

export type SurfaceFactsBlock = SurfaceFactsItemsBlock | SurfaceFactsFromBlock;

export interface SurfaceSpecListBlock extends SurfaceBlockBase {
	readonly type: "spec_list";
	readonly from: SurfaceSource;
	readonly skip?: readonly string[];
	readonly heading?: string;
	readonly why?: string;
}

export interface SurfaceTableColumn {
	readonly key: string;
	readonly label: string;
}

export interface SurfaceTableBlock extends SurfaceBlockBase {
	readonly type: "table";
	readonly from: SurfaceLiveSource;
	readonly columns?: readonly SurfaceTableColumn[];
	readonly heading?: string;
	readonly caption?: string;
	readonly why?: string;
}

export interface SurfaceCardsFromBlock extends SurfaceBlockBase {
	readonly type: "cards";
	readonly from: SurfaceSource;
	readonly title: string;
	readonly lines: readonly string[];
	readonly badge?: string;
	readonly heading?: string;
}

export interface SurfaceCardItem {
	readonly title: string;
	readonly from: SurfaceSource;
	readonly why?: string;
}

export interface SurfaceCardsItemsBlock extends SurfaceBlockBase {
	readonly type: "cards";
	readonly items: readonly SurfaceCardItem[];
	readonly heading?: string;
}

export type SurfaceCardsBlock = SurfaceCardsFromBlock | SurfaceCardsItemsBlock;

export interface SurfacePlaysBlock extends SurfaceBlockBase {
	readonly type: "plays";
	readonly from: SurfaceSource;
	readonly heading?: string;
}

export interface SurfaceEconomicsBlock extends SurfaceBlockBase {
	readonly type: "economics";
	readonly from: SurfaceSource;
	readonly heading?: string;
}

export interface SurfaceHypothesesBlock extends SurfaceBlockBase {
	readonly type: "hypotheses";
	readonly from: SurfaceSource;
	readonly heading?: string;
}

export interface SurfaceLandscapeBlock extends SurfaceBlockBase {
	readonly type: "landscape";
	readonly from: SurfaceSource;
	readonly heading?: string;
}

export interface SurfaceChartBlock extends SurfaceBlockBase {
	readonly type: "chart";
	readonly from: SurfaceLiveSource;
	readonly heading?: string;
	readonly caption?: string;
	readonly height?: "auto" | number;
	readonly colors?: SurfaceChartColors;
	readonly why?: string;
}

export interface SurfaceReportFileBlock extends SurfaceBlockBase {
	readonly type: "report";
	readonly from: string;
	readonly heading?: string;
}

export interface SurfaceReportMatchBlock extends SurfaceBlockBase {
	readonly type: "report";
	readonly match: string;
	readonly heading?: string;
}

export type SurfaceReportBlock = SurfaceReportFileBlock | SurfaceReportMatchBlock;

export interface SurfaceLibraryBlock extends SurfaceBlockBase {
	readonly type: "library";
	readonly from: SurfaceSource;
	readonly match: string;
	readonly heading?: string;
}

export interface SurfaceTalksBlock extends SurfaceBlockBase {
	readonly type: "talks";
	readonly match: string;
	readonly heading?: string;
}

export interface SurfaceExplainerFileBlock extends SurfaceBlockBase {
	readonly type: "explainer";
	readonly from: string;
	readonly heading?: string;
}

export interface SurfaceExplainerMatchBlock extends SurfaceBlockBase {
	readonly type: "explainer";
	readonly match: string;
	readonly heading?: string;
}

export type SurfaceExplainerBlock = SurfaceExplainerFileBlock | SurfaceExplainerMatchBlock;

export interface SurfaceArtifactsBlock extends SurfaceBlockBase {
	readonly type: "artifacts";
	readonly match?: readonly string[];
	readonly skip?: readonly string[];
	readonly heading?: string;
}

export interface SurfaceModuleBlock extends SurfaceBlockBase {
	readonly type: "module";
	readonly from: string;
	readonly height: "auto" | number;
	readonly heading?: string;
}

export type SurfaceBlock =
	| SurfaceStage3dBlock
	| SurfaceTitleBlock
	| SurfaceSwatchRowBlock
	| SurfacePaletteBlock
	| SurfaceBrandMarkBlock
	| SurfaceTypeSpecimenBlock
	| SurfaceFactsBlock
	| SurfaceSpecListBlock
	| SurfaceTableBlock
	| SurfaceCardsBlock
	| SurfacePlaysBlock
	| SurfaceEconomicsBlock
	| SurfaceHypothesesBlock
	| SurfaceLandscapeBlock
	| SurfaceChartBlock
	| SurfaceReportBlock
	| SurfaceLibraryBlock
	| SurfaceTalksBlock
	| SurfaceExplainerBlock
	| SurfaceArtifactsBlock
	| SurfaceModuleBlock;

export interface SurfaceUnknownBlock {
	readonly type: "unknown";
	readonly reason: string;
}

export interface SurfaceRow<B> {
	readonly type: "row";
	readonly blocks: readonly B[];
}

export type SurfaceLayoutNode = SurfaceBlock | SurfaceRow<SurfaceBlock>;
export type SurfaceReadBlock = SurfaceBlock | SurfaceUnknownBlock;
export type SurfaceReadNode = SurfaceReadBlock | SurfaceRow<SurfaceReadBlock>;

export interface SurfaceTab<N> {
	readonly id: string;
	readonly title: string;
	readonly blocks: readonly N[];
}

export interface SurfaceLayout {
	readonly schema: typeof SURFACE_LAYOUT_SCHEMA;
	readonly colors?: SurfaceLayoutColors;
	readonly tabs: readonly SurfaceTab<SurfaceLayoutNode>[];
}

export interface SurfaceLayoutRead {
	readonly schema: typeof SURFACE_LAYOUT_SCHEMA;
	readonly colors?: SurfaceLayoutColors;
	readonly tabs: readonly SurfaceTab<SurfaceReadNode>[];
}

export type SurfaceLayoutReadResult = { readonly layout: SurfaceLayoutRead } | { readonly problem: string };

export type SurfaceBlockFieldKind =
	| "source"
	| "file"
	| "stage"
	| "key"
	| "keys"
	| "heading"
	| "caption"
	| "glob"
	| "globs"
	| "folder"
	| "grounds"
	| "take"
	| "height"
	| "items"
	| "cards"
	| "columns"
	| "colors"
	| "why"
	| "blocks";

export interface SurfaceBlockField {
	readonly name: string;
	readonly kind: SurfaceBlockFieldKind;
	readonly required: boolean;
	readonly note: string;
	readonly accepts?: readonly string[];
	readonly ask?: SurfaceAskUse;
}

export interface SurfaceBlockDefinition {
	readonly type: SurfaceLayoutNodeType;
	readonly family: string;
	readonly summary: string;
	readonly fields: readonly SurfaceBlockField[];
}

const HEADING_FIELD: SurfaceBlockField = {
	name: "heading",
	kind: "heading",
	required: false,
	note: "a heading above it",
};

const WHY_FIELD: SurfaceBlockField = {
	name: "why",
	kind: "why",
	required: false,
	note: "the research post behind all it shows",
};

export const SURFACE_BLOCKS: readonly SurfaceBlockDefinition[] = [
	{
		type: "stage_3d",
		family: "stage_3d",
		summary: "a 3D model to turn, take apart and tint",
		fields: [
			{ name: "model", kind: "source", required: false, note: "the object file, default object.json" },
			{ name: "tint", kind: "source", required: false, note: "a colour to tint it" },
		],
	},
	{
		type: "title",
		family: "title",
		summary: "a name and one line about it",
		fields: [
			{ name: "name", kind: "source", required: false, note: "default the interface's own title" },
			{ name: "line", kind: "source", required: false, note: "one line about what it is" },
		],
	},
	{
		type: "swatch_row",
		family: "colours",
		summary: "a row of colour dots",
		fields: [
			{ name: "from", kind: "source", required: true, note: "[{name, hex}] or {name: colour}" },
			{ name: "tints", kind: "stage", required: false, note: "a stage_3d on this tab" },
		],
	},
	{
		type: "palette",
		family: "colours",
		summary: "named colours",
		fields: [{ name: "from", kind: "source", required: true, note: "{name: colour} or list" }, HEADING_FIELD],
	},
	{
		type: "brand_mark",
		family: "brand_mark",
		summary: "logo/mark on light & dark",
		fields: [
			{
				name: "from",
				kind: "file",
				required: true,
				note: "picture file",
				accepts: SURFACE_PICTURE_EXTENSIONS,
			},
			{ name: "grounds", kind: "grounds", required: false, note: "both" },
			HEADING_FIELD,
		],
	},
	{
		type: "type_specimen",
		family: "type_specimen",
		summary: "the typefaces at work",
		fields: [{ name: "from", kind: "source", required: true, note: "an object of role to typeface" }, HEADING_FIELD],
	},
	{
		type: "facts",
		family: "facts",
		summary: `short key figures (with from, only values of <=${SURFACE_FACT_FIGURE_CHARS} chars); ? where missing`,
		fields: [
			{ name: "items", kind: "items", required: false, note: "each figure named", ask: "figure" },
			{
				name: "from",
				kind: "source",
				required: false,
				note: "an object, or a list of {label, value}",
				ask: "row",
			},
			{ name: "take", kind: "take", required: false, note: "default 4" },
			{ name: "skip", kind: "keys", required: false, note: "keys to leave out" },
			HEADING_FIELD,
		],
	},
	{
		type: "spec_list",
		family: "specs",
		summary:
			"labelled values, objects as groups, lists of objects as tables; nothing if found empty or skip leaves nothing",
		fields: [
			{ name: "from", kind: "source", required: true, note: "an object" },
			{ name: "skip", kind: "keys", required: false, note: "keys to leave out" },
			HEADING_FIELD,
			WHY_FIELD,
		],
	},
	{
		type: "table",
		family: "specs",
		summary: "rows and columns",
		fields: [
			{ name: "from", kind: "source", required: true, note: "a list of objects", ask: "rows" },
			{ name: "columns", kind: "columns", required: false, note: "default every key" },
			HEADING_FIELD,
			{ name: "caption", kind: "caption", required: false, note: "a line under it" },
			WHY_FIELD,
		],
	},
	{
		type: "cards",
		family: "cards",
		summary: "one card per item, or named cards",
		fields: [
			{ name: "items", kind: "cards", required: false, note: "each card named" },
			{ name: "from", kind: "source", required: false, note: "a list of objects" },
			{ name: "title", kind: "key", required: false, note: "the key cards are titled by" },
			{ name: "lines", kind: "keys", required: false, note: "keys shown as lines" },
			{ name: "badge", kind: "key", required: false, note: "a key shown as a badge" },
			HEADING_FIELD,
		],
	},
	{
		type: "plays",
		family: "strategy",
		summary: "competing plays",
		fields: [{ name: "from", kind: "source", required: true, note: "plays.json" }, HEADING_FIELD],
	},
	{
		type: "economics",
		family: "strategy",
		summary: "economics model",
		fields: [{ name: "from", kind: "source", required: true, note: "economics.json" }, HEADING_FIELD],
	},
	{
		type: "hypotheses",
		family: "strategy",
		summary: "bets & kill gates",
		fields: [{ name: "from", kind: "source", required: true, note: "hypotheses.json" }, HEADING_FIELD],
	},
	{
		type: "landscape",
		family: "strategy",
		summary: "rivals map",
		fields: [{ name: "from", kind: "source", required: true, note: "landscape.json" }, HEADING_FIELD],
	},
	{
		type: "chart",
		family: "chart",
		summary: "interactive chart (line, bar, area, scatter, pie, sankey, radar, funnel, heatmap)",
		fields: [
			{ name: "from", kind: "source", required: true, note: "chart.json", ask: "chart" },
			HEADING_FIELD,
			{ name: "caption", kind: "caption", required: false, note: "under it" },
			{ name: "height", kind: "height", required: false, note: "auto" },
			{ name: "colors", kind: "colors", required: false, note: "series name to job or colour" },
			WHY_FIELD,
		],
	},
	{
		type: "report",
		family: "report",
		summary: "posts: report files, HTML pages & PDFs; any tab",
		fields: [
			{
				name: "from",
				kind: "file",
				required: false,
				note: "one post",
				accepts: [".json", ".html", ".htm", ".pdf"],
			},
			{ name: "match", kind: "glob", required: false, note: "matching posts" },
			HEADING_FIELD,
		],
	},
	{
		type: "library",
		family: "library",
		summary: "the one home of research posts: themes, a featured post, all posts, a page per theme and post",
		fields: [
			{ name: "from", kind: "source", required: false, note: SURFACE_LIBRARY_DEFAULT_FILE },
			{ name: "match", kind: "glob", required: false, note: SURFACE_LIBRARY_DEFAULT_MATCH },
			HEADING_FIELD,
		],
	},
	{
		type: "talks",
		family: "talks",
		summary: "narrated talks: a shelf, a player",
		fields: [{ name: "match", kind: "glob", required: false, note: SURFACE_TALKS_DEFAULT_MATCH }, HEADING_FIELD],
	},
	{
		type: "explainer",
		family: "explainer",
		summary: "narrated breakdowns (scenes.js)",
		fields: [
			{
				name: "from",
				kind: "file",
				required: false,
				note: "one scenes.js",
				accepts: [".js"],
			},
			{ name: "match", kind: "glob", required: false, note: "matching scenes.js" },
			HEADING_FIELD,
		],
	},
	{
		type: "artifacts",
		family: "artifacts",
		summary:
			"rendered artifacts (vector art, pictures, docs, pages, PDFs, .json) no other block shows, expandable fullscreen; add to any tab",
		fields: [
			{ name: "match", kind: "globs", required: false, note: "all files" },
			{ name: "skip", kind: "globs", required: false, note: "leave out" },
			HEADING_FIELD,
		],
	},
	{
		type: "module",
		family: "module",
		summary: "custom app for this page",
		fields: [
			{ name: "from", kind: "folder", required: true, note: "folder" },
			{ name: "height", kind: "height", required: false, note: "auto" },
			HEADING_FIELD,
		],
	},
	{
		type: "row",
		family: "row",
		summary: "blocks side by side",
		fields: [{ name: "blocks", kind: "blocks", required: true, note: "no nested row" }],
	},
];

const FIELD_KIND_WORDS: Readonly<Record<SurfaceBlockFieldKind, string>> = {
	source: "source",
	file: "file",
	stage: "id",
	key: "key",
	keys: "[key]",
	heading: `text<=${SURFACE_LAYOUT_HEADING_CHARS}`,
	caption: `text<=${SURFACE_LAYOUT_CAPTION_CHARS}`,
	glob: "glob",
	globs: "[glob]",
	folder: "folder",
	grounds: '["light","dark"]',
	take: `1-${SURFACE_FACTS_MAX}`,
	height: `"auto"|${SURFACE_MODULE_MIN_HEIGHT}-${SURFACE_MODULE_MAX_HEIGHT}`,
	items: `[{label, from, why?}] 1-${SURFACE_FACTS_MAX}`,
	cards: `[{title, from, why?}] 1-${SURFACE_CARDS_MAX}`,
	columns: "[{key, label}]",
	colors: "{}",
	why: "post",
	blocks: `${SURFACE_ROW_MIN_BLOCKS}-${SURFACE_ROW_MAX_BLOCKS} blocks`,
};

const FIELD_KINDS_NAMED_ONLY: readonly SurfaceBlockFieldKind[] = ["heading", "colors", "why"];

export function describeSurfaceBlocks(): string {
	const lines = [
		`${SURFACE_LAYOUT_PATH} at the interface folder's root sets the page: {"schema":"${SURFACE_LAYOUT_SCHEMA}","tabs":[{"id","title","blocks":[...]}]}.`,
		`1-${SURFACE_LAYOUT_MAX_TABS} tabs; at most ${SURFACE_LAYOUT_MAX_TAB_NODES} blocks a tab (a row and its blocks each count) and ${SURFACE_LAYOUT_MAX_BLOCKS} in all. Tab title <=${SURFACE_LAYOUT_TAB_TITLE_CHARS} chars, label <=${SURFACE_LAYOUT_LABEL_CHARS}.`,
		'A source is "file.json#/pointer", "file" for a whole file, or {"value": ...} held in the layout; a string always names a file, never a literal. Paths are relative to the interface folder; a leading / names a company file, e.g. /identity/tokens.json.',
		`A source may be a list of ${SURFACE_SOURCE_MIN_CHOICES}-${SURFACE_SOURCE_MAX_CHOICES} sources tried in order; the first found wins.`,
		"Ids are lower-case slugs, unique in the layout; a row has none. Labels, headings, titles and keys are plain text, never sources. Every block draws its own empty home, so name homes before their files exist.",
		"Blocks (field?: optional):",
	];
	for (const block of SURFACE_BLOCKS) {
		const fields = block.fields.map((field) => {
			const name = `${field.name}${field.required ? "" : "?"}`;
			const namedOnly = FIELD_KINDS_NAMED_ONLY.includes(field.kind);
			const kind = namedOnly ? "" : ` ${FIELD_KIND_WORDS[field.kind]}`;
			const note = namedOnly ? "" : ` (${field.note})`;
			return `${name}${kind}${note}`;
		});
		lines.push(`- ${block.type}: ${block.summary}. ${fields.join("; ")}`);
	}
	lines.push(
		"facts and cards take items or from, not both; cards with from needs title; report and explainer from or match. Globs: * and ? in a name, ** for any folders; a leading / as in sources.",
	);
	return lines.join("\n");
}

export interface SurfaceBinding {
	readonly path: string;
	readonly pointer: string;
}

function fail(label: string, problem: string): never {
	throw new WireValueError(label, problem);
}

function checkRelativeSegments(body: string, label: string, what: string): void {
	if (!body) fail(label, `names no ${what}`);
	if (body.includes("\\") || body.includes("\0")) fail(label, `has a backslash or NUL in its ${what}`);
	for (const segment of body.split("/")) {
		if (segment === "") fail(label, `has an empty part in its ${what}; write a/b, never a//b or a trailing /`);
		if (segment === "." || segment === "..") fail(label, `may not use . or .. in its ${what}`);
	}
}

export function parseSurfaceBinding(text: unknown, label = "binding"): SurfaceBinding {
	if (typeof text !== "string") fail(label, 'must be a binding "file.json#/pointer" or {"value": ...}');
	if (text.length > SURFACE_LAYOUT_BINDING_CHARS) fail(label, `is longer than ${SURFACE_LAYOUT_BINDING_CHARS} chars`);
	if (text.trim() !== text) fail(label, "has white space at its start or end");
	const hash = text.indexOf("#");
	const path = hash < 0 ? text : text.slice(0, hash);
	const pointer = hash < 0 ? "" : text.slice(hash + 1);
	checkRelativeSegments(path.startsWith("/") ? path.slice(1) : path, label, "file path");
	if (pointer !== "" && !pointer.startsWith("/")) fail(label, "has a pointer after # that does not start with /");
	if (/~(?![01])/.test(pointer))
		fail(label, "has a ~ in its pointer not followed by 0 or 1 (write ~0 for ~, ~1 for /)");
	return { path, pointer };
}

export type SurfaceJsonReader = (path: string) => unknown;

export interface SurfaceSourceValue {
	readonly found: boolean;
	readonly value: unknown;
}

const NOT_FOUND: SurfaceSourceValue = { found: false, value: undefined };

function walkPointer(document: unknown, pointer: string): SurfaceSourceValue {
	let current = document;
	if (pointer !== "") {
		for (const raw of pointer.slice(1).split("/")) {
			const token = raw.replace(/~1/g, "/").replace(/~0/g, "~");
			if (Array.isArray(current)) {
				if (!/^(?:0|[1-9][0-9]*)$/.test(token) || Number(token) >= current.length) return NOT_FOUND;
				current = current[Number(token)];
			} else if (isRecord(current) && Object.hasOwn(current, token)) {
				current = current[token];
			} else {
				return NOT_FOUND;
			}
		}
	}
	return current === undefined ? NOT_FOUND : { found: true, value: current };
}

export function isSurfaceAskSource(source: unknown): source is SurfaceAskSource {
	return isRecord(source) && typeof source.ask === "string";
}

export function splitSurfaceAsk(ask: string): { readonly database: string; readonly question: string } | null {
	const slash = ask.indexOf("/");
	if (slash < 0) return null;
	const database = ask.slice(0, slash);
	const question = ask.slice(slash + 1);
	if (!SURFACE_ASK_DATABASE_PATTERN.test(database) || !SURFACE_ASK_QUESTION_PATTERN.test(question)) return null;
	return { database, question };
}

function dayNumber(day: string): number | null {
	if (!SURFACE_ASK_DAY.test(day)) return null;
	const time = Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)));
	const date = new Date(time);
	return date.toISOString().slice(0, 10) === day ? time / 86_400_000 : null;
}

function dayText(number: number): string {
	return new Date(number * 86_400_000).toISOString().slice(0, 10);
}

export function surfaceAskPreviousParams(
	ask: SurfaceAskSource,
	firstDay: string,
	lastDay: string,
): Readonly<Record<string, SurfaceAskParam>> | null {
	const first = dayNumber(firstDay);
	const last = dayNumber(lastDay);
	if (ask.against !== "previous" || first === null || last === null || last < first) return null;
	const days = last - first + 1;
	return { ...(ask.params ?? {}), from: dayText(first - days), to: dayText(first - 1) };
}

function resolveSourceChoice(source: unknown, readJson: SurfaceJsonReader): SurfaceSourceValue {
	if (isSurfaceAskSource(source)) return NOT_FOUND;
	if (isRecord(source)) {
		return Object.hasOwn(source, "value") && source.value !== undefined
			? { found: true, value: source.value }
			: NOT_FOUND;
	}
	try {
		const binding = parseSurfaceBinding(source);
		return walkPointer(readJson(binding.path), binding.pointer);
	} catch {
		return NOT_FOUND;
	}
}

export function resolveSurfaceSource(source: unknown, readJson: SurfaceJsonReader): SurfaceSourceValue {
	if (!Array.isArray(source)) return resolveSourceChoice(source, readJson);
	for (const choice of source) {
		if (Array.isArray(choice)) continue;
		const resolved = resolveSourceChoice(choice, readJson);
		if (resolved.found) return resolved;
	}
	return NOT_FOUND;
}

function parseGlob(value: unknown, label: string): string {
	if (typeof value !== "string") fail(label, 'must be a glob such as "*.report.json"');
	if (value.length > SURFACE_LAYOUT_GLOB_CHARS) fail(label, `is longer than ${SURFACE_LAYOUT_GLOB_CHARS} chars`);
	const body = value.startsWith("/") ? value.slice(1) : value;
	checkRelativeSegments(body, label, "glob");
	const parts = body.split("/");
	if (parts.length > SURFACE_GLOB_MAX_PARTS) fail(label, `has more than ${SURFACE_GLOB_MAX_PARTS} folder levels`);
	let deep = 0;
	for (const part of parts) {
		if (part === "**") {
			deep += 1;
			continue;
		}
		if (part.includes("**")) fail(label, "has ** inside a name; ** stands alone between slashes, as in **/*.md");
		if (part.split("*").length - 1 > SURFACE_GLOB_MAX_STARS_PER_PART) {
			fail(label, `has more than ${SURFACE_GLOB_MAX_STARS_PER_PART} * in one name`);
		}
	}
	if (deep > SURFACE_GLOB_MAX_DEEP_PARTS) fail(label, `has more than ${SURFACE_GLOB_MAX_DEEP_PARTS} **`);
	return value;
}

type CompiledSurfaceSegment =
	| { readonly kind: "deep" }
	| { readonly kind: "any" }
	| { readonly kind: "lit"; readonly value: string }
	| { readonly kind: "suffix"; readonly suffix: string }
	| { readonly kind: "prefix"; readonly prefix: string }
	| { readonly kind: "affix"; readonly prefix: string; readonly suffix: string }
	| { readonly kind: "wild"; readonly pattern: string };

interface CompiledSurfaceGlob {
	readonly rooted: boolean;
	readonly segments: readonly CompiledSurfaceSegment[];
}

const MAX_COMPILED_SURFACE_GLOBS = 256;
const COMPILED_SURFACE_GLOB_CACHE = /* @__PURE__ */ new Map<string, CompiledSurfaceGlob>();

function compileSurfaceSegment(part: string): CompiledSurfaceSegment {
	if (part === "**") return { kind: "deep" };
	if (part === "*") return { kind: "any" };
	let starCount = 0;
	let firstStar = -1;
	let hasQuestion = false;
	for (let i = 0; i < part.length; i += 1) {
		const code = part.charCodeAt(i);
		if (code === 0x2a) {
			if (firstStar < 0) firstStar = i;
			starCount += 1;
		} else if (code === 0x3f) {
			hasQuestion = true;
		}
	}
	if (starCount === 0 && !hasQuestion) return { kind: "lit", value: part };
	if (!hasQuestion && starCount === 1) {
		if (firstStar === 0) return { kind: "suffix", suffix: part.slice(1) };
		if (firstStar === part.length - 1) return { kind: "prefix", prefix: part.slice(0, -1) };
		return { kind: "affix", prefix: part.slice(0, firstStar), suffix: part.slice(firstStar + 1) };
	}
	let collapsed = "";
	let prevStar = false;
	for (let i = 0; i < part.length; i += 1) {
		const isStar = part.charCodeAt(i) === 0x2a;
		if (isStar && prevStar) continue;
		collapsed += part[i]!;
		prevStar = isStar;
	}
	return { kind: "wild", pattern: collapsed };
}

function compileSurfaceGlob(glob: string): CompiledSurfaceGlob {
	const cached = COMPILED_SURFACE_GLOB_CACHE.get(glob);
	if (cached !== undefined) return cached;
	const rooted = glob.startsWith("/");
	const body = rooted ? glob.slice(1) : glob;
	const segments: CompiledSurfaceSegment[] = [];
	for (const part of body.split("/")) {
		const seg = compileSurfaceSegment(part);
		if (seg.kind === "deep" && segments.at(-1)?.kind === "deep") continue;
		segments.push(seg);
	}
	const compiled: CompiledSurfaceGlob = { rooted, segments };
	if (COMPILED_SURFACE_GLOB_CACHE.size >= MAX_COMPILED_SURFACE_GLOBS) {
		const oldest = COMPILED_SURFACE_GLOB_CACHE.keys().next().value;
		if (oldest !== undefined) COMPILED_SURFACE_GLOB_CACHE.delete(oldest);
	}
	COMPILED_SURFACE_GLOB_CACHE.set(glob, compiled);
	return compiled;
}

function stepCodePoint(text: string, index: number): number {
	const code = text.charCodeAt(index);
	if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
		const low = text.charCodeAt(index + 1);
		if (low >= 0xdc00 && low <= 0xdfff) return index + 2;
	}
	return index + 1;
}

function matchSurfaceWildcard(pattern: string, name: string): boolean {
	let pi = 0;
	let ni = 0;
	let starPi = -1;
	let starNi = 0;
	const pLen = pattern.length;
	const nLen = name.length;
	while (ni < nLen) {
		if (pi < pLen && pattern.charCodeAt(pi) !== 0x2a) {
			const pCode = pattern.codePointAt(pi)!;
			const nCode = name.codePointAt(ni)!;
			if (pCode === 0x3f || pCode === nCode) {
				pi += pCode > 0xffff ? 2 : 1;
				ni += nCode > 0xffff ? 2 : 1;
				continue;
			}
		} else if (pi < pLen && pattern.charCodeAt(pi) === 0x2a) {
			starPi = pi;
			pi += 1;
			starNi = ni;
			continue;
		}
		if (starPi >= 0) {
			pi = starPi + 1;
			starNi = stepCodePoint(name, starNi);
			ni = starNi;
		} else {
			return false;
		}
	}
	while (pi < pLen && pattern.charCodeAt(pi) === 0x2a) pi += 1;
	return pi === pLen;
}

function matchSurfaceSegment(seg: Exclude<CompiledSurfaceSegment, { readonly kind: "deep" }>, name: string): boolean {
	switch (seg.kind) {
		case "any":
			return true;
		case "lit":
			return name === seg.value;
		case "suffix":
			return name.endsWith(seg.suffix);
		case "prefix":
			return name.startsWith(seg.prefix);
		case "affix":
			return (
				name.length >= seg.prefix.length + seg.suffix.length &&
				name.startsWith(seg.prefix) &&
				name.endsWith(seg.suffix)
			);
		case "wild":
			return matchSurfaceWildcard(seg.pattern, name);
	}
}

export function surfaceGlobMatches(glob: string, path: string): boolean {
	const compiled = compileSurfaceGlob(glob);
	if (compiled.rooted !== path.startsWith("/")) return false;
	const body = compiled.rooted ? path.slice(1) : path;
	const segments = compiled.segments;
	const pLen = segments.length;
	if (pLen === 1) {
		const only = segments[0]!;
		if (only.kind === "deep") return true;
		return body.indexOf("/") < 0 && matchSurfaceSegment(only, body);
	}
	if (pLen === 2) {
		const first = segments[0]!;
		const second = segments[1]!;
		if (first.kind === "deep" && second.kind !== "deep") {
			const slash = body.lastIndexOf("/");
			return matchSurfaceSegment(second, slash < 0 ? body : body.slice(slash + 1));
		}
		if (first.kind === "lit" && second.kind === "deep") {
			return body === first.value || (body.startsWith(first.value) && body.charCodeAt(first.value.length) === 0x2f);
		}
	}
	const pathParts = body.split("/");
	const sLen = pathParts.length;
	let pi = 0;
	let si = 0;
	let starPi = -1;
	let starSi = 0;
	while (si < sLen) {
		const seg = segments[pi];
		if (seg !== undefined && seg.kind !== "deep" && matchSurfaceSegment(seg, pathParts[si]!)) {
			pi += 1;
			si += 1;
		} else if (seg !== undefined && seg.kind === "deep") {
			starPi = pi;
			pi += 1;
			starSi = si;
		} else if (starPi >= 0) {
			pi = starPi + 1;
			starSi += 1;
			si = starSi;
		} else {
			return false;
		}
	}
	while (pi < pLen && segments[pi]!.kind === "deep") pi += 1;
	return pi === pLen;
}

function parseText(value: unknown, label: string, max: number, what: string): string {
	if (typeof value !== "string") fail(label, `must be ${what} (text)`);
	if (value.trim() === "") fail(label, "is empty");
	if (value.length > max) fail(label, `is longer than ${max} chars`);
	if (value.includes("\0")) fail(label, "has a NUL");
	return value;
}

function parseId(value: unknown, label: string): string {
	if (typeof value !== "string" || !SURFACE_LAYOUT_ID_PATTERN.test(value) || value.length > SURFACE_LAYOUT_ID_CHARS) {
		fail(
			label,
			`must be a lower-case slug such as "overview" (a-z, 0-9, single dashes; <=${SURFACE_LAYOUT_ID_CHARS})`,
		);
	}
	return value;
}

const ASK_ONLY_ON =
	'asks a question, which only chart.from, facts.from, facts items and table.from take; here a source is a binding or {"value": ...}';

function parseSource(value: unknown, label: string, asks = false): SurfaceSource {
	if (!Array.isArray(value)) return parseSourceChoice(value, label);
	return parseList(value, label, SURFACE_SOURCE_MIN_CHOICES, SURFACE_SOURCE_MAX_CHOICES, (item, at) => {
		if (Array.isArray(item)) fail(at, "is a list inside a list; a list of sources holds sources only");
		if (asks && isRecord(item) && Object.hasOwn(item, "ask")) {
			fail(at, "is an ask inside a list of sources; an ask stands alone, never in a list");
		}
		return parseSourceChoice(item, at);
	});
}

function parseLiveSource(value: unknown, label: string, use: SurfaceAskUse | undefined): SurfaceLiveSource {
	if (use && isRecord(value) && Object.hasOwn(value, "ask")) return parseAsk(value, label, use);
	return parseSource(value, label, use !== undefined);
}

function parseColumn(value: unknown, label: string): string {
	return parseText(value, label, SURFACE_LAYOUT_KEY_CHARS, "a column");
}

function parseAskParams(value: unknown, label: string): Record<string, SurfaceAskParam> {
	if (!isRecord(value)) fail(label, 'must be an object of named values, as {"from": "2026-11-01"}');
	const entries = Object.entries(value);
	if (entries.length > SURFACE_ASK_MAX_PARAMS) fail(label, `names more than ${SURFACE_ASK_MAX_PARAMS} values`);
	const params: Record<string, SurfaceAskParam> = {};
	for (const [name, item] of entries) {
		const at = `${label}.${name}`;
		if (!SURFACE_ASK_PARAM_PATTERN.test(name)) {
			fail(at, "is not a value's name (a-z first, then a-z, 0-9 and _; <=40 chars)");
		}
		if (typeof item === "string") {
			if (item.length > SURFACE_ASK_PARAM_CHARS) fail(at, `is longer than ${SURFACE_ASK_PARAM_CHARS} chars`);
			if (item.includes("\0")) fail(at, "has a NUL");
		} else if (typeof item === "number") {
			if (!Number.isFinite(item)) fail(at, "must be a finite number");
		} else if (typeof item !== "boolean" && item !== null) {
			fail(at, "must be text, a number, true, false or null");
		}
		params[name] = item as SurfaceAskParam;
	}
	return params;
}

function checkAskUse(ask: Record<string, unknown>, label: string, use: SurfaceAskUse): void {
	const takes: Readonly<Record<SurfaceAskUse, readonly string[]>> = {
		chart: ["x", "y", "series", "kind", "stacked", "unit", "against", "estimate"],
		figure: ["pick", "unit"],
		row: ["unit"],
		rows: [],
	};
	const what: Readonly<Record<SurfaceAskUse, string>> = {
		chart: "a chart's ask",
		figure: "a figure's ask",
		row: "facts.from's ask (the answer's last row)",
		rows: "table.from's ask (the answer's rows)",
	};
	for (const key of ["pick", "x", "y", "series", "kind", "stacked", "unit", "against", "estimate"]) {
		if (ask[key] !== undefined && !takes[use].includes(key)) {
			fail(
				`${label}.${key}`,
				takes[use].length === 0
					? `is not taken by ${what[use]}; it shows the answer's columns as they are`
					: `is not taken by ${what[use]}; it takes ${takes[use].join(", ")}`,
			);
		}
	}
	if (use === "chart") {
		if (ask.x === undefined) fail(`${label}.x`, "is missing; a chart's ask needs x and y");
		if (ask.y === undefined) fail(`${label}.y`, "is missing; a chart's ask needs x and y");
		if (ask.series !== undefined && Array.isArray(ask.y)) {
			fail(`${label}.series`, "splits one y column by its values; name one y with it");
		}
	}
	if (use === "figure" && ask.pick === undefined) {
		fail(`${label}.pick`, "is missing; a figure's ask names the column it shows");
	}
}

function parseAsk(value: Record<string, unknown>, label: string, use: SurfaceAskUse): SurfaceAskSource {
	const raw = parseClosed(value, label, "an ask", SURFACE_ASK_FIELDS, ["ask"]);
	if (typeof raw.ask !== "string" || splitSurfaceAsk(raw.ask) === null) {
		fail(`${label}.ask`, 'must be "<database>/<question>", as "qorpera/orders-days"');
	}
	const ask: Record<string, unknown> = { ask: raw.ask };
	if (raw.params !== undefined) ask.params = parseAskParams(raw.params, `${label}.params`);
	if (raw.pick !== undefined) ask.pick = parseColumn(raw.pick, `${label}.pick`);
	if (raw.x !== undefined) ask.x = parseColumn(raw.x, `${label}.x`);
	if (Array.isArray(raw.y)) {
		const columns = parseList(raw.y, `${label}.y`, 1, SURFACE_ASK_MAX_Y, parseColumn);
		if (new Set(columns).size !== columns.length) fail(`${label}.y`, "names a column twice");
		ask.y = columns;
	} else if (raw.y !== undefined) {
		ask.y = parseColumn(raw.y, `${label}.y`);
	}
	if (raw.series !== undefined) ask.series = parseColumn(raw.series, `${label}.series`);
	if (raw.kind !== undefined) {
		if (typeof raw.kind !== "string" || !(SURFACE_ASK_CHART_KINDS as readonly string[]).includes(raw.kind)) {
			fail(`${label}.kind`, `must be one of ${SURFACE_ASK_CHART_KINDS.join(", ")}`);
		}
		ask.kind = raw.kind;
	}
	if (raw.stacked !== undefined) {
		if (typeof raw.stacked !== "boolean") fail(`${label}.stacked`, "must be true or false");
		ask.stacked = raw.stacked;
	}
	if (raw.unit !== undefined) ask.unit = parseText(raw.unit, `${label}.unit`, SURFACE_ASK_UNIT_CHARS, "a unit");
	if (raw.against !== undefined) {
		if (typeof raw.against !== "string" || !(SURFACE_ASK_AGAINST as readonly string[]).includes(raw.against)) {
			fail(`${label}.against`, `must be ${SURFACE_ASK_AGAINST.map((one) => `"${one}"`).join(" or ")}`);
		}
		const params = ask.params as Record<string, SurfaceAskParam> | undefined;
		const isBuiltInDayRange = (SURFACE_ASK_DAY_RANGE_QUESTIONS as readonly string[]).includes(raw.ask);
		const hasFrom = params !== undefined && Object.hasOwn(params, "from");
		const hasTo = params !== undefined && Object.hasOwn(params, "to");
		const first = typeof params?.from === "string" ? dayNumber(params.from) : null;
		const last = typeof params?.to === "string" ? dayNumber(params.to) : null;
		const explicitValidRange = first !== null && last !== null && first <= last;
		const builtInParamsValid =
			isBuiltInDayRange &&
			(!hasFrom || first !== null) &&
			(!hasTo || last !== null) &&
			(first === null || last === null || first <= last);
		const ranged = explicitValidRange || builtInParamsValid;
		if (!ranged) {
			fail(
				`${label}.against`,
				`needs a question asked over days from :from to :to: ${SURFACE_ASK_DAY_RANGE_QUESTIONS.join(", ")}, or params from and to as YYYY-MM-DD`,
			);
		}
		ask.against = raw.against;
	}
	if (raw.estimate !== undefined) {
		if (typeof raw.estimate !== "boolean") fail(`${label}.estimate`, "must be true or false");
		ask.estimate = raw.estimate;
	}
	checkAskUse(ask, label, use);
	return ask as unknown as SurfaceAskSource;
}

const COLOUR_TEXT = 'a colour "#rrggbb" or a binding to one with #, as "/identity/tokens.json#/colors/sand"';

function parseSurfaceColor(value: unknown, label: string, what = COLOUR_TEXT): string {
	if (typeof value !== "string") fail(label, `must be ${what}`);
	if (value.startsWith("#")) {
		if (!LAYOUT_HEX_PATTERN.test(value)) fail(label, `is not a colour; write "#rgb" or "#rrggbb"`);
		return value;
	}
	if (!value.includes("#")) fail(label, `must be ${what}`);
	const binding = parseSurfaceBinding(value, label);
	if (binding.pointer === "") fail(label, `must be ${what}`);
	return value;
}

export function parseSurfaceLayoutColors(value: unknown, label = "layout.colors"): SurfaceLayoutColors {
	const raw = parseClosed(value, label, "the layout's colours", ["preset", ...SURFACE_COLOR_JOBS, "series"], []);
	if (Object.keys(raw).length === 0) fail(label, "names no colours; give a preset, jobs or series");
	const colors: Record<string, unknown> = {};
	if (raw.preset !== undefined) {
		if (typeof raw.preset !== "string" || !(SURFACE_COLOR_PRESETS as readonly string[]).includes(raw.preset)) {
			fail(`${label}.preset`, `must be one of ${SURFACE_COLOR_PRESETS.join(", ")}`);
		}
		colors.preset = raw.preset;
	}
	for (const job of SURFACE_COLOR_JOBS) {
		if (raw[job] !== undefined) colors[job] = parseSurfaceColor(raw[job], `${label}.${job}`);
	}
	if (raw.series !== undefined) {
		colors.series = parseList(raw.series, `${label}.series`, 1, SURFACE_COLORS_MAX_SERIES, (item, at) =>
			parseSurfaceColor(item, at),
		);
	}
	return colors as SurfaceLayoutColors;
}

function parseChartColors(value: unknown, label: string): SurfaceChartColors {
	if (!isRecord(value)) fail(label, 'must be an object of series name to colour, as {"Refunds": "down"}');
	const entries = Object.entries(value);
	if (entries.length < 1 || entries.length > SURFACE_CHART_COLORS_MAX) {
		fail(label, `must hold 1 to ${SURFACE_CHART_COLORS_MAX} series, not ${entries.length}`);
	}
	const what = `a job (${SURFACE_COLOR_JOBS.join(", ")}, series-1 to series-${SURFACE_COLORS_MAX_SERIES}), ${COLOUR_TEXT}`;
	return Object.fromEntries(
		entries.map(([name, item]) => {
			const at = `${label}.${name}`;
			parseText(name, at, SURFACE_LAYOUT_KEY_CHARS, "a series name");
			const colour =
				typeof item === "string" && (SURFACE_CHART_COLOR_JOBS as readonly string[]).includes(item)
					? item
					: parseSurfaceColor(item, at, what);
			return [name, colour];
		}),
	);
}

function parseSourceChoice(value: unknown, label: string): SurfaceSourceChoice {
	if (isRecord(value)) {
		if (Object.hasOwn(value, "ask")) fail(label, ASK_ONLY_ON);
		const keys = Object.keys(value);
		if (keys.length !== 1 || keys[0] !== "value" || value.value === undefined) {
			fail(label, 'as an object must be exactly {"value": ...}');
		}
		return { value: value.value };
	}
	parseSurfaceBinding(value, label);
	return value as string;
}

function parseFile(value: unknown, label: string, accepts: readonly string[] | undefined): string {
	const binding = parseSurfaceBinding(value, label);
	if (binding.pointer !== "") fail(label, "must name a whole file, without #");
	if (accepts && !accepts.some((extension) => binding.path.toLowerCase().endsWith(extension))) {
		fail(label, `must name a ${accepts.join(", ")} file`);
	}
	return binding.path;
}

function parseList<T>(
	value: unknown,
	label: string,
	min: number,
	max: number,
	parseItem: (item: unknown, at: string) => T,
): T[] {
	if (!Array.isArray(value)) fail(label, "must be a list");
	if (value.length < min || value.length > max) fail(label, `must hold ${min} to ${max} entries, not ${value.length}`);
	return value.map((item, index) => parseItem(item, `${label}[${index}]`));
}

function parseClosed(
	value: unknown,
	label: string,
	what: string,
	fields: readonly string[],
	required: readonly string[],
): Record<string, unknown> {
	if (!isRecord(value)) fail(label, `must be an object (${what})`);
	if (Object.keys(value).some((key) => !fields.includes(key))) {
		fail(label, `has a field that ${what} does not take; its fields are ${fields.join(", ")}`);
	}
	for (const key of required) {
		if (!Object.hasOwn(value, key)) fail(`${label}.${key}`, `is missing; ${what} needs it`);
	}
	return value;
}

function parseFieldValue(field: SurfaceBlockField, value: unknown, label: string): unknown {
	switch (field.kind) {
		case "source":
			return parseLiveSource(value, label, field.ask);
		case "file":
			return parseFile(value, label, field.accepts);
		case "stage":
			return parseId(value, label);
		case "key":
			return parseText(value, label, SURFACE_LAYOUT_KEY_CHARS, "a key");
		case "keys":
			return parseList(value, label, 0, SURFACE_LAYOUT_MAX_KEYS, (item, at) =>
				parseText(item, at, SURFACE_LAYOUT_KEY_CHARS, "a key"),
			);
		case "heading":
			return parseText(value, label, SURFACE_LAYOUT_HEADING_CHARS, "a heading");
		case "caption":
			return parseText(value, label, SURFACE_LAYOUT_CAPTION_CHARS, "a caption");
		case "glob":
			return parseGlob(value, label);
		case "globs":
			return parseList(value, label, 1, SURFACE_LAYOUT_MAX_GLOBS, parseGlob);
		case "folder": {
			if (typeof value !== "string") fail(label, 'must be a folder such as "modules/price-calc"');
			if (value.length > SURFACE_LAYOUT_BINDING_CHARS)
				fail(label, `is longer than ${SURFACE_LAYOUT_BINDING_CHARS} chars`);
			if (value.startsWith("/")) fail(label, "must be a folder in the interface folder, without a leading /");
			if (value.includes("#")) fail(label, "must name a folder, without #");
			checkRelativeSegments(value, label, "folder path");
			return value;
		}
		case "grounds": {
			const grounds = parseList(value, label, 1, SURFACE_BRAND_GROUNDS.length, (item, at) => {
				if (item !== "light" && item !== "dark") fail(at, 'must be "light" or "dark"');
				return item;
			});
			if (new Set(grounds).size !== grounds.length) fail(label, "names a ground twice");
			return grounds;
		}
		case "take":
			if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > SURFACE_FACTS_MAX) {
				fail(label, `must be a whole number from 1 to ${SURFACE_FACTS_MAX}`);
			}
			return value;
		case "height":
			if (value === "auto") return value;
			if (
				!Number.isSafeInteger(value) ||
				(value as number) < SURFACE_MODULE_MIN_HEIGHT ||
				(value as number) > SURFACE_MODULE_MAX_HEIGHT
			) {
				fail(
					label,
					`must be "auto" or a whole number of pixels from ${SURFACE_MODULE_MIN_HEIGHT} to ${SURFACE_MODULE_MAX_HEIGHT}`,
				);
			}
			return value;
		case "items":
			return parseList(value, label, 1, SURFACE_FACTS_MAX, (item, at) => {
				const raw = parseClosed(item, at, "a fact", ["label", "from", "why"], ["label", "from"]);
				return {
					label: parseText(raw.label, `${at}.label`, SURFACE_LAYOUT_LABEL_CHARS, "a label"),
					from: parseLiveSource(raw.from, `${at}.from`, field.ask),
					...(raw.why === undefined ? {} : { why: parseSurfaceWhy(raw.why, `${at}.why`) }),
				};
			});
		case "cards":
			return parseList(value, label, 1, SURFACE_CARDS_MAX, (item, at) => {
				const raw = parseClosed(item, at, "a card", ["title", "from", "why"], ["title", "from"]);
				return {
					title: parseText(raw.title, `${at}.title`, SURFACE_LAYOUT_LABEL_CHARS, "a title"),
					from: parseSource(raw.from, `${at}.from`),
					...(raw.why === undefined ? {} : { why: parseSurfaceWhy(raw.why, `${at}.why`) }),
				};
			});
		case "columns":
			return parseList(value, label, 1, SURFACE_LAYOUT_MAX_COLUMNS, (item, at) => {
				const raw = parseClosed(item, at, "a column", ["key", "label"], ["key", "label"]);
				return {
					key: parseText(raw.key, `${at}.key`, SURFACE_LAYOUT_KEY_CHARS, "a key"),
					label: parseText(raw.label, `${at}.label`, SURFACE_LAYOUT_LABEL_CHARS, "a label"),
				};
			});
		case "colors":
			return parseChartColors(value, label);
		case "why":
			return parseSurfaceWhy(value, label);
		case "blocks":
			return fail(label, "belongs to a row only");
	}
}

function definitionOf(type: SurfaceLayoutNodeType): SurfaceBlockDefinition {
	const definition = SURFACE_BLOCKS.find((block) => block.type === type);
	if (!definition) throw new Error(`No surface block definition for ${type}`);
	return definition;
}

function finishCards(block: Record<string, unknown>, label: string): void {
	if ((block.items !== undefined) === (block.from !== undefined))
		fail(label, "cards needs items or from, exactly one of them");
	if (block.items !== undefined) {
		if (block.title !== undefined || block.lines !== undefined || block.badge !== undefined) {
			fail(label, "cards takes title, lines and badge only with from, not with items");
		}
		return;
	}
	if (block.title === undefined) fail(`${label}.title`, "is missing; cards with from needs it");
	block.lines ??= [];
}

function finishBlock(type: SurfaceBlockType, block: Record<string, unknown>, label: string): void {
	if (type === "stage_3d" && block.model === undefined) block.model = SURFACE_STAGE_DEFAULT_MODEL;
	if (type === "brand_mark" && block.grounds === undefined) block.grounds = [...SURFACE_BRAND_GROUNDS];
	if (type === "cards") finishCards(block, label);
	if (type === "module" && block.height === undefined) block.height = "auto";
	if (type === "facts") {
		const hasItems = block.items !== undefined;
		if (hasItems === (block.from !== undefined)) fail(label, "facts needs items or from, exactly one of them");
		if (hasItems && (block.take !== undefined || block.skip !== undefined)) {
			fail(label, "facts takes take and skip only with from, not with items");
		}
		if (!hasItems) {
			block.take ??= SURFACE_FACTS_DEFAULT_TAKE;
			block.skip ??= [];
		}
	}
	if (type === "library") {
		block.from ??= SURFACE_LIBRARY_DEFAULT_FILE;
		block.match ??= SURFACE_LIBRARY_DEFAULT_MATCH;
	}
	if (type === "talks") block.match ??= SURFACE_TALKS_DEFAULT_MATCH;
	if (type === "report" && (block.from !== undefined) === (block.match !== undefined)) {
		fail(label, "report needs from or match, exactly one of them");
	}
	if (type === "explainer" && (block.from !== undefined) === (block.match !== undefined)) {
		fail(label, "explainer needs from or match, exactly one of them");
	}
}

function parseBlock(value: unknown, label: string): SurfaceBlock {
	if (!isRecord(value)) fail(label, "must be an object with a type");
	const type = value.type;
	if (type === "row") fail(`${label}.type`, "is row, and a row cannot hold a row");
	if (typeof type !== "string" || !(SURFACE_BLOCK_TYPES as readonly string[]).includes(type)) {
		fail(`${label}.type`, `must be one of ${SURFACE_BLOCK_TYPES.join(", ")} or row`);
	}
	const blockType = type as SurfaceBlockType;
	const definition = definitionOf(blockType);
	const names = ["type", "id", ...definition.fields.map((field) => field.name)];
	const raw = parseClosed(
		value,
		label,
		blockType,
		names,
		definition.fields.filter((field) => field.required).map((field) => field.name),
	);
	const block: Record<string, unknown> = { type: blockType };
	if (raw.id !== undefined) block.id = parseId(raw.id, `${label}.id`);
	for (const field of definition.fields) {
		if (raw[field.name] !== undefined)
			block[field.name] = parseFieldValue(field, raw[field.name], `${label}.${field.name}`);
	}
	finishBlock(blockType, block, label);
	return block as unknown as SurfaceBlock;
}

function parseRowShell(value: Record<string, unknown>, label: string): unknown[] {
	parseClosed(value, label, "row", ["type", "blocks"], ["blocks"]);
	if (!Array.isArray(value.blocks)) fail(`${label}.blocks`, "must be a list of blocks");
	const count = value.blocks.length;
	if (count < SURFACE_ROW_MIN_BLOCKS || count > SURFACE_ROW_MAX_BLOCKS) {
		fail(`${label}.blocks`, `must hold ${SURFACE_ROW_MIN_BLOCKS} or ${SURFACE_ROW_MAX_BLOCKS} blocks, not ${count}`);
	}
	return value.blocks;
}

function parseNode(value: unknown, label: string): SurfaceLayoutNode {
	if (isRecord(value) && value.type === "row") {
		const blocks = parseRowShell(value, label).map((item, index) => parseBlock(item, `${label}.blocks[${index}]`));
		return { type: "row", blocks };
	}
	return parseBlock(value, label);
}

function unknownBlock(error: unknown): SurfaceUnknownBlock {
	return { type: "unknown", reason: error instanceof Error ? error.message : "it does not parse" };
}

function readBlock(value: unknown, label: string): SurfaceReadBlock {
	try {
		return parseBlock(value, label);
	} catch (error) {
		return unknownBlock(error);
	}
}

function readNode(value: unknown, label: string): SurfaceReadNode {
	if (!isRecord(value) || value.type !== "row") return readBlock(value, label);
	try {
		const blocks = parseRowShell(value, label).map((item, index) => readBlock(item, `${label}.blocks[${index}]`));
		return { type: "row", blocks };
	} catch (error) {
		return unknownBlock(error);
	}
}

function nodeCount(nodes: readonly SurfaceReadNode[]): number {
	return nodes.reduce((sum, node) => sum + (node.type === "row" ? 1 + node.blocks.length : 1), 0);
}

function leafCount(nodes: readonly SurfaceReadNode[]): number {
	return nodes.reduce((sum, node) => sum + (node.type === "row" ? node.blocks.length : 1), 0);
}

interface PlacedBlock {
	readonly label: string;
	readonly block: SurfaceReadBlock;
	readonly replace: (next: SurfaceReadBlock) => void;
}

function placedBlocks(tab: { blocks: SurfaceReadNode[] }, tabLabel: string): PlacedBlock[] {
	const placed: PlacedBlock[] = [];
	tab.blocks.forEach((node, index) => {
		const label = `${tabLabel}.blocks[${index}]`;
		if (node.type === "row") {
			const children = [...node.blocks];
			children.forEach((child, slot) => {
				placed.push({
					label: `${label}.blocks[${slot}]`,
					block: child,
					replace: (next) => {
						children[slot] = next;
						tab.blocks[index] = { type: "row", blocks: [...children] };
					},
				});
			});
		} else {
			placed.push({
				label,
				block: node,
				replace: (next) => {
					tab.blocks[index] = next;
				},
			});
		}
	});
	return placed;
}

function checkAcrossBlocks(
	tabs: readonly { blocks: SurfaceReadNode[] }[],
	onProblem: (place: PlacedBlock, label: string, problem: string) => void,
): void {
	const seen = new Map<string, string>();
	tabs.forEach((tab, tabIndex) => {
		const placed = placedBlocks(tab, `layout.tabs[${tabIndex}]`);
		const stages = new Set<string>();
		const surviving: PlacedBlock[] = [];
		for (const place of placed) {
			const block = place.block;
			if (block.type === "unknown") continue;
			if (block.id !== undefined) {
				const first = seen.get(block.id);
				if (first !== undefined) {
					onProblem(place, `${place.label}.id`, `repeats the id of ${first}; ids must be unique in the layout`);
					continue;
				}
				seen.set(block.id, place.label);
			}
			surviving.push(place);
			if (block.type === "stage_3d" && block.id !== undefined) stages.add(block.id);
		}
		for (const place of surviving) {
			const block = place.block;
			if (block.type === "swatch_row" && block.tints !== undefined && !stages.has(block.tints)) {
				onProblem(place, `${place.label}.tints`, "names no stage_3d block on this tab");
			}
		}
	});
}

function parseTabShell(value: unknown, label: string): { id: string; title: string; blocks: unknown[] } {
	const raw = parseClosed(value, label, "a tab", ["id", "title", "blocks"], ["id", "title", "blocks"]);
	const id = parseId(raw.id, `${label}.id`);
	const title = parseText(raw.title, `${label}.title`, SURFACE_LAYOUT_TAB_TITLE_CHARS, "a tab title");
	if (!Array.isArray(raw.blocks)) fail(`${label}.blocks`, "must be a list of blocks");
	return { id, title, blocks: raw.blocks };
}

function parseSurfaceLayoutValidated(value: unknown): SurfaceLayout {
	const raw = parseClosed(value, "layout", "the layout", ["schema", "colors", "tabs"], ["schema", "tabs"]);
	if (raw.schema !== SURFACE_LAYOUT_SCHEMA) fail("layout.schema", `must be "${SURFACE_LAYOUT_SCHEMA}"`);
	const tabs = parseList(raw.tabs, "layout.tabs", 1, SURFACE_LAYOUT_MAX_TABS, (item, at) => {
		const shell = parseTabShell(item, at);
		if (shell.blocks.length < 1) fail(`${at}.blocks`, "is empty; a tab holds at least one block");
		const blocks = shell.blocks.map((node, index) => parseNode(node, `${at}.blocks[${index}]`));
		const count = nodeCount(blocks);
		if (count > SURFACE_LAYOUT_MAX_TAB_NODES) {
			fail(
				`${at}.blocks`,
				`holds ${count} blocks; a tab holds at most ${SURFACE_LAYOUT_MAX_TAB_NODES}, a row and the blocks in it each counted`,
			);
		}
		return { id: shell.id, title: shell.title, blocks };
	});
	const tabIds = new Map<string, number>();
	tabs.forEach((tab, index) => {
		const first = tabIds.get(tab.id);
		if (first !== undefined)
			fail(`layout.tabs[${index}].id`, `repeats the id of layout.tabs[${first}]; tab ids must be unique`);
		tabIds.set(tab.id, index);
	});
	const total = tabs.reduce((sum, tab) => sum + leafCount(tab.blocks), 0);
	if (total > SURFACE_LAYOUT_MAX_BLOCKS) {
		fail(
			"layout.tabs",
			`hold ${total} blocks; a layout holds at most ${SURFACE_LAYOUT_MAX_BLOCKS}, rows not counted`,
		);
	}
	checkAcrossBlocks(tabs, (_place, label, problem) => fail(label, problem));
	const colors = raw.colors === undefined ? undefined : parseSurfaceLayoutColors(raw.colors);
	return { schema: SURFACE_LAYOUT_SCHEMA, ...(colors && { colors }), tabs };
}

export function parseSurfaceLayout(value: unknown): SurfaceLayout {
	let encoded: string | undefined;
	try {
		encoded = JSON.stringify(value);
	} catch {
		encoded = undefined;
	}
	if (encoded === undefined) fail("layout", "is not JSON");
	if (utf8ByteLength(encoded) > SURFACE_LAYOUT_MAX_BYTES) {
		fail("layout", `is larger than ${SURFACE_LAYOUT_MAX_BYTES} bytes; split long values into their own files`);
	}
	return parseSurfaceLayoutValidated(value);
}

export function parseSurfaceLayoutText(text: string): SurfaceLayout {
	if (utf8ByteLength(text) > SURFACE_LAYOUT_MAX_BYTES) {
		fail("layout", `is larger than ${SURFACE_LAYOUT_MAX_BYTES} bytes; split long values into their own files`);
	}
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		fail("layout", "is not valid JSON");
	}
	return parseSurfaceLayoutValidated(value);
}

function readLayoutColors(value: unknown): SurfaceLayoutColors | undefined {
	if (value === undefined) return undefined;
	try {
		return parseSurfaceLayoutColors(value);
	} catch {
		return undefined;
	}
}

export function readSurfaceLayout(text: string): SurfaceLayoutReadResult {
	if (utf8ByteLength(text) > SURFACE_LAYOUT_MAX_BYTES)
		return { problem: `larger than ${SURFACE_LAYOUT_MAX_BYTES} bytes` };
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return { problem: "not valid JSON" };
	}
	if (!isRecord(value)) return { problem: "not a JSON object" };
	if (value.schema !== SURFACE_LAYOUT_SCHEMA) return { problem: `schema is not ${SURFACE_LAYOUT_SCHEMA}` };
	if (!Array.isArray(value.tabs)) return { problem: "no tabs list" };
	const tabs: { id: string; title: string; blocks: SurfaceReadNode[] }[] = [];
	const tabIds = new Set<string>();
	let budget = SURFACE_LAYOUT_MAX_BLOCKS;
	value.tabs.forEach((item, index) => {
		if (tabs.length >= SURFACE_LAYOUT_MAX_TABS || budget <= 0) return;
		let shell: { id: string; title: string; blocks: unknown[] };
		try {
			shell = parseTabShell(item, `layout.tabs[${index}]`);
		} catch {
			return;
		}
		if (tabIds.has(shell.id)) return;
		const blocks: SurfaceReadNode[] = [];
		let nodes = 0;
		for (const [slot, raw] of shell.blocks.entries()) {
			const node = readNode(raw, `layout.tabs[${index}].blocks[${slot}]`);
			const size = node.type === "row" ? 1 + node.blocks.length : 1;
			const leaves = node.type === "row" ? node.blocks.length : 1;
			if (nodes + size > SURFACE_LAYOUT_MAX_TAB_NODES || leaves > budget) break;
			nodes += size;
			budget -= leaves;
			blocks.push(node);
		}
		if (blocks.length === 0) return;
		tabIds.add(shell.id);
		tabs.push({ id: shell.id, title: shell.title, blocks });
	});
	if (tabs.length === 0) return { problem: "no usable tab" };
	const colors = readLayoutColors(value.colors);
	checkAcrossBlocks(tabs, (place, label, problem) => {
		const block = place.block;
		if (block.type === "swatch_row" && label.endsWith(".tints")) {
			const { tints: _dropped, ...rest } = block;
			place.replace(rest);
		} else {
			place.replace({ type: "unknown", reason: `${label} ${problem}` });
		}
	});
	return { layout: { schema: SURFACE_LAYOUT_SCHEMA, ...(colors && { colors }), tabs } };
}

export const SURFACE_STARTER_KINDS = ["product", "identity", "strategy", "analytics", "custom"] as const;
export type SurfaceStarterKind = (typeof SURFACE_STARTER_KINDS)[number];

const PRODUCT_STARTER_LAYOUT: SurfaceLayout = {
	schema: SURFACE_LAYOUT_SCHEMA,
	tabs: [
		{
			id: "overview",
			title: "Overview",
			blocks: [
				{ type: "stage_3d", id: "stage", model: "object.json" },
				{
					type: "title",
					line: [
						"specs.json#/overview/tagline",
						"specs.json#/tagline",
						"specs.json#/overview/summary",
						"specs.json#/summary",
						"specs.json#/overview/description",
						"specs.json#/description",
					],
				},
				{
					type: "swatch_row",
					from: ["specs.json#/colorways", "specs.json#/colors", "specs.json#/palette", "specs.json#/swatches"],
					tints: "stage",
				},
				{
					type: "facts",
					from: "specs.json#/overview",
					take: 4,
					skip: ["tagline", "summary", "description"],
				},
				{
					type: "artifacts",
					id: "visuals",
					match: ["pictures/**", "renders/**", "visuals/**", "images/**", "*.png", "*.webp", "*.jpg", "*.jpeg"],
					heading: "Visuals",
				},
			],
		},
		{
			id: "specs",
			title: "Specs",
			blocks: [
				{ type: "spec_list", from: "specs.json#/overview" },
				{ type: "table", from: "specs.json#/bom", heading: "Parts" },
				{
					type: "spec_list",
					from: "specs.json",
					skip: [
						"overview",
						"bom",
						"tagline",
						"summary",
						"description",
						"model",
						"geometry",
						"colorways",
						"colors",
						"color",
						"palette",
						"swatches",
						"typography",
						"type",
						"fonts",
						"font",
					],
					heading: "Other details",
				},
				{ type: "artifacts", match: ["**/*.json"] },
			],
		},
		{
			id: "vendors",
			title: "Vendors",
			blocks: [
				{ type: "spec_list", from: "vendors.json#/production", heading: "Production plan" },
				{
					type: "cards",
					from: ["vendors.json#/vendors", "vendors.json#/suppliers"],
					title: "vendor",
					lines: ["component", "unitPrice", "moq", "leadTime", "region", "certifications"],
					badge: "status",
				},
			],
		},
		{
			id: "reports",
			title: "Reports",
			blocks: [{ type: "report", match: "**/*" }],
		},
		{
			id: "breakdowns",
			title: "Breakdowns",
			blocks: [{ type: "explainer", match: "breakdowns/**/scenes.js" }],
		},
	],
};

const IDENTITY_STARTER_LAYOUT: SurfaceLayout = {
	schema: SURFACE_LAYOUT_SCHEMA,
	tabs: [
		{
			id: "overview",
			title: "Overview",
			blocks: [
				{
					type: "row",
					blocks: [
						{
							type: "brand_mark",
							id: "logo",
							from: "/identity/logo.svg",
							grounds: ["light", "dark"],
							heading: "Logo",
						},
						{
							type: "brand_mark",
							id: "wordmark",
							from: "/identity/wordmark.svg",
							grounds: ["light", "dark"],
							heading: "Wordmark",
						},
					],
				},
				{
					type: "title",
					id: "name",
					name: ["/identity/company.json#/name", "/identity/tokens.json#/brand"],
					line: "/identity/tokens.json#/voice/summary",
				},
				{
					type: "cards",
					id: "mission",
					items: [
						{ title: "Mission", from: "/identity/company.json#/mission" },
						{ title: "Ambition", from: "/identity/company.json#/ambition" },
					],
					heading: "Mission & Ambition",
				},
				{
					type: "palette",
					id: "palette",
					from: [
						"/identity/tokens.json#/colors",
						"/identity/tokens.json#/palette",
						"/identity/tokens.json#/color",
					],
					heading: "Palette",
				},
				{
					type: "type_specimen",
					id: "type",
					from: ["/identity/tokens.json#/typography", "/identity/tokens.json#/fonts"],
					heading: "Type",
				},
			],
		},
		{
			id: "strategy",
			title: "Strategy",
			blocks: [
				{
					type: "cards",
					id: "strategy",
					from: "/identity/company.json#/strategy",
					title: "title",
					lines: ["detail"],
					heading: "Strategy",
				},
			],
		},
		{
			id: "philosophy",
			title: "Philosophy",
			blocks: [{ type: "report", id: "philosophy", match: "/identity/**/*.report.json" }],
		},
		{
			id: "voice",
			title: "Voice",
			blocks: [
				{ type: "artifacts", id: "voice", match: ["/identity/voice.md", "/identity/brief.md"], heading: "Voice" },
			],
		},
		{
			id: "system",
			title: "Design system",
			blocks: [
				{
					type: "spec_list",
					id: "tokens",
					from: "/identity/tokens.json",
					skip: [
						"colors",
						"color",
						"palette",
						"swatches",
						"typography",
						"type",
						"fonts",
						"font",
						"brand",
						"voice",
					],
					heading: "Tokens",
				},
				{
					type: "spec_list",
					id: "design-system",
					from: "/identity/design-system.json",
					heading: "Design system",
				},
				{ type: "artifacts", id: "data", match: ["/identity/**/*.json"] },
			],
		},
		{
			id: "breakdowns",
			title: "Breakdowns",
			blocks: [
				{ type: "explainer", id: "breakdowns", match: "/identity/breakdowns/**/scenes.js", heading: "Breakdowns" },
			],
		},
	],
};

const STRATEGY_STARTER_LAYOUT: SurfaceLayout = {
	schema: SURFACE_LAYOUT_SCHEMA,
	tabs: [
		{
			id: "plan",
			title: "Grand plan",
			blocks: [
				{
					type: "title",
					id: "thesis",
					name: ["plan.json#/title", "plan.json#/name"],
					line: ["plan.json#/thesis", "plan.json#/summary", "plan.json#/northStar"],
				},
				{ type: "explainer", id: "plan-video", match: "plan/**/scenes.js", heading: "Strategy walkthrough" },
				{
					type: "facts",
					id: "targets",
					from: ["plan.json#/targets", "plan.json#/metrics"],
					take: 4,
					skip: [],
				},
				{
					type: "plays",
					id: "plays",
					from: "plays.json",
					heading: "Competing plays",
				},
				{
					type: "artifacts",
					id: "sketches",
					match: [
						"sketches/**",
						"images/**",
						"*.svg",
						"*.png",
						"*.webp",
						"*.jpg",
						"*.jpeg",
						"*.gif",
						"*.html",
						"*.pdf",
					],
					heading: "Sketches & visuals",
				},
			],
		},
		{
			id: "economics",
			title: "Economics",
			blocks: [
				{
					type: "explainer",
					id: "economics-video",
					match: "economics/**/scenes.js",
					heading: "How the money works",
				},
				{ type: "economics", id: "model", from: "economics.json", heading: "Unit economics" },
			],
		},
		{
			id: "market",
			title: "Market",
			blocks: [
				{ type: "explainer", id: "market-video", match: "market/**/scenes.js", heading: "Market & wedge" },
				{
					type: "landscape",
					id: "rivals",
					from: ["landscape.json", "market.json"],
					heading: "Competitive landscape",
				},
				{
					type: "artifacts",
					id: "market-visuals",
					match: ["market/**/*.svg", "market/**/*.png", "market/**/*.webp", "market/**/*.jpg", "market/**/*.html"],
					heading: "Market visuals",
				},
			],
		},
		{
			id: "hypotheses",
			title: "Hypotheses",
			blocks: [
				{ type: "explainer", id: "hypotheses-video", match: "hypotheses/**/scenes.js", heading: "Critical bets" },
				{
					type: "hypotheses",
					id: "bets",
					from: "hypotheses.json",
					heading: "Assumptions & kill criteria",
				},
			],
		},
		{
			id: "breakdowns",
			title: "Breakdowns",
			blocks: [
				{ type: "explainer", id: "breakdowns", match: "breakdowns/**/scenes.js", heading: "Video breakdowns" },
			],
		},
		{
			id: "research",
			title: "Research",
			blocks: [
				{
					type: "library",
					id: "library",
					from: SURFACE_LIBRARY_DEFAULT_FILE,
					match: SURFACE_LIBRARY_DEFAULT_MATCH,
				},
			],
		},
	],
};

const ANALYTICS_STARTER_LAYOUT: SurfaceLayout = {
	schema: SURFACE_LAYOUT_SCHEMA,
	colors: { preset: "company" },
	tabs: [
		{
			id: "now",
			title: "Now",
			blocks: [
				{ type: "title", id: "reading", line: "reading.json#/line" },
				{
					type: "facts",
					id: "figures",
					items: [
						{ label: "Orders today", from: { ask: "qorpera/orders-now", pick: "orders_today" } },
						{ label: "Sales today", from: { ask: "qorpera/orders-now", pick: "sales_today", unit: "kr." } },
						{ label: "To pack", from: { ask: "qorpera/orders-now", pick: "to_pack" } },
						{ label: "In the bank", from: { ask: "qorpera/money-balance", pick: "balance", unit: "kr." } },
					],
				},
				{
					type: "chart",
					id: "pulse",
					from: { ask: "qorpera/orders-days", x: "day", y: "orders", against: "previous" },
					heading: "Are more people buying?",
				},
			],
		},
		{
			id: "sales",
			title: "Sales",
			blocks: [
				{
					type: "facts",
					id: "sales-figures",
					items: [
						{ label: "Refunds, 30 days", from: { ask: "qorpera/orders-now", pick: "refunds_30d" } },
						{ label: "On the way", from: { ask: "qorpera/orders-now", pick: "on_the_way" } },
						{ label: "Open disputes", from: { ask: "qorpera/orders-now", pick: "disputes_open" } },
					],
				},
				{
					type: "chart",
					id: "sales-days",
					from: { ask: "qorpera/orders-days", x: "day", y: ["sales", "refunds"], kind: "bar" },
					heading: "Are refunds eating sales?",
					colors: { refunds: "down" },
				},
			],
		},
		{
			id: "money",
			title: "Money",
			blocks: [
				{
					type: "chart",
					id: "balance",
					from: { ask: "qorpera/money-balance", x: "day", y: "balance", kind: "area", unit: "kr." },
					heading: "How long does the money last?",
				},
			],
		},
		{
			id: "visitors",
			title: "Visitors",
			blocks: [
				{
					type: "chart",
					id: "visits",
					from: { ask: "qorpera/site-days", x: "day", y: "visits", series: "site" },
					heading: "Are more people visiting?",
				},
				{
					type: "table",
					id: "pages",
					from: { ask: "qorpera/site-pages" },
					columns: [
						{ key: "path", label: "Page" },
						{ key: "views", label: "Views" },
						{ key: "visits", label: "Visits" },
					],
					heading: "What do they read?",
				},
			],
		},
		{
			id: "questions",
			title: "Questions",
			blocks: [{ type: "report", id: "questions", match: "questions/*.report.json" }],
		},
		{
			id: "numbers",
			title: "Numbers",
			blocks: [
				{
					type: "table",
					id: "metrics",
					from: "metrics.json#/metrics",
					columns: [
						{ key: "name", label: "Number" },
						{ key: "counts", label: "What it counts" },
						{ key: "leaves_out", label: "Leaves out" },
					],
				},
			],
		},
	],
};

const CUSTOM_STARTER_LAYOUT: SurfaceLayout = {
	schema: SURFACE_LAYOUT_SCHEMA,
	tabs: [
		{ id: "overview", title: "Overview", blocks: [{ type: "title" }, { type: "artifacts", heading: "Artifacts" }] },
		{ id: "reports", title: "Reports", blocks: [{ type: "report", match: "**/*.report.json" }] },
	],
};

export const SURFACE_STARTER_LAYOUTS: Readonly<Record<SurfaceStarterKind, SurfaceLayout>> = {
	product: PRODUCT_STARTER_LAYOUT,
	identity: IDENTITY_STARTER_LAYOUT,
	strategy: STRATEGY_STARTER_LAYOUT,
	analytics: ANALYTICS_STARTER_LAYOUT,
	custom: CUSTOM_STARTER_LAYOUT,
};

export function starterSurfaceLayout(kind: SurfaceStarterKind): SurfaceLayout {
	return structuredClone(SURFACE_STARTER_LAYOUTS[kind]);
}

export const SURFACE_PLAYS_FORMAT =
	'A plays file (plays.json) is {"summary","verdict","plays":[{"id","name","thesis","status":"recommended"|"active"|"exploring"|"parked"|"rejected","revenueModel","whoPays","unitMargin","capacityCeiling","moat","killRisk","nextMove","pros":["..."],"cons":["..."],"tier":"verified"|"benchmark"|"hypothesis","source"}]}.';

export const SURFACE_ECONOMICS_FORMAT =
	'An economics file (economics.json) is {"title","subtitle","currency","period","verdict","inputs":[{"id","label","group","unit","value","min","max","step","primary":false,"tier":"verified"|"benchmark"|"hypothesis","source","note","marks":[{"value","label"}]}],"computed":[{"id","expr","label","unit"}],"headlines":[{"id","label","unit","format":"currency"|"number"|"percent"|"hours","emphasis":"primary"|"secondary","toneWhenNegative":"danger"|"neutral"}],"waterfall":[{"id","label","kind":"income"|"cost"|"total"}],"curve":{"xInput","yOutput","xMin","xMax","label","yLabel","capacityExpr","capacityLabel"},"constraints":[{"label","expr","severity":"fatal"|"warning","message"}],"scenarios":[{"id","name","thesis","values":{"<inputId>":0}}]}. Mark at most 3 decisive inputs with "primary":true; secondary inputs stay tucked under Assumptions. Percent values use percentage points (e.g. 35 for 35%). Expressions support +, -, *, /, (), <, <=, >, >=, ==, !=, min, max, abs, round, floor, ceil, clamp, if(cond, a, b).';

export const SURFACE_HYPOTHESES_FORMAT =
	'A hypotheses file (hypotheses.json) is {"summary","hypotheses":[{"id","bet","tier":"verified"|"benchmark"|"hypothesis","status":"untested"|"testing"|"proven"|"falsified","impact":"fatal"|"high"|"medium","cheapestTest","killCriteria","evidence","source","owner","playId"}]}.';

export const SURFACE_LANDSCAPE_FORMAT =
	'A landscape file (landscape.json) is {"summary","wedge","axes":{"xLabel","yLabel","xLow","xHigh","yLow","yHigh"},"players":[{"id","name","isUs":false,"url","category","positioning","pricing","target","strength","weakness","ourEdge","tier":"verified"|"benchmark"|"hypothesis","source","x":0,"y":0}]} (x and y are 0-100 coordinates on axes).';

export const SURFACE_CHART_FORMAT =
	'A chart file (*.chart.json or charts/*.json) is {"kind":"line"|"bar"|"area"|"scatter"|"pie"|"sankey"|"radar"|"funnel"|"heatmap","title","subtitle","unit","note","stacked":false,"horizontal":false,"smooth":false,"donut":false,"showLegend":true,"categories":["..."],"xAxisLabel","yAxisLabel","xAxisMin","xAxisMax","yAxisMin","yAxisMax","series":[{"name","color","estimate":false,"data":[10,{"name","value":20,"color"}],"markLine":[{"value":0,"label"}]}]} — or for sankey {"kind":"sankey","nodes":[{"name","color"}],"links":[{"source","target","value"}]}, radar {"kind":"radar","indicators":[{"name","max"}],"series":[{"name","data":[...]}]}, heatmap {"kind":"heatmap","xCategories":["..."],"yCategories":["..."],"cells":[[x,y,value]]}.';

const SURFACE_OBJECT_FORMAT = `A stage_3d model file (default ${SURFACE_STAGE_DEFAULT_MODEL}) is {"model":"<name>.glb","view":{"yaw","pitch"},"parts":[{"id","node","pull":[x,y,z]}],"tint":["<material>"]}, the .glb beside it. With no .glb in the folder, a top-level "model" object in a JSON file, {"kind":"headband"|"device","dimensions","layers":["..."]}, draws a stand-in tinted by the tab's swatch_row.`;

const SURFACE_TOKENS_FORMAT =
	'The company look is /identity/tokens.json: {"colors":{"<name>":"#rrggbb"},"typography":{"<role>":"<family>"},"radii":{"<name>":"<length>"},"spacing":{"<name>":"<length>"}}. /identity/tokens.css is compiled from it (--q-color-*, --q-font-*, --q-radius-*, --q-space-*); never write it by hand.';

const SURFACE_BLOCK_FORMATS: Readonly<Partial<Record<SurfaceBlockType, string | readonly string[]>>> = {
	stage_3d: SURFACE_OBJECT_FORMAT,
	palette: SURFACE_TOKENS_FORMAT,
	type_specimen: SURFACE_TOKENS_FORMAT,
	plays: SURFACE_PLAYS_FORMAT,
	economics: SURFACE_ECONOMICS_FORMAT,
	hypotheses: SURFACE_HYPOTHESES_FORMAT,
	landscape: SURFACE_LANDSCAPE_FORMAT,
	chart: SURFACE_CHART_FORMAT,
	report: SURFACE_REPORT_FORMAT,
	library: [SURFACE_REPORT_FORMAT, SURFACE_LIBRARY_FORMAT, SURFACE_WHY_FORMAT],
	talks: SURFACE_TALK_FORMAT,
	module: SURFACE_TOKENS_FORMAT,
};

export const SURFACE_ASK_FORMAT = `A source can ask a question instead: {"ask":"<database>/<question>","params":{"<name>": text, number, true, false or null},"pick","x","y","series"} (pick, x, y and series name the answer's columns). It is asked live when the page opens, as the member viewing it, so each member sees only what they may read; a question they may not read shows as not shared with them. The database qorpera holds the company's own numbers, e.g. qorpera/orders-days. An ask stands alone, never in a list of sources, and only in chart.from (needs x and y, y one column or 1-${SURFACE_ASK_MAX_Y}; series splits one y by that column's values; a series is named by its y column or its series value; kind ${SURFACE_ASK_CHART_KINDS.join("|")}, default line, stacked true|false and unit <=${SURFACE_ASK_UNIT_CHARS} chars set its look; estimate true draws it dashed, as an estimate; against "previous" also draws the equal range of days just before in the compare colour, for ${SURFACE_ASK_DAY_RANGE_QUESTIONS.join(", ")} or a question given params from and to), facts items (needs pick: that column of the answer's last row; unit is written after it), facts.from (the last row's columns as figures, unit after each) and table.from (the rows; columns picks their columns).`;

export const SURFACE_COLORS_FORMAT = `"colors" at the layout's top sets every chart's colours once: {"preset":"company"|"one-colour"|"calm"|"bright"} and jobs {"main","compare","up","down","series":[1-${SURFACE_COLORS_MAX_SERIES}]}, each a colour "#rrggbb" or a binding to one, e.g. "/identity/tokens.json#/colors/sand"; jobs left out come from the preset, company when none is named. company follows the Identity colours, one-colour is shades of main, calm is main and greys, bright is eight colours anyone can tell apart, colour-blind included. A chart block's "colors" gives a series by its name a job (main, compare, up, down, series-1 to series-${SURFACE_COLORS_MAX_SERIES}), a colour or a binding, at most ${SURFACE_CHART_COLORS_MAX}; a color in the chart file itself still wins. Say why in the change when you leave the company colours.`;

export function describeSurfaceFormats(layout: SurfaceLayoutRead): string[] {
	const used = new Set(
		layout.tabs
			.flatMap((tab) => tab.blocks.flatMap((node) => (node.type === "row" ? node.blocks : [node])))
			.map((block) => block.type),
	);
	const notes: string[] = [];
	for (const type of SURFACE_BLOCK_TYPES) {
		if (!used.has(type)) continue;
		for (const note of [SURFACE_BLOCK_FORMATS[type] ?? []].flat()) if (!notes.includes(note)) notes.push(note);
	}
	return [...notes, SURFACE_ASK_FORMAT, SURFACE_COLORS_FORMAT];
}
