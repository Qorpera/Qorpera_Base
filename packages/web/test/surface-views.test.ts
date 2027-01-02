// @vitest-environment jsdom
import { Blob as NodeBlob } from "node:buffer";
import {
	SURFACE_INSPECTOR_MODE_MESSAGE,
	SURFACE_INSPECTOR_PICK_MESSAGE,
	type SurfaceAutomationSummary,
	type SurfaceExplorationSet,
	type SurfaceSession,
	type SurfaceSummary,
	type SurfaceWorkspace,
} from "@qorpera/contracts";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { SurfacesClient } from "../src/app/surfaces-store.ts";
import { SITE_DOOR_PASS, SITE_DOOR_READY, SITE_DOOR_SHOWN, SITE_DOOR_URL } from "../src/app/views/site-view.ts";
import {
	PREVIEW_SWITCH_MESSAGE,
	PREVIEW_SWITCHED_MESSAGE,
	previewStatusText,
	publishFailureText,
	SurfaceDoorStage,
	type SurfaceProjectionMetric,
} from "../src/app/views/surface-door.ts";
import { openPublishSheet } from "../src/app/views/surface-publish-sheet.ts";
import { SurfaceRail } from "../src/app/views/surface-rail.ts";
import { SurfaceReportView } from "../src/app/views/surface-report-view.ts";
import { SurfaceSessionDrawer } from "../src/app/views/surface-session-drawer.ts";
import { SurfaceView } from "../src/app/views/surface-view.ts";
import { figureElement } from "../src/ui/avatar.ts";
import { openMenu } from "../src/ui/context-menu.ts";
import { linkHref } from "../src/ui/dom.ts";
import { deferred, stubFigureMotion } from "./fixtures.ts";
import {
	CHANGES,
	COMPANY,
	change,
	fakeClient,
	folderContents,
	MESSAGE_IDS,
	PREVIEW_IDS,
	pointTarget,
	previewFrame,
	SESSION,
	SURFACE,
	session,
	sessionMessage,
	storeWith,
	summary,
	VALID_PASS,
	workspace,
} from "./surface-fixtures.ts";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function spyFrameMessages(iframe: HTMLIFrameElement): { message: Record<string, unknown>; origin: string }[] {
	const sent: { message: Record<string, unknown>; origin: string }[] = [];
	const win = iframe.contentWindow!;
	vi.spyOn(win, "postMessage").mockImplementation(((message: Record<string, unknown>, origin: string) => {
		sent.push({ message, origin });
	}) as never);
	return sent;
}

function pointRow(view: SurfaceView): HTMLButtonElement | undefined {
	view.el.querySelector<HTMLButtonElement>(".surface-plus")!.click();
	return [...document.querySelectorAll<HTMLButtonElement>(".context-menu-item")].find((row) =>
		row.textContent?.includes("Point at an element"),
	);
}

function pointDisabled(view: SurfaceView): boolean {
	const disabled = pointRow(view)?.disabled ?? true;
	openMenu()?.close();
	return disabled;
}

function pressPoint(view: SurfaceView): void {
	pointRow(view)!.click();
}

function sendFromFrame(iframe: HTMLIFrameElement, data: Record<string, unknown>, origin = location.origin): void {
	const event = new MessageEvent("message", { data, origin });
	Object.defineProperty(event, "source", { value: iframe.contentWindow });
	window.dispatchEvent(event);
}

afterEach(() => {
	document.body.replaceChildren();
	vi.restoreAllMocks();
});

describe("the surface rail", () => {
	it("lists the interfaces in one list, Inbox first, with no seeded sections and no rail switches", async () => {
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [
				summary({ unpublishedChangeCount: 1 }),
				summary({
					id: "55555555-5555-4555-8555-555555555555",
					slug: "inbox",
					title: "Inbox",
					group: "operations",
					archetype: "ops",
					icon: "mail",
					siteSlug: null,
					activeSessionCount: 0,
				}),
			]),
		});
		const store = storeWith(client);
		await store.load();
		await store.openSurface("website");
		const rail = new SurfaceRail(store, COMPANY, new AbortController().signal);
		document.body.append(rail.el);
		rail.update("website");
		expect(rail.el.querySelectorAll(".rail-surface-title")).toHaveLength(0);
		const names = [...rail.el.querySelectorAll(".rail-surface-name")].map((node) => node.textContent);
		expect(names[0]).toBe("Inbox");
		expect(names).toContain("Website");
		const active = rail.el.querySelector<HTMLAnchorElement>(".rail-surface.active");
		expect(active ? linkHref(active) : null).toBe(`#/c/${COMPANY}/s/website`);
		expect(active?.querySelector(".surface-figure")?.getAttribute("data-figure")).toBe("browser");
		expect(rail.el.querySelector(".rail-surface-add")).toBeNull();
		expect(rail.el.querySelector(".surface-switch")).toBeNull();
		const crew = active?.querySelector<HTMLElement>(".rail-surface-crew");
		expect(crew?.getAttribute("aria-label")).toBe("1 session active");
		expect(crew?.querySelectorAll(".surface-crew.is-mini")).toHaveLength(1);
		expect(rail.el.querySelector(".surface-session, .surface-tree")).toBeNull();
		store.dispose();
	});

	describe("Delete in the right-click menu", () => {
		const inbox = summary({
			id: "55555555-5555-4555-8555-555555555555",
			slug: "inbox",
			title: "Inbox",
			group: "operations",
			archetype: "ops",
			icon: "mail",
			siteSlug: null,
			activeSessionCount: 0,
		});
		const quiet = { activeSessionCount: 0, pendingChangeCount: 0, liveUrl: null };
		const railRow = (rail: SurfaceRail, slug: string) =>
			rail.el.querySelector<HTMLElement>(`.rail-surface[data-surface-slug="${slug}"]`);
		const menuRow = (label: string) =>
			[...document.querySelectorAll<HTMLElement>(".context-menu-item")].find(
				(item) => item.textContent?.trim() === label,
			);
		const openRowMenu = (rail: SurfaceRail, slug: string) =>
			railRow(rail, slug)!.dispatchEvent(
				new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }),
			);
		const chooseDelete = async (rail: SurfaceRail, slug: string) => {
			openRowMenu(rail, slug);
			menuRow("Delete")!.click();
			await flush();
		};
		const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
		const dialogButton = (label: string) =>
			[...dialog()!.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === label)!;
		const scheduled = (id: string, targetSurfaceSlug: string | null): SurfaceAutomationSummary => ({
			id,
			key: id,
			title: "Weekly check",
			scheduleSummary: "Mondays 08:00",
			targetSurfaceSlug,
			outputMode: targetSurfaceSlug ? "surface_session" : "decision_card",
			enabled: true,
			status: "idle",
			lastRunAt: null,
			lastOutcomeSummary: null,
			nextRunAt: null,
			ownable: true,
			ownerUserId: null,
			offer: null,
		});
		const railOf = async (
			surfaces: readonly SurfaceSummary[],
			client: Partial<SurfacesClient> = {},
			open = "website",
		) => {
			const store = storeWith(
				fakeClient({
					listSurfaces: vi.fn(async () => [...surfaces]),
					getSurfaceWorkspace: vi.fn(async (id: string) =>
						workspace([], { surface: surfaces.find((item) => item.id === id)! }),
					),
					...client,
				}),
			);
			await store.load();
			const reportError = vi.fn();
			const rail = new SurfaceRail(store, COMPANY, new AbortController().signal, undefined, reportError);
			document.body.append(rail.el);
			rail.update(open);
			return { store, rail, reportError };
		};

		afterEach(async () => {
			openMenu()?.close();
			await flush();
			history.replaceState(null, "", location.pathname);
		});

		it("asks first, deletes on the dialog's Delete, and leaves the deleted surface's page", async () => {
			const archiveSurface = vi.fn(async (id: string) => summary({ id, status: "archived" }));
			const { store, rail, reportError } = await railOf([summary(quiet), inbox], { archiveSurface });

			openRowMenu(rail, "website");
			const remove = menuRow("Delete")!;
			expect(remove.classList.contains("danger")).toBe(true);
			expect(remove.previousElementSibling?.getAttribute("role")).toBe("separator");
			remove.click();
			expect(openMenu()).toBeUndefined();
			await flush();
			expect(dialog()?.querySelector("p")?.textContent).toBe(
				"Delete Website? It is removed for everyone in the company.",
			);
			expect(dialog()!.querySelector(".modal-list")).toBeNull();
			dialogButton("Cancel").click();
			await flush();
			expect(dialog()).toBeNull();
			expect(archiveSurface).not.toHaveBeenCalled();
			expect(railRow(rail, "website")).not.toBeNull();

			await chooseDelete(rail, "website");
			expect(dialogButton("Delete").classList.contains("btn-danger")).toBe(true);
			dialogButton("Delete").click();
			await flush();
			rail.update("website");
			expect(archiveSurface).toHaveBeenCalledWith(SURFACE);
			expect(railRow(rail, "website")).toBeNull();
			expect(railRow(rail, "inbox")).not.toBeNull();
			expect(location.hash).toBe(`#/c/${COMPANY}`);
			expect(reportError).not.toHaveBeenCalled();
			store.dispose();
		});

		it("stays on the page that is open when another surface is deleted", async () => {
			const shop = summary({ ...quiet, id: "55555555-5555-4555-8555-555555555577", slug: "shop", title: "Shop" });
			const { store, rail } = await railOf([summary(), shop]);

			await chooseDelete(rail, "shop");
			dialogButton("Delete").click();
			await flush();
			rail.update("website");
			expect(railRow(rail, "shop")).toBeNull();
			expect(location.hash).toBe("");
			store.dispose();
		});

		it("asks the one question whatever the surface holds, and deletes it all with the one call", async () => {
			const listAutomations = vi.fn(async () => [
				scheduled("a-1", "website"),
				scheduled("a-2", "inbox"),
				scheduled("a-3", null),
			]);
			const deleteAutomation = vi.fn(async () => true);
			const archiveSurface = vi.fn(async (id: string) => summary({ id, status: "archived" }));
			const { store, rail } = await railOf(
				[summary({ activeSessionCount: 3, runningSessionCount: 2, pendingChangeCount: 1 }), inbox],
				{ listAutomations, deleteAutomation, archiveSurface },
				"inbox",
			);
			const reads = listAutomations.mock.calls.length;

			await chooseDelete(rail, "website");
			expect(dialog()!.classList.contains("confirm-dialog")).toBe(true);
			expect([...dialog()!.children].map((item) => item.tagName)).toEqual(["P", "DIV"]);
			expect(dialog()!.querySelector("p")?.textContent).toBe(
				"Delete Website? It is removed for everyone in the company.",
			);
			dialogButton("Delete").click();
			await flush();
			expect(archiveSurface).toHaveBeenCalledTimes(1);
			expect(archiveSurface).toHaveBeenCalledWith(SURFACE);
			expect(deleteAutomation).not.toHaveBeenCalled();
			expect(listAutomations).toHaveBeenCalledTimes(reads);
			expect(store.state.automations.map((item) => item.id)).toEqual(["a-2", "a-3"]);
			expect(store.state.surfaces.map((item) => item.slug)).toEqual(["inbox"]);
			store.dispose();
		});

		it("says so in the rail and keeps the surface and its scheduled agents when the delete fails", async () => {
			const { store, rail, reportError } = await railOf([summary()], {
				listAutomations: vi.fn(async () => [scheduled("a-1", "website"), scheduled("a-2", "website")]),
				archiveSurface: vi.fn(async () => Promise.reject(new Error("permission denied"))),
			});

			await chooseDelete(rail, "website");
			dialogButton("Delete").click();
			await flush();
			rail.update("website");
			expect(reportError).toHaveBeenCalledWith("Website could not be deleted.");
			expect(store.state.automations.map((item) => item.id)).toEqual(["a-1", "a-2"]);
			expect(railRow(rail, "website")).not.toBeNull();
			expect(location.hash).toBe("");
			store.dispose();
		});

		it("opens one dialog for a surface however often Delete is chosen", async () => {
			const { store, rail } = await railOf([summary()]);

			openRowMenu(rail, "website");
			menuRow("Delete")!.click();
			await chooseDelete(rail, "website");
			expect(document.querySelectorAll('[role="alertdialog"]')).toHaveLength(1);
			dialogButton("Cancel").click();
			store.dispose();
		});

		it("offers no Delete on a built-in surface, which nothing can bring back", async () => {
			const { store, rail } = await railOf([summary(), inbox]);

			openRowMenu(rail, "inbox");
			expect(menuRow("Figure")).toBeDefined();
			expect(menuRow("Delete")).toBeUndefined();
			expect(openMenu()!.el.querySelector('[role="separator"]')).toBeNull();
			store.dispose();
		});

		it("deletes a member's own section from its title, its interfaces moving out of it (Jonas, 24 Nov 2026)", async () => {
			const store = storeWith(
				fakeClient({
					listSurfaces: vi.fn(async () => [summary(quiet), inbox]),
					getSurfaceWorkspace: vi.fn(async () => workspace([], { surface: summary(quiet) })),
				}),
			);
			await store.load();
			let layout = {
				schema: "qorpera.member-surface-rail/v1" as const,
				order: [inbox.id],
				sections: [{ id: "design", name: "Design", surfaces: [SURFACE] }],
			};
			const change = vi.fn((next: typeof layout) => {
				layout = next;
			});
			const rail = new SurfaceRail(store, COMPANY, new AbortController().signal, {
				layout: () => layout,
				canArrange: () => true,
				change,
				refuse: vi.fn(),
			});
			document.body.append(rail.el);
			rail.update("website");
			expect([...rail.el.querySelectorAll(".rail-surface-title")].map((item) => item.textContent)).toEqual([
				"Design",
			]);

			rail.el
				.querySelector<HTMLElement>('[data-surface-section="design"]')!
				.dispatchEvent(
					new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }),
				);
			expect(menuRow("Rename section")).toBeDefined();
			menuRow("Delete section")!.click();
			await flush();
			expect(dialog()?.querySelector("p")?.textContent).toBe(
				'Delete your section "Design"? Its interfaces move out of it, to the end of the list.',
			);
			dialogButton("Delete section").click();
			await flush();
			expect(change).toHaveBeenCalledOnce();
			expect(layout).toEqual({ schema: "qorpera.member-surface-rail/v1", order: [inbox.id, SURFACE], sections: [] });
			rail.update("website");
			expect(rail.el.querySelectorAll(".rail-surface-title")).toHaveLength(0);
			expect(railRow(rail, "website")).not.toBeNull();
			store.dispose();
		});
	});
});

describe("the surface page", () => {
	it("draws a thin bar with Publish, mounts the real view, and approves the open session from its two-step Approve", async () => {
		const approveSessionAll = vi.fn(async () =>
			session(["merged", "merged", "merged"], { state: "completed", hasActiveChat: false }),
		);
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [summary({ unpublishedChangeCount: 2 })]),
			getSurfaceWorkspace: vi.fn(async () => ({
				...workspace([session(["merged", "merged", "staged"])]),
				surface: summary({ unpublishedChangeCount: 2 }),
			})),
			approveSessionAll,
		});
		const store = storeWith(client);
		await store.load();
		const mounted = document.createElement("div");
		mounted.className = "real-site-view";
		const update = vi.fn();
		const view = new SurfaceView(
			{ store, mount: () => ({ el: mounted, update, dispose: () => undefined }), openMigration: () => undefined },
			"website",
		);
		document.body.append(view.el);
		await flush();
		view.update();
		expect(view.el.querySelector(".surface-title")?.textContent).toBe("Website");
		expect(view.el.querySelector(".surface-publish .surface-notch-count")?.textContent).toBe("2");
		expect(view.el.querySelector(".surface-mount .real-site-view")).toBe(mounted);
		expect(update).toHaveBeenCalled();
		expect(view.el.querySelector<HTMLTextAreaElement>(".surface-input")?.disabled).toBe(false);

		store.openDrawer(SURFACE, SESSION);
		await flush();
		view.update();
		const drawer = view.el.querySelector(".surface-drawer")!;
		expect(drawer.classList.contains("is-open")).toBe(true);
		expect(store.state.mode).toBe("preview");
		expect(drawer.querySelector(".surface-changes, .surface-changes-toggle, .surface-switch")).toBeNull();
		expect(drawer.querySelector(".surface-drawer-change")).toBeNull();
		expect(drawer.querySelector('[data-act="approve"]')).toBeNull();
		const acts = drawer.querySelector<HTMLElement>(".surface-session-acts")!;
		expect(acts.querySelector(".surface-session-discard")?.textContent).toBe("Discard");
		const approveBtn = acts.querySelector<HTMLElement>('.surface-session-approve[data-act="approve-all"]')!;
		expect(approveBtn.textContent).toBe("Approve");
		expect(approveBtn.querySelector(".surface-approve-face.is-ghost")?.getAttribute("data-text")).toBe("Confirm");
		approveBtn.click();
		const confirmBtn = drawer.querySelector<HTMLElement>('.surface-session-approve[data-act="approve-all"]')!;
		expect(confirmBtn.classList.contains("is-confirming")).toBe(true);
		expect(confirmBtn.dataset.armed).toBe("true");
		expect(confirmBtn.textContent).toBe("Confirm");
		expect(confirmBtn.getAttribute("aria-label")).toBe("Confirm");
		expect(confirmBtn.querySelector(".surface-approve-face.is-ghost")?.getAttribute("data-text")).toBe("Approve");
		expect(approveSessionAll).not.toHaveBeenCalled();
		confirmBtn.click();
		await flush();
		await flush();
		view.update();
		expect(approveSessionAll).toHaveBeenCalledWith(SESSION);
		expect(view.el.querySelector(".surface-toast")?.textContent).toContain("Forudbestilling & konvertering");
		expect(store.state.drawer).toBeUndefined();
		expect(store.workspace(SURFACE)?.recentHistory.map((item) => item.id)).toEqual([SESSION]);
		view.dispose();
		store.dispose();
	});

	it("keeps the composer closed where Surfaces are not enabled yet", async () => {
		const store = storeWith(undefined);
		await store.load();
		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "thetaband");
		await flush();
		view.update();
		expect(view.el.querySelector<HTMLTextAreaElement>(".surface-input")?.disabled).toBe(true);
		expect(view.el.querySelector(".surface-banner")?.textContent).toContain("Fold 1 specialist agents and 1 boards");
		view.dispose();
		store.dispose();
	});

	it("mounts Preview through ./site-door/ and swaps double-buffered previews without flicker", async () => {
		const first = previewFrame({
			previewId: PREVIEW_IDS[0],
			doorActionUrl: "https://thetaband--p1111aaaa.qorpera.com/__qorpera/member",
			memberPass: VALID_PASS,
			activeRoute: "/pricing",
		});
		const second = previewFrame({
			previewId: PREVIEW_IDS[1],
			doorActionUrl: "https://thetaband--p2222bbbb.qorpera.com/__qorpera/member",
			memberPass: `${VALID_PASS.slice(0, 42)}Z`,
			activeRoute: "/pricing",
		});
		const baseWorkspace = workspace([session(["staged"])], {
			previewState: { surfaceId: SURFACE, mode: "single", primary: first, compareFrames: [] },
		});
		const client = fakeClient({ getSurfaceWorkspace: vi.fn(async () => baseWorkspace) });
		const store = storeWith(client);
		await store.load();
		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "website");
		document.body.append(view.el);
		await flush();
		view.update();

		const iframes = () => [...view.el.querySelectorAll<HTMLIFrameElement>("iframe.surface-frame")];
		expect(iframes()).toHaveLength(1);
		const firstFrame = iframes()[0]!;
		expect(firstFrame.getAttribute("src")).toBe(SITE_DOOR_URL);
		expect(firstFrame.getAttribute("sandbox")).toContain("allow-scripts");
		expect(firstFrame.classList.contains("is-staging")).toBe(true);
		const firstPosted = spyFrameMessages(firstFrame);
		sendFromFrame(firstFrame, { type: SITE_DOOR_READY });
		expect(firstPosted).toEqual([
			{
				message: {
					type: SITE_DOOR_PASS,
					action: first.doorActionUrl,
					pass: first.memberPass,
					title: "Preview of Website",
					path: "/pricing",
				},
				origin: location.origin,
			},
		]);
		sendFromFrame(firstFrame, { type: SITE_DOOR_SHOWN });
		expect(firstFrame.classList.contains("is-shown")).toBe(true);
		expect(firstFrame.classList.contains("is-staging")).toBe(false);

		store.store.set({
			workspaces: {
				[SURFACE]: {
					...baseWorkspace,
					previewState: {
						...baseWorkspace.previewState,
						primary: { ...first, status: "building", doorActionUrl: null, memberPass: null },
					},
				},
			},
		});
		view.update();
		expect(iframes()).toEqual([firstFrame]);
		expect(view.el.querySelector<HTMLElement>(".surface-preview-pill")?.hidden).toBe(false);

		store.store.set({
			workspaces: {
				[SURFACE]: {
					...baseWorkspace,
					previewState: { ...baseWorkspace.previewState, primary: second },
				},
			},
		});
		view.update();
		expect(iframes()).toHaveLength(2);
		expect(iframes()[0]).toBe(firstFrame);
		expect(firstFrame.classList.contains("is-shown")).toBe(true);
		const secondFrame = iframes()[1]!;
		expect(secondFrame.getAttribute("src")).toBe(SITE_DOOR_URL);
		expect(secondFrame.classList.contains("is-staging")).toBe(true);
		const secondPosted = spyFrameMessages(secondFrame);
		sendFromFrame(secondFrame, { type: SITE_DOOR_READY });
		expect(secondPosted[0]?.message).toMatchObject({
			type: SITE_DOOR_PASS,
			action: second.doorActionUrl,
			pass: second.memberPass,
			path: "/pricing",
		});
		expect(iframes()).toHaveLength(2);
		sendFromFrame(secondFrame, { type: SITE_DOOR_SHOWN });
		expect(iframes()).toEqual([secondFrame]);
		expect(secondFrame.classList.contains("is-shown")).toBe(true);
		expect(firstFrame.isConnected).toBe(false);
		view.dispose();
		store.dispose();
	});

	it("mounts Compare variants through independent ./site-door/ frames", async () => {
		const explorationId = "88888888-8888-4888-8888-888888888881";
		const secondSessionId = "33333333-3333-4333-8333-333333333334";
		const exploration: SurfaceExplorationSet = {
			id: explorationId,
			surfaceId: SURFACE,
			title: "Forsidens udtryk",
			status: "open",
			chosenSessionId: null,
			variantSessionIds: [SESSION, secondSessionId],
			createdAt: "2026-11-21T10:00:00.000Z",
			resolvedAt: null,
		};
		const variantA = session(["staged"], { id: SESSION, explorationId, explorationVariantLabel: "Aftenlys" });
		const variantB = session(["staged"], {
			id: secondSessionId,
			explorationId,
			explorationVariantLabel: "Varmt studie",
		});
		const frameA = previewFrame({
			previewId: PREVIEW_IDS[0],
			doorActionUrl: "https://thetaband--paaaa1111.qorpera.com/__qorpera/member",
		});
		const frameB = previewFrame({
			previewId: PREVIEW_IDS[1],
			doorActionUrl: "https://thetaband--pbbbb2222.qorpera.com/__qorpera/member",
		});
		const ws = workspace([variantA, variantB], {
			explorations: [exploration],
			previewState: {
				surfaceId: SURFACE,
				mode: "compare",
				primary: frameA,
				compareFrames: [
					{ sessionId: SESSION, label: "Aftenlys", frame: frameA },
					{ sessionId: secondSessionId, label: "Varmt studie", frame: frameB },
				],
			},
		});
		const store = storeWith(fakeClient({ getSurfaceWorkspace: vi.fn(async () => ws) }));
		await store.load();
		store.setMode("compare");
		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "website");
		document.body.append(view.el);
		await flush();
		view.update();

		const frames = [...view.el.querySelectorAll<HTMLIFrameElement>(".surface-compare-column iframe.surface-frame")];
		expect(frames).toHaveLength(2);
		expect(frames.map((item) => item.getAttribute("src"))).toEqual([SITE_DOOR_URL, SITE_DOOR_URL]);
		const postedA = spyFrameMessages(frames[0]!);
		const postedB = spyFrameMessages(frames[1]!);
		sendFromFrame(frames[0]!, { type: SITE_DOOR_READY });
		sendFromFrame(frames[1]!, { type: SITE_DOOR_READY });
		expect(postedA[0]?.message.action).toBe(frameA.doorActionUrl);
		expect(postedB[0]?.message.action).toBe(frameB.doorActionUrl);
		sendFromFrame(frames[0]!, { type: SITE_DOOR_SHOWN });
		sendFromFrame(frames[1]!, { type: SITE_DOOR_SHOWN });
		expect(frames.every((item) => item.classList.contains("is-shown"))).toBe(true);
		view.dispose();
		store.dispose();
	});

	it("says each option's first open change under its name in the Changes panel", async () => {
		const explorationId = "88888888-8888-4888-8888-888888888883";
		const secondSessionId = "33333333-3333-4333-8333-333333333336";
		const variantA = session(["staged"], {
			id: SESSION,
			explorationId,
			explorationVariantLabel: "Aftenlys",
			changes: [change(CHANGES[0], 1, "staged", { summary: "Warm evening light on the hero." })],
		});
		const variantB = session([], { id: secondSessionId, explorationId, explorationVariantLabel: "Varmt studie" });
		const ws = workspace([variantA, variantB], {
			explorations: [
				{
					id: explorationId,
					surfaceId: SURFACE,
					title: "Forsidens udtryk",
					status: "open",
					chosenSessionId: null,
					variantSessionIds: [SESSION, secondSessionId],
					createdAt: "2026-11-21T10:00:00.000Z",
					resolvedAt: null,
				},
			],
		});
		const store = storeWith(fakeClient({ getSurfaceWorkspace: vi.fn(async () => ws) }));
		await store.load();
		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "website");
		document.body.append(view.el);
		await flush();
		store.openPreviewPanel();
		view.update();

		const options = [...view.el.querySelectorAll(".surface-drawer .surface-overview-option")];
		expect(options.map((option) => option.querySelector(".surface-overview-option-label")?.textContent)).toEqual([
			"Aftenlys",
			"Varmt studie",
		]);
		expect(
			options.map((option) => option.querySelector(".surface-overview-option-line")?.textContent ?? null),
		).toEqual(["Warm evening light on the hero.", null]);
		view.dispose();
		store.dispose();
	});

	it("opens Point and Attach from the composer's +, holds the folded composer open meanwhile, and shuts on a second press", async () => {
		const store = storeWith(
			fakeClient({
				getSurfaceWorkspace: vi.fn(async () => workspace([])),
				surfaceSessionImages: vi.fn(async () => ({ sessionId: "s", messages: [] })),
			}),
			{ uploadImage: vi.fn(async () => ({ sha256: "a".repeat(64), bytes: 5, mediaType: "image/png" })) },
		);
		await store.load();
		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "website");
		document.body.append(view.el);
		await flush();
		view.update();
		const plus = view.el.querySelector<HTMLButtonElement>(".surface-plus")!;
		const composer = view.el.querySelector<HTMLElement>(".surface-composer")!;
		expect(plus.hidden).toBe(false);
		expect(view.el.querySelector(".surface-composer-shell .surface-attach")).toBeNull();

		plus.click();
		const menu = openMenu()!;
		expect(menu.el.classList.contains("is-up")).toBe(true);
		expect(plus.getAttribute("aria-expanded")).toBe("true");
		expect(composer.classList.contains("is-held")).toBe(true);
		const labels = [...menu.el.querySelectorAll(".context-menu-label")].map((label) => label.textContent);
		expect(labels).toEqual(["Point at an element", "Attach images"]);

		const picked = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => undefined);
		[...menu.el.querySelectorAll<HTMLElement>(".context-menu-item")].at(-1)!.click();
		expect(picked).toHaveBeenCalledTimes(1);
		picked.mockRestore();
		expect(openMenu()).toBeUndefined();
		expect(plus.getAttribute("aria-expanded")).toBe("false");
		expect(composer.classList.contains("is-held")).toBe(false);

		plus.click();
		expect(openMenu()).toBeDefined();
		const press = new MouseEvent("pointerdown", { bubbles: true });
		plus.dispatchEvent(press);
		expect(openMenu()).toBeUndefined();
		plus.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
		expect(openMenu()).toBeUndefined();
		plus.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
		expect(openMenu()).toBeDefined();
		openMenu()?.close();
		view.dispose();
		store.dispose();
	});

	it("supports Point-to-Change mode, validates picked targets, and starts a targeted session", async () => {
		const target = pointTarget();
		const ws = workspace([session(["staged"])], {
			previewState: { surfaceId: SURFACE, mode: "single", primary: previewFrame(), compareFrames: [] },
		});
		const startSurfaceSession = vi.fn(async () =>
			session(["staged"], {
				state: "running",
				originKind: "point_to_change",
				originLabel: "PreorderCta · /pricing",
			}),
		);
		const store = storeWith(fakeClient({ getSurfaceWorkspace: vi.fn(async () => ws), startSurfaceSession }));
		await store.load();
		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "website");
		document.body.append(view.el);
		await flush();
		view.update();

		const frame = view.el.querySelector<HTMLIFrameElement>("iframe.surface-frame")!;
		const posted = spyFrameMessages(frame);
		const plus = view.el.querySelector<HTMLButtonElement>(".surface-plus")!;
		expect(plus.hidden).toBe(false);
		expect(pointDisabled(view)).toBe(true);
		sendFromFrame(frame, { type: SITE_DOOR_READY });
		expect(pointDisabled(view)).toBe(true);
		sendFromFrame(frame, { type: SITE_DOOR_SHOWN });
		posted.length = 0;

		expect(plus.hidden).toBe(false);
		expect(pointDisabled(view)).toBe(false);
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "p" }));
		expect(plus.classList.contains("is-on")).toBe(true);
		expect(posted.at(-1)).toEqual({
			message: { type: SURFACE_INSPECTOR_MODE_MESSAGE, active: true },
			origin: location.origin,
		});

		window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
		expect(plus.classList.contains("is-on")).toBe(false);
		expect(posted.at(-1)).toEqual({
			message: { type: SURFACE_INSPECTOR_MODE_MESSAGE, active: false },
			origin: location.origin,
		});

		pressPoint(view);
		expect(plus.classList.contains("is-on")).toBe(true);

		sendFromFrame(frame, { type: SURFACE_INSPECTOR_PICK_MESSAGE, target: { bad: true } });
		expect(view.el.querySelector(".surface-target-pill")).toBeNull();
		expect(plus.classList.contains("is-on")).toBe(true);

		sendFromFrame(frame, { type: SURFACE_INSPECTOR_PICK_MESSAGE, target });
		expect(plus.classList.contains("is-on")).toBe(false);
		expect(posted.at(-1)?.message).toEqual({ type: SURFACE_INSPECTOR_MODE_MESSAGE, active: false });
		const pill = view.el.querySelector(".surface-target-pill")!;
		expect(pill.textContent).toContain("PreorderCta");
		expect(pill.textContent).toContain("/pricing");
		expect(pill.textContent).toContain("Forudbestil");
		const input = view.el.querySelector<HTMLTextAreaElement>(".surface-input")!;
		expect(document.activeElement).toBe(input);

		store.openDrawer(SURFACE, SESSION);
		view.update();
		input.value = "Gør knappen roligere";
		view.el
			.querySelector<HTMLFormElement>(".surface-composer")!
			.dispatchEvent(new Event("submit", { cancelable: true }));
		await flush();
		expect(startSurfaceSession).toHaveBeenCalledWith(SURFACE, "Gør knappen roligere", {
			target,
			originKind: "point_to_change",
			originLabel: "PreorderCta · /pricing",
		});
		expect(view.el.querySelector(".surface-target-pill")).toBeNull();
		view.dispose();
		store.dispose();
	});

	it("hides conflict banners and Reconcile buttons while rendering calm Updating preview status during silent reconciliation", async () => {
		const overlappingSession = session(["conflicted", "staged"], {
			changes: [
				change(CHANGES[0], 1, "conflicted", { conflictPaths: ["src/hero.tsx", "src/theme.css"] }),
				change(CHANGES[1], 2, "staged"),
			],
		});
		const ws = workspace([overlappingSession], {
			previewState: {
				surfaceId: SURFACE,
				mode: "single",
				primary: {
					...previewFrame({ status: "reconciling", doorActionUrl: null, memberPass: null }),
					conflictReport: null,
				},
				compareFrames: [],
			},
		});
		const store = storeWith(fakeClient({ getSurfaceWorkspace: vi.fn(async () => ws) }));
		await store.load();
		await store.openSurface("website");

		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "website");
		document.body.append(view.el);
		await flush();
		store.openDrawer(SURFACE, SESSION);
		view.update();
		expect(view.el.querySelector(".surface-banner.is-conflict")).toBeNull();
		expect(view.el.querySelector('[data-act="reconcile"]')).toBeNull();
		expect(view.el.querySelector(".surface-frame.is-waiting")?.textContent).toContain("Updating preview…");

		const drawer = view.el.querySelector(".surface-drawer")!;
		expect(drawer.querySelector(".surface-drawer-change.is-conflicted")).toBeNull();
		expect(drawer.querySelector('[data-act="reconcile"]')).toBeNull();
		expect(drawer.querySelector('.surface-session-acts [data-act="approve-all"]')).not.toBeNull();
		view.dispose();
		store.dispose();
	});

	it("routes linked changes to the Co-Founder conversation and prevents a partial approval", async () => {
		const client = fakeClient({
			getSurfaceWorkspace: vi.fn(async () => workspace([session(["staged"], { approvalBlock: "mission" })])),
		});
		const store = storeWith(client);
		await store.load();
		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "website");
		document.body.append(view.el);
		try {
			await flush();
			store.openSessionReview("website", SESSION);
			view.update();
			const drawer = view.el.querySelector(".surface-drawer")!;
			expect(drawer.querySelector(`a[data-href="#/c/${store.companyId}"]`)?.textContent).toBe(
				"Open Co-Founder chat",
			);
			expect(drawer.querySelector('[data-act="approve-all"], [data-href$="/missions"]')).toBeNull();
			const blocked = store.approveAll(SESSION);
			expect(store.state.error).toContain("Co-Founder chat");
			expect(await blocked).toBe(false);
			expect(client.approveSessionAll).not.toHaveBeenCalled();
		} finally {
			view.dispose();
			store.dispose();
		}
	});

	it("takes the second press for what stood there at the first, and not for what came in between", async () => {
		let version = "v1";
		const shown = () => {
			const one = session(["staged"], { state: "ready" });
			return { ...one, changes: one.changes.map((change) => ({ ...change, version })) };
		};
		const approveSessionAll = vi.fn(async () => ({ ...shown(), state: "completed" as const }));
		const client = fakeClient({ getSurfaceWorkspace: vi.fn(async () => workspace([shown()])), approveSessionAll });
		const store = storeWith(client);
		await store.load();
		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "website");
		document.body.append(view.el);
		await flush();
		store.openDrawer(SURFACE, SESSION);
		view.update();
		const press = async () => {
			view.el.querySelector<HTMLButtonElement>(".surface-drawer .surface-session-approve")!.click();
			await flush();
			view.update();
		};
		await press();
		version = "v2";
		await store.refreshWorkspace(SURFACE);
		view.update();
		await press();
		expect(approveSessionAll).not.toHaveBeenCalled();
		expect(store.state.error).toBe("It has changed since you saw it. Look at it again.");
		await press();
		await press();
		expect(approveSessionAll).toHaveBeenCalledExactlyOnceWith(SESSION, undefined, undefined, {
			[shown().changes[0]!.id]: "v2",
		});
		view.dispose();
		store.dispose();
	});

	it("holds a session's Approve and Discard until it stops working, arms one at a time, and approves it all on the second press", async () => {
		const approved = deferred<SurfaceSession>();
		const approveSessionAll = vi.fn(() => approved.promise);
		let state: SurfaceSession["state"] = "running";
		const client = fakeClient({
			getSurfaceWorkspace: vi.fn(async () => workspace([session(["staged", "staged"], { state })])),
			approveSessionAll,
		});
		const store = storeWith(client);
		await store.load();
		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "website");
		document.body.append(view.el);
		await flush();
		store.openDrawer(SURFACE, SESSION);
		view.update();
		const drawer = view.el.querySelector(".surface-drawer")!;
		expect(drawer.querySelector(".surface-drawer-working")).not.toBeNull();
		expect(drawer.querySelector(".surface-session-acts")).toBeNull();
		expect(drawer.querySelector('[data-act="approve-all"], [data-act="discard-session-armed"]')).toBeNull();
		expect(
			drawer.querySelector(
				'.surface-changes, .surface-switch, [data-act="toggle"], [data-act="fold-changes"], [data-act="open-change"]',
			),
		).toBeNull();

		state = "ready";
		await store.refreshWorkspace(SURFACE);
		view.update();
		const approveOf = () => drawer.querySelector<HTMLButtonElement>(".surface-session-approve")!;
		const discardOf = () => drawer.querySelector<HTMLButtonElement>(".surface-session-discard")!;
		expect(drawer.querySelectorAll(".surface-session-acts")).toHaveLength(1);
		expect(drawer.querySelectorAll('[data-act="approve-all"]')).toHaveLength(1);
		expect(approveOf().textContent).toBe("Approve");
		expect(discardOf().textContent).toBe("Discard");
		expect(drawer.querySelector(".surface-drawer-change, .surface-changes")).toBeNull();

		discardOf().click();
		expect(discardOf().classList.contains("is-confirming")).toBe(true);
		approveOf().click();
		expect(approveOf().classList.contains("is-confirming")).toBe(true);
		expect(approveOf().textContent).toBe("Confirm");
		expect(discardOf().classList.contains("is-confirming")).toBe(false);
		expect(discardOf().textContent).toBe("Discard");
		expect(approveSessionAll).not.toHaveBeenCalled();
		approveOf().click();
		await flush();
		expect(approveSessionAll).toHaveBeenCalledWith(SESSION);
		view.update();
		expect(approveOf().disabled).toBe(true);
		expect(discardOf().disabled).toBe(true);
		approved.resolve(session(["merged", "merged"], { state: "completed" }));
		await flush();
		expect(approveSessionAll).toHaveBeenCalledTimes(1);
		view.dispose();
		store.dispose();
	});

	it("renders durable session.messages and reconciles optimistic replies in the drawer", async () => {
		const durable = [
			sessionMessage(MESSAGE_IDS[0], "member", "Gør heroen roligere"),
			sessionMessage(MESSAGE_IDS[1], "session", "Jeg strammer typografien og fjerner støj i hero-sektionen."),
			sessionMessage(MESSAGE_IDS[2], "system", "Staged change: Skarpere hero-tekst — Kortere og roligere.", {
				changeId: CHANGES[0],
			}),
			sessionMessage(
				"77777777-7777-4777-8777-777777777778",
				"system",
				"Staged option: Editorial hero — Clean look.",
				{
					changeId: CHANGES[1],
				},
			),
			sessionMessage("77777777-7777-4777-8777-777777777779", "system", "Merge conflicted. Reconcile to resolve.", {
				changeId: CHANGES[0],
			}),
			sessionMessage("77777777-7777-4777-8777-77777777777a", "system", "Merged “Ny pris” into Base", {
				changeId: CHANGES[1],
			}),
			sessionMessage("77777777-7777-4777-8777-77777777777b", "system", "Discarded change: Superpower-udkast", {
				changeId: CHANGES[0],
			}),
			sessionMessage("77777777-7777-4777-8777-77777777777c", "system", "Discarded options: A, B"),
			sessionMessage("77777777-7777-4777-8777-77777777777d", "system", "Restored change: Ny pris", {
				changeId: CHANGES[1],
			}),
		];
		const replyDeferred = deferred<ReturnType<typeof session>>();
		const client = fakeClient({
			getSurfaceWorkspace: vi.fn(async () => workspace([session(["staged"], { messages: durable })])),
			replySurfaceSession: vi.fn(() => replyDeferred.promise),
		});
		const store = storeWith(client);
		await store.load();
		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "website");
		document.body.append(view.el);
		await flush();
		store.openDrawer(SURFACE, SESSION);
		view.update();

		const drawer = view.el.querySelector(".surface-drawer")!;
		const messages = () => [...drawer.querySelectorAll(".surface-message")];
		expect(messages().map((el) => [el.className, el.textContent])).toEqual([
			["surface-message is-member", "Gør heroen roligere"],
			["surface-message is-session", "Jeg strammer typografien og fjerner støj i hero-sektionen."],
			["surface-message is-system", expect.stringContaining("Merge conflicted. Reconcile to resolve.")],
			["surface-message is-system", expect.stringContaining("Merged “Ny pris” into Base")],
			["surface-message is-system", expect.stringContaining("Discarded “Superpower-udkast”")],
			["surface-message is-system", expect.stringContaining("Discarded options: A, B")],
			["surface-message is-system", expect.stringContaining("Restored “Ny pris”")],
		]);
		const systemRows = [...drawer.querySelectorAll(".surface-message.is-system")];
		expect(systemRows[0]?.getAttribute("data-change-id")).toBe(CHANGES[0]);
		expect(systemRows[0]?.querySelector(".surface-system-dot")).not.toBeNull();
		expect(systemRows[1]?.querySelector(".surface-system-mark")).not.toBeNull();
		expect(systemRows[2]?.querySelector(".surface-system-dot")).not.toBeNull();
		expect(systemRows[2]?.querySelector(".surface-system-mark")).toBeNull();
		expect(systemRows[3]?.querySelector(".surface-system-dot")).not.toBeNull();
		expect(systemRows[4]?.querySelector(".surface-system-mark")).not.toBeNull();

		const input = drawer.querySelector<HTMLInputElement>(".surface-drawer-input")!;
		input.value = "Gør prisen lidt tydeligere";
		drawer
			.querySelector<HTMLFormElement>(".surface-drawer-foot")!
			.dispatchEvent(new Event("submit", { cancelable: true }));
		view.update();
		expect(drawer.querySelectorAll(".surface-message.is-member.is-pending")).toHaveLength(1);
		expect(drawer.querySelector(".surface-message.is-pending")?.textContent).toBe("Gør prisen lidt tydeligere");

		replyDeferred.resolve(
			session(["staged"], {
				messages: [...durable, sessionMessage(MESSAGE_IDS[3], "member", "Gør prisen lidt tydeligere")],
			}),
		);
		await flush();
		await flush();
		view.update();
		expect(drawer.querySelectorAll(".surface-message.is-pending")).toHaveLength(0);
		expect(drawer.querySelectorAll(".surface-message.is-member").length).toBe(2);
		view.dispose();
		store.dispose();
	});

	it("draws an agent's message in the drawer as Markdown", async () => {
		const text = "**Brooks** afventer jeres aktivering.\n\n- Logo\n- Farver\n\nSe `src/hero.tsx`.";
		const client = fakeClient({
			getSurfaceWorkspace: vi.fn(async () =>
				workspace([session(["staged"], { messages: [sessionMessage(MESSAGE_IDS[1], "session", text)] })]),
			),
		});
		const store = storeWith(client);
		await store.load();
		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "website");
		document.body.append(view.el);
		await flush();
		store.openDrawer(SURFACE, SESSION);
		view.update();

		const message = view.el.querySelector(".surface-drawer .surface-message.is-session")!;
		expect(message.querySelector("strong")?.textContent).toBe("Brooks");
		expect([...message.querySelectorAll("li")].map((item) => item.textContent)).toEqual(["Logo", "Farver"]);
		expect(message.querySelector("code")?.textContent).toBe("src/hero.tsx");
		expect(message.textContent).not.toContain("**");
		view.dispose();
		store.dispose();
	});

	it("shows no Send to bar on Brand Studio or on an ops surface like Inbox", async () => {
		const brand = summary({
			id: "22222222-2222-4222-8222-222222222229",
			slug: "brand",
			title: "Brand",
			archetype: "studio",
			folderRoot: "brand",
			siteSlug: null,
			liveUrl: null,
		});
		const inbox = summary({
			id: "22222222-2222-4222-8222-222222222230",
			slug: "inbox",
			title: "Inbox",
			group: "operations",
			archetype: "ops",
			icon: "mail",
			siteSlug: null,
			liveUrl: null,
		});
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [summary(), brand, inbox]),
				getSurfaceWorkspace: vi.fn(async (id: string) =>
					workspace([], { surface: id === brand.id ? brand : id === inbox.id ? inbox : summary() }),
				),
			}),
		);
		await store.load();

		const brandView = new SurfaceView(
			{
				store,
				mount: () => undefined,
				openMigration: () => undefined,
				loadStudioFiles: async () => ({ "brand/voice.md": "Warm Nordic minimalism.\n" }),
			},
			"brand",
		);
		document.body.append(brandView.el);
		await flush();
		brandView.update();
		expect(brandView.el.querySelector(".surface-studio")).not.toBeNull();
		expect(brandView.el.querySelector(".surface-handoff-btn")).toBeNull();
		brandView.dispose();

		const inboxView = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "inbox");
		document.body.append(inboxView.el);
		await flush();
		inboxView.update();
		expect(inboxView.el.querySelector(".surface-handoff-btn")).toBeNull();
		expect(inboxView.el.querySelector<HTMLElement>(".surface-plus")?.hidden).toBe(true);
		expect(inboxView.el.querySelector<HTMLElement>(".surface-bar")?.hidden).toBe(true);
		inboxView.dispose();
		store.dispose();
	});

	it("hides the composer on unavailable surfaces and seeds no section titles", async () => {
		const store = storeWith(undefined, {
			synthesize: () => ({ companyId: COMPANY, sites: [], pages: [] }),
		});
		await store.load();
		const rail = new SurfaceRail(store, COMPANY, new AbortController().signal);
		document.body.append(rail.el);
		rail.update("missing");
		expect(rail.el.querySelector(".rail-surface-create")).toBeNull();
		expect(rail.el.querySelectorAll(".rail-surface-title")).toHaveLength(0);

		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "missing");
		document.body.append(view.el);
		await flush();
		view.update();
		expect(view.el.querySelector<HTMLElement>(".surface-composer")?.hidden).toBe(true);
		expect(view.el.querySelector<HTMLElement>(".surface-top-slot")?.hidden).toBe(true);
		expect(view.el.querySelector(".surface-empty")?.textContent).toContain("This surface isn't available.");
		view.dispose();
		store.dispose();
	});

	it("shows favicon pixels only for the active preview and drops late updates during a switch", () => {
		const controller = new AbortController();
		const onFavicon = vi.fn();
		const stage = new SurfaceDoorStage(controller.signal, { onFavicon });
		document.body.append(stage.el);
		stage.sync(previewFrame({ previewId: PREVIEW_IDS[0], memberPass: VALID_PASS }), "Preview");
		const first = stage.el.querySelector<HTMLIFrameElement>("iframe.is-staging")!;
		spyFrameMessages(first);
		const icon = { type: "qorpera-preview-favicon", pixels: new Uint8ClampedArray(6400) };
		sendFromFrame(first, icon);
		sendFromFrame(first, { type: SITE_DOOR_READY });
		sendFromFrame(first, { type: SITE_DOOR_SHOWN });
		sendFromFrame(first, icon, "https://other.example.test");
		sendFromFrame(first, { ...icon, pixels: new Uint8ClampedArray(6410) });
		expect(onFavicon).not.toHaveBeenCalled();
		sendFromFrame(first, icon);
		expect(onFavicon).toHaveBeenCalledWith(PREVIEW_IDS[0], icon.pixels);
		stage.sync(previewFrame({ previewId: PREVIEW_IDS[1], memberPass: `${VALID_PASS.slice(0, -1)}2` }), "Next");
		sendFromFrame(first, icon);
		expect(onFavicon).toHaveBeenCalledTimes(1);
		controller.abort();
	});

	it("times out hung preview handshakes with one auto-remint retry and never submits consumed passes", async () => {
		vi.useFakeTimers();
		const consumed = new Set<string>();
		const remints: { previewId: string; stalePass?: string }[] = [];
		const controller = new AbortController();
		const stage = new SurfaceDoorStage(controller.signal, {
			handshakeTimeoutMs: 500,
			isPassUsable: (_previewId, pass) => !consumed.has(pass),
			onPassSent: (_previewId, pass) => consumed.add(pass),
			onNeedFreshPass: (previewId, stalePass) => {
				remints.push({ previewId, stalePass });
				return undefined;
			},
		});
		document.body.append(stage.el);

		const pass1 = VALID_PASS;
		const pass2 = `${VALID_PASS.slice(0, -1)}2`;
		stage.sync(previewFrame({ previewId: PREVIEW_IDS[0], memberPass: pass1 }), "Preview");
		const firstFrame = stage.el.querySelector<HTMLIFrameElement>("iframe.is-staging")!;
		spyFrameMessages(firstFrame);
		sendFromFrame(firstFrame, { type: SITE_DOOR_READY });
		expect(consumed.has(pass1)).toBe(true);

		vi.advanceTimersByTime(500);
		expect(stage.el.querySelector("iframe.is-staging")).toBeNull();
		expect(remints).toEqual([{ previewId: PREVIEW_IDS[0], stalePass: pass1 }]);

		stage.sync(previewFrame({ previewId: PREVIEW_IDS[0], memberPass: pass1 }), "Preview");
		expect(stage.el.querySelector("iframe.is-staging")).toBeNull();

		stage.sync(previewFrame({ previewId: PREVIEW_IDS[0], memberPass: pass2 }), "Preview");
		expect(stage.el.querySelector("iframe.is-staging")).not.toBeNull();
		vi.advanceTimersByTime(500);
		expect(remints).toHaveLength(1);
		expect(stage.el.querySelector(".surface-frame.is-waiting .surface-state.is-failed")).not.toBeNull();

		const pass3 = `${VALID_PASS.slice(0, -1)}3`;
		stage.sync(previewFrame({ previewId: PREVIEW_IDS[1], memberPass: pass3 }), "Preview 2");
		const liveFrame = stage.el.querySelector<HTMLIFrameElement>("iframe.is-staging")!;
		spyFrameMessages(liveFrame);
		sendFromFrame(liveFrame, { type: SITE_DOOR_READY });
		sendFromFrame(liveFrame, { type: SITE_DOOR_SHOWN });
		expect(stage.hasShown).toBe(true);
		stage.sync(previewFrame({ previewId: PREVIEW_IDS[1], memberPass: null }), "Preview 2");
		expect(stage.el.querySelector("iframe.is-shown")).toBe(liveFrame);
		expect(stage.el.querySelector("iframe.is-staging")).toBeNull();

		const failStage = new SurfaceDoorStage(controller.signal, {
			handshakeTimeoutMs: 500,
			onNeedFreshPass: async () => false,
		});
		document.body.append(failStage.el);
		failStage.sync(previewFrame({ previewId: PREVIEW_IDS[0], memberPass: pass1 }), "Preview fail");
		vi.advanceTimersByTime(500);
		await Promise.resolve();
		await Promise.resolve();
		expect(failStage.el.querySelector(".surface-frame.is-waiting .surface-state.is-failed")).not.toBeNull();
		expect(failStage.el.querySelector(".surface-frame.is-waiting p")?.textContent).toBe(
			"The preview could not be opened.",
		);

		controller.abort();
		vi.useRealTimers();
	});

	it("keeps an in-flight preview staging iframe alive when workspace refreshes strip its consumed pass and does not flicker Point", async () => {
		let mintCount = 0;
		const mintPreviewPass = vi.fn(async (previewId: string) => {
			mintCount += 1;
			return {
				previewId,
				doorActionUrl: `https://thetaband--p${previewId.slice(-8)}.qorpera.com/__qorpera/member`,
				memberPass: `${VALID_PASS.slice(0, -1)}${mintCount}`,
			};
		});
		const ws = () =>
			workspace([session(["staged"], { state: "running" })], {
				previewState: {
					surfaceId: SURFACE,
					mode: "single",
					primary: previewFrame({
						previewId: PREVIEW_IDS[0],
						doorActionUrl: `https://thetaband--p${PREVIEW_IDS[0].slice(-8)}.qorpera.com/__qorpera/member`,
						memberPass: null,
					}),
					compareFrames: [],
				},
			});
		const store = storeWith(fakeClient({ getSurfaceWorkspace: vi.fn(async () => ws()), mintPreviewPass }));
		await store.load();
		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "website");
		document.body.append(view.el);
		await flush();
		view.update();

		expect(mintPreviewPass).toHaveBeenCalledTimes(1);
		const stagingFrame = view.el.querySelector<HTMLIFrameElement>("iframe.is-staging")!;
		expect(stagingFrame).not.toBeNull();
		expect(pointDisabled(view)).toBe(true);

		const posted = spyFrameMessages(stagingFrame);
		sendFromFrame(stagingFrame, { type: SITE_DOOR_READY });
		expect(posted).toHaveLength(1);
		expect(posted[0]?.message).toMatchObject({ type: SITE_DOOR_PASS, pass: `${VALID_PASS.slice(0, -1)}1` });
		expect(pointDisabled(view)).toBe(true);

		await store.refreshWorkspace(SURFACE);
		await flush();
		view.update();

		expect(store.workspace(SURFACE)?.previewState.primary.memberPass).toBeNull();
		expect(mintPreviewPass).toHaveBeenCalledTimes(1);
		expect(view.el.querySelector("iframe.is-staging")).toBe(stagingFrame);
		expect(view.el.querySelector(".surface-frame.is-waiting p")?.textContent).toBe("Opening preview…");
		expect(pointDisabled(view)).toBe(true);

		await store.refreshWorkspace(SURFACE);
		await flush();
		view.update();
		expect(mintPreviewPass).toHaveBeenCalledTimes(1);
		expect(view.el.querySelector("iframe.is-staging")).toBe(stagingFrame);

		sendFromFrame(stagingFrame, { type: SITE_DOOR_SHOWN });
		expect(view.el.querySelector("iframe.is-shown")).toBe(stagingFrame);
		expect(view.el.querySelector<HTMLElement>(".surface-frame.is-waiting")?.hidden).toBe(true);
		expect(pointDisabled(view)).toBe(false);

		await store.refreshWorkspace(SURFACE);
		await flush();
		view.update();
		expect(mintPreviewPass).toHaveBeenCalledTimes(1);
		expect(view.el.querySelector("iframe.is-shown")).toBe(stagingFrame);
		expect(pointDisabled(view)).toBe(false);

		view.dispose();
		store.dispose();
	});

	it("preserves staging for kept previews on null-pass refresh, replaces staging on target change, and stops auto-reminting after handshake timeout failure", () => {
		vi.useFakeTimers();
		const remints: { previewId: string; stalePass?: string }[] = [];
		const onRetry = vi.fn();
		const controller = new AbortController();
		const stage = new SurfaceDoorStage(controller.signal, {
			handshakeTimeoutMs: 500,
			onRetry,
			onNeedFreshPass: (previewId, stalePass) => {
				remints.push({ previewId, stalePass });
				return undefined;
			},
		});
		document.body.append(stage.el);

		const pass1 = VALID_PASS;
		const pass2 = `${VALID_PASS.slice(0, -1)}2`;
		const failedKept = (memberPass: string | null) =>
			previewFrame({
				previewId: PREVIEW_IDS[0],
				status: "failed",
				doorActionUrl: null,
				memberPass: null,
				errorDetail: "PREVIEW_BUILD_FAILED\nlog",
				kept: {
					previewId: PREVIEW_IDS[1],
					doorActionUrl: "https://thetaband--p12ab34cd.qorpera.com/__qorpera/member",
					memberPass,
				},
				fixing: true,
			});

		stage.sync(failedKept(pass1), "Website");
		const keptFrame = stage.el.querySelector<HTMLIFrameElement>("iframe.is-staging")!;
		expect(keptFrame).not.toBeNull();
		stage.sync(failedKept(null), "Website");
		expect(stage.el.querySelector("iframe.is-staging")).toBe(keptFrame);
		expect(remints).toEqual([]);

		stage.sync(previewFrame({ previewId: PREVIEW_IDS[0], activeRoute: "/pricing", memberPass: null }), "Pricing");
		expect(stage.el.querySelector("iframe.is-staging")).toBeNull();
		expect(remints).toEqual([{ previewId: PREVIEW_IDS[0], stalePass: undefined }]);

		stage.sync(previewFrame({ previewId: PREVIEW_IDS[0], activeRoute: "/pricing", memberPass: pass1 }), "Pricing");
		const attempt1 = stage.el.querySelector<HTMLIFrameElement>("iframe.is-staging")!;
		expect(attempt1).not.toBeNull();
		vi.advanceTimersByTime(500);
		expect(remints).toEqual([
			{ previewId: PREVIEW_IDS[0], stalePass: undefined },
			{ previewId: PREVIEW_IDS[0], stalePass: pass1 },
		]);
		expect(stage.el.querySelector(".surface-frame.is-waiting p")?.textContent).toBe("Reconnecting preview…");

		stage.sync(previewFrame({ previewId: PREVIEW_IDS[0], activeRoute: "/pricing", memberPass: null }), "Pricing");
		expect(remints).toHaveLength(2);
		expect(stage.el.querySelector(".surface-frame.is-waiting p")?.textContent).toBe("Reconnecting preview…");

		stage.sync(previewFrame({ previewId: PREVIEW_IDS[0], activeRoute: "/pricing", memberPass: pass2 }), "Pricing");
		vi.advanceTimersByTime(500);
		expect(stage.el.querySelector(".surface-frame.is-waiting .surface-state.is-failed")).not.toBeNull();

		stage.sync(previewFrame({ previewId: PREVIEW_IDS[0], activeRoute: "/pricing", memberPass: null }), "Pricing");
		expect(remints).toHaveLength(2);
		expect(stage.el.querySelector(".surface-frame.is-waiting .surface-state.is-failed")).not.toBeNull();

		stage.el.querySelector<HTMLButtonElement>('[data-act="retry-preview"]')!.click();
		expect(onRetry).toHaveBeenCalledTimes(1);
		stage.sync(previewFrame({ previewId: PREVIEW_IDS[0], activeRoute: "/pricing", memberPass: null }), "Pricing");
		expect(remints).toHaveLength(3);

		controller.abort();
		vi.useRealTimers();
	});

	it("restages an unsent slot on a fresh usable pass, keeps a sent slot, deduplicates route changes while minting, and holds failed state across null and stale passes", async () => {
		const consumed = new Set<string>();
		const remints: { previewId: string; stalePass?: string }[] = [];
		const responses: (() => Promise<boolean> | undefined)[] = [];
		const controller = new AbortController();
		const stage = new SurfaceDoorStage(controller.signal, {
			isPassUsable: (_previewId, pass) => !consumed.has(pass),
			onPassSent: (_previewId, pass) => consumed.add(pass),
			onNeedFreshPass: (previewId, stalePass) => {
				remints.push({ previewId, stalePass });
				return responses.shift()?.();
			},
		});
		document.body.append(stage.el);

		const pass1 = VALID_PASS;
		const pass2 = `${VALID_PASS.slice(0, -1)}2`;
		const pass3 = `${VALID_PASS.slice(0, -1)}3`;
		stage.sync(previewFrame({ previewId: PREVIEW_IDS[0], memberPass: pass1 }), "Preview");
		const unsentFrame = stage.el.querySelector<HTMLIFrameElement>("iframe.is-staging")!;
		expect(unsentFrame).not.toBeNull();

		stage.sync(previewFrame({ previewId: PREVIEW_IDS[0], memberPass: pass2 }), "Preview");
		const replacedFrame = stage.el.querySelector<HTMLIFrameElement>("iframe.is-staging")!;
		expect(replacedFrame).not.toBeNull();
		expect(replacedFrame).not.toBe(unsentFrame);

		spyFrameMessages(replacedFrame);
		sendFromFrame(replacedFrame, { type: SITE_DOOR_READY });
		expect(consumed.has(pass2)).toBe(true);
		stage.sync(previewFrame({ previewId: PREVIEW_IDS[0], memberPass: pass3 }), "Preview");
		expect(stage.el.querySelector("iframe.is-staging")).toBe(replacedFrame);

		stage.clear();
		responses.push(() => Promise.resolve(false));
		stage.sync(previewFrame({ previewId: PREVIEW_IDS[1], activeRoute: "/", memberPass: null }), "Home");
		stage.sync(previewFrame({ previewId: PREVIEW_IDS[1], activeRoute: "/pricing", memberPass: null }), "Pricing");
		expect(remints).toEqual([{ previewId: PREVIEW_IDS[1], stalePass: undefined }]);
		await Promise.resolve();
		await Promise.resolve();
		expect(stage.el.querySelector(".surface-frame.is-waiting .surface-state.is-failed")).not.toBeNull();

		stage.sync(previewFrame({ previewId: PREVIEW_IDS[1], activeRoute: "/", memberPass: null }), "Home");
		expect(remints).toHaveLength(1);
		expect(stage.el.querySelector(".surface-frame.is-waiting .surface-state.is-failed")).not.toBeNull();

		consumed.add(pass1);
		stage.sync(previewFrame({ previewId: PREVIEW_IDS[1], activeRoute: "/", memberPass: pass1 }), "Home");
		expect(remints).toHaveLength(1);
		expect(stage.el.querySelector(".surface-frame.is-waiting .surface-state.is-failed")).not.toBeNull();

		stage.clear();
		responses.push(() => Promise.reject(new Error("mint failed")));
		stage.sync(previewFrame({ previewId: PREVIEW_IDS[0], activeRoute: "/", memberPass: null }), "Home");
		await Promise.resolve();
		await Promise.resolve();
		expect(stage.el.querySelector(".surface-frame.is-waiting .surface-state.is-failed")).not.toBeNull();
		stage.sync(previewFrame({ previewId: PREVIEW_IDS[0], activeRoute: "/", memberPass: null }), "Home");
		expect(remints).toHaveLength(2);

		controller.abort();
	});

	it("recovers cleanly on activate after a preview handshake times out while SurfaceView is parked", async () => {
		vi.useFakeTimers();
		try {
			let mintCount = 0;
			const mintPreviewPass = vi.fn(async (previewId: string) => {
				mintCount += 1;
				return {
					previewId,
					doorActionUrl: `https://thetaband--p${previewId.slice(-8)}.qorpera.com/__qorpera/member`,
					memberPass: `${VALID_PASS.slice(0, -1)}${mintCount}`,
				};
			});
			const ws = () =>
				workspace([session(["staged"])], {
					previewState: {
						surfaceId: SURFACE,
						mode: "single",
						primary: previewFrame({
							previewId: PREVIEW_IDS[0],
							doorActionUrl: `https://thetaband--p${PREVIEW_IDS[0].slice(-8)}.qorpera.com/__qorpera/member`,
							memberPass: null,
						}),
						compareFrames: [],
					},
				});
			const store = storeWith(fakeClient({ getSurfaceWorkspace: vi.fn(async () => ws()), mintPreviewPass }));
			await store.load();
			const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "website");
			const unsub = store.store.subscribe(() => view.update());
			document.body.append(view.el);
			await vi.advanceTimersByTimeAsync(50);
			view.update();

			expect(mintPreviewPass).toHaveBeenCalledTimes(1);
			const firstFrame = view.el.querySelector<HTMLIFrameElement>("iframe.is-staging")!;
			expect(firstFrame).not.toBeNull();
			spyFrameMessages(firstFrame);
			sendFromFrame(firstFrame, { type: SITE_DOOR_READY });

			view.park();
			await vi.advanceTimersByTimeAsync(15_000);
			expect(mintPreviewPass).toHaveBeenCalledTimes(1);
			expect(view.el.querySelector("iframe.surface-frame")).toBeNull();
			expect(view.el.querySelector(".surface-frame.is-waiting .surface-state.is-failed")).toBeNull();

			view.activate();
			await vi.advanceTimersByTimeAsync(50);
			expect(mintPreviewPass).toHaveBeenCalledTimes(2);
			const recoveredFrame = view.el.querySelector<HTMLIFrameElement>("iframe.is-staging")!;
			expect(recoveredFrame).not.toBeNull();
			const posted = spyFrameMessages(recoveredFrame);
			sendFromFrame(recoveredFrame, { type: SITE_DOOR_READY });
			expect(posted[0]?.message).toMatchObject({ type: SITE_DOOR_PASS, pass: `${VALID_PASS.slice(0, -1)}2` });
			sendFromFrame(recoveredFrame, { type: SITE_DOOR_SHOWN });
			expect(view.el.querySelector("iframe.is-shown")).toBe(recoveredFrame);
			expect(view.el.querySelector<HTMLElement>(".surface-frame.is-waiting")?.hidden).toBe(true);
			expect(pointDisabled(view)).toBe(false);

			unsub();
			view.dispose();
			store.dispose();
		} finally {
			vi.useRealTimers();
		}
	});

	it("preserves a cross-surface drawer when an outgoing SurfaceView disposes and tracks concurrent publish rollbacks", async () => {
		const brand = summary({
			id: "22222222-2222-4222-8222-222222222229",
			slug: "brand",
			title: "Brand",
			archetype: "studio",
			siteSlug: null,
			liveUrl: null,
		});
		const rb1 = deferred<ReturnType<typeof session>>();
		const rb2 = deferred<ReturnType<typeof session>>();
		let rbCount = 0;
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [summary({ unpublishedChangeCount: 2 }), brand]),
				getSurfaceWorkspace: vi.fn(async (id: string) =>
					id === brand.id
						? workspace(
								[session(["staged"], { id: "33333333-3333-4333-8333-333333333399", surfaceId: brand.id })],
								{
									surface: brand,
								},
							)
						: workspace([session(["merged", "merged"])], { surface: summary({ unpublishedChangeCount: 2 }) }),
				),
				undoSurfaceChange: vi.fn(() => {
					rbCount += 1;
					return rbCount === 1 ? rb1.promise : rb2.promise;
				}),
			}),
		);
		await store.load();
		const websiteView = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "website");
		document.body.append(websiteView.el);
		await flush();
		websiteView.update();

		await store.openSurface("brand");
		store.openDrawer(brand.id, "33333333-3333-4333-8333-333333333399");
		websiteView.dispose();
		expect(store.state.drawer).toEqual({
			surfaceId: brand.id,
			sessionId: "33333333-3333-4333-8333-333333333399",
		});

		HTMLDialogElement.prototype.showModal = function () {
			this.open = true;
		};
		HTMLDialogElement.prototype.close = function () {
			this.open = false;
			this.dispatchEvent(new Event("close"));
		};
		const websiteSurface = store.state.surfaces.find((item) => item.id === SURFACE)!;
		const sheet = openPublishSheet(store, websiteSurface);
		const buttons = [...sheet.el.querySelectorAll<HTMLButtonElement>('[data-act="rollback"]')];
		expect(buttons).toHaveLength(2);
		buttons[0]!.click();
		sheet.el.querySelector<HTMLButtonElement>(`[data-act="rollback"][data-change="${CHANGES[1]}"]`)!.click();
		expect(
			sheet.el.querySelector<HTMLButtonElement>(`[data-act="rollback"][data-change="${CHANGES[0]}"]`)?.disabled,
		).toBe(true);
		expect(
			sheet.el.querySelector<HTMLButtonElement>(`[data-act="rollback"][data-change="${CHANGES[1]}"]`)?.disabled,
		).toBe(true);

		rb1.resolve(session(["staged", "merged"]));
		await flush();
		expect(
			sheet.el.querySelector<HTMLButtonElement>(`[data-act="rollback"][data-change="${CHANGES[1]}"]`)?.disabled,
		).toBe(true);
		sheet.close();
		rb2.resolve(session(["staged", "staged"]));
		await flush();
		store.dispose();
	});

	it("words a failed build for the member by its code and never shows the build log", () => {
		const failed = (errorDetail: string | null) => previewStatusText(previewFrame({ status: "failed", errorDetail }));
		expect(failed('PREVIEW_BUILD_FAILED\nThe build "npm run build" exited with code 1.\nsrc/main.tsx: error')).toBe(
			"The preview could not be built.",
		);
		expect(failed("PREVIEW_BUILD_NO_HOURS\nThe company has no computer hours left.")).toBe(
			"The company is out of computer hours, so the preview could not be built.",
		);
		expect(failed("PREVIEW_BUILD_NO_MACHINE\nNo coding machine could be had.")).toBe(
			"No machine was free to build the preview. Try again in a moment.",
		);
		expect(failed('PREVIEW_BUILD_TOO_LARGE\nThe build\'s output in "out" has more than 500 web files.')).toBe(
			"The built preview does not fit within the limits of a site.",
		);
		expect(failed("CODE_HOST_SITE_READ_FAILED: x")).toBe("The preview could not be built.");
		expect(failed(null)).toBe("The preview could not be built.");
		expect(publishFailureText("PREVIEW_BUILD_FAILED\nlog")).toBe(
			"The site could not be built, so nothing was published.",
		);
		expect(publishFailureText("PREVIEW_BUILD_TOO_LARGE\nlog")).toBe(
			"The built site does not fit within the limits of a site, so nothing was published.",
		);
		expect(publishFailureText("Missing index.html")).toBeNull();
		expect(publishFailureText("ReferenceError: setTimeout is not defined")).toBeNull();
		expect(publishFailureText("APP_HOST_DEPLOY_FAILED_422")).toBe(
			"The app server could not start cleanly, so nothing was published.",
		);
		expect(publishFailureText("The operation was aborted due to timeout")).toBe(
			"Publishing timed out before finishing, so nothing was published. Try again.",
		);
	});

	it("keeps the last preview that built on screen with a quiet mark while a failed build is being fixed", () => {
		const controller = new AbortController();
		const remints: string[] = [];
		const stage = new SurfaceDoorStage(controller.signal, {
			onNeedFreshPass: (previewId) => {
				remints.push(previewId);
				return undefined;
			},
		});
		document.body.append(stage.el);
		const pill = stage.el.querySelector<HTMLElement>(".surface-preview-pill")!;
		const failed = (overrides: Partial<ReturnType<typeof previewFrame>> = {}) =>
			previewFrame({
				previewId: PREVIEW_IDS[0],
				status: "failed",
				doorActionUrl: null,
				memberPass: null,
				errorDetail: 'PREVIEW_BUILD_FAILED\nThe build "npm run build" exited with code 1.',
				kept: {
					previewId: PREVIEW_IDS[1],
					doorActionUrl: "https://thetaband--p12ab34cd.qorpera.com/__qorpera/member",
					memberPass: VALID_PASS,
				},
				fixing: true,
				...overrides,
			});

		stage.sync(failed(), "Website");
		const kept = stage.el.querySelector<HTMLIFrameElement>("iframe.is-staging")!;
		const posted = spyFrameMessages(kept);
		sendFromFrame(kept, { type: SITE_DOOR_READY });
		expect(posted[0]?.message).toMatchObject({ type: SITE_DOOR_PASS, pass: VALID_PASS });
		sendFromFrame(kept, { type: SITE_DOOR_SHOWN });
		expect(stage.el.querySelector("iframe.is-shown")).toBe(kept);
		expect(stage.el.querySelector<HTMLElement>(".surface-frame.is-waiting")?.hidden).toBe(true);
		expect(pill.hidden).toBe(false);
		expect(pill.textContent).toBe("Being fixed");
		expect(pill.querySelector(".surface-state.is-running")).not.toBeNull();
		expect(stage.el.textContent).not.toContain("could not be built");
		expect(stage.el.textContent).not.toContain("npm run build");

		stage.sync(failed({ kept: { previewId: PREVIEW_IDS[1], doorActionUrl: null, memberPass: null } }), "Website");
		expect(stage.el.querySelector("iframe.is-shown")).toBe(kept);
		expect(stage.el.querySelector("iframe.is-staging")).toBeNull();
		expect(pill.textContent).toBe("Being fixed");
		expect(remints).toEqual([]);

		stage.sync(failed({ fixing: false }), "Website");
		expect(stage.el.querySelector("iframe.is-shown")).toBe(kept);
		expect(pill.textContent).toBe("The preview could not be built.");
		expect(pill.querySelector(".surface-state.is-failed")).not.toBeNull();

		const leftOut = [{ sessionId: PREVIEW_IDS[0], title: "Old menu" }];
		stage.sync(failed({ fixing: false, kept: { ...failed().kept!, leftOut } }), "Website");
		expect(stage.el.querySelector("iframe.is-shown")).toBe(kept);
		expect(pill.textContent).toBe("Old menu is left out, because it can't be combined with the rest.");

		stage.sync(
			previewFrame({ previewId: PREVIEW_IDS[0], status: "building", doorActionUrl: null, memberPass: null }),
			"Website",
		);
		expect(stage.el.querySelector("iframe.is-shown")).toBe(kept);
		expect(pill.textContent).toBe("Building preview…");

		stage.sync(failed({ kept: null, fixing: false }), "Website");
		expect(stage.el.querySelector("iframe")).toBeNull();
		expect(pill.hidden).toBe(true);
		expect(stage.el.querySelector(".surface-frame.is-waiting .surface-state.is-failed")).not.toBeNull();
		expect(stage.el.querySelector(".surface-frame.is-waiting p")?.textContent).toBe(
			"The preview could not be built.",
		);

		const fresh = new SurfaceDoorStage(controller.signal, {
			onNeedFreshPass: (previewId) => {
				remints.push(previewId);
				return undefined;
			},
		});
		fresh.sync(failed({ kept: { previewId: PREVIEW_IDS[1], doorActionUrl: null, memberPass: null } }), "Website");
		expect(remints).toEqual([PREVIEW_IDS[1]]);
		expect(fresh.el.querySelector<HTMLElement>(".surface-preview-pill")?.hidden).toBe(true);
		controller.abort();
	});

	it("says a failed publish is being fixed under its sentence, and nothing when the field is missing", async () => {
		HTMLDialogElement.prototype.showModal = function () {
			this.open = true;
		};
		HTMLDialogElement.prototype.close = function () {
			this.open = false;
			this.dispatchEvent(new Event("close"));
		};
		const failedPublish = {
			publishStatus: "failed" as const,
			lastPublishError: "PREVIEW_BUILD_FAILED\nlog",
			hasUnpublishedChanges: true,
			unpublishedChangeCount: 1,
		};
		for (const [extra, shown] of [
			[{ publishBeingFixed: true }, true],
			[{ publishBeingFixed: false }, false],
			[{}, false],
		] as const) {
			const store = storeWith(
				fakeClient({
					listSurfaces: vi.fn(async () => [summary({ ...failedPublish, ...extra })]),
					getSurfaceWorkspace: vi.fn(async () =>
						workspace([session(["merged"])], { surface: summary({ ...failedPublish, ...extra }) }),
					),
				}),
			);
			await store.load();
			const sheet = openPublishSheet(store, store.state.surfaces[0]!);
			expect(sheet.el.querySelector(".surface-sheet-error")?.textContent).toBe(
				"The site could not be built, so nothing was published.",
			);
			const note = sheet.el.querySelector(".surface-sheet-lead[role=status]");
			expect(note?.textContent ?? null).toBe(shown ? "Being fixed" : null);
			sheet.close();
			store.dispose();
		}
	});

	it("renders Retry preview button on failed door frames, Failed session lines & Retry in the open session, pending merge toast, and publish errors in the publish window", async () => {
		const controller = new AbortController();
		const onRetry = vi.fn();
		const door = new SurfaceDoorStage(controller.signal, { onRetry });
		document.body.append(door.el);
		door.sync(
			previewFrame({ status: "failed", errorDetail: "Vite build failed", doorActionUrl: null, memberPass: null }),
			"Website",
		);
		const retryBtn = door.el.querySelector<HTMLButtonElement>('[data-act="retry-preview"]')!;
		expect(retryBtn).not.toBeNull();
		expect(retryBtn.hidden).toBe(false);
		retryBtn.click();
		expect(onRetry).toHaveBeenCalledTimes(1);

		door.sync(previewFrame({ status: "building", doorActionUrl: null, memberPass: null }), "Website");
		expect(retryBtn.hidden).toBe(true);
		controller.abort();

		const failedSession = session(["staged"], {
			id: "33333333-3333-4333-8333-333333333341",
			title: "Broken session",
			state: "failed",
			messages: [sessionMessage(MESSAGE_IDS[0], "system", "Session timed out after worker retry. Reply to retry.")],
		});
		const readySession = session(["staged"], {
			id: "33333333-3333-4333-8333-333333333342",
			title: "Normal ready session",
			state: "ready",
		});
		const replySurfaceSession = vi.fn(async () => ({ ...failedSession, state: "queued" as const }));
		const approveSurfaceChange = vi.fn(async () => ({
			...readySession,
			changes: [change(CHANGES[0], 1, "merging")],
		}));
		let currentPublishStatus: "idle" | "publishing" | "failed" = "failed";
		let currentHasUnpublished = true;
		let currentUnpublishedCount = 1;
		let currentChangeStatus: "staged" | "merging" | "merged" = "staged";
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [
				summary({
					publishStatus: currentPublishStatus,
					lastPublishError: currentPublishStatus === "failed" ? "Missing index.html" : null,
					hasUnpublishedChanges: currentHasUnpublished,
					unpublishedChangeCount: currentUnpublishedCount,
				}),
			]),
			getSurfaceWorkspace: vi.fn(async () =>
				workspace(
					[
						currentChangeStatus === "merged"
							? { ...readySession, state: "completed", changes: [change(CHANGES[0], 1, "merged")] }
							: { ...readySession, changes: [change(CHANGES[0], 1, currentChangeStatus)] },
						failedSession,
					],
					{
						surface: summary({
							publishStatus: currentPublishStatus,
							lastPublishError: currentPublishStatus === "failed" ? "Missing index.html" : null,
							hasUnpublishedChanges: currentHasUnpublished,
							unpublishedChangeCount: currentUnpublishedCount,
						}),
						recentHistory: [session(["merged"], { state: "completed" })],
					},
				),
			),
			replySurfaceSession,
			approveSurfaceChange,
			publishSurface: vi.fn(async () => {
				currentPublishStatus = "publishing";
				return summary({ publishStatus: "publishing", hasUnpublishedChanges: true, unpublishedChangeCount: 1 });
			}),
		});
		const store = storeWith(client);
		await store.load();
		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "website");
		document.body.append(view.el);
		await flush();
		view.update();

		expect(view.el.querySelector(".surface-bar")?.textContent).not.toContain("Failed");

		const rows = [...view.el.querySelectorAll<HTMLElement>(".surface-session-row")];
		expect(rows.map((row) => row.dataset.session)).toEqual([failedSession.id, readySession.id]);
		expect(rows[0]!.querySelector(".surface-state")?.classList.contains("is-failed")).toBe(true);
		expect(rows[0]!.querySelector(".surface-session-row-meta")?.textContent).toBe("Failed");
		expect(rows[1]!.querySelector(".surface-session-row-meta")?.textContent).toBe("Ready");
		expect(view.el.querySelector('[data-act="retry-session"]')).toBeNull();
		rows[0]!.click();
		view.update();
		expect(store.state.drawer?.sessionId).toBe(failedSession.id);
		const drawer = view.el.querySelector<HTMLElement>(".surface-drawer")!;
		expect(
			[...drawer.querySelectorAll<HTMLButtonElement>(".surface-session-acts button")].map(
				(button) => button.textContent,
			),
		).toEqual(["Approve", "Discard"]);
		const retrySessionBtn = drawer.querySelector<HTMLButtonElement>('.surface-failed [data-act="retry-session"]')!;
		expect(retrySessionBtn).not.toBeNull();
		retrySessionBtn.click();
		await flush();
		expect(replySurfaceSession).toHaveBeenCalledWith(failedSession.id, expect.any(String));
		drawer.querySelector<HTMLButtonElement>('[data-act="back-overview"]')!.click();
		view.update();

		currentChangeStatus = "merging";
		await store.approveChange(readySession.id, CHANGES[0]);
		view.update();
		const pendingToast = view.el.querySelector(".surface-toast.is-pending");
		expect(pendingToast).not.toBeNull();
		expect(pendingToast?.textContent).toContain("Merging");
		expect(pendingToast?.querySelector('[data-act="undo"]')).toBeNull();
		expect(view.el.querySelector<HTMLButtonElement>(".surface-publish-main")?.disabled).toBe(true);

		HTMLDialogElement.prototype.showModal = function () {
			this.open = true;
		};
		HTMLDialogElement.prototype.close = function () {
			this.open = false;
			this.dispatchEvent(new Event("close"));
		};
		const sheet = openPublishSheet(store, store.state.surfaces[0]!);
		expect(sheet.el.querySelector(".surface-sheet-error")?.textContent).toBe("Missing index.html");
		expect(sheet.el.querySelector<HTMLButtonElement>('[data-act="confirm-publish"]')?.disabled).toBe(true);
		expect(sheet.el.querySelector('[data-act="confirm-publish"]')?.textContent).toBe("Merging…");

		currentChangeStatus = "merged";
		await store.refreshWorkspace(SURFACE);
		view.update();
		expect(view.el.querySelector<HTMLButtonElement>(".surface-publish-main")?.disabled).toBe(false);
		expect(sheet.el.querySelector<HTMLButtonElement>('[data-act="confirm-publish"]')?.disabled).toBe(false);
		sheet.el.querySelector<HTMLButtonElement>('[data-act="confirm-publish"]')!.click();
		await flush();
		expect(sheet.el.open).toBe(true);
		expect(sheet.el.querySelector('[data-act="confirm-publish"]')?.textContent).toBe("Publishing…");

		currentPublishStatus = "idle";
		await store.refreshWorkspace(SURFACE);
		expect(sheet.el.open).toBe(true);

		sheet.el.querySelector<HTMLButtonElement>('[data-act="confirm-publish"]')!.click();
		await flush();
		expect(sheet.el.open).toBe(true);
		currentPublishStatus = "idle";
		currentHasUnpublished = false;
		currentUnpublishedCount = 0;
		await store.refreshWorkspace(SURFACE);
		expect(sheet.el.open).toBe(false);

		currentHasUnpublished = true;
		currentUnpublishedCount = 0;
		await store.refreshWorkspace(SURFACE);
		view.update();
		expect(view.el.querySelector(".surface-publish-main")).not.toBeNull();
		const driftedSheet = openPublishSheet(store, store.state.surfaces[0]!);
		expect(driftedSheet.el.querySelector(".surface-publish-heading h2")?.textContent).toBe("Publish changes?");
		expect(driftedSheet.el.querySelector<HTMLButtonElement>('[data-act="confirm-publish"]')?.disabled).toBe(false);
		driftedSheet.close();

		view.dispose();
		store.dispose();
	});

	it("lists one line per session and discards an open session as a whole on a second press, keeping the button's size", async () => {
		const ready = session(["staged", "staged"], { id: "33333333-3333-4333-8333-333333333351", title: "Ready" });
		const waiting = session(["staged"], {
			id: "33333333-3333-4333-8333-333333333352",
			title: "Waiting",
			state: "needs_input",
			question: { text: "Which one?", options: [] },
			changes: [change(CHANGES[2], 1, "staged")],
			openChangeCount: 1,
		});
		const working = session(["staged"], {
			id: "33333333-3333-4333-8333-333333333353",
			title: "Working",
			state: "running",
		});
		const quiet = session([], { id: "33333333-3333-4333-8333-333333333354", title: "Quiet" });
		let active = [ready, waiting, working, quiet];
		const discardSurfaceSession = vi.fn(async (sessionId: string) => {
			const ended = active.find((item) => item.id === sessionId)!;
			active = active.filter((item) => item.id !== sessionId);
			return {
				...ended,
				state: "discarded" as const,
				changes: ended.changes.map((item) => ({ ...item, status: "discarded" as const })),
			};
		});
		const client = fakeClient({
			getSurfaceWorkspace: vi.fn(async () => workspace(active)),
			discardSurfaceSession,
		});
		const store = storeWith(client);
		await store.load();
		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "website");
		document.body.append(view.el);
		await flush();
		view.update();

		const drawer = view.el.querySelector<HTMLElement>(".surface-drawer")!;
		expect(drawer.querySelector(".surface-drawer-head h2")?.textContent).toBe("Sessions");
		expect(drawer.querySelector('[data-act="approve-shown"]')).toBeNull();
		const rows = () => [...drawer.querySelectorAll<HTMLButtonElement>(".surface-session-rail .surface-session-row")];
		const row = (id: string) => rows().find((item) => item.dataset.session === id);
		expect(rows().map((item) => item.dataset.session)).toEqual([waiting.id, working.id, ready.id, quiet.id]);
		expect(rows().every((item) => item.dataset.act === "focus-session")).toBe(true);
		expect(rows().map((item) => item.querySelector(".surface-session-row-title")?.textContent)).toEqual([
			"Waiting",
			"Working",
			"Ready",
			"Quiet",
		]);
		expect(rows().map((item) => item.querySelector(".surface-session-row-meta")?.textContent ?? null)).toEqual([
			"Needs you",
			null,
			"Ready",
			null,
		]);
		expect(row(waiting.id)!.querySelector(".surface-state")?.classList.contains("is-asking")).toBe(true);
		expect(row(working.id)!.querySelector(".surface-state")?.classList.contains("is-running")).toBe(true);
		expect(row(ready.id)!.querySelector(".surface-state")?.classList.contains("is-ready")).toBe(true);
		expect(row(quiet.id)!.querySelector(".surface-state")?.className).toBe("surface-state");
		expect(
			drawer.querySelector(
				'.surface-overview-card.is-agent, .surface-overview-change, .surface-overview-deliverable, .surface-question, .surface-switch, [data-act="discard-change-armed"], [data-act="approve"], [data-act="retry-session"]',
			),
		).toBeNull();

		row(working.id)!.click();
		view.update();
		expect(drawer.querySelector(".surface-session-acts")).toBeNull();
		drawer.querySelector<HTMLButtonElement>('[data-act="back-overview"]')!.click();
		view.update();
		row(waiting.id)!.click();
		view.update();
		expect(drawer.querySelector(".surface-question")?.textContent).toContain("Which one?");
		drawer.querySelector<HTMLButtonElement>('[data-act="back-overview"]')!.click();
		view.update();

		row(ready.id)!.click();
		view.update();
		expect(store.state.drawer?.sessionId).toBe(ready.id);
		const discardOf = () =>
			drawer.querySelector<HTMLElement>('.surface-session-discard[data-act="discard-session-armed"]');
		const first = discardOf()!;
		expect(first.textContent).toBe("Discard");
		expect(first.querySelector(".surface-approve-face.is-ghost")?.getAttribute("data-text")).toBe("Confirm");
		first.click();
		const armed = discardOf()!;
		expect(armed.classList.contains("is-confirming")).toBe(true);
		expect(armed.dataset.armed).toBe("true");
		expect(armed.textContent).toBe("Confirm");
		expect(armed.getAttribute("aria-label")).toBe("Confirm");
		expect(armed.querySelector(".surface-approve-face.is-ghost")?.getAttribute("data-text")).toBe("Discard");
		expect(drawer.querySelector(".surface-session-approve")!.classList.contains("is-confirming")).toBe(false);
		expect(discardSurfaceSession).not.toHaveBeenCalled();

		armed.click();
		await flush();
		await flush();
		expect(discardSurfaceSession).toHaveBeenCalledTimes(1);
		expect(discardSurfaceSession).toHaveBeenCalledWith(ready.id);
		view.update();
		expect(store.state.drawer).toBeUndefined();
		expect(store.workspace(SURFACE)?.activeSessions.map((item) => item.id)).not.toContain(ready.id);
		expect(row(ready.id)).toBeUndefined();
		expect(rows().map((item) => item.dataset.session)).toEqual([waiting.id, working.id, quiet.id]);
		view.dispose();
		store.dispose();
	});

	it("enters with a page loading screen, defers heavy mounting until after first paint, and cancels mounts when switched away", async () => {
		const brand = summary({
			id: "22222222-2222-4222-8222-222222222241",
			slug: "brand",
			title: "Brand",
			archetype: "studio",
			siteSlug: null,
			liveUrl: null,
		});
		const inbox = summary({
			id: "22222222-2222-4222-8222-222222222242",
			slug: "inbox",
			title: "Inbox",
			group: "operations",
			archetype: "ops",
			icon: "mail",
			sourceKind: "native_ops",
			previewMode: "none",
			siteSlug: null,
			liveUrl: null,
		});
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [summary(), brand, inbox]),
				getSurfaceWorkspace: vi.fn(async (id: string) =>
					workspace([], { surface: id === brand.id ? brand : id === inbox.id ? inbox : summary() }),
				),
			}),
		);
		await store.load();

		const skippedMount = vi.fn(() => ({ el: document.createElement("div"), update: vi.fn(), dispose: vi.fn() }));
		const skippedView = new SurfaceView({ store, mount: skippedMount, openMigration: () => undefined }, "website");
		document.body.append(skippedView.el);
		skippedView.update();
		const skippedLoading = skippedView.el.querySelector<HTMLElement>(".surface-loading")!;
		expect(skippedLoading.hidden).toBe(false);
		expect(skippedLoading.querySelector(".skeleton-surface-live")).not.toBeNull();
		expect(skippedView.el.querySelector<HTMLElement>(".surface-mount")?.hidden).toBe(true);
		expect(skippedMount).not.toHaveBeenCalled();

		skippedView.dispose();
		await flush();
		expect(skippedMount).not.toHaveBeenCalled();

		const opsEl = document.createElement("div");
		opsEl.className = "ops-loaded";
		const opsMount = vi.fn(() => ({ el: opsEl, update: vi.fn(), dispose: vi.fn() }));
		const opsView = new SurfaceView({ store, mount: opsMount, openMigration: () => undefined }, "inbox");
		document.body.append(opsView.el);
		opsView.update();
		expect(opsView.el.querySelector<HTMLElement>(".surface-loading")?.hidden).toBe(false);
		expect(opsView.el.querySelector(".skeleton-surface-ops")).not.toBeNull();
		expect(opsMount).not.toHaveBeenCalled();

		await flush();
		expect(opsMount).toHaveBeenCalledTimes(1);
		expect(opsView.el.querySelector<HTMLElement>(".surface-loading")?.hidden).toBe(true);
		expect(opsView.el.querySelector<HTMLElement>(".surface-mount")?.hidden).toBe(false);
		expect(opsView.el.querySelector(".surface-mount .ops-loaded")).toBe(opsEl);
		opsView.dispose();

		const studioView = new SurfaceView(
			{
				store,
				mount: () => undefined,
				openMigration: () => undefined,
				loadStudioFiles: async () => ({ "brand/voice.md": "Calm.\n" }),
			},
			"brand",
		);
		document.body.append(studioView.el);
		studioView.update();
		expect(studioView.el.querySelector(".skeleton-surface-studio")).not.toBeNull();
		expect(studioView.el.querySelector(".surface-studio")).toBeNull();
		await flush();
		expect(studioView.el.querySelector<HTMLElement>(".surface-loading")?.hidden).toBe(true);
		expect(studioView.el.querySelector(".surface-studio")).not.toBeNull();
		studioView.dispose();
		store.dispose();
	});

	it("holds the loading screen while a preview workspace or mount dependency loads and avoids mounting live views behind Preview", async () => {
		const pendingWorkspace = deferred<ReturnType<typeof workspace>>();
		const site = summary({ activeSessionCount: 1, pendingChangeCount: 1 });
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [site]),
				getSurfaceWorkspace: vi.fn(() => pendingWorkspace.promise),
			}),
		);
		await store.load();

		const mountEl = document.createElement("div");
		mountEl.className = "live-site-mount";
		let mountLoading = true;
		const mount = vi.fn(() => ({ el: mountEl, update: vi.fn(), dispose: vi.fn() }));
		const view = new SurfaceView(
			{
				store,
				mount,
				isMountLoading: () => mountLoading,
				openMigration: () => undefined,
			},
			"website",
		);
		document.body.append(view.el);
		await flush();
		view.update();
		expect(view.el.querySelector<HTMLElement>(".surface-loading")?.hidden).toBe(false);
		expect(view.el.querySelector(".surface-empty")).toBeNull();
		expect(mount).not.toHaveBeenCalled();

		pendingWorkspace.resolve(
			workspace([session(["staged"])], {
				surface: site,
				previewState: {
					surfaceId: SURFACE,
					mode: "single",
					primary: previewFrame({
						previewId: PREVIEW_IDS[0],
						doorActionUrl: "https://thetaband--p1111aaaa.qorpera.com/__qorpera/member",
						memberPass: VALID_PASS,
					}),
					compareFrames: [],
				},
			}),
		);
		await flush();
		view.update();
		expect(view.el.querySelector<HTMLElement>(".surface-loading")?.hidden).toBe(true);
		expect(view.el.querySelector<HTMLElement>(".surface-frames")?.hidden).toBe(false);
		expect(view.el.querySelector<HTMLElement>(".surface-mount")?.hidden).toBe(true);
		expect(mount).not.toHaveBeenCalled();

		store.setMode("live");
		view.update();
		expect(view.el.querySelector<HTMLElement>(".surface-loading")?.hidden).toBe(false);
		expect(mount).not.toHaveBeenCalled();

		mountLoading = false;
		view.update();
		expect(view.el.querySelector<HTMLElement>(".surface-loading")?.hidden).toBe(true);
		expect(mount).toHaveBeenCalledTimes(1);
		expect(view.el.querySelector(".surface-mount .live-site-mount")).toBe(mountEl);

		view.dispose();
		store.dispose();
	});

	it("keeps SurfaceRail row elements and tiles in place when switching the active surface", async () => {
		const brand = summary({
			id: "22222222-2222-4222-8222-222222222243",
			slug: "brand",
			title: "Brand",
			archetype: "studio",
			siteSlug: null,
			liveUrl: null,
		});
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [summary(), brand]),
				getSurfaceWorkspace: vi.fn(async (id: string) =>
					workspace([], { surface: id === brand.id ? brand : summary() }),
				),
			}),
		);
		await store.load();
		const rail = new SurfaceRail(store, COMPANY, new AbortController().signal);
		document.body.append(rail.el);
		rail.update("website");

		const websiteRow = rail.el.querySelector<HTMLAnchorElement>('.rail-surface[data-surface-slug="website"]')!;
		const brandRow = rail.el.querySelector<HTMLAnchorElement>('.rail-surface[data-surface-slug="brand"]')!;
		const websiteTile = websiteRow.querySelector(".surface-tile")!;
		const brandTile = brandRow.querySelector(".surface-tile")!;
		expect(websiteRow.classList.contains("active")).toBe(true);
		expect(websiteRow.getAttribute("aria-current")).toBe("page");
		expect(brandRow.classList.contains("active")).toBe(false);

		rail.update("brand");
		expect(rail.el.querySelector('.rail-surface[data-surface-slug="website"]')).toBe(websiteRow);
		expect(rail.el.querySelector('.rail-surface[data-surface-slug="brand"]')).toBe(brandRow);
		expect(websiteRow.querySelector(".surface-tile")).toBe(websiteTile);
		expect(brandRow.querySelector(".surface-tile")).toBe(brandTile);
		expect(websiteRow.classList.contains("active")).toBe(false);
		expect(websiteRow.getAttribute("aria-current")).toBeNull();
		expect(brandRow.classList.contains("active")).toBe(true);
		expect(brandRow.getAttribute("aria-current")).toBe("page");

		await store.openSurface("brand");
		rail.update("brand");
		expect(rail.el.querySelector('.rail-surface[data-surface-slug="website"]')).toBe(websiteRow);
		expect(rail.el.querySelector('.rail-surface[data-surface-slug="brand"]')).toBe(brandRow);
		expect(websiteRow.querySelector(".surface-tile")).toBe(websiteTile);
		expect(brandRow.querySelector(".surface-tile")).toBe(brandTile);
		store.dispose();
	});

	it("deactivates an outgoing SurfaceView immediately while keeping heavy mount disposal deferred until dispose()", async () => {
		const inbox = summary({
			id: "22222222-2222-4222-8222-222222222244",
			slug: "inbox",
			title: "Inbox",
			archetype: "ops",
			icon: "mail",
			siteSlug: null,
			liveUrl: null,
		});
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [inbox]),
				getSurfaceWorkspace: vi.fn(async () =>
					workspace([session(["staged"], { surfaceId: inbox.id })], { surface: inbox }),
				),
			}),
		);
		await store.load();

		const clearActiveSpy = vi.spyOn(store, "clearActiveSurface");
		const mountEl = document.createElement("div");
		const mountDeactivate = vi.fn();
		const mountDispose = vi.fn();
		const mountUpdate = vi.fn();
		const view = new SurfaceView(
			{
				store,
				mount: () => ({ el: mountEl, update: mountUpdate, deactivate: mountDeactivate, dispose: mountDispose }),
				openMigration: () => undefined,
			},
			"inbox",
		);
		document.body.append(view.el);
		await flush();
		view.update();
		store.openDrawer(inbox.id, SESSION);
		expect(store.state.drawer?.surfaceId).toBe(inbox.id);

		const updatesBefore = mountUpdate.mock.calls.length;
		view.deactivate();
		expect(mountDeactivate).toHaveBeenCalledTimes(1);
		expect(mountDispose).not.toHaveBeenCalled();
		expect(clearActiveSpy).toHaveBeenCalledWith(inbox.id);
		expect(store.state.drawer).toBeUndefined();

		view.update();
		expect(mountUpdate).toHaveBeenCalledTimes(updatesBefore);

		view.dispose();
		view.dispose();
		expect(mountDispose).toHaveBeenCalledTimes(1);
		store.dispose();
	});

	it("replaces the old Edge mount with the public page and swaps only selected layers into Preview", async () => {
		const edge = summary({ activeSessionCount: 0, pendingChangeCount: 0, liveHeadSha: "a".repeat(40) });
		const connected = summary({
			...edge,
			repositoryKey: "studio/storefront",
			defaultBranch: "production",
			externalHostUrl: "https://shop.example.com/SummerSale",
			publishTarget: "github_pr",
			liveHeadSha: null,
		});
		const base = workspace([]).previewState;
		let current = workspace([], { surface: edge });
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [current.surface]),
				getSurfaceWorkspace: vi.fn(async () => current),
				setPreviewSelection: vi.fn(async (_id: string, selection: { toggledChangeIds: readonly string[] }) =>
					selection.toggledChangeIds.length ? { ...base, primary: previewFrame() } : base,
				),
			}),
		);
		await store.load();
		const oldSite = document.createElement("div");
		const dispose = vi.fn();
		let edgeLive: boolean | undefined = true;
		const mount = vi.fn(() => ({ el: oldSite, update: vi.fn(), dispose }));
		const view = new SurfaceView(
			{
				store,
				mount,
				sitePanel: true,
				isSiteLive: () => edgeLive,
				isMountLoading: () => edgeLive === undefined,
				openMigration: vi.fn(),
			},
			"website",
		);
		document.body.append(view.el);
		await flush();
		view.update();
		await flush();
		expect(oldSite.isConnected).toBe(true);

		current = workspace([], { surface: connected });
		await store.refreshWorkspace(SURFACE);
		const syncing = vi.spyOn(store, "isPreviewSyncing").mockReturnValue(true);
		const selected = vi.spyOn(store, "shownPreviewChangeCount").mockReturnValue(1);
		view.update();
		expect(oldSite.isConnected).toBe(false);
		expect(dispose).toHaveBeenCalledOnce();
		syncing.mockRestore();
		selected.mockRestore();
		view.update();
		const publicPage = () => view.el.querySelector(".surface-mount:not([hidden]) iframe.surface-public-site");
		const page = publicPage();
		expect(page?.getAttribute("src")).toBe("./site-live/");
		expect(page?.getAttribute("title")).toBe("shop.example.com");
		expect(view.el.querySelector(".surface-mount .surface-empty")).toBeNull();
		for (const served of [undefined, false, true]) {
			edgeLive = served;
			view.update();
			await flush();
			expect(view.el.classList.contains("is-website")).toBe(true);
			expect(view.el.querySelector(".surface-site-header:not([hidden])")).not.toBeNull();
			expect(publicPage()).toBe(page);
			expect(store.state.layered[SURFACE]).toBe(true);
			expect(mount).toHaveBeenCalledOnce();
		}

		current = workspace([session(["staged"])], { surface: { ...connected, liveHeadSha: "b".repeat(40) } });
		await store.refreshWorkspace(SURFACE);
		await store.setLayerOn(SURFACE, SESSION, true);
		await flush();
		view.update();
		expect(view.el.querySelector("iframe.surface-frame")?.getAttribute("src")).toBe(SITE_DOOR_URL);
		expect(view.el.querySelector<HTMLElement>(".surface-mount")?.hidden).toBe(true);
		expect(page?.isConnected).toBe(false);
		store.setMode("live");
		view.update();
		await flush();
		expect(store.state.mode).toBe("live");
		expect(publicPage()).not.toBeNull();
		expect(view.el.querySelector(".surface-frames iframe")).toBeNull();
		store.setMode("preview");
		view.update();
		expect(publicPage()).toBeNull();
		expect(view.el.querySelector("iframe.surface-frame")?.getAttribute("src")).toBe(SITE_DOOR_URL);
		const deselecting = store.setLayerOn(SURFACE, SESSION, false);
		view.update();
		expect(view.el.querySelector(".surface-frames iframe")).toBeNull();
		const baseline = publicPage();
		expect(baseline?.getAttribute("title")).toBe("shop.example.com");
		await deselecting;
		view.update();
		expect(publicPage()).toBe(baseline);
		current = workspace([], { surface: { ...connected, externalHostUrl: "https://new.example.com" } });
		await store.refreshWorkspace(SURFACE);
		view.update();
		expect(baseline?.isConnected).toBe(false);
		expect(publicPage()?.getAttribute("title")).toBe("new.example.com");
		expect(mount).toHaveBeenCalledOnce();
		view.dispose();
		store.dispose();
	});

	it("keeps publishing manual after switching to an unavailable Edge site or disconnecting", async () => {
		const connected = summary({
			activeSessionCount: 0,
			hasUnpublishedChanges: true,
			unpublishedChangeCount: 2,
			pendingChangeCount: 0,
			externalHostUrl: "https://shop.example.com",
			publishTarget: "github_push",
			liveHeadSha: "a".repeat(40),
		});
		let current = workspace([], { surface: connected });
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [current.surface]),
				getSurfaceWorkspace: vi.fn(async () => current),
				setPreviewSelection: vi.fn(async () => current.previewState),
			}),
		);
		await store.load();
		const mount = vi.fn(() => undefined);
		const enable = vi.spyOn(store, "setAutoPublish");
		const publish = vi.spyOn(store, "publish");
		const open = () =>
			new SurfaceView(
				{ store, mount, sitePanel: true, isSiteLive: () => false, canWrite: () => true, openMigration: vi.fn() },
				"website",
			);
		let view = open();
		document.body.append(view.el);
		await flush();
		view.update();
		expect(view.el.querySelector("iframe.surface-public-site")?.getAttribute("title")).toBe("shop.example.com");
		expect(mount).not.toHaveBeenCalled();

		for (const surface of [
			summary({ ...connected, publishTarget: "qorpera_edge" }),
			summary({ ...connected, publishTarget: "qorpera_edge", externalHostUrl: null }),
		]) {
			current = workspace([], { surface });
			await store.refreshWorkspace(SURFACE);
			view.update();
			expect(view.el.querySelector(".surface-site-header")).not.toBeNull();
			expect(view.el.querySelector(".surface-mount")?.textContent).toContain("Nothing is live yet.");
			expect(view.el.querySelector<HTMLTextAreaElement>(".surface-input")?.placeholder).toBe("Ask for a change");
			view.dispose();
			view.el.remove();
			view = open();
			document.body.append(view.el);
			await flush();
			view.update();
			expect(view.el.querySelector(".surface-site-header")).not.toBeNull();
			expect(enable).not.toHaveBeenCalled();
			expect(publish).not.toHaveBeenCalled();
		}

		current = workspace([], { surface: connected });
		await store.refreshWorkspace(SURFACE);
		view.update();
		expect(view.el.querySelector("iframe.surface-public-site")?.getAttribute("title")).toBe("shop.example.com");
		expect(view.el.querySelector<HTMLTextAreaElement>(".surface-input")?.placeholder).toBe("Ask for a change");
		view.dispose();
		store.dispose();
	});

	it("keeps Live now available while a new repository has no Edge preview yet", async () => {
		const surface = summary({
			activeSessionCount: 0,
			pendingChangeCount: 0,
			externalHostUrl: "https://shop.example.com",
			publishTarget: "qorpera_edge",
			liveHeadSha: null,
		});
		const current = workspace([], { surface });
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [surface]),
				getSurfaceWorkspace: vi.fn(async () => current),
				setPreviewSelection: vi.fn(async () => current.previewState),
			}),
		);
		await store.load();
		const mount = vi.fn(() => ({ el: document.createElement("div"), update: vi.fn(), dispose: vi.fn() }));
		const view = new SurfaceView({ store, mount, sitePanel: true, openMigration: vi.fn() }, "website");
		document.body.append(view.el);
		await flush();
		view.update();
		expect(mount).not.toHaveBeenCalled();
		expect(view.el.querySelector("iframe.surface-public-site")).not.toBeNull();
		store.setMode("live");
		view.update();
		expect(mount).toHaveBeenCalledOnce();
		expect(view.el.querySelector("iframe.surface-public-site")).toBeNull();
		store.setMode("preview");
		view.update();
		expect(view.el.querySelector("iframe.surface-public-site")).not.toBeNull();
		view.dispose();
		store.dispose();
	});

	it("disposes a live_build mount when switching away from Live mode to Preview", async () => {
		const liveSurface = summary({
			activeSessionCount: 1,
			pendingChangeCount: 1,
		});
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [liveSurface]),
				getSurfaceWorkspace: vi.fn(async () =>
					workspace([session(["staged"])], {
						surface: liveSurface,
						previewState: {
							surfaceId: liveSurface.id,
							mode: "single",
							primary: previewFrame(),
							compareFrames: [],
						},
					}),
				),
			}),
		);
		await store.load();
		const mountDispose = vi.fn();
		const mountCreate = vi.fn(() => ({
			el: document.createElement("div"),
			update: vi.fn(),
			dispose: mountDispose,
		}));
		const view = new SurfaceView(
			{
				store,
				mount: mountCreate,
				openMigration: () => undefined,
			},
			liveSurface.slug,
		);
		document.body.append(view.el);
		await flush();
		store.setMode("live");
		view.update();
		expect(mountCreate).toHaveBeenCalledTimes(1);
		expect(mountDispose).not.toHaveBeenCalled();

		store.setMode("preview");
		view.update();
		expect(mountDispose).toHaveBeenCalledTimes(1);
		view.dispose();
		store.dispose();
	});

	it("shows an open session's articles in one row, deduplicates session Notes, and opens staged articles and HTML pages directly", async () => {
		const studio = summary({
			id: "22222222-2222-4222-8222-222222222261",
			slug: "marketing",
			title: "Marketing",
			archetype: "studio",
			kind: "custom",
			directApply: false,
			sourceKind: "folder",
			repositoryKey: null,
			folderRoot: "surfaces/marketing",
			siteSlug: null,
			liveUrl: null,
			activeSessionCount: 1,
			pendingChangeCount: 2,
		});
		const c1 = change(CHANGES[0], 1, "staged", {
			surfaceId: studio.id,
			sessionId: SESSION,
			title: "Q3 retention report",
			summary: "Adds cohort metrics and recommendations.",
			kind: "folder_patch",
			affectedPaths: ["reports/q3.report.json"],
			patchManifest: [
				{
					op: "write_text",
					path: "reports/q3.report.json",
					content: JSON.stringify({
						slug: "q3-retention",
						headline: "Q3 Retention Report",
						readingTime: "3 min",
						sections: [{ id: "s1", heading: "Highlights", paragraphs: ["Retention climbed."] }],
					}),
				},
			],
		});
		const c2 = change(CHANGES[1], 2, "staged", {
			surfaceId: studio.id,
			sessionId: SESSION,
			title: "Launch blog post",
			summary: "Standalone HTML post for the launch.",
			kind: "folder_patch",
			affectedPaths: ["posts/launch.html"],
			patchManifest: [
				{
					op: "write_text",
					path: "posts/launch.html",
					content:
						"<!doctype html><html><head><title>Launch Post</title></head><body><h1>Launch</h1></body></html>",
				},
			],
		});
		const sess = session([], {
			id: SESSION,
			surfaceId: studio.id,
			title: "Content writer",
			changes: [c1, c2],
			openChangeCount: 2,
		});
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [studio]),
				getSurfaceWorkspace: vi.fn(async () => workspace([sess], { surface: studio })),
			}),
			{ loadCloudFiles: vi.fn(async () => folderContents({})) },
		);
		await store.load();
		const view = new SurfaceView(
			{
				store,
				mount: () => ({ el: document.createElement("div"), update: vi.fn(), dispose: vi.fn() }),
				openMigration: () => undefined,
			},
			studio.slug,
		);
		document.body.append(view.el);
		await flush();
		view.update();

		const drawer = view.el.querySelector<HTMLElement>(".surface-drawer")!;
		expect(drawer.querySelectorAll(".surface-agent-note")).toHaveLength(0);
		expect(drawer.querySelector(".surface-overview-deliverable, .surface-drawer-deliverable")).toBeNull();
		expect(store.isChangeShown(c1.id)).toBe(false);
		expect(store.isChangeShown(c2.id)).toBe(false);

		drawer.querySelector<HTMLButtonElement>(`[data-act="focus-session"][data-session="${SESSION}"]`)!.click();
		view.update();
		expect(store.isChangeShown(c1.id)).toBe(true);
		expect(store.isChangeShown(c2.id)).toBe(true);
		expect(drawer.querySelectorAll(".surface-agent-note")).toHaveLength(0);
		expect(drawer.querySelectorAll(".surface-drawer-change-summary")).toHaveLength(0);
		const pills = () => [
			...drawer.querySelectorAll<HTMLButtonElement>(
				'.surface-drawer-tail .surface-drawer-deliverables button.surface-drawer-deliverable[data-act="open-deliverable"]',
			),
		];
		expect(drawer.querySelectorAll(".surface-drawer-deliverables")).toHaveLength(1);
		expect(pills()).toHaveLength(2);
		expect(pills()[0]!.textContent).toContain("Q3 Retention Report");
		expect(pills()[1]!.textContent).toContain("Launch Post");
		expect(pills().map((pill) => pill.dataset.change)).toEqual([c1.id, c2.id]);

		pills()[0]!.click();
		await flush();
		view.update();
		expect(store.state.mode).toBe("report");
		expect(store.state.activeReportSlug).toBe("q3-retention");
		expect(view.el.querySelector<HTMLElement>(".surface-report-slot")?.hidden).toBe(false);
		expect(view.el.querySelector(".report-headline")?.textContent).toBe("Q3 Retention Report");
		expect(pills()[0]!.classList.contains("is-open")).toBe(true);
		expect(pills()[1]!.classList.contains("is-open")).toBe(false);
		const htmlSlug = pills()[1]!.dataset.report!;
		const htmlPath = pills()[1]!.dataset.path;

		drawer.querySelector<HTMLButtonElement>('[data-act="back-overview"]')!.click();
		view.update();
		expect(store.isChangeShown(c2.id)).toBe(false);
		await store.openChangeDeliverable(studio.id, c2.id, htmlSlug, htmlPath);
		await flush();
		view.update();
		expect(store.state.drawer?.sessionId).toBe(SESSION);
		expect(store.isChangeShown(c2.id)).toBe(true);
		expect(store.state.activeReportSlug).toBe("doc:surfaces/marketing/posts/launch.html");
		expect(view.el.querySelector(".report-html-card h2")?.textContent).toBe("Launch Post");

		view.dispose();
		store.dispose();
	});

	it("reads an open session as one conversation: articles where they were staged, the question last, outputs behind a button", async () => {
		const studio = summary({
			id: "22222222-2222-4222-8222-222222222262",
			slug: "strategy",
			title: "Strategy",
			archetype: "studio",
			kind: "custom",
			directApply: false,
			sourceKind: "folder",
			repositoryKey: null,
			folderRoot: "surfaces/strategy",
			siteSlug: null,
			liveUrl: null,
			activeSessionCount: 1,
			pendingChangeCount: 2,
		});
		const article = (id: string, seq: number, slug: string, headline: string) =>
			change(id, seq, "staged", {
				surfaceId: studio.id,
				title: headline,
				kind: "folder_patch",
				affectedPaths: [`research/${slug}.report.json`],
				patchManifest: [
					{
						op: "write_text",
						path: `research/${slug}.report.json`,
						content: JSON.stringify({
							slug,
							headline,
							readingTime: "4 min",
							sections: [{ id: "s1", heading: "Answer", paragraphs: ["It depends."] }],
						}),
					},
				],
			});
		const cost = article(CHANGES[0], 1, "cost", "What does it cost?");
		const pilot = article(CHANGES[1], 2, "pilot", "What must be in place?");
		const sess = session([], {
			surfaceId: studio.id,
			title: "Build the strategy",
			state: "needs_input",
			changes: [cost, pilot],
			openChangeCount: 2,
			question: { text: "Which one first?", options: ["Cost", "Pilot"] },
			messages: [
				sessionMessage(MESSAGE_IDS[0], "member", "Build the strategy."),
				sessionMessage(MESSAGE_IDS[1], "system", "Staged change: What does it cost?", { changeId: cost.id }),
				sessionMessage(MESSAGE_IDS[2], "session", "The first article is in."),
				sessionMessage("77777777-7777-4777-8777-777777777779", "system", "Staged change: What does it cost?", {
					changeId: cost.id,
				}),
			],
		});
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [studio]),
				getSurfaceWorkspace: vi.fn(async () => workspace([sess], { surface: studio })),
			}),
			{ loadCloudFiles: vi.fn(async () => folderContents({})) },
		);
		await store.load();
		const view = new SurfaceView(
			{
				store,
				mount: () => ({ el: document.createElement("div"), update: vi.fn(), dispose: vi.fn() }),
				openMigration: () => undefined,
			},
			studio.slug,
		);
		document.body.append(view.el);
		await flush();
		view.update();
		const drawer = view.el.querySelector<HTMLElement>(".surface-drawer")!;
		drawer.querySelector<HTMLButtonElement>(`[data-act="focus-session"][data-session="${SESSION}"]`)!.click();
		view.update();

		const inner = drawer.querySelector<HTMLElement>(".surface-drawer-inner")!;
		expect([...inner.children].map((child) => child.className)).toEqual([
			"surface-drawer-head",
			"surface-drawer-scroll",
			"surface-drawer-foot",
		]);
		expect([...inner.querySelector(".surface-drawer-scroll")!.children].map((child) => child.className)).toEqual([
			"surface-drawer-body",
			"surface-drawer-tail",
		]);
		const rows = [...drawer.querySelectorAll<HTMLElement>(".surface-drawer-body > *")];
		expect(rows.map((row) => row.classList.contains("surface-drawer-deliverables"))).toEqual([false, false, true]);
		expect(rows[1]!.textContent).toBe("The first article is in.");
		expect(
			[...rows[2]!.querySelectorAll<HTMLElement>(".surface-drawer-deliverable")].map((chip) => chip.dataset.change),
		).toEqual([cost.id]);

		const tail = drawer.querySelector<HTMLElement>(".surface-drawer-tail")!;
		expect(
			[...tail.querySelectorAll<HTMLElement>(".surface-drawer-deliverable")].map((chip) => chip.dataset.change),
		).toEqual([pilot.id]);
		const card = tail.querySelector<HTMLElement>(".surface-question")!;
		expect(tail.lastElementChild).toBe(card);
		expect(card.querySelector(".surface-question-text")?.textContent).toBe("Which one first?");
		expect(
			[...card.querySelectorAll<HTMLButtonElement>('.surface-answer[data-act="answer"]')].map((answer) => [
				answer.dataset.answer,
				answer.classList.contains("is-first"),
			]),
		).toEqual([
			["Cost", true],
			["Pilot", false],
		]);

		const outputs = drawer.querySelector<HTMLButtonElement>('.surface-drawer-head [data-act="outputs"]')!;
		expect(outputs.getAttribute("aria-expanded")).toBe("false");
		outputs.click();
		const menu = openMenu()!;
		expect(outputs.getAttribute("aria-expanded")).toBe("true");
		expect([...menu.el.querySelectorAll(".context-menu-label")].map((label) => label.textContent)).toEqual([
			"What does it cost?",
			"What must be in place?",
		]);
		[...menu.el.querySelectorAll<HTMLElement>(".context-menu-item")].at(-1)!.click();
		await flush();
		view.update();
		expect(openMenu()).toBeUndefined();
		expect(outputs.getAttribute("aria-expanded")).toBe("false");
		expect(store.state.activeReportSlug).toBe("pilot");
		expect(view.el.querySelector(".report-headline")?.textContent).toBe("What must be in place?");

		outputs.click();
		expect(openMenu()).toBeDefined();
		outputs.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
		expect(openMenu()).toBeUndefined();
		outputs.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
		expect(openMenu()).toBeUndefined();
		outputs.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
		expect(openMenu()).toBeDefined();
		rows[1]!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
		expect(openMenu()).toBeUndefined();
		outputs.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
		expect(openMenu()).toBeDefined();
		outputs.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
		outputs.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
		expect(openMenu()).toBeDefined();
		openMenu()?.close();
		view.dispose();
		store.dispose();
	});

	it("shows no outputs button on a session that made nothing, and lets the last message speak for a stopped one", async () => {
		const stopped = "The session stopped before it finished.";
		const sess = session(["staged"], {
			state: "failed",
			messages: [
				sessionMessage(MESSAGE_IDS[0], "member", "Tighten the hero."),
				sessionMessage(MESSAGE_IDS[1], "system", stopped),
			],
		});
		const store = storeWith(fakeClient({ getSurfaceWorkspace: vi.fn(async () => workspace([sess])) }));
		await store.load();
		const view = new SurfaceView(
			{
				store,
				mount: () => ({ el: document.createElement("div"), update: vi.fn(), dispose: vi.fn() }),
				openMigration: () => undefined,
			},
			"website",
		);
		document.body.append(view.el);
		await flush();
		view.update();
		const drawer = view.el.querySelector<HTMLElement>(".surface-drawer")!;
		drawer.querySelector<HTMLButtonElement>(`[data-act="focus-session"][data-session="${SESSION}"]`)!.click();
		view.update();
		expect(drawer.querySelector('[data-act="outputs"]')).toBeNull();
		expect(drawer.querySelector(".surface-drawer-head")?.textContent).toBe(sess.title);
		const failed = drawer.querySelector<HTMLElement>(".surface-drawer-tail .surface-failed")!;
		expect(failed.classList.contains("is-said")).toBe(true);
		expect(failed.getAttribute("aria-label")).toBe(stopped);
		expect(failed.querySelector("p")).toBeNull();
		expect(failed.querySelector('[data-act="retry-session"]')).not.toBeNull();
		expect(drawer.querySelector(".surface-drawer-body")?.textContent).toContain(stopped);
		view.dispose();
		store.dispose();
	});

	it("opens a staged PDF deliverable from its open session's PDF row and compares it against Base", async () => {
		vi.stubGlobal("Blob", NodeBlob);
		onTestFinished(() => void vi.unstubAllGlobals());
		const studio = summary({
			id: "22222222-2222-4222-8222-222222222262",
			slug: "marketing",
			title: "Marketing",
			archetype: "studio",
			kind: "custom",
			directApply: false,
			icon: "star",
			sourceKind: "folder",
			repositoryKey: null,
			folderRoot: "surfaces/marketing",
			siteSlug: null,
			liveUrl: null,
			activeSessionCount: 1,
			pendingChangeCount: 1,
		});
		const pdfRef = {
			manifestSha256: "a".repeat(64),
			fileSha256: "b".repeat(64),
			bytes: 3072,
			mediaType: "application/pdf",
		};
		const pdfChange = change(CHANGES[0], 1, "staged", {
			surfaceId: studio.id,
			sessionId: SESSION,
			title: "Investor Q3 deck",
			summary: "Attached board summary PDF.",
			kind: "folder_patch",
			affectedPaths: ["reports/q3-deck.pdf"],
			patchManifest: [{ op: "write_file", path: "reports/q3-deck.pdf", file: pdfRef }],
		});
		const sess = session([], {
			id: SESSION,
			surfaceId: studio.id,
			title: "Analyst",
			changes: [pdfChange],
			openChangeCount: 1,
		});
		const createObjectURL = vi.fn(() => "blob:q3-deck");
		const revokeObjectURL = vi.fn();
		Object.assign(URL, { createObjectURL, revokeObjectURL });
		try {
			const store = storeWith(
				fakeClient({
					listSurfaces: vi.fn(async () => [studio]),
					getSurfaceWorkspace: vi.fn(async () => workspace([sess], { surface: studio })),
				}),
				{
					loadCloudFiles: vi.fn(async () => folderContents({})),
					readCloudBinary: vi.fn(async () => new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])),
				},
			);
			await store.load();
			const view = new SurfaceView(
				{
					store,
					mount: () => ({ el: document.createElement("div"), update: vi.fn(), dispose: vi.fn() }),
					openMigration: () => undefined,
				},
				studio.slug,
			);
			document.body.append(view.el);
			await flush();
			view.update();

			expect(view.el.querySelector(".surface-drawer-deliverable")).toBeNull();
			view.el.querySelector<HTMLButtonElement>(`[data-act="focus-session"][data-session="${SESSION}"]`)!.click();
			view.update();
			const pill = view.el.querySelector<HTMLButtonElement>(".surface-drawer-deliverable")!;
			expect(pill.querySelector("small")?.textContent).toBe("PDF");
			pill.click();
			await flush();
			view.update();

			expect(store.state.mode).toBe("report");
			expect(store.state.activeReportSlug).toBe("doc:surfaces/marketing/reports/q3-deck.pdf");
			const card = view.el.querySelector<HTMLElement>(
				'.studio-pdf-card[data-file="surfaces/marketing/reports/q3-deck.pdf"]',
			)!;
			expect(card).not.toBeNull();
			await vi.waitFor(() =>
				expect(card.querySelector(".pdf-view > iframe")?.getAttribute("src")).toBe("./pdf-preview/"),
			);
			expect(card.querySelector('a[download="q3-deck.pdf"]')?.getAttribute("href")).toBe("blob:q3-deck");
			expect(view.el.querySelector(".surface-drawer-deliverable")?.classList.contains("is-open")).toBe(true);

			const dedicated = new SurfaceReportView({
				store,
				surface: studio,
				signal: new AbortController().signal,
				baseFiles: {},
				timeSlice: false,
			});
			store.setMode("compare");
			dedicated.update();
			expect(dedicated.el.querySelector(".studio-compare-card")?.textContent).toContain("Q3 deck");
			expect(dedicated.el.querySelector(".studio-compare-card")?.textContent).toContain("Added");
			dedicated.dispose();

			view.dispose();
			await vi.waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith("blob:q3-deck"));
			store.dispose();
		} finally {
			Reflect.deleteProperty(URL, "createObjectURL");
			Reflect.deleteProperty(URL, "revokeObjectURL");
		}
	});

	it("keeps Markdown fallback items alongside PDFs unless structured reports or HTML exist", async () => {
		const reportSurface = summary({
			id: "22222222-2222-4222-8222-222222222263",
			slug: "research",
			title: "Research",
			archetype: "studio",
			kind: "report",
			icon: "doc",
			sourceKind: "folder",
			repositoryKey: null,
			folderRoot: "surfaces/research",
			siteSlug: null,
			liveUrl: null,
			activeSessionCount: 1,
			pendingChangeCount: 1,
		});
		const basePdfRef = {
			manifestSha256: "c".repeat(64),
			fileSha256: "d".repeat(64),
			bytes: 2048,
			mediaType: "application/pdf",
		};
		const stagedPdfRef = {
			manifestSha256: "e".repeat(64),
			fileSha256: "f".repeat(64),
			bytes: 3072,
			mediaType: "application/pdf",
		};
		const mdAndPdfChange = change(CHANGES[0], 1, "staged", {
			surfaceId: reportSurface.id,
			sessionId: SESSION,
			title: "Notes and appendix",
			summary: "Updates memo and attaches appendix PDF.",
			kind: "folder_patch",
			affectedPaths: ["notes/memo.md", "appendix.pdf"],
			patchManifest: [
				{ op: "write_text", path: "notes/memo.md", content: "# Field Memo\n\nKey findings." },
				{ op: "write_file", path: "appendix.pdf", file: stagedPdfRef },
			],
		});
		const sess = session([], {
			id: SESSION,
			surfaceId: reportSurface.id,
			title: "Analyst",
			changes: [mdAndPdfChange],
			openChangeCount: 1,
		});
		const createObjectURL = vi.fn(() => "blob:appendix");
		const revokeObjectURL = vi.fn();
		Object.assign(URL, { createObjectURL, revokeObjectURL });
		try {
			const store = storeWith(
				fakeClient({
					listSurfaces: vi.fn(async () => [reportSurface]),
					getSurfaceWorkspace: vi.fn(async () => workspace([sess], { surface: reportSurface })),
				}),
				{
					loadCloudFiles: vi.fn(async () =>
						folderContents(
							{ "surfaces/research/notes/memo.md": "# Field Memo\n\nOld findings." },
							{ "surfaces/research/appendix.pdf": basePdfRef },
						),
					),
					readCloudBinary: vi.fn(async () => new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])),
				},
			);
			await store.load();
			await store.openSurface(reportSurface.slug);
			store.openDrawer(reportSurface.id, SESSION);
			const reportView = new SurfaceReportView({
				store,
				surface: reportSurface,
				signal: new AbortController().signal,
				baseFiles: { "surfaces/research/notes/memo.md": "# Field Memo\n\nOld findings." },
				timeSlice: false,
			});
			reportView.update();
			const switcherLabels = [...reportView.el.querySelectorAll(".report-switcher button")].map((b) =>
				b.textContent?.trim(),
			);
			expect(switcherLabels).toEqual(["Field Memo", "Appendix"]);

			store.setMode("compare");
			reportView.update();
			const compareCards = [...reportView.el.querySelectorAll(".studio-compare-card")].map(
				(c) => c.textContent ?? "",
			);
			expect(compareCards).toHaveLength(2);
			expect(compareCards.some((text) => text.includes("Appendix"))).toBe(true);
			expect(compareCards.some((text) => text.includes("Field Memo"))).toBe(true);
			reportView.dispose();
			store.dispose();

			const structuredStore = storeWith(
				fakeClient({
					listSurfaces: vi.fn(async () => [reportSurface]),
					getSurfaceWorkspace: vi.fn(async () => workspace([], { surface: reportSurface })),
				}),
				{
					loadCloudFiles: vi.fn(async () =>
						folderContents(
							{
								"surfaces/research/notes/memo.md": "# Scratchpad",
								"surfaces/research/reports/q4.report.json": JSON.stringify({
									headline: "Q4 Outlook",
									sections: [{ heading: "Summary", body: "Growth holds steady." }],
								}),
							},
							{ "surfaces/research/appendix.pdf": basePdfRef },
						),
					),
					readCloudBinary: vi.fn(async () => new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])),
				},
			);
			await structuredStore.load();
			await structuredStore.openSurface(reportSurface.slug);
			const structuredView = new SurfaceReportView({
				store: structuredStore,
				surface: reportSurface,
				signal: new AbortController().signal,
				baseFiles: {
					"surfaces/research/notes/memo.md": "# Scratchpad",
					"surfaces/research/reports/q4.report.json": JSON.stringify({
						headline: "Q4 Outlook",
						sections: [{ heading: "Summary", body: "Growth holds steady." }],
					}),
				},
				timeSlice: false,
			});
			structuredView.update();
			const structuredLabels = [...structuredView.el.querySelectorAll(".report-switcher button")].map((b) =>
				b.textContent?.trim(),
			);
			expect(structuredLabels).toEqual(["Q4 Outlook", "Appendix"]);
			structuredView.dispose();
			structuredStore.dispose();
		} finally {
			Reflect.deleteProperty(URL, "createObjectURL");
			Reflect.deleteProperty(URL, "revokeObjectURL");
		}
	});
});

describe("removing a session from the Sessions list", () => {
	afterEach(async () => {
		openMenu()?.close();
		await new Promise((resolve) => setTimeout(resolve, 0));
	});

	it("removes a finished routine at once and asks first for one that is working on a change", async () => {
		const routine = session([], {
			id: "33333333-3333-4333-8333-333333333351",
			title: "Co-Founder Pulse",
			state: "ready",
		});
		const working = session(["staged"], {
			id: "33333333-3333-4333-8333-333333333352",
			title: "Add the wordmark",
			state: "running",
		});
		const kept = session(["staged"], {
			id: "33333333-3333-4333-8333-333333333353",
			title: "Kept proposal",
			state: "ready",
		});
		let active = [routine, working, kept];
		const discardSurfaceSession = vi.fn(async (sessionId: string) => {
			const ended = active.find((item) => item.id === sessionId)!;
			active = active.filter((item) => item.id !== sessionId);
			return {
				...ended,
				state: "discarded" as const,
				changes: ended.changes.map((item) => ({ ...item, status: "discarded" as const })),
			};
		});
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [summary()]),
				getSurfaceWorkspace: vi.fn(async () => workspace(active)),
				discardSurfaceSession,
			}),
		);
		await store.load();
		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "website");
		document.body.append(view.el);
		await flush();
		view.update();

		const card = (id: string) => view.el.querySelector<HTMLElement>(`.surface-session-row[data-session="${id}"]`);
		const writeText = vi.fn(async () => undefined);
		Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
		card(routine.id)!.dispatchEvent(
			new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }),
		);
		const copyRow = [...document.querySelectorAll<HTMLElement>(".context-menu-item")].find(
			(item) => item.textContent?.trim() === "Copy ID",
		)!;
		expect(copyRow).toBeDefined();
		copyRow.click();
		await flush();
		expect(writeText).toHaveBeenCalledWith(routine.id);

		const chooseRemove = async (id: string) => {
			card(id)!.dispatchEvent(
				new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }),
			);
			const row = [...document.querySelectorAll<HTMLElement>(".context-menu-item")].find(
				(item) => item.textContent?.trim() === "Remove",
			)!;
			expect(row.classList.contains("danger")).toBe(true);
			row.click();
			await flush();
		};
		const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
		const dialogButton = (label: string) =>
			[...dialog()!.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === label)!;

		await chooseRemove(routine.id);
		expect(dialog()).toBeNull();
		expect(discardSurfaceSession).toHaveBeenCalledWith(routine.id);
		view.update();
		expect(card(routine.id)).toBeNull();

		await chooseRemove(working.id);
		expect(dialog()?.querySelector("p")?.textContent).toBe(
			"Remove Add the wordmark? The agent stops and its unapproved changes are dropped.",
		);
		dialogButton("Cancel").click();
		await flush();
		expect(discardSurfaceSession).toHaveBeenCalledTimes(1);
		expect(card(working.id)).not.toBeNull();

		await chooseRemove(working.id);
		expect(dialogButton("Remove").classList.contains("btn-danger")).toBe(true);
		dialogButton("Remove").click();
		await flush();
		view.update();
		expect(discardSurfaceSession).toHaveBeenLastCalledWith(working.id);
		expect(card(working.id)).toBeNull();
		expect(card(kept.id)).not.toBeNull();
		view.dispose();
		store.dispose();
	});

	it("replies to a plain session without a Change button, forwards the changeId via Change on an option, and omits it on an exploration variant without a staged change", async () => {
		const explorationId = "88888888-8888-4888-8888-888888888891";
		const emptyVariantId = "33333333-3333-4333-8333-333333333392";
		const optionSessionId = "33333333-3333-4333-8333-333333333393";
		const targetedSession = session(["staged", "staged"], {
			id: SESSION,
			changes: [
				change(CHANGES[0], 1, "staged", { title: "Hero direction" }),
				change(CHANGES[1], 2, "staged", { title: "Pricing section" }),
			],
		});
		const optionSession = session(["staged", "staged"], {
			id: optionSessionId,
			changes: [
				change(CHANGES[0], 1, "staged", {
					title: "Stille ritual",
					optionGroupKey: "homepage-direction",
					optionGroupTitle: "Forside",
				}),
				change(CHANGES[1], 2, "staged", {
					title: "Appen først",
					optionGroupKey: "homepage-direction",
					optionGroupTitle: "Forside",
				}),
			],
		});
		const variantWithChange = session(["staged"], {
			id: "33333333-3333-4333-8333-333333333391",
			explorationId,
			explorationVariantLabel: "Aftenlys",
			changes: [change(CHANGES[0], 1, "staged", { title: "Aftenlys hero" })],
		});
		const variantWithoutChange = session([], {
			id: emptyVariantId,
			explorationId,
			explorationVariantLabel: "Varmt studie",
			changes: [],
		});
		const replySurfaceSession = vi.fn(async (sessionId: string) =>
			sessionId === emptyVariantId
				? variantWithoutChange
				: sessionId === optionSessionId
					? optionSession
					: targetedSession,
		);
		const client = fakeClient({
			getSurfaceWorkspace: vi.fn(async () =>
				workspace([targetedSession, optionSession, variantWithChange, variantWithoutChange], {
					explorations: [
						{
							id: explorationId,
							surfaceId: SURFACE,
							title: "Forsidens udtryk",
							status: "open",
							chosenSessionId: null,
							variantSessionIds: [variantWithChange.id, variantWithoutChange.id],
							createdAt: "2026-11-21T10:00:00.000Z",
							resolvedAt: null,
						},
					],
				}),
			),
			replySurfaceSession,
		});
		const store = storeWith(client);
		await store.load();
		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "website");
		document.body.append(view.el);
		await flush();

		store.openDrawer(SURFACE, SESSION);
		view.update();
		const drawer = view.el.querySelector(".surface-drawer")!;
		expect(drawer.querySelector('[data-act="quote-change"]')).toBeNull();
		const input = drawer.querySelector<HTMLInputElement>(".surface-drawer-input")!;
		input.value = "Gør prisen strammere";
		drawer
			.querySelector<HTMLFormElement>(".surface-drawer-foot")!
			.dispatchEvent(new Event("submit", { cancelable: true }));
		await flush();
		expect(replySurfaceSession).toHaveBeenCalledTimes(1);
		expect(replySurfaceSession.mock.calls[0]).toEqual([SESSION, "Gør prisen strammere"]);

		store.openDrawer(SURFACE, optionSessionId);
		view.update();
		drawer
			.querySelector<HTMLButtonElement>(
				`[data-act="quote-change"][data-session="${optionSessionId}"][data-change="${CHANGES[0]}"]`,
			)!
			.click();
		view.update();
		input.value = "Gør overskriften mørkere";
		drawer
			.querySelector<HTMLFormElement>(".surface-drawer-foot")!
			.dispatchEvent(new Event("submit", { cancelable: true }));
		await flush();
		expect(replySurfaceSession).toHaveBeenNthCalledWith(
			2,
			optionSessionId,
			"Re: [Stille ritual]\nGør overskriften mørkere",
			true,
			undefined,
			CHANGES[0],
		);

		store.openExplorationDrawer(SURFACE, explorationId);
		view.update();
		drawer.querySelector<HTMLButtonElement>(`[data-act="pick-variant"][data-session="${emptyVariantId}"]`)!.click();
		await flush();
		view.update();
		const variantQuote = drawer.querySelector<HTMLButtonElement>(
			`[data-act="quote-change"][data-session="${emptyVariantId}"]`,
		)!;
		expect(variantQuote.getAttribute("data-change")).toBeNull();
		variantQuote.click();
		view.update();
		input.value = "Start i en roligere retning";
		drawer
			.querySelector<HTMLFormElement>(".surface-drawer-foot")!
			.dispatchEvent(new Event("submit", { cancelable: true }));
		await flush();
		expect(replySurfaceSession).toHaveBeenNthCalledWith(
			3,
			emptyVariantId,
			"Re: [Varmt studie]\nStart i en roligere retning",
		);
		view.dispose();
		store.dispose();
	});

	it("shows the primary preview door instead of the live mount when mode stayed on report or compare from another surface", async () => {
		const ready = previewFrame({
			previewId: PREVIEW_IDS[0],
			toggledChangeIds: [CHANGES[0], CHANGES[1]],
		});
		const ws = workspace([session(["staged", "staged"])], {
			previewState: { surfaceId: SURFACE, mode: "single", primary: ready, compareFrames: [] },
		});
		const store = storeWith(fakeClient({ getSurfaceWorkspace: vi.fn(async () => ws) }));
		await store.load();
		store.setMode("report");
		const mounted = document.createElement("div");
		mounted.className = "real-site-view";
		const mount = vi.fn(() => ({ el: mounted, update: () => undefined, dispose: () => undefined }));
		const view = new SurfaceView({ store, mount, openMigration: () => undefined }, "website");
		document.body.append(view.el);
		await flush();
		view.update();

		expect(mount).not.toHaveBeenCalled();
		expect(view.el.querySelectorAll("iframe.surface-frame")).toHaveLength(1);
		expect(view.el.querySelector(".surface-notch-label")?.textContent).toBe("Preview");

		store.setMode("compare");
		view.update();
		expect(mount).not.toHaveBeenCalled();
		expect(view.el.querySelectorAll("iframe.surface-frame")).toHaveLength(1);
		view.dispose();
		store.dispose();
	});

	it("holds the loading skeleton instead of flashing the live mount while syncing a live_baseline workspace whose open session has staged changes", async () => {
		let resolvePreview!: (value: SurfaceWorkspace["previewState"]) => void;
		const setPreviewSelection = vi.fn(
			() =>
				new Promise<SurfaceWorkspace["previewState"]>((resolve) => {
					resolvePreview = resolve;
				}),
		);
		const store = storeWith(
			fakeClient({
				getSurfaceWorkspace: vi.fn(async () => workspace([session(["staged", "staged"])])),
				setPreviewSelection,
			}),
		);
		await store.load();
		store.openDrawer(SURFACE, SESSION);
		const mounted = document.createElement("div");
		mounted.className = "real-site-view";
		const mount = vi.fn(() => ({ el: mounted, update: () => undefined, dispose: () => undefined }));
		const view = new SurfaceView({ store, mount, openMigration: () => undefined }, "website");
		document.body.append(view.el);
		await flush();
		view.update();

		await vi.waitFor(() => expect(setPreviewSelection).toHaveBeenCalledTimes(1));
		view.update();
		expect(mount).not.toHaveBeenCalled();
		expect(view.el.querySelector(".skeleton-surface")).not.toBeNull();

		resolvePreview({
			surfaceId: SURFACE,
			mode: "single",
			primary: previewFrame({
				previewId: PREVIEW_IDS[0],
				toggledChangeIds: [CHANGES[0], CHANGES[1]],
			}),
			compareFrames: [],
		});
		await flush();
		view.update();

		expect(mount).not.toHaveBeenCalled();
		expect(view.el.querySelector(".skeleton-surface")).toBeNull();
		expect(view.el.querySelectorAll("iframe.surface-frame")).toHaveLength(1);
		view.dispose();
		store.dispose();
	});

	it("skips the deferred skeleton flash when returning to a surface whose workspace is warm and supports park()/activate()", async () => {
		const inbox = summary({
			id: "22222222-2222-4222-8222-222222222245",
			slug: "inbox",
			title: "Inbox",
			archetype: "ops",
			icon: "mail",
			siteSlug: null,
			liveUrl: null,
		});
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [inbox]),
				getSurfaceWorkspace: vi.fn(async () => workspace([], { surface: inbox })),
			}),
		);
		await store.load();
		await store.openSurface("inbox");

		const mounted = document.createElement("div");
		mounted.className = "warm-inbox-mount";
		const mountUpdate = vi.fn();
		const mountDispose = vi.fn();
		const mount = vi.fn(() => ({ el: mounted, update: mountUpdate, dispose: mountDispose }));
		const view = new SurfaceView({ store, mount, openMigration: () => undefined }, "inbox");
		document.body.append(view.el);
		view.update();

		expect(view.el.querySelector(".skeleton-surface")).toBeNull();
		expect(mount).toHaveBeenCalledTimes(1);
		expect(view.el.querySelector(".warm-inbox-mount")).toBe(mounted);

		view.park();
		const updatesWhileParked = mountUpdate.mock.calls.length;
		view.update();
		expect(mountUpdate).toHaveBeenCalledTimes(updatesWhileParked);
		expect(mountDispose).not.toHaveBeenCalled();

		view.activate();
		expect(mountUpdate.mock.calls.length).toBeGreaterThan(updatesWhileParked);
		expect(view.el.querySelector(".warm-inbox-mount")).toBe(mounted);

		view.dispose();
		expect(mountDispose).toHaveBeenCalledTimes(1);
		store.dispose();
	});

	it("reconciles SurfaceSessionDrawer thread turns in place so earlier turns keep DOM identity during streaming", async () => {
		const firstMsg = sessionMessage(MESSAGE_IDS[0], "session", "First **completed** reply");
		const streamingMsg = sessionMessage(MESSAGE_IDS[1], "session", "Streaming chunk 1");
		let currentMessages = [firstMsg, streamingMsg];
		const baseSession = session([], { state: "running", messages: currentMessages });
		const store = storeWith(
			fakeClient({
				getSurfaceWorkspace: vi.fn(async () => workspace([{ ...baseSession, messages: currentMessages }])),
			}),
		);
		await store.load();
		await store.openSurface("website");
		store.openDrawer(SURFACE, SESSION);

		const stop = new AbortController();
		const drawer = new SurfaceSessionDrawer(store, stop.signal);
		document.body.append(drawer.el);
		drawer.update(store.state.surfaces[0]);

		const initialRows = [...drawer.el.querySelectorAll<HTMLElement>(".surface-drawer-body > *")];
		const initialHeadBtn = drawer.el.querySelector(".surface-drawer-head .surface-drawer-back");
		expect(initialRows).toHaveLength(2);
		expect(initialRows[0]!.textContent).toContain("First completed reply");
		expect(initialRows[1]!.textContent).toContain("Streaming chunk 1");

		currentMessages = [firstMsg, sessionMessage(MESSAGE_IDS[1], "session", "Streaming chunk 1 + chunk 2")];
		await store.refreshWorkspace(SURFACE);
		drawer.update(store.state.surfaces[0]);

		const nextRows = [...drawer.el.querySelectorAll<HTMLElement>(".surface-drawer-body > *")];
		expect(nextRows).toHaveLength(2);
		expect(nextRows[0]).toBe(initialRows[0]);
		expect(drawer.el.querySelector(".surface-drawer-head .surface-drawer-back")).toBe(initialHeadBtn);
		expect(nextRows[1]!.textContent).toContain("Streaming chunk 1 + chunk 2");

		stop.abort();
		store.dispose();
	});

	it("revives figure canvases inside a parked SurfaceView when reattached and activated", async () => {
		const disposeFigure = vi.fn();
		const mountFigure = stubFigureMotion(disposeFigure);
		try {
			const inbox = summary({
				id: "22222222-2222-4222-8222-222222222249",
				slug: "inbox",
				title: "Inbox",
				archetype: "ops",
				icon: "mail",
				siteSlug: null,
				liveUrl: null,
			});
			const store = storeWith(
				fakeClient({
					listSurfaces: vi.fn(async () => [inbox]),
					getSurfaceWorkspace: vi.fn(async () => workspace([], { surface: inbox })),
				}),
			);
			await store.load();
			await store.openSurface("inbox");

			const figure = figureElement("crown", "#fcb51b", { size: 40, still: true });
			const mounted = document.createElement("div");
			mounted.append(figure);
			const mount = vi.fn(() => ({ el: mounted, update: vi.fn(), dispose: vi.fn() }));
			const view = new SurfaceView({ store, mount, openMigration: () => undefined }, "inbox");
			document.body.append(view.el);
			view.update();
			await flush();
			expect(mountFigure).toHaveBeenCalledTimes(1);
			expect(figure.dataset.figureDisposed).toBeUndefined();

			view.park();
			view.el.remove();
			await flush();
			expect(disposeFigure).toHaveBeenCalledTimes(1);
			expect(figure.dataset.figureDisposed).toBe("true");

			view.activate();
			document.body.append(view.el);
			view.update();
			expect(mountFigure).toHaveBeenCalledTimes(2);
			expect(figure.dataset.figureDisposed).toBeUndefined();

			view.dispose();
			store.dispose();
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("reloads a detached warm preview SurfaceView with a fresh pass instead of showing a blank frame", async () => {
		let mintCount = 0;
		const mintPreviewPass = vi.fn(async (previewId: string) => {
			mintCount += 1;
			return {
				previewId,
				doorActionUrl: `https://thetaband--p0.qorpera.site/__qorpera/member`,
				memberPass: `${VALID_PASS.slice(0, -1)}${mintCount}`,
			};
		});
		const ws = () =>
			workspace([session(["staged"])], {
				previewState: {
					surfaceId: SURFACE,
					mode: "single",
					primary: previewFrame({
						previewId: PREVIEW_IDS[0],
						doorActionUrl: "https://thetaband--p0.qorpera.site/__qorpera/member",
						memberPass: null,
					}),
					compareFrames: [],
				},
			});
		const store = storeWith(fakeClient({ getSurfaceWorkspace: vi.fn(async () => ws()), mintPreviewPass }));
		await store.load();
		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "website");
		const unsub = store.store.subscribe(() => view.update());
		document.body.append(view.el);
		await flush();
		view.update();

		expect(mintPreviewPass).toHaveBeenCalledTimes(1);
		const firstFrame = view.el.querySelector<HTMLIFrameElement>("iframe.is-staging")!;
		expect(firstFrame).not.toBeNull();
		const firstPosted = spyFrameMessages(firstFrame);
		sendFromFrame(firstFrame, { type: SITE_DOOR_READY });
		expect(firstPosted[0]?.message).toMatchObject({ type: SITE_DOOR_PASS, pass: `${VALID_PASS.slice(0, -1)}1` });
		sendFromFrame(firstFrame, { type: SITE_DOOR_SHOWN });
		expect(view.el.querySelector("iframe.is-shown")).toBe(firstFrame);
		expect(view.el.querySelector<HTMLElement>(".surface-frame.is-waiting")?.hidden).toBe(true);

		view.park();
		view.el.remove();

		document.body.append(view.el);
		expect(view.el.querySelector("iframe.is-shown")).toBeNull();
		view.activate();
		expect(view.el.querySelector("iframe.is-shown")).toBeNull();
		expect(view.el.querySelector<HTMLElement>(".surface-frame.is-waiting")?.hidden).toBe(false);
		await flush();
		view.update();

		expect(mintPreviewPass).toHaveBeenCalledTimes(2);
		const secondFrame = view.el.querySelector<HTMLIFrameElement>("iframe.is-staging")!;
		expect(secondFrame).not.toBeNull();
		expect(secondFrame).not.toBe(firstFrame);
		const secondPosted = spyFrameMessages(secondFrame);
		sendFromFrame(secondFrame, { type: SITE_DOOR_READY });
		expect(secondPosted[0]?.message).toMatchObject({ type: SITE_DOOR_PASS, pass: `${VALID_PASS.slice(0, -1)}2` });
		sendFromFrame(secondFrame, { type: SITE_DOOR_SHOWN });
		expect(view.el.querySelector("iframe.is-shown")).toBe(secondFrame);
		expect(view.el.querySelector<HTMLElement>(".surface-frame.is-waiting")?.hidden).toBe(true);

		unsub();
		view.dispose();
		store.dispose();
	});

	it("ignores null-source messages while detached and recovers on rapid mid-handshake re-activation", async () => {
		let mintCount = 0;
		const mintPreviewPass = vi.fn(async (previewId: string) => {
			mintCount += 1;
			return {
				previewId,
				doorActionUrl: "https://thetaband--p0.qorpera.site/__qorpera/member",
				memberPass: `${VALID_PASS.slice(0, -1)}${mintCount}`,
			};
		});
		const ws = () =>
			workspace([session(["staged"])], {
				previewState: {
					surfaceId: SURFACE,
					mode: "single",
					primary: previewFrame({
						previewId: PREVIEW_IDS[0],
						doorActionUrl: "https://thetaband--p0.qorpera.site/__qorpera/member",
						memberPass: null,
					}),
					compareFrames: [],
				},
			});
		const store = storeWith(fakeClient({ getSurfaceWorkspace: vi.fn(async () => ws()), mintPreviewPass }));
		await store.load();
		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "website");
		const unsub = store.store.subscribe(() => view.update());
		document.body.append(view.el);
		await flush();
		view.update();

		const firstFrame = view.el.querySelector<HTMLIFrameElement>("iframe.is-staging")!;
		spyFrameMessages(firstFrame);
		sendFromFrame(firstFrame, { type: SITE_DOOR_READY });

		view.park();
		view.el.remove();
		const nullEvent = new MessageEvent("message", { data: { type: SITE_DOOR_SHOWN }, origin: location.origin });
		Object.defineProperty(nullEvent, "source", { value: null });
		window.dispatchEvent(nullEvent);
		expect(view.el.querySelector("iframe.is-shown")).toBeNull();

		document.body.append(view.el);
		view.activate();
		await flush();
		view.update();

		expect(mintPreviewPass).toHaveBeenCalledTimes(2);
		const recovered = view.el.querySelector<HTMLIFrameElement>("iframe.is-staging")!;
		expect(recovered).not.toBeNull();
		const posted = spyFrameMessages(recovered);
		sendFromFrame(recovered, { type: SITE_DOOR_READY });
		expect(posted[0]?.message).toMatchObject({ type: SITE_DOOR_PASS, pass: `${VALID_PASS.slice(0, -1)}2` });
		sendFromFrame(recovered, { type: SITE_DOOR_SHOWN });
		expect(view.el.querySelector("iframe.is-shown")).toBe(recovered);

		unsub();
		view.dispose();
		store.dispose();
	});

	it("recovers SurfaceDoorStage when an active or sent staging door reloads and ignores stale remint failures", async () => {
		const consumed = new Set<string>();
		const remints: { previewId: string; stalePass?: string }[] = [];
		const remintDeferreds: ReturnType<typeof deferred<boolean>>[] = [];
		const controller = new AbortController();
		const stage = new SurfaceDoorStage(controller.signal, {
			isPassUsable: (_previewId, pass) => !consumed.has(pass),
			onPassSent: (_previewId, pass) => consumed.add(pass),
			onNeedFreshPass: (previewId, stalePass) => {
				remints.push({ previewId, stalePass });
				const d = deferred<boolean>();
				remintDeferreds.push(d);
				return d.promise;
			},
		});
		document.body.append(stage.el);

		const pass1 = VALID_PASS;
		const pass2 = `${VALID_PASS.slice(0, -1)}2`;
		const pass3 = `${VALID_PASS.slice(0, -1)}3`;
		stage.sync(previewFrame({ previewId: PREVIEW_IDS[0], memberPass: pass1 }), "Preview");
		const first = stage.el.querySelector<HTMLIFrameElement>("iframe.is-staging")!;
		spyFrameMessages(first);
		sendFromFrame(first, { type: SITE_DOOR_READY });
		sendFromFrame(first, { type: SITE_DOOR_SHOWN });
		expect(stage.el.querySelector("iframe.is-shown")).toBe(first);

		sendFromFrame(first, { type: SITE_DOOR_READY });
		expect(stage.el.querySelector("iframe.is-shown")).toBeNull();
		expect(stage.el.querySelector<HTMLElement>(".surface-frame.is-waiting")?.hidden).toBe(false);
		expect(remints).toHaveLength(1);
		expect(remints[0]).toEqual({ previewId: PREVIEW_IDS[0], stalePass: pass1 });

		stage.resetRetryState();
		stage.sync(previewFrame({ previewId: PREVIEW_IDS[0], memberPass: null }), "Preview");
		expect(remints).toHaveLength(2);
		remintDeferreds[0]!.resolve(false);
		await Promise.resolve();
		await Promise.resolve();
		expect(stage.el.querySelector(".surface-frame.is-waiting .surface-state.is-failed")).toBeNull();

		remintDeferreds[1]!.resolve(true);
		stage.sync(previewFrame({ previewId: PREVIEW_IDS[0], memberPass: pass2 }), "Preview");
		const second = stage.el.querySelector<HTMLIFrameElement>("iframe.is-staging")!;
		stage.el.remove();
		const nullReady = new MessageEvent("message", { data: { type: SITE_DOOR_READY }, origin: location.origin });
		Object.defineProperty(nullReady, "source", { value: null });
		window.dispatchEvent(nullReady);
		expect(consumed.has(pass2)).toBe(false);
		document.body.append(stage.el);
		spyFrameMessages(second);
		sendFromFrame(second, { type: SITE_DOOR_READY });
		sendFromFrame(second, { type: SITE_DOOR_READY });
		expect(stage.el.querySelector("iframe.is-staging")).toBeNull();
		expect(remints).toHaveLength(3);

		stage.sync(previewFrame({ previewId: PREVIEW_IDS[0], memberPass: pass3 }), "Preview");
		const third = stage.el.querySelector<HTMLIFrameElement>("iframe.is-staging")!;
		const thirdPosted = spyFrameMessages(third);
		sendFromFrame(third, { type: SITE_DOOR_READY });
		expect(thirdPosted[0]?.message).toMatchObject({ type: SITE_DOOR_PASS, pass: pass3 });
		sendFromFrame(third, { type: SITE_DOOR_SHOWN });
		expect(stage.el.querySelector("iframe.is-shown")).toBe(third);

		controller.abort();
	});

	it("prevents an earlier openSurface call from clobbering activeSurfaceId after switching away", async () => {
		const enabled = deferred<boolean>();
		const web = summary({ id: SURFACE, slug: "website", title: "Website" });
		const app = summary({ id: "22222222-2222-4222-8222-222222222223", slug: "web-app", title: "Web App" });
		const getSurfaceWorkspace = vi.fn(async (id: string) => workspace([], { surface: id === app.id ? app : web }));
		const store = storeWith(
			fakeClient({
				isSurfacesEnabled: vi.fn(() => enabled.promise),
				listSurfaces: vi.fn(async () => [web, app]),
				getSurfaceWorkspace,
			}),
		);

		const firstOpen = store.openSurface("website");
		const secondOpen = store.openSurface("web-app");
		enabled.resolve(true);
		await Promise.all([firstOpen, secondOpen]);

		expect(store.isActiveSurface(app.id)).toBe(true);
		expect(store.isActiveSurface(web.id)).toBe(false);
		expect(getSurfaceWorkspace).toHaveBeenCalledTimes(1);
		expect(getSurfaceWorkspace).toHaveBeenCalledWith(app.id, expect.any(AbortSignal));
		store.dispose();
	});

	it("switches layered SurfaceDoorStage previews in place for css, dom, and reload without remounting the door frame", () => {
		const consumed = new Set<string>();
		const metrics: SurfaceProjectionMetric[] = [];
		const onShownChange = vi.fn();
		const controller = new AbortController();
		const stage = new SurfaceDoorStage(controller.signal, {
			isPassUsable: (_previewId, pass) => !consumed.has(pass),
			onPassSent: (_previewId, pass) => consumed.add(pass),
			onShownChange,
			onProjectionMetric: (metric) => metrics.push(metric),
		});
		document.body.append(stage.el);

		const slotAction = "https://thetaband--p0.qorpera.site/__qorpera/member";
		const pass1 = VALID_PASS;
		const pass2 = `${VALID_PASS.slice(0, -1)}2`;
		const pass3 = `${VALID_PASS.slice(0, -1)}3`;
		const pass4 = `${VALID_PASS.slice(0, -1)}4`;

		stage.sync(
			previewFrame({ previewId: PREVIEW_IDS[0], doorActionUrl: slotAction, memberPass: pass1, activeRoute: "/" }),
			"Preview v1",
		);
		const doorIframe = stage.el.querySelector<HTMLIFrameElement>("iframe.is-staging")!;
		const posted = spyFrameMessages(doorIframe);
		sendFromFrame(doorIframe, { type: SITE_DOOR_READY });
		sendFromFrame(doorIframe, { type: SITE_DOOR_SHOWN, layered: true });
		expect([...stage.el.querySelectorAll("iframe.surface-frame")]).toEqual([doorIframe]);
		expect(stage.lastMetric?.mode).toBe("door");
		expect(stage.el.dataset.projectionMode).toBe("door");
		posted.length = 0;

		stage.sync(
			previewFrame({ previewId: PREVIEW_IDS[1], doorActionUrl: slotAction, memberPass: pass2, activeRoute: "/" }),
			"Preview v2",
		);
		expect([...stage.el.querySelectorAll("iframe.surface-frame")]).toEqual([doorIframe]);
		expect(consumed.has(pass2)).toBe(true);
		expect(posted).toEqual([
			{
				message: { type: PREVIEW_SWITCH_MESSAGE, id: 1, pass: pass2, path: "/" },
				origin: location.origin,
			},
		]);

		stage.sync(
			previewFrame({ previewId: PREVIEW_IDS[1], doorActionUrl: slotAction, memberPass: null, activeRoute: "/" }),
			"Preview v2",
		);
		expect([...stage.el.querySelectorAll("iframe.surface-frame")]).toEqual([doorIframe]);

		sendFromFrame(doorIframe, {
			type: PREVIEW_SWITCHED_MESSAGE,
			id: 1,
			ok: true,
			mode: "css",
			elapsedMs: 9,
			serverMs: 3,
			transferBytes: 512,
			changedFiles: 1,
			totalFiles: 14,
			preservedState: true,
		});
		expect([...stage.el.querySelectorAll("iframe.surface-frame")]).toEqual([doorIframe]);
		expect(doorIframe.title).toBe("Preview v2");
		expect(stage.lastMetric).toMatchObject({
			previewId: PREVIEW_IDS[1],
			mode: "css",
			elapsedMs: 9,
			serverMs: 3,
			transferBytes: 512,
			changedFiles: 1,
			totalFiles: 14,
			preservedState: true,
			fallback: false,
		});
		expect(stage.el.dataset.projectionMode).toBe("css");
		expect(stage.el.dataset.projectionBytes).toBe("512");

		const preview3 = "77777777-7777-4777-8777-777777777773";
		stage.sync(
			previewFrame({ previewId: preview3, doorActionUrl: slotAction, memberPass: pass3, activeRoute: "/" }),
			"Preview v3",
		);
		expect(posted.at(-1)?.message).toEqual({ type: PREVIEW_SWITCH_MESSAGE, id: 2, pass: pass3, path: "/" });
		sendFromFrame(doorIframe, {
			type: PREVIEW_SWITCHED_MESSAGE,
			id: 2,
			ok: true,
			mode: "dom",
			elapsedMs: 14,
			transferBytes: 1840,
			changedFiles: 2,
			preservedState: true,
		});
		expect([...stage.el.querySelectorAll("iframe.surface-frame")]).toEqual([doorIframe]);
		expect(stage.lastMetric?.mode).toBe("dom");
		expect(stage.lastMetric?.preservedState).toBe(true);

		const preview4 = "77777777-7777-4777-8777-777777777774";
		stage.sync(
			previewFrame({ previewId: preview4, doorActionUrl: slotAction, memberPass: pass4, activeRoute: "/pricing" }),
			"Preview v4",
		);
		expect(posted.at(-1)?.message).toEqual({ type: PREVIEW_SWITCH_MESSAGE, id: 3, pass: pass4, path: "/pricing" });
		sendFromFrame(doorIframe, {
			type: PREVIEW_SWITCHED_MESSAGE,
			id: 3,
			ok: true,
			mode: "reload",
			pendingNavigation: true,
			serverMs: 5,
			transferBytes: 160,
			changedFiles: 3,
			totalFiles: 14,
		});
		expect([...stage.el.querySelectorAll("iframe.surface-frame")]).toEqual([doorIframe]);
		expect(stage.lastMetric?.mode).toBe("dom");

		sendFromFrame(doorIframe, { type: SITE_DOOR_SHOWN, layered: true });
		expect([...stage.el.querySelectorAll("iframe.surface-frame")]).toEqual([doorIframe]);
		expect(stage.lastMetric).toMatchObject({
			previewId: preview4,
			path: "/pricing",
			mode: "reload",
			serverMs: 5,
			transferBytes: 160,
			preservedState: false,
			fallback: false,
		});
		expect(metrics.map((item) => item.mode)).toEqual(["door", "css", "dom", "reload"]);
		expect(onShownChange).toHaveBeenCalledTimes(4);
		controller.abort();
	});

	it("falls back to a fresh site-door iframe when a layered preview switch fails or times out", async () => {
		const consumed = new Set<string>();
		const remints: { previewId: string; stalePass?: string }[] = [];
		const controller = new AbortController();
		const stage = new SurfaceDoorStage(controller.signal, {
			switchTimeoutMs: 25,
			isPassUsable: (_previewId, pass) => !consumed.has(pass),
			onPassSent: (_previewId, pass) => consumed.add(pass),
			onNeedFreshPass: (previewId, stalePass) => {
				remints.push({ previewId, stalePass });
				return Promise.resolve(true);
			},
		});
		document.body.append(stage.el);

		const slotAction = "https://thetaband--p0.qorpera.site/__qorpera/member";
		const pass1 = VALID_PASS;
		const pass2 = `${VALID_PASS.slice(0, -1)}2`;
		const pass3 = `${VALID_PASS.slice(0, -1)}3`;
		const pass4 = `${VALID_PASS.slice(0, -1)}4`;
		const pass5 = `${VALID_PASS.slice(0, -1)}5`;

		stage.sync(previewFrame({ previewId: PREVIEW_IDS[0], doorActionUrl: slotAction, memberPass: pass1 }), "v1");
		const first = stage.el.querySelector<HTMLIFrameElement>("iframe.is-staging")!;
		spyFrameMessages(first);
		sendFromFrame(first, { type: SITE_DOOR_READY });
		sendFromFrame(first, { type: SITE_DOOR_SHOWN, layered: true });

		stage.sync(previewFrame({ previewId: PREVIEW_IDS[1], doorActionUrl: slotAction, memberPass: pass2 }), "v2");
		sendFromFrame(first, { type: PREVIEW_SWITCHED_MESSAGE, id: 1, ok: false, error: "http_401" });
		expect(remints).toEqual([{ previewId: PREVIEW_IDS[1], stalePass: pass2 }]);
		expect(stage.el.querySelector("iframe.is-shown")).toBe(first);

		stage.sync(previewFrame({ previewId: PREVIEW_IDS[1], doorActionUrl: slotAction, memberPass: pass3 }), "v2");
		const fallbackFrame = stage.el.querySelector<HTMLIFrameElement>("iframe.is-staging")!;
		expect(fallbackFrame).not.toBeNull();
		expect(fallbackFrame).not.toBe(first);
		const fallbackPosted = spyFrameMessages(fallbackFrame);
		sendFromFrame(fallbackFrame, { type: SITE_DOOR_READY });
		expect(fallbackPosted[0]?.message).toMatchObject({ type: SITE_DOOR_PASS, pass: pass3 });
		sendFromFrame(fallbackFrame, { type: SITE_DOOR_SHOWN, layered: true });
		expect([...stage.el.querySelectorAll("iframe.surface-frame")]).toEqual([fallbackFrame]);
		expect(stage.lastMetric).toMatchObject({ mode: "door", fallback: true });

		const preview3 = "77777777-7777-4777-8777-777777777779";
		stage.sync(previewFrame({ previewId: preview3, doorActionUrl: slotAction, memberPass: pass4 }), "v3");
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(remints).toHaveLength(2);
		expect(remints[1]).toEqual({ previewId: preview3, stalePass: pass4 });

		stage.sync(previewFrame({ previewId: preview3, doorActionUrl: slotAction, memberPass: pass5 }), "v3");
		const recovered = stage.el.querySelector<HTMLIFrameElement>("iframe.is-staging")!;
		expect(recovered).not.toBe(fallbackFrame);
		spyFrameMessages(recovered);
		sendFromFrame(recovered, { type: SITE_DOOR_READY });
		sendFromFrame(recovered, { type: SITE_DOOR_SHOWN });
		expect([...stage.el.querySelectorAll("iframe.surface-frame")]).toEqual([recovered]);
		expect(stage.lastMetric).toMatchObject({ mode: "door", fallback: true });

		controller.abort();
	});

	it("toggles side-by-side exploration compare mode from the drawer exploration card", async () => {
		const expId = "66666666-6666-4666-8666-666666666611";
		const v1 = session(["staged"], {
			id: SESSION,
			explorationId: expId,
			explorationVariantLabel: "Editorial",
		});
		const v2 = session(["staged"], {
			id: "33333333-3333-4333-8333-333333333339",
			explorationId: expId,
			explorationVariantLabel: "Minimal",
			changes: [change(CHANGES[1], 1, "staged", { sessionId: "33333333-3333-4333-8333-333333333339" })],
		});
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [summary()]),
			getSurfaceWorkspace: vi.fn(async () =>
				workspace([v1, v2], {
					explorations: [
						{
							id: expId,
							surfaceId: SURFACE,
							title: "Hero directions",
							status: "open",
							variantSessionIds: [v1.id, v2.id],
							chosenSessionId: null,
							createdAt: "2026-12-11T10:00:00Z",
							resolvedAt: null,
						},
					],
				}),
			),
		});
		const store = storeWith(client);
		await store.load();
		store.openPreviewPanel(SURFACE);
		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "website");
		document.body.append(view.el);
		await flush();
		view.update();

		const compareBtn = view.el.querySelector<HTMLButtonElement>(
			`[data-act="compare-exploration"][data-exploration="${expId}"]`,
		);
		expect(compareBtn).not.toBeNull();
		expect(compareBtn?.textContent).toBe("Compare");

		compareBtn!.click();
		await flush();
		view.update();
		expect(store.state.mode).toBe("compare");
		expect(store.state.compareTargetId).toBe(expId);
		expect(
			view.el.querySelector<HTMLButtonElement>(`[data-act="compare-exploration"][data-exploration="${expId}"]`)
				?.textContent,
		).toBe("Exit compare");

		view.el
			.querySelector<HTMLButtonElement>(`[data-act="compare-exploration"][data-exploration="${expId}"]`)!
			.click();
		await flush();
		view.update();
		expect(store.state.mode).toBe("preview");

		view.dispose();
		store.dispose();
	});

	it("keeps cross-area handoffs out of the session drawer", async () => {
		const site = summary();
		const brand = summary({
			id: "99999999-9999-4999-8999-999999999902",
			slug: "identity",
			title: "Identity",
			archetype: "studio",
		});
		const active = session(["staged"], { id: SESSION, surfaceId: site.id, state: "ready" });
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [site, brand]),
			getSurfaceWorkspace: vi.fn(async () => workspace([active], { surface: site })),
		});
		const store = storeWith(client);
		await store.load();
		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "website");
		document.body.append(view.el);
		await flush();
		store.openDrawer(site.id, active.id);
		await flush();
		view.update();

		expect(view.el.querySelector(".surface-drawer.is-open")).not.toBeNull();
		expect(view.el.querySelector('[data-act="toggle-handoff"], .surface-handoff-form')).toBeNull();
		view.dispose();
		store.dispose();
	});
});
