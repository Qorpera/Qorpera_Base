import {
	type CompiledIdentityTokens,
	type PointToChangeTarget,
	parsePointToChangeTarget,
	SURFACE_INSPECTOR_MODE_MESSAGE,
	SURFACE_INSPECTOR_PICK_MESSAGE,
	type SurfacePreviewFrameState,
} from "@qorpera/contracts";
import { h } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";
import { leftOutLine } from "../surface-clashes.ts";
import { SITE_DOOR_PASS, SITE_DOOR_READY, SITE_DOOR_SHOWN, SITE_DOOR_URL } from "./site-view.ts";

export const IDENTITY_TOKENS_CSS_MESSAGE = "qorpera:identity-tokens-css";

const PRECONNECTED_ORIGINS = new Set<string>();
const MAX_PRECONNECTED_ORIGINS = 32;

export function preconnectPreviewOrigin(urlOrOrigin: string | null | undefined): void {
	if (!urlOrOrigin || typeof document === "undefined" || !document.head) return;
	let origin: string;
	try {
		const parsed = new URL(urlOrOrigin);
		if (parsed.protocol !== "https:") return;
		origin = parsed.origin;
	} catch {
		return;
	}
	if (PRECONNECTED_ORIGINS.has(origin)) return;
	if (PRECONNECTED_ORIGINS.size >= MAX_PRECONNECTED_ORIGINS) return;
	PRECONNECTED_ORIGINS.add(origin);
	const link = document.createElement("link");
	link.rel = "preconnect";
	link.href = origin;
	document.head.append(link);
}

export function previewSlotOriginFromSiteUrl(liveUrl: string | null | undefined, slot = 0): string | null {
	if (!liveUrl || slot < 0 || slot > 7) return null;
	try {
		const parsed = new URL(liveUrl);
		if (parsed.protocol !== "https:") return null;
		const dot = parsed.hostname.indexOf(".");
		if (dot <= 0) return null;
		const slug = parsed.hostname.slice(0, dot);
		const domain = parsed.hostname.slice(dot + 1);
		if (domain !== "qorpera.site" && domain !== "qorpera.com") return null;
		if (slug.includes("--")) return null;
		return `https://${slug}--p${slot}.${domain}`;
	} catch {
		return null;
	}
}

export function applyIdentityTokensToFrame(
	iframe: HTMLIFrameElement,
	tokens: CompiledIdentityTokens | null,
	injectStyle = true,
): void {
	const css = tokens?.css ?? "";
	const vars = tokens?.vars ?? {};
	if (injectStyle) {
		try {
			const doc = iframe.contentDocument;
			if (doc?.head && !doc.URL.includes("/site-door/")) {
				let style = doc.head.querySelector<HTMLStyleElement>("style[data-qorpera-identity-tokens]");
				if (css) {
					if (!style) {
						style = doc.createElement("style");
						style.setAttribute("data-qorpera-identity-tokens", "");
						doc.head.append(style);
					}
					if (style.textContent !== css) style.textContent = css;
				} else if (style) {
					style.remove();
				}
			}
		} catch {
			/* WHY: Cross-origin preview frames block contentDocument access and receive tokens via postMessage below. */
		}
	}
	try {
		iframe.contentWindow?.postMessage({ type: IDENTITY_TOKENS_CSS_MESSAGE, css, vars }, "*");
	} catch {
		/* WHY: Detached or initializing frames ignore postMessage until ready. */
	}
}

// WHY: Matches SiteView's sandbox so previews run scripts and forms on their own origin without touching this app's page.
const SANDBOX = "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox";
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;
const DEFAULT_SWITCH_TIMEOUT_MS = 4_000;
const MAX_RELOAD_RECOVERIES = 2;

export const PREVIEW_SWITCH_MESSAGE = "qorpera-preview-switch";
export const PREVIEW_SWITCHED_MESSAGE = "qorpera-preview-switched";

export type SurfaceProjectionMode = "noop" | "css" | "dom" | "reload" | "door";

export interface SurfaceProjectionMetric {
	readonly previewId: string;
	readonly path: string;
	readonly mode: SurfaceProjectionMode;
	readonly elapsedMs: number;
	readonly serverMs?: number;
	readonly transferBytes?: number;
	readonly changedFiles?: number;
	readonly totalFiles?: number;
	readonly preservedState: boolean;
	readonly fallback: boolean;
}

interface DoorSlot {
	readonly key: string;
	previewId: string;
	readonly iframe: HTMLIFrameElement;
	readonly action: string;
	pass: string;
	path: string;
	sent: boolean;
	layered: boolean;
	readonly startedAt: number;
	timeout: ReturnType<typeof setTimeout> | undefined;
}

interface PendingSwitch {
	readonly id: number;
	readonly slot: DoorSlot;
	readonly previewId: string;
	readonly action: string;
	readonly pass: string;
	readonly path: string;
	title: string;
	readonly targetKey: string;
	readonly startedAt: number;
	navigating: boolean;
	serverMs?: number;
	transferBytes?: number;
	changedFiles?: number;
	totalFiles?: number;
	timeout: ReturnType<typeof setTimeout> | undefined;
}

export interface SurfaceDoorOptions {
	readonly onPick?: (target: PointToChangeTarget) => void;
	readonly onShownChange?: () => void;
	readonly onFavicon?: (previewId: string, pixels: Uint8ClampedArray) => void;
	readonly onRetry?: () => void;
	readonly onProjectionMetric?: (metric: SurfaceProjectionMetric) => void;
	readonly handshakeTimeoutMs?: number;
	readonly switchTimeoutMs?: number;
	readonly isPassUsable?: (previewId: string, pass: string) => boolean;
	readonly onPassSent?: (previewId: string, pass: string) => void;
	readonly onNeedFreshPass?: (previewId: string, stalePass?: string) => Promise<boolean> | undefined;
}

export type BuildFailureCode =
	| "PREVIEW_BUILD_FAILED"
	| "PREVIEW_BUILD_NO_HOURS"
	| "PREVIEW_BUILD_NO_MACHINE"
	| "PREVIEW_BUILD_TOO_LARGE";

const BUILD_FAILURE_CODES: ReadonlySet<string> = new Set<BuildFailureCode>([
	"PREVIEW_BUILD_FAILED",
	"PREVIEW_BUILD_NO_HOURS",
	"PREVIEW_BUILD_NO_MACHINE",
	"PREVIEW_BUILD_TOO_LARGE",
]);

export function buildFailureCode(detail: string | null | undefined): BuildFailureCode | null {
	const code = detail?.split("\n", 1)[0]?.trim() ?? "";
	return BUILD_FAILURE_CODES.has(code) ? (code as BuildFailureCode) : null;
}

function previewFailureText(detail: string | null | undefined): string {
	switch (buildFailureCode(detail)) {
		case "PREVIEW_BUILD_NO_HOURS":
			return t("The company is out of computer hours, so the preview could not be built.");
		case "PREVIEW_BUILD_NO_MACHINE":
			return t("No machine was free to build the preview. Try again in a moment.");
		case "PREVIEW_BUILD_TOO_LARGE":
			return t("The built preview does not fit within the limits of a site.");
		default:
			return t("The preview could not be built.");
	}
}

export function publishFailureText(detail: string | null | undefined): string | null {
	switch (buildFailureCode(detail)) {
		case "PREVIEW_BUILD_FAILED":
			return t("The site could not be built, so nothing was published.");
		case "PREVIEW_BUILD_NO_HOURS":
			return t("The company is out of computer hours, so nothing was published.");
		case "PREVIEW_BUILD_NO_MACHINE":
			return t("No machine was free to build the site. Try publishing again in a moment.");
		case "PREVIEW_BUILD_TOO_LARGE":
			return t("The built site does not fit within the limits of a site, so nothing was published.");
		default:
			break;
	}
	const trimmed = detail?.trim() ?? "";
	if (!trimmed) return null;
	if (/^APP_HOST_DEPLOY_FAILED_\d+/.test(trimmed)) {
		return t("The app server could not start cleanly, so nothing was published.");
	}
	if (/^The operation was aborted due to timeout$/i.test(trimmed)) {
		return t("Publishing timed out before finishing, so nothing was published. Try again.");
	}
	return null;
}

export function publishFailureDetail(detail: string | null | undefined): string | null {
	if (!detail) return null;
	if (buildFailureCode(detail)) {
		const newline = detail.indexOf("\n");
		if (newline < 0) return null;
		const rest = detail
			.slice(newline + 1)
			.trim()
			.replace(/\n{3,}/g, "\n\n");
		return rest || null;
	}
	const trimmed = detail.trim().replace(/\n{3,}/g, "\n\n");
	if (trimmed && publishFailureText(detail)) {
		return trimmed;
	}
	return null;
}

export function previewStatusText(frame: SurfacePreviewFrameState): string {
	switch (frame.status) {
		case "composing":
			return t("Composing preview…");
		case "reconciling":
		case "conflicted":
			return t("Updating preview…");
		case "building":
			return t("Building preview…");
		case "failed":
			return previewFailureText(frame.errorDetail);
		default:
			return "";
	}
}

function startedWithoutLine({
	startedWithout: keys,
	startedWithoutDatabase: name,
}: Pick<SurfacePreviewFrameState, "startedWithout" | "startedWithoutDatabase">): string {
	return [
		keys?.length ? t("Started without {keys}: not released for agents.", { keys: keys.join(", ") }) : "",
		name ? t("Started without the database {name}: nobody has allowed it for agents yet.", { name }) : "",
	]
		.filter(Boolean)
		.join(" ");
}

export class SurfaceDoorStage {
	readonly el = h("div", { class: "surface-door-stage" });
	readonly #lifetime = new AbortController();
	readonly #waitingState = h("span", { class: "surface-state is-running" });
	readonly #waitingFigure = h("div", { class: "surface-door-figure", hidden: true });
	#figureKey = "";
	readonly #waitingText = h("p");
	readonly #retryBtn = h(
		"button",
		{
			type: "button",
			class: "btn btn-small surface-door-retry",
			"data-act": "retry-preview",
			hidden: true,
		},
		t("Retry preview"),
	);
	readonly #waiting = h(
		"div",
		{ class: "surface-frame is-waiting", hidden: true },
		this.#waitingFigure,
		this.#waitingState,
		this.#waitingText,
		this.#retryBtn,
	);
	readonly #pillText = h("span");
	readonly #pillDot = h("span", { class: "surface-state is-running" });
	readonly #pill = h(
		"div",
		{ class: "surface-preview-pill", hidden: true, role: "status" },
		this.#pillDot,
		this.#pillText,
	);
	readonly #options: SurfaceDoorOptions;
	#active: DoorSlot | undefined;
	#staging: DoorSlot | undefined;
	#switching: PendingSwitch | undefined;
	#switchSeq = 0;
	#fallbackNextDoor = false;
	#lastMetric: SurfaceProjectionMetric | undefined;
	#lastSync: { readonly frame: SurfacePreviewFrameState; readonly title: string } | undefined;
	#requestSeq = 0;
	#retriedPreviewId: string | undefined;
	#failedPreviewKey: string | undefined;
	#requestedPassKey: string | undefined;
	readonly #reloadRecoveries = new Map<string, number>();
	#inspectorActive = false;
	#identityTokens: CompiledIdentityTokens | null = null;
	#identityTokensCss = "";
	#mark: { readonly words: string; readonly kind: "running" | "failed" | "note" } | null = null;

	constructor(signal: AbortSignal, options: SurfaceDoorOptions = {}) {
		this.#options = options;
		signal.addEventListener("abort", () => this.dispose(), { once: true });
		this.#retryBtn.addEventListener(
			"click",
			() => {
				this.resetRetryState();
				this.#options.onRetry?.();
			},
			{ signal: this.#lifetime.signal },
		);
		this.el.append(this.#waiting, this.#pill);
		window.addEventListener("message", (event) => this.#onMessage(event), { signal: this.#lifetime.signal });
	}

	get hasShown(): boolean {
		return Boolean(this.#active);
	}

	get lastMetric(): SurfaceProjectionMetric | undefined {
		return this.#lastMetric;
	}

	sync(frame: SurfacePreviewFrameState, title: string): void {
		if (this.#lifetime.signal.aborted) return;
		this.#lastSync = { frame, title };
		const kept = frame.status === "failed" ? frame.kept : null;
		if (!kept) {
			const without = startedWithoutLine(frame);
			this.#mark = without ? { words: without, kind: "note" } : null;
			this.#show(frame, title);
			return;
		}
		this.#mark = frame.fixing
			? { words: t("Being fixed"), kind: "running" }
			: {
					words: [leftOutLine(kept.leftOut) ?? previewFailureText(frame.errorDetail), startedWithoutLine(kept)]
						.filter(Boolean)
						.join(" "),
					kind: "failed",
				};
		this.#show(
			{
				...frame,
				status: "ready",
				previewId: kept.previewId,
				doorActionUrl: kept.doorActionUrl,
				memberPass: kept.memberPass,
				errorDetail: null,
				kept: null,
				fixing: false,
			},
			title,
		);
	}

	#show(frame: SurfacePreviewFrameState, title: string): void {
		if (frame.doorActionUrl) preconnectPreviewOrigin(frame.doorActionUrl);
		const previewId = frame.previewId ?? "";
		if (frame.status === "ready" && (previewId || (frame.doorActionUrl && frame.memberPass))) {
			const path = frame.activeRoute.startsWith("/") ? frame.activeRoute : "/";
			const targetKey = `${previewId}\0${path}`;
			const switching = this.#switching;
			if (
				switching &&
				switching.previewId === previewId &&
				switching.path === path &&
				(!frame.doorActionUrl || switching.action === frame.doorActionUrl)
			) {
				switching.title = title;
				this.#restPill();
				return;
			}
			if (
				this.#active &&
				this.#active.previewId === previewId &&
				this.#active.path === path &&
				(!frame.doorActionUrl || this.#active.action === frame.doorActionUrl)
			) {
				this.#active.iframe.title = title;
				this.#dropSwitching();
				this.#dropStaging();
				this.#retriedPreviewId = undefined;
				this.#failedPreviewKey = undefined;
				this.#requestedPassKey = undefined;
				this.#waiting.hidden = true;
				this.#restPill();
				return;
			}
			const staging = this.#staging;
			if (
				staging &&
				staging.previewId === previewId &&
				staging.path === path &&
				(!frame.doorActionUrl || staging.action === frame.doorActionUrl)
			) {
				const stagingPassUsable =
					staging.sent ||
					!previewId ||
					!this.#options.isPassUsable ||
					this.#options.isPassUsable(previewId, staging.pass);
				const freshPassForUnsent =
					!staging.sent &&
					Boolean(frame.doorActionUrl) &&
					frame.memberPass !== null &&
					frame.memberPass !== "" &&
					frame.memberPass !== staging.pass &&
					(!previewId || !this.#options.isPassUsable || this.#options.isPassUsable(previewId, frame.memberPass));
				if (stagingPassUsable && !freshPassForUnsent) {
					staging.iframe.title = title;
					this.#restPill();
					if (!this.#active) this.#showWaiting("running", t("Opening preview…"));
					return;
				}
			}
			if (!frame.doorActionUrl || !frame.memberPass) {
				this.#dropSwitching();
				this.#dropStaging();
				if (this.#failedPreviewKey === targetKey) {
					this.#restPill();
					if (!this.#active) this.#showWaiting("failed", t("The preview could not be opened."));
					return;
				}
				const alreadyRequested =
					this.#requestedPassKey === targetKey ||
					Boolean(previewId && this.#requestedPassKey?.startsWith(`${previewId}\0`));
				if (previewId && this.#options.onNeedFreshPass && !alreadyRequested) {
					this.#requestFreshPass(previewId, targetKey, targetKey);
				}
				this.#restPill();
				if (!this.#active) {
					this.#showWaiting(
						"running",
						this.#retriedPreviewId && this.#retriedPreviewId === previewId
							? t("Reconnecting preview…")
							: t("Opening preview…"),
					);
				}
				return;
			}
			if (previewId && this.#options.isPassUsable && !this.#options.isPassUsable(previewId, frame.memberPass)) {
				this.#dropSwitching();
				this.#dropStaging();
				if (this.#failedPreviewKey === targetKey) {
					this.#restPill();
					if (!this.#active) this.#showWaiting("failed", t("The preview could not be opened."));
					return;
				}
				const staleKey = `${previewId}\0${frame.memberPass}`;
				if (this.#options.onNeedFreshPass && this.#requestedPassKey !== staleKey) {
					this.#requestFreshPass(previewId, staleKey, targetKey, frame.memberPass);
				}
				this.#restPill();
				if (!this.#active) this.#showWaiting("running", t("Opening preview…"));
				return;
			}
			this.#failedPreviewKey = undefined;
			this.#requestedPassKey = undefined;
			if (this.#retriedPreviewId && this.#retriedPreviewId !== previewId) this.#retriedPreviewId = undefined;
			const active = this.#active;
			if (
				active?.layered &&
				active.action === frame.doorActionUrl &&
				active.iframe.isConnected &&
				active.iframe.contentWindow !== null
			) {
				this.#startSwitch(active, previewId, frame.doorActionUrl, frame.memberPass, path, title, targetKey);
				return;
			}
			this.#dropSwitching();
			this.#mountStaging(previewId, frame.doorActionUrl, frame.memberPass, path, title, targetKey);
			return;
		}
		this.#retriedPreviewId = undefined;
		this.#failedPreviewKey = undefined;
		this.#requestedPassKey = undefined;
		this.#dropSwitching();
		this.#dropStaging();
		if (
			frame.status === "composing" ||
			frame.status === "reconciling" ||
			frame.status === "building" ||
			frame.status === "conflicted"
		) {
			const words = previewStatusText(frame);
			if (this.#active) {
				this.#waiting.hidden = true;
				this.#showPill(words, "running");
			} else {
				this.#restPill();
				this.#showWaiting("running", words);
			}
			return;
		}
		this.#restPill();
		this.#dropActive();
		this.#showWaiting(
			frame.status === "failed" ? "failed" : "running",
			previewStatusText(frame) || t("Preview appears here when a change is ready."),
		);
	}

	#mountStaging(
		previewId: string,
		doorActionUrl: string,
		memberPass: string,
		path: string,
		title: string,
		targetKey: string,
	): void {
		this.#dropStaging();
		const key = `${previewId}\0${doorActionUrl}\0${memberPass}\0${path}`;
		const iframe = h("iframe", {
			class: "surface-frame is-staging",
			sandbox: SANDBOX,
			referrerpolicy: "no-referrer",
			title,
		});
		const slot: DoorSlot = {
			key,
			previewId,
			iframe,
			action: doorActionUrl,
			pass: memberPass,
			path,
			sent: false,
			layered: false,
			startedAt: performance.now(),
			timeout: undefined,
		};
		const timeoutMs = this.#options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
		if (timeoutMs > 0) {
			slot.timeout = setTimeout(() => {
				slot.timeout = undefined;
				if (this.#lifetime.signal.aborted || this.#staging !== slot) return;
				if (!slot.iframe.isConnected) {
					this.#dropStaging();
					return;
				}
				this.#dropStaging();
				if (previewId && this.#options.onNeedFreshPass && this.#retriedPreviewId !== previewId) {
					this.#retriedPreviewId = previewId;
					this.#restPill();
					if (!this.#active) this.#showWaiting("running", t("Reconnecting preview…"));
					this.#requestFreshPass(previewId, `${previewId}\0${slot.pass}`, targetKey, slot.pass);
					return;
				}
				this.#failedPreviewKey = targetKey;
				this.#restPill();
				this.#dropActive();
				this.#showWaiting("failed", t("The preview could not be opened."));
			}, timeoutMs);
		}
		this.#staging = slot;
		this.el.append(iframe);
		iframe.src = SITE_DOOR_URL;
		this.#restPill();
		if (this.#active) {
			this.#waiting.hidden = true;
		} else {
			this.#showWaiting("running", t("Opening preview…"));
		}
	}

	#startSwitch(
		active: DoorSlot,
		previewId: string,
		action: string,
		pass: string,
		path: string,
		title: string,
		targetKey: string,
	): void {
		this.#dropSwitching();
		this.#dropStaging();
		const targetWindow = active.iframe.contentWindow;
		if (!targetWindow) {
			active.layered = false;
			this.#mountStaging(previewId, action, pass, path, title, targetKey);
			return;
		}
		const id = ++this.#switchSeq;
		const pending: PendingSwitch = {
			id,
			slot: active,
			previewId,
			action,
			pass,
			path,
			title,
			targetKey,
			startedAt: performance.now(),
			navigating: false,
			timeout: undefined,
		};
		const timeoutMs = this.#options.switchTimeoutMs ?? DEFAULT_SWITCH_TIMEOUT_MS;
		if (timeoutMs > 0) {
			pending.timeout = setTimeout(() => {
				pending.timeout = undefined;
				this.#failSwitch(pending);
			}, timeoutMs);
		}
		this.#switching = pending;
		if (previewId) this.#options.onPassSent?.(previewId, pass);
		targetWindow.postMessage({ type: PREVIEW_SWITCH_MESSAGE, id, pass, path }, location.origin);
		this.#waiting.hidden = true;
		this.#restPill();
	}

	#failSwitch(pending: PendingSwitch): void {
		if (this.#lifetime.signal.aborted || this.#switching !== pending) return;
		this.#dropSwitching();
		pending.slot.layered = false;
		this.#fallbackNextDoor = true;
		if (pending.previewId && this.#options.onNeedFreshPass && this.#retriedPreviewId !== pending.previewId) {
			this.#retriedPreviewId = pending.previewId;
			this.#restPill();
			this.#requestFreshPass(
				pending.previewId,
				`${pending.previewId}\0${pending.pass}`,
				pending.targetKey,
				pending.pass,
			);
			return;
		}
		if (
			!pending.previewId ||
			!this.#options.isPassUsable ||
			this.#options.isPassUsable(pending.previewId, pending.pass)
		) {
			this.#mountStaging(
				pending.previewId,
				pending.action,
				pending.pass,
				pending.path,
				pending.title,
				pending.targetKey,
			);
			return;
		}
		this.#failedPreviewKey = pending.targetKey;
		this.#restPill();
		this.#dropActive();
		this.#showWaiting("failed", t("The preview could not be opened."));
	}

	#recordMetric(metric: SurfaceProjectionMetric): void {
		this.#lastMetric = metric;
		this.el.dataset.projectionMode = metric.mode;
		this.el.dataset.projectionMs = String(metric.elapsedMs);
		if (metric.transferBytes !== undefined) {
			this.el.dataset.projectionBytes = String(metric.transferBytes);
		} else {
			delete this.el.dataset.projectionBytes;
		}
		this.#options.onProjectionMetric?.(metric);
	}

	setFigure(key: string, make: (() => HTMLElement) | null): void {
		if (key === this.#figureKey) return;
		this.#figureKey = key;
		const figure = make?.();
		if (figure) this.#waitingFigure.replaceChildren(h("span", { class: "surface-door-figure-shadow" }), figure);
		else this.#waitingFigure.replaceChildren();
		this.#syncWaitingFigure();
	}

	setInspectorMode(active: boolean): void {
		this.#inspectorActive = active;
		this.#postInspectorMode(active);
	}

	setIdentityTokens(tokens: CompiledIdentityTokens | null): void {
		const nextCss = tokens?.css ?? "";
		if (nextCss === this.#identityTokensCss && Boolean(tokens) === Boolean(this.#identityTokens)) return;
		this.#identityTokens = tokens;
		this.#identityTokensCss = nextCss;
		this.#postIdentityTokens();
	}

	resetRetryState(): void {
		this.#requestSeq += 1;
		this.#retriedPreviewId = undefined;
		this.#failedPreviewKey = undefined;
		this.#requestedPassKey = undefined;
		this.#reloadRecoveries.clear();
	}

	clear(): void {
		this.#lastSync = undefined;
		this.#mark = null;
		this.#fallbackNextDoor = false;
		if (this.#inspectorActive) {
			this.#postInspectorMode(false);
			this.#inspectorActive = false;
		}
		this.resetRetryState();
		this.#dropSwitching();
		this.#dropStaging();
		this.#dropActive();
		this.#retryBtn.hidden = true;
		this.#waiting.hidden = true;
		this.#restPill();
	}

	dispose(): void {
		this.clear();
		this.#lifetime.abort();
		this.el.remove();
	}

	#requestFreshPass(previewId: string, requestKey: string, failKey: string, stalePass?: string): void {
		const reqSeq = ++this.#requestSeq;
		this.#requestedPassKey = requestKey;
		const onFailure = () => {
			if (
				this.#lifetime.signal.aborted ||
				this.#requestSeq !== reqSeq ||
				this.#requestedPassKey !== requestKey ||
				this.#staging ||
				this.#switching
			)
				return;
			this.#requestedPassKey = undefined;
			this.#retriedPreviewId = undefined;
			this.#failedPreviewKey = failKey;
			this.#restPill();
			this.#dropActive();
			this.#showWaiting("failed", t("The preview could not be opened."));
		};
		let result: Promise<boolean> | undefined;
		try {
			result = this.#options.onNeedFreshPass?.(previewId, stalePass);
		} catch {
			onFailure();
			return;
		}
		if (result && typeof result.then === "function") {
			void result.then((minted) => {
				if (minted === false) onFailure();
			}, onFailure);
		}
	}

	#showPill(words: string, kind: "running" | "failed" | "note"): void {
		this.#pillDot.className = `surface-state is-${kind}`;
		this.#pill.classList.toggle("is-note", kind === "note");
		this.#pill.title = words;
		this.#pillText.textContent = words;
		this.#pill.hidden = false;
	}

	#restPill(): void {
		if (this.#mark && this.#active) this.#showPill(this.#mark.words, this.#mark.kind);
		else this.#pill.hidden = true;
	}

	#showWaiting(kind: "running" | "conflicted" | "failed", words: string): void {
		this.#waitingState.className = `surface-state is-${kind}`;
		this.#waitingText.textContent = words;
		this.#retryBtn.hidden = kind !== "failed" || !this.#options.onRetry;
		this.#waiting.hidden = false;
		this.#syncWaitingFigure();
	}

	#syncWaitingFigure(): void {
		const show = this.#waitingState.classList.contains("is-running") && this.#waitingFigure.childElementCount > 0;
		this.#waitingFigure.hidden = !show;
		this.#waiting.classList.toggle("has-figure", show);
		this.#waitingState.hidden = show;
	}

	#dropSwitching(): void {
		if (!this.#switching) return;
		if (this.#switching.timeout) {
			clearTimeout(this.#switching.timeout);
			this.#switching.timeout = undefined;
		}
		this.#switching = undefined;
	}

	#dropStaging(): void {
		if (!this.#staging) return;
		if (this.#staging.timeout) {
			clearTimeout(this.#staging.timeout);
			this.#staging.timeout = undefined;
		}
		this.#staging.iframe.remove();
		this.#staging = undefined;
	}

	#dropActive(): void {
		this.#dropSwitching();
		if (!this.#active) return;
		this.#active.iframe.remove();
		this.#active = undefined;
		this.#pill.hidden = true;
		this.#options.onShownChange?.();
	}

	#postInspectorMode(active: boolean): void {
		const target = this.#active?.iframe.contentWindow;
		if (!target) return;
		target.postMessage({ type: SURFACE_INSPECTOR_MODE_MESSAGE, active }, location.origin);
	}

	#postIdentityTokens(): void {
		if (!this.#active) return;
		applyIdentityTokensToFrame(this.#active.iframe, this.#identityTokens, false);
	}

	#recoverReloadedSlot(slot: DoorSlot): void {
		const lastSync = this.#lastSync;
		const recoveryKey = `${slot.previewId}\0${slot.path}`;
		const attempts = (this.#reloadRecoveries.get(recoveryKey) ?? 0) + 1;
		this.#reloadRecoveries.set(recoveryKey, attempts);
		this.#dropSwitching();
		if (this.#staging === slot) this.#dropStaging();
		if (this.#active === slot) this.#dropActive();
		if (slot.previewId) this.#options.onPassSent?.(slot.previewId, slot.pass);
		if (attempts > MAX_RELOAD_RECOVERIES) {
			this.#requestSeq += 1;
			this.#retriedPreviewId = undefined;
			this.#requestedPassKey = undefined;
			this.#failedPreviewKey = recoveryKey;
			this.#restPill();
			this.#dropActive();
			this.#showWaiting("failed", t("The preview could not be opened."));
			return;
		}
		this.#requestSeq += 1;
		this.#retriedPreviewId = undefined;
		this.#failedPreviewKey = undefined;
		this.#requestedPassKey = undefined;
		if (lastSync) {
			this.sync(lastSync.frame, lastSync.title);
		} else {
			this.#showWaiting("running", t("Opening preview…"));
		}
	}

	#onMessage(event: MessageEvent): void {
		if (event.origin !== location.origin || event.source === null) return;
		const data = event.data as Record<string, unknown> | null;
		if (!data || typeof data !== "object") return;
		const staging = this.#staging;
		const stagingWindow = staging?.iframe.contentWindow ?? null;
		if (staging && stagingWindow !== null && event.source === stagingWindow) {
			if (data.type === SITE_DOOR_READY) {
				if (!staging.sent) {
					if (
						staging.previewId &&
						this.#options.isPassUsable &&
						!this.#options.isPassUsable(staging.previewId, staging.pass)
					) {
						this.#recoverReloadedSlot(staging);
						return;
					}
					staging.sent = true;
					if (staging.previewId) this.#options.onPassSent?.(staging.previewId, staging.pass);
					stagingWindow.postMessage(
						{
							type: SITE_DOOR_PASS,
							action: staging.action,
							pass: staging.pass,
							title: staging.iframe.title,
							path: staging.path,
						},
						location.origin,
					);
					return;
				}
				this.#recoverReloadedSlot(staging);
				return;
			}
			if (data.type === SITE_DOOR_SHOWN && staging.sent) {
				if (staging.timeout) {
					clearTimeout(staging.timeout);
					staging.timeout = undefined;
				}
				staging.layered = data.layered === true;
				const previous = this.#active;
				this.#active = staging;
				this.#staging = undefined;
				this.#retriedPreviewId = undefined;
				this.#failedPreviewKey = undefined;
				this.#requestedPassKey = undefined;
				staging.iframe.classList.remove("is-staging");
				staging.iframe.classList.add("is-shown");
				previous?.iframe.remove();
				this.#waiting.hidden = true;
				this.#restPill();
				const fallback = this.#fallbackNextDoor;
				this.#fallbackNextDoor = false;
				this.#recordMetric({
					previewId: staging.previewId,
					path: staging.path,
					mode: "door",
					elapsedMs: Math.max(0, Math.round(performance.now() - staging.startedAt)),
					preservedState: false,
					fallback,
				});
				this.#options.onShownChange?.();
				if (this.#inspectorActive) this.#postInspectorMode(true);
				if (this.#identityTokens) this.#postIdentityTokens();
				return;
			}
		}
		const active = this.#active;
		const activeWindow = active?.iframe.contentWindow ?? null;
		if (!active || activeWindow === null || event.source !== activeWindow) return;
		if (data.type === "qorpera-preview-favicon") {
			const { pixels } = data;
			if (
				active.previewId &&
				!this.#switching &&
				!this.#staging &&
				pixels instanceof Uint8ClampedArray &&
				pixels.length === 6400 &&
				pixels.buffer.byteLength === 6400
			)
				this.#options.onFavicon?.(active.previewId, pixels);
			return;
		}
		if (data.type === SITE_DOOR_READY) {
			this.#recoverReloadedSlot(active);
			return;
		}
		if (data.type === SITE_DOOR_SHOWN) {
			if (data.layered === true) active.layered = true;
			const switching = this.#switching;
			if (switching && switching.slot === active && switching.navigating) {
				this.#dropSwitching();
				this.#retriedPreviewId = undefined;
				this.#failedPreviewKey = undefined;
				this.#requestedPassKey = undefined;
				this.#waiting.hidden = true;
				this.#restPill();
				this.#recordMetric({
					previewId: switching.previewId,
					path: switching.path,
					mode: "reload",
					elapsedMs: Math.max(0, Math.round(performance.now() - switching.startedAt)),
					...(switching.serverMs !== undefined ? { serverMs: switching.serverMs } : {}),
					...(switching.transferBytes !== undefined ? { transferBytes: switching.transferBytes } : {}),
					...(switching.changedFiles !== undefined ? { changedFiles: switching.changedFiles } : {}),
					...(switching.totalFiles !== undefined ? { totalFiles: switching.totalFiles } : {}),
					preservedState: false,
					fallback: false,
				});
				this.#options.onShownChange?.();
			}
			if (this.#inspectorActive) this.#postInspectorMode(true);
			if (this.#identityTokens) this.#postIdentityTokens();
			return;
		}
		if (data.type === PREVIEW_SWITCHED_MESSAGE) {
			const switching = this.#switching;
			if (!switching || switching.slot !== active || data.id !== switching.id) return;
			if (data.ok !== true) {
				this.#failSwitch(switching);
				return;
			}
			const rawMode = data.mode;
			const mode: SurfaceProjectionMode =
				rawMode === "noop" || rawMode === "css" || rawMode === "dom" || rawMode === "reload" ? rawMode : "reload";
			const serverMs =
				typeof data.serverMs === "number" && Number.isFinite(data.serverMs) ? data.serverMs : undefined;
			const transferBytes =
				typeof data.transferBytes === "number" && Number.isFinite(data.transferBytes)
					? data.transferBytes
					: undefined;
			const changedFiles =
				typeof data.changedFiles === "number" && Number.isFinite(data.changedFiles) ? data.changedFiles : undefined;
			const totalFiles =
				typeof data.totalFiles === "number" && Number.isFinite(data.totalFiles) ? data.totalFiles : undefined;
			if (data.pendingNavigation === true || mode === "reload") {
				switching.navigating = true;
				switching.serverMs = serverMs;
				switching.transferBytes = transferBytes;
				switching.changedFiles = changedFiles;
				switching.totalFiles = totalFiles;
				active.previewId = switching.previewId;
				active.path = switching.path;
				active.pass = switching.pass;
				active.iframe.title = switching.title;
				if (switching.timeout) {
					clearTimeout(switching.timeout);
					switching.timeout = undefined;
				}
				const navTimeout = this.#options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
				if (navTimeout > 0) {
					switching.timeout = setTimeout(() => {
						switching.timeout = undefined;
						this.#failSwitch(switching);
					}, navTimeout);
				}
				return;
			}
			this.#dropSwitching();
			active.previewId = switching.previewId;
			active.path = switching.path;
			active.pass = switching.pass;
			active.iframe.title = switching.title;
			this.#retriedPreviewId = undefined;
			this.#failedPreviewKey = undefined;
			this.#requestedPassKey = undefined;
			this.#waiting.hidden = true;
			this.#restPill();
			const elapsedMs =
				typeof data.elapsedMs === "number" && Number.isFinite(data.elapsedMs)
					? Math.max(0, Math.round(data.elapsedMs))
					: Math.max(0, Math.round(performance.now() - switching.startedAt));
			this.#recordMetric({
				previewId: switching.previewId,
				path: switching.path,
				mode,
				elapsedMs,
				...(serverMs !== undefined ? { serverMs } : {}),
				...(transferBytes !== undefined ? { transferBytes } : {}),
				...(changedFiles !== undefined ? { changedFiles } : {}),
				...(totalFiles !== undefined ? { totalFiles } : {}),
				preservedState: data.preservedState !== false,
				fallback: false,
			});
			if (this.#inspectorActive) this.#postInspectorMode(true);
			if (this.#identityTokens) this.#postIdentityTokens();
			this.#options.onShownChange?.();
			return;
		}
		if (data.type === SURFACE_INSPECTOR_PICK_MESSAGE && this.#options.onPick) {
			try {
				this.#options.onPick(parsePointToChangeTarget(data.target));
			} catch {
				/* WHY: Ignore malformed pick payloads from preview frames. */
			}
		}
	}
}
