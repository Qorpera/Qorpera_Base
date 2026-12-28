import type { SurfaceImageRef } from "@qorpera/contracts";
import { h } from "../../ui/dom.ts";
import { markdown } from "../../ui/markdown.ts";
import { t } from "../../ui/preferences.ts";
import { ReceivedAttachments } from "../../ui/received-attachments.ts";

const MARKDOWN_CACHE_MAX = 128;
// WHY: Reuse parsed markdown DOM trees across streaming ticks so unchanged turns never re-parse markdown.
const parsedMarkdownCache = new Map<string, HTMLElement>();

export function cachedSurfaceMarkdown(text: string): HTMLElement {
	const cached = parsedMarkdownCache.get(text);
	if (cached) {
		parsedMarkdownCache.delete(text);
		parsedMarkdownCache.set(text, cached);
		return cached.cloneNode(true) as HTMLElement;
	}
	const rendered = markdown(text, { surfaceRow: true });
	parsedMarkdownCache.set(text, rendered);
	while (parsedMarkdownCache.size > MARKDOWN_CACHE_MAX) {
		const oldest = parsedMarkdownCache.keys().next().value;
		if (oldest === undefined) break;
		parsedMarkdownCache.delete(oldest);
	}
	return rendered.cloneNode(true) as HTMLElement;
}

export interface AttachedSurfaceImages {
	readonly clientInputId: string;
	readonly images: readonly SurfaceImageRef[];
}

export type ReadSurfaceSessionImage = (
	sessionId: string,
	clientInputId: string,
	image: SurfaceImageRef,
	signal: AbortSignal,
) => Promise<Blob>;

export class PendingImageStore {
	readonly #sent = new Map<string, ReceivedAttachments>();
	readonly #local = new Map<File, string>();

	sentView(
		key: string,
		sessionId: string,
		attached: AttachedSurfaceImages,
		readImage: ReadSurfaceSessionImage,
	): ReceivedAttachments {
		const known = this.#sent.get(key);
		if (known) return known;
		const images = attached.images;
		const view = new ReceivedAttachments(
			{
				id: attached.clientInputId,
				attachmentCount: images.length,
				attachments: images.map((image, index) => ({
					kind: "image" as const,
					name: images.length > 1 ? t("Image {n}", { n: index + 1 }) : t("Image"),
					mediaType: image.mediaType,
					bytes: image.bytes,
					reference: { sha256: image.sha256, bytes: image.bytes, mediaType: image.mediaType },
				})),
			},
			(_id, index, signal) => {
				const image = images[index];
				return image
					? readImage(sessionId, attached.clientInputId, image, signal)
					: Promise.reject(new Error(t("This image is not available.")));
			},
		);
		view.el.classList.add("surface-message-images");
		this.#sent.set(key, view);
		return view;
	}

	localImages(files: readonly File[] | undefined, imageClass?: string): HTMLElement | null {
		if (!files?.length) return null;
		return h(
			"div",
			{ class: "surface-message-images is-sending" },
			...files.map((file) => {
				let url = this.#local.get(file);
				if (!url) {
					url = URL.createObjectURL(file);
					this.#local.set(file, url);
				}
				return h(
					"img",
					imageClass ? { src: url, alt: file.name, class: imageClass } : { src: url, alt: file.name },
				);
			}),
		);
	}

	prune(keepSentKeys: ReadonlySet<string>, keepLocalFiles: ReadonlySet<File>): void {
		for (const [key, view] of this.#sent) {
			if (!keepSentKeys.has(key)) {
				view.dispose();
				this.#sent.delete(key);
			}
		}
		for (const [file, url] of this.#local) {
			if (!keepLocalFiles.has(file)) {
				URL.revokeObjectURL(url);
				this.#local.delete(file);
			}
		}
	}

	clear(): void {
		for (const view of this.#sent.values()) view.dispose();
		this.#sent.clear();
		for (const url of this.#local.values()) URL.revokeObjectURL(url);
		this.#local.clear();
	}
}

export interface KeyedNodeSpec {
	readonly id: string;
	readonly key: string;
	readonly build: () => HTMLElement;
}

export class KeyedNodeReconciler {
	readonly #nodes = new Map<string, { readonly key: string; readonly el: HTMLElement }>();

	reconcile(container: HTMLElement, specs: readonly KeyedNodeSpec[]): void {
		const activeIds = new Set<string>();
		const parts: HTMLElement[] = [];
		for (const spec of specs) {
			activeIds.add(spec.id);
			const existing = this.#nodes.get(spec.id);
			if (existing && existing.key === spec.key) {
				parts.push(existing.el);
				continue;
			}
			const el = spec.build();
			this.#nodes.set(spec.id, { key: spec.key, el });
			parts.push(el);
		}
		for (const id of [...this.#nodes.keys()]) {
			if (!activeIds.has(id)) this.#nodes.delete(id);
		}
		const kept = new Set<Element>(parts);
		for (const child of [...container.children]) {
			if (!kept.has(child)) child.remove();
		}
		for (let i = 0; i < parts.length; i++) {
			const node = parts[i]!;
			if (container.children[i] !== node) {
				container.insertBefore(node, container.children[i] ?? null);
			}
		}
	}

	clear(): void {
		this.#nodes.clear();
	}
}
