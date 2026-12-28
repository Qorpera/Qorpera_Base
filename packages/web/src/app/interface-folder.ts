import {
	CLOUD_MEMBER_FOLDER_PAGE,
	type CloudMemberFolderClient,
	type CloudMemberFolderFeedPosition,
} from "@qorpera/cloud-client/cloud-member-folder";
import { companyPathKey, osPath } from "@qorpera/cloud-client/company-state-shared";
import {
	decodeInterfaceFile,
	type InterfaceFile,
	type InterfaceProblem,
	parseTableFile,
	parseTableRows,
	TABLE_FILE_MAX_BYTES,
	TABLE_ROWS_MAX_BYTES,
	type TableFile,
	type TableRow,
} from "@qorpera/cloud-client/interfaces";
import { folderSources } from "./interfaces.ts";

export interface FolderProblem {
	readonly line: number | null;
	readonly message: string;
}

export interface FolderTable {
	readonly table: TableFile | null;
	readonly rows: readonly TableRow[];
	readonly problems: readonly FolderProblem[];
	readonly readable: boolean;
}

export interface InterfaceFolderState {
	readonly tables: ReadonlyMap<string, FolderTable>;
	readonly files: ReadonlyMap<string, string>;
}

export interface InterfaceFolderSource {
	readonly signal: AbortSignal;
	current(): void;
	folder(): Pick<CloudMemberFolderClient, "read" | "list" | "readFile" | "changes">;
	folderHints(onHint: (seq: number) => void): { close(): Promise<void> };
}

interface SourceSnapshot {
	readonly tables: readonly string[];
	readonly files: readonly string[];
}

const tablePath = (name: string) => osPath(`tables/${name}/table.toml`);
const rowsPath = (name: string) => osPath(`tables/${name}/rows.csv`);
const FILE_MAX_BYTES = 256 * 1024;
const READS_AT_ONCE = 6;
const POLL_MS = 60_000;
const SYNC_DELAY_MS = 1000;
const FEED_PAGES = 5;
const FEED_LIMIT = CLOUD_MEMBER_FOLDER_PAGE;

type Read = { readonly version: string; readonly text: string } | null;

function markdownText(bytes: Uint8Array): string | null {
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return null;
	}
}

function problemsOf(problems: readonly InterfaceProblem[]): FolderProblem[] {
	return problems.map(({ line, message }) => ({ line, message }));
}

async function each<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	const worker = async () => {
		while (next < items.length) await work(items[next++] as T);
	};
	await Promise.all(Array.from({ length: Math.min(READS_AT_ONCE, items.length) }, worker));
}

function sourcesKeyOf(sources: SourceSnapshot): string {
	return JSON.stringify([sources.tables, sources.files]);
}

export class CompanyInterfaceFolder {
	readonly #source: InterfaceFolderSource;
	readonly #publish: (state: InterfaceFolderState) => void;
	readonly #stop = new AbortController();
	#client?: Pick<CloudMemberFolderClient, "read" | "list" | "readFile" | "changes">;
	#hints?: { close(): Promise<void> };
	#poll?: ReturnType<typeof setInterval>;
	#syncTimer?: ReturnType<typeof setTimeout>;
	#busy = false;
	#disposed = false;
	#position: CloudMemberFolderFeedPosition | null = null;
	#oldest: number | undefined;
	#stale = false;
	#failed = 0;
	#pages: readonly InterfaceFile[] = [];
	readonly #reads = new Map<string, Read>();
	#shown: string | undefined;

	constructor(source: InterfaceFolderSource, publish: (state: InterfaceFolderState) => void) {
		this.#source = source;
		this.#publish = publish;
		source.signal.addEventListener("abort", () => this.dispose(), { once: true, signal: this.#stop.signal });
	}

	async open(): Promise<void> {
		if (this.#disposed) return;
		try {
			this.#client = this.#source.folder();
		} catch {
			return;
		}
		if (!this.#poll) {
			// WHY: Skip periodic folder polls while hidden and trigger a sync once the tab becomes visible.
			this.#poll = setInterval(() => {
				if (typeof document !== "undefined" && document.hidden) return;
				this.#schedule();
			}, POLL_MS);
			if (typeof document !== "undefined")
				document.addEventListener(
					"visibilitychange",
					() => {
						if (!document.hidden) this.#schedule();
					},
					{ signal: this.#stop.signal },
				);
		}
		await this.#run((sources) => this.#reload(sources));
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#stop.abort();
		clearInterval(this.#poll);
		clearTimeout(this.#syncTimer);
		void this.#hints?.close();
	}

	read(pages: readonly InterfaceFile[]): void {
		const before = this.#sourcesKey();
		this.#pages = pages;
		if (this.#sourcesKey() !== before) this.#schedule();
	}

	sync(): void {
		this.#schedule();
	}

	#signal(): AbortSignal {
		return AbortSignal.any([this.#stop.signal, this.#source.signal]);
	}

	#live(): void {
		this.#stop.signal.throwIfAborted();
		this.#source.current();
	}

	async #run(pass: (sources: SourceSnapshot) => Promise<void>): Promise<void> {
		if (this.#busy || this.#disposed) return;
		this.#busy = true;
		try {
			this.#live();
			const sources = this.#sources();
			await pass(sources);
			this.#live();
			this.#show(sources);
			this.#follow();
		} catch {
			/* WHY: Preserve the last published folder state on transient read failures until the next sync. */
		} finally {
			this.#busy = false;
		}
	}

	#follow(): void {
		if (this.#hints) return;
		try {
			this.#hints = this.#source.folderHints(() => this.#schedule());
		} catch {
			/* WHY: The minute poll keeps interface files updated even if realtime folder hints fail to connect. */
		}
	}

	#schedule(): void {
		if (this.#disposed || this.#syncTimer || !this.#client) return;
		this.#syncTimer = setTimeout(() => {
			this.#syncTimer = undefined;
			if (this.#busy) {
				this.#schedule();
				return;
			}
			void this.#run((sources) => this.#sync(sources));
		}, SYNC_DELAY_MS);
	}

	#readOf(path: string): Read | undefined {
		return this.#reads.get(companyPathKey(path));
	}

	async #read(path: string, max: number, decode: (bytes: Uint8Array) => string | null): Promise<void> {
		const key = companyPathKey(path);
		try {
			const read = await this.#client!.read(path, this.#signal());
			this.#live();
			this.#oldest = Math.min(this.#oldest ?? read.asOfSeq, read.asOfSeq);
			const file = read.entry?.kind === "file" ? read.entry.file : null;
			if (!read.entry || !file || file.bytes > max) {
				this.#reads.set(key, null);
				return;
			}
			if (this.#reads.get(key)?.version === read.entry.version) return;
			const bytes = await this.#client!.readFile(file, this.#signal(), max, { cached: true });
			this.#live();
			const text = decode(bytes);
			this.#reads.set(key, text === null ? null : { version: read.entry.version, text });
		} catch {
			this.#live();
			this.#failed += 1;
			this.#stale = true;
		}
	}

	async #reload(sources: SourceSnapshot): Promise<void> {
		this.#oldest = undefined;
		this.#failed = 0;
		this.#stale = true;
		await this.#readSources(sources, () => true);
		if (this.#failed > 0 && this.#oldest === undefined) throw new Error("Nothing the pages read could be read");
		this.#forget(sources);
		this.#stale = this.#failed > 0;
		this.#position = this.#oldest === undefined ? null : { afterSeq: this.#oldest, cursor: null };
	}

	async #sync(sources: SourceSnapshot): Promise<void> {
		let position = this.#position;
		if (!position || this.#stale) {
			await this.#reload(sources);
			return;
		}
		const touched = new Set<string>();
		for (let pages = 0; ; pages++) {
			if (pages === FEED_PAGES) {
				await this.#reload(sources);
				return;
			}
			const page = await this.#client!.changes(position, FEED_LIMIT, this.#signal());
			this.#live();
			if (page.resync || !page.next || page.events.some((event) => event.kind === "authority")) {
				await this.#reload(sources);
				return;
			}
			for (const event of page.events)
				if (event.kind === "change_set")
					for (const change of event.changes) touched.add(companyPathKey(change.path));
			position = page.next;
			if (!page.more) break;
		}
		await this.#refresh(sources, [...touched]);
		this.#position = position;
	}

	async #refresh(sources: SourceSnapshot, touched: readonly string[]): Promise<void> {
		this.#failed = 0;
		const hit = (path: string) => {
			const key = companyPathKey(path);
			return touched.some((changed) => key === changed || key.startsWith(`${changed}/`));
		};
		await this.#readSources(sources, hit);
		this.#forget(sources);
	}

	async #readSources(sources: SourceSnapshot, again: (path: string) => boolean): Promise<void> {
		const { tables, files } = sources;
		const reads: [string, number, (bytes: Uint8Array) => string | null][] = [
			...tables.flatMap((name): [string, number, (bytes: Uint8Array) => string | null][] => [
				[tablePath(name), TABLE_FILE_MAX_BYTES, decodeInterfaceFile],
				[rowsPath(name), TABLE_ROWS_MAX_BYTES, decodeInterfaceFile],
			]),
			...files.map((path): [string, number, (bytes: Uint8Array) => string | null] => [
				path,
				FILE_MAX_BYTES,
				markdownText,
			]),
		];
		await each(
			reads.filter(([path]) => again(path) || this.#readOf(path) === undefined),
			([path, max, decode]) => this.#read(path, max, decode),
		);
	}

	#sources(): SourceSnapshot {
		const tables = new Set<string>();
		const files = new Set<string>();
		for (const file of this.#pages) {
			const sources = folderSources(file);
			for (const name of sources.tables) tables.add(name);
			for (const path of sources.files) files.add(path);
		}
		return { tables: [...tables].sort(), files: [...files].sort() };
	}

	#sourcesKey(): string {
		return sourcesKeyOf(this.#sources());
	}

	#forget(sources: SourceSnapshot): void {
		const { tables, files } = sources;
		const kept = new Set(
			[...tables.flatMap((name) => [tablePath(name), rowsPath(name)]), ...files].map(companyPathKey),
		);
		for (const key of [...this.#reads.keys()]) if (!kept.has(key)) this.#reads.delete(key);
	}

	#state(sources: SourceSnapshot): InterfaceFolderState {
		const { tables: tableNames, files: filePaths } = sources;
		const tables = new Map<string, FolderTable>();
		const unread: FolderTable = { table: null, rows: [], problems: [], readable: false };
		for (const name of tableNames) {
			const definition = this.#readOf(tablePath(name));
			if (definition === undefined) tables.set(name, unread);
			if (!definition) continue;
			const rows = this.#readOf(rowsPath(name));
			const parsed = parseTableFile(definition.text);
			if (!parsed.ok) {
				tables.set(name, { table: null, rows: [], problems: problemsOf(parsed.problems), readable: false });
				continue;
			}
			if (rows === undefined) {
				tables.set(name, { ...unread, table: parsed.file });
				continue;
			}
			const read = rows ? parseTableRows(parsed.file, rows.text) : { rows: [], problems: [], readable: true };
			tables.set(name, {
				table: parsed.file,
				rows: read.rows,
				problems: problemsOf(read.problems),
				readable: read.readable,
			});
		}
		const files = new Map<string, string>();
		for (const path of filePaths) {
			const read = this.#readOf(path);
			if (read) files.set(path, read.text);
		}
		return { tables, files };
	}

	#show(sources: SourceSnapshot): void {
		const versions = JSON.stringify([
			sourcesKeyOf(sources),
			[...this.#reads.entries()].map(([key, read]) => [key, read?.version ?? null]).sort(),
		]);
		if (versions === this.#shown) return;
		this.#shown = versions;
		this.#publish(this.#state(sources));
	}
}
