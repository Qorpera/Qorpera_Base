import { CloudSurfacesError, type SurfaceOwnBrowserLink } from "@qorpera/cloud-client/surfaces";
import { describe, expect, it, vi } from "vitest";
import { fakeClient, SESSION, SURFACE, storeWith } from "./surface-fixtures.ts";

const ENTER_URL = `https://atelier--p1.qorpera.site/.qorpera/enter?t=${"T".repeat(43)}&path=/shop`;

function link(overrides: Partial<SurfaceOwnBrowserLink> = {}): SurfaceOwnBrowserLink {
	return { state: "open", target: "preview", url: ENTER_URL, previewId: null, expiresAt: null, ...overrides };
}

describe("SurfacesStore.openInOwnBrowser", () => {
	it("returns the enter link for a session's preview", async () => {
		const openSurfaceInOwnBrowser = vi.fn(async () => link());
		const store = storeWith(fakeClient({ openSurfaceInOwnBrowser }));
		await expect(store.openInOwnBrowser(SURFACE, { sessionId: SESSION, route: "/shop" })).resolves.toBe(ENTER_URL);
		expect(openSurfaceInOwnBrowser).toHaveBeenCalledWith(SURFACE, { sessionId: SESSION, route: "/shop" });
		expect(store.state.error).toBeUndefined();
	});

	it("asks for the live site without a session, at the root by default", async () => {
		const live = "https://atelier.qorpera.site/.qorpera/enter?t=x&path=/";
		const openSurfaceInOwnBrowser = vi.fn(async () => link({ target: "live", url: live }));
		const store = storeWith(fakeClient({ openSurfaceInOwnBrowser }));
		await expect(store.openInOwnBrowser(SURFACE, { live: true })).resolves.toBe(live);
		expect(openSurfaceInOwnBrowser).toHaveBeenCalledWith(SURFACE, { sessionId: null, route: "/" });
	});

	it("says why there is no link", async () => {
		const cases: [SurfaceOwnBrowserLink["state"], string][] = [
			["building", "The preview is still being built. Try again in a moment."],
			["failed", "The preview could not be built."],
			["unavailable", "This site cannot be opened in your own browser right now."],
			["off", "This site cannot be opened in your own browser right now."],
		];
		for (const [state, message] of cases) {
			const store = storeWith(
				fakeClient({ openSurfaceInOwnBrowser: vi.fn(async () => link({ state, url: null })) }),
			);
			await expect(store.openInOwnBrowser(SURFACE, { sessionId: SESSION })).resolves.toBeNull();
			expect(store.state.error).toBe(message);
		}
	});

	it("shows the call's refusal and keeps no busy flag", async () => {
		const store = storeWith(
			fakeClient({
				openSurfaceInOwnBrowser: vi.fn(async () => {
					throw new CloudSurfacesError("Company membership required", "42501");
				}),
			}),
		);
		await expect(store.openInOwnBrowser(SURFACE, { sessionId: SESSION })).resolves.toBeNull();
		expect(store.state.error).toBe("Company membership required");
		expect(store.state.busy[`own-browser:${SURFACE}`]).toBeUndefined();
	});

	it("has no link without the call or for a local surface", async () => {
		const store = storeWith(fakeClient());
		await expect(store.openInOwnBrowser(SURFACE, { sessionId: SESSION })).resolves.toBeNull();
		expect(store.state.error).toBe("Surfaces aren't enabled for this company yet.");

		const openSurfaceInOwnBrowser = vi.fn(async () => link());
		const local = storeWith(fakeClient({ openSurfaceInOwnBrowser }));
		await expect(local.openInOwnBrowser("local-site", { live: true })).resolves.toBeNull();
		expect(openSurfaceInOwnBrowser).not.toHaveBeenCalled();
		expect(local.state.error).toBe("Surfaces aren't enabled for this company yet.");
	});
});
