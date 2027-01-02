// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CloudSurfacesError } from "@qorpera/cloud-client/surfaces";
import type {
	CompanyCodeRepositorySummary,
	SurfaceChangeUnit,
	SurfaceExplorationSet,
	SurfacePreviewCompositionState,
	SurfaceReconciliation,
	SurfaceSession,
	SurfaceSummary,
	SurfaceWebsitePreview,
	SurfaceWorkspace,
} from "@qorpera/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CompanyController } from "../src/app/company.ts";
import {
	attachSurfaces,
	layerProposals,
	type SurfacesStore,
	shownSessionIds,
	surfaceLayers,
} from "../src/app/surfaces-store.ts";
import { openTarget } from "../src/app/views/session-list.ts";
import { SITE_DOOR_READY, SITE_DOOR_SHOWN } from "../src/app/views/site-view.ts";
import { SurfaceDoorStage } from "../src/app/views/surface-door.ts";
import { SITE_PANEL_ARM_MS, siteDomainRecords } from "../src/app/views/surface-site-panel.ts";
import { SurfaceView, type SurfaceViewHost } from "../src/app/views/surface-view.ts";
import type { CompanyNeed } from "../src/cloud/company-sessions.ts";
import type { SiteAccessChange } from "../src/cloud/site-hosting.ts";
import { setLanguagePreference } from "../src/ui/preferences.ts";
import { deferred } from "./fixtures.ts";
import {
	change,
	fakeClient,
	fakeSiteHosting,
	HOSTED_SITE,
	type HostingWorld,
	PREVIEW_IDS,
	SURFACE,
	session,
	sessionMessage,
	siteDomain,
	storeWith,
	summary,
	VALID_PASS,
	workspace,
} from "./surface-fixtures.ts";

const HERO = "33333333-3333-4333-8333-3333333333a1";
const SUMMIT = "33333333-3333-4333-8333-3333333333a2";
const BADGES = "33333333-3333-4333-8333-3333333333a3";
const HERO_CHANGE = "44444444-4444-4444-8444-4444444444a1";
const SUMMIT_CHANGE = "44444444-4444-4444-8444-4444444444a2";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function layer(id: string, title: string, changeId: string, status: "staged" | "merged" = "staged"): SurfaceSession {
	return session([], {
		id,
		title,
		changes: [change(changeId, 1, status, { sessionId: id })],
		openChangeCount: status === "staged" ? 1 : 0,
		...(status === "merged" ? { state: "completed" as const } : {}),
	});
}

function readyPreview(
	toggledChangeIds: readonly string[],
	previewId = toggledChangeIds.join("-"),
): SurfacePreviewCompositionState {
	const base = workspace([]).previewState;
	if (!toggledChangeIds.length) return base;
	return { ...base, primary: { ...base.primary, status: "ready", previewId, toggledChangeIds } };
}

function websitePreview(): SurfaceWebsitePreview {
	const clean = workspace([]).previewState.primary;
	return {
		repositoryKey: "thetaband/site",
		repositorySubpath: "landing",
		defaultBranch: "master",
		address: "https://thetaband.dk",
		commitSha: "b".repeat(40),
		frame: { ...clean, status: "ready", previewId: PREVIEW_IDS[0] },
		deployed: {
			commitSha: "a".repeat(40),
			deployedAt: "2026-03-05T05:33:59Z",
			frame: { ...clean, status: "ready", previewId: PREVIEW_IDS[1] },
		},
	};
}

const externalWebsite = {
	externalHostUrl: "https://thetaband.dk",
	publishTarget: "github_pr",
	defaultBranch: "master",
	repositorySubpath: "landing",
} as const;

function directions(id: string, title: string) {
	const sessions = ["The collection", "Shop by price", "The studio"].map((label, index) => ({
		...layer(`${id}-${index}`, label, `${id}-change-${index}`),
		explorationId: id,
		explorationVariantLabel: label,
	}));
	const exploration: SurfaceExplorationSet = {
		id,
		title,
		surfaceId: SURFACE,
		status: "open",
		variantSessionIds: sessions.map((item) => item.id),
		chosenSessionId: null,
		createdAt: sessions[0]!.createdAt,
		resolvedAt: null,
	};
	return { sessions, exploration };
}

function optionsSession() {
	const id = "cards";
	const changes = ["Base layout", "Day", "Night", "List", "Grid"].map((title, index) =>
		change(`card-${index}`, index + 1, "staged", {
			title,
			sessionId: id,
			optionGroupKey: index === 0 ? null : index < 3 ? "tone" : "layout",
			optionGroupTitle: index < 3 ? "Color scheme" : "Product cards",
		}),
	);
	return session([], { id, title: "Catalog", changes, openChangeCount: changes.length });
}

const DEPLOYMENT = "44444444-4444-4444-8444-444444444444";

interface Setup {
	readonly off?: boolean;
	readonly managesSites?: boolean;
	readonly takenDown?: () => boolean;
	readonly sessions?: SurfaceSession[];
	readonly recentHistory?: SurfaceSession[];
	readonly teammates?: boolean;
	readonly multiplePublishers?: boolean;
	readonly explorations?: SurfaceExplorationSet[];
	readonly canWrite?: () => boolean;
	readonly shownPreview?: () => string | undefined;
	readonly realDoor?: boolean;
	readonly mount?: SurfaceViewHost["mount"];
	readonly realtimeLive?: () => boolean;
	readonly website?: () => SurfaceWebsitePreview;
	readonly shown?: Partial<SurfaceSummary>;
	readonly failFirstPass?: boolean;
	readonly repo?: Partial<CompanyCodeRepositorySummary>;
	readonly world?: Partial<HostingWorld>;
	readonly cloudflare?: { connected: () => Promise<boolean>; connect: (token: string) => Promise<void> };
	readonly setAccess?: (siteId: string, change: SiteAccessChange) => Promise<unknown>;
}

async function sitePanel(setup: Setup = {}) {
	let current = summary(setup.shown);
	let failPass = setup.failFirstPass;
	const recentHistory = setup.recentHistory ?? [];
	const preview = (ids: readonly string[]) => ({
		...readyPreview(ids),
		...(setup.website ? { website: setup.website() } : {}),
	});
	let previewState = preview([]);
	if (!setup.realDoor) {
		vi.spyOn(SurfaceDoorStage.prototype, "hasShown", "get").mockReturnValue(true);
		vi.spyOn(SurfaceDoorStage.prototype, "lastMetric", "get").mockImplementation(() => ({
			previewId: (setup.shownPreview ? setup.shownPreview() : previewState.primary.previewId) ?? "",
			path: "/",
			mode: "door",
			elapsedMs: 1,
			preservedState: false,
			fallback: false,
		}));
	}
	let sessions: SurfaceSession[] = setup.sessions ?? [
		layer(HERO, "New hero headline", HERO_CHANGE),
		layer(SUMMIT, "Summit plan stands out", SUMMIT_CHANGE),
		session([], { id: BADGES, title: "Membership badges", state: "running", changes: [], openChangeCount: 0 }),
	];
	const repos: CompanyCodeRepositorySummary[] = [
		{
			repositoryKey: "thetaband/site",
			owner: "thetaband",
			name: "site",
			mainSha: null,
			sourceBranch: "main",
			sourceUrl: "https://github.com/thetaband/site",
			boundSurfaceSlugs: ["website"],
			createdAt: "2026-12-01T00:00:00Z",
			updatedAt: "2026-12-01T00:00:00Z",
			...setup.repo,
		},
	];
	const client = fakeClient({
		listSurfaces: vi.fn(async () => [current]),
		getSurfaceWorkspace: vi.fn(async () =>
			workspace([...sessions], {
				surface: current,
				recentHistory: [...recentHistory],
				explorations: [...(setup.explorations ?? [])],
				previewState,
			}),
		),
		setPreviewSelection: vi.fn(async (_id: string, selection: { toggledChangeIds: readonly string[] }) => {
			previewState = preview(selection.toggledChangeIds);
			return previewState;
		}),
		...(setup.website && {
			mintPreviewPass: vi.fn(async (previewId: string) => {
				if (failPass) {
					failPass = false;
					throw new Error("could not mint");
				}
				return {
					previewId,
					doorActionUrl: "https://thetaband--p0.qorpera.com/__qorpera/member",
					memberPass: VALID_PASS,
				};
			}),
		}),
		discardExploration: vi.fn(async () => undefined),
		approveSessionAll: vi.fn(async (id: string) => {
			const before = sessions.find((item) => item.id === id)!;
			const merged = layer(id, before.title, before.changes[0]!.id, "merged");
			recentHistory.push(merged);
			sessions = sessions.filter((item) => item.id !== id);
			current = { ...current, unpublishedChangeCount: current.unpublishedChangeCount + 1 };
			return merged;
		}),
		undoSurfaceChange: vi.fn(async (id: string) => {
			const [merged] = recentHistory.splice(
				recentHistory.findIndex((item) => item.changes.some((change) => change.id === id)),
				1,
			);
			const restored = layer(merged!.id, merged!.title, id);
			sessions.push(restored);
			current = {
				...current,
				unpublishedChangeCount: recentHistory.length,
				hasUnpublishedChanges: recentHistory.length > 0,
			};
			return restored;
		}),
		noteSurfaceSession: vi.fn(async (id: string) => sessions.find((session) => session.id === id)!),
		markSurfaceNotesSeen: vi.fn(async () => undefined),
		askSurfacePublish: vi.fn(async (_id: string, userId: string) => {
			current = {
				...current,
				publishAsk: {
					askedByUserId: "me",
					askedUserId: userId,
					askedAt: "2026-12-01T12:01:00Z",
					changeCount: current.unpublishedChangeCount,
					status: "open",
					answeredAt: null,
				},
			};
			return current;
		}),
		declineSurfacePublishAsk: vi.fn(async () => ({ ...current, publishAsk: null })),
		withdrawSurfacePublishAsk: vi.fn(async () => ({ ...current, publishAsk: null })),
		setSurfaceAutoPublish: vi.fn(async (_id: string, enabled: boolean) => {
			current = { ...current, autoPublish: enabled };
			return current;
		}),
		publishSurface: vi.fn(async () => {
			current = {
				...current,
				unpublishedChangeCount: 0,
				hasUnpublishedChanges: false,
				...(current.publishTarget === "github_pr" ? { lastPublishPrNumber: 42 } : {}),
			};
			return current;
		}),
		connectSurfaceWebsite: vi.fn(async ({ previous, source, ...input }) => {
			current = {
				...previous,
				...input,
				...(source && {
					repositoryKey: source.repositoryKey,
					repositorySubpath: source.repositorySubpath,
					defaultBranch: source.defaultBranch,
				}),
				autoPublish: false,
			};
			return current;
		}),
		listCompanyCodeRepositories: vi.fn(async () => repos),
		startSurfaceSession: vi.fn(async (_id: string, prompt: string) =>
			session([], { id: "33333333-3333-4333-8333-3333333333b1", title: "Cloudflare DNS", prompt, state: "running" }),
		),
	});
	const store = storeWith(client, {
		userId: "me",
		realtimeLive: setup.realtimeLive,
		memberName: (id) => (id === "alex" ? "Alex" : undefined),
		publishers: () => [
			{ userId: "alex", name: "Alex" },
			...(setup.multiplePublishers ? [{ userId: "filip", name: "Filip" }] : []),
		],
		teammates: () => (setup.teammates ? [{ userId: "alex", name: "Alex" }] : []),
	});
	await store.load();
	if (!setup.off) store.store.set({ layersOn: { surfaceId: SURFACE, sessionIds: sessions.map(({ id }) => id) } });
	const hosting = fakeSiteHosting({ entry: { slug: "thetaband", isPublic: true, domains: [] }, ...setup.world });
	if (setup.setAccess) hosting.client.setAccess.mockImplementation(setup.setAccess as never);
	const view = new SurfaceView(
		{
			store,
			mount: setup.mount ?? (() => undefined),
			openMigration: () => undefined,
			isSiteLive: () => true,
			siteHosting: () => ({ siteId: HOSTED_SITE, client: hosting.client }),
			managesSites: () => setup.managesSites ?? true,
			...(setup.takenDown ? { siteTakenDown: setup.takenDown } : {}),
			canWrite: setup.canWrite ?? (() => true),
			sitePanel: true,
			...(setup.cloudflare ? { cloudflare: () => setup.cloudflare } : {}),
		},
		"website",
	);
	document.body.append(view.el);
	const settle = async () => {
		for (let turn = 0; turn < 6; turn++) {
			await flush();
			view.update();
		}
	};
	await settle();
	const panel = () => view.el.querySelector<HTMLElement>(".surface-site-panel")!;
	const press = async (key: string) => {
		const target = panel().querySelector<HTMLElement>(`[data-key="${key}"]`);
		if (!target) throw new Error(`no ${key}`);
		target.click();
		await settle();
	};
	const text = (selector: string) => panel().querySelector(selector)?.textContent ?? null;
	const type = async (input: HTMLInputElement | HTMLTextAreaElement, value: string) => {
		input.value = value;
		input.dispatchEvent(new Event("input", { bubbles: true }));
		await settle();
	};
	const field = (label: string) =>
		[...panel().querySelectorAll<HTMLLabelElement>(".surface-site-field")]
			.find((item) => item.querySelector("span")?.textContent === label)
			?.querySelector<HTMLInputElement | HTMLTextAreaElement>("input, textarea") ?? null;
	const done = () => {
		view.dispose();
		store.dispose();
	};
	return { store, view, client, hosting, panel, press, text, type, field, settle, done, current: () => current };
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
	document.body.replaceChildren();
});

describe("layers on a website", () => {
	it("shows only the finished layers somebody has switched on, and on that page alone", () => {
		const shown = workspace([
			layer(HERO, "New hero headline", HERO_CHANGE),
			layer(SUMMIT, "Summit plan stands out", SUMMIT_CHANGE),
			session([], { id: BADGES, state: "running", changes: [] }),
		]);
		const on = (layersOn?: { surfaceId: string; sessionIds: readonly string[] }) =>
			surfaceLayers({ ...(layersOn && { layersOn }) }, shown).map((item) => [item.session.id, item.ready, item.on]);
		const off = [
			[HERO, true, false],
			[SUMMIT, true, false],
			[BADGES, false, false],
		];
		expect(on()).toEqual(off);
		expect(on({ surfaceId: "another", sessionIds: [HERO] })).toEqual(off);
		const layersOn = { surfaceId: SURFACE, sessionIds: [HERO, BADGES] };
		expect(on(layersOn)).toEqual([[HERO, true, true], off[1], off[2]]);
		const state = { drawer: undefined, variantPick: {}, layersOn };
		expect([...shownSessionIds({ ...state, layered: {} }, shown)]).toEqual([]);
		expect([...shownSessionIds({ ...state, layered: { [SURFACE]: true } }, shown)]).toEqual([HERO]);
	});
});

describe("reviewing website proposals", () => {
	setLanguagePreference("en");

	it("keeps the picker inline, starts all off, and resets it on collapse, Escape and navigation", async () => {
		const { sessions, exploration } = directions("home", "Homepage");
		const { store, view, panel, text, press, settle, done } = await sitePanel({
			sessions: [layer(HERO, "Reminder", HERO_CHANGE), ...sessions],
			explorations: [exploration],
		});
		const checked = () => [...panel().querySelectorAll<HTMLElement>(".surface-proposal-version[aria-pressed=true]")];
		const toggle = "exploration:home";
		expect(text(".surface-site-count")).toBe("1");
		expect(text(".surface-proposal-head")).toContain("Pick one of 3 versions");
		await press("publish");
		await press(toggle);
		expect(store.state.drawer).toBeUndefined();
		expect(checked()).toHaveLength(0);
		expect(panel().querySelector('[data-key="publish"]')).toBeNull();
		expect(panel().querySelector<HTMLButtonElement>('[data-key="use-version"]')?.disabled).toBe(true);
		await press("try:home-1");
		expect(checked()).toHaveLength(1);
		expect(view.el.querySelector(".surface-trial-label")?.textContent).toBe("Trying B · with Reminder");
		expect(text('[data-key="use-version"]')).toBe("Use B as a layer");
		await press(`layer:${HERO}`);
		expect(view.el.querySelector(".surface-trial-label")?.textContent).toBe("Trying B");
		await press("try:home-1");
		expect(checked()).toHaveLength(0);
		expect(store.previewSelection(SURFACE).toggledChangeIds).toEqual([]);
		await press("try:home-2");
		await press("modify");
		const pressEscape = async () => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
			await settle();
		};
		await pressEscape();
		expect(checked()[0]?.dataset.key).toBe("try:home-2");
		await pressEscape();
		expect(store.state.layerTrial).toBeUndefined();
		expect(text('[data-key="publish"]')).toBe("Publish");
		await press(toggle);
		expect(checked()).toHaveLength(0);
		await press("try:home-0");
		await press(toggle);
		await press(toggle);
		expect(checked()).toHaveLength(0);
		await press("try:home-2");
		await press("address");
		expect(store.state.layerTrial).toBeUndefined();
		expect(store.previewSelection(SURFACE).toggledChangeIds).toEqual([]);
		done();
	});

	it("waits for the exact displayed frame, stages the chosen version, then permits switching it off", async () => {
		const { sessions, exploration } = directions("home", "Homepage");
		const explorations = [exploration];
		let shown: string | undefined;
		const { store, client, panel, press, settle, done } = await sitePanel({
			sessions,
			explorations,
			shownPreview: () => shown,
		});
		const winner = sessions[1]!;
		vi.mocked(client.chooseExploration).mockImplementation(async () => {
			sessions.splice(0, sessions.length, winner);
			explorations[0] = { ...exploration, status: "chosen", chosenSessionId: winner.id };
			return winner;
		});
		await press("exploration:home");
		await press("try:home-1");
		const use = () => panel().querySelector<HTMLButtonElement>('[data-key="use-version"]')!;
		expect(use().disabled).toBe(true);
		shown = "home-change-0";
		await settle();
		expect(use().disabled).toBe(true);
		shown = "home-change-1";
		await settle();
		expect(use().disabled).toBe(false);
		await press("use-version");
		expect(client.chooseExploration).toHaveBeenCalledWith("home", "home-1", undefined, winner);
		expect(store.state.layerTrial).toBeUndefined();
		expect(store.layers(SURFACE).map(({ session, on }) => [session.id, on])).toEqual([["home-1", true]]);
		expect(client.approveSessionAll).not.toHaveBeenCalled();
		expect(client.publishSurface).not.toHaveBeenCalled();
		await press("layer:home-1");
		expect(store.layerSelection(SURFACE)).toEqual([]);
		done();
	});

	it("keeps options from one session as separate decisions until the last pick", async () => {
		const before = optionsSession();
		const sessions = [before];
		const { store, client, text, press, done } = await sitePanel({ sessions });
		vi.mocked(client.chooseSurfaceChangeOption).mockImplementation(async (id) => {
			const changes = sessions[0]!.changes;
			const group = changes.find((item) => item.id === id)!.optionGroupKey;
			const after = {
				...before,
				changes: changes.map((item) =>
					item.optionGroupKey !== group
						? item
						: item.id === id
							? { ...item, optionGroupKey: null }
							: { ...item, status: "discarded" as const },
				),
			};
			sessions[0] = after;
			return after;
		});
		await press("options:cards:tone");
		await press("try:card-2");
		expect(text('[data-key="use-version"]')).toBe("Keep B");
		await press("use-version");
		expect(text(".surface-site-count")).toBe("0");
		expect(store.layerSelection(SURFACE)).toEqual([]);
		await press("options:cards:layout");
		await press("try:card-4");
		expect(text('[data-key="use-version"]')).toBe("Use B as a layer");
		await press("use-version");
		expect(text(".surface-site-count")).toBe("1");
		expect(store.previewSelection(SURFACE).toggledChangeIds).toEqual(["card-0", "card-2", "card-4"]);
		expect(client.approveSessionAll).not.toHaveBeenCalled();
		done();
	});

	it("revises only the target through repeated rounds, preserving the draft on failure", async () => {
		const sessions = [optionsSession()];
		const { store, client, panel, press, type, settle, done } = await sitePanel({ sessions });
		const input = () => panel().querySelector<HTMLTextAreaElement>('[data-key="brief"]')!;
		const reply = vi.mocked(client.replySurfaceSession);
		reply.mockRejectedValueOnce(new Error("offline")).mockImplementation(async () => {
			const session = { ...sessions[0]!, state: "running" as const };
			sessions[0] = session;
			return session;
		});
		await press("options:cards:tone");
		await press("try:card-2");
		await press("modify");
		await type(input(), "Less blue");
		await press("send-brief");
		expect(input().value).toBe("Less blue");
		expect(panel().querySelector('[role="alert"]')).not.toBeNull();
		await press("send-brief");
		expect(reply).toHaveBeenLastCalledWith("cards", "Re: [Night]\nLess blue", false, undefined, "card-2");
		expect(store.state.layerTrial?.versionId).toBe("card-2");
		expect(panel().querySelector<HTMLButtonElement>('[data-key="use-version"]')?.disabled).toBe(true);
		sessions[0] = {
			...sessions[0]!,
			state: "ready",
			changes: sessions[0]!.changes.map((item) => (item.id === "card-2" ? { ...item, headSha: "revised" } : item)),
		};
		await store.refreshWorkspace(SURFACE);
		await settle();
		await press("modify");
		expect(input().value).toBe("");
		await type(input(), "Now try larger type");
		await press("send-brief");
		expect(reply).toHaveBeenLastCalledWith("cards", "Re: [Night]\nNow try larger type", false, undefined, "card-2");
		expect(client.startSurfaceSession).not.toHaveBeenCalled();
		expect(client.discardSurfaceOptionGroup).not.toHaveBeenCalled();
		expect(client.chooseSurfaceChangeOption).not.toHaveBeenCalled();
		done();
	});

	it("closes the changes to one version of a session on a teammate's Claude login, and leaves the owner's open", async () => {
		for (const own of [false, true]) {
			const claude = { own, state: "ok", resetsAt: null, ownerName: "Alex" };
			const { client, panel, press, type, done } = await sitePanel({
				sessions: [{ ...optionsSession(), claude } as SurfaceSession],
			});
			await press("options:cards:tone");
			await press("try:card-2");
			await press("modify");
			const brief = panel().querySelector<HTMLTextAreaElement>('[data-key="brief"]')!;
			expect(brief.disabled).toBe(!own);
			await type(brief, "Less blue");
			expect(panel().querySelector<HTMLButtonElement>('[data-key="send-brief"]')!.disabled).toBe(!own);
			expect(panel().querySelector(".surface-proposal-form")!.textContent).toContain(
				own
					? "Only B changes. The other versions stay open."
					: "This session runs on Alex's Claude account. Start your own session to go on.",
			);
			await press("send-brief");
			expect(client.replySurfaceSession).toHaveBeenCalledTimes(own ? 1 : 0);
			done();
			document.body.replaceChildren();
		}
	});

	it("keeps the originals on failure and never resends a replacement when closing needs a retry", async () => {
		const { sessions, exploration } = directions("home", "Homepage");
		const { client, panel, press, type, done } = await sitePanel({ sessions, explorations: [exploration] });
		vi.mocked(client.startSurfaceSession).mockRejectedValueOnce(new Error("network"));
		vi.mocked(client.discardExploration!).mockRejectedValueOnce(new Error("busy"));
		await press("exploration:home");
		await press("modify");
		const brief = panel().querySelector<HTMLTextAreaElement>('[data-key="brief"]')!;
		await type(brief, "Make it a gift page");
		await press("send-brief");
		expect(brief.value).toBe("Make it a gift page");
		expect(client.discardExploration).not.toHaveBeenCalled();
		await press("send-brief");
		expect(client.startSurfaceSession).toHaveBeenCalledWith(SURFACE, "Re: [Homepage]\nMake it a gift page", {});
		expect(client.discardExploration).toHaveBeenCalledTimes(1);
		expect(panel().textContent).toContain("Brief sent.");
		await press("retry-close");
		expect(client.startSurfaceSession).toHaveBeenCalledTimes(2);
		expect(client.discardExploration).toHaveBeenCalledTimes(2);
		done();
	});

	it("offers read-only previewing, confirms stopping, and handles a teammate resolving the group", async () => {
		const { sessions, exploration } = directions("home", "Homepage");
		const explorations = [exploration];
		let writable = false;
		const { store, client, panel, press, settle, done } = await sitePanel({
			sessions,
			explorations,
			canWrite: () => writable,
		});
		await press("exploration:home");
		await press("try:home-1");
		expect(panel().querySelector('[data-key="use-version"], [data-key="modify"]')).toBeNull();
		writable = true;
		await settle();
		await press("modify");
		await press("stop");
		expect(client.discardExploration).not.toHaveBeenCalled();
		await press("cancel-brief");
		explorations[0] = { ...exploration, status: "chosen", chosenSessionId: "home-2" };
		sessions.splice(0, 2);
		await store.refreshWorkspace(SURFACE);
		await settle();
		expect(store.state.layerTrial).toBeUndefined();
		expect(store.previewSelection(SURFACE).toggledChangeIds).toEqual(["home-change-2"]);
		expect(panel().querySelector(".surface-proposal-notice")?.textContent).toContain(
			"“The studio” was selected for Homepage.",
		);
		await press("dismiss-notice");
		expect(panel().querySelector(".surface-proposal-notice")).toBeNull();
		expect(panel().querySelector('[data-key="use-version"]')).toBeNull();
		done();
	});

	it("returns to the same trial on Escape and restores a failed teammate note only there", async () => {
		const { sessions, exploration } = directions("home", "Homepage");
		const { store, client, press, type, view, settle, done } = await sitePanel({
			sessions,
			explorations: [exploration],
			teammates: true,
		});
		const note = deferred<SurfaceSession>();
		vi.mocked(client.noteSurfaceSession!).mockReturnValueOnce(note.promise);
		await press("exploration:home");
		await press("try:home-1");
		await press("review-version");
		expect(view.el.classList.contains("is-site-preview")).toBe(true);
		const drawer = view.el.querySelector<HTMLElement>(".surface-drawer")!;
		const input = () => drawer.querySelector<HTMLInputElement>(".surface-drawer-input")!;
		await type(input(), "@Alex Check this price");
		drawer.querySelector<HTMLFormElement>("form")!.requestSubmit();
		const pressEscape = async () => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
			await settle();
		};
		await pressEscape();
		expect(store.state.drawer).toBeUndefined();
		expect(store.state.layerTrial?.versionId).toBe("home-1");
		await press("try:home-0");
		await press("review-version");
		note.reject(new Error("offline"));
		await settle();
		expect(input().value).toBe("");
		await pressEscape();
		await press("try:home-1");
		await press("review-version");
		expect(input().value).toBe("@Alex Check this price");
		expect(drawer.querySelector(".surface-note-recipient")?.textContent).toBe("Note to Alex");
		expect(client.replySurfaceSession).not.toHaveBeenCalled();
		done();
	});

	it("keeps a tagged note about a version with the team and out of the agent’s next turn", async () => {
		const sessions = [optionsSession()];
		const { client, press, type, view, settle, done } = await sitePanel({ sessions, teammates: true });
		await press("options:cards:tone");
		await press("try:card-2");
		await press("review-version");
		const drawer = view.el.querySelector<HTMLElement>(".surface-drawer")!;
		expect(drawer.querySelectorAll('[data-act="quote-change"]')).toHaveLength(1);
		await type(drawer.querySelector<HTMLInputElement>(".surface-drawer-input")!, "@Alex How is the contrast?");
		expect(drawer.querySelector(".surface-drawer-foot")?.classList.contains("is-note")).toBe(true);
		expect(drawer.querySelector(".surface-note-recipient")?.textContent).toBe("Note to Alex");
		drawer.querySelector<HTMLFormElement>("form")!.requestSubmit();
		await settle();
		expect(client.noteSurfaceSession).toHaveBeenCalledWith("cards", "Re: [Night]\n@Alex How is the contrast?", [
			"alex",
		]);
		expect(client.replySurfaceSession).not.toHaveBeenCalled();
		expect(client.chooseSurfaceChangeOption).not.toHaveBeenCalled();
		done();
	});

	it("resolves a choice inside an exploration without closing the outer versions or offering a premature layer", async () => {
		const { sessions: original, exploration } = directions("home", "Homepage");
		const cards = optionsSession();
		const sessions: SurfaceSession[] = [
			original[0]!,
			{ ...cards, explorationId: "home", explorationVariantLabel: "Cards" },
			original[2]!,
		];
		const { store, client, panel, text, press, done } = await sitePanel({
			sessions,
			explorations: [{ ...exploration, variantSessionIds: sessions.map((item) => item.id) }],
		});
		expect(panel().querySelectorAll(".surface-proposal")).toHaveLength(1);
		await press("exploration:home");
		await press("try:cards");
		expect(panel().querySelector('[data-key="use-version"]')).toBeNull();
		await press("review-options");
		expect(text(".surface-proposal-head")).toContain("Cards · Color scheme");
		await press("try:card-2");
		expect(text('[data-key="use-version"]')).toBe("Keep B");
		expect(store.previewSelection(SURFACE).toggledChangeIds).toEqual(["card-0", "card-2"]);
		vi.mocked(client.chooseSurfaceChangeOption).mockImplementation(async () => {
			const chosen = {
				...sessions[1]!,
				changes: cards.changes
					.filter((change) => change.id !== "card-1")
					.map((item) => (item.id === "card-2" ? { ...item, optionGroupKey: null } : item)),
			};
			sessions[1] = chosen;
			return chosen;
		});
		await press("use-version");
		expect(client.chooseExploration).not.toHaveBeenCalled();
		expect(store.layers(SURFACE)).toHaveLength(0);
		expect(store.state.layerTrial?.proposalId).toBe("exploration:home");
		expect(text(".surface-proposal-head")).toContain("Homepage");
		done();
	});

	it("opens conversations inline without recomposing the preview, even for a change that is off", async () => {
		const { store, client, panel, view, press, done } = await sitePanel({
			shown: externalWebsite,
			website: websitePreview,
			sessions: [layer(HERO, "Homepage", HERO_CHANGE), layer(SUMMIT, "Pricing", SUMMIT_CHANGE)],
		});
		await press(`layer:${SUMMIT}`);
		const frame = view.el.querySelector("iframe.surface-frame");
		expect(frame).not.toBeNull();
		vi.mocked(client.setPreviewSelection).mockClear();
		vi.mocked(client.mintPreviewPass)?.mockClear();
		vi.mocked(client.getSurfaceWorkspace).mockClear();
		for (const id of [HERO, SUMMIT]) {
			await press(`open:${id}`);
			expect(panel().hidden).toBe(false);
			expect(view.el.classList.contains("has-drawer")).toBe(false);
			expect(panel().querySelector(".surface-site-conversation .surface-drawer.is-open")).not.toBeNull();
			expect(panel().querySelector(`[data-key="open:${id}"]`)?.getAttribute("aria-expanded")).toBe("true");
			expect(store.previewSelection(SURFACE).toggledChangeIds).toEqual([HERO_CHANGE]);
			expect(store.isPreviewSyncing(SURFACE)).toBe(false);
			expect(view.el.querySelector("iframe.surface-frame")).toBe(frame);
		}
		await press(`open:${SUMMIT}`);
		expect(store.state.drawer).toBeUndefined();
		expect(panel().querySelector(".surface-site-conversation:not([hidden])")).toBeNull();
		expect(view.el.querySelector("iframe.surface-frame")).toBe(frame);
		expect(client.setPreviewSelection).not.toHaveBeenCalled();
		expect(client.mintPreviewPass).not.toHaveBeenCalled();
		expect(client.getSurfaceWorkspace).not.toHaveBeenCalled();
		done();
	});

	it("waits for the website workspace before saving a selection", async () => {
		const client = fakeClient({
			getSurfaceWorkspace: vi.fn(async () => workspace([layer(HERO, "Homepage", HERO_CHANGE)])),
			setPreviewSelection: vi.fn(async () => readyPreview([HERO_CHANGE])),
		});
		const store = storeWith(client);
		await store.load();
		store.useLayers(SURFACE, true);
		store.showOnly(SURFACE, HERO);
		expect(client.setPreviewSelection).not.toHaveBeenCalled();
		await store.openSurface("website");
		expect(client.setPreviewSelection).toHaveBeenCalledExactlyOnceWith(SURFACE, {
			toggledChangeIds: [HERO_CHANGE],
			explorationSessionId: null,
		});
		store.dispose();
	});

	it("keeps a displayed document while a chat refresh rechecks this tab's selection", async () => {
		const hero = layer(HERO, "Homepage", HERO_CHANGE);
		const pricing = layer(SUMMIT, "Pricing", SUMMIT_CHANGE);
		const { store, client, panel, view, press, settle, done, current } = await sitePanel({
			shown: externalWebsite,
			website: websitePreview,
			sessions: [hero, pricing],
			realDoor: true,
		});
		await press(`layer:${SUMMIT}`);
		const frame = view.el.querySelector<HTMLIFrameElement>("iframe.surface-frame")!;
		const sent = vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(() => {});
		for (const type of [SITE_DOOR_READY, SITE_DOOR_SHOWN]) {
			const event = new MessageEvent("message", { data: { type }, origin: location.origin });
			Object.defineProperty(event, "source", { value: frame.contentWindow });
			window.dispatchEvent(event);
		}
		await settle();
		expect(frame.classList.contains("is-shown")).toBe(true);
		const page = frame.contentWindow;
		const titles = () => [...panel().querySelectorAll(".surface-site-layer-open")].map((row) => row.textContent);
		const original = titles();
		const confirmed = store.workspace(SURFACE)!.previewState;
		const sync = vi.mocked(client.setPreviewSelection).mockClear();
		vi.mocked(client.mintPreviewPass!).mockClear();
		sent.mockClear();
		for (const open of [true, false]) {
			await press(`open:${SUMMIT}`);
			expect(client.setSessionChatOpen).toHaveBeenLastCalledWith(SUMMIT, open);
			const updated = { ...pricing, hasActiveChat: open, updatedAt: "2026-12-13T04:30:00Z" };
			vi.mocked(client.getSurfaceWorkspace).mockResolvedValueOnce(
				workspace([updated, hero], {
					surface: current(),
					previewState: { ...readyPreview([]), website: websitePreview() },
				}),
			);
			const pending = deferred<SurfacePreviewCompositionState>();
			sync.mockReturnValueOnce(pending.promise);
			store.onRealtimeHint("surfaces");
			await vi.waitFor(() => expect(store.isPreviewSyncing(SURFACE)).toBe(true));
			await settle();
			expect(store.session(SUMMIT)?.hasActiveChat).toBe(open);
			expect(titles()).toEqual(original);
			expect(view.el.querySelector("iframe.surface-frame.is-shown")).toBe(frame);
			expect(store.layerPreviewReady(SURFACE)).toBe(false);
			expect(await store.publishLayers(SURFACE)).toBe(false);
			expect(sync).toHaveBeenLastCalledWith(SURFACE, {
				toggledChangeIds: [HERO_CHANGE],
				explorationSessionId: null,
			});
			const response = { ...confirmed, primary: { ...confirmed.primary, memberPass: "C".repeat(43) } };
			if (open) {
				pending.resolve(response);
			} else {
				vi.useFakeTimers();
				const retry = deferred<SurfacePreviewCompositionState>();
				sync.mockReturnValueOnce(retry.promise);
				pending.reject(new Error("offline"));
				await vi.advanceTimersByTimeAsync(500);
				view.update();
				expect(view.el.querySelector("iframe.surface-frame.is-shown")).toBe(frame);
				expect(store.layerPreviewReady(SURFACE)).toBe(false);
				await vi.advanceTimersByTimeAsync(1000);
				expect(sync).toHaveBeenCalledTimes(3);
				vi.useRealTimers();
				retry.resolve(response);
			}
			await settle();
			expect(store.layerPreviewReady(SURFACE)).toBe(true);
			expect(view.el.querySelector("iframe.surface-frame.is-shown")).toBe(frame);
			expect(frame.contentWindow).toBe(page);
			expect(client.mintPreviewPass).not.toHaveBeenCalled();
			expect(sent).not.toHaveBeenCalled();
		}
		const changed = { ...hero, changes: [{ ...hero.changes[0]!, headSha: "d".repeat(40) }] };
		vi.mocked(client.getSurfaceWorkspace).mockResolvedValueOnce(
			workspace([changed, pricing], { surface: current(), previewState: confirmed }),
		);
		const replacement = deferred<SurfacePreviewCompositionState>();
		sync.mockReturnValueOnce(replacement.promise);
		await store.refreshWorkspace(SURFACE);
		await settle();
		expect(store.isPreviewSyncing(SURFACE)).toBe(true);
		expect(frame.isConnected).toBe(false);
		expect(store.layerPreviewReady(SURFACE)).toBe(false);
		replacement.resolve({ ...readyPreview([HERO_CHANGE], "replacement"), website: websitePreview() });
		await settle();
		expect(view.el.querySelector("iframe.surface-frame")).not.toBe(frame);
		done();
	});

	it("keeps the clean Edge site when another tab saved a different selection", async () => {
		const hero = layer(HERO, "Homepage", HERO_CHANGE);
		const { client, press, done, current, store, settle, view } = await sitePanel({
			sessions: [hero],
			mount: () => ({ el: document.createElement("iframe"), update: vi.fn(), dispose: vi.fn() }),
		});
		await press(`layer:${HERO}`);
		const frame = view.el.querySelector(".surface-mount iframe");
		expect(frame).not.toBeNull();
		await press(`open:${HERO}`);
		vi.mocked(client.getSurfaceWorkspace).mockResolvedValueOnce(
			workspace([hero], { surface: current(), previewState: readyPreview([HERO_CHANGE]) }),
		);
		const pending = deferred<SurfacePreviewCompositionState>();
		vi.mocked(client.setPreviewSelection).mockReturnValueOnce(pending.promise);
		await store.refreshWorkspace(SURFACE);
		await settle();
		expect(store.isPreviewSyncing(SURFACE)).toBe(true);
		expect(view.el.querySelector(".surface-mount iframe")).toBe(frame);
		expect(view.el.querySelector("iframe.surface-frame")).toBeNull();
		pending.resolve(readyPreview([]));
		await settle();
		expect(view.el.querySelector(".surface-mount iframe")).toBe(frame);
		done();
	});

	it.each(["idle hidden", "running hidden", "visible"])(
		"waits for a fresh conversation before acknowledging a mention on a %s website",
		async (mode) => {
			const hero = layer(HERO, "Homepage", HERO_CHANGE);
			const running = session([], { id: BADGES, state: "running" });
			const { client, press, done, current, store, settle, panel } = await sitePanel({
				shown: externalWebsite,
				website: websitePreview,
				sessions: mode === "running hidden" ? [hero, running] : [hero],
				teammates: true,
				realtimeLive: () => true,
			});
			await press(`layer:${HERO}`);
			await press(`open:${HERO}`);
			const read = vi.mocked(client.getSurfaceWorkspace).mockClear();
			const save = vi.mocked(client.setPreviewSelection).mockClear();
			const pending = deferred<SurfaceWorkspace>();
			read.mockReturnValueOnce(pending.promise);
			Object.assign(client, {
				unseenSurfaceNotes: vi.fn(async () => [{ sessionId: HERO, surfaceId: SURFACE, count: 1 }]),
			});
			const visibility = vi
				.spyOn(document, "visibilityState", "get")
				.mockReturnValue(mode === "visible" ? "visible" : "hidden");
			const show = () => {
				visibility.mockReturnValue("visible");
				document.dispatchEvent(new Event("visibilitychange"));
			};
			vi.useFakeTimers();
			store.onRealtimeHint("surfaces");
			await vi.advanceTimersByTimeAsync(200);
			vi.useRealTimers();
			await settle();
			expect(store.unseenNotesOn(SURFACE)).toBe(1);
			expect(client.markSurfaceNotesSeen).not.toHaveBeenCalled();
			expect(save).not.toHaveBeenCalled();
			if (mode === "idle hidden") {
				expect(read).not.toHaveBeenCalled();
				show();
				await settle();
			}
			expect(read).toHaveBeenCalledOnce();
			expect(client.markSurfaceNotesSeen).not.toHaveBeenCalled();
			pending.reject(new Error("offline"));
			await settle();
			expect(client.markSurfaceNotesSeen).not.toHaveBeenCalled();
			const note = sessionMessage("mention", "note", "Check the headline", {
				sessionId: HERO,
				authorUserId: "alex",
			});
			read.mockResolvedValueOnce(
				workspace([{ ...hero, messages: [note] }], {
					surface: current(),
					previewState: { ...readyPreview([HERO_CHANGE]), website: websitePreview() },
				}),
			);
			if (mode === "running hidden") show();
			else await store.refreshWorkspace(SURFACE);
			await settle();
			expect(read).toHaveBeenCalledTimes(2);
			expect(panel().textContent).toContain(note.text);
			expect(client.markSurfaceNotesSeen).toHaveBeenCalledExactlyOnceWith(HERO);
			expect(store.unseenNotesOn(SURFACE)).toBe(0);
			expect(save).toHaveBeenCalledExactlyOnceWith(SURFACE, { toggledChangeIds: [], explorationSessionId: null });
			done();
		},
	);

	describe("from a line of what needs the member", () => {
		const need = (sessionId: string, kind: CompanyNeed["kind"] = "changes"): CompanyNeed => ({
			kind,
			title: null,
			what: null,
			count: 1,
			surfaceSlug: "website",
			surfaceTitle: null,
			sessionId,
			conversationId: null,
			staffAgentId: null,
			since: "2026-12-01T00:00:00Z",
		});
		const three = () => [
			layer(HERO, "New hero", HERO_CHANGE),
			layer(SUMMIT, "Summit plan", SUMMIT_CHANGE),
			layer(BADGES, "Badges", "badge-change"),
		];
		const follow = (store: SurfacesStore, of: CompanyNeed) => {
			const company = { profile: { profileId: "company" } } as unknown as CompanyController;
			attachSurfaces(company, store);
			openTarget(company, of);
		};
		const asked = (client: Awaited<ReturnType<typeof sitePanel>>["client"]) =>
			vi.mocked(client.setPreviewSelection).mock.calls.at(-1)?.[1].toggledChangeIds;

		it("shows only the one it is about, and publishes exactly that one", async () => {
			const { store, client, press, settle, text, panel, done } = await sitePanel({ sessions: three() });
			expect(asked(client)).toEqual([HERO_CHANGE, SUMMIT_CHANGE, "badge-change"]);
			expect(text('[data-key="publish"]')).toBe("Publish 3 changes");
			expect(text(".surface-site-together")).toBe("Shows 3 changes together: New hero, Summit plan, and Badges");
			follow(store, need(SUMMIT));
			await settle();
			expect(store.state.drawer?.sessionId).toBe(SUMMIT);
			expect(asked(client)).toEqual([SUMMIT_CHANGE]);
			store.closeDrawer();
			await settle();
			const on = [...panel().querySelectorAll<HTMLElement>('[role="switch"][aria-checked="true"]')];
			expect(on.map((item) => item.dataset.key)).toEqual([`layer:${SUMMIT}`]);
			expect(panel().querySelector(".surface-site-together")).toBeNull();
			expect(text('[data-key="publish"]')).toBe("Publish");
			await press("publish");
			await press("publish");
			await settle();
			expect(vi.mocked(client.approveSessionAll).mock.calls.map(([id]) => id)).toEqual([SUMMIT]);
			done();
		});

		it("counts the changes that go and not the pieces of work, so that the number and the calls are one", async () => {
			const many = session([], {
				id: HERO,
				title: "New hero",
				changes: ["one", "two", "three"].map((id, index) => change(id, index + 1, "staged", { sessionId: HERO })),
				openChangeCount: 3,
			});
			const landed = layer("landed", "New footer", "footer-change", "merged");
			const { store, settle, text, done } = await sitePanel({
				sessions: [many, layer(SUMMIT, "Summit plan", SUMMIT_CHANGE)],
				recentHistory: [landed],
				shown: { unpublishedChangeCount: 1, hasUnpublishedChanges: true },
			});
			const going = () => store.layerSelection(SURFACE).flatMap(({ changes }) => changes).length + 1;
			expect([text('[data-key="publish"]'), going()]).toEqual(["Publish 5 changes", 5]);
			follow(store, need(HERO));
			await settle();
			store.closeDrawer();
			await settle();
			expect([text('[data-key="publish"]'), going()]).toEqual(["Publish 4 changes", 4]);
			expect(text(".surface-site-together")).toBe("Shows 4 changes together: New hero (3) and Change 1");
			done();
		});

		describe("a change that builds on another one that is switched off", () => {
			const stacked = async (
				paths: readonly string[],
				more: Partial<SurfaceChangeUnit> = {},
				base = HERO_CHANGE,
				below: Partial<SurfaceSession> = {},
			) => {
				const hero = session([], {
					id: HERO,
					title: "New hero",
					changes: [
						change(HERO_CHANGE, 1, "staged", { sessionId: HERO, affectedPaths: ["src/a.ts", "src/b.ts"] }),
					],
					openChangeCount: 1,
					...below,
				});
				const based = session([], {
					id: SUMMIT,
					title: "Summit plan",
					changes: [
						change(SUMMIT_CHANGE, 1, "staged", {
							sessionId: SUMMIT,
							affectedPaths: [...paths],
							previewBaseChangeIds: [base],
							...more,
						}),
					],
					openChangeCount: 1,
				});
				const page = await sitePanel({
					sessions: [hero, based],
					shown: externalWebsite,
					website: websitePreview,
					off: true,
				});
				page.client.ensureSurfaceReconciliation = vi.fn();
				vi.mocked(page.client.setPreviewSelection).mockClear();
				follow(page.store, need(SUMMIT));
				await page.settle();
				page.store.closeDrawer();
				await page.settle();
				return {
					...page,
					asked: () =>
						vi
							.mocked(page.client.setPreviewSelection)
							.mock.calls.map(([, selection]) => selection.toggledChangeIds),
				};
			};

			it("is not asked for where it touches the same file, starts nothing, and says what to switch on", async () => {
				const { client, store, panel, press, text, asked, done } = await stacked(["src/b.ts"]);
				const idle = ".surface-site-publish-idle";
				expect(text(idle)).toBe("It builds on another change. Switch on “New hero” too.");
				expect(text(".surface-site-waits")).toBe("2 wait");
				expect(store.layerPreviewReady(SURFACE)).toBe(false);
				expect(asked().flat()).toEqual([]);
				await store.retryPreview(SURFACE);
				expect(asked().flat()).toEqual([]);
				expect(client.ensureSurfaceReconciliation).not.toHaveBeenCalled();
				expect(await store.publishLayers(SURFACE)).toBe(false);
				await press(`layer:${HERO}`);
				expect(asked().at(-1)).toEqual([HERO_CHANGE, SUMMIT_CHANGE]);
				expect(client.ensureSurfaceReconciliation).not.toHaveBeenCalled();
				expect(panel().querySelector<HTMLButtonElement>('[data-key="publish"]')!.disabled).toBe(false);
				done();
			});

			it("does not say that it is being built while the page as it is now is on its way", async () => {
				const { store, client, press, text, settle, done } = await stacked(["src/b.ts"]);
				await press(`layer:${SUMMIT}`);
				const answer = deferred<SurfacePreviewCompositionState>();
				vi.mocked(client.setPreviewSelection).mockReturnValueOnce(answer.promise);
				await press(`layer:${SUMMIT}`);
				expect([store.isPreviewSyncing(SURFACE), text(".surface-site-waits")]).toEqual([true, "2 wait"]);
				expect(text(".surface-site-publish-idle")).toBe("It builds on another change. Switch on “New hero” too.");
				answer.resolve(readyPreview([]));
				await settle();
				done();
			});

			describe("says what the other one still needs, whatever state it is in", () => {
				const builds = "It builds on another change. ";
				const unit = (more: Partial<SurfaceChangeUnit> = {}, id = HERO_CHANGE, seq = 1) =>
					change(id, seq, "staged", { sessionId: HERO, affectedPaths: ["src/b.ts"], ...more });
				const versions = [unit({ optionGroupKey: "tone" }), unit({ optionGroupKey: "tone" }, "other", 2)];
				const question = { text: "Blue?", options: [] };
				const on = `${builds}Switch on “New hero” too.`;
				const wait = `${builds}It can be seen once “New hero” is finished.`;
				const answer = `${builds}Answer what “New hero” asks first.`;
				const fix = `${builds}“New hero” has to be fixed first.`;
				const pick = `${builds}Pick a version of “New hero” first.`;
				const notYet = `${builds}It cannot be seen yet, because of “New hero”.`;
				const table: readonly (readonly [string, Partial<SurfaceSession>, string | null])[] = [
					["ready and switched off", { state: "ready" }, on],
					["completed and switched off", { state: "completed" }, on],
					["waiting in line", { state: "queued" }, wait],
					["being worked on", { state: "running" }, wait],
					[
						"waiting for a plan",
						{ state: "queued", waitingOnUsage: { userId: "me", until: null, continueWith: null } },
						wait,
					],
					["being fitted to the app", { state: "reconciling" }, wait],
					["being checked by another agent", { state: "needs_input", approvalBlock: "verification" }, wait],
					["asking something", { state: "needs_input", question }, answer],
					["finished, with a question", { state: "ready", question }, answer],
					["waiting for somebody without a question", { state: "needs_input" }, notYet],
					["failed", { state: "failed" }, fix],
					["clashing with the app", { state: "ready", changes: [unit({ status: "conflicted" })] }, fix],
					["no longer fitting the app", { state: "ready", clashes: [{ sessionId: null, title: null }] }, fix],
					["offering versions", { state: "ready", changes: versions }, pick],
					["offering versions, waiting for the pick", { state: "needs_input", changes: versions }, pick],
					["offering versions and failed", { state: "failed", changes: versions }, fix],
					["offering versions, at work", { state: "running", changes: versions }, notYet],
					["landed but not published", { state: "completed", changes: [unit({ status: "merged" })] }, null],
					["discarded", { state: "discarded", changes: [unit({ status: "discarded" })] }, null],
				];
				it.each(table)("%s", async (_state, below, line) => {
					const { text, asked, done } = await stacked(["src/b.ts"], {}, HERO_CHANGE, below);
					if (line) expect(text(".surface-site-publish-idle")).toBe(line);
					else expect(text(".surface-site-publish-idle")).not.toContain("It builds on");
					expect(asked().flat()).toEqual(line ? [] : [SUMMIT_CHANGE]);
					done();
				});

				it("being put in after a yes: it is part of the picture already, so nothing is missing", async () => {
					const { text, asked, done } = await stacked(["src/b.ts"], {}, HERO_CHANGE, {
						changes: [unit({ status: "merging" })],
					});
					expect(text(".surface-site-publish-idle")).not.toContain("It builds on");
					expect(asked().at(-1)).toEqual([HERO_CHANGE, SUMMIT_CHANGE]);
					done();
				});

				it("names what there is to pick by its own title", async () => {
					const titled = versions.map((item) => ({ ...item, optionGroupTitle: "Color scheme" }));
					const { text, done } = await stacked(["src/b.ts"], {}, HERO_CHANGE, { changes: titled });
					expect(text(".surface-site-publish-idle")).toBe(`${builds}Pick a version of “Color scheme” first.`);
					done();
				});

				const set: readonly (readonly [string, readonly SurfaceSession["state"][], string])[] = [
					["finished", ["ready", "ready", "ready"], "Pick a version of “Homepage” first."],
					["failed beside finished ones", ["ready", "failed", "ready"], "Pick a version of “Homepage” first."],
					["at work beside finished ones", ["ready", "running", "ready"], "Pick a version of “Homepage” first."],
					[
						"at work like the others",
						["running", "running", "running"],
						"It cannot be seen yet, because of “Homepage”.",
					],
					[
						"failed like the others",
						["failed", "failed", "failed"],
						"It cannot be seen yet, because of “Homepage”.",
					],
				];
				it.each(set)("one of several versions, %s", async (_state, states, line) => {
					const { sessions, exploration } = directions("home", "Homepage");
					const three = sessions.map((item, index) => ({
						...item,
						state: states[index]!,
						changes: item.changes.map((one) => ({ ...one, affectedPaths: ["src/b.ts"] })),
					}));
					const based = session([], {
						id: SUMMIT,
						title: "Summit plan",
						changes: [
							change(SUMMIT_CHANGE, 1, "staged", {
								sessionId: SUMMIT,
								affectedPaths: ["src/b.ts"],
								previewBaseChangeIds: [three[1]!.changes[0]!.id],
							}),
						],
						openChangeCount: 1,
					});
					const { press, text, done } = await sitePanel({
						sessions: [...three, based],
						explorations: [exploration],
						off: true,
					});
					await press(`layer:${SUMMIT}`);
					expect(text(".surface-site-publish-idle")).toBe(builds + line);
					done();
				});
			});

			it("says so where one tries a version too, and never that it failed", async () => {
				const option = (id: string, seq: number) =>
					change(id, seq, "staged", {
						sessionId: SUMMIT,
						title: id,
						affectedPaths: ["src/b.ts"],
						previewBaseChangeIds: [HERO_CHANGE],
						optionGroupKey: "tone",
						optionGroupTitle: "Tone",
					});
				const { store, client, view, press, text, settle, done } = await sitePanel({
					sessions: [
						session([], {
							id: HERO,
							title: "New hero",
							changes: [change(HERO_CHANGE, 1, "staged", { sessionId: HERO, affectedPaths: ["src/b.ts"] })],
							openChangeCount: 1,
						}),
						session([], {
							id: SUMMIT,
							title: "Tone",
							changes: [option("day", 1), option("night", 2)],
							openChangeCount: 2,
						}),
					],
					shown: externalWebsite,
					website: websitePreview,
					off: true,
				});
				await press(`options:${SUMMIT}:tone`);
				const answer = deferred<SurfacePreviewCompositionState>();
				vi.mocked(client.setPreviewSelection).mockReturnValueOnce(answer.promise);
				await press("try:night");
				expect(store.isPreviewSyncing(SURFACE)).toBe(true);
				answer.resolve(readyPreview([]));
				await settle();
				const line = "It builds on another change. Switch on “New hero” too.";
				expect(text(".surface-proposal")).toContain(line);
				expect(view.el.querySelector(".surface-trial-label")?.textContent).toBe(line);
				expect(view.el.querySelector('[data-key="retry-version"]')).toBeNull();
				done();
			});

			it("does not say that it is being built while the page's own copy is", async () => {
				const { store, client, press, text, done } = await stacked(["src/b.ts"]);
				await press(`layer:${SUMMIT}`);
				const site = websitePreview();
				vi.mocked(client.setPreviewSelection).mockResolvedValueOnce({
					...readyPreview([]),
					website: { ...site, frame: { ...site.frame!, status: "building", previewId: null } },
				});
				await press(`layer:${SUMMIT}`);
				expect([store.isShownBeingBuilt(SURFACE), text(".surface-site-waits")]).toEqual([false, "2 wait"]);
				done();
			});

			it("starts nothing where three that build on each other are switched on", async () => {
				const row = [HERO, SUMMIT, BADGES].map((id, index) =>
					session([], {
						id,
						title: `Number ${index + 1}`,
						changes: [
							change(`row-${index}`, 1, "staged", {
								sessionId: id,
								affectedPaths: ["src/a.ts"],
								...(index ? { previewBaseChangeIds: ["row-0"] } : {}),
							}),
						],
						openChangeCount: 1,
					}),
				);
				const { client, press, done } = await sitePanel({ sessions: row, off: true });
				client.ensureSurfaceReconciliation = vi.fn();
				for (const id of [HERO, SUMMIT, BADGES]) await press(`layer:${id}`);
				expect(vi.mocked(client.setPreviewSelection).mock.calls.at(-1)?.[1].toggledChangeIds).toHaveLength(3);
				expect(client.ensureSurfaceReconciliation).not.toHaveBeenCalled();
				done();
			});

			it("is shown by itself where the two share no file, and starts nothing either", async () => {
				const { client, text, asked, done } = await stacked(["src/c.ts"]);
				expect(asked().at(-1)).toEqual([SUMMIT_CHANGE]);
				expect(text(".surface-site-publish-idle")).not.toContain("It builds on another change");
				expect(client.ensureSurfaceReconciliation).not.toHaveBeenCalled();
				done();
			});

			it("says so as well where it names the other as needed, or nobody knows its files", async () => {
				for (const [paths, more] of [
					[["src/c.ts"], { dependsOnChangeIds: [HERO_CHANGE] }],
					[[], {}],
				] as const) {
					const { text, asked, done } = await stacked(paths, more);
					expect(text(".surface-site-publish-idle")).toBe(
						"It builds on another change. Switch on “New hero” too.",
					);
					expect(asked().flat()).toEqual([]);
					done();
				}
			});

			it("is asked for as before once the other one is gone", async () => {
				const { text, asked, done } = await stacked(["src/b.ts"], {}, "discarded-long-ago");
				expect(asked().at(-1)).toEqual([SUMMIT_CHANGE]);
				expect(text(".surface-site-publish-idle")).not.toContain("It builds on another change");
				done();
			});
		});

		it("lets the others be switched on, and then says how many go", async () => {
			const { store, client, press, settle, text, done } = await sitePanel({ sessions: three() });
			follow(store, need(SUMMIT));
			await settle();
			store.closeDrawer();
			await press(`layer:${HERO}`);
			expect(asked(client)).toEqual([HERO_CHANGE, SUMMIT_CHANGE]);
			expect(text('[data-key="publish"]')).toBe("Publish 2 changes");
			expect(text(".surface-site-together")).toBe("Shows 2 changes together: New hero and Summit plan");
			await press(`layer:${HERO}`);
			await press(`layer:${SUMMIT}`);
			expect(asked(client)).toEqual([]);
			done();
		});

		it("shows the page with nothing switched on once it is opened by itself", async () => {
			const { store, settle, done } = await sitePanel({ sessions: three(), off: true });
			const on = () => store.layers(SURFACE).flatMap((item) => (item.on ? [item.session.id] : []));
			follow(store, need(SUMMIT));
			await settle();
			expect(on()).toEqual([SUMMIT]);
			store.setActiveSurface(undefined);
			store.setActiveSurface(SURFACE);
			expect(on()).toEqual([]);
			done();
		});

		it("leaves the page as it is for a line that is no change to say yes to", async () => {
			const { store, settle, done } = await sitePanel({ sessions: three(), off: true });
			follow(store, need(SUMMIT, "question"));
			await settle();
			expect(store.layers(SURFACE).some((item) => item.on)).toBe(false);
			done();
		});

		it("names what has landed already and goes out with the press", async () => {
			const landed = layer("landed", "New footer", "footer-change", "merged");
			const { store, settle, text, done } = await sitePanel({
				sessions: three(),
				recentHistory: [landed],
				shown: { unpublishedChangeCount: 1, hasUnpublishedChanges: true },
			});
			follow(store, need(SUMMIT));
			await settle();
			store.closeDrawer();
			await settle();
			expect(text('[data-key="publish"]')).toBe("Publish 2 changes");
			expect(text(".surface-site-together")).toBe("Shows 2 changes together: Summit plan and Change 1");
			done();
		});
	});

	describe("with nothing switched on by itself", () => {
		const two = () => [layer(HERO, "New hero", HERO_CHANGE), layer(SUMMIT, "Summit plan", SUMMIT_CHANGE)];
		const ids = (client: Awaited<ReturnType<typeof sitePanel>>["client"]) =>
			vi.mocked(client.setPreviewSelection).mock.calls.map(([, selection]) => selection.toggledChangeIds);

		it("shows the page as it is, says how many wait and what to do, and publishes nothing", async () => {
			const { client, panel, text, press, done } = await sitePanel({ sessions: two(), off: true });
			expect(ids(client).flat()).toEqual([]);
			expect(text(".surface-site-waits")).toBe("2 wait Switch a change on to see it.");
			expect(panel().querySelectorAll('[role="switch"][aria-checked="true"]')).toHaveLength(0);
			expect(panel().querySelector<HTMLButtonElement>('[data-key="publish"]')!.disabled).toBe(true);
			await press(`layer:${SUMMIT}`);
			expect(ids(client).at(-1)).toEqual([SUMMIT_CHANGE]);
			expect(text(".surface-site-waits")).toBe("2 wait");
			expect(text('[data-key="publish"]')).toBe("Publish");
			done();
		});

		it("shows the page as it is now while the one is being built, and says so, never another mix", async () => {
			let built = true;
			const { store, client, view, press, text, settle, done } = await sitePanel({
				shown: externalWebsite,
				website: websitePreview,
				sessions: two(),
				off: true,
				realDoor: true,
			});
			const real = vi.mocked(client.setPreviewSelection).getMockImplementation()!;
			vi.mocked(client.setPreviewSelection).mockImplementation(async (id, selection) => {
				const state = await real(id, selection);
				return built ? state : { ...state, primary: { ...state.primary, status: "building", previewId: null } };
			});
			const shown = vi.spyOn(SurfaceDoorStage.prototype, "sync");
			const last = () => shown.mock.calls.at(-1)?.[0];
			await press(`layer:${HERO}`);
			expect(last()?.toggledChangeIds).toEqual([HERO_CHANGE]);
			built = false;
			await press(`layer:${SUMMIT}`);
			expect(store.isShownBeingBuilt(SURFACE)).toBe(true);
			expect(text(".surface-site-waits")).toBe(
				"2 wait Being built, it takes a few minutes. Until then you see the page as it is now.",
			);
			view.update();
			await settle();
			expect([last()?.toggledChangeIds, last()?.previewId]).toEqual([[], websitePreview().frame?.previewId]);
			expect(text(".surface-site-together")).toBeNull();
			done();
		});

		it("switches on what somebody asks for on the page itself, once it is done", async () => {
			const { store, client, view, type, settle, done } = await sitePanel({ sessions: two(), off: true });
			const field = view.el.querySelector<HTMLTextAreaElement>(".surface-composer textarea")!;
			await type(field, "Make the button green");
			field.form!.requestSubmit();
			await settle();
			const asked = vi.mocked(client.startSurfaceSession).mock.calls;
			expect(asked).toHaveLength(1);
			const id = "33333333-3333-4333-8333-3333333333b1";
			vi.mocked(client.getSurfaceWorkspace).mockResolvedValue(
				workspace([...two(), layer(id, "Green button", "green")]),
			);
			await store.refreshWorkspace(SURFACE);
			await settle();
			expect(store.layers(SURFACE).flatMap((item) => (item.on ? [item.session.id] : []))).toEqual([id]);
			done();
		});

		it("switches everything off again when somebody leaves the page for the front page and comes back", async () => {
			const { store, view, press, text, settle, done } = await sitePanel({ sessions: two(), off: true });
			await press(`layer:${HERO}`);
			expect(store.layers(SURFACE).filter((item) => item.on)).toHaveLength(1);
			view.park();
			expect(store.state.layersOn).toBeUndefined();
			view.activate();
			await settle();
			expect(store.layers(SURFACE).filter((item) => item.on)).toHaveLength(0);
			expect(text(".surface-site-waits")).toBe("2 wait Switch a change on to see it.");
			done();
		});

		it("leaves the view alone when somebody has gone to another page before what they asked for was sent", async () => {
			const { store, client, view, type, settle, done } = await sitePanel({ sessions: two(), off: true });
			const sent = deferred<SurfaceSession>();
			vi.mocked(client.startSurfaceSession).mockReturnValueOnce(sent.promise);
			const field = view.el.querySelector<HTMLTextAreaElement>(".surface-composer textarea")!;
			await type(field, "Make the button green");
			field.form!.requestSubmit();
			await settle();
			view.park();
			store.setActiveSurface("another");
			store.setMode("live");
			sent.resolve(layer("green", "Green button", "green-change"));
			await flush();
			await flush();
			expect([store.state.mode, store.state.layersOn]).toEqual(["live", undefined]);
			done();
		});

		it("switches on what somebody asks for in the box of the versions, too", async () => {
			const { sessions, exploration } = directions("home", "Homepage");
			const { store, press, view, type, settle, done } = await sitePanel({
				sessions,
				explorations: [exploration],
				off: true,
			});
			await press("exploration:home");
			await press("modify");
			const box = view.el.querySelector<HTMLTextAreaElement>('[data-key="brief"]')!;
			await type(box, "None of them, something calmer");
			await press("send-brief");
			await settle();
			expect(store.state.layersOn?.sessionIds).toEqual(["33333333-3333-4333-8333-3333333333b1"]);
			done();
		});

		it("keeps the page as it is up while the choice is on its way, on an app Qorpera hosts", async () => {
			const el = document.createElement("div");
			const { store, view, press, text, settle, done } = await sitePanel({
				sessions: two(),
				off: true,
				mount: () => ({ el, update: () => undefined, dispose: () => undefined }) as never,
			});
			expect(el.isConnected).toBe(true);
			vi.spyOn(store, "isPreviewSyncing").mockReturnValue(true);
			vi.spyOn(store, "shownPreviewChangeCount").mockReturnValue(1);
			await press(`layer:${HERO}`);
			view.update();
			await settle();
			expect(text(".surface-site-waits")).toContain("Until then you see the page as it is now.");
			expect(el.isConnected).toBe(true);
			expect(el.closest("[hidden]")).toBeNull();
			done();
		});

		it("still says what is shown together when the repository has moved, because that picture stands", async () => {
			const { store, press, text, done } = await sitePanel({
				shown: {
					...externalWebsite,
					liveHeadSha: "a".repeat(40),
					hasUnpublishedChanges: true,
					unpublishedChangeCount: 1,
				},
				recentHistory: [layer("landed", "New footer", "footer-change", "merged")],
				website: websitePreview,
				sessions: two(),
				off: true,
			});
			await press(`layer:${HERO}`);
			expect(store.layerPreviewIssue(SURFACE)).toBe("changed");
			expect(text(".surface-site-together")).toMatch(/^Shows 2 changes together: New hero and /);
			done();
		});

		it("does not say that two are shown together while they clash", async () => {
			const { store, client, press, text, settle, done } = await sitePanel({ sessions: two(), off: true });
			await press(`layer:${HERO}`);
			const real = vi.mocked(client.setPreviewSelection).getMockImplementation()!;
			vi.mocked(client.setPreviewSelection).mockImplementation(async (id, selection) => {
				const state = await real(id, selection);
				return { ...state, primary: { ...state.primary, status: "conflicted" } };
			});
			await press(`layer:${SUMMIT}`);
			expect(store.layerPreviewIssue(SURFACE)).toBe("conflicted");
			expect(text(".surface-site-publish-idle")).toContain("These changes clash.");
			expect(text(".surface-site-together")).toBeNull();
			vi.mocked(client.setPreviewSelection).mockImplementation(real);
			await store.retryPreview(SURFACE);
			await settle();
			expect(text(".surface-site-together")).toBe("Shows 2 changes together: New hero and Summit plan");
			done();
		});

		it("says which one holds the press back for the others", async () => {
			const unchecked = { ...layer(SUMMIT, "Summit plan", SUMMIT_CHANGE), approvalBlock: "verification" as const };
			const { text, press, done } = await sitePanel({
				sessions: [layer(HERO, "New hero", HERO_CHANGE), unchecked],
				off: true,
			});
			await press(`layer:${HERO}`);
			expect(text('[data-key="publish"]')).toBe("Publish");
			await press(`layer:${SUMMIT}`);
			expect(text(".surface-site-publish-idle")).toBe(
				"“Summit plan” must pass checks first, and holds back what is switched on beside it.",
			);
			await press(`layer:${HERO}`);
			expect(text(".surface-site-publish-idle")).toBe("These changes must pass checks before approval.");
			done();
		});

		it("warns before the press of work its own agent does not stand by, in words that say what is known", async () => {
			const gaveUp = {
				at: "2027-01-01T10:00:00.000Z",
				says: "People know their wheel size.",
				part: "They know it.",
				saw: "Two of 41 wrote it.",
				same: null,
				strangerSaw: null,
			};
			const doubted = (more: Partial<typeof gaveUp> | { same: boolean; strangerSaw: string } = {}) => ({
				...layer(SUMMIT, "Summit plan", SUMMIT_CHANGE),
				gaveUp: { ...gaveUp, ...more },
			});
			const rows = (panel: () => HTMLElement) => panel().querySelector(`[data-key="open:${SUMMIT}"]`)!.textContent;
			const first = await sitePanel({ sessions: [layer(HERO, "New hero", HERO_CHANGE), doubted()], off: true });
			expect(rows(first.panel)).toContain("Its agent writes that it does not hold");
			expect(first.panel().querySelector(".surface-site-doubt")).toBeNull();
			await first.press(`layer:${SUMMIT}`);
			expect(first.text(".surface-site-doubt")).toBe("“Summit plan”: Its agent writes that it does not hold");
			await first.press(`open:${SUMMIT}`);
			expect(first.text(".surface-site-gave-up")).toBe(
				"It set out to show: “People know their wheel size.”What does not hold: They know it.What its agent saw: Two of 41 wrote it.",
			);
			first.done();
			const sure = await sitePanel({ sessions: [doubted({ same: true, strangerSaw: "One of 30." })], off: true });
			expect(rows(sure.panel)).toContain("It does not hold: another agent saw the same");
			sure.done();
			const other = await sitePanel({
				sessions: [doubted({ same: false, strangerSaw: "All knew it." })],
				off: true,
			});
			expect(rows(other.panel)).toContain("Its agent writes that it does not hold");
			await other.press(`open:${SUMMIT}`);
			expect(other.text(".surface-site-gave-up")).toContain(
				"Another agent looked and did not see the same: All knew it.",
			);
			other.done();
		});

		it("warns where one picks between versions too, by name or once for the whole set", async () => {
			const gaveUp = {
				at: "2027-01-01T10:00:00.000Z",
				says: "People choose by price.",
				part: "They choose by price.",
				saw: "Nobody did.",
				same: true,
				strangerSaw: "Nor did mine.",
			};
			const doubts = (view: HTMLElement) =>
				[...view.querySelectorAll(".surface-proposal .surface-site-doubt")].map((item) => item.textContent);
			const { sessions, exploration } = directions("home", "Homepage");
			const ways = await sitePanel({
				sessions: sessions.map((item, index) => (index === 1 ? { ...item, gaveUp } : item)),
				explorations: [exploration],
				off: true,
			});
			await ways.press("exploration:home");
			expect(doubts(ways.view.el)).toEqual(["“Shop by price”: It does not hold: another agent saw the same"]);
			ways.done();
			const options = await sitePanel({ sessions: [{ ...optionsSession(), gaveUp }], off: true });
			await options.press("options:cards:tone");
			expect(doubts(options.view.el)).toEqual(["It does not hold: another agent saw the same"]);
			options.done();
		});

		it("never cuts a sentence at the press, however long the titles are", () => {
			const styles = readFileSync(resolve(import.meta.dirname, "../src/styles/surfaces.css"), "utf8");
			const notes = styles.match(/[^\n]*\.surface-site-publish-idle > \.surface-site-note [^\n]*/g) ?? [];
			expect(notes.length).toBeGreaterThan(0);
			expect(notes.filter((rule) => /(?<!-)\bheight:|overflow: hidden|line-clamp/.test(rule))).toEqual([]);
		});

		it("switches on the version somebody chooses", async () => {
			const { sessions, exploration } = directions("home", "Homepage");
			const { store, client, press, done } = await sitePanel({ sessions, explorations: [exploration], off: true });
			const chosen = layer("home-1", "Homepage B", "home-change-1");
			vi.mocked(client.chooseExploration).mockResolvedValue({
				...exploration,
				status: "chosen",
				chosenSessionId: "home-1",
			} as never);
			await press("exploration:home");
			await press("try:home-1");
			vi.mocked(client.getSurfaceWorkspace).mockResolvedValueOnce(
				workspace(sessions, { explorations: [exploration] }),
			);
			vi.mocked(client.getSurfaceWorkspace).mockResolvedValue(workspace([chosen]));
			await press("use-version");
			expect(store.state.layersOn?.sessionIds).toContain("home-1");
			done();
		});
	});

	it("keeps Publish armed when chat activity only reorders the same changes", async () => {
		const sessions = [layer(HERO, "Homepage", HERO_CHANGE), layer(SUMMIT, "Pricing", SUMMIT_CHANGE)];
		const { store, press, settle, text, done } = await sitePanel({ sessions });
		await press(`open:${SUMMIT}`);
		await press(`open:${SUMMIT}`);
		await press("publish");
		expect(text('[data-key="publish"]')).toBe("Confirm: publish 2 changes");
		sessions.reverse();
		await store.refreshWorkspace(SURFACE);
		await settle();
		expect(text('[data-key="publish"]')).toBe("Confirm: publish 2 changes");
		await press(`layer:${HERO}`);
		expect(text('[data-key="publish"]')).toBe("Publish");
		done();
	});

	it("uses Preview again to hide and restore a conversation without losing the page, trial or draft", async () => {
		const { sessions, exploration } = directions("home", "Homepage");
		const { store, client, panel, view, press, type, settle, done } = await sitePanel({
			shown: externalWebsite,
			website: websitePreview,
			sessions: [layer(HERO, "Reminder", HERO_CHANGE), ...sessions],
			explorations: [exploration],
		});
		await press("exploration:home");
		await press("try:home-1");
		const selection = store.previewSelection(SURFACE);
		const frame = view.el.querySelector("iframe.surface-frame");
		expect(frame).not.toBeNull();
		await press(`open:${HERO}`);
		const input = panel().querySelector<HTMLInputElement>(".surface-drawer-input")!;
		await type(input, "Keep the heading");
		const preview = () => panel().querySelector<HTMLButtonElement>('[data-key="show-preview"]')!;
		const content = panel().querySelector<HTMLElement>(".surface-site-content")!;
		vi.mocked(client.setPreviewSelection).mockClear();
		vi.mocked(client.getSurfaceWorkspace).mockClear();
		await press("show-preview");
		expect(store.state.mode).toBe("preview");
		expect(preview().getAttribute("aria-pressed")).toBe("true");
		expect(preview().getAttribute("aria-expanded")).toBe("false");
		expect(content.inert).toBe(true);
		expect(view.el.classList.contains("is-site-tall")).toBe(false);
		await press("show-preview");
		expect(preview().getAttribute("aria-expanded")).toBe("true");
		expect(content.inert).toBe(false);
		await press("show-preview");
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		await settle();
		expect(view.el.classList.contains("is-site-tall")).toBe(true);
		expect(store.state.drawer?.sessionId).toBe(HERO);
		expect(panel().querySelector(".surface-drawer-input")).toBe(input);
		expect(input.value).toBe("Keep the heading");
		expect(store.state.layerTrial?.sessionId).toBe("home-1");
		expect(store.previewSelection(SURFACE)).toEqual(selection);
		expect(view.el.querySelector("iframe.surface-frame")).toBe(frame);
		expect(client.setPreviewSelection).not.toHaveBeenCalled();
		expect(client.getSurfaceWorkspace).not.toHaveBeenCalled();
		done();
	});

	it("resumes a proposal from a conversation and chooses the same version without changing the trial", async () => {
		const { sessions: versions, exploration } = directions("home", "Homepage");
		const winner = versions[1]!;
		const sessions = [layer(HERO, "Reminder", HERO_CHANGE), ...versions];
		const explorations = [exploration];
		const { store, client, panel, press, done } = await sitePanel({ sessions, explorations });
		vi.mocked(client.chooseExploration).mockImplementation(async () => {
			sessions.splice(1, versions.length, winner);
			explorations[0] = { ...exploration, status: "chosen", chosenSessionId: winner.id };
			return winner;
		});
		await press(`open:${HERO}`);
		await press("exploration:home");
		expect(store.state.drawer).toBeUndefined();
		await press("try:home-1");
		const selected = store.previewSelection(SURFACE);
		vi.mocked(client.setPreviewSelection).mockClear();
		await press(`open:${HERO}`);
		expect(panel().querySelector('[data-key="use-version"], [data-key="modify"]')).toBeNull();
		await press("exploration:home");
		expect(store.state.drawer).toBeUndefined();
		expect(store.previewSelection(SURFACE)).toEqual(selected);
		expect(client.setPreviewSelection).not.toHaveBeenCalled();
		expect(panel().querySelector('[data-key="try:home-1"]')?.getAttribute("aria-pressed")).toBe("true");
		await press("use-version");
		expect(client.chooseExploration).toHaveBeenCalledWith("home", "home-1", undefined, winner);
		expect(store.state.layerTrial).toBeUndefined();
		done();
	});

	it("only acknowledges new teammate notes once a folded conversation is visible again", async () => {
		const { store, client, press, settle, done } = await sitePanel({ teammates: true });
		const unseenNotes = { [HERO]: { sessionId: HERO, surfaceId: SURFACE, count: 1 } };
		await press(`open:${HERO}`);
		await press("show-preview");
		store.store.set({ unseenNotes });
		await settle();
		expect(store.unseenNotesOn(SURFACE)).toBe(1);
		expect(client.markSurfaceNotesSeen).not.toHaveBeenCalled();
		await press("show-preview");
		expect(store.unseenNotesOn(SURFACE)).toBe(0);
		expect(client.markSurfaceNotesSeen).toHaveBeenCalledWith(HERO);
		await press("address");
		store.store.set({ unseenNotes });
		await settle();
		expect(client.markSurfaceNotesSeen).toHaveBeenCalledTimes(1);
		expect(store.unseenNotesOn(SURFACE)).toBe(1);
		done();
	});

	it("lists changed Git files without offering to switch to a missing report", async () => {
		const files = ["index.html", "pages/help.html", "styles.css"];
		const homepage = layer(HERO, "Homepage", HERO_CHANGE);
		const { store, panel, press, done } = await sitePanel({
			sessions: [{ ...homepage, changes: [{ ...homepage.changes[0]!, affectedPaths: files }] }],
		});
		await press(`open:${HERO}`);
		panel().querySelector<HTMLElement>(".surface-site-details summary")!.click();
		expect([...panel().querySelectorAll(".surface-site-files li")].map((item) => item.textContent)).toEqual(files);
		expect(panel().querySelector('[data-act="open-deliverable"]')).toBeNull();
		expect(store.state.mode).toBe("preview");
		done();
	});

	it("disarms publishing when the preview fills the canvas", async () => {
		const { client, press, text, done } = await sitePanel();
		await press("publish");
		expect(text('[data-key="publish"]')).toBe("Confirm: publish 2 changes");
		await press("show-preview");
		await press("show-preview");
		await press("publish");
		expect(text('[data-key="publish"]')).toBe("Confirm: publish 2 changes");
		expect(client.approveSessionAll).not.toHaveBeenCalled();
		expect(client.publishSurface).not.toHaveBeenCalled();
		done();
	});

	it("keeps revisions in the layer conversation without offering a second approval or changing its switch", async () => {
		const { store, client, view, press, type, settle, done } = await sitePanel();
		const drawer = view.el.querySelector<HTMLElement>(".surface-drawer")!;
		const input = () => drawer.querySelector<HTMLInputElement>(".surface-drawer-input")!;
		const click = async (act: string) => {
			drawer.querySelector<HTMLButtonElement>(`[data-act="${act}"]`)!.click();
			await settle();
		};
		await press(`layer:${HERO}`);
		await press(`open:${HERO}`);
		expect(
			drawer.querySelector('[data-act="approve-all"], [data-act="approve"], [data-act="open-publish"]'),
		).toBeNull();
		const details = drawer.querySelector<HTMLDetailsElement>(".surface-site-details")!;
		expect(details.open).toBe(false);
		expect(details.querySelector('[data-act="quote-change"]')).not.toBeNull();
		details.querySelector("summary")!.click();
		await click("quote-change");
		await type(input(), "Shorten the headline");
		await press(`open:${HERO}`);
		await press(`open:${SUMMIT}`);
		expect(details.open).toBe(false);
		expect(input().value).toBe("");
		await type(input(), "Draft on another layer");
		await press(`open:${SUMMIT}`);
		await press(`open:${HERO}`);
		expect(input().value).toBe("Shorten the headline");
		const reply = vi.mocked(client.replySurfaceSession);
		reply.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(store.session(HERO)!);
		drawer.querySelector<HTMLFormElement>("form")!.requestSubmit();
		await settle();
		expect(input().value).toBe("Shorten the headline");
		drawer.querySelector<HTMLFormElement>("form")!.requestSubmit();
		await settle();
		expect(reply).toHaveBeenLastCalledWith(
			HERO,
			"Re: [Change 1]\nShorten the headline",
			true,
			undefined,
			HERO_CHANGE,
		);
		expect(input().value).toBe("");
		await press(`open:${HERO}`);
		expect(store.layers(SURFACE).find((item) => item.session.id === HERO)?.on).toBe(false);
		expect(store.previewSelection(SURFACE).toggledChangeIds).toEqual([SUMMIT_CHANGE]);
		await press(`open:${SUMMIT}`);
		expect(input().value).toBe("Draft on another layer");
		details.querySelector("summary")!.click();
		await click("discard-session-armed");
		expect(client.discardSurfaceSession).not.toHaveBeenCalled();
		await click("discard-session-armed");
		expect(client.discardSurfaceSession).toHaveBeenCalledWith(SUMMIT);
		expect(client.approveSessionAll).not.toHaveBeenCalled();
		expect(client.publishSurface).not.toHaveBeenCalled();
		done();
	});

	it("keeps background checks out of the website's requests for input", async () => {
		const verifying = { state: "needs_input", approvalBlock: "verification", question: null } as const;
		const { sessions, exploration } = directions("home", "Homepage");
		const { store, panel, press, settle, done } = await sitePanel({
			sessions: [
				{ ...layer(HERO, "Hero", HERO_CHANGE), ...verifying },
				sessions[0]!,
				{ ...sessions[1]!, ...verifying },
				sessions[2]!,
			],
			explorations: [exploration],
		});
		expect(panel().querySelector(`[data-key="open:${HERO}"]`)?.textContent).toContain("Verifying");
		store.openExplorationDrawer(SURFACE, exploration.id);
		await settle();
		await press("try:home-1");
		expect(panel().querySelector('[data-key="try:home-1"] .surface-proposal-status')?.textContent).toBe("Verifying");
		expect(panel().textContent).not.toMatch(/Needs you|Needs your input/);
		expect(panel().querySelector('[data-key="review-version"]')).toBeNull();
		expect(panel().querySelector<HTMLButtonElement>('[data-key="use-version"]')?.disabled).toBe(true);
		done();
	});

	it("keeps a trial visible while answering a question and returns to the same decision", async () => {
		const { sessions, exploration } = directions("home", "Homepage");
		const asking = {
			...sessions[1]!,
			state: "needs_input" as const,
			question: { text: "Which price?", options: ["295 kr.", "350 kr."] },
		};
		const { store, client, view, press, panel, settle, done } = await sitePanel({
			sessions: [sessions[0]!, asking, sessions[2]!],
			explorations: [exploration],
		});
		store.openExplorationDrawer(SURFACE, exploration.id);
		await settle();
		expect(store.state.drawer).toBeUndefined();
		expect(store.state.layerTrial?.versionId).toBeUndefined();
		await press("try:home-1");
		await press("review-version");
		expect(store.state.drawer?.changeId).toBe("home-change-1");
		expect(store.previewSelection(SURFACE).toggledChangeIds).toEqual(["home-change-1"]);
		const drawer = view.el.querySelector<HTMLElement>(".surface-drawer")!;
		expect(drawer.querySelector('[data-act="discard-session-armed"], [data-act="choose"]')).toBeNull();
		vi.mocked(client.replySurfaceSession).mockResolvedValueOnce(asking);
		drawer.querySelector<HTMLButtonElement>('[data-act="answer"]')!.click();
		await settle();
		expect(client.replySurfaceSession).toHaveBeenCalledWith("home-1", "295 kr.", true, undefined, "home-change-1");
		drawer.querySelector<HTMLButtonElement>('[data-act="review-versions"]')!.click();
		await settle();
		expect(store.state.drawer).toBeUndefined();
		expect(panel().querySelector('[data-key="try:home-1"]')?.getAttribute("aria-pressed")).toBe("true");
		expect(client.chooseExploration).not.toHaveBeenCalled();
		done();
	});

	it("allows viewers to read a layer conversation without replying to or discarding work", async () => {
		const { view, client, press, done } = await sitePanel({ canWrite: () => false });
		await press(`open:${HERO}`);
		const drawer = view.el.querySelector<HTMLElement>(".surface-drawer")!;
		expect(drawer.querySelector<HTMLFormElement>(".surface-drawer-foot")?.hidden).toBe(true);
		expect(drawer.querySelector('[data-act="quote-change"], [data-act="discard-session-armed"]')).toBeNull();
		expect(client.replySurfaceSession).not.toHaveBeenCalled();
		done();
	});

	it("isolates one explicit trial across two explorations and never includes a trial in publishing", async () => {
		const first = directions("checkout", "Checkout");
		const second = directions("home", "Homepage");
		const { store, client, settle, done } = await sitePanel({
			sessions: [layer(HERO, "Reminder", HERO_CHANGE), ...first.sessions, ...second.sessions],
			explorations: [first.exploration, second.exploration],
		});
		const selection = () => store.previewSelection(SURFACE);
		const ordinary = { toggledChangeIds: [HERO_CHANGE], explorationSessionId: null };
		expect(selection()).toEqual(ordinary);
		store.tryLayerVersion(SURFACE, "exploration:home");
		expect(selection()).toEqual(ordinary);
		store.tryLayerVersion(SURFACE, "exploration:home", "home-1");
		await settle();
		expect(selection()).toEqual({ ...ordinary, toggledChangeIds: [HERO_CHANGE, "home-change-1"] });
		expect(store.layerSelection(SURFACE).map(({ id }) => id)).toEqual([HERO]);
		expect(await store.publishLayers(SURFACE)).toBe(false);
		expect(client.approveSessionAll).not.toHaveBeenCalled();
		await store.setLayerOn(SURFACE, HERO, false);
		expect(selection().toggledChangeIds).toEqual(["home-change-1"]);
		store.tryLayerVersion(SURFACE, "exploration:checkout", "checkout-0");
		expect(selection().toggledChangeIds).toEqual(["checkout-change-0"]);
		store.setMode("live");
		expect(store.state.layerTrial).toBeUndefined();
		store.setMode("preview");
		await store.setLayerOn(SURFACE, HERO, true);
		expect(selection()).toEqual(ordinary);
		expect(await store.publishLayers(SURFACE)).toBe(true);
		expect(client.approveSessionAll).toHaveBeenCalledTimes(1);
		expect(layerProposals(store.workspace(SURFACE))).toHaveLength(2);
		done();
	});

	it("keeps all option groups out until resolved and only adds the selected option and its ordinary prerequisites", async () => {
		const { store, done } = await sitePanel({ sessions: [optionsSession()] });
		expect(store.layers(SURFACE)).toEqual([]);
		expect(layerProposals(store.workspace(SURFACE)).map((item) => item.title)).toEqual([
			"Color scheme",
			"Product cards",
		]);
		expect(store.previewSelection(SURFACE).toggledChangeIds).toEqual([]);
		store.tryLayerVersion(SURFACE, "options:cards:layout", "card-4");
		expect(store.previewSelection(SURFACE).toggledChangeIds).toEqual(["card-0", "card-4"]);
		store.tryLayerVersion(SURFACE, "options:cards:tone", "card-1");
		expect(store.previewSelection(SURFACE).toggledChangeIds).toEqual(["card-0", "card-1"]);
		store.tryLayerVersion(SURFACE);
		expect(store.previewSelection(SURFACE).toggledChangeIds).toEqual([]);
		done();
	});

	it("accepts the server’s canonical order but rejects a different set and offers a retry", async () => {
		const { store, client, panel, press, settle, done } = await sitePanel();
		const synced = vi.mocked(client.setPreviewSelection);
		synced.mockResolvedValueOnce(readyPreview([SUMMIT_CHANGE, HERO_CHANGE], "canonical"));
		await store.retryPreview(SURFACE);
		await settle();
		expect(store.layerPreviewReady(SURFACE)).toBe(true);
		synced.mockResolvedValueOnce(readyPreview([SUMMIT_CHANGE], "partial"));
		await store.retryPreview(SURFACE);
		await settle();
		expect(store.layerPreviewReady(SURFACE)).toBe(false);
		expect(panel().querySelector('[data-key="publish"]')).toBeNull();
		await press("retry-preview");
		expect(store.layerPreviewReady(SURFACE)).toBe(true);
		expect(client.approveSessionAll).not.toHaveBeenCalled();
		done();
	});

	it("requires review again if the selected change gets a new head under the same id", async () => {
		const sessions = [optionsSession()];
		const { client, press, panel, done } = await sitePanel({ sessions });
		await press("options:cards:tone");
		await press("try:card-1");
		sessions[0] = {
			...sessions[0]!,
			changes: sessions[0]!.changes.map((item) => (item.id === "card-1" ? { ...item, headSha: "new-head" } : item)),
		};
		await press("use-version");
		expect(panel().querySelector('[role="alert"]')?.textContent).toContain("The versions changed.");
		expect(client.chooseSurfaceChangeOption).not.toHaveBeenCalled();
		expect(client.discardSurfaceOptionGroup).not.toHaveBeenCalled();
		done();
	});

	it("ignores an older result after the viewer changes version and verifies the returned preview before use", async () => {
		const { store, client, settle, done } = await sitePanel({ sessions: [optionsSession()] });
		const old = deferred<SurfacePreviewCompositionState>();
		const next = deferred<SurfacePreviewCompositionState>();
		vi.mocked(client.setPreviewSelection).mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
		store.tryLayerVersion(SURFACE, "options:cards:layout", "card-3");
		store.tryLayerVersion(SURFACE, "options:cards:layout", "card-4");
		expect(store.layerPreviewReady(SURFACE)).toBe(false);
		old.resolve(readyPreview(["card-0", "card-3"], "old"));
		await settle();
		expect(store.workspace(SURFACE)?.previewState.primary.previewId).not.toBe("old");
		expect(store.layerPreviewReady(SURFACE)).toBe(false);
		next.resolve(readyPreview(["card-0", "card-4"], "new"));
		await settle();
		expect(store.layerPreviewReady(SURFACE)).toBe(true);
		expect(store.workspace(SURFACE)?.previewState.primary.previewId).toBe("new");
		done();
	});
});

describe("the website site panel", () => {
	setLanguagePreference("en");

	it("keeps app history, the website title, viewport and zoom in a dedicated header above the canvas", async () => {
		const navigation = Object.assign(new EventTarget(), {
			canGoBack: true,
			canGoForward: false,
			back: vi.fn(() => ({ finished: Promise.resolve() })),
			forward: vi.fn(() => ({ finished: Promise.resolve() })),
		});
		vi.stubGlobal("navigation", navigation);
		try {
			const { view, store, settle, done } = await sitePanel();
			const header = view.el.querySelector<HTMLElement>(".surface-stage > .surface-site-header")!;
			expect(header.hidden).toBe(false);
			expect(header.querySelector("h1")!.textContent).toBe("Website");
			expect(view.el.querySelector<HTMLElement>(".surface-bar")!.hidden).toBe(true);
			expect(header.querySelector(".surface-hide-panels")).toBeNull();
			expect(header.querySelector<HTMLElement>(".surface-trial-label")!.hidden).toBe(true);
			const button = (selector: string) => header.querySelector<HTMLButtonElement>(selector)!;
			expect(button('[aria-label="Forward"]').disabled).toBe(true);
			button('[aria-label="Back"]').click();
			expect(navigation.back).toHaveBeenCalledOnce();
			navigation.canGoBack = false;
			navigation.canGoForward = true;
			navigation.dispatchEvent(new Event("currententrychange"));
			button('[aria-label="Forward"]').click();
			expect(navigation.forward).toHaveBeenCalledOnce();
			const zoom = store.state.websiteZoom;
			button('[data-act="zoom-in"][data-zoom-target="website"]').click();
			await settle();
			expect(store.state.websiteZoom).toBeGreaterThan(zoom);
			button('[data-device="mobile"]').click();
			await settle();
			expect(store.state.device).toBe("mobile");
			expect(button('[data-act="phone-models"]').closest<HTMLElement>(".surface-phone-corner")!.hidden).toBe(false);
			button('[data-device="desktop"]').click();
			await settle();
			expect(store.state.device).toBe("desktop");
			expect(button('[data-device="desktop"]').getAttribute("aria-pressed")).toBe("true");
			done();
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("replaces the notch's address, Live / Preview and Publish with a capsule of layers", async () => {
		const { view, store, client, panel, text, done } = await sitePanel();
		expect(view.el.querySelector(".surface-notch .surface-pill-address, .surface-notch .surface-publish")).toBeNull();
		expect(view.el.querySelector('.surface-notch [data-act="mode"]')).toBeNull();
		expect(panel().hidden).toBe(false);
		expect(text(".surface-site-address-name")).toBe("thetaband.dk");
		expect(text(".surface-site-status")).toBe("Live for everyone");
		expect(text(".surface-site-count")).toBe("2");
		expect(store.state.layered[SURFACE]).toBe(true);
		const rows = [...panel().querySelectorAll(".surface-site-layer")];
		expect(rows.map((row) => row.querySelector("b")?.textContent)).toEqual([
			"New hero headline",
			"Summit plan stands out",
			"Membership badges",
		]);
		expect([...panel().querySelectorAll('[role="switch"]')].map((item) => item.getAttribute("aria-checked"))).toEqual(
			["true", "true"],
		);
		expect(rows[2]?.querySelector('.surface-state.is-running[aria-label="Still being built"]')).not.toBeNull();
		expect(panel().querySelector(".surface-site-layers-head")).toBeNull();
		expect(panel().textContent).not.toContain("Merged changes");
		expect(panel().querySelector(".surface-site-ask .surface-composer")).not.toBeNull();
		expect(vi.mocked(client.setPreviewSelection).mock.calls.at(-1)?.[1].toggledChangeIds).toEqual(
			expect.arrayContaining([HERO_CHANGE, SUMMIT_CHANGE]),
		);
		done();
	});

	it("asks twice before publishing, cancels on a layer switch or after four seconds, and keeps the note's line", async () => {
		const { panel, press, text, client, done } = await sitePanel();
		const button = () => panel().querySelector<HTMLButtonElement>('[data-key="publish"]')!;
		expect(button().textContent).toBe("Publish 2 changes");
		expect(panel().querySelector(".surface-site-publish-idle > .surface-site-note")?.textContent).toBe("");
		await press("publish");
		expect(button().textContent).toBe("Confirm: publish 2 changes");
		expect(button().classList.contains("is-armed")).toBe(true);
		expect(text(".surface-site-publish-idle > .surface-site-note")).toBe(
			"Click again to put them live on thetaband.dk.",
		);
		await press(`layer:${SUMMIT}`);
		expect(button().textContent).toBe("Publish");
		expect(panel().querySelector(`[data-key="layer:${SUMMIT}"]`)?.getAttribute("aria-checked")).toBe("false");
		expect(vi.mocked(client.setPreviewSelection).mock.calls.at(-1)?.[1].toggledChangeIds).toEqual([HERO_CHANGE]);
		vi.useFakeTimers();
		button().click();
		expect(button().textContent).toBe("Confirm publish");
		vi.advanceTimersByTime(SITE_PANEL_ARM_MS);
		expect(button().textContent).toBe("Publish");
		vi.useRealTimers();
		expect(client.approveSessionAll).not.toHaveBeenCalled();
		await press(`layer:${HERO}`);
		expect(button().disabled).toBe(true);
		expect(button().textContent).toBe("Publish");
		expect(text(".surface-site-publish-idle > .surface-site-note")).toBe("");
		done();
	});

	it("publishes the layers that are on through Build, Review and Ship, with no Undo at the end", async () => {
		const { store, view, panel, press, text, client, done } = await sitePanel();
		const steps: string[] = [];
		store.store.subscribe((state) => {
			const step = state.layerPublish[SURFACE]?.step;
			if (step && steps.at(-1) !== step) steps.push(step);
		});
		await press("publish");
		await press("publish");
		expect(client.approveSessionAll).toHaveBeenCalledTimes(2);
		expect(client.publishSurface).toHaveBeenCalledTimes(1);
		expect(client.approveSessionAll).toHaveBeenCalledWith(HERO, undefined, expect.objectContaining({ id: HERO }));
		expect(client.publishSurface).toHaveBeenCalledWith(SURFACE, undefined, expect.objectContaining({ id: SURFACE }));
		expect(steps).toEqual(["build", "review", "ship", "done"]);
		expect(text(".surface-site-done-card b")).toBe("Live on thetaband.dk");
		expect(text(".surface-site-done-card span span")).toBe("Published just now");
		expect(panel().querySelector(".surface-site-done-card button")).toBeNull();
		expect(view.el.querySelector(".surface-toast")?.textContent ?? "").not.toContain("Undo");
		done();
	});

	it("blocks individual mission approval before changing site publishing settings", async () => {
		const { store, client, panel, done } = await sitePanel({
			sessions: [{ ...layer(HERO, "Hero", HERO_CHANGE), approvalBlock: "mission" }],
			shown: { autoPublish: true },
		});
		expect(panel().querySelector('[data-key="open-cofounder"]')?.getAttribute("data-href")).toBe(
			`#/c/${store.companyId}`,
		);
		expect(panel().textContent).not.toContain("Mission");
		expect(panel().textContent).toContain("reviewed together");
		expect(panel().querySelector('[data-key="publish"]')).toBeNull();
		expect(await store.publishLayers(SURFACE)).toBe(false);
		expect(await store.approveAll(HERO)).toBe(false);
		expect(client.setSurfaceAutoPublish).not.toHaveBeenCalled();
		expect(client.approveSessionAll).not.toHaveBeenCalled();
		expect(client.publishSurface).not.toHaveBeenCalled();
		done();
	});

	it("does not send a viewer to an approval they cannot give", async () => {
		const { panel, done } = await sitePanel({
			sessions: [{ ...layer(HERO, "Hero", HERO_CHANGE), approvalBlock: "mission" }],
			canWrite: () => false,
		});
		expect(panel().querySelector('[data-key="open-cofounder"], [data-key="publish"]')).toBeNull();
		done();
	});

	it("keeps all layers together when the old site had auto-publish on approval", async () => {
		const { press, panel, client, done } = await sitePanel({ shown: { autoPublish: true } });
		await press("publish");
		expect(panel().textContent).toContain("Publishing turns off auto-publish on approval.");
		expect(client.setSurfaceAutoPublish).not.toHaveBeenCalled();
		await press("publish");
		expect(client.setSurfaceAutoPublish).toHaveBeenCalledWith(SURFACE, false);
		expect(client.setSurfaceAutoPublish).toHaveBeenCalledBefore(vi.mocked(client.approveSessionAll));
		expect(client.publishSurface).toHaveBeenCalledTimes(1);
		done();
	});

	it("requires a fresh confirmation after switching views", async () => {
		const { press, panel, client, done } = await sitePanel();
		await press("publish");
		await press("show-live");
		await press("show-preview");
		await press("publish");
		expect(panel().querySelector('[data-key="publish"]')?.textContent).toBe("Confirm: publish 2 changes");
		expect(client.publishSurface).not.toHaveBeenCalled();
		done();
	});

	it.each(["github_pr", "github_push"] as const)(
		"uses the clean %s repository for Preview, and only the confirmed deployment as a Live now copy",
		async (publishTarget) => {
			const synced = vi.spyOn(SurfaceDoorStage.prototype, "sync");
			const { press, panel, store, view, client, settle, done } = await sitePanel({
				shown: { ...externalWebsite, publishTarget, liveHeadSha: "b".repeat(40) },
				website: websitePreview,
				sessions: [],
			});
			const toggle = view.el.querySelector<HTMLButtonElement>(".surface-site-deployment")!;
			const label = view.el.querySelector<HTMLElement>(".surface-site-revision")!;
			const publicPage = () => view.el.querySelector("iframe.surface-public-site");
			expect(publicPage()).toBeNull();
			expect(toggle.hidden).toBe(true);
			expect(label.textContent).toBe("Preview base · master · bbbbbbb");
			expect(synced.mock.calls.at(-1)?.[0].previewId).toBe(PREVIEW_IDS[0]);
			expect(client.mintPreviewPass).toHaveBeenCalledWith(PREVIEW_IDS[0]);
			expect(client.mintPreviewPass).not.toHaveBeenCalledWith(PREVIEW_IDS[1]);
			expect(panel().querySelector<HTMLButtonElement>('[data-key="publish"]')?.disabled).toBe(true);
			await press("show-live");
			expect(publicPage()?.getAttribute("src")).toBe("./site-live/");
			expect(toggle.hidden).toBe(false);
			expect(toggle.textContent).toBe("Use deployed copy");
			toggle.click();
			await settle();
			expect(store.state.mode).toBe("live");
			expect(publicPage()).toBeNull();
			expect(toggle.textContent).toBe("Show public site");
			expect(label.textContent).toBe("Deployed copy · aaaaaaa");
			expect(synced.mock.calls.at(-1)?.[0]).toMatchObject({ previewId: PREVIEW_IDS[1], toggledChangeIds: [] });
			expect(client.mintPreviewPass).toHaveBeenCalledWith(PREVIEW_IDS[1]);
			await press("show-preview");
			expect(synced.mock.calls.at(-1)?.[0].previewId).toBe(PREVIEW_IDS[0]);
			await press("show-live");
			toggle.click();
			await settle();
			expect(publicPage()).not.toBeNull();
			expect(view.el.querySelector("iframe.is-staging")).toBeNull();
			expect(client.publishSurface).not.toHaveBeenCalled();
			done();
		},
	);

	it("keeps an imported repository without a previous Qorpera publish free of phantom changes", async () => {
		const { panel, client, press, done } = await sitePanel({
			sessions: [],
			shown: {
				...externalWebsite,
				hasUnpublishedChanges: true,
				unpublishedChangeCount: 0,
				liveHeadSha: "b".repeat(40),
			},
			website: websitePreview,
			shownPreview: () => PREVIEW_IDS[0],
		});
		expect(panel().querySelector('[data-key="review-changes"]')).toBeNull();
		expect(panel().querySelector<HTMLButtonElement>('[data-key="publish"]')?.disabled).toBe(true);
		expect(panel().textContent).not.toContain("Merged changes");
		expect(panel().textContent).not.toContain("Layers");
		await press("publish");
		expect(client.publishSurface).not.toHaveBeenCalled();
		done();
	});

	it("stops a refused website merge before approving the next edit", async () => {
		const hero = layer(HERO, "Quiet hero", HERO_CHANGE);
		const { press, client, text, done } = await sitePanel({
			sessions: [hero, layer(SUMMIT, "New rates", SUMMIT_CHANGE)],
			shown: { ...externalWebsite, liveHeadSha: "b".repeat(40) },
			website: websitePreview,
		});
		vi.mocked(client.approveSessionAll).mockResolvedValueOnce(hero);
		await press("publish");
		await press("publish");
		expect(client.approveSessionAll).toHaveBeenCalledOnce();
		expect(client.publishSurface).not.toHaveBeenCalled();
		expect(text(".surface-site-note.is-problem")).toContain("Review them");
		done();
	});

	it("pins the first approval to Preview, then builds only on the previous approved result", async () => {
		let metadata = websitePreview();
		const rates = layer(SUMMIT, "New rates", SUMMIT_CHANGE);
		const { press, client, done } = await sitePanel({
			sessions: [
				{ ...rates, changes: [{ ...rates.changes[0]!, previewBaseChangeIds: [HERO_CHANGE] }] },
				layer(HERO, "Quiet hero", HERO_CHANGE),
			],
			shown: { ...externalWebsite, liveHeadSha: "a".repeat(40) },
			website: () => metadata,
		});
		const approve = vi.mocked(client.approveSessionAll);
		const merge = approve.getMockImplementation()!;
		const read = vi.mocked(client.getSurfaceWorkspace);
		const current = read.getMockImplementation()!;
		read.mockImplementation(async (id) => {
			const workspace = await current(id);
			if (!approve.mock.calls.length) return workspace;
			return {
				...workspace,
				surface: { ...workspace.surface, liveHeadSha: metadata.commitSha },
				previewState: { ...workspace.previewState, website: metadata },
			};
		});
		approve.mockImplementation(async (id) => {
			metadata = { ...metadata, commitSha: (id === HERO ? "c" : "d").repeat(40) };
			return merge(id);
		});
		await press("publish");
		await press("publish");
		expect(approve.mock.calls.map(([, , review]) => review?.websiteBaseSha)).toEqual([
			"b".repeat(40),
			"c".repeat(40),
		]);
		expect(approve.mock.calls.map(([, , review]) => review?.websiteFollowing)).toEqual([[SUMMIT], []]);
		expect(client.publishSurface).toHaveBeenCalledOnce();
		done();
	});

	it("requires the actual merged-only frame to be visible and drops confirmation when the repository moves", async () => {
		let metadata = websitePreview();
		let shown: string | undefined;
		const { client, press, panel, store, settle, done } = await sitePanel({
			sessions: [],
			recentHistory: [layer(HERO, "Quiet hero", HERO_CHANGE, "merged")],
			shown: {
				...externalWebsite,
				hasUnpublishedChanges: true,
				unpublishedChangeCount: 1,
				liveHeadSha: "b".repeat(40),
			},
			website: () => metadata,
			shownPreview: () => shown,
		});
		const publish = () => panel().querySelector<HTMLButtonElement>('[data-key="publish"]')!;
		expect(publish().disabled).toBe(true);
		shown = PREVIEW_IDS[0];
		await settle();
		expect(publish().disabled).toBe(false);
		await press("publish");
		expect(publish().textContent).toBe("Confirm pull request");
		expect(panel().querySelector(".surface-publish-change-top")).not.toBeNull();
		metadata = { ...metadata, commitSha: "c".repeat(40) };
		await store.retryPreview(SURFACE);
		await settle();
		expect(publish().disabled).toBe(true);
		expect(await store.publishLayers(SURFACE)).toBe(false);
		expect(client.publishSurface).not.toHaveBeenCalled();
		done();
	});

	it("keeps Retry available when a diverged trial fails and its fallback is unrelated", async () => {
		const { client, store, view, press, panel, done } = await sitePanel({
			sessions: [optionsSession()],
			recentHistory: [layer(HERO, "Quiet hero", HERO_CHANGE, "merged")],
			shown: {
				...externalWebsite,
				liveHeadSha: "a".repeat(40),
				hasUnpublishedChanges: true,
				unpublishedChangeCount: 1,
			},
			website: websitePreview,
		});
		await press("options:cards:tone");
		const failed = readyPreview(["card-0", "card-1"]);
		vi.mocked(client.setPreviewSelection).mockResolvedValueOnce({
			...failed,
			website: websitePreview(),
			primary: {
				...failed.primary,
				status: "failed",
				kept: { previewId: "unrelated", doorActionUrl: null, memberPass: null },
			},
		});
		await press("try:card-1");
		expect(store.layerPreviewIssue(SURFACE)).toBe("failed");
		expect(view.el.querySelector(".surface-trial-label")?.textContent).toBe("Preview unavailable. Try again.");
		expect(panel().querySelector('[data-key="retry-version"]')).not.toBeNull();
		await press("retry-version");
		expect(store.layerPreviewIssue(SURFACE)).toBe("changed");
		expect(await store.publishLayers(SURFACE)).toBe(false);
		done();
	});

	it("keeps a trial visible after upstream edits without letting a diverged change ship", async () => {
		const synced = vi.spyOn(SurfaceDoorStage.prototype, "sync");
		const { client, store, view, press, done } = await sitePanel({
			sessions: [optionsSession()],
			recentHistory: [layer(HERO, "Quiet hero", HERO_CHANGE, "merged")],
			shown: {
				...externalWebsite,
				liveHeadSha: "a".repeat(40),
				hasUnpublishedChanges: true,
				unpublishedChangeCount: 1,
			},
			website: websitePreview,
		});
		await press("options:cards:tone");
		await press("try:card-1");
		expect(store.layerFrameReady(SURFACE)).toBe(true);
		expect(store.layerPreviewReady(SURFACE)).toBe(false);
		expect(synced.mock.calls.at(-1)?.[0].toggledChangeIds).toContain("card-1");
		expect(view.el.querySelector(".surface-trial-label")?.textContent).toBe("Trying A · Repository changed");
		expect(await store.publishLayers(SURFACE)).toBe(false);
		expect(client.approveSessionAll).not.toHaveBeenCalled();
		expect(client.publishSurface).not.toHaveBeenCalled();
		done();
	});

	it("never enables a staged version from the wrong website binding", async () => {
		const { client, view, panel, done } = await sitePanel({
			sessions: [layer(HERO, "Homepage", HERO_CHANGE)],
			shown: externalWebsite,
			website: () => ({ ...websitePreview(), repositorySubpath: "other" }),
		});
		expect(view.el.querySelector("iframe.surface-frame")).toBeNull();
		expect(client.mintPreviewPass).not.toHaveBeenCalled();
		expect(panel().querySelector<HTMLButtonElement>('[data-key="publish"]:enabled')).toBeNull();
		done();
	});

	it("opens the same ready revision after a failed first pass when Retry is clicked", async () => {
		const { view, client, settle, done } = await sitePanel({
			sessions: [],
			shown: externalWebsite,
			website: websitePreview,
			failFirstPass: true,
		});
		const retry = view.el.querySelector<HTMLButtonElement>(".surface-door-retry")!;
		expect(retry.hidden).toBe(false);
		expect(client.mintPreviewPass).toHaveBeenCalledTimes(1);
		retry.click();
		await settle();
		expect(client.mintPreviewPass).toHaveBeenCalledTimes(2);
		expect(client.mintPreviewPass).toHaveBeenLastCalledWith(PREVIEW_IDS[0]);
		expect(view.el.querySelector("iframe.is-staging")).not.toBeNull();
		done();
	});

	it("switches between a layer and the clean build without letting either stand in for production", async () => {
		const synced = vi.spyOn(SurfaceDoorStage.prototype, "sync");
		const { press, store, view, done } = await sitePanel({
			shown: externalWebsite,
			website: () => ({ ...websitePreview(), deployed: null }),
			sessions: [layer(HERO, "Homepage", HERO_CHANGE)],
		});
		expect(synced.mock.calls.at(-1)?.[0].toggledChangeIds).toEqual([HERO_CHANGE]);
		await press(`layer:${HERO}`);
		expect(synced.mock.calls.at(-1)?.[0].previewId).toBe(PREVIEW_IDS[0]);
		await press("show-live");
		expect(view.el.querySelector("iframe.surface-public-site")).not.toBeNull();
		expect(view.el.querySelector<HTMLButtonElement>(".surface-site-deployment")?.hidden).toBe(true);
		await press("show-preview");
		expect(store.previewSelection(SURFACE).toggledChangeIds).toEqual([]);
		await press(`layer:${HERO}`);
		expect(synced.mock.calls.at(-1)?.[0].toggledChangeIds).toEqual([HERO_CHANGE]);
		done();
	});

	it("keeps a failed build separate from Live now and retries the clean build in place", async () => {
		const website = websitePreview();
		let failed = true;
		const synced = vi.spyOn(SurfaceDoorStage.prototype, "sync");
		const { view, client, settle, done } = await sitePanel({
			shown: externalWebsite,
			website: () => (failed ? { ...website, frame: { ...website.frame!, status: "failed" } } : website),
			sessions: [],
		});
		const retry = view.el.querySelector<HTMLButtonElement>(".surface-door-retry")!;
		expect(retry.hidden).toBe(false);
		expect(view.el.querySelector("iframe.surface-public-site")).toBeNull();
		expect(client.mintPreviewPass).not.toHaveBeenCalled();
		failed = false;
		retry.click();
		await settle();
		expect(synced.mock.calls.at(-1)?.[0].previewId).toBe(PREVIEW_IDS[0]);
		expect(client.mintPreviewPass).toHaveBeenCalledWith(PREVIEW_IDS[0]);
		done();
	});

	it("forgets a projected deployment when the connection changes or proof disappears", async () => {
		let metadata: SurfaceWebsitePreview = websitePreview();
		const { press, view, store, settle, done } = await sitePanel({
			shown: externalWebsite,
			website: () => metadata,
			sessions: [],
		});
		await press("show-live");
		const toggle = view.el.querySelector<HTMLButtonElement>(".surface-site-deployment")!;
		toggle.click();
		await settle();
		expect(view.el.querySelector("iframe.surface-public-site")).toBeNull();
		metadata = { ...metadata, deployed: null };
		await store.retryPreview(SURFACE);
		await settle();
		expect(toggle.hidden).toBe(true);
		expect(view.el.querySelector("iframe.surface-public-site")).not.toBeNull();
		for (const mismatch of [
			{ address: "https://different.example" },
			{ repositoryKey: "thetaband/elsewhere" },
			{ defaultBranch: "other" },
			{ repositorySubpath: "different" },
		]) {
			metadata = { ...websitePreview(), ...mismatch };
			await store.retryPreview(SURFACE);
			await settle();
			expect(toggle.hidden).toBe(true);
			expect(store.websitePreview(store.workspace(SURFACE)!.surface)).toBeUndefined();
		}
		done();
	});

	it.each(["github_pr", "github_push"] as const)(
		"uses the %s public address when no build source is available, with a separate link under Domains",
		async (publishTarget) => {
			const { press, panel, store, view, client, done } = await sitePanel({
				shown: { externalHostUrl: "https://thetaband.dk/SummerSale", publishTarget, liveHeadSha: null },
				sessions: [],
				world: { entry: { isPublic: false, domains: [] } },
			});
			const viewer = view.el.querySelector("iframe.surface-public-site");
			expect(viewer?.getAttribute("src")).toBe("./site-live/");
			expect(panel().querySelector("a[data-key=show-live]")).toBeNull();
			expect(panel().querySelector("button[data-key=show-preview]")?.getAttribute("aria-pressed")).toBe("true");
			await press("show-live");
			expect(store.state.mode).toBe("live");
			expect(panel().classList.contains("is-tall")).toBe(false);
			expect(panel().querySelector("button[data-key=show-live]")?.getAttribute("aria-pressed")).toBe("true");
			expect(panel().querySelector("button[data-key=show-preview]")?.getAttribute("aria-pressed")).toBe("false");
			expect(view.el.querySelector("iframe")).toBe(viewer);
			await press("address");
			const link = panel().querySelector<HTMLAnchorElement>("a[data-key=open-site]")!;
			expect(link.href).toBe("https://thetaband.dk/SummerSale");
			expect(link.target).toBe("_blank");
			expect(link.rel).toBe("noopener noreferrer");
			expect(view.el.querySelector<HTMLElement>(".surface-site-gate")?.hidden).toBe(true);
			await press("site-done");
			expect(store.state.mode).toBe("live");
			await press("show-preview");
			expect(store.state.mode).toBe("preview");
			expect(panel().classList.contains("is-tall")).toBe(true);
			expect(view.el.querySelector("iframe")).toBe(viewer);
			expect(client.publishSurface).not.toHaveBeenCalled();
			done();
		},
	);

	it("shows the newest work when waiting changes can't be combined, says what is left out, and can combine them", async () => {
		const { press, view, panel, store, client, settle, done } = await sitePanel({
			shown: { externalHostUrl: "https://thetaband.dk", publishTarget: "github_pr" },
			sessions: [
				layer(HERO, "Prices", HERO_CHANGE),
				{ ...layer(SUMMIT, "Old menu", SUMMIT_CHANGE), clashes: [{ sessionId: null, title: null }] },
			],
		});
		const both = [HERO_CHANGE, SUMMIT_CHANGE];
		const whole = readyPreview(both, "whole");
		const clashing: SurfacePreviewCompositionState = {
			...whole,
			primary: {
				...whole.primary,
				status: "failed",
				kept: {
					previewId: "newest",
					doorActionUrl: null,
					memberPass: null,
					leftOut: [{ sessionId: SUMMIT, title: "Old menu" }],
				},
			},
		};
		vi.mocked(client.setPreviewSelection).mockResolvedValueOnce(clashing);
		await store.retryPreview(SURFACE);
		await settle();
		expect(view.el.querySelector<HTMLElement>(".surface-frames")!.hidden).toBe(false);
		expect(view.el.querySelector("iframe.surface-public-site")).toBeNull();
		expect(store.layerPreviewReady(SURFACE)).toBe(false);
		const rows = [...panel().querySelectorAll(".surface-site-layer-copy")].map(
			(row) => row.lastElementChild?.textContent,
		);
		expect(rows.filter((meta) => meta === "No longer fits the app as it is now")).toHaveLength(1);
		const note = () => panel().querySelector(".surface-site-publish-idle .surface-site-note")?.textContent;
		expect(note()).toBe(
			"Old menu is left out, because it can't be combined with the rest. Switch off what is left out to publish the rest.",
		);
		expect(panel().querySelector('[data-key="retry-preview"]')?.textContent).toBe("Retry preview");
		vi.mocked(client.setPreviewSelection).mockResolvedValueOnce({
			...clashing,
			primary: {
				...clashing.primary,
				errorDetail: "Preview reconciliation failed: These changes overlap. Combine them to go on.",
			},
		});
		client.ensureSurfaceReconciliation = vi.fn();
		await store.retryPreview(SURFACE);
		await settle();
		expect(panel().querySelector('[data-key="combine"]')?.textContent).toBe("Combine them");
		expect(client.ensureSurfaceReconciliation).not.toHaveBeenCalled();

		const held: SurfaceReconciliation = {
			id: "55555555-5555-4555-8555-555555555501",
			surfaceId: SURFACE,
			compositionKey: "c".repeat(64),
			baseFingerprint: "a".repeat(40),
			selectedChangeIds: both,
			patchManifest: null,
			commitSha: null,
			treeSha: null,
			status: "failed",
			errorDetail: "These changes are paid for by different accounts. Combine them yourself to go on.",
			updatedAt: "2026-12-01T12:00:00Z",
		};
		client.ensureSurfaceReconciliation = vi.fn(async () => held);
		await store.ensureReconciliation(SURFACE, both);
		await settle();
		const combineButton = () => panel().querySelector<HTMLButtonElement>('[data-key="combine"]')!;
		expect(panel().querySelector('[data-key="retry-preview"]')).toBeNull();
		expect(combineButton().textContent).toBe("Combine them");
		expect(note()).toBe(
			"Old menu is left out, because it can't be combined with the rest. Switch one of them off, or have an agent combine them. It starts only when you press.",
		);
		const asked = vi.mocked(client.ensureSurfaceReconciliation).mock.calls.length;
		vi.mocked(client.setPreviewSelection).mockResolvedValueOnce(clashing);
		await store.retryPreview(SURFACE);
		await settle();
		expect(client.ensureSurfaceReconciliation).toHaveBeenCalledTimes(asked);
		client.ensureSurfaceReconciliation = vi.fn(async () => ({ ...held, errorDetail: "Both change the same line." }));
		await press("combine");
		expect(note()).toBe(
			"An agent tried to combine them and could not. Switch one of them off, or have it try again.",
		);
		vi.mocked(client.ensureSurfaceReconciliation).mockResolvedValueOnce({
			...held,
			status: "queued",
			errorDetail: null,
		});
		await press("combine");
		expect(client.ensureSurfaceReconciliation).toHaveBeenLastCalledWith(SURFACE, both, [], true);
		expect(panel().querySelector(".surface-site-waits")?.textContent).toBe(
			"2 wait An agent is combining them. Until then you see the page as it is now.",
		);

		await press(`layer:${SUMMIT}`);
		expect(store.layerPreviewReady(SURFACE)).toBe(true);
		expect(panel().querySelector('[data-key="publish"]')).not.toBeNull();
		done();
	});

	it("keeps a dismissed version out of Preview while its replacement is still loading", async () => {
		const { press, view, store, client, settle, done } = await sitePanel({
			shown: { externalHostUrl: "https://thetaband.dk", publishTarget: "github_pr" },
			sessions: [layer(HERO, "Homepage", HERO_CHANGE), optionsSession()],
		});
		const frames = view.el.querySelector<HTMLElement>(".surface-frames")!;
		const loading = view.el.querySelector<HTMLElement>(".surface-loading")!;
		store.tryLayerVersion(SURFACE, "options:cards:layout", "card-3");
		await settle();
		expect(store.previewSelection(SURFACE).toggledChangeIds).toEqual([HERO_CHANGE, "card-0", "card-3"]);
		expect(frames.hidden).toBe(false);
		await press("show-live");
		expect(store.state.layerTrial).toBeUndefined();
		expect(view.el.querySelector("iframe.surface-public-site")).not.toBeNull();
		const refreshed = deferred<SurfacePreviewCompositionState>();
		vi.mocked(client.setPreviewSelection).mockReturnValueOnce(refreshed.promise);
		await press("show-preview");
		expect(store.previewSelection(SURFACE).toggledChangeIds).toEqual([HERO_CHANGE]);
		expect(store.isPreviewSyncing(SURFACE)).toBe(true);
		expect(frames.hidden).toBe(true);
		const live = view.el.querySelector("iframe.surface-public-site");
		expect([live !== null, live?.closest("[hidden]") ?? null, loading.hidden]).toEqual([true, null, true]);
		refreshed.resolve(readyPreview([HERO_CHANGE]));
		await settle();
		expect(loading.hidden).toBe(true);
		expect(frames.hidden).toBe(false);
		expect(store.layerPreviewReady(SURFACE)).toBe(true);
		done();
	});

	it.each(["matching", "dismissed", "mismatched"])(
		"checks the %s fallback after a failed layer build",
		async (fallback) => {
			const { press, view, panel, store, client, settle, done } = await sitePanel({
				shown: { externalHostUrl: "https://thetaband.dk", publishTarget: "github_pr" },
				sessions: [layer(HERO, "Homepage", HERO_CHANGE), optionsSession()],
			});
			if (fallback === "mismatched") {
				vi.mocked(client.setPreviewSelection).mockResolvedValueOnce(readyPreview([HERO_CHANGE, "card-3"], "other"));
				await store.retryPreview(SURFACE);
				await settle();
				expect(store.layerPreviewReady(SURFACE)).toBe(false);
			}
			const original = store.workspace(SURFACE)!.previewState.primary;
			store.tryLayerVersion(SURFACE, "options:cards:layout", "card-3");
			await settle();
			const trial = store.workspace(SURFACE)!.previewState.primary;
			expect(original.previewId).not.toBe(trial.previewId);
			await press("show-live");
			const failed = readyPreview([HERO_CHANGE], "replacement");
			const previous = fallback === "dismissed" ? trial : original;
			vi.mocked(client.setPreviewSelection).mockResolvedValueOnce({
				...failed,
				primary: {
					...failed.primary,
					status: "failed",
					kept: { previewId: previous.previewId!, doorActionUrl: null, memberPass: null },
				},
			});
			await press("show-preview");
			expect(store.layerPreviewReady(SURFACE)).toBe(false);
			expect(panel().querySelector('[data-key="retry-preview"]')).not.toBeNull();
			expect(view.el.querySelector<HTMLElement>(".surface-frames")!.hidden).toBe(fallback !== "matching");
			expect(Boolean(view.el.querySelector("iframe.surface-public-site"))).toBe(fallback !== "matching");
			done();
		},
	);

	it("restores selected layers after Live now and requires fresh confirmation to open the PR", async () => {
		const { press, panel, text, client, view, store, done } = await sitePanel({
			shown: { externalHostUrl: "https://thetaband.dk", publishTarget: "github_pr" },
		});
		expect(view.el.querySelector("iframe.surface-public-site")).toBeNull();
		const selection = store.previewSelection(SURFACE);
		await press("publish");
		await press("show-live");
		expect(view.el.querySelector("iframe.surface-public-site")).not.toBeNull();
		await press("show-preview");
		expect(view.el.querySelector("iframe.surface-public-site")).toBeNull();
		expect(store.previewSelection(SURFACE)).toEqual(selection);
		await press("publish");
		expect(panel().querySelector('[data-key="publish"]')?.textContent).toBe("Confirm pull request");
		expect(client.publishSurface).not.toHaveBeenCalled();
		await press("publish");
		expect(text(".surface-site-done-card b")).toBe("Pull request #42 opened");
		done();
	});

	it("checks the live workspace before approval when a teammate revises an armed layer", async () => {
		const sessions = [layer(HERO, "Homepage", HERO_CHANGE)];
		const { press, text, client, done } = await sitePanel({ sessions });
		await press("publish");
		sessions[0] = { ...sessions[0]!, changes: [{ ...sessions[0]!.changes[0]!, headSha: "changed" }] };
		await press("publish");
		expect(client.approveSessionAll).not.toHaveBeenCalled();
		expect(client.publishSurface).not.toHaveBeenCalled();
		expect(text(".surface-site-note.is-problem")).toContain("Review them");
		done();
	});

	it("takes the second press for what stood there at the first, also where only the version is another", async () => {
		const sessions = [layer(HERO, "Homepage", HERO_CHANGE)];
		const recentHistory = [layer(SUMMIT, "Price list", SUMMIT_CHANGE, "merged")];
		const give = (list: SurfaceSession[], version: string, status?: "conflicted") => {
			list[0] = {
				...list[0]!,
				changes: list[0]!.changes.map((change) => ({ ...change, version, ...(status ? { status } : {}) })),
			};
		};
		give(sessions, "v1");
		give(recentHistory, "v1");
		const { press, store, client, settle, done } = await sitePanel({
			sessions,
			recentHistory,
			shown: { hasUnpublishedChanges: true, unpublishedChangeCount: 1 },
		});
		const again = async () => {
			await press("publish");
			expect(client.approveSessionAll).not.toHaveBeenCalled();
			expect(client.publishSurface).not.toHaveBeenCalled();
		};
		await again();
		give(sessions, "v2");
		await store.refreshWorkspace(SURFACE);
		await settle();
		await again();
		give(recentHistory, "v2");
		await store.refreshWorkspace(SURFACE);
		await settle();
		await again();
		await press("publish");
		expect(client.approveSessionAll).toHaveBeenCalledOnce();
		expect(vi.mocked(client.approveSessionAll).mock.calls[0]![2]?.changes[0]?.version).toBe("v2");
		done();
	});

	it("stops before shipping a version revised under the same change ID during Build", async () => {
		const recentHistory: SurfaceSession[] = [];
		const { press, text, client, done } = await sitePanel({
			sessions: [layer(HERO, "Homepage", HERO_CHANGE)],
			recentHistory,
		});
		const approve = vi.mocked(client.approveSessionAll);
		const original = approve.getMockImplementation()!;
		approve.mockImplementationOnce(async (id) => {
			const merged = await original(id);
			const revised = { ...merged, changes: [{ ...merged.changes[0]!, headSha: "revised" }] };
			recentHistory[0] = revised;
			return revised;
		});
		await press("publish");
		await press("publish");
		expect(approve).toHaveBeenCalledOnce();
		expect(client.publishSurface).not.toHaveBeenCalled();
		expect(text(".surface-site-note.is-problem")).toContain("Review them");
		done();
	});

	it("detects a teammate replacing a merged change during Build even if the count stays the same", async () => {
		const recentHistory = [layer(SUMMIT, "Price list", SUMMIT_CHANGE, "merged")];
		const { press, text, client, done } = await sitePanel({
			sessions: [layer(HERO, "Homepage", HERO_CHANGE)],
			recentHistory,
			shown: { hasUnpublishedChanges: true, unpublishedChangeCount: 1 },
		});
		const approve = vi.mocked(client.approveSessionAll);
		const original = approve.getMockImplementation()!;
		approve.mockImplementationOnce(async (id) => {
			const merged = await original(id);
			recentHistory[0] = layer(BADGES, "Shipping rates", "replacement", "merged");
			return merged;
		});
		await press("publish");
		await press("publish");
		expect(approve).toHaveBeenCalledOnce();
		expect(client.publishSurface).not.toHaveBeenCalled();
		expect(text(".surface-site-note.is-problem")).toContain("Review them");
		await press("publish");
		await press("publish");
		expect(client.publishSurface).toHaveBeenCalledOnce();
		expect(approve).toHaveBeenCalledOnce();
		done();
	});

	it("stops when review cannot verify the selected changes and lets the user retry the merged changes", async () => {
		const { press, panel, text, client, done, current } = await sitePanel();
		const read = vi.mocked(client.getSurfaceWorkspace);
		read
			.mockImplementationOnce(read.getMockImplementation()!)
			.mockImplementation(async () => workspace([], { surface: current() }));
		await press("publish");
		await press("publish");
		expect(client.publishSurface).not.toHaveBeenCalled();
		expect(text(".surface-site-note.is-problem")).toContain("Review them");
		expect(panel().querySelector('[data-key="publish"]')?.textContent).toBe("Publish 2 changes");
		await press("publish");
		await press("publish");
		expect(client.publishSurface).toHaveBeenCalledTimes(1);
		expect(client.approveSessionAll).toHaveBeenCalledTimes(2);
		done();
	});

	it("shows merged work after a partial publish, then returns it to Layers only on confirmed undo", async () => {
		const { press, panel, text, client, settle, store, done } = await sitePanel();
		const approve = vi.mocked(client.approveSessionAll);
		const first = approve.getMockImplementation()!;
		approve.mockImplementationOnce(first).mockRejectedValueOnce(new Error("second merge stopped"));
		await press("publish");
		await press("publish");
		expect(client.publishSurface).not.toHaveBeenCalled();
		expect(text('[data-key="review-changes"]')).toBe("Review included changes");
		await press("review-changes");
		expect(text(".surface-publish-change-top")).toContain("Change 1");
		const undo = () => panel().querySelector<HTMLButtonElement>('[data-act="rollback"]')!;
		undo().click();
		await settle();
		expect(undo().textContent).toContain("Confirm undo");
		expect(client.undoSurfaceChange).not.toHaveBeenCalled();
		undo().click();
		await settle();
		expect(client.undoSurfaceChange).toHaveBeenCalledWith(HERO_CHANGE);
		expect(store.layers(SURFACE).filter((item) => item.ready)).toHaveLength(2);
		expect(store.layerPublish(SURFACE)).toBeUndefined();
		expect(panel().querySelector('[data-key="review-changes"]')).toBeNull();
		done();
	});

	it.each(["rollback", "ask-menu"])("keeps %s open when leaving publish confirmation", async (action) => {
		const { press, panel, text, client, settle, done } = await sitePanel({
			sessions: [],
			recentHistory: [layer(HERO, "Quiet hero", HERO_CHANGE, "merged")],
			shown: { hasUnpublishedChanges: true, unpublishedChangeCount: 1 },
			multiplePublishers: true,
		});
		expect(panel().querySelector(".surface-publish-change-top")).toBeNull();
		await press("publish");
		panel().querySelector<HTMLButtonElement>(`[data-act="${action}"]`)!.click();
		await settle();
		expect(text('[data-key="publish"]')).toBe("Publish");
		if (action === "rollback") expect(text('[data-act="rollback"]')).toContain("Confirm undo");
		else expect(panel().querySelector(".surface-publish-ask-person")).not.toBeNull();
		expect(client.publishSurface).not.toHaveBeenCalled();
		expect(client.undoSurfaceChange).not.toHaveBeenCalled();
		expect(client.askSurfacePublish).not.toHaveBeenCalled();
		done();
	});

	it("keeps a teammate’s publish request visible and lets the recipient decline without shipping", async () => {
		const { client, press, text, panel, view, settle, done } = await sitePanel({
			sessions: [],
			recentHistory: [layer(HERO, "Quiet hero", HERO_CHANGE, "merged")],
			shown: {
				hasUnpublishedChanges: true,
				unpublishedChangeCount: 1,
				publishAsk: {
					askedByUserId: "alex",
					askedUserId: "me",
					askedAt: "2026-12-01T12:00:00Z",
					changeCount: 1,
					status: "open",
					answeredAt: null,
				},
			},
		});
		expect(text(".surface-publish-ask-line")).toContain("Alex asks you to publish.");
		expect(view.el.querySelector(".surface-notch.is-open")).toBeNull();
		panel().querySelector<HTMLButtonElement>('[data-act="decline-ask"]')!.click();
		await settle();
		expect(client.declineSurfacePublishAsk).toHaveBeenCalledWith(SURFACE);
		expect(text(".surface-publish-ask-line")).toBeNull();
		await press("review-changes");
		expect(panel().querySelector('[data-act="confirm-publish"]')).toBeNull();
		panel().querySelector<HTMLButtonElement>('[data-act="ask"]')!.click();
		await settle();
		expect(client.askSurfacePublish).toHaveBeenCalledWith(SURFACE, "alex");
		expect(text(".surface-publish-ask-line")).toContain("Waiting for Alex.");
		panel().querySelector<HTMLButtonElement>('[data-act="withdraw-ask"]')!.click();
		await settle();
		expect(client.withdrawSurfacePublishAsk).toHaveBeenCalledWith(SURFACE);
		expect(client.publishSurface).not.toHaveBeenCalled();
		done();
	});

	it("shows the configured branch before a direct push", async () => {
		const { press, text, done } = await sitePanel({
			shown: { externalHostUrl: "https://thetaband.dk", defaultBranch: "production", publishTarget: "github_push" },
		});
		await press("publish");
		expect(text(".surface-site-publish-idle > .surface-site-note")).toContain("push to production");
		done();
	});

	it("stops at a layer that clashes with the live site and says so under Publish", async () => {
		const { panel, press, text, client, current, done } = await sitePanel();
		const clashed = session([], {
			id: HERO,
			title: "New hero headline",
			changes: [change(HERO_CHANGE, 1, "conflicted", { sessionId: HERO })],
			openChangeCount: 1,
		});
		vi.mocked(client.approveSessionAll).mockImplementation(async () => clashed);
		const read = vi.mocked(client.getSurfaceWorkspace);
		read
			.mockImplementationOnce(read.getMockImplementation()!)
			.mockImplementation(async () =>
				workspace([clashed, layer(SUMMIT, "Summit plan stands out", SUMMIT_CHANGE)], { surface: current() }),
			);
		await press(`layer:${SUMMIT}`);
		await press("publish");
		await press("publish");
		expect(client.publishSurface).not.toHaveBeenCalled();
		expect(text(".surface-site-note.is-problem")).toBe(
			"A layer clashed with the live site. Ask for a fix, then publish again.",
		);
		expect(panel().querySelector<HTMLButtonElement>('[data-key="publish"]')?.disabled).toBe(true);
		done();
	});

	it("opens a pull request instead when the site is served by its own host, and hands who can see it to that host", async () => {
		const { panel, press, text, client, store, done } = await sitePanel({
			shown: {
				externalHostUrl: "https://thetaband.dk",
				externalHostProvider: "cloudflare",
				publishTarget: "github_pr",
			},
		});
		expect(text(".surface-site-status")).toBe("Live on Cloudflare");
		expect(panel().querySelector('[data-key="publish"]')?.textContent).toBe("Open a pull request");
		await press("address");
		expect(panel().querySelector('[data-key^="access:"]')).toBeNull();
		expect(text(".surface-site-card b")).toBe("Cloudflare serves thetaband.dk");
		expect(panel().querySelector('[data-key="target:github_pr"]')?.getAttribute("aria-pressed")).toBe("true");
		const domains = [...panel().querySelectorAll(".surface-site-domain")].map((row) => row.textContent);
		expect(domains[0]).toBe("thetaband.dkPointed at Cloudflare, managed thereOn Cloudflare");
		const stale = "Publishing settings changed. Reopen the guide to review them.";
		vi.mocked(client.connectSurfaceWebsite!).mockRejectedValueOnce(new Error(stale));
		await press("target:github_push");
		expect(text(".surface-site-problem")).toBe(stale);
		expect(store.state.error).toBeUndefined();
		expect(panel().querySelector('[data-key="target:github_pr"]')?.getAttribute("aria-pressed")).toBe("true");
		await press("target:github_push");
		expect(client.connectSurfaceWebsite).toHaveBeenLastCalledWith({
			previous: expect.objectContaining({ publishTarget: "github_pr" }),
			source: null,
			externalHostUrl: "https://thetaband.dk",
			externalHostProvider: "cloudflare",
			publishTarget: "github_push",
		});
		expect(panel().querySelector(".surface-site-problem")).toBeNull();
		await press("site-done");
		expect(panel().querySelector('[data-key="publish"]')?.textContent).toBe("Push to main");
		done();
	});

	it("calls a website live only when everyone can open it, and offers no password", async () => {
		const { view, panel, press, text, hosting, store, settle, done } = await sitePanel({
			setAccess: async (siteId, change) => ({
				siteId,
				access: change.access,
				isPublic: change.access === "live",
				offlineMessage: null,
			}),
		});
		const live = () => panel().querySelector<HTMLElement>('[data-key="show-live"]')!;
		const gate = view.el.querySelector<HTMLElement>(".surface-site-gate")!;
		expect([live().textContent, live().classList.contains("is-open")]).toEqual(["Live now", true]);
		await press("address");
		expect(panel().querySelector('[data-key="access:password"]')).toBeNull();
		await press("access:private");
		expect(text(".surface-site-pending b")).toBe("Make thetaband.dk not live");
		expect(panel().querySelector(".surface-site-pending input")).toBeNull();
		expect(gate.querySelector("h2")?.textContent).toBe("Not live yet");
		expect(gate.querySelector("p")?.textContent).toBe("This website isn't live yet.");
		await press("access-apply");
		expect(hosting.client.setAccess).toHaveBeenCalledWith(HOSTED_SITE, { access: "private" }, expect.anything());
		expect(text(".surface-site-status")).toBe("Not live yet");
		expect(text(".surface-site-ok")).toBe("Only the company can open thetaband.dk");
		await press("site-done");
		expect([live().textContent, live().classList.contains("is-open")]).toEqual(["Published", false]);
		store.setMode("live");
		await settle();
		expect(gate.hidden).toBe(true);
		expect(panel().textContent).not.toMatch(/password/i);
		done();
	});

	it("shows Go live once a website is published and only the company can open it", async () => {
		const { panel, press, text, hosting, done } = await sitePanel({
			sessions: [],
			world: { entry: { isPublic: false, domains: [], liveDeploymentId: DEPLOYMENT } },
		});
		expect(panel().querySelector('[data-key="publish"]')).toBeNull();
		expect(text(".surface-site-publish-idle .surface-site-note")).toBe(
			"It is published, but only the company can open it.",
		);
		await press("go-live");
		expect(text(".surface-site-pending b")).toMatch(/^Put .+ live$/);
		expect(hosting.client.setAccess).not.toHaveBeenCalled();
		await press("access-apply");
		expect(hosting.client.setAccess).toHaveBeenCalledWith(HOSTED_SITE, { access: "live" }, expect.anything());
		done();
	});

	it.each([
		["nothing is published", { world: { entry: { isPublic: false, domains: [], liveDeploymentId: null } } }],
		["everyone can open it", { world: { entry: { isPublic: true, domains: [], liveDeploymentId: DEPLOYMENT } } }],
		[
			"it is offline",
			{
				world: {
					entry: { isPublic: false, offlineMessage: "Back soon.", domains: [], liveDeploymentId: DEPLOYMENT },
				},
			},
		],
		[
			"the member may not open it",
			{ managesSites: false, world: { entry: { isPublic: false, domains: [], liveDeploymentId: DEPLOYMENT } } },
		],
		[
			"a host of its own serves it",
			{
				shown: { externalHostUrl: "https://thetaband.dk", publishTarget: "github_pr" as const },
				world: { entry: { isPublic: false, domains: [], liveDeploymentId: DEPLOYMENT } },
			},
		],
	])("keeps Publish and shows no Go live when %s", async (_when, setup) => {
		const { panel, done } = await sitePanel({ sessions: [], ...setup });
		expect(panel().querySelector('[data-key="go-live"]')).toBeNull();
		expect(panel().querySelector('[data-key="publish"]')).not.toBeNull();
		done();
	});

	it.each([true, false])(
		"says a website Qorpera took down is taken down and cannot go live, public: %s",
		async (isPublic) => {
			let down = false;
			const { panel, press, text, settle, done } = await sitePanel({
				takenDown: () => down,
				sessions: [],
				world: { entry: { isPublic, domains: [], liveDeploymentId: DEPLOYMENT } },
			});
			const live = () => panel().querySelector<HTMLElement>('[data-key="show-live"]')!;
			expect(live().textContent).toBe(isPublic ? "Live now" : "Published");
			down = true;
			await settle();
			expect([live().textContent, live().classList.contains("is-open")]).toEqual(["Published", false]);
			expect(text(".surface-site-status")).toBe("Taken down");
			expect(panel().querySelector('[data-key="go-live"]')).toBeNull();
			await press("address");
			expect(text(".surface-site-card .surface-site-note")).toBe(
				"Qorpera took this site down, so this cannot change now.",
			);
			const choices = [...panel().querySelectorAll<HTMLButtonElement>('[data-key^="access:"]')];
			expect(choices.map((choice) => choice.disabled)).toEqual([true, true, true]);
			expect(choices.map((choice) => choice.getAttribute("aria-pressed"))).toEqual([
				String(isPublic),
				String(!isPublic),
				"false",
			]);
			done();
		},
	);

	it.each([true, false])(
		"offers no Go live while websites cannot go live for everyone, public: %s",
		async (isPublic) => {
			const { panel, press, text, hosting, done } = await sitePanel({
				sessions: [],
				world: { publicEnabled: false, entry: { isPublic, domains: [], liveDeploymentId: DEPLOYMENT } },
			});
			const live = panel().querySelector<HTMLElement>('[data-key="show-live"]')!;
			expect([live.textContent, live.classList.contains("is-open")]).toEqual(["Published", false]);
			expect(text(".surface-site-status")).toBe("Not live yet");
			expect(panel().querySelector('[data-key="go-live"]')).toBeNull();
			await press("address");
			expect(panel().querySelector<HTMLButtonElement>('[data-key="access:live"]')!.disabled).toBe(true);
			const pressed = (access: string) =>
				panel().querySelector(`[data-key="access:${access}"]`)?.getAttribute("aria-pressed");
			expect([pressed("live"), pressed("private")]).toEqual([String(isPublic), String(!isPublic)]);
			expect(panel().textContent?.includes("It is set to Live")).toBe(isPublic);
			expect(
				[...panel().querySelectorAll(".surface-site-card .surface-site-note")].map((note) => note.textContent),
			).toContain("Sites cannot go live for everyone yet.");
			await press(isPublic ? "access:private" : "access:offline");
			await press("access-apply");
			expect(hosting.client.setAccess).toHaveBeenCalledExactlyOnceWith(
				HOSTED_SITE,
				isPublic ? { access: "private" } : { access: "offline", message: expect.any(String) },
				expect.anything(),
			);
			expect([pressed("live"), pressed("private")]).toEqual(["false", String(isPublic)]);
			expect(panel().textContent).not.toContain("It is set to Live");
			done();
		},
	);

	it("says a website set to Live opens to everyone once websites can, when it is published before that", async () => {
		const { press, text, done } = await sitePanel({
			world: { publicEnabled: false, entry: { isPublic: true, domains: [], liveDeploymentId: DEPLOYMENT } },
		});
		await press("publish");
		expect(text(".surface-site-publish-idle > .surface-site-note:last-child")).toBe(
			"Click again to publish. Everyone can open it as soon as sites can go live.",
		);
		done();
	});

	it("says who can open a website while it is being published to the company only", async () => {
		const { press, text, done } = await sitePanel({
			world: { entry: { isPublic: false, domains: [], liveDeploymentId: DEPLOYMENT } },
		});
		await press("publish");
		expect(text(".surface-site-publish-idle > .surface-site-note:last-child")).toBe(
			"Click again to publish. Only the company can open it until you go live.",
		);
		await press("publish");
		expect(text(".surface-site-done-card b")).toBe("Published, not live yet");
		done();
	});

	it("takes the site offline with a message, then puts it live again and publishes the layers that are on", async () => {
		const { store, view, panel, press, text, type, field, hosting, client, done } = await sitePanel();
		await press(`open:${HERO}`);
		const input = panel().querySelector<HTMLInputElement>(".surface-drawer-input")!;
		await type(input, "Revisit the hero");
		await press("address");
		expect(store.state.drawer).toBeUndefined();
		await press("site-done");
		await press(`open:${HERO}`);
		expect(input.value).toBe("Revisit the hero");
		await press("address");
		expect(store.state.drawer).toBeUndefined();
		await press("access:offline");
		const message = field("Message for visitors")!;
		expect(message.value).toBe("We are making some changes. Back soon.");
		await type(message, "Closed for the winter.");
		expect(view.el.querySelector(".surface-site-gate p")?.textContent).toBe("Closed for the winter.");
		await type(message, "   ");
		await press("access-apply");
		expect(text(".surface-site-problem")).toBe("Write a short message for visitors.");
		expect(hosting.client.setAccess).not.toHaveBeenCalled();
		await type(message, "Closed for the winter.");
		await press("access-apply");
		expect(hosting.client.setAccess).toHaveBeenCalledWith(
			HOSTED_SITE,
			{ access: "offline", message: "Closed for the winter." },
			expect.anything(),
		);
		expect(text(".surface-site-status")).toBe("Offline");
		await press("access:live");
		expect(text(".surface-site-toggle-row span")).toBe("Also publish selected changes (2)");
		await press("also-publish");
		await press("access-apply");
		expect(hosting.client.setAccess).toHaveBeenLastCalledWith(HOSTED_SITE, { access: "live" }, expect.anything());
		expect(text(".surface-site-status")).toBe("Live for everyone");
		expect(client.approveSessionAll).toHaveBeenCalledTimes(2);
		expect(client.publishSurface).toHaveBeenCalledTimes(1);
		done();
	});

	it("connects a site the company already hosts in three steps, checks its address, and can disconnect it", async () => {
		const { panel, press, text, type, field, client, done } = await sitePanel();
		await press("address");
		expect(text(".surface-site-card b:not(:empty)")).toBeTruthy();
		await press("connect-host");
		expect(text(".surface-site-wizard-head span span")).toBe("Step 1 of 3");
		expect(panel().querySelector('[data-key="repo:thetaband/site"]')?.getAttribute("aria-pressed")).toBe("true");
		await press("wizard-next");
		expect(panel().querySelector('[data-key="provider:cloudflare"]')?.getAttribute("aria-pressed")).toBe("true");
		await type(field("Address visitors use today")!, "thetaband");
		await press("wizard-next");
		expect(text(".surface-site-problem")).toBe("Enter a valid https:// address such as https://example.com.");
		await type(field("Address visitors use today")!, "Thetaband.dk/SummerSale/");
		await press("wizard-next");
		expect(text(".surface-site-wizard-head span span")).toBe("Step 3 of 3");
		expect(panel().querySelector('[data-key="wizard-target:github_pr"]')?.getAttribute("aria-pressed")).toBe("true");
		expect([...panel().querySelectorAll(".surface-site-flow-step")].map((item) => item.textContent)).toEqual([
			"Pull request",
			"You merge",
			"Cloudflare deploys",
		]);
		await press("wizard-next");
		expect(client.connectSurfaceWebsite).toHaveBeenCalledWith({
			previous: expect.objectContaining({ repositoryKey: "thetaband/site" }),
			source: {
				repositoryKey: "thetaband/site",
				repositorySubpath: null,
				githubRepository: "thetaband/site",
				defaultBranch: "main",
			},
			externalHostUrl: "https://thetaband.dk/SummerSale",
			externalHostProvider: "cloudflare",
			publishTarget: "github_pr",
		});
		expect(client.bindSurfaceRepository).toBeUndefined();
		expect(text(".surface-site-repo b")).toBe("thetaband/site");
		expect(text(".surface-site-repo .surface-site-card-copy span")).toBe("Hosted on Cloudflare · thetaband.dk");
		await press("disconnect-host");
		expect(client.connectSurfaceWebsite).toHaveBeenLastCalledWith({
			previous: expect.objectContaining({ repositoryKey: "thetaband/site", publishTarget: "github_pr" }),
			source: null,
			externalHostUrl: null,
			externalHostProvider: null,
			publishTarget: "qorpera_edge",
		});
		expect(panel().querySelector('[data-key="connect-host"]')).not.toBeNull();
		done();
	});

	it("switches the source and hosting together and keeps a failed connection inside the guide", async () => {
		const { press, panel, text, field, type, store, client, current, view, done } = await sitePanel({
			sessions: [],
			shown: { repositoryKey: "surfaces/website", liveUrl: "https://example.qorpera.site", defaultBranch: "main" },
			repo: {
				repositoryKey: "qorpera/qorpera-website",
				sourceUrl: "https://github.com/Qorpera/Qorpera_Website",
				sourceBranch: "master",
			},
		});
		const problem = "Finish open website conversations and review their layers before switching repositories.";
		vi.mocked(client.connectSurfaceWebsite!).mockRejectedValueOnce(new Error(problem));
		await press("address");
		await press("connect-host");
		expect(text(".surface-site-choice-title b")).toBe("Qorpera/Qorpera_Website");
		await press("repo:qorpera/qorpera-website");
		await type(field("Subfolder (optional)")!, "../private");
		await press("wizard-next");
		expect(text(".surface-site-problem")).toBe("Use a relative subfolder like packages/web.");
		await type(field("Subfolder (optional)")!, "landing/");
		await press("wizard-next");
		expect(field("Address visitors use today")!.value).toBe("");
		await press("provider:vercel");
		await type(field("Address visitors use today")!, "https://qorpera.com/");
		await press("wizard-next");
		expect(text(".surface-site-flow")).toContain("GitHub receives the full commit.");
		expect(text(".surface-site-flow")).toContain("Vercel deploys");
		expect(text(".surface-site-flow")).toContain("Folder landing");
		expect(text(".surface-site-flow")).toContain("Connecting won’t publish the site or change DNS.");
		expect(text('[data-key="wizard-target:github_pr"]')).toContain("master");
		await press("wizard-next");
		expect(text(".surface-site-problem")).toBe(problem);
		expect(
			[...view.el.querySelectorAll('[role="alert"]')].filter((el) => el.textContent?.includes(problem)),
		).toHaveLength(1);
		expect(store.state.error).toBeUndefined();
		expect(current().repositoryKey).toBe("surfaces/website");
		expect(client.connectSurfaceWebsite).toHaveBeenCalledTimes(1);
		expect(client.bindSurfaceRepository).toBeUndefined();
		const moved = "This Interface has just moved to another repository. Try again.";
		vi.mocked(client.connectSurfaceWebsite!).mockRejectedValueOnce(new Error(moved));
		await press("wizard-next");
		expect(text(".surface-site-problem")).toBe(moved);
		expect(client.connectSurfaceWebsite).toHaveBeenCalledTimes(2);
		await press("wizard-next");
		expect(client.connectSurfaceWebsite).toHaveBeenLastCalledWith({
			previous: expect.objectContaining({ repositoryKey: "surfaces/website", defaultBranch: "main" }),
			source: {
				repositoryKey: "qorpera/qorpera-website",
				repositorySubpath: "landing",
				githubRepository: "Qorpera/Qorpera_Website",
				defaultBranch: "master",
			},
			publishTarget: "github_pr",
			externalHostUrl: "https://qorpera.com",
			externalHostProvider: "vercel",
		});
		expect(store.workspace(SURFACE)?.surface.repositoryKey).toBe("qorpera/qorpera-website");
		expect(text(".surface-site-repo b")).toBe("Qorpera/Qorpera_Website");
		expect(text(".surface-site-repo")).toContain("Folder landing");
		expect(panel().querySelector(".surface-site-wizard")).toBeNull();
		expect(client.publishSurface).not.toHaveBeenCalled();
		done();
	});

	it("keeps platform domains reserved and carries the current address into the GitHub guide", async () => {
		const { press, panel, text, type, field, hosting, client, done } = await sitePanel();
		await press("address");
		await press("add-domain");
		await type(field("Domain")!, "https://qorpera.com/");
		await press("add-continue");
		expect(text(".surface-site-problem")).toContain("Platform domains cannot be added");
		await press("domain-connect-host");
		await press("wizard-next");
		expect(field("Address visitors use today")!.value).toBe("https://qorpera.com");
		await press("provider:vercel");
		await press("wizard-next");
		expect(text(".surface-site-flow")).toContain("Vercel deploys");
		expect(panel().querySelector('[data-key="wizard-target:github_pr"]')?.getAttribute("aria-pressed")).toBe("true");
		expect(hosting.client.addDomain).not.toHaveBeenCalled();
		expect(client.startSurfaceSession).not.toHaveBeenCalled();
		expect(client.connectSurfaceWebsite).not.toHaveBeenCalled();
		done();
	});

	it("connects a domain behind Cloudflare's proxy with a TXT check, and one elsewhere with its CNAME alone", async () => {
		const { panel, press, type, hosting, done } = await sitePanel();
		await press("address");
		await press("add-domain");
		const input = panel().querySelector<HTMLInputElement>(".surface-site-pending input")!;
		await type(input, "shop.thetaband.dk");
		await press("add-continue");
		await press("dns-cloudflare");
		expect(panel().querySelector('[data-key="proxy"]')?.getAttribute("aria-checked")).toBe("true");
		expect(panel().querySelector('[data-key="cf-auto"]')).toBeNull();
		await press("cf-manual");
		expect(hosting.client.addDomain).toHaveBeenCalledWith(
			HOSTED_SITE,
			"shop.thetaband.dk",
			false,
			expect.anything(),
			{
				proxied: true,
			},
		);
		const records = () =>
			[...panel().querySelectorAll(".surface-site-record")].map((record) =>
				[...record.querySelectorAll("b, .surface-site-proxy")].map((part) => part.textContent),
			);
		expect(records()).toEqual([
			["CNAME", "Proxied", "shop", "edge.qorpera.com"],
			["TXT", "", "_qorpera.shop", "qorpera-verify=9f3a1c"],
		]);
		await press("check-now");
		expect(hosting.client.recheckDomain).toHaveBeenCalledTimes(1);
		await press("add-cancel");
		const pending = panel().querySelector<HTMLElement>('[data-key="domain:shop.thetaband.dk"]')!;
		expect(pending.textContent).toBe("shop.thetaband.dkWaiting for the DNS recordsPending");

		await press("add-domain");
		await type(panel().querySelector<HTMLInputElement>(".surface-site-pending input")!, "www.thetaband.dk");
		await press("add-continue");
		await press("dns-elsewhere");
		expect(hosting.client.addDomain).toHaveBeenLastCalledWith(
			HOSTED_SITE,
			"www.thetaband.dk",
			false,
			expect.anything(),
			{
				proxied: false,
			},
		);
		expect(records()).toEqual([["CNAME", "", "www", "edge.qorpera.com"]]);
		done();
	});

	it("saves a Cloudflare token and asks an agent to add the records through the connector", async () => {
		const connect = vi.fn(async () => undefined);
		const { panel, press, type, hosting, client, done } = await sitePanel({
			cloudflare: { connected: async () => false, connect },
		});
		await press("address");
		await press("add-domain");
		await type(panel().querySelector<HTMLInputElement>(".surface-site-pending input")!, "shop.thetaband.dk");
		await press("add-continue");
		await press("dns-cloudflare");
		const auto = () => panel().querySelector<HTMLButtonElement>('[data-key="cf-auto"]')!;
		expect(auto().textContent).toBe("Connect and add");
		expect(auto().disabled).toBe(true);
		const token = panel().querySelector<HTMLInputElement>('input[type="password"]')!;
		token.value = "cf-token-123";
		token.dispatchEvent(new Event("input", { bubbles: true }));
		expect(auto().disabled).toBe(true);
		await press("cf-grant");
		expect(auto().disabled).toBe(false);
		await press("cf-auto");
		expect(connect).toHaveBeenCalledWith("cf-token-123", expect.anything());
		expect(hosting.client.addDomain).toHaveBeenCalledWith(
			HOSTED_SITE,
			"shop.thetaband.dk",
			false,
			expect.anything(),
			{
				proxied: true,
			},
		);
		const prompt = vi.mocked(client.startSurfaceSession).mock.calls[0]?.[1] ?? "";
		expect(token.value).toBe("");
		expect(prompt).not.toContain("cf-token-123");
		expect(prompt).toContain("CNAME shop.thetaband.dk -> edge.qorpera.com (proxied)");
		expect(prompt).toContain("TXT _qorpera.shop.thetaband.dk -> qorpera-verify=9f3a1c");
		expect([...panel().querySelectorAll(".surface-site-step")].map((step) => step.textContent)).toEqual([
			"Add CNAME shop to edge.qorpera.com, proxied",
			"Add TXT _qorpera.shop to prove it is yours",
			"Issue HTTPS for shop.thetaband.dk",
		]);
		done();
	});

	it("keeps the DNS instructions available if the Cloudflare agent cannot start", async () => {
		const { panel, press, type, client, done } = await sitePanel({
			cloudflare: { connected: async () => true, connect: vi.fn() },
		});
		vi.mocked(client.startSurfaceSession).mockRejectedValueOnce(new Error("Unavailable"));
		await press("address");
		await press("add-domain");
		await type(panel().querySelector<HTMLInputElement>(".surface-site-pending input")!, "shop.thetaband.dk");
		await press("add-continue");
		await press("dns-cloudflare");
		expect(panel().querySelector('[data-key="cf-grant"]')).toBeNull();
		await press("cf-auto");
		expect(panel().querySelectorAll(".surface-site-record")).toHaveLength(2);
		expect(panel().textContent).toContain("Add them yourself instead.");
		done();
	});

	it("ticks no Cloudflare step while the session waits for Claude, and says what it waits for", async () => {
		const sessions: SurfaceSession[] = [];
		const { store, panel, press, type, client, settle, text, done } = await sitePanel({
			sessions,
			cloudflare: { connected: async () => true, connect: vi.fn() },
		});
		const setup = (state: "queued" | "ready", claude?: string) =>
			({
				...session([], { id: "33333333-3333-4333-8333-3333333333b1", title: "Cloudflare DNS", state }),
				...(claude ? { claude: { own: true, state: claude, resetsAt: null, ownerName: "Me" } } : {}),
			}) as SurfaceSession;
		const show = async (next: SurfaceSession) => {
			sessions.splice(0, sessions.length, next);
			await store.refreshWorkspace(SURFACE);
			await settle();
		};
		vi.mocked(client.startSurfaceSession).mockImplementationOnce(async () => {
			sessions.push(setup("queued", "slots"));
			return sessions[0]!;
		});
		await press("address");
		await press("add-domain");
		await type(panel().querySelector<HTMLInputElement>(".surface-site-pending input")!, "shop.thetaband.dk");
		await press("add-continue");
		await press("dns-cloudflare");
		await press("cf-auto");
		const steps = () => [...panel().querySelectorAll(".surface-site-step")].map((step) => step.className);
		const plain = "surface-site-step";
		expect(steps()).toEqual([plain, plain, plain]);
		expect(text(".surface-site-pending .surface-site-note")).toBe(
			"Your Claude login is busy with other work. Work here starts when there is room.",
		);
		expect(panel().querySelector('[data-key="cf-show-records"]')).not.toBeNull();

		await show(setup("queued", "ok"));
		expect(steps()).toEqual([`${plain} is-doing`, plain, plain]);
		expect(text(".surface-site-pending .surface-site-note")).toBeNull();
		await show(setup("queued"));
		expect(steps()).toEqual([`${plain} is-doing`, plain, plain]);
		await show(setup("ready"));
		expect(steps()).toEqual([`${plain} is-done`, `${plain} is-doing`, plain]);
		done();
	});

	it("says Waiting on a layer whose session waits for Claude", async () => {
		const waiting = {
			...session([], { id: BADGES, title: "Membership badges", state: "running" }),
			claude: { own: true, state: "used_up", resetsAt: null, ownerName: "Me" },
		} as SurfaceSession;
		const { panel, done } = await sitePanel({ sessions: [waiting] });
		expect(panel().querySelector(`[data-key="open:${BADGES}"] .surface-site-layer-copy > span`)?.textContent).toBe(
			"Waiting",
		);
		done();
	});

	it("says why the Cloudflare agent cannot start when the member's Claude login cannot pay", async () => {
		const { panel, press, type, client, done } = await sitePanel({
			cloudflare: { connected: async () => true, connect: vi.fn() },
		});
		vi.mocked(client.startSurfaceSession).mockRejectedValueOnce(new CloudSurfacesError("Server words", "QRC04"));
		await press("address");
		await press("add-domain");
		await type(panel().querySelector<HTMLInputElement>(".surface-site-pending input")!, "shop.thetaband.dk");
		await press("add-continue");
		await press("dns-cloudflare");
		await press("cf-auto");
		expect(panel().querySelectorAll(".surface-site-record")).toHaveLength(2);
		expect(panel().textContent).toContain(
			"Your Claude login can't pay for this right now. Sign in to Claude in Settings → AI subscriptions, then try again.",
		);
		expect(panel().textContent).not.toContain("Server words");
		done();
	});

	it("lists a proxied apex domain's routing as a CNAME Cloudflare flattens, and a plain apex's as A records with TXT", () => {
		const state = {
			hostsDomain: "qorpera.site",
			hostsEnabled: true,
			publicEnabled: true,
			domainsEnabled: true,
			edgeIpv4: "203.0.113.7",
			edgeIpv6: null,
			edgeCnameTarget: "edge.qorpera.com",
			sites: new Map(),
		};
		expect(
			siteDomainRecords(state, siteDomain("thetaband.dk", "pending_dns", { isApex: true, proxied: true })).map(
				(record) => record.type,
			),
		).toEqual(["CNAME", "TXT"]);
		expect(
			siteDomainRecords(state, siteDomain("thetaband.dk", "pending_dns", { isApex: true, proxied: false })).map(
				(record) => record.type,
			),
		).toEqual(["A", "TXT"]);
	});
});
