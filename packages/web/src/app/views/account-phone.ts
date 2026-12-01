import { formatPhoneNumberDisplay } from "@qorpera/contracts";
import { button, h, notice } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";
import type { AuthController } from "../auth.ts";

interface PhoneEditor {
	userId: string | undefined;
	row: HTMLElement;
	feedback: HTMLElement;
}

const editors = new WeakMap<HTMLElement, PhoneEditor>();
let editorCount = 0;

export function accountPhoneEditor(auth: AuthController, container: HTMLElement): PhoneEditor {
	const existing = editors.get(container);
	if (existing && existing.userId === auth.userId) return existing;
	const userId = auth.userId;
	const id = `account-phone-${++editorCount}`;
	const feedback = h("div", { class: "account-phone-feedback", hidden: true });
	const input = h("input", {
		id,
		type: "tel",
		class: "account-phone-input",
		autocomplete: "tel",
		placeholder: t("+1 415 555 0199"),
	}) as HTMLInputElement;
	let loaded = false;
	let savedValue: string | null = null;

	const show = (tone: "ok" | "danger", text: string) => {
		feedback.replaceChildren(notice(tone, text));
		feedback.hidden = false;
	};

	const removeButton = button(
		t("Remove"),
		async () => {
			if (removeButton.disabled || auth.userId !== userId) return;
			removeButton.disabled = true;
			saveButton.disabled = true;
			feedback.hidden = true;
			try {
				const next = await auth.setPhoneNumber("");
				if (auth.userId !== userId) return;
				savedValue = next.phoneNumber;
				input.value = "";
				removeButton.hidden = true;
				show("ok", t("Phone number removed."));
			} catch (failure) {
				if (auth.userId !== userId) return;
				show("danger", failure instanceof Error ? failure.message : t("Something went wrong. Try again."));
			} finally {
				saveButton.disabled = false;
				removeButton.disabled = false;
			}
		},
		{ small: true },
	);
	removeButton.hidden = true;

	const saveButton = button(
		t("Save"),
		async () => {
			if (saveButton.disabled || auth.userId !== userId) return;
			saveButton.disabled = true;
			removeButton.disabled = true;
			feedback.hidden = true;
			try {
				const next = await auth.setPhoneNumber(input.value);
				if (auth.userId !== userId) return;
				savedValue = next.phoneNumber;
				input.value = next.phoneNumber ? formatPhoneNumberDisplay(next.phoneNumber) : "";
				removeButton.hidden = !next.phoneNumber;
				show("ok", next.phoneNumber ? t("Phone number saved for call transfers.") : t("Phone number removed."));
			} catch (failure) {
				if (auth.userId !== userId) return;
				show("danger", failure instanceof Error ? failure.message : t("Something went wrong. Try again."));
			} finally {
				saveButton.disabled = false;
				removeButton.disabled = false;
			}
		},
		{ small: true },
	);

	input.oninput = () => {
		feedback.hidden = true;
	};
	input.onkeydown = (event: KeyboardEvent) => {
		if (event.key === "Enter" && !event.isComposing) {
			event.preventDefault();
			saveButton.click();
		}
	};

	if (userId) {
		void auth
			.getPhoneSettings()
			.then((settings) => {
				if (auth.userId !== userId || loaded) return;
				loaded = true;
				savedValue = settings.phoneNumber;
				if (!input.value.trim() && savedValue) {
					input.value = formatPhoneNumberDisplay(savedValue);
				}
				removeButton.hidden = !savedValue;
			})
			.catch(() => undefined);
	}

	const row = h(
		"div",
		{ class: "settings-preference-row account-phone" },
		h(
			"label",
			{ class: "settings-copy", for: id },
			h("span", null, t("Phone number")),
			h("small", null, t("Used when you take over a live phone call from an agent.")),
		),
		h("div", { class: "account-phone-set" }, input, saveButton, removeButton),
	);
	const editor = { userId, row, feedback };
	editors.set(container, editor);
	return editor;
}
