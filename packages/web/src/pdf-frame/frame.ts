import {
	AnnotationMode,
	GlobalWorkerOptions,
	getDocument,
	type PDFDocumentProxy,
	type PDFPageProxy,
	type RenderTask,
	TextLayer,
} from "../vendor/pdfjs/pdf.mjs";
import { free } from "./free.ts";
import { DOCUMENT, type PdfGuardMessage } from "./limits.ts";
import type { PdfData, PdfDataKind, PdfFailure, PdfFrameMessage, PdfOpen } from "./messages.ts";

const MAX_PAGES = 1000;
const MAX_SIDE = 16_384;
const ROUGH_PIXELS = 2_000_000;
const MARGIN = 0.15;
const MAX_TEXT = 20_000;
const TEXT_MS = 10_000;
const DENSITY_MS = 1000;
const LEAVING_MS = 300;
const MOST_STOPS = 2;
const SHEET = `
.text, .words { position: absolute; left: 0; top: 0; z-index: 1; overflow: clip; color: transparent; }
.words { right: 0; bottom: 0; overflow: hidden; font: 8px/1 sans-serif; white-space: pre-wrap; }
.text {
	line-height: 1; text-align: initial; text-size-adjust: none; -webkit-text-size-adjust: none; forced-color-adjust: none; transform-origin: 0 0;
	--text-scale-factor: calc(var(--total-scale-factor) * var(--min-font-size)); --min-font-size-inv: calc(1 / var(--min-font-size));
}
.text[data-main-rotation="90"] { transform: rotate(90deg) translateY(-100%); }
.text[data-main-rotation="180"] { transform: rotate(180deg) translate(-100%, -100%); }
.text[data-main-rotation="270"] { transform: rotate(270deg) translateX(-100%); }
.text :is(span, br) { position: absolute; color: transparent; white-space: pre; cursor: text; transform-origin: 0% 0%; }
.text > span {
	--font-height: 0; --scale-x: 1; --rotate: 0deg; font-size: calc(var(--text-scale-factor) * var(--font-height));
	transform: rotate(var(--rotate)) scaleX(var(--scale-x)) scale(var(--min-font-size-inv));
}
.text ::selection, .words::selection { background: rgb(0 100 255 / 30%); color: transparent; }
.text br::selection { background: transparent; }
`;
const ZOOMS = [1, 1.5, 2, 3, 4, 6, 8];
const LARGEST_FIT = 1.6;
const GAP = 12;
const KINDS: Readonly<Record<string, PdfDataKind>> = {
	cMapUrl: "cmaps",
	standardFontDataUrl: "fonts",
	wasmUrl: "wasm",
};

interface Part {
	readonly across: number;
	readonly left: number;
	readonly top: number;
	readonly width: number;
	readonly height: number;
}

interface Picture extends Part {
	readonly canvas?: HTMLCanvasElement;
}

interface Slot {
	readonly number: number;
	readonly el: HTMLElement;
	width: number;
	height: number;
	left: number;
	top: number;
	tall: number;
	whole?: Picture;
	detail?: Picture;
	layer?: HTMLElement;
	plain?: HTMLElement;
	words?: string;
	unread?: boolean;
	stops: number;
}

const step = () => (Number.isInteger(window.devicePixelRatio) ? window.devicePixelRatio : 1);
const before = (pixel: number) => Math.floor(pixel / step()) * step();
const after = (pixel: number) => Math.ceil(pixel / step()) * step();

class Job {
	readonly slot: Slot;
	readonly kind: "whole" | "detail" | "text";
	readonly part: Part | undefined;
	readonly halted: Promise<never>;
	halt!: () => void;
	task?: RenderTask;
	stopped = false;
	unwanted = false;

	constructor(slot: Slot, kind: Job["kind"], part?: Part) {
		this.slot = slot;
		this.kind = kind;
		this.part = part;
		this.halted = new Promise((_, refuse) => {
			this.halt = () => refuse(new Error("Halted"));
		});
		this.halted.catch(() => undefined);
	}
}

interface Engine {
	readonly pdf: PDFDocumentProxy;
	readonly reader: Worker;
	end(): void;
}

const app = window.parent;
const say = (message: PdfFrameMessage) => app.postMessage(message, "*");
const asked = new Map<string, Promise<ArrayBuffer | null>>();
const wanted = new Map<string, (bytes: ArrayBuffer | null) => void>();
let opened = false;

function fail(why: PdfFailure): void {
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

class TakesOver {
	getNoAlphaContext(canvas: HTMLCanvasElement) {
		const context = canvas.getContext("bitmaprenderer")!;
		return { drawImage: (drawing: ImageBitmap) => context.transferFromImageBitmap(drawing) };
	}
}

function spawn(code: ArrayBuffer): Worker {
	const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
	return new Worker(url);
}

// WHY: the library posts each decoded picture to the painter as a copy and keeps its own, which nothing reads again.
function movePictures(painter: Worker): void {
	const post = painter.postMessage.bind(painter) as (message: unknown, transfer: Transferable[]) => void;
	painter.postMessage = (message: unknown, options?: Transferable[] | StructuredSerializeOptions) => {
		const { action, data } = (message ?? {}) as { readonly action?: unknown; readonly data?: unknown };
		const transfer = Array.isArray(options) ? options : [];
		const pixels =
			action === "obj" ? ((data as unknown[])[3] as { readonly data?: unknown } | null)?.data : undefined;
		post(message, ArrayBuffer.isView(pixels) ? [...transfer, pixels.buffer as ArrayBuffer] : transfer);
	};
}

async function start(message: PdfOpen, heard: (message: PdfGuardMessage) => void): Promise<Engine> {
	const reader = spawn(message.reader);
	const painter = spawn(message.painter);
	movePictures(painter);
	let over = false;
	const end = () => {
		over = true;
		reader.terminate();
		painter.terminate();
	};
	reader.addEventListener("message", (event: MessageEvent<PdfGuardMessage | null>) => {
		if (event.data?.guard && !over) heard(event.data);
	});
	reader.postMessage({ guard: "page", limit: message.limits.page, page: DOCUMENT });
	GlobalWorkerOptions.workerPort = reader;
	GlobalWorkerOptions.rendererPorts = [painter];
	try {
		const pdf = await getDocument({
			data: new Uint8Array(await message.file.arrayBuffer()),
			BinaryDataFactory: FromApp,
			CanvasFactory: TakesOver,
			useWorkerFetch: false,
			cMapUrl: "cmaps/",
			standardFontDataUrl: "fonts/",
			wasmUrl: "wasm/",
			useSystemFonts: false,
			enableXfa: false,
			isImageDecoderSupported: false,
			canvasMaxAreaInBytes: message.limits.view * 4,
		}).promise;
		return { pdf, reader, end };
	} catch (error) {
		end();
		throw error;
	}
}

function make<K extends keyof HTMLElementTagNameMap>(tag: K, style: string, ...children: (Node | string)[]) {
	const element = document.createElement(tag);
	element.style.cssText = style;
	element.append(...children);
	return element;
}

class Pages {
	readonly #open: PdfOpen;
	readonly #pages: number;
	readonly #scroll = make(
		"div",
		"position:absolute;inset:0;overflow:auto scroll;overscroll-behavior:contain;outline:none;isolation:isolate",
	);
	readonly #sheet = make("div", "box-sizing:border-box;min-width:100%;width:max-content;padding:56px 16px 16px");
	readonly #count = make("span", "min-width:64px;text-align:center;font-variant-numeric:tabular-nums");
	readonly #note = make("p", "");
	readonly #slots: Slot[] = [];
	#smaller: HTMLButtonElement;
	#larger: HTMLButtonElement;
	#zoom = 0;
	#room = 0;
	#density = 0;
	#job: Job | undefined;
	#begun: (() => void) | undefined;
	#engine: Engine;
	#stopped = false;
	#kept: PDFPageProxy | undefined;

	constructor(engine: Engine, open: PdfOpen, first: { width: number; height: number }) {
		this.#engine = engine;
		this.#open = open;
		this.#pages = engine.pdf.numPages;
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
		const shown = Math.min(this.#pages, MAX_PAGES);
		for (let number = 1; number <= shown; number++) {
			const el = make(
				"div",
				"position:relative;margin:0 auto;background:#fff;box-shadow:0 1px 4px rgb(0 0 0 / 30%)",
			);
			el.setAttribute("role", "group");
			el.setAttribute(
				"aria-label",
				open.words.page.replace("{page}", String(number)).replace("{pages}", String(this.#pages)),
			);
			this.#slots.push({ number, el, ...first, left: 0, top: 0, tall: 0, stops: 0 });
			this.#sheet.append(el);
		}
		if (shown < this.#pages)
			this.#sheet.append(
				this.#said(
					make("p", ""),
					open.words.more.replace("{shown}", String(shown)).replace("{pages}", String(this.#pages)),
				),
			);
		this.#scroll.tabIndex = 0;
		this.#scroll.append(this.#sheet);
		this.#scroll.addEventListener("scroll", () => this.#look(), { passive: true });
		document.body.style.cssText = `margin:0;height:100%;overflow:hidden;background:${open.dark ? "#1b1b1a" : "#e7e7e4"}`;
		document.body.replaceChildren(this.#scroll, bar);
		window.addEventListener("resize", () => this.#lay());
		window.addEventListener("keydown", (pressed) => {
			if (pressed.key === "Escape" && !pressed.isComposing && !pressed.defaultPrevented) say({ type: "escape" });
		});
		// WHY: no event tells a sandboxed frame in every browser that its window moved to a screen of another density.
		setInterval(() => {
			if (window.devicePixelRatio !== this.#density) this.#lay();
		}, DENSITY_MS);
		this.#lay();
	}

	heard(message: PdfGuardMessage): void {
		const job = this.#job;
		if (message.guard === "begun") this.#begun?.();
		else if (message.guard === "incomplete") {
			if (job?.kind !== "text") this.incomplete();
		} else if (job && (message.page === job.slot.number || message.page === DOCUMENT)) this.#stop(job);
		else this.#stopped = true;
	}

	#stop(job: Job): void {
		this.#stopped = job.stopped = true;
		this.#engine.end();
		job.halt();
	}

	#mayTryAgain({ slot, stopped }: Job): boolean {
		if (stopped) slot.stops++;
		return stopped && slot.stops < MOST_STOPS;
	}

	incomplete(): void {
		if (this.#note.hidden) this.#said(this.#note, this.#open.words.incomplete);
		this.#note.hidden = false;
		this.#measure();
	}

	#said(line: HTMLElement, words: string): HTMLElement {
		line.textContent = words;
		line.style.cssText = `box-sizing:border-box;max-width:640px;margin:0 auto ${GAP}px;padding:10px 14px;border-radius:10px;background:${this.#open.dark ? "#4a3a18" : "#fdf0d5"};color:${this.#open.dark ? "#f6ead0" : "#3d2e0a"};font:14px/1.45 system-ui,sans-serif`;
		return line;
	}

	#width(slot: Slot): number {
		return Math.max(1, Math.round(Math.min(this.#room / slot.width, LARGEST_FIT) * slot.width * ZOOMS[this.#zoom]!));
	}

	#lay(): void {
		const place = this.#place();
		this.#density = window.devicePixelRatio;
		const middle = (this.#scroll.scrollLeft + this.#scroll.clientWidth / 2) / this.#scroll.scrollWidth;
		this.#room = Math.max(120, this.#scroll.clientWidth - 32);
		for (const slot of this.#slots) {
			const width = this.#width(slot);
			slot.el.style.width = `${width}px`;
			slot.el.style.height = `${Math.max(1, Math.ceil((width * slot.height) / slot.width))}px`;
			slot.el.style.marginBottom = `${GAP}px`;
			slot.el.style.setProperty("--total-scale-factor", String(width / slot.width));
			this.#put(slot, slot.whole);
			this.#put(slot, slot.detail);
		}
		this.#measure();
		if (place) this.#scroll.scrollTop = place.slot.top + place.part * place.slot.tall;
		this.#scroll.scrollLeft = middle * this.#scroll.scrollWidth - this.#scroll.clientWidth / 2;
		this.#smaller.disabled = this.#zoom === 0;
		this.#larger.disabled = this.#zoom === ZOOMS.length - 1;
		for (const button of [this.#smaller, this.#larger]) button.style.opacity = button.disabled ? "0.35" : "1";
		this.#look();
	}

	#measure(): void {
		for (const slot of this.#slots) {
			slot.left = slot.el.offsetLeft;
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
		this.#zoom = Math.max(0, Math.min(ZOOMS.length - 1, this.#zoom + by));
		this.#lay();
	}

	#put(slot: Slot, picture: Picture | undefined): void {
		if (!picture?.canvas) return;
		const size = this.#width(slot) / picture.across;
		const { style } = picture.canvas;
		style.left = `${picture.left * size}px`;
		style.top = `${picture.top * size}px`;
		style.width = `${picture.width * size}px`;
		style.height = `${picture.height * size}px`;
	}

	#drop(slot: Slot, kind: "whole" | "detail"): void {
		const canvas = slot[kind]?.canvas;
		if (canvas) {
			canvas.width = canvas.height = 0;
			canvas.remove();
		}
		slot[kind] = undefined;
	}

	#whole(slot: Slot): Part {
		const shape = slot.width / slot.height;
		const full = this.#width(slot) * window.devicePixelRatio;
		const within = (pixels: number) => Math.min(Math.sqrt(pixels * shape), MAX_SIDE, MAX_SIDE * shape);
		const across =
			full <= within(this.#open.limits.picture)
				? full
				: Math.min(full, Math.max(1, Math.floor(within(ROUGH_PIXELS))));
		return {
			across,
			left: 0,
			top: 0,
			width: Math.max(1, Math.floor(across)),
			height: after(across / shape),
		};
	}

	#detail(slot: Slot, whole: Part): Part | undefined {
		const { scrollLeft, scrollTop, clientWidth, clientHeight } = this.#scroll;
		const sharp = Math.min(window.devicePixelRatio, Math.sqrt(this.#open.limits.view / (clientWidth * clientHeight)));
		const across = this.#width(slot) * sharp;
		if (across <= whole.across) return undefined;
		const down = (across * slot.height) / slot.width;
		const pane = { width: clientWidth * sharp, height: clientHeight * sharp };
		const left = (scrollLeft - slot.left) * sharp;
		const top = (scrollTop - slot.top) * sharp;
		const around = (margin: number) => {
			const from = {
				left: Math.max(0, before(left - margin * pane.width)),
				top: Math.max(0, before(top - margin * pane.height)),
			};
			return {
				across,
				...from,
				width: after(Math.min(across, left + (1 + margin) * pane.width)) - from.left,
				height: after(Math.min(down, top + (1 + margin) * pane.height)) - from.top,
			};
		};
		const seen = around(0);
		if (seen.width < 1 || seen.height < 1) return undefined;
		const held = [
			slot.detail,
			this.#job?.slot === slot && this.#job.kind === "detail" ? this.#job.part : undefined,
		].find(
			(part) =>
				part?.across === across &&
				part.left <= seen.left &&
				part.top <= seen.top &&
				part.left + part.width >= seen.left + seen.width &&
				part.top + part.height >= seen.top + seen.height,
		);
		const room = (Math.sqrt(this.#open.limits.view / (pane.width * pane.height)) - 1) / 2;
		return held ?? around(Math.min(MARGIN, room));
	}

	#look(): void {
		const top = this.#scroll.scrollTop;
		const bottom = top + this.#scroll.clientHeight;
		const middle = (top + bottom) / 2;
		const reach = (bottom - top) * this.#open.limits.ahead;
		const away = (slot: Slot) => Math.max(0, slot.top - middle, middle - slot.top - slot.tall);
		const near = [...this.#slots].sort((a, b) => away(a) - away(b)).slice(0, this.#open.limits.held);
		const within = (more: number) =>
			near.filter((slot) => slot.top < bottom + more && slot.top + slot.tall > top - more);
		const seen = within(0);
		const current = near[0];
		if (current) this.#count.textContent = `${current.number} / ${this.#pages}`;
		const sharp: Job[] = [];
		const whole: Job[] = [];
		for (const slot of within(reach)) {
			const part = this.#whole(slot);
			const ended = slot.stops >= MOST_STOPS;
			const fits = ended || slot.whole?.across === part.across;
			if (!fits) whole.push(new Job(slot, "whole", part));
			const detail = seen.includes(slot) && !ended ? this.#detail(slot, part) : undefined;
			if (!detail) {
				if (fits) this.#drop(slot, "detail");
			} else if (detail !== slot.detail) sharp.push(new Job(slot, "detail", detail));
			// WHY: stretched under the sharp part it is not seen, and browsers keep tiles of it for several screens.
			if (slot.whole?.canvas)
				slot.whole.canvas.hidden =
					detail !== undefined && detail === slot.detail && slot.detail.canvas !== undefined;
		}
		for (const slot of this.#slots) {
			if (!near.includes(slot)) this.#drop(slot, "whole");
			if (!seen.includes(slot)) this.#drop(slot, "detail");
			if (!near.includes(slot)) {
				slot.stops = 0;
				this.#rest(slot);
			}
		}
		const jobs = [...whole.filter(({ slot }) => seen.includes(slot) && !slot.whole), ...sharp, ...whole];
		const next = jobs[0];
		const now = this.#job;
		if (now) {
			const wanted = jobs.some(
				({ slot, kind, part }) =>
					slot === now.slot &&
					kind === now.kind &&
					(part === now.part || (kind === "whole" && part?.across === now.part?.across)),
			);
			if (next && (!wanted || (seen.includes(next.slot) && !seen.includes(now.slot)))) {
				now.unwanted = true;
				now.task?.cancel();
			}
			return;
		}
		if (next) {
			void this.#draw(next);
			return;
		}
		const unread =
			near.find((slot) => slot.whole && slot.stops < MOST_STOPS && !slot.layer && !slot.unread) ??
			this.#slots.find(
				(slot) =>
					slot.number <= this.#open.limits.words &&
					slot.words === undefined &&
					!slot.unread &&
					!near.includes(slot),
			);
		if (unread) void this.#read(new Job(unread, "text"), near.includes(unread));
	}

	async #page(job: Job): Promise<PDFPageProxy | undefined> {
		if (this.#stopped) {
			this.#stopped = false;
			this.#engine.end();
			await new Promise((done) => setTimeout(done, LEAVING_MS));
			this.#kept = undefined;
			this.#engine = await start(this.#open, (message) => this.heard(message));
		}
		const { pdf, reader } = this.#engine;
		const { slot } = job;
		const begun = new Promise<void>((done) => {
			this.#begun = done;
		});
		reader.postMessage({ guard: "page", limit: this.#open.limits.page, page: slot.number });
		await Promise.race([begun, job.halted]);
		const page = await Promise.race([pdf.getPage(slot.number), job.halted]);
		const size = page.getViewport({ scale: 1 });
		if (Math.abs(size.width - slot.width) <= 0.5 && Math.abs(size.height - slot.height) <= 0.5) return page;
		slot.width = size.width;
		slot.height = size.height;
		this.#job = undefined;
		this.#lay();
		return undefined;
	}

	async #draw(job: Job): Promise<void> {
		const { slot, part } = job;
		const kind = job.kind as "whole" | "detail";
		if (!part) return;
		this.#job = job;
		say({ type: "drawing" });
		try {
			const page = await this.#page(job);
			if (!page || job.unwanted) return;
			if (this.#kept !== page) this.#kept?.cleanup();
			this.#kept = page;
			const canvas = make("canvas", "position:absolute");
			canvas.width = part.width;
			canvas.height = part.height;
			job.task = page.render({
				canvas,
				viewport: page.getViewport({ scale: part.across / slot.width, offsetX: -part.left, offsetY: -part.top }),
				annotationMode: AnnotationMode.ENABLE,
				background: "#ffffff",
			});
			await Promise.race([job.task.promise, job.halted]);
			for (const [, held] of page.objs) free(held?.data);
			this.#drop(slot, kind);
			slot[kind] = { ...part, canvas };
			slot.stops = 0;
			this.#put(slot, slot[kind]);
			if (kind === "whole") slot.el.prepend(canvas);
			else slot.el.append(canvas);
		} catch (error) {
			if ((error as Error | null)?.name !== "RenderingCancelledException" && !this.#mayTryAgain(job)) {
				if (kind === "detail") this.#drop(slot, kind);
				slot[kind] = { ...part, canvas: slot[kind]?.canvas };
				if (job.stopped && !this.#slots.some(({ whole }) => whole?.canvas)) fail("heavy");
				else this.incomplete();
			}
		} finally {
			say({ type: "drawn" });
			this.#end(job);
		}
	}

	#end(job: Job): void {
		if (this.#job === job) this.#job = undefined;
		if (!this.#job) this.#look();
	}

	async #read(job: Job, near: boolean): Promise<void> {
		const { slot } = job;
		this.#job = job;
		let inTime = true;
		const late = setTimeout(() => {
			inTime = false;
			this.#stop(job);
		}, TEXT_MS);
		try {
			const page = await this.#page(job);
			if (!page) return;
			const content = await Promise.race([page.getTextContent(), job.halted]);
			slot.words = content.items
				.map((item) => (item.str ?? "") + (item.hasEOL ? "\n" : " "))
				.join("")
				.slice(0, MAX_TEXT);
			if (near) {
				const layer = make("div", "");
				layer.className = "text";
				const viewport = page.getViewport({ scale: 1 });
				await Promise.race([
					new TextLayer({ textContentSource: content, container: layer, viewport }).render(),
					job.halted,
				]);
				const turned = viewport.rotation % 180 !== 0;
				layer.style.width = `calc(var(--total-scale-factor) * ${turned ? slot.height : slot.width}px)`;
				layer.style.height = `calc(var(--total-scale-factor) * ${turned ? slot.width : slot.height}px)`;
				slot.plain?.remove();
				slot.plain = undefined;
				slot.layer?.remove();
				slot.layer = layer;
				slot.el.append(layer);
			} else this.#rest(slot);
		} catch {
			slot.unread = !(job.stopped && inTime && slot.unread === undefined);
		} finally {
			clearTimeout(late);
			this.#end(job);
		}
	}

	#rest(slot: Slot): void {
		slot.layer?.remove();
		slot.layer = undefined;
		if (slot.plain || !slot.words?.trim() || slot.number > this.#open.limits.words) return;
		slot.plain = make("div", "", slot.words);
		slot.plain.className = "words";
		slot.el.append(slot.plain);
	}
}

async function open(message: PdfOpen): Promise<void> {
	document.documentElement.lang = message.language;
	document.documentElement.style.cssText = `height:100%;color-scheme:${message.dark ? "dark" : "light"}`;
	const sheet = new CSSStyleSheet();
	sheet.replaceSync(SHEET);
	document.adoptedStyleSheets = [sheet];
	let pages: Pages | undefined;
	let incomplete = false;
	const heard = (said: PdfGuardMessage) => {
		if (pages) pages.heard(said);
		else if (said.guard === "heavy") fail("heavy");
		else if (said.guard === "incomplete") incomplete = true;
	};
	try {
		const engine = await start(message, heard);
		const { width, height } = (await engine.pdf.getPage(1)).getViewport({ scale: 1 });
		say({ type: "opened" });
		pages = new Pages(engine, message, { width, height });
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
