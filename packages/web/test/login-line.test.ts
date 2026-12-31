// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mountApplication } from "../src/app/application.ts";
import { ExecutionNotices } from "../src/app/views/execution-notices.ts";
import { heldText, LoginLine, loginTroubleText } from "../src/app/views/login-line.ts";
import {
	createWebLoginTroubles,
	type HeldCheckIn,
	type LoginTrouble,
	type NamedLogin,
	type WebLoginTroubles,
} from "../src/cloud/login-troubles.ts";
import type { MemberNotification } from "../src/cloud/member-notifications.ts";
import { setLanguagePreference } from "../src/ui/preferences.ts";
import { fixture, id, profileA, timestamp, userA, userB } from "./fixtures.ts";
import "./register-lazy.ts";

const cleanup: (() => void)[] = [];
beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
	history.replaceState(null, "", "/#/");
});
afterEach(() => {
	for (const dispose of cleanup.splice(0)) dispose();
	document.body.replaceChildren();
	setLanguagePreference("system");
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

const claude: NamedLogin = { login: id(2), provider: "claude", kind: "plan", account: "anna@claude.test" };
const key: NamedLogin = { login: id(3), provider: "claude", kind: "api_key", account: "…abcd" };
const held = (n: number, company: string, stopped: boolean, offers = [claude, key]): HeldCheckIn => ({
	automationId: id(n),
	routineId: id(n + 50),
	company,
	title: "Co-Founder Pulse",
	stopped,
	offers,
});
const refused = (changes: Partial<LoginTrouble> = {}): LoginTrouble => ({
	login: id(1),
	provider: "chatgpt",
	kind: "plan",
	account: "anna@x.test",
	trouble: "refused",
	refusal: "chatgpt",
	times: 3,
	until: null,
	checkIns: [held(11, "Alfa", true), held(12, "Beta", true), held(13, "Gamma", false)],
	...changes,
});
const wire = (troubles: readonly LoginTrouble[], more = {}) => ({
	schema: "qorpera.login-troubles/v1",
	logins: troubles,
	...more,
});

function setup(first: readonly LoginTrouble[] | undefined) {
	const client = {
		list: vi.fn<WebLoginTroubles["list"]>(async () => first),
		continueOn: vi.fn<WebLoginTroubles["continueOn"]>(async (ids) => ({ troubles: [], continued: ids })),
		leaveOff: vi.fn<WebLoginTroubles["leaveOff"]>(async () => []),
	};
	const settings = vi.fn();
	const view = new LoginLine(client, new AbortController().signal, settings);
	document.body.append(view.el);
	cleanup.push(() => view.dispose());
	const press = async (name: string, at = 0) => {
		const found = [...view.el.querySelectorAll("button")].filter((item) => item.textContent === name);
		expect(found.length, name).toBeGreaterThan(at);
		found[at]!.click();
		await vi.advanceTimersByTimeAsync(0);
	};
	const buttons = () => [...view.el.querySelectorAll("button")].map((item) => item.textContent);
	return { client, settings, view, press, buttons };
}

describe("the line about a login", () => {
	it("says what is wrong in plain words, in English and in Danish", () => {
		const until = new Date(Date.now() + 3_600_000).toISOString();
		const said = () => [
			loginTroubleText(refused()),
			loginTroubleText(refused({ times: 1 })),
			loginTroubleText(refused({ account: null, times: 2 })),
			loginTroubleText(refused({ trouble: "signed_out" })),
			loginTroubleText(refused({ trouble: "works_again" })),
			loginTroubleText(refused({ trouble: "used_up", until })).replace(/(until|op til) .*?\. (?=[TA])/, "$1 …. "),
			heldText(refused().checkIns),
			heldText([1, 2, 3, 4, 5].map((n) => held(n, `C${n}`, true))),
		];
		expect(said()).toEqual([
			"ChatGPT refused your login anna@x.test 3 times. Your subscription may have ended.",
			"ChatGPT refused your login anna@x.test. Your subscription may have ended.",
			"ChatGPT refused your login 2 times. Your subscription may have ended.",
			"You are signed out of ChatGPT (anna@x.test). Sign in again in Settings.",
			"Your login anna@x.test works again.",
			"Your login anna@x.test is used up until …. The work goes on by itself then.",
			"Stopped: Alfa, Beta. Next to stop: Gamma.",
			"Stopped: C1, C2, C3 and 2 more.",
		]);
		setLanguagePreference("da");
		expect(said()).toEqual([
			"ChatGPT afviste dit login anna@x.test 3 gange. Dit abonnement kan være udløbet.",
			"ChatGPT afviste dit login anna@x.test. Dit abonnement kan være udløbet.",
			"ChatGPT afviste dit login 2 gange. Dit abonnement kan være udløbet.",
			"Du er logget ud af ChatGPT (anna@x.test). Log ind igen i Indstillinger.",
			"Dit login anna@x.test virker igen.",
			"Dit login anna@x.test er brugt op til …. Arbejdet fortsætter af sig selv derefter.",
			"Står stille: Alfa, Beta. Stopper også: Gamma.",
			"Står stille: C1, C2, C3 og 2 mere.",
		]);
	});

	it("moves all of them with one press, to the login it names, and goes", async () => {
		const { client, view, press, buttons } = setup([refused()]);
		await vi.advanceTimersByTimeAsync(0);
		expect(view.el.hidden).toBe(false);
		expect(buttons()).toEqual([
			"Continue all on Claude (anna@claude.test)",
			"Show each",
			"Settings",
			"Leave them off",
		]);
		await press("Continue all on Claude (anna@claude.test)");
		expect(client.continueOn).toHaveBeenCalledExactlyOnceWith([id(11), id(12), id(13)], claude, expect.anything());
		expect(view.el.hidden).toBe(true);
	});

	it("moves a single one, and offers a key only where it says what a key costs", async () => {
		const { client, view, press, buttons } = setup([refused()]);
		await vi.advanceTimersByTimeAsync(0);
		expect(view.el.textContent).not.toContain("API key");
		await press("Show each");
		expect(view.el.textContent).toContain("Anthropic bills you for what Claude uses.");
		expect([...view.el.querySelectorAll("li")].map((row) => row.textContent)).toEqual([
			"Alfa · Co-Founder PulseStoppedContinue on Claude (anna@claude.test)Continue on your API key",
			"Beta · Co-Founder PulseStoppedContinue on Claude (anna@claude.test)Continue on your API key",
			"Gamma · Co-Founder PulseNext to stopContinue on Claude (anna@claude.test)Continue on your API key",
		]);
		expect(buttons()).toContain("Continue all on your API key");
		await press("Continue on your API key", 1);
		expect(client.continueOn).toHaveBeenCalledExactlyOnceWith([id(12)], key, expect.anything());
	});

	it("never puts a key or a login that fits only some on the button for all", async () => {
		const some = refused({ checkIns: [held(11, "Alfa", true, [key]), held(12, "Beta", true, [key])] });
		const only = setup([some]);
		await vi.advanceTimersByTimeAsync(0);
		expect(only.buttons()).toEqual(["Settings", "Show each", "Leave them off"]);
		const { buttons } = setup([
			refused({ checkIns: [held(11, "Alfa", true, [claude]), held(12, "Beta", true, [])] }),
		]);
		await vi.advanceTimersByTimeAsync(0);
		expect(buttons()[0]).toBe("Continue 1 on Claude (anna@claude.test)");
	});

	it("leaves off those that stopped, and says otherwise when none has", async () => {
		const { client, view, press } = setup([refused()]);
		await vi.advanceTimersByTimeAsync(0);
		await press("Leave them off");
		expect(client.leaveOff).toHaveBeenCalledExactlyOnceWith([id(11), id(12)], id(1), expect.anything());
		expect(view.el.hidden).toBe(true);
		const early = setup([refused({ times: 1, checkIns: [held(11, "Alfa", false)] })]);
		await vi.advanceTimersByTimeAsync(0);
		await early.press("Hide until one stops");
		expect(early.client.leaveOff).toHaveBeenCalledExactlyOnceWith([], id(1), expect.anything());
	});

	it("says when a press did not work, and lets the member try again", async () => {
		const { client, view, press } = setup([refused()]);
		await vi.advanceTimersByTimeAsync(0);
		client.continueOn.mockRejectedValueOnce(new Error("gone"));
		await press("Continue all on Claude (anna@claude.test)");
		expect(view.el.querySelector('[role="alert"]')?.textContent).toBe("That didn't work. Try again.");
		client.continueOn.mockResolvedValueOnce({ troubles: [refused()], continued: [id(11)] });
		await press("Continue all on Claude (anna@claude.test)");
		expect(view.el.querySelector('[role="alert"]')?.textContent).toBe(
			"Not every check-in could go on with that login. Try again.",
		);
	});

	it("keeps what it knew when a read fails, and stops asking a database without it", async () => {
		const { client, view } = setup([refused()]);
		await vi.advanceTimersByTimeAsync(0);
		client.list.mockRejectedValueOnce(new Error("offline"));
		await vi.advanceTimersByTimeAsync(60_000);
		expect(view.el.hidden).toBe(false);
		const without = setup(undefined);
		await vi.advanceTimersByTimeAsync(300_000);
		expect(without.client.list).toHaveBeenCalledTimes(1);
		expect(without.view.el.hidden).toBe(true);
	});

	it("takes over the older notice of the same check-in, and only that", async () => {
		const notice = (routineId: string): MemberNotification => ({
			notificationId: id(70),
			profileId: profileA.profileId,
			kind: "routine_needs_model_account",
			createdAt: timestamp,
			acknowledgedAt: null,
			subject: {
				schema: "routine-needs-model-account",
				staffAgentId: id(80),
				routineId,
				title: "Pulse",
				refused: true,
			},
		});
		const { view } = setup([refused()]);
		expect(view.covers(notice(id(61)))).toBe(false);
		await vi.advanceTimersByTimeAsync(0);
		expect([view.covers(notice(id(61))), view.covers(notice(id(99)))]).toEqual([true, false]);
		const none = undefined;
		const old = new ExecutionNotices(
			{ listNotifications: async () => [notice(id(61))], acknowledgeNotification: vi.fn() },
			new AbortController().signal,
			none,
			none,
			none,
			none,
			none,
			none,
			() => true,
			(item) => view.covers(item),
		);
		cleanup.push(() => old.dispose());
		await vi.advanceTimersByTimeAsync(0);
		expect(old.count).toBe(0);
	});
});

describe("what the database says", () => {
	function connect(answer: () => Response) {
		const f = fixture();
		const transport = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => answer());
		vi.stubGlobal("fetch", transport);
		const client = createWebLoginTroubles(f.cloud, userA.id, new AbortController().signal, () => undefined);
		return { client, transport };
	}
	const sent = (transport: { mock: { calls: unknown[][] } }) =>
		JSON.parse(String((transport.mock.calls[0]![1] as RequestInit).body));

	it("is read whole, without a kind of trouble this app does not know", async () => {
		const { client } = connect(() =>
			Response.json(
				wire([refused(), { ...refused({ login: id(4) }), trouble: "new_kind" } as unknown as LoginTrouble]),
			),
		);
		expect(await client.list()).toEqual([refused()]);
		const { client: wrong } = connect(() =>
			Response.json(wire([{ ...refused(), provider: "other" } as unknown as LoginTrouble])),
		);
		await expect(wrong.list()).rejects.toThrow("invalid response");
	});
	it("is nothing where the function is not there yet", async () => {
		const { client } = connect(() => Response.json({ code: "PGRST202", message: "not found" }, { status: 404 }));
		expect(await client.list()).toBeUndefined();
	});
	it("is asked for a key only as a key", async () => {
		const { client, transport } = connect(() => Response.json(wire([], { continued: [id(11)] })));
		expect(await client.continueOn([id(11)], key)).toEqual({ troubles: [], continued: [id(11)] });
		expect(sent(transport)).toEqual({ p_automation_ids: [id(11)], p_login: id(3), p_paid_by_the_use: true });
		const plan = connect(() => Response.json(wire([], { continued: [] })));
		await plan.client.continueOn([id(11)], claude);
		expect(sent(plan.transport).p_paid_by_the_use).toBe(false);
	});
});

it("stands on the page with all companies and inside one, and goes with the account", async () => {
	const f = fixture();
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: RequestInfo | URL) =>
			Response.json(String(url).endsWith("/qorpera_list_login_troubles") ? wire([refused()]) : []),
		),
	);
	const root = document.createElement("div");
	document.body.append(root);
	cleanup.push(mountApplication(root, f.cloud, f.api));
	await vi.advanceTimersByTimeAsync(100);
	const text = () => root.querySelector(".login-line-what")?.textContent;
	expect(text()).toBe("ChatGPT refused your login anna@x.test 3 times. Your subscription may have ended.");
	location.hash = `#/c/${profileA.profileId}/new`;
	window.dispatchEvent(new HashChangeEvent("hashchange"));
	await vi.advanceTimersByTimeAsync(100);
	expect(text()).toContain("ChatGPT refused your login");
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => Response.json(wire([]))),
	);
	f.auth(userB);
	await vi.advanceTimersByTimeAsync(100);
	expect(text()).toBeUndefined();
});
