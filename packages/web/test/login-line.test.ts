// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mountApplication } from "../src/app/application.ts";
import { ExecutionNotices } from "../src/app/views/execution-notices.ts";
import { LoginLine, loginTroubleMore, loginTroubleText } from "../src/app/views/login-line.ts";
import {
	createWebLoginTroubles,
	type HeldCheckIn,
	type LoginTrouble,
	type LoginTroubleOwn,
	type NamedLogin,
	type WebLoginTroubles,
} from "../src/cloud/login-troubles.ts";
import type { MemberNotification } from "../src/cloud/member-notifications.ts";
import { setLanguagePreference, setTimeZonePreference } from "../src/ui/preferences.ts";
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
const refused = (changes: Partial<LoginTroubleOwn> = {}): LoginTroubleOwn => ({
	login: id(1),
	provider: "chatgpt",
	kind: "plan",
	account: "anna@x.test",
	trouble: "refused",
	refusal: "chatgpt",
	model: null,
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
		tellLanguage: vi.fn<WebLoginTroubles["tellLanguage"]>(async () => true),
		tellTimeZone: vi.fn<WebLoginTroubles["tellTimeZone"]>(async () => true),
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
	it("says first what stopped and why, then the rest, in English and in Danish", () => {
		const until = new Date(Date.now() + 3_600_000).toISOString();
		const one = [held(11, "Alfa", true)];
		const next = [held(13, "Gamma", false)];
		const many = [1, 2, 3, 4, 5].map((n) => held(n, `C${n}`, true));
		const said = () =>
			[
				refused(),
				refused({ times: 1, checkIns: next }),
				refused({ account: null, checkIns: one }),
				refused({ trouble: "signed_out", checkIns: one }),
				refused({ trouble: "signed_out", checkIns: next }),
				refused({ trouble: "works_again" }),
				refused({ trouble: "used_up", until, checkIns: many }),
				refused({ provider: "claude", refusal: "model_not_allowed", model: "claude-opus-5-6", checkIns: next }),
			].map((trouble) => [
				loginTroubleText(trouble).replace(/(until|op til) .*\.$/, "$1 …."),
				loginTroubleMore(trouble),
			]);
		expect(said()).toEqual([
			[
				"2 companies have stopped: ChatGPT refuses your login.",
				"Login: anna@x.test. Refused 3 times. Your subscription may have ended. Stopped: Alfa, Beta. Next to stop: Gamma.",
			],
			["ChatGPT refused your login. Next to stop: Gamma.", "Login: anna@x.test. Your subscription may have ended."],
			["Alfa has stopped: ChatGPT refuses your login.", "Refused 3 times. Your subscription may have ended."],
			["Alfa has stopped: you are signed out of ChatGPT.", "Login: anna@x.test. Sign in again in Settings."],
			["You are signed out of ChatGPT. Next to stop: Gamma.", "Login: anna@x.test. Sign in again in Settings."],
			[
				"2 companies are still off: ChatGPT takes your login again.",
				"Login: anna@x.test. Stopped: Alfa, Beta. Next to stop: Gamma.",
			],
			[
				"5 companies have stopped: your ChatGPT login is used up until ….",
				"Login: anna@x.test. The work goes on by itself then. Stopped: C1, C2, C3 and 2 more.",
			],
			[
				"Your Claude organisation does not allow Opus 5.6. Next to stop: Gamma.",
				"Login: anna@x.test. Refused 3 times. Ask the organisation's admin to allow it.",
			],
		]);
		setLanguagePreference("da");
		expect(said().slice(0, 7)).toEqual([
			[
				"2 virksomheder står stille: ChatGPT afviser dit login.",
				"Login: anna@x.test. Afvist 3 gange. Dit abonnement kan være udløbet. Står stille: Alfa, Beta. Næste: Gamma.",
			],
			["ChatGPT afviste dit login. Næste: Gamma.", "Login: anna@x.test. Dit abonnement kan være udløbet."],
			["Alfa står stille: ChatGPT afviser dit login.", "Afvist 3 gange. Dit abonnement kan være udløbet."],
			["Alfa står stille: du er logget ud af ChatGPT.", "Login: anna@x.test. Log ind igen i Indstillinger."],
			["Du er logget ud af ChatGPT. Næste: Gamma.", "Login: anna@x.test. Log ind igen i Indstillinger."],
			[
				"2 virksomheder er stadig slået fra: ChatGPT tager imod dit login igen.",
				"Login: anna@x.test. Står stille: Alfa, Beta. Næste: Gamma.",
			],
			[
				"5 virksomheder står stille: dit ChatGPT-login er brugt op til ….",
				"Login: anna@x.test. Arbejdet fortsætter af sig selv derefter. Står stille: C1, C2, C3 og 2 mere.",
			],
		]);
	});

	it("says where a company goes on with fewer agents, and offers to sign in again instead of another login", async () => {
		const fewer = { ...held(14, "Delta", false, []), goesOn: true };
		const gone = refused({ provider: "claude", trouble: "signed_out", times: 0, checkIns: [fewer] });
		expect(loginTroubleText(gone)).toBe("You are signed out of Claude. Goes on with fewer agents: Delta.");
		expect(loginTroubleMore({ ...gone, checkIns: [held(11, "Alfa", true), fewer] })).toBe(
			"Login: anna@x.test. Sign in again in Settings. Goes on with fewer agents: Delta.",
		);
		const { buttons } = setup([gone]);
		await vi.advanceTimersByTimeAsync(0);
		expect(buttons()[0]).toBe("Sign in again");
		expect(buttons().join()).not.toContain("Continue");
	});

	it("speaks of a key as a key, and of no login where none of the reader's pays", () => {
		const until = new Date(Date.now() + 3_600_000).toISOString();
		const own = {
			provider: "claude",
			kind: "api_key",
			account: "…abcd",
			checkIns: [held(11, "Alfa", true)],
		} as const;
		const nobody: LoginTrouble = {
			login: null,
			trouble: "no_login",
			refusal: null,
			model: null,
			times: 0,
			until: null,
			checkIns: [held(11, "Alfa", true)],
		};
		const said = () =>
			[
				refused({ ...own, trouble: "signed_out" }),
				refused({ ...own, trouble: "used_up", until }),
				refused({ ...own, refusal: "key_no_access", model: "claude-opus-5-6" }),
				refused({ ...own, refusal: "key_no_access" }),
				refused({ ...own, trouble: "works_again", refusal: "key_no_access", model: "claude-opus-5-6" }),
				nobody,
			].map((trouble) => [
				loginTroubleText(trouble).replace(/(until|tilbage til) .*\.$/, "$1 …."),
				loginTroubleMore(trouble),
			]);
		expect(said()).toEqual([
			["Alfa has stopped: your Claude API key no longer works.", "Add a new one in Settings."],
			["Alfa has stopped: your Claude API key is held back until ….", "See why in Settings."],
			[
				"Alfa has stopped: your Claude API key can't use Opus 5.6.",
				"Refused 3 times. Check at Anthropic what the key may use.",
			],
			[
				"Alfa has stopped: your Claude API key can't use the model.",
				"Refused 3 times. Check at Anthropic what the key may use.",
			],
			["Alfa is still off: another model is chosen now.", ""],
			["Alfa has stopped: no login of yours pays for it yet.", ""],
		]);
		setLanguagePreference("da");
		expect(said().map(([first]) => first)).toEqual([
			"Alfa står stille: din Claude API-nøgle virker ikke længere.",
			"Alfa står stille: din Claude API-nøgle er holdt tilbage til ….",
			"Alfa står stille: din Claude API-nøgle kan ikke bruge Opus 5.6.",
			"Alfa står stille: din Claude API-nøgle kan ikke bruge modellen.",
			"Alfa er stadig slået fra: der er valgt en anden model nu.",
			"Alfa står stille: ingen af dine logins betaler for det endnu.",
		]);
	});

	it("moves all of them with one press, to the login it names, and goes", async () => {
		const { client, view, press, buttons } = setup([refused()]);
		await vi.advanceTimersByTimeAsync(0);
		expect(view.el.hidden).toBe(false);
		expect(buttons()).toEqual(["Continue all on Claude", "Sign in again", "Show each", "Leave them off"]);
		expect([...view.el.querySelectorAll(".btn-primary")].map((item) => item.textContent)).toEqual([
			"Continue all on Claude",
		]);
		await press("Continue all on Claude");
		expect(client.continueOn).toHaveBeenCalledExactlyOnceWith([id(11), id(12), id(13)], claude, expect.anything());
		expect(view.el.hidden).toBe(true);
	});

	it("moves a single one, and offers the key once, for all, beside what it costs", async () => {
		const { client, view, press, buttons } = setup([refused()]);
		await vi.advanceTimersByTimeAsync(0);
		expect(view.el.textContent).not.toContain("API key");
		await press("Show each");
		expect([...view.el.querySelectorAll("li")].map((row) => row.textContent)).toEqual([
			"Alfa · Co-Founder PulseStoppedContinue on Claude",
			"Beta · Co-Founder PulseStoppedContinue on Claude",
			"Gamma · Co-Founder PulseNext to stopContinue on Claude",
		]);
		expect(view.el.querySelector(".login-line-other")?.textContent).toBe(
			"Continue all on your API keyAnthropic bills you for what Claude uses.",
		);
		expect(buttons()).not.toContain("Settings");
		await press("Continue on Claude", 1);
		expect(client.continueOn).toHaveBeenLastCalledWith([id(12)], claude, expect.anything());
		const again = setup([refused()]);
		await vi.advanceTimersByTimeAsync(0);
		await again.press("Show each");
		await again.press("Continue all on your API key");
		expect(again.client.continueOn).toHaveBeenCalledExactlyOnceWith([id(11), id(12), id(13)], key, expect.anything());
	});

	it("names the address only where two logins of a provider can pay", async () => {
		const second: NamedLogin = { ...claude, login: id(4), account: "bo@claude.test" };
		const { press, buttons } = setup([refused({ checkIns: [held(11, "Alfa", true, [claude, second])] })]);
		await vi.advanceTimersByTimeAsync(0);
		expect(buttons()[0]).toBe("Continue on Claude (anna@claude.test)");
		await press("Show each");
		expect(buttons()).toContain("Continue on Claude (bo@claude.test)");
	});

	it("says first what helps: a login that works by its address, or a new sign-in, or Settings", async () => {
		const own: NamedLogin = { ...claude, login: id(4), account: "bo@claude.test" };
		const shown = async (trouble: LoginTrouble) => {
			const { view, buttons } = setup([trouble]);
			await vi.advanceTimersByTimeAsync(0);
			return [view.el.querySelector(".btn-primary")?.textContent, ...buttons()];
		};
		const claudeRefused = { ...claude, checkIns: [held(11, "Alfa", true, [own])] };
		expect(await shown(refused(claudeRefused))).toEqual([
			"Continue on Claude (bo@claude.test)",
			"Continue on Claude (bo@claude.test)",
			"Sign in again",
			"Leave it off",
		]);
		expect(await shown(refused({ ...claude, checkIns: [held(11, "Alfa", true, [])] }))).toEqual([
			"Sign in again",
			"Sign in again",
			"Leave it off",
		]);
		expect(
			await shown(refused({ ...claude, refusal: "organisation_settings", checkIns: [held(11, "Alfa", true, [])] })),
		).toEqual(["Settings", "Settings", "Leave it off"]);
	});

	it("never puts a key first, and says when a login fits only some", async () => {
		const some = refused({ checkIns: [held(11, "Alfa", true, [key]), held(12, "Beta", true, [key])] });
		const only = setup([some]);
		await vi.advanceTimersByTimeAsync(0);
		expect(only.buttons()).toEqual(["Sign in again", "Show each", "Leave them off"]);
		const { buttons } = setup([
			refused({ checkIns: [held(11, "Alfa", true, [claude]), held(12, "Beta", true, [])] }),
		]);
		await vi.advanceTimersByTimeAsync(0);
		expect(buttons()[0]).toBe("Continue 1 on Claude");
	});

	it("leaves off those that stopped, and says otherwise when none has", async () => {
		const { client, view, press } = setup([refused()]);
		await vi.advanceTimersByTimeAsync(0);
		await press("Leave them off");
		expect(client.leaveOff).toHaveBeenCalledExactlyOnceWith([id(11), id(12), id(13)], id(1), expect.anything());
		expect(view.el.hidden).toBe(true);
		const early = setup([refused({ times: 1, checkIns: [held(11, "Alfa", false)] })]);
		await vi.advanceTimersByTimeAsync(0);
		await early.press("Hide until one stops");
		expect(early.client.leaveOff).toHaveBeenCalledExactlyOnceWith([id(11)], id(1), expect.anything());
	});

	it("keeps the keyboard on the line that was pressed, and on none when that line is gone", async () => {
		const first = refused();
		const second = refused({
			refusal: "model_not_allowed",
			model: "claude-opus-5-6",
			checkIns: [held(21, "Delta", true), held(22, "Epsilon", true)],
		});
		const { client, view, press } = setup([first, second]);
		await vi.advanceTimersByTimeAsync(0);
		await press("Show each");
		await press("Show each");
		const line = () => view.el.querySelectorAll<HTMLElement>(".login-line")[1]!;
		const paid = () =>
			[...line().querySelectorAll("button")].find((item) => item.textContent === "Continue all on your API key")!;
		client.continueOn.mockResolvedValueOnce({ troubles: [first, second], continued: [id(21)] });
		paid().focus();
		paid().click();
		expect(document.activeElement).toBe(paid());
		await vi.advanceTimersByTimeAsync(0);
		expect(document.activeElement).toBe(paid());
		client.continueOn.mockResolvedValueOnce({ troubles: [first], continued: [id(21), id(22)] });
		(document.activeElement as HTMLButtonElement).click();
		await vi.advanceTimersByTimeAsync(0);
		expect(client.continueOn.mock.calls.map(([ids, login]) => [ids, login])).toEqual([
			[[id(21), id(22)], key],
			[[id(21), id(22)], key],
		]);
		expect(view.el.querySelectorAll(".login-line")).toHaveLength(1);
		expect(document.activeElement).toBe(document.body);
	});

	it("says when a press did not work, and lets the member try again", async () => {
		const { client, view, press } = setup([refused()]);
		await vi.advanceTimersByTimeAsync(0);
		client.continueOn.mockRejectedValueOnce(new Error("gone"));
		await press("Continue all on Claude");
		expect(view.el.querySelector('[role="alert"]')?.textContent).toBe("That didn't work. Try again.");
		client.continueOn.mockResolvedValueOnce({ troubles: [refused()], continued: [id(11)] });
		await press("Continue all on Claude");
		expect(view.el.querySelector('[role="alert"]')?.textContent).toBe(
			"Not every check-in could go on with that login. Try again.",
		);
	});

	it("tells the platform the language of the app, for the mail, and again when it changes", async () => {
		const { client } = setup([]);
		expect(client.tellLanguage).not.toHaveBeenCalled();
		client.tellLanguage.mockRejectedValueOnce(new Error("offline"));
		await vi.advanceTimersByTimeAsync(180_000);
		expect(client.tellLanguage.mock.calls).toEqual([["en"], ["en"]]);
		client.tellLanguage.mockResolvedValueOnce(false);
		setLanguagePreference("da");
		await vi.advanceTimersByTimeAsync(120_000);
		setLanguagePreference("en");
		await vi.advanceTimersByTimeAsync(120_000);
		expect(client.tellLanguage.mock.calls).toEqual([["en"], ["en"], ["da"]]);
	});

	it("tells the platform the zone the app shows times in, once, and again when it changes", async () => {
		setTimeZonePreference("Europe/Copenhagen");
		const { client } = setup([]);
		expect(client.tellTimeZone).not.toHaveBeenCalled();
		client.tellTimeZone.mockRejectedValueOnce(new Error("offline"));
		await vi.advanceTimersByTimeAsync(180_000);
		expect(client.tellTimeZone.mock.calls).toEqual([["Europe/Copenhagen"], ["Europe/Copenhagen"]]);
		client.tellTimeZone.mockResolvedValueOnce(false);
		setTimeZonePreference("Asia/Tokyo");
		await vi.advanceTimersByTimeAsync(0);
		expect(client.tellTimeZone).toHaveBeenCalledTimes(3);
		setTimeZonePreference("Europe/Copenhagen");
		await vi.advanceTimersByTimeAsync(120_000);
		expect(client.tellTimeZone.mock.calls.slice(2)).toEqual([["Asia/Tokyo"]]);
		setTimeZonePreference("system");
	});

	it("keeps what it knew when a read fails, and stops asking a database without it", async () => {
		const { client, view } = setup([refused()]);
		await vi.advanceTimersByTimeAsync(0);
		client.list.mockRejectedValueOnce(new Error("offline"));
		await vi.advanceTimersByTimeAsync(60_000);
		expect(view.el.hidden).toBe(false);
		const without = setup(undefined);
		await vi.advanceTimersByTimeAsync(300_000);
		window.dispatchEvent(new Event("focus"));
		await vi.advanceTimersByTimeAsync(0);
		setLanguagePreference("da");
		expect(without.client.list).toHaveBeenCalledTimes(1);
		expect(without.client.tellLanguage).not.toHaveBeenCalled();
		expect(without.view.el.hidden).toBe(true);
	});

	it("reads the older notices again only when something changed", async () => {
		const list = vi.fn<WebLoginTroubles["list"]>(async () => [refused()]);
		const changed = vi.fn();
		const view = new LoginLine(
			{
				list,
				continueOn: vi.fn(),
				leaveOff: vi.fn(),
				tellLanguage: async () => true,
				tellTimeZone: async () => true,
			},
			new AbortController().signal,
			vi.fn(),
			changed,
		);
		cleanup.push(() => view.dispose());
		await vi.advanceTimersByTimeAsync(180_000);
		expect(list.mock.calls.length).toBeGreaterThan(2);
		expect(changed).toHaveBeenCalledTimes(1);
		list.mockResolvedValue([]);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(changed).toHaveBeenCalledTimes(2);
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
		const waits = (automationId: string): MemberNotification => ({
			...notice(id(61)),
			subject: { schema: "claude-routine-waits", claude: "sign_in", title: "Pulse", automation: true, automationId },
		});
		expect([view.covers(waits(id(11))), view.covers(waits(id(99)))]).toEqual([true, false]);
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

	it("tells the zone as it is, and takes an unknown one or an older database for an answer", async () => {
		const error = (code: string, status: number) => () => Response.json({ code, message: "no" }, { status });
		const zone = connect(() => new Response("null", { headers: { "content-type": "application/json" } }));
		expect(await zone.client.tellTimeZone("Europe/Copenhagen")).toBe(true);
		expect(sent(zone.transport)).toEqual({ p_time_zone: "Europe/Copenhagen" });
		expect(await connect(error("22023", 400)).client.tellTimeZone("Mars/Base")).toBe(true);
		expect(await connect(error("PGRST202", 404)).client.tellTimeZone("Europe/Copenhagen")).toBe(false);
		await expect(connect(error("57014", 500)).client.tellTimeZone("Europe/Copenhagen")).rejects.toThrow();
	});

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
	it("names no login where none of the reader's pays", async () => {
		const own = {
			login: null,
			trouble: "no_login",
			refusal: null,
			model: null,
			times: 0,
			until: null,
			checkIns: refused().checkIns,
		};
		const { client } = connect(() =>
			Response.json(
				wire([{ ...own, provider: null, kind: "plan", account: null, times: null } as unknown as LoginTrouble]),
			),
		);
		expect(await client.list()).toEqual([own]);
	});
	it("asks for more than a hundred in turns", async () => {
		const ids = Array.from({ length: 230 }, (_, n) => id(1000 + n));
		const { client, transport } = connect(() => Response.json(wire([], { continued: [id(11)] })));
		expect((await client.continueOn(ids, claude)).continued).toHaveLength(3);
		await client.leaveOff(ids, id(1));
		await client.leaveOff([], id(1));
		const sizes = transport.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).p_automation_ids.length);
		expect(sizes).toEqual([100, 100, 30, 100, 100, 30, 0]);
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
	expect(text()).toBe("2 companies have stopped: ChatGPT refuses your login.");
	location.hash = `#/c/${profileA.profileId}/new`;
	window.dispatchEvent(new HashChangeEvent("hashchange"));
	await vi.advanceTimersByTimeAsync(100);
	expect(text()).toContain("ChatGPT refuses your login");
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => Response.json(wire([]))),
	);
	f.auth(userB);
	await vi.advanceTimersByTimeAsync(100);
	expect(text()).toBeUndefined();
});
