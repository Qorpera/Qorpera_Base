import type { SurfaceSession } from "@qorpera/contracts";
import { h } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";
import type { SurfacesStore } from "../surfaces-store.ts";

export class SurfaceHandoff {
	readonly el = h("div", { class: "surface-handoff-wrap", hidden: true });
	readonly #toggle = h("button", { type: "button", class: "btn btn-small", "data-act": "toggle-handoff" });
	readonly #target = h("select", {
		class: "surface-handoff-target",
		"aria-label": t("Target surface"),
		required: true,
	});
	readonly #prompt = h("input", {
		type: "text",
		class: "surface-handoff-prompt",
		required: true,
		placeholder: t("What should the target surface do?"),
		"aria-label": t("What should the target surface do?"),
	});
	readonly #submit = h(
		"button",
		{ type: "submit", class: "btn btn-small btn-primary", "data-act": "submit-handoff" },
		t("Send handoff"),
	);
	readonly #error = h("div", { role: "alert", class: "mission-action-error", hidden: true });
	readonly #form = h(
		"form",
		{ class: "surface-handoff-form", "aria-label": t("Handoff to another surface"), hidden: true },
		this.#target,
		this.#prompt,
		this.#submit,
		this.#error,
	);
	#context?: { store: SurfacesStore; surfaceId: string; sessionId: string };
	#targets = "";
	#pending = false;

	constructor() {
		this.#toggle.addEventListener("click", () => {
			if (!this.#context || this.#pending) return;
			this.#show(this.#form.hidden);
			if (!this.#form.hidden) this.#prompt.focus();
		});
		this.#form.addEventListener("submit", (event) => {
			event.preventDefault();
			void this.#send();
		});
	}

	update(store: SurfacesStore, session: SurfaceSession | undefined, canWrite: boolean): void {
		const targets =
			session && canWrite
				? store.state.surfaces.filter((s) => s.status === "active" && s.id !== session.surfaceId)
				: [];
		if (!session || !targets.length) {
			this.el.hidden = true;
			this.#context = undefined;
			this.el.replaceChildren();
			this.#prompt.value = "";
			return;
		}
		if (this.#context?.sessionId !== session.id || this.#context.store !== store) {
			this.#context = { store, surfaceId: session.surfaceId, sessionId: session.id };
			this.#targets = "";
			this.#setPending(false);
			this.#show(false);
			this.el.replaceChildren(this.#toggle, this.#form);
			this.el.hidden = false;
		}
		const key = JSON.stringify(targets.map((s) => [s.slug, s.title]));
		if (key !== this.#targets) {
			const previous = this.#targets ? this.#target.value : undefined;
			this.#target.replaceChildren(...targets.map((s) => h("option", { value: s.slug }, s.title)));
			if (previous !== undefined) this.#target.value = previous;
			this.#targets = key;
		}
	}

	#show(open: boolean): void {
		this.#form.hidden = !open;
		this.#toggle.setAttribute("aria-expanded", String(open));
		this.#toggle.textContent = open ? t("Cancel handoff") : t("Handoff to another surface");
		this.#error.hidden = true;
		if (!open) this.#prompt.value = "";
	}

	#setPending(pending: boolean): void {
		this.#pending = pending;
		for (const field of [this.#toggle, this.#target, this.#prompt, this.#submit]) field.disabled = pending;
	}

	async #send(): Promise<void> {
		const context = this.#context;
		const targetSurfaceSlug = this.#target.value;
		const prompt = this.#prompt.value.trim();
		if (!context || this.#form.hidden || this.#pending || !prompt || !targetSurfaceSlug) return;
		this.#error.hidden = true;
		this.#setPending(true);
		const { store, surfaceId, sessionId } = context;
		try {
			const created = await store.spawnCrossSurfaceSession({
				sourceSurfaceId: surfaceId,
				targetSurfaceSlug,
				prompt,
				sourceRef: { sessionId },
			});
			if (this.#context !== context) return;
			if (created) this.#show(false);
			else {
				this.#error.textContent = store.state.error ?? t("Could not send handoff. Try again.");
				this.#error.hidden = false;
			}
		} finally {
			if (this.#context === context) this.#setPending(false);
		}
	}
}
