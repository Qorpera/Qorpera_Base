// @vitest-environment jsdom
import type { SurfacePreviewCompositionState, SurfaceSession, SurfaceSessionArtifact } from "@qorpera/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isAppWorkbenchSurface } from "../src/app/surface-kinds.ts";
import { SITE_DOOR_PASS, SITE_DOOR_READY, SITE_DOOR_SHOWN } from "../src/app/views/site-view.ts";
import { SurfaceRail } from "../src/app/views/surface-rail.ts";
import { type SurfaceMount, SurfaceView, type SurfaceViewHost } from "../src/app/views/surface-view.ts";
import {
	PAGE_CONTENT,
	PAGE_FRAME_URL,
	PAGE_PATCH,
	PAGE_PATCH_READY,
	PAGE_PATCHED,
	PAGE_READY,
} from "../src/ui/page-frame.ts";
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
const ARTIFACT_MOCKUP_2 = "88888888-8888-4888-8888-888888888883";
const HOSTED_SITE = "99999999-9999-4999-8999-999999999991";
const DOOR_URL = "https://stifteren-web-app--p0.qorpera.site/__qorpera/member";

type Store = ReturnType<typeof storeWith>;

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

function trackPreview(
	sessionId: string | null,
	overrides: Partial<SurfacePreviewCompositionState["primary"]> = {},
): SurfacePreviewCompositionState {
	return {
		surfaceId: SURFACE,
		mode: "single",
		selectedSessionId: sessionId,
		previewScope: "track",
		primary: {
			previewId: PREVIEW_IDS[0],
			status: "ready",
			doorActionUrl: DOOR_URL,
			memberPass: VALID_PASS,
			activeRoute: "/",
			toggledChangeIds: [CHANGES[0]],
			conflictReport: null,
			errorDetail: null,
			...overrides,
		},
		compareFrames: [],
	};
}

async function mountApp(store: Store, host: Partial<SurfaceViewHost> = {}, turns = 3): Promise<SurfaceView> {
	const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined, ...host }, "web-app");
	document.body.append(view.el);
	for (let i = 0; i < turns; i++) {
		await flush();
		view.update();
	}
	return view;
}

function q<T extends Element = HTMLElement>(view: SurfaceView, selector: string): T {
	const found = view.el.querySelector<T>(selector);
	if (!found) throw new Error(`Missing ${selector}`);
	return found;
}

function press(view: SurfaceView, selector: string): void {
	q<HTMLElement>(view, selector).click();
}

async function openSession(view: SurfaceView, sessionId: string): Promise<void> {
	press(view, `[data-act="open-session"][data-session="${sessionId}"]`);
	await flush();
	view.update();
}

async function closeSession(view: SurfaceView): Promise<void> {
	press(view, '[data-act="close-session"]');
	await flush();
	view.update();
}

const sheet = (view: SurfaceView) => q(view, ".workbench-sheet");
const panel = (view: SurfaceView) => q(view, ".workbench-panel");
const headState = (view: SurfaceView) => view.el.querySelector(".workbench-sheet-head .workbench-session-state");
const doorStage = (view: SurfaceView) => q(view, ".workbench-preview-pane .surface-door-stage");
const panelButton = (view: SurfaceView, tab: string) =>
	q<HTMLButtonElement>(view, `[data-act="panel"][data-tab="${tab}"]`);

function pressEscape(): KeyboardEvent {
	const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
	(document.activeElement ?? document.body).dispatchEvent(event);
	return event;
}

function sendDoorMessage(source: Window, type: string): void {
	const event = new MessageEvent("message", { origin: location.origin, data: { type } });
	Object.defineProperty(event, "source", { value: source });
	window.dispatchEvent(event);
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

	it("shows a turn waiting on usage as waiting, with Continue only for the member whose login is full", async () => {
		const member = "77777777-7777-4777-8777-777777777702";
		const waiting = session([], {
			state: "queued",
			waitingOnUsage: { userId: member, until: null, continueWith: { account: "sofie@lund.dk" } },
		});
		const continueSurfaceSession = vi.fn(async () => ({ ...waiting, waitingOnUsage: null }));
		const shown = async (userId: string) => {
			const client = fakeClient({
				listSurfaces: vi.fn(async () => [appSummary()]),
				getSurfaceWorkspace: vi.fn(async () => workspace([waiting], { surface: appSummary() })),
				continueSurfaceSession,
			});
			const store = storeWith(client, { userId });
			await store.load();
			const view = await mountApp(store);
			await openSession(view, SESSION);
			return { store, view };
		};
		const other = await shown("77777777-7777-4777-8777-777777777701");
		expect(headState(other.view)?.textContent).toBe("Waiting");
		expect(q(other.view, ".workbench-progress-activity").textContent).toBe("Waiting");
		expect(other.view.el.textContent).toContain("Waiting for usage to reset");
		expect(other.view.el.querySelector(".usage-wall")).toBeNull();
		other.view.dispose();
		other.store.dispose();

		const own = await shown(member);
		expect(q(own.view, ".usage-wall-sub").textContent).toBe("Keep going with sofie@lund.dk");
		press(own.view, ".usage-wall button");
		await flush();
		own.view.update();
		expect(continueSurfaceSession).toHaveBeenCalledWith(SESSION);
		expect(own.view.el.querySelector(".usage-wall")).toBeNull();
		expect(headState(own.view)?.textContent).toBe("Working");
		own.view.dispose();
		own.store.dispose();
	});

	it("mounts AppWorkbenchView only for code_repo app surfaces, lists sessions first, and leaves website, studio, and ops unchanged", async () => {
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
		const selectSurfaceTrackPreview = vi.fn(async () => trackPreview(SESSION));
		const trackA = session(["staged"], { id: SESSION, surfaceId: webApp.id, title: "Auth refactor" });
		const trackB = session(["staged"], {
			id: SESSION_2,
			surfaceId: webApp.id,
			title: "Billing webhook",
			state: "running",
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
			selectSurfaceTrackPreview,
		});
		const store = storeWith(client);
		await store.load();

		const appView = await mountApp(store);
		expect(appView.el.classList.contains("is-workbench")).toBe(true);
		expect(appView.el.querySelector(".workbench")).not.toBeNull();
		const sections = [...appView.el.querySelectorAll<HTMLElement>(".workbench-section")];
		expect(sections.map((section) => section.querySelector(".workbench-section-head")?.textContent)).toEqual([
			"Working1",
			"Ready to approve1",
		]);
		const rows = [...appView.el.querySelectorAll<HTMLElement>(".workbench-session-row")];
		expect(rows.map((row) => row.querySelector(".workbench-session-title")?.textContent)).toEqual([
			"Billing webhook",
			"Auth refactor",
		]);
		expect(rows[0]?.classList.contains("is-running")).toBe(true);
		expect(rows.every((row) => row.querySelector(".workbench-session-time"))).toBe(true);
		expect(appView.el.querySelector(".workbench-page .workbench-dot, .workbench-page .surface-state")).toBeNull();
		expect(store.selectedTrackOf(SURFACE)).toBeNull();
		expect(sheet(appView).hidden).toBe(true);
		expect(appView.el.querySelector(".workbench-page-composer .workbench-composer")).not.toBeNull();
		expect(appView.el.querySelector(".workbench-history")).toBeNull();
		expect(setPreviewSelection).not.toHaveBeenCalled();
		expect(selectSurfaceTrackPreview).not.toHaveBeenCalled();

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

	it("opens a session as a sheet over the list, toggles the side panel, closes layers with Escape, and approves in two steps", async () => {
		const webApp = appSummary({ autoPublish: false });
		const trackA = session(["staged"], { id: SESSION, surfaceId: webApp.id, title: "New sidebar" });
		const trackB = session(["staged"], {
			id: SESSION_2,
			surfaceId: webApp.id,
			title: "Dark tokens",
			changes: [
				change(CHANGES[1], 1, "staged", { sessionId: SESSION_2, surfaceId: webApp.id, title: "Dark palette" }),
			],
		});
		let discarded = false;
		let shipped = false;
		const shippedA = {
			...trackA,
			state: "completed" as const,
			changes: trackA.changes.map((c) => ({ ...c, status: "merging" as const })),
			openChangeCount: 0,
		};
		const shipSurfaceTrack = vi.fn(async () => {
			shipped = true;
			return shippedA;
		});
		const discardSurfaceSession = vi.fn(async () => {
			discarded = true;
			return {
				...trackB,
				state: "discarded" as const,
				changes: trackB.changes.map((c) => ({ ...c, status: "discarded" as const })),
				openChangeCount: 0,
			};
		});
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [webApp]),
			getSurfaceWorkspace: vi.fn(async () =>
				workspace([...(shipped ? [] : [trackA]), ...(discarded ? [] : [trackB])], {
					surface: webApp,
					recentHistory: shipped ? [shippedA] : [],
				}),
			),
			shipSurfaceTrack,
			discardSurfaceSession,
		});
		const store = storeWith(client);
		await store.load();
		const view = await mountApp(store);
		const page = q(view, ".workbench-page");
		const composer = q(view, ".workbench-composer");

		const row = q(view, `[data-act="open-session"][data-session="${SESSION}"]`);
		row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }));
		view.update();
		expect(store.selectedTrackOf(SURFACE)).toBeNull();
		expect(sheet(view).hidden).toBe(true);

		row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
		view.update();
		expect(store.selectedTrackOf(SURFACE)).toBe(SESSION);
		expect(sheet(view).hidden).toBe(false);
		expect(page.inert).toBe(true);
		expect(q(view, ".workbench-sheet-title").textContent).toBe("New sidebar");
		expect(headState(view)?.textContent).toBe("Ready");
		expect(composer.parentElement).toBe(q(view, ".workbench-thread"));
		expect(q<HTMLTextAreaElement>(view, ".workbench-composer-input").placeholder).toBe("Reply…");
		expect(panel(view).hidden).toBe(true);

		const approve = () => q<HTMLButtonElement>(view, '[data-act="approve-session"]');
		approve().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }));
		await flush();
		view.update();
		expect(approve().classList.contains("is-confirming")).toBe(false);
		expect(shipSurfaceTrack).not.toHaveBeenCalled();

		panelButton(view, "files").click();
		expect(panel(view).hidden).toBe(false);
		expect(panelButton(view, "files").getAttribute("aria-pressed")).toBe("true");
		const panes = [...view.el.querySelectorAll<HTMLElement>(".workbench-panel-content > *")];
		expect(panes.map((pane) => pane.hidden)).toEqual([true, false, true]);
		expect(panes[1]?.textContent).toContain("No files in this session yet. Ask for a plan or a checklist.");
		panelButton(view, "design").click();
		expect(panelButton(view, "files").getAttribute("aria-pressed")).toBe("false");
		expect(panelButton(view, "design").getAttribute("aria-pressed")).toBe("true");
		expect(panes.map((pane) => pane.hidden)).toEqual([true, true, false]);
		expect(panes[2]?.textContent).toContain("No designs in this session yet. Ask for a sketch of the screen.");
		panelButton(view, "design").click();
		expect(panel(view).hidden).toBe(true);
		panelButton(view, "browser").click();
		expect(panel(view).hidden).toBe(false);
		expect(panes.map((pane) => pane.hidden)).toEqual([false, true, true]);
		expect(view.el.querySelector(".workbench-preview-empty")?.textContent).toContain(
			"Getting this session's version ready…",
		);
		press(view, '.workbench-preview-pane [data-act="close-panel"]');
		expect(panel(view).hidden).toBe(true);
		expect(sheet(view).hidden).toBe(false);

		panelButton(view, "files").click();
		expect(pressEscape().defaultPrevented).toBe(true);
		expect(panel(view).hidden).toBe(true);
		expect(sheet(view).hidden).toBe(false);
		expect(pressEscape().defaultPrevented).toBe(true);
		expect(sheet(view).hidden).toBe(true);
		expect(store.selectedTrackOf(SURFACE)).toBeNull();
		expect(page.inert).toBe(false);
		expect(composer.parentElement).toBe(q(view, ".workbench-page-composer"));
		expect(pressEscape().defaultPrevented).toBe(false);

		await openSession(view, SESSION);
		expect(document.activeElement).toBe(q(view, '[data-act="close-session"]'));
		panelButton(view, "design").focus();
		panelButton(view, "design").click();
		expect(document.activeElement).toBe(panelButton(view, "design"));
		panelButton(view, "design").click();
		const input = q<HTMLTextAreaElement>(view, ".workbench-composer-input");
		input.value = "half a reply";
		input.dispatchEvent(new Event("input"));
		input.focus();
		const composing = new KeyboardEvent("keydown", {
			key: "Escape",
			bubbles: true,
			cancelable: true,
			isComposing: true,
		});
		input.dispatchEvent(composing);
		expect(composing.defaultPrevented).toBe(false);
		expect(sheet(view).hidden).toBe(false);
		expect(pressEscape().defaultPrevented).toBe(true);
		expect(sheet(view).hidden).toBe(true);
		expect(input.value).toBe("");
		await openSession(view, SESSION);
		expect(input.value).toBe("half a reply");
		input.value = "";
		input.dispatchEvent(new Event("input"));
		await closeSession(view);

		await openSession(view, SESSION);
		const tryHere = () => q<HTMLButtonElement>(view, '[data-act="try-here"]');
		expect(tryHere().getAttribute("aria-pressed")).toBe("false");
		tryHere().click();
		expect(panel(view).hidden).toBe(false);
		expect(tryHere().getAttribute("aria-pressed")).toBe("true");
		expect(panelButton(view, "browser").getAttribute("aria-pressed")).toBe("true");
		expect(q(view, '[data-act="browser-scope"][data-scope="session"]').getAttribute("aria-pressed")).toBe("true");
		tryHere().click();
		expect(panel(view).hidden).toBe(true);
		await closeSession(view);
		expect(sheet(view).hidden).toBe(true);
		expect(document.activeElement).toBe(q(view, ".workbench-composer-input"));

		await openSession(view, SESSION);
		expect(approve().title).toBe("Approve without publishing yet");
		approve().click();
		expect(approve().classList.contains("is-confirming")).toBe(true);
		expect(shipSurfaceTrack).not.toHaveBeenCalled();
		approve().click();
		await flush();
		view.update();
		expect(shipSurfaceTrack).toHaveBeenCalledTimes(1);
		expect(shipSurfaceTrack).toHaveBeenCalledWith(SESSION, false);
		expect(view.el.querySelector(".surface-toast")?.textContent).toContain("Merging “New sidebar”…");
		expect(sheet(view).hidden).toBe(false);
		expect(headState(view)?.textContent).toBe("Approved");
		expect(view.el.querySelector('[data-act="approve-session"]')).toBeNull();
		await closeSession(view);

		await openSession(view, SESSION_2);
		press(view, '[data-act="discard-track"]');
		await flush();
		document.querySelector<HTMLButtonElement>(".confirm-dialog .modal-actions button:first-child")!.click();
		await flush();
		expect(discardSurfaceSession).not.toHaveBeenCalled();
		expect(sheet(view).hidden).toBe(false);
		press(view, '[data-act="discard-track"]');
		await flush();
		document.querySelector<HTMLButtonElement>(".confirm-dialog .modal-actions button:last-child")!.click();
		await flush();
		await flush();
		view.update();
		expect(discardSurfaceSession).toHaveBeenCalledWith(SESSION_2);
		expect(store.selectedTrackOf(SURFACE)).toBeNull();
		expect(sheet(view).hidden).toBe(true);

		view.dispose();
		store.dispose();
	});

	it("starts sessions from the page with empty previewBaseChangeIds, stops running turns non-destructively, and answers questions", async () => {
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
		const view = await mountApp(store);

		expect(view.el.textContent).not.toContain("Updating session middleware");
		await openSession(view, SESSION);
		expect(view.el.textContent).toContain("Updating session middleware");
		expect(view.el.textContent).toContain("Add cookie check");
		expect(view.el.textContent).toContain("Checks passed");
		expect(headState(view)?.textContent).toBe("Working");
		expect(view.el.querySelector('[data-act="approve-session"]')).toBeNull();
		const threadScroll = q(view, ".workbench-thread-scroll");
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
		const input = q<HTMLTextAreaElement>(view, ".workbench-composer-input");
		expect(input.rows).toBe(1);
		expect(input.placeholder).toBe("Reply…");
		expect(input.disabled).toBe(false);
		expect(view.el.querySelector(".workbench-send")?.getAttribute("aria-label")).toBe("Send reply");

		press(view, '[data-act="stop-turn"]');
		await flush();
		view.update();
		expect(cancelSurfaceSessionTurn).toHaveBeenCalledWith(SESSION);
		expect(view.el.querySelector('[data-act="stop-turn"]')).toBeNull();
		expect(input.disabled).toBe(false);

		await closeSession(view);
		await openSession(view, SESSION_2);
		expect(headState(view)?.textContent).toBe("Needs you");
		expect(q(view, ".workbench-progress-slot").hidden).toBe(true);
		expect(view.el.querySelector('[data-act="stop-turn"]')).toBeNull();
		expect(view.el.querySelector('[data-act="approve-session"]')).toBeNull();
		expect(input.disabled).toBe(false);
		expect(input.placeholder).toBe("Answer or reply…");
		const answers = [
			...view.el.querySelectorAll<HTMLButtonElement>('.workbench-question-card [data-act="answer-option"]'),
		];
		expect(q(view, ".workbench-question-card .workbench-question-text").textContent).toBe("Which sidebar width?");
		expect(answers.map((button) => button.textContent)).toEqual(["Compact (240px)", "Roomy (300px)"]);
		answers[0]!.click();
		await flush();
		expect(replySurfaceSession).toHaveBeenCalledWith(SESSION_2, "Compact (240px)");

		await closeSession(view);
		expect(input.placeholder).toBe("Describe a change…");
		expect(q(view, ".workbench-send").getAttribute("aria-label")).toBe("Start session");
		input.value = "Add CSV export to orders";
		input.dispatchEvent(new Event("input"));
		q(view, ".workbench-composer").dispatchEvent(new Event("submit", { cancelable: true }));
		await flush();
		view.update();
		expect(startSurfaceSession).toHaveBeenCalledWith(
			SURFACE,
			"Add CSV export to orders",
			expect.objectContaining({ previewBaseChangeIds: [] }),
		);
		expect(replySurfaceSession).toHaveBeenCalledTimes(1);
		expect(store.selectedTrackOf(SURFACE)).toBe(createdTrack.id);
		expect(sheet(view).hidden).toBe(false);
		expect(q(view, ".workbench-sheet-title").textContent).toBe("Export CSV");
		expect(input.value).toBe("");

		view.dispose();
		store.dispose();
	});

	it("opens artifact chips in the right pane: sandboxed mockup frames in Design, markdown plans in Files, and a picker for several", async () => {
		const webApp = appSummary();
		const trackA = session(["staged"], {
			id: SESSION,
			surfaceId: webApp.id,
			title: "New sidebar",
			artifacts: [
				mockupArtifact(),
				planArtifact(),
				mockupArtifact({ id: ARTIFACT_MOCKUP_2, artifactKey: "checkout", title: "Checkout Mockup", revision: 1 }),
			],
		});
		const getSurfaceSessionArtifact = vi.fn(async (id: string) =>
			id === ARTIFACT_MOCKUP
				? mockupArtifact({
						contentText:
							'<!doctype html><html><head><link rel="preconnect" href="https://evil.example"><style>h1{color:#111}</style></head><body><h1>Mockup Hero</h1><noscript>nope</noscript></body></html>',
					})
				: id === ARTIFACT_MOCKUP_2
					? mockupArtifact({
							id: ARTIFACT_MOCKUP_2,
							title: "Checkout Mockup",
							revision: 1,
							contentText: "<!doctype html><html><body><h1>Checkout</h1></body></html>",
						})
					: planArtifact({ contentText: "## Rollout\n\n- Step one\n- Step two" }),
		);
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [webApp]),
			getSurfaceWorkspace: vi.fn(async () => workspace([trackA], { surface: webApp })),
			getSurfaceSessionArtifact,
		});
		const store = storeWith(client);
		await store.load();
		const view = await mountApp(store);
		await openSession(view, SESSION);

		const chips = [
			...view.el.querySelectorAll<HTMLButtonElement>('.workbench-artifact-chips [data-act="open-artifact"]'),
		];
		expect(chips.map((chip) => chip.querySelector(".workbench-artifact-chip-title")?.textContent)).toEqual([
			"Sidebar Redesign Mockup",
			"Migration Plan",
			"Checkout Mockup",
		]);
		expect(chips.map((chip) => chip.querySelector(".workbench-artifact-chip-kind")?.textContent)).toEqual([
			"Mockup",
			"Plan",
			"Mockup",
		]);
		expect(getSurfaceSessionArtifact).not.toHaveBeenCalled();

		press(view, `[data-act="open-artifact"][data-artifact="${ARTIFACT_MOCKUP}"]`);
		await flush();
		view.update();
		expect(panel(view).hidden).toBe(false);
		expect(panelButton(view, "design").getAttribute("aria-pressed")).toBe("true");
		expect(
			q(view, `[data-act="open-artifact"][data-artifact="${ARTIFACT_MOCKUP}"]`).getAttribute("aria-pressed"),
		).toBe("true");
		expect(getSurfaceSessionArtifact).toHaveBeenCalledWith(ARTIFACT_MOCKUP, expect.any(AbortSignal));
		const mockupFrame = q<HTMLIFrameElement>(view, ".workbench-artifact-iframe");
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

		press(view, `[data-act="expand-artifact"][data-artifact="${ARTIFACT_MOCKUP}"]`);
		const expandedDialog = document.body.querySelector<HTMLDialogElement>("dialog.page-preview-dialog");
		expect(expandedDialog).not.toBeNull();
		expect(expandedDialog?.querySelector<HTMLIFrameElement>(".page-preview-frame")?.getAttribute("src")).toBe(
			PAGE_FRAME_URL,
		);
		expandedDialog?.querySelector<HTMLButtonElement>(".surface-close")?.click();
		expect(document.body.querySelector("dialog.page-preview-dialog")).toBeNull();

		const designSelect = q<HTMLSelectElement>(view, '.workbench-artifact-select[data-group="design"]');
		expect([...designSelect.options].map((option) => option.textContent)).toEqual([
			"Sidebar Redesign Mockup",
			"Checkout Mockup",
		]);
		designSelect.value = ARTIFACT_MOCKUP_2;
		designSelect.dispatchEvent(new Event("change"));
		await flush();
		view.update();
		expect(getSurfaceSessionArtifact).toHaveBeenCalledWith(ARTIFACT_MOCKUP_2, expect.any(AbortSignal));
		expect(view.el.querySelectorAll(".workbench-artifact-iframe").length).toBe(1);
		expect(q<HTMLSelectElement>(view, '.workbench-artifact-select[data-group="design"]').value).toBe(
			ARTIFACT_MOCKUP_2,
		);

		press(view, `[data-act="open-artifact"][data-artifact="${ARTIFACT_PLAN}"]`);
		await flush();
		view.update();
		expect(panelButton(view, "files").getAttribute("aria-pressed")).toBe("true");
		expect(getSurfaceSessionArtifact).toHaveBeenCalledWith(ARTIFACT_PLAN, expect.any(AbortSignal));
		expect(view.el.querySelector(".workbench-artifact-iframe")).toBeNull();
		expect(view.el.querySelector(".workbench-artifact-select")).toBeNull();
		expect(q(view, ".workbench-artifact-heading").textContent).toBe("Migration Plan");
		expect(q(view, ".workbench-artifact-markdown").textContent).toContain("Step one");

		view.dispose();
		store.dispose();
	});

	it("tries a session in the browser panel through the SITE_DOOR handshake, navigates routes, and switches to the live mount", async () => {
		const webApp = appSummary();
		const trackA = session(["staged"], { id: SESSION, surfaceId: webApp.id, title: "New sidebar" });
		const isolated = trackPreview(SESSION);
		const selectSurfaceTrackPreview = vi.fn(async (_surfaceId: string, opts?: { activeRoute?: string }) => ({
			...isolated,
			primary: { ...isolated.primary, activeRoute: opts?.activeRoute ?? "/" },
		}));
		const liveEl = document.createElement("div");
		liveEl.className = "fake-live-app";
		const liveMount = {
			el: liveEl,
			update: vi.fn(),
			park: vi.fn(),
			activate: vi.fn(),
			dispose: vi.fn(),
		} satisfies SurfaceMount;
		const mount = vi.fn(() => liveMount);
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [webApp]),
			getSurfaceWorkspace: vi.fn(async () => workspace([trackA], { surface: webApp, previewState: isolated })),
			selectSurfaceTrackPreview,
		});
		const store = storeWith(client);
		await store.load();
		const view = await mountApp(store, { mount });
		expect(mount).not.toHaveBeenCalled();
		await openSession(view, SESSION);
		expect(view.el.querySelector(".surface-door-stage iframe")).toBeNull();

		press(view, '[data-act="try-here"]');
		await flush();
		view.update();
		expect(selectSurfaceTrackPreview).not.toHaveBeenCalled();
		expect(doorStage(view).hidden).toBe(false);
		expect(q(view, ".workbench-live-mount").hidden).toBe(true);
		const staging = q<HTMLIFrameElement>(view, ".surface-door-stage iframe.is-staging");
		const postMessage = vi.fn();
		const fakeWin = { postMessage } as unknown as Window;
		Object.defineProperty(staging, "contentWindow", { configurable: true, value: fakeWin });
		sendDoorMessage(fakeWin, SITE_DOOR_READY);
		expect(postMessage).toHaveBeenCalledWith(
			expect.objectContaining({ type: SITE_DOOR_PASS, pass: VALID_PASS }),
			location.origin,
		);
		sendDoorMessage(fakeWin, SITE_DOOR_SHOWN);
		expect(view.el.querySelector(".surface-door-stage iframe.is-shown")).toBe(staging);

		const routeInput = q<HTMLInputElement>(view, ".workbench-route-input");
		expect(routeInput.hidden).toBe(false);
		routeInput.value = "settings";
		routeInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		await flush();
		expect(routeInput.value).toBe("/settings");
		expect(selectSurfaceTrackPreview).toHaveBeenLastCalledWith(SURFACE, {
			sessionId: SESSION,
			activeRoute: "/settings",
		});

		const viewport = q(view, ".workbench-preview-viewport");
		expect(viewport.dataset.device).toBe("desktop");
		press(view, '[data-act="preview-device"][data-device="mobile"]');
		expect(viewport.dataset.device).toBe("mobile");
		expect(q(view, '[data-act="preview-device"][data-device="mobile"]').getAttribute("aria-pressed")).toBe("true");

		press(view, '[data-act="browser-scope"][data-scope="live"]');
		expect(mount).toHaveBeenCalledTimes(1);
		expect(q(view, '[data-act="browser-scope"][data-scope="live"]').getAttribute("aria-pressed")).toBe("true");
		expect(q(view, '[data-act="try-here"]').getAttribute("aria-pressed")).toBe("false");
		expect(doorStage(view).hidden).toBe(true);
		expect(view.el.querySelector(".surface-door-stage iframe")).toBeNull();
		expect(q(view, ".workbench-live-mount").hidden).toBe(false);
		expect(q(view, ".workbench-live-mount").firstElementChild).toBe(liveEl);
		expect(routeInput.hidden).toBe(true);
		expect(liveMount.update).toHaveBeenCalled();

		press(view, '[data-act="browser-scope"][data-scope="session"]');
		await flush();
		view.update();
		expect(doorStage(view).hidden).toBe(false);
		expect(liveMount.dispose).toHaveBeenCalledTimes(1);
		expect(q(view, ".workbench-live-mount").hidden).toBe(true);
		expect(q(view, ".workbench-live-mount").childElementCount).toBe(0);

		press(view, '[data-act="browser-scope"][data-scope="live"]');
		expect(mount).toHaveBeenCalledTimes(2);
		press(view, '.workbench-preview-pane [data-act="close-panel"]');
		expect(panel(view).hidden).toBe(true);
		expect(liveMount.park).toHaveBeenCalledTimes(1);
		press(view, '[data-act="panel"][data-tab="browser"]');
		expect(q(view, '[data-act="browser-scope"][data-scope="live"]').getAttribute("aria-pressed")).toBe("true");
		expect(liveMount.activate).toHaveBeenCalledTimes(1);
		expect(mount).toHaveBeenCalledTimes(2);

		view.dispose();
		store.dispose();
	});

	it("stops automatic artifact retries on failure, points the browser at each session's own preview, and keeps a parked workbench inactive in full preview", async () => {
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
		const getSurfaceSessionArtifact = vi.fn(async () => {
			throw new Error("Artifact offline");
		});
		const selectSurfaceTrackPreview = vi.fn(async (_surfaceId: string, opts?: { sessionId?: string | null }) =>
			opts?.sessionId === null ? workspace([]).previewState : trackPreview(SESSION),
		);
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [webApp]),
			getSurfaceWorkspace: vi.fn(async () =>
				workspace([trackA, trackB], { surface: webApp, previewState: trackPreview(SESSION) }),
			),
			getSurfaceSessionArtifact,
			selectSurfaceTrackPreview,
		});
		const store = storeWith(client);
		await store.load();
		const view = await mountApp(store);
		const unsub = store.store.subscribe(() => view.update());

		await openSession(view, SESSION);
		press(view, '[data-act="try-here"]');
		await flush();
		expect(doorStage(view).hidden).toBe(false);
		expect(view.el.querySelector(".workbench .surface-door-stage iframe")).not.toBeNull();

		expect(store.state.mode).toBe("preview");
		press(view, '[data-act="try-live"]');
		expect(store.state.mode).toBe("live");
		view.update();
		expect(view.el.classList.contains("is-workbench")).toBe(false);
		view.park();
		view.activate();
		await flush();
		view.update();
		expect(q(view, ".workbench").hidden).toBe(true);
		expect(view.el.querySelector(".workbench iframe")).toBeNull();
		const backBtn = q<HTMLButtonElement>(view, '[data-act="back-to-workbench"]');
		expect(backBtn.hidden).toBe(false);
		backBtn.click();
		view.update();
		await flush();
		expect(view.el.classList.contains("is-workbench")).toBe(true);
		expect(q(view, ".workbench").hidden).toBe(false);
		expect(sheet(view).hidden).toBe(false);
		expect(doorStage(view).hidden).toBe(false);
		expect(view.el.querySelector(".workbench .surface-door-stage iframe")).not.toBeNull();

		await closeSession(view);
		expect(view.el.querySelector(".workbench .surface-door-stage iframe")).toBeNull();
		await openSession(view, SESSION_2);
		expect(panel(view).hidden).toBe(true);
		press(view, '[data-act="try-here"]');
		await flush();
		expect(doorStage(view).hidden).toBe(true);
		expect(view.el.querySelector(".workbench-preview-empty")?.textContent).toContain(
			"This session has nothing to try yet.",
		);
		expect(selectSurfaceTrackPreview).toHaveBeenCalledTimes(1);
		expect(selectSurfaceTrackPreview).toHaveBeenCalledWith(SURFACE, expect.objectContaining({ sessionId: null }));
		press(view, '.workbench-preview-empty [data-act="browser-scope"][data-scope="live"]');
		expect(q(view, '[data-act="browser-scope"][data-scope="live"]').getAttribute("aria-pressed")).toBe("true");
		expect(view.el.querySelector(".workbench-preview-empty")?.textContent).toContain("This app is not live yet.");

		await closeSession(view);
		await openSession(view, SESSION);
		press(view, `[data-act="open-artifact"][data-artifact="${ARTIFACT_MOCKUP}"]`);
		await flush();
		view.update();
		await flush();
		view.update();
		store.clearError();
		await flush();
		view.update();
		expect(getSurfaceSessionArtifact).toHaveBeenCalledTimes(1);
		expect(view.el.querySelector(".workbench-artifact-pane:not([hidden])")?.textContent).toContain(
			"Artifact content is unavailable.",
		);
		press(view, '[data-act="retry-artifact"]');
		await flush();
		expect(getSurfaceSessionArtifact).toHaveBeenCalledTimes(2);

		unsub();
		view.dispose();
		store.dispose();
	});

	it("syncs the session preview only once Try it is open, falls back from a stale combine, and auto-syncs newly staged changes", async () => {
		const webApp = appSummary();
		const trackA = session(["staged"], { id: SESSION, surfaceId: webApp.id, title: "Track A" });
		let trackB: SurfaceSession = session([], {
			id: SESSION_2,
			surfaceId: webApp.id,
			title: "Track B",
			changes: [],
			openChangeCount: 0,
		});
		const staleCombine: SurfacePreviewCompositionState = {
			...trackPreview(null, { previewId: PREVIEW_IDS[1], toggledChangeIds: [CHANGES[0], CHANGES[1]] }),
			previewScope: "explicit",
		};
		let currentPreview = staleCombine;
		const selectSurfaceTrackPreview = vi.fn(
			async (_surfaceId: string, opts?: { sessionId?: string | null; activeRoute?: string }) => {
				const sid = opts?.sessionId ?? null;
				const toggled = sid === SESSION ? [CHANGES[0]] : sid === SESSION_2 ? trackB.changes.map((c) => c.id) : [];
				currentPreview = trackPreview(sid, {
					previewId: toggled.length > 0 ? PREVIEW_IDS[0] : null,
					status: toggled.length > 0 ? "ready" : "live_baseline",
					doorActionUrl: toggled.length > 0 ? DOOR_URL : null,
					memberPass: toggled.length > 0 ? VALID_PASS : null,
					activeRoute: opts?.activeRoute ?? "/",
					toggledChangeIds: toggled,
				});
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
		const view = await mountApp(store);
		const unsub = store.store.subscribe(() => view.update());

		await openSession(view, SESSION);
		expect(selectSurfaceTrackPreview).not.toHaveBeenCalled();
		press(view, '[data-act="try-here"]');
		await flush();
		expect(selectSurfaceTrackPreview).toHaveBeenCalledTimes(1);
		expect(selectSurfaceTrackPreview).toHaveBeenCalledWith(SURFACE, { sessionId: SESSION, activeRoute: "/" });
		expect(doorStage(view).hidden).toBe(false);

		const routeInput = q<HTMLInputElement>(view, ".workbench-route-input");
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
		expect(doorStage(view).hidden).toBe(true);
		press(view, '[data-act="refresh-preview"]');
		await flush();
		expect(selectSurfaceTrackPreview).toHaveBeenLastCalledWith(SURFACE, {
			sessionId: SESSION,
			activeRoute: "/orders",
		});
		expect(doorStage(view).hidden).toBe(false);

		await closeSession(view);
		await openSession(view, SESSION_2);
		press(view, '[data-act="try-here"]');
		await flush();
		const callsBeforeStage = selectSurfaceTrackPreview.mock.calls.length;
		expect(selectSurfaceTrackPreview).toHaveBeenLastCalledWith(SURFACE, {
			sessionId: null,
			activeRoute: "/orders",
		});
		expect(view.el.querySelector(".workbench-preview-empty")?.textContent).toContain(
			"This session has nothing to try yet.",
		);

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
		expect(doorStage(view).hidden).toBe(false);

		trackB = {
			...trackB,
			changes: [
				...trackB.changes,
				change(CHANGES[2], 2, "staged", { sessionId: SESSION_2, surfaceId: webApp.id, title: "Stage B2" }),
			],
			openChangeCount: 2,
		};
		await store.refreshWorkspace(SURFACE);
		await flush();
		view.update();
		expect(selectSurfaceTrackPreview).toHaveBeenCalledTimes(callsBeforeStage + 2);
		expect(currentPreview.primary.toggledChangeIds).toEqual([CHANGES[1], CHANGES[2]]);
		await store.refreshWorkspace(SURFACE);
		await flush();
		view.update();
		expect(selectSurfaceTrackPreview).toHaveBeenCalledTimes(callsBeforeStage + 2);

		press(view, '[data-act="close-panel"]');
		trackB = {
			...trackB,
			changes: [
				...trackB.changes,
				change("44444444-4444-4444-8444-444444444444", 3, "staged", {
					sessionId: SESSION_2,
					surfaceId: webApp.id,
					title: "Stage B3",
				}),
			],
		};
		await store.refreshWorkspace(SURFACE);
		await flush();
		view.update();
		expect(selectSurfaceTrackPreview).toHaveBeenCalledTimes(callsBeforeStage + 2);

		unsub();
		view.dispose();
		store.dispose();
	});

	it("lets autoPublish decide Approve's publish flag, keeps an approved session open, preserves the History accordion, and opens code source from the repo chip", async () => {
		const current = appSummary({ autoPublish: true });
		const activeTrack = session(["staged"], {
			id: SESSION,
			surfaceId: current.id,
			title: "Polish checkout ",
		});
		let historyTrack = session([], {
			id: SESSION_2,
			surfaceId: current.id,
			title: "Guided Vibe Flow",
			state: "completed",
			changes: [
				change(CHANGES[1], 1, "merged", {
					sessionId: SESSION_2,
					surfaceId: current.id,
					title: "Guided flow",
				}),
			],
			openChangeCount: 0,
		});
		const shippedTrack = {
			...activeTrack,
			state: "completed" as const,
			changes: activeTrack.changes.map((c) => ({ ...c, status: "merged" as const, canUndo: true })),
			openChangeCount: 0,
		};
		let shipped = false;
		const shipSurfaceTrack = vi.fn(async () => {
			shipped = true;
			return shippedTrack;
		});
		const hosting = fakeSiteHosting({ entry: { isPublic: false, domains: [] } });
		const runtimeConfig = (linkedDatabaseName: string | null) => ({
			surfaceId: current.id,
			profileId: COMPANY,
			slug: current.slug,
			siteId: HOSTED_SITE,
			deploymentKind: "static" as const,
			linkedDatabaseName,
			runtimeEnvConfig: {},
			canManage: true,
			grants: [],
			availableSecrets: [],
		});
		const setSurfaceAppRuntimeConfig = vi.fn(async () => runtimeConfig("shop"));
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [current]),
			getSurfaceWorkspace: vi.fn(async () =>
				shipped
					? workspace([], { surface: current, recentHistory: [shippedTrack, historyTrack] })
					: workspace([activeTrack], { surface: current, recentHistory: [historyTrack] }),
			),
			shipSurfaceTrack,
			listCompanyCodeRepositories: vi.fn(async () => []),
			getSurfaceAppRuntimeConfig: vi.fn(async () => runtimeConfig(null)),
			setSurfaceAppRuntimeConfig,
		});
		const store = storeWith(client);
		await store.load();
		const view = await mountApp(store, {
			isSiteLive: () => false,
			siteHosting: () => ({ siteId: HOSTED_SITE, client: hosting.client }),
			managesSites: () => true,
		});

		expect(view.el.querySelector(".workbench-bar-left > .surface-pill-address")).not.toBeNull();
		expect(q(view, ".workbench-session-list > .workbench-section .workbench-session-title").textContent).toBe(
			"Polish checkout",
		);
		const initialHistory = q<HTMLDetailsElement>(view, ".workbench-history");
		expect(initialHistory.querySelector(".workbench-history-summary")?.textContent).toContain(
			"Approved and closed (1)",
		);
		expect(initialHistory.open).toBe(false);
		initialHistory.open = true;
		initialHistory.dispatchEvent(new Event("toggle"));
		historyTrack = { ...historyTrack, updatedAt: "2026-11-27T11:00:00Z" };
		await store.refreshWorkspace(SURFACE);
		view.update();
		const reopenedHistory = q<HTMLDetailsElement>(view, ".workbench-history");
		expect(reopenedHistory.open).toBe(true);
		reopenedHistory.open = false;
		reopenedHistory.dispatchEvent(new Event("toggle"));
		historyTrack = { ...historyTrack, updatedAt: "2026-11-27T11:05:00Z" };
		await store.refreshWorkspace(SURFACE);
		view.update();
		expect(q<HTMLDetailsElement>(view, ".workbench-history").open).toBe(false);
		q<HTMLDetailsElement>(view, ".workbench-history").open = true;
		q(view, ".workbench-history").dispatchEvent(new Event("toggle"));

		await openSession(view, SESSION_2);
		expect(headState(view)?.textContent).toBe("Approved");
		expect(view.el.querySelector('[data-act="approve-session"]')).toBeNull();
		expect(view.el.querySelector('[data-act="discard-track"]')).toBeNull();
		expect(view.el.querySelector('[data-act="try-here"]')).toBeNull();
		expect(q<HTMLTextAreaElement>(view, ".workbench-composer-input").placeholder).toBe("Ask for a follow-up change…");
		await closeSession(view);
		expect(q<HTMLDetailsElement>(view, ".workbench-history").open).toBe(true);

		await openSession(view, SESSION);
		expect(q(view, ".workbench-sheet-title").textContent).toBe("Polish checkout");
		const approve = () => q<HTMLButtonElement>(view, '[data-act="approve-session"]');
		expect(approve().title).toBe("Approve and publish live");
		approve().click();
		approve().click();
		await flush();
		view.update();
		expect(shipSurfaceTrack).toHaveBeenCalledWith(SESSION, true);
		expect(view.el.querySelector(".surface-toast")?.textContent).toContain("Approved “Polish checkout”");
		await flush();
		view.update();
		expect(store.selectedTrackOf(SURFACE)).toBe(SESSION);
		expect(sheet(view).hidden).toBe(false);
		expect(headState(view)?.textContent).toBe("Approved");
		expect(view.el.querySelector('[data-act="approve-session"]')).toBeNull();
		await closeSession(view);
		expect(view.el.querySelector(".workbench-session-list > .workbench-section")).toBeNull();
		expect(view.el.querySelector(".workbench-session-empty")?.textContent).toBe(
			"No sessions yet. Describe a change below to start one.",
		);
		expect(q(view, ".workbench-history-summary").textContent).toContain("Approved and closed (2)");

		press(view, '.workbench-repo-chip[data-act="open-source"]');
		await flush();
		expect(view.el.querySelector('.surface-address-page[data-page="source"]')).not.toBeNull();
		press(view, ".surface-address-back");
		await flush();
		press(view, '[data-key="runtime-config"]');
		await flush();
		press(view, '[data-key="runtime-save"]');
		await flush();
		expect(setSurfaceAppRuntimeConfig).toHaveBeenCalledTimes(1);
		expect(view.el.querySelector(".surface-address-saved")?.textContent).toContain("Saved");

		view.dispose();
		store.dispose();
	});

	it("groups failed, conflicted and quiet sessions into their blocks and keeps rows across progress ticks", async () => {
		const webApp = appSummary();
		const ids = [
			"33333333-3333-4333-8333-333333333341",
			"33333333-3333-4333-8333-333333333342",
			"33333333-3333-4333-8333-333333333343",
			"33333333-3333-4333-8333-333333333344",
		];
		const failed = session(["staged"], { id: ids[0], surfaceId: webApp.id, title: "Broken build", state: "failed" });
		const conflicted = session([], {
			id: ids[1],
			surfaceId: webApp.id,
			title: "Clashing header",
			changes: [change(CHANGES[1], 1, "conflicted", { sessionId: ids[1], surfaceId: webApp.id })],
		});
		const quiet = session([], {
			id: ids[2],
			surfaceId: webApp.id,
			title: "Just a question",
			changes: [],
			openChangeCount: 0,
		});
		let running = session([], {
			id: ids[3],
			surfaceId: webApp.id,
			title: "Long refactor",
			state: "running",
			updatedAt: "2026-12-06T10:00:01Z",
		});
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [webApp]),
			getSurfaceWorkspace: vi.fn(async () => workspace([failed, conflicted, quiet, running], { surface: webApp })),
		});
		const store = storeWith(client);
		await store.load();
		const view = await mountApp(store);
		const unsub = store.store.subscribe(() => view.update());

		const blocks = () =>
			[...view.el.querySelectorAll<HTMLElement>(".workbench-section")].map((section) => [
				section.querySelector(".workbench-section-head span")?.textContent,
				[...section.querySelectorAll(".workbench-session-title")].map((el) => el.textContent),
			]);
		expect(blocks()).toEqual([
			["Needs you", ["Broken build", "Clashing header"]],
			["Working", ["Long refactor"]],
			["Nothing to approve yet", ["Just a question"]],
		]);
		const failedRow = q(view, `[data-act="open-session"][data-session="${ids[0]}"]`);
		expect(failedRow.querySelector(".workbench-session-state")?.textContent).toBe("Failed");
		expect(failedRow.querySelector(".workbench-session-time")).toBeNull();
		expect(
			q(view, `[data-act="open-session"][data-session="${ids[1]}"]`).querySelector(".workbench-session-time"),
		).not.toBeNull();

		const runningRow = q(view, `[data-act="open-session"][data-session="${ids[3]}"]`);
		running = { ...running, updatedAt: "2026-12-06T10:00:07Z", currentActivity: "Still going" };
		await store.refreshWorkspace(SURFACE);
		await flush();
		view.update();
		expect(q(view, `[data-act="open-session"][data-session="${ids[3]}"]`)).toBe(runningRow);

		unsub();
		view.dispose();
		store.dispose();
	});

	it("says in the list which waiting work no longer fits the app, and leaves it ready to approve", async () => {
		const webApp = appSummary();
		const waiting = (id: string, title: string, clashes?: SurfaceSession["clashes"]) =>
			session([], {
				id,
				surfaceId: webApp.id,
				title,
				changes: [change(id.replace("3333", "4444"), 1, "staged", { sessionId: id, surfaceId: webApp.id })],
				...(clashes ? { clashes } : {}),
			});
		const old = waiting("33333333-3333-4333-8333-333333333341", "Old menu", [{ sessionId: null, title: null }]);
		const blue = waiting("33333333-3333-4333-8333-333333333342", "Blue header", [
			{ sessionId: "33333333-3333-4333-8333-333333333343", title: "Green header" },
		]);
		const fine = waiting("33333333-3333-4333-8333-333333333344", "Prices");
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [webApp]),
				getSurfaceWorkspace: vi.fn(async () => workspace([old, blue, fine], { surface: webApp })),
			}),
		);
		await store.load();
		const view = await mountApp(store);
		const rows = [...view.el.querySelectorAll(".workbench-section.is-ready .workbench-session-row")];
		expect(rows.map((row) => row.querySelector(".workbench-session-state")?.textContent ?? null)).toEqual([
			"No longer fits the app as it is now",
			"Can't be combined with Green header",
			null,
		]);
		view.dispose();
		store.dispose();
	});

	it("ships on the second press only what stood there at the first", async () => {
		const surface = appSummary({ autoPublish: true, repositoryKey: "surfaces/web-app" });
		let version = "v1";
		const track = () =>
			session([], {
				id: SESSION,
				surfaceId: surface.id,
				title: "Export",
				state: "ready",
				changes: [{ ...change(CHANGES[0], 1, "staged", { sessionId: SESSION, surfaceId: surface.id }), version }],
				openChangeCount: 1,
			});
		const shipSurfaceTrack = vi.fn(async () => track());
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [surface]),
			getSurfaceWorkspace: vi.fn(async () => workspace([track()], { surface })),
			shipSurfaceTrack,
		});
		const store = storeWith(client);
		await store.load();
		const view = await mountApp(store);
		await openSession(view, SESSION);
		const press = async () => {
			q<HTMLButtonElement>(view, '[data-act="approve-session"]').click();
			await flush();
			view.update();
		};
		await press();
		version = "v2";
		await store.refreshWorkspace(SURFACE);
		view.update();
		await press();
		expect(shipSurfaceTrack).not.toHaveBeenCalled();
		expect(store.state.error).toBe("It has changed since you saw it. Look at it again.");
		await press();
		await press();
		expect(shipSurfaceTrack).toHaveBeenCalledExactlyOnceWith(SESSION, true, undefined, { [CHANGES[0]]: "v2" });
		view.dispose();
		store.dispose();
	});

	it("formats chopped session titles and approves without publishing once Auto-publish is switched off", async () => {
		let current = appSummary({
			autoPublish: true,
			liveUrl: "https://dekura.qorpera.site/",
			repositoryKey: "surfaces/web-app",
		});
		const choppedPrompt =
			"Before writing any code, please ask me one quick clarifying question with 3 clickable options";
		const choppedTitle = choppedPrompt.slice(0, 80);
		const readyTrack = session([], {
			id: SESSION,
			surfaceId: current.id,
			title: choppedTitle,
			prompt: choppedPrompt,
			state: "ready",
			changes: [
				change(CHANGES[0], 1, "staged", {
					sessionId: SESSION,
					surfaceId: current.id,
					title: "Shopping List CSV export",
				}),
			],
			openChangeCount: 1,
		});
		const noChangeChopped = session([], {
			id: SESSION_2,
			surfaceId: current.id,
			title: choppedTitle,
			prompt: choppedPrompt,
			state: "needs_input",
			changes: [],
			openChangeCount: 0,
		});
		const setSurfaceAutoPublish = vi.fn(async (_id: string, enabled: boolean) => {
			current = { ...current, autoPublish: enabled };
			return current;
		});
		const shipSurfaceTrack = vi.fn(async () => ({
			...readyTrack,
			state: "completed" as const,
			changes: readyTrack.changes.map((c) => ({ ...c, status: "merged" as const, canUndo: true })),
			openChangeCount: 0,
		}));
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [current]),
			getSurfaceWorkspace: vi.fn(async () => workspace([readyTrack, noChangeChopped], { surface: current })),
			shipSurfaceTrack,
			setSurfaceAutoPublish,
		});
		const store = storeWith(client);
		await store.load();
		const view = await mountApp(store, { managesSites: () => true });

		expect([...view.el.querySelectorAll(".workbench-session-title")].map((el) => el.textContent)).toEqual([
			"Before writing any code, please ask me one quick clarifying question with 3…",
			"Shopping List CSV export",
		]);
		expect([...view.el.querySelectorAll(".workbench-section-head")].map((el) => el.textContent)).toEqual([
			"Needs you1",
			"Ready to approve1",
		]);

		press(view, ".surface-pill-address");
		await flush();
		view.update();
		const autoSwitch = q<HTMLButtonElement>(view, '[data-key="auto-publish"]');
		expect(autoSwitch.getAttribute("aria-checked")).toBe("true");
		autoSwitch.click();
		await flush();
		expect(setSurfaceAutoPublish).toHaveBeenCalledWith(SURFACE, false);
		press(view, ".surface-pill-address");
		view.update();

		await openSession(view, SESSION);
		expect(q(view, ".workbench-sheet-title").textContent).toBe("Shopping List CSV export");
		const approve = () => q<HTMLButtonElement>(view, '[data-act="approve-session"]');
		expect(approve().title).toBe("Approve without publishing yet");
		approve().click();
		approve().click();
		await flush();
		view.update();
		expect(shipSurfaceTrack).toHaveBeenCalledWith(SESSION, false);
		expect(view.el.querySelector(".surface-toast")?.textContent).toContain("Approved “Shopping List CSV export”");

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
				title: "Fix the publish build",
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
		const view = await mountApp(store);

		const warnBanner = q(view, ".workbench-banner.is-warn");
		expect(warnBanner.textContent).toContain("The site could not be built, so nothing was published.");
		expect(warnBanner.textContent).not.toContain("PREVIEW_BUILD_FAILED");
		expect(warnBanner.querySelector('[data-act="open-publish"]')?.textContent).toBe("Retry");
		const details = warnBanner.querySelector<HTMLDetailsElement>(".workbench-banner-details")!;
		expect(details.querySelector(".workbench-banner-detail-text")?.textContent).toContain(
			"ERROR: /site/server: This key is not in the checks file's schema.",
		);
		details.open = true;
		view.update();
		expect(q<HTMLDetailsElement>(view, ".workbench-banner-details").open).toBe(true);

		warnBanner.querySelector<HTMLButtonElement>('[data-act="open-publish"]')!.click();
		await flush();
		expect(document.querySelector(".surface-sheet-error-pre")?.textContent).toContain(
			"ERROR: /site/server: This key is not in the checks file's schema.",
		);
		document.querySelector<HTMLButtonElement>('[data-act="cancel"]')?.click();
		await flush();

		const input = q<HTMLTextAreaElement>(view, ".workbench-composer-input");
		const attachBtn = q<HTMLButtonElement>(view, ".workbench-composer .surface-attach");
		expect(input.disabled).toBe(false);
		expect(attachBtn.disabled).toBe(false);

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
		expect(store.selectedTrackOf(SURFACE)).toBe(SESSION_2);
		expect(q(view, ".workbench-sheet-title").textContent).toBe("Fix the publish build");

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

		await closeSession(view);
		await openSession(view, SESSION);
		input.style.height = "56px";
		view.update();
		expect(input.disabled).toBe(false);
		expect(input.style.height).toBe("");
		expect(attachBtn.hidden).toBe(false);
		expect(attachBtn.disabled).toBe(true);

		const shell = q(view, ".workbench-composer-shell");
		const file = new File(["png"], "shot.png", { type: "image/png" });
		const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
		Object.defineProperty(pasteEvent, "clipboardData", { value: { files: [file] } });
		shell.dispatchEvent(pasteEvent);
		expect(view.el.querySelectorAll(".workbench-composer .attachment-chip").length).toBe(0);

		await closeSession(view);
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
		const view = await mountApp(store);
		store.selectTrack(webApp.id, SESSION);
		view.update();

		const input = q<HTMLTextAreaElement>(view, ".workbench-composer-input");
		const form = q<HTMLFormElement>(view, ".workbench-composer");
		const note = q(view, ".workbench-composer-length");
		const send = () => q<HTMLButtonElement>(view, ".workbench-send");
		const write = (text: string) => {
			input.value = text;
			input.dispatchEvent(new Event("input", { bubbles: true }));
		};
		expect(input.placeholder).toBe("Reply…");
		expect(send().getAttribute("aria-label")).toBe("Send reply");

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

	it("formats plain-English app-host deploy failure banners", async () => {
		let failedSurface = appSummary({
			publishStatus: "failed",
			lastPublishError: "APP_HOST_DEPLOY_FAILED_422",
			publishBeingFixed: false,
		});
		const track = session(["staged"], { id: SESSION, surfaceId: failedSurface.id, title: "Hybrid config" });
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [failedSurface]),
			getSurfaceWorkspace: vi.fn(async () => workspace([track], { surface: failedSurface })),
			surfaceSessionImages: vi.fn(async () => ({ sessionId: SESSION, messages: [] })),
		});
		const store = storeWith(client);
		await store.load();
		const view = await mountApp(store);

		const warnBanner = q(view, ".workbench-banner.is-warn");
		expect(warnBanner.textContent).toContain("The app server could not start cleanly, so nothing was published.");
		expect(warnBanner.querySelector(".workbench-banner-detail-text")?.textContent).toBe("APP_HOST_DEPLOY_FAILED_422");

		failedSurface = {
			...failedSurface,
			lastPublishError: "The operation was aborted due to timeout",
		};
		await store.refreshSurfaces();
		view.update();
		const timeoutBanner = q(view, ".workbench-banner.is-warn");
		expect(timeoutBanner.textContent).toContain(
			"Publishing timed out before finishing, so nothing was published. Try again.",
		);
		expect(timeoutBanner.querySelector(".workbench-banner-detail-text")?.textContent).toBe(
			"The operation was aborted due to timeout",
		);

		view.dispose();
		store.dispose();
	});

	it("puts the preview back to the live app when a session closes, and keeps a failed reply as that session's draft", async () => {
		const mobile = appSummary({ kind: "mobile_app" });
		const trackA = session(["staged"], { id: SESSION, surfaceId: mobile.id, title: "Bigger photos" });
		const baseline = workspace([]).previewState;
		let serverPreview = baseline;
		let holdNext: Promise<void> | undefined;
		const selectSurfaceTrackPreview = vi.fn(async (_surfaceId: string, opts?: { sessionId?: string | null }) => {
			const held = holdNext;
			holdNext = undefined;
			if (held) await held;
			serverPreview = opts?.sessionId ? trackPreview(opts.sessionId) : baseline;
			return serverPreview;
		});
		let failReply: (error: Error) => void = () => undefined;
		const replySurfaceSession = vi.fn(
			() =>
				new Promise<never>((_resolve, reject) => {
					failReply = reject;
				}),
		);
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [mobile]),
			getSurfaceWorkspace: vi.fn(async () => workspace([trackA], { surface: mobile, previewState: serverPreview })),
			selectSurfaceTrackPreview,
			replySurfaceSession,
		});
		const store = storeWith(client);
		await store.load();
		const view = await mountApp(store);
		const unsub = store.store.subscribe(() => view.update());
		expect(view.el.classList.contains("is-workbench")).toBe(true);

		await openSession(view, SESSION);
		press(view, '[data-act="try-here"]');
		await flush();
		expect(selectSurfaceTrackPreview).toHaveBeenLastCalledWith(
			SURFACE,
			expect.objectContaining({ sessionId: SESSION }),
		);
		expect(store.workspace(SURFACE)?.previewState.selectedSessionId).toBe(SESSION);
		await closeSession(view);
		await flush();
		expect(selectSurfaceTrackPreview).toHaveBeenLastCalledWith(SURFACE, expect.objectContaining({ sessionId: null }));
		expect(store.workspace(SURFACE)?.previewState.primary.status).toBe("live_baseline");

		await openSession(view, SESSION);
		const input = q<HTMLTextAreaElement>(view, ".workbench-composer-input");
		input.value = "Make the photos square";
		input.dispatchEvent(new Event("input"));
		input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		await flush();
		expect(replySurfaceSession).toHaveBeenCalledTimes(1);
		expect(input.value).toBe("");
		await closeSession(view);
		failReply(new Error("offline"));
		await flush();
		await flush();
		view.update();
		expect(input.value).toBe("");
		await openSession(view, SESSION);
		expect(input.value).toBe("Make the photos square");
		input.value = "";
		input.dispatchEvent(new Event("input"));

		let release: () => void = () => undefined;
		holdNext = new Promise<void>((resolve) => {
			release = resolve;
		});
		press(view, '[data-act="try-here"]');
		await flush();
		expect(selectSurfaceTrackPreview).toHaveBeenLastCalledWith(
			SURFACE,
			expect.objectContaining({ sessionId: SESSION }),
		);
		expect(store.workspace(SURFACE)?.previewState.primary.status).toBe("live_baseline");
		await closeSession(view);
		release();
		await flush();
		await flush();
		expect(selectSurfaceTrackPreview).toHaveBeenLastCalledWith(SURFACE, expect.objectContaining({ sessionId: null }));
		expect(store.workspace(SURFACE)?.previewState.primary.status).toBe("live_baseline");

		serverPreview = trackPreview(SESSION);
		await store.refreshWorkspace(SURFACE);
		view.update();
		expect(sheet(view).hidden).toBe(true);
		const callsBeforeTryLive = selectSurfaceTrackPreview.mock.calls.length;
		press(view, '[data-act="try-live"]');
		await flush();
		expect(selectSurfaceTrackPreview.mock.calls.length).toBe(callsBeforeTryLive + 1);
		expect(selectSurfaceTrackPreview).toHaveBeenLastCalledWith(SURFACE, expect.objectContaining({ sessionId: null }));
		expect(store.workspace(SURFACE)?.previewState.primary.status).toBe("live_baseline");

		unsub();
		view.dispose();
		store.dispose();
	});

	it("brings hidden panels back when the full preview returns to the sessions page", async () => {
		const webApp = appSummary();
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [webApp]),
			getSurfaceWorkspace: vi.fn(async () => workspace([], { surface: webApp })),
		});
		const store = storeWith(client);
		await store.load();
		const view = await mountApp(store);
		const resized = vi.fn();
		window.addEventListener("qorpera-rail-resize", resized);

		press(view, '[data-act="try-live"]');
		view.update();
		expect(view.el.classList.contains("is-workbench")).toBe(false);
		q<HTMLButtonElement>(view, '[data-act="hide-panels"]').click();
		expect(view.el.classList.contains("is-panels-hidden")).toBe(true);
		resized.mockClear();

		q<HTMLButtonElement>(view, '[data-act="back-to-workbench"]').click();
		view.update();
		expect(view.el.classList.contains("is-workbench")).toBe(true);
		expect(view.el.classList.contains("is-panels-hidden")).toBe(false);
		expect(resized).toHaveBeenCalled();

		window.removeEventListener("qorpera-rail-resize", resized);
		view.dispose();
		store.dispose();
	});

	it("syncs reminted kept preview passes, settles stale step dots, and retries a failed session", async () => {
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
		const currentPreview = trackPreview(SESSION, {
			status: "failed",
			doorActionUrl: null,
			memberPass: null,
			errorDetail: "Reconciliation session timed out after worker retry",
			kept: { previewId: PREVIEW_IDS[1], doorActionUrl: DOOR_URL, memberPass: null },
			fixing: false,
		});
		const mintPreviewPass = vi.fn(async (previewId: string) => ({
			previewId,
			doorActionUrl: DOOR_URL,
			memberPass: VALID_PASS,
		}));
		const selectSurfaceTrackPreview = vi.fn(async () => currentPreview);
		const replySurfaceSession = vi.fn(async () => ({ ...trackB, state: "queued" as const }));
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [webApp]),
			getSurfaceWorkspace: vi.fn(async () =>
				workspace([trackA, trackB], { surface: webApp, previewState: currentPreview }),
			),
			mintPreviewPass,
			selectSurfaceTrackPreview,
			replySurfaceSession,
		});
		const store = storeWith(client);
		await store.load();
		const view = await mountApp(store);
		const unsub = store.store.subscribe(() => view.update());

		await openSession(view, SESSION);
		expect(mintPreviewPass).not.toHaveBeenCalled();
		press(view, '[data-act="try-here"]');
		for (let i = 0; i < 3; i++) {
			await flush();
			view.update();
		}
		expect(selectSurfaceTrackPreview).not.toHaveBeenCalled();
		expect(mintPreviewPass).toHaveBeenCalledWith(PREVIEW_IDS[1]);
		const staging = q<HTMLIFrameElement>(view, ".surface-door-stage iframe.is-staging");
		const postMessage = vi.fn();
		const fakeWin = { postMessage } as unknown as Window;
		Object.defineProperty(staging, "contentWindow", { configurable: true, value: fakeWin });
		sendDoorMessage(fakeWin, SITE_DOOR_READY);
		expect(postMessage).toHaveBeenCalledWith(
			expect.objectContaining({ type: SITE_DOOR_PASS, pass: VALID_PASS }),
			location.origin,
		);
		sendDoorMessage(fakeWin, SITE_DOOR_SHOWN);
		expect(view.el.querySelector(".surface-door-stage iframe.is-shown")).toBe(staging);
		expect(q(view, ".surface-door-stage .surface-frame.is-waiting").hidden).toBe(true);
		expect(q(view, ".surface-preview-pill").textContent).toBe("The preview could not be built.");

		const stepDots = () => [...view.el.querySelectorAll(".workbench-step-dot")].map((el) => el.className);
		expect(stepDots()).toEqual(["workbench-step-dot is-done", "workbench-step-dot is-done"]);

		trackA = { ...trackA, state: "needs_input" };
		await store.refreshWorkspace(SURFACE);
		view.update();
		expect(stepDots()).toEqual(["workbench-step-dot is-done", "workbench-step-dot is-pending"]);

		trackA = { ...trackA, state: "running" };
		await store.refreshWorkspace(SURFACE);
		view.update();
		expect(stepDots()).toEqual(["workbench-step-dot is-done", "workbench-step-dot is-in_progress"]);

		await closeSession(view);
		await openSession(view, SESSION_2);
		expect(stepDots()).toEqual(["workbench-step-dot is-failed"]);
		expect(headState(view)?.textContent).toBe("Failed");
		press(view, `[data-act="retry-track"][data-session="${SESSION_2}"]`);
		await flush();
		expect(replySurfaceSession).toHaveBeenCalledWith(SESSION_2, "Retry and complete the requested changes.");

		unsub();
		view.dispose();
		store.dispose();
	});

	it("patches HTML artifact mockups in place across revisions when scripts stay unchanged and remounts when scripts change", async () => {
		const webApp = appSummary();
		let revision = 1;
		let html = "<!doctype html><html><body><h1>Mockup V1</h1><script>window.m = 1;</script></body></html>";
		const trackA = () =>
			session(["staged"], {
				id: SESSION,
				surfaceId: webApp.id,
				title: "Landing Mockup",
				artifacts: [mockupArtifact({ revision })],
			});
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [webApp]),
			getSurfaceWorkspace: vi.fn(async () => workspace([trackA()], { surface: webApp })),
			getSurfaceSessionArtifact: vi.fn(async () => mockupArtifact({ revision, contentText: html })),
		});
		const store = storeWith(client);
		await store.load();
		const view = await mountApp(store);
		const unsub = store.store.subscribe(() => view.update());
		await openSession(view, SESSION);

		press(view, `[data-act="open-artifact"][data-artifact="${ARTIFACT_MOCKUP}"]`);
		await flush();
		view.update();

		const mockupFrame = q<HTMLIFrameElement>(view, ".workbench-artifact-iframe");
		const post = vi.spyOn(mockupFrame.contentWindow as Window, "postMessage").mockImplementation(() => {});
		mockupFrame.dispatchEvent(new Event("load"));
		const readyEvent = new MessageEvent("message", { data: { type: PAGE_READY } });
		Object.defineProperty(readyEvent, "source", { value: mockupFrame.contentWindow });
		window.dispatchEvent(readyEvent);
		const [, , transfer] = post.mock.calls[0] as unknown as [unknown, string, MessagePort[]];
		const port = transfer[0]!;
		const patches: string[] = [];
		port.addEventListener("message", (event: MessageEvent) => {
			const data = event.data as Record<string, unknown> | null;
			if (data?.type === PAGE_PATCH && typeof data.id === "number") {
				patches.push(String(data.html ?? ""));
				port.postMessage({ type: PAGE_PATCHED, id: data.id, ok: true });
			}
		});
		port.start();
		port.postMessage({ type: PAGE_PATCH_READY });
		await new Promise((resolve) => setTimeout(resolve, 15));

		revision = 2;
		html = "<!doctype html><html><body><h1>Mockup V2</h1><script>window.m = 1;</script></body></html>";
		await store.refreshWorkspace(SURFACE);
		await flush();
		view.update();
		await vi.waitFor(() => expect(patches).toHaveLength(1));
		expect(q<HTMLIFrameElement>(view, ".workbench-artifact-iframe")).toBe(mockupFrame);
		expect(patches[0]).toContain("Mockup V2");
		await vi.waitFor(() =>
			expect(mockupFrame.closest<HTMLElement>(".workbench-artifact-pane")?.dataset.projectionMode).toBe("patch"),
		);

		revision = 3;
		html = "<!doctype html><html><body><h1>Mockup V3</h1><script>window.m = 2;</script></body></html>";
		await store.refreshWorkspace(SURFACE);
		await flush();
		view.update();
		expect(q<HTMLIFrameElement>(view, ".workbench-artifact-iframe")).not.toBe(mockupFrame);

		unsub();
		view.dispose();
		store.dispose();
	});

	it("keeps related approvals together without asking anyone to assign other work", async () => {
		const webApp = appSummary();
		const destination = summary({ id: HOSTED_SITE, title: "Brand", slug: "brand" });
		const mission = session(["staged"], { id: SESSION, surfaceId: webApp.id, approvalBlock: "mission" });
		const standalone = session(["staged"], {
			id: SESSION_2,
			surfaceId: webApp.id,
			changes: [change(CHANGES[1], 1, "staged", { sessionId: SESSION_2 })],
		});
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [webApp, destination]),
			getSurfaceWorkspace: vi.fn(async () => workspace([mission, standalone], { surface: webApp })),
		});
		const store = storeWith(client);
		await store.load();
		store.openSessionReview(webApp.slug, SESSION);
		let canWrite = true;
		const view = await mountApp(store, { canWrite: () => canWrite });
		expect(view.el.querySelector('[data-act="toggle-combine-track"]')).toBeNull();
		expect(store.selectedTrackOf(webApp.id)).toBe(SESSION);
		expect(store.state.drawer).toBeUndefined();
		expect(view.el.querySelector('[data-act="approve-session"]')).toBeNull();
		expect(view.el.querySelector('a[data-href$="/missions"]')).toBeNull();
		expect(q(view, `a[data-href="#/c/${store.companyId}"]`).textContent).toBe("Open Co-Founder chat");
		expect(view.el.querySelector('[data-act="toggle-handoff"]')).toBeNull();
		canWrite = false;
		view.update();
		expect(view.el.querySelector(`a[data-href="#/c/${store.companyId}"]`)).toBeNull();
		expect(view.el.querySelector('[data-act="toggle-handoff"]')).toBeNull();
		expect(view.el.querySelector('[data-act="discard-track"]')).toBeNull();
		view.dispose();
		store.dispose();
	});

	it("lists ready changes without requiring the member to combine or reconcile them", async () => {
		const webApp = appSummary();
		const trackA = session(["staged"], {
			id: SESSION,
			surfaceId: webApp.id,
			title: "Checkout Flow",
			checksSummary: { status: "passed", summary: "All passed", commands: [] },
		});
		const trackB = session(["staged"], {
			id: SESSION_2,
			surfaceId: webApp.id,
			title: "Billing Banner",
			changes: [change(CHANGES[1], 1, "staged", { sessionId: SESSION_2, title: "Banner" })],
			checksSummary: { status: "failed", summary: "1 test failed", commands: [] },
		});
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [webApp]),
			getSurfaceWorkspace: vi.fn(async () => workspace([trackA, trackB], { surface: webApp })),
		});
		const store = storeWith(client);
		await store.load();
		const view = await mountApp(store);
		expect(view.el.querySelectorAll(".workbench-session-row")).toHaveLength(2);
		expect(view.el.querySelector(".workbench-combine-check, .workbench-combine-bar")).toBeNull();
		view.dispose();
		store.dispose();
	});

	it("accepts a follow-up while working and confirms discard without a survey", async () => {
		const webApp = appSummary();
		const runningTrack = session(["staged"], {
			id: SESSION,
			surfaceId: webApp.id,
			state: "running",
			title: "Checkout Flow",
		});
		const replySurfaceSession = vi.fn(async () => ({ ...runningTrack, pendingSteer: true }));
		const discardSurfaceSession = vi.fn(async () => ({
			...runningTrack,
			state: "discarded" as const,
			openChangeCount: 0,
		}));
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [webApp]),
			getSurfaceWorkspace: vi.fn(async () => workspace([runningTrack], { surface: webApp })),
			replySurfaceSession,
			discardSurfaceSession,
		});
		const store = storeWith(client);
		await store.load();
		const view = await mountApp(store);
		await openSession(view, SESSION);

		const input = q<HTMLTextAreaElement>(view, ".workbench-composer-input");
		expect(input.disabled).toBe(false);
		input.value = "Use annual billing as the default";
		input.dispatchEvent(new Event("input", { bubbles: true }));
		q<HTMLFormElement>(view, ".workbench-composer").dispatchEvent(new Event("submit", { cancelable: true }));
		await flush();
		view.update();

		expect(replySurfaceSession).toHaveBeenCalledWith(
			SESSION,
			"Use annual billing as the default",
			true,
			undefined,
			null,
			undefined,
			"queue",
		);
		expect(input.placeholder).toBe("Reply queued…");

		press(view, '[data-act="discard-track"]');
		await flush();
		expect(document.querySelector(".discard-reason-chips, .discard-reason-input")).toBeNull();
		expect(discardSurfaceSession).not.toHaveBeenCalled();
		document.querySelector<HTMLButtonElement>(".confirm-dialog .btn-danger")!.click();
		await flush();

		expect(discardSurfaceSession).toHaveBeenCalledWith(SESSION);

		view.dispose();
		store.dispose();
	});
});
