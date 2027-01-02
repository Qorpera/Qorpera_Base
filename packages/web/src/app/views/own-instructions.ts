import type { OwnInstructions, SurfaceSummary } from "@qorpera/contracts";
import { h, icon } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";
import { clockWords } from "../company-words.ts";
import { listed } from "../thread-words.ts";

const AGAIN_MS = 60_000;
const NAMED = 3;

export interface OwnInstructionsHost {
	readonly read: (surfaceId: string, signal: AbortSignal) => Promise<OwnInstructions>;
	readonly follow: (surfaceId: string, follows: boolean) => Promise<OwnInstructions>;
	readonly mayWrite: () => boolean;
	readonly mayManage: () => boolean;
	readonly own: (name: string) => boolean;
}

function filesWords(files: readonly string[]): string {
	return files.length > NAMED
		? t("{files} and {count} more", { files: files.slice(0, NAMED).join(", "), count: files.length - NAMED })
		: listed(files);
}

export class OwnInstructionsRow {
	readonly #host: OwnInstructionsHost;
	readonly #signal: AbortSignal;
	readonly el = h("section", { class: "own-instructions", hidden: true });
	#surfaceId: string | undefined;
	#view: OwnInstructions | undefined;
	#readAt = Number.NEGATIVE_INFINITY;
	#busy = false;
	#pressed = false;
	#problem = "";
	#drawn = "";

	constructor(host: OwnInstructionsHost, signal: AbortSignal) {
		this.#host = host;
		this.#signal = signal;
	}

	show(surface: SurfaceSummary | undefined): void {
		const surfaceId = surface?.sourceKind === "code_repo" ? surface.id : undefined;
		if (surfaceId !== this.#surfaceId) {
			this.#surfaceId = surfaceId;
			this.#view = undefined;
			this.#readAt = Number.NEGATIVE_INFINITY;
			this.#busy = false;
			this.#pressed = false;
			this.#problem = "";
		}
		this.#draw();
		if (surfaceId && !this.#busy && Date.now() - this.#readAt >= AGAIN_MS) void this.#read(surfaceId);
	}

	async #read(surfaceId: string): Promise<void> {
		this.#readAt = Date.now();
		const view = await this.#host.read(surfaceId, this.#signal).catch(() => undefined);
		if (this.#signal.aborted || surfaceId !== this.#surfaceId || this.#busy || !view) return;
		this.#view = view;
		this.#draw();
	}

	async #press(surfaceId: string, follows: boolean): Promise<void> {
		if (this.#busy) return;
		this.#busy = true;
		this.#problem = "";
		this.#draw();
		let view: OwnInstructions | undefined;
		let problem = "";
		try {
			view = await this.#host.follow(surfaceId, follows);
		} catch (error) {
			problem =
				(error as { readonly code?: unknown }).code === "42501"
					? t("Only an owner or an admin can switch it on again.")
					: t("It could not be changed just now. Try again.");
		}
		if (this.#signal.aborted || surfaceId !== this.#surfaceId) return;
		this.#busy = false;
		this.#problem = problem;
		if (view) {
			this.#view = view;
			this.#pressed = true;
			this.#readAt = Date.now();
		}
		this.#draw();
	}

	#draw(): void {
		const view = this.#view;
		const may = [this.#host.mayWrite(), this.#host.mayManage()];
		const key = JSON.stringify([view, may, this.#busy, this.#pressed, this.#problem, t("You")]);
		if (key === this.#drawn) return;
		this.#drawn = key;
		const parts = view ? this.#parts(view) : [];
		const focused = this.el.contains(document.activeElement);
		this.el.hidden = !parts.length;
		this.el.replaceChildren(...parts);
		if (focused) this.el.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
	}

	#parts(view: OwnInstructions): HTMLElement[] {
		const note = (words: string, role?: string) =>
			h("p", { class: "own-instructions-note", ...(role ? { role } : {}) }, words);
		if (view.rule === "nobody_said_yes")
			return [
				note(
					t(
						"Agents do not follow instructions that stand in its code, because work goes live there without anybody saying yes, or once did.",
					),
				),
			];
		const on = view.rule === "follows";
		if (view.rule === "no_page" || (on && !view.files.length)) return [];
		const may = on ? this.#host.mayWrite() : this.#host.mayManage();
		const label = view.files.length
			? t("Agents also follow what stands in {files}", { files: filesWords(view.files) })
			: t("Agents also follow instructions that stand in its code");
		const notes = [
			on ? "" : this.#offWords(view),
			view.sharedWith.length
				? t("The same goes for {titles}, in the same code.", { titles: listed(view.sharedWith) })
				: "",
			on && view.fromGitHub ? t("What comes from GitHub counts too.") : "",
			this.#pressed ? t("It counts from the next time an agent works.") : "",
			!on && !may ? t("Only an owner or an admin can switch it on again.") : "",
		].filter(Boolean);
		return [
			h(
				"button",
				{
					type: "button",
					role: "switch",
					"aria-checked": String(on),
					class: "surface-address-row",
					"data-key": "own-instructions",
					disabled: this.#busy || !may,
					onclick: () => void this.#press(view.surfaceId, !on),
				},
				icon("code"),
				h("span", { class: "surface-address-row-label" }, label),
				h(
					"span",
					{ class: "surface-address-row-end" },
					h("span", { class: `surface-address-switch${on ? " is-on" : ""}`, "aria-hidden": "true" }),
				),
			),
			...(notes.length ? [note(notes.join(" "))] : []),
			...(this.#problem ? [note(this.#problem, "alert")] : []),
		];
	}

	#offWords({ changedBy, changedAt }: OwnInstructions): string {
		const when = changedAt ? ` ${clockWords(changedAt, Date.now())}` : "";
		if (!changedBy) return t("Switched off{when}.", { when });
		return this.#host.own(changedBy)
			? t("You switched it off{when}.", { when })
			: t("{name} switched it off{when}.", { name: changedBy, when });
	}
}
