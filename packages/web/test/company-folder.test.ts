// @vitest-environment jsdom
import { Blob as NodeBlob } from "node:buffer";
import { webcrypto } from "node:crypto";
import type {
	CloudMemberFolderChangesPage,
	CloudMemberFolderCommit,
	CloudMemberFolderEntry,
	CloudMemberFolderFile,
	CloudMemberFolderHistory,
	CloudMemberFolderListPage,
	CloudMemberFolderOutcome,
	CloudMemberFolderPathHistory,
	CloudMemberFolderProblem,
	CloudMemberFolderUnit,
} from "@qorpera/cloud-client/cloud-member-folder";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type CachedFolderListing,
	CompanyFolderBrowser,
	type CompanyFolderBrowserOptions,
	type CompanyFolderPick,
	type CompanyFolderSource,
} from "../src/app/views/company-folder.ts";
import { chooseInCompanyFolder } from "../src/app/views/company-folder-choose.ts";
import { AppFrame } from "../src/ui/app-frame.ts";
import { PAGE_PATCH, PAGE_PATCH_READY, PAGE_PATCHED } from "../src/ui/page-frame.ts";
import { setLanguagePreference, setTimeZonePreference } from "../src/ui/preferences.ts";
import { deferred, id, settle, visibleText } from "./fixtures.ts";

const me = id(1);
const other = id(2);
const agent = id(30);
const at = "2026-10-03T09:12:33.000000+00:00";
const people = () => ({
	me,
	members: [
		{ userId: me, displayName: "Ada" },
		{ userId: other, displayName: "Bo" },
	],
	staff: [{ id: agent, displayName: "Scout" }],
});

/** A file reference whose hash stands for its text in the fake (short texts only). */
const texts = new Map<string, string>();
function file(text: string): CloudMemberFolderFile {
	const hash = Array.from(new TextEncoder().encode(text), (byte) => byte.toString(16).padStart(2, "0"))
		.join("")
		.padEnd(64, "0")
		.slice(0, 64);
	texts.set(hash, text);
	return { manifestSha256: hash, fileSha256: hash, bytes: text.length, mediaType: "text/plain", executable: false };
}
function entry(path: string, text?: string, seq = 1): CloudMemberFolderEntry {
	return {
		path,
		kind: text === undefined ? "folder" : "file",
		version: id(100 + seq),
		seq,
		updatedAt: at,
		file: text === undefined ? null : file(text),
		target: null,
	};
}
/** A Recents change set: one write, of `change-<seq>.txt` unless a path is given. */
function recentSet(seq: number, path = `change-${seq}.txt`) {
	return {
		seq,
		at,
		by: { kind: "member" as const, userId: me },
		paths: [{ path, op: "write" as const, kind: "file" as const, version: id(300 + seq) }],
		more: false,
	};
}
/** A link to `target`: no bytes, and nothing below it. */
function link(path: string, target: string, seq = 1): CloudMemberFolderEntry {
	return { path, kind: "symlink", version: id(100 + seq), seq, updatedAt: at, file: null, target };
}

/** A one-unit commit's answer. */
function answer(
	unit: CloudMemberFolderUnit,
	outcome: CloudMemberFolderOutcome,
	reason: string | null = null,
	problems: CloudMemberFolderProblem[] = [],
): CloudMemberFolderCommit {
	return {
		commitId: id(400),
		seq: outcome === "saved" ? 5 : null,
		replay: false,
		units: [
			{
				unit: 1,
				op: unit.op,
				path: "path" in unit ? unit.path : unit.from,
				to: null,
				version: outcome === "saved" ? id(500) : null,
				outcome,
				reason,
				problems,
			},
		],
	};
}

/** A folder in memory: folders, files and links by path, and what the feed and history answer. A link's version is
 * its own (seq 7), so a write over one names it. */
function folderFake() {
	const contents = new Map<string, string>([
		["notes/plan.md", "# Plan\n\nShip it."],
		["notes/log.txt", "line one"],
		["readme.txt", "Hello."],
		["logo.png", "png"],
	]);
	const folders = new Set(["notes", "big"]);
	/** Each link's target, by path. */
	const links = new Map<string, string>();
	let asOfSeq = 4;
	const changes: CloudMemberFolderChangesPage[] = [];
	const listed = (dir: string) => {
		const under = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "") === dir;
		return [
			...[...folders].filter(under).map((path) => entry(path)),
			...[...contents.keys()].filter(under).map((path) => entry(path, contents.get(path))),
			...[...links].filter(([path]) => under(path)).map(([path, target]) => link(path, target, 7)),
		];
	};
	const linked = (path: string) => {
		const target = links.get(path);
		return target === undefined ? null : link(path, target, 7);
	};
	const client = {
		list: vi.fn(
			async (parent: string | null): Promise<CloudMemberFolderListPage> => ({
				asOfSeq,
				entries: listed(parent ?? ""),
				next: null,
			}),
		),
		read: vi.fn(async (path: string) => ({
			asOfSeq,
			entry: contents.has(path) ? entry(path, contents.get(path)) : folders.has(path) ? entry(path) : linked(path),
		})),
		readFile: vi.fn(async (reference: CloudMemberFolderFile) =>
			new TextEncoder().encode(texts.get(reference.fileSha256) ?? ""),
		),
		/** A download reads the file as its pieces: here one, the whole text. */
		readFilePieces: vi.fn(
			async (
				reference: CloudMemberFolderFile,
				_signal: AbortSignal,
				onPiece: (piece: Uint8Array, index: number, count: number) => void,
			): Promise<void> => onPiece(new TextEncoder().encode(texts.get(reference.fileSha256) ?? ""), 0, 1),
		),
		pathHistory: vi.fn(
			async (path: string): Promise<CloudMemberFolderPathHistory> => ({
				asOfSeq,
				items: [
					{
						version: id(201),
						seq: 4,
						op: "write",
						kind: "file",
						path,
						at,
						by: { kind: "agent", staffAgentId: agent },
						from: null,
						to: null,
						file: file("old text, longer"),
						target: null,
					},
					{
						version: id(200),
						seq: 2,
						op: "move_in",
						kind: "file",
						path,
						at,
						by: { kind: "member", userId: me },
						from: "drafts/plan.md",
						to: null,
						file: file("older"),
						target: null,
					},
					{
						version: id(199),
						seq: 1,
						op: "write",
						kind: "symlink",
						path,
						at,
						by: { kind: "agent", staffAgentId: agent },
						from: null,
						to: null,
						file: null,
						target: "notes/plan.md",
					},
				],
				next: null,
			}),
		),
		history: vi.fn(
			async (): Promise<CloudMemberFolderHistory> => ({
				asOfSeq,
				items: [
					{
						seq: 4,
						at,
						by: { kind: "member", userId: other },
						paths: [
							{ path: "notes/log.txt", op: "write", kind: "file", version: id(104) },
							{ path: "notes/latest", op: "write", kind: "symlink", version: id(105) },
						],
						more: true,
					},
					{
						seq: 3,
						at,
						by: { kind: "platform" },
						paths: [{ path: "old.txt", op: "delete", kind: "file", version: id(103) }],
						more: false,
					},
				],
				next: null,
			}),
		),
		changes: vi.fn(
			async (): Promise<CloudMemberFolderChangesPage> =>
				changes.shift() ?? {
					asOfSeq,
					resync: false,
					events: [],
					next: { afterSeq: asOfSeq, cursor: null },
					more: false,
				},
		),
		/** Saves a write of a file reference or a link, over whatever file or link is there. */
		commit: vi.fn(
			async (
				_operationKey: string,
				units: readonly CloudMemberFolderUnit[],
				_signal?: AbortSignal,
			): Promise<CloudMemberFolderCommit> => {
				const [unit] = units;
				if (unit?.op === "symlink") {
					contents.delete(unit.path);
					links.set(unit.path, unit.target);
				} else if (unit?.op === "write" && "file" in unit) {
					links.delete(unit.path);
					contents.set(unit.path, texts.get(unit.file.fileSha256) ?? "");
				} else throw new Error("The fake saves a restore only");
				return answer(unit, "saved");
			},
		),
	};
	return {
		client,
		contents,
		folders,
		links,
		changes,
		bump(seq: number) {
			asOfSeq = seq;
		},
	};
}

function source(fake: ReturnType<typeof folderFake>) {
	const stop = new AbortController();
	let hint: ((seq: number) => void) | undefined;
	const value: CompanyFolderSource = {
		signal: stop.signal,
		current: () => stop.signal.throwIfAborted(),
		folder: () => fake.client,
		folderHints: (onHint) => {
			hint = onHint;
			return { close: async () => {} };
		},
	};
	return { value, stop, hint: (seq: number) => hint?.(seq) };
}

const disposers: (() => void)[] = [];
// jsdom does not implement the native dialog methods the embedded preview's window opens and closes with.
const { showModal, close } = HTMLDialogElement.prototype;
beforeEach(() => {
	HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
		this.open = true;
	};
	HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
		this.open = false;
	};
	vi.stubGlobal("crypto", webcrypto);
	vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
	URL.createObjectURL = vi.fn(() => "blob:fixture-picture");
	URL.revokeObjectURL = vi.fn();
});
afterEach(() => {
	for (const dispose of disposers.splice(0)) dispose();
	HTMLDialogElement.prototype.showModal = showModal;
	HTMLDialogElement.prototype.close = close;
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	document.body.replaceChildren();
});

async function opened(options: CompanyFolderBrowserOptions = {}) {
	const fake = folderFake(),
		src = source(fake),
		host = document.createElement("section");
	document.body.append(host);
	const browser = new CompanyFolderBrowser(host, src.value, people, options);
	disposers.push(() => browser.dispose());
	await browser.open();
	await settle();
	return { fake, src, host, browser };
}
const rows = (host: HTMLElement) =>
	[...host.querySelectorAll<HTMLElement>(".files-list > .files-row .files-name")].map((name) => name.textContent);
const click = async (element: Element | null | undefined) => {
	(element as HTMLElement).click();
	await settle();
};
const row = (host: HTMLElement, name: string) =>
	[...host.querySelectorAll<HTMLElement>(".files-row-main")].find(
		(button) => button.querySelector(".files-name")?.textContent === name,
	);
const action = (host: HTMLElement, label: string) =>
	[...host.querySelectorAll<HTMLButtonElement>(".files-preview-actions button")].find((button) =>
		button.textContent?.includes(label),
	);
/** Each history row's Restore button, or null. */
const restoreButtons = (host: HTMLElement) =>
	[...host.querySelectorAll(".folder-history-row")].map(
		(line) =>
			[...line.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Restore") ??
			null,
	);
const status = (host: HTMLElement) => visibleText(host.querySelector(".files-status"));
/** The frame document's word that it is ready (public/page-preview/index.html), from that frame's window. */
function ready(frame: HTMLIFrameElement) {
	const event = new MessageEvent("message", { data: { type: "qorpera-page-ready" } });
	Object.defineProperty(event, "source", { value: frame.contentWindow });
	window.dispatchEvent(event);
}
const retries = (host: HTMLElement) => visibleText(host.querySelector(".files-retries"));
const searchOf = (host: HTMLElement) => host.querySelector<HTMLInputElement>(".files-search-input")!;
const section = (host: HTMLElement) =>
	host.querySelector<HTMLElement>('.files-section[aria-pressed="true"]')?.dataset.section;
const viewerOpen = (host: HTMLElement) => host.querySelector<HTMLDialogElement>("dialog.storage-viewer")?.open === true;

describe("a folder-v2 company's Company File", () => {
	it("lists the top folder, folders first, and enters a folder", async () => {
		const { fake, host } = await opened();
		expect(host.querySelector("h1")?.textContent).toBe("Company files");
		expect(rows(host)).toEqual(["big", "notes", "logo.png", "readme.txt"]);
		expect(fake.client.list).toHaveBeenCalledWith(null, null, 200, expect.any(AbortSignal));
		expect(host.querySelector(".files-list")?.classList.contains("is-grid")).toBe(true);
		expect(host.querySelector('[aria-label="Icon view"]')?.getAttribute("aria-pressed")).toBe("true");
		expect(row(host, "notes")?.querySelector(".files-kind svg.storage-glyph")).not.toBeNull();
		expect(host.querySelector<HTMLElement>(".files-crumbs")?.hidden).toBe(true);
		await click(row(host, "notes"));
		expect(host.querySelector<HTMLElement>(".files-crumbs")?.hidden).toBe(false);
		expect(fake.client.list).toHaveBeenLastCalledWith("notes", null, 200, expect.any(AbortSignal));
		expect(rows(host)).toEqual(["log.txt", "plan.md"]);
		expect(visibleText(host.querySelector(".files-crumbs"))).toContain("notes");
		await click(host.querySelector(".files-crumb"));
		expect(rows(host)).toEqual(["big", "notes", "logo.png", "readme.txt"]);
	});

	it("says under the list what the company's storage holds in total, and nothing when that can't be read", async () => {
		const { host } = await opened({ usage: async () => ({ storageUsedBytes: 40 }) });
		expect(host.querySelector(".storage-foot .storage-usage")?.textContent).toBe("40 B in total");
		const failed = await opened({
			usage: async () => {
				throw new Error("Storage offline");
			},
		});
		expect(failed.host.querySelector(".storage-usage")?.textContent).toBe("");
	});

	it("shows a link among the files with the target it names, and opens its page with the target, reading no bytes", async () => {
		const { fake, host } = await opened();
		fake.links.set("notes/latest", "../readme.txt");
		await click(row(host, "notes"));
		expect(rows(host)).toEqual(["latest", "log.txt", "plan.md"]);
		// Entering the folder focuses its first row; a link's opens its page too.
		const link = row(host, "latest")!;
		expect(document.activeElement).toBe(link);
		expect(link.tagName).toBe("BUTTON");
		expect(link.closest(".files-row")?.classList.contains("is-link")).toBe(true);
		const target = link.querySelector<HTMLElement>(".files-target")!;
		expect(target.textContent).toBe("→ ../readme.txt");
		expect(target.title).toBe("Link to ../readme.txt");
		await click(link);
		expect(viewerOpen(host)).toBe(true);
		expect(link.closest(".files-row")?.classList.contains("is-open")).toBe(true);
		expect(host.querySelector(".files-preview-head h2")?.textContent).toBe("latest");
		expect(visibleText(host.querySelector(".files-link-target"))).toBe("Link to ../readme.txt");
		expect(action(host, "History")).toBeDefined();
		expect(action(host, "Download")).toBeUndefined();
		// The link is never followed: nothing is read, here or at its target.
		expect(fake.client.read).not.toHaveBeenCalled();
		expect(fake.client.readFile).not.toHaveBeenCalled();
		expect(rows(host)).toEqual(["latest", "log.txt", "plan.md"]);
	});

	it("filters the open folder by name", async () => {
		const { host } = await opened();
		const search = host.querySelector<HTMLInputElement>(".files-search-input")!;
		search.value = "READ";
		search.dispatchEvent(new Event("input"));
		expect(rows(host)).toEqual(["readme.txt"]);
		search.value = "nothing";
		search.dispatchEvent(new Event("input"));
		expect(visibleText(host.querySelector(".files-empty"))).toContain("nothing");
	});

	it("searches the open folder and switches between icon and detailed list views", async () => {
		const { host, fake } = await opened();
		const search = searchOf(host);
		expect(host.querySelector(".storage-title")?.textContent).toBe("Documents");
		expect(host.querySelector(".files-list")?.classList.contains("is-grid")).toBe(true);
		expect(host.querySelector('[aria-label="Icon view"]')?.getAttribute("aria-pressed")).toBe("true");
		search.value = "READ";
		search.dispatchEvent(new Event("input"));
		expect(rows(host)).toEqual(["readme.txt"]);
		await click(host.querySelector('[aria-label="List view"]'));
		expect(host.querySelector(".files-list")?.classList.contains("is-list")).toBe(true);
		expect(host.querySelector<HTMLElement>(".storage-columns")?.hidden).toBe(false);
		expect(row(host, "readme.txt")?.querySelector("time")?.getAttribute("datetime")).toBe(at);
		expect(row(host, "readme.txt")?.querySelector(".files-size")?.textContent).toBe("6 B");
		expect(row(host, "readme.txt")?.querySelector(".storage-kind-label")?.textContent).toBe("Text document");
		expect(fake.client.list).toHaveBeenCalledTimes(1);
		search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		expect(search.value).toBe("");
		expect(rows(host)).toEqual(["big", "notes", "logo.png", "readme.txt"]);
	});

	it("combines file type and name filters, then sorts real metadata without extra reads", async () => {
		const { host, fake } = await opened();
		const search = searchOf(host);
		const filter = host.querySelector<HTMLSelectElement>('[aria-label="File type"]')!;
		filter.value = "image";
		filter.dispatchEvent(new Event("change"));
		expect(rows(host)).toEqual(["logo.png"]);
		expect(row(host, "logo.png")?.querySelector(".files-kind")?.classList.contains("is-image")).toBe(true);
		search.value = "readme";
		search.dispatchEvent(new Event("input"));
		expect(rows(host)).toEqual([]);
		search.value = "";
		search.dispatchEvent(new Event("input"));
		expect(rows(host)).toEqual(["logo.png"]);
		filter.value = "pdf";
		filter.dispatchEvent(new Event("change"));
		expect(visibleText(host.querySelector(".files-empty"))).toBe("No files of this type in this folder.");
		filter.value = "all";
		filter.dispatchEvent(new Event("change"));
		const sort = host.querySelector<HTMLSelectElement>('[aria-label="Sort files"]')!;
		sort.value = "size";
		sort.dispatchEvent(new Event("change"));
		expect(rows(host)).toEqual(["big", "notes", "readme.txt", "logo.png"]);
		expect(fake.client.list).toHaveBeenCalledTimes(1);
		expect(fake.client.read).not.toHaveBeenCalled();
		expect(fake.client.readFile).not.toHaveBeenCalled();
	});

	it("sorts loaded pages by their modification timestamps and makes partial counts explicit", async () => {
		const { host, fake } = await opened();
		fake.client.list.mockResolvedValueOnce({
			asOfSeq: 4,
			entries: [
				{ ...entry("big/older.txt", "old"), updatedAt: "2026-10-02T10:00:00Z" },
				{ ...entry("big/newer.txt", "new"), updatedAt: "2026-10-03T10:00:00Z" },
			],
			next: "big/older.txt",
		});
		await click(row(host, "big"));
		expect(host.querySelector(".storage-count")?.textContent).toBe("2 of 2 loaded items");
		const sort = host.querySelector<HTMLSelectElement>('[aria-label="Sort files"]')!;
		sort.value = "modified";
		sort.dispatchEvent(new Event("change"));
		expect(rows(host)).toEqual(["newer.txt", "older.txt"]);
		fake.client.list.mockResolvedValueOnce({
			asOfSeq: 4,
			entries: [{ ...entry("big/newest.txt", "newest"), updatedAt: "2026-10-04T10:00:00Z" }],
			next: null,
		});
		await click(host.querySelector(".files-list-more button"));
		expect(fake.client.list).toHaveBeenLastCalledWith("big", "big/older.txt", 200, expect.any(AbortSignal));
		expect(rows(host)).toEqual(["newest.txt", "newer.txt", "older.txt"]);
		expect(host.querySelector(".storage-count")?.textContent).toBe("3 items");
	});

	it("counts one item as one, in English and in Danish", async () => {
		const { host, fake } = await opened();
		const count = () => host.querySelector(".storage-count")?.textContent;
		await click(row(host, "big"));
		expect(count()).toBe("0 items");
		fake.contents.set("big/only.txt", "one");
		await click(host.querySelector(".files-crumb"));
		await click(row(host, "big"));
		expect(count()).toBe("1 item");
		setLanguagePreference("da");
		try {
			await click(host.querySelector(".files-crumb"));
			expect(count()).toBe("4 elementer");
			await click(row(host, "big"));
			expect(count()).toBe("1 element");
		} finally {
			setLanguagePreference("system");
		}
	});

	it("shows searchable Recents from the company change feed, opens a file, and returns to Documents", async () => {
		const { host, browser, fake } = await opened();
		const search = searchOf(host);
		await click(host.querySelector('.files-section[data-section="recents"]'));
		expect(fake.client.history).toHaveBeenCalledWith(null, 20, expect.any(AbortSignal));
		expect(section(host)).toBe("recents");
		expect(search.placeholder).toBe("Search recent changes");
		expect(search.getAttribute("aria-label")).toBe("Search recent changes");
		expect(host.querySelector<HTMLElement>(".storage-documents")?.hidden).toBe(true);
		expect(host.querySelector<HTMLElement>(".storage-recents")?.hidden).toBe(false);
		expect(viewerOpen(host)).toBe(false);
		search.value = "log";
		search.dispatchEvent(new Event("input"));
		expect(
			[...host.querySelectorAll(".storage-recents button.folder-history-path")].map((item) => item.textContent),
		).toEqual(["notes/log.txt"]);
		await click(host.querySelector(".storage-recents button.folder-history-path"));
		expect(section(host)).toBe("documents");
		expect(search.placeholder).toBe("Search this folder");
		expect(host.querySelector<HTMLElement>(".storage-recents")?.hidden).toBe(true);
		expect(host.querySelector(".files-text")?.textContent).toBe("line one");
		expect(search.value).toBe("");
		browser.showDocuments();
		await settle();
		expect(rows(host)).toEqual(["big", "notes", "logo.png", "readme.txt"]);
		expect(viewerOpen(host)).toBe(false);
	});

	it("stops search and Recents reads when disposed", async () => {
		const { host, browser, fake } = await opened();
		const search = searchOf(host);
		browser.dispose();
		search.value = "nothing";
		search.dispatchEvent(new Event("input"));
		expect(rows(host)).toEqual(["big", "notes", "logo.png", "readme.txt"]);
		search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		expect(search.value).toBe("nothing");
		browser.showRecents();
		browser.showDocuments();
		await settle();
		expect(fake.client.history).not.toHaveBeenCalled();
		expect(fake.client.list).toHaveBeenCalledTimes(1);
	});

	it("leaves its host plain when disposed, so the host can be reused", async () => {
		const page = await opened();
		page.browser.dispose();
		expect(page.host.classList.contains("files-page")).toBe(false);
		expect(page.host.classList.contains("storage-browser")).toBe(false);
	});

	it("paginates Recents and ignores an in-flight answer after disposal", async () => {
		const { host, browser, fake } = await opened();
		fake.client.history.mockResolvedValueOnce({ asOfSeq: 4, items: [], next: 3 });
		browser.showRecents();
		await settle();
		const release = deferred<CloudMemberFolderHistory>();
		fake.client.history.mockReturnValueOnce(release.promise);
		await click(host.querySelector(".storage-recents button"));
		expect(fake.client.history).toHaveBeenLastCalledWith(3, 20, expect.any(AbortSignal));
		const before = host.innerHTML;
		browser.dispose();
		release.resolve({
			asOfSeq: 4,
			items: [
				{
					seq: 2,
					at,
					by: { kind: "platform" },
					more: false,
					paths: [{ path: "late.txt", kind: "file", op: "write", version: id(2) }],
				},
			],
			next: null,
		});
		await settle();
		expect(host.innerHTML).toBe(before);
	});

	it("honors a section requested before opening and the latest navigation while a read is in flight", async () => {
		const fake = folderFake();
		const src = source(fake);
		const host = document.createElement("section");
		document.body.append(host);
		const browser = new CompanyFolderBrowser(host, src.value, people);
		disposers.push(() => browser.dispose());
		const listing = deferred<CloudMemberFolderListPage>();
		const history = deferred<CloudMemberFolderHistory>();
		fake.client.list.mockReturnValueOnce(listing.promise);
		fake.client.history.mockReturnValueOnce(history.promise);
		browser.showRecents();
		expect(fake.client.history).not.toHaveBeenCalled();
		const opening = browser.open();
		listing.resolve({ asOfSeq: 4, entries: [entry("notes")], next: null });
		await opening;
		await settle();
		expect(section(host)).toBe("recents");
		browser.showDocuments();
		history.resolve({ asOfSeq: 4, items: [], next: null });
		await settle();
		await settle();
		expect(section(host)).toBe("documents");
		expect(host.querySelector<HTMLElement>(".storage-recents")?.hidden).toBe(true);
		expect(rows(host)).toEqual(["big", "notes", "logo.png", "readme.txt"]);
	});

	it("keeps the older Recents pages already shown when a background sync reads the newest page again", async () => {
		vi.useFakeTimers();
		const set = recentSet;
		const { fake, src, host, browser } = await opened();
		const shown = () =>
			[...host.querySelectorAll(".storage-recents button.folder-history-path")].map((path) => path.textContent);
		const older = () =>
			[...host.querySelectorAll<HTMLButtonElement>(".storage-recents button")].find(
				(button) => button.textContent === "Show older",
			);
		fake.client.history.mockResolvedValueOnce({ asOfSeq: 6, items: [set(6), set(5)], next: 5 });
		browser.showRecents();
		await settle();
		fake.client.history.mockResolvedValueOnce({ asOfSeq: 6, items: [set(4), set(3)], next: null });
		await click(older());
		expect(fake.client.history).toHaveBeenLastCalledWith(5, 20, expect.any(AbortSignal));
		expect(shown()).toEqual(["change-6.txt", "change-5.txt", "change-4.txt", "change-3.txt"]);
		expect(older()).toBeUndefined();
		// A new change lands: the sync reads the newest page again, which overlaps what is shown and has more below it.
		fake.client.history.mockResolvedValueOnce({ asOfSeq: 7, items: [set(7), set(6)], next: 6 });
		src.hint(7);
		await vi.advanceTimersByTimeAsync(1100);
		await settle();
		expect(fake.client.history).toHaveBeenLastCalledWith(null, 20, expect.any(AbortSignal));
		expect(shown()).toEqual(["change-7.txt", "change-6.txt", "change-5.txt", "change-4.txt", "change-3.txt"]);
		expect(older()).toBeUndefined();
		// The minute poll with nothing new keeps them too.
		fake.client.history.mockResolvedValueOnce({ asOfSeq: 7, items: [set(7), set(6)], next: 6 });
		await vi.advanceTimersByTimeAsync(61_000);
		await settle();
		expect(shown()).toEqual(["change-7.txt", "change-6.txt", "change-5.txt", "change-4.txt", "change-3.txt"]);
	});

	it("drops older Recents pages after an access change or a feed reset instead of showing them unchecked", async () => {
		vi.useFakeTimers();
		const { fake, src, host, browser } = await opened();
		const shown = () =>
			[...host.querySelectorAll(".storage-recents button.folder-history-path")].map((path) => path.textContent);
		const older = () =>
			[...host.querySelectorAll<HTMLButtonElement>(".storage-recents button")].find(
				(button) => button.textContent === "Show older",
			);
		const showOlderPage = async () => {
			fake.client.history.mockResolvedValueOnce({ asOfSeq: 6, items: [recentSet(6), recentSet(5)], next: 5 });
			browser.showDocuments();
			await settle();
			browser.showRecents();
			await settle();
			fake.client.history.mockResolvedValueOnce({
				asOfSeq: 6,
				items: [recentSet(4, "secret/plan.md"), recentSet(3)],
				next: null,
			});
			await click(older());
			expect(shown()).toEqual(["change-6.txt", "change-5.txt", "secret/plan.md", "change-3.txt"]);
		};
		await showOlderPage();
		// Access to secret/ is taken away: the authority event reads Recents from its newest page again.
		fake.bump(7);
		fake.changes.push({
			asOfSeq: 7,
			resync: false,
			events: [{ kind: "authority", seq: 7 }],
			next: { afterSeq: 7, cursor: null },
			more: false,
		});
		fake.client.history.mockResolvedValueOnce({ asOfSeq: 7, items: [recentSet(7), recentSet(6)], next: 6 });
		src.hint(7);
		await vi.advanceTimersByTimeAsync(1100);
		await settle();
		expect(shown()).toEqual(["change-7.txt", "change-6.txt"]);
		expect(older()).toBeDefined();
		// A feed reset forgets them the same way.
		await showOlderPage();
		fake.bump(8);
		fake.changes.push({ asOfSeq: 8, resync: true, events: [], next: null, more: false });
		fake.client.history.mockResolvedValueOnce({ asOfSeq: 8, items: [recentSet(8), recentSet(6)], next: 6 });
		src.hint(8);
		await vi.advanceTimersByTimeAsync(1100);
		await settle();
		expect(shown()).toEqual(["change-8.txt", "change-6.txt"]);
		expect(older()).toBeDefined();
	});

	it("clears Recents at an access change even when the reads after it fail, and the next poll shows the newest page", async () => {
		vi.useFakeTimers();
		const { fake, src, host, browser } = await opened();
		const shown = () =>
			[...host.querySelectorAll(".storage-recents button.folder-history-path")].map((path) => path.textContent);
		const older = () =>
			[...host.querySelectorAll<HTMLButtonElement>(".storage-recents button")].find(
				(button) => button.textContent === "Show older",
			);
		const authorityChange = (seq: number) => {
			fake.bump(seq);
			fake.changes.push({
				asOfSeq: seq,
				resync: false,
				events: [{ kind: "authority", seq }],
				next: { afterSeq: seq, cursor: null },
				more: false,
			});
		};
		fake.client.history.mockResolvedValueOnce({ asOfSeq: 6, items: [recentSet(6), recentSet(5)], next: 5 });
		browser.showRecents();
		await settle();
		fake.client.history.mockResolvedValueOnce({
			asOfSeq: 6,
			items: [recentSet(4, "secret/plan.md"), recentSet(3)],
			next: null,
		});
		await click(older());
		expect(shown()).toContain("secret/plan.md");
		// The folder read after the access change fails: the old rows are gone all the same.
		authorityChange(7);
		fake.client.list.mockRejectedValueOnce(new Error("offline"));
		src.hint(7);
		await vi.advanceTimersByTimeAsync(1100);
		await settle();
		expect(status(host)).toContain("could not be read just now");
		expect(shown()).toEqual([]);
		expect(host.querySelector(".storage-recents")?.textContent).not.toContain("secret/plan.md");
		// The next poll reads Recents' newest page only; nothing from before comes back.
		fake.client.history.mockResolvedValueOnce({ asOfSeq: 7, items: [recentSet(7), recentSet(6)], next: 6 });
		await vi.advanceTimersByTimeAsync(61_000);
		await settle();
		expect(fake.client.history).toHaveBeenLastCalledWith(null, 20, expect.any(AbortSignal));
		expect(shown()).toEqual(["change-7.txt", "change-6.txt"]);
		fake.client.history.mockResolvedValueOnce({
			asOfSeq: 7,
			items: [recentSet(4, "secret/plan.md"), recentSet(3)],
			next: null,
		});
		await click(older());
		expect(shown()).toContain("secret/plan.md");
		// Now the Recents read after the access change fails: its rows are gone too.
		authorityChange(8);
		fake.client.history.mockRejectedValueOnce(new Error("offline"));
		src.hint(8);
		await vi.advanceTimersByTimeAsync(1100);
		await settle();
		expect(status(host)).toContain("could not be read just now");
		expect(shown()).toEqual([]);
		expect(host.querySelector(".storage-recents")?.textContent).not.toContain("secret/plan.md");
		fake.client.history.mockResolvedValueOnce({ asOfSeq: 8, items: [recentSet(8), recentSet(7)], next: 7 });
		await vi.advanceTimersByTimeAsync(61_000);
		await settle();
		expect(fake.client.history).toHaveBeenLastCalledWith(null, 20, expect.any(AbortSignal));
		expect(shown()).toEqual(["change-8.txt", "change-7.txt"]);
		expect(older()).toBeDefined();
	});

	it("forgets older Recents when a folder listing moves past feed changes it never read", async () => {
		vi.useFakeTimers();
		const { fake, src, host, browser } = await opened();
		const shown = () =>
			[...host.querySelectorAll(".storage-recents button.folder-history-path")].map((path) => path.textContent);
		const older = () =>
			[...host.querySelectorAll<HTMLButtonElement>(".storage-recents button")].find(
				(button) => button.textContent === "Show older",
			);
		fake.client.history.mockResolvedValueOnce({ asOfSeq: 4, items: [recentSet(4), recentSet(3)], next: 3 });
		browser.showRecents();
		await settle();
		fake.client.history.mockResolvedValueOnce({
			asOfSeq: 4,
			items: [recentSet(2, "secret/plan.md"), recentSet(1)],
			next: null,
		});
		await click(older());
		expect(shown()).toContain("secret/plan.md");
		// An ordinary change at 5 in the open folder makes the sync list it again; access to secret/ goes at 6, before
		// the listing answers, so the listing is as of 6 and the feed's authority event at 6 is never read.
		fake.bump(5);
		fake.changes.push({
			asOfSeq: 5,
			resync: false,
			events: [
				{
					kind: "change_set",
					seq: 5,
					commitId: id(300),
					at,
					by: { kind: "member", userId: other },
					changes: [
						{
							unitNo: 1,
							op: "write",
							kind: "file",
							path: "new.txt",
							version: id(105),
							priorVersion: null,
							updatedAt: at,
							file: file("New."),
							target: null,
						},
					],
				},
			],
			next: { afterSeq: 5, cursor: null },
			more: false,
		});
		const listing = deferred<CloudMemberFolderListPage>();
		fake.client.list.mockReturnValueOnce(listing.promise);
		fake.client.history.mockResolvedValueOnce({
			asOfSeq: 6,
			items: [recentSet(5, "new.txt"), recentSet(4)],
			next: 4,
		});
		src.hint(5);
		await vi.advanceTimersByTimeAsync(1100);
		fake.bump(6);
		listing.resolve({ asOfSeq: 6, entries: [entry("new.txt", "New.")], next: null });
		await settle();
		expect(shown()).toEqual(["new.txt", "change-4.txt"]);
		expect(host.querySelector(".storage-recents")?.textContent).not.toContain("secret/plan.md");
		expect(older()).toBeDefined();
		// Later polls follow the feed from 6; the forgotten rows do not come back.
		fake.client.history.mockResolvedValueOnce({
			asOfSeq: 6,
			items: [recentSet(5, "new.txt"), recentSet(4)],
			next: 4,
		});
		await vi.advanceTimersByTimeAsync(61_000);
		await settle();
		expect(shown()).toEqual(["new.txt", "change-4.txt"]);
	});

	it("reads through every change that arrived between two refreshes before joining the older Recents pages", async () => {
		vi.useFakeTimers();
		const { fake, src, host, browser } = await opened();
		const seqs = () =>
			[...host.querySelectorAll(".storage-recents button.folder-history-path")].map((path) =>
				Number(path.textContent?.match(/\d+/)?.[0]),
			);
		const older = () =>
			[...host.querySelectorAll<HTMLButtonElement>(".storage-recents button")].find(
				(button) => button.textContent === "Show older",
			);
		const page = (from: number, to: number, next: number | null) => ({
			asOfSeq: from,
			items: Array.from({ length: from - to + 1 }, (_, index) => recentSet(from - index)),
			next,
		});
		const descending = (from: number, to: number) =>
			Array.from({ length: from - to + 1 }, (_, index) => from - index);
		fake.client.history.mockResolvedValueOnce(page(40, 21, 21));
		browser.showRecents();
		await settle();
		fake.client.history.mockResolvedValueOnce(page(20, 1, null));
		await click(older());
		expect(seqs()).toEqual(descending(40, 1));
		// 25 changes arrive: the newest page alone (65-46) would leave 45-41 out.
		fake.client.history.mockResolvedValueOnce(page(65, 46, 46)).mockResolvedValueOnce(page(45, 26, 26));
		src.hint(65);
		await vi.advanceTimersByTimeAsync(1100);
		await settle();
		expect(fake.client.history).toHaveBeenLastCalledWith(46, 20, expect.any(AbortSignal));
		expect(seqs()).toEqual(descending(65, 1));
		expect(older()).toBeUndefined();
		// Far behind: after five pages that never reach what is shown, only those pages show, and "Show older" goes on.
		for (let from = 200; from > 100; from -= 20)
			fake.client.history.mockResolvedValueOnce(page(from, from - 19, from - 19));
		src.hint(200);
		await vi.advanceTimersByTimeAsync(1100);
		await settle();
		expect(seqs()).toEqual(descending(200, 101));
		expect(older()).toBeDefined();
		fake.client.history.mockResolvedValueOnce(page(100, 81, 81));
		await click(older());
		expect(fake.client.history).toHaveBeenLastCalledWith(101, 20, expect.any(AbortSignal));
		expect(seqs()).toEqual(descending(200, 81));
	});

	it("names yesterday by the calendar, also on the night the clocks change", async () => {
		// 00:30 on 30 March 2026 in Copenhagen, the first night of summer time: 24 hours earlier is still 28 March.
		vi.useFakeTimers({ now: new Date("2026-03-29T22:30:00Z") });
		expect(setTimeZonePreference("Europe/Copenhagen")).toBe(true);
		try {
			const fake = folderFake();
			const dated = (path: string, updatedAt: string) => ({ ...entry(path, "text"), updatedAt });
			fake.client.list.mockResolvedValueOnce({
				asOfSeq: 4,
				entries: [dated("saturday.txt", "2026-03-28T12:00:00Z"), dated("sunday.txt", "2026-03-29T12:00:00Z")],
				next: null,
			});
			fake.client.history.mockResolvedValueOnce({
				asOfSeq: 4,
				items: [
					{ ...recentSet(2), at: "2026-03-29T12:00:00Z" },
					{ ...recentSet(1), at: "2026-03-28T12:00:00Z" },
				],
				next: null,
			});
			const src = source(fake),
				host = document.createElement("section");
			document.body.append(host);
			const browser = new CompanyFolderBrowser(host, src.value, people);
			disposers.push(() => browser.dispose());
			await browser.open();
			await settle();
			const modified = (name: string) => row(host, name)?.querySelector("time")?.textContent?.replace(/\s/g, " ");
			expect(modified("sunday.txt")).toBe("Yesterday 02:00 PM");
			expect(modified("saturday.txt")).toBe("Mar 28, 01:00 PM");
			browser.showRecents();
			await settle();
			expect([...host.querySelectorAll(".storage-recent-day")].map((day) => day.textContent)).toEqual([
				"Yesterday",
				"Saturday, March 28, 2026",
			]);
		} finally {
			setTimeZonePreference("system");
		}
	});

	it("retries a failed Recents read in the same section", async () => {
		const { host, browser, fake } = await opened();
		fake.client.history.mockRejectedValueOnce(new Error("offline"));
		browser.showRecents();
		await settle();
		expect(host.querySelector<HTMLElement>(".storage-recents")?.hidden).toBe(false);
		expect(status(host)).toContain("could not be read just now");
		await click(host.querySelector(".files-status button"));
		expect(fake.client.history).toHaveBeenCalledTimes(2);
		expect(fake.client.list).toHaveBeenCalledTimes(1);
		expect(host.querySelectorAll(".storage-recents .folder-history-row")).toHaveLength(2);
	});

	it("keeps Documents selected after a failed return from Recents and retries the requested root folder", async () => {
		const { host, browser, fake } = await opened();
		await click(row(host, "notes"));
		browser.showRecents();
		await settle();
		fake.client.list.mockRejectedValueOnce(new Error("offline"));
		browser.showDocuments();
		await settle();
		expect(section(host)).toBe("documents");
		expect(host.querySelector<HTMLElement>(".storage-documents")?.hidden).toBe(false);
		expect(host.querySelector<HTMLElement>(".storage-recents")?.hidden).toBe(true);
		expect(status(host)).toContain("could not be read just now");
		fake.client.list.mockRejectedValueOnce(new Error("still offline"));
		await click(host.querySelector(".files-status button"));
		expect(fake.client.list).toHaveBeenLastCalledWith(null, null, 200, expect.any(AbortSignal));
		await click(host.querySelector(".files-status button"));
		expect(fake.client.list).toHaveBeenLastCalledWith(null, null, 200, expect.any(AbortSignal));
		expect(fake.client.history).toHaveBeenCalledTimes(1);
		expect(rows(host)).toEqual(["big", "notes", "logo.png", "readme.txt"]);
		expect(host.querySelector(".storage-title")?.textContent).toBe("Documents");
		expect(status(host)).toBe("");
	});

	it("shows text, Markdown and pictures, and offers a download", async () => {
		const { host } = await opened();
		await click(row(host, "readme.txt"));
		expect(host.querySelector(".files-text")?.textContent).toBe("Hello.");
		expect(viewerOpen(host)).toBe(true);
		await click(row(host, "logo.png"));
		expect(host.querySelector<HTMLImageElement>(".files-image")?.src).toBe("blob:fixture-picture");
		await click(row(host, "notes"));
		await click(row(host, "plan.md"));
		expect(host.querySelector(".files-doc h2")?.textContent).toBe("Plan");
		expect(visibleText(host.querySelector(".files-preview-actions"))).toContain("Download");
	});

	it("shows an HTML page live in a locked-down frame, its source, and the page across the window", async () => {
		HTMLDialogElement.prototype.showModal = function () {
			this.open = true;
		};
		HTMLDialogElement.prototype.close = function () {
			this.open = false;
		};
		const html = "<h1>Sales</h1><script>1</script>";
		const { fake, host, browser } = await opened();
		fake.folders.add("designs");
		fake.contents.set("designs/sales.html", html);
		browser.showDocuments();
		await settle();
		await click(row(host, "designs"));
		await click(row(host, "sales.html"));
		expect(host.querySelector(".files-preview-head h2")?.textContent).toBe("sales.html");
		const frame = host.querySelector<HTMLIFrameElement>(".files-preview iframe.files-page-frame")!;
		// Scripts run; no origin, no windows, forms, dialogs or moving the app's page; nothing in the frame's address.
		expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
		expect(frame.getAttribute("src")).toBe("./page-preview/");
		expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
		expect(frame.title).toBe("Page: sales.html");
		expect(frame.hidden).toBe(false);
		const views = [...host.querySelectorAll<HTMLButtonElement>(".files-page-toggle button")];
		expect(views.map((view) => [view.textContent, view.getAttribute("aria-pressed")])).toEqual([
			["Page", "true"],
			["Source", "false"],
		]);
		const send = vi.spyOn(frame.contentWindow!, "postMessage");
		ready(frame);
		frame.dispatchEvent(new Event("load"));
		await settle();
		const handed = `<!doctype html><html><head></head><body>${html}</body></html>`;
		expect(send).toHaveBeenCalledExactlyOnceWith(
			{ type: "qorpera-page", html: handed, files: [], missing: [], base: "" },
			"*",
			[expect.any(MessagePort)],
		);
		// Its source, and back to the same frame, which keeps the page's state.
		views[1]!.click();
		const source = host.querySelector<HTMLElement>(".files-page-source")!;
		expect(source.hidden).toBe(false);
		expect(source.textContent).toBe(html);
		expect(frame.hidden).toBe(true);
		expect(views.map((view) => view.getAttribute("aria-pressed"))).toEqual(["false", "true"]);
		views[0]!.click();
		expect(host.querySelector(".files-page-frame")).toBe(frame);
		expect(frame.hidden).toBe(false);
		expect(source.hidden).toBe(true);
		// Across the window, in a dialog of its own with a frame of its own.
		await click(host.querySelector('.files-preview-head [aria-label="Show sales.html large"]'));
		const dialog = document.querySelector<HTMLDialogElement>("dialog.page-preview-dialog")!;
		expect(dialog.open).toBe(true);
		expect(dialog.querySelector("h2")?.textContent).toBe("sales.html");
		const large = dialog.querySelector<HTMLIFrameElement>("iframe.page-preview-frame")!;
		expect(large.getAttribute("sandbox")).toBe("allow-scripts");
		const sendLarge = vi.spyOn(large.contentWindow!, "postMessage");
		ready(large);
		large.dispatchEvent(new Event("load"));
		await settle();
		expect(sendLarge).toHaveBeenCalledExactlyOnceWith(
			{ type: "qorpera-page", html: handed, files: [], missing: [], base: "" },
			"*",
			[expect.any(MessagePort)],
		);
		dialog.querySelector<HTMLButtonElement>(".surface-close")!.click();
		expect(document.querySelector("dialog.page-preview-dialog")).toBeNull();
		// Another file shows as it did; the page's view starts as the page again for the next page.
		views[1]!.click();
		await click(row(host, "sales.html"));
		expect(host.querySelector<HTMLElement>(".files-page-source")?.hidden).toBe(false);
		fake.contents.set("designs/other.htm", "<p>Other</p>");
		await click(host.querySelector(".files-crumb"));
		await click(row(host, "designs"));
		await click(row(host, "other.htm"));
		expect(host.querySelector<HTMLIFrameElement>(".files-page-frame")?.hidden).toBe(false);
		await click(row(host, "sales.html"));
		expect(host.querySelector(".files-page-toggle [aria-pressed=true]")?.textContent).toBe("Page");
		expect(host.querySelector(".files-text.files-page-source")?.textContent).toBe(html);
		expect(host.querySelector('.files-preview-head [aria-label="Show sales.html large"]')).not.toBeNull();
		// A text file has no page view and nothing to show large.
		await click(host.querySelector(".files-crumb"));
		await click(row(host, "readme.txt"));
		expect(host.querySelector(".files-page-toggle")).toBeNull();
		expect(host.querySelector(".files-preview-head [aria-label^='Show']")).toBeNull();
		expect(host.querySelector(".files-text")?.textContent).toBe("Hello.");
	});

	it("shows a page it can't run live as its source, and says so", async () => {
		// The page written out again (XMLSerializer's doctype) parses as something unfit: it isn't run.
		const parse = DOMParser.prototype.parseFromString;
		vi.spyOn(DOMParser.prototype, "parseFromString").mockImplementation(function (this: DOMParser, text, type) {
			return Reflect.apply(parse, this, [
				text.startsWith("<!DOCTYPE html>") ? "<noscript></noscript>" : text,
				type,
			]) as Document;
		});
		const html = '<!doctype html><link rel="preconnect" href="https://x.example"><p>Hi</p>';
		const { fake, host, browser } = await opened();
		fake.contents.set("hinted.html", html);
		browser.reveal("hinted.html");
		await settle();
		expect(host.querySelector(".files-preview-head h2")?.textContent).toBe("hinted.html");
		expect(visibleText(host.querySelector(".files-page-view .files-note"))).toBe(
			"This page can't be shown live, so its source is shown.",
		);
		expect(host.querySelector(".files-page-source")?.textContent).toBe(html);
		expect(host.querySelector(".files-preview iframe")).toBeNull();
		expect(host.querySelector(".files-page-toggle")).toBeNull();
		expect(host.querySelector(".files-preview-head [aria-label^='Show']")).toBeNull();
	});

	it("opens what a folder link names: a file in its folder with its preview, a folder, or says it isn't there", async () => {
		const { fake, host, browser } = await opened();
		fake.folders.add("designs");
		fake.contents.set("designs/sales.html", "<p>Sales</p>");
		browser.reveal("designs/sales.html");
		await settle();
		expect(fake.client.read).toHaveBeenLastCalledWith("designs/sales.html", expect.any(AbortSignal));
		expect(host.querySelector(".storage-title")?.textContent).toBe("designs");
		expect(rows(host)).toEqual(["sales.html"]);
		expect(host.querySelector(".files-row.is-open .files-name")?.textContent).toBe("sales.html");
		expect(host.querySelector(".files-preview-head h2")?.textContent).toBe("sales.html");
		expect(host.querySelector<HTMLIFrameElement>(".files-page-frame")?.hidden).toBe(false);
		// A folder opens in the list.
		browser.reveal("notes");
		await settle();
		expect(host.querySelector(".storage-title")?.textContent).toBe("notes");
		expect(viewerOpen(host)).toBe(false);
		// From Recents too, back in Documents; a file at the top opens there.
		browser.showRecents();
		await settle();
		browser.reveal("readme.txt");
		await settle();
		expect(host.querySelector<HTMLElement>(".storage-recents")?.hidden).toBe(true);
		expect(host.querySelector(".storage-title")?.textContent).toBe("Documents");
		expect(host.querySelector(".files-text")?.textContent).toBe("Hello.");
		// Something that isn't there is said so, and nothing else changes.
		browser.reveal("designs/gone.html");
		await settle();
		expect(status(host)).toBe("gone.html could not be found in the Company File.");
		expect(viewerOpen(host)).toBe(false);
		expect(host.querySelector(".storage-title")?.textContent).toBe("Documents");
	});

	it("opens the very version an email carries, from an older page of its history, or says that it is gone", async () => {
		const { fake, host, browser } = await opened();
		const version = (n: number, text: string | null): CloudMemberFolderPathHistory["items"][number] => ({
			version: id(n),
			seq: n,
			op: text === null ? "delete" : "write",
			kind: "file",
			path: "sales/offer.txt",
			at,
			by: { kind: "agent", staffAgentId: agent },
			from: null,
			to: null,
			file: text === null ? null : file(text),
			target: null,
		});
		fake.client.pathHistory.mockImplementation(async (_path: string, before?: string | null) =>
			before === id(212)
				? { asOfSeq: 4, items: [version(211, "the version in the email")], next: null }
				: { asOfSeq: 4, items: [version(213, "changed since"), version(212, null)], next: id(212) },
		);
		browser.reveal("sales/offer.txt", id(211));
		await settle();
		expect(fake.client.pathHistory.mock.calls.map((call) => call.slice(0, 2))).toEqual([
			["sales/offer.txt", null],
			["sales/offer.txt", id(212)],
		]);
		expect(fake.client.read).not.toHaveBeenCalledWith("sales/offer.txt", expect.anything());
		expect(host.querySelector(".files-preview-head h2")?.textContent).toBe("offer.txt");
		expect(host.querySelector(".files-text")?.textContent).toBe("the version in the email");
		expect(visibleText(host.querySelector(".files-note"))).toMatch(/^The version in the email, from /);
		await click(action(host, "Download"));
		expect(fake.client.readFilePieces.mock.calls.at(-1)?.[0]).toEqual(file("the version in the email"));
		for (const gone of [id(210), id(212)]) {
			browser.reveal("sales/offer.txt", gone);
			await settle();
			expect(status(host)).toBe("The version of offer.txt in the email is no longer in the company folder.");
			expect(viewerOpen(host)).toBe(false);
		}
	});

	it("shows an earlier version of a page as it was, not as the folder has it now", async () => {
		const { fake, host, browser } = await opened();
		fake.contents.set("page.html", "<p>Now</p>");
		fake.client.pathHistory.mockResolvedValue({
			asOfSeq: 4,
			items: [
				{
					version: id(201),
					seq: 2,
					op: "write",
					kind: "file",
					path: "page.html",
					at,
					by: { kind: "platform" },
					from: null,
					to: null,
					file: file("<p>Then</p>"),
					target: null,
				},
			],
			next: null,
		});
		browser.reveal("page.html", id(201));
		await settle();
		const handed = async (frame: HTMLIFrameElement) => {
			const send = vi.spyOn(frame.contentWindow!, "postMessage");
			ready(frame);
			frame.dispatchEvent(new Event("load"));
			await settle();
			return (send.mock.calls[0]?.[0] as { html: string } | undefined)?.html;
		};
		const small = await handed(host.querySelector<HTMLIFrameElement>("iframe.files-page-frame")!);
		expect(small).toContain("Then");
		expect(small).not.toContain("Now");
		await click(host.querySelector('.files-preview-head [aria-label="Show page.html large"]'));
		const large = await handed(document.querySelector<HTMLIFrameElement>("dialog iframe.page-preview-frame")!);
		expect(large).toContain("Then");
		expect(large).not.toContain("Now");
	});

	it("opens a folder link in a document it shows, here", async () => {
		const { fake, host } = await opened();
		fake.contents.set(
			"notes/plan.md",
			"# Plan\n\nSee [the log](folder:notes/log.txt) and [nothing](folder:../log.txt).",
		);
		await click(row(host, "notes"));
		await click(row(host, "plan.md"));
		const links = [...host.querySelectorAll<HTMLButtonElement>(".files-doc .folder-link")];
		expect(links.map((link) => link.dataset.folderPath)).toEqual(["notes/log.txt"]);
		const outside = vi.fn();
		document.body.addEventListener("click", outside);
		await click(links[0]);
		expect(host.querySelector(".files-preview-head h2")?.textContent).toBe("log.txt");
		expect(host.querySelector(".files-text")?.textContent).toBe("line one");
		// The click was answered here: an app listening above sees it as handled.
		expect(outside.mock.calls[0]?.[0].defaultPrevented).toBe(true);
		document.body.removeEventListener("click", outside);
	});

	it("opens a file in its own window over the page, focused once input is enabled, and closes it", async () => {
		vi.useFakeTimers();
		const { fake, src, host, browser } = await opened();
		const viewer = host.querySelector<HTMLDialogElement>("dialog.storage-viewer")!;
		expect(viewer.open).toBe(false);
		expect(viewer.contains(host.querySelector(".files-preview"))).toBe(true);
		await click(row(host, "readme.txt"));
		expect(viewer.open).toBe(true);
		expect(viewer.getAttribute("aria-label")).toBe("readme.txt");
		expect(host.querySelector<HTMLElement>(".files-root")?.inert).toBe(false);
		expect(document.activeElement).toBe(viewer);
		// A refresh redraws it in place.
		fake.contents.set("readme.txt", "Changed while reading.");
		fake.bump(5);
		fake.changes.push({
			asOfSeq: 5,
			resync: false,
			events: [{ kind: "authority", seq: 5 }],
			next: { afterSeq: 5, cursor: null },
			more: false,
		});
		src.hint(5);
		await vi.advanceTimersByTimeAsync(1100);
		await settle();
		expect(viewer.open).toBe(true);
		expect(viewer.querySelector(".files-text")?.textContent).toBe("Changed while reading.");
		// Escape is the window's: it closes, Settings under it never sees it, and focus goes back to the file's row.
		const pressed = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
		viewer.dispatchEvent(pressed);
		expect(pressed.defaultPrevented).toBe(true);
		expect(viewer.open).toBe(false);
		expect(viewerOpen(host)).toBe(false);
		expect(document.activeElement).toBe(row(host, "readme.txt"));
		// From Recents too; a click beside the window closes it.
		browser.showRecents();
		await settle();
		await click(host.querySelector(".storage-recents button.folder-history-path"));
		expect(viewer.open).toBe(true);
		expect(viewer.querySelector(".files-text")?.textContent).toBe("line one");
		viewer.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(viewer.open).toBe(false);
		// The window's own close button closes it too.
		await click(row(host, "log.txt"));
		expect(viewer.open).toBe(true);
		await click(viewer.querySelector('.files-preview-head [aria-label="Close log.txt"]'));
		expect(viewer.open).toBe(false);
		browser.dispose();
		expect(viewer.open).toBe(false);
	});

	it("opens the file window at once while the file is read, and fades the file in", async () => {
		const { fake, host } = await opened();
		const viewer = host.querySelector<HTMLDialogElement>("dialog.storage-viewer")!;
		let read!: () => void;
		const reading = fake.client.readFile.getMockImplementation()!;
		fake.client.readFile.mockImplementationOnce(async (...args) => {
			await new Promise<void>((resolve) => {
				read = resolve;
			});
			return reading(...args);
		});
		row(host, "readme.txt")!.click();
		await settle();
		// The window is there before the read answers: the file's name, and lines where its content comes.
		expect(viewer.open).toBe(true);
		expect(viewer.querySelector(".files-preview-head h2")?.textContent).toBe("readme.txt");
		expect(viewer.querySelector(".skeleton-lines")).not.toBeNull();
		expect(host.querySelector<HTMLElement>(".files-preview")?.inert).toBe(true);
		// Focus waits on the window while the file is read, so Escape is the window's, not Settings'.
		expect(document.activeElement).toBe(viewer);
		read();
		await settle();
		expect(viewer.querySelector(".skeleton-lines")).toBeNull();
		expect(viewer.querySelector(".files-text")?.textContent).toBe("Hello.");
		expect(viewer.querySelector(".files-preview-body")?.classList.contains("is-arriving")).toBe(true);
		// History draws in the same window with no fade.
		await click(action(host, "History"));
		expect(viewer.querySelector(".is-arriving")).toBeNull();
		// A read that fails takes the waiting window away again and says so under the list.
		await click(viewer.querySelector('.files-preview-head [aria-label^="Close"]'));
		fake.client.readFile.mockRejectedValueOnce(new Error("lost"));
		await click(row(host, "readme.txt"));
		expect(viewer.open).toBe(false);
		expect(viewerOpen(host)).toBe(false);
		expect(status(host)).toContain("could not be read");
	});

	it("grows the file window out of its file and lets it shrink back before it closes", async () => {
		const { host } = await opened();
		const viewer = host.querySelector<HTMLDialogElement>("dialog.storage-viewer")!;
		/** Each animation the window plays, finished by hand. */
		const played: { keyframes: Keyframe[]; options: KeyframeAnimationOptions; finish(): void; cancel: () => void }[] =
			[];
		viewer.animate = vi.fn((keyframes: Keyframe[], options: KeyframeAnimationOptions) => {
			let finish!: () => void;
			let fail!: (error: Error) => void;
			const finished = new Promise<void>((resolve, reject) => {
				finish = resolve;
				fail = reject;
			});
			finished.catch(() => {});
			const each = { keyframes, options, finish, cancel: vi.fn(() => fail(new Error("cancelled"))) };
			played.push(each);
			return { finished, cancel: each.cancel } as unknown as Animation;
		}) as unknown as typeof viewer.animate;
		await click(row(host, "readme.txt"));
		// It opens growing (the window and its backdrop), from the file's icon or, with no layout, rising in place.
		expect(played.map((each) => each.options.direction ?? "normal")).toEqual(["normal", "normal"]);
		expect(played[0]!.keyframes[0]!.transform).toBe("translateY(10px) scale(0.96)");
		expect(played[1]!.options.pseudoElement).toBe("::backdrop");
		played.splice(0);
		const pressed = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
		viewer.dispatchEvent(pressed);
		// It goes back the way it came, still open and showing the file, out of reach, until the motion ends.
		expect(played.map((each) => each.options.direction)).toEqual(["reverse", "reverse"]);
		expect(viewer.open).toBe(true);
		expect(viewer.querySelector(".files-text")?.textContent).toBe("Hello.");
		expect(host.querySelector<HTMLElement>(".files-preview")?.inert).toBe(true);
		// Escape again while it goes changes nothing.
		viewer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		expect(played).toHaveLength(2);
		for (const each of played) each.finish();
		await settle();
		expect(viewer.open).toBe(false);
		expect(viewer.querySelector(".files-text")).toBeNull();
		expect(document.activeElement).toBe(row(host, "readme.txt"));
		// The shrink held its end only until the window closed: it is dropped, so nothing stays on the window.
		for (const each of played) expect(each.cancel).toHaveBeenCalled();
		// Under reduced motion it opens with no motion at all, and nothing earlier lingers.
		vi.stubGlobal("matchMedia", (query: string) => ({
			matches: query.includes("reduce"),
			addEventListener() {},
			removeEventListener() {},
		}));
		played.splice(0);
		await click(row(host, "readme.txt"));
		expect(viewer.open).toBe(true);
		expect(played).toHaveLength(0);
		await click(viewer.querySelector('.files-preview-head [aria-label="Close readme.txt"]'));
		expect(viewer.open).toBe(false);
		vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
		// Opened again while it goes, it stays open with the new file.
		await click(row(host, "readme.txt"));
		played.splice(0);
		viewer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		expect(viewer.open).toBe(true);
		const leaving = [...played];
		// A folder link revealed meanwhile (the list itself is out of reach under the window).
		await click(row(host, "logo.png"));
		expect(viewer.getAttribute("aria-label")).toBe("logo.png");
		for (const each of leaving) expect(each.cancel).toHaveBeenCalled();
		for (const each of leaving) each.finish();
		await settle();
		expect(viewer.open).toBe(true);
		expect(host.querySelector<HTMLElement>(".files-preview")?.inert).toBe(false);
		expect(viewer.contains(host.querySelector(".files-status"))).toBe(true);
	});

	it("rests the file window while an action runs and says what failed inside it, back under the list once closed", async () => {
		const { fake, host } = await opened();
		const viewer = host.querySelector<HTMLDialogElement>("dialog.storage-viewer")!;
		const preview = host.querySelector<HTMLElement>(".files-preview")!;
		await click(row(host, "readme.txt"));
		expect(viewer.open).toBe(true);
		let fail!: (error: Error) => void;
		fake.client.readFilePieces.mockImplementationOnce(
			() =>
				new Promise<void>((_, reject) => {
					fail = reject;
				}),
		);
		const download = action(host, "Download")!;
		download.focus();
		download.click();
		// A modal window is not made inert by the list's root, so its content rests on its own; focus stays in it.
		expect(preview.inert).toBe(true);
		expect(document.activeElement).toBe(viewer);
		// Escape while it runs is the window's and closes nothing.
		const early = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
		viewer.dispatchEvent(early);
		expect(early.defaultPrevented).toBe(true);
		expect(viewer.open).toBe(true);
		fail(new Error("lost"));
		await settle();
		expect(preview.inert).toBe(false);
		// What failed shows in the window, with Try again in reach, and focus is back on Download.
		const said = viewer.querySelector(".files-status");
		expect(visibleText(said)).toContain("The Company File could not be read just now.");
		expect(said?.querySelector("button")?.textContent).toBe("Try again");
		expect(document.activeElement).toBe(download);
		// Try again, pressed in the window, goes as the retry starts: focus waits on the window, so Escape stays its own.
		// The retry reads the folder again.
		let hold!: () => void;
		const listed = fake.client.list.getMockImplementation()!;
		fake.client.list.mockImplementationOnce(async (...args) => {
			await new Promise<void>((resolve) => {
				hold = resolve;
			});
			return listed(...args);
		});
		const retry = said!.querySelector<HTMLButtonElement>("button")!;
		retry.focus();
		retry.click();
		expect(retry.isConnected).toBe(false);
		expect(document.activeElement).toBe(viewer);
		const waiting = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
		viewer.dispatchEvent(waiting);
		expect(waiting.defaultPrevented).toBe(true);
		expect(viewer.open).toBe(true);
		hold();
		await settle();
		expect(preview.inert).toBe(false);
		expect(viewer.open).toBe(true);
		await click(viewer.querySelector('.files-preview-head [aria-label="Close readme.txt"]'));
		expect(viewer.contains(host.querySelector(".files-status"))).toBe(false);
		expect(host.querySelector(".files-retries")?.nextElementSibling).toBe(host.querySelector(".files-root"));
	});

	it("shows a path's history with who and when, a file's and a link's versions, and an earlier one in place of the latest", async () => {
		const { fake, host } = await opened();
		await click(row(host, "readme.txt"));
		await click(action(host, "History"));
		expect(fake.client.pathHistory).toHaveBeenCalledWith("readme.txt", null, 50, expect.any(AbortSignal));
		const lines = [...host.querySelectorAll(".folder-history-row")].map((line) => visibleText(line));
		expect(lines[0]).toContain("Changed");
		expect(lines[0]).toContain("Scout");
		expect(lines[1]).toContain("Moved here from drafts/plan.md");
		expect(lines[1]).toContain("You");
		expect(lines[2]).toContain("Link to notes/plan.md");
		// Every version is viewed; every one but the newest, which the path holds now, is restored.
		expect(
			[...host.querySelectorAll(".folder-history-row")].map((line) =>
				[...line.querySelectorAll("button")].map((button) => button.textContent),
			),
		).toEqual([["View"], ["View", "Restore"], ["View", "Restore"]]);
		expect(restoreButtons(host)[1]?.getAttribute("aria-label")).toMatch(/^Restore the version from /);
		await click(host.querySelector(".folder-history-row button"));
		expect(visibleText(host.querySelector(".files-note"))).toContain("An earlier version");
		expect(host.querySelector(".files-text")?.textContent).toBe("old text, longer");
		await click(action(host, "Show the latest"));
		expect(host.querySelector(".files-note")).toBeNull();
		expect(host.querySelector(".files-text")?.textContent).toBe("Hello.");
		// A link's version holds its target and no bytes: its view shows the target and reads nothing.
		const reads = fake.client.readFile.mock.calls.length;
		await click(action(host, "History"));
		await click(host.querySelectorAll(".folder-history-row")[2]?.querySelector("button"));
		expect(visibleText(host.querySelector(".files-note"))).toContain("An earlier version");
		expect(visibleText(host.querySelector(".files-link-target"))).toBe("Link to notes/plan.md");
		expect(action(host, "Download")).toBeUndefined();
		expect(fake.client.readFile).toHaveBeenCalledTimes(reads);
	});

	it("shows the company's recent changes in Recents and opens a changed file or link from them", async () => {
		const { fake, host } = await opened();
		fake.links.set("notes/latest", "plan.md");
		await click(host.querySelector('.files-section[data-section="recents"]'));
		expect(fake.client.history).toHaveBeenCalledWith(null, 20, expect.any(AbortSignal));
		const sets = [...host.querySelectorAll(".folder-history-row")].map((line) => visibleText(line));
		expect(sets[0]).toContain("Bo");
		expect(sets[0]).toContain("and more");
		expect(sets[1]).toContain("Qorpera");
		const gone = [...host.querySelectorAll("span.folder-history-path.is-gone")].map((path) => path.textContent);
		expect(gone).toEqual(["old.txt"]);
		const changed = [...host.querySelectorAll("button.folder-history-path")].map((path) => path.textContent);
		expect(changed).toEqual(["notes/log.txt", "notes/latest"]);
		await click(host.querySelector("button.folder-history-path"));
		expect(rows(host)).toEqual(["latest", "log.txt", "plan.md"]);
		expect(host.querySelector(".files-text")?.textContent).toBe("line one");
		await click(host.querySelector('.files-section[data-section="recents"]'));
		await click(host.querySelectorAll("button.folder-history-path")[1]);
		expect(host.querySelector(".files-preview-head h2")?.textContent).toBe("latest");
		expect(visibleText(host.querySelector(".files-link-target"))).toBe("Link to plan.md");
	});

	it("restores a link's earlier version as a link at the version there now, over a file or a link", async () => {
		const { fake, host } = await opened();
		await click(row(host, "readme.txt"));
		await click(action(host, "History"));
		await click(restoreButtons(host)[2]);
		await settle();
		expect(fake.client.commit).toHaveBeenCalledTimes(1);
		const [key, units] = fake.client.commit.mock.calls[0]!;
		expect(key).toMatch(/^web:folder-restore:[0-9a-f-]{36}$/);
		// Over a file: the file's version.
		expect(units).toEqual([{ op: "symlink", path: "readme.txt", target: "notes/plan.md", expectedVersion: id(101) }]);
		expect(status(host)).toBe("Restored readme.txt.");
		expect(host.querySelector(".files-note")).toBeNull();
		expect(visibleText(host.querySelector(".files-link-target"))).toBe("Link to notes/plan.md");
		// Over a link: the link's version.
		fake.links.set("notes/latest", "../readme.txt");
		await click(row(host, "notes"));
		await click(row(host, "latest"));
		await click(action(host, "History"));
		await click(restoreButtons(host)[2]);
		await settle();
		expect(fake.client.commit.mock.calls[1]?.[0]).not.toBe(key);
		expect(fake.client.commit.mock.calls[1]?.[1]).toEqual([
			{ op: "symlink", path: "notes/latest", target: "notes/plan.md", expectedVersion: id(107) },
		]);
		expect(visibleText(host.querySelector(".files-link-target"))).toBe("Link to notes/plan.md");
	});

	it("restores a file's earlier version over a link as a write of its reference at the link's version", async () => {
		const { fake, host } = await opened();
		fake.links.set("notes/latest", "../readme.txt");
		await click(row(host, "notes"));
		await click(row(host, "latest"));
		await click(action(host, "History"));
		await click(restoreButtons(host)[1]);
		await settle();
		expect(fake.client.commit.mock.calls[0]?.[1]).toEqual([
			{ op: "write", path: "notes/latest", file: file("older"), expectedVersion: id(107) },
		]);
		expect(status(host)).toBe("Restored latest.");
		expect(host.querySelector(".files-text")?.textContent).toBe("older");
		expect(host.querySelector(".files-link-target")).toBeNull();
	});

	it("says why a restore was not saved, sends a lost one again as the same change set, and leaves a folder alone", async () => {
		const { fake, host } = await opened();
		await click(row(host, "readme.txt"));
		await click(action(host, "History"));
		const unit: CloudMemberFolderUnit = {
			op: "write",
			path: "readme.txt",
			file: file("older"),
			expectedVersion: id(101),
		};
		fake.client.commit.mockResolvedValueOnce(answer(unit, "conflict", "version_changed"));
		await click(restoreButtons(host)[1]);
		await settle();
		expect(status(host)).toBe("readme.txt changed in the meantime, so it was not restored.");
		// The history is read again, to restore from what is there now.
		expect(fake.client.pathHistory).toHaveBeenCalledTimes(2);
		expect(host.querySelector(".folder-history")).not.toBeNull();
		fake.client.commit.mockResolvedValueOnce(answer(unit, "denied", "access_denied"));
		await click(restoreButtons(host)[1]);
		await settle();
		expect(status(host)).toBe("You may not change readme.txt.");
		fake.client.commit.mockResolvedValueOnce(
			answer(unit, "refused", "invalid", [{ line: 2, key: "name", code: "required", message: "name is required" }]),
		);
		await click(restoreButtons(host)[1]);
		await settle();
		expect(status(host)).toBe("readme.txt could not be restored: name is required.");
		expect(fake.contents.get("readme.txt")).toBe("Hello.");
		fake.client.commit.mockRejectedValueOnce(new Error("The answer was lost"));
		await click(restoreButtons(host)[1]);
		await settle();
		expect(retries(host)).toBe("readme.txt could not be restored just now.Try again");
		await click(host.querySelector(".files-retries button"));
		await settle();
		const [lost, again] = fake.client.commit.mock.calls.slice(-2);
		expect(again?.[0]).toBe(lost?.[0]);
		expect(again?.[1]).toEqual(lost?.[1]);
		expect(again?.[1]).toEqual([unit]);
		expect(status(host)).toBe("Restored readme.txt.");
		expect(retries(host)).toBe("");
		expect(host.querySelector(".files-text")?.textContent).toBe("older");
		// A folder at the path now is never replaced: nothing is sent.
		await click(action(host, "History"));
		fake.contents.delete("readme.txt");
		fake.folders.add("readme.txt");
		const sent = fake.client.commit.mock.calls.length;
		await click(restoreButtons(host)[2]);
		await settle();
		expect(status(host)).toBe("readme.txt is a folder now, so this version can't be restored.");
		expect(fake.client.commit).toHaveBeenCalledTimes(sent);
	});

	it("keeps a lost restore's Try again through the hint and the poll, and sends it again from Restore too", async () => {
		vi.useFakeTimers();
		const { fake, src, host } = await opened();
		await click(row(host, "readme.txt"));
		await click(action(host, "History"));
		// The core saves the restore, and its answer is lost on the way back.
		const save = fake.client.commit.getMockImplementation()!;
		fake.client.commit.mockImplementationOnce(async (...args) => {
			await save(...args);
			throw new Error("The answer was lost");
		});
		await click(restoreButtons(host)[1]);
		await settle();
		expect(fake.contents.get("readme.txt")).toBe("older");
		const lost = "readme.txt could not be restored just now.Try again";
		expect(retries(host)).toBe(lost);
		// The restore's own hint, and the slow poll after it, each sync and say nothing; the Try again stays.
		fake.bump(5);
		fake.changes.push({
			asOfSeq: 5,
			resync: false,
			events: [
				{
					kind: "change_set",
					seq: 5,
					commitId: id(301),
					at,
					by: { kind: "member", userId: me },
					changes: [
						{
							unitNo: 1,
							op: "write",
							kind: "file",
							path: "readme.txt",
							version: id(108),
							priorVersion: id(101),
							updatedAt: at,
							file: file("older"),
							target: null,
						},
					],
				},
			],
			next: { afterSeq: 5, cursor: null },
			more: false,
		});
		src.hint(5);
		await vi.advanceTimersByTimeAsync(1100);
		await settle();
		expect(fake.client.changes).toHaveBeenCalledTimes(1);
		expect(host.querySelector(".files-text")?.textContent).toBe("older");
		expect(status(host)).toBe("");
		expect(retries(host)).toBe(lost);
		await vi.advanceTimersByTimeAsync(61_000);
		await settle();
		expect(fake.client.changes).toHaveBeenCalledTimes(2);
		expect(retries(host)).toBe(lost);
		// Restore on the same version sends the lost change set again, which the core answers once.
		await click(action(host, "History"));
		await click(restoreButtons(host)[1]);
		await settle();
		const [first, again] = fake.client.commit.mock.calls;
		expect(fake.client.commit).toHaveBeenCalledTimes(2);
		expect(again?.[0]).toBe(first?.[0]);
		expect(again?.[1]).toEqual(first?.[1]);
		expect(status(host)).toBe("Restored readme.txt.");
		expect(retries(host)).toBe("");
	});

	it("follows the hint from the feed: redraws the folder it touched and the open file", async () => {
		vi.useFakeTimers();
		const { fake, src, host } = await opened();
		await click(row(host, "readme.txt"));
		fake.contents.set("readme.txt", "Hello again.");
		fake.contents.set("new.txt", "New.");
		fake.bump(5);
		fake.changes.push({
			asOfSeq: 5,
			resync: false,
			events: [
				{
					kind: "change_set",
					seq: 5,
					commitId: id(300),
					at,
					by: { kind: "agent", staffAgentId: agent },
					changes: [
						{
							unitNo: 1,
							op: "write",
							kind: "file",
							path: "readme.txt",
							version: id(105),
							priorVersion: null,
							updatedAt: at,
							file: file("Hello again."),
							target: null,
						},
						{
							unitNo: 2,
							op: "write",
							kind: "file",
							path: "new.txt",
							version: id(106),
							priorVersion: null,
							updatedAt: at,
							file: file("New."),
							target: null,
						},
					],
				},
			],
			next: { afterSeq: 5, cursor: null },
			more: false,
		});
		const listsBefore = fake.client.list.mock.calls.length;
		src.hint(5);
		src.hint(5);
		await vi.advanceTimersByTimeAsync(1100);
		await settle();
		expect(fake.client.changes).toHaveBeenCalledTimes(1);
		expect(fake.client.changes).toHaveBeenCalledWith({ afterSeq: 4, cursor: null }, 200, expect.any(AbortSignal));
		expect(fake.client.list.mock.calls.length).toBe(listsBefore + 1);
		expect(rows(host)).toContain("new.txt");
		expect(host.querySelector(".files-text")?.textContent).toBe("Hello again.");
		// The next sync starts where this one ended.
		src.hint(6);
		await vi.advanceTimersByTimeAsync(1100);
		expect(fake.client.changes).toHaveBeenLastCalledWith({ afterSeq: 5, cursor: null }, 200, expect.any(AbortSignal));
	});

	it("reads the folder again after an authority change or a feed that can't be continued", async () => {
		vi.useFakeTimers();
		const { fake, src } = await opened();
		fake.changes.push({
			asOfSeq: 5,
			resync: false,
			events: [{ kind: "authority", seq: 5 }],
			next: { afterSeq: 5, cursor: null },
			more: false,
		});
		const before = fake.client.list.mock.calls.length;
		src.hint(5);
		await vi.advanceTimersByTimeAsync(1100);
		await settle();
		expect(fake.client.list.mock.calls.length).toBe(before + 1);
		fake.changes.push({ asOfSeq: 5, resync: true, events: [], next: null, more: false });
		src.hint(5);
		await vi.advanceTimersByTimeAsync(1100);
		await settle();
		expect(fake.client.list.mock.calls.length).toBe(before + 2);
	});

	it("downloads a file as the pieces it is read in, handed to the browser as one file", async () => {
		const { fake, host } = await opened();
		const saved: { name: string; href: string }[] = [];
		vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
			saved.push({ name: this.download, href: this.href });
		});
		await click(row(host, "readme.txt"));
		await click(action(host, "Download"));
		expect(fake.client.readFilePieces).toHaveBeenCalledWith(
			file("Hello."),
			expect.any(AbortSignal),
			expect.any(Function),
		);
		expect(saved).toEqual([{ name: "readme.txt", href: "blob:fixture-picture" }]);
		const handed = vi.mocked(URL.createObjectURL).mock.calls.at(-1)![0] as Blob;
		expect(handed.size).toBe(6);
		// Handed over, the file is ready: the page cannot know when the browser has saved it, so it says no more.
		expect(status(host)).toBe("readme.txt is ready: your browser saves it in your downloads.");
		// The line's words are taken when it is said: in Danish, once the language is Danish.
		setLanguagePreference("da");
		try {
			await click(action(host, "Download"));
			expect(status(host)).toBe("readme.txt er klar: din browser gemmer den i dine overførsler.");
		} finally {
			setLanguagePreference("system");
		}
		// A file of 20 MiB arrives as five pieces: the line says how far it is, and the browser gets one Blob of them.
		const MIB = 1024 * 1024;
		const big = { ...entry("big/site.zip", "x"), file: { ...file("x"), bytes: 20 * MIB } };
		fake.client.list.mockResolvedValueOnce({ asOfSeq: 4, entries: [big], next: null });
		const said: string[] = [];
		fake.client.readFilePieces.mockImplementationOnce(async (_reference, _signal, onPiece) => {
			for (let index = 0; index < 5; index++) {
				onPiece(new Uint8Array(4 * MIB).fill(index + 1), index, 5);
				said.push(status(host));
				await Promise.resolve();
			}
		});
		await click(row(host, "big"));
		await click(row(host, "site.zip"));
		await click(action(host, "Download"));
		expect(said).toEqual([20, 40, 60, 80, 100].map((percent) => `Getting site.zip…${percent}%`));
		expect(saved.at(-1)).toEqual({ name: "site.zip", href: "blob:fixture-picture" });
		const whole = vi.mocked(URL.createObjectURL).mock.calls.at(-1)![0] as Blob;
		expect(whole.size).toBe(20 * MIB);
		// The pieces are in their order: the second ends and the third begins at 8 MiB (jsdom's Blob has no arrayBuffer()).
		const seam = await new Promise<Uint8Array>((resolve, reject) => {
			const reader = new FileReader();
			reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
			reader.onerror = () => reject(reader.error);
			reader.readAsArrayBuffer(whole.slice(8 * MIB - 1, 8 * MIB + 1));
		});
		expect(seam).toEqual(Uint8Array.of(2, 3));
		expect(status(host)).toBe("site.zip is ready: your browser saves it in your downloads.");
		expect(fake.client.readFile).toHaveBeenCalledTimes(1);
	});

	describe("a PDF", () => {
		beforeEach(() => void vi.stubGlobal("Blob", NodeBlob));
		afterEach(() => void vi.unstubAllGlobals());
		const view = (host: HTMLElement) => host.querySelector<HTMLElement>(".files-preview-body > .pdf-view");
		const said = (host: HTMLElement) => visibleText(view(host)?.querySelector(".pdf-view-line"));
		const tools = (host: HTMLElement) => ["Download", "History"].map((label) => action(host, label) !== undefined);
		async function revealed(path: string, text = "%PDF-1.7") {
			const all = await opened();
			all.fake.contents.set(path, text);
			all.browser.reveal(path);
			await settle();
			return all;
		}

		it("is shown in its window, with Download and History, as the version on screen has it", async () => {
			const { fake, host, browser } = await revealed("Offer.PDF", "%PDF-1.7 latest");
			expect(view(host)?.querySelector("iframe")?.getAttribute("sandbox")).toBe("allow-scripts");
			expect(tools(host)).toEqual([true, true]);
			expect(fake.client.readFilePieces.mock.calls.at(-1)?.[0]).toEqual(file("%PDF-1.7 latest"));
			await click(action(host, "History"));
			expect(view(host)).toBeNull();
			const { items } = await fake.client.pathHistory("Offer.PDF");
			fake.client.pathHistory.mockResolvedValue({
				asOfSeq: 4,
				items: [{ ...items[0]!, file: file("%PDF-1.7 older") }],
				next: null,
			});
			await click(host.querySelector('.files-preview-head [aria-label^="Close"]'));
			browser.reveal("Offer.PDF");
			await settle();
			await click(action(host, "History"));
			await click(host.querySelector(".folder-history-row button"));
			expect(visibleText(host.querySelector(".files-note"))).toContain("An earlier version");
			expect(fake.client.readFilePieces.mock.calls.at(-1)?.[0]).toEqual(file("%PDF-1.7 older"));
		});

		it("has its window at once, which closes and gives way while the file is still read", async () => {
			const all = await opened();
			const { fake, host } = all;
			const signals: AbortSignal[] = [];
			fake.client.readFilePieces.mockImplementation((_file, signal) => {
				signals.push(signal);
				return new Promise(() => undefined);
			});
			fake.contents.set("slow.pdf", "%PDF-1.7");
			fake.contents.set("other.pdf", "%PDF-1.7");
			all.browser.reveal("slow.pdf");
			await settle();
			expect([said(host), tools(host)]).toEqual(["Opening the PDF…", [true, true]]);
			all.browser.reveal("other.pdf");
			await settle();
			expect(host.querySelector(".files-preview-head h2")?.textContent).toBe("other.pdf");
			expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
			await click(host.querySelector('.files-preview-head [aria-label="Close other.pdf"]'));
			expect(viewerOpen(host)).toBe(false);
			expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
			all.browser.reveal("readme.txt");
			await settle();
			expect(host.querySelector(".files-text")?.textContent).toBe("Hello.");
		});

		it("says in its window that it could not be read, and keeps Download and History", async () => {
			const { fake, host, browser } = await opened();
			fake.client.readFilePieces.mockRejectedValue(new Error("offline"));
			fake.contents.set("offer.pdf", "%PDF-1.7");
			browser.reveal("offer.pdf");
			await settle();
			expect(said(host)).toBe("The PDF could not be read just now. Close it and open it again, or download it.");
			expect([viewerOpen(host), ...tools(host)]).toEqual([true, true, true]);
		});

		it("only downloads when it is large", async () => {
			const { fake, host, browser } = await opened();
			const large = { ...file("%PDF-1.7"), bytes: 32 * 1024 * 1024 + 1 };
			fake.client.read.mockResolvedValue({ asOfSeq: 4, entry: { ...entry("large.pdf", "x"), file: large } });
			browser.reveal("large.pdf");
			await settle();
			expect([said(host), ...tools(host)]).toEqual([
				"This PDF is too large to show here. Download it to read it.",
				true,
				true,
			]);
			expect(fake.client.readFilePieces).not.toHaveBeenCalled();
		});
	});

	it("offers no download over 256 MiB, and says why", async () => {
		const { fake, host } = await opened();
		const huge = { ...entry("huge.zip", "x"), file: { ...file("x"), bytes: 257 * 1024 * 1024 } };
		fake.client.list.mockResolvedValueOnce({ asOfSeq: 4, entries: [huge], next: null });
		await click(row(host, "big"));
		await click(row(host, "huge.zip"));
		const actions = visibleText(host.querySelector(".files-preview-actions"));
		expect(actions).not.toContain("Download");
		expect(actions).toContain("too large to download here");
		expect(fake.client.readFile).not.toHaveBeenCalled();
		expect(fake.client.readFilePieces).not.toHaveBeenCalled();
	});

	it("follows again after a reset whose reload failed", async () => {
		vi.useFakeTimers();
		const { fake, src, host } = await opened();
		fake.changes.push({ asOfSeq: 5, resync: true, events: [], next: null, more: false });
		fake.client.list.mockRejectedValueOnce(new Error("offline"));
		src.hint(5);
		await vi.advanceTimersByTimeAsync(1100);
		await settle();
		expect(visibleText(host.querySelector(".files-status"))).toContain("could not be read just now");
		const lists = fake.client.list.mock.calls.length;
		src.hint(6);
		await vi.advanceTimersByTimeAsync(1100);
		await settle();
		expect(fake.client.list.mock.calls.length).toBe(lists + 1);
		expect(visibleText(host.querySelector(".files-status"))).toBe("");
	});

	it("goes to the nearest folder still there when the open one is deleted", async () => {
		vi.useFakeTimers();
		const { fake, src, host } = await opened();
		await click(row(host, "notes"));
		fake.folders.delete("notes");
		fake.contents.delete("notes/log.txt");
		fake.contents.delete("notes/plan.md");
		fake.changes.push({
			asOfSeq: 5,
			resync: false,
			events: [
				{
					kind: "change_set",
					seq: 5,
					commitId: id(301),
					at,
					by: { kind: "member", userId: other },
					changes: [
						{
							unitNo: 1,
							op: "delete",
							kind: "file",
							path: "notes/log.txt",
							version: id(107),
							priorVersion: null,
							updatedAt: null,
							file: null,
							target: null,
						},
					],
				},
			],
			next: { afterSeq: 5, cursor: null },
			more: false,
		});
		src.hint(5);
		await vi.advanceTimersByTimeAsync(1100);
		await settle();
		expect(rows(host)).toEqual(["big", "logo.png", "readme.txt"]);
	});

	it("reads the folder again rather than follow more than five pages", async () => {
		vi.useFakeTimers();
		const { fake, src } = await opened();
		for (let page = 0; page < 6; page++)
			fake.changes.push({
				asOfSeq: 20,
				resync: false,
				events: [],
				next: { afterSeq: 5 + page, cursor: null },
				more: true,
			});
		const lists = fake.client.list.mock.calls.length;
		src.hint(20);
		await vi.advanceTimersByTimeAsync(1100);
		await settle();
		expect(fake.client.changes).toHaveBeenCalledTimes(5);
		expect(fake.client.list.mock.calls.length).toBe(lists + 1);
	});

	it("says so when the folder can't be read, and tries again", async () => {
		const { fake, host } = await opened();
		fake.client.list.mockRejectedValueOnce(new Error("offline"));
		await click(row(host, "notes"));
		expect(visibleText(host.querySelector(".files-status"))).toContain("could not be read just now");
		await click(host.querySelector(".files-status button"));
		expect(visibleText(host.querySelector(".files-status"))).toBe("");
	});
});

describe("choose mode: Open's \"A file…\" on an agent's computer (20260930758000)", () => {
	it("picks one file, or the folder open, from the same rows; a file picked again is unpicked", async () => {
		const picks: (CompanyFolderPick | null)[] = [];
		const { host } = await opened({ choose: (pick) => picks.push(pick) });
		expect(rows(host)).toEqual(["big", "notes", "logo.png", "readme.txt"]);
		expect(host.classList.contains("is-choosing")).toBe(true);
		expect(picks.at(-1)).toBeNull();
		await click(row(host, "readme.txt"));
		expect(picks.at(-1)).toEqual({ path: "readme.txt", kind: "file" });
		expect(row(host, "readme.txt")?.getAttribute("aria-pressed")).toBe("true");
		expect(row(host, "readme.txt")?.closest(".files-row")?.classList.contains("is-open")).toBe(true);
		await click(row(host, "logo.png"));
		expect(picks.at(-1)).toEqual({ path: "logo.png", kind: "file" });
		expect(row(host, "readme.txt")?.getAttribute("aria-pressed")).toBe("false");
		await click(row(host, "logo.png"));
		expect(picks.at(-1)).toBeNull();
		// A folder's row opens it, as in Storage; the folder open is the pick until a file in it is.
		await click(row(host, "notes"));
		expect(rows(host)).toEqual(["log.txt", "plan.md"]);
		expect(picks.at(-1)).toEqual({ path: "notes", kind: "folder" });
		await click(row(host, "plan.md"));
		expect(picks.at(-1)).toEqual({ path: "notes/plan.md", kind: "file" });
		await click(host.querySelector("button.files-crumb"));
		expect(rows(host)).toEqual(["big", "notes", "logo.png", "readme.txt"]);
		expect(picks.at(-1)).toBeNull();
	});

	it("reaches nothing that changes the folder: no preview, history, Restore, download, Recents or code tools", async () => {
		const fake = folderFake(),
			src = source(fake),
			host = document.createElement("section");
		document.body.append(host);
		const codeDownloads = vi.fn();
		const browser = new CompanyFolderBrowser(host, { ...src.value, codeDownloads }, people, { choose: () => {} });
		disposers.push(() => browser.dispose());
		await browser.open();
		await settle();
		expect(host.querySelector("h1")).toBeNull();
		expect(host.querySelector(".files-head, .files-section")).toBeNull();
		await click(row(host, "readme.txt"));
		await click(row(host, "notes"));
		await click(row(host, "plan.md"));
		expect(host.querySelector<HTMLElement>(".files-preview")?.hidden).toBe(true);
		expect(host.querySelector(".storage-viewer, .files-preview-actions, .folder-history-row")).toBeNull();
		expect(codeDownloads).not.toHaveBeenCalled();
		for (const method of ["readFile", "readFilePieces", "pathHistory", "history", "commit"] as const)
			expect(fake.client[method], method).not.toHaveBeenCalled();
		const labels = [...host.querySelectorAll("button")].map((button) => button.textContent ?? "");
		for (const label of ["Restore", "Download", "Delete", "Rename", "Upload", "New folder", "Recent changes"])
			expect(
				labels.some((text) => text.includes(label)),
				label,
			).toBe(false);
		expect(host.querySelector("[draggable=true]")).toBeNull();
	});

	it("shows a link, and does not pick it", async () => {
		const fake = folderFake();
		fake.links.set("latest", "notes/plan.md");
		const picks: (CompanyFolderPick | null)[] = [];
		const src = source(fake),
			host = document.createElement("section");
		document.body.append(host);
		const browser = new CompanyFolderBrowser(host, src.value, people, { choose: (pick) => picks.push(pick) });
		disposers.push(() => browser.dispose());
		await browser.open();
		await settle();
		expect(rows(host)).toContain("latest");
		expect(row(host, "latest")?.matches(":disabled")).toBe(true);
		await click(row(host, "latest"));
		expect(picks.at(-1)).toBeNull();
	});

	async function dialog(fake = folderFake(), signal = new AbortController().signal) {
		const src = source(fake);
		const answer = chooseInCompanyFolder(src.value, signal);
		await settle();
		const el = document.querySelector<HTMLDialogElement>("dialog.folder-choose-dialog")!;
		const confirm = () =>
			[...el.querySelectorAll<HTMLButtonElement>(".folder-choose-actions button")].find(
				(button) => button.textContent === "Open on this computer",
			)!;
		const cancel = () =>
			[...el.querySelectorAll<HTMLButtonElement>(".folder-choose-actions button")].find(
				(button) => button.textContent === "Cancel",
			)!;
		const line = () => el.querySelector(".folder-choose-pick")?.textContent;
		return { el, answer, confirm, cancel, line, src };
	}

	it("answers the file picked, or the folder gone into, with one button; nothing until something is picked", async () => {
		const one = await dialog();
		expect(one.el.getAttribute("aria-label")).toBe("Choose a file or a folder");
		expect(one.confirm().disabled).toBe(true);
		expect(one.line()).toBe("Pick a file, or go into a folder to open it.");
		await click(row(one.el, "readme.txt"));
		expect(one.line()).toBe("Opens readme.txt.");
		expect(one.confirm().disabled).toBe(false);
		await click(one.confirm());
		await expect(one.answer).resolves.toBe("readme.txt");
		expect(document.querySelector("dialog.folder-choose-dialog")).toBeNull();
		const two = await dialog();
		await click(row(two.el, "notes"));
		expect(two.line()).toBe("Opens the folder notes.");
		await click(two.confirm());
		await expect(two.answer).resolves.toBe("notes");
	});

	it("Cancel, Escape and the window closing choose nothing", async () => {
		const one = await dialog();
		await click(row(one.el, "readme.txt"));
		await click(one.cancel());
		await expect(one.answer).resolves.toBeNull();
		const two = await dialog();
		await click(row(two.el, "readme.txt"));
		two.el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		await expect(two.answer).resolves.toBeNull();
		const window = new AbortController();
		const three = await dialog(folderFake(), window.signal);
		await click(row(three.el, "readme.txt"));
		window.abort();
		await expect(three.answer).resolves.toBeNull();
		expect(document.querySelector("dialog.folder-choose-dialog")).toBeNull();
	});

	it("says the folder's states in plain words: opening, empty, and a read that failed, with Try again", async () => {
		const fake = folderFake();
		fake.folders.add("empty");
		const first = deferred<void>();
		const list = fake.client.list.getMockImplementation()!;
		fake.client.list.mockImplementationOnce(async (...args) => {
			await first.promise;
			return list(...args);
		});
		const opening = await dialog(fake);
		expect(opening.line()).toBe("Opening Company File");
		expect(opening.confirm().disabled).toBe(true);
		first.resolve();
		await settle();
		expect(opening.line()).toBe("Pick a file, or go into a folder to open it.");
		await click(row(opening.el, "empty"));
		expect(visibleText(opening.el)).toContain("This folder is empty.");
		expect(opening.line()).toBe("Opens the folder empty.");
		await click(opening.cancel());
		const failing = folderFake();
		failing.client.list.mockRejectedValueOnce(new Error("offline"));
		const failed = await dialog(failing);
		expect(visibleText(failed.el)).toContain("The Company File could not be read just now.");
		expect(failed.confirm().disabled).toBe(true);
		const again = [...failed.el.querySelectorAll<HTMLButtonElement>("button")].find(
			(button) => button.textContent === "Try again",
		)!;
		await click(again);
		expect(rows(failed.el)).toEqual(["big", "notes", "logo.png", "readme.txt"]);
		await click(failed.cancel());
		await expect(failed.answer).resolves.toBeNull();
	});

	it("disposes an HTML preview AppFrame on close even before the iframe fires load", async () => {
		const fake = folderFake();
		fake.folders.add("designs");
		fake.contents.set("designs/sales.html", "<h1>Sales</h1>");
		const src = source(fake);
		const host = document.createElement("section");
		document.body.append(host);
		const browser = new CompanyFolderBrowser(host, src.value, people);
		disposers.push(() => browser.dispose());
		await browser.open();
		await settle();
		await click(row(host, "designs"));
		await click(row(host, "sales.html"));
		expect(host.querySelector("iframe.files-page-frame")).not.toBeNull();
		const disposeSpy = vi.spyOn(AppFrame.prototype, "dispose");
		await click(host.querySelector('.files-preview-head [aria-label="Close sales.html"]'));
		expect(disposeSpy).toHaveBeenCalledOnce();
		expect(host.querySelector("iframe.files-page-frame")).toBeNull();
	});

	it("runs background change-feed sync without setting inert on the list", async () => {
		vi.useFakeTimers();
		const fake = folderFake();
		const gate = deferred<CloudMemberFolderChangesPage>();
		fake.client.changes.mockImplementationOnce(() => gate.promise);
		const src = source(fake);
		const host = document.createElement("section");
		document.body.append(host);
		const browser = new CompanyFolderBrowser(host, src.value, people);
		disposers.push(() => browser.dispose());
		await browser.open();
		await settle();
		src.hint(5);
		await vi.advanceTimersByTimeAsync(1100);
		expect(fake.client.changes).toHaveBeenCalledTimes(1);
		expect(host.querySelector("[inert]")).toBeNull();
		expect([...host.children].every((el) => !(el as HTMLElement).inert)).toBe(true);
		gate.resolve({
			asOfSeq: 4,
			resync: false,
			events: [],
			next: { afterSeq: 4, cursor: null },
			more: false,
		});
		await settle();
	});

	it("pauses polling while document.hidden is true and resumes on visibilitychange", async () => {
		vi.useFakeTimers();
		let hidden = true;
		Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
		try {
			const fake = folderFake();
			const src = source(fake);
			const host = document.createElement("section");
			document.body.append(host);
			const browser = new CompanyFolderBrowser(host, src.value, people);
			disposers.push(() => browser.dispose());
			await browser.open();
			await settle();
			await vi.advanceTimersByTimeAsync(65_000);
			expect(fake.client.changes).not.toHaveBeenCalled();
			hidden = false;
			document.dispatchEvent(new Event("visibilitychange"));
			await vi.advanceTimersByTimeAsync(1100);
			expect(fake.client.changes).toHaveBeenCalledTimes(1);
		} finally {
			Reflect.deleteProperty(document, "hidden");
		}
	});

	it("paints cached folder listings immediately on reopen and navigation while revalidating in background", async () => {
		const fake = folderFake();
		const listingCache = new Map<string, CachedFolderListing>();
		const firstHost = document.createElement("section");
		document.body.append(firstHost);
		const firstSrc = source(fake);
		const first = new CompanyFolderBrowser(firstHost, firstSrc.value, people, { listingCache });
		disposers.push(() => first.dispose());
		await first.open();
		await click(row(firstHost, "notes"));
		expect(rows(firstHost)).toEqual(["log.txt", "plan.md"]);
		expect(listingCache.has("")).toBe(true);
		expect(listingCache.has("notes")).toBe(true);
		first.dispose();

		const pendingRoot = deferred<CloudMemberFolderListPage>();
		const pendingNotes = deferred<CloudMemberFolderListPage>();
		fake.client.list.mockReturnValueOnce(pendingRoot.promise).mockReturnValueOnce(pendingNotes.promise);

		const secondHost = document.createElement("section");
		document.body.append(secondHost);
		const secondSrc = source(fake);
		const second = new CompanyFolderBrowser(secondHost, secondSrc.value, people, { listingCache });
		disposers.push(() => second.dispose());
		await second.open();
		expect(secondHost.querySelector(".skeleton-list")).toBeNull();
		expect(rows(secondHost)).toEqual(["big", "notes", "logo.png", "readme.txt"]);

		pendingRoot.resolve({
			asOfSeq: 2,
			entries: [
				{
					path: "notes",
					kind: "folder",
					version: id(201),
					seq: 2,
					updatedAt: at,
					file: null,
					target: null,
				},
			],
			next: null,
		});
		await settle();
		expect(rows(secondHost)).toEqual(["notes"]);

		row(secondHost, "notes")!.click();
		await Promise.resolve();
		expect(rows(secondHost)).toEqual(["log.txt", "plan.md"]);
		pendingNotes.resolve({
			asOfSeq: 3,
			entries: [
				{
					path: "notes/plan.md",
					kind: "file",
					version: id(202),
					seq: 3,
					updatedAt: at,
					file: {
						fileSha256: "b".repeat(64),
						bytes: 12,
						executable: false,
						manifestSha256: "b".repeat(64),
						mediaType: "text/markdown",
					},
					target: null,
				},
				{
					path: "notes/extra.md",
					kind: "file",
					version: id(203),
					seq: 3,
					updatedAt: at,
					file: {
						fileSha256: "c".repeat(64),
						bytes: 12,
						executable: false,
						manifestSha256: "c".repeat(64),
						mediaType: "text/markdown",
					},
					target: null,
				},
			],
			next: null,
		});
		await settle();
		expect(rows(secondHost)).toEqual(["extra.md", "plan.md"]);

		secondSrc.hint(4);
		expect(listingCache.size).toBe(0);
	});

	it("refreshes the storage total on folder changes, restore, and explicit refresh without stale races", async () => {
		const firstUsage = deferred<{ storageUsedBytes: number }>();
		const secondUsage = deferred<{ storageUsedBytes: number }>();
		let calls = 0;
		const usage = vi.fn(() => {
			calls += 1;
			if (calls === 1) return firstUsage.promise;
			if (calls === 2) return secondUsage.promise;
			return Promise.resolve({ storageUsedBytes: calls * 1024 });
		});
		const fake = folderFake();
		const src = source(fake);
		const host = document.createElement("section");
		document.body.append(host);
		const browser = new CompanyFolderBrowser(host, src.value, people, { usage });
		disposers.push(() => browser.dispose());
		await browser.open();
		expect(usage).toHaveBeenCalledTimes(1);

		browser.refreshUsage();
		expect(usage).toHaveBeenCalledTimes(2);
		secondUsage.resolve({ storageUsedBytes: 2048 });
		await settle();
		expect(host.querySelector(".storage-foot")?.textContent).toContain("2.0 KiB in total");

		firstUsage.resolve({ storageUsedBytes: 512 });
		await settle();
		expect(host.querySelector(".storage-foot")?.textContent).toContain("2.0 KiB in total");

		vi.useFakeTimers();
		try {
			fake.changes.push({
				asOfSeq: 5,
				resync: false,
				next: { afterSeq: 5, cursor: null },
				more: false,
				events: [
					{
						kind: "change_set",
						seq: 5,
						commitId: id(300),
						at,
						by: { kind: "agent", staffAgentId: agent },
						changes: [
							{
								unitNo: 1,
								op: "write",
								kind: "file",
								path: "notes/plan.md",
								version: id(601),
								priorVersion: id(101),
								updatedAt: at,
								file: file("updated"),
								target: null,
							},
						],
					},
				],
			});
			src.hint(5);
			await vi.advanceTimersByTimeAsync(1100);
			await vi.runOnlyPendingTimersAsync();
		} finally {
			vi.useRealTimers();
		}
		await settle();
		expect(usage).toHaveBeenCalledTimes(3);
		expect(host.querySelector(".storage-foot")?.textContent).toContain("3.0 KiB in total");
	});

	it("patches an open HTML page preview in place on refresh when scripts stay unchanged and remounts when scripts change", async () => {
		const { fake, src, host, browser } = await opened();
		fake.folders.add("designs");
		fake.contents.set("designs/live.html", "<h1>V1</h1><script>x=1</script>");
		browser.showDocuments();
		await settle();
		await click(row(host, "designs"));
		await click(row(host, "live.html"));

		const iframe = host.querySelector<HTMLIFrameElement>(".files-preview iframe.files-page-frame")!;
		const post = vi.spyOn(iframe.contentWindow!, "postMessage").mockImplementation(() => {});
		ready(iframe);
		iframe.dispatchEvent(new Event("load"));
		await settle();
		const [, , transfer] = post.mock.calls[0] as unknown as [unknown, string, MessagePort[]];
		const port = transfer[0]!;
		const patches: string[] = [];
		port.addEventListener("message", (event: MessageEvent) => {
			const data = event.data as Record<string, unknown> | null;
			if (data?.type === PAGE_PATCH && typeof data.id === "number") {
				patches.push(String(data.html ?? ""));
				port.postMessage({ type: PAGE_PATCHED, id: data.id, ok: true });
			}
		});
		port.start();
		port.postMessage({ type: PAGE_PATCH_READY });
		await new Promise((resolve) => setTimeout(resolve, 15));

		const pushUpdate = async (seq: number, html: string) => {
			fake.contents.set("designs/live.html", html);
			fake.bump(seq);
			vi.useFakeTimers();
			try {
				fake.changes.push({
					asOfSeq: seq,
					resync: false,
					next: { afterSeq: seq, cursor: null },
					more: false,
					events: [
						{
							kind: "change_set",
							seq,
							commitId: id(300 + seq),
							at,
							by: { kind: "agent", staffAgentId: agent },
							changes: [
								{
									unitNo: 1,
									op: "write",
									kind: "file",
									path: "designs/live.html",
									version: id(600 + seq),
									priorVersion: id(599 + seq),
									updatedAt: at,
									file: file(html),
									target: null,
								},
							],
						},
					],
				});
				src.hint(seq);
				await vi.advanceTimersByTimeAsync(1000);
			} finally {
				vi.useRealTimers();
			}
			await settle();
		};

		await pushUpdate(5, "<h1>V2</h1><script>x=1</script>");
		await vi.waitFor(() => expect(patches).toHaveLength(1));
		expect(host.querySelector(".files-preview iframe.files-page-frame")).toBe(iframe);
		expect(patches[0]).toContain("V2");
		expect(host.querySelector(".files-page-source")?.textContent).toContain("V2");
		await vi.waitFor(() =>
			expect(host.querySelector<HTMLElement>(".files-preview")?.dataset.projectionMode).toBe("patch"),
		);

		await pushUpdate(6, "<h1>V3</h1><script>x=2</script>");
		await vi.waitFor(() => expect(host.querySelector(".files-preview iframe.files-page-frame")).not.toBe(iframe));
		expect(host.querySelector<HTMLElement>(".files-preview")?.dataset.projectionMode).toBe("mount");
	});
});
