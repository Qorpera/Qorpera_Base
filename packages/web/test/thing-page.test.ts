// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { CompanyController } from "../src/app/company.ts";
import { ThingPage } from "../src/app/views/thing-page.ts";
import { fixture, profileA, team, userA } from "./fixtures.ts";
import {
	CHANGES,
	fakeClient,
	fakeSiteHosting,
	HOSTED_SITE,
	previewFrame,
	session,
	storeWith,
	summary,
	workspace,
} from "./surface-fixtures.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const clean of cleanup.splice(0).reverse()) clean();
	document.body.replaceChildren();
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

async function opened(
	surface = summary(),
	manage = true,
	space = workspace([], { surface }),
	files: readonly string[] = ["CLAUDE.md"],
) {
	const { api } = fixture();
	const company = new CompanyController(api, profileA, userA.id);
	company.store.set({ loading: false, team });
	const setAutoPublish = vi.fn(async (_id: string, enabled: boolean) => summary({ ...surface, autoPublish: enabled }));
	const store = storeWith(
		fakeClient({
			listSurfaces: vi.fn(async () => [surface]),
			getSurfaceWorkspace: vi.fn(async () => space),
			setPreviewSelection: vi.fn(async () => space.previewState),
			setSurfaceAutoPublish: setAutoPublish,
		}),
		{ signal: company.signal },
	);
	await store.load();
	const hosting = fakeSiteHosting();
	const putLive = vi.fn(async () => undefined);
	const history = vi.fn(async () => ({
		publishedAt: "2027-01-04T11:00:00.000Z",
		pieces: [
			{
				changeId: HOSTED_SITE,
				sessionId: HOSTED_SITE,
				title: "A booking button",
				liveAt: "2027-01-04T10:50:00.000Z",
				gone: { at: "2027-01-04T11:00:00.000Z", byUserId: userA.id },
				decided: {
					how: "yes" as const,
					byUserId: userA.id,
					at: "2027-01-04T10:49:00.000Z",
					takenBack: { byUserId: userA.id, at: "2027-01-04T10:58:00.000Z" },
				},
			},
			{
				changeId: HOSTED_SITE,
				sessionId: HOSTED_SITE,
				title: "Prices",
				liveAt: "2027-01-03T18:59:00.000Z",
				gone: null,
				decided: { how: "nobody" as const, byUserId: null, at: null },
			},
		],
	}));
	const ownInstructions = {
		read: vi.fn(async (surfaceId: string) => ({
			surfaceId,
			rule: "follows" as const,
			files,
			seenAt: null,
			fromGitHub: false,
			sharedWith: [],
			changedAt: null,
			changedBy: null,
		})),
		follow: vi.fn(),
		mayWrite: () => true,
		mayManage: () => manage,
		own: () => false,
	};
	const page = new ThingPage(company, surface.slug, {
		ownInstructions,
		store,
		mount: () => undefined,
		address: () => undefined,
		siteHosting: () => ({ siteId: HOSTED_SITE, client: hosting.client }),
		managesSites: () => manage,
		putLive,
		history,
	});
	document.body.append(page.el);
	cleanup.push(() => {
		page.dispose();
		store.dispose();
		company.stop();
	});
	await settle();
	page.update();
	const press = () => page.el.querySelector<HTMLButtonElement>(".thing-page-more");
	const sheet = () => page.el.querySelector<HTMLElement>(".surface-address-sheet")!;
	return { page, press, sheet, putLive, setAutoPublish, ...hosting };
}

describe("the page of a thing", () => {
	it("says beside the agents that work on it what they follow of its own code, also before it has an address", async () => {
		const { page } = await opened(summary({ sourceKind: "code_repo", liveUrl: null }));
		const side = page.el.querySelector(".thing-page-side")!;
		expect(side.querySelector(".own-instructions button")?.textContent).toBe(
			"Agents also follow instructions in the code",
		);
		const plain = await opened(summary({ sourceKind: "folder" }));
		expect(plain.page.el.querySelector<HTMLElement>(".own-instructions")?.hidden).toBe(true);
	});

	it("keeps the switch in the settings as long as no file was read, and never in both places", async () => {
		const stands = (page: ThingPage) =>
			[".thing-page-side", ".surface-address-sheet"].map((place) => {
				const row = page.el.querySelector<HTMLElement>(`${place} .own-instructions`);
				return row !== null && !row.hidden;
			});
		for (const [files, places] of [
			[[], [false, true]],
			[["CLAUDE.md"], [true, false]],
		] as const) {
			const surface = summary({ sourceKind: "code_repo" });
			const { page, press } = await opened(surface, true, workspace([], { surface }), files);
			press()!.click();
			await settle();
			expect(stands(page)).toEqual(places);
		}
	});

	it("opens its address where it stands, and leads nowhere else for it", async () => {
		const { page, press, sheet } = await opened();
		expect([sheet().hidden, press()!.textContent]).toEqual([true, "Address and settings"]);
		press()!.click();
		await settle();
		expect([sheet().hidden, press()!.getAttribute("aria-expanded")]).toEqual([false, "true"]);
		expect([...sheet().querySelectorAll(".surface-address-row-label")].map((row) => row.textContent)).toContain(
			"Goes live as soon as you have said yes",
		);
		expect(sheet().textContent).not.toMatch(/Environment & secrets|Code source/);
		expect([...page.el.querySelectorAll("a")].map((link) => link.getAttribute("href"))).not.toContain(
			expect.stringContaining("/surface/"),
		);
		press()!.click();
		expect([sheet().hidden, press()!.getAttribute("aria-expanded")]).toEqual([true, "false"]);
	});

	it("puts what has its yes live before the site is open to everybody, and leaves the switch as it is", async () => {
		const { press, sheet, putLive, setAutoPublish, client } = await opened(summary({ unpublishedChangeCount: 1 }));
		press()!.click();
		await settle();
		sheet().querySelector<HTMLButtonElement>(".surface-address-go")!.click();
		sheet().querySelector<HTMLButtonElement>(".surface-address-go")!.click();
		for (let turn = 0; turn < 6; turn++) await settle();
		expect(putLive).toHaveBeenCalledOnce();
		expect(client.setPublic).toHaveBeenCalledOnce();
		expect(putLive.mock.invocationCallOrder[0]).toBeLessThan(
			vi.mocked(client.setPublic).mock.invocationCallOrder[0]!,
		);
		expect(setAutoPublish).not.toHaveBeenCalled();
	});

	it("does not open the site to everybody when that did not go live", async () => {
		const { press, sheet, putLive, client } = await opened(summary({ unpublishedChangeCount: 1 }));
		putLive.mockResolvedValueOnce("It did not go." as unknown as undefined);
		press()!.click();
		await settle();
		sheet().querySelector<HTMLButtonElement>(".surface-address-go")!.click();
		sheet().querySelector<HTMLButtonElement>(".surface-address-go")!.click();
		for (let turn = 0; turn < 6; turn++) await settle();
		expect(client.setPublic).not.toHaveBeenCalled();
	});

	it("says of every piece when it went live, who decided, and who took it back", async () => {
		const { page } = await opened();
		await settle();
		const lines = [...page.el.querySelectorAll(".thing-page-pieces li")].map((item) =>
			[...item.children].map((part) => part.textContent),
		);
		expect(lines.map(([title]) => title)).toEqual(["A booking button", "Prices"]);
		expect(lines[0]![2]).toMatch(/^You said yes .+\.$/);
		expect(lines[0]![3]).toMatch(/^You took it back .+\.$/);
		expect(lines[0]![3]).toContain(":58");
		expect(lines[1]![2]).toBe("Nobody said yes: it went live by itself.");
		expect(lines[1]![1]).not.toBe(lines[0]![1]);
	});

	it("shows a change that waits only alone, and never in a mix with others", async () => {
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				disconnect() {}
			},
		);
		cleanup.push(() => vi.unstubAllGlobals());
		const shows = async (toggledChangeIds: readonly string[]) => {
			const surface = summary();
			const space = workspace([session(["staged"], { state: "ready" })], { surface });
			const { page } = await opened(surface, true, {
				...space,
				previewState: { ...space.previewState, primary: previewFrame({ toggledChangeIds }) },
			});
			await settle();
			page.update();
			const words = page.el.textContent ?? "";
			page.el.remove();
			return [words.includes("How it will look"), words.includes("Being built, it takes a few minutes.")];
		};
		expect(await shows([CHANGES[0]])).toEqual([true, false]);
		expect(await shows([CHANGES[0], CHANGES[1]])).toEqual([false, true]);
	});

	it("offers no address where there is none", async () => {
		const { press } = await opened(summary({ liveUrl: null }));
		expect(press()).toBeNull();
	});
});
