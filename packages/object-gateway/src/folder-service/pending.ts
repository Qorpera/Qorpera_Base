import { randomUUID } from "node:crypto";
import { parseCloudCompanyPath } from "@qorpera/cloud-client/company-path-schema";
import { COMPANY_STATE_SEEDED_PATHS, osRelative } from "@qorpera/cloud-client/company-state-files";
import { folderKey } from "@qorpera/contracts";
import { gitObjectFolder, gitRefused, gitSharedPath, gitUnpublished } from "./git.ts";
import { ErrorCode, ProtocolError, type WireEntry } from "./protocol.ts";
import { byteOrder, nameOf, parentOf, sortByteOrder, type TreeEntry, type ViewTree, wireEntry } from "./view-tree.ts";

export const CHUNK_BYTES = 4 * 1024 * 1024;
export const MAX_FILE_BYTES = 64 * CHUNK_BYTES;

export interface LiveRef {
	readonly path: string;
	readonly kind: "file" | "folder" | "symlink";
	readonly version: string;
	readonly asOfSeq?: number;
	readonly entry?: TreeEntry;
}

export interface ChunkRef {
	readonly sha256: string;
	readonly bytes: number;
}

export interface Content {
	readonly chunks: readonly ChunkRef[];
	readonly size: number;
}

export interface FileRef {
	readonly manifestSha256: string;
	readonly fileSha256: string;
	readonly bytes: number;
	readonly mediaType: string;
	readonly executable: boolean;
}

export interface PendingFile {
	readonly kind: "file";
	origin: LiveRef | undefined;
	replaces: LiveRef | undefined;
	content: Content | undefined;
	copyOf: TreeEntry | undefined;
	executable: boolean;
	mediaType: string | undefined;
	open: number;
	version: string;
	mtimeMs: number;
	staged: { readonly version: string; readonly file: FileRef } | undefined;
}

export interface PendingFolder {
	readonly kind: "folder";
	origin: LiveRef | undefined;
	version: string;
	mtimeMs: number;
}

export interface PendingLink {
	readonly kind: "symlink";
	origin: LiveRef | undefined;
	replaces: LiveRef | undefined;
	readonly target: string;
	version: string;
	mtimeMs: number;
}

interface Gone {
	readonly kind: "gone";
}

type Node = PendingFile | PendingFolder | PendingLink | Gone;

export type Source =
	| { readonly live: TreeEntry }
	| { readonly content: Content }
	| { readonly target: string; readonly live: TreeEntry | undefined };

interface Draft {
	readonly path: string;
	readonly held?: PendingFile;
	took?: LiveRef;
}

export type Resolved =
	| {
			readonly kind: "node";
			readonly path: string;
			readonly node: PendingFile | PendingFolder | PendingLink;
			readonly source: string | null;
	  }
	| { readonly kind: "live"; readonly path: string; readonly entry: TreeEntry; readonly source: string };

export class PublishFirst extends Error {
	constructor(why: string) {
		super(why);
		this.name = "PublishFirst";
	}
}

export function neverPublished(name: string): boolean {
	return (
		/^\.~lock\..*#$/.test(name) ||
		name.startsWith("~$") ||
		name.endsWith(".swp") ||
		name.endsWith(".swo") ||
		name.startsWith(".#") ||
		name.endsWith("~") ||
		name.startsWith(".Trash-")
	);
}

export function unpublished(path: string, codeHost: boolean, workerId?: string | null): boolean {
	return (
		path.split("/").some(neverPublished) || gitUnpublished(path, codeHost, workerId) || gitSharedPath(path, codeHost)
	);
}

const SEEDED = new Set<string>(COMPANY_STATE_SEEDED_PATHS.map((path) => folderKey(path)));

function reserved(key: string): boolean {
	const parts = key.split("/");
	const code = parts[0] === "code";
	return (
		[".qorpera", "trail", "inbox", "credentials", "secrets"].includes(parts[0]!) ||
		(!code && parts.includes("node_modules")) ||
		parts.some((p, i) => (p === ".git" || p === "repo.git") && (!code || i < 3))
	);
}

function join(parent: string, name: string): string {
	return parent === "" ? name : `${parent}/${name}`;
}

function upperBound(names: readonly string[], after: string): number {
	let lo = 0;
	let hi = names.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (byteOrder(names[mid]!, after) <= 0) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

function addIndex(map: Map<string, Set<string>>, key: string, value: string): void {
	let bucket = map.get(key);
	if (!bucket) {
		bucket = new Set();
		map.set(key, bucket);
	}
	bucket.add(value);
}

function removeIndex(map: Map<string, Set<string>>, key: string, value: string): void {
	const bucket = map.get(key);
	if (bucket?.delete(value) && bucket.size === 0) map.delete(key);
}

function incAncestors(counts: Map<string, number>, path: string): void {
	for (let p = parentOf(path); p !== ""; p = parentOf(p)) counts.set(p, (counts.get(p) ?? 0) + 1);
}

function decAncestors(counts: Map<string, number>, path: string): void {
	for (let p = parentOf(path); p !== ""; p = parentOf(p)) {
		const next = (counts.get(p) ?? 0) - 1;
		if (next <= 0) counts.delete(p);
		else counts.set(p, next);
	}
}

function within(path: string, folder: string): boolean {
	return folder === "" || path === folder || path.startsWith(`${folder}/`);
}

function fail(code: ErrorCode, message: string): never {
	throw new ProtocolError(code, message);
}

function checkNewPath(path: string, codeHost: boolean): void {
	try {
		parseCloudCompanyPath(path);
	} catch {
		fail(ErrorCode.badRequest, "The folder does not accept this name");
	}
	if (reserved(folderKey(path))) fail(ErrorCode.notPermitted, "This name is reserved");
	if (gitRefused(path, codeHost)) fail(ErrorCode.notPermitted, "Git keeps this file on the machine, or refuses it");
}

function checkRemovable(path: string): void {
	const key = folderKey(path);
	if (SEEDED.has(key)) fail(ErrorCode.notPermitted, "A seeded path stays");
	const below = osRelative(key) ?? "";
	if (/^agents\/[^/]+\/agent\.md$/.test(below) || /^agents\/groups\/[^/]+\/group\.md$/.test(below))
		fail(ErrorCode.notPermitted, "Remove the agent's or group's folder instead");
}

function checkMove(from: string, to: string): void {
	checkRemovable(from);
	const source = osRelative(folderKey(from)) ?? "";
	const target = osRelative(folderKey(to)) ?? "";
	const agent = (key: string) => /^agents\/[^/]+$/.test(key) && key !== "agents/groups";
	const group = (key: string) => /^agents\/groups\/[^/]+$/.test(key);
	if ((agent(source) && !agent(target)) || (group(source) && !group(target)))
		fail(ErrorCode.notPermitted, "An agent's or group's folder stays in its place");
}

export class PendingView {
	#live: () => ViewTree;
	#seq: () => number;
	readonly #now: () => number;
	readonly #nodes = new Map<string, Node>();
	readonly #children = new Map<string, Set<string>>();
	readonly #sortedChildren = new Map<string, string[]>();
	readonly #childrenByKey = new Map<string, Map<string, Set<string>>>();
	readonly #publishedByKey = new Map<string, Set<string>>();
	readonly #goneByKey = new Map<string, Set<string>>();
	readonly #nodesByKey = new Map<string, Set<string>>();
	readonly #nodeKeyDescendantCounts = new Map<string, number>();
	readonly #publishedKeyDescendantCounts = new Map<string, number>();
	readonly #movedByOrigin = new Map<string, Set<string>>();
	readonly #movedByOriginKey = new Map<string, Set<string>>();
	readonly #originNodesByKey = new Map<string, Set<string>>();
	readonly #originKeyDescendantCounts = new Map<string, number>();
	readonly #originPathDescendantCounts = new Map<string, number>();
	readonly #replacesByPath = new Map<string, Set<string>>();
	readonly #replacesByKey = new Map<string, Set<string>>();
	readonly #filePaths = new Map<PendingFile, string>();
	readonly #treeCounts = new Map<string, number>();
	readonly #treeChildren = new Map<string, Set<string>>();
	readonly #removed = new Map<string, LiveRef>();
	readonly #removedByParent = new Map<string, Set<string>>();
	readonly #removedFoldersByKey = new Map<string, Set<string>>();
	readonly #removedFilesByKey = new Map<string, Set<string>>();
	readonly #removedKeyDescendantCounts = new Map<string, number>();
	readonly #handles = new Map<number, { readonly node: PendingFile; readonly draft?: Draft }>();
	readonly #unfixed = new WeakSet<PendingFile>();
	readonly #fixed = new WeakMap<PendingFile, Pick<PendingFile, "content" | "version" | "staged" | "executable">>();
	#nextHandle = 1;
	#mutationSeq = 0;
	readonly #codeHost: boolean;
	readonly #workerId: string | null | undefined;

	constructor(
		live: () => ViewTree,
		seq: () => number,
		now: () => number = Date.now,
		codeHost = false,
		workerId?: string | null,
	) {
		this.#live = live;
		this.#seq = seq;
		this.#now = now;
		this.#codeHost = codeHost;
		this.#workerId = workerId;
	}

	get codeHost(): boolean {
		return this.#codeHost;
	}

	get workerId(): string | null | undefined {
		return this.#workerId;
	}

	get mutationSeq(): number {
		return this.#mutationSeq;
	}

	#unpublished(path: string): boolean {
		return unpublished(path, this.#codeHost, this.#workerId);
	}

	#gitUnpublished(path: string): boolean {
		return gitUnpublished(path, this.#codeHost, this.#workerId);
	}

	rebind(live: () => ViewTree, seq: () => number): void {
		this.#live = live;
		this.#seq = seq;
		const files = new Set<PendingFile>();
		for (const node of this.#nodes.values()) if (node.kind === "file") files.add(node);
		for (const { node } of this.#handles.values()) files.add(node);
		for (const node of files) {
			node.staged = undefined;
			const fixed = this.#fixed.get(node);
			if (fixed) this.#fixed.set(node, { ...fixed, staged: undefined });
		}
		this.#mutationSeq++;
	}

	drafts(): PendingFile[] {
		return [...this.#handles.values()].flatMap((open) => (open.draft ? [open.node] : []));
	}

	get empty(): boolean {
		return this.#nodes.size === 0 && this.#removed.size === 0;
	}

	get unsaved(): boolean {
		if (this.#removed.size > 0) return true;
		for (const [path, node] of this.#nodes) {
			if (node.kind === "gone" || this.#unpublished(path)) continue;
			const origin = node.origin;
			if (!origin || origin.path !== path) return true;
			if (node.kind === "file" && (node.content !== undefined || node.executable !== origin.entry?.executable))
				return true;
		}
		return false;
	}

	resolve(path: string): Resolved | undefined {
		if (path === "") return { kind: "live", path: "", entry: this.#live().get("")!, source: "" };
		let source: string | null = "";
		let at = "";
		for (const name of path.split("/")) {
			at = join(at, name);
			const last = at === path;
			const node = this.#nodes.get(at);
			if (node) {
				if (node.kind === "gone") return undefined;
				if (node.kind === "file" || node.kind === "symlink")
					return last ? { kind: "node", path, node, source: null } : undefined;
				source = node.origin ? node.origin.path : null;
				if (last) return { kind: "node", path, node, source };
				continue;
			}
			if (source === null) return undefined;
			source = join(source, name);
			const entry = this.#live().get(source);
			if (!entry || this.#removed.has(source)) return undefined;
			if (last) return { kind: "live", path, entry, source };
			if (entry.kind !== "folder") return undefined;
		}
		return undefined;
	}

	#nodeEntry(path: string, node: PendingFile | PendingFolder | PendingLink): TreeEntry {
		if (node.kind === "folder")
			return {
				path,
				kind: "folder",
				version: node.version,
				bytes: 0,
				executable: false,
				mtimeMs: node.mtimeMs,
				implicit: false,
			};
		if (node.kind === "symlink")
			return {
				path,
				kind: "symlink",
				version: node.version,
				bytes: Buffer.byteLength(node.target),
				executable: false,
				mtimeMs: node.mtimeMs,
				implicit: false,
				target: node.target,
			};
		const origin = node.origin?.entry ?? node.copyOf;
		return {
			path,
			kind: "file",
			version: node.version,
			bytes: node.content ? node.content.size : (origin?.bytes ?? 0),
			executable: node.executable,
			mtimeMs: node.mtimeMs,
			implicit: false,
			...(node.mediaType ? { mediaType: node.mediaType } : {}),
		};
	}

	#childEntry(path: string, source: string | null, name: string): TreeEntry | undefined {
		const childPath = join(path, name);
		const node = this.#nodes.get(childPath);
		if (node) return node.kind === "gone" ? undefined : this.#nodeEntry(childPath, node);
		if (source === null) return undefined;
		const livePath = join(source, name);
		if (this.#removed.has(livePath)) return undefined;
		const entry = this.#live().get(livePath);
		if (!entry) return undefined;
		return childPath === entry.path ? entry : { ...entry, path: childPath };
	}

	#pendingNames(path: string): readonly string[] {
		let names = this.#sortedChildren.get(path);
		if (!names) {
			const raw = this.#children.get(path);
			names = raw ? sortByteOrder([...raw].filter((n) => Buffer.byteLength(n) <= 255)) : [];
			this.#sortedChildren.set(path, names);
		}
		return names;
	}

	get(path: string): TreeEntry | undefined {
		const r = this.resolve(path);
		if (!r) return undefined;
		if (r.kind === "live") return path === r.entry.path ? r.entry : { ...r.entry, path };
		return this.#nodeEntry(path, r.node);
	}

	source(path: string, version: string): Source | undefined {
		const r = this.resolve(path);
		if (!r) return undefined;
		if (r.kind === "live") {
			if (r.entry.version !== version) return undefined;
			if (r.entry.kind === "symlink") return { target: r.entry.target!, live: r.entry };
			return r.entry.kind === "file" ? { live: r.entry } : undefined;
		}
		const node = r.node;
		if (node.kind === "folder" || node.version !== version) return undefined;
		if (node.kind === "symlink") return { target: node.target, live: node.origin?.entry };
		if (node.content) return { content: node.content };
		const origin = node.origin?.entry ?? node.copyOf;
		return origin ? { live: origin } : undefined;
	}

	children(path: string, after: string | undefined, limit: number, links = true) {
		if (this.empty) return this.#live().children(path, after, limit, links);
		const r = this.resolve(path);
		if (!r) return "not_found" as const;
		const folder = r.kind === "live" ? r.entry.kind === "folder" : r.node.kind === "folder";
		if (!folder) return "not_a_folder" as const;
		const hasPending = this.#children.has(path);
		const hasRemoved = r.source !== null && this.#removedByParent.has(r.source);
		if (r.source !== null && !hasPending && !hasRemoved) return this.#live().children(r.source, after, limit, links);
		const liveNames = r.source !== null ? this.#live().names(r.source) : [];
		const pendingNames = hasPending ? this.#pendingNames(path) : [];
		let li = after !== undefined ? upperBound(liveNames, after) : 0;
		let pi = after !== undefined ? upperBound(pendingNames, after) : 0;
		const entries: WireEntry[] = [];
		let lastVisible: string | undefined;
		let hasMore = false;
		while (li < liveNames.length || pi < pendingNames.length) {
			let name: string;
			if (li >= liveNames.length) name = pendingNames[pi++]!;
			else if (pi >= pendingNames.length) name = liveNames[li++]!;
			else {
				const cmp = byteOrder(liveNames[li]!, pendingNames[pi]!);
				if (cmp < 0) name = liveNames[li++]!;
				else if (cmp > 0) name = pendingNames[pi++]!;
				else {
					name = pendingNames[pi++]!;
					li++;
				}
			}
			const entry = this.#childEntry(path, r.source, name);
			if (!entry || (!links && entry.kind === "symlink")) continue;
			if (entries.length < limit) {
				entries.push(wireEntry(entry));
				lastVisible = name;
			} else {
				hasMore = true;
				break;
			}
		}
		return { entries, next: hasMore && lastVisible !== undefined ? lastVisible : null };
	}

	#hasChildren(path: string): boolean {
		const r = this.resolve(path);
		if (!r) return false;
		const pending = this.#children.get(path);
		if (pending) {
			for (const name of pending) {
				const node = this.#nodes.get(join(path, name));
				if (node && node.kind !== "gone") return true;
			}
		}
		if (r.source === null) return false;
		const liveNames = this.#live().names(r.source);
		if (!pending && !this.#removedByParent.has(r.source)) return liveNames.length > 0;
		for (const name of liveNames) {
			if (this.#removed.has(join(r.source, name))) continue;
			if (this.#nodes.get(join(path, name))?.kind === "gone") continue;
			return true;
		}
		return false;
	}

	#insideMoved(path: string, self = false): boolean {
		for (let p = self ? path : parentOf(path); p !== ""; p = parentOf(p)) {
			const node = this.#nodes.get(p);
			if (node?.kind === "folder" && node.origin) return true;
		}
		return false;
	}

	#freedFolder(path: string): boolean {
		for (let anc = folderKey(path); anc !== ""; anc = parentOf(anc)) {
			if (this.#removedFoldersByKey.has(anc)) return true;
			const gone = this.#goneByKey.get(anc);
			if (gone) for (const p of gone) if (this.#live().get(p)?.kind === "folder") return true;
		}
		return false;
	}

	#cycle(origin: string, target: string): boolean {
		const home = folderKey(origin);
		let at = folderKey(target);
		const seen = new Set<string>();
		for (;;) {
			const moved = this.#movedByOriginKey.get(at);
			if (!moved) return false;
			let next: string | undefined;
			for (const p of moved) next = p;
			if (next === undefined) return false;
			const key = folderKey(next);
			if (key === home) return true;
			if (seen.has(key)) return false;
			seen.add(key);
			at = key;
		}
	}

	#pendingBelow(path: string, live: string): boolean {
		const key = folderKey(path);
		const liveKey = folderKey(live);
		if (key === "") {
			if (this.#nodes.size > (this.#nodes.has(path) ? 1 : 0)) return true;
		} else {
			if ((this.#nodeKeyDescendantCounts.get(key) ?? 0) > 0) return true;
			const atKey = this.#nodesByKey.get(key);
			if (atKey && atKey.size > (atKey.has(path) ? 1 : 0)) return true;
		}
		if (liveKey === "") {
			if (this.#originNodesByKey.size > 0) return true;
			return this.#removed.size > (this.#removed.has(live) ? 1 : 0);
		}
		if ((this.#originKeyDescendantCounts.get(liveKey) ?? 0) > 0) return true;
		const originAtKey = this.#originNodesByKey.get(liveKey);
		if (originAtKey) {
			for (const p of originAtKey) {
				const node = this.#nodes.get(p);
				if (node && node.kind !== "gone" && node.origin && node.origin.path !== live) return true;
			}
		}
		if ((this.#removedKeyDescendantCounts.get(liveKey) ?? 0) > 0) return true;
		for (const bucket of [this.#removedFoldersByKey.get(liveKey), this.#removedFilesByKey.get(liveKey)]) {
			if (bucket && bucket.size > (bucket.has(live) ? 1 : 0)) return true;
		}
		return false;
	}

	#hiddenBelow(path: string): boolean {
		const key = folderKey(path);
		return key !== "" && (this.#publishedKeyDescendantCounts.get(key) ?? 0) > 0;
	}

	#movesOutBelow(live: string): boolean {
		if (live === "") return this.#originNodesByKey.size > 0;
		return (this.#originPathDescendantCounts.get(live) ?? 0) > 0;
	}

	#moved(path: string, node: PendingFile | PendingFolder | PendingLink): boolean {
		return node.origin !== undefined && node.origin.path !== path;
	}

	openWrite(
		path: string,
		options: {
			readonly create: boolean;
			readonly exclusive: boolean;
			readonly truncate: boolean;
			readonly base?: string;
			readonly draft?: boolean;
		},
	): { handle: number; size: number; version: string } {
		if (options.draft) return this.#openDraft(path, options);
		const node = this.#writable(path, options);
		if (options.truncate && (node.content === undefined || node.content.size > 0)) {
			node.content = { chunks: [], size: 0 };
			this.#changed(node);
			this.#fix(node);
		}
		if (node.open === 0) this.#fix(node);
		node.open++;
		const handle = this.#nextHandle++;
		this.#handles.set(handle, { node });
		this.#mutationSeq++;
		return {
			handle,
			size: node.content ? node.content.size : ((node.origin?.entry ?? node.copyOf)?.bytes ?? 0),
			version: node.version,
		};
	}

	#writable(
		path: string,
		options: { readonly create: boolean; readonly exclusive: boolean; readonly base?: string },
	): PendingFile {
		if (this.#insideMoved(path)) throw new PublishFirst("a change inside a folder this view moved");
		const r = this.resolve(path);
		if (!r) {
			if (!options.create) fail(ErrorCode.notFound, "No such file");
			this.#newName(path);
			const node = this.#newFile();
			node.replaces = this.#takeRemoved(path);
			this.#set(path, node);
			return node;
		}
		if (options.exclusive) fail(ErrorCode.exists, "The file exists");
		if ((r.kind === "live" ? r.entry.kind : r.node.kind) === "symlink")
			fail(ErrorCode.exists, "A link has this name");
		if (r.kind === "live") {
			if (r.entry.kind === "folder") fail(ErrorCode.notAFile, "Not a file");
			const node = this.#fromLive(r.entry, r.source, options.base);
			this.#set(path, node);
			return node;
		}
		if (r.node.kind === "folder" || r.node.kind === "symlink") fail(ErrorCode.notAFile, "Not a file");
		if (this.#moved(path, r.node)) throw new PublishFirst("a change to a file this view moved");
		return r.node;
	}

	#openDraft(
		path: string,
		options: { readonly create: boolean; readonly exclusive: boolean; readonly base?: string },
	): { handle: number; size: number; version: string } {
		if (this.#insideMoved(path)) throw new PublishFirst("a change inside a folder this view moved");
		const r = this.resolve(path);
		if (!r) {
			if (!options.create) fail(ErrorCode.notFound, "No such file");
			this.#newName(path);
		} else {
			if (options.exclusive) fail(ErrorCode.exists, "The file exists");
			const kind = r.kind === "live" ? r.entry.kind : r.node.kind;
			if (kind === "symlink") fail(ErrorCode.exists, "A link has this name");
			if (kind === "folder") fail(ErrorCode.notAFile, "Not a file");
		}
		const held = r?.kind === "node" && r.node.kind === "file" ? r.node : undefined;
		if (held && this.#moved(path, held)) throw new PublishFirst("a change to a file this view moved");
		const node = r?.kind === "live" ? this.#fromLive(r.entry, r.source, options.base) : this.#newFile();
		node.content = { chunks: [], size: 0 };
		this.#changed(node);
		node.open++;
		if (held) {
			if (held.open === 0) this.#fix(held);
			held.open++;
		}
		const handle = this.#nextHandle++;
		const took = r?.kind === "live" ? undefined : this.#tookAway(path);
		this.#handles.set(handle, { node, draft: { path, ...(held ? { held } : {}), ...(took ? { took } : {}) } });
		this.#mutationSeq++;
		return { handle, size: 0, version: node.version };
	}

	#takesAway(path: string): boolean {
		const key = folderKey(path);
		for (let anc = key; anc !== ""; anc = parentOf(anc)) {
			if (this.#removedFoldersByKey.has(anc) || this.#removedFilesByKey.has(anc)) return true;
		}
		for (let anc = path; anc !== ""; anc = parentOf(anc)) {
			if (this.#movedByOrigin.has(anc)) return true;
		}
		return this.#replacesByKey.has(key);
	}

	#tookAway(path: string): LiveRef | undefined {
		const removed = this.#removed.get(path);
		if (removed) return removed.kind === "file" ? removed : undefined;
		const moved = this.#movedByOrigin.get(path);
		if (moved) {
			for (const at of moved) {
				const node = this.#nodes.get(at);
				if (node?.kind === "file" && node.origin?.path === path) return node.origin;
			}
		}
		const replacers = this.#replacesByPath.get(path);
		if (replacers) {
			for (const at of replacers) {
				const node = this.#nodes.get(at);
				if (
					node &&
					node.kind !== "folder" &&
					node.kind !== "gone" &&
					node.replaces?.path === path &&
					node.replaces.kind === "file"
				)
					return node.replaces;
			}
		}
		return undefined;
	}

	draftPath(handle: number): string | undefined {
		return this.#handles.get(handle)?.draft?.path;
	}

	draftHeld(handle: number): PendingFile | undefined {
		return this.#handles.get(handle)?.draft?.held;
	}

	isOpen(handle: number): boolean {
		return this.#handles.has(handle);
	}

	file(handle: number): PendingFile {
		const open = this.#handles.get(handle);
		if (!open) fail(ErrorCode.badRequest, "No such handle");
		return open.node;
	}

	originToCopy(handle: number): TreeEntry | undefined {
		const node = this.file(handle);
		return node.content === undefined ? (node.origin?.entry ?? node.copyOf) : undefined;
	}

	beginContent(handle: number, originChunks: readonly ChunkRef[]): void {
		const node = this.file(handle);
		if (node.content !== undefined) return;
		node.content = { chunks: [...originChunks], size: (node.origin?.entry ?? node.copyOf)?.bytes ?? 0 };
		this.#mutationSeq++;
	}

	setChunk(handle: number, index: number, chunk: ChunkRef): void {
		const node = this.file(handle);
		if (node.content === undefined) fail(ErrorCode.badRequest, "The file's bytes were not started");
		if (!Number.isSafeInteger(index) || index < 0 || index >= 64) fail(ErrorCode.tooLarge, "The file is too large");
		if (chunk.bytes < 1 || chunk.bytes > CHUNK_BYTES) fail(ErrorCode.badRequest, "Bad chunk");
		const chunks = [...node.content.chunks];
		if (index > chunks.length) fail(ErrorCode.badRequest, "A chunk before this one is missing");
		chunks[index] = chunk;
		node.content = { chunks, size: node.content.size };
		node.mtimeMs = this.#now();
		this.#unfixed.add(node);
		this.#mutationSeq++;
	}

	close(handle: number, size: number): PendingFile {
		const open = this.#handles.get(handle);
		if (!open) fail(ErrorCode.badRequest, "No such handle");
		const node = open.node;
		if (node.content !== undefined) {
			if (!Number.isSafeInteger(size) || size < 0) fail(ErrorCode.badRequest, "Bad size");
			if (size > MAX_FILE_BYTES) fail(ErrorCode.tooLarge, "The file is too large");
			const count = Math.ceil(size / CHUNK_BYTES);
			const chunks = node.content.chunks.slice(0, count);
			if (
				chunks.length !== count ||
				chunks.some(
					(c, i) =>
						c === undefined || c.bytes !== (i < count - 1 ? CHUNK_BYTES : size - (count - 1) * CHUNK_BYTES),
				)
			)
				fail(ErrorCode.badRequest, "The file's chunks do not make up its size");
			const before = node.content;
			node.content = { chunks, size };
			if (this.#unfixed.has(node) || before.size !== size || before.chunks.length !== chunks.length)
				this.#changed(node);
		}
		if (open.draft)
			try {
				return this.#land(handle, open.draft, node);
			} catch (error) {
				if (!(error instanceof PublishFirst)) this.abandon(handle);
				throw error;
			}
		this.#handles.delete(handle);
		node.open--;
		this.#fix(node);
		if (node.open === 0) this.#fixed.delete(node);
		this.#mutationSeq++;
		return node;
	}

	#land(handle: number, draft: Draft, written: PendingFile): PendingFile {
		const path = draft.path;
		if (this.#insideMoved(path)) throw new PublishFirst("a change inside a folder this view moved");
		const r = this.resolve(path);
		let node: PendingFile;
		if (r?.kind === "node") {
			if (r.node.kind === "symlink") fail(ErrorCode.exists, "A link has this name");
			if (r.node.kind === "folder") fail(ErrorCode.notAFile, "Not a file");
			if (this.#moved(path, r.node)) throw new PublishFirst("a change to a file this view moved");
			node = r.node;
			node.content = written.content;
			this.#changed(node);
		} else {
			if (r?.entry.kind === "symlink") fail(ErrorCode.exists, "A link has this name");
			if (r?.entry.kind === "folder") fail(ErrorCode.notAFile, "Not a file");
			if (!r) {
				this.#newName(path);
				if (!written.origin) written.replaces = this.#takeRemoved(path);
			}
			written.executable = r?.entry.executable ?? false;
			node = written;
			node.open--;
			this.#set(path, node);
		}
		this.#handles.delete(handle);
		this.#unfixed.delete(written);
		if (draft.held === node) node.open--;
		else if (draft.held) this.#letGo(draft.held);
		this.#fix(node);
		if (node.open === 0) this.#fixed.delete(node);
		this.#mutationSeq++;
		return node;
	}

	abandon(handle: number): void {
		const open = this.#handles.get(handle);
		if (!open) return;
		this.#handles.delete(handle);
		if (open.draft) {
			this.#unfixed.delete(open.node);
			if (open.draft.held) this.#letGo(open.draft.held);
		} else this.#letGo(open.node);
		this.#mutationSeq++;
	}

	#letGo(node: PendingFile): void {
		node.open--;
		if (node.open > 0) return;
		const fixed = this.#fixed.get(node);
		if (fixed) Object.assign(node, fixed);
		this.#fixed.delete(node);
		this.#unfixed.delete(node);
	}

	#fix(node: PendingFile): void {
		this.#unfixed.delete(node);
		this.#fixed.set(node, {
			content: node.content,
			version: node.version,
			staged: node.staged,
			executable: node.executable,
		});
	}

	mkdir(path: string): void {
		if (this.#insideMoved(path)) throw new PublishFirst("a change inside a folder this view moved");
		if (this.resolve(path)) fail(ErrorCode.exists, "The path exists");
		this.#newName(path);
		this.#set(path, { kind: "folder", origin: undefined, version: randomUUID(), mtimeMs: this.#now() });
	}

	symlink(path: string, target: string): string {
		if (this.#insideMoved(path)) throw new PublishFirst("a change inside a folder this view moved");
		if (this.resolve(path)) fail(ErrorCode.exists, "The path exists");
		this.#newName(path);
		const version = randomUUID();
		const replaces = this.#takeRemoved(path);
		this.#set(path, { kind: "symlink", origin: undefined, replaces, target, version, mtimeMs: this.#now() });
		return version;
	}

	link(
		from: string,
		to: string,
		base: string | undefined,
		replaced: (livePath: string, version: string) => TreeEntry | undefined,
	): string {
		if (this.#insideMoved(to)) throw new PublishFirst("a change inside a folder this view moved");
		const source = this.resolve(from);
		if (!source) fail(ErrorCode.notFound, "No such file");
		let made: PendingFile | PendingLink;
		const version = randomUUID();
		const mtimeMs = this.#now();
		const link = (target: string): PendingLink => ({
			kind: "symlink",
			origin: undefined,
			replaces: undefined,
			target,
			version,
			mtimeMs,
		});
		if (source.kind === "live") {
			if (source.entry.kind === "folder") fail(ErrorCode.notPermitted, "A folder has no hard links");
			let entry: TreeEntry | undefined = source.entry;
			if (base !== undefined && base !== entry.version) entry = replaced(source.source, base);
			if (!entry) fail(ErrorCode.stale, "That version is no longer served");
			made = entry.kind === "symlink" ? link(entry.target!) : this.#copied(entry, version, mtimeMs);
		} else {
			const node = source.node;
			if (node.kind === "folder") fail(ErrorCode.notPermitted, "A folder has no hard links");
			if (base !== undefined && base !== node.version) fail(ErrorCode.stale, "That version is no longer served");
			if (node.kind === "symlink") made = link(node.target);
			else {
				if (node.open > 0) fail(ErrorCode.busy, "The file is open for writing");
				const copyOf = node.content === undefined ? (node.origin?.entry ?? node.copyOf) : undefined;
				made = {
					...this.#copied(copyOf, version, mtimeMs),
					content: node.content,
					executable: node.executable,
					mediaType: node.staged?.file.mediaType ?? node.mediaType,
					staged: node.staged?.version === node.version ? { version, file: node.staged.file } : undefined,
				};
			}
		}
		if (this.resolve(to)) fail(ErrorCode.exists, "The path exists");
		this.#newName(to);
		made.replaces = this.#takeRemoved(to);
		this.#set(to, made);
		return version;
	}

	unlink(path: string, base?: string): void {
		if (this.#insideMoved(path)) throw new PublishFirst("a change inside a folder this view moved");
		const r = this.resolve(path);
		if (!r) fail(ErrorCode.notFound, "No such file");
		if ((r.kind === "live" ? r.entry.kind : r.node.kind) === "folder") fail(ErrorCode.notAFile, "Not a file");
		checkRemovable(path);
		this.#remove(r, base);
	}

	rmdir(path: string, base?: string): void {
		if (path === "") fail(ErrorCode.notPermitted, "The folder's root stays");
		if (gitRefused(path, this.#codeHost))
			fail(ErrorCode.notPermitted, "Git keeps this file on the machine, or refuses it");
		if (this.#insideMoved(path)) throw new PublishFirst("a change inside a folder this view moved");
		const r = this.resolve(path);
		if (!r) fail(ErrorCode.notFound, "No such folder");
		if ((r.kind === "live" ? r.entry.kind : r.node.kind) !== "folder") fail(ErrorCode.notAFolder, "Not a folder");
		checkRemovable(path);
		if (this.#hasChildren(path)) fail(ErrorCode.notEmpty, "The folder is not empty");
		if (r.kind === "live" && !this.#codeHost && gitObjectFolder(r.source))
			fail(ErrorCode.notPermitted, "Git's object folders stay");
		if (r.kind === "live" && this.#movesOutBelow(r.source))
			throw new PublishFirst("removing a folder something was moved out of");
		if (r.kind === "live" && this.#hiddenBelow(path))
			throw new PublishFirst("removing a folder with changes inside it");
		this.#remove(r, base);
	}

	rename(
		from: string,
		to: string,
		options: { readonly noReplace: boolean; readonly fromBase?: string; readonly toBase?: string } = {
			noReplace: false,
		},
	): void {
		if (from === to) return;
		if (from === "" || to === "") fail(ErrorCode.notPermitted, "The folder's root stays");
		if (this.#insideMoved(from) || this.#insideMoved(to))
			throw new PublishFirst("a change inside a folder this view moved");
		const source = this.resolve(from);
		if (!source) fail(ErrorCode.notFound, "No such path");
		const kind = source.kind === "live" ? source.entry.kind : source.node.kind;
		if (kind === "folder" && folderKey(to).startsWith(`${folderKey(from)}/`))
			fail(ErrorCode.badRequest, "A folder cannot go inside itself");
		const parent = this.resolve(parentOf(to));
		if (!parent || (parent.kind === "live" ? parent.entry.kind : parent.node.kind) !== "folder")
			fail(ErrorCode.notFound, "No such folder");
		checkMove(from, to);
		const live = source.kind === "live" || source.node.origin !== undefined;
		if (live && this.#unpublished(to))
			fail(ErrorCode.notHere, "A published path cannot go where nothing is published");
		if (source.kind === "node" && source.node.kind === "file" && source.node.origin) {
			if (source.node.open > 0) fail(ErrorCode.busy, "The file is open for writing");
			if (source.node.content || source.node.executable !== source.node.origin.entry?.executable)
				throw new PublishFirst("moving a file this view changed");
		}
		if (source.kind === "live" && source.entry.kind === "folder" && this.#pendingBelow(from, source.source))
			throw new PublishFirst("moving a folder with changes inside it");
		const target = this.resolve(to);
		if (target) {
			if (options.noReplace) fail(ErrorCode.exists, "The path exists");
			const targetKind = target.kind === "live" ? target.entry.kind : target.node.kind;
			if (kind !== "folder" && targetKind === "folder") fail(ErrorCode.notAFile, "Not a file");
			if (kind === "folder" && targetKind !== "folder") fail(ErrorCode.notAFolder, "Not a folder");
			if (targetKind === "folder" && this.#hasChildren(to)) fail(ErrorCode.notEmpty, "The folder is not empty");
			checkRemovable(to);
			if (target.kind === "live" && target.entry.kind === "folder" && this.#pendingBelow(to, target.source))
				throw new PublishFirst("replacing a folder with changes inside it");
		} else {
			const origin = source.kind === "live" ? source.source : source.node.origin?.path;
			if (folderKey(from) !== folderKey(to) || (this.#unpublished(from) && !this.#unpublished(to)))
				this.#newName(to, from, origin === to);
			if (origin !== to && this.#freedFolder(to))
				throw new PublishFirst("reusing a path a folder this view moved or removed left");
			if (origin !== undefined && this.#cycle(origin, to))
				throw new PublishFirst("moves that take each other's places");
		}
		const moved: [string, Node][] = [];
		this.#collectUnder(from, moved);
		for (const [path, n] of moved) if (n.kind !== "gone") checkNewPath(to + path.slice(from.length), this.#codeHost);
		let node: PendingFile | PendingFolder | PendingLink;
		if (source.kind === "node") node = source.node;
		else if (source.entry.kind === "file") node = this.#fromLive(source.entry, source.source, options.fromBase);
		else if (source.entry.kind === "symlink")
			node = {
				kind: "symlink",
				origin: {
					path: source.source,
					kind: "symlink",
					version: options.fromBase ?? source.entry.version,
					entry: source.entry,
				},
				replaces: undefined,
				target: source.entry.target!,
				version: source.entry.version,
				mtimeMs: source.entry.mtimeMs,
			};
		else
			node = {
				kind: "folder",
				origin: {
					path: source.source,
					kind: "folder",
					version: options.fromBase ?? source.entry.version,
					asOfSeq: this.#seq(),
				},
				version: source.entry.version,
				mtimeMs: source.entry.mtimeMs,
			};
		if (source.kind === "live") this.#forget(source.source);
		else {
			this.#forget(from);
			if (source.node.origin) this.#forget(source.node.origin.path, source.node.origin);
		}
		const fresh = node.kind !== "folder" && node.origin === undefined ? node : undefined;
		const lets =
			fresh &&
			(target !== undefined ||
				folderKey(from) !== folderKey(to) ||
				this.#unpublished(from) ||
				this.#unpublished(to));
		if (fresh && lets) this.#release(fresh, from);
		const take = fresh !== undefined && !this.#unpublished(to);
		const replaces = target ? this.#replaced(target, to, options.toBase, take) : undefined;
		for (const [path] of moved) this.#unset(path);
		this.#unset(from);
		this.#dropUnder(to);
		if (fresh && lets) fresh.replaces = target ? replaces : this.#takeRemoved(to);
		this.#hideHeld(from, node);
		if (node.kind === "folder" && node.origin?.path === to) this.#unset(to);
		else this.#set(to, node);
		for (const [path, n] of moved) this.#set(to + path.slice(from.length), n);
		node.mtimeMs = this.#now();
	}

	setExecutable(path: string, executable: boolean, base?: string): void {
		if (gitRefused(path, this.#codeHost))
			fail(ErrorCode.notPermitted, "Git keeps this file on the machine, or refuses it");
		if (this.#insideMoved(path)) throw new PublishFirst("a change inside a folder this view moved");
		const r = this.resolve(path);
		if (!r) fail(ErrorCode.notFound, "No such file");
		if ((r.kind === "live" ? r.entry.kind : r.node.kind) !== "file") return;
		if (r.kind === "live" && r.entry.executable === executable) return;
		if (r.kind === "node" && this.#moved(path, r.node)) throw new PublishFirst("a change to a file this view moved");
		const node = r.kind === "node" ? (r.node as PendingFile) : this.#fromLive(r.entry, r.source, base);
		if (r.kind === "live") this.#set(path, node);
		if (node.executable === executable) return;
		node.executable = executable;
		this.#changed(node);
		const fixed = this.#fixed.get(node);
		if (fixed) this.#fixed.set(node, { ...fixed, executable, version: node.version, staged: undefined });
	}

	liveChanged(paths: readonly string[]): void {
		for (const path of paths) this.#dropStale(path);
	}

	#newName(path: string, except?: string, back = false): void {
		const parent = this.resolve(parentOf(path));
		if (!parent) fail(ErrorCode.notFound, "No such folder");
		if ((parent.kind === "live" ? parent.entry.kind : parent.node.kind) !== "folder")
			fail(ErrorCode.notAFolder, "Not a folder");
		checkNewPath(path, this.#codeHost);
		const parentPath = parentOf(path);
		const baseName = nameOf(path);
		const key = folderKey(baseName);
		const checkSibling = (name: string): void => {
			if (name !== baseName && join(parentPath, name) !== except && this.resolve(join(parentPath, name)))
				fail(ErrorCode.exists, "A path differing only in case exists");
		};
		const pendingSiblings = this.#childrenByKey.get(parentPath)?.get(key);
		if (pendingSiblings) for (const name of pendingSiblings) checkSibling(name);
		if (parent.source !== null) for (const name of this.#live().namesForKey(parent.source, key)) checkSibling(name);
		if (!back && this.#freedFolder(path))
			throw new PublishFirst("reusing a path a folder this view moved or removed left");
		if (this.#unpublished(path)) return;
		let at = "";
		for (const name of path.split("/")) {
			at = join(at, name);
			const matches = this.#publishedByKey.get(folderKey(at));
			if (matches)
				for (const p of matches)
					if (p !== at && p !== except)
						throw new PublishFirst("a new name at a path a pending one spells otherwise");
		}
	}

	#newFile(): PendingFile {
		return {
			kind: "file",
			origin: undefined,
			replaces: undefined,
			content: { chunks: [], size: 0 },
			copyOf: undefined,
			executable: false,
			mediaType: undefined,
			open: 0,
			version: randomUUID(),
			mtimeMs: this.#now(),
			staged: undefined,
		};
	}

	#fromLive(entry: TreeEntry, source: string, base: string | undefined): PendingFile {
		return {
			kind: "file",
			origin: { path: source, kind: "file", version: base ?? entry.version, entry },
			replaces: undefined,
			content: undefined,
			copyOf: undefined,
			executable: entry.executable,
			mediaType: entry.mediaType,
			open: 0,
			version: entry.version,
			mtimeMs: entry.mtimeMs,
			staged: undefined,
		};
	}

	#copied(entry: TreeEntry | undefined, version: string, mtimeMs: number): PendingFile {
		return {
			kind: "file",
			origin: undefined,
			replaces: undefined,
			content: undefined,
			copyOf: entry,
			executable: entry?.executable ?? false,
			mediaType: entry?.mediaType,
			open: 0,
			version,
			mtimeMs,
			staged: undefined,
		};
	}

	#changed(node: PendingFile): void {
		node.version = randomUUID();
		node.staged = undefined;
		node.mtimeMs = this.#now();
		this.#mutationSeq++;
	}

	#remove(r: Resolved, base: string | undefined, save = false): void {
		if (r.kind === "live") {
			// WHY: Git-unpublished paths (such as non-owned worktree indexes or object indexes)
			// must stay view-local and never emit live deletes when replaced locally inside a view.
			if (this.#gitUnpublished(r.source)) {
				this.#forget(r.source);
				this.#set(r.path, { kind: "gone" });
				return;
			}
			if (!save && r.entry.kind !== "folder" && base !== undefined && base !== r.entry.version)
				fail(ErrorCode.stale, "The file changed since the machine saw it");
			this.#addRemoved(r.source, {
				path: r.source,
				kind: r.entry.kind,
				version: base ?? r.entry.version,
				...(r.entry.kind === "folder" ? { asOfSeq: this.#seq() } : { entry: r.entry }),
			});
			this.#forget(r.source);
			return;
		}
		const origin = r.node.origin;
		const current = origin && this.#live().get(origin.path)?.version === origin.version;
		this.#dropUnder(r.path);
		this.#unset(r.path);
		if (origin && !current) {
			if (this.#nodes.get(origin.path)?.kind === "gone") this.#unset(origin.path);
		} else {
			this.#forget(r.path);
			if (origin) {
				this.#addRemoved(origin.path, origin.kind === "folder" ? { ...origin, asOfSeq: this.#seq() } : origin);
				this.#forget(origin.path, origin);
			} else if (r.node.kind !== "folder") this.#release(r.node);
		}
		this.#hideMoved(r.path);
	}

	#replaced(target: Resolved, to: string, base: string | undefined, take: boolean): LiveRef | undefined {
		if (take && target.kind === "node" && target.node.kind !== "folder" && !this.#moved(target.path, target.node)) {
			const ref = target.node.replaces ?? target.node.origin;
			this.#dropUnder(target.path);
			this.#unset(target.path);
			this.#forget(target.path);
			if (ref) this.#forget(ref.path, ref);
			return ref;
		}
		this.#remove(target, base, true);
		return take ? this.#takeRemoved(to) : undefined;
	}

	#takeRemoved(path: string): LiveRef | undefined {
		if (this.#unpublished(path)) return undefined;
		const matches = this.#removedFilesByKey.get(folderKey(path));
		if (!matches) return undefined;
		for (const p of matches) {
			const ref = this.#removed.get(p)!;
			this.#deleteRemoved(p);
			if (p !== path) this.#hide(p);
			return ref;
		}
		return undefined;
	}

	#release(node: PendingFile | PendingLink, at?: string): void {
		const base = node.replaces;
		if (!base) return;
		if (at !== undefined && this.#nodes.get(at) === node) {
			removeIndex(this.#replacesByPath, base.path, at);
			removeIndex(this.#replacesByKey, folderKey(base.path), at);
		}
		node.replaces = undefined;
		this.#mutationSeq++;
		if (this.#live().get(base.path)?.version === base.version) this.#addRemoved(base.path, base);
		else if (this.#nodes.get(base.path)?.kind === "gone") this.#unset(base.path);
	}

	#dropStale(path: string): boolean {
		const removed = this.#removed.get(path);
		if (!removed || removed.kind === "folder") return false;
		if (this.#live().get(path)?.version === removed.version) return false;
		this.#deleteRemoved(path);
		if (this.#nodes.get(path)?.kind === "gone") this.#unset(path);
		return true;
	}

	#forget(path: string, ref?: LiveRef): void {
		let mutated = false;
		for (const { node, draft } of this.#handles.values()) {
			if (!draft) continue;
			if (node.origin && within(node.origin.path, path)) {
				draft.took = node.origin;
				node.origin = undefined;
				mutated = true;
			} else if (!node.origin && ref && draft.path === ref.path) {
				draft.took = ref;
				mutated = true;
			}
		}
		if (mutated) this.#mutationSeq++;
	}

	liveVersion(path: string): string | undefined {
		return this.#live().get(path)?.version;
	}

	#collectUnder(path: string, out: [string, Node][]): void {
		const top = this.#treeChildren.get(path);
		if (!top || top.size === 0) return;
		const stack: string[] = [];
		const topList = [...top];
		for (let i = topList.length - 1; i >= 0; i--) stack.push(topList[i]!);
		while (stack.length > 0) {
			const child = stack.pop()!;
			const node = this.#nodes.get(child);
			if (node) out.push([child, node]);
			const nested = this.#treeChildren.get(child);
			if (nested && nested.size > 0) {
				const list = [...nested];
				for (let i = list.length - 1; i >= 0; i--) stack.push(list[i]!);
			}
		}
	}

	#dropUnder(path: string): void {
		const children = this.#treeChildren.get(path);
		if (!children) return;
		const under: [string, Node][] = [];
		this.#collectUnder(path, under);
		for (const [key] of under) this.#unset(key);
	}

	#hide(path: string): void {
		if (this.resolve(path)) this.#set(path, { kind: "gone" });
	}

	#hideHeld(path: string, node: PendingFile | PendingFolder | PendingLink): void {
		const r = this.resolve(path);
		if (r?.kind !== "live") return;
		if (r.source === node.origin?.path || (node.kind !== "folder" && r.source === node.replaces?.path))
			this.#set(path, { kind: "gone" });
		else this.#hideMoved(path);
	}

	#hideMoved(path: string): void {
		const r = this.resolve(path);
		if (r?.kind !== "live") return;
		if (this.#movedByOrigin.has(r.source)) this.#set(path, { kind: "gone" });
	}

	#addRemoved(path: string, ref: LiveRef): void {
		if (this.#removed.has(path)) this.#deleteRemoved(path);
		this.#removed.set(path, ref);
		addIndex(this.#removedByParent, parentOf(path), nameOf(path));
		const key = folderKey(path);
		addIndex(ref.kind === "folder" ? this.#removedFoldersByKey : this.#removedFilesByKey, key, path);
		incAncestors(this.#removedKeyDescendantCounts, key);
		this.#mutationSeq++;
	}

	#deleteRemoved(path: string): void {
		const ref = this.#removed.get(path);
		if (!ref) return;
		this.#removed.delete(path);
		removeIndex(this.#removedByParent, parentOf(path), nameOf(path));
		const key = folderKey(path);
		removeIndex(ref.kind === "folder" ? this.#removedFoldersByKey : this.#removedFilesByKey, key, path);
		decAncestors(this.#removedKeyDescendantCounts, key);
		this.#mutationSeq++;
	}

	#set(path: string, node: Node): void {
		if (this.#nodes.has(path)) this.#unset(path);
		this.#nodes.set(path, node);
		this.#mutationSeq++;
		const parent = parentOf(path);
		const name = nameOf(path);
		let names = this.#children.get(parent);
		if (!names) {
			names = new Set();
			this.#children.set(parent, names);
		}
		if (!names.has(name)) {
			names.add(name);
			this.#sortedChildren.delete(parent);
		}
		let byKey = this.#childrenByKey.get(parent);
		if (!byKey) {
			byKey = new Map();
			this.#childrenByKey.set(parent, byKey);
		}
		addIndex(byKey, folderKey(name), name);
		for (let cur = path; cur !== ""; cur = parentOf(cur)) {
			const count = (this.#treeCounts.get(cur) ?? 0) + 1;
			this.#treeCounts.set(cur, count);
			if (count === 1) addIndex(this.#treeChildren, parentOf(cur), cur);
		}
		const key = folderKey(path);
		addIndex(this.#nodesByKey, key, path);
		incAncestors(this.#nodeKeyDescendantCounts, key);
		if (node.kind === "gone") addIndex(this.#goneByKey, key, path);
		else {
			if (!this.#unpublished(path)) {
				addIndex(this.#publishedByKey, key, path);
				incAncestors(this.#publishedKeyDescendantCounts, key);
			}
			if (node.kind === "file") this.#filePaths.set(node, path);
			if (node.origin) {
				if (node.origin.path !== path) addIndex(this.#movedByOrigin, node.origin.path, path);
				const originKey = folderKey(node.origin.path);
				if (originKey !== key) addIndex(this.#movedByOriginKey, originKey, path);
				addIndex(this.#originNodesByKey, originKey, path);
				incAncestors(this.#originKeyDescendantCounts, originKey);
				incAncestors(this.#originPathDescendantCounts, node.origin.path);
			}
			if (node.kind !== "folder" && node.replaces) {
				addIndex(this.#replacesByPath, node.replaces.path, path);
				addIndex(this.#replacesByKey, folderKey(node.replaces.path), path);
			}
		}
	}

	#unset(path: string): void {
		const node = this.#nodes.get(path);
		if (!node) return;
		this.#nodes.delete(path);
		this.#mutationSeq++;
		const parent = parentOf(path);
		const name = nameOf(path);
		const names = this.#children.get(parent);
		if (names?.delete(name)) {
			if (names.size === 0) this.#children.delete(parent);
			this.#sortedChildren.delete(parent);
		}
		const byKey = this.#childrenByKey.get(parent);
		if (byKey) {
			removeIndex(byKey, folderKey(name), name);
			if (byKey.size === 0) this.#childrenByKey.delete(parent);
		}
		for (let cur = path; cur !== ""; cur = parentOf(cur)) {
			const count = (this.#treeCounts.get(cur) ?? 0) - 1;
			if (count <= 0) {
				this.#treeCounts.delete(cur);
				removeIndex(this.#treeChildren, parentOf(cur), cur);
			} else this.#treeCounts.set(cur, count);
		}
		const key = folderKey(path);
		removeIndex(this.#nodesByKey, key, path);
		decAncestors(this.#nodeKeyDescendantCounts, key);
		if (node.kind === "gone") removeIndex(this.#goneByKey, key, path);
		else {
			if (!this.#unpublished(path)) {
				removeIndex(this.#publishedByKey, key, path);
				decAncestors(this.#publishedKeyDescendantCounts, key);
			}
			if (node.kind === "file" && this.#filePaths.get(node) === path) this.#filePaths.delete(node);
			if (node.origin) {
				if (node.origin.path !== path) removeIndex(this.#movedByOrigin, node.origin.path, path);
				const originKey = folderKey(node.origin.path);
				if (originKey !== key) removeIndex(this.#movedByOriginKey, originKey, path);
				removeIndex(this.#originNodesByKey, originKey, path);
				decAncestors(this.#originKeyDescendantCounts, originKey);
				decAncestors(this.#originPathDescendantCounts, node.origin.path);
			}
			if (node.kind !== "folder" && node.replaces) {
				removeIndex(this.#replacesByPath, node.replaces.path, path);
				removeIndex(this.#replacesByKey, folderKey(node.replaces.path), path);
			}
		}
	}

	pathOf(node: PendingFile): string | undefined {
		return this.#filePaths.get(node);
	}

	nodes(): ReadonlyMap<string, PendingFile | PendingFolder | PendingLink | { readonly kind: "gone" }> {
		return this.#nodes;
	}

	nodesUnder(path: string): [string, PendingFile | PendingFolder | PendingLink | { readonly kind: "gone" }][] {
		const out: [string, Node][] = [];
		this.#collectUnder(path, out);
		return out;
	}

	*liveBelow(path: string): Generator<string> {
		for (const entry of this.#live().walk(path)) if (entry.path !== path) yield entry.path;
	}

	fixedState(node: PendingFile): Pick<PendingFile, "content" | "staged"> | undefined {
		return this.#fixed.get(node);
	}

	publishedAt(path: string, version: string): void {
		const entry = this.#live().get(path);
		let mutated = false;
		for (const { node, draft } of this.#handles.values())
			if (draft?.path === path) {
				node.origin = { path, kind: "file", version, ...(entry?.version === version ? { entry } : {}) };
				mutated = true;
			}
		if (mutated) this.#mutationSeq++;
	}

	removed(): ReadonlyMap<string, LiveRef> {
		return this.#removed;
	}

	settle(keep: ReadonlySet<string>, removals: ReadonlySet<string>): void {
		for (const path of [...this.#nodes.keys()]) if (!keep.has(path)) this.#unset(path);
		for (const path of [...this.#removed.keys()]) if (!removals.has(path)) this.#deleteRemoved(path);
		for (const [path, node] of [...this.#nodes]) {
			if (node.kind === "gone") continue;
			if (node.origin && node.origin.path !== path) {
				const r = this.resolve(node.origin.path);
				if (r?.kind === "live" && r.source === node.origin.path) this.#set(node.origin.path, { kind: "gone" });
			}
			if (node.kind !== "folder" && node.replaces && node.replaces.path !== path) this.#hide(node.replaces.path);
		}
		let draftUpdated = false;
		for (const { node, draft } of this.#handles.values()) {
			if (!draft?.took || this.#takesAway(draft.took.path)) continue;
			const live = this.#live().get(draft.took.path);
			if (!node.origin && live?.kind === "file" && live.version === draft.took.version)
				node.origin = { path: draft.took.path, kind: "file", version: live.version, entry: live };
			draft.took = undefined;
			draftUpdated = true;
		}
		if (draftUpdated) this.#mutationSeq++;
	}

	settlePaths(made: ReadonlyMap<string, string>): void {
		for (const [path, version] of made) {
			const node = this.#nodes.get(path);
			if (node?.kind === "file" && node.version === version && node.open === 0) this.#unset(path);
		}
		for (const path of made.keys()) {
			const folders: string[] = [];
			for (let p = parentOf(path); p !== ""; p = parentOf(p)) {
				const node = this.#nodes.get(p);
				if (!node) break;
				if (node.kind !== "folder" || node.origin || this.#live().get(p)?.kind !== "folder") {
					folders.length = 0;
					break;
				}
				folders.push(p);
			}
			for (const folder of folders) this.#unset(folder);
		}
	}

	drop(paths: readonly string[]): void {
		for (const path of paths) {
			const node = this.#nodes.get(path);
			if (node?.kind === "gone" || (node?.kind === "file" && node.open === 0)) {
				this.#unset(path);
				const replaced = node.kind === "file" ? node.replaces?.path : undefined;
				if (replaced && replaced !== path && this.#nodes.get(replaced)?.kind === "gone") this.#unset(replaced);
			}
			if (node?.kind !== "file" || node.open === 0) this.#deleteRemoved(path);
		}
	}

	clear(): void {
		this.#nodes.clear();
		this.#children.clear();
		this.#sortedChildren.clear();
		this.#childrenByKey.clear();
		this.#publishedByKey.clear();
		this.#goneByKey.clear();
		this.#nodesByKey.clear();
		this.#nodeKeyDescendantCounts.clear();
		this.#publishedKeyDescendantCounts.clear();
		this.#movedByOrigin.clear();
		this.#movedByOriginKey.clear();
		this.#originNodesByKey.clear();
		this.#originKeyDescendantCounts.clear();
		this.#originPathDescendantCounts.clear();
		this.#replacesByPath.clear();
		this.#replacesByKey.clear();
		this.#filePaths.clear();
		this.#treeCounts.clear();
		this.#treeChildren.clear();
		this.#removed.clear();
		this.#removedByParent.clear();
		this.#removedFoldersByKey.clear();
		this.#removedFilesByKey.clear();
		this.#removedKeyDescendantCounts.clear();
		this.#mutationSeq++;
	}
}
