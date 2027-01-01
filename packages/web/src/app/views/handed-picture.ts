import { h } from "../../ui/dom.ts";
import { forgetPictureUrl, pictureUrl } from "../folder-images.ts";

export async function handedPicture(
	view: HTMLElement,
	read: Promise<Blob | null>,
	label: string,
	signal: AbortSignal,
): Promise<void> {
	const blob = await read.catch(() => null);
	if (!blob || signal.aborted) return;
	const url = await pictureUrl(blob);
	if (signal.aborted) {
		forgetPictureUrl(url);
		return;
	}
	signal.addEventListener("abort", () => forgetPictureUrl(url), { once: true });
	const image = h("img", { class: "company-thing-image", alt: "", draggable: "false" });
	image.addEventListener("load", () => view.classList.add("is-pictured"), { once: true });
	image.src = url;
	view.append(image, h("span", { class: "company-thing-from" }, label));
}
