// @vitest-environment jsdom
import { createHash } from "node:crypto";
import type { CloudMemberDataAnswer } from "@qorpera/cloud-client/cloud-member-data";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type CompanyApp, CompanyData, CompanyNumbers, readApps } from "../src/app/interface-apps.ts";
import { AppPanel, type AppPanelHost, type AppPanelTarget } from "../src/app/views/app-panel.ts";
import { PAGE_CONTENT, PAGE_PATCH, PAGE_PATCH_READY, PAGE_PATCHED, PAGE_READY } from "../src/ui/page-frame.ts";
import { folderFake } from "./folder-fake.ts";

/* An app's page (views/app-panel.ts) with the frame's side played by hand: the panel puts the page together and makes
 * its frame; the test says "ready" as the frame document would, takes the port the panel hands over with the page, and
 * sends on it what the frame document sends for a link the member clicked. The frame document's own part (which clicks
 * it sends) is test/page-frame.test.ts' and scripts/test-web-app-frame-browser.mjs'. */

const panels: AppPanel[] = [];

afterEach(() => {
	for (const panel of panels.splice(0)) panel.dispose();
	vi.restoreAllMocks();
	document.body.replaceChildren();
	delete document.documentElement.dataset.theme;
});

function company(files: Record<string, string> = {}) {
	const fake = folderFake({ seed: [] });
	fake.put("apps/sales/app.toml", 'name = "Sales"\nposted = true\n');
	fake.put("apps/sales/index.html", '<!doctype html><title>Sales</title><p><a href="app:hiring">Hiring</a></p>');
	for (const [path, text] of Object.entries(files)) fake.put(path, text);
	// The apps as last read, as the company's reader keeps them for a panel that is told of a change.
	let read: readonly CompanyApp[] = [];
	const host = {
		folder: () => fake.folder,
		agents: () => [],
		readApps: async (signal: AbortSignal) => {
			read = await readApps(fake.folder, signal);
			return read;
		},
		apps: () => read,
		agentName: () => null,
		onFolderChange: () => () => {},
		openInFiles: vi.fn<(path: string) => void>(),
		openApp: vi.fn<(name: string) => void>(),
		budgetKey: crypto.randomUUID(),
	} satisfies AppPanelHost;
	return { fake, host };
}

/** Opens `target` as a page of its own and plays the frame up to the hand-over: the page it was handed, and a way to
 * send a call on its port and wait for the answer. */
async function opened(host: AppPanelHost, target: AppPanelTarget = { kind: "app", name: "sales" }) {
	const panel = new AppPanel(host, target, { kind: "page", back: { href: "#/c/x", label: "Back to the company" } });
	panels.push(panel);
	document.body.append(panel.el);
	const handed = async () => {
		const frame = await vi.waitFor(() => {
			const found = panel.el.querySelector<HTMLIFrameElement>("iframe.side-panel-frame");
			if (!found?.contentWindow || found.dataset.played) throw new Error("no new frame yet");
			return found;
		});
		frame.dataset.played = "true";
		const post = vi.spyOn(frame.contentWindow as Window, "postMessage").mockImplementation(() => {});
		frame.dispatchEvent(new Event("load"));
		const ready = new MessageEvent("message", { data: { type: PAGE_READY } });
		Object.defineProperty(ready, "source", { value: frame.contentWindow });
		window.dispatchEvent(ready);
		expect(post).toHaveBeenCalledOnce();
		const [message, , transfer] = post.mock.calls[0] as unknown as [
			{ type: string; html: string },
			string,
			MessagePort[],
		];
		expect(message.type).toBe(PAGE_CONTENT);
		expect(transfer).toHaveLength(1);
		const port = transfer[0] as MessagePort;
		let calls = 0;
		const call = (method: string, params: Record<string, unknown>) =>
			new Promise<{ ok: boolean; value?: unknown; error?: string }>((resolve) => {
				const id = ++calls;
				const answer = (event: MessageEvent) => {
					if (event.data?.id !== id) return;
					port.removeEventListener("message", answer);
					resolve(event.data);
				};
				port.addEventListener("message", answer);
				port.start();
				port.postMessage({ type: "qorpera-app-call", id, method, params });
			});
		return { html: message.html, clicked: (href: unknown) => call("open", { href }), call };
	};
	return { panel, handed, ...(await handed()) };
}

describe("a link in an app's page", () => {
	it("opens another app where apps open, and a file of the company in Files", async () => {
		const { host } = company();
		const app = await opened(host);
		expect(await app.clicked("app:hiring")).toEqual({ type: "qorpera-app-answer", id: 1, ok: true, value: null });
		expect(host.openApp).toHaveBeenCalledExactlyOnceWith("hiring");
		expect(await app.clicked("folder:strategy/plan%202027.md")).toMatchObject({ ok: true });
		expect(host.openInFiles).toHaveBeenCalledExactlyOnceWith("strategy/plan 2027.md");
		// Anything else opens nothing, and the page's own calls are answered as before.
		const open = vi.spyOn(window, "open").mockReturnValue(null);
		for (const bad of ["other.html", "folder:QorperaOS/vision/vision.md", "javascript:alert(1)", "mailto:a@b.dk", 7])
			expect(await app.clicked(bad), String(bad)).toMatchObject({ ok: false });
		expect(host.openApp).toHaveBeenCalledOnce();
		expect(host.openInFiles).toHaveBeenCalledOnce();
		expect(open).not.toHaveBeenCalled();
		expect(app.panel.el.querySelector(".side-panel-link")).toBeNull();
		expect(await app.call("read", { path: "apps/sales/index.html" })).toMatchObject({ ok: true });
	});

	/** The bar above the page once a request is on it. */
	const shownBar = (panel: AppPanel) =>
		vi.waitFor(() => {
			const bar = panel.el.querySelector<HTMLElement>(".app-ask");
			if (!bar || bar.hidden || !bar.querySelector(".app-ask-address")) throw new Error("no link on the bar yet");
			return bar;
		});
	/** Open on the bar, pressed once it woke (a second after the bar came in). */
	const pressOpen = async (bar: HTMLElement) => {
		const yes = [...bar.querySelectorAll("button")].find((each) => each.textContent === "Open")!;
		await vi.waitFor(() => expect(yes.disabled).toBe(false), { timeout: 3000 });
		yes.dispatchEvent(new MouseEvent("pointerdown", { button: 0, bubbles: true }));
		yes.click();
	};
	/** A web link clicked in the page, shown on the bar, and opened there. */
	const through = async (app: Awaited<ReturnType<typeof opened>>, href: string) => {
		const answer = app.clicked(href);
		await pressOpen(await shownBar(app.panel));
		return answer;
	};

	it("opens a web page only from the bar's Open, once the member saw its whole address, with no way back", async () => {
		const { host } = company();
		const app = await opened(host);
		const tab = { opener: window as Window | null };
		const open = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
		const href = "https://example.com/pricing?plan=team&email=ada%40lund.dk#faq";
		const answer = app.clicked(href);
		const bar = await shownBar(app.panel);
		// Nothing opens at once (Jonas, 13 November 2026: "Show the address first"): the site, then the address in full.
		expect(open).not.toHaveBeenCalled();
		expect(bar.querySelector(".app-ask-title")?.textContent).toBe("This app wants to open a web page");
		expect(bar.querySelector(".app-ask-site")?.textContent).toBe("example.com");
		expect(bar.querySelector(".app-ask-address")?.textContent).toBe(href);
		// Above the page, drawn by Qorpera in the panel itself, not in the frame.
		expect(bar.parentElement).toBe(app.panel.el);
		await pressOpen(bar);
		expect(open).toHaveBeenCalledExactlyOnceWith(href, "_blank");
		expect(tab.opener).toBeNull();
		expect(await answer).toMatchObject({ ok: true });
		expect(app.panel.el.querySelector(".side-panel-link")).toBeNull();
		await vi.waitFor(() => expect(app.panel.el.querySelector<HTMLElement>(".app-ask")?.hidden).toBe(true));
	});

	it("opens no web page when the member says not now on the bar, or presses Escape there", async () => {
		const { host } = company();
		const app = await opened(host);
		const open = vi.spyOn(window, "open").mockReturnValue(null);
		const first = app.clicked("https://example.com/a");
		[...(await shownBar(app.panel)).querySelectorAll("button")]
			.find((each) => each.textContent === "Not now")!
			.click();
		expect(await first).toEqual({
			type: "qorpera-app-answer",
			id: expect.any(Number),
			ok: false,
			error: "The member said not now",
		});
		const second = app.clicked("https://example.com/b");
		(await shownBar(app.panel)).dispatchEvent(
			new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
		);
		expect(await second).toMatchObject({ ok: false, error: "The member said not now" });
		expect(open).not.toHaveBeenCalled();
	});

	it("offers a web page the browser would not open by itself as a link of Qorpera's own, above the frame", async () => {
		const { host } = company();
		const app = await opened(host);
		vi.spyOn(window, "open").mockReturnValue(null);
		const offered = () => app.panel.el.querySelector<HTMLElement>(".side-panel-link");
		expect(await through(app, "https://example.com/pricing?plan=team")).toMatchObject({ ok: true });
		const link = offered()?.querySelector("a");
		// Named by where it really leads, and opened as a link in a message opens.
		expect(link?.textContent).toBe("Open example.com/pricing");
		expect(link?.getAttribute("href")).toBe("https://example.com/pricing?plan=team");
		expect(link?.title).toBe("https://example.com/pricing?plan=team");
		expect([link?.target, link?.rel]).toEqual(["_blank", "noopener noreferrer"]);
		expect(document.activeElement).toBe(link);
		// Above the page, drawn by Qorpera in the panel itself, not in the frame. An app's own page has no header, so
		// the line and the bar are the only things of Qorpera's there.
		expect(offered()?.parentElement).toBe(app.panel.el);
		expect(offered()?.nextElementSibling?.classList.contains("side-panel-body")).toBe(true);
		expect(app.panel.el.querySelector(".side-panel-header")).toBeNull();
		// One at a time: the next one takes its place.
		expect(await through(app, "https://example.org/")).toMatchObject({ ok: true });
		expect(app.panel.el.querySelectorAll(".side-panel-link")).toHaveLength(1);
		expect(offered()?.querySelector("a")?.textContent).toBe("Open example.org");
		// Closed, it goes.
		offered()?.querySelector<HTMLButtonElement>('button[aria-label="Close"]')?.click();
		expect(offered()).toBeNull();
		// Followed, it goes once the click has opened the tab; shown afresh, the page starts without one.
		expect(await through(app, "https://example.org/a")).toMatchObject({ ok: true });
		const followed = new MouseEvent("click", { bubbles: true, cancelable: true });
		offered()
			?.querySelector("a")
			?.addEventListener("click", (event) => event.preventDefault());
		offered()?.querySelector("a")?.dispatchEvent(followed);
		expect(offered()).not.toBeNull();
		await vi.waitFor(() => expect(offered()).toBeNull());
		expect(await through(app, "https://example.org/b")).toMatchObject({ ok: true });
		expect(offered()).not.toBeNull();
		void app.panel.reload(true);
		await app.handed();
		expect(offered()).toBeNull();
	});

	it("opens nothing from a page of the Company File, which is no app", async () => {
		const { host } = company({ "designs/board.html": '<a href="app:sales">Sales</a>' });
		const page = await opened(host, { kind: "page", path: "designs/board.html" });
		const open = vi.spyOn(window, "open").mockReturnValue(null);
		for (const href of ["app:sales", "folder:designs/board.html", "https://example.com/"])
			expect(await page.clicked(href), href).toEqual({
				type: "qorpera-app-answer",
				id: expect.any(Number),
				ok: false,
				error: "Only an app in apps/ reads the company's data",
			});
		expect(host.openApp).not.toHaveBeenCalled();
		expect(host.openInFiles).not.toHaveBeenCalled();
		expect(open).not.toHaveBeenCalled();
		expect(page.html).toBe('<!doctype html><html><head></head><body><a href="app:sales">Sales</a></body></html>');
	});
});

describe("an app's base style", () => {
	const BOTH = '<!doctype html><meta name="color-scheme" content="light dark"><p>State</p>';

	it("starts an app's page in the company's colours, and leaves a concept as written", async () => {
		const { host } = company({
			"QorperaOS/brand/brand.toml": 'accent = "#1f6f5b"\nbackground = "#f5f6ef"\ntext = "#1d2b24"\n',
			"apps/shop/app.toml": 'name = "Shop"\nconcept = true\n',
			"apps/shop/index.html": "<!doctype html><p>Shop</p>",
		});
		const app = await opened(host);
		expect(app.html).toContain("<head><style data-qorpera-base");
		expect(app.html).toContain("@layer qorpera-base {");
		for (const colour of ["--q-accent: #1f6f5b;", "--q-bg: #f5f6ef;", "--q-text: #1d2b24;", "color-scheme: light;"])
			expect(app.html).toContain(colour);
		expect(app.panel.el.querySelector(".side-panel-body")?.classList.contains("is-dark")).toBe(false);
		const concept = await opened(host, { kind: "app", name: "shop" });
		expect(concept.html).toBe("<!DOCTYPE html><html><head></head><body><p>Shop</p></body></html>");
	});

	it("follows the app's light and dark for a page that says it supports both, and shows it afresh on a change", async () => {
		const { host, fake } = company({ "apps/sales/index.html": BOTH });
		document.documentElement.dataset.theme = "dark";
		const app = await opened(host);
		expect(app.html).toContain("color-scheme: dark;");
		expect(app.html).toContain("--q-bg: #1f2120;");
		const body = app.panel.el.querySelector(".side-panel-body");
		expect(body?.classList.contains("is-dark")).toBe(true);
		// The app turns light: the page is put together again in the light scheme, in a new frame.
		document.documentElement.dataset.theme = "light";
		window.dispatchEvent(new Event("qorpera-theme-change"));
		const light = await app.handed();
		expect(light.html).toContain("color-scheme: light;");
		expect(body?.classList.contains("is-dark")).toBe(false);
		// The company's colours are read when the app opens and on Reload, not on every change in the folder.
		fake.put("QorperaOS/brand/brand.toml", 'accent = "#1f6f5b"\n');
		window.dispatchEvent(new Event("qorpera-theme-change"));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(app.panel.el.querySelectorAll("iframe")).toHaveLength(1);
		expect(app.panel.el.querySelector<HTMLIFrameElement>("iframe")?.dataset.played).toBe("true");
		void app.panel.reload(true);
		expect((await app.handed()).html).toContain("--q-accent: #1f6f5b;");
	});

	it("keeps a page that does not say so light in a dark app, and keeps the colours it had when they can't be read", async () => {
		const { host, fake } = company({ "QorperaOS/brand/brand.toml": 'accent = "#1f6f5b"\n' });
		document.documentElement.dataset.theme = "dark";
		const app = await opened(host);
		expect(app.html).toContain("color-scheme: light;");
		expect(app.html).toContain("--q-accent: #1f6f5b;");
		expect(app.panel.el.querySelector(".side-panel-body")?.classList.contains("is-dark")).toBe(false);
		// The brand can't be read on a Reload: the page opens with the colours read before.
		const read = fake.folder.read.getMockImplementation();
		if (!read) throw new Error("the folder fake reads");
		fake.folder.read.mockImplementation(async (...args) => {
			if (args[0] === "QorperaOS/brand/brand.toml") throw new Error("offline");
			return read(...args);
		});
		void app.panel.reload(true);
		expect((await app.handed()).html).toContain("--q-accent: #1f6f5b;");
	});

	it("preserves fresh=true when a fresh reload is queued during an in-flight load", async () => {
		const { host, fake } = company({ "QorperaOS/brand/brand.toml": 'accent = "#1f6f5b"\n' });
		const app = await opened(host);
		expect(app.html).toContain("--q-accent: #1f6f5b;");
		const origRead = fake.folder.read.getMockImplementation();
		if (!origRead) throw new Error("the folder fake reads");
		let releaseFirst: (() => void) | undefined;
		let blockedOnce = false;
		fake.folder.read.mockImplementation(async (...args) => {
			if (!blockedOnce && args[0] === "apps/sales/index.html") {
				blockedOnce = true;
				await new Promise<void>((resolve) => {
					releaseFirst = resolve;
				});
			}
			return origRead(...args);
		});
		const firstReload = app.panel.reload(false);
		await new Promise((resolve) => setTimeout(resolve, 10));
		fake.put("QorperaOS/brand/brand.toml", 'accent = "#b84a1c"\n');
		const queuedFresh = app.panel.reload(true);
		releaseFirst?.();
		await firstReload;
		await queuedFresh;
		const refreshed = await app.handed();
		expect(refreshed.html).toContain("--q-accent: #b84a1c;");
	});
});

describe("an app's live values when its manifest changes", () => {
	it("ends the watches the page may no longer ask, keeps the others, and ends all with no live read left", async () => {
		const { fake, host } = company();
		const answer = (etag: string): CloudMemberDataAnswer => ({
			columns: ["n"],
			rows: [[1]],
			more: false,
			etag,
			asOf: "2026-11-14T10:00:00.000Z",
		});
		const lifetime = new AbortController();
		// The company's databases: questions answered at once, the held call never answered until it is ended.
		const data = new CompanyData(
			() => ({
				query: async (asked) => answer(`d-${asked.question}`),
				watch: (_watches, signal) =>
					new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
			}),
			lifetime.signal,
		);
		const numbers = new CompanyNumbers(async (asked) => answer(`n-${asked.question}`), lifetime.signal);
		const manifest = (reads: string) =>
			fake.put("apps/sales/app.toml", `name = "Sales"\nposted = true\nreads = [${reads}]\n`);
		manifest('"data", "money", "site"');
		const app = await opened({ ...host, data, numbers });
		for (const name of ["shop/sales", "qorpera/money-now", "qorpera/site-now"])
			expect(await app.call("watch", { name, params: {} }), name).toMatchObject({ ok: true });
		expect([data.questions, numbers.questions]).toEqual([1, 2]);
		// Only site is left: the databases' and money's watches end, site's stays, on the same page.
		manifest('"site"');
		await host.readApps(new AbortController().signal);
		await app.panel.reload(false);
		expect([data.questions, numbers.questions]).toEqual([0, 1]);
		expect(await app.call("watch", { name: "qorpera/money-now", params: {} })).toMatchObject({ ok: false });
		// No live read left: every watch ends.
		manifest("");
		await host.readApps(new AbortController().signal);
		await app.panel.reload(false);
		expect([data.questions, numbers.questions]).toEqual([0, 0]);
		lifetime.abort();
	});
});

describe("persistent canvas patching", () => {
	it("patches CSS, HTML, and delta blobs in place without remounting the iframe when scripts and manifest are unchanged", async () => {
		const { fake, host } = company({
			"apps/sales/style.css": "body { color: #111; background: url('logo.svg'); }",
			"apps/sales/logo.svg": "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
			"apps/sales/banner.svg": "<svg xmlns='http://www.w3.org/2000/svg'><rect/></svg>",
			"apps/sales/index.html":
				'<!doctype html><link rel="stylesheet" href="style.css"><img src="logo.svg"><p>Version 1</p><script>window.v = 1;</script>',
		});
		const origRead = fake.folder.read.getMockImplementation()!;
		const origReadFile = fake.folder.readFile.getMockImplementation()!;
		const hashedFiles = new Map<string, Parameters<typeof origReadFile>[0]>();
		fake.folder.read.mockImplementation(async (path, signal) => {
			const res = await origRead(path, signal);
			if (res.entry?.kind === "file" && res.entry.file) {
				const rawBytes = await origReadFile(res.entry.file, signal);
				const sha = createHash("sha256").update(rawBytes).digest("hex");
				hashedFiles.set(sha, res.entry.file);
				return {
					...res,
					entry: {
						...res.entry,
						file: { ...res.entry.file, fileSha256: sha, manifestSha256: sha },
					},
				};
			}
			return res;
		});
		fake.folder.readMany.mockImplementation(async (paths, signal) =>
			Promise.all(paths.map((path) => fake.folder.read(path, signal))),
		);
		fake.folder.readFile.mockImplementation(async (file, signal, maxBytes) => {
			const mapped = hashedFiles.get(file.fileSha256) ?? file;
			return origReadFile(mapped, signal, maxBytes);
		});

		const firstFrame = await openedWithPatchSupport(host, fake);
		expect(firstFrame.panel.el.dataset.projectionMode).toBe("mount");
		expect(firstFrame.initialFiles).toHaveLength(1);
		const logoToken = firstFrame.initialFiles[0]![0];

		fake.put("apps/sales/style.css", "body { color: #0055ff; background: url('logo.svg'); }");
		fake.put(
			"apps/sales/index.html",
			'<!doctype html><link rel="stylesheet" href="style.css"><img src="logo.svg"><img src="banner.svg"><p>Version 2</p><script>window.v = 1;</script>',
		);
		await firstFrame.panel.reload(false);

		expect(firstFrame.panel.el.querySelector("iframe.side-panel-frame")).toBe(firstFrame.iframe);
		expect(firstFrame.panel.el.dataset.projectionMode).toBe("patch");
		expect(firstFrame.patches).toHaveLength(1);
		const patch = firstFrame.patches[0]!;
		expect(patch.html).toContain("Version 2");
		expect(patch.html).toContain("#0055ff");
		expect(patch.files.map(([token]) => token)).not.toContain(logoToken);
		expect(patch.files).toHaveLength(1);
		expect(patch.keepTokens).toContain(logoToken);
		expect(patch.keepTokens).toHaveLength(2);
		await vi.waitFor(() => expect(firstFrame.changes).toBe(1));

		fake.put(
			"apps/sales/index.html",
			'<!doctype html><link rel="stylesheet" href="style.css"><img src="logo.svg"><img src="banner.svg"><p>Version 3</p><script>window.v = 2;</script>',
		);
		await firstFrame.panel.reload(false);
		const afterScriptChange = firstFrame.panel.el.querySelector<HTMLIFrameElement>("iframe.side-panel-frame")!;
		expect(afterScriptChange).not.toBe(firstFrame.iframe);
		expect(firstFrame.panel.el.dataset.projectionMode).toBe("mount");
	});

	it("falls back to a fresh mount when app.toml manifest changes, fresh reload is requested, or the patch fails", async () => {
		const { fake, host } = company({
			"apps/sales/index.html": "<!doctype html><p>V1</p><script>window.n = 1;</script>",
		});
		const live = await openedWithPatchSupport(host, fake);

		fake.put("apps/sales/app.toml", 'name = "Sales"\nposted = true\nreads = ["data"]\n');
		fake.put("apps/sales/index.html", "<!doctype html><p>V2</p><script>window.n = 1;</script>");
		await host.readApps(new AbortController().signal);
		await live.panel.reload(false);
		const afterManifest = live.panel.el.querySelector<HTMLIFrameElement>("iframe.side-panel-frame")!;
		expect(afterManifest).not.toBe(live.iframe);
		expect(live.panel.el.dataset.projectionMode).toBe("mount");

		const second = await openedWithPatchSupport(host, fake, { rejectPatch: true });
		fake.put("apps/sales/index.html", "<!doctype html><p>V3</p><script>window.n = 1;</script>");
		await second.panel.reload(false);
		const afterFailedPatch = second.panel.el.querySelector<HTMLIFrameElement>("iframe.side-panel-frame")!;
		expect(afterFailedPatch).not.toBe(second.iframe);
		expect(second.panel.el.dataset.projectionMode).toBe("mount");

		const third = await openedWithPatchSupport(host, fake);
		fake.put("apps/sales/index.html", "<!doctype html><p>V4</p><script>window.n = 1;</script>");
		await third.panel.reload(true);
		const afterFresh = third.panel.el.querySelector<HTMLIFrameElement>("iframe.side-panel-frame")!;
		expect(afterFresh).not.toBe(third.iframe);
		expect(third.panel.el.dataset.projectionMode).toBe("mount");
	});
});

async function openedWithPatchSupport(
	host: AppPanelHost,
	_fake: ReturnType<typeof folderFake>,
	options: { readonly rejectPatch?: boolean } = {},
) {
	const panel = new AppPanel(
		host,
		{ kind: "app", name: "sales" },
		{ kind: "page", back: { href: "#/c/x", label: "Back" } },
	);
	panels.push(panel);
	document.body.append(panel.el);
	const iframe = await vi.waitFor(() => {
		const found = panel.el.querySelector<HTMLIFrameElement>("iframe.side-panel-frame");
		if (!found?.contentWindow) throw new Error("no frame yet");
		return found;
	});
	const post = vi.spyOn(iframe.contentWindow as Window, "postMessage").mockImplementation(() => {});
	iframe.dispatchEvent(new Event("load"));
	const ready = new MessageEvent("message", { data: { type: PAGE_READY } });
	Object.defineProperty(ready, "source", { value: iframe.contentWindow });
	window.dispatchEvent(ready);
	const [message, , transfer] = post.mock.calls[0] as unknown as [
		{ type: string; html: string; files: [string, Blob][] },
		string,
		MessagePort[],
	];
	const port = transfer[0] as MessagePort;
	const patches: { id: number; html: string; files: [string, Blob][]; keepTokens?: string[] }[] = [];
	const state = { changes: 0 };
	port.addEventListener("message", (event: MessageEvent) => {
		const data = event.data as Record<string, unknown> | null;
		if (!data) return;
		if (data.type === PAGE_PATCH && typeof data.id === "number") {
			patches.push({
				id: data.id,
				html: String(data.html ?? ""),
				files: (data.files as [string, Blob][]) ?? [],
				...(Array.isArray(data.keepTokens) ? { keepTokens: data.keepTokens as string[] } : {}),
			});
			port.postMessage({ type: PAGE_PATCHED, id: data.id, ok: options.rejectPatch !== true });
		} else if (data.type === "qorpera-app-change") {
			state.changes += 1;
		}
	});
	port.start();
	port.postMessage({ type: PAGE_PATCH_READY });
	await new Promise((resolve) => setTimeout(resolve, 10));
	return {
		panel,
		iframe,
		port,
		initialFiles: message.files,
		patches,
		get changes() {
			return state.changes;
		},
	};
}
