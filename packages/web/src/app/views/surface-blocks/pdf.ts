import type { StudioBinaryRef } from "@qorpera/contracts";
import { h } from "../../../ui/dom.ts";
import { PdfView } from "../../../ui/pdf-view.ts";
import { t } from "../../../ui/preferences.ts";
import type { StudioBinaryReader } from "../surface-studio-stage.ts";
import { expandButton, type StudioFullscreen } from "./fullscreen.ts";

export interface SurfacePdfCardOptions {
	readonly path: string;
	readonly title: string;
	readonly ref: StudioBinaryRef;
	readonly changed: boolean;
	readonly slug?: string;
	readonly fullscreen?: StudioFullscreen;
}

export function formatPdfBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) return "";
	if (bytes < 1024) return `${Math.round(bytes)} B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function pdfDownloadName(path: string): string {
	const name = path.split("/").at(-1)?.trim();
	return name && /\.pdf$/i.test(name) ? name : "document.pdf";
}

export class SurfacePdfViewer {
	readonly #read: StudioBinaryReader;
	readonly #signal: AbortSignal;
	readonly #lifetime = new AbortController();
	readonly #reads = new Map<string, Promise<Blob>>();
	readonly #urls = new Map<string, string>();
	readonly #views = new Set<WeakRef<PdfView>>();

	constructor(read: StudioBinaryReader, signal: AbortSignal) {
		this.#read = read;
		this.#signal = signal;
		if (signal.aborted) this.dispose();
		else signal.addEventListener("abort", () => this.dispose(), { once: true, signal: this.#lifetime.signal });
	}

	renderCard(options: SurfacePdfCardOptions): HTMLElement {
		const { path, title, ref, changed, slug, fullscreen } = options;
		const sizeText = formatPdfBytes(ref.bytes);
		const download = h(
			"a",
			{ class: "btn btn-small studio-pdf-link", download: pdfDownloadName(path), "aria-disabled": "true" },
			t("Download"),
		);
		this.#load(ref).then(
			(file) => {
				if (this.#lifetime.signal.aborted) return;
				download.setAttribute("href", this.#url(ref, file));
				download.removeAttribute("aria-disabled");
			},
			() => undefined,
		);
		const expand = fullscreen
			? expandButton(title, () =>
					fullscreen.openContent(
						title,
						(onClose) => {
							const view = this.#view(ref, title, false);
							onClose(() => view.dispose());
							return view.el;
						},
						"frame",
					),
				)
			: null;
		return h(
			"section",
			{
				class: `studio-section studio-pdf-card${changed ? " is-changed" : ""}`,
				"data-file": path,
				...(slug ? { "data-report-slug": slug } : {}),
			},
			h(
				"div",
				{ class: "studio-section-head studio-pdf-head" },
				h("h2", null, title),
				sizeText ? h("span", { class: "studio-pdf-size" }, sizeText) : null,
				changed ? h("span", { class: "studio-changed-pill" }, t("Updated")) : null,
				h("div", { class: "studio-pdf-actions" }, download, expand),
			),
			this.#view(ref, title, true).el,
		);
	}

	#view(ref: StudioBinaryRef, title: string, asks: boolean): PdfView {
		for (const held of this.#views) if (!held.deref()) this.#views.delete(held);
		const view = new PdfView({ title, bytes: ref.bytes, read: () => this.#load(ref), asks });
		this.#views.add(new WeakRef(view));
		return view;
	}

	#url(ref: StudioBinaryRef, file: Blob): string {
		let url = this.#urls.get(ref.fileSha256);
		if (!url) {
			url = URL.createObjectURL(file);
			this.#urls.set(ref.fileSha256, url);
		}
		return url;
	}

	#load(ref: StudioBinaryRef): Promise<Blob> {
		let reading = this.#reads.get(ref.fileSha256);
		if (!reading) {
			reading = this.#read(ref, this.#signal).then(
				(bytes) => new Blob([bytes as BlobPart], { type: "application/octet-stream" }),
			);
			reading.catch(() => this.#reads.delete(ref.fileSha256));
			this.#reads.set(ref.fileSha256, reading);
		}
		return reading;
	}

	dispose(): void {
		this.#lifetime.abort();
		for (const held of this.#views) held.deref()?.dispose();
		this.#views.clear();
		for (const url of this.#urls.values()) URL.revokeObjectURL(url);
		this.#urls.clear();
		this.#reads.clear();
	}
}
