// @vitest-environment jsdom
import { Blob as NodeBlob } from "node:buffer";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SurfacePdfViewer } from "../src/app/views/surface-blocks/pdf.ts";
import { LARGE_SCREEN, SMALL_DEVICE } from "../src/pdf-frame/limits.ts";
import {
	PDF_DRAWS_MS,
	PDF_FRAME_URL,
	PDF_LOADS_MS,
	PDF_OPENS_MS,
	type PdfSource,
	PdfView,
} from "../src/ui/pdf-view.ts";
import { deferred } from "./fixtures.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const headers = readFileSync(resolve(root, "public/_headers"), "utf8");

function rule(path: string): string[] {
	const lines = headers.split(/\r?\n/);
	const start = lines.indexOf(path);
	const end = lines.findIndex((line, index) => index > start && /^\S/.test(line) && !line.startsWith("#"));
	return lines
		.slice(start + 1, end < 0 ? undefined : end)
		.filter((line) => !line.startsWith("#"))
		.map((line) => line.trim());
}

const fileOf = (text: string) => new NodeBlob([text]) as unknown as Blob;
const PDF = "%PDF-1.7 pages";
const text = (bytes: ArrayBuffer | null) => (bytes ? new TextDecoder().decode(new Uint8Array(bytes)) : null);
const fetched = vi.fn(async (url: string) =>
	url.includes("missing") ? new Response(null, { status: 404 }) : new Response(`bytes of ${url}`),
);
const views: PdfView[] = [];
const frameOf = (view: { el: HTMLElement }) => view.el.querySelector<HTMLIFrameElement>("iframe");
const line = (view: { el: HTMLElement }) => view.el.querySelector(".pdf-view-line")?.textContent;
const turn = async () => {
	for (let i = 0; i < 6; i++) await new Promise<void>((done) => setImmediate(done));
};

function say(frame: HTMLIFrameElement, data: unknown, source: unknown = frame.contentWindow) {
	const event = new MessageEvent("message", { data, origin: "null" });
	Object.defineProperty(event, "source", { value: source });
	window.dispatchEvent(event);
}

const load = (frame: HTMLIFrameElement) => frame.dispatchEvent(new Event("load"));
const taken = (view: { el: HTMLElement }) => [line(view), frameOf(view)];

async function shown(contents = PDF, source: Partial<PdfSource> = {}) {
	const view = new PdfView({ title: "Offer", bytes: contents.length, read: async () => fileOf(contents), ...source });
	views.push(view);
	document.body.append(view.el);
	await turn();
	const frame = frameOf(view)!;
	const post = frame && vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(() => undefined);
	return { view, frame, post, sent: () => post.mock.calls.map(([message]) => message as Record<string, unknown>) };
}

async function handed(...given: Parameters<typeof shown>) {
	const all = await shown(...given);
	load(all.frame);
	say(all.frame, { type: "ready" });
	await turn();
	return all;
}

beforeEach(() => {
	vi.stubGlobal("fetch", fetched);
	vi.stubGlobal("Blob", NodeBlob);
	fetched.mockClear();
	Object.assign(URL, { createObjectURL: vi.fn(() => "blob:download"), revokeObjectURL: vi.fn() });
});
afterEach(() => {
	for (const view of views.splice(0)) view.dispose();
	document.body.replaceChildren();
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	Reflect.deleteProperty(URL, "createObjectURL");
	Reflect.deleteProperty(URL, "revokeObjectURL");
	Reflect.deleteProperty(document, "visibilityState");
	Reflect.deleteProperty(navigator, "deviceMemory");
});

describe("the frame's rules", () => {
	it("give it no origin, no request and no eval, and leave the app's own rules without frames", () => {
		const door = rule("/pdf-preview/*");
		expect(door.slice(0, 3)).toEqual(["! Content-Security-Policy", "! X-Frame-Options", "! Permissions-Policy"]);
		expect(door).toContain("X-Frame-Options: SAMEORIGIN");
		const policy = door.find((each) => each.startsWith("Content-Security-Policy:"))!;
		expect(policy.slice("Content-Security-Policy: ".length).split("; ")).toEqual([
			"sandbox allow-scripts",
			"default-src 'none'",
			"script-src 'self' 'wasm-unsafe-eval'",
			"worker-src blob:",
			"base-uri 'none'",
			"form-action 'none'",
			"frame-ancestors 'self'",
		]);
		const app = rule("/*").find((each) => each.startsWith("Content-Security-Policy:"))!;
		expect(app).toContain("default-src 'self';");
		expect(app).not.toMatch(/frame-src|child-src|worker-src|wasm-unsafe-eval/);
	});
});

const SLOW = "This PDF is too heavy to show here. Download it to read it.";
const UNLOADED = "What shows a PDF could not be loaded just now. Try again in a moment, or download the PDF.";
const LARGE = "This PDF is too large to show here. Download it to read it.";

describe("a PDF's pages", () => {
	it("are drawn in a sandboxed frame that is handed the file and its workers once it is there", async () => {
		const { view, frame, post, sent } = await shown();
		expect(line(view)).toBe("Opening the PDF…");
		expect([frame.getAttribute("src"), frame.getAttribute("sandbox"), frame.title]).toEqual([
			PDF_FRAME_URL,
			"allow-scripts",
			"Offer",
		]);
		say(frame, { type: "ready" }, window);
		load(frame);
		await turn();
		expect(post).not.toHaveBeenCalled();
		say(frame, { type: "ready" });
		await turn();
		expect(post).toHaveBeenCalledOnce();
		const [open] = sent();
		expect(open).toMatchObject({ type: "open", dark: false, limits: LARGE_SCREEN });
		expect(await (open!.file as Blob).text()).toBe(PDF);
		expect(text(open!.reader as ArrayBuffer)).toBe("bytes of ./reader.js");
		expect(text(open!.painter as ArrayBuffer)).toBe("bytes of ./painter.js");
		say(frame, { type: "opened" });
		expect([view.el.dataset.opened, line(view)]).toEqual(["true", undefined]);
	});

	it("wait for the frame to load when it reports before that", async () => {
		const { frame, post } = await shown();
		say(frame, { type: "ready" });
		await turn();
		expect(post).not.toHaveBeenCalled();
		load(frame);
		await turn();
		expect(post).toHaveBeenCalledOnce();
	});

	it("are handed over once: a frame that reports again or loads another page is taken down", async () => {
		for (const leave of [(frame: HTMLIFrameElement) => say(frame, { type: "ready" }), load]) {
			const { view, frame, post } = await handed();
			say(frame, { type: "opened" });
			leave(frame);
			await turn();
			expect(taken(view)).toEqual([UNLOADED, null]);
			expect(post).toHaveBeenCalledOnce();
		}
	});

	it("are handed over again when the view was put back into the page", async () => {
		const { view, frame, post } = await handed();
		const window = { postMessage: vi.fn() };
		Object.defineProperty(frame, "contentWindow", { configurable: true, get: () => window });
		load(frame);
		say(frame, { type: "ready" });
		await turn();
		expect([frameOf(view), post.mock.calls.length, window.postMessage.mock.calls.length]).toEqual([frame, 1, 1]);
		load(frame);
		expect(taken(view)).toEqual([UNLOADED, null]);
	});

	it("get a font or a decoder by its name, and nothing else of ours", async () => {
		const { frame, sent } = await handed();
		const ask = async (kind: string, name: string) => {
			say(frame, { type: "want", kind, name });
			await turn();
			return text(sent().at(-1)!.bytes as ArrayBuffer | null);
		};
		expect(await ask("fonts", "LiberationSans-Regular.ttf")).toBe("bytes of ./data/fonts/LiberationSans-Regular.ttf");
		expect(await ask("wasm", "jbig2.wasm")).toBe("bytes of ./data/wasm/jbig2.wasm");
		expect(await ask("cmaps", "missing.bcmap")).toBeNull();
		fetched.mockClear();
		for (const [kind, name] of [
			["fonts", "../../index.html"],
			["fonts", "a/b.ttf"],
			["fonts", "LICENSE_FOXIT"],
			["..", "index.ttf"],
			["fonts", "x.ttf?y=.ttf"],
		] as const)
			expect(await ask(kind, name), `${kind}/${name}`).toBeNull();
		expect(fetched).not.toHaveBeenCalled();
	});

	it("give way to words when the frame says why they can't be shown", async () => {
		for (const [why, words] of [
			["password", "This PDF asks for a password. Download it to read it."],
			["damaged", "This PDF is damaged and can't be shown. Download it to try another reader."],
			["heavy", SLOW],
			["<b>", "This PDF is damaged and can't be shown. Download it to try another reader."],
		]) {
			const { view, frame } = await shown();
			say(frame, { type: "failed", why });
			expect(taken(view), why).toEqual([words, null]);
		}
	});

	it("are given their time from when the file is handed over; before that only the network is slow", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const loading = await shown();
		await vi.advanceTimersByTimeAsync(PDF_LOADS_MS - 1);
		expect(frameOf(loading.view)).not.toBeNull();
		await vi.advanceTimersByTimeAsync(1);
		expect(taken(loading.view)).toEqual([UNLOADED, null]);

		const arriving = deferred<Response>();
		fetched.mockImplementationOnce(() => arriving.promise);
		vi.resetModules();
		const fresh = await import("../src/ui/pdf-view.ts");
		const view = new fresh.PdfView({ title: "Offer", bytes: 9, read: async () => fileOf(PDF) });
		views.push(view);
		document.body.append(view.el);
		await turn();
		const frame = frameOf(view)!;
		load(frame);
		say(frame, { type: "ready" });
		await vi.advanceTimersByTimeAsync(PDF_LOADS_MS - 1);
		expect(frameOf(view)).not.toBeNull();
		arriving.resolve(new Response("late"));
		await turn();
		await vi.advanceTimersByTimeAsync(PDF_OPENS_MS - 1);
		expect(frameOf(view)).not.toBeNull();
		await vi.advanceTimersByTimeAsync(1);
		expect(taken(view)).toEqual([SLOW, null]);
	});

	it("say in their own words that what shows them did not load", async () => {
		vi.resetModules();
		fetched.mockImplementation(async () => new Response(null, { status: 404 }));
		const fresh = await import("../src/ui/pdf-view.ts");
		const view = new fresh.PdfView({ title: "Offer", bytes: 9, read: async () => fileOf(PDF) });
		views.push(view);
		document.body.append(view.el);
		await turn();
		const frame = frameOf(view)!;
		load(frame);
		say(frame, { type: "ready" });
		await turn();
		expect(taken(view)).toEqual([UNLOADED, null]);
		fetched.mockImplementation(async (url: string) => new Response(`bytes of ${url}`));
	});

	it("give way to words when drawing takes too long, but not while nobody looks", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { view, frame } = await handed();
		for (const type of ["opened", "drawing", "drawn"]) say(frame, { type });
		await vi.advanceTimersByTimeAsync(10 * PDF_DRAWS_MS);
		expect(frameOf(view)).not.toBeNull();
		Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
		say(frame, { type: "drawing" });
		await vi.advanceTimersByTimeAsync(3 * PDF_DRAWS_MS);
		expect(frameOf(view)).not.toBeNull();
		Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
		await vi.advanceTimersByTimeAsync(PDF_DRAWS_MS);
		expect(taken(view)).toEqual([SLOW, null]);
	});

	it("are not looked for in a file that only calls itself a PDF", async () => {
		for (const contents of ["<!doctype html>", "", `${" ".repeat(1024)}%PDF-1.7`])
			expect(taken((await shown(contents)).view)).toEqual([
				"This file is named like a PDF, but it isn't one.",
				null,
			]);
		expect(frameOf((await shown(`${" ".repeat(1019)}%PDF-`)).view)).not.toBeNull();
	});

	it("are not read when the file is too large, wherever it is shown", async () => {
		const read = vi.fn(async () => fileOf(PDF));
		const { view } = await shown(PDF, { bytes: LARGE_SCREEN.file + 1, read });
		expect(taken(view)).toEqual([LARGE, null]);
		expect(read).not.toHaveBeenCalled();
		expect(frameOf((await shown(PDF, { bytes: LARGE_SCREEN.file })).view)).not.toBeNull();
	});

	it("keep to less on a small device, and a heavy one waits there for a press where it would start by itself", async () => {
		const MB = 1024 * 1024;
		Object.defineProperty(navigator, "deviceMemory", { configurable: true, value: 4 });
		const waiting = await shown(PDF, { bytes: 3 * MB + 1, asks: true });
		expect(frameOf(waiting.view)).toBeNull();
		waiting.view.el.querySelector<HTMLButtonElement>("button")!.click();
		await turn();
		const frame = frameOf(waiting.view)!;
		const post = vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(() => undefined);
		load(frame);
		say(frame, { type: "ready" });
		await turn();
		expect(post.mock.calls[0]?.[0]).toMatchObject({ limits: SMALL_DEVICE });
		expect(frameOf((await shown(PDF, { bytes: 3 * MB, asks: true })).view)).not.toBeNull();
		expect(frameOf((await shown(PDF, { bytes: 3 * MB + 1 })).view)).not.toBeNull();
		Object.defineProperty(navigator, "deviceMemory", { configurable: true, value: 8 });
		expect(frameOf((await shown(PDF, { bytes: 3 * MB + 1, asks: true })).view)).not.toBeNull();
		Reflect.deleteProperty(navigator, "deviceMemory");
		vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(any-pointer: coarse)" }));
		expect(frameOf((await shown(PDF, { bytes: 3 * MB + 1, asks: true })).view)).toBeNull();
	});

	it("pass Escape on to the window they are shown in", async () => {
		const { view, frame } = await handed();
		const pressed = vi.fn();
		view.el.addEventListener("keydown", (event) => pressed((event as KeyboardEvent).key));
		say(frame, { type: "escape" });
		expect(pressed.mock.calls).toEqual([["Escape"]]);
	});

	it("stop being read when the view goes, and say so when they can't be read", async () => {
		const reading = deferred<Blob>();
		let signal: AbortSignal | undefined;
		const view = new PdfView({
			title: "Offer",
			bytes: 9,
			read: (given) => {
				signal = given;
				return reading.promise;
			},
		});
		view.dispose();
		expect(signal?.aborted).toBe(true);
		reading.resolve(fileOf(PDF));
		await turn();
		expect(frameOf(view)).toBeNull();
		const failed = await shown(PDF, { read: async () => Promise.reject(new Error("offline")) });
		const gone = { slice: () => ({ arrayBuffer: async () => Promise.reject(new Error("gone")) }) } as unknown as Blob;
		for (const { view: each } of [failed, await shown(PDF, { read: async () => gone })])
			expect(line(each)).toBe("The PDF could not be read just now. Close it and open it again, or download it.");
	});
});

describe("a PDF in an interface", () => {
	const ref = (seed: string) => ({
		manifestSha256: seed.repeat(64),
		fileSha256: seed.repeat(64),
		bytes: 2048,
		mediaType: "text/html",
	});

	it("is shown the same way, read once, and only ever downloaded as a file", async () => {
		const read = vi.fn(async () => new TextEncoder().encode(PDF));
		const viewer = new SurfacePdfViewer(read, new AbortController().signal);
		const cards = ["reports/q3.pdf", "reports/odd"].map((path) =>
			viewer.renderCard({ path, title: "Q3", ref: ref("b"), changed: false }),
		);
		document.body.append(...cards);
		await turn();
		for (const card of cards) {
			expect(card.querySelector("iframe")?.getAttribute("sandbox")).toBe("allow-scripts");
			expect([...card.querySelectorAll("a")].map((link) => [link.textContent, link.target])).toEqual([
				["Download", ""],
			]);
			expect(card.querySelector("a")?.getAttribute("href")).toBe("blob:download");
		}
		expect(cards.map((card) => card.querySelector("a")?.getAttribute("download"))).toEqual([
			"q3.pdf",
			"document.pdf",
		]);
		expect(read).toHaveBeenCalledOnce();
		expect(vi.mocked(URL.createObjectURL).mock.calls.map(([blob]) => (blob as Blob).type)).toEqual([
			"application/octet-stream",
		]);
		viewer.dispose();
		expect(document.querySelector("iframe")).toBeNull();
		expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:download");
	});
});
