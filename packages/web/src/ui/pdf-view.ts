import type { PdfData, PdfDataKind, PdfFailure, PdfFrameMessage, PdfOpen } from "../pdf-frame/messages.ts";
import { h } from "./dom.ts";
import { presentationLocale, t } from "./preferences.ts";

declare const __QORPERA_PDF__: { readonly reader: string; readonly painter: string; readonly data: string } | undefined;

export const PDF_FRAME_URL = "./pdf-preview/";
export const PDF_OPENS_MS = 20_000;
export const PDF_DRAWS_MS = 30_000;
const DATA_NAME = /^[\w-]+\.(?:bcmap|pfb|ttf|wasm)$/;
const KINDS: ReadonlySet<PdfDataKind> = new Set(["cmaps", "fonts", "wasm"]);

type Trouble = PdfFailure | "unread" | "not-a-pdf" | "slow" | "unavailable";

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
		case "heavy":
		case "slow":
			return t("This PDF is too heavy to show here. Download it to read it.");
		case "unavailable":
			return t("The PDF can't be shown just now. Download it to read it.");
	}
}

function startsAsPdf(bytes: Uint8Array): boolean {
	return new TextDecoder("latin1").decode(bytes.subarray(0, 1024)).includes("%PDF-");
}

// WHY: an element on the page keeps its view answering the frame; one that is dropped without dispose lets go of both.
const viewOf = new WeakMap<HTMLElement, PdfView>();
const forgotten = new FinalizationRegistry<AbortController>((stop) => stop.abort());

export class PdfView {
	readonly el: HTMLElement;
	readonly #title: string;
	readonly #stop = new AbortController();
	#bytes: Uint8Array | undefined;
	#frame: HTMLIFrameElement | undefined;
	#waits = 0;
	#timer: ReturnType<typeof setTimeout> | undefined;

	constructor(title: string, read: (signal: AbortSignal) => Promise<Uint8Array>) {
		this.#title = title;
		this.el = h("div", { class: "pdf-view" }, this.#line(t("Opening the PDF…")));
		const view = new WeakRef(this);
		window.addEventListener("message", (event) => void view.deref()?.hear(event), { signal: this.#stop.signal });
		viewOf.set(this.el, this);
		forgotten.register(this, this.#stop);
		read(this.#stop.signal).then(
			(bytes) => this.#show(bytes),
			() => this.#fail("unread"),
		);
	}

	dispose(): void {
		this.#stop.abort();
		clearTimeout(this.#timer);
		this.#frame?.remove();
		this.#frame = undefined;
		this.#bytes = undefined;
	}

	#line(text: string): HTMLElement {
		return h("p", { class: "pdf-view-line", role: "status" }, text);
	}

	#show(bytes: Uint8Array): void {
		if (this.#stop.signal.aborted) return;
		if (!startsAsPdf(bytes)) {
			this.#fail("not-a-pdf");
			return;
		}
		this.#bytes = bytes;
		this.#frame = h("iframe", {
			class: "pdf-view-frame",
			src: PDF_FRAME_URL,
			title: this.#title,
			sandbox: "allow-scripts",
			referrerpolicy: "no-referrer",
		});
		this.el.append(this.#frame);
		this.#watch(1, PDF_OPENS_MS);
	}

	#fail(trouble: Trouble): void {
		if (this.#stop.signal.aborted) return;
		this.dispose();
		this.el.dataset.trouble = trouble;
		this.el.replaceChildren(this.#line(words(trouble)));
	}

	#watch(change: number, ms: number): void {
		clearTimeout(this.#timer);
		this.#waits = Math.max(0, this.#waits + change);
		if (!this.#waits) return;
		this.#timer = setTimeout(() => {
			if (document.visibilityState === "hidden") this.#watch(0, ms);
			else this.#fail("slow");
		}, ms);
	}

	#say(message: PdfOpen | PdfData, transfer: Transferable[]): void {
		this.#frame?.contentWindow?.postMessage(message, "*", transfer);
	}

	private async hear(event: MessageEvent<PdfFrameMessage | null>): Promise<void> {
		if (!this.#frame || event.source !== this.#frame.contentWindow) return;
		const message = event.data;
		switch (message?.type) {
			case "ready":
				return this.#open();
			case "opened":
				this.el.dataset.opened = "true";
				this.el.querySelector(".pdf-view-line")?.remove();
				return this.#watch(-1, PDF_DRAWS_MS);
			case "drawing":
				return this.#watch(1, PDF_DRAWS_MS);
			case "drawn":
				return this.#watch(-1, PDF_DRAWS_MS);
			case "want":
				return this.#give(message.kind, message.name);
			case "failed":
				return this.#fail(["password", "damaged", "heavy"].includes(message.why) ? message.why : "damaged");
		}
	}

	async #open(): Promise<void> {
		const { reader, painter } = urls();
		try {
			const scripts = await Promise.all([asset(reader), asset(painter)]);
			const bytes = this.#bytes?.slice().buffer as ArrayBuffer | undefined;
			if (!bytes) return;
			this.#waits = 0;
			this.#watch(1, PDF_OPENS_MS);
			this.#say(
				{
					type: "open",
					bytes,
					reader: scripts[0].slice(0),
					painter: scripts[1].slice(0),
					dark: document.documentElement.dataset.theme === "dark",
					language: presentationLocale(),
					words: {
						page: t("Page {page} of {pages}"),
						larger: t("Larger"),
						smaller: t("Smaller"),
						more: t("Only the first {shown} of {pages} pages are shown here. Download the PDF to read them all."),
						incomplete: t("Parts of this PDF could not be drawn. Download it to see all of it."),
					},
				},
				[bytes],
			);
		} catch {
			this.#fail("unavailable");
		}
	}

	async #give(kind: PdfDataKind, name: string): Promise<void> {
		const known = KINDS.has(kind) && DATA_NAME.test(name);
		const bytes = known ? await asset(`${urls().data}${kind}/${name}`).catch(() => null) : null;
		this.#say({ type: "data", kind, name, bytes: bytes?.slice(0) ?? null }, []);
	}
}
