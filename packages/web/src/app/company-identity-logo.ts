import type { CloudMemberFolderRead } from "@qorpera/cloud-client/cloud-member-folder";
import {
	readSurfaceLayout,
	type StudioBinaryRef,
	SURFACE_LAYOUT_PATH,
	type SurfaceBrandMarkBlock,
} from "@qorpera/contracts";
import { COMPANY_IDENTITY_LOGO_PATH, COMPANY_LOGO_PATH } from "../cloud/company-logos.ts";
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
	readBrandFolderEntries,
	resolveBrandAssetsFromProbe,
	resolveBrandIdentityPath,
	runIdentityFolderProbe,
	sharedIdentityFolderProbe,
} from "./identity-brand-cache.ts";
import type { CompanyIdentityFiles } from "./surfaces-store.ts";

export type CompanyIdentityLogoAsset =
	| { readonly kind: "svg"; readonly path: string; readonly src: string }
	| { readonly kind: "binary"; readonly path: string; readonly ref: StudioBinaryRef };

export interface ResolvedCompanyIdentityLogos {
	readonly light?: CompanyIdentityLogoAsset;
	readonly dark?: CompanyIdentityLogoAsset;
	readonly baseLight?: CompanyIdentityLogoAsset;
	readonly baseDark?: CompanyIdentityLogoAsset;
	readonly baseHasLogo: boolean;
	readonly baseSignature: string;
	readonly folderRoot: string;
	readonly writePath: string;
	readonly darkClearPaths: readonly string[];
	readonly removePaths: readonly string[];
}

export interface CachedCompanyIdentityLogos {
	readonly light?: string;
	readonly dark?: string;
	readonly cachedAt?: number;
}

export type LogoFolderReader = BrandFolderReader;

const WORDMARK_RE = /wordmark|\bordmærke\b/i;
const LOGO_RE = /\blogo\b|brand[_ -]?mark|\bmark\b|\bicon\b|\bsymbol\b|\bemblem\b|\bmonogram\b|\bmærke\b/i;
const MAX_LOGO_TEXT_BYTES = 512 * 1024;
const STORAGE_KEY_PREFIX = "qorpera.web.company-identity-logos.v1";
const resolvedByIdentity = new WeakMap<CompanyIdentityFiles, ResolvedCompanyIdentityLogos>();

type CacheEntry =
	| { readonly kind: "logos"; readonly logos: CachedCompanyIdentityLogos; readonly cachedAt: number }
	| { readonly kind: "none" };

export interface LogoCandidatePaths {
	readonly lightPaths: readonly string[];
	readonly darkPaths: readonly string[];
	readonly writePath: string;
	readonly darkClearPaths: readonly string[];
	readonly removePaths: readonly string[];
}

function uniquePaths(paths: readonly string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const path of paths) {
		const trimmed = path.trim();
		if (!trimmed) continue;
		const key = trimmed.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(trimmed);
	}
	return out;
}

function matchesPattern(block: SurfaceBrandMarkBlock, pattern: RegExp): boolean {
	return (
		(block.id !== undefined && pattern.test(block.id)) ||
		(block.heading !== undefined && pattern.test(block.heading)) ||
		pattern.test(block.from)
	);
}

function layoutLogoBlocks(layoutText: string | undefined): readonly SurfaceBrandMarkBlock[] {
	if (!layoutText) return [];
	const read = readSurfaceLayout(layoutText);
	if (!("layout" in read)) return [];
	const marks: SurfaceBrandMarkBlock[] = [];
	for (const tab of read.layout.tabs) collectBrandMarkBlocks(tab.blocks, marks);
	const nonWordmarks = marks.filter((block) => !matchesPattern(block, WORDMARK_RE));
	const explicitLogos = nonWordmarks.filter((block) => matchesPattern(block, LOGO_RE));
	return explicitLogos.length > 0 ? explicitLogos : nonWordmarks;
}

export function logoCandidatePaths(layoutText: string | undefined, folderRoot: string): LogoCandidatePaths {
	const cleanRoot = folderRoot.replace(/^\/+|\/+$/g, "");
	const roots = !cleanRoot ? ["identity", ""] : cleanRoot === "identity" ? ["identity"] : [cleanRoot, "identity"];
	const blocks = layoutLogoBlocks(layoutText);
	const lightPaths: string[] = [];
	const darkDedicatedPaths: string[] = [];
	const darkFallbackPaths: string[] = [];
	for (const block of blocks) {
		const hasLight = block.grounds.includes("light");
		const hasDark = block.grounds.includes("dark");
		const fromPath = resolveBrandIdentityPath(cleanRoot, block.from);
		if (hasLight && fromPath) lightPaths.push(fromPath);
		if (hasDark && fromPath) {
			if (!hasLight) darkDedicatedPaths.push(fromPath);
			else darkFallbackPaths.push(fromPath);
		}
	}
	if (darkDedicatedPaths.length === 0) darkDedicatedPaths.push(...brandCanonicalPaths(roots, "logo-dark"));
	if (blocks.length === 0) {
		lightPaths.push(...brandCanonicalPaths(roots, "logo"), ...brandCanonicalPaths(roots, "logo-light"));
		darkFallbackPaths.push(...brandCanonicalPaths(roots, "logo"));
	}
	const uniqueLight = uniquePaths(lightPaths);
	const uniqueDarkDedicated = uniquePaths(darkDedicatedPaths);
	const uniqueDark = uniquePaths([...uniqueDarkDedicated, ...darkFallbackPaths]);
	const defaultWritePath = cleanRoot ? `${cleanRoot}/logo.svg` : COMPANY_IDENTITY_LOGO_PATH;
	const blockSvgTarget = blocks.length > 0 ? uniqueLight.find((path) => BRAND_SVG_FILE_RE.test(path)) : undefined;
	const writePath = blockSvgTarget ?? defaultWritePath;
	const darkClearPaths = uniqueDarkDedicated.filter((path) => path.toLowerCase() !== writePath.toLowerCase());
	const removePaths = uniquePaths([
		writePath,
		...uniqueLight,
		...uniqueDark,
		...brandCanonicalPaths(roots, "logo"),
		...brandCanonicalPaths(roots, "logo-dark"),
		...brandCanonicalPaths(roots, "logo-light"),
		COMPANY_IDENTITY_LOGO_PATH,
		COMPANY_LOGO_PATH,
	]);
	return { lightPaths: uniqueLight, darkPaths: uniqueDark, writePath, darkClearPaths, removePaths };
}

export function logoSourceCandidates(extraRoot?: string): readonly string[] {
	const cleaned = extraRoot?.replace(/^\/+|\/+$/g, "") ?? "";
	const roots = cleaned && cleaned.toLowerCase() !== "identity" ? [cleaned, "identity"] : ["identity"];
	const paths: string[] = [];
	for (const root of roots) {
		paths.push(...brandCanonicalPaths([root], "logo"), ...brandCanonicalPaths([root], "logo-light"));
	}
	paths.push(COMPANY_LOGO_PATH);
	return uniquePaths(paths);
}

export const logoSvgToDataUrl = brandSvgToDataUrl;
export const logoRasterMediaType = brandRasterMediaType;
export const logoBytesToDataUrl = brandBytesToDataUrl;

function readAssetFromMap(
	path: string | undefined,
	files: Readonly<Record<string, string>>,
	binaries: Readonly<Record<string, StudioBinaryRef>>,
): CompanyIdentityLogoAsset | undefined {
	if (!path) return undefined;
	if (BRAND_SVG_FILE_RE.test(path)) {
		const src = files[path] ? brandSvgToDataUrl(files[path]) : undefined;
		if (src) return { kind: "svg", path, src };
	}
	const binary = binaries[path];
	return binary ? { kind: "binary", path, ref: binary } : undefined;
}

function firstAssetFromMap(
	paths: readonly string[],
	files: Readonly<Record<string, string>>,
	binaries: Readonly<Record<string, StudioBinaryRef>>,
): CompanyIdentityLogoAsset | undefined {
	for (const path of paths) {
		const asset = readAssetFromMap(path, files, binaries);
		if (asset) return asset;
	}
	return undefined;
}

function assetSignature(asset: CompanyIdentityLogoAsset | undefined): string {
	if (!asset) return "";
	return asset.kind === "svg" ? `svg:${asset.path}:${asset.src}` : `bin:${asset.path}:${asset.ref.fileSha256}`;
}

const EMPTY_RESOLVED: ResolvedCompanyIdentityLogos = {
	baseHasLogo: false,
	baseSignature: "|",
	folderRoot: "identity",
	writePath: COMPANY_IDENTITY_LOGO_PATH,
	darkClearPaths: brandCanonicalPaths(["identity"], "logo-dark"),
	removePaths: uniquePaths([
		...brandCanonicalPaths(["identity"], "logo"),
		...brandCanonicalPaths(["identity"], "logo-dark"),
		...brandCanonicalPaths(["identity"], "logo-light"),
		COMPANY_LOGO_PATH,
	]),
};

export function resolveCompanyIdentityLogos(identity: CompanyIdentityFiles | null): ResolvedCompanyIdentityLogos {
	if (!identity) return EMPTY_RESOLVED;
	const cached = resolvedByIdentity.get(identity);
	if (cached) return cached;
	const folderRoot = identity.folderRoot.replace(/^\/+|\/+$/g, "");
	const layoutKey = folderRoot ? `${folderRoot}/${SURFACE_LAYOUT_PATH}` : SURFACE_LAYOUT_PATH;
	const layoutText =
		identity.files[layoutKey] ?? (!folderRoot ? identity.files[`identity/${SURFACE_LAYOUT_PATH}`] : undefined);
	const baseLayoutText =
		identity.baseFiles[layoutKey] ??
		(!folderRoot ? identity.baseFiles[`identity/${SURFACE_LAYOUT_PATH}`] : undefined);
	const activePaths = logoCandidatePaths(layoutText, folderRoot);
	const basePaths = baseLayoutText === layoutText ? activePaths : logoCandidatePaths(baseLayoutText, folderRoot);
	const light = firstAssetFromMap(activePaths.lightPaths, identity.files, identity.binaries);
	const dark = firstAssetFromMap(activePaths.darkPaths, identity.files, identity.binaries);
	const baseLight = firstAssetFromMap(basePaths.lightPaths, identity.baseFiles, identity.baseBinaries);
	const baseDark = firstAssetFromMap(basePaths.darkPaths, identity.baseFiles, identity.baseBinaries);
	const result: ResolvedCompanyIdentityLogos = {
		...(light ? { light } : {}),
		...(dark ? { dark } : {}),
		...(baseLight ? { baseLight } : {}),
		...(baseDark ? { baseDark } : {}),
		baseHasLogo: Boolean(baseLight || baseDark),
		baseSignature: `${assetSignature(baseLight)}|${assetSignature(baseDark)}`,
		folderRoot: folderRoot || "identity",
		writePath: basePaths.writePath,
		darkClearPaths: basePaths.darkClearPaths,
		removePaths: basePaths.removePaths,
	};
	resolvedByIdentity.set(identity, result);
	return result;
}

export const activeLogoTheme = activeBrandTheme;

export function logoForTheme<T>(
	logos: { readonly light?: T; readonly dark?: T },
	theme: "light" | "dark",
): T | undefined {
	return theme === "dark" ? logos.dark : logos.light;
}

export function readFolderEntries(
	folder: LogoFolderReader,
	paths: readonly string[],
	signal: AbortSignal,
): Promise<CloudMemberFolderRead[] | undefined> {
	return readBrandFolderEntries(folder, paths, signal, true);
}

export async function readFolderIdentityLogos(
	folder: LogoFolderReader,
	signal: AbortSignal,
): Promise<CachedCompanyIdentityLogos | null | undefined> {
	const probe = await runIdentityFolderProbe(folder, signal, true);
	if (!probe || signal.aborted) return undefined;
	const candidates = logoCandidatePaths(probe.layoutText, "identity");
	return resolveBrandAssetsFromProbe(folder, probe, candidates, MAX_LOGO_TEXT_BYTES, signal, true);
}

export class CompanyIdentityLogoCache {
	readonly #scope: string;
	readonly #now: () => number;
	readonly #entries = new Map<string, CacheEntry>();
	readonly #liveRevisions = new Map<string, number>();
	readonly #inFlight = new Map<string, Promise<void>>();
	readonly #listeners = new Map<string, Set<() => void>>();
	readonly #persister: BrandStoragePersister;
	#userId: string | undefined;
	#generation = 0;
	#prefetchAbort = new AbortController();

	constructor(scope = "", now: () => number = Date.now) {
		this.#scope = scope;
		this.#now = now;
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

	clearEntries(): void {
		this.#persister.cancel();
		clearIdentityFolderProbesForAccount(this.#scope, this.#userId);
		this.#generation++;
		this.#prefetchAbort.abort();
		this.#prefetchAbort = new AbortController();
		this.#entries.clear();
		this.#liveRevisions.clear();
		this.#inFlight.clear();
	}

	get(profileId: string): CachedCompanyIdentityLogos | undefined {
		const id = profileId.toLowerCase();
		const entry = this.#entries.get(id);
		if (!entry) return undefined;
		this.#entries.delete(id);
		this.#entries.set(id, entry);
		return entry.kind === "logos" ? { ...entry.logos, cachedAt: entry.cachedAt } : undefined;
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

	set(profileId: string, logos: CachedCompanyIdentityLogos, source: "live" | "prefetch", startLiveRev?: number): void {
		const id = profileId.toLowerCase();
		if (source === "prefetch") {
			if (startLiveRev !== undefined && (this.#liveRevisions.get(id) ?? 0) !== startLiveRev) return;
		} else {
			this.#liveRevisions.set(id, (this.#liveRevisions.get(id) ?? 0) + 1);
		}
		const cleaned: CachedCompanyIdentityLogos = {
			...(logos.light ? { light: logos.light } : {}),
			...(logos.dark ? { dark: logos.dark } : {}),
		};
		if (!cleaned.light && !cleaned.dark) {
			this.setNone(id, source, startLiveRev);
			return;
		}
		const prev = this.#entries.get(id);
		const unchanged =
			prev?.kind === "logos" && prev.logos.light === cleaned.light && prev.logos.dark === cleaned.dark;
		this.#put(id, { kind: "logos", logos: cleaned, cachedAt: this.#now() });
		if (unchanged) return;
		this.#persist();
		this.#notify(id);
	}

	setNone(profileId: string, source: "live" | "prefetch", startLiveRev?: number): void {
		const id = profileId.toLowerCase();
		if (source === "prefetch") {
			if (startLiveRev !== undefined && (this.#liveRevisions.get(id) ?? 0) !== startLiveRev) return;
			// WHY: A fast identity/ probe may miss custom folder roots; never evict a warmer entry.
			if (this.#entries.has(id)) return;
			this.#put(id, { kind: "none" });
			return;
		}
		this.#liveRevisions.set(id, (this.#liveRevisions.get(id) ?? 0) + 1);
		const prev = this.#entries.get(id);
		const hadLogos = prev?.kind === "logos";
		this.#put(id, { kind: "none" });
		if (hadLogos) {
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
		if (prev?.kind === "logos") {
			this.#persist();
			this.#notify(id);
		}
	}

	prefetch(
		profileId: string,
		createFolder: (signal: AbortSignal) => LogoFolderReader,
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
				const probe = await sharedIdentityFolderProbe(
					this.#scope,
					userId,
					id,
					folder,
					requestSignal,
					true,
					this.#now,
				);
				if (!probe || generation !== this.#generation || requestSignal.aborted) return;
				const candidates = logoCandidatePaths(probe.layoutText, "identity");
				const found = await resolveBrandAssetsFromProbe(
					folder,
					probe,
					candidates,
					MAX_LOGO_TEXT_BYTES,
					requestSignal,
					true,
				);
				if (generation !== this.#generation || requestSignal.aborted || found === undefined) return;
				if (found === null) this.setNone(id, "prefetch", startLiveRev);
				else this.set(id, found, "prefetch", startLiveRev);
			} catch {
				// WHY: Prefetch is best-effort; full SurfacesStore loading remains authoritative.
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
			readonly createFolder: (signal: AbortSignal) => LogoFolderReader;
		}[],
		signal?: AbortSignal,
	): Promise<void> {
		const queued: {
			readonly profileId: string;
			readonly createFolder: (signal: AbortSignal) => LogoFolderReader;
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
		this.clearEntries();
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
			const cachedAt = typeof record.cachedAt === "number" && Number.isFinite(record.cachedAt) ? record.cachedAt : 0;
			this.#entries.set(key.toLowerCase(), {
				kind: "logos",
				logos: { ...(light ? { light } : {}), ...(dark ? { dark } : {}) },
				cachedAt,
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
		const candidates: [string, CachedCompanyIdentityLogos][] = [];
		for (const [id, entry] of this.#entries) {
			if (entry.kind !== "logos") continue;
			const light = isValidCachedBrandUrl(entry.logos.light) ? entry.logos.light : undefined;
			const dark = isValidCachedBrandUrl(entry.logos.dark) ? entry.logos.dark : undefined;
			if (!light && !dark) continue;
			candidates.push([id, { ...(light ? { light } : {}), ...(dark ? { dark } : {}), cachedAt: entry.cachedAt }]);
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
		const kept: [string, CachedCompanyIdentityLogos][] = [];
		let totalChars = 2;
		for (let index = recent.length - 1; index >= 0; index--) {
			const [id, logos] = recent[index]!;
			const cost = id.length + (logos.light?.length ?? 0) + (logos.dark?.length ?? 0) + 48;
			if (totalChars + cost > MAX_STORED_BRAND_TOTAL_CHARS) continue;
			kept.push([id, logos]);
			totalChars += cost;
		}
		const payload: Record<string, CachedCompanyIdentityLogos> = {};
		for (let index = kept.length - 1; index >= 0; index--) {
			const [id, logos] = kept[index]!;
			payload[id] = logos;
		}
		try {
			if (Object.keys(payload).length === 0) localStorage.removeItem(key);
			else localStorage.setItem(key, JSON.stringify(payload));
		} catch {
			// WHY: Ignore quota or privacy-mode storage errors; in-memory cache still works for this session.
		}
	}
}
