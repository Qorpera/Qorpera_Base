import { h, icon } from "./dom.ts";
import { t } from "./preferences.ts";

const HIDDEN = /[\p{Cc}\p{Zl}\p{Zp}\u115f\u1160\u2800\u3164\uffa0]|(?![\u200c\u200d])\p{Cf}/gu;
const FAMILIAR = new Set(
	"pdf doc docx xls xlsx ppt pptx odt ods odp rtf txt csv md html htm xml json jpg jpeg png gif webp heic svg mp3 mp4 mov zip pages numbers key".split(
		" ",
	),
);

export interface ShownMailFile {
	readonly filename: string;
	readonly size?: number;
	readonly path?: string;
	readonly version?: string;
}

function endings(filename: string): { last: string; kind: string; posesAs?: string } {
	const parts = filename
		.replace(HIDDEN, "")
		.replace(/[\s.]+$/u, "")
		.split(".")
		.map((part) => part.trim().toLowerCase());
	const last = parts.length > 1 ? parts.at(-1)! : "";
	const before = parts.length > 2 ? parts.at(-2)! : "";
	return {
		last,
		kind: /^[\p{L}\p{N}]{1,16}$/u.test(last) ? last.toUpperCase() : t("File"),
		...(FAMILIAR.has(before) && before !== last ? { posesAs: before } : {}),
	};
}

function size(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	const large = bytes >= 1024 * 1024;
	return `${(bytes / (large ? 1024 * 1024 : 1024)).toFixed(1)} ${large ? "MB" : "KB"}`;
}

function visibly(filename: string): (string | HTMLElement)[] {
	const parts: (string | HTMLElement)[] = [];
	let from = 0;
	for (const match of filename.matchAll(HIDDEN)) {
		const code = `[U+${match[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}]`;
		parts.push(filename.slice(from, match.index), h("span", { class: "mail-file-hidden" }, code));
		from = match.index + match[0].length;
	}
	return [...parts, filename.slice(from)];
}

export function mailFileList(files: readonly ShownMailFile[]): HTMLElement {
	return h(
		"ul",
		{ class: "mail-files", "aria-label": t("Files that leave with this email") },
		...files.map((file) => {
			const { last, kind, posesAs } = endings(file.filename);
			const name = visibly(file.filename);
			const folder = file.path?.includes("/") ? visibly(file.path.slice(0, file.path.lastIndexOf("/"))) : [];
			const measured = file.size === undefined ? kind : `${kind} · ${size(file.size)}`;
			const facts = [
				icon("file"),
				h("span", { class: "mail-file-name", dir: "ltr" }, ...name),
				h(
					"span",
					{ class: "mail-file-facts" },
					file.path ? `${measured} · ` : measured,
					...(folder.length ? folder : [file.path ? t("top folder") : null]),
				),
			];
			return h(
				"li",
				{ class: "mail-file" },
				file.path && file.version
					? h(
							"button",
							{
								type: "button",
								class: "mail-file-row",
								"data-folder-path": file.path,
								"data-folder-version": file.version,
							},
							...facts,
							h("span", { class: "mail-file-open" }, t("Open")),
						)
					: h("div", { class: "mail-file-row" }, ...facts),
				posesAs
					? h(
							"p",
							{ class: "mail-file-warning" },
							t("This file ends in .{last}, though its name makes it look like a .{seen} file.", {
								last,
								seen: posesAs,
							}),
						)
					: null,
				name.length > 1 || folder.length > 1
					? h(
							"p",
							{ class: "mail-file-warning" },
							t("Hidden characters in the name or folder are shown in brackets."),
						)
					: null,
			);
		}),
	);
}
