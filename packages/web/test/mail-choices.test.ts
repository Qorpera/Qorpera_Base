// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { MailChoicesView } from "../src/app/views/mail-choices.ts";
import { type Cloud, CloudRpcError } from "../src/cloud/client.ts";
import { chooseMail, type MailChoices, readMailChoices } from "../src/cloud/mail-choices.ts";
import { deferred, settle } from "./fixtures.ts";

const answer = (more: object = {}) => ({ schema: "qorpera.mail-choices/v1", waiting: true, sends: true, ...more });

describe("which mails one gets from Qorpera", () => {
	afterEach(() => document.body.replaceChildren());

	it("is read and chosen for oneself, and is nothing where no such mail is sent", async () => {
		const rpc = vi.fn(async (_name: string, _args?: object): Promise<unknown> => answer());
		const cloud = { rpc } as unknown as Cloud;
		expect(await readMailChoices(cloud)).toEqual({ waiting: true });
		rpc.mockResolvedValueOnce(answer({ waiting: false }));
		expect(await chooseMail(cloud, false)).toEqual({ waiting: false });
		expect(rpc.mock.calls.map(([name, args]) => [name, args])).toEqual([
			["qorpera_read_mail_choices", {}],
			["qorpera_set_mail_choice", { p_mail: "waiting", p_on: false }],
		]);
		for (const more of [{ sends: false }, { sends: undefined }]) {
			rpc.mockResolvedValueOnce(answer(more));
			expect(await readMailChoices(cloud)).toBeUndefined();
		}
		rpc.mockRejectedValueOnce(new CloudRpcError("qorpera_read_mail_choices", { message: "gone", code: "PGRST202" }));
		expect(await readMailChoices(cloud)).toBeUndefined();
		rpc.mockResolvedValueOnce({ schema: "qorpera.mail-choices/v2" });
		await expect(readMailChoices(cloud)).rejects.toThrow();
	});

	const shown = async (first: () => Promise<MailChoices | undefined>) => {
		const host = {
			read: vi.fn<() => Promise<MailChoices | undefined>>(first),
			choose: vi.fn(async (on: boolean): Promise<MailChoices | undefined> => ({ waiting: on })),
		};
		const view = new MailChoicesView(host, new AbortController().signal);
		document.body.append(view.el);
		await settle();
		const lever = () => view.el.querySelector<HTMLButtonElement>("[role=switch]");
		return { host, view, lever };
	};

	it("has one switch, which says what it does and keeps the focus", async () => {
		const { host, view, lever } = await shown(async () => ({ waiting: true }));
		expect(view.el.textContent).toBe(
			"Mails from QorperaMail about what waits for youAt most one a day, never between 10 PM and 7 AM. It holds for all your companies.",
		);
		expect(lever()!.getAttribute("aria-checked")).toBe("true");
		const going = deferred<MailChoices | undefined>();
		host.choose.mockReturnValueOnce(going.promise);
		lever()!.click();
		expect([lever()!.disabled, lever()!.getAttribute("aria-checked")]).toEqual([true, "true"]);
		lever()!.click();
		going.resolve({ waiting: false });
		await settle();
		expect(host.choose.mock.calls).toEqual([[false]]);
		expect([lever()!.disabled, lever()!.getAttribute("aria-checked")]).toEqual([false, "false"]);
		expect(document.activeElement).toBe(lever());
	});

	it("stays as it was when a change does not go through, and says so", async () => {
		const { host, view, lever } = await shown(async () => ({ waiting: true }));
		host.choose.mockRejectedValueOnce(new Error("offline"));
		lever()!.click();
		await settle();
		expect(view.el.textContent).toContain("It was not changed. Try again shortly.");
		expect(lever()!.getAttribute("aria-checked")).toBe("true");
	});

	it("is not there where no mail is sent, and can be read again when that failed", async () => {
		expect((await shown(async () => undefined)).view.el.hidden).toBe(true);
		const { host, view, lever } = await shown(async () => {
			throw new Error("It is late.");
		});
		expect([view.el.hidden, lever()]).toEqual([false, null]);
		expect(view.el.textContent).toContain("It is late.");
		host.read.mockResolvedValueOnce({ waiting: false });
		[...view.el.querySelectorAll("button")].find((item) => item.textContent === "Retry")!.click();
		await settle();
		expect(lever()!.getAttribute("aria-checked")).toBe("false");
		expect(view.el.textContent).not.toContain("It is late.");
	});
});
