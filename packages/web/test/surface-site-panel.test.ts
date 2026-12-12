// @vitest-environment jsdom
import type { CompanyCodeRepositorySummary, SurfaceSession, SurfaceSummary } from "@qorpera/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { shownSessionIds, surfaceLayers } from "../src/app/surfaces-store.ts";
import { SITE_PANEL_ARM_MS, siteDomainRecords } from "../src/app/views/surface-site-panel.ts";
import { SurfaceView } from "../src/app/views/surface-view.ts";
import type { SiteAccessChange } from "../src/cloud/site-hosting.ts";
import { setLanguagePreference } from "../src/ui/preferences.ts";
import { deferred } from "./fixtures.ts";
import {
	change,
	fakeClient,
	fakeSiteHosting,
	HOSTED_SITE,
	type HostingWorld,
	SURFACE,
	session,
	siteDomain,
	storeWith,
	summary,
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

interface Setup {
	readonly shown?: Partial<SurfaceSummary>;
	readonly world?: Partial<HostingWorld>;
	readonly cloudflare?: { connected: () => Promise<boolean>; connect: (token: string) => Promise<void> };
	readonly setAccess?: (siteId: string, change: SiteAccessChange) => Promise<unknown>;
}

async function sitePanel(setup: Setup = {}) {
	let current = summary(setup.shown);
	const recentHistory: SurfaceSession[] = [];
	let sessions: SurfaceSession[] = [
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
		},
	];
	const client = fakeClient({
		listSurfaces: vi.fn(async () => [current]),
		getSurfaceWorkspace: vi.fn(async () =>
			workspace(sessions, { surface: current, recentHistory: [...recentHistory] }),
		),
		setPreviewSelection: vi.fn(async () => workspace([]).previewState),
		approveSessionAll: vi.fn(async (id: string) => {
			const before = sessions.find((item) => item.id === id)!;
			const merged = layer(id, before.title, before.changes[0]!.id, "merged");
			recentHistory.push(merged);
			sessions = sessions.filter((item) => item.id !== id);
			current = { ...current, unpublishedChangeCount: current.unpublishedChangeCount + 1 };
			return merged;
		}),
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
		setSurfaceExternalHost: vi.fn(async (_id: string, input) => {
			current = { ...current, ...input };
			return current;
		}),
		listCompanyCodeRepositories: vi.fn(async () => repos),
		startSurfaceSession: vi.fn(async (_id: string, prompt: string) =>
			session([], { id: "33333333-3333-4333-8333-3333333333b1", title: "Cloudflare DNS", prompt, state: "running" }),
		),
	});
	const store = storeWith(client);
	await store.load();
	const hosting = fakeSiteHosting({ entry: { slug: "thetaband", isPublic: true, domains: [] }, ...setup.world });
	if (setup.setAccess) hosting.client.setAccess.mockImplementation(setup.setAccess as never);
	const view = new SurfaceView(
		{
			store,
			mount: () => undefined,
			openMigration: () => undefined,
			isSiteLive: () => true,
			siteHosting: () => ({ siteId: HOSTED_SITE, client: hosting.client }),
			managesSites: () => true,
			canWrite: () => true,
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
	vi.useRealTimers();
	document.body.replaceChildren();
});

describe("layers on a website", () => {
	it("shows every finished layer on, and only marks the website layered when its view asks", () => {
		const shown = workspace([
			layer(HERO, "New hero headline", HERO_CHANGE),
			layer(SUMMIT, "Summit plan stands out", SUMMIT_CHANGE),
			session([], { id: BADGES, state: "running", changes: [] }),
		]);
		const layers = surfaceLayers({ layersOff: { [SUMMIT]: true } }, shown);
		expect(layers.map((item) => [item.session.id, item.ready, item.on])).toEqual([
			[HERO, true, true],
			[SUMMIT, true, false],
			[BADGES, false, false],
		]);
		expect([
			...shownSessionIds({ drawer: undefined, variantPick: {}, layersOff: { [SUMMIT]: true }, layered: {} }, shown),
		]).toEqual([]);
		expect([
			...shownSessionIds(
				{ drawer: undefined, variantPick: {}, layersOff: { [SUMMIT]: true }, layered: { [SURFACE]: true } },
				shown,
			),
		]).toEqual([HERO]);
	});
});

describe("the website site panel", () => {
	setLanguagePreference("en");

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
		expect(text(".surface-site-layers-head span")).toBe("2 of 2 on");
		expect(panel().querySelector(".surface-site-ask .surface-composer")).not.toBeNull();
		expect(vi.mocked(client.setPreviewSelection).mock.calls.at(-1)?.[1].toggledChangeIds).toEqual(
			expect.arrayContaining([HERO_CHANGE, SUMMIT_CHANGE]),
		);
		done();
	});

	it("asks twice before publishing, cancels on a layer switch or after four seconds, and keeps the note's line", async () => {
		const { panel, press, text, client, done } = await sitePanel();
		const button = () => panel().querySelector<HTMLButtonElement>('[data-key="publish"]')!;
		expect(button().textContent).toBe("Publish 2 layers");
		expect(panel().querySelector(".surface-site-publish-idle > .surface-site-note")?.textContent).toBe("");
		await press("publish");
		expect(button().textContent).toBe("Confirm: publish 2 layers");
		expect(button().classList.contains("is-armed")).toBe(true);
		expect(text(".surface-site-publish-idle > .surface-site-note")).toBe(
			"Click again to put them live on thetaband.dk.",
		);
		await press(`layer:${SUMMIT}`);
		expect(button().textContent).toBe("Publish 1 layer");
		expect(panel().querySelector(`[data-key="layer:${SUMMIT}"]`)?.getAttribute("aria-checked")).toBe("false");
		expect(vi.mocked(client.setPreviewSelection).mock.calls.at(-1)?.[1].toggledChangeIds).toEqual([HERO_CHANGE]);
		vi.useFakeTimers();
		button().click();
		expect(button().textContent).toBe("Confirm: publish 1 layer");
		vi.advanceTimersByTime(SITE_PANEL_ARM_MS);
		expect(button().textContent).toBe("Publish 1 layer");
		vi.useRealTimers();
		expect(client.approveSessionAll).not.toHaveBeenCalled();
		await press(`layer:${HERO}`);
		expect(button().disabled).toBe(true);
		expect(button().textContent).toBe("Turn on a layer to publish");
		expect(text(".surface-site-publish-idle > .surface-site-note")).toBe(
			"Only you can see layers until you publish.",
		);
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
		expect(steps).toEqual(["build", "review", "ship", "done"]);
		expect(text(".surface-site-done-card b")).toBe("Live on thetaband.dk");
		expect(text(".surface-site-done-card span span")).toBe("Shipped 2 layers just now");
		expect(panel().querySelector(".surface-site-done-card button")).toBeNull();
		expect(view.el.querySelector(".surface-toast")?.textContent ?? "").not.toContain("Undo");
		done();
	});

	it("keeps all layers together when the old site had auto-publish on approval", async () => {
		const { press, panel, client, done } = await sitePanel({ shown: { autoPublish: true } });
		await press("publish");
		expect(panel().textContent).toContain("Publishing layers turns off auto-publish on approval.");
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
		expect(panel().querySelector('[data-key="publish"]')?.textContent).toBe("Confirm: publish 2 layers");
		expect(client.publishSurface).not.toHaveBeenCalled();
		done();
	});

	it("links to the external live site and reports the real PR number", async () => {
		const { press, panel, text, client, done } = await sitePanel({
			shown: { externalHostUrl: "https://thetaband.dk", publishTarget: "github_pr" },
		});
		const live = panel().querySelector<HTMLAnchorElement>('a[data-key="show-live"]')!;
		expect(live.href).toBe("https://thetaband.dk/");
		expect(live.rel).toBe("noopener noreferrer");
		await press("publish");
		expect(panel().querySelector('[data-key="publish"]')?.textContent).toBe("Confirm: open a PR with 2 layers");
		expect(client.publishSurface).not.toHaveBeenCalled();
		await press("publish");
		expect(text(".surface-site-done-card b")).toBe("Pull request #42 opened");
		done();
	});

	it("stops when review cannot verify the selected changes and lets the user retry the merged changes", async () => {
		const { press, panel, text, client, done, current } = await sitePanel();
		vi.mocked(client.getSurfaceWorkspace).mockImplementation(async () => workspace([], { surface: current() }));
		await press("publish");
		await press("publish");
		expect(client.publishSurface).not.toHaveBeenCalled();
		expect(text(".surface-site-note.is-problem")).toContain("Review them");
		expect(panel().querySelector('[data-key="publish"]')?.textContent).toBe("Publish merged changes");
		await press("publish");
		await press("publish");
		expect(client.publishSurface).toHaveBeenCalledTimes(1);
		expect(client.approveSessionAll).toHaveBeenCalledTimes(2);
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
		vi.mocked(client.getSurfaceWorkspace).mockImplementation(async () =>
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
		const { panel, press, text, done } = await sitePanel({
			shown: {
				externalHostUrl: "https://thetaband.dk",
				externalHostProvider: "cloudflare",
				publishTarget: "github_pr",
			},
		});
		expect(text(".surface-site-status")).toBe("Live on Cloudflare");
		expect(panel().querySelector('[data-key="publish"]')?.textContent).toBe("Open a PR with 2 layers");
		await press("address");
		expect(panel().querySelector('[data-key^="access:"]')).toBeNull();
		expect(text(".surface-site-card b")).toBe("Cloudflare serves thetaband.dk");
		expect(panel().querySelector('[data-key="target:github_pr"]')?.getAttribute("aria-pressed")).toBe("true");
		const domains = [...panel().querySelectorAll(".surface-site-domain")].map((row) => row.textContent);
		expect(domains[0]).toBe("thetaband.dkPointed at Cloudflare, managed thereOn Cloudflare");
		await press("target:github_push");
		await press("site-done");
		expect(panel().querySelector('[data-key="publish"]')?.textContent).toBe("Push 2 layers");
		done();
	});

	it("stages a password, shows visitors' gate on the page, and applies it", async () => {
		const answer = deferred<unknown>();
		const { view, panel, press, text, hosting, store, settle, field, type, done } = await sitePanel({
			setAccess: async (siteId, change) => {
				await answer.promise;
				return { siteId, access: change.access, isPublic: change.access === "live", offlineMessage: null };
			},
		});
		await press("address");
		expect(panel().querySelector('[data-key="access:live"]')?.getAttribute("aria-pressed")).toBe("true");
		await press("access:password");
		expect(text(".surface-site-pending b")).toBe("Put thetaband.dk behind a password");
		const gate = view.el.querySelector<HTMLElement>(".surface-site-gate")!;
		expect(gate.hidden).toBe(false);
		expect(gate.querySelector("h2")?.textContent).toBe("This site is password protected");
		expect(gate.querySelector(".surface-site-gate-foot")?.textContent).toBe(
			"Preview: what visitors get once you confirm",
		);
		await press("access-apply");
		expect(hosting.client.setAccess).not.toHaveBeenCalled();
		const password = field("Password for visitors")!;
		expect(password.type).toBe("password");
		await type(password, "different-password");
		await press("access-apply");
		expect(text(".surface-site-status")).toBe("Updating…");
		expect(hosting.client.setAccess).toHaveBeenCalledWith(
			HOSTED_SITE,
			{ access: "password", password: "different-password" },
			expect.anything(),
		);
		answer.resolve(undefined);
		await settle();
		expect(text(".surface-site-status")).toBe("Password protected");
		expect(text(".surface-site-ok")).toBe("thetaband.dk is behind a password");
		expect(password.value).toBe("");
		expect(text(".surface-site-secret b")).toBe("••••••••");
		expect(panel().textContent).not.toContain("different-password");
		expect(gate.hidden).toBe(true);
		await press("site-done");
		store.setMode("live");
		await settle();
		expect(gate.hidden).toBe(false);
		expect(gate.querySelector(".surface-site-gate-foot")?.textContent).toBe(
			"What visitors see while the site is password protected",
		);
		done();
	});

	it("takes the site offline with a message, then puts it live again and publishes the layers that are on", async () => {
		const { view, press, text, type, field, hosting, client, done } = await sitePanel();
		await press("address");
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
		expect(text(".surface-site-toggle-row span")).toBe("Also publish the 2 layers that are on");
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
		expect(client.setSurfaceExternalHost).toHaveBeenCalledWith(SURFACE, {
			externalHostUrl: "https://thetaband.dk/SummerSale",
			externalHostProvider: "cloudflare",
			publishTarget: "github_pr",
		});
		expect(client.bindSurfaceRepository).toBeUndefined();
		expect(text(".surface-site-repo b")).toBe("thetaband/site");
		expect(text(".surface-site-repo .surface-site-card-copy span")).toBe("Hosted on Cloudflare · thetaband.dk");
		await press("disconnect-host");
		expect(client.setSurfaceExternalHost).toHaveBeenLastCalledWith(SURFACE, {
			externalHostUrl: null,
			externalHostProvider: null,
			publishTarget: "qorpera_edge",
		});
		expect(panel().querySelector('[data-key="connect-host"]')).not.toBeNull();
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
