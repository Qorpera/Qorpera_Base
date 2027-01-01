import { LARGE_SCREEN, SMALL_DEVICE } from "../pdf-frame/limits.ts";
import type { PdfData, PdfDataKind, PdfFailure, PdfFrameMessage, PdfOpen } from "../pdf-frame/messages.ts";
import { h } from "./dom.ts";
import { presentationLocale, t } from "./preferences.ts";

declare const __QORPERA_PDF__: { readonly reader: string; readonly painter: string; readonly data: string } | undefined;

export const PDF_FRAME_URL = "./pdf-preview/";
export const PDF_LOADS_MS = 60_000;
export const PDF_OPENS_MS = 20_000;
export const PDF_DRAWS_MS = 30_000;
const ASKS_FROM_BYTES = 3 * 1024 * 1024;
const DATA_NAME = /^[\w-]+\.(?:bcmap|pfb|ttf|wasm)$/;
const KINDS: ReadonlySet<PdfDataKind> = new Set(["cmaps", "fonts", "wasm"]);

type Trouble = PdfFailure | "unread" | "not-a-pdf" | "large" | "slow" | "unavailable";

export interface PdfSource {
	readonly title: string;
	readonly bytes: number;
	readonly read: (signal: AbortSignal) => Promise<Blob>;
	readonly asks?: boolean;
}

function small(): boolean {
	const { deviceMemory } = navigator as Navigator & { readonly deviceMemory?: number };
	const touch = (query: string) => window.matchMedia?.(query).matches === true;
	return deviceMemory === undefined ? touch("(any-pointer: coarse)") : deviceMemory <= 4 || touch("(pointer: coarse)");
}

const urls = () =>
	typeof __QORPERA_PDF__ === "object"
		? __QORPERA_PDF__
		: { reader: "./reader.js", painter: "./painter.js", data: "./data/" };
const kept = new Map<string, Promise<ArrayBuffer>>();

function asset(url: string): Promise<ArrayBuffer> {
	let reading = kept.get(url);
	if (!reading) {
		reading = fetch(url).then((response) => {
			if (!response.ok) throw new Error(`${url} answered ${response.status}`);
			return response.arrayBuffer();
		});
		reading.catch(() => kept.delete(url));
		kept.set(url, reading);
	}
	return reading;
}

function words(trouble: Trouble): string {
	switch (trouble) {
		case "unread":
			return t("The PDF could not be read just now. Close it and open it again, or download it.");
		case "not-a-pdf":
			return t("This file is named like a PDF, but it isn't one.");
		case "password":
			return t("This PDF asks for a password. Download it to read it.");
		case "damaged":
			return t("This PDF is damaged and can't be shown. Download it to try another reader.");
		case "large":
			return t("This PDF is too large to show here. Download it to read it.");
		case "heavy":
		case "slow":
			return t("This PDF is too heavy to show here. Download it to read it.");
		case "unavailable":
			return t("What shows a PDF could not be loaded just now. Try again in a moment, or download the PDF.");
	}
}

async function startsAsPdf(file: Blob): Promise<boolean> {
	const start = await file.slice(0, 1024).arrayBuffer();
	return new TextDecoder("latin1").decode(start).includes("%PDF-");
}

// WHY: an element on the page keeps its view answering the frame; one that is dropped without dispose lets go of both.
const viewOf = new WeakMap<HTMLElement, PdfView>();
const forgotten = new FinalizationRegistry<AbortController>((stop) => stop.abort());

export class PdfView {
	readonly el: HTMLElement;
	readonly #source: PdfSource;
	readonly #limits = small() ? SMALL_DEVICE : LARGE_SCREEN;
	readonly #stop = new AbortController();
	#file: Blob | undefined;
	#frame: HTMLIFrameElement | undefined;
	#window: Window | null = null;
	#loads = 0;
	#ready = false;
	#handed = false;
	#waits = 0;
	#timer: ReturnType<typeof setTimeout> | undefined;

	constructor(source: PdfSource) {
		this.#source = source;
		this.el = h("div", { class: "pdf-view" });
		const view = new WeakRef(this);
		window.addEventListener("message", (event) => void view.deref()?.hear(event), { signal: this.#stop.signal });
		viewOf.set(this.el, this);
		forgotten.register(this, this.#stop);
		if (source.bytes > this.#limits.file) this.#fail("large");
		else if (source.asks && this.#limits === SMALL_DEVICE && source.bytes > ASKS_FROM_BYTES)
			this.el.append(
				h(
					"button",
					{ type: "button", class: "btn pdf-view-show", onclick: () => void this.#begin() },
					t("Show the PDF"),
				),
			);
		else void this.#begin();
	}

	dispose(): void {
		this.#stop.abort();
		clearTimeout(this.#timer);
		this.#frame?.remove();
		this.#frame = undefined;
		this.#file = undefined;
	}

	#line(text: string): HTMLElement {
		return h("p", { class: "pdf-view-line", role: "status" }, text);
	}

	async #begin(): Promise<void> {
		this.el.replaceChildren(this.#line(t("Opening the PDF…")));
		try {
			const file = await this.#source.read(this.#stop.signal);
			const fits = await startsAsPdf(file);
			if (this.#stop.signal.aborted) return;
			if (fits) this.#show(file);
			else this.#fail("not-a-pdf");
		} catch {
			this.#fail("unread");
		}
	}

	#show(file: Blob): void {
		this.#file = file;
		this.#frame = h("iframe", {
			class: "pdf-view-frame",
			src: PDF_FRAME_URL,
			title: this.#source.title,
			sandbox: "allow-scripts",
			referrerpolicy: "no-referrer",
			onload: () => this.#arrived("load"),
		});
		this.el.append(this.#frame);
		this.#watch(1, PDF_LOADS_MS, "unavailable");
	}

	#fail(trouble: Trouble): void {
		if (this.#stop.signal.aborted) return;
		this.dispose();
		this.el.dataset.trouble = trouble;
		this.el.replaceChildren(this.#line(words(trouble)));
	}

	#watch(change: number, ms: number, trouble: Trouble): void {
		clearTimeout(this.#timer);
		this.#waits = Math.max(0, this.#waits + change);
		if (!this.#waits) return;
		this.#timer = setTimeout(() => {
			if (document.visibilityState === "hidden") this.#watch(0, ms, trouble);
			else this.#fail(trouble);
		}, ms);
	}

	#say(message: PdfOpen | PdfData): void {
		this.#frame?.contentWindow?.postMessage(message, "*");
	}

	// WHY: a frame put back into the page has a new window and starts over; one window that loads or reports twice has
	// left the page it was given.
	#arrived(how: "load" | "ready"): void {
		const current = this.#frame?.contentWindow;
		if (!current) return;
		if (current !== this.#window) {
			this.#window = current;
			this.#loads = 0;
			this.#ready = this.#handed = false;
			this.#waits = 0;
			this.#watch(1, PDF_LOADS_MS, "unavailable");
		}
		if (how === "ready" ? this.#ready : this.#loads > 0) {
			this.#fail("unavailable");
			return;
		}
		if (how === "ready") this.#ready = true;
		else this.#loads++;
		if (this.#ready && this.#loads && !this.#handed) {
			this.#handed = true;
			void this.#open();
		}
	}

	private async hear(event: MessageEvent<PdfFrameMessage | null>): Promise<void> {
		if (!this.#frame || event.source === null || event.source !== this.#frame.contentWindow) return;
		const message = event.data;
		switch (message?.type) {
			case "ready":
				return this.#arrived("ready");
			case "opened":
				this.el.dataset.opened = "true";
				this.el.querySelector(".pdf-view-line")?.remove();
				return this.#watch(-1, PDF_DRAWS_MS, "slow");
			case "drawing":
				return this.#watch(1, PDF_DRAWS_MS, "slow");
			case "drawn":
				return this.#watch(-1, PDF_DRAWS_MS, "slow");
			case "escape":
				this.#frame.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
				return;
			case "want":
				return this.#give(message.kind, message.name);
			case "failed":
				return this.#fail(["password", "damaged", "heavy"].includes(message.why) ? message.why : "damaged");
		}
	}

	async #open(): Promise<void> {
		const { reader, painter } = urls();
		const to = this.#window;
		try {
			const scripts = await Promise.all([asset(reader), asset(painter)]);
			if (!this.#file || to !== this.#frame?.contentWindow) return;
			this.#waits = 0;
			this.#watch(1, PDF_OPENS_MS, "slow");
			this.#say({
				type: "open",
				file: this.#file,
				reader: scripts[0],
				painter: scripts[1],
				limits: this.#limits,
				dark: document.documentElement.dataset.theme === "dark",
				language: presentationLocale(),
				words: {
					page: t("Page {page} of {pages}"),
					larger: t("Larger"),
					smaller: t("Smaller"),
					more: t("Only the first {shown} of {pages} pages are shown here. Download the PDF to read them all."),
					incomplete: t("Parts of this PDF could not be drawn. Download it to see all of it."),
				},
			});
		} catch {
			this.#fail("unavailable");
		}
	}

	async #give(kind: PdfDataKind, name: string): Promise<void> {
		const known = KINDS.has(kind) && DATA_NAME.test(name);
		const bytes = known ? await asset(`${urls().data}${kind}/${name}`).catch(() => null) : null;
		this.#say({ type: "data", kind, name, bytes });
	}
}
