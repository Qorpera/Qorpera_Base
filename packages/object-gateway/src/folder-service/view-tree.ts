import { createHash } from "node:crypto";
import { folderKey } from "@qorpera/contracts";
import type { CoreEntry, CoreReceipt, FeedChange } from "./core.ts";
import type { WireEntry } from "./protocol.ts";

export interface TreeEntry {
	readonly path: string;
	readonly kind: "file" | "folder" | "symlink";
	readonly version: string;
	readonly target?: string;
	readonly manifestSha256?: string;
	readonly fileSha256?: string;
	readonly bytes: number;
	readonly mediaType?: string;
	readonly executable: boolean;
	readonly mtimeMs: number;
	readonly implicit: boolean;
	readonly authority?: CoreReceipt;
}

export interface TreeDelta {
	readonly path: string;
	readonly entry: TreeEntry | undefined;
}

const MAX_DELTAS = 512;

export type ChildrenResult =
	| { readonly entries: readonly WireEntry[]; readonly next: string | null }
	| "not_found"
	| "not_a_folder";

const ROOT: TreeEntry = {
	path: "",
	kind: "folder",
	version: "",
	bytes: 0,
	executable: false,
	mtimeMs: 0,
	implicit: true,
};

export function parentOf(path: string): string {
	const slash = path.lastIndexOf("/");
	return slash < 0 ? "" : path.slice(0, slash);
}

export function nameOf(path: string): string {
	return path.slice(path.lastIndexOf("/") + 1);
}

const HIGH_CODE_UNIT = /[\uD800-\uFFFF]/;

function codeUnitOrder(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

export function byteOrder(a: string, b: string): number {
	if (a === b) return 0;
	// WHY: UTF-16 code units < 0xD800 share exact UTF-8 byte order; avoid allocating two Buffers per comparison under --jitless.
	if (!HIGH_CODE_UNIT.test(a) && !HIGH_CODE_UNIT.test(b)) return a < b ? -1 : 1;
	return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

export function sortByteOrder(names: string[]): string[] {
	// WHY: check once per folder so ASCII/BMP folders sort via native code-unit comparison without per-comparison regex or Buffer overhead.
	return names.sort(names.some((name) => HIGH_CODE_UNIT.test(name)) ? byteOrder : codeUnitOrder);
}

export function treeOrder(a: string, b: string): number {
	if (a === b) return 0;
	if (a === "") return -1;
	if (b === "") return 1;
	let ai = 0;
	let bi = 0;
	for (;;) {
		const aSlash = a.indexOf("/", ai);
		const bSlash = b.indexOf("/", bi);
		const aEnd = aSlash < 0 ? a.length : aSlash;
		const bEnd = bSlash < 0 ? b.length : bSlash;
		const order = byteOrder(a.slice(ai, aEnd), b.slice(bi, bEnd));
		if (order !== 0) return order;
		if (aSlash < 0 || bSlash < 0) return aSlash < 0 ? (bSlash < 0 ? 0 : -1) : 1;
		ai = aSlash + 1;
		bi = bSlash + 1;
	}
}

function entryOf(e: CoreEntry, previous: TreeEntry | undefined, folder: TreeEntry | undefined): TreeEntry {
	const time =
		e.updatedAtMs !== undefined ? e.updatedAtMs : e.updatedAt === undefined ? Number.NaN : Date.parse(e.updatedAt);
	const authority = e.authority ?? previous?.authority ?? folder?.authority;
	return {
		path: e.path,
		kind: e.kind,
		version: e.version,
		...(e.kind === "symlink" && e.target !== undefined ? { target: e.target } : {}),
		...(e.manifestSha256 === undefined ? {} : { manifestSha256: e.manifestSha256 }),
		...(e.fileSha256 === undefined ? {} : { fileSha256: e.fileSha256 }),
		bytes: e.kind === "file" ? (e.bytes ?? 0) : e.kind === "symlink" ? Buffer.byteLength(e.target ?? "") : 0,
		...(e.mediaType === undefined ? {} : { mediaType: e.mediaType }),
		executable: e.kind === "file" && e.executable === true,
		mtimeMs: Number.isFinite(time) ? time : (previous?.mtimeMs ?? 0),
		implicit: false,
		...(authority === undefined ? {} : { authority }),
	};
}

function sameReceipt(a: CoreReceipt | undefined, b: CoreReceipt | undefined): boolean {
	return (
		a === b ||
		(a !== undefined &&
			b !== undefined &&
			a.resourceId === b.resourceId &&
			a.resourceRevision === b.resourceRevision &&
			a.grantId === b.grantId &&
			a.grantRevision === b.grantRevision)
	);
}

function same(a: TreeEntry, b: TreeEntry): boolean {
	return (
		a.kind === b.kind &&
		a.version === b.version &&
		a.bytes === b.bytes &&
		a.executable === b.executable &&
		a.mtimeMs === b.mtimeMs &&
		a.manifestSha256 === b.manifestSha256 &&
		a.target === b.target &&
		sameReceipt(a.authority, b.authority)
	);
}

function entryDigest(entry: TreeEntry): { readonly hi: bigint; readonly lo: bigint } {
	const authority = entry.authority;
	const input =
		authority !== undefined
			? `${entry.path}:${entry.version}:${authority.resourceId}:${authority.resourceRevision}:${authority.grantId ?? ""}:${authority.grantRevision ?? ""}`
			: `${entry.path}:${entry.version}`;
	const digest = createHash("sha256").update(input, "utf8").digest();
	return { hi: digest.readBigUInt64BE(0), lo: digest.readBigUInt64BE(8) };
}

export function wireEntry(e: TreeEntry): WireEntry {
	return {
		name: nameOf(e.path),
		kind: e.kind,
		size: e.kind === "folder" ? 0 : e.bytes,
		mtimeMs: e.mtimeMs,
		executable: e.executable,
		version: e.version,
		...(e.authority === undefined ? {} : { authority: e.authority }),
	};
}

export class ViewTree {
	readonly #entries = new Map<string, TreeEntry>();
	readonly #children = new Map<string, Set<string>>();
	readonly #sorted = new Map<string, string[]>();
	readonly #namesByKey = new Map<string, Map<string, string[]>>();
	readonly #deltas: { readonly rev: number; readonly path: string; readonly entry: TreeEntry | undefined }[] = [];
	#deltaBaseRev = 0;
	#revision = 0;
	#explicitCount = 0;
	#digestHi = 0n;
	#digestLo = 0n;
	// WHY: Bulk listing loads thousands of entries before entriesDigest is read; deferring hashing avoids wasted SHA-256 calls under --jitless.
	#digestDirty = true;

	get size(): number {
		return this.#entries.size;
	}

	get explicitSize(): number {
		return this.#explicitCount;
	}

	get entriesDigest(): string {
		if (this.#digestDirty) {
			let hi = 0n;
			let lo = 0n;
			for (const entry of this.#entries.values()) {
				if (entry.implicit) continue;
				const next = entryDigest(entry);
				hi ^= next.hi;
				lo ^= next.lo;
			}
			this.#digestHi = hi;
			this.#digestLo = lo;
			this.#digestDirty = false;
		}
		return this.#digestHi.toString(16).padStart(16, "0") + this.#digestLo.toString(16).padStart(16, "0");
	}

	get revision(): number {
		return this.#revision;
	}

	changesSince(revision: number): readonly TreeDelta[] | undefined {
		if (revision === this.#revision) return [];
		if (revision < this.#deltaBaseRev || revision > this.#revision) return undefined;
		const latest = new Map<string, TreeEntry | undefined>();
		for (let i = this.#deltas.length - 1; i >= 0; i--) {
			const delta = this.#deltas[i]!;
			if (delta.rev <= revision) break;
			if (!latest.has(delta.path)) latest.set(delta.path, delta.entry);
		}
		const out: TreeDelta[] = [];
		for (const [path, entry] of latest) out.push({ path, entry });
		return out;
	}

	get(path: string): TreeEntry | undefined {
		return path === "" ? ROOT : this.#entries.get(path);
	}

	paths(): IterableIterator<string> {
		return this.#entries.keys();
	}

	children(path: string, after: string | undefined, limit: number, links = true): ChildrenResult {
		const folder = this.get(path);
		if (!folder) return "not_found";
		if (folder.kind !== "folder") return "not_a_folder";
		const names = this.#names(path);
		let start = 0;
		if (after !== undefined) {
			let lo = 0;
			let hi = names.length;
			while (lo < hi) {
				const mid = (lo + hi) >>> 1;
				if (byteOrder(names[mid]!, after) <= 0) lo = mid + 1;
				else hi = mid;
			}
			start = lo;
		}
		const prefix = path === "" ? "" : `${path}/`;
		if (links) {
			const page = names.slice(start, start + limit);
			return {
				entries: page.map((name) => wireEntry(this.#entries.get(prefix + name)!)),
				next: start + limit < names.length ? page[page.length - 1]! : null,
			};
		}
		const entries: WireEntry[] = [];
		let i = start;
		for (; i < names.length && entries.length < limit; i++) {
			const entry = this.#entries.get(prefix + names[i]!)!;
			if (entry.kind !== "symlink") entries.push(wireEntry(entry));
		}
		while (i < names.length && this.#entries.get(prefix + names[i]!)!.kind === "symlink") i++;
		return { entries, next: i < names.length ? entries[entries.length - 1]!.name : null };
	}

	*walk(path: string, from?: string): Generator<TreeEntry> {
		const entry = this.get(path);
		if (!entry) return;
		if (from === undefined || from === path) {
			yield entry;
			if (entry.kind !== "folder") return;
			for (const name of this.#names(path)) yield* this.walk(path === "" ? name : `${path}/${name}`);
			return;
		}
		const prefix = path === "" ? "" : `${path}/`;
		if (!from.startsWith(prefix)) {
			if (path !== "" && treeOrder(from, path) < 0) yield* this.walk(path);
			return;
		}
		if (entry.kind !== "folder") return;
		yield* this.#walkFrom(path, from.slice(prefix.length).split("/"));
	}

	*#walkFrom(path: string, rest: readonly string[]): Generator<TreeEntry> {
		const names = this.#names(path);
		const first = rest[0]!;
		let lo = 0;
		let hi = names.length;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			if (byteOrder(names[mid]!, first) < 0) lo = mid + 1;
			else hi = mid;
		}
		const join = (name: string): string => (path === "" ? name : `${path}/${name}`);
		if (lo < names.length && names[lo] === first) {
			const child = this.get(join(first));
			if (rest.length === 1) yield* this.walk(join(first));
			else if (child?.kind === "folder") yield* this.#walkFrom(join(first), rest.slice(1));
			lo++;
		}
		for (let i = lo; i < names.length; i++) yield* this.walk(join(names[i]!));
	}

	names(path: string): readonly string[] {
		return this.get(path)?.kind === "folder" ? this.#names(path) : [];
	}

	namesForKey(path: string, key: string): readonly string[] {
		if (this.get(path)?.kind !== "folder") return [];
		let index = this.#namesByKey.get(path);
		if (!index) {
			index = new Map();
			for (const name of this.#names(path)) {
				const k = folderKey(name);
				let bucket = index.get(k);
				if (!bucket) {
					bucket = [];
					index.set(k, bucket);
				}
				bucket.push(name);
			}
			this.#namesByKey.set(path, index);
		}
		return index.get(key) ?? [];
	}

	#names(path: string): readonly string[] {
		let names = this.#sorted.get(path);
		if (!names) {
			names = sortByteOrder([...(this.#children.get(path) ?? [])].filter((n) => Buffer.byteLength(n) <= 255));
			this.#sorted.set(path, names);
		}
		return names;
	}

	put(e: CoreEntry, replaced?: (old: TreeEntry) => void): string[] {
		const changed: string[] = [];
		const ancestors: string[] = [];
		for (let p = parentOf(e.path); p !== ""; p = parentOf(p)) ancestors.push(p);
		for (const p of ancestors.reverse()) {
			const existing = this.#entries.get(p);
			if (existing && existing.kind !== "folder") {
				for (const removedPath of this.remove(p, replaced)) changed.push(removedPath);
			}
			if (!this.#entries.has(p)) {
				this.#link({ ...ROOT, path: p });
				changed.push(p);
			}
		}
		const previous = this.#entries.get(e.path);
		if (previous?.kind === "folder" && e.kind !== "folder") this.#removeBelowInto(e.path, changed, replaced);
		const next = entryOf(e, previous, this.#withReceipt(parentOf(e.path)));
		if (previous && previous.kind !== "folder" && (next.kind !== previous.kind || next.version !== previous.version))
			replaced?.(previous);
		if (!previous || !same(previous, next) || previous.implicit) changed.push(e.path);
		this.#link(next);
		return changed;
	}

	remove(path: string, replaced?: (old: TreeEntry) => void): string[] {
		if (path === "" || !this.#entries.has(path)) return [];
		const changed: string[] = [];
		this.#removeBelowInto(path, changed, replaced);
		const removed = this.#entries.get(path);
		if (removed && removed.kind !== "folder") replaced?.(removed);
		this.#unlink(path);
		changed.push(path);
		for (let p = parentOf(path); p !== ""; p = parentOf(p)) {
			const folder = this.#entries.get(p);
			if (!folder?.implicit || (this.#children.get(p)?.size ?? 0) > 0) break;
			this.#unlink(p);
			changed.push(p);
		}
		return changed;
	}

	apply(change: FeedChange, replaced?: (old: TreeEntry) => void): string[] {
		switch (change.op) {
			case "delete":
			case "move_out":
				return this.remove(change.path, replaced);
			case "mkdir":
				return this.put({ ...change, kind: "folder" }, replaced);
			default:
				return this.put(change, replaced);
		}
	}

	static diff(before: ViewTree, after: ViewTree): string[] {
		const changed: string[] = [];
		for (const [path, entry] of before.#entries) {
			const next = after.#entries.get(path);
			if (!next || !same(entry, next)) changed.push(path);
		}
		for (const path of after.#entries.keys()) if (!before.#entries.has(path)) changed.push(path);
		return changed;
	}

	#withReceipt(path: string): TreeEntry | undefined {
		for (let p = path; p !== ""; p = parentOf(p)) {
			const entry = this.#entries.get(p);
			if (entry?.authority) return entry;
		}
		return undefined;
	}

	#recordDelta(path: string, entry: TreeEntry | undefined): void {
		this.#revision++;
		if (this.#deltas.length >= MAX_DELTAS * 2) {
			this.#deltas.splice(0, MAX_DELTAS);
			this.#deltaBaseRev = this.#deltas[0]!.rev - 1;
		}
		this.#deltas.push({ rev: this.#revision, path, entry });
	}

	#link(entry: TreeEntry): void {
		this.#recordDelta(entry.path, entry);
		const existing = this.#entries.get(entry.path);
		if (existing && !existing.implicit) {
			this.#explicitCount--;
			if (!this.#digestDirty) {
				const prev = entryDigest(existing);
				this.#digestHi ^= prev.hi;
				this.#digestLo ^= prev.lo;
			}
		}
		if (!entry.implicit) {
			this.#explicitCount++;
			if (!this.#digestDirty) {
				const next = entryDigest(entry);
				this.#digestHi ^= next.hi;
				this.#digestLo ^= next.lo;
			}
		}
		const parent = parentOf(entry.path);
		this.#entries.set(entry.path, entry);
		let names = this.#children.get(parent);
		if (!names) {
			names = new Set();
			this.#children.set(parent, names);
		}
		if (!names.has(nameOf(entry.path))) {
			names.add(nameOf(entry.path));
			this.#sorted.delete(parent);
			this.#namesByKey.delete(parent);
		}
	}

	#unlink(path: string): void {
		this.#recordDelta(path, undefined);
		const existing = this.#entries.get(path);
		if (existing && !existing.implicit) {
			this.#explicitCount--;
			if (!this.#digestDirty) {
				const prev = entryDigest(existing);
				this.#digestHi ^= prev.hi;
				this.#digestLo ^= prev.lo;
			}
		}
		const parent = parentOf(path);
		this.#entries.delete(path);
		this.#children.delete(path);
		this.#sorted.delete(path);
		this.#namesByKey.delete(path);
		const names = this.#children.get(parent);
		if (names?.delete(nameOf(path))) {
			this.#sorted.delete(parent);
			this.#namesByKey.delete(parent);
		}
	}

	#removeBelowInto(path: string, changed: string[], replaced?: (old: TreeEntry) => void): void {
		const top = this.#children.get(path);
		if (!top || top.size === 0) return;
		const stack: { path: string; expanded: boolean }[] = [];
		const topNames = [...top];
		for (let i = topNames.length - 1; i >= 0; i--) {
			stack.push({ path: `${path}/${topNames[i]!}`, expanded: false });
		}
		while (stack.length > 0) {
			const frame = stack[stack.length - 1]!;
			if (!frame.expanded) {
				frame.expanded = true;
				const names = this.#children.get(frame.path);
				if (names && names.size > 0) {
					const list = [...names];
					for (let i = list.length - 1; i >= 0; i--) {
						stack.push({ path: `${frame.path}/${list[i]!}`, expanded: false });
					}
					continue;
				}
			}
			stack.pop();
			const removed = this.#entries.get(frame.path);
			if (removed && removed.kind !== "folder") replaced?.(removed);
			this.#unlink(frame.path);
			changed.push(frame.path);
		}
	}
}
