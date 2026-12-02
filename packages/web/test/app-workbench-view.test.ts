// @vitest-environment jsdom
import type {
	SurfaceCombineTracksResult,
	SurfacePreviewCompositionState,
	SurfaceSession,
	SurfaceSessionArtifact,
} from "@qorpera/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isAppWorkbenchSurface } from "../src/app/surface-kinds.ts";
import { SITE_DOOR_PASS, SITE_DOOR_READY, SITE_DOOR_SHOWN } from "../src/app/views/site-view.ts";
import { SurfaceRail } from "../src/app/views/surface-rail.ts";
import { SurfaceView } from "../src/app/views/surface-view.ts";
import { PAGE_CONTENT, PAGE_FRAME_URL, PAGE_READY } from "../src/ui/page-frame.ts";
import {
	CHANGES,
	COMPANY,
	change,
	fakeClient,
	fakeSiteHosting,
	MESSAGE_IDS,
	PREVIEW_IDS,
	SESSION,
	SURFACE,
	session,
	sessionMessage,
	storeWith,
	summary,
	VALID_PASS,
	workspace,
} from "./surface-fixtures.ts";

const SESSION_2 = "33333333-3333-4333-8333-333333333334";
const ARTIFACT_MOCKUP = "88888888-8888-4888-8888-888888888881";
const ARTIFACT_PLAN = "88888888-8888-4888-8888-888888888882";
const HOSTED_SITE = "99999999-9999-4999-8999-999999999991";

function flush(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

function appSummary(overrides: Parameters<typeof summary>[0] = {}) {
	return summary({
		id: SURFACE,
		slug: "web-app",
		title: "Web App",
		kind: "web_app",
		icon: "spark",
		sourceKind: "code_repo",
		repositoryKey: "qorpera/qorpera-base",
		repositorySubpath: "packages/web",
		defaultBranch: "master",
		siteSlug: "stifteren-web-app",
		liveUrl: "https://stifteren-web-app.qorpera.site/",
		activeSessionCount: 2,
		pendingChangeCount: 2,
		needsAttentionCount: 1,
		...overrides,
	});
}

function mockupArtifact(overrides: Partial<SurfaceSessionArtifact> = {}): SurfaceSessionArtifact {
	return {
		id: ARTIFACT_MOCKUP,
		sessionId: SESSION,
		surfaceId: SURFACE,
		kind: "mockup",
		artifactKey: "nav-redesign",
		title: "Sidebar Redesign Mockup",
		summary: "Three-pane navigation layout",
		contentFormat: "html",
		contentText: null,
		imageRef: null,
		changeId: null,
		revision: 2,
		createdByKind: "agent",
		createdByUserId: null,
		createdAt: "2026-11-27T10:00:00Z",
		updatedAt: "2026-11-27T10:05:00Z",
		...overrides,
	};
}

function planArtifact(overrides: Partial<SurfaceSessionArtifact> = {}): SurfaceSessionArtifact {
	return {
		id: ARTIFACT_PLAN,
		sessionId: SESSION,
		surfaceId: SURFACE,
		kind: "plan",
		artifactKey: "rollout-plan",
		title: "Migration Plan",
		summary: "Step-by-step rollout checklist",
		contentFormat: "markdown",
		contentText: null,
		imageRef: null,
		changeId: null,
		revision: 1,
		createdByKind: "agent",
		createdByUserId: null,
		createdAt: "2026-11-27T10:00:00Z",
		updatedAt: "2026-11-27T10:02:00Z",
		...overrides,
	};
}

describe("AppWorkbenchView", () => {
	const { showModal: originalShowModal, show: originalShow, close: originalClose } = HTMLDialogElement.prototype;

	beforeEach(() => {
		HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
			this.setAttribute("open", "");
		};
		HTMLDialogElement.prototype.show = HTMLDialogElement.prototype.showModal;
		HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
			this.removeAttribute("open");
		};
	});

	afterEach(() => {
		document.body.replaceChildren();
		localStorage.clear();
		HTMLDialogElement.prototype.showModal = originalShowModal;
		HTMLDialogElement.prototype.show = originalShow;
		HTMLDialogElement.prototype.close = originalClose;
		vi.restoreAllMocks();
	});

	it("mounts AppWorkbenchView only for code_repo app surfaces and leaves website, studio, and ops unchanged", async () => {
		const webApp = appSummary();
		const website = summary({ id: "22222222-2222-4222-8222-222222222223", slug: "website", kind: "website" });
		const studio = summary({
			id: "22222222-2222-4222-8222-222222222224",
			slug: "identity",
			kind: "identity",
			archetype: "studio",
			sourceKind: "folder",
			repositoryKey: null,
		});
		const ops = summary({
			id: "22222222-2222-4222-8222-222222222225",
			slug: "inbox",
			kind: "inbox",
			archetype: "ops",
			sourceKind: "native_ops",
			repositoryKey: null,
		});
		expect(isAppWorkbenchSurface(webApp, { kind: "web_app" })).toBe(true);
		expect(isAppWorkbenchSurface(webApp, { kind: "mobile_app" })).toBe(true);
		expect(isAppWorkbenchSurface(webApp, { kind: "desktop_app" })).toBe(true);
		expect(isAppWorkbenchSurface({ ...webApp, id: "local-phone-app" }, { kind: "mobile_app" })).toBe(false);
		expect(isAppWorkbenchSurface(website, { kind: "website" })).toBe(false);
		expect(isAppWorkbenchSurface(studio, { kind: "identity" })).toBe(false);
		expect(isAppWorkbenchSurface(ops, { kind: "inbox" })).toBe(false);

		const setPreviewSelection = vi.fn();
		const trackA = session(["staged"], { id: SESSION, surfaceId: webApp.id, title: "Auth refactor" });
		const trackB = session(["staged"], {
			id: SESSION_2,
			surfaceId: webApp.id,
			title: "Billing webhook",
			changes: [
				change(CHANGES[1], 1, "staged", { sessionId: SESSION_2, surfaceId: webApp.id, title: "Add webhook" }),
			],
		});
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [webApp, website]),
			getSurfaceWorkspace: vi.fn(async (id: string) =>
				id === webApp.id ? workspace([trackA, trackB], { surface: webApp }) : workspace([], { surface: website }),
			),
			setPreviewSelection,
		});
		const store = storeWith(client);
		await store.load();

		const appView = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "web-app");
		document.body.append(appView.el);
		for (let i = 0; i < 3; i++) {
			await flush();
			appView.update();
		}
		expect(appView.el.classList.contains("is-workbench")).toBe(true);
		expect(appView.el.querySelector(".workbench")).not.toBeNull();
		expect(appView.el.querySelectorAll(".workbench-track-item").length).toBe(2);
		expect(setPreviewSelection).not.toHaveBeenCalled();

		const siteView = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "website");
		document.body.append(siteView.el);
		for (let i = 0; i < 3; i++) {
			await flush();
			siteView.update();
		}
		expect(siteView.el.classList.contains("is-workbench")).toBe(false);
		expect(siteView.el.querySelector(".workbench")).toBeNull();

		const rail = new SurfaceRail(store, COMPANY, new AbortController().signal);
		document.body.append(rail.el);
		rail.update("website");
		const appRow = rail.el.querySelector<HTMLElement>('.rail-surface[data-surface-slug="web-app"]')!;
		const siteRow = rail.el.querySelector<HTMLElement>('.rail-surface[data-surface-slug="website"]')!;
		expect(appRow.querySelector(".visually-hidden")?.textContent).toContain("Needs your attention");
		expect(siteRow.querySelector(".visually-hidden")?.textContent ?? "").not.toContain("Needs your attention");

		appView.dispose();
		siteView.dispose();
		store.dispose();
	});

	it("starts isolated tracks with empty previewBaseChangeIds, stops running turns non-destructively, and answers questions", async () => {
		const webApp = appSummary();
		let trackA: SurfaceSession = session(["staged"], {
			id: SESSION,
			surfaceId: webApp.id,
			title: "Auth flow",
			state: "running",
			currentActivity: "Updating session middleware",
			progressSteps: [
				{ id: "s1", label: "Inspect middleware", status: "done" },
				{ id: "s2", label: "Add cookie check", status: "in_progress" },
			],
			checksSummary: {
				status: "passed",
				summary: "All 12 tests passed",
				commands: [{ name: "vitest", status: "passed", durationMs: 1400 }],
			},
			externalPr: {
				provider: "github",
				repository: "qorpera/qorpera-base",
				number: 42,
				url: "https://github.com/qorpera/qorpera-base/pull/42",
				state: "open",
			},
		});
		const trackB: SurfaceSession = session(["staged"], {
			id: SESSION_2,
			surfaceId: webApp.id,
			title: "Design polish",
			state: "needs_input",
			question: { text: "Which sidebar width?", options: ["Compact (240px)", "Roomy (300px)"] },
			changes: [
				change(CHANGES[1], 1, "staged", { sessionId: SESSION_2, surfaceId: webApp.id, title: "Adjust layout" }),
			],
		});
		const createdTrack: SurfaceSession = session([], {
			id: "33333333-3333-4333-8333-333333333335",
			surfaceId: webApp.id,
			title: "Export CSV",
			prompt: "Add CSV export to orders",
			state: "queued",
			changes: [],
			openChangeCount: 0,
			messages: [sessionMessage(MESSAGE_IDS[2], "member", "Add CSV export to orders")],
		});

		let activeSessions: SurfaceSession[] = [trackA, trackB];
		const startSurfaceSession = vi.fn(async () => {
			activeSessions = [...activeSessions, createdTrack];
			return createdTrack;
		});
		const cancelSurfaceSessionTurn = vi.fn(async () => {
			trackA = { ...trackA, state: "ready", currentActivity: null };
			activeSessions = activeSessions.map((item) => (item.id === trackA.id ? trackA : item));
			return trackA;
		});
		const replySurfaceSession = vi.fn(async (id: string, text: string) => ({
			...(id === SESSION_2 ? trackB : trackA),
			state: "queued" as const,
			question: null,
			messages: [
				...(id === SESSION_2 ? trackB.messages : trackA.messages),
				sessionMessage(MESSAGE_IDS[3], "member", text),
			],
		}));

		const client = fakeClient({
			listSurfaces: vi.fn(async () => [webApp]),
			getSurfaceWorkspace: vi.fn(async () => workspace(activeSessions, { surface: webApp })),
			startSurfaceSession,
			cancelSurfaceSessionTurn,
			replySurfaceSession,
		});
		const store = storeWith(client);
		await store.load();
		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "web-app");
		document.body.append(view.el);
		for (let i = 0; i < 3; i++) {
			await flush();
			view.update();
		}

		expect(view.el.textContent).toContain("Updating session middleware");
		expect(view.el.textContent).toContain("Add cookie check");
		expect(view.el.textContent).toContain("Checks passed");
		const threadScroll = view.el.querySelector<HTMLElement>(".workbench-thread-scroll")!;
		expect(threadScroll.children[0]?.className).toBe("workbench-messages");
		expect(threadScroll.children[1]?.className).toBe("workbench-progress-slot");
		Object.defineProperty(threadScroll, "scrollHeight", {
			configurable: true,
			get: () =>
				600 +
				(threadScroll.textContent?.includes("Running verification checks") ? 80 : 0) +
				(threadScroll.textContent?.includes("Preparing final summary") ? 140 : 0),
		});
		Object.defineProperty(threadScroll, "clientHeight", { configurable: true, value: 300 });
		threadScroll.scrollTop = 260;
		trackA = { ...trackA, currentActivity: "Running verification checks" };
		activeSessions = activeSessions.map((item) => (item.id === trackA.id ? trackA : item));
		await store.refreshWorkspace(SURFACE);
		view.update();
		expect(view.el.textContent).toContain("Running verification checks");
		expect(threadScroll.scrollTop).toBe(680);

		threadScroll.scrollTop = 40;
		trackA = { ...trackA, currentActivity: "Preparing final summary" };
		activeSessions = activeSessions.map((item) => (item.id === trackA.id ? trackA : item));
		await store.refreshWorkspace(SURFACE);
		view.update();
		expect(view.el.textContent).toContain("Preparing final summary");
		expect(threadScroll.scrollTop).toBe(40);

		expect(view.el.querySelector<HTMLAnchorElement>(".workbench-pr-link")?.href).toBe(
			"https://github.com/qorpera/qorpera-base/pull/42",
		);
		expect(view.el.querySelectorAll('[data-act="stop-turn"]').length).toBe(1);
		const runningInput = view.el.querySelector<HTMLTextAreaElement>(".workbench-composer-input")!;
		expect(runningInput.rows).toBe(1);
		expect(runningInput.placeholder).toBe("Working…");

		view.el.querySelector<HTMLButtonElement>('[data-act="stop-turn"]')!.click();
		await flush();
		view.update();
		expect(cancelSurfaceSessionTurn).toHaveBeenCalledWith(SESSION);
		expect(view.el.querySelector('[data-act="stop-turn"]')).toBeNull();

		view.el.querySelector<HTMLButtonElement>(`[data-act="select-track"][data-session="${SESSION_2}"]`)!.click();
		view.update();
		expect(view.el.querySelector(".workbench-track-head .workbench-pill")?.textContent).toBe("Needs input");
		expect(view.el.querySelector<HTMLElement>(".workbench-progress-slot")!.hidden).toBe(true);
		expect(view.el.querySelector('[data-act="stop-turn"]')).toBeNull();
		const questionInput = view.el.querySelector<HTMLTextAreaElement>(".workbench-composer-input")!;
		expect(questionInput.disabled).toBe(false);
		expect(questionInput.placeholder).toBe("Answer or reply…");
		expect(view.el.textContent).toContain("Which sidebar width?");
		view.el.querySelector<HTMLButtonElement>('[data-act="answer-option"][data-option="Compact (240px)"]')!.click();
		await flush();
		expect(replySurfaceSession).toHaveBeenCalledWith(SESSION_2, "Compact (240px)");

		view.el.querySelector<HTMLButtonElement>('[data-act="new-track"]')!.click();
		view.update();
		expect(view.el.textContent).toContain("Start a new update track");
		const input = view.el.querySelector<HTMLTextAreaElement>(".workbench-composer-input")!;
		input.value = "Add CSV export to orders";
		input.dispatchEvent(new Event("input"));
		view.el
			.querySelector<HTMLFormElement>(".workbench-composer")!
			.dispatchEvent(new Event("submit", { cancelable: true }));
		await flush();
		expect(startSurfaceSession).toHaveBeenCalledWith(
			SURFACE,
			"Add CSV export to orders",
			expect.objectContaining({ previewBaseChangeIds: [] }),
		);
		expect(store.selectedTrackOf(SURFACE)).toBe(createdTrack.id);

		view.dispose();
		store.dispose();
	});

	it("lazy-loads mockups in a strict sandboxed iframe, renders markdown plans, previews isolated tracks, combines tracks, and ships tracks", async () => {
		const webApp = appSummary();
		const trackA = session(["staged"], {
			id: SESSION,
			surfaceId: webApp.id,
			title: "New sidebar",
			artifacts: [mockupArtifact(), planArtifact()],
		});
		const trackB = session(["staged"], {
			id: SESSION_2,
			surfaceId: webApp.id,
			title: "Dark tokens",
			changes: [
				change(CHANGES[1], 1, "staged", { sessionId: SESSION_2, surfaceId: webApp.id, title: "Dark palette" }),
			],
		});
		const isolatedPreview: SurfacePreviewCompositionState = {
			surfaceId: webApp.id,
			mode: "single",
			selectedSessionId: SESSION,
			previewScope: "track",
			primary: {
				previewId: PREVIEW_IDS[0],
				status: "ready",
				doorActionUrl: "https://stifteren-web-app--p0.qorpera.site/__qorpera_preview_door",
				memberPass: VALID_PASS,
				activeRoute: "/",
				toggledChangeIds: [CHANGES[0]],
				conflictReport: null,
				errorDetail: null,
			},
			compareFrames: [],
		};
		const combinedPreview: SurfacePreviewCompositionState = {
			surfaceId: webApp.id,
			mode: "single",
			selectedSessionId: null,
			previewScope: "explicit",
			primary: {
				previewId: PREVIEW_IDS[1],
				status: "ready",
				doorActionUrl: "https://stifteren-web-app--p1.qorpera.site/__qorpera_preview_door",
				memberPass: VALID_PASS,
				activeRoute: "/",
				toggledChangeIds: [CHANGES[0], CHANGES[1]],
				conflictReport: null,
				errorDetail: null,
			},
			compareFrames: [],
		};

		const getSurfaceSessionArtifact = vi.fn(async (id: string) =>
			id === ARTIFACT_MOCKUP
				? mockupArtifact({
						contentText:
							'<!doctype html><html><head><link rel="preconnect" href="https://evil.example"><style>h1{color:#111}</style></head><body><h1>Mockup Hero</h1><noscript>nope</noscript></body></html>',
					})
				: planArtifact({ contentText: "## Rollout\n\n- Step one\n- Step two" }),
		);
		const selectSurfaceTrackPreview = vi.fn(async (_surfaceId: string, opts?: { activeRoute?: string }) => ({
			...isolatedPreview,
			primary: { ...isolatedPreview.primary, activeRoute: opts?.activeRoute ?? "/" },
		}));
		const combineSurfaceTracks = vi.fn(
			async (
				_surfaceId: string,
				sessionIds: readonly string[],
				land = false,
			): Promise<SurfaceCombineTracksResult> =>
				land
					? {
							mode: "land",
							sessionIds,
							changeIds: [CHANGES[0], CHANGES[1]],
							jobId: "77777777-7777-4777-8777-777777777779",
						}
					: { mode: "preview", sessionIds, previewState: combinedPreview },
		);
		const shipSurfaceTrack = vi.fn(async () => ({
			...trackA,
			state: "completed" as const,
			changes: trackA.changes.map((c) => ({ ...c, status: "merging" as const })),
			openChangeCount: 0,
		}));

		const hosting = fakeSiteHosting({ entry: { isPublic: true, domains: [] } });
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [webApp]),
			getSurfaceWorkspace: vi.fn(async () => workspace([trackA, trackB], { surface: webApp })),
			getSurfaceSessionArtifact,
			selectSurfaceTrackPreview,
			combineSurfaceTracks,
			shipSurfaceTrack,
		});
		const store = storeWith(client);
		await store.load();

		const view = new SurfaceView(
			{
				store,
				mount: () => undefined,
				openMigration: () => undefined,
				isSiteLive: () => true,
				siteHosting: () => ({ siteId: HOSTED_SITE, client: hosting.client }),
				managesSites: () => true,
			},
			"web-app",
		);
		document.body.append(view.el);
		for (let i = 0; i < 3; i++) {
			await flush();
			view.update();
		}

		view.el
			.querySelector<HTMLButtonElement>(`[data-act="open-artifact"][data-artifact="${ARTIFACT_MOCKUP}"]`)!
			.click();
		await flush();
		view.update();
		expect(getSurfaceSessionArtifact).toHaveBeenCalledWith(ARTIFACT_MOCKUP, expect.any(AbortSignal));
		const mockupFrame = view.el.querySelector<HTMLIFrameElement>(".workbench-artifact-iframe")!;
		expect(mockupFrame).not.toBeNull();
		expect(mockupFrame.getAttribute("sandbox")).toBe("allow-scripts");
		expect(mockupFrame.getAttribute("referrerpolicy")).toBe("no-referrer");
		expect(mockupFrame.getAttribute("src")).toBe(PAGE_FRAME_URL);
		const postMessage = vi.fn();
		const fakeWin = { postMessage } as unknown as Window;
		Object.defineProperty(mockupFrame, "contentWindow", { configurable: true, value: fakeWin });
		mockupFrame.dispatchEvent(new Event("load"));
		const readyEvent = new MessageEvent("message", { data: { type: PAGE_READY } });
		Object.defineProperty(readyEvent, "source", { value: fakeWin });
		window.dispatchEvent(readyEvent);
		expect(postMessage).toHaveBeenCalledTimes(1);
		const handed = postMessage.mock.calls[0]?.[0] as { type: string; html: string };
		expect(handed.type).toBe(PAGE_CONTENT);
		expect(handed.html).toContain("Mockup Hero");
		expect(handed.html).toContain("h1{color:#111}");
		expect(handed.html).not.toContain("preconnect");
		expect(handed.html).not.toContain("noscript");

		view.el
			.querySelector<HTMLButtonElement>(`[data-act="expand-artifact"][data-artifact="${ARTIFACT_MOCKUP}"]`)!
			.click();
		const expandedDialog = document.body.querySelector<HTMLDialogElement>("dialog.page-preview-dialog");
		expect(expandedDialog).not.toBeNull();
		expect(expandedDialog?.querySelector<HTMLIFrameElement>(".page-preview-frame")?.getAttribute("src")).toBe(
			PAGE_FRAME_URL,
		);
		expandedDialog?.querySelector<HTMLButtonElement>(".surface-close")?.click();
		expect(document.body.querySelector("dialog.page-preview-dialog")).toBeNull();

		view.el.querySelector<HTMLButtonElement>(`[data-act="open-artifact"][data-artifact="${ARTIFACT_PLAN}"]`)!.click();
		await flush();
		view.update();
		expect(getSurfaceSessionArtifact).toHaveBeenCalledWith(ARTIFACT_PLAN, expect.any(AbortSignal));
		expect(view.el.querySelector(".workbench-artifact-markdown")?.textContent).toContain("Step one");

		view.el.querySelector<HTMLButtonElement>(`[data-act="preview-track"][data-session="${SESSION}"]`)!.click();
		await flush();
		view.update();
		expect(selectSurfaceTrackPreview).toHaveBeenCalledWith(SURFACE, { sessionId: SESSION, activeRoute: "/" });
		expect(view.el.querySelector(".workbench-preview-scope")?.textContent).toBe("Isolated track preview");

		const routeInput = view.el.querySelector<HTMLInputElement>(".workbench-route-input")!;
		routeInput.value = "/settings";
		routeInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		await flush();
		expect(selectSurfaceTrackPreview).toHaveBeenLastCalledWith(SURFACE, {
			sessionId: SESSION,
			activeRoute: "/settings",
		});

		view.el.querySelector<HTMLButtonElement>('[data-act="toggle-combine"]')!.click();
		view.update();
		view.el.querySelector<HTMLButtonElement>(`[data-act="toggle-combine-item"][data-session="${SESSION}"]`)!.click();
		view.el
			.querySelector<HTMLButtonElement>(`[data-act="toggle-combine-item"][data-session="${SESSION_2}"]`)!
			.click();
		view.update();
		view.el.querySelector<HTMLButtonElement>('[data-act="combine-preview"]')!.click();
		await flush();
		view.update();
		expect(combineSurfaceTracks).toHaveBeenCalledWith(SURFACE, [SESSION, SESSION_2], false);
		expect(view.el.querySelector(".workbench-preview-scope")?.textContent).toBe("Combined (2 tracks)");

		expect(view.el.querySelector(".workbench-track-head-top .workbench-track-head-title")?.textContent).toBe(
			"New sidebar",
		);
		expect(view.el.querySelector('.workbench-track-head-top [data-act="discard-track"]')).not.toBeNull();
		expect(view.el.querySelector('.workbench-track-head-row [data-act="ship-publish-track"]')).not.toBeNull();

		view.el.querySelector<HTMLButtonElement>('[data-act="combine-land"]')!.click();
		view.update();
		expect(combineSurfaceTracks).toHaveBeenCalledTimes(1);
		view.el.querySelector<HTMLButtonElement>('[data-act="combine-land"]')!.click();
		await flush();
		expect(combineSurfaceTracks).toHaveBeenCalledWith(SURFACE, [SESSION, SESSION_2], true);

		const shipPublishBtn = () => view.el.querySelector<HTMLButtonElement>('[data-act="ship-publish-track"]')!;
		shipPublishBtn().click();
		view.update();
		expect(shipSurfaceTrack).not.toHaveBeenCalled();
		shipPublishBtn().click();
		await flush();
		expect(shipSurfaceTrack).toHaveBeenCalledWith(SESSION, true);

		view.el.querySelector<HTMLButtonElement>('[data-act="full-preview"]')!.click();
		view.update();
		expect(view.el.classList.contains("is-workbench")).toBe(false);
		const backBtn = view.el.querySelector<HTMLButtonElement>('[data-act="back-to-workbench"]')!;
		expect(backBtn.hidden).toBe(false);
		backBtn.click();
		view.update();
		expect(view.el.classList.contains("is-workbench")).toBe(true);

		view.dispose();
		store.dispose();
	});

	it("stops automatic artifact retries on failure, re-points preview on track switch, and keeps parked workbench inactive in full preview", async () => {
		const webApp = appSummary();
		const trackA = session(["staged"], {
			id: SESSION,
			surfaceId: webApp.id,
			title: "Track A",
			artifacts: [mockupArtifact()],
		});
		const trackB = session([], {
			id: SESSION_2,
			surfaceId: webApp.id,
			title: "Track B",
			changes: [],
			openChangeCount: 0,
		});
		const previewFor = (sessionId: string | null): SurfacePreviewCompositionState => ({
			surfaceId: webApp.id,
			mode: "single",
			selectedSessionId: sessionId,
			previewScope: "track",
			primary: {
				previewId: sessionId === SESSION ? PREVIEW_IDS[0] : PREVIEW_IDS[1],
				status: sessionId === SESSION ? "ready" : "live_baseline",
				doorActionUrl:
					sessionId === SESSION ? "https://stifteren-web-app--p0.qorpera.site/__qorpera_preview_door" : null,
				memberPass: sessionId === SESSION ? VALID_PASS : null,
				activeRoute: "/",
				toggledChangeIds: sessionId === SESSION ? [CHANGES[0]] : [],
				conflictReport: null,
				errorDetail: null,
			},
			compareFrames: [],
		});
		let currentPreview = previewFor(SESSION);
		const getSurfaceSessionArtifact = vi.fn(async () => {
			throw new Error("Artifact offline");
		});
		const selectSurfaceTrackPreview = vi.fn(async (_surfaceId: string, opts?: { sessionId?: string | null }) => {
			currentPreview = previewFor(opts?.sessionId ?? null);
			return currentPreview;
		});
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [webApp]),
			getSurfaceWorkspace: vi.fn(async () =>
				workspace([trackA, trackB], { surface: webApp, previewState: currentPreview }),
			),
			getSurfaceSessionArtifact,
			selectSurfaceTrackPreview,
		});
		const store = storeWith(client);
		await store.load();
		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "web-app");
		document.body.append(view.el);
		const unsub = store.store.subscribe(() => view.update());
		for (let i = 0; i < 3; i++) {
			await flush();
			view.update();
		}

		expect(view.el.querySelector(".workbench-preview-scope")?.textContent).toBe("Isolated track preview");

		view.el.querySelector<HTMLButtonElement>('[data-act="full-preview"]')!.click();
		view.update();
		view.park();
		view.activate();
		await flush();
		view.update();
		expect(view.el.querySelector<HTMLElement>(".workbench")?.hidden).toBe(true);
		expect(view.el.querySelector(".workbench iframe.surface-frame")).toBeNull();
		view.el.querySelector<HTMLButtonElement>('[data-act="back-to-workbench"]')!.click();
		view.update();
		expect(view.el.querySelector<HTMLElement>(".workbench")?.hidden).toBe(false);

		view.el.querySelector<HTMLButtonElement>(`[data-act="select-track"][data-session="${SESSION_2}"]`)!.click();
		view.update();
		expect(view.el.querySelector(".workbench-preview-scope")?.textContent).toBe("Live baseline");
		expect(view.el.querySelector(".workbench iframe.surface-frame")).toBeNull();
		await flush();
		expect(selectSurfaceTrackPreview).toHaveBeenCalledWith(SURFACE, { sessionId: SESSION_2, activeRoute: "/" });

		view.el.querySelector<HTMLButtonElement>(`[data-act="select-track"][data-session="${SESSION}"]`)!.click();
		await flush();
		view.update();
		expect(selectSurfaceTrackPreview).toHaveBeenLastCalledWith(SURFACE, { sessionId: SESSION, activeRoute: "/" });

		view.el.querySelector<HTMLButtonElement>('[data-act="new-track"]')!.click();
		await flush();
		expect(selectSurfaceTrackPreview).toHaveBeenLastCalledWith(SURFACE, { sessionId: null, activeRoute: "/" });

		view.el.querySelector<HTMLButtonElement>(`[data-act="select-track"][data-session="${SESSION}"]`)!.click();
		await flush();
		view.update();
		view.el
			.querySelector<HTMLButtonElement>(`[data-act="open-artifact"][data-artifact="${ARTIFACT_MOCKUP}"]`)!
			.click();
		await flush();
		view.update();
		await flush();
		view.update();
		store.clearError();
		await flush();
		view.update();
		expect(getSurfaceSessionArtifact).toHaveBeenCalledTimes(1);
		const retryBtn = view.el.querySelector<HTMLButtonElement>('[data-act="retry-artifact"]')!;
		expect(retryBtn).not.toBeNull();
		retryBtn.click();
		await flush();
		expect(getSurfaceSessionArtifact).toHaveBeenCalledTimes(2);

		unsub();
		view.dispose();
		store.dispose();
	});

	it("auto-syncs isolated track preview when new changes are staged and falls back from stale explicit combine on reopen", async () => {
		const webApp = appSummary();
		const trackA = session(["staged"], { id: SESSION, surfaceId: webApp.id, title: "Track A" });
		let trackB: SurfaceSession = session([], {
			id: SESSION_2,
			surfaceId: webApp.id,
			title: "Track B",
			changes: [],
			openChangeCount: 0,
		});
		let currentPreview: SurfacePreviewCompositionState = {
			surfaceId: webApp.id,
			mode: "single",
			selectedSessionId: null,
			previewScope: "explicit",
			primary: {
				previewId: PREVIEW_IDS[1],
				status: "ready",
				doorActionUrl: "https://stifteren-web-app--p1.qorpera.site/__qorpera_preview_door",
				memberPass: VALID_PASS,
				activeRoute: "/",
				toggledChangeIds: [CHANGES[0], CHANGES[1]],
				conflictReport: null,
				errorDetail: null,
			},
			compareFrames: [],
		};
		const selectSurfaceTrackPreview = vi.fn(
			async (_surfaceId: string, opts?: { sessionId?: string | null; activeRoute?: string }) => {
				const sid = opts?.sessionId ?? null;
				const toggled = sid === SESSION ? [CHANGES[0]] : sid === SESSION_2 ? trackB.changes.map((c) => c.id) : [];
				currentPreview = {
					surfaceId: webApp.id,
					mode: "single",
					selectedSessionId: sid,
					previewScope: "track",
					primary: {
						previewId: toggled.length > 0 ? PREVIEW_IDS[0] : null,
						status: toggled.length > 0 ? "ready" : "live_baseline",
						doorActionUrl:
							toggled.length > 0 ? "https://stifteren-web-app--p0.qorpera.site/__qorpera_preview_door" : null,
						memberPass: toggled.length > 0 ? VALID_PASS : null,
						activeRoute: opts?.activeRoute ?? "/",
						toggledChangeIds: toggled,
						conflictReport: null,
						errorDetail: null,
					},
					compareFrames: [],
				};
				return currentPreview;
			},
		);
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [webApp]),
			getSurfaceWorkspace: vi.fn(async () =>
				workspace([trackA, trackB], { surface: webApp, previewState: currentPreview }),
			),
			selectSurfaceTrackPreview,
		});
		const store = storeWith(client);
		await store.load();
		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "web-app");
		document.body.append(view.el);
		const unsub = store.store.subscribe(() => view.update());
		for (let i = 0; i < 3; i++) {
			await flush();
			view.update();
		}

		expect(view.el.querySelector(".workbench-preview-scope")?.textContent).toBe("Live baseline");
		const routeInput = view.el.querySelector<HTMLInputElement>(".workbench-route-input")!;
		routeInput.value = "/orders";
		routeInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		await flush();
		expect(selectSurfaceTrackPreview).toHaveBeenLastCalledWith(SURFACE, {
			sessionId: SESSION,
			activeRoute: "/orders",
		});

		currentPreview = {
			...currentPreview,
			selectedSessionId: null,
			previewScope: "explicit",
			primary: { ...currentPreview.primary, toggledChangeIds: [CHANGES[0], CHANGES[1]] },
		};
		await store.refreshWorkspace(SURFACE);
		view.update();
		view.el.querySelector<HTMLButtonElement>('[data-act="refresh-preview"]')!.click();
		await flush();
		expect(selectSurfaceTrackPreview).toHaveBeenLastCalledWith(SURFACE, {
			sessionId: SESSION,
			activeRoute: "/orders",
		});

		view.el.querySelector<HTMLButtonElement>(`[data-act="select-track"][data-session="${SESSION_2}"]`)!.click();
		await flush();
		view.update();
		expect(selectSurfaceTrackPreview).toHaveBeenLastCalledWith(SURFACE, {
			sessionId: SESSION_2,
			activeRoute: "/orders",
		});
		const callsBeforeStage = selectSurfaceTrackPreview.mock.calls.length;

		trackB = {
			...trackB,
			changes: [change(CHANGES[1], 1, "staged", { sessionId: SESSION_2, surfaceId: webApp.id, title: "Stage B1" })],
			openChangeCount: 1,
		};
		await store.refreshWorkspace(SURFACE);
		await flush();
		view.update();
		expect(selectSurfaceTrackPreview).toHaveBeenCalledTimes(callsBeforeStage + 1);
		expect(selectSurfaceTrackPreview).toHaveBeenLastCalledWith(SURFACE, {
			sessionId: SESSION_2,
			activeRoute: "/orders",
		});
		expect(view.el.querySelector(".workbench-preview-scope")?.textContent).toBe("Isolated track preview");

		unsub();
		view.dispose();
		store.dispose();
	});

	it("renders a single tab strip, toggles the tracks rail, opens code source from the repo chip, and auto-loads ready track previews", async () => {
		const webApp = appSummary();
		const trackA = session(["staged"], { id: SESSION, surfaceId: webApp.id, title: "3D Canvas Studio" });
		const trackB = session(["staged"], {
			id: SESSION_2,
			surfaceId: webApp.id,
			title: "Guided Vibe Flow",
			changes: [
				change(CHANGES[1], 1, "staged", { sessionId: SESSION_2, surfaceId: webApp.id, title: "Guided flow" }),
			],
		});
		let currentPreview: SurfacePreviewCompositionState = {
			surfaceId: webApp.id,
			mode: "single",
			selectedSessionId: null,
			previewScope: "track",
			primary: {
				previewId: null,
				status: "live_baseline",
				doorActionUrl: null,
				memberPass: null,
				activeRoute: "/",
				toggledChangeIds: [],
				conflictReport: null,
				errorDetail: null,
			},
			compareFrames: [],
		};
		const selectSurfaceTrackPreview = vi.fn(
			async (_surfaceId: string, opts?: { sessionId?: string | null; activeRoute?: string }) => {
				currentPreview = {
					surfaceId: webApp.id,
					mode: "single",
					selectedSessionId: opts?.sessionId ?? null,
					previewScope: "track",
					primary: {
						previewId: PREVIEW_IDS[0],
						status: "ready",
						doorActionUrl: "https://stifteren-web-app--p0.qorpera.site/__qorpera/member",
						memberPass: VALID_PASS,
						activeRoute: opts?.activeRoute ?? "/",
						toggledChangeIds: [CHANGES[0]],
						conflictReport: null,
						errorDetail: null,
					},
					compareFrames: [],
				};
				return currentPreview;
			},
		);
		const hosting = fakeSiteHosting({ entry: { isPublic: false, domains: [] } });
		const getSurfaceAppRuntimeConfig = vi.fn(async () => ({
			surfaceId: webApp.id,
			profileId: COMPANY,
			slug: webApp.slug,
			siteId: HOSTED_SITE,
			deploymentKind: "static" as const,
			linkedDatabaseName: null,
			runtimeEnvConfig: {},
			canManage: true,
			grants: [],
			availableSecrets: [],
		}));
		const setSurfaceAppRuntimeConfig = vi.fn(async () => ({
			surfaceId: webApp.id,
			profileId: COMPANY,
			slug: webApp.slug,
			siteId: HOSTED_SITE,
			deploymentKind: "static" as const,
			linkedDatabaseName: "shop",
			runtimeEnvConfig: { API_BASE_URL: "https://api.example.com" },
			canManage: true,
			grants: [],
			availableSecrets: [],
		}));
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [webApp]),
			getSurfaceWorkspace: vi.fn(async () =>
				workspace([trackA, trackB], { surface: webApp, previewState: currentPreview }),
			),
			selectSurfaceTrackPreview,
			listCompanyCodeRepositories: vi.fn(async () => []),
			getSurfaceAppRuntimeConfig,
			setSurfaceAppRuntimeConfig,
		});
		const store = storeWith(client);
		await store.load();
		const view = new SurfaceView(
			{
				store,
				mount: () => undefined,
				openMigration: () => undefined,
				isSiteLive: () => false,
				siteHosting: () => ({ siteId: HOSTED_SITE, client: hosting.client }),
				managesSites: () => true,
			},
			"web-app",
		);
		document.body.append(view.el);
		const unsub = store.store.subscribe(() => view.update());
		for (let i = 0; i < 3; i++) {
			await flush();
			view.update();
		}

		expect(view.el.querySelector(".workbench-panel-head")).toBeNull();
		expect(view.el.querySelectorAll('.workbench-tab-group [data-act="panel-tab"]').length).toBe(4);
		expect(selectSurfaceTrackPreview).toHaveBeenCalledTimes(1);
		expect(selectSurfaceTrackPreview).toHaveBeenCalledWith(SURFACE, { sessionId: SESSION, activeRoute: "/" });
		expect(view.el.querySelector(".workbench-preview-scope")?.textContent).toBe("Isolated track preview");
		expect(view.el.querySelector(".workbench-bar-left > .surface-pill-address")).not.toBeNull();
		expect(view.el.querySelector('.workbench-inline-changes [data-act="approve-change"]')).toBeNull();

		currentPreview = {
			...currentPreview,
			selectedSessionId: SESSION_2,
			previewScope: "track",
			primary: {
				...currentPreview.primary,
				previewId: PREVIEW_IDS[1],
				toggledChangeIds: [CHANGES[1]],
			},
		};
		await store.refreshWorkspace(SURFACE);
		await flush();
		view.update();
		expect(selectSurfaceTrackPreview).toHaveBeenCalledTimes(1);
		expect(view.el.querySelector('.workbench-preview-empty [data-act="preview-track"]')).not.toBeNull();

		const tracksRail = view.el.querySelector<HTMLElement>(".workbench-tracks")!;
		expect(tracksRail.hidden).toBe(false);
		view.el.querySelector<HTMLButtonElement>('[data-act="toggle-tracks"]')!.click();
		view.update();
		expect(tracksRail.hidden).toBe(true);
		expect(view.el.querySelector(".workbench-tracks-toggle .workbench-count-badge")?.textContent).toBe("2");
		view.el.querySelector<HTMLButtonElement>('[data-act="toggle-tracks"]')!.click();
		view.update();
		expect(tracksRail.hidden).toBe(false);

		const body = view.el.querySelector<HTMLElement>(".workbench-body")!;
		const panel = view.el.querySelector<HTMLElement>(".workbench-panel")!;
		Object.defineProperty(body, "clientWidth", { configurable: true, value: 1000 });
		view.update();
		expect(Number.parseInt(panel.style.width, 10)).toBeLessThanOrEqual(1000 - 236 - 340);

		const resizer = view.el.querySelector<HTMLElement>(".workbench-panel-resizer")!;
		resizer.dispatchEvent(new MouseEvent("pointerdown", { button: 0, clientX: 500, bubbles: true }));
		window.dispatchEvent(new MouseEvent("pointermove", { clientX: 580, bubbles: true }));
		window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
		expect(Number.parseInt(panel.style.width, 10)).toBe(344);
		resizer.dispatchEvent(new MouseEvent("pointerdown", { button: 0, clientX: 580, bubbles: true }));
		window.dispatchEvent(new MouseEvent("pointermove", { clientX: 530, bubbles: true }));
		window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
		expect(Number.parseInt(panel.style.width, 10)).toBe(394);

		Object.defineProperty(body, "clientWidth", { configurable: true, value: 680 });
		view.update();
		expect(tracksRail.hidden).toBe(true);
		expect(panel.hidden).toBe(false);

		const thread = view.el.querySelector<HTMLElement>(".workbench-thread")!;
		body.style.flexDirection = "column";
		Object.defineProperty(body, "clientWidth", { configurable: true, value: 420 });
		view.update();
		expect(tracksRail.hidden).toBe(true);
		expect(panel.hidden).toBe(true);
		expect(thread.hidden).toBe(false);
		view.el.querySelector<HTMLButtonElement>('[data-act="toggle-tracks"]')!.click();
		view.update();
		expect(tracksRail.hidden).toBe(false);
		expect(panel.hidden).toBe(true);
		expect(thread.hidden).toBe(true);
		view.el.querySelector<HTMLButtonElement>(`[data-act="select-track"][data-session="${SESSION}"]`)!.click();
		view.update();
		expect(tracksRail.hidden).toBe(true);
		expect(panel.hidden).toBe(true);
		expect(thread.hidden).toBe(false);

		const previewTabBtn = () =>
			view.el.querySelector<HTMLButtonElement>('.workbench-tab-group [data-act="panel-tab"][data-tab="preview"]')!;
		previewTabBtn().click();
		view.update();
		expect(panel.hidden).toBe(false);
		expect(thread.hidden).toBe(true);
		previewTabBtn().click();
		view.update();
		expect(panel.hidden).toBe(true);
		expect(thread.hidden).toBe(false);

		body.style.flexDirection = "row";
		Object.defineProperty(body, "clientWidth", { configurable: true, value: 1000 });
		view.update();
		expect(tracksRail.hidden).toBe(false);
		expect(panel.hidden).toBe(false);
		expect(thread.hidden).toBe(false);
		previewTabBtn().click();
		view.update();
		expect(panel.hidden).toBe(false);
		view.el.querySelector<HTMLButtonElement>('.workbench [data-act="toggle-panel"]')!.click();
		view.update();
		expect(panel.hidden).toBe(true);
		previewTabBtn().click();
		view.update();
		expect(panel.hidden).toBe(false);

		view.el.querySelector<HTMLButtonElement>('.workbench-repo-chip[data-act="open-source"]')!.click();
		await flush();
		expect(view.el.querySelector('.surface-address-page[data-page="source"]')).not.toBeNull();
		view.el.querySelector<HTMLButtonElement>(".surface-address-back")!.click();
		await flush();
		view.el.querySelector<HTMLButtonElement>('[data-key="runtime-config"]')!.click();
		await flush();
		view.el.querySelector<HTMLButtonElement>('[data-key="runtime-save"]')!.click();
		await flush();
		expect(setSurfaceAppRuntimeConfig).toHaveBeenCalledTimes(1);
		expect(view.el.querySelector(".surface-address-saved")?.textContent).toContain("Saved");

		unsub();
		view.dispose();
		store.dispose();
	});

	it("hides merge-only Ship when autoPublish is enabled, preserves History accordion state, trims titles, and formats shipped toasts", async () => {
		const webApp = appSummary({ autoPublish: true });
		const activeTrack = session(["staged"], {
			id: SESSION,
			surfaceId: webApp.id,
			title: "Polish checkout ",
		});
		let historyTrack = session([], {
			id: SESSION_2,
			surfaceId: webApp.id,
			title: "Guided Vibe Flow",
			state: "completed",
			changes: [
				change(CHANGES[1], 1, "merged", {
					sessionId: SESSION_2,
					surfaceId: webApp.id,
					title: "Guided flow",
				}),
			],
			openChangeCount: 0,
		});
		const shipSurfaceTrack = vi.fn(async () => ({
			...activeTrack,
			state: "completed" as const,
			changes: activeTrack.changes.map((c) => ({ ...c, status: "merged" as const, canUndo: true })),
			openChangeCount: 0,
		}));
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [webApp]),
			getSurfaceWorkspace: vi.fn(async () =>
				workspace([activeTrack], { surface: webApp, recentHistory: [historyTrack] }),
			),
			shipSurfaceTrack,
		});
		const store = storeWith(client);
		await store.load();
		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "web-app");
		document.body.append(view.el);
		for (let i = 0; i < 3; i++) {
			await flush();
			view.update();
		}

		expect(view.el.querySelector(".workbench-track-head-title")?.textContent).toBe("Polish checkout");
		expect(view.el.querySelector('[data-act="ship-track"]')).toBeNull();
		expect(view.el.querySelector('[data-act="ship-publish-track"]')).not.toBeNull();

		const initialHistory = view.el.querySelector<HTMLDetailsElement>(".workbench-history")!;
		expect(initialHistory.open).toBe(false);
		initialHistory.open = true;
		initialHistory.dispatchEvent(new Event("toggle"));
		historyTrack = { ...historyTrack, updatedAt: "2026-11-27T11:00:00Z" };
		await store.refreshWorkspace(SURFACE);
		view.update();
		const reopenedHistory = view.el.querySelector<HTMLDetailsElement>(".workbench-history")!;
		expect(reopenedHistory.open).toBe(true);
		reopenedHistory.open = false;
		reopenedHistory.dispatchEvent(new Event("toggle"));
		historyTrack = { ...historyTrack, updatedAt: "2026-11-27T11:05:00Z" };
		await store.refreshWorkspace(SURFACE);
		view.update();
		expect(view.el.querySelector<HTMLDetailsElement>(".workbench-history")?.open).toBe(false);

		const searchInput = view.el.querySelector<HTMLInputElement>(".workbench-search")!;
		searchInput.value = "Vibe";
		searchInput.dispatchEvent(new Event("input"));
		expect(view.el.querySelector<HTMLDetailsElement>(".workbench-history")?.open).toBe(true);
		searchInput.value = "";
		searchInput.dispatchEvent(new Event("input"));

		view.el.querySelector<HTMLButtonElement>(`[data-act="select-track"][data-session="${SESSION_2}"]`)!.click();
		view.update();
		expect(view.el.querySelector<HTMLDetailsElement>(".workbench-history")?.open).toBe(true);
		expect(view.el.querySelector<HTMLTextAreaElement>(".workbench-composer-input")?.placeholder).toBe(
			"Ask for a follow-up change…",
		);

		view.el.querySelector<HTMLButtonElement>(`[data-act="select-track"][data-session="${SESSION}"]`)!.click();
		view.update();
		const shipPublish = () => view.el.querySelector<HTMLButtonElement>('[data-act="ship-publish-track"]')!;
		shipPublish().click();
		view.update();
		shipPublish().click();
		await flush();
		view.update();
		expect(view.el.querySelector(".surface-toast")?.textContent).toContain("Shipped “Polish checkout”");
		expect(view.el.querySelector(".surface-toast")?.textContent).not.toContain("into Base");

		view.dispose();
		store.dispose();
	});

	it("formats chopped track titles, pins shipped track in History, and wires Auto-publish", async () => {
		const webApp = appSummary({
			autoPublish: true,
			liveUrl: "https://dekura.qorpera.site/",
			repositoryKey: "surfaces/web-app",
		});
		const choppedPrompt =
			"Before writing any code, please ask me one quick clarifying question with 3 clickable options";
		const choppedTitle = choppedPrompt.slice(0, 80);
		const readyTrack = session([], {
			id: SESSION,
			surfaceId: webApp.id,
			title: choppedTitle,
			prompt: choppedPrompt,
			state: "ready",
			changes: [
				change(CHANGES[0], 1, "staged", {
					sessionId: SESSION,
					surfaceId: webApp.id,
					title: "Shopping List CSV export",
				}),
			],
			openChangeCount: 1,
		});
		const noChangeChopped = session([], {
			id: SESSION_2,
			surfaceId: webApp.id,
			title: choppedTitle,
			prompt: choppedPrompt,
			state: "needs_input",
			changes: [],
			openChangeCount: 0,
		});
		const shippedTrack = {
			...readyTrack,
			state: "completed" as const,
			changes: readyTrack.changes.map((c) => ({ ...c, status: "merged" as const, canUndo: true })),
			openChangeCount: 0,
		};
		let shipped = false;
		const setSurfaceAutoPublish = vi.fn(async (_id: string, enabled: boolean) => ({
			...webApp,
			autoPublish: enabled,
		}));
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [webApp]),
			getSurfaceWorkspace: vi.fn(async () =>
				shipped
					? workspace([noChangeChopped], { surface: webApp, recentHistory: [shippedTrack] })
					: workspace([readyTrack, noChangeChopped], { surface: webApp }),
			),
			shipSurfaceTrack: vi.fn(async () => {
				shipped = true;
				return shippedTrack;
			}),
			setSurfaceAutoPublish,
		});
		const store = storeWith(client);
		await store.load();
		const view = new SurfaceView(
			{
				store,
				mount: () => undefined,
				openMigration: () => undefined,
				managesSites: () => true,
			},
			"web-app",
		);
		document.body.append(view.el);
		for (let i = 0; i < 3; i++) {
			await flush();
			view.update();
		}

		expect(view.el.querySelector(".workbench-track-head-title")?.textContent).toBe("Shopping List CSV export");
		const railTitles = [...view.el.querySelectorAll(".workbench-track-title")].map((el) => el.textContent);
		expect(railTitles[0]).toBe("Shopping List CSV export");
		expect(railTitles[1]).toBe("Before writing any code, please ask me one quick clarifying question with 3…");

		view.el.querySelector<HTMLButtonElement>(".surface-pill-address")!.click();
		await flush();
		view.update();
		const autoSwitch = view.el.querySelector<HTMLButtonElement>('[data-key="auto-publish"]')!;
		expect(autoSwitch.getAttribute("aria-checked")).toBe("true");
		autoSwitch.click();
		await flush();
		expect(setSurfaceAutoPublish).toHaveBeenCalledWith(SURFACE, false);
		view.el.querySelector<HTMLButtonElement>(".surface-pill-address")!.click();
		view.update();

		const shipPublish = () => view.el.querySelector<HTMLButtonElement>('[data-act="ship-publish-track"]')!;
		shipPublish().click();
		view.update();
		shipPublish().click();
		await flush();
		view.update();

		const toastText = view.el.querySelector(".surface-toast")?.textContent ?? "";
		expect(toastText).toContain("Shipped “Shopping List CSV export”");
		expect(store.selectedTrackOf(SURFACE)).toBe(SESSION);
		expect(view.el.querySelector<HTMLDetailsElement>(".workbench-history")?.open).toBe(true);
		expect(view.el.querySelector(".workbench-track-head-title")?.textContent).toBe("Shopping List CSV export");

		view.dispose();
		store.dispose();
	});

	it("leaves a removed track out of History", async () => {
		const webApp = appSummary({ repositoryKey: "surfaces/web-app" });
		const landed = (id: string, title: string, removedAt: string | null) =>
			session([], {
				id,
				surfaceId: webApp.id,
				title,
				prompt: title,
				state: "completed",
				removedAt,
				changes: [change(CHANGES[0], 1, "merged", { sessionId: id, surfaceId: webApp.id, title })],
			});
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [webApp]),
			getSurfaceWorkspace: vi.fn(async () =>
				workspace([], {
					surface: webApp,
					recentHistory: [
						landed(SESSION, "CSV export", null),
						landed(SESSION_2, "Dark mode", "2026-12-02T08:00:00.000Z"),
					],
				}),
			),
		});
		const store = storeWith(client);
		await store.load();
		const view = new SurfaceView(
			{ store, mount: () => undefined, openMigration: () => undefined, managesSites: () => true },
			"web-app",
		);
		document.body.append(view.el);
		for (let i = 0; i < 3; i++) {
			await flush();
			view.update();
		}
		const history = view.el.querySelector<HTMLElement>(".workbench-history")!;
		expect(history.textContent).toContain("CSV export");
		expect(history.textContent).not.toContain("Dark mode");
		view.dispose();
		store.dispose();
	});

	it("resets empty composer height, disables attach while running, and formats publish error banners", async () => {
		const longTailError =
			'The build "npm run build" in "." exited with status 1 after 12 s.\n' +
			`${"build output line padding ".repeat(26)}\n` +
			"ERROR: /site/server: This key is not in the checks file's schema.";
		let failedSurface = appSummary({
			publishStatus: "failed",
			lastPublishError: `PREVIEW_BUILD_FAILED\n${longTailError}`,
			publishBeingFixed: false,
		});
		const runningTrack = session([], {
			id: SESSION,
			surfaceId: failedSurface.id,
			title: "Hybrid upgrade",
			state: "running",
			openChangeCount: 0,
		});
		let startedFix: SurfaceSession | undefined;
		const startSurfaceSession = vi.fn(async (_surfaceId: string, prompt: string) => {
			startedFix = session([], {
				id: SESSION_2,
				surfaceId: failedSurface.id,
				title: prompt.slice(0, 80),
				prompt,
				state: "running",
				openChangeCount: 0,
			});
			return startedFix;
		});
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [failedSurface]),
			getSurfaceWorkspace: vi.fn(async () =>
				workspace(startedFix ? [runningTrack, startedFix] : [runningTrack], { surface: failedSurface }),
			),
			surfaceSessionImages: vi.fn(async () => ({ sessionId: SESSION, messages: [] })),
			startSurfaceSession,
		});
		const store = storeWith(client, {
			uploadImage: vi.fn(async () => ({
				sha256: "0".repeat(64),
				bytes: 4,
				mediaType: "image/png",
			})),
		});
		await store.load();
		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "web-app");
		document.body.append(view.el);
		for (let i = 0; i < 3; i++) {
			await flush();
			view.update();
		}

		const warnBanner = view.el.querySelector(".workbench-banner.is-warn")!;
		expect(warnBanner.textContent).toContain("The site could not be built, so nothing was published.");
		expect(warnBanner.textContent).not.toContain("PREVIEW_BUILD_FAILED");
		expect(warnBanner.querySelector('[data-act="open-publish"]')?.textContent).toBe("Retry");
		const details = warnBanner.querySelector<HTMLDetailsElement>(".workbench-banner-details")!;
		expect(details.querySelector(".workbench-banner-detail-text")?.textContent).toContain(
			"ERROR: /site/server: This key is not in the checks file's schema.",
		);
		details.open = true;
		view.update();
		expect(view.el.querySelector<HTMLDetailsElement>(".workbench-banner-details")?.open).toBe(true);

		warnBanner.querySelector<HTMLButtonElement>('[data-act="open-publish"]')!.click();
		await flush();
		expect(document.querySelector(".surface-sheet-error-pre")?.textContent).toContain(
			"ERROR: /site/server: This key is not in the checks file's schema.",
		);
		document.querySelector<HTMLButtonElement>('[data-act="cancel"]')?.click();
		await flush();

		warnBanner.querySelector<HTMLButtonElement>('[data-act="fix-publish"]')!.click();
		await flush();
		view.update();
		expect(startSurfaceSession).toHaveBeenCalledTimes(1);
		expect(startSurfaceSession.mock.calls[0]?.[1]).toContain(
			"ERROR: /site/server: This key is not in the checks file's schema.",
		);
		expect(view.el.querySelector(".workbench-banner.is-warn .workbench-banner-status")?.textContent).toBe(
			"Being fixed",
		);
		expect(view.el.querySelector('[data-act="fix-publish"]')).toBeNull();

		failedSurface = {
			...failedSurface,
			lastPublishError: "PREVIEW_BUILD_NO_HOURS\nNo compute hours left",
			publishBeingFixed: false,
		};
		await store.refreshSurfaces();
		view.update();
		expect(view.el.querySelector(".workbench-banner.is-warn")?.textContent).toContain(
			"The company is out of computer hours, so nothing was published.",
		);
		expect(view.el.querySelector('[data-act="fix-publish"]')).toBeNull();
		expect(view.el.querySelector('[data-act="open-publish"]')?.textContent).toBe("Retry");

		failedSurface = { ...failedSurface, publishBeingFixed: true };
		await store.refreshSurfaces();
		view.update();
		expect(view.el.querySelector(".workbench-banner.is-warn .workbench-banner-status")?.textContent).toBe(
			"Being fixed",
		);
		expect(view.el.querySelector('[data-act="fix-publish"]')).toBeNull();

		const input = view.el.querySelector<HTMLTextAreaElement>(".workbench-composer-input")!;
		const attachBtn = view.el.querySelector<HTMLButtonElement>(".workbench-composer .surface-attach")!;
		input.style.height = "56px";
		view.update();
		expect(input.disabled).toBe(true);
		expect(input.style.height).toBe("");
		expect(attachBtn.hidden).toBe(false);
		expect(attachBtn.disabled).toBe(true);

		const shell = view.el.querySelector<HTMLElement>(".workbench-composer-shell")!;
		const file = new File(["png"], "shot.png", { type: "image/png" });
		const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
		Object.defineProperty(pasteEvent, "clipboardData", { value: { files: [file] } });
		shell.dispatchEvent(pasteEvent);
		expect(view.el.querySelectorAll(".workbench-composer .attachment-chip").length).toBe(0);

		view.el.querySelector<HTMLButtonElement>('[data-act="new-track"]')!.click();
		view.update();
		expect(input.disabled).toBe(false);
		expect(attachBtn.disabled).toBe(false);
		expect(input.placeholder).toBe("Describe a change…");
		input.value = "Two\nlines";
		input.style.height = "60px";
		input.value = "";
		input.dispatchEvent(new Event("input", { bubbles: true }));
		expect(input.style.height).toBe("");

		view.dispose();
		store.dispose();
	});

	it("shows how long a message is near the limit and will not send one that would be refused", async () => {
		const webApp = appSummary();
		const track = session(["staged"], { id: SESSION, surfaceId: webApp.id, title: "New sidebar", state: "ready" });
		const replySurfaceSession = vi.fn(async () => track);
		const startSurfaceSession = vi.fn(async () => track);
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [webApp]),
			getSurfaceWorkspace: vi.fn(async () => workspace([track], { surface: webApp })),
			surfaceSessionImages: vi.fn(async () => ({ sessionId: SESSION, messages: [] })),
			replySurfaceSession,
			startSurfaceSession,
		});
		const store = storeWith(client);
		await store.load();
		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "web-app");
		document.body.append(view.el);
		for (let i = 0; i < 3; i++) {
			await flush();
			view.update();
		}
		store.selectTrack(webApp.id, SESSION);
		view.update();

		const input = view.el.querySelector<HTMLTextAreaElement>(".workbench-composer-input")!;
		const form = view.el.querySelector<HTMLFormElement>(".workbench-composer")!;
		const note = view.el.querySelector<HTMLElement>(".workbench-composer-length")!;
		const send = () => view.el.querySelector<HTMLButtonElement>(".workbench-send")!;
		const write = (text: string) => {
			input.value = text;
			input.dispatchEvent(new Event("input", { bubbles: true }));
		};
		expect(input.placeholder).toBe("Reply or refine this track…");

		write("Make the sidebar narrower.");
		expect(note.textContent).toBe("");
		expect(send().disabled).toBe(false);

		write("a".repeat(12_799));
		expect(note.textContent).toBe("");

		write("a".repeat(12_800));
		expect(note.textContent).toBe("12,800 of 16,000 characters");
		expect(note.classList.contains("is-over")).toBe(false);
		expect(send().disabled).toBe(false);

		write(`  ${"a".repeat(16_000)}  `);
		expect(note.textContent).toBe("16,000 of 16,000 characters");
		expect(send().disabled).toBe(false);
		expect(input.hasAttribute("aria-invalid")).toBe(false);

		const tooLong = "a".repeat(16_652);
		write(tooLong);
		expect(note.textContent).toBe(
			"This message is 16,652 characters. A message can be up to 16,000. Shorten it to send it.",
		);
		expect(note.classList.contains("is-over")).toBe(true);
		expect(note.getAttribute("role")).toBe("status");
		expect(input.getAttribute("aria-invalid")).toBe("true");
		expect(send().disabled).toBe(true);
		expect(send().classList.contains("is-ready")).toBe(false);

		form.dispatchEvent(new Event("submit", { cancelable: true }));
		input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		await flush();
		expect(replySurfaceSession).not.toHaveBeenCalled();
		expect(input.value).toBe(tooLong);

		expect(await store.reply(SESSION, tooLong)).toBe(false);
		expect(await store.startSession(webApp.id, tooLong)).toBeUndefined();
		expect(replySurfaceSession).not.toHaveBeenCalled();
		expect(startSurfaceSession).not.toHaveBeenCalled();
		expect(store.state.error).toBe(
			"This message is 16,652 characters. A message can be up to 16,000. Shorten it to send it.",
		);
		expect(store.state.error).not.toMatch(/relation|constraint|qorpera_/);

		const whole = "a".repeat(16_000);
		write(whole);
		expect(note.getAttribute("role")).toBeNull();
		form.dispatchEvent(new Event("submit", { cancelable: true }));
		await flush();
		expect(replySurfaceSession).toHaveBeenCalledWith(SESSION, whole);
		expect(input.value).toBe("");
		expect(note.textContent).toBe("");

		view.dispose();
		store.dispose();
	});

	it("formats singular and plural diff stats and plain-English app-host deploy failure banners", async () => {
		let failedSurface = appSummary({
			publishStatus: "failed",
			lastPublishError: "APP_HOST_DEPLOY_FAILED_422",
			publishBeingFixed: false,
		});
		const track = session([], {
			id: SESSION,
			surfaceId: failedSurface.id,
			title: "Hybrid config",
			state: "ready",
			openChangeCount: 2,
			changes: [
				change(CHANGES[0], 1, "staged", {
					sessionId: SESSION,
					surfaceId: failedSurface.id,
					title: "Single-file config fix",
					diffStats: { filesChanged: 1, additions: 2, deletions: 9 },
				}),
				change(CHANGES[1], 2, "staged", {
					sessionId: SESSION,
					surfaceId: failedSurface.id,
					title: "Multi-file feature",
					diffStats: { filesChanged: 2, additions: 14, deletions: 3 },
				}),
			],
		});
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [failedSurface]),
			getSurfaceWorkspace: vi.fn(async () => workspace([track], { surface: failedSurface })),
			surfaceSessionImages: vi.fn(async () => ({ sessionId: SESSION, messages: [] })),
		});
		const store = storeWith(client);
		await store.load();
		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "web-app");
		document.body.append(view.el);
		for (let i = 0; i < 3; i++) {
			await flush();
			view.update();
		}

		expect(view.el.textContent).toContain("1 file · +2 / -9");
		expect(view.el.textContent).not.toContain("1 files · +2 / -9");
		expect(view.el.textContent).toContain("2 files · +14 / -3");

		const warnBanner = view.el.querySelector(".workbench-banner.is-warn")!;
		expect(warnBanner.textContent).toContain("The app server could not start cleanly, so nothing was published.");
		expect(warnBanner.querySelector(".workbench-banner-detail-text")?.textContent).toBe("APP_HOST_DEPLOY_FAILED_422");

		failedSurface = {
			...failedSurface,
			lastPublishError: "The operation was aborted due to timeout",
		};
		await store.refreshSurfaces();
		view.update();
		const timeoutBanner = view.el.querySelector(".workbench-banner.is-warn")!;
		expect(timeoutBanner.textContent).toContain(
			"Publishing timed out before finishing, so nothing was published. Try again.",
		);
		expect(timeoutBanner.querySelector(".workbench-banner-detail-text")?.textContent).toBe(
			"The operation was aborted due to timeout",
		);

		view.dispose();
		store.dispose();
	});

	it("syncs reminted kept preview passes, singularizes Combine selection, restores track preview on Combine exit, and settles stale step dots", async () => {
		const webApp = appSummary();
		let trackA: SurfaceSession = session(["staged"], {
			id: SESSION,
			surfaceId: webApp.id,
			title: "3D Canvas Studio",
			state: "ready",
			progressSteps: [
				{ id: "s1", label: "Build studio canvas", status: "done" },
				{ id: "s2", label: "Verify layout", status: "in_progress" },
			],
		});
		const trackB: SurfaceSession = session(["staged"], {
			id: SESSION_2,
			surfaceId: webApp.id,
			title: "Room Dimensions Badge",
			state: "failed",
			progressSteps: [{ id: "b1", label: "Run typecheck", status: "in_progress" }],
			changes: [
				change(CHANGES[1], 1, "staged", { sessionId: SESSION_2, surfaceId: webApp.id, title: "Badge overlay" }),
			],
		});
		let currentPreview: SurfacePreviewCompositionState = {
			surfaceId: webApp.id,
			mode: "single",
			selectedSessionId: SESSION,
			previewScope: "track",
			primary: {
				previewId: PREVIEW_IDS[0],
				status: "failed",
				doorActionUrl: null,
				memberPass: null,
				activeRoute: "/",
				toggledChangeIds: [CHANGES[0]],
				conflictReport: null,
				errorDetail: "Reconciliation session timed out after worker retry",
				kept: {
					previewId: PREVIEW_IDS[1],
					doorActionUrl: "https://stifteren-web-app--p0.qorpera.site/__qorpera/member",
					memberPass: null,
				},
				fixing: false,
			},
			compareFrames: [],
		};
		const mintPreviewPass = vi.fn(async (previewId: string) => ({
			previewId,
			doorActionUrl: "https://stifteren-web-app--p0.qorpera.site/__qorpera/member",
			memberPass: VALID_PASS,
		}));
		const selectSurfaceTrackPreview = vi.fn(
			async (_surfaceId: string, opts?: { sessionId?: string | null; activeRoute?: string }) => {
				currentPreview = {
					surfaceId: webApp.id,
					mode: "single",
					selectedSessionId: opts?.sessionId ?? null,
					previewScope: "track",
					primary: {
						previewId: PREVIEW_IDS[0],
						status: "ready",
						doorActionUrl: "https://stifteren-web-app--p0.qorpera.site/__qorpera/member",
						memberPass: VALID_PASS,
						activeRoute: opts?.activeRoute ?? "/",
						toggledChangeIds: [CHANGES[0]],
						conflictReport: null,
						errorDetail: null,
					},
					compareFrames: [],
				};
				return currentPreview;
			},
		);
		const combineSurfaceTracks = vi.fn(
			async (_surfaceId: string, sessionIds: readonly string[]): Promise<SurfaceCombineTracksResult> => {
				currentPreview = {
					surfaceId: webApp.id,
					mode: "single",
					selectedSessionId: null,
					previewScope: "explicit",
					primary: {
						previewId: PREVIEW_IDS[1],
						status: "ready",
						doorActionUrl: "https://stifteren-web-app--p0.qorpera.site/__qorpera/member",
						memberPass: VALID_PASS,
						activeRoute: "/",
						toggledChangeIds: [CHANGES[0], CHANGES[1]],
						conflictReport: null,
						errorDetail: null,
					},
					compareFrames: [],
				};
				return { mode: "preview", sessionIds, previewState: currentPreview };
			},
		);
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [webApp]),
			getSurfaceWorkspace: vi.fn(async () =>
				workspace([trackA, trackB], { surface: webApp, previewState: currentPreview }),
			),
			mintPreviewPass,
			selectSurfaceTrackPreview,
			combineSurfaceTracks,
		});
		const store = storeWith(client);
		await store.load();
		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "web-app");
		document.body.append(view.el);
		const unsub = store.store.subscribe(() => view.update());
		for (let i = 0; i < 4; i++) {
			await flush();
			view.update();
		}

		expect(mintPreviewPass).toHaveBeenCalledWith(PREVIEW_IDS[1]);
		const staging = view.el.querySelector<HTMLIFrameElement>(".surface-door-stage iframe.is-staging")!;
		expect(staging).not.toBeNull();
		const postMessage = vi.fn();
		const fakeWin = { postMessage } as unknown as Window;
		Object.defineProperty(staging, "contentWindow", { configurable: true, value: fakeWin });
		const readyEvent = new MessageEvent("message", {
			origin: location.origin,
			data: { type: SITE_DOOR_READY },
		});
		Object.defineProperty(readyEvent, "source", { value: fakeWin });
		window.dispatchEvent(readyEvent);
		expect(postMessage).toHaveBeenCalledWith(
			expect.objectContaining({ type: SITE_DOOR_PASS, pass: VALID_PASS }),
			location.origin,
		);
		const shownEvent = new MessageEvent("message", {
			origin: location.origin,
			data: { type: SITE_DOOR_SHOWN },
		});
		Object.defineProperty(shownEvent, "source", { value: fakeWin });
		window.dispatchEvent(shownEvent);
		expect(view.el.querySelector(".surface-door-stage iframe.is-shown")).toBe(staging);
		expect(view.el.querySelector<HTMLElement>(".surface-door-stage .surface-frame.is-waiting")?.hidden).toBe(true);
		expect(view.el.querySelector<HTMLElement>(".surface-preview-pill")?.textContent).toBe(
			"The preview could not be built.",
		);

		const stepDots = [...view.el.querySelectorAll(".workbench-step-dot")].map((el) => el.className);
		expect(stepDots).toEqual(["workbench-step-dot is-done", "workbench-step-dot is-done"]);

		trackA = { ...trackA, state: "needs_input" };
		await store.refreshWorkspace(SURFACE);
		view.update();
		expect([...view.el.querySelectorAll(".workbench-step-dot")].map((el) => el.className)).toEqual([
			"workbench-step-dot is-done",
			"workbench-step-dot is-pending",
		]);

		trackA = { ...trackA, state: "running" };
		await store.refreshWorkspace(SURFACE);
		view.update();
		expect([...view.el.querySelectorAll(".workbench-step-dot")].map((el) => el.className)).toEqual([
			"workbench-step-dot is-done",
			"workbench-step-dot is-in_progress",
		]);

		view.el.querySelector<HTMLButtonElement>(`[data-act="select-track"][data-session="${SESSION_2}"]`)!.click();
		await flush();
		view.update();
		expect([...view.el.querySelectorAll(".workbench-step-dot")].map((el) => el.className)).toEqual([
			"workbench-step-dot is-failed",
		]);

		view.el.querySelector<HTMLButtonElement>(`[data-act="select-track"][data-session="${SESSION}"]`)!.click();
		await flush();
		view.update();
		view.el.querySelector<HTMLButtonElement>('[data-act="toggle-combine"]')!.click();
		view.update();
		view.el.querySelector<HTMLButtonElement>(`[data-act="toggle-combine-item"][data-session="${SESSION}"]`)!.click();
		view.update();
		expect(view.el.querySelector(".workbench-combine-hint")?.textContent).toBe("1 track selected");

		view.el
			.querySelector<HTMLButtonElement>(`[data-act="toggle-combine-item"][data-session="${SESSION_2}"]`)!
			.click();
		view.update();
		expect(view.el.querySelector(".workbench-combine-hint")?.textContent).toBe("2 tracks selected");

		view.el.querySelector<HTMLButtonElement>('[data-act="combine-preview"]')!.click();
		await flush();
		view.update();
		expect(view.el.querySelector(".workbench-preview-scope")?.textContent).toBe("Combined (2 tracks)");

		const selectCallsBeforeExit = selectSurfaceTrackPreview.mock.calls.length;
		view.el.querySelector<HTMLButtonElement>('[data-act="toggle-combine"]')!.click();
		await flush();
		view.update();
		expect(selectSurfaceTrackPreview).toHaveBeenCalledTimes(selectCallsBeforeExit + 1);
		expect(selectSurfaceTrackPreview).toHaveBeenLastCalledWith(SURFACE, { sessionId: SESSION, activeRoute: "/" });
		expect(view.el.querySelector(".workbench-preview-scope")?.textContent).toBe("Isolated track preview");

		unsub();
		view.dispose();
		store.dispose();
	});

	it("resyncs isolated preview when active tracks drop below two during combine and guards against late combine responses", async () => {
		const webApp = appSummary();
		const trackA = session(["staged"], { id: SESSION, surfaceId: webApp.id, title: "Track A" });
		const trackB = session(["staged"], {
			id: SESSION_2,
			surfaceId: webApp.id,
			title: "Track B",
			changes: [change(CHANGES[1], 1, "staged", { sessionId: SESSION_2, surfaceId: webApp.id, title: "Stage B" })],
		});
		let activeSessions: SurfaceSession[] = [trackA, trackB];
		let currentPreview: SurfacePreviewCompositionState = {
			surfaceId: webApp.id,
			mode: "single",
			selectedSessionId: SESSION_2,
			previewScope: "track",
			primary: {
				previewId: PREVIEW_IDS[0],
				status: "ready",
				doorActionUrl: "https://stifteren-web-app--p0.qorpera.site/__qorpera/member",
				memberPass: VALID_PASS,
				activeRoute: "/",
				toggledChangeIds: [CHANGES[1]],
				conflictReport: null,
				errorDetail: null,
			},
			compareFrames: [],
		};
		const selectSurfaceTrackPreview = vi.fn(
			async (_surfaceId: string, opts?: { sessionId?: string | null; activeRoute?: string }) => {
				const sid = opts?.sessionId ?? null;
				currentPreview = {
					surfaceId: webApp.id,
					mode: "single",
					selectedSessionId: sid,
					previewScope: "track",
					primary: {
						previewId: PREVIEW_IDS[0],
						status: sid ? "ready" : "live_baseline",
						doorActionUrl: sid ? "https://stifteren-web-app--p0.qorpera.site/__qorpera/member" : null,
						memberPass: sid ? VALID_PASS : null,
						activeRoute: opts?.activeRoute ?? "/",
						toggledChangeIds: sid === SESSION ? [CHANGES[0]] : sid === SESSION_2 ? [CHANGES[1]] : [],
						conflictReport: null,
						errorDetail: null,
					},
					compareFrames: [],
				};
				return currentPreview;
			},
		);
		let releaseCombine: ((value: SurfaceCombineTracksResult) => void) | undefined;
		const combineSurfaceTracks = vi.fn(
			(_surfaceId: string, sessionIds: readonly string[]): Promise<SurfaceCombineTracksResult> =>
				new Promise((resolve) => {
					releaseCombine = resolve;
					if (!holdCombine) {
						currentPreview = {
							surfaceId: webApp.id,
							mode: "single",
							selectedSessionId: null,
							previewScope: "explicit",
							primary: {
								previewId: PREVIEW_IDS[1],
								status: "ready",
								doorActionUrl: "https://stifteren-web-app--p0.qorpera.site/__qorpera/member",
								memberPass: VALID_PASS,
								activeRoute: "/",
								toggledChangeIds: [CHANGES[0], CHANGES[1]],
								conflictReport: null,
								errorDetail: null,
							},
							compareFrames: [],
						};
						resolve({ mode: "preview", sessionIds, previewState: currentPreview });
					}
				}),
		);
		let holdCombine = true;
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [webApp]),
			getSurfaceWorkspace: vi.fn(async () =>
				workspace(activeSessions, { surface: webApp, previewState: currentPreview }),
			),
			selectSurfaceTrackPreview,
			combineSurfaceTracks,
		});
		const store = storeWith(client);
		await store.load();
		store.selectTrack(SURFACE, SESSION_2);
		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "web-app");
		document.body.append(view.el);
		const unsub = store.store.subscribe(() => view.update());
		for (let i = 0; i < 3; i++) {
			await flush();
			view.update();
		}

		view.el.querySelector<HTMLButtonElement>('[data-act="toggle-combine"]')!.click();
		view.update();
		view.el.querySelector<HTMLButtonElement>(`[data-act="toggle-combine-item"][data-session="${SESSION}"]`)!.click();
		view.el
			.querySelector<HTMLButtonElement>(`[data-act="toggle-combine-item"][data-session="${SESSION_2}"]`)!
			.click();
		view.update();
		view.el.querySelector<HTMLButtonElement>('[data-act="combine-preview"]')!.click();
		await flush();
		view.update();
		expect(view.el.querySelector<HTMLButtonElement>('[data-act="toggle-combine"]')?.disabled).toBe(true);

		view.el.querySelector<HTMLButtonElement>('[data-act="new-track"]')!.click();
		await flush();
		view.update();
		const callsBeforeLateCombine = selectSurfaceTrackPreview.mock.calls.length;
		const lateExplicit: SurfacePreviewCompositionState = {
			surfaceId: webApp.id,
			mode: "single",
			selectedSessionId: null,
			previewScope: "explicit",
			primary: {
				previewId: PREVIEW_IDS[1],
				status: "ready",
				doorActionUrl: "https://stifteren-web-app--p0.qorpera.site/__qorpera/member",
				memberPass: VALID_PASS,
				activeRoute: "/",
				toggledChangeIds: [CHANGES[0], CHANGES[1]],
				conflictReport: null,
				errorDetail: null,
			},
			compareFrames: [],
		};
		currentPreview = lateExplicit;
		releaseCombine?.({ mode: "preview", sessionIds: [SESSION, SESSION_2], previewState: lateExplicit });
		await flush();
		await flush();
		view.update();
		expect(selectSurfaceTrackPreview).toHaveBeenCalledTimes(callsBeforeLateCombine + 1);
		expect(selectSurfaceTrackPreview).toHaveBeenLastCalledWith(SURFACE, { sessionId: null, activeRoute: "/" });

		holdCombine = false;
		view.el.querySelector<HTMLButtonElement>(`[data-act="select-track"][data-session="${SESSION_2}"]`)!.click();
		await flush();
		view.update();
		view.el.querySelector<HTMLButtonElement>('[data-act="toggle-combine"]')!.click();
		view.update();
		view.el.querySelector<HTMLButtonElement>(`[data-act="toggle-combine-item"][data-session="${SESSION}"]`)!.click();
		view.el
			.querySelector<HTMLButtonElement>(`[data-act="toggle-combine-item"][data-session="${SESSION_2}"]`)!
			.click();
		view.update();
		view.el.querySelector<HTMLButtonElement>('[data-act="combine-preview"]')!.click();
		await flush();
		view.update();
		expect(view.el.querySelector(".workbench-preview-scope")?.textContent).toBe("Combined (2 tracks)");

		const callsBeforeDrop = selectSurfaceTrackPreview.mock.calls.length;
		activeSessions = [trackB];
		await store.refreshWorkspace(SURFACE);
		await flush();
		await flush();
		view.update();
		expect(selectSurfaceTrackPreview).toHaveBeenCalledTimes(callsBeforeDrop + 1);
		expect(selectSurfaceTrackPreview).toHaveBeenLastCalledWith(SURFACE, { sessionId: SESSION_2, activeRoute: "/" });
		expect(view.el.querySelector(".workbench-preview-scope")?.textContent).toBe("Isolated track preview");

		unsub();
		view.dispose();
		store.dispose();
	});
});
