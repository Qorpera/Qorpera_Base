// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SurfacePdfViewer } from "../src/app/views/surface-blocks/pdf.ts";
import { PDF_DRAWS_MS, PDF_FRAME_URL, PDF_OPENS_MS, PdfView } from "../src/ui/pdf-view.ts";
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

const PDF = new TextEncoder().encode("%PDF-1.7 pages");
const text = (bytes: ArrayBuffer | null) => (bytes ? new TextDecoder().decode(new Uint8Array(bytes)) : null);
const fetched = vi.fn(async (url: string) =>
	url.includes("missing") ? new Response(null, { status: 404 }) : new Response(`bytes of ${url}`),
);
const views: PdfView[] = [];
const frameOf = (view: { el: HTMLElement }) => view.el.querySelector<HTMLIFrameElement>("iframe");
const line = (view: { el: HTMLElement }) => view.el.querySelector(".pdf-view-line")?.textContent;
const turn = async () => {
	for (let i = 0; i < 40; i++) await Promise.resolve();
};

function say(frame: HTMLIFrameElement, data: unknown, source: unknown = frame.contentWindow) {
	const event = new MessageEvent("message", { data, origin: "null" });
	Object.defineProperty(event, "source", { value: source });
	window.dispatchEvent(event);
}

async function shown(bytes: Uint8Array = PDF) {
	const view = new PdfView("Offer", async () => bytes);
	views.push(view);
	document.body.append(view.el);
	await turn();
	const frame = frameOf(view)!;
	const post = frame && vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(() => undefined);
	return { view, frame, post, sent: () => post.mock.calls.map(([message]) => message as Record<string, unknown>) };
}

beforeEach(() => {
	vi.stubGlobal("fetch", fetched);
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

describe("a PDF's pages", () => {
	it("are drawn in a sandboxed frame that is handed the file and its workers", async () => {
		const { view, frame, post, sent } = await shown();
		expect(line(view)).toBe("Opening the PDF…");
		expect([frame.getAttribute("src"), frame.getAttribute("sandbox"), frame.title]).toEqual([
			PDF_FRAME_URL,
			"allow-scripts",
			"Offer",
		]);
		say(frame, { type: "ready" }, window);
		await turn();
		expect(post).not.toHaveBeenCalled();
		say(frame, { type: "ready" });
		await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
		const [open] = sent();
		expect(open).toMatchObject({ type: "open", dark: false });
		expect(text(open!.bytes as ArrayBuffer)).toBe("%PDF-1.7 pages");
		expect(text(open!.reader as ArrayBuffer)).toBe("bytes of ./reader.js");
		expect(text(open!.painter as ArrayBuffer)).toBe("bytes of ./painter.js");
		say(frame, { type: "opened" });
		expect(view.el.dataset.opened).toBe("true");
		expect(line(view)).toBeUndefined();
		say(frame, { type: "ready" });
		await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(2));
		expect(text(sent()[1]!.bytes as ArrayBuffer)).toBe("%PDF-1.7 pages");
	});

	it("get a font or a decoder by its name, and nothing else of ours", async () => {
		const { frame, sent } = await shown();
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
			["heavy", "This PDF is too heavy to show here. Download it to read it."],
			["<b>", "This PDF is damaged and can't be shown. Download it to try another reader."],
		]) {
			const { view, frame } = await shown();
			say(frame, { type: "failed", why });
			expect([line(view), frameOf(view)], why).toEqual([words, null]);
		}
	});

	it("give way to words when opening or drawing takes too long, but not while nobody looks", async () => {
		vi.useFakeTimers();
		const opening = await shown();
		await vi.advanceTimersByTimeAsync(PDF_OPENS_MS - 1);
		expect(frameOf(opening.view)).not.toBeNull();
		await vi.advanceTimersByTimeAsync(1);
		expect([line(opening.view), frameOf(opening.view)]).toEqual([
			"This PDF is too heavy to show here. Download it to read it.",
			null,
		]);

		const drawing = await shown();
		for (const type of ["ready", "opened", "drawing", "drawn"]) {
			say(drawing.frame, { type });
			await turn();
		}
		await vi.advanceTimersByTimeAsync(10 * PDF_DRAWS_MS);
		expect(frameOf(drawing.view)).not.toBeNull();
		Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
		say(drawing.frame, { type: "drawing" });
		await vi.advanceTimersByTimeAsync(3 * PDF_DRAWS_MS);
		expect(frameOf(drawing.view)).not.toBeNull();
		Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
		await vi.advanceTimersByTimeAsync(PDF_DRAWS_MS);
		expect(frameOf(drawing.view)).toBeNull();
	});

	it("are not looked for in a file that only calls itself a PDF", async () => {
		for (const bytes of ["<!doctype html>", "", `${" ".repeat(1024)}%PDF-1.7`]) {
			const { view } = await shown(new TextEncoder().encode(bytes));
			expect([line(view), frameOf(view)]).toEqual(["This file is named like a PDF, but it isn't one.", null]);
		}
		expect(frameOf((await shown(new TextEncoder().encode(`${" ".repeat(1019)}%PDF-`))).view)).not.toBeNull();
	});

	it("stop being read when the view goes, and say so when they can't be read", async () => {
		const reading = deferred<Uint8Array>();
		let signal: AbortSignal | undefined;
		const view = new PdfView("Offer", (given) => {
			signal = given;
			return reading.promise;
		});
		view.dispose();
		expect(signal?.aborted).toBe(true);
		reading.resolve(PDF);
		await turn();
		expect(frameOf(view)).toBeNull();
		const failed = new PdfView("Offer", async () => Promise.reject(new Error("offline")));
		views.push(failed);
		await turn();
		expect(line(failed)).toBe("The PDF could not be read just now. Close it and open it again, or download it.");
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
		const read = vi.fn(async () => PDF);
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
