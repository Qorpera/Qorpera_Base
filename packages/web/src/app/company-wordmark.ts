import {
	readSurfaceLayout,
	type StudioBinaryRef,
	SURFACE_LAYOUT_PATH,
	type SurfaceBrandMarkBlock,
} from "@qorpera/contracts";
import { companyDisplayName, showCompanyName } from "../ui/company-name.ts";
import {
	activeBrandTheme,
	BRAND_PREFETCH_CONCURRENCY,
	BRAND_SVG_FILE_RE,
	type BrandFolderReader,
	BrandStoragePersister,
	brandBytesToDataUrl,
	brandCanonicalPaths,
	brandRasterMediaType,
	brandSvgToDataUrl,
	clearIdentityFolderProbesForAccount,
	collectBrandMarkBlocks,
	forgetIdentityFolderProbe,
	isValidCachedBrandUrl,
	MAX_BRAND_PREFETCH_BATCH,
	MAX_MEMORY_BRAND_COMPANIES,
	MAX_STORED_BRAND_COMPANIES,
	MAX_STORED_BRAND_TOTAL_CHARS,
	resolveBrandAssetsFromProbe,
	resolveBrandIdentityPath,
	sharedIdentityFolderProbe,
} from "./identity-brand-cache.ts";
import {
	type CompanyIdentityFiles,
	type IdentityWordmarkStatus,
	identityWordmarkStatus,
	type SurfacesStore,
} from "./surfaces-store.ts";

export type CompanyWordmarkAsset =
	| { readonly kind: "svg"; readonly src: string }
	| { readonly kind: "binary"; readonly ref: StudioBinaryRef };

export interface CompanyWordmarks {
	readonly light?: CompanyWordmarkAsset;
	readonly dark?: CompanyWordmarkAsset;
}

export interface CachedCompanyWordmarks {
	readonly light?: string;
	readonly dark?: string;
}

export type WordmarkFolderReader = BrandFolderReader;

const WORDMARK_RE = /wordmark|\bordmærke\b/i;
const BINARY_RETRY_MS = 60_000;
const MAX_WORDMARK_TEXT_BYTES = 256 * 1024;
const STORAGE_KEY_PREFIX = "qorpera.web.company-wordmarks.v1";
const EMPTY_WORDMARKS: CompanyWordmarks = {};
const resolvedByIdentity = new WeakMap<CompanyIdentityFiles, CompanyWordmarks>();

type CacheEntry = { readonly kind: "marks"; readonly marks: CachedCompanyWordmarks } | { readonly kind: "none" };

interface WordmarkCandidatePaths {
	readonly lightPaths: readonly string[];
	readonly darkPaths: readonly string[];
}

function layoutWordmarkBlocks(layoutText: string | undefined): readonly SurfaceBrandMarkBlock[] {
	if (!layoutText) return [];
	const read = readSurfaceLayout(layoutText);
	if (!("layout" in read)) return [];
	const marks: SurfaceBrandMarkBlock[] = [];
	for (const tab of read.layout.tabs) collectBrandMarkBlocks(tab.blocks, marks);
	return marks.filter(
		(block) =>
			(block.id !== undefined && WORDMARK_RE.test(block.id)) ||
			(block.heading !== undefined && WORDMARK_RE.test(block.heading)) ||
			WORDMARK_RE.test(block.from),
	);
}

function wordmarkCandidatePaths(layoutText: string | undefined, folderRoot: string): WordmarkCandidatePaths {
	const roots = !folderRoot ? ["identity", ""] : folderRoot === "identity" ? ["identity"] : [folderRoot, "identity"];
	const blocks = layoutWordmarkBlocks(layoutText);
	const lightPaths: string[] = [];
	const darkDedicatedPaths: string[] = [];
	const darkFallbackPaths: string[] = [];
	for (const block of blocks) {
		const hasLight = block.grounds.includes("light");
		const hasDark = block.grounds.includes("dark");
		const fromPath = resolveBrandIdentityPath(folderRoot, block.from);
		if (hasLight && fromPath) lightPaths.push(fromPath);
		if (hasDark && fromPath) {
			if (!hasLight) darkDedicatedPaths.push(fromPath);
			else darkFallbackPaths.push(fromPath);
		}
	}
	if (darkDedicatedPaths.length === 0) darkDedicatedPaths.push(...brandCanonicalPaths(roots, "wordmark-dark"));
	if (blocks.length === 0) {
		lightPaths.push(...brandCanonicalPaths(roots, "wordmark"), ...brandCanonicalPaths(roots, "wordmark-light"));
		darkFallbackPaths.push(...brandCanonicalPaths(roots, "wordmark"));
	}
	return { lightPaths, darkPaths: [...darkDedicatedPaths, ...darkFallbackPaths] };
}

function readAsset(path: string | undefined, identity: CompanyIdentityFiles): CompanyWordmarkAsset | undefined {
	if (!path) return undefined;
	if (BRAND_SVG_FILE_RE.test(path)) {
		const src = identity.files[path] ? brandSvgToDataUrl(identity.files[path]) : undefined;
		if (src) return { kind: "svg", src };
	}
	const binary = identity.binaries[path];
	return binary ? { kind: "binary", ref: binary } : undefined;
}

function firstAsset(paths: readonly string[], identity: CompanyIdentityFiles): CompanyWordmarkAsset | undefined {
	for (const path of paths) {
		const asset = readAsset(path, identity);
		if (asset) return asset;
	}
	return undefined;
}

export function resolveCompanyWordmarks(identity: CompanyIdentityFiles | null): CompanyWordmarks {
	if (!identity) return EMPTY_WORDMARKS;
	const cached = resolvedByIdentity.get(identity);
	if (cached) return cached;
	const folderRoot = identity.folderRoot.replace(/^\/+|\/+$/g, "");
	const layoutText =
		identity.files[folderRoot ? `${folderRoot}/${SURFACE_LAYOUT_PATH}` : SURFACE_LAYOUT_PATH] ??
		(!folderRoot ? identity.files[`identity/${SURFACE_LAYOUT_PATH}`] : undefined);
	const { lightPaths, darkPaths } = wordmarkCandidatePaths(layoutText, folderRoot);
	const light = firstAsset(lightPaths, identity);
	const dark = firstAsset(darkPaths, identity);
	const result: CompanyWordmarks =
		light || dark ? { ...(light ? { light } : {}), ...(dark ? { dark } : {}) } : EMPTY_WORDMARKS;
	resolvedByIdentity.set(identity, result);
	return result;
}

export function wordmarkForTheme(
	wordmarks: CompanyWordmarks,
	theme: "light" | "dark",
): CompanyWordmarkAsset | undefined {
	return theme === "dark" ? wordmarks.dark : wordmarks.light;
}

async function readFolderWordmarks(
	scope: string,
	userId: string | undefined,
	profileId: string,
	folder: WordmarkFolderReader,
	signal: AbortSignal,
): Promise<CachedCompanyWordmarks | null | undefined> {
	const probe = await sharedIdentityFolderProbe(scope, userId, profileId, folder, signal, false);
	if (!probe || signal.aborted) return undefined;
	const candidates = wordmarkCandidatePaths(probe.layoutText, "identity");
	return resolveBrandAssetsFromProbe(folder, probe, candidates, MAX_WORDMARK_TEXT_BYTES, signal, false);
}

export class CompanyWordmarkCache {
	readonly #scope: string;
	readonly #entries = new Map<string, CacheEntry>();
	readonly #liveRevisions = new Map<string, number>();
	readonly #inFlight = new Map<string, Promise<void>>();
	readonly #listeners = new Map<string, Set<() => void>>();
	readonly #persister: BrandStoragePersister;
	#userId: string | undefined;
	#generation = 0;
	#prefetchAbort = new AbortController();

	constructor(scope = "") {
		this.#scope = scope;
		this.#persister = new BrandStoragePersister(() => this.#persistNow());
	}

	#storageKey(userId: string): string {
		return this.#scope ? `${STORAGE_KEY_PREFIX}:${this.#scope}:${userId}` : `${STORAGE_KEY_PREFIX}:${userId}`;
	}

	setAccount(userId: string | undefined, clearPreviousStorage = false): void {
		if (userId === this.#userId) return;
		const previous = this.#userId;
		if (clearPreviousStorage) this.#persister.cancel();
		else this.#persister.flush();
		clearIdentityFolderProbesForAccount(this.#scope, previous);
		if (previous && clearPreviousStorage) {
			try {
				localStorage.removeItem(this.#storageKey(previous));
			} catch {
				// WHY: Storage can be unavailable in restricted contexts; in-memory state still clears below.
			}
		}
		this.#generation++;
		this.#prefetchAbort.abort();
		this.#prefetchAbort = new AbortController();
		this.#entries.clear();
		this.#liveRevisions.clear();
		this.#inFlight.clear();
		this.#userId = userId;
		if (userId) this.#hydrate(userId);
		for (const profileId of [...this.#listeners.keys()]) this.#notify(profileId);
	}

	get(profileId: string): CachedCompanyWordmarks | undefined {
		const id = profileId.toLowerCase();
		const entry = this.#entries.get(id);
		if (!entry) return undefined;
		this.#entries.delete(id);
		this.#entries.set(id, entry);
		return entry.kind === "marks" ? entry.marks : undefined;
	}

	has(profileId: string): boolean {
		return this.#entries.has(profileId.toLowerCase());
	}

	subscribe(profileId: string, listener: () => void): () => void {
		const id = profileId.toLowerCase();
		let listeners = this.#listeners.get(id);
		if (!listeners) {
			listeners = new Set();
			this.#listeners.set(id, listeners);
		}
		listeners.add(listener);
		return () => {
			listeners?.delete(listener);
			if (listeners?.size === 0) this.#listeners.delete(id);
		};
	}

	set(profileId: string, marks: CachedCompanyWordmarks, source: "live" | "prefetch", startLiveRev?: number): void {
		const id = profileId.toLowerCase();
		if (source === "prefetch") {
			if (startLiveRev !== undefined && (this.#liveRevisions.get(id) ?? 0) !== startLiveRev) return;
		} else {
			this.#liveRevisions.set(id, (this.#liveRevisions.get(id) ?? 0) + 1);
		}
		const cleaned: CachedCompanyWordmarks = {
			...(marks.light ? { light: marks.light } : {}),
			...(marks.dark ? { dark: marks.dark } : {}),
		};
		if (!cleaned.light && !cleaned.dark) {
			this.setNone(id, source, startLiveRev);
			return;
		}
		const prev = this.#entries.get(id);
		const unchanged =
			prev?.kind === "marks" && prev.marks.light === cleaned.light && prev.marks.dark === cleaned.dark;
		this.#put(id, { kind: "marks", marks: cleaned });
		if (unchanged) return;
		this.#persist();
		this.#notify(id);
	}

	setNone(profileId: string, source: "live" | "prefetch", startLiveRev?: number): void {
		const id = profileId.toLowerCase();
		if (source === "prefetch") {
			if (startLiveRev !== undefined && (this.#liveRevisions.get(id) ?? 0) !== startLiveRev) return;
			// WHY: A fast identity/ probe may miss custom folder roots or staged preview marks; never evict a warmer entry.
			if (this.#entries.has(id)) return;
			this.#put(id, { kind: "none" });
			return;
		}
		this.#liveRevisions.set(id, (this.#liveRevisions.get(id) ?? 0) + 1);
		const prev = this.#entries.get(id);
		const hadMarks = prev?.kind === "marks";
		this.#put(id, { kind: "none" });
		if (hadMarks) {
			this.#persist();
			this.#notify(id);
		}
	}

	forget(profileId: string): void {
		const id = profileId.toLowerCase();
		forgetIdentityFolderProbe(this.#scope, this.#userId, id);
		this.#liveRevisions.set(id, (this.#liveRevisions.get(id) ?? 0) + 1);
		const prev = this.#entries.get(id);
		this.#entries.delete(id);
		if (prev?.kind === "marks") {
			this.#persist();
			this.#notify(id);
		}
	}

	prefetch(
		profileId: string,
		createFolder: (signal: AbortSignal) => WordmarkFolderReader,
		signal?: AbortSignal,
	): Promise<void> {
		const id = profileId.toLowerCase();
		if (this.#entries.has(id)) return Promise.resolve();
		const running = this.#inFlight.get(id);
		if (running) return running;
		const generation = this.#generation;
		const userId = this.#userId;
		const startLiveRev = this.#liveRevisions.get(id) ?? 0;
		const requestSignal = signal ? AbortSignal.any([this.#prefetchAbort.signal, signal]) : this.#prefetchAbort.signal;
		if (requestSignal.aborted) return Promise.resolve();
		const run = async (): Promise<void> => {
			try {
				const folder = createFolder(requestSignal);
				const found = await readFolderWordmarks(this.#scope, userId, id, folder, requestSignal);
				if (generation !== this.#generation || requestSignal.aborted || found === undefined) return;
				if (found === null) this.setNone(id, "prefetch", startLiveRev);
				else this.set(id, found, "prefetch", startLiveRev);
			} catch {
				// WHY: Prefetch is best-effort; full SurfacesStore loading remains the authoritative path.
			}
		};
		const work = run().finally(() => {
			if (this.#inFlight.get(id) === work) this.#inFlight.delete(id);
		});
		this.#inFlight.set(id, work);
		return work;
	}

	async prefetchMany(
		targets: readonly {
			readonly profileId: string;
			readonly createFolder: (signal: AbortSignal) => WordmarkFolderReader;
		}[],
		signal?: AbortSignal,
	): Promise<void> {
		const queued: {
			readonly profileId: string;
			readonly createFolder: (signal: AbortSignal) => WordmarkFolderReader;
		}[] = [];
		const seen = new Set<string>();
		for (const target of targets) {
			const id = target.profileId.toLowerCase();
			if (seen.has(id) || this.#entries.has(id) || this.#inFlight.has(id)) continue;
			seen.add(id);
			queued.push(target);
			if (queued.length >= MAX_BRAND_PREFETCH_BATCH) break;
		}
		if (queued.length === 0) return;
		await this.#persister.batch(async () => {
			let next = 0;
			const worker = async (): Promise<void> => {
				while (!this.#prefetchAbort.signal.aborted && !signal?.aborted) {
					const index = next++;
					if (index >= queued.length) return;
					const target = queued[index]!;
					await this.prefetch(target.profileId, target.createFolder, signal);
				}
			};
			await Promise.all(Array.from({ length: Math.min(BRAND_PREFETCH_CONCURRENCY, queued.length) }, () => worker()));
		});
	}

	dispose(): void {
		this.#persister.dispose();
		clearIdentityFolderProbesForAccount(this.#scope, this.#userId);
		this.#generation++;
		this.#prefetchAbort.abort();
		this.#entries.clear();
		this.#liveRevisions.clear();
		this.#inFlight.clear();
		this.#listeners.clear();
		this.#userId = undefined;
	}

	#put(id: string, entry: CacheEntry): void {
		this.#entries.delete(id);
		this.#entries.set(id, entry);
		while (this.#entries.size > MAX_MEMORY_BRAND_COMPANIES) {
			const oldest = this.#entries.keys().next().value;
			if (oldest === undefined) break;
			this.#entries.delete(oldest);
		}
	}

	#notify(id: string): void {
		const listeners = this.#listeners.get(id);
		if (!listeners) return;
		for (const listener of [...listeners]) listener();
	}

	#hydrate(userId: string): void {
		let raw: string | null = null;
		try {
			raw = localStorage.getItem(this.#storageKey(userId));
		} catch {
			return;
		}
		if (!raw) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			return;
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
		let count = 0;
		for (const [key, value] of Object.entries(parsed)) {
			if (count >= MAX_STORED_BRAND_COMPANIES) break;
			if (!value || typeof value !== "object" || Array.isArray(value)) continue;
			const record = value as Record<string, unknown>;
			const light = isValidCachedBrandUrl(record.light) ? record.light : undefined;
			const dark = isValidCachedBrandUrl(record.dark) ? record.dark : undefined;
			if (!light && !dark) continue;
			this.#entries.set(key.toLowerCase(), {
				kind: "marks",
				marks: { ...(light ? { light } : {}), ...(dark ? { dark } : {}) },
			});
			count++;
		}
	}

	#persist(): void {
		if (!this.#userId) return;
		this.#persister.schedule();
	}

	#persistNow(): void {
		const userId = this.#userId;
		if (!userId) return;
		const key = this.#storageKey(userId);
		const candidates: [string, CachedCompanyWordmarks][] = [];
		for (const [id, entry] of this.#entries) {
			if (entry.kind !== "marks") continue;
			const light = isValidCachedBrandUrl(entry.marks.light) ? entry.marks.light : undefined;
			const dark = isValidCachedBrandUrl(entry.marks.dark) ? entry.marks.dark : undefined;
			if (!light && !dark) continue;
			candidates.push([id, { ...(light ? { light } : {}), ...(dark ? { dark } : {}) }]);
		}
		const recent = candidates.slice(-MAX_STORED_BRAND_COMPANIES);
		if (recent.length === 0) {
			try {
				localStorage.removeItem(key);
			} catch {
				// WHY: Ignore blocked storage; memory cache still reflects the cleared state.
			}
			return;
		}
		const kept: [string, CachedCompanyWordmarks][] = [];
		let totalChars = 2;
		for (let index = recent.length - 1; index >= 0; index--) {
			const [id, marks] = recent[index]!;
			const cost = id.length + (marks.light?.length ?? 0) + (marks.dark?.length ?? 0) + 32;
			if (totalChars + cost > MAX_STORED_BRAND_TOTAL_CHARS) continue;
			kept.push([id, marks]);
			totalChars += cost;
		}
		const payload: Record<string, CachedCompanyWordmarks> = {};
		for (let index = kept.length - 1; index >= 0; index--) {
			const [id, marks] = kept[index]!;
			payload[id] = marks;
		}
		try {
			if (Object.keys(payload).length === 0) localStorage.removeItem(key);
			else localStorage.setItem(key, JSON.stringify(payload));
		} catch {
			// WHY: Ignore quota or privacy-mode storage errors; in-memory cache still works for this session.
		}
	}
}

let activeCache: CompanyWordmarkCache | undefined;

export function setCompanyWordmarks(next: CompanyWordmarkCache | undefined): void {
	activeCache = next;
}

export function companyWordmarks(): CompanyWordmarkCache | undefined {
	return activeCache;
}

function activeBinaryShas(wordmarks: CompanyWordmarks): Set<string> {
	const shas = new Set<string>();
	if (wordmarks.light?.kind === "binary") shas.add(wordmarks.light.ref.fileSha256);
	if (wordmarks.dark?.kind === "binary") shas.add(wordmarks.dark.ref.fileSha256);
	return shas;
}

export class CompanyWordmarkSlot {
	readonly #profileId: string;
	readonly #button: HTMLButtonElement;
	readonly #name: HTMLElement;
	readonly #image: HTMLImageElement;
	readonly #signal: AbortSignal;
	readonly #cache: CompanyWordmarkCache | undefined;
	readonly #blobUrls = new Map<string, string>();
	readonly #binaryDataUrls = new Map<string, string>();
	readonly #pendingReads = new Set<string>();
	readonly #failedReads = new Map<string, number>();
	readonly #retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
	readonly #failedUrls = new Set<string>();
	#unsubscribeCache: (() => void) | undefined;
	#wordmarks: CompanyWordmarks = EMPTY_WORDMARKS;
	#identityStatus: IdentityWordmarkStatus = "loading";
	#store: SurfacesStore | undefined;
	#displayName = "";
	#shownSrc: string | undefined;
	#syncingCache = false;

	constructor(
		profileId: string,
		button: HTMLButtonElement,
		name: HTMLElement,
		image: HTMLImageElement,
		signal: AbortSignal,
		cache: CompanyWordmarkCache | undefined = activeCache,
	) {
		this.#profileId = profileId;
		this.#button = button;
		this.#name = name;
		this.#image = image;
		this.#signal = signal;
		this.#cache = cache;
		this.#unsubscribeCache = cache?.subscribe(profileId, () => {
			if (!this.#syncingCache && !this.#signal.aborted) this.#paint();
		});
		image.addEventListener(
			"error",
			() => {
				if (!this.#shownSrc) return;
				this.#failedUrls.add(this.#shownSrc);
				this.#paint();
			},
			{ signal },
		);
		window.addEventListener("qorpera-theme-change", () => this.#paint(), { signal });
		signal.addEventListener("abort", () => this.#dispose(), { once: true });
	}

	update(companyName: string, store: SurfacesStore | undefined, surfacesDisabled = false): void {
		showCompanyName(this.#name, companyName);
		this.#displayName = companyDisplayName(companyName);
		this.#store = store;
		this.#identityStatus = identityWordmarkStatus(store, surfacesDisabled);
		const next = resolveCompanyWordmarks(store?.companyIdentityFiles() ?? null);
		if (next !== this.#wordmarks) {
			this.#wordmarks = next;
			this.#failedUrls.clear();
			this.#failedReads.clear();
			this.#clearRetries();
			this.#pruneBinaries(next);
		}
		if (next.light?.kind === "binary") this.#ensureBinary(next.light.ref);
		if (next.dark?.kind === "binary") this.#ensureBinary(next.dark.ref);
		this.#syncCache();
		this.#paint();
	}

	#syncCache(): void {
		if (!this.#cache || this.#identityStatus !== "settled") return;
		const { light, dark } = this.#wordmarks;
		if (
			(light?.kind === "binary" &&
				(this.#pendingReads.has(light.ref.fileSha256) || this.#failedReads.has(light.ref.fileSha256))) ||
			(dark?.kind === "binary" &&
				(this.#pendingReads.has(dark.ref.fileSha256) || this.#failedReads.has(dark.ref.fileSha256)))
		) {
			return;
		}
		const lightUrl =
			light?.kind === "svg"
				? light.src
				: light?.kind === "binary"
					? this.#binaryDataUrls.get(light.ref.fileSha256)
					: undefined;
		const darkUrl =
			dark?.kind === "svg"
				? dark.src
				: dark?.kind === "binary"
					? this.#binaryDataUrls.get(dark.ref.fileSha256)
					: undefined;
		this.#syncingCache = true;
		try {
			if (lightUrl || darkUrl) {
				this.#cache.set(
					this.#profileId,
					{ ...(lightUrl ? { light: lightUrl } : {}), ...(darkUrl ? { dark: darkUrl } : {}) },
					"live",
				);
			} else if (!light && !dark) {
				this.#cache.setNone(this.#profileId, "live");
			}
		} finally {
			this.#syncingCache = false;
		}
	}

	#ensureBinary(ref: StudioBinaryRef): void {
		const store = this.#store;
		const sha = ref.fileSha256;
		const retryAt = this.#failedReads.get(sha);
		if (
			!store ||
			store.suspended ||
			this.#blobUrls.has(sha) ||
			this.#pendingReads.has(sha) ||
			(retryAt !== undefined && Date.now() < retryAt)
		) {
			return;
		}
		this.#failedReads.delete(sha);
		this.#pendingReads.add(sha);
		store
			.readStudioBinary(ref, this.#signal)
			.then(
				(bytes) => {
					if (this.#signal.aborted || store.suspended) return;
					if (!activeBinaryShas(this.#wordmarks).has(sha)) return;
					const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: ref.mediaType }));
					this.#blobUrls.set(sha, url);
					const mime = brandRasterMediaType("", ref.mediaType);
					const dataUrl = mime ? brandBytesToDataUrl(bytes, mime) : undefined;
					if (dataUrl) this.#binaryDataUrls.set(sha, dataUrl);
					this.#pendingReads.delete(sha);
					this.#syncCache();
					this.#paint();
				},
				() => {
					if (this.#signal.aborted || store.suspended) return;
					this.#pendingReads.delete(sha);
					this.#failedReads.set(sha, Date.now() + BINARY_RETRY_MS);
					if (activeBinaryShas(this.#wordmarks).has(sha)) this.#scheduleRetry(ref);
					this.#paint();
				},
			)
			.finally(() => {
				this.#pendingReads.delete(sha);
			});
	}

	#scheduleRetry(ref: StudioBinaryRef): void {
		const sha = ref.fileSha256;
		const existing = this.#retryTimers.get(sha);
		if (existing !== undefined) clearTimeout(existing);
		this.#retryTimers.set(
			sha,
			setTimeout(() => {
				this.#retryTimers.delete(sha);
				if (this.#signal.aborted || !activeBinaryShas(this.#wordmarks).has(sha)) return;
				this.#ensureBinary(ref);
			}, BINARY_RETRY_MS),
		);
	}

	#clearRetries(): void {
		for (const timer of this.#retryTimers.values()) clearTimeout(timer);
		this.#retryTimers.clear();
	}

	#pruneBinaries(wordmarks: CompanyWordmarks): void {
		const keep = activeBinaryShas(wordmarks);
		for (const [sha, url] of this.#blobUrls) {
			if (keep.has(sha)) continue;
			URL.revokeObjectURL(url);
			this.#blobUrls.delete(sha);
		}
		for (const sha of this.#binaryDataUrls.keys()) {
			if (!keep.has(sha)) this.#binaryDataUrls.delete(sha);
		}
	}

	#paint(): void {
		const theme = activeBrandTheme();
		const cached = this.#cache?.get(this.#profileId);
		const cachedSrc = cached ? (theme === "dark" ? cached.dark : cached.light) : undefined;
		const asset = wordmarkForTheme(this.#wordmarks, theme);
		if (asset?.kind === "binary" && !this.#blobUrls.has(asset.ref.fileSha256)) {
			this.#ensureBinary(asset.ref);
		}
		const liveCandidate =
			asset?.kind === "svg"
				? asset.src
				: asset?.kind === "binary"
					? this.#blobUrls.get(asset.ref.fileSha256)
					: undefined;
		const binaryPending =
			asset?.kind === "binary" &&
			!this.#blobUrls.has(asset.ref.fileSha256) &&
			!this.#failedReads.has(asset.ref.fileSha256);
		const candidate =
			this.#identityStatus === "loading"
				? cachedSrc
				: this.#identityStatus === "preview-loading"
					? cached
						? cachedSrc
						: liveCandidate
					: (liveCandidate ?? (binaryPending ? cachedSrc : undefined));
		const src = candidate && !this.#failedUrls.has(candidate) ? candidate : undefined;
		if (src) {
			if (this.#image.alt !== this.#displayName) this.#image.alt = this.#displayName;
			if (this.#shownSrc !== src) {
				this.#shownSrc = src;
				this.#image.src = src;
			}
			this.#image.hidden = false;
			this.#name.hidden = true;
			this.#button.classList.add("has-wordmark");
			return;
		}
		if (this.#shownSrc !== undefined) {
			this.#shownSrc = undefined;
			this.#image.removeAttribute("src");
		}
		this.#image.hidden = true;
		this.#name.hidden = false;
		this.#button.classList.remove("has-wordmark");
	}

	#dispose(): void {
		this.#unsubscribeCache?.();
		this.#unsubscribeCache = undefined;
		this.#clearRetries();
		for (const url of this.#blobUrls.values()) URL.revokeObjectURL(url);
		this.#blobUrls.clear();
		this.#binaryDataUrls.clear();
		this.#pendingReads.clear();
		this.#failedReads.clear();
		this.#failedUrls.clear();
		this.#shownSrc = undefined;
	}
}
