// @vitest-environment jsdom
import type { SurfaceAppRuntimeConfig, SurfaceSessionArtifact, SurfaceSummary } from "@qorpera/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppWorkbenchView } from "../src/app/views/app-workbench-view.ts";
import { SITE_DOOR_READY, SiteView, type SiteViewHost } from "../src/app/views/site-view.ts";
import { SurfaceAddress } from "../src/app/views/surface-address-sheet.ts";
import { SurfaceDoorStage } from "../src/app/views/surface-door.ts";
import { SurfaceRail } from "../src/app/views/surface-rail.ts";
import { SurfaceSessionDrawer } from "../src/app/views/surface-session-drawer.ts";
import { SurfaceView } from "../src/app/views/surface-view.ts";
import type { CompanySite, SiteMemberPass } from "../src/cloud/sites.ts";
import { AppFrame } from "../src/ui/app-frame.ts";
import { setLanguagePreference } from "../src/ui/preferences.ts";
import { deferred, id, timestamp } from "./fixtures.ts";
import {
	COMPANY,
	fakeClient,
	fakeSiteHosting,
	HOSTED_SITE,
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

const SURFACE_B = "22222222-2222-4222-8222-222222222229";
const SESSION_2 = "33333333-3333-4333-8333-333333333334";
const ARTIFACT_PLAN = "88888888-8888-4888-8888-888888888882";

function flush(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

function appSummary(overrides: Parameters<typeof summary>[0] = {}): SurfaceSummary {
	return summary({
		id: SURFACE,
		slug: "web-app",
		title: "Web App A",
		kind: "web_app",
		icon: "spark",
		sourceKind: "code_repo",
		repositoryKey: "qorpera/app-a",
		repositorySubpath: "packages/web",
		defaultBranch: "main",
		siteSlug: "stifteren-app-a",
		liveUrl: "https://stifteren-app-a.qorpera.site/",
		activeSessionCount: 2,
		pendingChangeCount: 1,
		...overrides,
	});
}

function runtimeConfig(overrides: Partial<SurfaceAppRuntimeConfig> = {}): SurfaceAppRuntimeConfig {
	return {
		surfaceId: SURFACE,
		profileId: COMPANY,
		slug: "stifteren-app-a",
		siteId: HOSTED_SITE,
		deploymentKind: "hybrid",
		linkedDatabaseName: "initial_db",
		runtimeEnvConfig: { API_URL: "https://initial.example" },
		canManage: true,
		grants: [],
		availableSecrets: [{ secretId: "sec-1", name: "STRIPE_KEY", purpose: "Billing", version: 1 }],
		...overrides,
	};
}

describe("Slice 21 Batch 6 fixes (F02, F03, F06, F09, F10)", () => {
	beforeEach(() => {
		setLanguagePreference("en");
		localStorage.clear();
	});

	afterEach(() => {
		document.body.replaceChildren();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("F02: keeps #searchInput permanently mounted and focused across keystrokes in AppWorkbenchView", async () => {
		const app = appSummary();
		const s1 = session(["staged"], { id: SESSION, title: "Billing track", prompt: "Billing flow" });
		const s2 = session([], { id: SESSION_2, title: "Onboarding track", prompt: "Welcome screen" });
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [app]),
				getSurfaceWorkspace: vi.fn(async () => workspace([s1, s2], { surface: app })),
			}),
		);
		await store.load();
		await store.openSurface(app.slug);
		const abort = new AbortController();
		const wb = new AppWorkbenchView({ store, mount: () => undefined, openMigration: () => undefined }, abort.signal);
		document.body.append(wb.el);
		wb.update(app);

		const input = wb.el.querySelector<HTMLInputElement>(".workbench-search")!;
		input.focus();
		expect(document.activeElement).toBe(input);

		input.value = "b";
		input.setSelectionRange(1, 1);
		input.dispatchEvent(new Event("input", { bubbles: true }));
		expect(wb.el.querySelector(".workbench-search")).toBe(input);
		expect(document.activeElement).toBe(input);

		input.value = "bill";
		input.setSelectionRange(4, 4);
		input.dispatchEvent(new Event("input", { bubbles: true }));
		expect(wb.el.querySelector(".workbench-search")).toBe(input);
		expect(document.activeElement).toBe(input);
		expect(wb.el.querySelectorAll('[data-act="select-track"]')).toHaveLength(1);
		expect(wb.el.querySelector(".workbench-track-title")?.textContent).toBe("Billing track");

		abort.abort();
		store.dispose();
	});

	it("F02: guards in-flight ship-track and failed composer sends against cross-surface switches", async () => {
		const appA = appSummary({ id: SURFACE, slug: "app-a", title: "App A" });
		const appB = appSummary({ id: SURFACE_B, slug: "app-b", title: "App B" });
		const trackA = session(["staged"], { id: SESSION, surfaceId: SURFACE, title: "Track A" });
		const shipGate = deferred<typeof trackA | undefined>();
		const startGate = deferred<typeof trackA | undefined>();
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [appA, appB]),
				getSurfaceWorkspace: vi.fn(async (surfaceId) =>
					surfaceId === SURFACE ? workspace([trackA], { surface: appA }) : workspace([], { surface: appB }),
				),
			}),
		);
		await store.load();
		await store.openSurface(appA.slug);
		await store.openSurface(appB.slug);
		vi.spyOn(store, "shipTrack").mockImplementation(() => shipGate.promise);
		vi.spyOn(store, "startSession").mockImplementation(() => startGate.promise);

		const abort = new AbortController();
		const wb = new AppWorkbenchView({ store, mount: () => undefined, openMigration: () => undefined }, abort.signal);
		document.body.append(wb.el);
		store.selectTrack(appA.id, trackA.id);
		wb.update(appA);

		const shipBtn = wb.el.querySelector<HTMLButtonElement>('[data-act="ship-track"]')!;
		shipBtn.click();
		wb.el.querySelector<HTMLButtonElement>('[data-act="ship-track"]')!.click();

		wb.update(appB);
		expect(wb.el.querySelector(".workbench-title")?.textContent).toBe("App B");

		shipGate.resolve(trackA);
		await flush();
		expect(wb.el.querySelector(".workbench-title")?.textContent).toBe("App B");

		wb.update(appA);
		store.selectTrack(appA.id, null);
		wb.update(appA);
		const composer = wb.el.querySelector<HTMLTextAreaElement>(".workbench-composer-input")!;
		composer.value = "Draft meant for App A";
		composer.dispatchEvent(new Event("input", { bubbles: true }));
		wb.el
			.querySelector<HTMLFormElement>(".workbench-composer")!
			.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		expect(composer.value).toBe("");

		wb.update(appB);
		startGate.resolve(undefined);
		await flush();
		expect(composer.value).toBe("");

		abort.abort();
		store.dispose();
	});

	it("F02: does not restore failed drawer reply into a different session", async () => {
		const app = appSummary();
		const s1 = session([], { id: SESSION, title: "First" });
		const s2 = session([], { id: SESSION_2, title: "Second" });
		const replyGate = deferred<boolean>();
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [app]),
				getSurfaceWorkspace: vi.fn(async () => workspace([s1, s2], { surface: app })),
			}),
		);
		await store.load();
		await store.openSurface(app.slug);
		vi.spyOn(store, "reply").mockImplementation(() => replyGate.promise);

		const abort = new AbortController();
		const drawer = new SurfaceSessionDrawer(store, abort.signal);
		document.body.append(drawer.el);
		store.openDrawer(app.id, s1.id);
		drawer.update(app);

		const input = drawer.el.querySelector<HTMLInputElement>(".surface-drawer-input")!;
		input.value = "Only for s1";
		drawer.el
			.querySelector<HTMLFormElement>(".surface-drawer-foot")!
			.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		expect(input.value).toBe("");

		store.openDrawer(app.id, s2.id);
		drawer.update(app);
		replyGate.resolve(false);
		await flush();
		expect(input.value).toBe("");

		abort.abort();
		store.dispose();
	});

	it("F02: disposes HTML plan AppFrame when leaving Plans tab and revokes object URLs when pending note settles", async () => {
		const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:pending-img-1");
		const revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
		const disposeFrame = vi.spyOn(AppFrame.prototype, "dispose");

		const planHtml: SurfaceSessionArtifact = {
			id: ARTIFACT_PLAN,
			sessionId: SESSION,
			surfaceId: SURFACE,
			kind: "plan",
			artifactKey: "html-plan",
			title: "Interactive Plan",
			summary: "HTML rollout plan",
			contentFormat: "html",
			contentText: "<!doctype html><html><body><h1>Plan</h1></body></html>",
			imageRef: null,
			changeId: null,
			revision: 1,
			createdByKind: "agent",
			createdByUserId: null,
			createdAt: timestamp,
			updatedAt: timestamp,
		};
		const app = appSummary();
		const s1 = session([], { id: SESSION, title: "Plan track", artifacts: [planHtml] });
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [app]),
				getSurfaceWorkspace: vi.fn(async () => workspace([s1], { surface: app })),
			}),
		);
		await store.load();
		await store.openSurface(app.slug);

		const abort = new AbortController();
		const wb = new AppWorkbenchView({ store, mount: () => undefined, openMigration: () => undefined }, abort.signal);
		document.body.append(wb.el);
		store.selectTrack(app.id, s1.id);
		wb.update(app);

		wb.el.querySelector<HTMLButtonElement>('[data-act="panel-tab"][data-tab="plans"]')!.click();
		wb.update(app);
		expect(wb.el.querySelector(".workbench-artifact-iframe")).not.toBeNull();

		const disposeBefore = disposeFrame.mock.calls.length;
		wb.el.querySelector<HTMLButtonElement>('[data-act="panel-tab"][data-tab="preview"]')!.click();
		wb.update(app);
		expect(disposeFrame.mock.calls.length).toBeGreaterThan(disposeBefore);

		const file = new File(["png"], "shot.png", { type: "image/png" });
		store.store.set({
			notes: [{ id: 1, sessionId: s1.id, text: "Look at this", at: timestamp, priorMatches: 0, files: [file] }],
		});
		wb.update(app);
		expect(createUrl).toHaveBeenCalledWith(file);

		store.store.set({ notes: [] });
		wb.update(app);
		expect(revokeUrl).toHaveBeenCalledWith("blob:pending-img-1");

		abort.abort();
		store.dispose();
	});

	it("F03: reconciles AppWorkbenchView messages in place and avoids forced reflow polling when ResizeObserver is active", async () => {
		const OriginalRO = globalThis.ResizeObserver;
		globalThis.ResizeObserver = class {
			observe(): void {}
			unobserve(): void {}
			disconnect(): void {}
		} as unknown as typeof ResizeObserver;
		try {
			const app = appSummary();
			const m1 = sessionMessage(MESSAGE_IDS[0], "member", "First prompt");
			const m2 = sessionMessage(MESSAGE_IDS[1], "session", "Initial answer");
			const s1 = session([], {
				id: SESSION,
				title: "Streaming",
				messages: [m1, m2],
				updatedAt: "2026-11-27T10:00:01Z",
			});
			const store = storeWith(
				fakeClient({
					listSurfaces: vi.fn(async () => [app]),
					getSurfaceWorkspace: vi.fn(async () => workspace([s1], { surface: app })),
				}),
			);
			await store.load();
			await store.openSurface(app.slug);
			const abort = new AbortController();
			const wb = new AppWorkbenchView(
				{ store, mount: () => undefined, openMigration: () => undefined },
				abort.signal,
			);
			document.body.append(wb.el);
			store.selectTrack(app.id, s1.id);
			wb.update(app);

			const firstNodes = [...wb.el.querySelectorAll(".workbench-msg")];
			expect(firstNodes).toHaveLength(2);

			const styleSpy = vi.spyOn(window, "getComputedStyle");
			styleSpy.mockClear();
			for (let i = 0; i < 10; i++) {
				const streamed = {
					...s1,
					updatedAt: `2026-11-27T10:00:${String(10 + i).padStart(2, "0")}Z`,
					messages: [m1, m2, sessionMessage(MESSAGE_IDS[2], "session", `Chunk ${i}`)],
				};
				store.store.set({
					workspaces: { ...store.state.workspaces, [app.id]: workspace([streamed], { surface: app }) },
				});
				wb.update(app);
			}
			expect(styleSpy).not.toHaveBeenCalled();

			const afterNodes = [...wb.el.querySelectorAll(".workbench-msg")];
			expect(afterNodes).toHaveLength(3);
			expect(afterNodes[0]).toBe(firstNodes[0]);
			expect(afterNodes[1]).toBe(firstNodes[1]);
			expect(afterNodes[2]?.textContent).toContain("Chunk 9");

			abort.abort();
			store.dispose();
		} finally {
			globalThis.ResizeObserver = OriginalRO;
		}
	});

	it("F06: isolates cross-site writes, preserves dirty runtime edits on secret grant, surfaces undefined saveConfig, and retries repo list", async () => {
		const container = document.createElement("div");
		document.body.append(container);
		const abort = new AbortController();

		const setPublicGate = deferred<boolean>();
		const hostingA = fakeSiteHosting({ entry: { slug: "site-a", isPublic: false, domains: [] } });
		hostingA.client.setPublic.mockImplementationOnce(() => setPublicGate.promise);
		const hostingB = fakeSiteHosting({ entry: { slug: "site-b", isPublic: true, domains: [] } });

		let listCalls = 0;
		const listRepositories = vi.fn(async () => {
			listCalls += 1;
			if (listCalls === 1) throw new Error("network blip");
			return [
				{
					repositoryKey: "acme/web",
					owner: "acme",
					name: "web",
					sourceBranch: "main",
					mainSha: "a".repeat(40),
					sourceUrl: "https://github.com/acme/web",
					externalSyncConfigured: true,
					externalSyncStatus: "synced",
					lastExportedAt: timestamp,
					boundSurfaceSlugs: [],
					createdAt: timestamp,
					updatedAt: timestamp,
					displayName: "web",
					connectedAt: timestamp,
				},
			];
		});
		let currentConfig = runtimeConfig();
		const loadRuntime = vi.fn(async () => currentConfig);
		const grantSecret = vi.fn(async () => {
			currentConfig = {
				...currentConfig,
				grants: [
					{
						grantId: "g-1",
						siteId: HOSTED_SITE,
						secretId: "sec-1",
						name: "STRIPE_KEY",
						version: 1,
						scope: "runtime",
						targetEnv: "prod",
						issuedByUserId: id(1),
						createdAt: timestamp,
					},
				],
			};
		});
		const saveConfig = vi.fn(async () => undefined);

		const address = new SurfaceAddress({
			container,
			canManage: () => true,
			changed: () => undefined,
			signal: abort.signal,
			codeSource: () => ({
				repositoryKey: null,
				repositorySubpath: null,
				defaultBranch: "main",
				listRepositories,
				save: async () => true,
			}),
			runtimeConfig: () => ({
				load: loadRuntime,
				saveConfig,
				grantSecret,
				revokeGrant: async () => undefined,
			}),
		});

		address.sync(true, { siteId: HOSTED_SITE, client: hostingA.client }, "https://site-a.qorpera.site/");
		await flush();
		address.open();
		await flush();
		container.querySelector<HTMLButtonElement>(".surface-address-go")!.click();
		container.querySelector<HTMLButtonElement>(".surface-address-go")!.click();
		expect(address.isWriting).toBe(true);

		address.sync(true, { siteId: HOSTED_SITE, client: hostingB.client }, "https://site-b.qorpera.site/");
		await flush();
		expect(address.mark()).toBe("live");
		expect(address.isWriting).toBe(false);

		setPublicGate.resolve(true);
		await flush();
		expect(address.mark()).toBe("live");

		address.open();
		await flush();
		container.querySelector<HTMLButtonElement>('[data-key="code-source"]')!.click();
		await flush();
		expect(listRepositories).toHaveBeenCalledTimes(1);
		const retryRepoBtn = container.querySelector<HTMLButtonElement>('[data-key="source-repo-retry"]');
		expect(retryRepoBtn).not.toBeNull();
		retryRepoBtn!.click();
		await flush();
		expect(listRepositories).toHaveBeenCalledTimes(2);
		expect(container.querySelector<HTMLSelectElement>('[data-key="source-repo-select"]')?.value).toBe("acme/web");

		container.querySelector<HTMLButtonElement>(".surface-address-back")!.click();
		container.querySelector<HTMLButtonElement>('[data-key="runtime-config"]')!.click();
		await flush();

		const dbInput = container.querySelector<HTMLInputElement>('[data-key="runtime-db"]')!;
		dbInput.value = "unsaved_shop";
		dbInput.dispatchEvent(new Event("input", { bubbles: true }));
		container.querySelector<HTMLButtonElement>('[data-key="runtime-add-env"]')!.click();
		const keyInputs = container.querySelectorAll<HTMLInputElement>('[data-key^="runtime-env-key-"]');
		const valInputs = container.querySelectorAll<HTMLInputElement>('[data-key^="runtime-env-val-"]');
		keyInputs[keyInputs.length - 1]!.value = "UNSAVED_FLAG";
		keyInputs[keyInputs.length - 1]!.dispatchEvent(new Event("input", { bubbles: true }));
		valInputs[valInputs.length - 1]!.value = "1";
		valInputs[valInputs.length - 1]!.dispatchEvent(new Event("input", { bubbles: true }));

		container.querySelector<HTMLButtonElement>('[data-key="runtime-grant-secret"]')!.click();
		await flush();
		expect(grantSecret).toHaveBeenCalledTimes(1);
		expect(container.querySelector<HTMLInputElement>('[data-key="runtime-db"]')?.value).toBe("unsaved_shop");
		const afterKeys = [...container.querySelectorAll<HTMLInputElement>('[data-key^="runtime-env-key-"]')].map(
			(el) => el.value,
		);
		expect(afterKeys).toContain("UNSAVED_FLAG");

		container.querySelector<HTMLButtonElement>('[data-key="runtime-save"]')!.click();
		await flush();
		expect(container.querySelector(".surface-address-problem")?.textContent).toBe(
			"That could not be saved. Try again.",
		);

		abort.abort();
	});

	it("F06: Full Preview SurfaceView exposes availableDatabases, refreshDatabases, and autoPublish in SurfaceAddress", async () => {
		const app = appSummary({ autoPublish: true });
		const hosting = fakeSiteHosting({ entry: { slug: "stifteren-app-a", isPublic: true, domains: [] } });
		const refreshDatabases = vi.fn();
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [app]),
				getSurfaceWorkspace: vi.fn(async () => workspace([], { surface: app })),
				getSurfaceAppRuntimeConfig: vi.fn(async () => runtimeConfig()),
			}),
		);
		await store.load();
		const view = new SurfaceView(
			{
				store,
				mount: () => undefined,
				openMigration: () => undefined,
				isSiteLive: () => true,
				siteHosting: () => ({ siteId: HOSTED_SITE, client: hosting.client }),
				managesSites: () => true,
				availableDatabases: () => ["shop", "ledger"],
				refreshDatabases,
			},
			app.slug,
		);
		document.body.append(view.el);
		await flush();
		view.update();
		view.el.querySelector<HTMLButtonElement>('[data-act="full-preview"]')!.click();
		await flush();

		const addrBtn = view.el.querySelector<HTMLButtonElement>(".surface-pill-address")!;
		addrBtn.click();
		await flush();
		expect(view.el.querySelector('[data-key="auto-publish"]')).not.toBeNull();

		view.el.querySelector<HTMLButtonElement>('[data-key="runtime-config"]')!.click();
		await flush();
		expect(refreshDatabases).toHaveBeenCalledTimes(1);
		const dbChips = [...view.el.querySelectorAll<HTMLButtonElement>("[data-db-pick]")].map((el) => el.dataset.dbPick);
		expect(dbChips).toEqual(["shop", "ledger"]);

		view.dispose();
		store.dispose();
	});

	it("F09: caps SurfaceDoorStage reload recoveries and times out hung SiteView handshakes with Retry", async () => {
		vi.useFakeTimers();
		const abort = new AbortController();
		let passCounter = 0;
		const consumed = new Set<string>();
		const onNeedFreshPass = vi.fn(async (_previewId: string) => true);
		const onRetry = vi.fn();
		const stage = new SurfaceDoorStage(abort.signal, {
			onRetry,
			isPassUsable: (_id, pass) => !consumed.has(pass),
			onPassSent: (_id, pass) => {
				consumed.add(pass);
			},
			onNeedFreshPass,
		});
		document.body.append(stage.el);

		const makeFrame = (pass: string) => ({
			previewId: PREVIEW_IDS[0],
			status: "ready" as const,
			activeRoute: "/",
			doorActionUrl: "https://shop--p0.qorpera.site/__qorpera/member",
			memberPass: pass,
			toggledChangeIds: [],
			conflictReport: null,
			errorDetail: null,
			kept: null,
			fixing: false,
		});

		const dispatchReady = () => {
			const iframe = stage.el.querySelector<HTMLIFrameElement>("iframe.surface-frame");
			if (!iframe?.contentWindow) return;
			const event = new MessageEvent("message", { data: { type: SITE_DOOR_READY }, origin: location.origin });
			Object.defineProperty(event, "source", { value: iframe.contentWindow });
			window.dispatchEvent(event);
		};

		stage.sync(makeFrame(`${VALID_PASS.slice(0, 40)}001`), "Preview");
		for (let i = 0; i < 6; i++) {
			dispatchReady();
			dispatchReady();
			if (stage.el.querySelector<HTMLButtonElement>(".surface-door-retry")?.hidden === false) break;
			passCounter += 1;
			stage.sync(makeFrame(`${VALID_PASS.slice(0, 40)}${String(passCounter + 1).padStart(3, "0")}`), "Preview");
		}
		expect(onNeedFreshPass.mock.calls.length).toBeLessThanOrEqual(2);
		const retryBtn = stage.el.querySelector<HTMLButtonElement>(".surface-door-retry")!;
		expect(retryBtn.hidden).toBe(false);
		expect(stage.el.textContent).toContain("The preview could not be opened.");

		const site: CompanySite = {
			id: id(81),
			slug: "demo-site",
			title: "Demo site",
			kind: "files",
			url: "https://demo-site.qorpera.com/",
			state: "live",
			source: "site",
			files: 1,
			bytes: 64,
			publishedAt: timestamp,
			publishedBy: null,
			createdAt: timestamp,
			passwordChangedAt: timestamp,
			machine: null,
			port: null,
		};
		const passFn = vi.fn(
			async (): Promise<SiteMemberPass> => ({
				state: "open",
				host: "demo-site.qorpera.com",
				pass: VALID_PASS,
				expiresAt: timestamp,
				action: "https://demo-site.qorpera.com/__qorpera/member",
			}),
		);
		const host: SiteViewHost = {
			site: () => site,
			pass: passFn,
			timeZone: () => "Europe/Copenhagen",
			handshakeTimeoutMs: 5000,
		};
		const siteView = new SiteView(host, site.slug, abort.signal);
		document.body.append(siteView.el);
		await vi.advanceTimersByTimeAsync(0);
		expect(passFn).toHaveBeenCalledTimes(1);
		expect(siteView.el.querySelector(".site-glass")?.classList.contains("is-opening")).toBe(true);

		await vi.advanceTimersByTimeAsync(5000);
		const cover = siteView.el.querySelector<HTMLElement>(".site-cover")!;
		expect(cover.hidden).toBe(false);
		const coverRetry = cover.querySelector<HTMLButtonElement>(".site-cover-retry")!;
		expect(coverRetry.hidden).toBe(false);

		coverRetry.click();
		await vi.advanceTimersByTimeAsync(0);
		expect(passFn).toHaveBeenCalledTimes(2);

		abort.abort();
	});

	it("F10: preserves SurfaceRail section header and crew row DOM nodes across unrelated updates", async () => {
		const site = summary({ id: SURFACE, slug: "website", title: "Website", activeSessionCount: 1 });
		const s1 = session([], { id: SESSION, surfaceId: SURFACE, title: "Polish hero", state: "running" });
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [site]),
				getSurfaceWorkspace: vi.fn(async () => workspace([s1], { surface: site })),
			}),
		);
		await store.load();
		await store.openSurface(site.slug);

		const abort = new AbortController();
		const railLayout = {
			schema: "qorpera.member-surface-rail/v1" as const,
			order: [],
			sections: [{ id: "sec-1", name: "Websites", surfaces: [site.id] }],
		};
		const rail = new SurfaceRail(store, COMPANY, abort.signal, {
			layout: () => railLayout,
			canArrange: () => true,
			change: () => undefined,
			refuse: () => undefined,
		});
		document.body.append(rail.el);
		rail.update(site.slug);

		const headerBefore = rail.el.querySelector<HTMLElement>('[data-surface-section="sec-1"]')!;
		const crewBefore = rail.el.querySelector<HTMLElement>(".rail-surface-crew")!;
		expect(headerBefore).not.toBeNull();
		expect(crewBefore).not.toBeNull();

		store.store.set({ busy: { "unrelated:key": true } });
		rail.update(site.slug);

		expect(rail.el.querySelector('[data-surface-section="sec-1"]')).toBe(headerBefore);
		expect(rail.el.querySelector(".rail-surface-crew")).toBe(crewBefore);

		abort.abort();
		store.dispose();
	});
});
