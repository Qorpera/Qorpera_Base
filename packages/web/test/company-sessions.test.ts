// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CompanyController } from "../src/app/company.ts";
import { attachCompanySessions, CompanySessions } from "../src/app/company-sessions.ts";
import { type CompanyNames, dayWords, loginWords, needLine, stillWords, workLine } from "../src/app/company-words.ts";
import { attachSurfaces } from "../src/app/surfaces-store.ts";
import { CompanyHome, type CompanyHomeHost } from "../src/app/views/company-home.ts";
import { SessionList } from "../src/app/views/session-list.ts";
import { SessionRail } from "../src/app/views/session-rail.ts";
import {
	type CompanyNeed,
	type CompanySessionsView,
	type CompanyThing,
	type CompanyWork,
	parseCompanySessions,
	readCompanySessions,
} from "../src/cloud/company-sessions.ts";
import { linkHref } from "../src/ui/dom.ts";
import { fixture, id, profileA, staff, stubFigureMotion, team, userA } from "./fixtures.ts";
import { storeWith, summary } from "./surface-fixtures.ts";

const NOW = Date.parse("2027-01-04T12:00:00Z");
const back = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const ahead = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

const work = (changes: Partial<CompanyWork> = {}): CompanyWork => ({
	id: id(200),
	kind: "session",
	title: "Booking page",
	about: null,
	doing: "Trying it on a phone",
	surfaceSlug: "booking",
	surfaceTitle: "Booking",
	sessionId: id(200),
	conversationId: null,
	staffAgentId: null,
	reason: null,
	startedAt: back(20),
	signAt: back(1),
	askedBy: null,
	waits: null,
	...changes,
});
const need = (changes: Partial<CompanyNeed> = {}): CompanyNeed => ({
	kind: "changes",
	title: "Front page",
	what: "Shorter text",
	count: 1,
	surfaceSlug: "booking",
	surfaceTitle: "Booking",
	sessionId: id(300),
	conversationId: null,
	staffAgentId: null,
	since: back(60),
	...changes,
});
const thing = (changes: Partial<CompanyThing> = {}): CompanyThing => ({
	kind: "interface",
	id: id(100),
	slug: "booking",
	title: "Booking",
	look: "web_app",
	state: "draft",
	at: back(60),
	waiting: 0,
	tried: false,
	lastTitle: "Pick a time",
	lastSummary: "A visitor picks a day.",
	sessionId: id(200),
	staffAgentId: null,
	address: null,
	picture: null,
	site: null,
	...changes,
});
const view = (changes: Partial<CompanySessionsView> = {}): CompanySessionsView => ({
	at: back(0),
	aim: null,
	working: [],
	waiting: [],
	needs: [],
	places: null,
	plans: 0,
	checkIn: {
		id: id(50),
		on: true,
		nextAt: ahead(30),
		offBecause: null,
		offBy: null,
		ownerUserId: userA.id,
		login: { state: "ready", provider: "claude", until: null },
		last: { at: back(50), ended: "completed" },
	},
	still: null,
	day: { seconds: 86_400, atWorkSeconds: 0, live: [], strangerCan: [], mailsSent: 0 },
	made: [],
	...changes,
});
const names: CompanyNames = { me: userA.id, agent: () => "Co-Founder", member: () => "Bo" };
const still = (why: NonNullable<CompanySessionsView["still"]>["why"], more = {}) => ({
	why,
	since: back(50),
	worked: true,
	until: null,
	...more,
});

const cleanup: (() => void)[] = [];
beforeEach(() => {
	vi.useFakeTimers({ now: NOW, toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
	stubFigureMotion();
	localStorage.clear();
	localStorage.setItem("qorpera.web.time-zone", "UTC");
	vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => {
	for (const dispose of cleanup.splice(0).reverse()) dispose();
	document.body.replaceChildren();
	history.replaceState(null, "", "/#/");
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("what a session is doing", () => {
	it("says its own words while it gives signs, and the age of the last one once it does not", () => {
		expect(workLine(work(), names, NOW)).toBe("Trying it on a phone");
		expect(workLine(work({ signAt: back(7) }), names, NOW)).toBe("Last sign 7 minutes ago");
		expect(workLine(work({ doing: null }), names, NOW)).toMatch(/^At work since /);
		expect(workLine(work({ doing: null, startedAt: null, signAt: null }), names, NOW)).toBe("Gets ready");
		expect(workLine(work({ kind: "agent", doing: null, reason: "message", askedBy: userA.id }), names, NOW)).toBe(
			"Answers you",
		);
	});

	it("says what a waiting one waits for", () => {
		const waits = (value: CompanyWork["waits"]) => workLine(work({ waits: value, signAt: back(44) }), names, NOW);
		expect(waits({ for: "sign", until: null, userId: null })).toMatch(/^No sign since /);
		expect(waits({ for: "start", until: null, userId: null })).toBe("Waits to start");
		expect(waits({ for: "usage", until: ahead(60), userId: null })).toMatch(/^Waits for a plan, free again /);
	});

	it("counts what waits without calling one version a choice", () => {
		expect(needLine(need({ kind: "choice", what: null, count: 3 }))).toBe("Pick one of 3");
		expect(needLine(need({ kind: "choice", what: null, count: 1 }))).toBe("1 version waits for your yes");
		expect(needLine(need({ kind: "changes", what: null, count: 2 }))).toBe("2 changes wait for your yes");
		expect(needLine(need({ kind: "card", what: "Which address?", count: 3 }))).toBe("Which address? +2");
	});
});

describe("why the company stands still", () => {
	it("says since when, what happened, and what gets it going", () => {
		const looked = stillWords(
			view({ still: still("waits"), needs: [need(), need({ sessionId: id(301) })] }),
			names,
			NOW,
		)!;
		expect(looked.title).toMatch(/^Standing still since .+, for 50 min$/);
		expect(looked.why).toBe("It looked for work 50 minutes ago and started nothing.");
		expect(looked.next).toMatch(/^2 things wait for you, the oldest since .+ Next look for work: /);
		expect(looked.act).toBe("needs");
	});

	it("never promises a look that should have begun already", () => {
		const late = view({ still: still("nothing_found") });
		const words = stillWords({ ...late, checkIn: { ...late.checkIn!, nextAt: back(20) } }, names, NOW)!;
		expect(words.next).toMatch(/^A look for work was due .+ and has not begun\.$/);
	});

	it("names whose login it is, and offers the logins to their owner alone", () => {
		const refused = { ...view().checkIn!, login: { state: "refused", provider: "claude" as const, until: null } };
		expect(loginWords(refused, names, NOW)).toMatchObject({ why: "Your Claude login is refused.", act: "logins" });
		const other = loginWords({ ...refused, ownerUserId: id(9) }, names, NOW)!;
		expect(other.why).toBe("Bo's Claude login is refused.");
		expect(other.act).toBeUndefined();
	});

	it("says it plainly when those at work have gone quiet", () => {
		const words = stillWords(
			view({
				still: still("no_sign"),
				waiting: [work({ signAt: back(50), waits: { for: "sign", until: null, userId: null } })],
			}),
			names,
			NOW,
		)!;
		expect(words.why).toBe("1 session says it is at work, but has given no sign since.");
	});
});

describe("the last 24 hours", () => {
	it("says that nothing changed for anybody outside when nothing did", () => {
		const words = dayWords(view().day, names);
		expect(words.nothing).toBe("Nothing changed for anybody outside the company.");
		expect(words.facts).toEqual([{ label: "At work", value: "Nobody", note: "stood still 24 h" }]);
	});

	it("shows three facts and keeps the rest", () => {
		const words = dayWords(
			{
				seconds: 86_400,
				atWorkSeconds: 74_400,
				live: [
					{
						title: "Website",
						surfaceSlug: "website",
						siteSlug: null,
						at: back(20),
						changes: 3,
						what: ["Prices"],
						yesBy: userA.id,
						withoutYes: 0,
					},
				],
				strangerCan: ["A stranger can see a price", "A stranger can book"],
				mailsSent: 2,
			},
			names,
		);
		expect(words.nothing).toBeUndefined();
		expect(words.facts.map(({ label, value, note }) => [label, value, note])).toEqual([
			["At work", "20 h 40 min", "stood still 3 h 20 min"],
			["Went live", "Website", "3 changes, you said yes"],
			["A stranger tried it, and it works", "A stranger can see a price", "and 1 more"],
		]);
		expect(words.more.map(({ value }) => value)).toEqual(["2 went out"]);
	});
});

describe("the read", () => {
	const wire = () => ({ ...JSON.parse(JSON.stringify(view({ working: [work()], made: [thing()] }))) });

	it("reads the company's own answer and leaves out kinds it does not know", async () => {
		const answer = { schema: "qorpera.company-sessions/v1", ...wire() };
		answer.working.push({ ...answer.working[0], kind: "dream" });
		answer.made.push({ ...answer.made[0], state: "imagined" });
		const { cloud } = fixture();
		vi.mocked(cloud.rpc).mockResolvedValue(answer);
		expect(await readCompanySessions(cloud, profileA.profileId)).toEqual(
			view({ working: [work()], made: [thing()] }),
		);
		expect(vi.mocked(cloud.rpc).mock.calls[0]?.slice(0, 2)).toEqual([
			"qorpera_read_company_sessions",
			{ p_profile_id: profileA.profileId },
		]);
	});

	it("refuses an answer of another shape", () => {
		expect(() => parseCompanySessions({ ...wire(), schema: "other" })).toThrow();
		expect(() => parseCompanySessions({ schema: "qorpera.company-sessions/v1", ...wire(), places: -1 })).toThrow();
	});

	it("reads again every 20 seconds while it is open, keeps what it knew, and says when a read failed", async () => {
		const abort = new AbortController();
		const read = vi.fn(async () => view());
		const sessions = new CompanySessions(read, abort.signal);
		sessions.setActive(true);
		await vi.advanceTimersByTimeAsync(0);
		expect(sessions.state).toMatchObject({ failed: false, view: view() });
		read.mockRejectedValueOnce(new Error("down"));
		await vi.advanceTimersByTimeAsync(20_000);
		expect(read).toHaveBeenCalledTimes(2);
		expect(sessions.state).toMatchObject({ failed: true, view: view() });
		sessions.setActive(false);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(read).toHaveBeenCalledTimes(2);
		abort.abort();
	});
});

async function opened(facts: CompanySessionsView, host: Partial<CompanyHomeHost> = {}) {
	const f = fixture();
	const company = new CompanyController(f.api, profileA, userA.id);
	company.store.set({
		loading: false,
		team,
		staff: [{ ...staff, id: id(40), displayName: "Co-Founder", templateId: "co-founder" }],
	});
	const surfaces = storeWith(undefined, { signal: company.signal });
	await surfaces.load();
	attachSurfaces(company, surfaces);
	let now = facts;
	const sessions = new CompanySessions(async () => now, company.signal);
	attachCompanySessions(company, sessions);
	sessions.setActive(true);
	await vi.advanceTimersByTimeAsync(0);
	cleanup.push(() => {
		surfaces.dispose();
		company.stop();
	});
	const home = new CompanyHome(company, {
		companyName: "Wheelhouse",
		send: vi.fn(async () => id(77)),
		pictured: () => false,
		picture: () => document.createElement("span"),
		image: async () => null,
		openLogins: vi.fn(),
		turnCheckInOn: vi.fn(),
		...host,
	});
	cleanup.push(() => home.dispose());
	document.body.append(home.el);
	return {
		company,
		surfaces,
		home,
		to: async (next: CompanySessionsView) => {
			now = next;
			await sessions.refresh();
			await vi.advanceTimersByTimeAsync(0);
		},
	};
}
const text = (selector: string) => document.querySelector(selector)?.textContent ?? null;

describe("the company's page", () => {
	it("says in the company's own words what it is after, or that nothing is written", async () => {
		const { to } = await opened(view());
		expect(text(".company-aim")).toBe("Wheelhouse");
		expect(text(".company-aim-line")).toBe("It has not written what it is trying to do.");
		await to(
			view({
				aim: { says: "Ten customers who pay", line: "Three so far.", at: back(30), from: "aim" },
				working: [work()],
			}),
		);
		expect(text(".company-aim")).toBe("Ten customers who pay");
		expect(text(".company-aim-line")).toBe("Three so far. 1 at work right now.");
	});

	it("puts the standstill first, and takes it away once somebody works", async () => {
		const { to } = await opened(view({ still: still("check_in_off"), checkIn: { ...view().checkIn!, on: false } }));
		expect(text(".company-still h2")).toMatch(/^Standing still since /);
		await to(view({ working: [work()] }));
		expect(document.querySelector<HTMLElement>(".company-still")!.hidden).toBe(true);
	});

	it("says what a thing shows by its state, and makes no picture of its own", async () => {
		await opened(
			view({
				made: [
					thing({ id: id(101), state: "live", waiting: 1 }),
					thing({ id: id(102), state: "closed" }),
					thing({ id: id(103), state: "tried", tried: true }),
				],
			}),
		);
		const cards = [...document.querySelectorAll(".company-thing")];
		expect(cards.map((card) => card.querySelector(".company-thing-state")?.textContent)).toEqual([
			"Live",
			"Not public",
			"Being tried",
		]);
		expect(cards.map((card) => card.querySelector(".company-thing-line-words")?.textContent)).toEqual([
			"1 change waits for your yes",
			"Changed 1 hour ago",
			"A stranger is trying it",
		]);
		expect(document.querySelector(".company-thing img, .company-thing iframe")).toBeNull();
		expect(text(".company-thing-words")).toBe("Pick a timeA visitor picks a day.");
	});

	it("shows the picture handed in with a change, and how old it is", async () => {
		vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:x", revokeObjectURL: vi.fn() }));
		const image = vi.fn(async () => new Blob(["x"], { type: "image/png" }));
		await opened(view({ made: [thing({ picture: { path: "code/a.png", at: back(90), behind: 2 } })] }), { image });
		await vi.advanceTimersByTimeAsync(0);
		expect(image).toHaveBeenCalledExactlyOnceWith("code/a.png", expect.any(AbortSignal));
		expect(text(".company-thing-from")).toMatch(/^Picture from .+, 2 changes ago$/);
		const shown = document.querySelector(".company-thing-view")!;
		expect(shown.classList.contains("is-pictured")).toBe(false);
		document.querySelector(".company-thing-image")!.dispatchEvent(new Event("load"));
		expect(shown.classList.contains("is-pictured")).toBe(true);
	});

	it("sends what is asked and opens the talk, and keeps the words when that fails", async () => {
		const send = vi.fn(async () => id(77)).mockRejectedValueOnce(new Error("No account"));
		await opened(view(), { send });
		const input = document.querySelector<HTMLTextAreaElement>(".company-ask-input")!;
		const form = document.querySelector("form")!;
		input.value = "Show me the prices";
		input.dispatchEvent(new Event("input"));
		form.dispatchEvent(new Event("submit", { cancelable: true }));
		await vi.advanceTimersByTimeAsync(0);
		expect(text(".company-ask-problem")).toBe("No account");
		expect(input.value).toBe("Show me the prices");
		form.dispatchEvent(new Event("submit", { cancelable: true }));
		await vi.advanceTimersByTimeAsync(0);
		expect(send).toHaveBeenCalledTimes(2);
		expect(location.hash).toBe(`#/c/${profileA.profileId}/chat/${id(77)}`);
	});

	it("keeps what the member opened and where the keyboard stands while the numbers change", async () => {
		const live = {
			title: "Website",
			surfaceSlug: "website",
			siteSlug: null,
			at: back(20),
			changes: 1,
			what: ["Prices"],
			yesBy: userA.id,
			withoutYes: 0,
		};
		const facts = (seconds: number) =>
			view({
				still: still("waits"),
				needs: [need()],
				day: { seconds: 86_400, atWorkSeconds: seconds, live: [live], strangerCan: [], mailsSent: 0 },
			});
		const { to } = await opened(facts(600));
		const each = document.querySelector<HTMLDetailsElement>(".company-each")!;
		expect(each.open).toBe(false);
		each.open = true;
		const press = [...document.querySelectorAll<HTMLButtonElement>(".company-still button")].at(-1)!;
		press.focus();
		await vi.advanceTimersByTimeAsync(120_000);
		await to(facts(1_200));
		expect(text(".company-day dd strong")).toBe("20 min");
		expect(document.querySelector<HTMLDetailsElement>(".company-each")!.open).toBe(true);
		expect(document.activeElement?.textContent).toBe("See what waits for you");
	});

	it("opens what went live without a yes by itself", async () => {
		await opened(
			view({
				day: {
					seconds: 86_400,
					atWorkSeconds: 600,
					live: [
						{
							title: "Website",
							surfaceSlug: "website",
							siteSlug: null,
							at: back(20),
							changes: 2,
							what: ["Prices"],
							yesBy: null,
							withoutYes: 2,
						},
					],
					strangerCan: [],
					mailsSent: 0,
				},
			}),
		);
		expect(document.querySelector<HTMLDetailsElement>(".company-each")!.open).toBe(true);
		expect(text(".company-live-when")).toContain("without a yes");
	});
});

describe("the sessions in the rail", () => {
	it("takes an old sign out of the green, and a silent one out of what works now", async () => {
		const { company } = await opened(view());
		const list = new SessionList(company);
		list.update(
			view({
				working: [work(), work({ id: id(201), signAt: back(7) })],
				waiting: [work({ id: id(202), signAt: back(44), waits: { for: "sign", until: null, userId: null } })],
			}),
			NOW,
		);
		const rows = (tone: string) => [...list.el.querySelectorAll(`.session-list-group.is-${tone} .session-row`)];
		expect(rows("working").map((row) => row.classList.contains("is-quiet"))).toEqual([false, true]);
		expect(rows("silent")).toHaveLength(1);
		expect(list.el.querySelector<HTMLElement>(".is-waiting.session-list-group")!.hidden).toBe(true);
	});

	it("keeps three new things in sight and the old ones behind a line", async () => {
		const { company } = await opened(view());
		const list = new SessionList(company);
		const shown = () => list.el.querySelectorAll(".is-needs .session-row").length;
		const more = list.el.querySelector<HTMLButtonElement>(".session-list-more")!;
		const many = Array.from({ length: 6 }, (_, index) => need({ sessionId: id(310 + index) }));
		list.update(view({ needs: many }), NOW);
		expect([shown(), more.textContent]).toEqual([3, "3 more wait for you"]);
		more.click();
		expect([shown(), more.textContent, more.getAttribute("aria-expanded")]).toEqual([6, "Show less", "true"]);
		more.click();
		list.update(view({ needs: [need({ since: back(60 * 24 * 30) })] }), NOW);
		expect([shown(), more.textContent]).toEqual([0, "1 has waited more than a week"]);
		expect(list.el.querySelector<HTMLElement>(".session-list-group.is-needs")!.hidden).toBe(false);
	});

	it("keeps a session's figure while its words change", async () => {
		const { company } = await opened(view());
		const list = new SessionList(company);
		list.update(view({ working: [work()] }), NOW);
		const figure = list.el.querySelector(".figure");
		list.update(view({ working: [work({ doing: "Reads the answers" })] }), NOW);
		expect(list.el.querySelector("small")?.textContent).toBe("Reads the answers");
		expect(list.el.querySelector(".figure")).toBe(figure);
	});

	it("counts places only where the plans say them", async () => {
		const { company, to } = await opened(view({ working: [work()] }));
		const rail = new SessionRail(company, vi.fn());
		const places = () => [rail.places.textContent, rail.places.querySelectorAll("i").length];
		rail.update(true);
		expect(places()).toEqual(["1 at work", 0]);
		expect(linkHref(rail.el.querySelector("a")!)).toBe(`#/c/${profileA.profileId}`);
		await to(view({ working: [work()], places: 3, plans: 2 }));
		rail.update(false);
		expect(places()).toEqual(["1 of 3 at work2 plans", 3]);
		await to(view({ working: [work(), work({ id: id(201) })], places: 1, plans: 1 }));
		rail.update(false);
		expect(places()).toEqual(["2 at workroom for 1", 1]);
		await to(view({ places: 0, plans: 1 }));
		rail.update(false);
		expect(places()).toEqual(["0 at workno room right now", 0]);
	});

	it("opens the session it names in its interface", async () => {
		const { company, surfaces } = await opened(view());
		const open = vi.spyOn(surfaces, "openDrawer").mockImplementation(() => undefined);
		const known = surfaces.state.surfaces[0] ?? summary();
		const list = new SessionList(company);
		document.body.append(list.el);
		list.update(view({ working: [work({ surfaceSlug: known.slug })] }), NOW);
		list.el.querySelector<HTMLButtonElement>(".session-row")!.click();
		expect(location.hash).toBe(`#/c/${profileA.profileId}/s/${known.slug}`);
		expect(open).toHaveBeenCalledExactlyOnceWith(known.id, id(200));
	});
});
