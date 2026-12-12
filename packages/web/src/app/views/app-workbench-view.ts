import type {
	SurfaceImageRef,
	SurfacePreviewCompositionState,
	SurfaceSession,
	SurfaceSessionArtifact,
	SurfaceSessionArtifactKind,
	SurfaceSessionChecksSummary,
	SurfaceSessionMessage,
	SurfaceSessionProgressStep,
	SurfaceSummary,
	SurfaceWorkspace,
} from "@qorpera/contracts";
import { AppFrame } from "../../ui/app-frame.ts";
import { SurfaceDialog } from "../../ui/dialog.ts";
import { confirmDiscardDialog, fmtTime, growToText, h, icon, personAvatar, replace } from "../../ui/dom.ts";
import { gitHubAutosyncPieceLine } from "../../ui/github-autosync-card.ts";
import { framePage, htmlScriptSignature } from "../../ui/page-frame.ts";
import { t } from "../../ui/preferences.ts";
import { uiScale } from "../../ui/scale.ts";
import { surfaceMessageLength } from "../surface-message-length.ts";
import {
	formatTrackTitle,
	groupSessionChanges,
	isOpenChange,
	isRunningSession,
	optionGroupId,
	type SurfaceNote,
	type SurfaceTeammate,
} from "../surfaces-store.ts";
import { SurfaceAddress, surfaceAddressBindings } from "./surface-address-sheet.ts";
import { SurfaceComposerImages } from "./surface-composer-images.ts";
import { buildFailureCode, publishFailureDetail, publishFailureText, SurfaceDoorStage } from "./surface-door.ts";
import { SurfaceHandoff } from "./surface-handoff.ts";
import { openPublishSheet } from "./surface-publish-sheet.ts";
import { APPROVE_ARM_MS, approveLabel } from "./surface-session-drawer.ts";
import {
	cachedSurfaceMarkdown,
	KeyedNodeReconciler,
	type KeyedNodeSpec,
	PendingImageStore,
} from "./surface-thread-shared.ts";
import type { SurfaceMount, SurfaceViewHost } from "./surface-view.ts";

export type WorkbenchPanelTab = "browser" | "files" | "design";
type BrowserScope = "session" | "live";

const PANEL_WIDTH_KEY = "qorpera.web.workbench-panel-width.v1";
const THREAD_MIN_WIDTH = 360;
const PANEL_DEFAULT_WIDTH = 560;
const PANEL_MIN_WIDTH = 320;
const PANEL_MAX_WIDTH = 1100;

function refuseMockupCall(): Promise<{ ok: false; error: string }> {
	return Promise.resolve({ ok: false, error: "Not available in mockup preview" });
}

function expectedTrackPreviewChangeIds(session: SurfaceSession): string[] {
	const candidates = session.changes
		.filter((change) => change.status === "staged" || change.status === "conflicted")
		.sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id));
	const seenGroups = new Set<string>();
	const picked: string[] = [];
	for (const change of candidates) {
		const groupKey = change.optionGroupKey ?? change.id;
		if (seenGroups.has(groupKey)) continue;
		seenGroups.add(groupKey);
		picked.push(change.id);
	}
	return picked.sort();
}

function sameIdSet(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	const setA = new Set(a);
	if (setA.size !== a.length) return false;
	for (const id of b) {
		if (!setA.has(id)) return false;
	}
	return true;
}

function isDesignArtifact(artifact: SurfaceSessionArtifact): boolean {
	return artifact.kind === "mockup";
}

function isFileArtifact(artifact: SurfaceSessionArtifact): boolean {
	return artifact.kind !== "mockup";
}

function artifactKindLabel(kind: SurfaceSessionArtifactKind): string {
	switch (kind) {
		case "mockup":
			return t("Mockup");
		case "plan":
			return t("Plan");
		case "report":
			return t("Report");
		case "diff_summary":
			return t("Summary");
		case "checklist":
			return t("Checklist");
	}
}

function isWorkingSession(session: Pick<SurfaceSession, "state">): boolean {
	return isRunningSession(session) && session.state !== "needs_input";
}

function isClosedSession(session: Pick<SurfaceSession, "state">): boolean {
	return session.state === "completed" || session.state === "discarded";
}

function trackStateMeta(session: SurfaceSession): { readonly label: string; readonly tone: string } {
	if (isWorkingSession(session)) return { label: t("Working"), tone: "running" };
	if (session.state === "needs_input" && !session.question && session.approvalBlock === "verification")
		return { label: t("Verifying"), tone: "running" };
	if (session.state === "needs_input") return { label: t("Needs you"), tone: "attention" };
	if (session.state === "failed") return { label: t("Failed"), tone: "danger" };
	if (session.state === "completed") return { label: t("Approved"), tone: "done" };
	if (session.state === "discarded") return { label: t("Discarded"), tone: "muted" };
	if (session.changes.some((change) => change.status === "merging")) return { label: t("Merging"), tone: "running" };
	if (session.changes.some((change) => change.status === "conflicted"))
		return { label: t("Needs you"), tone: "attention" };
	if (session.changes.some(isOpenChange)) return { label: t("Ready"), tone: "ready" };
	return { label: "", tone: "idle" };
}

type SessionSection = "needs" | "working" | "ready" | "quiet";

const SESSION_SECTIONS: readonly SessionSection[] = ["needs", "working", "ready", "quiet"];

function sessionSection(session: SurfaceSession): SessionSection {
	const tone = trackStateMeta(session).tone;
	if (tone === "attention" || tone === "danger") return "needs";
	if (tone === "running") return "working";
	if (tone === "ready") return "ready";
	return "quiet";
}

function sessionSectionLabel(section: SessionSection): string {
	switch (section) {
		case "needs":
			return t("Needs you");
		case "working":
			return t("Working");
		case "ready":
			return t("Ready to approve");
		case "quiet":
			return t("Nothing to approve yet");
	}
}

function checksMeta(checks: SurfaceSessionChecksSummary): { readonly label: string; readonly tone: string } {
	switch (checks.status) {
		case "passed":
			return { label: t("Checks passed"), tone: "ok" };
		case "failed":
			return { label: t("Checks failed"), tone: "danger" };
		case "running":
			return { label: t("Running checks"), tone: "running" };
		case "skipped":
			return { label: t("Checks skipped"), tone: "muted" };
		default:
			return { label: t("Checks pending"), tone: "muted" };
	}
}

function safeExternalUrl(url: string | null | undefined): string | null {
	if (!url) return null;
	try {
		const parsed = new URL(url);
		return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
	} catch {
		return null;
	}
}

function formatDurationMs(durationMs: number | null | undefined): string {
	if (durationMs === null || durationMs === undefined || !Number.isFinite(durationMs)) return "";
	if (durationMs < 1000) return `${Math.round(durationMs)} ms`;
	return `${(durationMs / 1000).toFixed(1)} s`;
}

function canApproveSession(session: SurfaceSession): boolean {
	if (isRunningSession(session) || isClosedSession(session) || session.approvalBlock) return false;
	const open = session.changes.filter(isOpenChange);
	if (open.length === 0) return false;
	const optionGroups = new Map<string, number>();
	for (const change of open) {
		if (!change.optionGroupKey) continue;
		optionGroups.set(change.optionGroupKey, (optionGroups.get(change.optionGroupKey) ?? 0) + 1);
	}
	for (const count of optionGroups.values()) {
		if (count > 1) return false;
	}
	return true;
}

export interface AppWorkbenchOptions {
	readonly onFullPreview?: () => void;
}

export class AppWorkbenchView {
	readonly el = h("div", { class: "workbench" });
	readonly #host: SurfaceViewHost;
	readonly #options: AppWorkbenchOptions;
	readonly #lifetime = new AbortController();
	readonly #bar = h("header", { class: "workbench-bar" });
	readonly #barLeft = h("div", { class: "workbench-bar-left" });
	readonly #syncLine = h("div", { class: "workbench-sync-line", hidden: true });
	#stopSyncLine: (() => void) | undefined;
	readonly #barRight = h("div", { class: "workbench-bar-right" });
	readonly #banner = h("div", { class: "workbench-banners", hidden: true });
	readonly #body = h("div", { class: "workbench-body" });
	readonly #page = h("div", { class: "workbench-page" });
	readonly #pageColumn = h("div", { class: "workbench-page-column" });
	readonly #sessionList = h("div", { class: "workbench-session-list" });
	readonly #pageComposerSlot = h("div", { class: "workbench-page-composer" });
	readonly #sheet = h("section", { class: "workbench-sheet", hidden: true });
	readonly #sheetHead = h("header", { class: "workbench-sheet-head" });
	readonly #sheetBody = h("div", { class: "workbench-sheet-body" });
	readonly #thread = h("main", { class: "workbench-thread" });
	readonly #handoff = new SurfaceHandoff();
	readonly #threadScroll = h("div", { class: "workbench-thread-scroll" });
	readonly #progressSlot = h("div", { class: "workbench-progress-slot", hidden: true });
	readonly #messagesSlot = h("div", { class: "workbench-messages" });
	readonly #composerInput = h("textarea", {
		class: "workbench-composer-input",
		rows: 1,
		placeholder: t("Describe a change…"),
		"aria-label": t("Message"),
	}) as HTMLTextAreaElement;
	readonly #composerAction = h("div", { class: "workbench-composer-actions" });
	readonly #composerLength = h("p", { class: "workbench-composer-length" });
	readonly #composerShell = h("div", { class: "workbench-composer-shell" });
	readonly #composerForm = h("form", { class: "workbench-composer" });
	readonly #images: SurfaceComposerImages;
	readonly #panel = h("aside", { class: "workbench-panel", hidden: true });
	readonly #panelResizer = h("div", {
		class: "workbench-panel-resizer",
		role: "separator",
		tabindex: "0",
		"aria-label": t("Resize side panel"),
		"aria-orientation": "vertical",
		"aria-valuemin": String(PANEL_MIN_WIDTH),
	});
	readonly #panelContent = h("div", { class: "workbench-panel-content" });
	readonly #previewPane = h("div", { class: "workbench-preview-pane", hidden: true });
	readonly #previewToolbar = h("div", { class: "workbench-preview-toolbar" });
	readonly #routeInput = h("input", {
		type: "text",
		class: "workbench-route-input",
		value: "/",
		"aria-label": t("Preview path"),
		autocomplete: "off",
		spellcheck: "false",
	}) as HTMLInputElement;
	readonly #scopeSwitch = h("div", { class: "workbench-switch", role: "group", "aria-label": t("Version") });
	readonly #previewControls = h("div", { class: "workbench-preview-controls" });
	readonly #previewViewport = h("div", { class: "workbench-preview-viewport" });
	readonly #liveMountSlot = h("div", { class: "workbench-live-mount", hidden: true });
	readonly #previewEmpty = h("div", { class: "workbench-preview-empty", hidden: true });
	readonly #designPane = h("div", { class: "workbench-artifact-pane", hidden: true });
	readonly #filesPane = h("div", { class: "workbench-artifact-pane", hidden: true });
	readonly #toast = h("div", { class: "surface-toast-host", role: "status" });
	readonly #door: SurfaceDoorStage;
	readonly #address: SurfaceAddress;
	readonly #media = new PendingImageStore();
	readonly #threadNodes = new KeyedNodeReconciler();
	#surface: SurfaceSummary | undefined;
	#liveMount: SurfaceMount | undefined;
	#liveMountedFor = "";
	#liveMountParked = false;
	readonly #artifactFrames = new Map<
		"design" | "files",
		{
			readonly frame: AppFrame;
			readonly stage: HTMLElement;
			readonly artifactId: string;
			readonly scriptSignature: string | undefined;
			html: string;
		}
	>();
	#artifactDialog: SurfaceDialog | undefined;
	#dialogMockupFrame:
		| {
				readonly frame: AppFrame;
				readonly artifactId: string;
				readonly scriptSignature: string | undefined;
				readonly titleEl: HTMLElement;
				html: string;
		  }
		| undefined;
	#historyOpen = false;
	#bodyResizeObserver: ResizeObserver | undefined;
	#cachedSheetBodyWidth = 0;
	#cachedUiScale = 1;
	#bodyMeasured = false;
	#lastPanelWidthKey = "";
	#panelOpen = false;
	#panelTab: WorkbenchPanelTab = "browser";
	#panelWidth = PANEL_DEFAULT_WIDTH;
	#browserScope: BrowserScope = "session";
	#previewDevice: "desktop" | "mobile" = "desktop";
	#previewDevicePinned = false;
	#selectedDesignId: string | null = null;
	#selectedFileId: string | null = null;
	#armedKey: string | null = null;
	#armTimer: ReturnType<typeof setTimeout> | undefined;
	readonly #combineSelected = new Set<string>();
	#parked = false;
	#deactivated = false;
	#disposed = false;
	#barKey = "";
	#bannerKey = "";
	readonly #fixingPublishSurfaces = new Set<string>();
	readonly #publishFixSession = new Map<string, { readonly error: string; readonly sessionId: string }>();
	#sessionsKey = "";
	#headKey = "";
	#progressKey = "";
	#threadKey = "";
	#previewKey = "";
	#designPaneKey = "";
	#filePaneKey = "";
	#toastKey = "";
	#lastRenderedSessionId: string | null = null;
	#lastRenderedMessageCount = 0;
	#lastOpenSessionId: string | null = null;
	#composerContext = "";
	readonly #drafts = new Map<string, { readonly text: string; readonly files: readonly File[] }>();
	#lastSyncedRoute = "/";
	#lastTrackAutoSyncKey = "";
	#lastInitialTrackSyncKey = "";

	constructor(host: SurfaceViewHost, signal: AbortSignal, options: AppWorkbenchOptions = {}) {
		this.#host = host;
		this.#options = options;
		signal.addEventListener("abort", () => this.dispose(), { once: true });
		try {
			const saved = Number(localStorage.getItem(PANEL_WIDTH_KEY));
			if (Number.isFinite(saved) && saved >= PANEL_MIN_WIDTH) this.#panelWidth = saved;
		} catch {
			/* WHY: Local browser storage is optional in private or sandboxed contexts. */
		}
		const life = this.#lifetime.signal;
		this.#images = new SurfaceComposerImages(this.#composerShell, life, () => this.#syncComposerState());
		this.#images.setAvailable(host.store.canAttachImages);
		this.#composerShell.append(this.#images.button, this.#composerInput, this.#composerAction);
		this.#composerForm.append(
			this.#images.tray.el,
			this.#composerShell,
			this.#composerLength,
			this.#images.tray.status,
		);

		this.#door = new SurfaceDoorStage(life, {
			onRetry: () => {
				if (this.#surface) void this.#host.store.retryPreview(this.#surface.id, { keepExplicitCombine: false });
			},
			isPassUsable: (previewId, pass) => this.#host.store.isPreviewPassUsable(previewId, pass),
			onPassSent: (previewId, pass) => this.#host.store.markPreviewPassConsumed(previewId, pass),
			onNeedFreshPass: (previewId, stalePass) => {
				if (this.#parked || this.#deactivated || this.#disposed || !this.#surface) return Promise.resolve(false);
				return this.#host.store.remintPreviewPass(this.#surface.id, previewId, stalePass);
			},
		});

		this.#previewToolbar.append(this.#scopeSwitch, this.#routeInput, this.#previewControls);
		this.#previewViewport.append(this.#door.el, this.#liveMountSlot, this.#previewEmpty);
		this.#previewPane.append(this.#previewToolbar, this.#previewViewport);
		this.#panelContent.append(this.#previewPane, this.#filesPane, this.#designPane);
		this.#panel.append(this.#panelResizer, this.#panelContent);

		this.#pageColumn.append(
			h("h2", { class: "workbench-page-title" }, t("Sessions")),
			this.#sessionList,
			this.#pageComposerSlot,
		);
		this.#page.append(this.#pageColumn);
		this.#threadScroll.append(this.#messagesSlot, this.#progressSlot, this.#handoff.el);
		this.#thread.append(this.#threadScroll);
		this.#sheetBody.append(this.#thread, this.#panel);
		this.#sheet.append(this.#sheetHead, this.#sheetBody);
		this.#sheet.setAttribute("aria-label", t("Session"));
		this.#body.append(this.#page, this.#sheet);
		this.#pageComposerSlot.append(this.#composerForm);
		this.#bar.append(this.#barLeft, this.#barRight);
		this.el.append(this.#bar, this.#syncLine, this.#banner, this.#body, this.#toast);

		this.#address = new SurfaceAddress({
			container: this.el,
			canManage: () => host.managesSites?.() === true,
			changed: () => {
				if (this.#surface && !this.#parked && !this.#deactivated) {
					this.#barKey = "";
					this.#drawBar(this.#surface);
				}
			},
			slugChanged: ({ slug, url }) => {
				if (this.#surface) host.store.noteSiteSlug(this.#surface.id, slug, url);
			},
			...surfaceAddressBindings(host, () => this.#surface),
			signal: life,
		});

		this.#wireEvents(life);
		if (typeof ResizeObserver !== "undefined") {
			this.#bodyResizeObserver = new ResizeObserver(() => this.#syncLayoutToWidth(true));
			this.#bodyResizeObserver.observe(this.#body);
			this.#bodyResizeObserver.observe(this.#sheetBody);
		}
		this.#syncLayoutToWidth(true);
	}

	#isActiveSurface(surfaceId: string): boolean {
		return !this.#parked && !this.#deactivated && !this.#disposed && this.#surface?.id === surfaceId;
	}

	#disposeArtifactFrame(group?: "design" | "files"): void {
		if (group) {
			const entry = this.#artifactFrames.get(group);
			if (!entry) return;
			entry.frame.dispose();
			this.#artifactFrames.delete(group);
			return;
		}
		for (const entry of this.#artifactFrames.values()) entry.frame.dispose();
		this.#artifactFrames.clear();
	}

	#closeArtifactDialog(): void {
		if (this.#dialogMockupFrame) {
			this.#dialogMockupFrame.frame.dispose();
			this.#dialogMockupFrame = undefined;
		}
		if (this.#artifactDialog) {
			const dialog = this.#artifactDialog;
			this.#artifactDialog = undefined;
			dialog.close(false);
		}
	}

	#disposeLiveMount(): void {
		if (!this.#liveMount) return;
		this.#liveMount.dispose();
		this.#liveMount = undefined;
		this.#liveMountParked = false;
		this.#liveMountedFor = "";
		this.#liveMountSlot.replaceChildren();
		this.#liveMountSlot.hidden = true;
	}

	#parkLiveMount(): void {
		if (!this.#liveMount) return;
		if (this.#liveMount.park) {
			if (!this.#liveMountParked) {
				this.#liveMount.park();
				this.#liveMountParked = true;
			}
		} else {
			this.#disposeLiveMount();
		}
	}

	#drawLiveMount(surface: SurfaceSummary): boolean {
		const key = `${surface.id}:${surface.siteSlug ?? ""}:${surface.liveUrl ?? ""}`;
		if (key !== this.#liveMountedFor) {
			this.#disposeLiveMount();
			const mounted = this.#host.mount(surface, this.#lifetime.signal);
			if (mounted) {
				this.#liveMount = mounted;
				this.#liveMountedFor = key;
				this.#liveMountParked = false;
				this.#liveMountSlot.replaceChildren(mounted.el);
			}
		}
		if (!this.#liveMount) {
			this.#liveMountSlot.hidden = true;
			return false;
		}
		if (this.#liveMountParked) {
			this.#liveMountParked = false;
			this.#liveMount.activate?.();
		}
		this.#liveMountSlot.hidden = false;
		this.#liveMount.update?.();
		return true;
	}

	focus(): void {
		if (!this.#composerInput.disabled) this.#composerInput.focus({ preventScroll: true });
	}

	park(): void {
		if (this.#parked || this.#disposed) return;
		this.#parked = true;
		this.#disarm();
		this.#address.close();
		this.#closeArtifactDialog();
		this.#disposeArtifactFrame();
		this.#door.clear();
		this.#parkLiveMount();
		this.#previewKey = "";
		this.#designPaneKey = "";
		this.#filePaneKey = "";
	}

	activate(): void {
		if (!this.#parked || this.#deactivated || this.#disposed) return;
		this.#parked = false;
		this.#door.resetRetryState();
		this.#previewKey = "";
		this.#designPaneKey = "";
		this.#filePaneKey = "";
		this.#syncLayoutToWidth(true);
		if (this.#surface) this.update(this.#surface);
	}

	deactivate(): void {
		if (this.#deactivated) return;
		this.#deactivated = true;
		this.#parked = false;
		this.#disarm();
		this.#address.close();
		this.#closeArtifactDialog();
		this.#disposeArtifactFrame();
		this.#door.clear();
		this.#liveMount?.deactivate?.();
		this.#liveMountParked = false;
		this.#designPaneKey = "";
		this.#filePaneKey = "";
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.deactivate();
		this.#bodyResizeObserver?.disconnect();
		this.#bodyResizeObserver = undefined;
		this.#door.dispose();
		this.#disposeLiveMount();
		this.#disposeArtifactFrame();
		this.#closeArtifactDialog();
		this.#threadNodes.clear();
		this.#media.clear();
		this.#stopSyncLine?.();
		this.#lifetime.abort();
		this.el.remove();
	}

	update(surface: SurfaceSummary): void {
		if (this.#parked || this.#deactivated || this.#disposed) return;
		const switchingSurface = this.#surface?.id !== surface.id;
		this.#surface = surface;
		this.#drawSyncLine();
		const store = this.#host.store;
		const look = store.lookOf(surface);
		if (switchingSurface) {
			this.#lastTrackAutoSyncKey = "";
			this.#lastInitialTrackSyncKey = "";
			this.#combineSelected.clear();
			this.#selectedDesignId = null;
			this.#selectedFileId = null;
			this.#historyOpen = false;
			this.#panelOpen = false;
			this.#browserScope = "session";
			this.#lastOpenSessionId = null;
			this.#barKey = "";
			this.#bannerKey = "";
			this.#sessionsKey = "";
			this.#headKey = "";
			this.#progressKey = "";
			this.#threadKey = "";
			this.#previewKey = "";
			this.#designPaneKey = "";
			this.#filePaneKey = "";
			this.#closeArtifactDialog();
			this.#disposeArtifactFrame();
			this.#disposeLiveMount();
			this.#threadNodes.clear();
			this.#media.clear();
			this.#previewDevicePinned = false;
			this.#previewDevice = look.kind === "mobile_app" ? "mobile" : "desktop";
		} else if (!this.#previewDevicePinned) {
			this.#previewDevice = look.kind === "mobile_app" ? "mobile" : "desktop";
		}

		const workspace = store.workspace(surface.id);
		const selectedId = store.selectedTrackOf(surface.id);
		const selected = selectedId ? this.#findSession(workspace, selectedId) : undefined;
		if (selected) store.ensureSessionImages(selected);
		if ((selected?.id ?? null) !== this.#lastOpenSessionId) {
			this.#lastOpenSessionId = selected?.id ?? null;
			this.#selectedDesignId = null;
			this.#selectedFileId = null;
			this.#browserScope = "session";
			this.#disarm();
		}

		this.#placeComposer(surface, selected);
		this.#drawBar(surface);
		this.#drawBanner(surface);
		this.#drawSessions(surface, workspace, selected?.id ?? null);
		this.#drawSheet(surface, selected);
		this.#syncLayoutToWidth(false);
		this.#drawPanel(surface, workspace, selected);
		if (this.#showsSessionBrowser() && workspace && selected) {
			const preview = workspace.previewState;
			const expectedIds = expectedTrackPreviewChangeIds(selected);
			const trackMatches = preview.previewScope === "track" && preview.selectedSessionId === selected.id;
			if (trackMatches) {
				if (sameIdSet(expectedIds, preview.primary.toggledChangeIds)) {
					this.#lastTrackAutoSyncKey = "";
				} else {
					const syncKey = `${surface.id}:${selected.id}:${expectedIds.join(",")}`;
					if (syncKey !== this.#lastTrackAutoSyncKey) {
						this.#lastTrackAutoSyncKey = syncKey;
						this.#syncPreviewToSelection(surface, selected.id);
					}
				}
			} else if (expectedIds.length > 0) {
				const initialKey = `${surface.id}:${selected.id}`;
				if (initialKey !== this.#lastInitialTrackSyncKey) {
					this.#lastInitialTrackSyncKey = initialKey;
					this.#syncPreviewToSelection(surface, selected.id);
				}
			}
		}
		this.#drawToast();
		this.#syncComposerState(selected);
	}

	#showsSessionBrowser(): boolean {
		return this.#panelOpen && this.#panelTab === "browser" && this.#browserScope === "session";
	}

	#findSession(workspace: SurfaceWorkspace | undefined, sessionId: string): SurfaceSession | undefined {
		if (!workspace) return undefined;
		return (
			workspace.activeSessions.find((item) => item.id === sessionId) ??
			workspace.recentHistory.find((item) => item.id === sessionId)
		);
	}

	#openSession(): SurfaceSession | undefined {
		const surface = this.#surface;
		if (!surface) return undefined;
		const store = this.#host.store;
		const selectedId = store.selectedTrackOf(surface.id);
		return selectedId ? this.#findSession(store.workspace(surface.id), selectedId) : undefined;
	}

	#placeComposer(surface: SurfaceSummary, selected: SurfaceSession | undefined): void {
		const home = selected ? this.#thread : this.#pageComposerSlot;
		if (this.#composerForm.parentElement !== home) home.append(this.#composerForm);
		const context = `${surface.id}:${selected?.id ?? "new"}`;
		if (context === this.#composerContext) return;
		if (this.#composerContext) {
			const text = this.#composerInput.value;
			const files = this.#images.files;
			if (text || files.length > 0) this.#drafts.set(this.#composerContext, { text, files });
			else this.#drafts.delete(this.#composerContext);
		}
		this.#composerContext = context;
		const draft = this.#drafts.get(context);
		this.#drafts.delete(context);
		this.#composerInput.value = draft?.text ?? "";
		this.#images.set(draft?.files ?? []);
		this.#syncComposerHeight();
	}

	#wireEvents(signal: AbortSignal): void {
		this.#routeInput.addEventListener(
			"keydown",
			(event) => {
				if (event.key !== "Enter" || event.isComposing) return;
				event.preventDefault();
				void this.#navigatePreviewRoute();
			},
			{ signal },
		);

		this.#composerInput.addEventListener(
			"input",
			() => {
				this.#syncComposerHeight();
				this.#syncComposerState();
			},
			{ signal },
		);

		this.#composerInput.addEventListener(
			"keydown",
			(event) => {
				if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
					event.preventDefault();
					void this.#submitComposer();
				}
			},
			{ signal },
		);

		this.#composerForm.addEventListener(
			"submit",
			(event) => {
				event.preventDefault();
				void this.#submitComposer();
			},
			{ signal },
		);

		this.#panelResizer.addEventListener(
			"pointerdown",
			(event) => {
				if (event.button !== 0) return;
				event.preventDefault();
				const startX = event.clientX;
				const startWidth = Math.max(PANEL_MIN_WIDTH, Math.min(this.#panelCap(true), this.#panelWidth));
				const scale = this.#cachedUiScale;
				this.#panelResizer.setPointerCapture?.(event.pointerId);
				this.#sheetBody.classList.add("is-resizing");
				const move = (moveEvent: PointerEvent) => {
					const delta = (startX - moveEvent.clientX) / scale;
					this.#panelWidth = Math.max(
						PANEL_MIN_WIDTH,
						Math.min(this.#panelCap(false), Math.round(startWidth + delta)),
					);
					this.#applyPanelWidth(false);
				};
				const finish = () => {
					this.#sheetBody.classList.remove("is-resizing");
					window.removeEventListener("pointermove", move);
					window.removeEventListener("pointerup", finish);
					window.removeEventListener("pointercancel", finish);
					this.#panelResizer.removeEventListener("lostpointercapture", finish);
					try {
						localStorage.setItem(PANEL_WIDTH_KEY, String(this.#panelWidth));
					} catch {
						/* WHY: Local browser storage is optional in private or sandboxed contexts. */
					}
				};
				window.addEventListener("pointermove", move, { signal });
				window.addEventListener("pointerup", finish, { once: true, signal });
				window.addEventListener("pointercancel", finish, { once: true, signal });
				this.#panelResizer.addEventListener("lostpointercapture", finish, { once: true, signal });
			},
			{ signal },
		);

		this.#panelResizer.addEventListener(
			"keydown",
			(event) => {
				if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
				event.preventDefault();
				const step = event.key === "ArrowLeft" ? 24 : -24;
				this.#panelWidth = Math.max(PANEL_MIN_WIDTH, Math.min(this.#panelCap(true), this.#panelWidth + step));
				this.#applyPanelWidth(false);
			},
			{ signal },
		);

		window.addEventListener("resize", () => this.#syncLayoutToWidth(true), { signal });

		window.addEventListener(
			"keydown",
			(event) => {
				if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
				if (this.#parked || this.#deactivated || !this.el.isConnected || this.el.closest("[hidden]")) return;
				const target = event.target instanceof Element ? event.target : null;
				if (target?.closest(".surface-address-sheet, .context-menu, dialog[open]")) return;
				if (target && target !== document.body && !this.el.contains(target)) return;
				if (this.#closeTopLayer()) event.preventDefault();
			},
			{ signal },
		);

		this.el.addEventListener(
			"click",
			(event) => {
				if (this.#parked || this.#deactivated) return;
				void this.#onClick(event);
			},
			{ signal },
		);
	}

	#closeTopLayer(): boolean {
		const surface = this.#surface;
		if (!surface || !this.#openSession()) return false;
		if (this.#panelOpen) this.#panelOpen = false;
		else this.#closeSession(surface);
		this.update(surface);
		return true;
	}

	#closeSession(surface: SurfaceSummary): void {
		this.#host.store.selectTrack(surface.id, null);
		this.#resetPreviewToLive(surface);
	}

	#resetPreviewToLive(surface: SurfaceSummary): void {
		const store = this.#host.store;
		const preview = store.workspace(surface.id)?.previewState;
		if (!preview) return;
		const pending = Boolean(store.state.busy[`track-preview:${surface.id}`]);
		if (pending || preview.selectedSessionId != null || preview.primary.status !== "live_baseline") {
			void store.selectTrackPreview(surface.id, {
				sessionId: null,
				activeRoute: preview.primary.activeRoute || "/",
			});
		}
	}

	#measureSheetBodyGeometry(): void {
		const scale = uiScale();
		this.#cachedUiScale = scale;
		const raw = this.#sheetBody.clientWidth;
		this.#cachedSheetBodyWidth = raw > 0 ? raw / scale : 0;
		this.#bodyMeasured = true;
	}

	#ensureSheetBodyGeometry(measure: boolean): void {
		if (measure || !this.#bodyResizeObserver || !this.#bodyMeasured) {
			this.#measureSheetBodyGeometry();
		}
	}

	#sheetBodyWidth(measure = false): number {
		this.#ensureSheetBodyGeometry(measure);
		return this.#cachedSheetBodyWidth;
	}

	#panelCap(measure = false): number {
		const width = this.#sheetBodyWidth(measure);
		if (width > 0) {
			return Math.max(PANEL_MIN_WIDTH, Math.min(PANEL_MAX_WIDTH, Math.floor(width - THREAD_MIN_WIDTH)));
		}
		const scale = this.#cachedUiScale;
		return Math.max(PANEL_MIN_WIDTH, Math.min(PANEL_MAX_WIDTH, Math.floor((window.innerWidth * 0.6) / scale)));
	}

	#syncLayoutToWidth(measure = true): void {
		const width = this.#sheetBodyWidth(measure);
		const panelOnly = this.#panelOpen && width > 0 && width < THREAD_MIN_WIDTH + PANEL_MIN_WIDTH;
		this.#sheetBody.classList.toggle("is-panel-only", panelOnly);
		if (this.#thread.hidden !== panelOnly) this.#thread.hidden = panelOnly;
		const panelHidden = !this.#panelOpen;
		if (this.#panel.hidden !== panelHidden) this.#panel.hidden = panelHidden;
		this.#applyPanelWidth(false);
	}

	#applyPanelWidth(measure = false): void {
		const max = this.#panelCap(measure);
		const width = Math.max(PANEL_MIN_WIDTH, Math.min(max, this.#panelWidth));
		const panelOnly = this.#sheetBody.classList.contains("is-panel-only");
		const scale = this.#cachedUiScale;
		const widthKey = `${width}:${max}:${scale}:${panelOnly}`;
		if (widthKey === this.#lastPanelWidthKey) return;
		this.#lastPanelWidthKey = widthKey;
		this.#panel.style.width = panelOnly ? "" : `${Math.round(width * scale)}px`;
		this.#panelResizer.setAttribute("aria-valuemax", String(max));
		this.#panelResizer.setAttribute("aria-valuenow", String(width));
	}

	#arm(key: string): boolean {
		if (this.#armedKey === key) {
			this.#disarm();
			return true;
		}
		if (this.#armTimer) clearTimeout(this.#armTimer);
		this.#armedKey = key;
		this.#armTimer = setTimeout(() => {
			this.#armedKey = null;
			this.#armTimer = undefined;
			if (!this.#parked && !this.#deactivated && !this.#disposed && this.#surface) this.update(this.#surface);
		}, APPROVE_ARM_MS);
		if (this.#surface) this.update(this.#surface);
		return false;
	}

	#disarm(): void {
		if (this.#armTimer) {
			clearTimeout(this.#armTimer);
			this.#armTimer = undefined;
		}
		this.#armedKey = null;
	}

	#drawSyncLine(): void {
		const surface = this.#surface;
		const watch = surface?.sourceKind === "code_repo" ? this.#host.githubAutosync?.() : undefined;
		if (watch && !this.#stopSyncLine) this.#stopSyncLine = watch.subscribe(() => this.#drawSyncLine());
		const line = watch && surface ? gitHubAutosyncPieceLine(watch, surface.id) : null;
		this.#syncLine.hidden = !line;
		replace(this.#syncLine, line);
	}

	#drawBar(surface: SurfaceSummary): void {
		const store = this.#host.store;
		const look = store.lookOf(surface);
		const addressShown = Boolean(surface.liveUrl && look.kind !== "mobile_app");
		const hosting = addressShown ? this.#host.siteHosting?.(surface) : undefined;
		const addressKey = this.#address.sync(addressShown, hosting, surface.liveUrl);
		const canManage = this.#host.managesSites?.() === true;
		const canPublish = Boolean(surface.hasUnpublishedChanges || !surface.liveUrl);
		const publishing = surface.publishStatus === "publishing" || Boolean(store.state.busy[`publish:${surface.id}`]);
		const autoPublishBusy = Boolean(store.state.busy[`auto:${surface.id}`]);
		const liveHref = safeExternalUrl(surface.liveUrl);
		const key = JSON.stringify([
			surface.id,
			surface.title,
			surface.repositoryKey,
			surface.repositorySubpath ?? null,
			surface.defaultBranch ?? "main",
			surface.liveUrl,
			surface.autoPublish,
			autoPublishBusy,
			surface.unpublishedChangeCount,
			surface.hasUnpublishedChanges,
			surface.publishStatus ?? "idle",
			publishing,
			addressKey,
			canManage,
			Boolean(this.#options.onFullPreview),
		]);
		if (key === this.#barKey) return;
		this.#barKey = key;

		const repoText = surface.repositoryKey
			? surface.repositorySubpath
				? `${surface.repositoryKey} · ${surface.repositorySubpath}`
				: surface.repositoryKey
			: null;
		const repoChip = repoText
			? canManage && addressShown
				? h(
						"button",
						{
							type: "button",
							class: "workbench-repo-chip",
							title: t("Code source: {repo}", { repo: repoText }),
							"data-act": "open-source",
						},
						icon("code"),
						h("span", null, repoText),
					)
				: h("span", { class: "workbench-repo-chip", title: repoText }, icon("code"), h("span", null, repoText))
			: null;

		replace(
			this.#barLeft,
			h("h1", { class: "workbench-title" }, surface.title),
			this.#address.button(),
			repoChip,
			canPublish
				? h(
						"button",
						{
							type: "button",
							class: `btn btn-small btn-primary workbench-publish-btn${publishing ? " is-publishing" : ""}`,
							disabled: publishing,
							"data-act": "open-publish",
						},
						publishing
							? t("Publishing…")
							: surface.unpublishedChangeCount > 0
								? t("Publish ({count})", { count: surface.unpublishedChangeCount })
								: t("Publish"),
					)
				: null,
		);

		const tryLiveLabel = h("span", null, t("Try live"));
		replace(
			this.#barRight,
			this.#options.onFullPreview
				? h(
						"button",
						{ type: "button", class: "workbench-pill-btn", "data-act": "try-live" },
						icon("play"),
						tryLiveLabel,
					)
				: liveHref
					? h(
							"a",
							{
								class: "workbench-pill-btn",
								href: liveHref,
								target: "_blank",
								rel: "noopener noreferrer",
							},
							icon("play"),
							tryLiveLabel,
						)
					: null,
		);
	}

	#isPublishFailureFixable(surface: SurfaceSummary): boolean {
		if (surface.publishStatus !== "failed") return false;
		const code = buildFailureCode(surface.lastPublishError);
		return code === null || code === "PREVIEW_BUILD_FAILED" || code === "PREVIEW_BUILD_TOO_LARGE";
	}

	#hasActivePublishFix(surface: SurfaceSummary): boolean {
		const tracked = this.#publishFixSession.get(surface.id);
		if (!tracked) return false;
		const currentError = surface.lastPublishError ?? "";
		if (surface.publishStatus !== "failed" || tracked.error !== currentError) {
			this.#publishFixSession.delete(surface.id);
			return false;
		}
		const session = this.#host.store.session(tracked.sessionId);
		if (!session || !isRunningSession(session)) {
			this.#publishFixSession.delete(surface.id);
			return false;
		}
		return true;
	}

	#drawBanner(surface: SurfaceSummary): void {
		const error = this.#host.store.state.error ?? "";
		const publishError =
			surface.publishStatus === "failed"
				? publishFailureText(surface.lastPublishError) ||
					surface.lastPublishError?.trim() ||
					t("The last publish failed. Try again.")
				: "";
		const publishDetail = surface.publishStatus === "failed" ? publishFailureDetail(surface.lastPublishError) : null;
		const beingFixed =
			Boolean(publishError) && (surface.publishBeingFixed === true || this.#hasActivePublishFix(surface));
		const canWrite = this.#host.canWrite?.() !== false;
		const canFix = Boolean(publishError) && !beingFixed && canWrite && this.#isPublishFailureFixable(surface);
		const fixing = this.#fixingPublishSurfaces.has(surface.id);
		const key = JSON.stringify([error, publishError, publishDetail ?? "", beingFixed, canFix, fixing]);
		if (key === this.#bannerKey) return;
		this.#bannerKey = key;
		if (!error && !publishError) {
			this.#banner.hidden = true;
			this.#banner.replaceChildren();
			return;
		}
		this.#banner.hidden = false;
		replace(
			this.#banner,
			error
				? h(
						"div",
						{ class: "workbench-banner is-error", role: "alert" },
						h("span", null, error),
						h(
							"button",
							{
								type: "button",
								class: "workbench-banner-close",
								"aria-label": t("Dismiss"),
								"data-act": "dismiss-error",
							},
							icon("close"),
						),
					)
				: null,
			publishError
				? h(
						"div",
						{ class: "workbench-banner is-warn", role: "status" },
						h(
							"div",
							{ class: "workbench-banner-row" },
							h("span", null, publishError),
							h(
								"div",
								{ class: "workbench-banner-actions" },
								beingFixed
									? h("span", { class: "workbench-banner-status" }, t("Being fixed"))
									: canFix
										? h(
												"button",
												{
													type: "button",
													class: "btn btn-small btn-primary",
													disabled: fixing,
													"data-act": "fix-publish",
												},
												fixing ? t("Starting fix…") : t("Fix with assistant"),
											)
										: null,
								!beingFixed
									? h(
											"button",
											{
												type: "button",
												class: "btn btn-small",
												"data-act": "open-publish",
											},
											t("Retry"),
										)
									: null,
							),
						),
						publishDetail
							? h(
									"details",
									{ class: "workbench-banner-details" },
									h("summary", null, t("Details")),
									h("pre", { class: "workbench-banner-detail-text" }, publishDetail),
								)
							: null,
					)
				: null,
		);
	}

	#drawSessions(surface: SurfaceSummary, workspace: SurfaceWorkspace | undefined, openId: string | null): void {
		const store = this.#host.store;
		const active = workspace?.activeSessions ?? [];
		const history = workspace?.recentHistory ?? [];
		this.#page.inert = openId !== null;
		const combinableIds = new Set(
			active
				.filter(
					(session) =>
						this.#host.canWrite?.() !== false &&
						sessionSection(session) === "ready" &&
						canApproveSession(session),
				)
				.map((s) => s.id),
		);
		for (const id of [...this.#combineSelected]) {
			if (!combinableIds.has(id)) this.#combineSelected.delete(id);
		}
		const canCombine = combinableIds.size >= 2;
		const combineSelected = [...this.#combineSelected].sort();
		const combineChangeIds = active
			.filter((session) => this.#combineSelected.has(session.id))
			.flatMap((session) =>
				session.changes
					.filter((change) => change.status === "staged" || change.status === "conflicted")
					.map((change) => change.id),
			);
		const combineBusy = Boolean(
			store.state.busy[`combine-tracks:${surface.id}`] || store.state.busy[`reconcile:${surface.id}`],
		);
		const combineArmed = this.#armedKey === "combine-ship";
		const key = JSON.stringify([
			surface.id,
			this.#historyOpen,
			canCombine,
			combineSelected,
			combineChangeIds,
			combineBusy,
			combineArmed,
			active.map((s) => [
				s.id,
				formatTrackTitle(s),
				trackStateMeta(s).label,
				s.approvalBlock,
				s.checksSummary?.status ?? null,
				fmtTime(s.updatedAt),
			]),
			history.map((s) => [s.id, formatTrackTitle(s), s.state]),
		]);
		if (key === this.#sessionsKey) return;
		this.#sessionsKey = key;

		const row = (session: SurfaceSession, allowCombine = false): HTMLElement => {
			const meta = trackStateMeta(session);
			const closed = isClosedSession(session);
			const checks = !closed && session.checksSummary ? checksMeta(session.checksSummary) : null;
			const btn = h(
				"button",
				{
					type: "button",
					class: `workbench-session-row is-${meta.tone}`,
					"data-act": "open-session",
					"data-session": session.id,
				},
				h("span", { class: "workbench-session-title" }, formatTrackTitle(session)),
				checks ? h("span", { class: `workbench-pill is-${checks.tone}` }, checks.label) : null,
				closed || meta.tone === "danger"
					? h("span", { class: "workbench-session-state" }, meta.label)
					: h(
							"time",
							{ class: "workbench-session-time", datetime: session.updatedAt },
							fmtTime(session.updatedAt),
						),
			);
			if (!allowCombine) return btn;
			const checked = this.#combineSelected.has(session.id);
			return h(
				"div",
				{ class: `workbench-session-item${checked ? " is-selected" : ""}` },
				h("input", {
					type: "checkbox",
					class: "workbench-combine-check",
					checked,
					disabled: combineBusy,
					"aria-label": t("Select {title} to combine", { title: formatTrackTitle(session) }),
					"data-act": "toggle-combine-track",
					"data-session": session.id,
				}),
				btn,
			);
		};
		const sections = SESSION_SECTIONS.flatMap((section) => {
			const members = active.filter((session) => sessionSection(session) === section);
			if (members.length === 0) return [];
			const label = sessionSectionLabel(section);
			const showCombineBar = section === "ready" && canCombine && combineSelected.length >= 2;
			return [
				h(
					"section",
					{ class: `workbench-section is-${section}`, "aria-label": label },
					h(
						"h3",
						{ class: "workbench-section-head" },
						h("span", null, label),
						h("span", { class: "workbench-section-count" }, String(members.length)),
					),
					showCombineBar
						? h(
								"div",
								{ class: "workbench-combine-bar", role: "region", "aria-label": t("Combine tracks") },
								h(
									"button",
									{
										type: "button",
										class: "btn btn-small",
										disabled: combineBusy,
										"data-act": "combine-preview",
									},
									t("Preview combined ({count})", { count: combineSelected.length }),
								),
								h(
									"button",
									{
										type: "button",
										class: `btn btn-small btn-primary workbench-approve-btn${combineArmed ? " is-confirming" : ""}`,
										disabled: combineBusy,
										"data-act": "combine-ship",
									},
									approveLabel(
										t("Combine & approve ({count})", { count: combineSelected.length }),
										combineArmed,
									),
								),
								combineChangeIds.length >= 2
									? h(
											"button",
											{
												type: "button",
												class: "btn btn-small",
												disabled: combineBusy,
												"data-act": "combine-reconcile",
											},
											t("Reconcile ({count})", { count: combineChangeIds.length }),
										)
									: null,
								h(
									"button",
									{
										type: "button",
										class: "workbench-text-btn",
										disabled: combineBusy,
										"data-act": "combine-clear",
									},
									t("Clear selection"),
								),
							)
						: null,
					...members.map((session) =>
						row(session, section === "ready" && canCombine && combinableIds.has(session.id)),
					),
				),
			];
		});

		const historyEl =
			history.length > 0
				? (h(
						"details",
						{ class: "workbench-history", open: this.#historyOpen },
						h(
							"summary",
							{ class: "workbench-history-summary" },
							icon("chevron"),
							h("span", null, t("Approved and closed ({count})", { count: history.length })),
						),
						h("div", { class: "workbench-history-list" }, ...history.map((session) => row(session))),
					) as HTMLDetailsElement)
				: null;
		historyEl?.addEventListener("toggle", () => {
			this.#historyOpen = historyEl.open;
		});

		replace(
			this.#sessionList,
			...(sections.length > 0
				? sections
				: [
						h(
							"p",
							{ class: "workbench-session-empty" },
							t("No sessions yet. Describe a change below to start one."),
						),
					]),
			historyEl,
		);
	}

	#drawSheet(surface: SurfaceSummary, selected: SurfaceSession | undefined): void {
		this.#handoff.update(this.#host.store, selected, this.#host.canWrite?.() !== false);
		if (!selected) {
			this.#sheet.hidden = true;
			this.#panelOpen = false;
			this.#headKey = "";
			this.#threadKey = "";
			this.#progressKey = "";
			this.#lastRenderedSessionId = null;
			this.#lastRenderedMessageCount = 0;
			this.#threadNodes.clear();
			this.#media.clear();
			this.#sheetHead.replaceChildren();
			this.#messagesSlot.replaceChildren();
			this.#progressSlot.replaceChildren();
			this.#progressSlot.hidden = true;
			return;
		}
		this.#sheet.hidden = false;
		this.#drawSheetHead(surface, selected);
		this.#drawThread(selected);
	}

	#drawSheetHead(surface: SurfaceSummary, selected: SurfaceSession): void {
		const store = this.#host.store;
		const writable = this.#host.canWrite?.() !== false;
		const approvable = writable && canApproveSession(selected);
		const approveBusy = Boolean(store.state.busy[`ship-track:${selected.id}`]);
		const discardBusy = Boolean(store.state.busy[`discard-session:${selected.id}`]);
		const closed = isClosedSession(selected);
		const prUrl = safeExternalUrl(selected.externalPr?.url);
		const title = formatTrackTitle(selected);
		const meta = trackStateMeta(selected);
		const approveArmed = this.#armedKey === `approve:${selected.id}`;
		const headKey = JSON.stringify([
			selected.id,
			title,
			meta.label,
			meta.tone,
			prUrl,
			selected.externalPr?.number ?? null,
			writable,
			selected.approvalBlock,
			approvable,
			approveBusy,
			discardBusy,
			closed,
			selected.state,
			this.#panelOpen,
			this.#panelTab,
			this.#browserScope,
			approveArmed,
			surface.autoPublish,
		]);
		if (headKey === this.#headKey) return;
		this.#headKey = headKey;

		const panelButton = (tab: WorkbenchPanelTab, label: string, glyph: string) => {
			const active = this.#panelOpen && this.#panelTab === tab;
			return h(
				"button",
				{
					type: "button",
					class: `workbench-panel-btn${active ? " is-active" : ""}`,
					title: label,
					"aria-label": label,
					"aria-pressed": String(active),
					"data-act": "panel",
					"data-tab": tab,
				},
				icon(glyph),
			);
		};
		const tryingHere = this.#showsSessionBrowser();

		const focused = document.activeElement;
		const focusKey =
			focused instanceof HTMLElement && this.#sheetHead.contains(focused)
				? `[data-act="${focused.dataset.act ?? ""}"]${focused.dataset.tab ? `[data-tab="${focused.dataset.tab}"]` : ""}`
				: null;
		replace(
			this.#sheetHead,
			h(
				"button",
				{
					type: "button",
					class: "workbench-back-btn",
					title: t("Back to sessions"),
					"aria-label": t("Back to sessions"),
					"data-act": "close-session",
				},
				icon("back"),
			),
			h("h2", { class: "workbench-sheet-title", title }, title),
			meta.label ? h("span", { class: `workbench-session-state is-${meta.tone}` }, meta.label) : null,
			prUrl
				? h(
						"a",
						{ class: "workbench-pr-link", href: prUrl, target: "_blank", rel: "noopener noreferrer" },
						icon("external"),
						h(
							"span",
							null,
							selected.externalPr?.number
								? t("PR #{number}", { number: selected.externalPr.number })
								: t("Pull request"),
						),
					)
				: null,
			h("span", { class: "workbench-sheet-gap" }),
			h(
				"div",
				{ class: "workbench-panel-group", role: "group", "aria-label": t("Side panel") },
				panelButton("files", t("Files"), "file"),
				panelButton("design", t("Design"), "palette"),
				panelButton("browser", t("Browser"), "globe"),
			),
			!closed
				? h(
						"button",
						{
							type: "button",
							class: `workbench-pill-btn${tryingHere ? " is-active" : ""}`,
							"aria-pressed": String(tryingHere),
							"data-act": "try-here",
						},
						icon("play"),
						h("span", null, t("Try it")),
					)
				: null,
			writable && selected.state === "failed"
				? h(
						"button",
						{
							type: "button",
							class: "workbench-text-btn",
							"data-act": "retry-track",
							"data-session": selected.id,
						},
						t("Retry"),
					)
				: null,
			!closed && writable
				? h(
						"button",
						{
							type: "button",
							class: "workbench-text-btn",
							disabled: discardBusy,
							"data-act": "discard-track",
							"data-session": selected.id,
						},
						t("Discard"),
					)
				: null,
			selected.approvalBlock === "mission" && !closed
				? h(
						"a",
						{ class: "btn btn-small", href: `#/c/${store.companyId}/missions` },
						t("Review in Mission Control"),
					)
				: null,
			approvable
				? h(
						"button",
						{
							type: "button",
							class: `btn btn-small btn-primary workbench-approve-btn${approveArmed ? " is-confirming" : ""}`,
							disabled: approveBusy,
							title: surface.autoPublish ? t("Approve and publish live") : t("Approve without publishing yet"),
							"data-act": "approve-session",
							"data-session": selected.id,
						},
						approveLabel(t("Approve"), approveArmed),
					)
				: null,
		);
		if (focusKey) this.#sheetHead.querySelector<HTMLElement>(focusKey)?.focus({ preventScroll: true });
	}

	#drawThread(selected: SurfaceSession): void {
		const store = this.#host.store;
		const running = isWorkingSession(selected);
		const wasNearBottom =
			this.#threadScroll.scrollHeight - this.#threadScroll.scrollTop - this.#threadScroll.clientHeight < 96;
		const steps = selected.progressSteps ?? [];
		const showProgress = Boolean(running || selected.currentActivity || steps.length > 0 || selected.checksSummary);
		let progressChanged = false;
		this.#progressSlot.hidden = !showProgress;
		if (showProgress) {
			const progressKey = JSON.stringify([
				selected.id,
				selected.state,
				running,
				selected.currentActivity ?? null,
				steps,
				selected.checksSummary ?? null,
			]);
			if (progressKey !== this.#progressKey) {
				this.#progressKey = progressKey;
				progressChanged = true;
				replace(this.#progressSlot, this.#renderProgressCard(selected, running, steps));
			}
		} else if (this.#progressKey !== "") {
			this.#progressKey = "";
			progressChanged = true;
			this.#progressSlot.replaceChildren();
		}

		const pendingNotes = store.state.notes.filter((note) => note.sessionId === selected.id);
		const sessionImages = store.state.sessionImages[selected.id];
		const openArtifactId = this.#panelOpen
			? this.#panelTab === "files"
				? this.#selectedFileId
				: this.#panelTab === "design"
					? this.#selectedDesignId
					: null
			: null;
		const optionGroups = groupSessionChanges(selected.changes).flatMap((entry) =>
			entry.kind === "option_group" ? [entry.group] : [],
		);
		const optionBusy = optionGroups.map((group) =>
			Boolean(store.state.busy[`option-group:${optionGroupId(selected.id, group.key)}`]),
		);
		const threadKey = JSON.stringify([
			selected.id,
			selected.state,
			selected.updatedAt,
			selected.question,
			selected.messages.length,
			selected.messages.at(-1)?.id ?? "",
			selected.artifacts?.map((a) => [a.id, a.revision, a.title]) ?? [],
			selected.changes.map((c) => [c.id, c.status, c.title, c.optionGroupKey ?? null]),
			pendingNotes.map((n) => n.id),
			sessionImages?.messages.length ?? 0,
			openArtifactId,
			Boolean(store.state.busy[`reply:${selected.id}`]),
			optionBusy,
		]);
		if (threadKey === this.#threadKey) {
			if (progressChanged && wasNearBottom) {
				this.#threadScroll.scrollTop = this.#threadScroll.scrollHeight;
			}
			return;
		}
		const switchingTrack = this.#lastRenderedSessionId !== selected.id;
		const newMessage = selected.messages.length > this.#lastRenderedMessageCount;
		this.#threadKey = threadKey;
		this.#lastRenderedSessionId = selected.id;
		this.#lastRenderedMessageCount = selected.messages.length;

		const imagesByMessageId = new Map(
			(sessionImages?.messages ?? []).map((entry) => [entry.messageId, entry] as const),
		);
		const keepSentKeys = new Set<string>();
		const keepLocalFiles = new Set<File>();
		const specs: KeyedNodeSpec[] = [];
		for (const message of selected.messages) {
			const attached = imagesByMessageId.get(message.id);
			let imgKey = "";
			if (attached?.images.length) {
				const sentKey = `${selected.id}:${message.id}:${attached.clientInputId}`;
				keepSentKeys.add(sentKey);
				imgKey = `${sentKey}:${attached.images.length}`;
			}
			const author = this.#person(message.authorUserId);
			specs.push({
				id: `msg:${selected.id}:${message.id}`,
				key: JSON.stringify([
					message.authorKind,
					message.authorLabel ?? "",
					message.text,
					message.createdAt,
					author?.userId ?? "",
					author?.name ?? "",
					imgKey,
				]),
				build: () => this.#renderMessage(selected, message, attached),
			});
		}
		for (const note of pendingNotes) {
			for (const file of note.files ?? []) keepLocalFiles.add(file);
			const fileKey = (note.files ?? []).map((file) => `${file.name}:${file.size}:${file.lastModified}`);
			specs.push({
				id: `note:${note.id}`,
				key: JSON.stringify([note.text, note.at, fileKey]),
				build: () => this.#renderPendingNote(note),
			});
		}
		if (selected.artifacts && selected.artifacts.length > 0) {
			specs.push({
				id: `artifacts:${selected.id}`,
				key: JSON.stringify([
					openArtifactId,
					selected.artifacts.map((a) => [a.id, a.kind, a.revision, a.title, a.summary]),
				]),
				build: () => this.#renderArtifactChips(selected.artifacts!, openArtifactId),
			});
		}
		if (optionGroups.length > 0) {
			specs.push({
				id: `options:${selected.id}`,
				key: JSON.stringify([
					isRunningSession(selected),
					optionGroups.map((g) => [g.key, g.title, g.options.map((o) => [o.id, o.title, o.summary])]),
					optionBusy,
				]),
				build: () => this.#renderOptionGroups(selected)!,
			});
		}
		if (selected.state === "needs_input" && selected.question) {
			const replyBusy = Boolean(store.state.busy[`reply:${selected.id}`]);
			specs.push({
				id: `question:${selected.id}`,
				key: JSON.stringify([selected.question, replyBusy]),
				build: () => this.#renderQuestionCard(selected),
			});
		}
		this.#media.prune(keepSentKeys, keepLocalFiles);
		this.#threadNodes.reconcile(this.#messagesSlot, specs);
		if (switchingTrack || ((newMessage || progressChanged) && wasNearBottom)) {
			this.#threadScroll.scrollTop = this.#threadScroll.scrollHeight;
		}
	}

	#renderProgressCard(
		session: SurfaceSession,
		running: boolean,
		steps: readonly SurfaceSessionProgressStep[],
	): HTMLElement {
		const activity = session.currentActivity || (running ? t("Working…") : null);
		const checks = session.checksSummary;
		return h(
			"section",
			{ class: `workbench-progress${running ? " is-running" : ""}` },
			activity
				? h(
						"div",
						{ class: "workbench-progress-head" },
						running ? h("span", { class: "surface-state is-running", "aria-hidden": "true" }) : icon("check"),
						h("span", { class: "workbench-progress-activity" }, activity),
					)
				: null,
			steps.length > 0
				? h(
						"ol",
						{ class: "workbench-progress-steps" },
						...steps.map((step) => {
							const status =
								!running && step.status === "in_progress"
									? session.state === "failed"
										? "failed"
										: session.state === "needs_input"
											? "pending"
											: "done"
									: step.status;
							return h(
								"li",
								{ class: `workbench-step is-${status}` },
								h("span", { class: `workbench-step-dot is-${status}`, "aria-hidden": "true" }),
								h(
									"div",
									{ class: "workbench-step-copy" },
									h("span", { class: "workbench-step-label" }, step.label),
									step.detail ? h("span", { class: "workbench-step-detail" }, step.detail) : null,
								),
							);
						}),
					)
				: null,
			checks
				? h(
						"div",
						{ class: "workbench-checks-summary" },
						h("span", { class: `workbench-pill is-${checksMeta(checks).tone}` }, checksMeta(checks).label),
						checks.summary ? h("span", { class: "workbench-checks-text" }, checks.summary) : null,
						checks.commands && checks.commands.length > 0
							? h(
									"div",
									{ class: "workbench-checks-commands" },
									...checks.commands.map((cmd) =>
										h(
											"span",
											{ class: `workbench-cmd-chip is-${cmd.status}` },
											h("span", null, cmd.name),
											cmd.durationMs !== null && cmd.durationMs !== undefined
												? h("span", { class: "workbench-cmd-dur" }, formatDurationMs(cmd.durationMs))
												: null,
										),
									),
								)
							: null,
					)
				: null,
		);
	}

	#person(userId: string | null | undefined): SurfaceTeammate | undefined {
		const name = this.#host.store.memberName(userId);
		return userId && name ? { userId, name } : undefined;
	}

	#renderMessage(
		session: SurfaceSession,
		message: SurfaceSessionMessage,
		attached?: { readonly clientInputId: string; readonly images: readonly SurfaceImageRef[] },
	): HTMLElement {
		if (message.authorKind === "system") {
			return h(
				"div",
				{ class: "workbench-msg is-system" },
				h("span", { class: "workbench-msg-system-dot", "aria-hidden": "true" }),
				h("span", { class: "workbench-msg-system-text" }, message.text),
				h("time", { class: "workbench-msg-time", datetime: message.createdAt }, fmtTime(message.createdAt)),
			);
		}
		if (message.authorKind === "session") {
			return h(
				"article",
				{ class: "workbench-msg is-assistant" },
				h("div", { class: "workbench-msg-body" }, cachedSurfaceMarkdown(message.text)),
			);
		}
		if (message.authorKind === "agent") {
			const label = message.authorLabel?.trim() || "Co-Founder";
			return h(
				"article",
				{ class: "workbench-msg is-agent" },
				h("div", { class: "workbench-msg-meta" }, h("span", { class: "workbench-msg-author" }, label)),
				h("div", { class: "workbench-msg-body" }, cachedSurfaceMarkdown(message.text)),
			);
		}
		const author = this.#person(message.authorUserId);
		const images = attached?.images.length
			? this.#media.sentView(
					`${session.id}:${message.id}:${attached.clientInputId}`,
					session.id,
					attached,
					(sid, cid, img, sig) => this.#host.store.readSessionImage(sid, cid, img, sig),
				).el
			: null;
		return h(
			"article",
			{ class: `workbench-msg is-member${message.authorKind === "note" ? " is-note" : ""}` },
			author && author.userId !== this.#host.store.userId
				? h(
						"div",
						{ class: "workbench-msg-meta" },
						personAvatar(author.name, author.userId),
						h("span", { class: "workbench-msg-author" }, author.name),
					)
				: null,
			images,
			h("p", { class: "workbench-msg-text" }, message.text),
		);
	}

	#renderPendingNote(note: SurfaceNote): HTMLElement {
		return h(
			"article",
			{ class: "workbench-msg is-member is-pending" },
			this.#media.localImages(note.files, "surface-message-image"),
			h("p", { class: "workbench-msg-text" }, note.text),
		);
	}

	#renderQuestionCard(session: SurfaceSession): HTMLElement {
		const question = session.question!;
		const busy = Boolean(this.#host.store.state.busy[`reply:${session.id}`]);
		return h(
			"section",
			{ class: "workbench-question-card" },
			h("p", { class: "workbench-question-text" }, question.text),
			question.options.length > 0
				? h(
						"div",
						{ class: "workbench-question-options" },
						...question.options.map((option, index) =>
							h(
								"button",
								{
									type: "button",
									class: `workbench-answer${index === 0 ? " is-first" : ""}`,
									disabled: busy,
									"data-act": "answer-option",
									"data-session": session.id,
									"data-option": option,
								},
								option,
							),
						),
					)
				: null,
		);
	}

	#renderArtifactChips(artifacts: readonly SurfaceSessionArtifact[], openId: string | null): HTMLElement {
		return h(
			"div",
			{ class: "workbench-artifact-chips" },
			...artifacts.map((artifact) =>
				h(
					"button",
					{
						type: "button",
						class: `workbench-artifact-chip${artifact.id === openId ? " is-open" : ""}`,
						"aria-pressed": String(artifact.id === openId),
						"data-act": "open-artifact",
						"data-artifact": artifact.id,
						"data-kind": artifact.kind,
					},
					icon(isDesignArtifact(artifact) ? "palette" : "file"),
					h("span", { class: "workbench-artifact-chip-title" }, artifact.title),
					h("span", { class: "workbench-artifact-chip-kind" }, artifactKindLabel(artifact.kind)),
				),
			),
		);
	}

	#renderOptionGroups(session: SurfaceSession): HTMLElement | null {
		const groups = groupSessionChanges(session.changes).flatMap((entry) =>
			entry.kind === "option_group" ? [entry.group] : [],
		);
		if (groups.length === 0) return null;
		const running = isRunningSession(session);
		const store = this.#host.store;
		return h(
			"div",
			{ class: "workbench-option-groups" },
			...groups.map((group) => {
				const busy = Boolean(store.state.busy[`option-group:${optionGroupId(session.id, group.key)}`]);
				return h(
					"section",
					{ class: "workbench-question-card" },
					h("p", { class: "workbench-question-text" }, group.title),
					h(
						"div",
						{ class: "workbench-option-list" },
						...group.options.map((option) =>
							h(
								"button",
								{
									type: "button",
									class: "workbench-option",
									disabled: busy || running,
									"data-act": "choose-option",
									"data-session": session.id,
									"data-change": option.id,
								},
								h("strong", null, option.title),
								option.summary ? h("span", null, option.summary) : null,
							),
						),
					),
				);
			}),
		);
	}

	#drawPanel(
		surface: SurfaceSummary,
		workspace: SurfaceWorkspace | undefined,
		selected: SurfaceSession | undefined,
	): void {
		const open = this.#panelOpen && Boolean(selected);
		this.#panel.hidden = !open;
		if (!open || !selected) {
			this.#door.clear();
			this.#parkLiveMount();
			this.#disposeArtifactFrame();
			this.#previewKey = "";
			this.#designPaneKey = "";
			this.#filePaneKey = "";
			return;
		}
		this.#applyPanelWidth(false);
		const artifacts = selected.artifacts ?? [];
		const designs = artifacts.filter(isDesignArtifact);
		const files = artifacts.filter(isFileArtifact);

		if (this.#selectedDesignId && !designs.some((item) => item.id === this.#selectedDesignId)) {
			this.#selectedDesignId = null;
		}
		if (!this.#selectedDesignId && designs.length > 0) this.#selectedDesignId = designs[0]!.id;
		if (this.#selectedFileId && !files.some((item) => item.id === this.#selectedFileId)) {
			this.#selectedFileId = null;
		}
		if (!this.#selectedFileId && files.length > 0) this.#selectedFileId = files[0]!.id;

		this.#previewPane.hidden = this.#panelTab !== "browser";
		this.#designPane.hidden = this.#panelTab !== "design";
		this.#filesPane.hidden = this.#panelTab !== "files";

		if (this.#panelTab === "browser") {
			this.#drawPreviewPane(surface, workspace, selected);
		} else {
			this.#door.clear();
			this.#parkLiveMount();
			this.#previewKey = "";
		}
		if (this.#panelTab === "design") {
			this.#drawArtifactPane(this.#designPane, designs, this.#selectedDesignId, "design");
		} else if (this.#artifactFrames.has("design")) {
			this.#disposeArtifactFrame("design");
			this.#designPane.replaceChildren();
			this.#designPaneKey = "";
		}
		if (this.#panelTab === "files") {
			this.#drawArtifactPane(this.#filesPane, files, this.#selectedFileId, "files");
		} else if (this.#artifactFrames.has("files")) {
			this.#disposeArtifactFrame("files");
			this.#filesPane.replaceChildren();
			this.#filePaneKey = "";
		}
	}

	#panelClose(): HTMLElement {
		return h(
			"button",
			{
				type: "button",
				class: "workbench-icon-btn",
				title: t("Close side panel"),
				"aria-label": t("Close side panel"),
				"data-act": "close-panel",
			},
			icon("close"),
		);
	}

	#drawPreviewPane(surface: SurfaceSummary, workspace: SurfaceWorkspace | undefined, selected: SurfaceSession): void {
		const store = this.#host.store;
		const preview = workspace?.previewState;
		const primary = preview?.primary;
		const route = primary?.activeRoute || "/";
		if (document.activeElement !== this.#routeInput && route !== this.#lastSyncedRoute) {
			this.#lastSyncedRoute = route;
			this.#routeInput.value = route;
		}

		const scope = this.#browserScope;
		const previewMatches = this.#previewMatchesSelection(preview, selected);
		const showDoor = Boolean(scope === "session" && primary && primary.status !== "live_baseline" && previewMatches);
		const liveHref = safeExternalUrl(surface.liveUrl);
		const pendingTrackChanges = expectedTrackPreviewChangeIds(selected).length;
		const syncingPreview = Boolean(store.state.busy[`track-preview:${surface.id}`]);
		const previewKey = JSON.stringify([
			surface.id,
			selected.id,
			scope,
			this.#previewDevice,
			liveHref,
			showDoor,
			previewMatches,
			pendingTrackChanges,
			primary?.previewId ?? null,
			primary?.status ?? "none",
			primary?.activeRoute ?? "/",
			primary?.memberPass ?? null,
			primary?.doorActionUrl ?? null,
			primary?.errorDetail ?? null,
			primary?.fixing ?? false,
			primary?.kept?.previewId ?? null,
			primary?.kept?.memberPass ?? null,
			primary?.kept?.doorActionUrl ?? null,
			syncingPreview,
		]);
		if (previewKey === this.#previewKey) {
			if (!showDoor && scope === "live") {
				const mounted = this.#drawLiveMount(surface);
				this.#previewEmpty.hidden = mounted;
			}
			return;
		}
		this.#previewKey = previewKey;

		const scopeButton = (value: BrowserScope, label: string) =>
			h(
				"button",
				{
					type: "button",
					class: `workbench-switch-btn${scope === value ? " is-active" : ""}`,
					"aria-pressed": String(scope === value),
					"data-act": "browser-scope",
					"data-scope": value,
				},
				label,
			);
		replace(this.#scopeSwitch, scopeButton("session", t("This session")), scopeButton("live", t("Live")));
		this.#routeInput.hidden = scope === "live";
		replace(
			this.#previewControls,
			h(
				"button",
				{
					type: "button",
					class: `workbench-icon-btn${this.#previewDevice === "desktop" ? " is-active" : ""}`,
					title: t("Desktop width"),
					"aria-label": t("Desktop width"),
					"aria-pressed": String(this.#previewDevice === "desktop"),
					"data-act": "preview-device",
					"data-device": "desktop",
				},
				icon("computer"),
			),
			h(
				"button",
				{
					type: "button",
					class: `workbench-icon-btn${this.#previewDevice === "mobile" ? " is-active" : ""}`,
					title: t("Mobile width"),
					"aria-label": t("Mobile width"),
					"aria-pressed": String(this.#previewDevice === "mobile"),
					"data-act": "preview-device",
					"data-device": "mobile",
				},
				h("span", { class: "surface-phone-icon", "aria-hidden": "true" }),
			),
			h(
				"button",
				{
					type: "button",
					class: "workbench-icon-btn",
					title: t("Refresh preview"),
					"aria-label": t("Refresh preview"),
					"data-act": "refresh-preview",
				},
				icon("reload"),
			),
			liveHref
				? h(
						"a",
						{
							class: "workbench-icon-btn",
							href: liveHref,
							target: "_blank",
							rel: "noopener noreferrer",
							title: t("Open live app"),
							"aria-label": t("Open live app"),
						},
						icon("external"),
					)
				: null,
			this.#panelClose(),
		);

		this.#previewViewport.dataset.device = this.#previewDevice;
		if (showDoor && primary) {
			this.#disposeLiveMount();
			this.#previewEmpty.hidden = true;
			this.#door.el.hidden = false;
			this.#door.sync(primary, surface.title);
			this.#door.setIdentityTokens(store.companyIdentityTokens());
			return;
		}
		this.#door.clear();
		this.#door.el.hidden = true;
		if (scope === "live") {
			const mounted = this.#drawLiveMount(surface);
			this.#previewEmpty.hidden = mounted;
			if (!mounted) {
				replace(
					this.#previewEmpty,
					h("p", null, t("This app is not live yet.")),
					liveHref
						? h(
								"a",
								{ class: "btn btn-small", href: liveHref, target: "_blank", rel: "noopener noreferrer" },
								icon("external"),
								h("span", null, t("Open live app")),
							)
						: null,
				);
			}
			return;
		}
		this.#parkLiveMount();
		this.#previewEmpty.hidden = false;
		replace(
			this.#previewEmpty,
			pendingTrackChanges > 0
				? [
						h("span", { class: "surface-state is-running", "aria-hidden": "true" }),
						h("p", null, t("Getting this session's version ready…")),
					]
				: [
						h("p", null, t("This session has nothing to try yet.")),
						h(
							"button",
							{ type: "button", class: "btn btn-small", "data-act": "browser-scope", "data-scope": "live" },
							t("See live"),
						),
					],
		);
	}

	#previewMatchesSelection(preview: SurfacePreviewCompositionState | undefined, selected: SurfaceSession): boolean {
		if (!preview || preview.primary.status === "live_baseline") return false;
		if (preview.previewScope === "track") return preview.selectedSessionId === selected.id;
		if (preview.previewScope === "explicit") return false;
		return preview.selectedSessionId == null || preview.selectedSessionId === selected.id;
	}

	#syncPreviewToSelection(surface: SurfaceSummary, sessionId: string): void {
		const store = this.#host.store;
		const workspace = store.workspace(surface.id);
		const preview = workspace?.previewState;
		if (!preview) return;
		const route = this.#routeInput.value.trim() || preview.primary.activeRoute || "/";
		const selected = this.#findSession(workspace, sessionId);
		const toggledMismatch =
			preview.previewScope === "track" &&
			preview.selectedSessionId === sessionId &&
			selected !== undefined &&
			!sameIdSet(expectedTrackPreviewChangeIds(selected), preview.primary.toggledChangeIds);
		const needsSync =
			preview.previewScope === "explicit" ||
			toggledMismatch ||
			preview.selectedSessionId !== sessionId ||
			preview.previewScope !== "track";
		if (needsSync) {
			void store.selectTrackPreview(surface.id, { sessionId, activeRoute: route });
		}
	}

	#drawArtifactPane(
		container: HTMLElement,
		items: readonly SurfaceSessionArtifact[],
		selectedId: string | null,
		group: "design" | "files",
	): void {
		const close = this.#panelClose();
		if (items.length === 0) {
			const emptyKey = `empty:${group}`;
			if ((group === "design" ? this.#designPaneKey : this.#filePaneKey) === emptyKey) return;
			this.#disposeArtifactFrame(group);
			if (group === "design") this.#designPaneKey = emptyKey;
			else this.#filePaneKey = emptyKey;
			replace(
				container,
				h("div", { class: "workbench-artifact-head" }, h("span", { class: "workbench-sheet-gap" }), close),
				h(
					"div",
					{ class: "workbench-pane-empty" },
					h(
						"p",
						null,
						group === "design"
							? t("No designs in this session yet. Ask for a sketch of the screen.")
							: t("No files in this session yet. Ask for a plan or a checklist."),
					),
				),
			);
			return;
		}
		const current = items.find((item) => item.id === selectedId) ?? items[0]!;
		const store = this.#host.store;
		const cached = store.state.sessionArtifacts[current.id];
		const loading = Boolean(store.state.loadingArtifacts[current.id]);
		const failedRev = store.state.failedArtifacts[current.id];
		const loadFailed = failedRev !== undefined && failedRev >= current.revision;
		const resolved =
			cached &&
			cached.revision >= current.revision &&
			(cached.contentText !== null || cached.contentFormat === "image_ref")
				? cached
				: current;
		if (resolved.contentText === null && resolved.contentFormat !== "image_ref" && !loading && !loadFailed) {
			void store.loadSessionArtifact(current.id, current.revision);
		}
		const paneKey = JSON.stringify([
			group,
			current.id,
			resolved.revision,
			resolved.title,
			resolved.contentFormat,
			resolved.contentText !== null ? resolved.contentText.length : null,
			resolved.updatedAt,
			loading,
			loadFailed,
			items.map((item) => [item.id, item.title, item.revision]),
		]);
		if ((group === "design" ? this.#designPaneKey : this.#filePaneKey) === paneKey) return;
		if (group === "design") this.#designPaneKey = paneKey;
		else this.#filePaneKey = paneKey;

		const picker =
			items.length > 1
				? h(
						"select",
						{
							class: "workbench-artifact-select",
							"aria-label": group === "design" ? t("Design") : t("Files"),
							"data-group": group,
						},
						...items.map((item) => h("option", { value: item.id, selected: item.id === current.id }, item.title)),
					)
				: h("strong", { class: "workbench-artifact-heading", title: resolved.title }, resolved.title);
		picker.addEventListener("change", () => {
			if (picker instanceof HTMLSelectElement) this.#selectArtifact(group, picker.value);
		});

		const makeHead = (canExpand: boolean): HTMLElement =>
			h(
				"div",
				{ class: "workbench-artifact-head" },
				picker,
				h("span", { class: "workbench-artifact-kind" }, artifactKindLabel(resolved.kind)),
				h("span", { class: "workbench-sheet-gap" }),
				canExpand
					? h(
							"button",
							{
								type: "button",
								class: "workbench-icon-btn",
								title: t("Show {name} large", { name: resolved.title }),
								"aria-label": t("Show {name} large", { name: resolved.title }),
								"data-act": "expand-artifact",
								"data-artifact": current.id,
							},
							icon("expand"),
						)
					: null,
				close,
			);

		const prev = this.#artifactFrames.get(group);
		if (
			(loading || (resolved.contentText === null && !loadFailed)) &&
			resolved.contentFormat === "html" &&
			prev &&
			prev.artifactId === current.id &&
			prev.stage.parentElement === container &&
			prev.frame.frame.parentElement === prev.stage
		) {
			const existingHead = container.querySelector(".workbench-artifact-head");
			const nextHead = makeHead(true);
			if (existingHead) existingHead.replaceWith(nextHead);
			else container.prepend(nextHead);
			return;
		}

		if (!loading && resolved.contentFormat === "html" && resolved.contentText !== null) {
			const framed = framePage(resolved.contentText);
			if (framed !== null) {
				const scriptSignature = htmlScriptSignature(framed);
				const dialogSlot = this.#dialogMockupFrame;
				if (dialogSlot && dialogSlot.artifactId === current.id && framed !== dialogSlot.html) {
					dialogSlot.titleEl.textContent = resolved.title;
					if (
						dialogSlot.frame.canPatch &&
						scriptSignature !== undefined &&
						scriptSignature === dialogSlot.scriptSignature
					) {
						dialogSlot.html = framed;
						dialogSlot.frame.frame.title = resolved.title;
						const liveDialog = dialogSlot.frame;
						void liveDialog.patch({ html: framed });
					} else if (dialogSlot.frame.frame.isConnected) {
						const oldEl = dialogSlot.frame.frame;
						dialogSlot.frame.dispose();
						const replacement = new AppFrame(
							{ html: framed },
							resolved.title,
							"page-preview-frame",
							refuseMockupCall,
							() => {},
						);
						this.#dialogMockupFrame = {
							frame: replacement,
							artifactId: current.id,
							scriptSignature,
							titleEl: dialogSlot.titleEl,
							html: framed,
						};
						oldEl.replaceWith(replacement.frame);
					}
				}
				if (
					prev &&
					prev.artifactId === current.id &&
					prev.stage.parentElement === container &&
					prev.frame.frame.parentElement === prev.stage &&
					prev.frame.canPatch &&
					scriptSignature !== undefined &&
					scriptSignature === prev.scriptSignature
				) {
					const existingHead = container.querySelector(".workbench-artifact-head");
					const nextHead = makeHead(true);
					if (existingHead) existingHead.replaceWith(nextHead);
					else container.prepend(nextHead);
					prev.frame.frame.title = resolved.title;
					if (framed !== prev.html) {
						prev.html = framed;
						const liveFrame = prev.frame;
						const startedAt = performance.now();
						void liveFrame.patch({ html: framed }).then((ok) => {
							if (this.#disposed || this.#artifactFrames.get(group)?.frame !== liveFrame) return;
							if (ok) {
								container.dataset.projectionMode = "patch";
								container.dataset.projectionMs = String(Math.max(0, Math.round(performance.now() - startedAt)));
								return;
							}
							liveFrame.dispose();
							const replacement = new AppFrame(
								{ html: framed },
								resolved.title,
								"workbench-artifact-iframe",
								refuseMockupCall,
								() => {},
							);
							this.#artifactFrames.set(group, {
								frame: replacement,
								stage: prev.stage,
								artifactId: current.id,
								scriptSignature,
								html: framed,
							});
							replace(prev.stage, replacement.frame);
							container.dataset.projectionMode = "mount";
						});
					}
					return;
				}
				this.#disposeArtifactFrame(group);
				const frame = new AppFrame(
					{ html: framed },
					resolved.title,
					"workbench-artifact-iframe",
					refuseMockupCall,
					() => {},
				);
				const stage = h("div", { class: "workbench-artifact-stage" }, frame.frame);
				this.#artifactFrames.set(group, {
					frame,
					stage,
					artifactId: current.id,
					scriptSignature,
					html: framed,
				});
				container.dataset.projectionMode = "mount";
				replace(container, makeHead(true), stage);
				return;
			}
		}

		this.#disposeArtifactFrame(group);
		let canExpand = false;
		let viewer: HTMLElement;
		if (loading) {
			viewer = h("div", { class: "workbench-pane-empty" }, h("p", null, t("Loading…")));
		} else if (resolved.contentFormat === "html" && resolved.contentText !== null) {
			viewer = h(
				"div",
				{ class: "workbench-artifact-unframed" },
				h(
					"p",
					{ class: "workbench-artifact-unframed-note" },
					t("This page can't be shown live, so its source is shown."),
				),
				h("pre", { class: "workbench-artifact-pre" }, resolved.contentText),
			);
		} else if (resolved.contentFormat === "markdown" && resolved.contentText !== null) {
			canExpand = true;
			viewer = h("div", { class: "workbench-artifact-markdown" }, cachedSurfaceMarkdown(resolved.contentText));
		} else if (resolved.contentFormat === "json" && resolved.contentText !== null) {
			canExpand = true;
			viewer = h("pre", { class: "workbench-artifact-pre" }, resolved.contentText);
		} else if (resolved.contentFormat === "image_ref") {
			viewer = h("div", { class: "workbench-pane-empty" }, h("p", null, resolved.summary || resolved.title));
		} else {
			viewer = h(
				"div",
				{ class: "workbench-pane-empty" },
				h("p", null, t("Artifact content is unavailable.")),
				h(
					"button",
					{
						type: "button",
						class: "btn btn-small",
						"data-act": "retry-artifact",
						"data-artifact": current.id,
						"data-revision": String(current.revision),
					},
					t("Retry"),
				),
			);
		}

		replace(container, makeHead(canExpand), h("div", { class: "workbench-artifact-stage" }, viewer));
	}

	#selectArtifact(group: "design" | "files", artifactId: string): void {
		const surface = this.#surface;
		if (!surface) return;
		if (group === "design") this.#selectedDesignId = artifactId;
		else this.#selectedFileId = artifactId;
		const meta = this.#openSession()?.artifacts?.find((item) => item.id === artifactId);
		void this.#host.store.loadSessionArtifact(artifactId, meta?.revision, { force: true });
		this.update(surface);
	}

	#expandArtifact(artifactId: string): void {
		const session = this.#openSession();
		if (!session) return;
		const store = this.#host.store;
		const summary = session.artifacts?.find((item) => item.id === artifactId);
		const cached = store.state.sessionArtifacts[artifactId];
		const artifact =
			cached && (!summary || cached.revision >= summary.revision) && cached.contentText !== null ? cached : summary;
		if (!artifact || artifact.contentText === null) return;
		this.#closeArtifactDialog();
		const titleEl = h("h2", null, artifact.title);
		let body: HTMLElement;
		if (artifact.contentFormat === "html") {
			const framed = framePage(artifact.contentText);
			if (framed === null) return;
			const frame = new AppFrame({ html: framed }, artifact.title, "page-preview-frame", refuseMockupCall, () => {});
			this.#dialogMockupFrame = {
				frame,
				artifactId: artifact.id,
				scriptSignature: htmlScriptSignature(framed),
				titleEl,
				html: framed,
			};
			body = frame.frame;
		} else if (artifact.contentFormat === "markdown") {
			body = h(
				"div",
				{ class: "workbench-artifact-dialog-body workbench-artifact-markdown" },
				cachedSurfaceMarkdown(artifact.contentText),
			);
		} else if (artifact.contentFormat === "json") {
			body = h("pre", { class: "workbench-artifact-dialog-body workbench-artifact-pre" }, artifact.contentText);
		} else {
			return;
		}
		const dialog = new SurfaceDialog(artifact.title, "file-preview-dialog page-preview-dialog", () => {
			if (this.#dialogMockupFrame) {
				this.#dialogMockupFrame.frame.dispose();
				this.#dialogMockupFrame = undefined;
			}
			if (this.#artifactDialog === dialog) this.#artifactDialog = undefined;
		});
		this.#artifactDialog = dialog;
		dialog.content.append(titleEl, body);
		dialog.open();
	}

	#drawToast(): void {
		const undo = this.#host.store.state.undo;
		const key = undo ? `${undo.id}:${undo.pending ? "p" : "r"}:${undo.label}` : "";
		if (key === this.#toastKey) return;
		this.#toastKey = key;
		const label = undo ? undo.label.trim() : "";
		replace(
			this.#toast,
			undo
				? undo.pending
					? h(
							"div",
							{ class: "surface-toast is-pending" },
							h("span", { class: "surface-state is-running", "aria-hidden": "true" }),
							h("span", null, t("Merging “{title}”…", { title: label })),
						)
					: h(
							"div",
							{ class: "surface-toast" },
							icon("check"),
							h("span", null, t("Approved “{title}”", { title: label })),
							h(
								"button",
								{ type: "button", "data-act": "undo" },
								h("span", { class: "surface-ring", "aria-hidden": "true" }),
								t("Undo"),
							),
						)
				: null,
		);
	}

	#syncComposerHeight(): void {
		if (!this.#composerInput.value) this.#composerInput.style.height = "";
		else growToText(this.#composerInput);
	}

	#syncComposerState(selected?: SurfaceSession): void {
		const store = this.#host.store;
		const resolved = selected ?? this.#openSession();
		const canWrite = this.#host.canWrite?.() !== false;
		const running = Boolean(resolved && isWorkingSession(resolved));
		const discarded = resolved?.state === "discarded";
		const needsInput = resolved?.state === "needs_input";
		const completed = resolved?.state === "completed";
		const busy = Boolean(resolved && store.state.busy[`reply:${resolved.id}`]);
		const stopBusy = Boolean(resolved && store.state.busy[`stop-turn:${resolved.id}`]);
		const length = surfaceMessageLength(this.#composerInput.value);
		const textReady = this.#composerInput.value.trim().length > 0 && !length.tooLong && !this.#images.problem;

		this.#composerLength.textContent = length.note;
		this.#composerLength.classList.toggle("is-over", length.tooLong);
		if (length.tooLong) {
			this.#composerLength.setAttribute("role", "status");
			this.#composerInput.setAttribute("aria-invalid", "true");
		} else {
			this.#composerLength.removeAttribute("role");
			this.#composerInput.removeAttribute("aria-invalid");
		}
		this.#composerInput.disabled = !canWrite || Boolean(discarded);
		this.#images.setDisabled(this.#composerInput.disabled || running);
		this.#composerInput.placeholder = !resolved
			? t("Describe a change…")
			: running
				? resolved.pendingSteer
					? t("Guidance queued for next turn…")
					: t("Send guidance while working…")
				: discarded
					? t("This session was discarded. Start a new one from the sessions page.")
					: needsInput
						? t("Answer or reply…")
						: completed
							? t("Ask for a follow-up change…")
							: t("Reply…");
		if (!this.#composerInput.value) this.#composerInput.style.height = "";

		if (running && resolved) {
			replace(
				this.#composerAction,
				h(
					"button",
					{
						type: "submit",
						class: `surface-send workbench-send${textReady && !busy && canWrite ? " is-ready" : ""}`,
						disabled: !textReady || busy || !canWrite,
						"aria-label": t("Queue guidance"),
						title: t("Queue guidance for the next turn"),
					},
					icon("send"),
				),
				h(
					"button",
					{
						type: "button",
						class: "btn btn-small btn-danger workbench-composer-stop",
						disabled: stopBusy,
						"data-act": "stop-turn",
						"data-session": resolved.id,
					},
					icon("stop"),
					h("span", null, stopBusy ? t("Stopping…") : t("Stop")),
				),
			);
		} else {
			replace(
				this.#composerAction,
				h(
					"button",
					{
						type: "submit",
						class: `surface-send workbench-send${textReady && !busy && canWrite && !discarded ? " is-ready" : ""}`,
						disabled: !textReady || busy || !canWrite || Boolean(discarded),
						"aria-label": resolved ? t("Send reply") : t("Start session"),
					},
					icon("send"),
				),
			);
		}
	}

	async #submitComposer(): Promise<void> {
		const surface = this.#surface;
		const text = this.#composerInput.value.trim();
		if (!surface || !text || this.#composerInput.disabled || this.#images.problem) return;
		if (surfaceMessageLength(text).tooLong) return;
		const store = this.#host.store;
		const surfaceId = surface.id;
		const selectedId = store.selectedTrackOf(surfaceId);
		const selectedSession = selectedId ? store.session(selectedId) : undefined;
		const runningSteer = Boolean(selectedSession && isWorkingSession(selectedSession));
		const files = this.#images.files;
		const context = this.#composerContext;
		this.#composerInput.value = "";
		this.#syncComposerHeight();
		this.#images.set([]);
		this.#syncComposerState();

		const sent = selectedId
			? runningSteer
				? await store.reply(selectedId, text, files, undefined, true, "queue")
				: await store.reply(selectedId, text, files)
			: Boolean(await store.startSession(surfaceId, text, { previewBaseChangeIds: [] }, files));
		if (!sent) {
			if (!this.#isActiveSurface(surfaceId) || context !== this.#composerContext) {
				if (!this.#disposed && this.#surface?.id === surfaceId && !this.#drafts.has(context)) {
					this.#drafts.set(context, { text, files });
				}
				return;
			}
			if (!this.#composerInput.value) {
				this.#composerInput.value = text;
				this.#syncComposerHeight();
			}
			if (!this.#images.files.length) this.#images.set(files);
			this.#syncComposerState();
		}
	}

	async #navigatePreviewRoute(): Promise<void> {
		const surface = this.#surface;
		if (!surface) return;
		const raw = this.#routeInput.value.trim();
		const activeRoute = raw.startsWith("/") ? raw : `/${raw}`;
		this.#routeInput.value = activeRoute;
		this.#lastSyncedRoute = activeRoute;
		const sessionId = this.#host.store.selectedTrackOf(surface.id);
		if (sessionId) await this.#host.store.selectTrackPreview(surface.id, { sessionId, activeRoute });
	}

	#openPanel(tab: WorkbenchPanelTab): void {
		this.#panelOpen = true;
		this.#panelTab = tab;
	}

	async #onClick(event: MouseEvent): Promise<void> {
		const target = (event.target as Element).closest<HTMLElement>("[data-act]");
		if (!target || !this.el.contains(target)) return;
		const surface = this.#surface;
		if (!surface) return;
		const store = this.#host.store;
		const { act } = target.dataset;

		switch (act) {
			case "address":
				this.#address.toggle(event.detail === 0);
				return;
			case "open-source":
				this.#address.openSource(event.detail === 0, target);
				return;
			case "open-publish":
				openPublishSheet(store, surface);
				return;
			case "fix-publish": {
				if (
					this.#fixingPublishSurfaces.has(surface.id) ||
					this.#host.canWrite?.() === false ||
					surface.publishBeingFixed === true ||
					this.#hasActivePublishFix(surface) ||
					!this.#isPublishFailureFixable(surface)
				) {
					return;
				}
				const surfaceId = surface.id;
				const errorSnapshot = surface.lastPublishError ?? "";
				this.#fixingPublishSurfaces.add(surfaceId);
				this.#drawBanner(surface);
				const detail = publishFailureDetail(surface.lastPublishError) ?? surface.lastPublishError?.trim() ?? "";
				const prompt = detail
					? `Fix the publish build error so this app builds and publishes cleanly:\n\n${detail}`
					: "Investigate and fix the last publish build failure so this app builds and publishes cleanly.";
				try {
					const created = await store.startSession(surfaceId, prompt, { previewBaseChangeIds: [] });
					if (created) {
						this.#publishFixSession.set(surfaceId, { error: errorSnapshot, sessionId: created.id });
					}
				} finally {
					this.#fixingPublishSurfaces.delete(surfaceId);
					if (this.#isActiveSurface(surfaceId)) this.#drawBanner(this.#surface!);
				}
				return;
			}
			case "try-live":
				if (!this.#openSession()) this.#resetPreviewToLive(surface);
				store.setMode("live");
				this.#options.onFullPreview?.();
				return;
			case "open-session": {
				const sessionId = target.dataset.session;
				if (!sessionId || event.detail > 1) return;
				store.selectTrack(surface.id, sessionId);
				this.update(surface);
				this.#sheetHead.querySelector<HTMLElement>('[data-act="close-session"]')?.focus({ preventScroll: true });
				return;
			}
			case "toggle-combine-track": {
				const sessionId = target.dataset.session;
				if (!sessionId) return;
				const checked = target instanceof HTMLInputElement ? target.checked : !this.#combineSelected.has(sessionId);
				if (checked) this.#combineSelected.add(sessionId);
				else this.#combineSelected.delete(sessionId);
				this.#disarm();
				this.update(surface);
				return;
			}
			case "combine-clear":
				this.#combineSelected.clear();
				this.#disarm();
				this.update(surface);
				return;
			case "combine-preview": {
				const ids = [...this.#combineSelected];
				if (ids.length < 2) return;
				const result = await store.combineTracks(surface.id, ids, false);
				if (!result || !this.#isActiveSurface(surface.id)) return;
				store.setMode("preview");
				this.#options.onFullPreview?.();
				return;
			}
			case "combine-reconcile": {
				const workspace = store.workspace(surface.id);
				const changeIds = (workspace?.activeSessions ?? [])
					.filter((session) => this.#combineSelected.has(session.id))
					.flatMap((session) =>
						session.changes
							.filter((change) => change.status === "staged" || change.status === "conflicted")
							.map((change) => change.id),
					);
				if (changeIds.length < 2) return;
				const reconciled = await store.reconcileChanges(surface.id, changeIds);
				if (!this.#isActiveSurface(surface.id)) return;
				if (reconciled) this.#combineSelected.clear();
				this.update(this.#surface!);
				return;
			}
			case "combine-ship": {
				const ids = [...this.#combineSelected];
				if (ids.length < 2 || event.detail > 1 || !this.#arm("combine-ship")) return;
				const result = await store.combineTracks(surface.id, ids, true);
				if (!this.#isActiveSurface(surface.id)) return;
				if (result) this.#combineSelected.clear();
				this.update(this.#surface!);
				return;
			}
			case "close-session":
				this.#closeSession(surface);
				this.update(surface);
				this.focus();
				return;
			case "panel": {
				const tab = target.dataset.tab as WorkbenchPanelTab | undefined;
				if (!tab) return;
				if (this.#panelOpen && this.#panelTab === tab) this.#panelOpen = false;
				else this.#openPanel(tab);
				this.update(surface);
				return;
			}
			case "close-panel":
				this.#panelOpen = false;
				this.update(surface);
				return;
			case "try-here":
				if (this.#showsSessionBrowser()) {
					this.#panelOpen = false;
				} else {
					this.#openPanel("browser");
					this.#browserScope = "session";
					this.#lastInitialTrackSyncKey = "";
				}
				this.update(surface);
				return;
			case "browser-scope": {
				this.#browserScope = target.dataset.scope === "live" ? "live" : "session";
				this.#lastInitialTrackSyncKey = "";
				this.#lastTrackAutoSyncKey = "";
				this.update(surface);
				return;
			}
			case "preview-device": {
				const device = target.dataset.device === "mobile" ? "mobile" : "desktop";
				this.#previewDevice = device;
				this.#previewDevicePinned = true;
				this.update(surface);
				return;
			}
			case "refresh-preview":
				this.#door.resetRetryState();
				this.#lastTrackAutoSyncKey = "";
				this.#lastInitialTrackSyncKey = "";
				await store.retryPreview(surface.id, { keepExplicitCombine: false });
				return;
			case "stop-turn": {
				const sessionId = target.dataset.session;
				if (!sessionId) return;
				await store.stopSessionTurn(sessionId);
				if (!this.#isActiveSurface(surface.id)) return;
				this.update(this.#surface!);
				return;
			}
			case "retry-track": {
				const sessionId = target.dataset.session;
				if (!sessionId) return;
				await store.retrySession(sessionId);
				return;
			}
			case "approve-session": {
				const sessionId = target.dataset.session;
				if (!sessionId || event.detail > 1 || !this.#arm(`approve:${sessionId}`)) return;
				await store.shipTrack(sessionId, surface.autoPublish);
				if (!this.#isActiveSurface(surface.id)) return;
				this.update(this.#surface!);
				return;
			}
			case "discard-track": {
				const sessionId = target.dataset.session;
				if (!sessionId) return;
				const session = store.session(sessionId);
				const message = session
					? t("This will discard “{title}” and remove its unmerged changes.", {
							title: formatTrackTitle(session),
						})
					: t("This will discard the track and remove its unmerged changes.");
				const choice = await confirmDiscardDialog(message, t("Discard"), this.#lifetime.signal);
				if (!choice.confirmed || !this.#isActiveSurface(surface.id)) return;
				const discardOpts =
					choice.category || choice.reason
						? {
								...(choice.category ? { category: choice.category } : {}),
								...(choice.reason ? { reason: choice.reason } : {}),
							}
						: undefined;
				if (await store.discardSession(sessionId, discardOpts)) {
					if (!this.#isActiveSurface(surface.id)) return;
					const current = this.#surface!;
					this.#closeSession(current);
					this.update(current);
				}
				return;
			}
			case "answer-option": {
				const sessionId = target.dataset.session;
				const option = target.dataset.option;
				if (!sessionId || !option) return;
				await store.reply(sessionId, option);
				return;
			}
			case "open-artifact": {
				const artifactId = target.dataset.artifact;
				if (!artifactId) return;
				const design = target.dataset.kind === "mockup";
				this.#openPanel(design ? "design" : "files");
				this.#selectArtifact(design ? "design" : "files", artifactId);
				return;
			}
			case "retry-artifact": {
				const artifactId = target.dataset.artifact;
				if (!artifactId) return;
				const parsedRev = Number(target.dataset.revision);
				const expectedRevision = Number.isFinite(parsedRev) && parsedRev >= 1 ? parsedRev : undefined;
				void store.loadSessionArtifact(artifactId, expectedRevision, { force: true });
				this.update(surface);
				return;
			}
			case "expand-artifact": {
				const artifactId = target.dataset.artifact;
				if (!artifactId) return;
				this.#expandArtifact(artifactId);
				return;
			}
			case "choose-option": {
				const sessionId = target.dataset.session;
				const changeId = target.dataset.change;
				if (!sessionId || !changeId) return;
				await store.chooseOption(sessionId, changeId);
				return;
			}
			case "undo":
				await store.undo();
				return;
			case "dismiss-error":
				store.clearError();
				return;
		}
	}
}
