import {
	CLOUD_MEMBER_FOLDER_PAGE,
	type CloudMemberFolderBy,
	type CloudMemberFolderChangeSet,
	type CloudMemberFolderClient,
	type CloudMemberFolderCommit,
	type CloudMemberFolderEntry,
	type CloudMemberFolderFeedPosition,
	type CloudMemberFolderFile,
	type CloudMemberFolderPathHistory,
	type CloudMemberFolderUnit,
	type CloudMemberFolderVersion,
} from "@qorpera/cloud-client/cloud-member-folder";
import type { CodeDownloadCalls } from "../../cloud/code-downloads.ts";
import { withProblems } from "../../cloud/company-folder-writes.ts";
import { AppFrame } from "../../ui/app-frame.ts";
import { SurfaceDialog } from "../../ui/dialog.ts";
import { button, fmtBytes, fmtTime, h, icon, replace } from "../../ui/dom.ts";
import { WebFileDownloads } from "../../ui/file-downloads.ts";
import { markdown } from "../../ui/markdown.ts";
import { reducedMotion } from "../../ui/motion.ts";
import { framePage, htmlScriptSignature } from "../../ui/page-frame.ts";
import { PdfView } from "../../ui/pdf-view.ts";
import { presentationDay, presentationLocale, previousDay, t, timeZoneOption } from "../../ui/preferences.ts";
import { linesSkeleton, listSkeleton } from "../../ui/skeleton.ts";
import { assembleApp, PageFiles } from "../interface-apps.ts";
import { CodeDownload } from "./code-download.ts";
import { CodeImport } from "./code-import.ts";
import {
	folderBaseName as baseName,
	folderExtension as extension,
	type FileCategory,
	fileCategory,
	IMAGE_TYPES,
	MARKDOWN,
	MAX_DOWNLOAD_BYTES,
	tileGlyph,
} from "./company-folder-meta.ts";

export { type FileCategory, fileCategory, MAX_DOWNLOAD_BYTES, tileGlyph };

type Client = Pick<
	CloudMemberFolderClient,
	"list" | "read" | "readFile" | "readFilePieces" | "pathHistory" | "history" | "changes" | "commit"
>;

/** What the page needs from the product: the folder, its hint, and the company's lifetime. */
export interface CompanyFolderSource {
	readonly signal: AbortSignal;
	current(): void;
	folder(): Client;
	folderHints(onHint: (seq: number) => void): { close(): Promise<void> };
	/** The calls behind "Download the code" on a repository's folder (code-download.ts); without them it is not
	 * offered. */
	codeDownloads?(): CodeDownloadCalls;
}

/** The names a change's author is shown by. */
export interface CompanyFolderPeople {
	readonly me: string;
	readonly members: readonly { readonly userId: string; readonly displayName: string }[];
	readonly staff: readonly { readonly id: string; readonly displayName: string }[];
}

export interface CachedFolderListing {
	readonly entries: readonly CloudMemberFolderEntry[];
	readonly next: string | null;
	readonly asOfSeq: number;
}

export interface CompanyFolderBrowserOptions {
	/** Choose mode (Open's "A file…" on an agent's computer, 20260930758000): the same rows, where a file's row picks it
	 * (again: unpicks it) and a folder's still opens it; the folder open is the pick while no file is. Nothing that
	 * changes the folder is reachable: no preview (so no history, Restore or download), no Recents, no code download or
	 * import, and a link is shown but not picked. Told every pick, null at the top with nothing picked. */
	readonly choose?: (pick: CompanyFolderPick | null) => void;
	readonly usage?: () => Promise<{ readonly storageUsedBytes: number }>;
	readonly listingCache?: Map<string, CachedFolderListing>;
}

/** What choose mode picked: a file, or the folder open. */
export interface CompanyFolderPick {
	readonly path: string;
	readonly kind: "file" | "folder";
}

function fileKind(item: Pick<CloudMemberFolderEntry, "kind" | "path">): string {
	const category = fileCategory(item);
	if (category === "folder") return t("Folder");
	if (category === "link") return t("Link");
	const ext = extension(item.path);
	if (MARKDOWN.has(ext)) return t("Markdown");
	if (ext === "txt") return t("Text document");
	return ext ? ext.toUpperCase() : t("File");
}

/** An open file, with its text or a picture's object URL when it has a preview, or an open link, which shows its target
 * and is never followed; at the latest version or an older one. */
interface Opened {
	readonly path: string;
	readonly inEmail?: true;
	/** A file's content; null for a link. */
	readonly file: CloudMemberFolderFile | null;
	/** A link's target; null for a file. */
	readonly target: string | null;
	/** Set when an older version is shown instead of the latest. */
	readonly version?: CloudMemberFolderVersion;
	text?: string;
	image?: string;
	pdf?: PdfView;
}

interface ActivePageSlot {
	readonly path: string;
	readonly source: HTMLElement;
	readonly stage: HTMLElement;
	frame: AppFrame | undefined;
	scriptSignature: string | undefined;
	base: string;
	handedTokens: Set<string>;
	html: string;
	live: string;
	seq: number;
}

const PAGE = 200;
const HISTORY_PAGE = 50;
/** Text larger than this only downloads. */
const MAX_PREVIEW_TEXT_BYTES = 1024 * 1024;
const MAX_PREVIEW_IMAGE_BYTES = 8 * 1024 * 1024;
const POLL_MS = 60_000;
const SYNC_DELAY_MS = 1000;
const LISTING_CACHE_MAX = 64;
/** How many newest Recents pages a refresh reads to reach the changes already shown. */
const RECENTS_CATCH_UP_PAGES = 5;
/** HTML pages: shown live, in a locked-down frame (ui/page-frame.ts), or as their source. */
const PAGES = new Set(["html", "htm"]);
/** Kinds that are never text: no read is spent finding that out. */
const BINARY = new Set(
	"pdf zip gz tgz 7z rar doc docx xls xlsx ppt pptx key numbers pages mp3 m4a wav ogg mp4 mov webm avi heic ico woff woff2 ttf otf exe dmg svg".split(
		" ",
	),
);

function parentOf(path: string): string {
	return path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
}
const UTF8 = new TextDecoder("utf-8", { fatal: true });
const INTL_CACHE_LIMIT = 16;
const collators = new Map<string, Intl.Collator>();
const dateTimeFormatters = new Map<string, Intl.DateTimeFormat>();
const timeFormatters = new Map<string, Intl.DateTimeFormat>();
const fullDateFormatters = new Map<string, Intl.DateTimeFormat>();

function cachedIntl<T>(cache: Map<string, T>, key: string, make: () => T): T {
	const existing = cache.get(key);
	if (existing) return existing;
	if (cache.size >= INTL_CACHE_LIMIT) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	const created = make();
	cache.set(key, created);
	return created;
}

function collatorFor(locale: string): Intl.Collator {
	return cachedIntl(collators, locale, () => new Intl.Collator(locale, { numeric: true, sensitivity: "base" }));
}

function dateTimeFormatFor(locale: string, timeZone: string | undefined): Intl.DateTimeFormat {
	return cachedIntl(
		dateTimeFormatters,
		`${locale}|${timeZone ?? ""}`,
		() =>
			new Intl.DateTimeFormat(locale, {
				dateStyle: "medium",
				timeStyle: "short",
				...(timeZone ? { timeZone } : {}),
			}),
	);
}

function timeFormatFor(locale: string, timeZone: string | undefined): Intl.DateTimeFormat {
	return cachedIntl(
		timeFormatters,
		`${locale}|${timeZone ?? ""}`,
		() =>
			new Intl.DateTimeFormat(locale, {
				hour: "2-digit",
				minute: "2-digit",
				...(timeZone ? { timeZone } : {}),
			}),
	);
}

function fullDateFormatFor(locale: string, timeZone: string | undefined): Intl.DateTimeFormat {
	return cachedIntl(
		fullDateFormatters,
		`${locale}|${timeZone ?? ""}`,
		() =>
			new Intl.DateTimeFormat(locale, {
				dateStyle: "full",
				...(timeZone ? { timeZone } : {}),
			}),
	);
}

/** UTF-8 text without NUL, or undefined for anything else. */
function decodeText(bytes: Uint8Array): string | undefined {
	try {
		const text = UTF8.decode(bytes);
		return text.includes("\0") ? undefined : text;
	} catch {
		return undefined;
	}
}

export class CompanyFolderBrowser {
	readonly #host: HTMLElement;
	readonly #source: CompanyFolderSource;
	readonly #people: () => CompanyFolderPeople;
	readonly #options: CompanyFolderBrowserOptions;
	readonly #listingCache: Map<string, CachedFolderListing>;
	readonly #stop: AbortController;
	readonly #locale = presentationLocale();
	readonly #root = h("div", { class: "files-root" });
	readonly #status = h("div", { class: "files-status", role: "status" });
	/** The restores whose answer was lost, each with its Try again; no other message or sync clears them. */
	readonly #retries = h("div", { class: "files-retries", role: "status" });
	readonly #crumbs = h("nav", { class: "files-crumbs", "aria-label": t("Folder path") });
	readonly #list = h("ul", { class: "files-list", "aria-label": t("Files") });
	readonly #documents = h("div", { class: "storage-documents" });
	readonly #recents = h("section", { class: "storage-recents", hidden: true });
	readonly #title = h("h2", { class: "storage-title" });
	readonly #columns = h(
		"div",
		{ class: "storage-columns", "aria-hidden": "true" },
		h("span", null, t("Name")),
		h("span", null, t("Date modified")),
		h("span", null, t("Size")),
		h("span", null, t("Kind")),
	);
	readonly #count = h("p", { class: "storage-count", role: "status" });
	readonly #usage = h("p", { class: "storage-usage" });
	readonly #filter = h("select", { class: "storage-select", "aria-label": t("File type") });
	readonly #sort = h("select", { class: "storage-select", "aria-label": t("Sort files") });
	readonly #views = h("div", { class: "storage-view-toggle", role: "group", "aria-label": t("File view") });
	readonly #sections = new Map<"documents" | "recents", HTMLButtonElement>();
	readonly #more = button(t("More files"), () => void this.#run(() => this.#load(this.#dir, true)), { small: true });
	readonly #preview = h("aside", { class: "files-preview" });
	readonly #viewer: HTMLDialogElement | null;
	/** The window going back into its file: it is still open, with what it showed, until the motion ends. */
	#leaving: { readonly motion: Animation[] } | null = null;
	/** The window's last motion: dropped before the next, so a held end never stays on the closed window. */
	#motion: Animation[] = [];
	/** Set while the window shows a file still being read, so what comes in fades in. */
	#loading = false;
	readonly #search: HTMLInputElement;
	readonly #frames = new Set<AppFrame>();
	#activePage: ActivePageSlot | undefined;
	/** A page's view, kept while the same page stays open. */
	#pageView: "page" | "source" = "page";
	/** The open page across the window. */
	#large: SurfaceDialog | undefined;
	#client?: Client;
	#downloads?: WebFileDownloads;
	/** "Download the code", on a repository's folder; absent where the product has no calls for it. */
	#code?: CodeDownload;
	/** "Bring code in", in the code's folders, and what a folder under code/ is (code-import.ts); beside #code. */
	#import?: CodeImport;
	#hints?: { close(): Promise<void> };
	#poll?: ReturnType<typeof setInterval>;
	#syncTimer?: ReturnType<typeof setTimeout>;
	#dir = "";
	#section: "documents" | "recents" = "documents";
	#view: "grid" | "list";
	#recentSets: CloudMemberFolderChangeSet[] = [];
	#recentNext: number | null = null;
	#ready = false;
	#pendingSection: "documents" | "recents" | null = null;
	/** A folder link's path, opened once the folder is open and no other action runs (reveal). */
	#pending: { readonly path: string; readonly emailed?: string } | null = null;
	/** Places under code/ whose import came, moved a step or ended (code-import.ts): the open folder is read again once
	 * no other action runs, when it is one of them or below one. */
	readonly #changed = new Set<string>();
	#items: CloudMemberFolderEntry[] = [];
	#next: string | null = null;
	/** Where the feed is followed from: everything up to it is on screen. */
	#position: CloudMemberFolderFeedPosition | null = null;
	#opened: Opened | null = null;
	/** Choose mode: the file picked in the open folder, or null when the folder itself is the pick. */
	#picked: string | null = null;
	/** A restore whose answer was lost, by path, until it or another restore there has an answer. */
	readonly #lost = new Map<string, { key: string; unit: CloudMemberFolderUnit; version: string }>();
	#busy = false;
	#disposed = false;
	#usageSeq = 0;

	constructor(
		host: HTMLElement,
		source: CompanyFolderSource,
		people: () => CompanyFolderPeople,
		options: CompanyFolderBrowserOptions = {},
	) {
		this.#host = host;
		this.#source = source;
		this.#people = people;
		this.#options = options;
		this.#listingCache = options.listingCache ?? new Map<string, CachedFolderListing>();
		this.#view = options.choose ? "list" : "grid";
		this.#search = h("input", {
			type: "search",
			class: "files-search-input",
			placeholder: t("Search this folder"),
			"aria-label": t("Search this folder"),
			autocomplete: "off",
			spellcheck: "false",
		});
		this.#stop = new AbortController();
		if (source.signal.aborted) this.#stop.abort(source.signal.reason);
		this.#stop.signal.addEventListener(
			"abort",
			() => {
				for (const frame of this.#frames) frame.dispose();
				this.#frames.clear();
			},
			{ once: true },
		);
		this.#viewer = options.choose
			? null
			: h("dialog", { class: "surface-dialog storage-viewer", tabindex: "-1", "aria-modal": "true" }, this.#preview);
		// Escape and a click beside the window close it, never while an action runs.
		this.#viewer?.addEventListener(
			"cancel",
			(event) => {
				event.preventDefault();
				if (!this.#busy) this.#close();
			},
			{ signal: this.#stop.signal },
		);
		this.#viewer?.addEventListener(
			"click",
			(event) => {
				if (event.target === this.#viewer && !this.#busy) this.#close();
			},
			{ signal: this.#stop.signal },
		);
		source.signal.addEventListener("abort", () => this.dispose(), { once: true, signal: this.#stop.signal });
		// A folder link in a document shown here opens what it names here.
		this.#preview.addEventListener(
			"click",
			(event) => {
				const link =
					event.target instanceof Element ? event.target.closest<HTMLElement>("[data-folder-path]") : null;
				const path = link?.dataset.folderPath;
				if (path === undefined || event.defaultPrevented) return;
				event.preventDefault();
				this.reveal(path);
			},
			{ signal: this.#stop.signal },
		);
		this.#search.addEventListener(
			"input",
			() => (this.#section === "recents" ? this.#drawRecents() : this.#drawList(false)),
			{ signal: this.#stop.signal },
		);
		this.#search.addEventListener(
			"keydown",
			(event) => {
				if (event.key === "Escape" && this.#search.value) {
					event.preventDefault();
					event.stopPropagation();
					this.#search.value = "";
					if (this.#section === "recents") this.#drawRecents();
					else this.#drawList(false);
				}
			},
			{ signal: this.#stop.signal },
		);
		for (const [value, label] of [
			["all", t("All types")],
			["folder", t("Folders")],
			["document", t("Documents")],
			["spreadsheet", t("Spreadsheets")],
			["image", t("Images")],
			["pdf", t("PDFs")],
			["link", t("Links")],
			["other", t("Other files")],
		])
			this.#filter.append(h("option", { value }, label));
		for (const [value, label] of [
			["name", t("Name")],
			["modified", t("Date modified")],
			["size", t("Size")],
			["kind", t("Kind")],
		])
			this.#sort.append(h("option", { value }, label));
		this.#filter.addEventListener("change", () => this.#drawList(false), { signal: this.#stop.signal });
		this.#sort.addEventListener("change", () => this.#drawList(false), { signal: this.#stop.signal });
		for (const view of ["grid", "list"] as const) {
			const label = view === "grid" ? t("Icon view") : t("List view");
			this.#views.append(
				h(
					"button",
					{
						type: "button",
						class: "storage-view-button",
						"aria-label": label,
						title: label,
						"data-view": view,
						"aria-pressed": String(this.#view === view),
						onclick: () => {
							this.#view = view;
							this.#drawList(false);
						},
					},
					icon(view),
				),
			);
		}
		this.#more.hidden = true;
		this.#preview.hidden = true;
		host.classList.add("files-page", "folder-page", "storage-browser");
		host.classList.toggle("is-choosing", options.choose !== undefined);
		const sections = h("div", {
			class: "storage-view-toggle files-sections",
			role: "group",
			"aria-label": t("Company files"),
		});
		for (const [section, label] of [
			["documents", t("Documents")],
			["recents", t("Recents")],
		] as const) {
			const control = h(
				"button",
				{
					type: "button",
					class: "files-section",
					"data-section": section,
					"aria-pressed": String(section === "documents"),
					onclick: () => (section === "documents" ? this.showDocuments() : this.showRecents()),
				},
				label,
			);
			this.#sections.set(section, control);
			sections.append(control);
		}
		replace(
			host,
			options.choose
				? null
				: h(
						"header",
						{ class: "files-head" },
						h("h1", null, t("Company files")),
						h(
							"div",
							{ class: "files-tools" },
							h("label", { class: "files-search" }, icon("search"), this.#search),
							sections,
						),
					),
			this.#status,
			this.#retries,
			this.#root,
		);
		host.addEventListener(
			"keydown",
			(event) => {
				if (event.key !== "Escape" || this.#preview.hidden || event.defaultPrevented) return;
				const target = event.target as Node;
				const inViewer = this.#viewer?.contains(target) === true;
				if (!inViewer && (this.#busy || (!this.#preview.contains(target) && !this.#list.contains(target)))) return;
				event.preventDefault();
				if (!this.#busy) this.#close();
			},
			{ signal: this.#stop.signal },
		);
	}

	refreshUsage(): void {
		if (!this.#disposed && this.#ready) this.#refreshUsage();
	}

	#refreshUsage(): void {
		const load = this.#options.usage;
		if (!load || this.#disposed) return;
		const seq = ++this.#usageSeq;
		void load().then(
			(file) => {
				if (!this.#disposed && seq === this.#usageSeq)
					this.#usage.textContent = t("{used} in total", { used: fmtBytes(file.storageUsedBytes) });
			},
			() => undefined,
		);
	}

	/** Opens the top of the folder, then follows its hint. */
	async open(): Promise<void> {
		const cachedRoot = this.#readCache("");
		if (!cachedRoot) {
			replace(this.#status, h("span", { class: "visually-hidden" }, t("Opening Company File")));
			replace(this.#root, listSkeleton(t("Opening Company File"), 4));
		}
		this.#client = this.#source.folder();
		this.#refreshUsage();
		this.#downloads ??= new WebFileDownloads({ signal: this.#signal(), current: () => this.#live() });
		const downloads = this.#downloads;
		const client = this.#client;
		// Choose mode offers no code download or import: it picks, nothing more.
		const calls = this.#options.choose ? undefined : this.#source.codeDownloads?.bind(this.#source);
		if (calls)
			this.#code ??= new CodeDownload({
				signal: this.#signal(),
				live: () => this.#live(),
				calls,
				folder: () => client,
				offer: (name, pieces, bytes) => downloads.offerPieces(name, pieces, bytes),
			});
		if (calls && this.#code)
			this.#import ??= new CodeImport({
				signal: this.#signal(),
				live: () => this.#live(),
				calls,
				code: this.#code,
				open: (path) => this.reveal(path),
				changed: (path) => {
					this.#invalidatePath(path);
					this.#changed.add(path);
					this.#refreshUsage();
					this.#navigate();
				},
			});
		replace(
			this.#documents,
			this.#crumbs,
			h(
				"div",
				{ class: "storage-toolbar" },
				this.#title,
				this.#code?.button ?? null,
				this.#import?.button ?? null,
				h("div", { class: "storage-controls" }, this.#filter, this.#sort, this.#views),
			),
			// What the folder is or how an import stands, then what a download did.
			this.#import?.line ?? null,
			this.#code?.line ?? null,
			h(
				"div",
				{ class: "files-body" },
				h(
					"div",
					{ class: "files-main" },
					this.#columns,
					this.#list,
					h("div", { class: "files-list-more" }, this.#more),
					h("div", { class: "storage-foot" }, this.#count, this.#usage),
				),
				this.#viewer ?? this.#preview,
			),
		);
		replace(this.#root, this.#documents, this.#recents);
		if (cachedRoot) {
			// WHY: Render cached root immediately without a skeleton flash, then revalidate quietly in the background.
			await this.#applyListing("", cachedRoot, false, false);
			replace(this.#status);
		} else {
			await this.#load("");
			replace(this.#status);
		}
		try {
			this.#hints ??= this.#source.folderHints(() => {
				this.#listingCache.clear();
				this.#scheduleSync();
			});
		} catch {
			/* The hint is a nudge; the slow poll keeps the page current without it. */
		}
		if (!this.#poll) {
			this.#poll = setInterval(() => {
				if (typeof document === "undefined" || !document.hidden) this.#scheduleSync();
			}, POLL_MS);
			if (typeof document !== "undefined")
				document.addEventListener(
					"visibilitychange",
					() => {
						if (!document.hidden && this.#ready && !this.#disposed) this.#scheduleSync();
					},
					{ signal: this.#stop.signal },
				);
		}
		this.#ready = true;
		this.#navigate();
		if (cachedRoot) {
			void this.#run(
				() => this.#load("", false, true),
				() => this.#load(""),
				true,
			);
		}
	}

	/** Whether the folder's top has been read: from then on, what reveal is handed is shown. */
	get opened(): boolean {
		return this.#ready;
	}

	showDocuments(): void {
		this.#pendingSection = "documents";
		this.#navigate();
	}

	showRecents(): void {
		this.#pendingSection = "recents";
		this.#navigate();
	}

	/** A folder link (ui/folder-links.ts): opens what it names, a folder in the list or a file or a link in the
	 * preview (a page as a page), once the folder is open and no other action runs. */
	reveal(path: string, emailed?: string): void {
		this.#pending = { path, ...(emailed === undefined ? {} : { emailed }) };
		this.#pendingSection = null;
		this.#navigate();
	}

	/** Keep the last navigation request while opening or another folder action is still in flight. */
	#navigate(): void {
		if (!this.#ready || this.#busy || this.#disposed) return;
		const pending = this.#pending;
		if (pending !== null) {
			this.#pending = null;
			const { path, emailed } = pending;
			const reveal = () => (emailed === undefined ? this.#reveal(path) : this.#revealEmailed(path, emailed));
			void this.#run(reveal, reveal);
			return;
		}
		if (!this.#pendingSection) {
			// What the place holds changed while the member is in it: the folder's hint may come late or not at all. Not while
			// Recents shows: the list is not on screen, a read there would forget Recents (#load), and every way back to
			// Documents reads a folder or ends here.
			if (this.#section === "recents") return;
			const places = [...this.#changed];
			this.#changed.clear();
			if (places.some((place) => this.#dir === place || this.#dir.startsWith(`${place}/`)))
				void this.#run(() => this.#reloadFolder(true));
			return;
		}
		const section = this.#pendingSection;
		this.#pendingSection = null;
		void this.#run(
			async () => {
				this.#close();
				this.#search.value = "";
				this.#setSection(section);
				if (section === "documents") {
					this.#filter.value = "all";
					await this.#enter("");
				} else {
					replace(this.#recents, listSkeleton(t("Loading"), 4));
					await this.#loadRecents();
				}
			},
			() => (section === "documents" ? this.#enter("") : this.#loadRecents()),
		);
	}

	#setSection(section: "documents" | "recents"): void {
		this.#section = section;
		this.#documents.hidden = section !== "documents";
		this.#recents.hidden = section !== "recents";
		const searchLabel = section === "recents" ? t("Search recent changes") : t("Search this folder");
		this.#search.placeholder = searchLabel;
		this.#search.setAttribute("aria-label", searchLabel);
		for (const [value, control] of this.#sections) control.setAttribute("aria-pressed", String(value === section));
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#stop.abort();
		clearInterval(this.#poll);
		clearTimeout(this.#syncTimer);
		void this.#hints?.close();
		this.#downloads?.close();
		this.#large?.close(false);
		if (this.#viewer?.open) this.#viewer.close();
		this.#forget(this.#opened);
		this.#opened = null;
		this.#host.classList.remove("files-page", "folder-page", "storage-browser", "is-choosing");
	}

	// ---- lifetime -------------------------------------------------------------

	#signal(): AbortSignal {
		return this.#stop.signal;
	}

	#live(): void {
		this.#stop.signal.throwIfAborted();
		this.#source.current();
	}

	/** One action at a time; the list and preview stay still while it runs, and focus comes back to where it was. */
	async #run(action: () => Promise<void>, retry?: () => Promise<void>, background = false): Promise<void> {
		if (this.#busy || this.#disposed) return;
		this.#busy = true;
		const focus = background ? null : document.activeElement;
		if (!background) {
			this.#root.inert = true;
			// A modal window is not made inert by its ancestors, so its content rests on its own. Focus waits on the window
			// itself, where Escape is the window's: the control that had it may rest or go (a Try again is removed at once).
			if (this.#viewer?.open) {
				this.#preview.inert = true;
				if (document.activeElement !== this.#viewer) this.#viewer.focus({ preventScroll: true });
			}
		}
		this.#say("");
		try {
			this.#live();
			await action();
			this.#live();
		} catch {
			if (!this.#disposed)
				this.#say(
					t("The Company File could not be read just now."),
					button(
						t("Try again"),
						() =>
							void this.#run(
								retry ?? (() => (this.#section === "recents" ? this.#loadRecents() : this.#load(this.#dir))),
								retry,
							),
						{ small: true },
					),
				);
		} finally {
			this.#busy = false;
			if (!background) {
				this.#root.inert = false;
				this.#preview.inert = false;
				if (
					focus instanceof HTMLElement &&
					focus.isConnected &&
					(!document.activeElement ||
						document.activeElement === document.body ||
						(this.#viewer !== null && document.activeElement === this.#viewer && this.#viewer.contains(focus)))
				)
					focus.focus();
			}
			// The window was drawn while the root rested, so nothing in it could take focus then.
			if (!this.#disposed && this.#viewer?.open && !this.#viewer.contains(document.activeElement))
				this.#viewer.focus({ preventScroll: true });
			this.#navigate();
		}
	}

	#say(message: string, ...actions: HTMLElement[]): void {
		replace(this.#status, message ? h("span", null, message) : null, ...actions);
	}

	// ---- the folder -------------------------------------------------------------

	#readCache(dir: string): CachedFolderListing | undefined {
		const hit = this.#listingCache.get(dir);
		if (!hit) return undefined;
		this.#listingCache.delete(dir);
		this.#listingCache.set(dir, hit);
		return hit;
	}

	#writeCache(dir: string, page: CachedFolderListing): void {
		this.#listingCache.delete(dir);
		this.#listingCache.set(dir, { entries: [...page.entries], next: page.next, asOfSeq: page.asOfSeq });
		while (this.#listingCache.size > LISTING_CACHE_MAX) {
			const oldest = this.#listingCache.keys().next().value;
			if (oldest === undefined) break;
			this.#listingCache.delete(oldest);
		}
	}

	#invalidatePath(path: string): void {
		if (!path) {
			this.#listingCache.clear();
			return;
		}
		this.#listingCache.delete(path);
		this.#listingCache.delete(parentOf(path));
		const prefix = `${path}/`;
		for (const key of [...this.#listingCache.keys()]) {
			if (key.startsWith(prefix)) this.#listingCache.delete(key);
		}
	}

	async #applyListing(dir: string, page: CachedFolderListing, append: boolean, quiet: boolean): Promise<void> {
		// A place's mark is left out while its import runs (code-import.ts), so the count says what is shown.
		const entries = page.entries.filter((entry) => !this.#import?.hidden(entry.path));
		if (
			quiet &&
			dir === this.#dir &&
			page.next === this.#next &&
			JSON.stringify(entries) === JSON.stringify(this.#items)
		)
			return;
		const moved = dir !== this.#dir;
		this.#dir = dir;
		this.#items = append ? [...this.#items, ...entries] : entries;
		this.#next = page.next;
		// The listing is current as of asOfSeq: the feed is followed from there. Changes in between are not examined,
		// so an open file is read again when the position moves.
		const skipped = !append && this.#position !== null && page.asOfSeq > this.#position.afterSeq;
		const jumped = skipped && this.#opened !== null;
		// The feed between the old position and asOfSeq is never read, so an authority change there would go unseen:
		// Recents read before is forgotten as if one had been seen.
		if (skipped) this.#forgetRecents();
		if (!append && (this.#position === null || page.asOfSeq > this.#position.afterSeq))
			this.#position = { afterSeq: page.asOfSeq, cursor: null };
		if (moved) this.#search.value = "";
		// A pick is of the folder shown: another folder, or a file no longer in it, leaves the folder as the pick.
		if (moved || !this.#items.some((item) => item.path === this.#picked)) this.#picked = null;
		this.#drawCrumbs();
		this.#title.textContent = dir ? baseName(dir) : t("Documents");
		this.#code?.enter(dir);
		this.#import?.enter(dir);
		this.#drawList(!append);
		this.#tellPick();
		if (jumped) await this.#refreshOpened();
	}

	/** `quiet`: the open folder read again for an import (code-import.ts); when it holds what is shown, nothing is drawn
	 * again, so no row fades in twice and focus stays where it is. */
	async #load(dir: string, append = false, quiet = false): Promise<void> {
		const page = await this.#client!.list(dir || null, append ? this.#next : null, PAGE, this.#signal());
		this.#live();
		if (!append) this.#writeCache(dir, page);
		await this.#applyListing(dir, page, append, quiet);
	}

	/** Choose mode: a file's row picks it, or unpicks it when it is the pick; the rows are marked where they stand. */
	#pick(path: string): void {
		this.#picked = this.#picked === path ? null : path;
		for (const main of this.#list.querySelectorAll<HTMLElement>("button.files-row-main[aria-pressed]")) {
			const picked = main.dataset.path === this.#picked;
			main.setAttribute("aria-pressed", String(picked));
			main.closest(".files-row")?.classList.toggle("is-open", picked);
		}
		this.#tellPick();
	}

	#tellPick(): void {
		this.#options.choose?.(
			this.#picked !== null
				? { path: this.#picked, kind: "file" }
				: this.#dir
					? { path: this.#dir, kind: "folder" }
					: null,
		);
	}

	async #enter(dir: string): Promise<void> {
		this.#close();
		const cached = this.#readCache(dir);
		if (cached) {
			// WHY: Paint cached folder entries at 0ms on navigation, then revalidate quietly so updates still land.
			await this.#applyListing(dir, cached, false, false);
			this.#setSection("documents");
			this.#list.querySelector<HTMLElement>("button.files-row-main")?.focus();
			await this.#load(dir, false, true);
			return;
		}
		await this.#load(dir);
		this.#setSection("documents");
		this.#list.querySelector<HTMLElement>("button.files-row-main")?.focus();
	}

	#sorted(): CloudMemberFolderEntry[] {
		const collator = collatorFor(this.#locale);
		const query = this.#search.value.trim().toLocaleLowerCase(this.#locale);
		const filtered = this.#items.filter(
			(item) =>
				(!query || baseName(item.path).toLocaleLowerCase(this.#locale).includes(query)) &&
				(this.#filter.value === "all" || fileCategory(item) === this.#filter.value),
		);
		const modifiedAt =
			this.#sort.value === "modified"
				? new Map(filtered.map((item) => [item, Date.parse(item.updatedAt)]))
				: undefined;
		return filtered.sort((a, b) => {
			const folders = Number(a.kind !== "folder") - Number(b.kind !== "folder");
			if (folders) return folders;
			let order = 0;
			if (modifiedAt) order = (modifiedAt.get(b) ?? 0) - (modifiedAt.get(a) ?? 0);
			else if (this.#sort.value === "size") order = (b.file?.bytes ?? 0) - (a.file?.bytes ?? 0);
			else if (this.#sort.value === "kind") order = collator.compare(fileKind(a), fileKind(b));
			return order || collator.compare(baseName(a.path), baseName(b.path));
		});
	}

	#drawCrumbs(): void {
		const parts = this.#dir ? this.#dir.split("/") : [];
		this.#crumbs.hidden = parts.length === 0;
		const steps: HTMLElement[] = [
			parts.length
				? h(
						"button",
						{ type: "button", class: "files-crumb", onclick: () => void this.#run(() => this.#enter("")) },
						t("Documents"),
					)
				: h("span", { class: "files-crumb is-current", "aria-current": "page" }, t("Documents")),
		];
		parts.forEach((part, index) => {
			const path = parts.slice(0, index + 1).join("/");
			steps.push(
				h("span", { class: "files-crumb-sep", "aria-hidden": "true" }, icon("chevron")),
				index === parts.length - 1
					? h("span", { class: "files-crumb is-current", "aria-current": "page" }, part)
					: h(
							"button",
							{ type: "button", class: "files-crumb", onclick: () => void this.#run(() => this.#enter(path)) },
							part,
						),
			);
		});
		replace(this.#crumbs, h("div", { class: "files-crumb-trail" }, ...steps));
	}

	#drawList(fresh: boolean): void {
		const items = this.#sorted();
		this.#list.classList.toggle("is-grid", this.#view === "grid");
		this.#list.classList.toggle("is-list", this.#view === "list");
		this.#columns.hidden = this.#view !== "list";
		for (const control of this.#views.querySelectorAll<HTMLButtonElement>("button"))
			control.setAttribute("aria-pressed", String(control.dataset.view === this.#view));
		this.#list.classList.toggle("is-fresh", fresh);
		const timeZone = timeZoneOption().timeZone;
		const today = presentationDay(new Date(), timeZone);
		const yesterday = previousDay(today);
		const rows = items.map((item, index) => {
			const row = this.#entryRow(item, timeZone, today, yesterday);
			row.style.setProperty("--row", String(Math.min(index, 14)));
			return row;
		});
		if (rows.length === 0)
			rows.push(
				h(
					"li",
					{ class: "files-empty" },
					this.#search.value.trim()
						? t("Nothing in this folder matches “{query}”.", { query: this.#search.value.trim() })
						: this.#filter.value !== "all"
							? t("No files of this type in this folder.")
							: t("This folder is empty."),
				),
			);
		replace(this.#list, ...rows);
		this.#more.hidden = this.#next === null;
		this.#count.textContent =
			this.#next !== null
				? t("{shown} of {count} loaded items", { shown: items.length, count: this.#items.length })
				: items.length !== this.#items.length
					? t("{shown} of {count} items", { shown: items.length, count: this.#items.length })
					: items.length === 1
						? t("1 item")
						: t("{count} items", { count: items.length });
	}

	/** A folder's row opens it in the list; a file's or a link's opens it in the preview. A link names its target and
	 * is never followed: its row shows where it points. */
	#entryRow(
		item: CloudMemberFolderEntry,
		timeZone: string | undefined,
		today: string,
		yesterday: string,
	): HTMLElement {
		const folder = item.kind === "folder";
		const category = fileCategory(item);
		const kind = folder
			? "folder"
			: category === "link"
				? "link"
				: category === "image"
					? "image"
					: category === "spreadsheet"
						? "table"
						: "file";
		const label = fileKind(item);
		// Choose mode: a folder opens as everywhere; a file picks; a link is shown and not picked.
		const choosing = this.#options.choose !== undefined;
		const picked = choosing && this.#picked === item.path;
		return h(
			"li",
			{
				class: `files-row${item.target !== null ? " is-link" : ""}${(choosing ? picked : this.#opened?.path === item.path) ? " is-open" : ""}`,
			},
			h(
				"button",
				{
					type: "button",
					class: "files-row-main",
					"data-path": item.path,
					...(choosing && !folder ? { "aria-pressed": String(picked) } : {}),
					disabled: choosing && item.target !== null,
					onclick: () =>
						folder || !choosing
							? void this.#run(() => (folder ? this.#enter(item.path) : this.#open(item)))
							: this.#pick(item.path),
				},
				h(
					"span",
					{ class: `files-kind is-${category}`, "aria-hidden": "true" },
					this.#view === "grid" ? tileGlyph(item, category) : icon(kind),
				),
				h(
					"span",
					{ class: "storage-name-cell" },
					h("span", { class: "files-name", title: baseName(item.path) }, baseName(item.path)),
					item.target !== null
						? h(
								"span",
								{ class: "files-target", title: t("Link to {target}", { target: item.target }) },
								`→ ${item.target}`,
							)
						: null,
					item.file ? h("span", { class: "storage-grid-meta" }, fmtBytes(item.file.bytes)) : null,
				),
				h(
					"time",
					{
						class: "storage-modified",
						datetime: item.updatedAt,
						title: this.#format(item.updatedAt, timeZone),
					},
					this.#modified(item.updatedAt, timeZone, today, yesterday),
				),
				h("span", { class: "files-size" }, item.file ? fmtBytes(item.file.bytes) : "—"),
				h("span", { class: "storage-kind-label" }, label),
			),
		);
	}

	// ---- following changes ------------------------------------------------------

	#scheduleSync(): void {
		if (this.#disposed || this.#syncTimer) return;
		this.#syncTimer = setTimeout(() => {
			this.#syncTimer = undefined;
			if (this.#busy) {
				this.#scheduleSync();
				return;
			}
			void this.#run(() => this.#sync(), undefined, true);
		}, SYNC_DELAY_MS);
	}

	/** Asks the feed what changed since the page was read, and redraws what it touched. */
	async #sync(): Promise<void> {
		let position = this.#position;
		// No position: the last reset's reload failed. Reading the folder again sets one.
		if (!position) {
			await this.#reload();
			return;
		}
		let touchedFolder = false,
			touchedFile = false,
			touchedUsage = false,
			authority = false,
			reset = false;
		for (let pages = 0; ; pages++) {
			// At most five pages a sync: past that, reading the folder again is cheaper than following.
			if (pages === 5) {
				reset = true;
				break;
			}
			const page = await this.#client!.changes(position, CLOUD_MEMBER_FOLDER_PAGE, this.#signal());
			this.#live();
			if (page.resync || !page.next) {
				reset = true;
				break;
			}
			for (const event of page.events) {
				// An authority change may change what this member may read anywhere.
				if (event.kind === "authority") {
					this.#listingCache.clear();
					touchedFolder = true;
					touchedFile = this.#opened !== null;
					// What this member may read may have changed: Recents read before goes at once, before any read
					// below can fail and leave it on screen.
					if (!authority) this.#forgetRecents();
					authority = true;
					continue;
				}
				if (event.changes.length > 0) touchedUsage = true;
				for (const change of event.changes) {
					this.#listingCache.delete(parentOf(change.path));
					this.#listingCache.delete(change.path);
					if (parentOf(change.path) === this.#dir || change.path === this.#dir) touchedFolder = true;
					if (change.path === this.#opened?.path) touchedFile = true;
				}
			}
			position = page.next;
			this.#position = position;
			if (!page.more) break;
		}
		if (reset) {
			this.#listingCache.clear();
			this.#position = null;
			await this.#reload();
			this.#refreshUsage();
			return;
		}
		if (touchedFolder) await this.#reloadFolder();
		if (touchedFile) await this.#refreshOpened();
		if (touchedUsage) this.#refreshUsage();
		if (this.#section === "recents") await this.#loadRecents("refresh");
	}

	/** Reads the open folder and the open file again, from a fresh position. Recents starts again from its newest
	 * page too: after a feed reset nothing read before is known to still be readable, so it goes first. */
	async #reload(): Promise<void> {
		this.#forgetRecents();
		await this.#reloadFolder();
		await this.#refreshOpened();
		if (this.#section === "recents") await this.#loadRecents("fresh");
	}

	/** Drops Recents' change sets and, when Recents is shown, its rows too, until it is read again. With nothing kept,
	 * the next refresh (this sync's, or a later poll's after a failed read) reads only the newest page. */
	#forgetRecents(): void {
		this.#recentSets = [];
		this.#recentNext = null;
		if (this.#section === "recents") replace(this.#recents, listSkeleton(t("Loading"), 4));
	}

	/** The open folder again, or its nearest folder that is still there when it was deleted or moved. */
	async #reloadFolder(quiet = false): Promise<void> {
		let dir = this.#dir;
		while (dir) {
			const read = await this.#client!.read(dir, this.#signal());
			this.#live();
			if (read.entry?.kind === "folder") break;
			dir = parentOf(dir);
		}
		if (dir !== this.#dir) this.#close();
		await this.#load(dir, false, quiet);
	}

	/** The open file or link at its latest version, when it changed; an earlier version on screen stays. */
	async #refreshOpened(): Promise<void> {
		const opened = this.#opened;
		if (!opened || opened.version) return;
		const read = await this.#client!.read(opened.path, this.#signal());
		this.#live();
		const entry = read.entry;
		if (!entry || (!entry.file && entry.target === null)) {
			this.#close();
			this.#say(t("{name} is no longer in this folder.", { name: baseName(opened.path) }));
			return;
		}
		if (
			entry.target !== opened.target ||
			entry.file?.fileSha256 !== opened.file?.fileSha256 ||
			entry.file?.bytes !== opened.file?.bytes
		)
			await this.#open(entry, true);
	}

	// ---- the preview ------------------------------------------------------------

	async #open(entry: CloudMemberFolderEntry, refresh = false): Promise<void> {
		if (!entry.file && entry.target === null) return;
		if (!refresh && this.#opened?.path === entry.path && !this.#opened.version) return;
		const waiting = this.#viewer !== null && !refresh;
		if (waiting) this.#drawLoading(entry.path);
		try {
			await this.#show({ path: entry.path, file: entry.file, target: entry.target }, refresh);
		} catch (error) {
			if (waiting && this.#loading) {
				this.#loading = false;
				if (this.#opened) this.#drawFile();
				else this.#close();
			}
			throw error;
		}
	}

	/** The window, open while a file is read: its name, and lines that breathe where its content comes. */
	#drawLoading(path: string): void {
		this.#panel(baseName(path), [h("div", { class: "files-preview-body" }, linesSkeleton(t("Loading")))], [], path);
		this.#loading = true;
	}

	/** Reads what has a preview, and draws the preview. A link's is its target: nothing is read. */
	async #show(opened: Opened, cached = false): Promise<void> {
		const type = IMAGE_TYPES[extension(opened.path)];
		if (
			opened.file &&
			(type
				? opened.file.bytes <= MAX_PREVIEW_IMAGE_BYTES
				: opened.file.bytes <= MAX_PREVIEW_TEXT_BYTES && !BINARY.has(extension(opened.path)))
		) {
			// WHY: Only reuse the content-addressed file cache when the caller just read the entry live as this member.
			const bytes = await this.#client!.readFile(
				opened.file,
				this.#signal(),
				undefined,
				cached ? { cached: true } : undefined,
			);
			this.#live();
			if (type) opened.image = URL.createObjectURL(new Blob([bytes.slice()], { type }));
			else opened.text = decodeText(bytes);
		}
		if (this.#opened?.path !== opened.path) this.#pageView = "page";
		this.#forget(this.#opened);
		const { file } = opened;
		if (file && extension(opened.path) === "pdf")
			opened.pdf = new PdfView({
				title: baseName(opened.path),
				bytes: file.bytes,
				read: (signal) => this.#readWhole(file, signal),
			});
		this.#opened = opened;
		this.#drawFile();
	}

	async #readWhole(file: CloudMemberFolderFile, signal: AbortSignal): Promise<Blob> {
		const pieces: Uint8Array[] = [];
		await this.#client!.readFilePieces(file, AbortSignal.any([signal, this.#signal()]), (piece) => {
			pieces.push(piece);
		});
		return new Blob(pieces as BlobPart[]);
	}

	#close(): void {
		if (this.#leaving) return;
		this.#loading = false;
		const path = this.#viewer?.open ? this.#opened?.path : undefined;
		// The window goes back into its file before it closes; what it shows stays until then.
		const motion = this.#viewer?.open ? this.#zoom(path, "out") : [];
		if (this.#viewer?.open) this.#root.before(this.#status, this.#retries);
		this.#forget(this.#opened);
		this.#opened = null;
		for (const row of this.#list.querySelectorAll(".files-row.is-open")) row.classList.remove("is-open");
		const done = () => {
			this.#leaving = null;
			this.#preview.inert = false;
			if (this.#viewer?.open) this.#viewer.close();
			for (const each of this.#motion.splice(0)) each.cancel();
			this.#preview.hidden = true;
			this.#preview.replaceChildren();
			this.#disposeDisconnectedFrames();
			// Focus goes back to the file's row, once the list shows again: the window kept it out of reach.
			if (path !== undefined)
				[...this.#list.querySelectorAll<HTMLElement>(".files-row-main")]
					.find((row) => row.dataset.path === path)
					?.focus({ preventScroll: true });
		};
		if (!motion.length) {
			done();
			return;
		}
		const leaving = { motion };
		this.#leaving = leaving;
		this.#preview.inert = true;
		this.#viewer?.focus({ preventScroll: true });
		void Promise.all(motion.map((each) => each.finished)).then(
			() => this.#leaving === leaving && done(),
			// Cancelled: a file opened again while the window went (#panel takes it back).
			() => {},
		);
	}

	/** The file's icon in the list, when it shows there: where the window comes from and goes back to. */
	#tile(path: string | undefined): Element | null {
		if (path === undefined || this.#section !== "documents") return null;
		const row = [...this.#list.querySelectorAll<HTMLElement>(".files-row-main")].find(
			(each) => each.dataset.path === path,
		);
		return row?.querySelector(".files-kind") ?? null;
	}

	/** The window grows out of its file's icon, the way a picture opens, and shrinks back into it; with no icon in
	 * sight it rises in place. Nothing moves under reduced motion or without an animation engine. */
	#zoom(path: string | undefined, way: "in" | "out"): Animation[] {
		const viewer = this.#viewer;
		// The last motion goes first, whatever comes next: its held end must not stay on the window or be measured.
		for (const each of this.#motion.splice(0)) each.cancel();
		if (!viewer || reducedMotion() || typeof viewer.animate !== "function") return [];
		const box = viewer.getBoundingClientRect();
		const from = this.#tile(path)?.getBoundingClientRect();
		let start = "translateY(10px) scale(0.96)";
		if (from && from.width > 0 && box.width > 0) {
			const x = from.left + from.width / 2 - (box.left + box.width / 2);
			const y = from.top + from.height / 2 - (box.top + box.height / 2);
			start = `translate(${Math.round(x)}px, ${Math.round(y)}px) scale(${Math.max(0.2, from.width / box.width).toFixed(3)})`;
		}
		const timing: KeyframeAnimationOptions =
			way === "in"
				? { duration: 300, easing: "cubic-bezier(0.2, 0.9, 0.25, 1)" }
				: // Held at its end until the window closes (#close drops it then).
					{ duration: 200, easing: "cubic-bezier(0.4, 0, 0.8, 0.6)", fill: "forwards", direction: "reverse" };
		this.#motion = [
			viewer.animate(
				[
					{ transform: start, opacity: 0 },
					{ opacity: 1, offset: 0.35 },
					{ transform: "none", opacity: 1 },
				],
				timing,
			),
			viewer.animate([{ opacity: 0 }, { opacity: 1 }], { ...timing, pseudoElement: "::backdrop" }),
		];
		return this.#motion;
	}

	#forget(opened: Opened | null): void {
		if (opened?.image) URL.revokeObjectURL(opened.image);
		opened?.pdf?.dispose();
	}

	#iconButton(name: string, label: string, action: () => void): HTMLButtonElement {
		return h(
			"button",
			{ type: "button", class: "files-icon-button", title: label, "aria-label": label, onclick: action },
			icon(name),
		);
	}

	/** `tools`: icon buttons before Close. `from`: the file whose icon the window grows out of when it opens. */
	#panel(
		title: string,
		children: (HTMLElement | null)[],
		tools: HTMLElement[] = [],
		from: string | undefined = this.#opened?.path,
	): void {
		replace(
			this.#preview,
			h(
				"header",
				{ class: "files-preview-head" },
				h("h2", { title }, title),
				...tools,
				this.#iconButton("close", t("Close {name}", { name: title }), () => {
					if (!this.#busy) this.#close();
				}),
			),
			...children,
		);
		this.#disposeDisconnectedFrames();
		this.#preview.setAttribute("aria-label", title);
		this.#preview.hidden = false;
		// What a read brings in fades into the window that waited for it.
		if (this.#loading) {
			this.#loading = false;
			this.#preview.querySelector(".files-preview-body")?.classList.add("is-arriving");
		}
		if (this.#viewer) {
			this.#viewer.setAttribute("aria-label", title);
			// Opened again while it went back into its file: it stays, as it is now.
			if (this.#leaving) {
				for (const each of this.#leaving.motion) each.cancel();
				this.#leaving = null;
				this.#viewer.append(this.#status, this.#retries);
				this.#preview.inert = this.#busy;
			}
			if (!this.#viewer.open && this.#viewer.isConnected) {
				// What an action says, and a lost restore's Try again, show in the window: the page under it is out of reach.
				this.#viewer.append(this.#status, this.#retries);
				this.#viewer.showModal();
				this.#zoom(from, "in");
				// Opened while an action runs: it rests until the action is done, and focus waits on the window itself
				// (the content's Close it took on opening is out of reach now), so Escape stays the window's.
				this.#preview.inert = this.#busy;
				if (this.#busy) this.#viewer.focus({ preventScroll: true });
			}
		}
	}

	#drawFile(): void {
		const opened = this.#opened;
		if (!opened) {
			this.#close();
			return;
		}
		const name = baseName(opened.path);
		for (const row of this.#list.querySelectorAll<HTMLElement>(".files-row"))
			row.classList.toggle(
				"is-open",
				row.querySelector<HTMLElement>(".files-row-main")?.dataset.path === opened.path,
			);
		const file = opened.file;
		const page = opened.text !== undefined && PAGES.has(extension(opened.path)) ? opened.text : undefined;
		// What the frame is handed, or null when the page can't be shown live (ui/page-frame.ts).
		const live = page !== undefined ? framePage(page) : null;
		const activePage = this.#activePage;
		if (
			page !== undefined &&
			live !== null &&
			opened.version === undefined &&
			activePage &&
			activePage.path === opened.path &&
			activePage.stage.isConnected &&
			this.#preview.contains(activePage.stage)
		) {
			activePage.source.textContent = page;
			activePage.live = live;
			if (activePage.frame && activePage.frame.frame.parentElement === activePage.stage) {
				void this.#patchActivePage(activePage, name, live);
			}
			return;
		}
		let body: HTMLElement;
		if (opened.image) body = h("img", { class: "files-image", src: opened.image, alt: name });
		else if (page !== undefined) body = this.#page(page, live, name, opened.path, opened.version === undefined);
		else if (opened.text !== undefined)
			body = MARKDOWN.has(extension(opened.path))
				? h("div", { class: "files-doc" }, markdown(opened.text))
				: h("pre", { class: "files-text" }, opened.text);
		else if (opened.pdf) body = opened.pdf.el;
		else if (!file)
			body = h(
				"div",
				{ class: "files-blank" },
				icon("link"),
				h("span", { class: "files-link-target" }, t("Link to {target}", { target: opened.target ?? "" })),
			);
		else
			body = h(
				"div",
				{ class: "files-blank" },
				icon("file"),
				h("span", null, t("There's no preview for this file.")),
				h("small", null, fmtBytes(file.bytes)),
			);
		const actions: HTMLElement[] = [
			button([icon("clock"), t("History")], () => void this.#run(() => this.#showHistory(opened.path))),
		];
		if (file)
			actions.unshift(
				file.bytes <= MAX_DOWNLOAD_BYTES
					? button([icon("download"), t("Download")], () => {
							const latest = this.#opened?.file ?? file;
							void this.#run(() => this.#download(opened.path, latest));
						})
					: h(
							"span",
							{ class: "files-note" },
							t("{size}: too large to download here.", { size: fmtBytes(file.bytes) }),
						),
			);
		if (opened.version) {
			const path = opened.path;
			actions.unshift(
				button(t("Show the latest"), () => void this.#run(() => this.#reopen(path)), { primary: !opened.inEmail }),
			);
		}
		this.#panel(
			name,
			[
				opened.version
					? h(
							"p",
							{ class: "files-note" },
							opened.inEmail
								? t("The version in the email, from {when}.", { when: this.#format(opened.version.at) })
								: t("An earlier version, from {when}.", { when: this.#format(opened.version.at) }),
						)
					: null,
				h("div", { class: "files-preview-body" }, body),
				h("div", { class: "files-preview-actions" }, ...actions),
			],
			live !== null
				? [
						this.#iconButton("expand", t("Show {name} large", { name }), () =>
							this.#showLarge(
								this.#activePage?.path === opened.path ? this.#activePage.live : live,
								name,
								opened.path,
								opened.version === undefined,
							),
						),
					]
				: [],
		);
	}

	/** A page, live in its frame or as its source. The frame is made the first time the page shows and kept while the
	 * source shows, so the page keeps its state. A page that can't be shown live shows its source, and says so. */
	#page(html: string, live: string | null, name: string, path: string, trackActive = false): HTMLElement {
		const stage = h("div", { class: "files-page-stage" });
		const source = h("pre", { class: "files-text files-page-source" }, html);
		if (live === null)
			return h(
				"div",
				{ class: "files-page-view" },
				h("p", { class: "files-note" }, t("This page can't be shown live, so its source is shown.")),
				source,
			);
		const views = h("div", {
			class: "storage-view-toggle files-page-toggle",
			role: "group",
			"aria-label": t("Show the page or its source"),
		});
		const slot = trackActive
			? {
					path,
					source,
					stage,
					frame: undefined as AppFrame | undefined,
					scriptSignature: htmlScriptSignature(live),
					base: "",
					handedTokens: new Set<string>(),
					html: live,
					live,
					seq: 0,
				}
			: undefined;
		if (slot) this.#activePage = slot;
		let frame: HTMLIFrameElement | undefined;
		const show = (view: "page" | "source") => {
			this.#pageView = view;
			const current = slot ? slot.frame?.frame : frame;
			if (view === "page" && !current) {
				const made = this.#frame(
					path,
					slot?.live ?? live,
					t("Page: {name}", { name }),
					"files-page-frame",
					trackActive,
					slot,
				);
				frame = made;
				stage.prepend(made);
			}
			const shown = slot ? slot.frame?.frame : frame;
			if (shown) shown.hidden = view !== "page";
			source.hidden = view !== "source";
			for (const control of views.querySelectorAll<HTMLButtonElement>("button"))
				control.setAttribute("aria-pressed", String(control.dataset.view === view));
		};
		for (const [view, label] of [
			["page", t("Page")],
			["source", t("Source")],
		] as const)
			views.append(
				h(
					"button",
					{ type: "button", class: "storage-view-button is-text", "data-view": view, onclick: () => show(view) },
					label,
				),
			);
		stage.append(source);
		show(this.#pageView);
		return h("div", { class: "files-page-view" }, views, stage);
	}

	/** The page across the window, run afresh, in the dialog the attachment preview uses. `live`: what framePage handed
	 * over. */
	#showLarge(live: string, name: string, path: string, latest: boolean): void {
		this.#large?.close(false);
		const dialog = new SurfaceDialog(name, "file-preview-dialog page-preview-dialog", () => {
			if (this.#large === dialog) this.#large = undefined;
			this.#disposeDisconnectedFrames();
		});
		this.#large = dialog;
		dialog.content.append(
			h("h2", null, name),
			this.#frame(path, live, t("Page: {name}", { name }), "page-preview-frame", latest),
		);
		dialog.open();
	}

	#disposeDisconnectedFrames(keepSlot?: ActivePageSlot): void {
		for (const done of this.#frames)
			if (!done.frame.isConnected) {
				done.dispose();
				this.#frames.delete(done);
			}
		if (this.#activePage && this.#activePage !== keepSlot && !this.#activePage.stage.isConnected) {
			this.#activePage = undefined;
		}
	}

	async #patchActivePage(slot: ActivePageSlot, name: string, live: string): Promise<void> {
		const seq = ++slot.seq;
		const signal = this.#signal();
		const root = slot.path.includes("/") ? slot.path.slice(0, slot.path.lastIndexOf("/")) : "";
		const folder = this.#client;
		if (!folder) return;
		const startedAt = performance.now();
		const assembled = await assembleApp(folder, { path: root, entry: baseName(slot.path) }, signal).catch(() => null);
		if (signal.aborted || this.#activePage !== slot || slot.seq !== seq) return;
		const nextPage = assembled?.ok ? assembled.framed : { html: live };
		const nextSig = assembled?.ok ? assembled.scriptSignature : htmlScriptSignature(live);
		const nextBase = nextPage.base ?? "";
		const liveFrame = slot.frame;
		if (
			liveFrame &&
			liveFrame.frame.parentElement === slot.stage &&
			liveFrame.canPatch &&
			nextSig !== undefined &&
			nextSig === slot.scriptSignature &&
			nextBase === slot.base
		) {
			if (nextPage.html === slot.html) return;
			const allFiles = nextPage.files ?? [];
			const deltaFiles = allFiles.filter(([token]) => !slot.handedTokens.has(token));
			const keepTokens = allFiles.map(([token]) => token);
			const patched = await liveFrame.patch({ ...nextPage, files: deltaFiles }, keepTokens);
			if (signal.aborted || this.#activePage !== slot || slot.seq !== seq) return;
			if (patched && slot.frame === liveFrame) {
				slot.html = nextPage.html;
				slot.handedTokens = new Set(keepTokens);
				this.#preview.dataset.projectionMode = "patch";
				this.#preview.dataset.projectionMs = String(Math.max(0, Math.round(performance.now() - startedAt)));
				return;
			}
		}
		if (slot.frame) {
			const oldEl = slot.frame.frame;
			const wasHidden = oldEl.hidden;
			slot.frame.dispose();
			this.#frames.delete(slot.frame);
			const nextEl = this.#frame(slot.path, live, t("Page: {name}", { name }), "files-page-frame", true, slot);
			nextEl.hidden = wasHidden;
			oldEl.replaceWith(nextEl);
			this.#preview.dataset.projectionMode = "mount";
		}
	}

	#frame(
		path: string,
		live: string,
		title: string,
		className: string,
		latest: boolean,
		slot?: ActivePageSlot,
	): HTMLIFrameElement {
		this.#disposeDisconnectedFrames(slot);
		const signal = this.#signal();
		const root = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
		const folder = this.#client!;
		const files = new PageFiles(folder, root, signal);
		const reading = latest
			? assembleApp(folder, { path: root, entry: baseName(path) }, signal)
			: Promise.resolve({ ok: false as const });
		const page = reading.then(
			(assembled) => {
				if (assembled.ok) {
					if (slot) {
						slot.scriptSignature = assembled.scriptSignature;
						slot.base = assembled.framed.base ?? "";
						slot.handedTokens = new Set((assembled.framed.files ?? []).map(([token]) => token));
						slot.html = assembled.framed.html;
					}
					return assembled.framed;
				}
				if (slot) {
					slot.scriptSignature = htmlScriptSignature(live);
					slot.base = "";
					slot.handedTokens = new Set();
					slot.html = live;
				}
				return { html: live };
			},
			() => {
				if (slot) {
					slot.scriptSignature = htmlScriptSignature(live);
					slot.base = "";
					slot.handedTokens = new Set();
					slot.html = live;
				}
				return { html: live };
			},
		);
		const frame = new AppFrame(
			page,
			title,
			className,
			(call) => files.answer(call),
			() => undefined,
			{ again: true },
		);
		if (slot) {
			slot.frame = frame;
			this.#preview.dataset.projectionMode = "mount";
		}
		this.#frames.add(frame);
		frame.frame.addEventListener("load", () => {
			frame.frame.dataset.shown = "true";
		});
		return frame.frame;
	}

	async #reopen(path: string): Promise<void> {
		const read = await this.#client!.read(path, this.#signal());
		this.#live();
		const entry = read.entry;
		if (!entry || (!entry.file && entry.target === null)) {
			this.#close();
			this.#say(t("{name} is no longer in this folder.", { name: baseName(path) }));
			return;
		}
		await this.#show({ path, file: entry.file, target: entry.target }, true);
	}

	/** Reads the file piece by piece and hands it to the browser as one file. A large one says how far it is. Then it is
	 * ready: the page cannot know when the browser has saved it. */
	async #download(path: string, file: CloudMemberFolderFile): Promise<void> {
		const name = baseName(path);
		const far = h("span", { "aria-hidden": "true" });
		const pieces: Blob[] = [];
		await this.#client!.readFilePieces(file, this.#signal(), (piece, index, count) => {
			pieces.push(new Blob([piece as BlobPart]));
			if (count <= 2) return;
			if (!far.isConnected) this.#say(t("Getting {name}…", { name }), far);
			far.textContent = t("{percent}%", { percent: Math.round(((index + 1) / count) * 100) });
		});
		this.#live();
		this.#downloads!.offerPieces(path, pieces, file.bytes);
		this.#say(t("{name} is ready: your browser saves it in your downloads.", { name }));
	}

	// ---- history ----------------------------------------------------------------

	/** A moment in full, in the time zone chosen now: Settings can change the zone while this browser stays open. */
	#format(iso: string, timeZone: string | undefined = timeZoneOption().timeZone): string {
		const date = new Date(iso);
		if (Number.isNaN(date.getTime())) return "Invalid Date";
		return dateTimeFormatFor(this.#locale, timeZone).format(date);
	}

	/** A file's modified time, the way a file manager says it: today and yesterday by name, then the date. */
	#modified(
		iso: string,
		timeZone: string | undefined = timeZoneOption().timeZone,
		today: string = presentationDay(new Date(), timeZone),
		yesterday: string = previousDay(today),
	): string {
		const date = new Date(iso);
		if (Number.isNaN(date.getTime())) return "";
		const day = presentationDay(date, timeZone);
		if (day === today) return t("Today {time}", { time: timeFormatFor(this.#locale, timeZone).format(date) });
		if (day === yesterday) return t("Yesterday {time}", { time: timeFormatFor(this.#locale, timeZone).format(date) });
		return fmtTime(iso);
	}

	#who(by: CloudMemberFolderBy): string {
		const people = this.#people();
		if (by.kind === "platform") return "Qorpera";
		if (by.kind === "agent")
			return people.staff.find((agent) => agent.id === by.staffAgentId)?.displayName ?? t("An agent");
		if (by.userId === people.me) return t("You");
		return people.members.find((member) => member.userId === by.userId)?.displayName ?? t("A member");
	}

	#what(version: CloudMemberFolderVersion): string {
		switch (version.op) {
			case "write":
				return version.target !== null ? t("Link to {target}", { target: version.target }) : t("Changed");
			case "mkdir":
				return t("Created");
			case "delete":
				return t("Deleted");
			case "copy":
				return t("Copied here");
			case "move_in":
				return version.from ? t("Moved here from {path}", { path: version.from }) : t("Moved here");
			case "move_out":
				return version.to ? t("Moved to {path}", { path: version.to }) : t("Moved away");
		}
	}

	/** A path's versions, newest first, each with who and when; an older one opens in place of the latest, and any but
	 * the one there now is restored. A file's and a link's versions on one path list together. */
	async #showHistory(
		path: string,
		before: string | null = null,
		shown: CloudMemberFolderVersion[] = [],
	): Promise<void> {
		const page = await this.#client!.pathHistory(path, before, HISTORY_PAGE, this.#signal());
		this.#live();
		const versions = [...shown, ...page.items];
		// The newest version is what the path holds now, unless it was deleted or moved away.
		const latest = versions[0];
		const current = latest && ["write", "copy", "move_in"].includes(latest.op) ? latest.version : null;
		const rows = versions.map((version) => {
			const held = version.file !== null || version.target !== null;
			return h(
				"li",
				{ class: "folder-history-row" },
				h(
					"div",
					{ class: "folder-history-what" },
					h("span", null, this.#what(version)),
					h("small", null, `${this.#who(version.by)} · ${this.#format(version.at)}`),
				),
				held ? this.#viewButton(path, version) : null,
				held && version.version !== current ? this.#restoreButton(path, version) : null,
			);
		});
		const title = t("History of {name}", { name: baseName(path) });
		this.#panel(title, [
			rows.length
				? h("ul", { class: "folder-history" }, ...rows)
				: h("p", { class: "files-note" }, t("No history to show.")),
			page.next
				? button(t("Show older"), () => void this.#run(() => this.#showHistory(path, page.next, versions)), {
						small: true,
					})
				: null,
		]);
	}

	/** Opens an earlier version in place of the latest; its name says which. */
	#viewButton(path: string, version: CloudMemberFolderVersion): HTMLButtonElement {
		const control = button(
			t("View"),
			() => void this.#run(() => this.#show({ path, file: version.file, target: version.target, version })),
			{ small: true },
		);
		control.setAttribute("aria-label", t("View the version from {when}", { when: this.#format(version.at) }));
		return control;
	}

	#restoreButton(path: string, version: CloudMemberFolderVersion): HTMLButtonElement {
		const control = button(t("Restore"), () => void this.#run(() => this.#restore(path, version)), { small: true });
		control.setAttribute("aria-label", t("Restore the version from {when}", { when: this.#format(version.at) }));
		return control;
	}

	/** Saves an earlier version as the path's latest, through the member commit route (RUNTIME-FOLDER-LINKS.md, LK6): a
	 * file's as a write of its reference, a link's as a link to its target. It replaces what the path holds now at the
	 * version just read, a file or a link; a folder there now is left alone. */
	async #restore(path: string, version: CloudMemberFolderVersion): Promise<void> {
		// This version's restore whose answer was lost is sent again as it was, not as a new change set.
		const lost = this.#lost.get(path);
		if (lost?.version === version.version) {
			await this.#commitRestore(path, lost.key, lost.unit, lost.version);
			return;
		}
		const read = await this.#client!.read(path, this.#signal());
		this.#live();
		const now = read.entry;
		if (now?.kind === "folder") {
			this.#say(t("{name} is a folder now, so this version can't be restored.", { name: baseName(path) }));
			return;
		}
		const expected = now ? { expectedVersion: now.version } : {};
		const unit: CloudMemberFolderUnit = version.file
			? { op: "write", path, file: version.file, ...expected }
			: { op: "symlink", path, target: version.target ?? "", ...expected };
		await this.#commitRestore(path, `web:folder-restore:${crypto.randomUUID()}`, unit, version.version);
	}

	/** Sends a restore; when its answer is lost, trying again sends the same change set, which the core answers once. */
	async #commitRestore(path: string, key: string, unit: CloudMemberFolderUnit, version: string): Promise<void> {
		const name = baseName(path);
		let answer: CloudMemberFolderCommit;
		try {
			answer = await this.#client!.commit(key, [unit], this.#signal());
		} catch {
			this.#live();
			this.#lost.set(path, { key, unit, version });
			this.#drawRetries();
			return;
		}
		this.#live();
		this.#lost.delete(path);
		this.#drawRetries();
		const result = answer.units[0];
		if (result?.outcome === "saved") {
			this.#listingCache.delete(parentOf(path));
			this.#refreshUsage();
			this.#say(t("Restored {name}.", { name }));
			await this.#reopen(path);
		} else if (result?.outcome === "conflict") {
			this.#say(t("{name} changed in the meantime, so it was not restored.", { name }));
			await this.#showHistory(path);
		} else if (result?.outcome === "denied") this.#say(t("You may not change {name}.", { name }));
		else
			this.#say(
				withProblems(
					t("{name} could not be restored.", { name }),
					(result?.problems ?? []).map((problem) => problem.message),
				),
			);
	}

	#drawRetries(): void {
		replace(
			this.#retries,
			...[...this.#lost].flatMap(([path, { key, unit, version }]) => [
				h("span", null, t("{name} could not be restored just now.", { name: baseName(path) })),
				button(t("Try again"), () => void this.#run(() => this.#commitRestore(path, key, unit, version)), {
					small: true,
				}),
			]),
		);
	}

	/** Recents' newest page ("fresh"), the page below what is shown ("older"), or the newest pages again on a sync
	 * ("refresh"). A refresh keeps the older pages already shown, so "Show older" is not undone by a poll: it reads
	 * newest pages until they reach the newest change shown, so nothing between the two is skipped. When that is more
	 * than a few pages away, it shows only what it read, and "Show older" goes on from there. */
	async #loadRecents(mode: "fresh" | "older" | "refresh" = "fresh"): Promise<void> {
		if (mode === "older") {
			const page = await this.#client!.history(this.#recentNext, 20, this.#signal());
			this.#live();
			this.#recentSets = [...this.#recentSets, ...page.items];
			this.#recentNext = page.next;
			this.#drawRecents();
			return;
		}
		const shownNewest = mode === "refresh" ? this.#recentSets[0]?.seq : undefined;
		const read: CloudMemberFolderChangeSet[] = [];
		let next: number | null = null;
		let met = false;
		for (let pages = 0; pages < RECENTS_CATCH_UP_PAGES; pages++) {
			const page = await this.#client!.history(next, 20, this.#signal());
			this.#live();
			read.push(...page.items);
			next = page.next;
			const oldest = page.items.at(-1)?.seq;
			met = shownNewest !== undefined && oldest !== undefined && oldest <= shownNewest;
			if (shownNewest === undefined || next === null || met) break;
		}
		const oldestRead = read.at(-1)?.seq;
		const kept =
			met && next !== null && oldestRead !== undefined ? this.#recentSets.filter((set) => set.seq < oldestRead) : [];
		this.#recentSets = [...read, ...kept];
		if (kept.length === 0) this.#recentNext = next;
		this.#drawRecents();
	}

	#drawRecents(): void {
		const query = this.#search.value.trim().toLocaleLowerCase(this.#locale);
		const sets = this.#recentSets
			.map((set) => ({
				...set,
				paths: set.paths.filter((item) => !query || item.path.toLocaleLowerCase(this.#locale).includes(query)),
			}))
			.filter((set) => set.paths.length > 0);
		replace(
			this.#recents,
			h("div", { class: "storage-toolbar" }, h("h2", { class: "storage-title" }, t("Recents"))),
			sets.length
				? h("ul", { class: "folder-history storage-recent-list" }, ...this.#recentRows(sets))
				: h(
						"p",
						{ class: "files-empty" },
						query ? t("No recent changes match your search.") : t("Nothing has changed yet."),
					),
			this.#recentNext !== null
				? h(
						"div",
						{ class: "files-list-more" },
						button(t("Show older"), () => void this.#run(() => this.#loadRecents("older")), { small: true }),
					)
				: null,
		);
	}

	/** Recents' change sets under a heading for each day: today, yesterday, then the date. */
	#recentRows(sets: readonly CloudMemberFolderChangeSet[]): HTMLElement[] {
		const zone = timeZoneOption();
		const today = presentationDay(new Date(), zone.timeZone);
		const yesterday = previousDay(today);
		const rows: HTMLElement[] = [];
		let shownDay = "";
		for (const set of sets) {
			const at = new Date(set.at);
			const day = presentationDay(at, zone.timeZone);
			if (day !== shownDay) {
				shownDay = day;
				rows.push(
					h(
						"li",
						{ class: "storage-recent-day", role: "presentation" },
						day === today
							? t("Today")
							: day === yesterday
								? t("Yesterday")
								: fullDateFormatFor(this.#locale, zone.timeZone).format(at),
					),
				);
			}
			const first = set.paths[0]!;
			const category = fileCategory({ kind: first.kind, path: first.path });
			rows.push(
				h(
					"li",
					{ class: "folder-history-row is-set storage-recent-row" },
					h(
						"span",
						{ class: `files-kind is-${category}`, "aria-hidden": "true" },
						icon(
							category === "folder"
								? "folder"
								: category === "image"
									? "image"
									: category === "spreadsheet"
										? "table"
										: category === "link"
											? "link"
											: "file",
						),
					),
					h(
						"div",
						{ class: "folder-history-what" },
						h(
							"ul",
							{ class: "folder-history-paths" },
							...set.paths.map((item) => {
								const parent = parentOf(item.path);
								const label = [
									parent ? h("span", { class: "storage-recent-folder" }, `${parent}/`) : null,
									h("span", { class: "storage-recent-name" }, baseName(item.path)),
								];
								return h(
									"li",
									null,
									item.kind !== "folder" && item.op !== "delete" && item.op !== "move_out"
										? h(
												"button",
												{
													type: "button",
													class: "folder-history-path",
													title: item.path,
													onclick: () => void this.#run(() => this.#goTo(item.path)),
												},
												...label,
											)
										: h("span", { class: "folder-history-path is-gone", title: item.path }, ...label),
								);
							}),
							set.more ? h("li", { class: "folder-history-more" }, t("and more")) : null,
						),
					),
					h(
						"small",
						{ class: "storage-recent-when", title: this.#format(set.at, zone.timeZone) },
						`${this.#who(set.by)} · ${timeFormatFor(this.#locale, zone.timeZone).format(at)}`,
					),
				),
			);
		}
		return rows;
	}

	/** What a folder link names: a folder opens in the list; a file or a link opens in the preview, in its folder. */
	async #reveal(path: string): Promise<void> {
		const read = await this.#client!.read(path, this.#signal());
		this.#live();
		const entry = read.entry;
		this.#search.value = "";
		this.#filter.value = "all";
		if (entry?.kind === "folder") {
			await this.#enter(path);
			return;
		}
		this.#close();
		this.#setSection("documents");
		if (!entry || (!entry.file && entry.target === null)) {
			this.#drawList(false);
			this.#say(t("{name} could not be found in the Company File.", { name: baseName(path) }));
			return;
		}
		if (parentOf(path) !== this.#dir) await this.#load(parentOf(path));
		else this.#drawList(false);
		await this.#show({ path, file: entry.file, target: entry.target }, true);
	}

	async #revealEmailed(path: string, emailed: string): Promise<void> {
		this.#close();
		let version: CloudMemberFolderVersion | undefined;
		for (let before: string | null = null; ; ) {
			const page: CloudMemberFolderPathHistory = await this.#client!.pathHistory(
				path,
				before,
				HISTORY_PAGE,
				this.#signal(),
			);
			this.#live();
			version = page.items.find((item) => item.version === emailed);
			before = page.next;
			if (version || before === null) break;
		}
		if (!version?.file) {
			this.#say(
				t("The version of {name} in the email is no longer in the company folder.", { name: baseName(path) }),
			);
			return;
		}
		await this.#show({ path, file: version.file, target: null, version, inEmail: true });
	}

	/** Opens a file's or a link's folder and the file or link, when it is still there. */
	async #goTo(path: string): Promise<void> {
		const read = await this.#client!.read(path, this.#signal());
		this.#live();
		const entry = read.entry;
		if (!entry || (!entry.file && entry.target === null)) {
			this.#say(t("{name} is no longer in this folder.", { name: baseName(path) }));
			return;
		}
		if (parentOf(path) !== this.#dir) await this.#load(parentOf(path));
		this.#search.value = "";
		this.#filter.value = "all";
		this.#drawList(false);
		this.#setSection("documents");
		await this.#show({ path, file: entry.file, target: entry.target }, true);
	}
}
