import {
	AnnotationMode,
	GlobalWorkerOptions,
	getDocument,
	type PDFDocumentProxy,
	type RenderTask,
} from "../vendor/pdfjs/pdf.mjs";
import { MAX_IMAGE_PIXELS, type PdfGuardMessage } from "./limits.ts";
import type { PdfData, PdfDataKind, PdfFailure, PdfFrameMessage, PdfOpen, PdfWords } from "./messages.ts";

const MAX_PAGES = 1000;
const MAX_CANVASES = 5;
const MAX_CANVAS_PIXELS = 16_777_216;
const MAX_TEXT = 20_000;
const ZOOMS = [1, 1.5, 2, 3, 4, 6, 8];
const LARGEST_FIT = 1.6;
const GAP = 12;
const KINDS: Readonly<Record<string, PdfDataKind>> = {
	cMapUrl: "cmaps",
	standardFontDataUrl: "fonts",
	wasmUrl: "wasm",
};

interface Slot {
	readonly number: number;
	readonly el: HTMLElement;
	width: number;
	height: number;
	top: number;
	tall: number;
	drawnAt?: number;
	canvas?: HTMLCanvasElement;
}

const app = window.parent;
const say = (message: PdfFrameMessage) => app.postMessage(message, "*");
const asked = new Map<string, Promise<ArrayBuffer | null>>();
const wanted = new Map<string, (bytes: ArrayBuffer | null) => void>();
const workers: Worker[] = [];
let opened = false;

function fail(why: PdfFailure): void {
	for (const worker of workers.splice(0)) worker.terminate();
	say({ type: "failed", why });
}

class FromApp {
	fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
		const from = KINDS[kind];
		if (!from) return Promise.reject(new Error(`No data of the kind ${kind}`));
		const key = `${from}/${filename}`;
		let asking = asked.get(key);
		if (!asking) {
			asking = new Promise((done) => wanted.set(key, done));
			asked.set(key, asking);
			say({ type: "want", kind: from, name: filename });
		}
		return asking.then((bytes) => {
			if (!bytes) throw new Error(`No ${filename}`);
			return new Uint8Array(bytes.slice(0));
		});
	}
}

function spawn(code: ArrayBuffer): Worker {
	const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
	const worker = new Worker(url);
	workers.push(worker);
	return worker;
}

function make<K extends keyof HTMLElementTagNameMap>(tag: K, style: string, ...children: (Node | string)[]) {
	const element = document.createElement(tag);
	element.style.cssText = style;
	element.append(...children);
	return element;
}

class Pages {
	readonly #document: PDFDocumentProxy;
	readonly #words: PdfWords;
	readonly #reader: Worker;
	readonly #dark: boolean;
	readonly #scroll = make(
		"div",
		"position:absolute;inset:0;overflow:auto scroll;overscroll-behavior:contain;outline:none",
	);
	readonly #sheet = make("div", "box-sizing:border-box;min-width:100%;width:max-content;padding:56px 16px 16px");
	readonly #count = make("span", "min-width:64px;text-align:center;font-variant-numeric:tabular-nums");
	readonly #note = make("p", "");
	readonly #slots: Slot[] = [];
	#smaller: HTMLButtonElement;
	#larger: HTMLButtonElement;
	#zoom = 0;
	#room = 0;
	#drawing: { readonly slot: Slot; readonly width: number; task?: RenderTask } | undefined;

	constructor(pdf: PDFDocumentProxy, reader: Worker, open: PdfOpen, first: { width: number; height: number }) {
		this.#document = pdf;
		this.#reader = reader;
		this.#words = open.words;
		this.#dark = open.dark;
		const ink = open.dark ? "#f2f2f0" : "#191918";
		const ground = open.dark ? "#2c2c2b" : "#ffffff";
		const key = (label: string, name: string, by: number) => {
			const button = make(
				"button",
				`all:unset;box-sizing:border-box;width:40px;height:40px;border-radius:10px;font-size:22px;line-height:40px;text-align:center`,
				label,
			);
			button.type = "button";
			button.title = name;
			button.setAttribute("aria-label", name);
			button.onclick = () => this.#resize(by);
			button.onfocus = () => {
				button.style.outline = button.matches(":focus-visible") ? "2px solid currentColor" : "";
			};
			button.onblur = () => {
				button.style.outline = "";
			};
			return button;
		};
		this.#smaller = key("−", open.words.smaller, -1);
		this.#larger = key("+", open.words.larger, 1);
		const bar = make(
			"div",
			`position:absolute;top:8px;left:50%;transform:translateX(-50%);display:flex;align-items:center;gap:4px;padding:2px 6px;border-radius:14px;background:${ground};color:${ink};box-shadow:0 1px 6px rgb(0 0 0 / 28%);font:14px system-ui,sans-serif`,
			this.#smaller,
			this.#count,
			this.#larger,
		);
		this.#note.hidden = true;
		this.#note.setAttribute("role", "status");
		this.#sheet.append(this.#note);
		const shown = Math.min(pdf.numPages, MAX_PAGES);
		for (let number = 1; number <= shown; number++) {
			const el = make(
				"div",
				"position:relative;margin:0 auto;background:#fff;box-shadow:0 1px 4px rgb(0 0 0 / 30%)",
			);
			el.setAttribute("role", "img");
			el.setAttribute(
				"aria-label",
				this.#words.page.replace("{page}", String(number)).replace("{pages}", String(pdf.numPages)),
			);
			this.#slots.push({ number, el, ...first, top: 0, tall: 0 });
			this.#sheet.append(el);
		}
		if (shown < pdf.numPages)
			this.#sheet.append(
				this.#said(
					make("p", ""),
					this.#words.more.replace("{shown}", String(shown)).replace("{pages}", String(pdf.numPages)),
				),
			);
		this.#scroll.tabIndex = 0;
		this.#scroll.append(this.#sheet);
		this.#scroll.addEventListener("scroll", () => this.#look(), { passive: true });
		document.body.style.cssText = `margin:0;height:100%;overflow:hidden;background:${open.dark ? "#1b1b1a" : "#e7e7e4"}`;
		document.body.replaceChildren(this.#scroll, bar);
		window.addEventListener("resize", () => this.#lay());
		this.#lay();
	}

	incomplete(): void {
		if (this.#note.hidden) this.#said(this.#note, this.#words.incomplete);
		this.#note.hidden = false;
		this.#measure();
	}

	#said(line: HTMLElement, words: string): HTMLElement {
		line.textContent = words;
		line.style.cssText = `box-sizing:border-box;max-width:640px;margin:0 auto ${GAP}px;padding:10px 14px;border-radius:10px;background:${this.#dark ? "#4a3a18" : "#fdf0d5"};color:${this.#dark ? "#f6ead0" : "#3d2e0a"};font:14px/1.45 system-ui,sans-serif`;
		return line;
	}

	#width(slot: Slot): number {
		return Math.max(1, Math.round(Math.min(this.#room / slot.width, LARGEST_FIT) * slot.width * ZOOMS[this.#zoom]!));
	}

	#lay(): void {
		const place = this.#place();
		this.#room = Math.max(120, this.#scroll.clientWidth - 32);
		for (const slot of this.#slots) {
			const width = this.#width(slot);
			slot.el.style.width = `${width}px`;
			slot.el.style.height = `${Math.max(1, Math.round((width * slot.height) / slot.width))}px`;
			slot.el.style.marginBottom = `${GAP}px`;
		}
		this.#measure();
		if (place) this.#scroll.scrollTop = place.slot.top + place.part * place.slot.tall;
		this.#smaller.disabled = this.#zoom === 0;
		this.#larger.disabled = this.#zoom === ZOOMS.length - 1;
		for (const button of [this.#smaller, this.#larger]) button.style.opacity = button.disabled ? "0.35" : "1";
		this.#look();
	}

	#measure(): void {
		for (const slot of this.#slots) {
			slot.top = slot.el.offsetTop;
			slot.tall = slot.el.offsetHeight;
		}
	}

	#place(): { slot: Slot; part: number } | undefined {
		const top = this.#scroll.scrollTop;
		const slot = this.#slots.find((each) => each.top + each.tall > top + 1);
		return slot && top > 0 ? { slot, part: Math.max(0, top - slot.top) / Math.max(1, slot.tall) } : undefined;
	}

	#resize(by: number): void {
		const middle = (this.#scroll.scrollLeft + this.#scroll.clientWidth / 2) / this.#scroll.scrollWidth;
		this.#zoom = Math.max(0, Math.min(ZOOMS.length - 1, this.#zoom + by));
		this.#lay();
		this.#scroll.scrollLeft = middle * this.#scroll.scrollWidth - this.#scroll.clientWidth / 2;
	}

	#look(): void {
		const top = this.#scroll.scrollTop;
		const bottom = top + this.#scroll.clientHeight;
		const middle = (top + bottom) / 2;
		const away = (slot: Slot) => Math.max(0, slot.top - middle, middle - slot.top - slot.tall);
		const near = [...this.#slots].sort((a, b) => away(a) - away(b)).slice(0, MAX_CANVASES);
		const current = near[0];
		if (current) this.#count.textContent = `${current.number} / ${this.#document.numPages}`;
		for (const slot of this.#slots)
			if (slot.canvas && !near.includes(slot)) {
				slot.canvas.width = slot.canvas.height = 0;
				slot.canvas.remove();
				slot.canvas = undefined;
				slot.drawnAt = undefined;
			}
		const reach = bottom - top;
		const next = near.find(
			(slot) =>
				slot.drawnAt !== this.#width(slot) && slot.top < bottom + reach && slot.top + slot.tall > top - reach,
		);
		const now = this.#drawing;
		if (now) {
			if (
				next &&
				(now.slot !== next || now.width !== this.#width(next)) &&
				(!near.includes(now.slot) || now.width !== this.#width(now.slot))
			)
				now.task?.cancel();
			return;
		}
		if (next) void this.#draw(next);
	}

	async #draw(slot: Slot): Promise<void> {
		const now: { slot: Slot; width: number; task?: RenderTask } = { slot, width: this.#width(slot) };
		this.#drawing = now;
		this.#reader.postMessage({ guard: "page" });
		say({ type: "drawing" });
		try {
			const page = await this.#document.getPage(slot.number);
			const size = page.getViewport({ scale: 1 });
			if (Math.abs(size.width - slot.width) > 0.5 || Math.abs(size.height - slot.height) > 0.5) {
				slot.width = size.width;
				slot.height = size.height;
				this.#drawing = undefined;
				this.#lay();
				return;
			}
			const sharp = Math.min(
				window.devicePixelRatio || 1,
				Math.sqrt(MAX_CANVAS_PIXELS / (now.width * ((now.width * size.height) / size.width))),
			);
			const viewport = page.getViewport({ scale: (now.width / size.width) * sharp });
			const canvas = make("canvas", "position:absolute;inset:0;width:100%;height:100%");
			canvas.width = Math.max(1, Math.floor(viewport.width));
			canvas.height = Math.max(1, Math.floor(viewport.height));
			now.task = page.render({ canvas, viewport, annotationMode: AnnotationMode.ENABLE, background: "#ffffff" });
			await now.task.promise;
			slot.canvas?.remove();
			slot.el.append(canvas);
			const first = slot.canvas === undefined;
			slot.canvas = canvas;
			slot.drawnAt = now.width;
			if (first) void this.#read(slot);
		} catch (error) {
			if ((error as Error | null)?.name !== "RenderingCancelledException") {
				slot.drawnAt = now.width;
				this.incomplete();
			}
		} finally {
			say({ type: "drawn" });
			if (this.#drawing === now) this.#drawing = undefined;
			if (!this.#drawing) this.#look();
		}
	}

	async #read(slot: Slot): Promise<void> {
		const page = await this.#document.getPage(slot.number);
		const { items } = await page.getTextContent().catch(() => ({ items: [] }));
		const text = items.map((item) => (item.str ?? "") + (item.hasEOL ? "\n" : " ")).join("");
		if (text.trim())
			slot.el.setAttribute("aria-label", `${slot.el.getAttribute("aria-label")}. ${text.slice(0, MAX_TEXT)}`);
	}
}

async function open(message: PdfOpen): Promise<void> {
	document.documentElement.lang = message.language;
	document.documentElement.style.cssText = `height:100%;color-scheme:${message.dark ? "dark" : "light"}`;
	const reader = spawn(message.reader);
	let pages: Pages | undefined;
	let incomplete = false;
	reader.addEventListener("message", (event: MessageEvent<PdfGuardMessage | null>) => {
		if (event.data?.guard === "heavy") fail("heavy");
		if (event.data?.guard === "incomplete") {
			incomplete = true;
			pages?.incomplete();
		}
	});
	GlobalWorkerOptions.workerPort = reader;
	GlobalWorkerOptions.rendererPorts = [spawn(message.painter)];
	try {
		const pdf = await getDocument({
			data: new Uint8Array(message.bytes),
			BinaryDataFactory: FromApp,
			useWorkerFetch: false,
			cMapUrl: "cmaps/",
			standardFontDataUrl: "fonts/",
			wasmUrl: "wasm/",
			useSystemFonts: false,
			enableXfa: false,
			isImageDecoderSupported: false,
			maxImageSize: MAX_IMAGE_PIXELS,
			canvasMaxAreaInBytes: MAX_CANVAS_PIXELS * 4,
		}).promise;
		const { width, height } = (await pdf.getPage(1)).getViewport({ scale: 1 });
		say({ type: "opened" });
		pages = new Pages(pdf, reader, message, { width, height });
		if (incomplete) pages.incomplete();
	} catch (error) {
		fail((error as Error | null)?.name === "PasswordException" ? "password" : "damaged");
	}
}

window.addEventListener("message", (event: MessageEvent<PdfOpen | PdfData | null>) => {
	if (event.source !== app) return;
	const message = event.data;
	if (message?.type === "data") {
		const key = `${message.kind}/${message.name}`;
		wanted.get(key)?.(message.bytes);
		wanted.delete(key);
	} else if (message?.type === "open" && !opened) {
		opened = true;
		void open(message);
	}
});
say({ type: "ready" });
