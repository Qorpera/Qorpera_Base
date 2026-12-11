// @vitest-environment jsdom
import type { SetSurfaceExternalHostInput } from "@qorpera/cloud-client/surfaces";
import type { SurfaceExternalHostProvider, SurfacePublishTarget } from "@qorpera/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SurfaceAddress } from "../src/app/views/surface-address-sheet.ts";
import { openPublishSheet } from "../src/app/views/surface-publish-sheet.ts";
import { SurfaceSessionDrawer } from "../src/app/views/surface-session-drawer.ts";
import { SurfaceView } from "../src/app/views/surface-view.ts";
import { h } from "../src/ui/dom.ts";
import type { GitHubAutosyncCardWatch } from "../src/ui/github-autosync-card.ts";
import { settle } from "./fixtures.ts";
import {
	fakeClient,
	fakeSiteHosting,
	HOSTED_SITE,
	SURFACE,
	session,
	storeWith,
	summary,
	workspace,
} from "./surface-fixtures.ts";

afterEach(() => {
	document.body.replaceChildren();
	vi.restoreAllMocks();
});

describe("external host and Cloudflare website UX", () => {
	it("shows external host pipeline, switches publish target, saves external URL, and submits Cloudflare proxied domain", async () => {
		const container = h("div", { class: "surface-canvas" });
		document.body.append(container);
		const ac = new AbortController();
		const hosting = fakeSiteHosting({
			entry: { slug: "qorpera-web", isPublic: false, domains: [] },
			grantedPlatformDomains: ["qorpera.com"],
		});
		const saved: SetSurfaceExternalHostInput[] = [];
		let ext: {
			externalHostUrl: string | null;
			externalHostProvider: SurfaceExternalHostProvider | null;
			publishTarget: SurfacePublishTarget;
		} = {
			externalHostUrl: "https://qorpera.com",
			externalHostProvider: "cloudflare",
			publishTarget: "github_pr",
		};
		const address = new SurfaceAddress({
			container,
			canManage: () => true,
			changed: () => {
				const shown = container.querySelector(".surface-pill-address");
				const next = address.button();
				if (shown && next) shown.replaceWith(next);
			},
			signal: ac.signal,
			externalHost: () => ({
				...ext,
				repositoryKey: "Qorpera/Qorpera_Website",
				defaultBranch: "main",
				save: async (input) => {
					saved.push(input);
					ext = {
						externalHostUrl: input.externalHostUrl ?? null,
						externalHostProvider: input.externalHostProvider ?? null,
						publishTarget: input.publishTarget ?? "qorpera_edge",
					};
					return true;
				},
			}),
		});
		const target = { siteId: HOSTED_SITE, client: hosting.client };
		address.sync(true, target, "https://qorpera.com");
		container.prepend(address.button()!);
		await settle();

		expect(address.mark()).toBe("live");
		expect(address.name()).toBe("qorpera.com");

		address.open();
		await settle();
		const sheet = container.querySelector<HTMLElement>(".surface-address-sheet")!;
		expect(sheet.querySelector(".surface-address-pipeline")?.textContent).toContain("Qorpera_Website");
		expect(sheet.querySelector(".surface-address-pipeline")?.textContent).toContain("qorpera.com");
		expect(sheet.querySelector<HTMLAnchorElement>('[data-key="open"]')?.href).toBe("https://qorpera.com/");

		sheet.querySelector<HTMLButtonElement>('[data-key="publish-target:github_push"]')!.click();
		await settle();
		expect(saved.at(-1)).toEqual({
			externalHostUrl: "https://qorpera.com",
			externalHostProvider: "cloudflare",
			publishTarget: "github_push",
		});

		sheet.querySelector<HTMLButtonElement>('[data-key="external-host"]')!.click();
		const urlField = sheet.querySelector<HTMLInputElement>('[data-key="external-url"]')!;
		const providerField = sheet.querySelector<HTMLSelectElement>('[data-key="external-provider"]')!;
		urlField.value = "https://docs.qorpera.com";
		providerField.value = "vercel";
		sheet.querySelector("form")!.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }));
		await settle();
		expect(saved.at(-1)).toEqual({
			externalHostUrl: "https://docs.qorpera.com",
			externalHostProvider: "vercel",
			publishTarget: "github_push",
		});
		expect(address.name()).toBe("docs.qorpera.com");

		sheet.querySelector<HTMLButtonElement>('[data-key="add"]')!.click();
		const domainField = sheet.querySelector<HTMLInputElement>(".surface-address-input")!;
		const proxiedBox = sheet.querySelector<HTMLInputElement>('[data-key="domain-proxied"]')!;
		domainField.value = "qorpera.com";
		proxiedBox.checked = true;
		sheet.querySelector("form")!.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }));
		await settle();
		expect(hosting.client.addDomain).toHaveBeenCalledWith(HOSTED_SITE, "qorpera.com", true, expect.any(AbortSignal), {
			proxied: true,
		});
		expect(sheet.textContent).toContain("Cloudflare proxy enabled");

		ac.abort();
	});

	it("shows external host route and PR/push CTA in the publish confirmation dialog", async () => {
		const dialogProto = HTMLDialogElement.prototype;
		dialogProto.showModal ??= function (this: HTMLDialogElement) {
			this.open = true;
		};
		dialogProto.close ??= function (this: HTMLDialogElement) {
			this.open = false;
			this.dispatchEvent(new Event("close"));
		};
		const externalSurface = summary({
			title: "Qorpera Website",
			liveUrl: null,
			externalHostUrl: "https://qorpera.com",
			externalHostProvider: "cloudflare",
			publishTarget: "github_pr",
			defaultBranch: "main",
			hasUnpublishedChanges: true,
			unpublishedChangeCount: 1,
		});
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [externalSurface]),
			getSurfaceWorkspace: vi.fn(async () => workspace([], { surface: externalSurface })),
		});
		const store = storeWith(client);
		await store.load();
		const dialog = openPublishSheet(store, externalSurface);
		expect(document.querySelector(".surface-publish-heading p")?.textContent).toBe("Qorpera Website · qorpera.com");
		expect(document.querySelector(".surface-publish-route")?.textContent).toContain("GitHub PR (main) → qorpera.com");
		expect(document.querySelector('[data-act="confirm-publish"]')?.textContent).toBe("Open GitHub PR");
		dialog.close();
		store.dispose();
	});

	it("renders GitHub PR pill in session list and clickable PR link in focused drawer header", async () => {
		const prSession = session(["staged"], {
			externalPr: {
				number: 42,
				url: "https://github.com/Qorpera/Qorpera_Website/pull/42",
				state: "open",
				headBranch: "qorpera/hero",
				baseBranch: "main",
			},
		});
		const surf = summary();
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [surf]),
			getSurfaceWorkspace: vi.fn(async () => workspace([prSession], { surface: surf })),
		});
		const store = storeWith(client);
		await store.load();
		await store.openSurface(surf.slug);
		const ac = new AbortController();
		const drawer = new SurfaceSessionDrawer(store, ac.signal);
		document.body.append(drawer.el);
		drawer.update(surf);
		expect(drawer.el.querySelector(".surface-session-row-pr")?.textContent).toBe("PR #42");

		store.openDrawer(surf.id, prSession.id);
		drawer.update(surf);
		const link = drawer.el.querySelector<HTMLAnchorElement>(".surface-drawer-pr-link");
		expect(link?.textContent).toBe("PR #42");
		expect(link?.href).toBe("https://github.com/Qorpera/Qorpera_Website/pull/42");
		ac.abort();
		store.dispose();
	});

	it("treats externalHostUrl as live in SurfaceView and renders the GitHub auto-sync strip", async () => {
		const surf = summary({
			liveUrl: null,
			externalHostUrl: "https://qorpera.com",
			externalHostProvider: "cloudflare",
			publishTarget: "github_pr",
			unpublishedChangeCount: 1,
			hasUnpublishedChanges: true,
		});
		const client = fakeClient({
			listSurfaces: vi.fn(async () => [surf]),
			getSurfaceWorkspace: vi.fn(async () => workspace([], { surface: surf })),
		});
		const store = storeWith(client);
		await store.load();
		const watch: GitHubAutosyncCardWatch = {
			status: {
				canManage: true,
				connected: true,
				repos: [
					{
						github: "Qorpera/Qorpera_Website",
						owner: "company",
						name: "qorpera-website",
						state: "on",
						refusal: null,
						answeredAt: "2026-12-11T10:00:00.000Z",
						lastPushAt: null,
						pullWaiting: false,
						lastPull: null,
						pieces: [{ id: SURFACE, title: "Website", icon: "globe" }],
					},
				],
			},
			busy: undefined,
			error: undefined,
			subscribe: () => () => undefined,
			turnOn: vi.fn(async () => undefined),
			turnOff: vi.fn(async () => undefined),
			connect: vi.fn(async () => undefined),
		};
		const view = new SurfaceView(
			{
				store,
				mount: () => undefined,
				openMigration: () => undefined,
				isSiteLive: () => false,
				githubAutosync: () => watch,
				managesSites: () => true,
			},
			"website",
		);
		document.body.append(view.el);
		await settle();
		view.update();

		expect(view.el.querySelector(".surface-pill-address")?.textContent).toBe("qorpera.com");
		expect(view.el.querySelector(".surface-pill-address")?.classList.contains("is-live")).toBe(true);
		expect(view.el.querySelectorAll('.surface-pill [data-act="mode"]')).toHaveLength(2);
		expect(view.el.querySelector<HTMLElement>(".surface-sync-bar")?.hidden).toBe(false);
		expect(view.el.querySelector(".surface-sync-bar")?.textContent).toContain("Syncs from GitHub");

		view.dispose();
		store.dispose();
	});
});
