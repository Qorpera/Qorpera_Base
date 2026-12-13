// @vitest-environment jsdom
import type { StepSurfaceHistoryResult, SurfaceHistoryState, SurfaceSummary } from "@qorpera/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearLocalSandboxCache } from "../src/app/surfaces-store.ts";
import { SurfaceView } from "../src/app/views/surface-view.ts";
import {
	fakeClient,
	fakeSiteHosting,
	HOSTED_SITE,
	MESSAGE_IDS,
	SESSION,
	session,
	sessionMessage,
	storeWith,
	summary,
	workspace,
} from "./surface-fixtures.ts";
import "./register-lazy.ts";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const DASHBOARD_ID = "22222222-2222-4222-8222-222222222291";
const IDENTITY_ID = "22222222-2222-4222-8222-222222222292";
const WEB_APP_ID = "22222222-2222-4222-8222-222222222293";
const JOB_ID = "88888888-8888-4888-8888-888888888881";

function historyState(overrides: Partial<SurfaceHistoryState> = {}): SurfaceHistoryState {
	return {
		totalCount: 2,
		cursorSeq: 2,
		canBack: true,
		canForward: false,
		busy: false,
		backTitle: "Add temperature cards",
		forwardTitle: null,
		...overrides,
	};
}

function dashboardSurface(overrides: Partial<SurfaceSummary> = {}): SurfaceSummary {
	return summary({
		id: DASHBOARD_ID,
		slug: "server-analytics",
		title: "Server Analytics",
		archetype: "live_build",
		kind: "dashboard",
		icon: "figure:bars",
		sourceKind: "code_repo",
		repositoryKey: "surfaces/server-analytics",
		siteSlug: "stifteren-server-analytics",
		liveUrl: "https://stifteren-server-analytics.qorpera.site/",
		autoPublish: true,
		directApply: true,
		history: historyState(),
		activeSessionCount: 0,
		runningSessionCount: 0,
		pendingChangeCount: 0,
		...overrides,
	});
}

function identitySurface(overrides: Partial<SurfaceSummary> = {}): SurfaceSummary {
	return summary({
		id: IDENTITY_ID,
		slug: "identity",
		title: "Identity",
		archetype: "studio",
		kind: "identity",
		icon: "spark",
		sourceKind: "folder",
		repositoryKey: null,
		folderRoot: "identity",
		siteSlug: null,
		previewMode: "studio_overlay",
		liveUrl: null,
		autoPublish: true,
		directApply: true,
		history: historyState({ canForward: true, forwardTitle: "Refine typography" }),
		activeSessionCount: 0,
		runningSessionCount: 0,
		pendingChangeCount: 0,
		...overrides,
	});
}

afterEach(() => {
	clearLocalSandboxCache();
	document.body.replaceChildren();
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("Direct-Apply simple surfaces UX", () => {
	it("renders live code-backed dashboard surfaces in single-canvas Direct-Apply mode with Back/Forward, settings button, and no workbench or sidepanel", async () => {
		const dash = dashboardSurface({
			history: historyState({
				canBack: true,
				canForward: true,
				backTitle: "Add load chart",
				forwardTitle: "Add thermal spread",
			}),
		});
		const hosting = fakeSiteHosting({
			entry: { slug: "stifteren-server-analytics", isPublic: false, domains: [] },
			hostsDomain: "qorpera.site",
		});
		const stepSurfaceHistory = vi.fn(
			async (surfaceId: string, direction: "back" | "forward"): Promise<StepSurfaceHistoryResult> => ({
				jobId: JOB_ID,
				surfaceId,
				direction,
				fromSeq: 2,
				toSeq: direction === "back" ? 1 : 3,
				history: historyState({ busy: true }),
			}),
		);
		let currentDash = dash;
		const getSurfaceWorkspace = vi.fn(async () => workspace([], { surface: currentDash }));
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [currentDash]),
				getSurfaceWorkspace,
				stepSurfaceHistory,
			}),
		);
		await store.load();
		await store.openSurface("server-analytics");

		const mountEl = document.createElement("div");
		mountEl.className = "fake-live-dashboard";
		const view = new SurfaceView(
			{
				store,
				mount: () => ({ el: mountEl, update: () => undefined, dispose: () => undefined }),
				openMigration: () => undefined,
				isSiteLive: () => true,
				siteHosting: () => ({
					siteId: HOSTED_SITE,
					client: hosting.client,
				}),
			},
			"server-analytics",
		);
		document.body.append(view.el);
		await flush();
		view.update();

		expect(view.el.classList.contains("is-direct-apply")).toBe(true);
		expect(view.el.querySelector(".workbench")).toBeNull();
		expect(view.el.querySelector<HTMLElement>(".surface-drawer")?.hidden).toBe(true);
		expect(view.el.querySelector<HTMLElement>(".surface-panel-toggle")?.hidden).toBe(true);
		expect(view.el.querySelector<HTMLElement>(".surface-notch")?.hidden).toBe(true);
		expect(view.el.querySelector<HTMLElement>(".surface-frames")?.hidden).toBe(true);
		expect(view.el.querySelector(".fake-live-dashboard")).not.toBeNull();
		expect(view.el.querySelector<HTMLTextAreaElement>(".surface-input")?.placeholder).toBe(
			"Describe a change — it applies live",
		);

		const controls = view.el.querySelector<HTMLElement>(".surface-history-controls")!;
		expect(controls.hidden).toBe(false);
		const backBtn = controls.querySelector<HTMLButtonElement>('[data-act="history-back"]')!;
		const forwardBtn = controls.querySelector<HTMLButtonElement>('[data-act="history-forward"]')!;
		expect(backBtn.disabled).toBe(false);
		expect(forwardBtn.disabled).toBe(false);
		expect(backBtn.title).toContain("Add load chart");
		expect(forwardBtn.title).toContain("Add thermal spread");

		const settingsSlot = controls.querySelector<HTMLElement>(".surface-history-settings")!;
		expect(settingsSlot.hidden).toBe(false);
		expect(settingsSlot.querySelector("button.surface-pill-address")).not.toBeNull();

		backBtn.click();
		await flush();
		expect(stepSurfaceHistory).toHaveBeenCalledWith(DASHBOARD_ID, "back");

		stepSurfaceHistory.mockClear();
		currentDash = dashboardSurface({
			history: historyState({ canBack: true, canForward: true, busy: false }),
		});
		await store.refreshWorkspace(DASHBOARD_ID);
		view.update();

		const input = view.el.querySelector<HTMLTextAreaElement>(".surface-input")!;
		input.focus();
		input.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true }));
		await flush();
		expect(stepSurfaceHistory).not.toHaveBeenCalled();

		input.blur();
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true }));
		await flush();
		expect(stepSurfaceHistory).toHaveBeenCalledWith(DASHBOARD_ID, "back");

		stepSurfaceHistory.mockClear();
		await store.refreshWorkspace(DASHBOARD_ID);
		view.update();

		window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, shiftKey: true, bubbles: true }));
		await flush();
		expect(stepSurfaceHistory).toHaveBeenCalledWith(DASHBOARD_ID, "forward");

		view.dispose();
		store.dispose();
	});

	it("renders Studio surfaces in Direct-Apply mode while keeping Website staged and Web App in App Workbench", async () => {
		const idSurf = identitySurface();
		const siteSurf = summary({ directApply: false });
		const appSurf = summary({
			id: WEB_APP_ID,
			slug: "web-app",
			title: "Web App",
			archetype: "live_build",
			kind: "web_app",
			icon: "figure:monitor",
			directApply: false,
		});
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [idSurf, siteSurf, appSurf]),
				getSurfaceWorkspace: vi.fn(async (id: string) => {
					if (id === IDENTITY_ID) return workspace([], { surface: idSurf });
					if (id === WEB_APP_ID) return workspace([], { surface: appSurf });
					return workspace([session(["staged"])], { surface: siteSurf });
				}),
			}),
		);
		await store.load();
		await store.openSurface("identity");

		const studioView = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "identity");
		document.body.append(studioView.el);
		await flush();
		studioView.update();
		expect(studioView.el.classList.contains("is-direct-apply")).toBe(true);
		expect(studioView.el.querySelector<HTMLElement>(".surface-history-controls")?.hidden).toBe(false);
		expect(studioView.el.querySelector<HTMLElement>(".surface-history-settings")?.hidden).toBe(true);
		expect(studioView.el.querySelector<HTMLElement>(".surface-panel-toggle")?.hidden).toBe(true);
		expect(studioView.el.querySelector<HTMLElement>(".surface-notch")?.hidden).toBe(true);
		expect(studioView.el.querySelector<HTMLElement>(".surface-drawer")?.hidden).toBe(true);
		studioView.dispose();

		await store.openSurface("website");
		const siteView = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "website");
		document.body.append(siteView.el);
		await flush();
		siteView.update();
		expect(siteView.el.classList.contains("is-direct-apply")).toBe(false);
		expect(siteView.el.querySelector<HTMLElement>(".surface-history-controls")?.hidden).toBe(true);
		expect(siteView.el.querySelector<HTMLElement>(".surface-agents-window")?.hidden).toBe(true);
		expect(siteView.el.querySelector<HTMLElement>(".surface-notch")?.hidden).toBe(false);
		siteView.dispose();

		expect(store.isDirectApply(appSurf)).toBe(false);
		store.dispose();
	});

	it("manages the compact floating Running Agents window across working, needs_input, reply, stop, dismiss, and publish retry", async () => {
		const dash = dashboardSurface({ activeSessionCount: 1, runningSessionCount: 1 });
		const workingSession = session([], {
			surfaceId: DASHBOARD_ID,
			title: "Build Node Health tab",
			state: "running",
			currentActivity: "Querying fleet telemetry",
			progressSteps: [
				{ id: "s1", label: "Wire secrets", status: "done" },
				{ id: "s2", label: "Build UI", status: "in_progress" },
			],
		});
		const replySurfaceSession = vi.fn(async () => workingSession);
		const cancelSurfaceSessionTurn = vi.fn(async () => workingSession);
		const discardSurfaceSession = vi.fn(async () => ({ ...workingSession, state: "discarded" as const }));
		const publishSurface = vi.fn(async () => dashboardSurface({ publishStatus: "publishing" }));
		let currentWs = workspace([workingSession], { surface: dash });

		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [currentWs.surface]),
				getSurfaceWorkspace: vi.fn(async () => currentWs),
				replySurfaceSession,
				cancelSurfaceSessionTurn,
				discardSurfaceSession,
				publishSurface,
			}),
		);
		await store.load();
		await store.openSurface("server-analytics");

		const view = new SurfaceView(
			{ store, mount: () => undefined, openMigration: () => undefined, isSiteLive: () => true },
			"server-analytics",
		);
		document.body.append(view.el);
		await flush();
		view.update();

		const win = view.el.querySelector<HTMLElement>(".surface-agents-window")!;
		const pill = win.querySelector<HTMLButtonElement>(".surface-agents-pill")!;
		const card = win.querySelector<HTMLElement>(".surface-agents-card")!;
		expect(win.hidden).toBe(false);
		expect(pill.hidden).toBe(false);
		expect(card.hidden).toBe(true);
		expect(pill.textContent).toContain("1 agent working");

		pill.click();
		expect(pill.hidden).toBe(true);
		expect(card.hidden).toBe(false);
		expect(card.textContent).toContain("Build Node Health tab");
		expect(card.textContent).toContain("Querying fleet telemetry");
		expect(card.textContent).toContain("1/2 · Build UI");

		card.querySelector<HTMLButtonElement>('[data-agents-act="stop"]')!.click();
		await flush();
		expect(cancelSurfaceSessionTurn).toHaveBeenCalledWith(SESSION);

		card.querySelector<HTMLButtonElement>(".surface-agents-collapse")!.click();
		expect(card.hidden).toBe(true);

		const checking = session([], {
			surfaceId: DASHBOARD_ID,
			state: "needs_input",
			approvalBlock: "verification",
		});
		const delegated = session([], {
			surfaceId: DASHBOARD_ID,
			state: "running",
			id: "00000000-0000-4000-8000-000000000033",
			missionId: "00000000-0000-4000-8000-000000000043",
			approvalBlock: "mission",
		});
		currentWs = workspace([checking, delegated], { surface: dash });
		await store.refreshWorkspace(DASHBOARD_ID);
		view.update();
		expect(win.hidden).toBe(true);

		const askingSession = session([], {
			surfaceId: DASHBOARD_ID,
			approvalBlock: "verification",
			missionId: delegated.missionId,
			title: "Choose refresh cadence",
			state: "needs_input",
			updatedAt: "2026-12-03T11:05:00.000Z",
			question: { text: "How often should node temperatures refresh?", options: ["5 seconds", "15 seconds"] },
		});
		currentWs = workspace([askingSession], {
			surface: dashboardSurface({ activeSessionCount: 1, needsAttentionCount: 1 }),
		});
		await store.refreshWorkspace(DASHBOARD_ID);
		view.update();

		expect(card.hidden).toBe(false);
		expect(card.textContent).toContain("How often should node temperatures refresh?");
		const firstOpt = card.querySelector<HTMLButtonElement>('[data-agents-act="option"][data-option="5 seconds"]')!;
		firstOpt.click();
		await flush();
		expect(replySurfaceSession).toHaveBeenCalledWith(SESSION, "5 seconds");

		replySurfaceSession.mockClear();
		const repliedSession = session([], {
			surfaceId: DASHBOARD_ID,
			title: "Node Health ready",
			state: "ready",
			updatedAt: "2026-12-03T11:06:00.000Z",
			messages: [sessionMessage(MESSAGE_IDS[0], "agent", "Node Health is live with load, spread, and thermals.")],
		});
		currentWs = workspace([repliedSession], {
			surface: dashboardSurface({
				activeSessionCount: 1,
				publishStatus: "failed",
				lastPublishError: "Health check timed out on /healthz",
			}),
		});
		await store.refreshWorkspace(DASHBOARD_ID);
		view.update();

		expect(card.textContent).toContain("Node Health is live with load, spread, and thermals.");
		expect(card.textContent).toContain("Health check timed out on /healthz");

		const replyInput = card.querySelector<HTMLInputElement>("input.surface-agent-reply-input")!;
		replyInput.value = "Add disk I/O next";
		replyInput.dispatchEvent(new Event("input", { bubbles: true }));
		card
			.querySelector<HTMLFormElement>("form.surface-agent-reply")!
			.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		await flush();
		expect(replySurfaceSession).toHaveBeenCalledWith(SESSION, "Add disk I/O next");

		card.querySelector<HTMLButtonElement>('[data-agents-act="retry-publish"]')!.click();
		await flush();
		expect(publishSurface).toHaveBeenCalledWith(DASHBOARD_ID);

		card.querySelector<HTMLButtonElement>('[data-agents-act="dismiss"]')!.click();
		await flush();
		expect(discardSurfaceSession).toHaveBeenCalledWith(SESSION);

		currentWs = workspace([], { surface: dashboardSurface({ activeSessionCount: 0, publishStatus: "idle" }) });
		await store.refreshWorkspace(DASHBOARD_ID);
		view.update();
		expect(win.hidden).toBe(true);

		view.dispose();
		store.dispose();
	});

	it("surfaces history step errors with retry, gates viewers from history stepping, and does not discard on stop failure", async () => {
		const failedHistDash = dashboardSurface({
			history: historyState({
				canBack: true,
				canForward: true,
				lastError: "Files changed outside this history step; cannot safely step version",
				lastErrorDirection: "back",
			}),
		});
		const workingSession = session([], {
			surfaceId: DASHBOARD_ID,
			title: "Update chart",
			state: "running",
		});
		const stepSurfaceHistory = vi.fn(
			async (surfaceId: string, direction: "back" | "forward"): Promise<StepSurfaceHistoryResult> => ({
				jobId: JOB_ID,
				surfaceId,
				direction,
				fromSeq: 2,
				toSeq: 1,
				history: historyState({ busy: true }),
			}),
		);
		const cancelSurfaceSessionTurn = vi.fn(async () => {
			throw new Error("Transient cancel failure");
		});
		const discardSurfaceSession = vi.fn(async () => ({ ...workingSession, state: "discarded" as const }));

		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [failedHistDash]),
				getSurfaceWorkspace: vi.fn(async () => workspace([workingSession], { surface: failedHistDash })),
				stepSurfaceHistory,
				cancelSurfaceSessionTurn,
				discardSurfaceSession,
			}),
		);
		await store.load();
		await store.openSurface("server-analytics");

		const viewerView = new SurfaceView(
			{
				store,
				mount: () => undefined,
				openMigration: () => undefined,
				isSiteLive: () => true,
				canWrite: () => false,
			},
			"server-analytics",
		);
		document.body.append(viewerView.el);
		await flush();
		viewerView.update();

		const viewerBack = viewerView.el.querySelector<HTMLButtonElement>('[data-act="history-back"]')!;
		const viewerForward = viewerView.el.querySelector<HTMLButtonElement>('[data-act="history-forward"]')!;
		expect(viewerBack.disabled).toBe(true);
		expect(viewerForward.disabled).toBe(true);
		const viewerUndoEvent = new KeyboardEvent("keydown", {
			key: "z",
			metaKey: true,
			bubbles: true,
			cancelable: true,
		});
		window.dispatchEvent(viewerUndoEvent);
		await flush();
		expect(viewerUndoEvent.defaultPrevented).toBe(false);
		expect(stepSurfaceHistory).not.toHaveBeenCalled();
		expect(viewerView.el.querySelector('[data-agents-act="retry-history"]')).toBeNull();
		viewerView.dispose();

		const memberView = new SurfaceView(
			{
				store,
				mount: () => undefined,
				openMigration: () => undefined,
				isSiteLive: () => true,
				canWrite: () => true,
			},
			"server-analytics",
		);
		document.body.append(memberView.el);
		await flush();
		memberView.update();

		const card = memberView.el.querySelector<HTMLElement>(".surface-agents-card")!;
		expect(card.hidden).toBe(false);
		expect(card.textContent).toContain("Files changed outside this history step; cannot safely step version");

		card.querySelector<HTMLButtonElement>('[data-agents-act="retry-history"]')!.click();
		await flush();
		expect(stepSurfaceHistory).toHaveBeenCalledWith(DASHBOARD_ID, "back");

		card.querySelector<HTMLButtonElement>('[data-agents-act="stop"]')!.click();
		await flush();
		expect(cancelSurfaceSessionTurn).toHaveBeenCalledWith(SESSION);
		expect(discardSurfaceSession).not.toHaveBeenCalled();

		memberView.dispose();
		store.dispose();
	});
});
