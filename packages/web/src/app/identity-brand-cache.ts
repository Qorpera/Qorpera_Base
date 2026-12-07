import {
	CloudMemberFolderError,
	type CloudMemberFolderFile,
	type CloudMemberFolderRead,
} from "@qorpera/cloud-client/cloud-member-folder";
import {
	SURFACE_LAYOUT_PATH,
	type SurfaceBrandMarkBlock,
	type SurfaceReadNode,
	surfaceCompanyPath,
} from "@qorpera/contracts";
import { presentationTheme } from "../ui/appearance.ts";

export interface BrandFolderReader {
	read?(path: string, signal: AbortSignal): Promise<CloudMemberFolderRead>;
	readMany?(paths: readonly string[], signal: AbortSignal): Promise<CloudMemberFolderRead[]>;
	readFile(
		file: CloudMemberFolderFile,
		signal: AbortSignal,
		maximumBytes?: number,
		options?: { readonly cached?: boolean },
	): Promise<Uint8Array>;
}

export interface IdentityFolderProbe {
	readonly probed: ReadonlySet<string>;
	readonly filesByPath: ReadonlyMap<string, CloudMemberFolderFile>;
	readonly layoutText: string | undefined;
}

export const BRAND_SVG_FILE_RE = /\.svg$/i;
export const BRAND_PICTURE_EXTENSIONS = [".svg", ".png", ".webp", ".jpg", ".jpeg"] as const;
// WHY: Larger SVGs stay cached in memory for this session; localStorage persists URLs up to this cap and binaries derive from it so cached rasters survive reload.
export const MAX_STORED_BRAND_URL_CHARS = 64 * 1024;
export const MAX_CACHED_BRAND_BINARY_BYTES = Math.floor(((MAX_STORED_BRAND_URL_CHARS - 32) * 3) / 4);
export const MAX_STORED_BRAND_TOTAL_CHARS = 512 * 1024;
export const MAX_MEMORY_BRAND_COMPANIES = 32;
export const MAX_STORED_BRAND_COMPANIES = 16;
export const MAX_BRAND_PREFETCH_BATCH = 8;
export const BRAND_PREFETCH_CONCURRENCY = 3;
export const MAX_BRAND_CUSTOM_PATHS = 16;

const SAFE_DATA_URL_RE = /^data:image\/(?:svg\+xml;charset=utf-8,|png;base64,|webp;base64,|jpeg;base64,)/;
const PROBE_TTL_MS = 30_000;
const MAX_PROBE_CACHE_ENTRIES = 64;
const MAX_LAYOUT_PROBE_BYTES = 256 * 1024;
const BATCH_PERSIST_DEBOUNCE_MS = 250;

export function brandCanonicalPaths(roots: readonly string[], stem: string): string[] {
	const paths: string[] = [];
	for (const root of roots) {
		for (const ext of BRAND_PICTURE_EXTENSIONS) {
			paths.push(root ? `${root}/${stem}${ext}` : `${stem}${ext}`);
		}
	}
	return paths;
}

const COMBINED_IDENTITY_PROBE_PATHS: readonly string[] = [
	`identity/${SURFACE_LAYOUT_PATH}`,
	...brandCanonicalPaths(["identity"], "wordmark"),
	...brandCanonicalPaths(["identity"], "wordmark-dark"),
	...brandCanonicalPaths(["identity"], "wordmark-light"),
	...brandCanonicalPaths(["identity"], "logo"),
	...brandCanonicalPaths(["identity"], "logo-dark"),
	...brandCanonicalPaths(["identity"], "logo-light"),
];

export function resolveBrandIdentityPath(folderRoot: string, bindingPath: string): string | undefined {
	const cleaned = bindingPath.trim();
	if (!cleaned) return undefined;
	try {
		if (folderRoot) return surfaceCompanyPath(folderRoot, cleaned);
		const body = cleaned.replace(/^\/+/, "");
		return body || undefined;
	} catch {
		return undefined;
	}
}

export function collectBrandMarkBlocks(nodes: readonly SurfaceReadNode[], out: SurfaceBrandMarkBlock[]): void {
	for (const node of nodes) {
		if (node.type === "row") {
			collectBrandMarkBlocks(node.blocks, out);
			continue;
		}
		if (node.type === "brand_mark") out.push(node);
	}
}

export function brandSvgToDataUrl(text: string): string | undefined {
	const trimmed = text.trim();
	if (!trimmed || !/<svg[\s>]/i.test(trimmed)) return undefined;
	return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(trimmed)}`;
}

export function brandRasterMediaType(path: string, mediaType: string): string | undefined {
	const normalized = mediaType.trim().toLowerCase();
	if (normalized === "image/png" || normalized === "image/webp" || normalized === "image/jpeg") return normalized;
	const lower = path.toLowerCase();
	if (lower.endsWith(".png")) return "image/png";
	if (lower.endsWith(".webp")) return "image/webp";
	if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
	return undefined;
}

export function brandBytesToDataUrl(bytes: Uint8Array, mediaType: string): string | undefined {
	if (bytes.byteLength === 0 || bytes.byteLength > MAX_CACHED_BRAND_BINARY_BYTES) return undefined;
	let binary = "";
	for (let index = 0; index < bytes.length; index += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
	}
	return `data:${mediaType};base64,${btoa(binary)}`;
}

export function isValidCachedBrandUrl(value: unknown): value is string {
	return typeof value === "string" && value.length <= MAX_STORED_BRAND_URL_CHARS && SAFE_DATA_URL_RE.test(value);
}

export function activeBrandTheme(): "light" | "dark" {
	const theme = typeof document !== "undefined" ? document.documentElement.dataset.theme : undefined;
	if (theme === "dark") return "dark";
	if (theme === "light") return "light";
	return typeof window !== "undefined" && typeof window.matchMedia === "function" ? presentationTheme() : "light";
}

export async function readBrandFolderEntries(
	folder: BrandFolderReader,
	paths: readonly string[],
	signal: AbortSignal,
	allowSingleFallbackWithoutReadMany = true,
): Promise<CloudMemberFolderRead[] | undefined> {
	if (paths.length === 0) return [];
	if (typeof folder.readMany === "function") {
		try {
			return await folder.readMany(paths, signal);
		} catch (error) {
			if (error instanceof CloudMemberFolderError && error.status === 404 && typeof folder.read === "function") {
				return await Promise.all(paths.map((path) => folder.read!(path, signal)));
			}
			throw error;
		}
	}
	if (allowSingleFallbackWithoutReadMany && typeof folder.read === "function") {
		return await Promise.all(paths.map((path) => folder.read!(path, signal)));
	}
	return undefined;
}

interface ProbeCacheEntry {
	readonly value: IdentityFolderProbe;
	readonly expiresAt: number;
}

const probeCache = new Map<string, ProbeCacheEntry>();
const probeInFlight = new Map<string, Promise<IdentityFolderProbe | undefined>>();

function probeKey(scope: string, userId: string | undefined, profileId: string): string {
	return `${scope}\0${userId ?? ""}\0${profileId.toLowerCase()}`;
}

export function clearIdentityFolderProbesForAccount(scope: string, userId: string | undefined): void {
	const prefix = `${scope}\0${userId ?? ""}\0`;
	for (const key of [...probeCache.keys()]) {
		if (key.startsWith(prefix)) probeCache.delete(key);
	}
	for (const key of [...probeInFlight.keys()]) {
		if (key.startsWith(prefix)) probeInFlight.delete(key);
	}
}

export function forgetIdentityFolderProbe(scope: string, userId: string | undefined, profileId: string): void {
	const key = probeKey(scope, userId, profileId);
	probeCache.delete(key);
	probeInFlight.delete(key);
}

export async function runIdentityFolderProbe(
	folder: BrandFolderReader,
	signal: AbortSignal,
	allowSingleFallbackWithoutReadMany = true,
): Promise<IdentityFolderProbe | undefined> {
	const initial = await readBrandFolderEntries(
		folder,
		COMBINED_IDENTITY_PROBE_PATHS,
		signal,
		allowSingleFallbackWithoutReadMany,
	);
	if (!initial || signal.aborted) return undefined;
	const probed = new Set<string>(COMBINED_IDENTITY_PROBE_PATHS);
	const filesByPath = new Map<string, CloudMemberFolderFile>();
	for (let index = 0; index < COMBINED_IDENTITY_PROBE_PATHS.length; index++) {
		const entry = initial[index]?.entry;
		if (entry?.kind === "file" && entry.file) filesByPath.set(COMBINED_IDENTITY_PROBE_PATHS[index]!, entry.file);
	}
	const layoutFile = filesByPath.get(`identity/${SURFACE_LAYOUT_PATH}`);
	let layoutText: string | undefined;
	if (layoutFile && layoutFile.bytes > 0 && layoutFile.bytes <= MAX_LAYOUT_PROBE_BYTES) {
		try {
			const bytes = await folder.readFile(layoutFile, signal, MAX_LAYOUT_PROBE_BYTES, { cached: true });
			if (signal.aborted) return undefined;
			layoutText = new TextDecoder().decode(bytes);
		} catch {
			if (signal.aborted) return undefined;
		}
	}
	return { probed, filesByPath, layoutText };
}

export function sharedIdentityFolderProbe(
	scope: string,
	userId: string | undefined,
	profileId: string,
	folder: BrandFolderReader,
	signal: AbortSignal,
	allowSingleFallbackWithoutReadMany = true,
	now: () => number = Date.now,
): Promise<IdentityFolderProbe | undefined> {
	const key = probeKey(scope, userId, profileId);
	const cached = probeCache.get(key);
	if (cached && cached.expiresAt > now()) {
		probeCache.delete(key);
		probeCache.set(key, cached);
		return Promise.resolve(cached.value);
	}
	if (cached) probeCache.delete(key);
	const running = probeInFlight.get(key);
	if (running) return running;
	const work = runIdentityFolderProbe(folder, signal, allowSingleFallbackWithoutReadMany)
		.then((probe) => {
			if (probe && !signal.aborted) {
				probeCache.delete(key);
				probeCache.set(key, { value: probe, expiresAt: now() + PROBE_TTL_MS });
				while (probeCache.size > MAX_PROBE_CACHE_ENTRIES) {
					const oldest = probeCache.keys().next().value;
					if (oldest === undefined) break;
					probeCache.delete(oldest);
				}
			}
			return probe;
		})
		.finally(() => {
			if (probeInFlight.get(key) === work) probeInFlight.delete(key);
		});
	probeInFlight.set(key, work);
	return work;
}

export async function resolveBrandAssetsFromProbe(
	folder: BrandFolderReader,
	probe: IdentityFolderProbe,
	candidates: { readonly lightPaths: readonly string[]; readonly darkPaths: readonly string[] },
	maxSvgBytes: number,
	signal: AbortSignal,
	allowSingleFallbackWithoutReadMany = true,
): Promise<{ readonly light?: string; readonly dark?: string } | null | undefined> {
	const filesByPath = new Map(probe.filesByPath);
	const missingPaths: string[] = [];
	const seen = new Set(probe.probed);
	for (const path of [...candidates.lightPaths, ...candidates.darkPaths]) {
		if (seen.has(path)) continue;
		seen.add(path);
		missingPaths.push(path);
		if (missingPaths.length >= MAX_BRAND_CUSTOM_PATHS) break;
	}
	if (missingPaths.length > 0) {
		const extra = await readBrandFolderEntries(folder, missingPaths, signal, allowSingleFallbackWithoutReadMany);
		if (!extra || signal.aborted) return undefined;
		for (let index = 0; index < missingPaths.length; index++) {
			const entry = extra[index]?.entry;
			if (entry?.kind === "file" && entry.file) filesByPath.set(missingPaths[index]!, entry.file);
		}
	}
	const decodedBySha = new Map<string, string | null>();
	const loadDataUrl = async (path: string): Promise<string | undefined> => {
		const file = filesByPath.get(path);
		if (!file || file.bytes <= 0) return undefined;
		const cached = decodedBySha.get(file.fileSha256);
		if (cached !== undefined) return cached ?? undefined;
		if (BRAND_SVG_FILE_RE.test(path)) {
			if (file.bytes > maxSvgBytes) {
				decodedBySha.set(file.fileSha256, null);
				return undefined;
			}
			try {
				const bytes = await folder.readFile(file, signal, maxSvgBytes, { cached: true });
				if (signal.aborted) return undefined;
				const src = brandSvgToDataUrl(new TextDecoder().decode(bytes));
				decodedBySha.set(file.fileSha256, src ?? null);
				return src;
			} catch {
				return undefined;
			}
		}
		const mime = brandRasterMediaType(path, file.mediaType);
		if (!mime || file.bytes > MAX_CACHED_BRAND_BINARY_BYTES) {
			decodedBySha.set(file.fileSha256, null);
			return undefined;
		}
		try {
			const bytes = await folder.readFile(file, signal, MAX_CACHED_BRAND_BINARY_BYTES, { cached: true });
			if (signal.aborted) return undefined;
			const src = brandBytesToDataUrl(bytes, mime);
			decodedBySha.set(file.fileSha256, src ?? null);
			return src;
		} catch {
			return undefined;
		}
	};
	const pickFirst = async (paths: readonly string[]): Promise<string | undefined> => {
		for (const path of paths) {
			const src = await loadDataUrl(path);
			if (signal.aborted) return undefined;
			if (src) return src;
		}
		return undefined;
	};
	const light = await pickFirst(candidates.lightPaths);
	const dark = await pickFirst(candidates.darkPaths);
	if (signal.aborted) return undefined;
	return light || dark ? { ...(light ? { light } : {}), ...(dark ? { dark } : {}) } : null;
}

export class BrandStoragePersister {
	readonly #write: () => void;
	#dirty = false;
	#microtaskScheduled = false;
	#batchDepth = 0;
	#batchTimer: ReturnType<typeof setTimeout> | undefined;
	readonly #onPageHide = () => {
		this.flush();
	};

	constructor(write: () => void) {
		this.#write = write;
		if (typeof window !== "undefined") window.addEventListener("pagehide", this.#onPageHide);
	}

	schedule(): void {
		this.#dirty = true;
		if (this.#batchDepth > 0) {
			if (this.#batchTimer === undefined) {
				this.#batchTimer = setTimeout(() => {
					this.#batchTimer = undefined;
					if (this.#dirty) this.flush();
				}, BATCH_PERSIST_DEBOUNCE_MS);
			}
			return;
		}
		if (this.#microtaskScheduled) return;
		this.#microtaskScheduled = true;
		queueMicrotask(() => {
			this.#microtaskScheduled = false;
			if (this.#dirty && this.#batchDepth === 0) this.flush();
		});
	}

	async batch<T>(run: () => Promise<T>): Promise<T> {
		this.#batchDepth += 1;
		try {
			return await run();
		} finally {
			this.#batchDepth -= 1;
			if (this.#batchDepth === 0) this.flush();
		}
	}

	flush(): void {
		if (this.#batchTimer !== undefined) {
			clearTimeout(this.#batchTimer);
			this.#batchTimer = undefined;
		}
		if (!this.#dirty) return;
		this.#dirty = false;
		this.#write();
	}

	cancel(): void {
		this.#dirty = false;
		if (this.#batchTimer !== undefined) {
			clearTimeout(this.#batchTimer);
			this.#batchTimer = undefined;
		}
	}

	dispose(): void {
		this.flush();
		if (typeof window !== "undefined") window.removeEventListener("pagehide", this.#onPageHide);
	}
}
