// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthController } from "../src/app/auth.ts";
import { renderAccount } from "../src/app/views/account.ts";
import { fixture, settle, userA } from "./fixtures.ts";

describe("account phone number setting", () => {
	let auth: AuthController;
	let root: HTMLElement;

	beforeEach(() => {
		root = document.createElement("div");
		document.body.append(root);
	});

	afterEach(() => {
		auth?.dispose();
		document.body.replaceChildren();
		vi.restoreAllMocks();
	});

	it("loads, validates, saves, and removes the member transfer phone number", async () => {
		const f = fixture();
		f.auth(userA);
		let savedPhone: string | null = "+4512345678";
		vi.spyOn(f.cloud, "rpc").mockImplementation(async (name, params) => {
			if (name === "qorpera_get_member_phone_settings") {
				return {
					phoneNumber: savedPhone,
					termsAcceptedAt: null,
					termsVersion: null,
					termsCurrent: false,
				};
			}
			if (name === "qorpera_set_member_phone_number") {
				const raw = params && "p_phone_number" in params ? params.p_phone_number : null;
				savedPhone = typeof raw === "string" ? raw : null;
				return {
					phoneNumber: savedPhone,
					termsAcceptedAt: null,
					termsVersion: null,
					termsCurrent: false,
				};
			}
			throw new Error(`Unexpected RPC: ${name}`);
		});

		auth = new AuthController(f.cloud);
		await auth.start();
		const render = () => renderAccount(auth, root, {}, render);
		render();
		await settle();

		const input = root.querySelector<HTMLInputElement>(".account-phone-input")!;
		expect(input.value).toBe("+45 12 34 56 78");

		const buttons = [...root.querySelectorAll<HTMLButtonElement>(".account-phone-set button")];
		const saveBtn = buttons[0]!;
		const removeBtn = buttons[1]!;
		expect(removeBtn.hidden).toBe(false);

		input.value = "911";
		input.dispatchEvent(new Event("input"));
		saveBtn.click();
		await settle();
		expect(root.querySelector(".account-phone-feedback")?.textContent).toContain(
			"Emergency phone numbers are not allowed.",
		);

		input.value = "+1 415 555 0199";
		input.dispatchEvent(new Event("input"));
		saveBtn.click();
		await settle();
		expect(savedPhone).toBe("+14155550199");
		expect(input.value).toBe("+1 (415) 555-0199");
		expect(root.querySelector(".account-phone-feedback")?.textContent).toContain(
			"Phone number saved for call transfers.",
		);

		removeBtn.click();
		await settle();
		expect(savedPhone).toBeNull();
		expect(input.value).toBe("");
		expect(removeBtn.hidden).toBe(true);
	});
});
