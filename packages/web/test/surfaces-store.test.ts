import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readSurfaceFolderFiles } from "@qorpera/cloud-client/surface-folder-files";
import { CloudSurfacesError } from "@qorpera/cloud-client/surfaces";
import {
	STUDIO_BINARY_MAX_BYTES,
	type StudioBinaryRef,
	type SurfacePreviewCompositionState,
	type SurfaceSummary,
	type SurfaceWorkspace,
} from "@qorpera/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseRoute, routeHash, surfaceHash } from "../src/app/router.ts";
import { Store } from "../src/app/state.ts";
import { SAMPLE_HEADBAND, SAMPLE_HEADBAND_PATH } from "../src/app/surface-local-sandbox.ts";
import {
	activeTaskSessions,
	approvalOutcome,
	attachSurfaces,
	changeDeliverables,
	clearLocalSandboxCache,
	companyIdentityFiles,
	compiledCompanyIdentity,
	effectiveStudioBaseBinaries,
	effectiveStudioBaseFiles,
	groupSessionChanges,
	isOpenVariant,
	MAX_CACHED_BINARY_BYTES,
	migrationPending,
	normalizeStudioPatchOps,
	PREVIEW_PASS_TTL_MS,
	reportsOwnedBy,
	runningSessionTotal,
	SURFACE_UNDO_MS,
	type SurfacesClient,
	surfaceDocSlug,
	surfaceHasDeliverables,
	surfaceHasReports,
	surfaceReports,
	surfacesDisabledOf,
	surfacesOf,
	synthesizeMigration,
	synthesizeSurfaces,
	unpublishedChanges,
} from "../src/app/surfaces-store.ts";
import { deferred } from "./fixtures.ts";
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

afterEach(() => {
	clearLocalSandboxCache();
	vi.useRealTimers();
});

describe("the surface route", () => {
	it("parses and writes #/c/{id}/s/{slug}", () => {
		const route = parseRoute(`#/c/${COMPANY}/s/website`);
		expect(route).toEqual({ name: "company", profileId: COMPANY, section: "surface", id: "website" });
		expect(routeHash(route)).toBe(surfaceHash(COMPANY, "website"));
	});

	it("falls back to the company's home for a slug that is no surface name", () => {
		expect(parseRoute(`#/c/${COMPANY}/s/Not_A_Slug`)).toEqual({
			name: "company",
			profileId: COMPANY,
			section: "home",
		});
	});
});

describe("synthesized surfaces", () => {
	it("turns live websites into Building and the native pages into Running", () => {
		const surfaces = synthesizeSurfaces({
			companyId: COMPANY,
			sites: [
				{ slug: "thetaband", title: "Thetaband", kind: "files", state: "live", url: "https://a.example" },
				{ slug: "inbox", title: null, kind: "files", state: "live", url: "https://b.example" },
				{ slug: "tool", title: "Tool", kind: "app", state: "live", url: "https://c.example" },
			],
			pages: ["mailbox"],
		});
		expect(surfaces.map((item) => [item.slug, item.group, item.archetype])).toEqual([
			["thetaband", "products", "live_build"],
			["inbox-site", "products", "live_build"],
			["inbox", "operations", "ops"],
			["files", "operations", "ops"],
		]);
		expect(surfaces[0]?.siteSlug).toBe("thetaband");
	});

	it("offers the migration while specialist agents or boards remain", () => {
		expect(migrationPending(synthesizeMigration({ companyId: COMPANY, agents: [], boards: [] }))).toBe(false);
		expect(
			migrationPending(
				synthesizeMigration({ companyId: COMPANY, agents: [], boards: [{ name: "a", title: "A", kit: null }] }),
			),
		).toBe(true);
	});
});

describe("the multi-change lifecycle", () => {
	it("keeps a partly approved session open", () => {
		expect(approvalOutcome(session(["merged", "staged", "staged"]), false)).toBe("open");
	});

	it("holds a fully approved session while its chat is open, and files it in History otherwise", () => {
		expect(approvalOutcome(session(["merged", "merged", "merged"]), true)).toBe("hold");
		expect(approvalOutcome(session(["merged", "merged", "merged"]), false)).toBe("history");
		expect(approvalOutcome(session(["merged"]), false)).toBe("history");
	});
});

describe("SurfacesStore", () => {
	it("treats a session as an option only while its exploration is open, and as a plain session once chosen", async () => {
		const explorationId = "66666666-6666-4666-8666-666666666621";
		const variantA = session(["staged"], {
			id: "33333333-3333-4333-8333-333333333321",
			explorationId,
			explorationVariantLabel: "Calm",
		});
		const variantB = session(["staged"], {
			id: "33333333-3333-4333-8333-333333333322",
			explorationId,
			explorationVariantLabel: "Bold",
		});
		const baseSession = session(["staged"]);
		const exploration = (status: "open" | "chosen") => ({
			id: explorationId,
			surfaceId: SURFACE,
			title: "Hero explorations",
			status,
			chosenSessionId: status === "chosen" ? variantB.id : null,
			variantSessionIds: [variantA.id, variantB.id],
			createdAt: "2026-10-16T09:00:00.000Z",
			resolvedAt: status === "chosen" ? "2026-10-16T09:05:00.000Z" : null,
		});
		let current = workspace([baseSession, variantA, variantB], { explorations: [exploration("open")] });
		const store = storeWith(fakeClient({ getSurfaceWorkspace: vi.fn(async () => current) }));
		await store.load();
		await store.openSurface("website");

		const taskIds = () => activeTaskSessions(store.state).map((entry) => entry.session.id);
		const previewIds = () => store.activePreviewSessions(SURFACE).map((item) => item.id);
		expect(isOpenVariant(variantB, store.workspace(SURFACE))).toBe(true);
		expect(isOpenVariant(baseSession, store.workspace(SURFACE))).toBe(false);
		expect(taskIds()).toEqual([baseSession.id]);
		expect(previewIds()).toEqual([variantA.id]);
		store.openDrawer(SURFACE, baseSession.id);
		expect(previewIds()).toEqual([baseSession.id]);
		store.closeDrawer();

		current = workspace([baseSession, variantB], { explorations: [exploration("chosen")] });
		await store.refreshWorkspace(SURFACE);
		expect(isOpenVariant(variantB, store.workspace(SURFACE))).toBe(false);
		expect(taskIds()).toEqual([baseSession.id, variantB.id]);
		expect(previewIds()).toEqual([]);
		store.openDrawer(SURFACE, variantB.id);
		expect(previewIds()).toEqual([variantB.id]);
		store.dispose();
	});

	it("keeps a chosen option's changes waiting: no undo, the panel moves to the chosen session", async () => {
		const explorationId = "66666666-6666-4666-8666-666666666631";
		const variantA = session(["staged"], {
			id: "33333333-3333-4333-8333-333333333331",
			explorationId,
			explorationVariantLabel: "Calm",
		});
		const variantB = session(["staged"], {
			id: "33333333-3333-4333-8333-333333333332",
			explorationId,
			explorationVariantLabel: "Bold",
		});
		const exploration = (status: "open" | "chosen") => ({
			id: explorationId,
			surfaceId: SURFACE,
			title: "Hero explorations",
			status,
			chosenSessionId: status === "chosen" ? variantB.id : null,
			variantSessionIds: [variantA.id, variantB.id],
			createdAt: "2026-10-16T09:00:00.000Z",
			resolvedAt: status === "chosen" ? "2026-10-16T09:05:00.000Z" : null,
		});
		let current = workspace([variantA, variantB], { explorations: [exploration("open")] });
		const chooseExploration = vi.fn(async () => {
			current = workspace([variantB], { explorations: [exploration("chosen")] });
			return variantB;
		});
		const store = storeWith(fakeClient({ getSurfaceWorkspace: vi.fn(async () => current), chooseExploration }));
		await store.load();
		await store.openSurface("website");
		await store.pickVariant(SURFACE, explorationId, variantB.id);
		store.openExplorationDrawer(SURFACE, explorationId);
		store.askInstead(SURFACE, explorationId);
		expect(store.insteadOf(SURFACE)?.id).toBe(explorationId);

		expect(await store.chooseVariant(store.workspace(SURFACE)!.explorations[0]!, variantB.id)).toBe(true);
		expect(chooseExploration).toHaveBeenCalledWith(explorationId, variantB.id);
		expect(store.state.drawer).toEqual({ surfaceId: SURFACE, sessionId: variantB.id });
		expect(store.state.undo).toBeUndefined();
		expect(store.state.insteadOf).toBeUndefined();
		expect(store.insteadOf(SURFACE)).toBeUndefined();
		expect(activeTaskSessions(store.state).map((entry) => entry.session.id)).toEqual([variantB.id]);
		expect(store.previewSelection(SURFACE)).toEqual({
			toggledChangeIds: variantB.changes.map((change) => change.id),
			explorationSessionId: null,
		});
		store.dispose();
	});

	it("synthesizes surfaces when the cloud has no surface calls yet", async () => {
		const store = storeWith(
			fakeClient({ listSurfaces: vi.fn(async () => Promise.reject(new CloudSurfacesError("missing", "PGRST202"))) }),
		);
		await store.load();
		expect(store.state.source).toBe("local");
		expect(store.state.error).toBeUndefined();
		expect(store.state.surfaces.map((item) => item.slug)).toEqual(["thetaband", "inbox", "money", "files"]);
		expect(migrationPending(store.state.migration)).toBe(true);
		expect(store.canStartSessions(store.state.surfaces[0]!)).toBe(false);
	});

	it("synthesizes surfaces for a company without surface rows", async () => {
		const store = storeWith(fakeClient({ listSurfaces: vi.fn(async () => []) }));
		await store.load();
		expect(store.state.source).toBe("local");
	});

	it("approving one of three changes keeps the session and offers Undo", async () => {
		vi.useFakeTimers();
		const client = fakeClient({
			approveSurfaceChange: vi.fn(async () => session(["merged", "staged", "staged"])),
		});
		const store = storeWith(client);
		await store.load();
		await store.openSurface("website");
		expect(await store.approveChange(SESSION, CHANGES[0])).toBe("open");
		expect(store.workspace(SURFACE)?.activeSessions.map((item) => item.id)).toEqual([SESSION]);
		expect(store.state.undo?.changeIds).toEqual([CHANGES[0]]);
		vi.advanceTimersByTime(SURFACE_UNDO_MS + 1);
		expect(store.state.undo).toBeUndefined();
		store.dispose();
	});

	it("approving the last change with the drawer open holds the session until the drawer closes", async () => {
		const client = fakeClient({
			getSurfaceWorkspace: vi.fn(async () => workspace([session(["merged", "merged", "staged"])])),
			approveSurfaceChange: vi.fn(async () => session(["merged", "merged", "merged"], { hasActiveChat: true })),
		});
		const store = storeWith(client);
		await store.load();
		await store.openSurface("website");
		store.openDrawer(SURFACE, SESSION);
		expect(client.setSessionChatOpen).toHaveBeenCalledWith(SESSION, true);
		expect(await store.approveChange(SESSION, CHANGES[2])).toBe("hold");
		expect(store.workspace(SURFACE)?.activeSessions).toHaveLength(1);
		store.closeDrawer();
		expect(client.setSessionChatOpen).toHaveBeenCalledWith(SESSION, false);
		expect(store.workspace(SURFACE)?.activeSessions).toHaveLength(0);
		expect(store.workspace(SURFACE)?.recentHistory.map((item) => item.id)).toEqual([SESSION]);
		store.dispose();
	});

	it("approving a single-change session from the rail files it in History at once", async () => {
		const client = fakeClient({
			getSurfaceWorkspace: vi.fn(async () => workspace([session(["staged"])])),
			approveSurfaceChange: vi.fn(async () => session(["merged"], { state: "completed" })),
		});
		const store = storeWith(client);
		await store.load();
		await store.openSurface("website");
		expect(await store.approveChange(SESSION, CHANGES[0])).toBe("history");
		expect(store.workspace(SURFACE)?.activeSessions).toHaveLength(0);
		expect(store.state.undo?.changeIds).toEqual([CHANGES[0]]);
		store.dispose();
	});

	it("Approve all closes the drawer, files the session and Undo restores it", async () => {
		const statuses: ("merged" | "staged")[] = ["merged", "merged", "merged"];
		const client = fakeClient({
			approveSessionAll: vi.fn(async () => session(["merged", "merged", "merged"], { state: "completed" })),
			undoSurfaceChange: vi.fn(async (id: string) => {
				const idx = CHANGES.indexOf(id as (typeof CHANGES)[number]);
				if (idx >= 0) statuses[idx] = "staged";
				return session([...statuses]);
			}),
		});
		const store = storeWith(client);
		await store.load();
		await store.openSurface("website");
		store.openDrawer(SURFACE, SESSION);
		expect(await store.approveAll(SESSION)).toBe(true);
		expect(store.state.drawer).toBeUndefined();
		expect(store.workspace(SURFACE)?.recentHistory).toHaveLength(1);
		expect(store.state.undo?.changeIds).toEqual([...CHANGES]);
		expect(await store.undo()).toBe(true);
		expect(client.undoSurfaceChange).toHaveBeenCalledTimes(3);
		expect(store.workspace(SURFACE)?.activeSessions.map((item) => item.id)).toEqual([SESSION]);
		expect(store.workspace(SURFACE)?.recentHistory).toHaveLength(0);
		store.dispose();
	});

	it("approves one whole session with one Undo that restores it and leaves other sessions staged", async () => {
		const OTHER = "33333333-3333-4333-8333-333333333334";
		const other = session([], {
			id: OTHER,
			title: "Footer copy",
			changes: [change(CHANGES[2], 1, "staged", { sessionId: OTHER, title: "Footer text" })],
			openChangeCount: 1,
		});
		const client = fakeClient({
			getSurfaceWorkspace: vi.fn(async () => workspace([session(["staged", "staged"]), other])),
			approveSessionAll: vi.fn(async () => session(["merged", "merged"], { state: "completed" })),
			undoSurfaceChange: vi.fn(async (id: string) =>
				id === CHANGES[0] ? session(["staged", "merged"]) : session(["staged", "staged"]),
			),
		});
		const store = storeWith(client);
		await store.load();
		await store.openSurface("website");

		const approving = store.approveAll(SESSION);
		expect(store.state.busy[`session:${SESSION}`]).toBe(true);
		expect(store.state.busy[`session:${OTHER}`]).toBeUndefined();
		expect(await approving).toBe(true);
		expect(store.state.busy[`session:${SESSION}`]).toBeUndefined();
		expect(client.approveSessionAll).toHaveBeenCalledTimes(1);
		expect(client.approveSessionAll).toHaveBeenCalledWith(SESSION);
		expect(store.state.undo?.changeIds).toEqual([CHANGES[0], CHANGES[1]]);
		expect(store.session(OTHER)?.changes.map((item) => item.status)).toEqual(["staged"]);

		expect(await store.undo()).toBe(true);
		expect(client.undoSurfaceChange).toHaveBeenCalledTimes(2);
		expect(store.session(SESSION)?.changes.map((item) => item.status)).toEqual(["staged", "staged"]);
		expect(store.session(OTHER)?.changes.map((item) => item.status)).toEqual(["staged"]);
		store.dispose();
	});

	describe("a yes to what was shown", () => {
		const refused = new CloudSurfacesError(
			"This has changed since you saw it. Look at it again.",
			"55000",
			"changed",
		);
		const open = async (versions: readonly (string | null | undefined)[], more: Partial<SurfacesClient> = {}) => {
			let now = versions;
			const shown = () => {
				const one = session(
					now.map(() => "staged" as const),
					{ state: "ready" },
				);
				return {
					...one,
					changes: one.changes.map((change, index) => ({
						...change,
						dependsOnChangeIds: index ? [one.changes[index - 1]!.id] : [],
						...(now[index] === undefined ? {} : { version: now[index] }),
					})),
				};
			};
			const client = fakeClient({
				getSurfaceWorkspace: vi.fn(async () => workspace([shown()])),
				approveSessionAll: vi.fn(async () => ({ ...shown(), state: "completed" as const })),
				approveSurfaceChange: vi.fn(async () => shown()),
				shipSurfaceTrack: vi.fn(async () => shown()),
				...more,
			});
			const store = storeWith(client);
			await store.load();
			await store.openSurface("website");
			const later = async (next: typeof versions) => {
				now = next;
				await store.refreshWorkspace(SURFACE);
			};
			return { client, store, later };
		};
		const changed = "It has changed since you saw it. Look at it again.";

		it("names every change with its version, one change with what it depends on, and nothing to an older server", async () => {
			const { client, store } = await open(["v1", "v2", null]);
			await store.approveAll(SESSION);
			expect(client.approveSessionAll).toHaveBeenLastCalledWith(SESSION, undefined, undefined, {
				[CHANGES[0]]: "v1",
				[CHANGES[1]]: "v2",
				[CHANGES[2]]: null,
			});
			const two = await open(["v1", "v2", "v3"]);
			await two.store.approveChange(SESSION, CHANGES[1]);
			expect(two.client.approveSurfaceChange).toHaveBeenLastCalledWith(CHANGES[1], true, undefined, {
				[CHANGES[0]]: "v1",
				[CHANGES[1]]: "v2",
			});
			await two.store.approveChange(SESSION, CHANGES[2]);
			expect(two.client.approveSurfaceChange).toHaveBeenLastCalledWith(CHANGES[2], true, undefined, {
				[CHANGES[0]]: "v1",
				[CHANGES[1]]: "v2",
				[CHANGES[2]]: "v3",
			});
			await two.store.shipTrack(SESSION, true);
			expect(two.client.shipSurfaceTrack).toHaveBeenLastCalledWith(
				SESSION,
				true,
				undefined,
				expect.objectContaining({ [CHANGES[2]]: "v3" }),
			);
			const older = await open(["v1", undefined]);
			await older.store.approveAll(SESSION);
			expect(older.client.approveSessionAll).toHaveBeenLastCalledWith(SESSION);
		});

		it("refuses by itself what has changed between the two presses, and sends nothing", async () => {
			for (const next of [["v1", "v3"], ["v1"], ["v1", "v2", "v3"]] as const) {
				const { client, store, later } = await open(["v1", "v2"]);
				const seen = store.seen(SESSION);
				await later(next);
				expect(await store.approveAll(SESSION, { seen })).toBe(false);
				expect(await store.shipTrack(SESSION, false, seen)).toBeUndefined();
				expect(store.state.error).toBe(changed);
				expect(client.approveSessionAll).not.toHaveBeenCalled();
				expect(client.shipSurfaceTrack).not.toHaveBeenCalled();
			}
			const { client, store } = await open(["v1", "v2"]);
			expect(await store.approveAll(SESSION, { seen: store.seen(SESSION) })).toBe(true);
			expect(client.approveSessionAll).toHaveBeenCalledOnce();
		});

		it("says so and reads the page anew when the server knows of something newer", async () => {
			const { client, store } = await open(["v1"], { approveSessionAll: vi.fn().mockRejectedValue(refused) });
			vi.mocked(client.getSurfaceWorkspace).mockClear();
			expect(await store.approveAll(SESSION)).toBe(false);
			expect(store.state.error).toBe(changed);
			expect(client.getSurfaceWorkspace).toHaveBeenCalledOnce();
			vi.mocked(client.approveSessionAll).mockRejectedValue(new CloudSurfacesError("No.", "55000"));
			vi.mocked(client.getSurfaceWorkspace).mockClear();
			expect(await store.approveAll(SESSION)).toBe(false);
			expect([store.state.error, vi.mocked(client.getSurfaceWorkspace).mock.calls.length]).toEqual(["No.", 0]);
		});
	});

	it("keeps what was approved when approving the next session fails", async () => {
		const OTHER = "33333333-3333-4333-8333-333333333334";
		const client = fakeClient({
			getSurfaceWorkspace: vi.fn(async () =>
				workspace([
					session(["staged", "staged"]),
					session([], {
						id: OTHER,
						changes: [change(CHANGES[2], 1, "staged", { sessionId: OTHER, title: "Footer text" })],
					}),
				]),
			),
			approveSessionAll: vi.fn(async (sessionId: string) =>
				sessionId === SESSION
					? session(["merged", "merged"], { state: "completed" })
					: Promise.reject(new Error("merge refused")),
			),
		});
		const store = storeWith(client);
		await store.load();
		await store.openSurface("website");

		expect(await store.approveAll(SESSION)).toBe(true);
		expect(await store.approveAll(OTHER)).toBe(false);
		expect(store.state.error).toBe("merge refused");
		expect(store.state.undo?.changeIds).toEqual([CHANGES[0], CHANGES[1]]);
		expect(store.state.busy[`session:${OTHER}`]).toBeUndefined();
		expect(store.session(OTHER)?.changes.map((item) => item.status)).toEqual(["staged"]);
		expect(store.workspace(SURFACE)?.recentHistory.map((item) => item.id)).toEqual([SESSION]);
		store.dispose();
	});

	it("approves distinct sessions concurrently", async () => {
		const OTHER = "33333333-3333-4333-8333-333333333334";
		const OTHER_CHANGE = "55555555-5555-4555-8555-555555555555";
		const approveA = deferred<ReturnType<typeof session>>();
		const approveB = deferred<ReturnType<typeof session>>();
		const order: string[] = [];
		const client = fakeClient({
			getSurfaceWorkspace: vi.fn(async () =>
				workspace([
					session(["staged", "staged"]),
					session([], {
						id: OTHER,
						changes: [change(OTHER_CHANGE, 1, "staged", { sessionId: OTHER })],
					}),
				]),
			),
			approveSessionAll: vi.fn(async (sessionId: string) => {
				order.push(sessionId);
				return sessionId === SESSION ? approveA.promise : approveB.promise;
			}),
		});
		const store = storeWith(client);
		await store.load();
		await store.openSurface("website");

		const first = store.approveAll(SESSION);
		const second = store.approveAll(OTHER);
		await vi.waitFor(() => expect(order).toEqual([SESSION, OTHER]));
		expect(store.state.busy[`session:${SESSION}`]).toBe(true);
		expect(store.state.busy[`session:${OTHER}`]).toBe(true);
		approveB.resolve(
			session([], {
				id: OTHER,
				state: "completed",
				changes: [change(OTHER_CHANGE, 1, "merged", { sessionId: OTHER })],
			}),
		);
		expect(await second).toBe(true);
		expect(store.session(SESSION)?.changes.map((item) => item.status)).toEqual(["staged", "staged"]);
		approveA.resolve(session(["merged", "merged"], { state: "completed" }));
		expect(await first).toBe(true);
		expect(store.workspace(SURFACE)?.activeSessions).toHaveLength(0);
		expect(
			store
				.workspace(SURFACE)
				?.recentHistory.map((item) => item.id)
				.sort(),
		).toEqual([SESSION, OTHER].sort());
		store.dispose();
	});

	it("undoes distinct sessions concurrently while keeping same-session batch undos sequential", async () => {
		const OTHER = "33333333-3333-4333-8333-333333333334";
		const undoFirst = deferred<ReturnType<typeof session>>();
		const undoSecond = deferred<ReturnType<typeof session>>();
		const started: string[] = [];
		const client = fakeClient({
			getSurfaceWorkspace: vi.fn(async () =>
				workspace([
					session(["staged", "staged"]),
					session([], {
						id: OTHER,
						changes: [change(CHANGES[2], 1, "staged", { sessionId: OTHER })],
					}),
				]),
			),
			combineSurfaceTracks: vi.fn(async (_surfaceId: string, sessionIds: readonly string[], land = false) => ({
				mode: "land" as const,
				sessionIds,
				changeIds: land ? [CHANGES[0], CHANGES[1], CHANGES[2]] : [],
				jobId: null,
			})),
			undoSurfaceChange: vi.fn(async (changeId: string) => {
				started.push(changeId);
				if (changeId === CHANGES[0]) return undoFirst.promise;
				if (changeId === CHANGES[2]) return undoSecond.promise;
				throw new Error(`Unexpected undo call: ${changeId}`);
			}),
		});
		const store = storeWith(client);
		await store.load();
		await store.openSurface("website");
		expect((await store.combineTracks(SURFACE, [SESSION, OTHER], true))?.mode).toBe("land");
		expect(store.state.undo?.changeIds).toEqual([CHANGES[0], CHANGES[1], CHANGES[2]]);

		const undoing = store.undo();
		await vi.waitFor(() => expect(started).toEqual([CHANGES[0], CHANGES[2]]));
		undoFirst.resolve(session(["staged", "staged"]));
		undoSecond.resolve(
			session([], {
				id: OTHER,
				changes: [change(CHANGES[2], 1, "staged", { sessionId: OTHER })],
			}),
		);
		expect(await undoing).toBe(true);
		expect(started).toEqual([CHANGES[0], CHANGES[2]]);
		store.dispose();
	});

	it("previews every open change of the open session, and Base once it closes", async () => {
		const client = fakeClient({
			setPreviewSelection: vi.fn(async () => workspace([]).previewState),
		});
		const store = storeWith(client);
		await store.load();
		await store.openSurface("website");
		expect(store.previewSelection(SURFACE)).toEqual({ toggledChangeIds: [], explorationSessionId: null });

		store.openDrawer(SURFACE, SESSION);
		await vi.waitFor(() =>
			expect(client.setPreviewSelection).toHaveBeenLastCalledWith(SURFACE, {
				toggledChangeIds: [...CHANGES],
				explorationSessionId: null,
			}),
		);

		store.closeDrawer();
		await vi.waitFor(() =>
			expect(client.setPreviewSelection).toHaveBeenLastCalledWith(SURFACE, {
				toggledChangeIds: [],
				explorationSessionId: null,
			}),
		);
		store.dispose();
	});

	it("counts running sessions across surfaces without a cap", () => {
		expect(
			runningSessionTotal({
				surfaces: [summary({ runningSessionCount: 7 }), summary({ id: "other", runningSessionCount: 5 })],
				workspaces: {},
			}),
		).toBe(12);
	});

	it("says Surfaces are unavailable when an action reaches an unmigrated cloud", async () => {
		const client = fakeClient({
			publishSurface: vi.fn(async () => Promise.reject(new CloudSurfacesError("missing", "42883"))),
		});
		const store = storeWith(client);
		await store.load();
		expect(await store.publish(SURFACE)).toBe(false);
		expect(store.state.error).toBe("Surfaces aren't enabled for this company yet.");
		store.dispose();
	});

	it("reconciles conflicted changes through the cloud client and refreshes the workspace", async () => {
		const conflicted = session(["conflicted", "staged"], {
			changes: [
				change(CHANGES[0], 1, "conflicted", { conflictPaths: ["src/hero.tsx"] }),
				change(CHANGES[1], 2, "staged"),
			],
		});
		const reconciling = session(["staged", "staged"], { state: "reconciling" });
		const getSurfaceWorkspace = vi
			.fn()
			.mockResolvedValueOnce(workspace([conflicted]))
			.mockResolvedValueOnce(workspace([reconciling]));
		const reconcileChanges = vi.fn(async () => reconciling);
		const store = storeWith(fakeClient({ getSurfaceWorkspace, reconcileChanges }));
		await store.load();
		await store.openSurface("website");
		const result = await store.reconcileChanges(SURFACE, [CHANGES[0], CHANGES[0]]);
		expect(reconcileChanges).toHaveBeenCalledWith(SURFACE, [CHANGES[0]]);
		expect(result?.state).toBe("reconciling");
		expect(store.workspace(SURFACE)?.activeSessions[0]?.state).toBe("reconciling");
		store.dispose();
	});

	it("deduplicates silent ensureReconciliation calls and retries failed reconciliations via retryPreview", async () => {
		const recId = "66666666-6666-4666-8666-666666666666";
		const ensureSurfaceReconciliation = vi.fn(async (_surfaceId, ids, _paths, retry) => ({
			id: recId,
			surfaceId: SURFACE,
			compositionKey: "k-code",
			baseFingerprint: "1".repeat(40),
			selectedChangeIds: [...ids],
			status: retry ? ("queued" as const) : ("queued" as const),
			patchManifest: null,
			commitSha: null,
			treeSha: null,
			errorDetail: null,
			updatedAt: "2026-11-24T00:00:00Z",
		}));
		const ws = workspace([session(["staged", "staged"])], {
			previewState: {
				surfaceId: SURFACE,
				mode: "single",
				primary: {
					...previewFrame({ status: "failed", doorActionUrl: null, memberPass: null }),
					toggledChangeIds: [CHANGES[0], CHANGES[1]],
					errorDetail: "Couldn't update preview",
				},
				compareFrames: [],
			},
			reconciliations: [],
		});
		const store = storeWith(
			fakeClient({
				getSurfaceWorkspace: vi.fn(async () => ws),
				ensureSurfaceReconciliation,
			}),
		);
		await store.load();
		await store.openSurface("website");
		await store.ensureReconciliation(SURFACE, [CHANGES[0], CHANGES[1]], ["src/hero.tsx"]);
		await store.ensureReconciliation(SURFACE, [CHANGES[1], CHANGES[0]], ["src/hero.tsx"]);
		expect(ensureSurfaceReconciliation).toHaveBeenCalledTimes(1);

		const current = store.workspace(SURFACE)!;
		store.store.set({
			workspaces: {
				...store.state.workspaces,
				[SURFACE]: {
					...current,
					reconciliations: [
						{
							id: recId,
							surfaceId: SURFACE,
							compositionKey: "k-code",
							baseFingerprint: "1".repeat(40),
							selectedChangeIds: [CHANGES[0], CHANGES[1]],
							status: "failed",
							patchManifest: null,
							commitSha: null,
							treeSha: null,
							errorDetail: "Couldn't update preview",
							updatedAt: "2026-11-24T00:00:02Z",
						},
					],
				},
			},
		});
		await store.retryPreview(SURFACE);
		expect(ensureSurfaceReconciliation).toHaveBeenCalledTimes(2);
		expect(ensureSurfaceReconciliation).toHaveBeenLastCalledWith(SURFACE, [CHANGES[0], CHANGES[1]], [], true);
		expect(store.workspace(SURFACE)?.previewState.primary.status).toBe("reconciling");
		store.dispose();
	});

	it("allows re-requesting a reconciliation after a workspace refresh drops a superseded one", async () => {
		const recA = "66666666-6666-4666-8666-666666666661";
		const recB = "66666666-6666-4666-8666-666666666662";
		let currentWs = workspace([session(["staged", "staged"])], { reconciliations: [] });
		const ensureSurfaceReconciliation = vi.fn(async (_surfaceId, ids) => ({
			id: ids.length === 2 ? recA : recB,
			surfaceId: SURFACE,
			compositionKey: ids.length === 2 ? "k-a" : "k-b",
			baseFingerprint: "1".repeat(40),
			selectedChangeIds: [...ids],
			status: "queued" as const,
			patchManifest: null,
			commitSha: null,
			treeSha: null,
			errorDetail: null,
			updatedAt: "2026-11-26T00:00:00Z",
		}));
		const store = storeWith(
			fakeClient({
				getSurfaceWorkspace: vi.fn(async () => currentWs),
				ensureSurfaceReconciliation,
			}),
		);
		await store.load();
		await store.openSurface("website");
		await store.ensureReconciliation(SURFACE, [CHANGES[0], CHANGES[1]], ["src/hero.tsx"]);
		expect(ensureSurfaceReconciliation).toHaveBeenCalledTimes(1);

		currentWs = workspace([session(["staged", "staged"])], {
			reconciliations: [
				{
					id: recB,
					surfaceId: SURFACE,
					compositionKey: "k-b",
					baseFingerprint: "1".repeat(40),
					selectedChangeIds: [CHANGES[0]],
					status: "queued",
					patchManifest: null,
					commitSha: null,
					treeSha: null,
					errorDetail: null,
					updatedAt: "2026-11-26T00:00:01Z",
				},
			],
		});
		await store.refreshWorkspace(SURFACE);
		await store.ensureReconciliation(SURFACE, [CHANGES[0], CHANGES[1]], ["src/hero.tsx"]);
		expect(ensureSurfaceReconciliation).toHaveBeenCalledTimes(2);
		store.dispose();
	});

	it("falls back cleanly when reconciling a local surface conflict without a cloud client", async () => {
		const store = storeWith(undefined);
		await store.load();
		await store.openSurface("thetaband");
		const local = store.state.surfaces[0]!;
		const localConflicted = session(["conflicted"], {
			surfaceId: local.id,
			changes: [change(CHANGES[0], 1, "conflicted", { surfaceId: local.id, conflictPaths: ["index.html"] })],
		});
		const existing = store.workspace(local.id)!;
		store.store.set({
			workspaces: {
				...store.state.workspaces,
				[local.id]: {
					...existing,
					activeSessions: [localConflicted],
					previewState: {
						...existing.previewState,
						primary: {
							...existing.previewState.primary,
							status: "conflicted",
							conflictReport: { changeIds: [CHANGES[0]], paths: ["index.html"] },
						},
					},
				},
			},
		});
		const reconciled = await store.reconcileChanges(local.id, [CHANGES[0]]);
		expect(reconciled?.state).toBe("reconciling");
		expect(store.workspace(local.id)?.previewState.primary.conflictReport).toBeNull();
		expect(store.workspace(local.id)?.previewState.primary.status).toBe("composing");
		store.dispose();
	});

	it("forwards Point-to-Change metadata when starting a session", async () => {
		const target = pointTarget();
		const started = session(["staged"], {
			state: "running",
			originKind: "point_to_change",
			originLabel: "PreorderCta · /pricing",
		});
		const startSurfaceSession = vi.fn(async () => started);
		const store = storeWith(fakeClient({ startSurfaceSession }));
		await store.load();
		await store.openSurface("website");
		await store.startSession(SURFACE, "Gør knappen roligere", {
			target,
			originKind: "point_to_change",
			originLabel: "PreorderCta · /pricing",
		});
		expect(startSurfaceSession).toHaveBeenCalledWith(SURFACE, "Gør knappen roligere", {
			target,
			originKind: "point_to_change",
			originLabel: "PreorderCta · /pricing",
		});
		store.dispose();
	});

	it("appends an optimistic reply and reconciles it once durable session.messages arrives", async () => {
		const pending = deferred<ReturnType<typeof session>>();
		const replySurfaceSession = vi.fn(() => pending.promise);
		const store = storeWith(fakeClient({ replySurfaceSession }));
		await store.load();
		await store.openSurface("website");
		const sending = store.reply(SESSION, "Hold overskriften kort");
		expect(store.state.notes).toHaveLength(1);
		expect(store.state.notes[0]?.text).toBe("Hold overskriften kort");
		pending.resolve(
			session(["staged"], {
				messages: [sessionMessage(MESSAGE_IDS[0], "member", "Hold overskriften kort")],
			}),
		);
		expect(await sending).toBe(true);
		expect(store.state.notes).toHaveLength(0);
		expect(store.session(SESSION)?.messages).toHaveLength(1);
		store.dispose();
	});

	it("uploads a start's images under one input id and names them in the start", async () => {
		const started = session(["staged"], { state: "running" });
		const startSurfaceSession = vi.fn(async () => started);
		const uploadImage = vi.fn(async (_surfaceId: string, _input: string, file: File) => ({
			sha256: file.name === "a.png" ? "a".repeat(64) : "b".repeat(64),
			bytes: file.size,
			mediaType: file.type,
		}));
		const store = storeWith(
			fakeClient({
				startSurfaceSession,
				surfaceSessionImages: vi.fn(async () => ({ sessionId: SESSION, messages: [] })),
			}),
			{ uploadImage },
		);
		await store.load();
		await store.openSurface("website");
		expect(store.canAttachImages).toBe(true);
		const files = [
			new File(["x"], "a.png", { type: "image/png" }),
			new File(["yy"], "b.jpg", { type: "image/jpeg" }),
		];
		await store.startSession(SURFACE, "Ret knappen", {}, files);
		expect(uploadImage).toHaveBeenCalledTimes(2);
		const inputId = uploadImage.mock.calls[0]?.[1];
		expect(uploadImage.mock.calls[1]?.[1]).toBe(inputId);
		expect(uploadImage.mock.calls.map((call) => call[0])).toEqual([SURFACE, SURFACE]);
		expect(startSurfaceSession).toHaveBeenCalledWith(SURFACE, "Ret knappen", {
			clientInputId: inputId,
			images: [
				{ sha256: "a".repeat(64), bytes: 1, mediaType: "image/png" },
				{ sha256: "b".repeat(64), bytes: 2, mediaType: "image/jpeg" },
			],
		});
		store.dispose();
	});

	it("sends a steer's images with the reply and keeps them on the note while it is on its way", async () => {
		const pending = deferred<ReturnType<typeof session>>();
		const replySurfaceSession = vi.fn(() => pending.promise);
		const uploadImage = vi.fn(async () => ({ sha256: "c".repeat(64), bytes: 3, mediaType: "image/webp" }));
		const store = storeWith(
			fakeClient({
				replySurfaceSession,
				surfaceSessionImages: vi.fn(async () => ({ sessionId: SESSION, messages: [] })),
			}),
			{ uploadImage },
		);
		await store.load();
		await store.openSurface("website");
		const file = new File(["zzz"], "shot.webp", { type: "image/webp" });
		const sending = store.reply(SESSION, "Se her", [file]);
		expect(store.state.notes[0]?.files).toEqual([file]);
		await vi.waitFor(() => expect(replySurfaceSession).toHaveBeenCalled());
		const inputId = (uploadImage.mock.calls[0] as unknown[] | undefined)?.[1];
		expect(replySurfaceSession).toHaveBeenCalledWith(SESSION, "Se her", true, {
			clientInputId: inputId,
			images: [{ sha256: "c".repeat(64), bytes: 3, mediaType: "image/webp" }],
		});
		pending.resolve(session(["staged"], { messages: [sessionMessage(MESSAGE_IDS[0], "member", "Se her")] }));
		expect(await sending).toBe(true);
		store.dispose();
	});

	it("refuses images where they cannot be sent and keeps the plain reply call without them", async () => {
		const replySurfaceSession = vi.fn(async () =>
			session(["staged"], { messages: [sessionMessage(MESSAGE_IDS[0], "member", "Uden billede")] }),
		);
		const store = storeWith(fakeClient({ replySurfaceSession }));
		await store.load();
		await store.openSurface("website");
		expect(store.canAttachImages).toBe(false);
		expect(await store.reply(SESSION, "Uden billede")).toBe(true);
		expect(replySurfaceSession).toHaveBeenCalledWith(SESSION, "Uden billede");
		expect(await store.reply(SESSION, "Med billede", [new File(["x"], "a.png", { type: "image/png" })])).toBe(false);
		expect(store.state.error).toBe("Images can't be sent here yet.");
		store.dispose();
	});

	it("forwards an explicit changeId when replying to adjust a specific change", async () => {
		const replySurfaceSession = vi.fn(async () =>
			session(["staged"], { messages: [sessionMessage(MESSAGE_IDS[0], "member", "Justér heroen")] }),
		);
		const uploadImage = vi.fn(async () => ({ sha256: "e".repeat(64), bytes: 3, mediaType: "image/webp" }));
		const store = storeWith(
			fakeClient({
				replySurfaceSession,
				surfaceSessionImages: vi.fn(async () => ({ sessionId: SESSION, messages: [] })),
			}),
			{ uploadImage },
		);
		await store.load();
		await store.openSurface("website");
		expect(await store.reply(SESSION, "Justér heroen", [], CHANGES[0])).toBe(true);
		expect(replySurfaceSession).toHaveBeenNthCalledWith(1, SESSION, "Justér heroen", true, undefined, CHANGES[0]);

		const file = new File(["zzz"], "ref.webp", { type: "image/webp" });
		expect(await store.reply(SESSION, "Som på billedet", [file], CHANGES[0])).toBe(true);
		const inputId = (uploadImage.mock.calls[0] as unknown[] | undefined)?.[1];
		expect(replySurfaceSession).toHaveBeenNthCalledWith(
			2,
			SESSION,
			"Som på billedet",
			true,
			{
				clientInputId: inputId,
				images: [{ sha256: "e".repeat(64), bytes: 3, mediaType: "image/webp" }],
			},
			CHANGES[0],
		);
		store.dispose();
	});

	it("reads a session's images once per new member message", async () => {
		const surfaceSessionImages = vi.fn(async () => ({
			sessionId: SESSION,
			messages: [
				{
					messageId: MESSAGE_IDS[0],
					clientInputId: "6f1c2a8e-4b8f-4c55-9f0a-1d2e3f4a5b6c",
					images: [{ sha256: "d".repeat(64), bytes: 4, mediaType: "image/png" }],
				},
			],
		}));
		const store = storeWith(fakeClient({ surfaceSessionImages }), { uploadImage: vi.fn() });
		await store.load();
		await store.openSurface("website");
		const current = session(["staged"], { messages: [sessionMessage(MESSAGE_IDS[0], "member", "Se her")] });
		store.ensureSessionImages(current);
		store.ensureSessionImages(current);
		await vi.waitFor(() => expect(store.state.sessionImages[current.id]?.messages).toHaveLength(1));
		expect(surfaceSessionImages).toHaveBeenCalledTimes(1);
		store.dispose();
	});

	it("removes an optimistic reply when the reply RPC fails", async () => {
		const store = storeWith(
			fakeClient({ replySurfaceSession: vi.fn(async () => Promise.reject(new Error("offline"))) }),
		);
		await store.load();
		await store.openSurface("website");
		expect(await store.reply(SESSION, "Prøv igen")).toBe(false);
		expect(store.state.notes).toHaveLength(0);
		expect(store.state.error).toBe("offline");
		store.dispose();
	});

	it("spawns a cross-surface session via cloud RPC, highlights it, and navigates to the target surface", async () => {
		const brand = summary({
			id: "22222222-2222-4222-8222-222222222229",
			slug: "brand",
			title: "Brand",
			archetype: "studio",
			siteSlug: null,
			liveUrl: null,
		});
		const spawned = session([], {
			id: "33333333-3333-4333-8333-333333333399",
			surfaceId: SURFACE,
			title: "Sync Brand",
			state: "queued",
			originKind: "cross_surface",
			originLabel: "From Brand",
		});
		const spawnCrossSurfaceSession = vi.fn(async () => spawned);
		const navigated: string[] = [];
		const store = storeWith(
			fakeClient({ listSurfaces: vi.fn(async () => [summary(), brand]), spawnCrossSurfaceSession }),
			{ onNavigateSurface: (slug) => navigated.push(slug) },
		);
		await store.load();
		const result = await store.spawnCrossSurfaceSession({
			sourceSurfaceId: brand.id,
			targetSurfaceSlug: "website",
			prompt: "Sync updated accent token",
			title: "Sync Brand",
		});
		expect(spawnCrossSurfaceSession).toHaveBeenCalledWith({
			sourceSurfaceId: brand.id,
			targetSurfaceSlug: "website",
			prompt: "Sync updated accent token",
			title: "Sync Brand",
		});
		expect(result?.id).toBe(spawned.id);
		expect(store.state.highlight).toEqual({ surfaceId: SURFACE, sessionId: spawned.id });
		expect(navigated).toEqual(["website"]);
		store.dispose();
	});

	it("reports a missing cloud handoff without navigating to a simulated track", async () => {
		const brand = summary({ id: "22222222-2222-4222-8222-222222222229", slug: "brand", title: "Brand" });
		const onNavigateSurface = vi.fn();
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [summary(), brand]),
				spawnCrossSurfaceSession: vi.fn(async () => {
					throw new CloudSurfacesError("missing", "PGRST202");
				}),
			}),
			{ onNavigateSurface },
		);
		await store.load();
		const result = await store.spawnCrossSurfaceSession({
			sourceSurfaceId: brand.id,
			targetSurfaceSlug: "website",
			prompt: "Copy palette",
		});
		expect(result).toBeUndefined();
		expect(onNavigateSurface).not.toHaveBeenCalled();
		expect(store.state.error).toContain("enabled");
		expect(store.state.highlight).toBeUndefined();
		store.dispose();
	});

	it("falls back cleanly to creating a local cross-surface session and navigating when offline", async () => {
		const navigated: string[] = [];
		const store = storeWith(undefined, { onNavigateSurface: (slug) => navigated.push(slug) });
		await store.load();
		const inbox = store.state.surfaces.find((item) => item.slug === "inbox")!;
		const created = await store.spawnCrossSurfaceSession({
			sourceSurfaceId: inbox.id,
			targetSurfaceSlug: "thetaband",
			prompt: "Fix Safari checkout layout bug from Mette",
		});
		expect(created?.originKind).toBe("cross_surface");
		expect(created?.originLabel).toBe("From Inbox");
		expect(navigated).toEqual(["thetaband"]);
		expect(store.state.highlight?.sessionId).toBe(created?.id);
		expect(store.workspace(created!.surfaceId)?.activeSessions.map((item) => item.id)).toContain(created?.id);
		store.dispose();
	});

	it("archives surfaces cleanly", async () => {
		const target = summary({
			id: "22222222-2222-4222-8222-222222222242",
			slug: "press",
			title: "Press Kit",
			status: "active",
		});
		const archiveSurface = vi.fn(async () => ({ ...target, status: "archived" as const }));
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [summary(), target]),
				archiveSurface,
			}),
		);
		await store.load();
		expect(await store.archiveSurface(target.id)).toBe(true);
		expect(store.state.surfaces.find((item) => item.id === target.id)).toBeUndefined();
		store.dispose();
	});

	it("supports interactive local preview sessions, partial approval, undo, migration, and tab persistence", async () => {
		vi.useFakeTimers();
		const navigated: string[] = [];
		const store = storeWith(undefined, {
			companyName: "Wristband company",
			localInteractive: true,
			onNavigateSurface: (slug) => navigated.push(slug),
		});
		await store.load();
		const brand = await store.createSurface({
			title: "Brand",
			slug: "brand",
			archetype: "studio",
			icon: "spark",
			folderRoot: "brand",
		});
		expect(brand?.slug).toBe("brand");
		expect(navigated).toEqual(["brand"]);
		expect(store.state.localStudioBase[brand!.id]?.["brand/tokens.json"]).toContain("#2a5d9e");

		const started = await store.startSession(
			brand!.id,
			"Warm up the accent color to terracotta and refine the headline voice",
		);
		expect(started?.state).toBe("running");
		vi.advanceTimersByTime(700);
		const ready = store.session(started!.id)!;
		expect(ready.state).toBe("ready");
		expect(ready.changes).toHaveLength(2);

		expect(await store.approveChange(ready.id, ready.changes[0]!.id)).toBe("open");
		expect(store.workspace(brand!.id)?.activeSessions).toHaveLength(1);
		expect(store.state.surfaces.find((item) => item.id === brand!.id)?.unpublishedChangeCount).toBe(1);
		expect(store.state.localStudioBase[brand!.id]?.["brand/tokens.json"]).toContain("#c65d3b");

		expect(await store.undo()).toBe(true);
		expect(store.state.localStudioBase[brand!.id]?.["brand/tokens.json"]).toContain("#2a5d9e");

		const migrated = await store.applyMigration({
			activateSurfaceSlugs: [],
			agentDecisions: [{ agentId: CHANGES[0], action: "fold_to_automation", targetSurfaceSlug: null }],
			archiveBoardNames: [],
		});
		expect(migrated).toBe(true);
		expect(store.state.foldedAgentIds[CHANGES[0]]).toBe(true);
		expect(store.state.automations).toHaveLength(1);
		store.dispose();

		const restored = storeWith(undefined, { companyName: "Wristband company", localInteractive: true });
		await restored.load();
		expect(restored.state.surfaces.some((item) => item.slug === "brand")).toBe(true);
		expect(restored.state.foldedAgentIds[CHANGES[0]]).toBe(true);
		expect(restored.state.automations).toHaveLength(1);
		restored.dispose();
	});

	it("bootstraps Day-0 cloud surfaces, hydrates patchManifest & cloud Notes, and responds to Realtime live hints", async () => {
		vi.useFakeTimers();
		const appSurfaceId = "22222222-2222-4222-8222-222222222229";
		const identity = summary({
			id: SURFACE,
			slug: "identity",
			title: "Identity",
			archetype: "studio",
			kind: "identity",
			accentHex: "#d76f45",
			isGlobal: true,
			folderRoot: "identity",
		});
		const createdApp = summary({
			id: appSurfaceId,
			slug: "mobile-app",
			title: "Mobile App",
			archetype: "live_build",
			kind: "mobile_app",
		});
		const mergedUnpublished = change(CHANGES[0], 1, "merged", {
			kind: "folder_patch",
			publishedAt: null,
			approvedByUserId: COMPANY,
			patchManifest: [{ op: "merge_json", path: "identity/tokens.json", patch: { accent: "#d76f45" } }],
		});
		const mergedPublished = change(CHANGES[1], 2, "merged", {
			kind: "folder_patch",
			publishedAt: "2026-11-21T18:00:00Z",
		});
		const activeSess = session(["merged", "merged"], {
			id: SESSION,
			surfaceId: identity.id,
			state: "running",
			notePaths: ["QorperaOS/surfaces/identity/notes/brand-notes.report.json"],
			changes: [mergedUnpublished, mergedPublished],
		});
		const bootstrapCompanySurfaces = vi.fn().mockResolvedValue([identity]);
		const createSurface = vi.fn().mockResolvedValue(createdApp);
		const createAutomation = vi.fn().mockResolvedValue({
			id: CHANGES[2],
			key: "weekly-check",
			title: "Weekly check",
			prompt: "Review conversion metrics",
			scheduleSummary: "Every Monday · 09:00",
			targetSurfaceSlug: "identity",
			outputMode: "surface_session" as const,
			enabled: true,
			status: "idle" as const,
			lastRunAt: null,
			lastOutcomeSummary: null,
			nextRunAt: null,
			ownable: true,
			ownerUserId: null,
			offer: null,
		});
		const deleteAutomation = vi.fn().mockResolvedValue(true);
		const client = fakeClient({
			listSurfaces: vi.fn().mockResolvedValueOnce([]).mockResolvedValue([identity, createdApp]),
			bootstrapCompanySurfaces,
			createSurface,
			createAutomation,
			deleteAutomation,
			getSurfaceWorkspace: vi.fn().mockResolvedValue(workspace([activeSess], { surface: identity })),
		});
		const loadCloudFiles = vi.fn().mockResolvedValue(
			folderContents({
				"QorperaOS/surfaces/identity/notes/brand-notes.report.json": JSON.stringify({
					slug: "brand-notes",
					headline: "Calm Danish Brand Voice",
					category: "Identity",
					readingTime: "2 min",
				}),
			}),
		);
		let realtimeConnected = true;
		const store = storeWith(client, {
			realtimeLive: () => realtimeConnected,
			loadCloudFiles,
			memberName: (id) => (id === COMPANY ? "Mads" : undefined),
			peopleAtSurface: (slug) => (slug === "identity" ? [{ userId: COMPANY, name: "Mads" }] : []),
		});

		await store.load();
		expect(bootstrapCompanySurfaces).toHaveBeenCalledWith(COMPANY, expect.any(AbortSignal));
		expect(store.state.source).toBe("cloud");
		expect(store.lookOf(identity)).toEqual({ kind: "identity", accent: "#d76f45" });

		await store.openSurface("identity");
		await Promise.resolve();
		expect(loadCloudFiles).toHaveBeenCalledTimes(1);
		expect(store.state.studioPatches[CHANGES[0]]).toEqual([
			{ op: "merge_json", path: "identity/tokens.json", patch: { accent: "#d76f45" } },
		]);
		expect(reportsOwnedBy(store.state, identity.id, { kind: "session", id: activeSess.id })).toHaveLength(1);
		expect(unpublishedChanges(store.state, identity.id).map((entry) => entry.change.id)).toEqual([CHANGES[0]]);
		expect(store.memberName(COMPANY)).toBe("Mads");
		expect(store.peopleAtSurface("identity")).toEqual([{ userId: COMPANY, name: "Mads" }]);

		const callsBefore = vi.mocked(client.getSurfaceWorkspace).mock.calls.length;
		vi.advanceTimersByTime(10_000);
		expect(vi.mocked(client.getSurfaceWorkspace).mock.calls.length).toBe(callsBefore);

		store.onRealtimeHint("surfaces");
		vi.advanceTimersByTime(200);
		expect(vi.mocked(client.getSurfaceWorkspace).mock.calls.length).toBeGreaterThan(callsBefore);

		const created = await store.createSurface({
			title: "Mobile App",
			archetype: "live_build",
			kind: "mobile_app",
		});
		expect(createSurface).toHaveBeenCalledTimes(1);
		expect(created?.id).toBe(createdApp.id);

		const createdProduct = summary({
			id: "22222222-2222-4222-8222-222222222298",
			slug: "thetabands",
			title: "Thetabands",
			archetype: "studio",
			kind: "product",
			sourceKind: "folder",
			repositoryKey: null,
			folderRoot: "surfaces/thetabands",
			siteSlug: null,
			previewMode: "studio_overlay",
			liveUrl: null,
		});
		createSurface.mockResolvedValueOnce(createdProduct);
		const product = await store.createSurface({
			title: "Thetabands",
			archetype: "studio",
			kind: "product",
		});
		expect(product?.folderRoot).toBe("surfaces/thetabands");
		expect(createSurface).toHaveBeenLastCalledWith(
			COMPANY,
			expect.objectContaining({
				title: "Thetabands",
				slug: "thetabands",
				archetype: "studio",
				kind: "product",
				folderRoot: "surfaces/thetabands",
				isGlobal: false,
			}),
		);

		const auto = await store.createScheduledAgent({
			title: "Weekly check",
			prompt: "Review conversion metrics",
			scheduleSummary: "Every Monday · 09:00",
			targetSurfaceSlug: "identity",
		});
		expect(createAutomation).toHaveBeenCalledTimes(1);
		expect(auto?.id).toBe(CHANGES[2]);
		expect(await store.deleteScheduledAgent(CHANGES[2])).toBe(true);
		expect(deleteAutomation).toHaveBeenCalledWith(CHANGES[2]);

		realtimeConnected = false;
		store.dispose();
	});

	it("composes the open session alone, and only the picked exploration variant while no session is open", async () => {
		const explorationId = "88888888-8888-4888-8888-888888888881";
		const variantA = "33333333-3333-4333-8333-333333333311";
		const variantB = "33333333-3333-4333-8333-333333333312";
		const variantC = "33333333-3333-4333-8333-333333333313";
		const changeA = "44444444-4444-4444-8444-444444444411";
		const changeB = "44444444-4444-4444-8444-444444444412";
		const changeC = "44444444-4444-4444-8444-444444444413";
		const peerSession = "33333333-3333-4333-8333-333333333399";
		const peerChange = "44444444-4444-4444-8444-444444444499";

		const setPreviewSelection = vi.fn(async () => workspace([]).previewState);
		const client = fakeClient({
			getSurfaceWorkspace: vi.fn(async () =>
				workspace(
					[
						session(["staged"], {
							id: variantA,
							explorationId,
							explorationVariantLabel: "Light",
							changes: [change(changeA, 1, "staged", { sessionId: variantA })],
						}),
						session(["staged"], {
							id: variantB,
							explorationId,
							explorationVariantLabel: "Warm",
							changes: [change(changeB, 1, "staged", { sessionId: variantB })],
						}),
						session(["staged"], {
							id: variantC,
							explorationId,
							explorationVariantLabel: "Editorial",
							changes: [change(changeC, 1, "staged", { sessionId: variantC })],
						}),
						session(["staged", "staged"], {
							id: SESSION,
							changes: [change(CHANGES[0], 1, "staged"), change(CHANGES[1], 2, "staged")],
						}),
						session(["staged"], {
							id: peerSession,
							changes: [change(peerChange, 1, "staged", { sessionId: peerSession })],
						}),
					],
					{
						explorations: [
							{
								id: explorationId,
								surfaceId: SURFACE,
								title: "Hero direction",
								status: "open",
								chosenSessionId: null,
								variantSessionIds: [variantA, variantB, variantC],
								createdAt: "2026-11-21T10:00:00.000Z",
								resolvedAt: null,
							},
						],
					},
				),
			),
			setPreviewSelection,
		});

		const store = storeWith(client);
		await store.load();
		await store.openSurface("website");

		expect(store.activePreviewSessions(SURFACE).map((item) => item.id)).toEqual([variantA]);
		expect(store.previewSelection(SURFACE)).toEqual({
			toggledChangeIds: [],
			explorationSessionId: variantA,
		});

		await store.pickVariant(SURFACE, explorationId, variantB);
		expect(store.activePreviewSessions(SURFACE).map((item) => item.id)).toEqual([variantB]);
		expect(setPreviewSelection).toHaveBeenLastCalledWith(SURFACE, {
			toggledChangeIds: [],
			explorationSessionId: variantB,
		});

		store.openDrawer(SURFACE, SESSION);
		expect(store.activePreviewSessions(SURFACE).map((item) => item.id)).toEqual([SESSION]);
		await vi.waitFor(() =>
			expect(setPreviewSelection).toHaveBeenLastCalledWith(SURFACE, {
				toggledChangeIds: [CHANGES[0], CHANGES[1]],
				explorationSessionId: null,
			}),
		);
		expect(store.visiblePreviewChangeIds(SURFACE)).toEqual([CHANGES[0], CHANGES[1]]);
		expect(store.shownPreviewChangeCount(SURFACE)).toBe(2);
		expect(store.isChangeShown(peerChange)).toBe(false);
		expect(store.isChangeShown(changeB)).toBe(false);

		store.closeDrawer();
		expect(store.activePreviewSessions(SURFACE).map((item) => item.id)).toEqual([variantB]);
		await vi.waitFor(() =>
			expect(setPreviewSelection).toHaveBeenLastCalledWith(SURFACE, {
				toggledChangeIds: [],
				explorationSessionId: variantB,
			}),
		);
		expect(store.visiblePreviewChangeIds(SURFACE)).toEqual([changeB]);
		expect(store.shownPreviewChangeCount(SURFACE)).toBe(1);
		store.dispose();
	});

	it("compiles identity/tokens.json from base + preview patches and updates live on approve and rollback", async () => {
		const store = storeWith(undefined, {
			companyName: "Thetaband",
			localInteractive: true,
			synthesize: () => ({ companyId: COMPANY, sites: [], pages: ["mailbox"] }),
		});
		await store.load();
		const identity = store.state.surfaces.find((item) => item.slug === "identity")!;
		await store.openSurface("identity");
		const identitySession = store.workspace(identity.id)!.activeSessions[0]!;
		const tokenChange = identitySession.changes[0]!;
		expect(compiledCompanyIdentity(store.state)?.vars["--q-color-accent"]).toBe("#7c6fd6");

		store.openDrawer(identity.id, identitySession.id);
		const previewed = compiledCompanyIdentity(store.state);
		expect(previewed).not.toBeNull();
		expect(previewed?.vars["--q-color-accent"]).toBe("#6f61cf");
		expect(previewed?.vars["--brand-accent"]).toBe("#6f61cf");
		expect(previewed?.css).toContain("--q-color-accent: #6f61cf;");

		store.closeDrawer();
		expect(store.companyIdentityTokens()?.vars["--q-color-accent"]).toBe("#7c6fd6");

		store.openDrawer(identity.id, identitySession.id);
		expect(store.companyIdentityTokens()?.vars["--q-color-accent"]).toBe("#6f61cf");

		store.setMode("live");
		expect(store.companyIdentityTokens()?.vars["--q-color-accent"]).toBe("#7c6fd6");

		store.setMode("preview");
		await store.approveChange(identitySession.id, tokenChange.id);
		store.setMode("live");
		expect(store.companyIdentityTokens()?.vars["--q-color-accent"]).toBe("#6f61cf");

		await store.rollbackChange(tokenChange.id);
		expect(store.companyIdentityTokens()?.vars["--q-color-accent"]).toBe("#7c6fd6");
		store.dispose();
	});

	it("puts the local studio base back when Undo follows Approve all", async () => {
		const store = storeWith(undefined, {
			companyName: "Thetaband",
			localInteractive: true,
			synthesize: () => ({ companyId: COMPANY, sites: [], pages: ["mailbox"] }),
		});
		await store.load();
		const identity = store.state.surfaces.find((item) => item.slug === "identity")!;
		await store.openSurface("identity");
		const identitySession = store.workspace(identity.id)!.activeSessions[0]!;
		const staged = identitySession.changes.filter((item) => item.status === "staged").map((item) => item.id);
		store.setMode("live");
		const before = store.companyIdentityTokens()?.vars["--q-color-accent"];

		expect(await store.approveAll(identitySession.id)).toBe(true);
		expect(store.companyIdentityTokens()?.vars["--q-color-accent"]).not.toBe(before);
		expect(store.state.undo?.changeIds).toEqual(staged);

		expect(await store.undo()).toBe(true);
		expect(store.companyIdentityTokens()?.vars["--q-color-accent"]).toBe(before);
		expect(
			store
				.session(identitySession.id)
				?.changes.filter((item) => staged.includes(item.id))
				.map((item) => item.status),
		).toEqual(staged.map(() => "staged"));
		store.dispose();
	});

	it("stays disabled when qorpera_surfaces_enabled returns false or is missing", async () => {
		const ownerA = {};
		const listSurfaces = vi.fn(async () => [summary()]);
		const bootstrapCompanySurfaces = vi.fn(async () => [summary()]);
		const disabledStore = storeWith(
			fakeClient({
				isSurfacesEnabled: vi.fn(async () => false),
				listSurfaces,
				bootstrapCompanySurfaces,
			}),
		);
		attachSurfaces(ownerA, disabledStore);
		expect(surfacesOf(ownerA)).toBeUndefined();
		await disabledStore.load();
		expect(disabledStore.state.source).toBe("disabled");
		expect(disabledStore.state.surfaces).toEqual([]);
		expect(surfacesOf(ownerA)).toBeUndefined();
		expect(surfacesDisabledOf(ownerA)).toBe(true);
		expect(listSurfaces).not.toHaveBeenCalled();
		expect(bootstrapCompanySurfaces).not.toHaveBeenCalled();
		disabledStore.dispose();

		const ownerB = {};
		const missingStore = storeWith(
			fakeClient({
				isSurfacesEnabled: vi.fn(async () => Promise.reject(new CloudSurfacesError("missing", "PGRST202"))),
				listSurfaces,
			}),
		);
		attachSurfaces(ownerB, missingStore);
		await missingStore.load();
		expect(missingStore.state.source).toBe("disabled");
		expect(missingStore.state.error).toBeUndefined();
		expect(surfacesOf(ownerB)).toBeUndefined();
		expect(surfacesDisabledOf(ownerB)).toBe(true);
		missingStore.dispose();
	});

	it("mints a pass for the last preview that built beside a failed one and keeps it across refreshes", async () => {
		const mintPreviewPass = vi.fn(async (previewId: string) => ({
			previewId,
			doorActionUrl: `https://thetaband--p${previewId.slice(-8)}.qorpera.com/__qorpera/member`,
			memberPass: VALID_PASS,
		}));
		const failedFrame = previewFrame({
			previewId: PREVIEW_IDS[0],
			status: "failed",
			doorActionUrl: null,
			memberPass: null,
			errorDetail: "PREVIEW_BUILD_FAILED\nlog",
			kept: { previewId: PREVIEW_IDS[1], doorActionUrl: null, memberPass: null },
			fixing: true,
		});
		const client = fakeClient({
			isSurfacesEnabled: vi.fn(async () => true),
			getSurfaceWorkspace: vi.fn(async () =>
				workspace([session(["staged"])], {
					previewState: { surfaceId: SURFACE, mode: "single", primary: failedFrame, compareFrames: [] },
				}),
			),
			setPreviewSelection: vi.fn(async () => ({
				surfaceId: SURFACE,
				mode: "single" as const,
				primary: failedFrame,
				compareFrames: [],
			})),
			mintPreviewPass,
		});
		const store = storeWith(client);
		await store.load();
		await store.openSurface("website");
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(mintPreviewPass).not.toHaveBeenCalledWith(PREVIEW_IDS[0]);

		expect(await store.remintPreviewPass(SURFACE, PREVIEW_IDS[1])).toBe(true);
		const kept = store.workspace(SURFACE)!.previewState.primary.kept;
		expect(kept).toEqual({
			previewId: PREVIEW_IDS[1],
			doorActionUrl: `https://thetaband--p${PREVIEW_IDS[1].slice(-8)}.qorpera.com/__qorpera/member`,
			memberPass: VALID_PASS,
		});
		expect(store.workspace(SURFACE)!.previewState.primary.memberPass).toBeNull();

		await store.refreshWorkspace(SURFACE);
		expect(store.workspace(SURFACE)!.previewState.primary.kept?.memberPass).toBe(VALID_PASS);
		store.dispose();
	});

	it("mints preview passes automatically when ready primary or compare previews arrive without a pass", async () => {
		const mintPreviewPass = vi.fn(async (previewId: string) => ({
			previewId,
			doorActionUrl: `https://thetaband--p${previewId.slice(-8)}.qorpera.com/__qorpera/member`,
			memberPass: VALID_PASS,
		}));
		const client = fakeClient({
			isSurfacesEnabled: vi.fn(async () => true),
			getSurfaceWorkspace: vi.fn(async () =>
				workspace([session(["staged"])], {
					previewState: {
						surfaceId: SURFACE,
						mode: "compare",
						primary: previewFrame({
							previewId: PREVIEW_IDS[0],
							status: "ready",
							doorActionUrl: null,
							memberPass: null,
						}),
						compareFrames: [
							{
								sessionId: SESSION,
								label: "Variant B",
								frame: previewFrame({
									previewId: PREVIEW_IDS[1],
									status: "ready",
									doorActionUrl: null,
									memberPass: null,
								}),
							},
						],
					},
				}),
			),
			mintPreviewPass,
		});
		const store = storeWith(client);
		await store.load();
		await store.openSurface("website");
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(mintPreviewPass).toHaveBeenCalledWith(PREVIEW_IDS[0]);
		expect(mintPreviewPass).toHaveBeenCalledWith(PREVIEW_IDS[1]);
		const ws = store.workspace(SURFACE)!;
		expect(ws.previewState.primary.memberPass).toBe(VALID_PASS);
		expect(ws.previewState.primary.doorActionUrl).toContain(PREVIEW_IDS[0].slice(-8));
		expect(ws.previewState.compareFrames[0]?.frame.memberPass).toBe(VALID_PASS);
		expect(ws.previewState.compareFrames[0]?.frame.doorActionUrl).toContain(PREVIEW_IDS[1].slice(-8));
		store.dispose();
	});

	it("keeps loading on transient isSurfacesEnabled network errors and recovers on retry", async () => {
		const owner = {};
		let attempts = 0;
		const isSurfacesEnabled = vi.fn(async () => {
			attempts += 1;
			if (attempts === 1) throw new Error("Failed to fetch");
			return true;
		});
		const store = storeWith(fakeClient({ isSurfacesEnabled }));
		attachSurfaces(owner, store);

		await store.load();
		expect(store.state.source).toBe("loading");
		expect(surfacesDisabledOf(owner)).toBe(false);
		expect(surfacesOf(owner)).toBeUndefined();

		await store.load();
		expect(store.state.source).toBe("cloud");
		expect(surfacesDisabledOf(owner)).toBe(false);
		expect(surfacesOf(owner)).toBe(store);
		store.dispose();
	});

	it("skips redundant undo RPCs when a folder batch undo already restored sibling changes", async () => {
		const undoSurfaceChange = vi.fn(async () => session(["staged", "staged"]));
		const client = fakeClient({
			approveSessionAll: vi.fn(async () => session(["merged", "merged"])),
			undoSurfaceChange,
		});
		const store = storeWith(client);
		await store.load();
		await store.openSurface("website");
		await store.approveAll(SESSION);
		expect(store.state.undo?.changeIds).toEqual([CHANGES[0], CHANGES[1]]);

		await store.undo();
		expect(undoSurfaceChange).toHaveBeenCalledTimes(1);
		expect(undoSurfaceChange).toHaveBeenCalledWith(CHANGES[0]);
		store.dispose();
	});

	it("auto-composes preview selection once for cloud code_repo surfaces with newly staged changes and retries after transient failure without setting state.error", async () => {
		let attempts = 0;
		let serverPreview: SurfaceWorkspace["previewState"] | undefined;
		const readyPreview = {
			surfaceId: SURFACE,
			mode: "single" as const,
			primary: previewFrame({
				status: "composing",
				toggledChangeIds: [CHANGES[0]],
			}),
			compareFrames: [],
		};
		let staged = false;
		const setPreviewSelection = vi.fn(async (_surfaceId: string, selection: { toggledChangeIds: string[] }) => {
			if (selection.toggledChangeIds.length === 0) return workspace([]).previewState;
			attempts += 1;
			if (attempts === 1) throw new Error("transient offline");
			serverPreview = readyPreview;
			return readyPreview;
		});
		const client = fakeClient({
			getSurfaceWorkspace: vi.fn(async () =>
				workspace(
					[staged ? session(["staged"]) : session([], { state: "running" })],
					serverPreview ? { previewState: serverPreview } : {},
				),
			),
			setPreviewSelection,
		});
		const store = storeWith(client);
		await store.load();
		await store.openSurface("website");
		store.openDrawer(SURFACE, SESSION);
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(setPreviewSelection).toHaveBeenCalledTimes(1);
		expect(store.state.error).toBeUndefined();
		setPreviewSelection.mockClear();

		staged = true;
		await store.openSurface("website");
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(setPreviewSelection).toHaveBeenCalledTimes(1);
		expect(setPreviewSelection).toHaveBeenCalledWith(SURFACE, {
			toggledChangeIds: [CHANGES[0]],
			explorationSessionId: null,
		});
		expect(store.state.error).toBeUndefined();

		await store.openSurface("website");
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(setPreviewSelection).toHaveBeenCalledTimes(2);
		expect(store.workspace(SURFACE)?.previewState.primary.status).toBe("composing");

		await store.openSurface("website");
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(setPreviewSelection).toHaveBeenCalledTimes(2);
		store.dispose();
	});

	it("compiles live company identity tokens from folder-relative staged patches on the identity surface", async () => {
		const identity = summary({
			id: "22222222-2222-4222-8222-222222222291",
			slug: "identity",
			title: "Identity",
			archetype: "studio",
			kind: "identity",
			isGlobal: true,
			sourceKind: "folder",
			repositoryKey: null,
			folderRoot: "identity",
			siteSlug: null,
			previewMode: "studio_overlay",
			liveUrl: null,
		});
		const c1 = change(CHANGES[0], 1, "staged", {
			surfaceId: identity.id,
			kind: "folder_patch",
			title: "Update accent",
			affectedPaths: ["tokens.json"],
			patchManifest: [{ op: "merge_json", path: "tokens.json", patch: { colors: { accent: "#c9643b" } } }],
		});
		const idSession = session(["staged"], { surfaceId: identity.id, changes: [c1] });
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [identity, summary()]),
				getSurfaceWorkspace: vi.fn(async () => workspace([idSession], { surface: identity })),
			}),
			{
				loadCloudFiles: vi.fn(async () =>
					folderContents({
						"identity/tokens.json": JSON.stringify({ colors: { primary: "#18181b", accent: "#2563eb" } }),
					}),
				),
			},
		);
		await store.load();
		await store.openSurface("identity");
		await Promise.resolve();
		expect(store.companyIdentityTokens()?.vars["--q-color-accent"]).toBe("#2563eb");
		store.openDrawer(identity.id, idSession.id);

		const tokens = store.companyIdentityTokens();
		expect(tokens?.vars["--q-color-primary"]).toBe("#18181b");
		expect(tokens?.vars["--q-color-accent"]).toBe("#c9643b");
		store.dispose();
	});

	it("keeps merging folder_patch active on approveAll, overlays optimistic base until post-merge cloud files settle, and refreshes immediately on publish and folder hints", async () => {
		vi.useFakeTimers();
		const identityId = "22222222-2222-4222-8222-222222222271";
		const identity = summary({
			id: identityId,
			slug: "identity",
			title: "Identity",
			archetype: "studio",
			sourceKind: "folder",
			folderRoot: "identity",
			kind: "identity",
			isGlobal: true,
			siteSlug: null,
			liveUrl: null,
		});
		const oldTokens = JSON.stringify({ colors: { accent: "#111111" } });
		const newTokens = JSON.stringify({ colors: { accent: "#ff5500" } });
		const patchManifest = [
			{ op: "merge_json" as const, path: "tokens.json", patch: { colors: { accent: "#ff5500" } } },
		];
		const stagedChange = change(CHANGES[0], 1, "staged", {
			surfaceId: identityId,
			kind: "folder_patch",
			affectedPaths: ["identity/tokens.json"],
			patchManifest,
		});
		const mergingChange = change(CHANGES[0], 1, "merging", {
			surfaceId: identityId,
			kind: "folder_patch",
			affectedPaths: ["identity/tokens.json"],
			patchManifest,
		});
		const mergedChange = change(CHANGES[0], 1, "merged", {
			surfaceId: identityId,
			kind: "folder_patch",
			affectedPaths: ["identity/tokens.json"],
			patchManifest,
		});
		const stagedSession = session(["staged"], { surfaceId: identityId, changes: [stagedChange] });
		const mergingSession = session(["merging"], { surfaceId: identityId, changes: [mergingChange] });
		const mergedSession = session(["merged"], { surfaceId: identityId, state: "completed", changes: [mergedChange] });

		const postMergeFiles = deferred<Record<string, string>>();
		const postPublishFiles = deferred<Record<string, string>>();
		const publishRpc = deferred<ReturnType<typeof summary>>();
		let loadCount = 0;
		const loadCloudFiles = vi.fn(async () => {
			loadCount += 1;
			if (loadCount === 1) return folderContents({ "identity/tokens.json": oldTokens });
			if (loadCount === 2) return folderContents(await postMergeFiles.promise);
			if (loadCount === 3) return folderContents(await postPublishFiles.promise);
			return folderContents({ "identity/tokens.json": JSON.stringify({ colors: { accent: "#00aa66" } }) });
		});

		const getSurfaceWorkspace = vi
			.fn()
			.mockResolvedValueOnce(workspace([stagedSession], { surface: identity }))
			.mockResolvedValue(
				workspace([], {
					surface: { ...identity, hasUnpublishedChanges: true, unpublishedChangeCount: 1 },
					recentHistory: [mergedSession],
				}),
			);

		const client = fakeClient({
			listSurfaces: vi.fn(async () => [identity]),
			getSurfaceWorkspace,
			approveSessionAll: vi.fn(async () => mergingSession),
			publishSurface: vi.fn(() => publishRpc.promise),
		});

		const store = storeWith(client, { loadCloudFiles, realtimeLive: () => true });
		await store.load();
		await store.openSurface("identity");
		await Promise.resolve();
		expect(loadCloudFiles).toHaveBeenCalledTimes(1);
		expect(store.surfaceUpdatePhase(identityId)).toBeNull();

		await store.approveAll(SESSION);
		expect(store.workspace(identityId)?.activeSessions).toHaveLength(1);
		expect(store.surfaceUpdatePhase(identityId)).toBe("merging");

		await store.refreshWorkspace(identityId);
		expect(store.workspace(identityId)?.activeSessions).toHaveLength(0);
		expect(store.surfaceUpdatePhase(identityId)).toBe("updating");
		expect(loadCloudFiles).toHaveBeenCalledTimes(2);
		expect(JSON.parse(effectiveStudioBaseFiles(store.state, identityId)?.["identity/tokens.json"] ?? "{}")).toEqual({
			colors: { accent: "#ff5500" },
		});
		expect(compiledCompanyIdentity(store.state)?.vars["--q-color-accent"]).toBe("#ff5500");

		postMergeFiles.resolve({ "identity/tokens.json": newTokens });
		await Promise.resolve();
		await Promise.resolve();
		expect(store.surfaceUpdatePhase(identityId)).toBeNull();
		expect(store.state.pendingStudioPatches[identityId]).toBeUndefined();
		expect(store.state.cloudSurfaceFiles[identityId]?.["identity/tokens.json"]).toBe(newTokens);

		const publishPromise = store.publish(identityId);
		expect(store.surfaceUpdatePhase(identityId)).toBe("publishing");
		publishRpc.resolve({
			...identity,
			hasUnpublishedChanges: false,
			unpublishedChangeCount: 0,
		});
		await publishPromise;
		expect(loadCloudFiles).toHaveBeenCalledTimes(3);
		expect(store.surfaceUpdatePhase(identityId)).toBe("updating");

		store.onFolderHint();
		vi.advanceTimersByTime(60);
		postPublishFiles.resolve({ "identity/tokens.json": newTokens });
		await Promise.resolve();
		await Promise.resolve();
		await Promise.resolve();
		expect(loadCloudFiles).toHaveBeenCalledTimes(4);
		expect(store.surfaceUpdatePhase(identityId)).toBeNull();
		expect(store.state.cloudSurfaceFiles[identityId]?.["identity/tokens.json"]).toContain("#00aa66");
		store.dispose();
	});

	it("lists roots and reads studio files in parallel via readSurfaceFolderFiles", async () => {
		let activeLists = 0;
		let maxConcurrentLists = 0;
		let activeReads = 0;
		let maxConcurrentReads = 0;
		const encoder = new TextEncoder();
		const listGateA = deferred<void>();
		const listGateB = deferred<void>();
		const bothListsStarted = deferred<void>();
		const bothReadsStarted = deferred<void>();
		const readGates = [deferred<void>(), deferred<void>()];
		const folder = {
			list: vi.fn(async (parent: string | null) => {
				activeLists += 1;
				maxConcurrentLists = Math.max(maxConcurrentLists, activeLists);
				if (activeLists === 2) bothListsStarted.resolve();
				if (parent === "identity") await listGateA.promise;
				else await listGateB.promise;
				activeLists -= 1;
				if (parent === "identity") {
					return {
						entries: [
							{ path: "identity/tokens.json", kind: "file", file: { bytes: 16, id: 0 } },
							{ path: "identity/voice.md", kind: "file", file: { bytes: 16, id: 1 } },
							{ path: "identity/logo.png", kind: "file", file: { bytes: 16, id: 2 } },
						],
					};
				}
				return { entries: [] };
			}),
			readFile: vi.fn(async (file: { readonly bytes: number; readonly id: number }) => {
				activeReads += 1;
				maxConcurrentReads = Math.max(maxConcurrentReads, activeReads);
				if (activeReads === 2) bothReadsStarted.resolve();
				await readGates[file.id]!.promise;
				activeReads -= 1;
				return encoder.encode(file.id === 0 ? '{"accent":"#fff"}' : "Calm voice");
			}),
		};

		const promise = readSurfaceFolderFiles(
			folder,
			["identity", "QorperaOS/surfaces/identity/notes"],
			new AbortController().signal,
		);
		await bothListsStarted.promise;
		expect(maxConcurrentLists).toBe(2);
		listGateA.resolve();
		listGateB.resolve();
		await bothReadsStarted.promise;
		expect(maxConcurrentReads).toBe(2);
		readGates[0]!.resolve();
		readGates[1]!.resolve();

		expect(await promise).toEqual({
			files: {
				"identity/tokens.json": '{"accent":"#fff"}',
				"identity/voice.md": "Calm voice",
			},
			binaries: {},
		});
	});

	it("lists a studio's models, pictures, and breakdown voice clips beside its text files and scripts, three folders deep, by reference, without reading them", async () => {
		const file = (seed: string, bytes: number, mediaType: string) => ({
			manifestSha256: seed.repeat(64).slice(0, 64),
			fileSha256: `f${seed.repeat(63)}`,
			bytes,
			mediaType,
			executable: false,
		});
		const entries: Record<string, { path: string; kind: string; file: ReturnType<typeof file> | null }[]> = {
			product: [
				{ path: "product/specs.json", kind: "file", file: file("1", 20, "application/json") },
				{ path: "product/headband.glb", kind: "file", file: file("2", 4000, "model/gltf-binary") },
				{ path: "product/scan.glb", kind: "file", file: file("3", 9000, "application/octet-stream") },
				{
					path: "product/huge.glb",
					kind: "file",
					file: file("4", STUDIO_BINARY_MAX_BYTES + 1, "model/gltf-binary"),
				},
				{ path: "product/odd.glb", kind: "file", file: file("5", 10, "text/plain") },
				{ path: "product/firmware.bin", kind: "file", file: file("6", 10, "application/octet-stream") },
				{ path: "product/renders", kind: "folder", file: null },
				{ path: "product/breakdowns", kind: "folder", file: null },
				{ path: "product/node_modules", kind: "folder", file: null },
			],
			"product/renders": [
				{ path: "product/renders/front.webp", kind: "file", file: file("7", 300, "image/webp") },
				{ path: "product/renders/deep", kind: "folder", file: null },
			],
			"product/renders/deep": [
				{ path: "product/renders/deep/app.js", kind: "file", file: file("8", 30, "text/javascript") },
				{ path: "product/renders/deep/deeper", kind: "folder", file: null },
			],
			"product/renders/deep/deeper": [{ path: "product/renders/deep/deeper/deepest", kind: "folder", file: null }],
			"product/breakdowns": [{ path: "product/breakdowns/intro", kind: "folder", file: null }],
			"product/breakdowns/intro": [
				{ path: "product/breakdowns/intro/scenes.js", kind: "file", file: file("9", 40, "text/javascript") },
				{ path: "product/breakdowns/intro/voice", kind: "folder", file: null },
			],
			"product/breakdowns/intro/voice": [
				{ path: "product/breakdowns/intro/voice/0123abcd.wav", kind: "file", file: file("a", 500, "audio/wav") },
				{ path: "product/breakdowns/intro/voice/1123abcd.mp4", kind: "file", file: file("b", 400, "audio/mp4") },
				{ path: "product/breakdowns/intro/voice/2123abcd.mp3", kind: "file", file: file("c", 350, "audio/mpeg") },
				{ path: "product/breakdowns/intro/voice/3123abcd.webm", kind: "file", file: file("d", 320, "audio/webm") },
			],
		};
		const folder = {
			list: vi.fn(async (parent: string | null) => ({ entries: entries[parent ?? ""] ?? [] })),
			readFile: vi.fn(async () => new TextEncoder().encode('{"overview":{"weight":"44 g"}}')),
		};
		const read = await readSurfaceFolderFiles(folder, ["product"], new AbortController().signal);
		expect(read.files).toEqual({
			"product/specs.json": '{"overview":{"weight":"44 g"}}',
			"product/renders/deep/app.js": '{"overview":{"weight":"44 g"}}',
			"product/breakdowns/intro/scenes.js": '{"overview":{"weight":"44 g"}}',
		});
		expect(read.binaries).toEqual({
			"product/headband.glb": file("2", 4000, "model/gltf-binary"),
			"product/scan.glb": file("3", 9000, "application/octet-stream"),
			"product/renders/front.webp": file("7", 300, "image/webp"),
			"product/breakdowns/intro/voice/0123abcd.wav": file("a", 500, "audio/wav"),
			"product/breakdowns/intro/voice/1123abcd.mp4": file("b", 400, "audio/mp4"),
			"product/breakdowns/intro/voice/2123abcd.mp3": file("c", 350, "audio/mpeg"),
			"product/breakdowns/intro/voice/3123abcd.webm": file("d", 320, "audio/webm"),
		});
		expect(folder.readFile).toHaveBeenCalledTimes(3);
		const listed = folder.list.mock.calls.map(([parent]) => parent);
		expect(listed).toEqual([
			"product",
			"product/renders",
			"product/breakdowns",
			"product/renders/deep",
			"product/breakdowns/intro",
			"product/renders/deep/deeper",
			"product/breakdowns/intro/voice",
		]);
		expect(listed).not.toContain("product/renders/deep/deeper/deepest");
	});

	it("prioritizes breakdown scenes.js ahead of loose SVGs, notes, and large reports", async () => {
		const bigReport = "r".repeat(240_000);
		const entries: Record<
			string,
			{ path: string; kind: "file" | "folder"; file: { path: string; bytes: number } | null }[]
		> = {
			product: [
				...Array.from({ length: 5 }, (_, idx) => ({
					path: `product/a-report-${idx}.report.json`,
					kind: "file" as const,
					file: { path: `product/a-report-${idx}.report.json`, bytes: bigReport.length },
				})),
				...Array.from({ length: 35 }, (_, idx) => ({
					path: `product/mark-${String(idx).padStart(2, "0")}.svg`,
					kind: "file" as const,
					file: { path: `product/mark-${String(idx).padStart(2, "0")}.svg`, bytes: 120 },
				})),
				{ path: "product/breakdowns", kind: "folder", file: null },
			],
			"product/breakdowns": [{ path: "product/breakdowns/intro", kind: "folder", file: null }],
			"product/breakdowns/intro": [
				{
					path: "product/breakdowns/intro/scenes.js",
					kind: "file",
					file: { path: "product/breakdowns/intro/scenes.js", bytes: 4_000 },
				},
				{
					path: "product/breakdowns/intro/explainer.json",
					kind: "file",
					file: { path: "product/breakdowns/intro/explainer.json", bytes: 48 },
				},
				{ path: "product/breakdowns/intro/voice", kind: "folder", file: null },
			],
			"product/breakdowns/intro/voice": [
				{
					path: "product/breakdowns/intro/voice/clips.json",
					kind: "file",
					file: { path: "product/breakdowns/intro/voice/clips.json", bytes: 96 },
				},
			],
		};
		const folder = {
			list: vi.fn(async (parent: string | null) => ({ entries: entries[parent ?? ""] ?? [] })),
			readFile: vi.fn(async (item: { readonly path: string; readonly bytes: number }) =>
				new TextEncoder().encode(item.path.endsWith(".report.json") ? bigReport : `content:${item.path}`),
			),
		};
		const { files } = await readSurfaceFolderFiles(folder, ["product"], new AbortController().signal);
		expect(files["product/breakdowns/intro/scenes.js"]).toBe("content:product/breakdowns/intro/scenes.js");
		expect(files["product/breakdowns/intro/explainer.json"]).toBe("content:product/breakdowns/intro/explainer.json");
		expect(files["product/breakdowns/intro/voice/clips.json"]).toBe(
			"content:product/breakdowns/intro/voice/clips.json",
		);
	});

	it("keeps a studio's binaries beside its files and reads each one's bytes once", async () => {
		const studioId = "22222222-2222-4222-8222-222222222240";
		const studio = summary({
			id: studioId,
			slug: "product",
			title: "Product",
			archetype: "studio",
			kind: "product",
			sourceKind: "folder",
			repositoryKey: null,
			folderRoot: "product",
			siteSlug: null,
			previewMode: "studio_overlay",
			liveUrl: null,
		});
		const model: StudioBinaryRef = {
			manifestSha256: "a".repeat(64),
			fileSha256: "b".repeat(64),
			bytes: 3,
			mediaType: "model/gltf-binary",
		};
		const other: StudioBinaryRef = { ...model, fileSha256: "c".repeat(64) };
		const readCloudBinary = vi.fn(async (ref: StudioBinaryRef) =>
			ref === other ? Promise.reject(new Error("gone")) : new Uint8Array([1, 2, 3]),
		);
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [studio]),
				getSurfaceWorkspace: vi.fn(async () => workspace([], { surface: studio })),
			}),
			{
				loadCloudFiles: vi.fn(async () =>
					folderContents({ "product/specs.json": "{}" }, { "product/model.glb": model }),
				),
				readCloudBinary,
			},
		);
		await store.load();
		await store.refreshCloudFiles(studio);
		expect(store.state.cloudSurfaceBinaries[studioId]).toEqual({ "product/model.glb": model });
		expect(effectiveStudioBaseBinaries(store.state, studioId)).toEqual({ "product/model.glb": model });

		const signal = new AbortController().signal;
		expect([...(await store.readStudioBinary(model, signal))]).toEqual([1, 2, 3]);
		expect([...(await store.readStudioBinary({ ...model }, signal))]).toEqual([1, 2, 3]);
		expect(readCloudBinary).toHaveBeenCalledTimes(1);
		await expect(store.readStudioBinary(other, signal)).rejects.toThrow("gone");
		await expect(store.readStudioBinary(other, signal)).rejects.toThrow("gone");
		expect(readCloudBinary).toHaveBeenCalledTimes(3);
		const stopped = new AbortController();
		stopped.abort();
		expect(() => store.readStudioBinary(model, stopped.signal)).toThrow();

		store.dispose();
	});

	it("gives the local sandbox's Product a real headband model, fetched from the app's own file only when asked", async () => {
		const file = readFileSync(new URL(`../public/${SAMPLE_HEADBAND_PATH.slice(2)}`, import.meta.url));
		const fetched = vi.fn(async (address: URL) => {
			expect(address.href).toBe(
				`https://app.example/assets/surfaces/samples/headband.glb?v=${SAMPLE_HEADBAND.fileSha256.slice(0, 12)}`,
			);
			return new Response(new Uint8Array(file));
		});
		vi.stubGlobal("document", {
			baseURI: "https://app.example/",
			visibilityState: "visible",
			addEventListener: () => undefined,
			removeEventListener: () => undefined,
		});
		vi.stubGlobal("fetch", fetched);
		try {
			const store = storeWith(undefined, { companyName: "Thetaband", localInteractive: true });
			await store.load();
			const product = store.state.surfaces.find((surface) => surface.slug === "product")!;
			const glb = store.state.localStudioBinaries[product.id]!["product/headband.glb"]!;
			expect(glb).toEqual(SAMPLE_HEADBAND);
			expect(glb.bytes).toBe(file.byteLength);
			expect(glb.fileSha256).toBe(createHash("sha256").update(file).digest("hex"));
			expect(fetched).not.toHaveBeenCalled();
			const bytes = await store.readStudioBinary(glb, new AbortController().signal);
			expect(Buffer.from(bytes).equals(file)).toBe(true);
			await store.readStudioBinary(glb, new AbortController().signal);
			expect(fetched).toHaveBeenCalledTimes(1);
			expect(JSON.parse(store.state.localStudioBase[product.id]!["product/object.json"]!).model).toBe(
				"headband.glb",
			);
			store.dispose();
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("keeps read model bytes up to 64 MiB in all, and never a file over half of that", async () => {
		const mib = 1024 * 1024;
		const ref = (seed: string, bytes: number): StudioBinaryRef => ({
			manifestSha256: seed.repeat(64),
			fileSha256: seed.repeat(64),
			bytes,
			mediaType: "model/gltf-binary",
		});
		const readCloudBinary = vi.fn(async () => new Uint8Array([1]));
		const store = storeWith(fakeClient({ listSurfaces: vi.fn(async () => []) }), { readCloudBinary });
		const signal = new AbortController().signal;
		const a = ref("a", 20 * mib);
		const b = ref("b", 20 * mib);
		const c = ref("c", 20 * mib);
		const d = ref("d", 20 * mib);
		const big = ref("e", 33 * mib);
		expect(MAX_CACHED_BINARY_BYTES).toBe(64 * mib);
		for (const file of [a, b, c, a]) await store.readStudioBinary(file, signal);
		expect(readCloudBinary).toHaveBeenCalledTimes(3);
		await store.readStudioBinary(d, signal);
		await store.readStudioBinary(a, signal);
		expect(readCloudBinary).toHaveBeenCalledTimes(4);
		await store.readStudioBinary(b, signal);
		expect(readCloudBinary).toHaveBeenCalledTimes(5);
		await store.readStudioBinary(big, signal);
		await store.readStudioBinary(big, signal);
		expect(readCloudBinary).toHaveBeenCalledTimes(7);
		await store.readStudioBinary(a, signal);
		expect(readCloudBinary).toHaveBeenCalledTimes(7);
		store.dispose();
	});

	it("polls composing/building previews, deduplicates in-flight polls, and pauses when the tab is hidden", async () => {
		vi.useFakeTimers();
		const fakeDoc = new EventTarget() as EventTarget & { visibilityState: DocumentVisibilityState };
		fakeDoc.visibilityState = "visible";
		const prevDocument = globalThis.document;
		Object.defineProperty(globalThis, "document", { configurable: true, value: fakeDoc });
		try {
			let pendingPoll = deferred<ReturnType<typeof workspace>>();
			let calls = 0;
			const client = fakeClient({
				getSurfaceWorkspace: vi.fn(async () => {
					calls += 1;
					if (calls === 1) {
						return workspace([session(["staged"])], {
							previewState: {
								surfaceId: SURFACE,
								mode: "single",
								primary: previewFrame({ status: "building", doorActionUrl: null, memberPass: null }),
								compareFrames: [],
							},
						});
					}
					return pendingPoll.promise;
				}),
			});
			const store = storeWith(client, { realtimeLive: () => false });
			await store.load();
			await store.openSurface("website");
			expect(calls).toBe(1);

			vi.advanceTimersByTime(4_100);
			expect(calls).toBe(2);
			vi.advanceTimersByTime(4_100);
			expect(calls).toBe(2);

			pendingPoll.resolve(
				workspace([session(["staged"])], {
					previewState: {
						surfaceId: SURFACE,
						mode: "single",
						primary: previewFrame({ status: "composing", doorActionUrl: null, memberPass: null }),
						compareFrames: [],
					},
				}),
			);
			await vi.advanceTimersByTimeAsync(0);

			fakeDoc.visibilityState = "hidden";
			fakeDoc.dispatchEvent(new Event("visibilitychange"));
			vi.advanceTimersByTime(12_000);
			expect(calls).toBe(2);

			pendingPoll = deferred<ReturnType<typeof workspace>>();
			fakeDoc.visibilityState = "visible";
			fakeDoc.dispatchEvent(new Event("visibilitychange"));
			expect(calls).toBe(3);

			pendingPoll.resolve(workspace([session(["staged"])]));
			await vi.advanceTimersByTimeAsync(0);
			store.dispose();
		} finally {
			Object.defineProperty(globalThis, "document", { configurable: true, value: prevDocument });
		}
	});

	it("coalesces rapid preview selection toggles and syncs setSessionChatOpen when switching exploration variants", async () => {
		const firstSync = deferred<ReturnType<typeof workspace>["previewState"]>();
		const secondSync = deferred<ReturnType<typeof workspace>["previewState"]>();
		const selections: { toggledChangeIds: string[]; explorationSessionId: string | null }[] = [];
		const setPreviewSelection = vi.fn(
			async (_surfaceId: string, sel: { toggledChangeIds: string[]; explorationSessionId: string | null }) => {
				selections.push(sel);
				return selections.length === 1 ? firstSync.promise : secondSync.promise;
			},
		);
		const setSessionChatOpen = vi.fn(async () => session(["staged"]));
		const variantA = session(["staged"], {
			id: "33333333-3333-4333-8333-333333333301",
			explorationId: "66666666-6666-4666-8666-666666666601",
			explorationVariantLabel: "Calm",
		});
		const variantB = session(["staged"], {
			id: "33333333-3333-4333-8333-333333333302",
			explorationId: "66666666-6666-4666-8666-666666666601",
			explorationVariantLabel: "Bold",
		});
		const baseSession = session(["staged", "staged"]);
		const client = fakeClient({
			getSurfaceWorkspace: vi.fn(async () =>
				workspace([baseSession, variantA, variantB], {
					explorations: [
						{
							id: "66666666-6666-4666-8666-666666666601",
							surfaceId: SURFACE,
							title: "Hero explorations",
							status: "open",
							chosenSessionId: null,
							variantSessionIds: [variantA.id, variantB.id],
							createdAt: "2026-10-16T09:00:00.000Z",
							resolvedAt: null,
						},
					],
					previewState: {
						surfaceId: SURFACE,
						mode: "single",
						primary: previewFrame({
							previewId: PREVIEW_IDS[0],
							toggledChangeIds: [],
						}),
						compareFrames: [],
					},
				}),
			),
			setPreviewSelection,
			setSessionChatOpen,
		});
		const store = storeWith(client);
		await store.load();
		await store.openSurface("website");
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(selections).toHaveLength(0);

		store.openDrawer(SURFACE, SESSION);
		await new Promise((resolve) => setTimeout(resolve, 20));
		store.closeDrawer();
		await new Promise((resolve) => setTimeout(resolve, 20));
		store.openDrawer(SURFACE, SESSION);
		await Promise.resolve();
		expect(selections).toHaveLength(0);
		await new Promise((resolve) => setTimeout(resolve, 180));
		expect(selections).toHaveLength(1);
		expect(selections[0]).toEqual({ toggledChangeIds: [CHANGES[0], CHANGES[1]], explorationSessionId: null });

		store.closeDrawer();
		await Promise.resolve();
		firstSync.resolve({
			surfaceId: SURFACE,
			mode: "single",
			primary: previewFrame({ previewId: PREVIEW_IDS[0], toggledChangeIds: [CHANGES[0], CHANGES[1]] }),
			compareFrames: [],
		});
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(selections).toHaveLength(2);
		expect(selections[1]).toEqual({ toggledChangeIds: [], explorationSessionId: variantA.id });

		secondSync.resolve({
			surfaceId: SURFACE,
			mode: "single",
			primary: previewFrame({ previewId: PREVIEW_IDS[1], toggledChangeIds: [] }),
			compareFrames: [],
		});
		await vi.waitFor(() => expect(store.workspace(SURFACE)?.previewState.primary.previewId).toBe(PREVIEW_IDS[1]));
		expect(selections).toHaveLength(2);

		store.openExplorationDrawer(SURFACE, "66666666-6666-4666-8666-666666666601");
		setSessionChatOpen.mockClear();
		const p3 = store.pickVariant(SURFACE, "66666666-6666-4666-8666-666666666601", variantB.id);
		await Promise.resolve();
		expect(setSessionChatOpen).toHaveBeenCalledWith(variantA.id, false);
		expect(setSessionChatOpen).toHaveBeenCalledWith(variantB.id, true);
		await p3;
		store.dispose();
	});

	it("tracks preview pass TTL/consumption, fences stale refreshes, scopes realtime hints, and applies partial multi-step mutations", async () => {
		vi.useFakeTimers();
		let mintCount = 0;
		const mintPreviewPass = vi.fn(async (previewId: string) => {
			mintCount += 1;
			return {
				previewId,
				doorActionUrl: "https://thetaband--p1.qorpera.com/__qorpera/member",
				memberPass: `${VALID_PASS.slice(0, -1)}${mintCount}`,
			};
		});
		const secondSurface = summary({
			id: "22222222-2222-4222-8222-222222222229",
			slug: "brand",
			title: "Brand",
			archetype: "studio",
			siteSlug: null,
			liveUrl: null,
		});
		const staleRefresh = deferred<ReturnType<typeof workspace>>();
		let websiteCalls = 0;
		const getSurfaceWorkspace = vi.fn(async (surfaceId: string) => {
			if (surfaceId === secondSurface.id) return workspace([], { surface: secondSurface });
			websiteCalls += 1;
			if (websiteCalls === 2) {
				return workspace([session(["staged", "staged"])], {
					previewState: {
						surfaceId: SURFACE,
						mode: "single",
						primary: previewFrame({ previewId: PREVIEW_IDS[0], doorActionUrl: null, memberPass: null }),
						compareFrames: [],
					},
				});
			}
			if (websiteCalls === 3) return staleRefresh.promise;
			if (websiteCalls === 4) {
				return workspace([], {
					surface: summary({ title: "Website (refreshed)" }),
					recentHistory: [session(["merged", "merged"], { state: "completed" })],
				});
			}
			return workspace([session(["staged", "staged"])], {
				previewState: {
					surfaceId: SURFACE,
					mode: "single",
					primary: previewFrame({ previewId: PREVIEW_IDS[0], doorActionUrl: null, memberPass: null }),
					compareFrames: [],
				},
			});
		});
		const approveDeferred = deferred<ReturnType<typeof session>>();
		const discardSurfaceSession = vi.fn(async (): Promise<ReturnType<typeof session>> => {
			throw new Error("discard failed");
		});
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [summary(), secondSurface]),
			getSurfaceWorkspace,
			mintPreviewPass,
			approveSurfaceChange: vi.fn(() => approveDeferred.promise),
			approveSessionAll: vi.fn(async () => session(["merged", "merged"])),
			discardSurfaceSession,
		});
		const store = storeWith(client);
		await store.load();
		await store.openSurface("brand");
		await store.openSurface("website");
		await Promise.resolve();
		await Promise.resolve();

		const pass1 = store.workspace(SURFACE)!.previewState.primary.memberPass!;
		expect(store.isPreviewPassUsable(PREVIEW_IDS[0], pass1)).toBe(true);
		vi.advanceTimersByTime(PREVIEW_PASS_TTL_MS + 1_000);
		expect(store.isPreviewPassUsable(PREVIEW_IDS[0], pass1)).toBe(false);

		store.markPreviewPassConsumed(PREVIEW_IDS[0], pass1);
		expect(await store.remintPreviewPass(SURFACE, PREVIEW_IDS[0], pass1)).toBe(true);
		const pass2 = store.workspace(SURFACE)!.previewState.primary.memberPass!;
		expect(pass2).not.toBe(pass1);
		expect(store.isPreviewPassUsable(PREVIEW_IDS[0], pass2)).toBe(true);

		mintPreviewPass.mockRejectedValueOnce(new Error("mint unavailable"));
		expect(await store.remintPreviewPass(SURFACE, PREVIEW_IDS[0], pass2)).toBe(false);
		expect(store.isPreviewPassUsable(PREVIEW_IDS[0], pass2)).toBe(false);

		await store.refreshWorkspace(SURFACE);
		await Promise.resolve();
		await Promise.resolve();
		const pass3 = store.workspace(SURFACE)!.previewState.primary.memberPass!;
		expect(pass3).not.toBe(pass2);
		expect(store.isPreviewPassUsable(PREVIEW_IDS[0], pass3)).toBe(true);

		const slowPromise = store.refreshWorkspace(SURFACE);
		store.openDrawer(SURFACE, SESSION);
		const approvePromise = store.approveChange(SESSION, CHANGES[0]);
		store.closeDrawer();
		approveDeferred.resolve(session(["merged", "merged"], { state: "completed" }));
		expect(await approvePromise).toBe("history");
		expect(store.workspace(SURFACE)?.recentHistory.map((s) => s.id)).toEqual([SESSION]);

		staleRefresh.resolve(workspace([session(["staged", "staged"])]));
		await slowPromise;
		expect(store.workspace(SURFACE)?.recentHistory.map((s) => s.id)).toEqual([SESSION]);
		expect(store.workspace(SURFACE)?.surface.title).toBe("Website (refreshed)");

		getSurfaceWorkspace.mockClear();
		store.onRealtimeHint("surfaces");
		vi.advanceTimersByTime(200);
		expect(getSurfaceWorkspace).toHaveBeenCalledWith(SURFACE, expect.any(AbortSignal));
		expect(getSurfaceWorkspace).not.toHaveBeenCalledWith(secondSurface.id, expect.anything());

		vi.advanceTimersByTime(SURFACE_UNDO_MS);
		await store.approveAll(SESSION);
		expect(store.state.undo).toBeUndefined();

		await store.refreshWorkspace(SURFACE);
		const before = store.session(SESSION);
		expect(await store.discardSession(SESSION)).toBe(false);
		expect(discardSurfaceSession).toHaveBeenCalledWith(SESSION);
		expect(store.session(SESSION)).toBe(before);
		expect(store.state.error).toBe("discard failed");
		store.dispose();
	});

	it("runs a queued dirty refresh and clears updating flags even when an earlier loadCloudFiles call resolves undefined, and matches worker path normalization", async () => {
		const identityId = "22222222-2222-4222-8222-222222222279";
		const identity = summary({
			id: identityId,
			slug: "identity",
			title: "Identity",
			archetype: "studio",
			sourceKind: "folder",
			folderRoot: "identity",
			kind: "identity",
			isGlobal: true,
			siteSlug: null,
			liveUrl: null,
		});
		const firstLoad = deferred<Record<string, string> | undefined>();
		const secondLoad = deferred<Record<string, string> | undefined>();
		let calls = 0;
		const loadCloudFiles = vi.fn(() => {
			calls += 1;
			return (calls === 1 ? firstLoad.promise : secondLoad.promise).then((files) => files && folderContents(files));
		});
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [identity]),
			getSurfaceWorkspace: vi.fn(async () => workspace([], { surface: identity })),
		});
		const store = storeWith(client, { loadCloudFiles });
		await store.load();
		await store.openSurface("identity");
		expect(loadCloudFiles).toHaveBeenCalledTimes(1);
		expect(store.isCloudFilesLoading(identityId)).toBe(true);

		const dirtyRefresh = store.refreshCloudFiles(identity, { visible: true });
		expect(store.surfaceUpdatePhase(identityId)).toBe("updating");

		firstLoad.resolve(undefined);
		await dirtyRefresh;
		await Promise.resolve();
		expect(loadCloudFiles).toHaveBeenCalledTimes(2);
		expect(store.surfaceUpdatePhase(identityId)).toBe("updating");

		secondLoad.resolve({ "identity/tokens.json": '{"colors":{"accent":"#336699"}}' });
		await Promise.resolve();
		await Promise.resolve();
		expect(store.isCloudFilesLoading(identityId)).toBe(false);
		expect(store.surfaceUpdatePhase(identityId)).toBeNull();
		expect(store.state.cloudSurfaceFiles[identityId]?.["identity/tokens.json"]).toContain("#336699");

		expect(
			normalizeStudioPatchOps(
				[
					{ op: "write_text", path: "QorperaOS/surfaces/identity/notes/a.md", content: "note" },
					{ op: "write_text", path: "identity/tokens.json", content: "{}" },
					{ op: "write_text", path: "voice.md", content: "hi" },
				],
				"identity",
			).map((op) => op.path),
		).toEqual(["identity/QorperaOS/surfaces/identity/notes/a.md", "identity/tokens.json", "identity/voice.md"]);
		store.dispose();
	});

	it("reloads cloud files when a previously visited studio surface unmerges or merges during a background poll", async () => {
		vi.useFakeTimers();
		const studioId = "22222222-2222-4222-8222-222222222281";
		const otherId = "22222222-2222-4222-8222-222222222282";
		const studio = summary({
			id: studioId,
			slug: "brand",
			title: "Brand",
			archetype: "studio",
			sourceKind: "folder",
			folderRoot: "brand",
			kind: "brand",
			siteSlug: null,
			liveUrl: null,
			activeSessionCount: 1,
			runningSessionCount: 1,
		});
		const other = summary({
			id: otherId,
			slug: "shop",
			title: "Shop",
			activeSessionCount: 0,
			runningSessionCount: 0,
		});
		const patchManifest = [
			{ op: "merge_json" as const, path: "tokens.json", patch: { colors: { accent: "#ff5500" } } },
		];
		const mergedChange = change(CHANGES[0], 1, "merged", {
			surfaceId: studioId,
			kind: "folder_patch",
			affectedPaths: ["brand/tokens.json"],
			patchManifest,
		});
		const stagedChange = change(CHANGES[0], 1, "staged", {
			surfaceId: studioId,
			kind: "folder_patch",
			affectedPaths: ["brand/tokens.json"],
			patchManifest,
		});
		const baseTokens = JSON.stringify({ colors: { accent: "#224466" } });
		const mergedTokens = JSON.stringify({ colors: { accent: "#ff5500" } });
		let studioSession = session([], {
			surfaceId: studioId,
			state: "running",
			changes: [mergedChange],
		});
		let folderTokens = mergedTokens;
		const loadCloudFiles = vi.fn(async (surface: ReturnType<typeof summary>) =>
			folderContents(surface.id === studioId ? { "brand/tokens.json": folderTokens } : {}),
		);
		const getSurfaceWorkspace = vi.fn(async (surfaceId: string) =>
			surfaceId === studioId ? workspace([studioSession], { surface: studio }) : workspace([], { surface: other }),
		);
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [studio, other]),
				getSurfaceWorkspace,
			}),
			{ loadCloudFiles, realtimeLive: () => false },
		);

		await store.load();
		await store.openSurface("brand");
		await Promise.resolve();
		expect(loadCloudFiles).toHaveBeenCalledTimes(1);
		expect(JSON.parse(effectiveStudioBaseFiles(store.state, studioId)?.["brand/tokens.json"] ?? "{}")).toEqual({
			colors: { accent: "#ff5500" },
		});

		await store.openSurface("shop");
		await Promise.resolve();
		const loadsOnShop = loadCloudFiles.mock.calls.length;

		studioSession = session([], {
			surfaceId: studioId,
			state: "ready",
			changes: [stagedChange],
		});
		folderTokens = baseTokens;
		await vi.advanceTimersByTimeAsync(4_100);
		expect(loadCloudFiles.mock.calls.length).toBeGreaterThan(loadsOnShop);

		await store.openSurface("brand");
		await Promise.resolve();
		expect(JSON.parse(effectiveStudioBaseFiles(store.state, studioId)?.["brand/tokens.json"] ?? "{}")).toEqual({
			colors: { accent: "#224466" },
		});
		expect(store.state.pendingStudioPatches[studioId]).toBeUndefined();

		studioSession = session([], {
			surfaceId: studioId,
			state: "running",
			changes: [stagedChange],
		});
		await store.openSurface("brand");
		await store.openSurface("shop");
		await Promise.resolve();
		const loadsBeforeMerge = loadCloudFiles.mock.calls.length;

		studioSession = session([], {
			surfaceId: studioId,
			state: "ready",
			changes: [mergedChange],
		});
		folderTokens = mergedTokens;
		await vi.advanceTimersByTimeAsync(4_100);
		expect(loadCloudFiles.mock.calls.length).toBeGreaterThan(loadsBeforeMerge);

		await store.openSurface("brand");
		await Promise.resolve();
		expect(JSON.parse(effectiveStudioBaseFiles(store.state, studioId)?.["brand/tokens.json"] ?? "{}")).toEqual({
			colors: { accent: "#ff5500" },
		});
		expect(store.state.pendingStudioPatches[studioId]).toBeUndefined();
		store.dispose();
	});

	it("auto-composes when change headSha or liveHeadSha advances, avoids infinite failed-preview loops, supports retryPreview, and resets to live_baseline when last change closes", async () => {
		let currentHeadSha = "a".repeat(40);
		let currentLiveSha = "1".repeat(40);
		let currentStatus: "ready" | "failed" = "ready";
		let hasOpen = true;
		const setPreviewSelection = vi.fn(
			async (_surfaceId: string, sel: { toggledChangeIds: string[]; explorationSessionId: string | null }) => ({
				surfaceId: SURFACE,
				mode: "single" as const,
				primary:
					sel.toggledChangeIds.length === 0
						? previewFrame({
								previewId: null,
								status: "live_baseline",
								toggledChangeIds: [],
								doorActionUrl: null,
								memberPass: null,
							})
						: previewFrame({
								previewId: currentStatus === "failed" ? PREVIEW_IDS[0] : PREVIEW_IDS[1],
								status: currentStatus,
								toggledChangeIds: sel.toggledChangeIds,
								errorDetail: currentStatus === "failed" ? "Build error" : null,
							}),
				compareFrames: [],
			}),
		);
		const client = fakeClient({
			getSurfaceWorkspace: vi.fn(async () =>
				workspace(
					hasOpen
						? [
								session(["staged"], {
									changes: [
										change(CHANGES[0], 1, "staged", { parentSha: currentLiveSha, headSha: currentHeadSha }),
									],
								}),
							]
						: [],
					{
						surface: summary({ liveHeadSha: currentLiveSha }),
						previewState: {
							surfaceId: SURFACE,
							mode: "single",
							primary: previewFrame({
								previewId: PREVIEW_IDS[0],
								status: currentStatus,
								toggledChangeIds: [CHANGES[0]],
								errorDetail: currentStatus === "failed" ? "Build error" : null,
							}),
							compareFrames: [],
						},
					},
				),
			),
			setPreviewSelection,
		});
		const store = storeWith(client);
		await store.load();
		await store.openSurface("website");
		store.openDrawer(SURFACE, SESSION);
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(setPreviewSelection).toHaveBeenLastCalledWith(SURFACE, {
			toggledChangeIds: [CHANGES[0]],
			explorationSessionId: null,
		});
		setPreviewSelection.mockClear();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(setPreviewSelection).toHaveBeenCalledTimes(0);

		currentStatus = "failed";
		await store.refreshWorkspace(SURFACE);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(setPreviewSelection).toHaveBeenCalledTimes(0);

		await store.retryPreview(SURFACE);
		expect(setPreviewSelection).toHaveBeenCalledTimes(1);

		currentStatus = "ready";
		currentHeadSha = "b".repeat(40);
		await store.refreshWorkspace(SURFACE);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(setPreviewSelection).toHaveBeenCalledTimes(2);

		currentLiveSha = "2".repeat(40);
		await store.refreshWorkspace(SURFACE);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(setPreviewSelection).toHaveBeenCalledTimes(3);

		hasOpen = false;
		await store.refreshWorkspace(SURFACE);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(setPreviewSelection).toHaveBeenCalledTimes(4);
		expect(store.workspace(SURFACE)?.previewState.primary.status).toBe("live_baseline");
		store.dispose();
	});

	it("polls composing/building previews at fast 1s cadence and sends compareSessionIds on compareExploration", async () => {
		vi.useFakeTimers();
		const variantA = session(["staged"], {
			id: "33333333-3333-4333-8333-333333333311",
			explorationId: "66666666-6666-4666-8666-666666666611",
			explorationVariantLabel: "Minimal",
			branchHeadSha: "a".repeat(40),
		});
		const variantB = session(["staged"], {
			id: "33333333-3333-4333-8333-333333333312",
			explorationId: "66666666-6666-4666-8666-666666666611",
			explorationVariantLabel: "Bold",
			branchHeadSha: "b".repeat(40),
		});
		let wsCalls = 0;
		const setPreviewSelection = vi.fn(
			async (
				_id: string,
				sel: { toggledChangeIds: string[]; explorationSessionId: string | null; compareSessionIds?: string[] },
			) => ({
				surfaceId: SURFACE,
				mode: (sel.compareSessionIds && sel.compareSessionIds.length >= 2 ? "compare" : "single") as
					| "compare"
					| "single",
				primary: previewFrame({
					status: "building",
					doorActionUrl: null,
					memberPass: null,
					toggledChangeIds: sel.toggledChangeIds,
				}),
				compareFrames: (sel.compareSessionIds ?? []).map((sid) => ({
					sessionId: sid,
					label: sid,
					frame: previewFrame({ status: "composing", doorActionUrl: null, memberPass: null }),
				})),
			}),
		);
		const client = fakeClient({
			getSurfaceWorkspace: vi.fn(async () => {
				wsCalls += 1;
				return workspace([variantA, variantB], {
					explorations: [
						{
							id: "66666666-6666-4666-8666-666666666611",
							surfaceId: SURFACE,
							title: "Header exploration",
							status: "open",
							chosenSessionId: null,
							variantSessionIds: [variantA.id, variantB.id],
							createdAt: "2026-10-16T09:00:00.000Z",
							resolvedAt: null,
						},
					],
					previewState: {
						surfaceId: SURFACE,
						mode: "single",
						primary: previewFrame({
							status: "building",
							doorActionUrl: null,
							memberPass: null,
							toggledChangeIds: [],
						}),
						compareFrames: [],
					},
				});
			}),
			setPreviewSelection,
		});
		const store = storeWith(client, { realtimeLive: () => false });
		await store.load();
		await store.openSurface("website");
		expect(wsCalls).toBe(1);

		await vi.advanceTimersByTimeAsync(1_050);
		expect(wsCalls).toBe(2);

		setPreviewSelection.mockClear();
		store.compareExploration("66666666-6666-4666-8666-666666666611");
		await vi.advanceTimersByTimeAsync(0);
		expect(setPreviewSelection).toHaveBeenCalledWith(SURFACE, {
			toggledChangeIds: [],
			explorationSessionId: variantA.id,
			compareSessionIds: [variantA.id, variantB.id],
		});
		store.dispose();
	});

	it("shows pending Merging toast for async merges until merged, and defers markPublished until async publish finishes", async () => {
		vi.useFakeTimers();
		let wsState: "staged" | "merging" | "merged" = "staged";
		let pubStatus: "idle" | "publishing" | "failed" = "idle";
		const undoSurfaceChange = vi.fn(async () => session(["staged"]));
		const client = fakeClient({
			getSurfaceWorkspace: vi.fn(async () =>
				workspace(wsState === "merged" ? [] : [session([wsState])], {
					surface: summary({
						publishStatus: pubStatus,
						lastPublishError: pubStatus === "failed" ? "Build exited 1" : null,
						hasUnpublishedChanges: wsState === "merged" && pubStatus !== "idle",
						unpublishedChangeCount: wsState === "merged" && pubStatus !== "idle" ? 1 : 0,
					}),
					recentHistory: wsState === "merged" ? [session(["merged"], { state: "completed" })] : [],
				}),
			),
			approveSurfaceChange: vi.fn(async () => {
				wsState = "merging";
				return session(["merging"]);
			}),
			undoSurfaceChange,
			publishSurface: vi.fn(async () => {
				pubStatus = "publishing";
				return summary({ publishStatus: "publishing", hasUnpublishedChanges: true, unpublishedChangeCount: 1 });
			}),
		});
		const store = storeWith(client, { realtimeLive: () => false });
		await store.load();
		await store.openSurface("website");

		await store.approveChange(SESSION, CHANGES[0]);
		expect(store.state.undo?.pending).toBe(true);
		expect(await store.undo()).toBe(false);
		expect(undoSurfaceChange).not.toHaveBeenCalled();

		wsState = "merged";
		pubStatus = "publishing";
		await store.refreshWorkspace(SURFACE);
		expect(store.state.undo?.pending).toBeUndefined();
		expect(store.state.undo?.changeIds).toEqual([CHANGES[0]]);

		await store.publish(SURFACE);
		expect(store.state.publishedChangeIds[CHANGES[0]]).toBeUndefined();
		expect(unpublishedChanges(store.state, SURFACE)).toHaveLength(1);

		pubStatus = "failed";
		await store.refreshWorkspace(SURFACE);
		expect(store.state.publishedChangeIds[CHANGES[0]]).toBeUndefined();
		expect(store.workspace(SURFACE)?.surface.lastPublishError).toBe("Build exited 1");

		await store.publish(SURFACE);
		expect(store.state.publishedChangeIds[CHANGES[0]]).toBeUndefined();
		pubStatus = "idle";
		await store.refreshWorkspace(SURFACE);
		expect(store.state.publishedChangeIds[CHANGES[0]]).toBe(true);
		store.dispose();
	});

	it("reads a module's page and scripts together, ahead of loose text files, when a folder holds more than the cap", async () => {
		const entry = (path: string) => ({ path, kind: "file" as const, file: { path, bytes: 20 } });
		const folder = {
			list: vi.fn(async (path: string) => ({
				entries:
					path === "notes"
						? [
								...Array.from({ length: 40 }, (_, index) => entry(`notes/log-${index}.txt`)),
								{ path: "notes/modules", kind: "folder" as const, file: null },
							]
						: path === "notes/modules"
							? [{ path: "notes/modules/countdown", kind: "folder" as const, file: null }]
							: path === "notes/modules/countdown"
								? [
										entry("notes/modules/countdown/index.html"),
										entry("notes/modules/countdown/app.js"),
										entry("notes/modules/countdown/util.mjs"),
									]
								: [],
			})),
			readFile: vi.fn(async () => new TextEncoder().encode("x")),
		};
		const { files } = await readSurfaceFolderFiles(folder, ["notes"], new AbortController().signal);
		expect(Object.keys(files)).toHaveLength(32);
		expect(files["notes/modules/countdown/index.html"]).toBe("x");
		expect(files["notes/modules/countdown/app.js"]).toBe("x");
		expect(files["notes/modules/countdown/util.mjs"]).toBe("x");
	});

	it("skips generated directories, caps subfolder walks, and enforces a byte budget in readSurfaceFolderFiles", async () => {
		const listedPaths: string[] = [];
		const readPaths: string[] = [];
		const chunk = "x".repeat(250_000);
		const tokens = JSON.stringify({ colors: { accent: "#2563eb" } });
		const folder = {
			list: vi.fn(async (path: string) => {
				listedPaths.push(path);
				if (path === "repo") {
					return {
						entries: [
							{ path: "repo/node_modules", kind: "folder" as const, file: null },
							{ path: "repo/.git", kind: "folder" as const, file: null },
							{ path: "repo/dist", kind: "folder" as const, file: null },
							{
								path: "repo/tokens.json",
								kind: "file" as const,
								file: { path: "repo/tokens.json", bytes: tokens.length },
							},
							...["a", "b", "c", "d", "e"].map((name) => ({
								path: `repo/${name}.txt`,
								kind: "file" as const,
								file: { path: `repo/${name}.txt`, bytes: chunk.length },
							})),
							...Array.from({ length: 36 }, (_, idx) => ({
								path: `repo/sub-${String(idx + 1).padStart(2, "0")}`,
								kind: "folder" as const,
								file: null,
							})),
						],
					};
				}
				return { entries: [] };
			}),
			readFile: vi.fn(async (file: { readonly path: string; readonly bytes: number }) => {
				readPaths.push(file.path);
				return new TextEncoder().encode(file.path === "repo/tokens.json" ? tokens : chunk);
			}),
		};

		const { files } = await readSurfaceFolderFiles(folder, ["repo"], new AbortController().signal);
		expect(listedPaths).not.toContain("repo/node_modules");
		expect(listedPaths).not.toContain("repo/.git");
		expect(listedPaths).not.toContain("repo/dist");
		expect(listedPaths.filter((path) => path.startsWith("repo/sub-"))).toHaveLength(32);
		expect(files["repo/tokens.json"]).toContain("#2563eb");
		expect(readPaths[0]).toBe("repo/tokens.json");
		const totalBytes = Object.values(files).reduce((sum, text) => sum + text.length, 0);
		expect(totalBytes).toBeLessThanOrEqual(1024 * 1024);
		expect(Object.keys(files).filter((path) => path.endsWith(".txt")).length).toBeLessThan(5);
	});

	it("skips Store.set notifications when a patch changes no fields", async () => {
		const store = new Store({ count: 1, label: "idle" });
		const updates = vi.fn();
		store.subscribe(updates);
		const initial = store.get();
		store.set({});
		store.set({ count: 1 });
		store.set((state) => ({ label: state.label }));
		await Promise.resolve();
		expect(updates).not.toHaveBeenCalled();
		expect(store.get()).toBe(initial);
		store.set({ count: 2 });
		await Promise.resolve();
		expect(updates).toHaveBeenCalledTimes(1);
		expect(store.get().count).toBe(2);
	});

	it("avoids re-emitting identical cloud files and caps cached cloud surface files", async () => {
		const extra = Array.from({ length: 8 }, (_, idx) =>
			summary({
				id: `11111111-1111-4111-8111-11111111110${idx}`,
				slug: `surface-${idx}`,
				title: `Surface ${idx}`,
				folderRoot: `surfaces/s-${idx}`,
				archetype: "studio",
				siteSlug: null,
				liveUrl: null,
			}),
		);
		const loadCloudFiles = vi.fn(async (surface: { readonly id: string }) =>
			folderContents({ "tokens.json": `{"id":"${surface.id}"}` }),
		);
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => extra),
				getSurfaceWorkspace: vi.fn(async (id: string) =>
					workspace([], { surface: extra.find((item) => item.id === id) ?? extra[0]! }),
				),
			}),
			{ loadCloudFiles },
		);
		await store.load();
		await store.openSurface(extra[0]!.slug);
		const firstMap = store.state.cloudSurfaceFiles[extra[0]!.id];
		expect(firstMap).toEqual({ "tokens.json": `{"id":"${extra[0]!.id}"}` });

		const notifications = vi.fn();
		const unsubscribe = store.store.subscribe(notifications);
		await store.refreshCloudFiles(extra[0]!);
		unsubscribe();
		expect(notifications).not.toHaveBeenCalled();
		expect(store.state.cloudSurfaceFiles[extra[0]!.id]).toBe(firstMap);

		for (let idx = 1; idx < extra.length; idx++) {
			await store.refreshCloudFiles(extra[idx]!);
		}
		const cachedIds = Object.keys(store.state.cloudSurfaceFiles);
		expect(cachedIds.length).toBeLessThanOrEqual(6);
		expect(cachedIds).toContain(extra[0]!.id);
		expect(cachedIds).toContain(extra.at(-1)!.id);
		store.dispose();
	});

	it("manages single-session option groups across preview picking, unselecting all, choosing Tier 2, and discarding", async () => {
		const opt1 = change(CHANGES[0], 1, "staged", {
			title: "Broker",
			summary: "Calm editorial layout",
			optionGroupKey: "concept",
			optionGroupTitle: "Homepage concept",
		});
		const opt2 = change(CHANGES[1], 2, "staged", {
			title: "Showcase",
			summary: "Product-led showcase",
			optionGroupKey: "concept",
			optionGroupTitle: "Homepage concept",
		});
		const opt3 = change(CHANGES[2], 3, "staged", {
			title: "Trading desk",
			summary: "Structured live feed",
			optionGroupKey: "concept",
			optionGroupTitle: "Homepage concept",
		});
		const groupedSession = session([], { changes: [opt1, opt2, opt3], openChangeCount: 3 });

		const entries = groupSessionChanges(groupedSession.changes);
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({
			kind: "option_group",
			group: { key: "concept", title: "Homepage concept", options: [opt1, opt2, opt3] },
		});

		const setPreviewSelection = vi.fn(async (_surfaceId: string, selection: { toggledChangeIds: string[] }) => ({
			surfaceId: SURFACE,
			mode: "single" as const,
			primary: previewFrame({
				status: selection.toggledChangeIds.length > 0 ? "ready" : "live_baseline",
				toggledChangeIds: selection.toggledChangeIds,
			}),
			compareFrames: [],
		}));
		const chosenSession = session([], {
			changes: [
				{ ...opt1, status: "discarded" },
				{ ...opt2, optionGroupKey: null, optionGroupTitle: null },
				{ ...opt3, status: "discarded" },
			],
			openChangeCount: 1,
		});
		const discardedSession = session([], {
			state: "discarded",
			changes: [
				{ ...opt1, status: "discarded" },
				{ ...opt2, status: "discarded" },
				{ ...opt3, status: "discarded" },
			],
			openChangeCount: 0,
		});
		const chooseSurfaceChangeOption = vi.fn(async () => chosenSession);
		const discardSurfaceOptionGroup = vi.fn(async () => discardedSession);
		const store = storeWith(
			fakeClient({
				getSurfaceWorkspace: vi.fn(async () => workspace([groupedSession])),
				setPreviewSelection,
				chooseSurfaceChangeOption,
				discardSurfaceOptionGroup,
			}),
		);
		await store.load();
		await store.openSurface("website");

		expect(store.pickedOption(groupedSession, "concept")).toBe(opt1.id);
		expect(store.isChangeShown(opt1.id)).toBe(false);
		expect(store.previewSelection(SURFACE).toggledChangeIds).toEqual([]);
		store.openDrawer(SURFACE, SESSION);
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(store.isChangeShown(opt1.id)).toBe(true);
		expect(store.isChangeShown(opt2.id)).toBe(false);
		expect(store.previewSelection(SURFACE).toggledChangeIds).toEqual([opt1.id]);

		setPreviewSelection.mockClear();
		await store.pickOption(SURFACE, SESSION, "concept", opt2.id);
		expect(store.pickedOption(groupedSession, "concept")).toBe(opt2.id);
		expect(store.previewSelection(SURFACE).toggledChangeIds).toEqual([opt2.id]);
		expect(setPreviewSelection).toHaveBeenLastCalledWith(SURFACE, {
			toggledChangeIds: [opt2.id],
			explorationSessionId: null,
		});

		await store.pickOption(SURFACE, SESSION, "concept", opt2.id);
		expect(store.pickedOption(groupedSession, "concept")).toBeNull();
		expect(store.isChangeShown(opt1.id)).toBe(false);
		expect(store.isChangeShown(opt2.id)).toBe(false);
		expect(store.previewSelection(SURFACE).toggledChangeIds).toEqual([]);
		expect(setPreviewSelection).toHaveBeenLastCalledWith(SURFACE, {
			toggledChangeIds: [],
			explorationSessionId: null,
		});

		await store.pickOption(SURFACE, SESSION, "concept", opt2.id);
		expect(await store.chooseOption(SESSION, opt2.id)).toBe(true);
		expect(chooseSurfaceChangeOption).toHaveBeenCalledWith(opt2.id);
		expect(store.isChangeShown(opt2.id)).toBe(true);
		expect(store.previewSelection(SURFACE).toggledChangeIds).toEqual([opt2.id]);
		expect(groupSessionChanges(store.session(SESSION)!.changes.filter((c) => c.status === "staged"))).toEqual([
			{ kind: "change", change: expect.objectContaining({ id: opt2.id, optionGroupKey: null }) },
		]);

		store.dispose();

		const discardStore = storeWith(
			fakeClient({
				getSurfaceWorkspace: vi.fn(async () => workspace([groupedSession])),
				setPreviewSelection,
				discardSurfaceOptionGroup,
			}),
		);
		await discardStore.load();
		await discardStore.openSurface("website");
		expect(await discardStore.discardOptionGroup(SESSION, "concept")).toBe(true);
		expect(discardSurfaceOptionGroup).toHaveBeenCalledWith(SESSION, "concept");
		expect(discardStore.workspace(SURFACE)?.activeSessions).toHaveLength(0);
		discardStore.dispose();
	});

	it("handles rapid out-of-order option picking, Studio identity option switching, and previewBaseChangeIds lineage cleanly", async () => {
		const opt1 = change(CHANGES[0], 1, "staged", {
			title: "Direction A",
			summary: "Editorial",
			optionGroupKey: "concept",
			optionGroupTitle: "Concept",
		});
		const opt2 = change(CHANGES[1], 2, "staged", {
			title: "Direction B",
			summary: "Showcase",
			optionGroupKey: "concept",
			optionGroupTitle: "Concept",
		});
		const opt3 = change(CHANGES[2], 3, "staged", {
			title: "Direction C",
			summary: "Trading board",
			optionGroupKey: "concept",
			optionGroupTitle: "Concept",
		});
		const groupedSession = session([], { changes: [opt1, opt2, opt3], openChangeCount: 3 });

		const firstCall = deferred<ReturnType<typeof workspace>["previewState"]>();
		const secondCall = deferred<ReturnType<typeof workspace>["previewState"]>();
		let previewCalls = 0;
		let racing = false;
		const setPreviewSelection = vi.fn(async (_surfaceId: string, selection: { toggledChangeIds: string[] }) => {
			if (racing) previewCalls += 1;
			if (previewCalls === 1) return firstCall.promise;
			if (previewCalls === 2) return secondCall.promise;
			return {
				surfaceId: SURFACE,
				mode: "single" as const,
				primary: previewFrame({
					status: selection.toggledChangeIds.length > 0 ? "ready" : "live_baseline",
					toggledChangeIds: selection.toggledChangeIds,
				}),
				compareFrames: [],
			};
		});
		const startSurfaceSession = vi.fn(async (_surfaceId: string, prompt: string) =>
			session(["staged"], { id: "77777777-7777-4777-8777-777777777778", prompt }),
		);
		const store = storeWith(
			fakeClient({
				getSurfaceWorkspace: vi.fn(async () => workspace([groupedSession])),
				setPreviewSelection,
				startSurfaceSession,
			}),
		);
		await store.load();
		await store.openSurface("website");
		store.openDrawer(SURFACE, SESSION);
		await new Promise((resolve) => setTimeout(resolve, 80));
		racing = true;

		const p1 = store.pickOption(SURFACE, SESSION, "concept", opt2.id);
		const p2 = store.pickOption(SURFACE, SESSION, "concept", opt3.id);
		const p3 = store.pickOption(SURFACE, SESSION, "concept", opt3.id);
		const p4 = store.pickOption(SURFACE, SESSION, "concept", opt2.id);

		secondCall.resolve({
			surfaceId: SURFACE,
			mode: "single",
			primary: previewFrame({ status: "ready", toggledChangeIds: [opt2.id] }),
			compareFrames: [],
		});
		firstCall.resolve({
			surfaceId: SURFACE,
			mode: "single",
			primary: previewFrame({ status: "ready", toggledChangeIds: [opt1.id] }),
			compareFrames: [],
		});
		await Promise.all([p1, p2, p3, p4]);

		expect(store.pickedOption(groupedSession, "concept")).toBe(opt2.id);
		expect(store.previewSelection(SURFACE).toggledChangeIds).toEqual([opt2.id]);
		expect(store.workspace(SURFACE)?.previewState.primary.toggledChangeIds).toEqual([opt2.id]);

		await store.startSession(SURFACE, "Refine the picked option");
		expect(startSurfaceSession).toHaveBeenLastCalledWith(SURFACE, "Refine the picked option", {});

		await store.pickOption(SURFACE, SESSION, "concept", opt2.id);
		expect(store.pickedOption(groupedSession, "concept")).toBeNull();
		await store.startSession(SURFACE, "Start fresh from base");
		expect(startSurfaceSession).toHaveBeenLastCalledWith(SURFACE, "Start fresh from base", {});
		store.dispose();

		const identityId = "22222222-2222-4222-8222-222222222288";
		const identity = summary({
			id: identityId,
			slug: "identity",
			title: "Identity",
			archetype: "studio",
			kind: "identity",
			isGlobal: true,
			sourceKind: "folder",
			repositoryKey: null,
			folderRoot: "identity",
			siteSlug: null,
			liveUrl: null,
		});
		const idOpt1 = change(CHANGES[0], 1, "staged", {
			surfaceId: identityId,
			kind: "folder_patch",
			title: "Terracotta",
			optionGroupKey: "palette",
			optionGroupTitle: "Palette",
			patchManifest: [{ op: "merge_json", path: "tokens.json", patch: { accent: "#d76f45" } }],
		});
		const idOpt2 = change(CHANGES[1], 2, "staged", {
			surfaceId: identityId,
			kind: "folder_patch",
			title: "Cobalt",
			optionGroupKey: "palette",
			optionGroupTitle: "Palette",
			patchManifest: [{ op: "merge_json", path: "tokens.json", patch: { accent: "#2563eb" } }],
		});
		const idSession = session([], { surfaceId: identityId, changes: [idOpt1, idOpt2], openChangeCount: 2 });
		const idStore = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [identity]),
				getSurfaceWorkspace: vi.fn(async () => workspace([idSession], { surface: identity })),
			}),
			{
				loadCloudFiles: vi.fn(async () => folderContents({ "identity/tokens.json": '{"accent":"#111111"}' })),
			},
		);
		await idStore.load();
		await idStore.openSurface("identity");
		await idStore.refreshCloudFiles(identity);
		expect(idStore.companyIdentityFiles()?.files["identity/tokens.json"]).toContain("#111111");
		idStore.openDrawer(identityId, SESSION);
		expect(idStore.companyIdentityFiles()?.files["identity/tokens.json"]).toContain("#d76f45");

		await idStore.pickOption(identityId, SESSION, "palette", idOpt2.id);
		expect(idStore.companyIdentityFiles()?.files["identity/tokens.json"]).toContain("#2563eb");
		expect(idStore.companyIdentityFiles()?.files["identity/tokens.json"]).not.toContain("#d76f45");

		await idStore.pickOption(identityId, SESSION, "palette", idOpt2.id);
		expect(idStore.companyIdentityFiles()?.files["identity/tokens.json"]).toContain("#111111");
		idStore.dispose();
	});

	it("starts a new session on Base whichever session is open, carrying only changes that are merging", async () => {
		const startSurfaceSession = vi.fn(async (_surfaceId: string, prompt: string) =>
			session(["staged"], { id: "77777777-7777-4777-8777-777777777777", prompt }),
		);
		const open = session(["staged", "staged"]);
		const landing = session([], {
			id: "77777777-7777-4777-8777-777777777778",
			changes: [change(CHANGES[2], 1, "merging", { sessionId: "77777777-7777-4777-8777-777777777778" })],
		});
		let active = [open];
		const client = fakeClient({
			getSurfaceWorkspace: vi.fn(async () => workspace(active)),
			setPreviewSelection: vi.fn(async () => workspace(active).previewState),
			startSurfaceSession,
		});
		const store = storeWith(client);
		await store.load();
		await store.openSurface("website");

		store.openDrawer(SURFACE, SESSION);
		expect(store.visiblePreviewChangeIds(SURFACE)).toEqual([CHANGES[0], CHANGES[1]]);
		await store.startSession(SURFACE, "A request of its own");
		expect(startSurfaceSession).toHaveBeenLastCalledWith(SURFACE, "A request of its own", {});

		store.closeDrawer();
		await store.startSession(SURFACE, "Build on Base");
		expect(startSurfaceSession).toHaveBeenLastCalledWith(SURFACE, "Build on Base", {});

		active = [open, landing];
		await store.refreshWorkspace(SURFACE);
		store.openDrawer(SURFACE, SESSION);
		await store.startSession(SURFACE, "Build on what is landing");
		expect(startSurfaceSession).toHaveBeenLastCalledWith(SURFACE, "Build on what is landing", {
			previewBaseChangeIds: [CHANGES[2]],
		});

		store.setMode("live");
		await store.startSession(SURFACE, "Build on live base");
		expect(startSurfaceSession).toHaveBeenLastCalledWith(SURFACE, "Build on live base", {});
		store.dispose();
	});

	it("discovers staged reports and per-change deliverables before merge and attributes relative paths accurately", async () => {
		const studio = summary({
			id: "22222222-2222-4222-8222-222222222241",
			slug: "marketing",
			title: "Marketing",
			archetype: "studio",
			kind: "custom",
			icon: "star",
			sourceKind: "folder",
			repositoryKey: null,
			folderRoot: "surfaces/marketing",
			siteSlug: null,
			liveUrl: null,
		});
		const c1 = change(CHANGES[0], 1, "staged", {
			surfaceId: studio.id,
			sessionId: SESSION,
			title: "Q3 retention report",
			summary: "Cohort breakdown with bar chart.",
			kind: "folder_patch",
			affectedPaths: ["reports/q3.report.json"],
			patchManifest: [
				{
					op: "write_text",
					path: "reports/q3.report.json",
					content: JSON.stringify({
						slug: "q3-retention",
						headline: "Q3 Retention Breakdown",
						category: "Analysis",
						readingTime: "4 min",
						sections: [{ id: "s1", heading: "Summary", paragraphs: ["Retention improved."] }],
					}),
				},
			],
		});
		const c2 = change(CHANGES[1], 2, "staged", {
			surfaceId: studio.id,
			sessionId: SESSION,
			title: "Launch announcement HTML",
			summary: "Standalone formatted post.",
			kind: "folder_patch",
			affectedPaths: ["posts/launch.html", "modules/calc/index.html"],
			patchManifest: [
				{
					op: "write_text",
					path: "posts/launch.html",
					content:
						"<!doctype html><html><head><title>Quiet Launch Post</title></head><body><h1>Hello</h1></body></html>",
				},
				{
					op: "write_text",
					path: "modules/calc/index.html",
					content: "<!doctype html><html><head><title>Calculator Widget</title></head><body></body></html>",
				},
			],
		});
		const otherSession = session([], {
			id: "33333333-3333-4333-8333-333333333332",
			surfaceId: studio.id,
			title: "Earlier session",
		});
		const reportSession = session([], {
			id: SESSION,
			surfaceId: studio.id,
			title: "Editorial writer",
			changes: [c1, c2],
			openChangeCount: 2,
		});
		const dedicatedReport = summary({
			id: "22222222-2222-4222-8222-222222222242",
			slug: "blog",
			title: "Blog & Reports",
			archetype: "studio",
			kind: "report",
			icon: "book",
			sourceKind: "folder",
			repositoryKey: null,
			folderRoot: "surfaces/blog",
			siteSlug: null,
			liveUrl: null,
		});
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [studio, dedicatedReport]),
				getSurfaceWorkspace: vi.fn(async (id: string) =>
					id === dedicatedReport.id
						? workspace([], { surface: dedicatedReport })
						: workspace([otherSession, reportSession], { surface: studio }),
				),
			}),
			{ loadCloudFiles: vi.fn(async () => folderContents({})) },
		);
		await store.load();
		await store.openSurface(studio.slug);
		await Promise.resolve();

		const reports = surfaceReports(store.state, studio.id);
		expect(reports.map((r) => ({ path: r.path, slug: r.slug, title: r.title }))).toEqual([
			{ path: "surfaces/marketing/reports/q3.report.json", slug: "q3-retention", title: "Q3 Retention Breakdown" },
		]);
		expect(surfaceHasReports(store.state, studio.id)).toBe(true);
		expect(surfaceHasDeliverables(store.state, studio.id)).toBe(true);

		expect(reportsOwnedBy(store.state, studio.id, { kind: "session", id: otherSession.id })).toHaveLength(0);
		expect(reportsOwnedBy(store.state, studio.id, { kind: "session", id: reportSession.id })).toHaveLength(1);

		expect(changeDeliverables(store.state, studio.id, c1)).toEqual([
			{
				kind: "report",
				path: "surfaces/marketing/reports/q3.report.json",
				slug: "q3-retention",
				title: "Q3 Retention Breakdown",
				category: "Analysis",
				readingTime: "4 min",
			},
		]);
		expect(changeDeliverables(store.state, studio.id, c2)).toEqual([
			{
				kind: "html",
				path: "surfaces/marketing/posts/launch.html",
				slug: surfaceDocSlug("surfaces/marketing/posts/launch.html"),
				title: "Quiet Launch Post",
			},
		]);

		expect(store.isChangeShown(c1.id)).toBe(false);
		await store.openChangeDeliverable(studio.id, c1.id, "q3-retention");
		expect(store.state.drawer).toEqual({ surfaceId: studio.id, sessionId: reportSession.id });
		expect(store.isChangeShown(c1.id)).toBe(true);
		expect(store.state.mode).toBe("report");
		expect(store.state.activeReportSlug).toBe("q3-retention");

		await store.openChangeDeliverable(studio.id, c2.id, surfaceDocSlug("surfaces/marketing/posts/launch.html"));
		expect(store.state.mode).toBe("report");
		expect(store.state.activeReportSlug).toBe(surfaceDocSlug("surfaces/marketing/posts/launch.html"));

		await store.openChangeDeliverable(studio.id, c2.id, surfaceDocSlug("surfaces/marketing/posts/launch.html"));
		expect(store.state.mode).toBe("preview");
		expect(store.state.activeReportSlug).toBeUndefined();

		await store.openChangeDeliverable(dedicatedReport.id, CHANGES[2], "launch-essay");
		expect(store.state.mode).toBe("preview");
		expect(store.state.activeReportSlug).toBe("launch-essay");

		const q3Path = "surfaces/marketing/reports/q3.report.json";
		const revealed: string[] = [];
		const dropHost = store.hostDeliverables(studio.id, (path) => {
			revealed.push(path);
			return path === q3Path;
		});
		store.setMode("report");
		await store.openChangeDeliverable(studio.id, c1.id, "q3-retention", q3Path);
		expect(revealed).toEqual([q3Path]);
		expect(store.state.mode).toBe("preview");
		expect(store.state.activeReportSlug).toBe("q3-retention");
		await store.openChangeDeliverable(studio.id, c1.id, "q3-retention", q3Path);
		expect(store.state.mode).toBe("preview");
		expect(store.state.activeReportSlug).toBe("q3-retention");

		const launchPath = "surfaces/marketing/posts/launch.html";
		await store.openChangeDeliverable(studio.id, c2.id, surfaceDocSlug(launchPath), launchPath);
		expect(store.state.mode).toBe("report");
		expect(store.state.activeReportSlug).toBe(surfaceDocSlug(launchPath));

		dropHost();
		store.setMode("preview");
		await store.openChangeDeliverable(studio.id, c1.id, "q3-retention", q3Path);
		expect(store.state.mode).toBe("report");
		expect(revealed).toEqual([q3Path, q3Path, launchPath]);
		store.dispose();
	});

	it("admits application/pdf binaries in readSurfaceFolderFiles and extracts staged PDF change deliverables", async () => {
		const pdfRef: StudioBinaryRef = {
			manifestSha256: "a".repeat(64),
			fileSha256: "b".repeat(64),
			bytes: 2048,
			mediaType: "application/pdf",
		};
		const loaded = await readSurfaceFolderFiles(
			{
				async list() {
					return {
						entries: [
							{
								path: "surfaces/marketing/q3-deck.pdf",
								kind: "file",
								file: pdfRef,
							},
						],
					};
				},
				async readFile() {
					return new Uint8Array();
				},
			},
			["surfaces/marketing"],
			new AbortController().signal,
		);
		expect(loaded.binaries["surfaces/marketing/q3-deck.pdf"]).toEqual(pdfRef);

		const studio = summary({
			id: "22222222-2222-4222-8222-222222222249",
			slug: "marketing",
			title: "Marketing",
			archetype: "studio",
			kind: "custom",
			icon: "star",
			sourceKind: "folder",
			repositoryKey: null,
			folderRoot: "surfaces/marketing",
			siteSlug: null,
			liveUrl: null,
		});
		const pdfChange = change(CHANGES[0], 1, "staged", {
			surfaceId: studio.id,
			sessionId: SESSION,
			title: "Q3 board deck PDF",
			kind: "folder_patch",
			affectedPaths: ["reports/q3-deck.pdf"],
			patchManifest: [{ op: "write_file", path: "reports/q3-deck.pdf", file: pdfRef }],
		});
		const missingPdfChange = change(CHANGES[1], 2, "staged", {
			surfaceId: studio.id,
			sessionId: SESSION,
			title: "Unbacked PDF",
			kind: "folder_patch",
			affectedPaths: ["reports/missing.pdf"],
		});
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [studio]),
				getSurfaceWorkspace: vi.fn(async () =>
					workspace(
						[session([], { surfaceId: studio.id, changes: [pdfChange, missingPdfChange], openChangeCount: 2 })],
						{
							surface: studio,
						},
					),
				),
			}),
			{ loadCloudFiles: vi.fn(async () => folderContents({})) },
		);
		await store.load();
		await store.openSurface(studio.slug);
		await Promise.resolve();

		expect(changeDeliverables(store.state, studio.id, pdfChange)).toEqual([
			{
				kind: "pdf",
				path: "surfaces/marketing/reports/q3-deck.pdf",
				slug: surfaceDocSlug("surfaces/marketing/reports/q3-deck.pdf"),
				title: "Q3 deck",
			},
		]);
		expect(changeDeliverables(store.state, studio.id, missingPdfChange)).toEqual([]);
		expect(surfaceHasDeliverables(store.state, studio.id)).toBe(true);
		store.dispose();
	});

	it("refreshes the workspace after discardSession when another active session depends on a discarded change", async () => {
		const s1Id = "77777777-7777-4777-8777-777777777701";
		const s2Id = "77777777-7777-4777-8777-777777777702";
		const s3Id = "77777777-7777-4777-8777-777777777703";
		const baseChange = change(CHANGES[0], 1, "staged", { sessionId: s1Id });
		const depChange = change(CHANGES[1], 1, "staged", {
			sessionId: s2Id,
			previewBaseChangeIds: [CHANGES[0]],
		});
		const unrelatedChange = change(CHANGES[2], 1, "staged", { sessionId: s3Id });
		const s1 = session([], { id: s1Id, changes: [baseChange], openChangeCount: 1 });
		const s2 = session([], { id: s2Id, changes: [depChange], openChangeCount: 1 });
		const s3 = session([], { id: s3Id, changes: [unrelatedChange], openChangeCount: 1 });
		const getSurfaceWorkspace = vi.fn(async () => workspace([s1, s2, s3]));
		const discardSurfaceSession = vi.fn(async (sessionId: string) =>
			sessionId === s1Id
				? {
						...s1,
						state: "discarded" as const,
						openChangeCount: 0,
						changes: [{ ...baseChange, status: "discarded" as const }],
					}
				: {
						...s3,
						state: "discarded" as const,
						openChangeCount: 0,
						changes: [{ ...unrelatedChange, status: "discarded" as const }],
					},
		);
		const client = fakeClient({ getSurfaceWorkspace, discardSurfaceSession });
		const store = storeWith(client);
		await store.load();
		await store.openSurface("website");
		const callsAfterOpen = getSurfaceWorkspace.mock.calls.length;

		await store.discardSession(s3Id);
		expect(getSurfaceWorkspace).toHaveBeenCalledTimes(callsAfterOpen);

		await store.discardSession(s1Id);
		expect(getSurfaceWorkspace).toHaveBeenCalledTimes(callsAfterOpen + 1);
		store.dispose();
	});

	it("re-syncs the preview when a previously ready selection falls back to live_baseline or drops a toggled change", async () => {
		const readyBoth: SurfaceWorkspace["previewState"] = {
			surfaceId: SURFACE,
			mode: "single",
			primary: previewFrame({
				previewId: PREVIEW_IDS[0],
				status: "ready",
				toggledChangeIds: [CHANGES[0], CHANGES[1]],
			}),
			compareFrames: [],
		};
		const expiredBaseline: SurfaceWorkspace["previewState"] = {
			surfaceId: SURFACE,
			mode: "single",
			primary: previewFrame({
				previewId: null,
				status: "live_baseline",
				toggledChangeIds: [CHANGES[0], CHANGES[1]],
				doorActionUrl: null,
				memberPass: null,
			}),
			compareFrames: [],
		};
		const partialSelection: SurfaceWorkspace["previewState"] = {
			surfaceId: SURFACE,
			mode: "single",
			primary: previewFrame({
				previewId: PREVIEW_IDS[1],
				status: "ready",
				toggledChangeIds: [CHANGES[0]],
			}),
			compareFrames: [],
		};
		let serverPreview: SurfaceWorkspace["previewState"] = readyBoth;
		const setPreviewSelection = vi.fn(async () => {
			serverPreview = readyBoth;
			return readyBoth;
		});
		const client = fakeClient({
			getSurfaceWorkspace: vi.fn(async () =>
				workspace([session(["staged", "staged"])], { previewState: serverPreview }),
			),
			setPreviewSelection,
		});
		const store = storeWith(client);
		await store.load();
		await store.openSurface("website");
		store.openDrawer(SURFACE, SESSION);
		await new Promise((resolve) => setTimeout(resolve, 80));
		setPreviewSelection.mockClear();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(setPreviewSelection).toHaveBeenCalledTimes(0);

		serverPreview = expiredBaseline;
		await store.refreshWorkspace(SURFACE);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(setPreviewSelection).toHaveBeenCalledTimes(1);
		expect(setPreviewSelection).toHaveBeenLastCalledWith(SURFACE, {
			toggledChangeIds: [CHANGES[0], CHANGES[1]],
			explorationSessionId: null,
		});
		expect(store.workspace(SURFACE)?.previewState.primary.status).toBe("ready");

		serverPreview = partialSelection;
		await store.refreshWorkspace(SURFACE);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(setPreviewSelection).toHaveBeenCalledTimes(2);
		expect(store.workspace(SURFACE)?.previewState.primary.toggledChangeIds).toEqual([CHANGES[0], CHANGES[1]]);
		store.dispose();
	});

	it("re-syncs the preview when the server reports stale compare mode with live_baseline while the client is in preview mode", async () => {
		const readyBoth: SurfaceWorkspace["previewState"] = {
			surfaceId: SURFACE,
			mode: "single",
			primary: previewFrame({
				previewId: PREVIEW_IDS[0],
				status: "ready",
				toggledChangeIds: [CHANGES[0], CHANGES[1]],
			}),
			compareFrames: [],
		};
		const setPreviewSelection = vi.fn(async () => readyBoth);
		const client = fakeClient({
			getSurfaceWorkspace: vi.fn(async () =>
				workspace([session(["staged", "staged"])], {
					previewState: {
						surfaceId: SURFACE,
						mode: "compare",
						primary: previewFrame({
							previewId: null,
							status: "live_baseline",
							toggledChangeIds: [],
							doorActionUrl: null,
							memberPass: null,
						}),
						compareFrames: [],
					},
				}),
			),
			setPreviewSelection,
		});
		const store = storeWith(client);
		await store.load();
		await store.openSurface("website");
		store.openDrawer(SURFACE, SESSION);
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(store.state.mode).toBe("preview");
		setPreviewSelection.mockClear();

		await store.refreshWorkspace(SURFACE);
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(setPreviewSelection).toHaveBeenCalledTimes(1);
		expect(setPreviewSelection).toHaveBeenCalledWith(SURFACE, {
			toggledChangeIds: [CHANGES[0], CHANGES[1]],
			explorationSessionId: null,
		});
		expect(store.workspace(SURFACE)?.previewState.primary.status).toBe("ready");
		store.dispose();
	});

	it("retries transient background preview sync failures with bounded backoff without user toggling", async () => {
		vi.useFakeTimers();
		const readyBoth: SurfaceWorkspace["previewState"] = {
			surfaceId: SURFACE,
			mode: "single",
			primary: previewFrame({
				previewId: PREVIEW_IDS[0],
				status: "ready",
				toggledChangeIds: [CHANGES[0], CHANGES[1]],
			}),
			compareFrames: [],
		};
		let failures = 0;
		const setPreviewSelection = vi.fn(async () => {
			if (failures > 0) {
				failures -= 1;
				throw new Error("transient gateway timeout");
			}
			return readyBoth;
		});
		const client = fakeClient({
			getSurfaceWorkspace: vi.fn(async () => workspace([session(["staged", "staged"])])),
			setPreviewSelection,
		});
		const store = storeWith(client);
		await store.load();
		await store.openSurface("website");
		store.openDrawer(SURFACE, SESSION);
		await vi.advanceTimersByTimeAsync(80);
		expect(store.workspace(SURFACE)?.previewState.primary.status).toBe("ready");
		setPreviewSelection.mockClear();

		failures = 1;
		await store.refreshWorkspace(SURFACE);
		await vi.advanceTimersByTimeAsync(10);
		expect(setPreviewSelection).toHaveBeenCalledTimes(1);
		expect(store.workspace(SURFACE)?.previewState.primary.status).toBe("live_baseline");
		expect(store.state.error).toBeUndefined();

		await vi.advanceTimersByTimeAsync(1_600);
		expect(setPreviewSelection).toHaveBeenCalledTimes(2);
		expect(store.workspace(SURFACE)?.previewState.primary.status).toBe("ready");
		expect(store.state.error).toBeUndefined();
		store.dispose();

		let offline = false;
		const alwaysFail = vi.fn(async () =>
			offline ? Promise.reject(new Error("still offline")) : Promise.resolve(readyBoth),
		);
		const failStore = storeWith(
			fakeClient({
				getSurfaceWorkspace: vi.fn(async () => workspace([session(["staged", "staged"])])),
				setPreviewSelection: alwaysFail,
			}),
		);
		await failStore.load();
		await failStore.openSurface("website");
		failStore.openDrawer(SURFACE, SESSION);
		await vi.advanceTimersByTimeAsync(80);
		alwaysFail.mockClear();
		offline = true;
		await failStore.refreshWorkspace(SURFACE);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(alwaysFail).toHaveBeenCalledTimes(4);
		expect(failStore.state.error).toBeUndefined();
		failStore.dispose();
	});

	it("syncs a background-hydrated live_baseline workspace as soon as it becomes active or returns to preview mode", async () => {
		const explorationId = "66666666-6666-4666-8666-666666666641";
		const variantA = session(["staged"], {
			id: "33333333-3333-4333-8333-333333333341",
			explorationId,
			explorationVariantLabel: "Calm",
		});
		const variantB = session(["staged"], {
			id: "33333333-3333-4333-8333-333333333342",
			explorationId,
			explorationVariantLabel: "Bold",
		});
		const exploring = () =>
			workspace([variantA, variantB], {
				explorations: [
					{
						id: explorationId,
						surfaceId: SURFACE,
						title: "Hero explorations",
						status: "open",
						chosenSessionId: null,
						variantSessionIds: [variantA.id, variantB.id],
						createdAt: "2026-10-16T09:00:00.000Z",
						resolvedAt: null,
					},
				],
			});
		const readyVariant: SurfaceWorkspace["previewState"] = {
			surfaceId: SURFACE,
			mode: "single",
			primary: previewFrame({
				previewId: PREVIEW_IDS[0],
				status: "ready",
				toggledChangeIds: [],
			}),
			compareFrames: [],
		};
		const setPreviewSelection = vi.fn(async () => readyVariant);
		const client = fakeClient({
			getSurfaceWorkspace: vi.fn(async () => exploring()),
			setPreviewSelection,
		});
		const store = storeWith(client);
		await store.load();
		store.hydrateWorkspace(SURFACE);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(store.workspace(SURFACE)?.previewState.primary.status).toBe("live_baseline");
		expect(setPreviewSelection).toHaveBeenCalledTimes(0);

		store.setActiveSurface(SURFACE);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(setPreviewSelection).toHaveBeenCalledTimes(1);
		expect(setPreviewSelection).toHaveBeenCalledWith(SURFACE, {
			toggledChangeIds: [],
			explorationSessionId: variantA.id,
		});
		expect(store.workspace(SURFACE)?.previewState.primary.status).toBe("ready");

		store.setMode("live");
		store.store.set((state) => ({
			workspaces: {
				...state.workspaces,
				[SURFACE]: exploring(),
			},
		}));
		store.setMode("preview");
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(setPreviewSelection).toHaveBeenCalledTimes(2);
		expect(store.workspace(SURFACE)?.previewState.primary.status).toBe("ready");
		store.dispose();
	});

	it("appends localized discard system messages when discarding local interactive option groups", async () => {
		const store = storeWith(undefined, { companyName: "Thetaband", localInteractive: true });
		await store.load();
		const site = await store.createSurface({
			title: "Website",
			slug: "website",
			archetype: "studio",
			icon: "figure:browser",
			folderRoot: "surfaces/website",
		});
		expect(site).toBeDefined();
		const surfaceId = site!.id;
		const localSessionId = "local-session-option-discard";
		const optA = change(CHANGES[0], 1, "staged", {
			title: "Editorial",
			optionGroupKey: "concept",
			optionGroupTitle: "Homepage direction",
		});
		const optB = change(CHANGES[1], 2, "staged", {
			title: "Showcase",
			optionGroupKey: "concept",
			optionGroupTitle: "Homepage direction",
		});
		const soloOpt = change(CHANGES[2], 3, "staged", {
			title: "Minimalist",
			optionGroupKey: "solo",
			optionGroupTitle: "Footer tone",
		});
		const seeded = session([], {
			id: localSessionId,
			surfaceId,
			changes: [optA, optB, soloOpt],
			openChangeCount: 3,
			messages: [],
		});
		store.store.set((state) => ({
			workspaces: {
				...state.workspaces,
				[surfaceId]: {
					...state.workspaces[surfaceId]!,
					activeSessions: [seeded],
				},
			},
		}));

		expect(await store.discardOptionGroup(localSessionId, "concept")).toBe(true);
		const afterMulti = store.session(localSessionId);
		expect(afterMulti?.messages.at(-1)).toMatchObject({
			authorKind: "system",
			text: "Discarded options: Editorial, Showcase",
			changeId: null,
		});

		expect(await store.discardOptionGroup(localSessionId, "solo")).toBe(true);
		const afterSolo = store.session(localSessionId);
		expect(afterSolo?.messages.at(-1)).toMatchObject({
			authorKind: "system",
			text: "Discarded option “Minimalist”",
			changeId: soloOpt.id,
		});
		store.dispose();
	});

	it("retries interrupted cloud files, workspace hydrations, and fallback loads on resume()", async () => {
		const identitySurface = summary({
			id: "99999999-9999-4999-8999-999999999991",
			slug: "identity",
			title: "Identity",
			archetype: "studio",
			folderRoot: "surfaces/identity",
			activeSessionCount: 1,
			siteSlug: null,
			liveUrl: null,
		});
		let allowHydrate = false;
		const getSurfaceWorkspace = vi.fn(async (surfaceId: string) => {
			if (!allowHydrate) throw new Error("Company access changed.");
			return workspace([session([], { surfaceId })], { surface: identitySurface });
		});
		let allowCloudFiles = false;
		const loadCloudFiles = vi.fn(async () => {
			if (!allowCloudFiles) throw new Error("Company access changed.");
			return folderContents({ "surfaces/identity/brand/tokens.json": '{"accent":"#112233"}' });
		});
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [identitySurface]),
				getSurfaceWorkspace,
			}),
			{ loadCloudFiles },
		);
		await store.load();
		store.refreshPendingCloudFiles();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(store.state.cloudSurfaceFiles[identitySurface.id]).toBeUndefined();
		expect(store.state.workspaces[identitySurface.id]).toBeUndefined();

		store.suspend();
		expect(store.suspended).toBe(true);
		allowHydrate = true;
		allowCloudFiles = true;
		store.resume();
		expect(store.suspended).toBe(false);
		await vi.waitFor(() => {
			expect(store.state.cloudSurfaceFiles[identitySurface.id]).toEqual({
				"surfaces/identity/brand/tokens.json": '{"accent":"#112233"}',
			});
			expect(store.state.workspaces[identitySurface.id]?.activeSessions).toHaveLength(1);
		});
		store.dispose();
	});

	it("preserves dirty cloud-file reruns across suspend() and clears surfaceUpdatePhase after resume()", async () => {
		const studioSurface = summary({
			id: "99999999-9999-4999-8999-999999999992",
			slug: "brand-studio",
			title: "Brand Studio",
			archetype: "studio",
			folderRoot: "surfaces/brand-studio",
			activeSessionCount: 0,
			siteSlug: null,
			liveUrl: null,
		});
		const firstRead = deferred<ReturnType<typeof folderContents>>();
		const secondRead = deferred<ReturnType<typeof folderContents>>();
		const loadCloudFiles = vi.fn().mockReturnValueOnce(firstRead.promise).mockReturnValueOnce(secondRead.promise);
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [studioSurface]),
			}),
			{ loadCloudFiles },
		);
		await store.load();

		const initial = store.refreshCloudFiles(studioSurface, { visible: true });
		await store.refreshCloudFiles(studioSurface, { visible: true });
		expect(store.surfaceUpdatePhase(studioSurface.id)).toBe("updating");

		store.suspend();
		firstRead.resolve(folderContents({ "surfaces/brand-studio/tokens.json": '{"v":1}' }));
		await initial;
		expect(loadCloudFiles).toHaveBeenCalledTimes(1);
		expect(store.state.cloudSurfaceFiles[studioSurface.id]).toEqual({
			"surfaces/brand-studio/tokens.json": '{"v":1}',
		});

		store.resume();
		await vi.waitFor(() => expect(loadCloudFiles).toHaveBeenCalledTimes(2));
		secondRead.resolve(folderContents({ "surfaces/brand-studio/tokens.json": '{"v":2}' }));
		await vi.waitFor(() => {
			expect(store.state.cloudSurfaceFiles[studioSurface.id]).toEqual({
				"surfaces/brand-studio/tokens.json": '{"v":2}',
			});
			expect(store.surfaceUpdatePhase(studioSurface.id)).toBeNull();
		});
		store.dispose();
	});

	it("aborts in-flight surface load and workspace refresh on suspend() without error, then reloads on resume()", async () => {
		const studioSurface = summary({
			id: "99999999-9999-4999-8999-999999999993",
			slug: "brand-studio",
			title: "Brand Studio",
			archetype: "studio",
			folderRoot: "surfaces/brand-studio",
			activeSessionCount: 1,
			siteSlug: null,
			liveUrl: null,
		});
		let listCalls = 0;
		const listSignals: (AbortSignal | undefined)[] = [];
		const listSurfaces = vi.fn((_companyId: string, signal?: AbortSignal) => {
			listCalls += 1;
			listSignals.push(signal);
			if (listCalls === 1) {
				return new Promise<SurfaceSummary[]>((_resolve, reject) => {
					signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
						once: true,
					});
				});
			}
			return Promise.resolve([studioSurface]);
		});
		let wsCalls = 0;
		const wsSignals: (AbortSignal | undefined)[] = [];
		const getSurfaceWorkspace = vi.fn((surfaceId: string, signal?: AbortSignal) => {
			wsCalls += 1;
			wsSignals.push(signal);
			if (wsCalls === 1) {
				return new Promise<SurfaceWorkspace>((_resolve, reject) => {
					signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
						once: true,
					});
				});
			}
			return Promise.resolve(workspace([session([], { surfaceId })], { surface: studioSurface }));
		});
		const store = storeWith(fakeClient({ listSurfaces, getSurfaceWorkspace }));

		const firstLoad = store.load();
		await Promise.resolve();
		expect(listSignals[0]?.aborted).toBe(false);
		store.suspend();
		await firstLoad;
		expect(listSignals[0]?.aborted).toBe(true);
		expect(store.state.source).toBe("loading");
		expect(store.state.error).toBeUndefined();

		store.resume();
		await vi.waitFor(() => {
			expect(store.state.source).toBe("cloud");
			expect(store.state.surfaces).toHaveLength(1);
		});

		const firstWs = store.openSurface("brand-studio");
		await Promise.resolve();
		expect(wsSignals[0]?.aborted).toBe(false);
		store.suspend();
		await firstWs;
		expect(wsSignals[0]?.aborted).toBe(true);
		expect(store.isWorkspaceLoading(studioSurface.id)).toBe(false);
		expect(store.state.error).toBeUndefined();

		store.resume();
		const loaded = await store.openSurface("brand-studio");
		expect(loaded?.surface.id).toBe(studioSurface.id);
		expect(store.workspace(studioSurface.id)?.activeSessions).toHaveLength(1);
		store.dispose();
	});

	it("does not cache a resolved load promise when load() is called while suspended", async () => {
		const studioSurface = summary({
			id: "99999999-9999-4999-8999-999999999994",
			slug: "brand-studio",
			title: "Brand Studio",
		});
		const listSurfaces = vi.fn(async () => [studioSurface]);
		const store = storeWith(fakeClient({ listSurfaces }));

		store.suspend();
		await store.load();
		expect(listSurfaces).not.toHaveBeenCalled();
		expect(store.state.source).toBe("loading");

		store.resume();
		await vi.waitFor(() => {
			expect(listSurfaces).toHaveBeenCalledTimes(1);
			expect(store.state.source).toBe("cloud");
			expect(store.state.surfaces).toHaveLength(1);
		});
		store.dispose();
	});

	it("shows a failed session's staged changes only while that session is open", async () => {
		const failedSession = session(["staged"], {
			id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
			state: "failed",
		});
		const readySession = session(["staged"], {
			id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2",
			state: "ready",
			changes: [
				{
					id: CHANGES[1],
					sessionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2",
					surfaceId: SURFACE,
					seq: 1,
					kind: "git_range",
					title: "Healthy change",
					summary: "",
					status: "staged",
					parentSha: null,
					headSha: null,
					dependsOnChangeIds: [],
					diffStats: null,
					affectedPaths: ["src/ok.ts"],
					conflictPaths: null,
					landedChangeNumber: null,
					canUndo: false,
					createdAt: "2026-11-26T00:00:00Z",
					resolvedAt: null,
				},
			],
		});
		const setPreviewSelection = vi.fn(async () => ({
			surfaceId: SURFACE,
			mode: "single" as const,
			primary: previewFrame(),
			compareFrames: [],
		}));
		const startSurfaceSession = vi.fn(async (_surfaceId: string, prompt: string) =>
			session([], { id: "cccccccc-cccc-4ccc-8ccc-ccccccccccc3", state: "running", prompt }),
		);
		const store = storeWith(
			fakeClient({
				getSurfaceWorkspace: vi.fn(async () => workspace([failedSession, readySession])),
				setPreviewSelection,
				startSurfaceSession,
			}),
		);
		await store.load();
		await store.openSurface("website");

		expect(store.isChangeShown(CHANGES[0])).toBe(false);
		expect(store.isChangeShown(CHANGES[1])).toBe(false);
		expect(store.previewSelection(SURFACE).toggledChangeIds).toEqual([]);
		await store.startSession(SURFACE, "Build on Base");
		expect(startSurfaceSession).toHaveBeenLastCalledWith(SURFACE, "Build on Base", {});

		store.openDrawer(SURFACE, readySession.id);
		expect(store.isChangeShown(CHANGES[0])).toBe(false);
		expect(store.isChangeShown(CHANGES[1])).toBe(true);
		expect(store.previewSelection(SURFACE).toggledChangeIds).toEqual([CHANGES[1]]);

		store.openDrawer(SURFACE, failedSession.id);
		expect(store.isChangeShown(CHANGES[0])).toBe(true);
		expect(store.isChangeShown(CHANGES[1])).toBe(false);
		expect(store.previewSelection(SURFACE).toggledChangeIds).toEqual([CHANGES[0]]);
		await store.startSession(SURFACE, "A request beside the failed session");
		expect(startSurfaceSession).toHaveBeenLastCalledWith(SURFACE, "A request beside the failed session", {});

		store.closeDrawer();
		expect(store.isChangeShown(CHANGES[0])).toBe(false);
		expect(store.previewSelection(SURFACE).toggledChangeIds).toEqual([]);
		store.dispose();
	});
});

describe("scheduled agent rename and delete across surface automations and legacy routines", () => {
	const SURFACE_AUTO_ID = "88888888-8888-4888-8888-888888888801";
	const LEGACY_ROUTINE_ID = "88888888-8888-4888-8888-888888888802";
	const LEGACY_CLIENT_ID = "88888888-8888-4888-8888-888888888803";

	const surfaceAutomation = {
		id: SURFACE_AUTO_ID,
		key: "cofounder-pulse",
		title: "Co-Founder Pulse",
		prompt: "Morning check",
		scheduleSummary: "Every morning · 09:00",
		targetSurfaceSlug: null,
		outputMode: "decision_card" as const,
		enabled: true,
		status: "idle" as const,
		lastRunAt: null,
		lastOutcomeSummary: null,
		nextRunAt: null,
		ownable: true,
		ownerUserId: null,
		offer: null,
	};
	const legacyRoutine = {
		id: LEGACY_ROUTINE_ID,
		key: LEGACY_CLIENT_ID,
		title: "Daglig plan for Brooks",
		prompt: "Lav dagsplan",
		scheduleSummary: "schedule",
		targetSurfaceSlug: null,
		outputMode: "surface_session" as const,
		enabled: false,
		status: "paused" as const,
		lastRunAt: null,
		lastOutcomeSummary: null,
		nextRunAt: null,
		ownable: false,
		ownerUserId: null,
		offer: null,
	};

	it("routes ownable automations through the surface client and legacy routines through routine file callbacks", async () => {
		const updateAutomation = vi.fn(async (id: string, input: { title?: string }) => ({
			...surfaceAutomation,
			id,
			title: input.title ?? surfaceAutomation.title,
		}));
		const deleteAutomation = vi.fn(async () => true);
		const renameLegacyRoutine = vi.fn(async () => undefined);
		const deleteLegacyRoutine = vi.fn(async () => undefined);
		const store = storeWith(
			fakeClient({
				listAutomations: vi.fn(async () => [surfaceAutomation, legacyRoutine]),
				updateAutomation,
				deleteAutomation,
			}),
			{ renameLegacyRoutine, deleteLegacyRoutine },
		);
		await store.load();
		expect(store.canRenameLegacyRoutine).toBe(true);
		expect(store.canDeleteLegacyRoutine).toBe(true);

		const renamedSurface = await store.updateScheduledAgent(SURFACE_AUTO_ID, { title: "Morning Pulse" });
		expect(renamedSurface?.title).toBe("Morning Pulse");
		expect(updateAutomation).toHaveBeenCalledWith(SURFACE_AUTO_ID, { title: "Morning Pulse" });
		expect(renameLegacyRoutine).not.toHaveBeenCalled();

		const renamedLegacy = await store.updateScheduledAgent(LEGACY_ROUTINE_ID, {
			title: "Ny plan for Brooks",
			prompt: "Lav dagsplan",
			scheduleSummary: "schedule",
			targetSurfaceSlug: null,
		});
		expect(renamedLegacy?.title).toBe("Ny plan for Brooks");
		expect(renameLegacyRoutine).toHaveBeenCalledWith(
			LEGACY_ROUTINE_ID,
			LEGACY_CLIENT_ID,
			"Ny plan for Brooks",
			expect.any(AbortSignal),
		);
		expect(updateAutomation).toHaveBeenCalledTimes(1);

		const rejected = await store.updateScheduledAgent(LEGACY_ROUTINE_ID, {
			title: "Ny plan for Brooks",
			prompt: "Changed prompt",
		});
		expect(rejected).toBeUndefined();
		expect(updateAutomation).toHaveBeenCalledTimes(1);
		expect(renameLegacyRoutine).toHaveBeenCalledTimes(1);

		expect(await store.deleteScheduledAgent(LEGACY_ROUTINE_ID)).toBe(true);
		expect(deleteLegacyRoutine).toHaveBeenCalledWith(LEGACY_ROUTINE_ID, LEGACY_CLIENT_ID, expect.any(AbortSignal));
		expect(deleteAutomation).not.toHaveBeenCalled();
		expect(store.state.automations.map((item) => item.id)).toEqual([SURFACE_AUTO_ID]);

		expect(await store.deleteScheduledAgent(SURFACE_AUTO_ID)).toBe(true);
		expect(deleteAutomation).toHaveBeenCalledWith(SURFACE_AUTO_ID);
		expect(store.state.automations).toEqual([]);
		store.dispose();
	});

	it("keeps legacy routines in state and records the error when routine file callbacks fail", async () => {
		const renameLegacyRoutine = vi.fn(async () => {
			throw new Error("The routine could not be renamed.");
		});
		const deleteLegacyRoutine = vi.fn(async () => {
			throw new Error("The routine could not be deleted.");
		});
		const store = storeWith(
			fakeClient({
				listAutomations: vi.fn(async () => [legacyRoutine]),
			}),
			{ renameLegacyRoutine, deleteLegacyRoutine },
		);
		await store.load();

		expect(await store.updateScheduledAgent(LEGACY_ROUTINE_ID, { title: "Blocked" })).toBeUndefined();
		expect(store.state.automations[0]?.title).toBe("Daglig plan for Brooks");
		expect(store.state.error).toBe("The routine could not be renamed.");

		expect(await store.deleteScheduledAgent(LEGACY_ROUTINE_ID)).toBe(false);
		expect(store.state.automations).toHaveLength(1);
		expect(store.state.error).toBe("The routine could not be deleted.");
		store.dispose();
	});

	it("restarts loading on resume() and ignores late settlement from an aborted load", async () => {
		const firstCall = deferred<boolean>();
		let calls = 0;
		const isSurfacesEnabled = vi.fn(() => {
			calls += 1;
			return calls === 1 ? firstCall.promise : Promise.resolve(true);
		});
		const store = storeWith(fakeClient({ isSurfacesEnabled }));

		const firstLoad = store.load();
		expect(store.state.source).toBe("loading");

		store.suspend();
		store.resume();
		firstCall.resolve(false);
		await firstLoad;
		await store.load();

		expect(calls).toBe(2);
		expect(store.state.source).toBe("cloud");
		expect(store.state.surfaces).toHaveLength(1);
		store.dispose();
	});

	it("clears debounced previewSyncing on suspend and re-syncs after resume", async () => {
		vi.useFakeTimers();
		try {
			const c1 = change(CHANGES[0], 1, "staged");
			let syncedPreview: SurfacePreviewCompositionState | undefined;
			const setPreviewSelection = vi.fn(async () => {
				syncedPreview = {
					surfaceId: SURFACE,
					mode: "single" as const,
					primary: previewFrame({ toggledChangeIds: [CHANGES[0]] }),
					compareFrames: [],
				};
				return syncedPreview;
			});
			const client = fakeClient({
				getSurfaceWorkspace: vi.fn(async () =>
					workspace([session([], { changes: [c1], openChangeCount: 1 })], {
						...(syncedPreview ? { previewState: syncedPreview } : {}),
					}),
				),
				setPreviewSelection,
			});
			const store = storeWith(client);
			await store.load();
			await store.openSurface("website");
			setPreviewSelection.mockClear();

			store.openDrawer(SURFACE, SESSION);
			await Promise.resolve();
			expect(store.state.previewSyncing[SURFACE]).toBe(true);
			expect(store.state.busy[`preview:${SURFACE}`]).toBe(true);

			store.suspend();
			expect(store.state.previewSyncing[SURFACE]).toBeUndefined();
			expect(store.state.busy[`preview:${SURFACE}`]).toBeUndefined();
			expect(setPreviewSelection).not.toHaveBeenCalled();

			store.resume();
			await vi.advanceTimersByTimeAsync(100);
			expect(setPreviewSelection).toHaveBeenCalledTimes(1);
			store.dispose();
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not hijack navigation when createSurface finishes after suspend", async () => {
		const created = deferred<SurfaceSummary>();
		const onNavigateSurface = vi.fn();
		const createdSummary = summary({
			id: "22222222-2222-4222-8222-222222222299",
			slug: "marketing",
			title: "Marketing",
		});
		const client = fakeClient({
			createSurface: vi.fn(() => created.promise),
		});
		const store = storeWith(client, { onNavigateSurface });
		await store.load();

		const creating = store.createSurface({
			title: "Marketing",
			archetype: "studio",
			description: "Campaign assets",
		});
		store.suspend();
		created.resolve(createdSummary);
		await creating;

		expect(onNavigateSurface).not.toHaveBeenCalled();
		store.dispose();
	});

	it("keeps another company's identity cache intact when one SurfacesStore disposes", async () => {
		const idA = summary({
			id: "22222222-2222-4222-8222-2222222222a1",
			slug: "identity",
			title: "Identity A",
			kind: "identity",
			isGlobal: true,
			archetype: "studio",
			sourceKind: "folder",
			repositoryKey: null,
			folderRoot: "identity",
			siteSlug: null,
			liveUrl: null,
			activeSessionCount: 0,
		});
		const idB = summary({
			id: "22222222-2222-4222-8222-2222222222b2",
			slug: "identity",
			title: "Identity B",
			kind: "identity",
			isGlobal: true,
			archetype: "studio",
			sourceKind: "folder",
			repositoryKey: null,
			folderRoot: "identity",
			siteSlug: null,
			liveUrl: null,
			activeSessionCount: 0,
		});
		const storeA = storeWith(fakeClient({ listSurfaces: vi.fn(async () => [idA]) }), {
			loadCloudFiles: vi.fn(async () => folderContents({ "identity/brand.svg": "<svg>A</svg>" })),
		});
		const storeB = storeWith(fakeClient({ listSurfaces: vi.fn(async () => [idB]) }), {
			loadCloudFiles: vi.fn(async () => folderContents({ "identity/brand.svg": "<svg>B</svg>" })),
		});
		await storeA.load();
		await storeB.load();
		await storeA.refreshCloudFiles(idA);
		await storeB.refreshCloudFiles(idB);
		expect(companyIdentityFiles(storeA.state)?.files["identity/brand.svg"]).toBe("<svg>A</svg>");
		const firstB = companyIdentityFiles(storeB.state);
		expect(firstB?.files["identity/brand.svg"]).toBe("<svg>B</svg>");

		storeA.dispose();
		const afterADisposeB = companyIdentityFiles({ ...storeB.state });
		expect(afterADisposeB).toBe(firstB);
		storeB.dispose();
	});
});
