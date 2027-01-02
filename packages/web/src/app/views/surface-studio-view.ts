import { composeStudioPreview } from "@qorpera/cloud-client/surface-studio-patches";
import {
	type CompiledIdentityTokens,
	type StudioBinaryRef,
	type StudioPatchChange,
	type StudioPatchOp,
	type SurfaceStarterKind,
	type SurfaceSummary,
	surfaceCompanyPath,
	surfaceFilesHaveModel,
	surfaceLegacyModelKey,
	surfaceStarterKind,
} from "@qorpera/contracts";
import { type AppAnswer, type AppCall, AppFrame } from "../../ui/app-frame.ts";
import { h } from "../../ui/dom.ts";
import { markdown } from "../../ui/markdown.ts";
import { playOnce } from "../../ui/motion.ts";
import { htmlScriptSignature } from "../../ui/page-frame.ts";
import { t } from "../../ui/preferences.ts";
import { surfaceSkeleton } from "../../ui/skeleton.ts";
import { createFrameBudget, hasBrowserCompositor, yieldToMain } from "../../ui/time-slice.ts";
import {
	effectiveStudioBaseBinaries,
	effectiveStudioBaseFiles,
	isLocalSurfaceId,
	type SurfacesStore,
	type SurfaceUpdatePhase,
} from "../surfaces-store.ts";
import {
	docPriority,
	HTML_FILE_RE,
	htmlDocumentTitle,
	MARKDOWN_FILE_RE,
	PROSE_TEXT_FILE_RE,
	renderPlainDoc,
	type StudioDoc,
	type StudioHtmlSectionSpec,
	type StudioSvgAsset,
	SVG_FILE_RE,
	svgDataUrl,
} from "./surface-blocks/artifacts.ts";
import {
	isPlainRecord,
	parseJsonObject,
	readableName,
	type StudioSectionTask,
	type SurfaceFileLayer,
} from "./surface-blocks/context.ts";
import type { SurfaceLiveHosts } from "./surface-blocks/live.ts";
import { collectSpecs, type SpecEntry } from "./surface-blocks/specs.ts";
import type { LegacyStudioModel } from "./surface-blocks/stage.ts";
import { SurfaceLayoutView } from "./surface-layout-view.ts";
import { surfaceTile } from "./surface-rail.ts";
import {
	compiledTokensCssFrom,
	prepareStudioHtmlPreview,
	resolveStudioFrameAssetPath,
	studioAssetMimeType,
	studioFrameBase,
	studioHtmlDependencyChanged,
} from "./surface-studio-html.ts";
import {
	collectOrderedStudioChanges,
	MemoizedRecordMerge,
	type PendingRetryTarget,
	resolveStudioReconciliation,
	sameDeps,
	sameOrderedChanges,
	updatingLabel,
} from "./surface-studio-shared.ts";
import type { StudioBinaryReader } from "./surface-studio-stage.ts";
import { StudioTourController } from "./surface-tour.ts";

export { prepareStudioHtmlPreview };

export interface SurfaceStudioOptions {
	readonly store: SurfacesStore;
	readonly surface: SurfaceSummary;
	readonly signal: AbortSignal;
	readonly baseFiles?: Readonly<Record<string, string>>;
	readonly baseBinaries?: Readonly<Record<string, StudioBinaryRef>>;
	readonly readBinary?: StudioBinaryReader;
	readonly patches?: Readonly<Record<string, readonly StudioPatchOp[]>>;
	readonly loadFiles?: (surface: SurfaceSummary, signal: AbortSignal) => Promise<Readonly<Record<string, string>>>;
	readonly timeSlice?: boolean;
	readonly live?: SurfaceLiveHosts;
}

interface SpecSection {
	readonly path: string;
	readonly title: string;
	readonly changed: boolean;
	readonly entries: readonly SpecEntry[];
}

interface StudioHtmlPage {
	readonly path: string;
	readonly title: string;
	readonly html: string;
	readonly baseHtml?: string;
	readonly changed: boolean;
}

const OBJECT_JSON_RE = /(?:^|\/)object\.json$/i;
const REPORT_JSON_RE = /\.report\.json$/i;

interface ParsedStudioFiles {
	readonly specs: SpecSection[];
	readonly docs: StudioDoc[];
	readonly htmlPages: StudioHtmlPage[];
	readonly svgs: StudioSvgAsset[];
	legacyModel: LegacyStudioModel | undefined;
}

function emptyParsedStudioFiles(): ParsedStudioFiles {
	return { specs: [], docs: [], htmlPages: [], svgs: [], legacyModel: undefined };
}

function parseSingleStudioFile(
	path: string,
	files: Readonly<Record<string, string>>,
	baseFiles: Readonly<Record<string, string>>,
	previewTokensCss: string,
	baseTokensCss: string,
	compare: boolean,
	out: ParsedStudioFiles,
	binaries?: Readonly<Record<string, StudioBinaryRef>>,
	baseBinaries?: Readonly<Record<string, StudioBinaryRef>>,
	folderRoot?: string | null,
): void {
	if (OBJECT_JSON_RE.test(path) || REPORT_JSON_RE.test(path)) return;
	const content = files[path] ?? "";
	const baseContent = baseFiles[path];
	const changed = baseContent !== content;
	if (path.toLowerCase().endsWith(".json")) {
		const parsed = parseJsonObject(content);
		if (!parsed) return;
		const baseParsed = parseJsonObject(baseContent);
		if (!out.legacyModel) {
			const key = surfaceLegacyModelKey(parsed);
			if (key !== undefined && isPlainRecord(parsed[key])) {
				out.legacyModel = { value: parsed[key], base: baseParsed?.[key] };
			}
		}
		if (!compare) return;
		const entries: SpecEntry[] = [];
		collectSpecs(parsed, baseParsed, [], entries, []);
		if (entries.length) out.specs.push({ path, title: readableName(path), changed, entries });
		return;
	}
	if (!compare) return;
	if (HTML_FILE_RE.test(path)) {
		out.htmlPages.push({
			path,
			title: htmlDocumentTitle(content, path),
			html: content,
			...(baseContent !== undefined ? { baseHtml: baseContent } : {}),
			changed:
				changed ||
				studioHtmlDependencyChanged(
					content,
					path,
					files,
					baseFiles,
					previewTokensCss,
					baseTokensCss,
					binaries,
					baseBinaries,
					folderRoot,
				),
		});
		return;
	}
	if (SVG_FILE_RE.test(path)) {
		const trimmed = content.trim();
		if (/<svg[\s>]/i.test(trimmed)) {
			const baseTrimmed = baseContent?.trim();
			out.svgs.push({
				path,
				title: readableName(path),
				svg: trimmed,
				...(baseTrimmed && /<svg[\s>]/i.test(baseTrimmed) ? { baseSvg: baseTrimmed } : {}),
				changed,
			});
		}
		return;
	}
	if (MARKDOWN_FILE_RE.test(path) || PROSE_TEXT_FILE_RE.test(path)) {
		out.docs.push({
			path,
			title: readableName(path),
			content,
			...(baseContent !== undefined ? { baseContent } : {}),
			isMarkdown: MARKDOWN_FILE_RE.test(path),
			changed,
		});
	}
}

function reconcileChildren(parent: HTMLElement, next: readonly HTMLElement[]): void {
	const keep = new Set<ChildNode>(next);
	for (let child = parent.firstChild; child; ) {
		const sibling = child.nextSibling;
		if (!keep.has(child)) child.remove();
		child = sibling;
	}
	let cursor = parent.firstChild;
	for (const node of next) {
		if (node === cursor) {
			cursor = cursor.nextSibling;
			continue;
		}
		parent.insertBefore(node, cursor);
	}
}

export class SurfaceStudioView {
	readonly el = h("div", { class: "surface-studio" });
	readonly #options: SurfaceStudioOptions;
	readonly #lifetime = new AbortController();
	#baseFiles: Readonly<Record<string, string>>;
	readonly #mergedBaseFiles = new MemoizedRecordMerge<string>();
	readonly #mergedBaseBinaries = new MemoizedRecordMerge<StudioBinaryRef>();
	#loading = false;
	#showingSkeleton = false;
	#renderSeq = 0;
	#renderSettled: Promise<void> = Promise.resolve();
	#resolveRenderSettled: (() => void) | null = null;
	#pendingRetryTarget: PendingRetryTarget | null = null;
	#layout: SurfaceLayoutView | undefined;
	readonly #tour: StudioTourController;
	readonly #htmlFrames: { readonly frame: AppFrame; readonly owner: symbol }[] = [];
	readonly #persistentSections = new Map<
		string,
		{
			readonly frame: AppFrame;
			readonly owner: symbol;
			readonly section: HTMLElement;
			head: HTMLElement | null;
			readonly base: string;
			readonly moduleBridge: boolean;
			readonly scriptSignature: string | undefined;
			readonly ctx: {
				readable: Readonly<Record<string, string>>;
				binaries: Readonly<Record<string, StudioBinaryRef>>;
				folderRoot: string;
				title: string;
				listen: ((data: unknown) => void) | undefined;
			};
			html: string;
		}
	>();
	readonly #claimedSections = new Set<string>();
	#tab = "overview";
	#shownTab: string | undefined;
	#renderedTab: string | null = null;
	#renderedGrid: HTMLElement | null = null;
	#shownDeps: readonly unknown[] | undefined;
	#shownOrdered: readonly StudioPatchChange[] | undefined;
	#appliedIdentityVars: string[] = [];
	#wasUpdating = false;
	#settleTimer: ReturnType<typeof setTimeout> | undefined;
	#pendingTell: {
		readonly bar: HTMLElement;
		readonly owner: symbol;
		readonly cancel: () => void;
		readonly isSending: () => boolean;
		readonly onDone: (cb: () => void) => void;
	} | null = null;
	#lastTellAt = Number.NEGATIVE_INFINITY;
	#active = true;
	#parked = false;

	constructor(options: SurfaceStudioOptions) {
		this.#options = options;
		this.#baseFiles = options.baseFiles ? { ...options.baseFiles } : {};
		this.#tour = new StudioTourController({
			root: this.el,
			signal: this.#lifetime.signal,
			readBinary: options.readBinary ?? ((file, signal) => options.store.readStudioBinary(file, signal)),
			switchTab: (tab) => {
				if (tab && tab !== this.#tab) {
					this.#tab = tab;
					this.update();
				}
			},
			currentTab: () => this.#tab,
			waitForRender: () => this.#renderSettled,
		});
		options.signal.addEventListener("abort", () => this.dispose(), { once: true, signal: this.#lifetime.signal });
		this.el.addEventListener("click", (event) => this.#click(event), { signal: this.#lifetime.signal });
		const dropHost = options.store.hostDeliverables(options.surface.id, (path) => this.#revealDeliverable(path));
		this.#lifetime.signal.addEventListener("abort", dropHost, { once: true });
		queueMicrotask(() => {
			const { mode, activeReportSlug } = options.store.state;
			if (!this.#lifetime.signal.aborted && mode === "preview" && activeReportSlug) {
				options.store.selectReport(undefined);
			}
		});
		if (!options.baseFiles) {
			const cloudManaged =
				options.store.canLoadCloudFiles &&
				!isLocalSurfaceId(options.surface.id) &&
				options.store.state.source === "cloud";
			if (cloudManaged) {
				if (
					!options.store.state.cloudSurfaceFiles[options.surface.id] &&
					!options.store.isCloudFilesLoading(options.surface.id)
				) {
					void options.store.refreshCloudFiles(options.surface);
				}
			} else if (options.loadFiles) {
				void this.#load();
			}
		}
		this.update();
	}

	#clearSettleTimer(): void {
		if (this.#settleTimer) {
			clearTimeout(this.#settleTimer);
			this.#settleTimer = undefined;
		}
	}

	#finishRenderSettled(): void {
		const resolve = this.#resolveRenderSettled;
		if (!resolve) return;
		this.#resolveRenderSettled = null;
		resolve();
	}

	#beginRenderSettled(): void {
		this.#finishRenderSettled();
		this.#renderSettled = new Promise<void>((resolve) => {
			this.#resolveRenderSettled = resolve;
		});
	}

	park(): void {
		if (this.#parked || this.#lifetime.signal.aborted) return;
		this.#active = false;
		this.#parked = true;
		this.#renderSeq++;
		this.#finishRenderSettled();
		this.#cancelPendingTell();
		this.#clearSettleTimer();
		this.#disposeHtmlFrames();
		this.#tour.deactivate();
		this.#layout?.park();
	}

	activate(): void {
		if (this.#lifetime.signal.aborted) return;
		this.#active = true;
		if (!this.#parked) return;
		this.#parked = false;
		this.#shownDeps = undefined;
		this.#shownTab = undefined;
		this.#shownOrdered = undefined;
		this.#renderedTab = null;
		this.#renderedGrid = null;
		this.#layout?.activate();
		this.update();
	}

	deactivate(): void {
		this.#active = false;
		this.#parked = false;
		this.#renderSeq++;
		this.#finishRenderSettled();
		this.#renderedTab = null;
		this.#renderedGrid = null;
		this.#cancelPendingTell();
		this.#clearSettleTimer();
		this.#disposeHtmlFrames(true);
		this.#tour.deactivate();
		this.#layout?.deactivate();
	}

	dispose(): void {
		this.#active = false;
		this.#parked = false;
		this.#renderSeq += 1;
		this.#finishRenderSettled();
		this.#cancelPendingTell();
		this.#disposeHtmlFrames();
		this.#clearSettleTimer();
		this.#tour.dispose();
		this.#layout?.dispose();
		this.#lifetime.abort();
	}

	#revealDeliverable(path: string): boolean {
		const place = this.#layout?.placeOf(path);
		if (!place) return false;
		this.#tab = place.tab;
		queueMicrotask(() => {
			if (this.#lifetime.signal.aborted) return;
			if (place.in === "library") this.#layout?.showPost(path);
			this.update();
			if (place.in === "files") this.#showFile(path, 40);
		});
		return true;
	}

	#showFile(path: string, triesLeft: number): void {
		if (this.#lifetime.signal.aborted) return;
		const card = [...this.el.querySelectorAll<HTMLElement>("[data-file]")].find((item) => item.dataset.file === path);
		if (!card) {
			if (triesLeft > 0) setTimeout(() => this.#showFile(path, triesLeft - 1), 50);
			return;
		}
		card.scrollIntoView?.({ behavior: "smooth", block: "center" });
		card.classList.remove("is-revealed");
		void card.offsetWidth;
		card.classList.add("is-revealed");
		card.addEventListener("animationend", () => card.classList.remove("is-revealed"), { once: true });
	}

	#disposeFrameEntry(
		entry: { readonly frame: AppFrame; readonly owner: symbol },
		preserveInFlightTell: boolean,
	): void {
		const pending = preserveInFlightTell ? this.#pendingTell : null;
		const keepOwner = pending?.isSending() ? pending.owner : undefined;
		if (keepOwner !== undefined && entry.owner === keepOwner && pending) {
			const frame = entry.frame;
			pending.onDone(() => {
				setTimeout(() => frame.dispose(), 0);
			});
		} else {
			entry.frame.dispose();
		}
	}

	#disposeHtmlFrames(preserveInFlightTell = false, keepPersistent = false): void {
		for (const entry of this.#htmlFrames) {
			this.#disposeFrameEntry(entry, preserveInFlightTell);
		}
		this.#htmlFrames.length = 0;
		if (!keepPersistent) {
			for (const entry of this.#persistentSections.values()) {
				this.#disposeFrameEntry(entry, preserveInFlightTell);
			}
			this.#persistentSections.clear();
		}
	}

	#sweepPersistentSections(): void {
		for (const [key, entry] of [...this.#persistentSections.entries()]) {
			if (this.#claimedSections.has(key)) continue;
			this.#disposeFrameEntry(entry, false);
			this.#persistentSections.delete(key);
		}
	}

	async #askSurface(prompt: string, title?: string): Promise<boolean> {
		const trimmed = prompt.trim();
		if (!trimmed) return false;
		const session = await this.#options.store.startSession(this.#options.surface.id, trimmed, {
			originKind: "member",
			...(title?.trim() ? { originLabel: title.trim().slice(0, 160) } : {}),
		});
		if (!session) return false;
		if (
			this.#active &&
			!this.#lifetime.signal.aborted &&
			this.#options.store.isActiveSurface(this.#options.surface.id) &&
			!this.#options.store.isDirectApply(this.#options.surface.id)
		) {
			this.#options.store.openDrawer(this.#options.surface.id, session.id);
		}
		return true;
	}

	#cancelPendingTell(owner?: symbol): void {
		const pending = this.#pendingTell;
		if (!pending) return;
		if (owner !== undefined && pending.owner !== owner) return;
		pending.cancel();
	}

	#confirmModuleTell(
		moduleTitle: string,
		draftText: string,
		owner: symbol,
		hostEl: HTMLElement,
		about?: string,
	): Promise<AppAnswer> {
		if (this.#pendingTell) {
			return Promise.resolve({ ok: false, error: t("Finish or cancel the note already waiting.") });
		}
		if (Date.now() - this.#lastTellAt < 3000) {
			return Promise.resolve({
				ok: false,
				error: t("A note was sent a moment ago: try again in a few seconds."),
			});
		}
		return new Promise((resolve) => {
			let settled = false;
			let sending = false;
			let dismissed = false;
			const input = h("textarea", {
				class: "studio-tell-input",
				rows: 2,
				"aria-label": t("Note to send"),
			});
			input.value = draftText;
			const errorLine = h("p", { class: "studio-tell-error", role: "alert", hidden: true });
			const sendBtn = h(
				"button",
				{ type: "button", class: "btn btn-primary btn-small", "data-tell-act": "send" },
				t("Send"),
			);
			const cancelBtn = h(
				"button",
				{ type: "button", class: "btn btn-small", "data-tell-act": "cancel" },
				t("Cancel"),
			);
			const labelText = about
				? t("Send note from {title}: {about}", { title: moduleTitle, about })
				: t("Send note from {title}", { title: moduleTitle });
			const bar = h(
				"div",
				{ class: "studio-tell-bar", role: "region", "aria-label": labelText },
				h("div", { class: "studio-tell-head" }, h("strong", null, labelText)),
				input,
				errorLine,
				h("div", { class: "studio-tell-actions" }, cancelBtn, sendBtn),
			);
			const doneCallbacks: (() => void)[] = [];
			const hostDialog = hostEl instanceof HTMLDialogElement ? hostEl : null;
			const finish = (answer: AppAnswer) => {
				if (settled) return;
				settled = true;
				hostDialog?.removeEventListener("close", onDialogClose);
				if (this.#pendingTell?.bar === bar) this.#pendingTell = null;
				bar.remove();
				resolve(answer);
				for (const cb of doneCallbacks) cb();
			};
			const dismiss = () => {
				if (settled) return;
				if (sending) {
					dismissed = true;
					hostDialog?.removeEventListener("close", onDialogClose);
					bar.remove();
					return;
				}
				finish({ ok: false, error: t("Cancelled.") });
			};
			const onDialogClose = () => dismiss();
			hostDialog?.addEventListener("close", onDialogClose, { once: true });
			cancelBtn.addEventListener("click", () => {
				if (sending || settled) return;
				finish({ ok: false, error: t("Cancelled.") });
			});
			sendBtn.addEventListener("click", async () => {
				if (sending || settled) return;
				const finalText = input.value.trim();
				if (!finalText || finalText.length > 4000) {
					input.focus();
					return;
				}
				sending = true;
				input.disabled = true;
				sendBtn.disabled = true;
				cancelBtn.disabled = true;
				errorLine.hidden = true;
				errorLine.textContent = "";
				let started = false;
				try {
					started = await this.#askSurface(finalText, about);
				} catch {
					started = false;
				}
				sending = false;
				if (started) {
					this.#lastTellAt = Date.now();
					finish({ ok: true, value: { sent: true } });
					return;
				}
				const message = this.#options.store.state.error ?? t("That didn't work. Try again.");
				if (dismissed || !bar.isConnected) {
					finish({ ok: false, error: message });
					return;
				}
				input.disabled = false;
				sendBtn.disabled = false;
				cancelBtn.disabled = false;
				errorLine.textContent = message;
				errorLine.hidden = false;
				sendBtn.focus?.({ preventScroll: true });
			});
			this.#pendingTell = {
				bar,
				owner,
				cancel: dismiss,
				isSending: () => sending,
				onDone: (cb) => {
					if (settled) cb();
					else doneCallbacks.push(cb);
				},
			};
			hostEl.append(bar);
			sendBtn.focus?.({ preventScroll: true });
		});
	}

	async #readFrameFile(
		call: AppCall,
		files: Readonly<Record<string, string>>,
		binaries: Readonly<Record<string, StudioBinaryRef>>,
		folderRoot: string,
		signal: AbortSignal,
	): Promise<AppAnswer> {
		const rawPath = typeof call.params.path === "string" ? call.params.path : "";
		const rawBase = typeof call.params.base === "string" ? call.params.base : "";
		const key = resolveStudioFrameAssetPath(folderRoot, rawBase, rawPath);
		if (!key) return { ok: false, error: t("This file isn't available.") };
		if (Object.hasOwn(binaries, key)) {
			const ref = binaries[key]!;
			const read =
				this.#options.readBinary ?? ((file, reqSignal) => this.#options.store.readStudioBinary(file, reqSignal));
			try {
				const bytes = await read(ref, signal);
				if (signal.aborted) return { ok: false, error: t("This file isn't available.") };
				return { ok: true, value: new Blob([new Uint8Array(bytes)], { type: ref.mediaType }) };
			} catch {
				return { ok: false, error: t("This file isn't available.") };
			}
		}
		if (Object.hasOwn(files, key)) {
			return { ok: true, value: new Blob([files[key]!], { type: studioAssetMimeType(key) }) };
		}
		return { ok: false, error: t("This file isn't available.") };
	}

	async #handleModuleCall(
		call: AppCall,
		files: Readonly<Record<string, string>>,
		binaries: Readonly<Record<string, StudioBinaryRef>>,
		folderRoot: string,
		moduleTitle: string,
		frameOwner: symbol,
		resolveTellHost: () => HTMLElement,
		signal: AbortSignal,
	): Promise<AppAnswer> {
		if (call.method === "file") {
			return this.#readFrameFile(call, files, binaries, folderRoot, signal);
		}
		if (call.method === "read") {
			const rawPath = typeof call.params.path === "string" ? call.params.path.trim() : "";
			if (!rawPath || rawPath.length > 512) return { ok: false, error: t("This file isn't available.") };
			let resolved: string;
			try {
				resolved = folderRoot ? surfaceCompanyPath(folderRoot, rawPath) : rawPath.replace(/^\/+/, "");
			} catch {
				return { ok: false, error: t("This file isn't available.") };
			}
			const ownText = files[resolved];
			if (ownText !== undefined) return { ok: true, value: ownText };
			const identityFiles = this.#options.store.companyIdentityFiles();
			const sharedText = identityFiles?.files[resolved];
			if (sharedText !== undefined) return { ok: true, value: sharedText };
			return { ok: false, error: t("This file isn't available.") };
		}
		if (call.method === "list") {
			const rawPath = typeof call.params.path === "string" ? call.params.path.trim() : "";
			if (rawPath.length > 512 || rawPath.includes("\\") || rawPath.includes("\0")) {
				return { ok: false, error: t("This file isn't available.") };
			}
			const cleanRoot = folderRoot.replace(/^\/+|\/+$/g, "");
			let targetPrefix = cleanRoot;
			if (rawPath) {
				const stripped = rawPath.replace(/^\/+|\/+$/g, "");
				const parts = stripped ? stripped.split("/") : [];
				if (parts.some((part) => !part || part === "." || part === "..")) {
					return { ok: false, error: t("This file isn't available.") };
				}
				if (stripped) {
					try {
						targetPrefix = cleanRoot ? surfaceCompanyPath(cleanRoot, stripped) : stripped;
					} catch {
						return { ok: false, error: t("This file isn't available.") };
					}
					if (cleanRoot && targetPrefix !== cleanRoot && !targetPrefix.startsWith(`${cleanRoot}/`)) {
						return { ok: false, error: t("This file isn't available.") };
					}
				}
			}
			const dirPrefix = targetPrefix ? `${targetPrefix}/` : "";
			const encoder = new TextEncoder();
			const byPath = new Map<string, number>();
			for (const [path, content] of Object.entries(files)) {
				if (!dirPrefix || path === targetPrefix || path.startsWith(dirPrefix)) {
					byPath.set(path, encoder.encode(content).byteLength);
				}
			}
			for (const [path, ref] of Object.entries(binaries)) {
				if ((!dirPrefix || path === targetPrefix || path.startsWith(dirPrefix)) && !byPath.has(path)) {
					byPath.set(path, ref.bytes);
				}
			}
			const entries = [...byPath.entries()]
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([path, bytes]) => ({
					name: path.slice(path.lastIndexOf("/") + 1),
					path: cleanRoot && path.startsWith(`${cleanRoot}/`) ? path.slice(cleanRoot.length + 1) : path,
					kind: "file" as const,
					bytes,
				}));
			return { ok: true, value: entries };
		}
		if (call.method === "tell") {
			const text = typeof call.params.text === "string" ? call.params.text.trim() : "";
			const aboutRaw = typeof call.params.about === "string" ? call.params.about.trim() : "";
			const about = aboutRaw ? aboutRaw.slice(0, 160) : undefined;
			if (!text || text.length > 4000) return { ok: false, error: t("Write a short note first.") };
			return this.#confirmModuleTell(moduleTitle, text, frameOwner, resolveTellHost(), about);
		}
		return { ok: false, error: t("This page can't be shown here.") };
	}

	#createHtmlFrame(
		html: string,
		htmlPath: string,
		title: string,
		files: Readonly<Record<string, string>>,
		binaries: Readonly<Record<string, StudioBinaryRef>>,
		compiledTokensCss: string,
		className: string,
		listen?: (data: unknown) => void,
		owned?: (dispose: () => void) => void,
		allFiles?: Readonly<Record<string, string>>,
		moduleBridge = false,
	): HTMLElement {
		const folderRoot = this.#options.surface.folderRoot?.replace(/^\/+|\/+$/g, "") ?? "";
		const live = prepareStudioHtmlPreview(html, htmlPath, files, compiledTokensCss, binaries, folderRoot);
		if (live === null) {
			return h("p", { class: "studio-html-fallback" }, t("This page can't be shown live."));
		}
		const readable = allFiles ?? files;
		const frameOwner = Symbol(title);
		const base = studioFrameBase(htmlPath, folderRoot);
		const frame: AppFrame = new AppFrame(
			{ html: live, base },
			t("Page: {name}", { name: title }),
			className,
			moduleBridge
				? (call) =>
						this.#handleModuleCall(
							call,
							readable,
							binaries,
							folderRoot,
							title,
							frameOwner,
							() => frame.frame.closest("dialog") ?? this.el,
							frame.signal,
						)
				: (call) =>
						call.method === "file"
							? this.#readFrameFile(call, readable, binaries, folderRoot, frame.signal)
							: Promise.resolve({ ok: false, error: t("This page can't be shown here.") }),
			() => undefined,
			{ again: true },
		);
		if (owned) {
			owned(() => {
				this.#cancelPendingTell(frameOwner);
				frame.dispose();
			});
		} else {
			this.#htmlFrames.push({ frame, owner: frameOwner });
		}
		if (listen) {
			window.addEventListener(
				"message",
				(event) => {
					if (event.source !== null && event.source === frame.frame.contentWindow) listen(event.data);
				},
				{ signal: frame.signal },
			);
		}
		return frame.frame;
	}

	#createStudioAppFrame(
		live: string,
		base: string,
		className: string,
		moduleBridge: boolean,
		frameOwner: symbol,
		ctx: {
			readable: Readonly<Record<string, string>>;
			binaries: Readonly<Record<string, StudioBinaryRef>>;
			folderRoot: string;
			title: string;
			listen: ((data: unknown) => void) | undefined;
		},
	): AppFrame {
		const frame: AppFrame = new AppFrame(
			{ html: live, base },
			t("Page: {name}", { name: ctx.title }),
			className,
			moduleBridge
				? (call) =>
						this.#handleModuleCall(
							call,
							ctx.readable,
							ctx.binaries,
							ctx.folderRoot,
							ctx.title,
							frameOwner,
							() => frame.frame.closest("dialog") ?? this.el,
							frame.signal,
						)
				: (call) =>
						call.method === "file"
							? this.#readFrameFile(call, ctx.readable, ctx.binaries, ctx.folderRoot, frame.signal)
							: Promise.resolve({ ok: false, error: t("This page can't be shown here.") }),
			() => undefined,
			{ again: true },
		);
		window.addEventListener(
			"message",
			(event) => {
				if (event.source !== null && event.source === frame.frame.contentWindow) ctx.listen?.(event.data);
			},
			{ signal: frame.signal },
		);
		return frame;
	}

	#mountOrPatchSection(
		spec: StudioHtmlSectionSpec,
		binaries: Readonly<Record<string, StudioBinaryRef>>,
		compiledTokensCss: string,
		allFiles: Readonly<Record<string, string>>,
	): HTMLElement {
		const folderRoot = this.#options.surface.folderRoot?.replace(/^\/+|\/+$/g, "") ?? "";
		const live = prepareStudioHtmlPreview(
			spec.frame.html,
			spec.frame.path,
			spec.frame.files,
			compiledTokensCss,
			binaries,
			folderRoot,
		);
		if (live === null) {
			const existing = this.#persistentSections.get(spec.key);
			if (existing) {
				this.#disposeFrameEntry(existing, false);
				this.#persistentSections.delete(spec.key);
			}
			const fallback = h("p", { class: "studio-html-fallback" }, t("This page can't be shown live."));
			if (spec.styleProp) fallback.style.setProperty(spec.styleProp[0], spec.styleProp[1]);
			return h("section", { class: spec.className, ...(spec.attrs ?? {}) }, spec.head, fallback);
		}
		const base = studioFrameBase(spec.frame.path, folderRoot);
		const moduleBridge = spec.frame.moduleBridge === true;
		const scriptSignature = htmlScriptSignature(live);
		const prev = this.#persistentSections.get(spec.key);
		if (
			prev &&
			prev.section.parentElement === this.#renderedGrid &&
			prev.frame.frame.parentElement === prev.section &&
			prev.base === base &&
			prev.moduleBridge === moduleBridge &&
			prev.frame.canPatch &&
			scriptSignature !== undefined &&
			scriptSignature === prev.scriptSignature
		) {
			this.#claimedSections.add(spec.key);
			const filesChanged = prev.ctx.readable !== allFiles || prev.ctx.binaries !== binaries;
			prev.ctx.readable = allFiles;
			prev.ctx.binaries = binaries;
			prev.ctx.folderRoot = folderRoot;
			prev.ctx.title = spec.frame.title;
			prev.ctx.listen = spec.frame.listen;
			prev.section.className = spec.className;
			if (spec.attrs) {
				for (const [attr, value] of Object.entries(spec.attrs)) prev.section.setAttribute(attr, value);
			}
			if (prev.head && spec.head) {
				prev.head.replaceWith(spec.head);
				prev.head = spec.head;
			} else if (prev.head && !spec.head) {
				prev.head.remove();
				prev.head = null;
			} else if (!prev.head && spec.head) {
				prev.section.prepend(spec.head);
				prev.head = spec.head;
			}
			prev.frame.frame.className = spec.frame.className;
			prev.frame.frame.title = t("Page: {name}", { name: spec.frame.title });
			if (spec.styleProp) prev.frame.frame.style.setProperty(spec.styleProp[0], spec.styleProp[1]);
			if (live !== prev.html) {
				prev.html = live;
				const liveFrame = prev.frame;
				const startedAt = performance.now();
				void liveFrame.patch({ html: live, base }).then((ok) => {
					if (this.#lifetime.signal.aborted || this.#persistentSections.get(spec.key)?.frame !== liveFrame) return;
					if (ok) {
						this.el.dataset.projectionMode = "patch";
						this.el.dataset.projectionMs = String(Math.max(0, Math.round(performance.now() - startedAt)));
						if (moduleBridge) liveFrame.changed();
						return;
					}
					liveFrame.dispose();
					const replacement = this.#createStudioAppFrame(
						live,
						base,
						spec.frame.className,
						moduleBridge,
						prev.owner,
						prev.ctx,
					);
					if (spec.styleProp) replacement.frame.style.setProperty(spec.styleProp[0], spec.styleProp[1]);
					this.#persistentSections.set(spec.key, {
						...prev,
						frame: replacement,
						html: live,
					});
					liveFrame.frame.replaceWith(replacement.frame);
					this.el.dataset.projectionMode = "mount";
				});
			} else if (moduleBridge && filesChanged) {
				prev.frame.changed();
			}
			return prev.section;
		}
		if (prev) {
			this.#disposeFrameEntry(prev, false);
			this.#persistentSections.delete(spec.key);
		}
		const owner = Symbol(spec.frame.title);
		const ctx = {
			readable: allFiles,
			binaries,
			folderRoot,
			title: spec.frame.title,
			listen: spec.frame.listen,
		};
		const frame = this.#createStudioAppFrame(live, base, spec.frame.className, moduleBridge, owner, ctx);
		if (spec.styleProp) frame.frame.style.setProperty(spec.styleProp[0], spec.styleProp[1]);
		const section = h("section", { class: spec.className, ...(spec.attrs ?? {}) }, spec.head, frame.frame);
		this.#persistentSections.set(spec.key, {
			frame,
			owner,
			section,
			head: spec.head,
			base,
			moduleBridge,
			scriptSignature,
			ctx,
			html: live,
		});
		this.#claimedSections.add(spec.key);
		this.el.dataset.projectionMode = "mount";
		return section;
	}

	async #load(): Promise<void> {
		const loadFiles = this.#options.loadFiles;
		if (!loadFiles) return;
		this.#loading = true;
		this.update();
		try {
			const loaded = await loadFiles(this.#options.surface, this.#lifetime.signal);
			if (this.#lifetime.signal.aborted) return;
			this.#baseFiles = { ...loaded };
		} catch {
			/* WHY: An empty or unreadable studio folder renders the calm starter baseline instead of blocking the surface. */
		} finally {
			if (!this.#lifetime.signal.aborted) {
				this.#loading = false;
				this.update();
			}
		}
	}

	#orderedChanges(folderRoot: string | null | undefined): StudioPatchChange[] {
		return collectOrderedStudioChanges(
			this.#options.store,
			this.#options.surface.id,
			folderRoot,
			this.#options.patches,
		);
	}

	#effectiveBaseFiles(surfaceId: string): Readonly<Record<string, string>> {
		const state = this.#options.store.state;
		const storeBase = effectiveStudioBaseFiles(state, surfaceId);
		if (!storeBase) return this.#baseFiles;
		return this.#options.baseFiles ? this.#mergedBaseFiles.merge(this.#baseFiles, storeBase) : storeBase;
	}

	#effectiveBaseBinaries(surfaceId: string): Readonly<Record<string, StudioBinaryRef>> {
		const storeBase = effectiveStudioBaseBinaries(this.#options.store.state, surfaceId);
		return this.#options.baseBinaries
			? this.#mergedBaseBinaries.merge(this.#options.baseBinaries, storeBase)
			: storeBase;
	}

	#applyIdentityVars(isIdentity: boolean, tokens: CompiledIdentityTokens | null): void {
		const nextVars = !isIdentity && tokens ? tokens.vars : {};
		const nextKeys = Object.keys(nextVars);
		const nextSet = new Set(nextKeys);
		for (const prop of this.#appliedIdentityVars) {
			if (!nextSet.has(prop)) this.el.style.removeProperty(prop);
		}
		for (const prop of nextKeys) {
			const value = nextVars[prop];
			if (value) this.el.style.setProperty(prop, value);
		}
		this.#appliedIdentityVars = nextKeys;
		this.el.classList.toggle("has-identity-tokens", nextKeys.length > 0);
	}

	update(): void {
		if (this.#lifetime.signal.aborted || this.#parked) return;
		const store = this.#options.store;
		const state = store.state;
		const surface = state.surfaces.find((item) => item.id === this.#options.surface.id) ?? this.#options.surface;
		const baseFiles = this.#effectiveBaseFiles(surface.id);
		const look = store.lookOf(surface);
		const lookKind = look.kind;
		const isIdentitySurface =
			surfaceStarterKind({
				lookKind,
				slug: surface.slug,
				isGlobal: surface.isGlobal === true,
				paths: Object.keys(baseFiles),
				hasModel: false,
			}) === "identity";
		const identityTokens = store.companyIdentityTokens();
		this.#applyIdentityVars(isIdentitySurface, identityTokens);
		const workspace = store.workspace(surface.id);
		const ordered = this.#orderedChanges(surface.folderRoot);
		const updatingPhase = store.surfaceUpdatePhase(surface.id);
		const updating = updatingPhase !== null;
		const initialLoading =
			this.#loading || (!state.cloudSurfaceFiles[surface.id] && store.isCloudFilesLoading(surface.id));
		this.el.classList.toggle("is-updating", updating);
		this.el.setAttribute("aria-busy", String(updating));
		if (updating) {
			if (this.#settleTimer) {
				clearTimeout(this.#settleTimer);
				this.#settleTimer = undefined;
			}
			this.el.classList.remove("is-settled");
		} else if (this.#wasUpdating) {
			this.el.classList.add("is-settled");
			if (this.#settleTimer) clearTimeout(this.#settleTimer);
			this.#settleTimer = setTimeout(() => {
				this.#settleTimer = undefined;
				this.el.classList.remove("is-settled");
			}, 600);
		}
		this.#wasUpdating = updating;
		const requestedTab = store.consumeRequestedStudioTab(surface.slug);
		if (requestedTab) this.#tab = requestedTab;
		const identityFiles = store.companyIdentityFiles();
		const companyFiles = identityFiles && identityFiles.surfaceId !== surface.id ? identityFiles : undefined;
		const deps: readonly unknown[] = [
			initialLoading,
			updatingPhase,
			state.mode,
			this.#baseFiles,
			state.cloudSurfaceFiles[surface.id],
			state.pendingStudioPatches[surface.id],
			state.localStudioBase[surface.id],
			state.cloudSurfaceBinaries[surface.id],
			state.localStudioBinaries[surface.id],
			surface.id,
			surface.slug,
			surface.title,
			surface.folderRoot,
			surface.isGlobal === true,
			surface.icon,
			lookKind,
			look.accent ?? "",
			identityTokens?.css ?? "",
			companyFiles,
			workspace?.briefSummary ?? "",
			workspace?.reconciliations,
			state.reconciliationRequests,
		];
		if (
			this.#shownTab === this.#tab &&
			sameDeps(this.#shownDeps, deps) &&
			sameOrderedChanges(this.#shownOrdered, ordered)
		)
			return;
		this.#shownDeps = deps;
		this.#shownTab = this.#tab;
		this.#shownOrdered = ordered;
		const seq = ++this.#renderSeq;

		const sliced = this.#options.timeSlice ?? hasBrowserCompositor();
		if (initialLoading && Object.keys(baseFiles).length === 0 && ordered.length === 0 && state.mode !== "compare") {
			this.#disposeHtmlFrames();
			this.#renderedTab = null;
			this.#renderedGrid = null;
			this.#showingSkeleton = true;
			this.el.replaceChildren(surfaceSkeleton(t("Opening studio…"), "studio"));
			return;
		}

		const renderParams = {
			seq,
			sliced,
			surface,
			look,
			lookKind,
			identityTokens,
			workspace,
			baseFiles,
			baseBinaries: this.#effectiveBaseBinaries(surface.id),
			ordered,
			initialLoading,
			updatingPhase,
			companyFiles,
			mode: state.mode,
		};
		if (sliced) {
			if (this.el.childElementCount === 0 || this.#showingSkeleton) {
				this.#showingSkeleton = true;
				if (!this.el.querySelector(".skeleton-surface-studio")) {
					this.el.replaceChildren(surfaceSkeleton(t("Opening studio…"), "studio"));
				}
			}
			this.#beginRenderSettled();
			void this.#renderSliced(renderParams).finally(() => {
				if (this.#renderSeq === seq) this.#finishRenderSettled();
			});
			return;
		}
		this.#renderSync(renderParams);
		this.#finishRenderSettled();
	}

	#isRenderActive(seq: number): boolean {
		return seq === this.#renderSeq && !this.#lifetime.signal.aborted;
	}

	async #renderSliced(params: {
		readonly seq: number;
		readonly sliced: boolean;
		readonly surface: SurfaceSummary;
		readonly look: ReturnType<SurfacesStore["lookOf"]>;
		readonly lookKind: ReturnType<SurfacesStore["lookOf"]>["kind"];
		readonly identityTokens: CompiledIdentityTokens | null;
		readonly workspace: ReturnType<SurfacesStore["workspace"]>;
		readonly baseFiles: Readonly<Record<string, string>>;
		readonly baseBinaries: Readonly<Record<string, StudioBinaryRef>>;
		readonly ordered: readonly StudioPatchChange[];
		readonly initialLoading: boolean;
		readonly updatingPhase: SurfaceUpdatePhase | null;
		readonly companyFiles: SurfaceFileLayer | undefined;
		readonly mode: SurfacesStore["state"]["mode"];
	}): Promise<void> {
		const signal = this.#lifetime.signal;
		const budget = createFrameBudget(6);
		if (!(await yieldToMain(signal).then(() => this.#isRenderActive(params.seq)))) return;
		budget.reset();

		const composition = composeStudioPreview(
			params.baseFiles,
			params.ordered,
			params.surface.folderRoot,
			params.baseBinaries,
			{ reconciliations: params.workspace?.reconciliations },
		);
		const files = composition.files;
		const filePaths = Object.keys(files).sort();
		const previewTokensCss = compiledTokensCssFrom(
			files,
			params.surface.folderRoot,
			params.identityTokens?.css ?? "",
		);
		const baseTokensCss = compiledTokensCssFrom(
			params.baseFiles,
			params.surface.folderRoot,
			params.identityTokens?.css ?? "",
		);
		const compare = params.mode === "compare";
		const parsed = emptyParsedStudioFiles();
		for (const path of filePaths) {
			parseSingleStudioFile(
				path,
				files,
				params.baseFiles,
				previewTokensCss,
				baseTokensCss,
				compare,
				parsed,
				composition.binaries,
				params.baseBinaries,
				params.surface.folderRoot,
			);
			if (!(await budget.yieldIfNeeded(signal)) || !this.#isRenderActive(params.seq)) return;
		}
		parsed.docs.sort((a, b) => docPriority(a.path) - docPriority(b.path) || a.path.localeCompare(b.path));
		const plan = this.#buildRenderPlan(
			params,
			composition,
			files,
			filePaths,
			previewTokensCss,
			baseTokensCss,
			parsed,
		);
		if (!this.#isRenderActive(params.seq)) return;
		const reuseGrid =
			Boolean(plan.gridTasks) && this.#renderedTab === this.#tab && this.#renderedGrid?.parentElement === this.el;
		this.#disposeHtmlFrames(false, reuseGrid);
		this.#claimedSections.clear();
		const tail = [
			...(this.#tour.el.hidden ? [] : [this.#tour.el]),
			...(this.#pendingTell && this.#pendingTell.bar.parentElement === this.el ? [this.#pendingTell.bar] : []),
		];
		if (!plan.gridTasks) {
			this.#renderedTab = null;
			this.#renderedGrid = null;
			this.el.replaceChildren(...plan.children, ...tail);
			if (plan.leavingSkeleton) playOnce(this.el, "is-entering");
			return;
		}
		const grid = reuseGrid ? this.#renderedGrid! : h("div", { class: "studio-grid" });
		this.#renderedTab = this.#tab;
		this.#renderedGrid = grid;
		const tasks = plan.gridTasks;
		if (reuseGrid) {
			reconcileChildren(this.el, [...plan.children, grid, ...tail]);
			const built: HTMLElement[] = [];
			budget.reset();
			for (let i = 0; i < tasks.length; i++) {
				const task = tasks[i]!;
				if (task.heavy) {
					await yieldToMain(signal);
					if (!this.#isRenderActive(params.seq)) return;
					budget.reset();
				} else if (i > 0 && (!(await budget.yieldIfNeeded(signal)) || !this.#isRenderActive(params.seq))) {
					return;
				}
				built.push(task.build());
			}
			reconcileChildren(grid, built);
			this.#sweepPersistentSections();
			return;
		}
		let start = 0;
		if (tasks[0] && !tasks[0].heavy) {
			grid.append(tasks[0].build());
			start = 1;
		}
		this.el.replaceChildren(...plan.children, grid, ...tail);
		if (plan.leavingSkeleton) playOnce(this.el, "is-entering");
		budget.reset();
		for (let i = start; i < tasks.length; i++) {
			const task = tasks[i]!;
			if (task.heavy) {
				await yieldToMain(signal);
				if (!this.#isRenderActive(params.seq)) return;
				budget.reset();
			} else if (!(await budget.yieldIfNeeded(signal)) || !this.#isRenderActive(params.seq)) {
				return;
			}
			grid.append(task.build());
		}
		this.#sweepPersistentSections();
	}

	#renderSync(params: {
		readonly seq: number;
		readonly sliced: boolean;
		readonly surface: SurfaceSummary;
		readonly look: ReturnType<SurfacesStore["lookOf"]>;
		readonly lookKind: ReturnType<SurfacesStore["lookOf"]>["kind"];
		readonly identityTokens: CompiledIdentityTokens | null;
		readonly workspace: ReturnType<SurfacesStore["workspace"]>;
		readonly baseFiles: Readonly<Record<string, string>>;
		readonly baseBinaries: Readonly<Record<string, StudioBinaryRef>>;
		readonly ordered: readonly StudioPatchChange[];
		readonly initialLoading: boolean;
		readonly updatingPhase: SurfaceUpdatePhase | null;
		readonly companyFiles: SurfaceFileLayer | undefined;
		readonly mode: SurfacesStore["state"]["mode"];
	}): void {
		const composition = composeStudioPreview(
			params.baseFiles,
			params.ordered,
			params.surface.folderRoot,
			params.baseBinaries,
			{ reconciliations: params.workspace?.reconciliations },
		);
		const files = composition.files;
		const filePaths = Object.keys(files).sort();
		const previewTokensCss = compiledTokensCssFrom(
			files,
			params.surface.folderRoot,
			params.identityTokens?.css ?? "",
		);
		const baseTokensCss = compiledTokensCssFrom(
			params.baseFiles,
			params.surface.folderRoot,
			params.identityTokens?.css ?? "",
		);
		const compare = params.mode === "compare";
		const parsed = emptyParsedStudioFiles();
		for (const path of filePaths) {
			parseSingleStudioFile(
				path,
				files,
				params.baseFiles,
				previewTokensCss,
				baseTokensCss,
				compare,
				parsed,
				composition.binaries,
				params.baseBinaries,
				params.surface.folderRoot,
			);
		}
		parsed.docs.sort((a, b) => docPriority(a.path) - docPriority(b.path) || a.path.localeCompare(b.path));
		const plan = this.#buildRenderPlan(
			params,
			composition,
			files,
			filePaths,
			previewTokensCss,
			baseTokensCss,
			parsed,
		);
		const reuseGrid =
			Boolean(plan.gridTasks) && this.#renderedTab === this.#tab && this.#renderedGrid?.parentElement === this.el;
		this.#disposeHtmlFrames(false, reuseGrid);
		this.#claimedSections.clear();
		const tail = [
			...(this.#tour.el.hidden ? [] : [this.#tour.el]),
			...(this.#pendingTell && this.#pendingTell.bar.parentElement === this.el ? [this.#pendingTell.bar] : []),
		];
		if (!plan.gridTasks) {
			this.#renderedTab = null;
			this.#renderedGrid = null;
			this.el.replaceChildren(...plan.children, ...tail);
			if (plan.leavingSkeleton) playOnce(this.el, "is-entering");
			return;
		}
		const grid = reuseGrid ? this.#renderedGrid! : h("div", { class: "studio-grid" });
		this.#renderedTab = this.#tab;
		this.#renderedGrid = grid;
		if (reuseGrid) {
			const built = plan.gridTasks.map((task) => task.build());
			reconcileChildren(this.el, [...plan.children, grid, ...tail]);
			reconcileChildren(grid, built);
			this.#sweepPersistentSections();
			return;
		}
		for (const task of plan.gridTasks) grid.append(task.build());
		this.el.replaceChildren(...plan.children, grid, ...tail);
		this.#sweepPersistentSections();
		if (plan.leavingSkeleton) playOnce(this.el, "is-entering");
	}

	#buildRenderPlan(
		params: {
			readonly surface: SurfaceSummary;
			readonly look: ReturnType<SurfacesStore["lookOf"]>;
			readonly lookKind: ReturnType<SurfacesStore["lookOf"]>["kind"];
			readonly identityTokens: CompiledIdentityTokens | null;
			readonly workspace: ReturnType<SurfacesStore["workspace"]>;
			readonly baseFiles: Readonly<Record<string, string>>;
			readonly baseBinaries: Readonly<Record<string, StudioBinaryRef>>;
			readonly ordered: readonly StudioPatchChange[];
			readonly initialLoading: boolean;
			readonly updatingPhase: SurfaceUpdatePhase | null;
			readonly companyFiles: SurfaceFileLayer | undefined;
			readonly mode: SurfacesStore["state"]["mode"];
		},
		composition: ReturnType<typeof composeStudioPreview>,
		files: Readonly<Record<string, string>>,
		filePaths: readonly string[],
		previewTokensCss: string,
		baseTokensCss: string,
		parsed: ParsedStudioFiles,
	): {
		readonly children: HTMLElement[];
		readonly gridTasks?: readonly StudioSectionTask[];
		readonly leavingSkeleton: boolean;
	} {
		const { surface, look, lookKind, identityTokens, workspace, baseFiles, initialLoading, updatingPhase, mode } =
			params;
		const { specs, docs, htmlPages, svgs, legacyModel } = parsed;

		const { reconcilingPreview, reconciliationFailed, retryTarget, reason } = resolveStudioReconciliation(
			this.#options.store,
			surface.id,
			composition,
			params.ordered,
		);
		this.#pendingRetryTarget = retryTarget;

		const effectiveUpdatingPhase = updatingPhase ?? (reconcilingPreview ? "updating" : null);
		const updatingText =
			updatingPhase !== null ? updatingLabel(updatingPhase) : reconcilingPreview ? t("Updating preview…") : null;

		const children: HTMLElement[] = [];
		if (effectiveUpdatingPhase && updatingText) {
			children.push(
				h(
					"div",
					{ class: "studio-head" },
					h("span"),
					h(
						"span",
						{
							class: "studio-updating-pill",
							role: "status",
							"aria-live": "polite",
							"data-updating-phase": effectiveUpdatingPhase,
						},
						h("span", { class: "surface-state is-running", "aria-hidden": "true" }),
						h("span", null, updatingText),
					),
				),
			);
		}

		if (reconciliationFailed && this.#pendingRetryTarget) {
			children.push(
				h(
					"div",
					{ class: "studio-reconcile-retry", role: "status" },
					h("span", null, reason ?? t("Couldn't update preview")),
					h(
						"button",
						{
							type: "button",
							class: "btn btn-small",
							"data-act": "studio-retry-preview",
						},
						reason ? t("Combine them") : t("Retry"),
					),
				),
			);
		}

		const allChangedPaths = [...new Set([...Object.keys(baseFiles), ...filePaths])]
			.sort()
			.filter((path) => baseFiles[path] !== files[path]);
		const starter = surfaceStarterKind({
			lookKind,
			slug: surface.slug,
			isGlobal: surface.isGlobal === true,
			paths: [...Object.keys(baseFiles), ...filePaths],
			hasModel: surfaceFilesHaveModel(files, Object.keys(composition.binaries)),
		});
		const isIdentity = starter === "identity";

		if (filePaths.length === 0 && (mode !== "compare" || allChangedPaths.length === 0)) {
			if (initialLoading) {
				this.#layout?.deactivate();
				this.#showingSkeleton = true;
				return { children: [surfaceSkeleton(t("Opening studio…"), "studio")], leavingSkeleton: false };
			}
			if (mode === "compare") {
				this.#layout?.deactivate();
				const leavingSkeleton = this.#showingSkeleton;
				this.#showingSkeleton = false;
				children.push(
					h(
						"div",
						{ class: "studio-empty" },
						surfaceTile(surface, look, "is-hero"),
						h("h2", null, surface.title),
						workspace?.briefSummary ? h("p", { class: "studio-brief" }, workspace.briefSummary) : null,
						h(
							"p",
							null,
							t("No studio files yet. Describe a change below to create tokens, specs, or guidelines."),
						),
					),
				);
				return { children, leavingSkeleton };
			}
		}

		const signal = this.#lifetime.signal;
		const gridTasks: StudioSectionTask[] = [];

		if (mode === "compare") {
			this.#layout?.deactivate();
			const changedSpecs = specs.filter((spec) => spec.changed);
			const changedDocs = docs.filter((doc) => doc.changed);
			const changedSvgs = svgs.filter((asset) => asset.changed);
			const changedHtmlPages = htmlPages.filter((page) => page.changed);
			const renderedPaths = new Set<string>();
			for (const spec of changedSpecs) {
				const diffs = spec.entries.filter((entry) => entry.changed);
				if (!diffs.length) continue;
				renderedPaths.add(spec.path);
				gridTasks.push({
					build: () =>
						h(
							"section",
							{ class: "studio-section studio-compare-card", "data-compare-file": spec.path },
							h("div", { class: "studio-section-head" }, h("h2", null, spec.title)),
							h(
								"div",
								{ class: "studio-compare-grid" },
								h("div", { class: "studio-compare-col-head" }, t("Base")),
								h("div", { class: "studio-compare-col-head is-preview" }, t("Preview")),
								...diffs.flatMap((entry) => [
									h(
										"div",
										{ class: "studio-compare-cell is-base" },
										h("small", null, entry.key),
										h("span", null, entry.prev ?? t("Not set")),
									),
									h(
										"div",
										{ class: "studio-compare-cell is-preview" },
										h("small", null, entry.key),
										h("strong", null, entry.value),
									),
								]),
							),
						),
				});
			}
			for (const asset of changedSvgs) {
				renderedPaths.add(asset.path);
				gridTasks.push({
					build: () =>
						h(
							"section",
							{ class: "studio-section studio-compare-card", "data-compare-file": asset.path },
							h("div", { class: "studio-section-head" }, h("h2", null, asset.title)),
							h(
								"div",
								{ class: "studio-compare-grid" },
								h("div", { class: "studio-compare-col-head" }, t("Base")),
								h("div", { class: "studio-compare-col-head is-preview" }, t("Preview")),
								h(
									"div",
									{ class: "studio-compare-cell is-base studio-svg-stage" },
									asset.baseSvg
										? h("img", { class: "studio-svg-img", src: svgDataUrl(asset.baseSvg), alt: asset.title })
										: h("em", null, t("Not in Base")),
								),
								h(
									"div",
									{ class: "studio-compare-cell is-preview studio-svg-stage" },
									h("img", { class: "studio-svg-img", src: svgDataUrl(asset.svg), alt: asset.title }),
								),
							),
						),
				});
			}
			for (const doc of changedDocs) {
				renderedPaths.add(doc.path);
				gridTasks.push({
					build: () =>
						h(
							"section",
							{ class: "studio-section studio-compare-card", "data-compare-file": doc.path },
							h("div", { class: "studio-section-head" }, h("h2", null, doc.title)),
							h(
								"div",
								{ class: "studio-compare-grid" },
								h("div", { class: "studio-compare-col-head" }, t("Base")),
								h("div", { class: "studio-compare-col-head is-preview" }, t("Preview")),
								h(
									"div",
									{ class: "studio-compare-cell is-base studio-doc-body" },
									...(doc.baseContent
										? doc.isMarkdown
											? [markdown(doc.baseContent)]
											: renderPlainDoc(doc.baseContent, "studio-plain-text", signal)
										: [h("em", null, t("Not in Base"))]),
								),
								h(
									"div",
									{ class: "studio-compare-cell is-preview studio-doc-body" },
									...(doc.isMarkdown
										? [markdown(doc.content)]
										: renderPlainDoc(doc.content, "studio-plain-text", signal)),
								),
							),
						),
				});
			}
			for (const page of changedHtmlPages) {
				renderedPaths.add(page.path);
				gridTasks.push({
					heavy: true,
					build: () =>
						h(
							"section",
							{ class: "studio-section studio-compare-card", "data-compare-file": page.path },
							h("div", { class: "studio-section-head" }, h("h2", null, page.title)),
							h(
								"div",
								{ class: "studio-compare-grid" },
								h("div", { class: "studio-compare-col-head" }, t("Base")),
								h("div", { class: "studio-compare-col-head is-preview" }, t("Preview")),
								h(
									"div",
									{ class: "studio-compare-cell is-base" },
									page.baseHtml
										? this.#createHtmlFrame(
												page.baseHtml,
												page.path,
												page.title,
												baseFiles,
												params.baseBinaries,
												baseTokensCss,
												"studio-html-frame is-compare",
											)
										: h("em", null, t("Not in Base")),
								),
								h(
									"div",
									{ class: "studio-compare-cell is-preview" },
									this.#createHtmlFrame(
										page.html,
										page.path,
										page.title,
										files,
										composition.binaries,
										previewTokensCss,
										"studio-html-frame is-compare",
									),
								),
							),
						),
				});
			}
			const otherChangedPaths = allChangedPaths.filter((path) => !renderedPaths.has(path));
			if (otherChangedPaths.length > 0) {
				gridTasks.push({
					build: () =>
						h(
							"section",
							{ class: "studio-section studio-compare-card", "data-compare-other": "true" },
							h("div", { class: "studio-section-head" }, h("h2", null, t("Other changed files"))),
							h(
								"ul",
								{ class: "studio-changed-paths" },
								otherChangedPaths.map((path) =>
									h(
										"li",
										{ "data-compare-file": path },
										h("code", { class: "studio-file-tag" }, path),
										h(
											"span",
											{ class: "studio-changed-pill" },
											files[path] === undefined ? t("Removed") : t("Updated"),
										),
									),
								),
							),
						),
				});
			}
			if (gridTasks.length === 0) {
				gridTasks.push({
					build: () =>
						h(
							"section",
							{ class: "studio-section studio-compare-empty" },
							h("p", null, t("No open changes to compare against Base.")),
						),
				});
			}
			const leavingSkeleton = this.#showingSkeleton;
			this.#showingSkeleton = false;
			return { children, gridTasks, leavingSkeleton };
		}

		this.#applyIdentityVars(isIdentity, identityTokens);
		return this.#layoutPlan(params, children, files, composition.binaries, {
			starter,
			legacyModel,
			previewTokensCss,
			baseTokensCss,
		});
	}

	#layoutPlan(
		params: {
			readonly surface: SurfaceSummary;
			readonly workspace: ReturnType<SurfacesStore["workspace"]>;
			readonly baseFiles: Readonly<Record<string, string>>;
			readonly baseBinaries: Readonly<Record<string, StudioBinaryRef>>;
			readonly companyFiles: SurfaceFileLayer | undefined;
		},
		children: HTMLElement[],
		files: Readonly<Record<string, string>>,
		binaries: Readonly<Record<string, StudioBinaryRef>>,
		page: {
			readonly starter: SurfaceStarterKind;
			readonly legacyModel: LegacyStudioModel | undefined;
			readonly previewTokensCss: string;
			readonly baseTokensCss: string;
		},
	): {
		readonly children: HTMLElement[];
		readonly gridTasks: readonly StudioSectionTask[];
		readonly leavingSkeleton: boolean;
	} {
		this.#layout ??= new SurfaceLayoutView({
			store: this.#options.store,
			surface: this.#options.surface,
			signal: this.#lifetime.signal,
			baseFiles: () => this.#baseFiles,
			askSurface: async (prompt, title) => {
				await this.#askSurface(prompt, title);
			},
			reveal: (path) => {
				this.#revealDeliverable(path);
			},
			...(this.#options.readBinary ? { readBinary: this.#options.readBinary } : {}),
			...(this.#options.patches ? { patches: this.#options.patches } : {}),
			...(this.#options.timeSlice !== undefined ? { timeSlice: this.#options.timeSlice } : {}),
			...(this.#options.live ? { live: this.#options.live } : {}),
		});
		const plan = this.#layout.plan({
			surface: params.surface,
			files,
			baseFiles: params.baseFiles,
			binaries,
			baseBinaries: params.baseBinaries,
			company: params.companyFiles,
			briefSummary: params.workspace?.briefSummary ?? "",
			starter: page.starter,
			tab: this.#tab,
			legacyModel: page.legacyModel,
			htmlPages: {
				frame: (frame) =>
					this.#createHtmlFrame(
						frame.html,
						frame.path,
						frame.title,
						frame.files,
						binaries,
						page.previewTokensCss,
						frame.className,
						frame.listen,
						frame.owned,
						files,
						frame.moduleBridge === true,
					),
				section: (spec) => this.#mountOrPatchSection(spec, binaries, page.previewTokensCss, files),
				linksChanged: (html, path) =>
					studioHtmlDependencyChanged(
						html,
						path,
						files,
						params.baseFiles,
						page.previewTokensCss,
						page.baseTokensCss,
						binaries,
						params.baseBinaries,
						params.surface.folderRoot,
					),
			},
		});
		this.#tab = plan.tab;
		this.#shownTab = plan.tab;
		this.#tour.sync(files, binaries, params.surface.folderRoot);
		if (plan.tabBar) children.push(plan.tabBar);
		const leavingSkeleton = this.#showingSkeleton;
		this.#showingSkeleton = false;
		return { children, gridTasks: plan.tasks, leavingSkeleton };
	}

	#click(event: MouseEvent): void {
		const target = (event.target as Element).closest<HTMLElement>("[data-act]");
		if (!target || !this.el.contains(target)) return;
		const { act } = target.dataset;
		if (this.#layout?.click(target, this.el)) return;
		if (act === "studio-tab") {
			const next = target.dataset.tab;
			if (next && next !== this.#tab) {
				this.#tab = next;
				this.#options.store.selectReport(undefined);
				this.update();
			}
			return;
		}
		if (act === "studio-retry-preview") {
			const target = this.#pendingRetryTarget;
			if (target && target.changeIds.length > 0) {
				void this.#options.store.ensureReconciliation(
					this.#options.surface.id,
					target.changeIds,
					target.paths,
					true,
				);
			}
			return;
		}
	}
}
