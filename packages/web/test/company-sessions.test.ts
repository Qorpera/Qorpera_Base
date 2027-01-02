// @vitest-environment jsdom

import type { Agreements } from "@qorpera/contracts";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { threadExample } from "../../contracts/test/thread-example.ts";
import { CompanyController } from "../src/app/company.ts";
import { attachAgreements, type CompanyAgreements } from "../src/app/company-agreements.ts";
import { attachCompanySessions, CompanySessions } from "../src/app/company-sessions.ts";
import {
	type CompanyNames,
	dayWords,
	loginWords,
	needLine,
	needName,
	stateWords,
	stillWords,
	thingLine,
	undoneLine,
	workLine,
} from "../src/app/company-words.ts";
import { decidedWords, tookBackWords } from "../src/app/decided-words.ts";
import { lettersHash } from "../src/app/router.ts";
import { attachSurfaces } from "../src/app/surfaces-store.ts";
import { attachThreads, type Threads } from "../src/app/threads.ts";
import { CompanyHome, type CompanyHomeHost } from "../src/app/views/company-home.ts";
import { hasAgreementCard, SessionList } from "../src/app/views/session-list.ts";
import { SessionRail } from "../src/app/views/session-rail.ts";
import { CloudRpcError } from "../src/cloud/client.ts";
import {
	type CompanyNeed,
	type CompanySessionsView,
	type CompanyThing,
	type CompanyWentLive,
	type CompanyWork,
	parseCompanySessions,
	readCompanySessions,
} from "../src/cloud/company-sessions.ts";
import { type Decided, parseDecided } from "../src/cloud/decided.ts";
import { linkHref } from "../src/ui/dom.ts";
import { setLanguagePreference } from "../src/ui/preferences.ts";
import { fixture, id, profileA, staff, stubFigureMotion, team, userA } from "./fixtures.ts";
import { storeWith } from "./surface-fixtures.ts";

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
	threadId: null,
	sessionId: id(200),
	staffAgentId: null,
	address: null,
	site: null,
	publishedAt: null,
	decided: null,
	...changes,
});
const day = (changes: Partial<CompanySessionsView["day"]> = {}): CompanySessionsView["day"] => ({
	seconds: 86_400,
	atWorkSeconds: 0,
	live: [],
	closed: [],
	undone: [],
	strangerCan: [],
	mailsSent: 0,
	lettersOpen: true,
	mailsWait: 0,
	callsMade: 0,
	serviceActs: 0,
	browserRuns: 0,
	privateActs: 0,
	...changes,
});
const wentLive = (changes: Partial<CompanyWentLive> = {}): CompanyWentLive => ({
	title: "Website",
	surfaceSlug: "website",
	siteSlug: null,
	ownHost: false,
	opened: false,
	at: back(20),
	changes: 1,
	what: ["Prices"],
	yesBy: userA.id,
	withoutYes: 0,
	yours: null,
	yoursAt: null,
	pieces: [],
	...changes,
});
const view = (changes: Partial<CompanySessionsView> = {}): CompanySessionsView => ({
	at: back(0),
	aim: null,
	working: [],
	workingElsewhere: 0,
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
	day: day(),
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
		expect(workLine(work({ doing: null, startedAt: null, signAt: null }), names, NOW)).toBe("At work");
		expect(workLine(work({ kind: "agent", doing: null, reason: "message", askedBy: userA.id }), names, NOW)).toBe(
			"Answers you",
		);
	});

	it("says what a waiting one waits for", () => {
		const waits = (value: CompanyWork["waits"]) => workLine(work({ waits: value, signAt: back(44) }), names, NOW);
		expect(waits({ for: "sign", until: null, userId: null })).toMatch(/^No sign since /);
		expect(waits({ for: "start", until: null, userId: null })).toBe("Waits to start");
		expect(waits({ for: "usage", until: ahead(60), userId: null })).toMatch(/^Waits for a plan, free again /);
		expect(waits({ for: "sign_in", until: null, userId: userA.id })).toBe("Waits until you sign in again");
		expect(waits({ for: "sign_in", until: null, userId: id(9) })).toBe("Waits until a login is signed in again");
	});

	it("counts what waits without calling one version a choice", () => {
		expect(needLine(need({ kind: "choice", what: null, count: 3 }))).toBe("Pick one of 3");
		expect(needLine(need({ kind: "choice", what: null, count: 1 }))).toBe("1 version waits for your yes");
		expect(needLine(need({ kind: "changes", what: null, count: 2 }))).toBe("2 changes wait for your yes");
		expect(needLine(need({ kind: "card", what: "Which address?", count: 3 }))).toBe("Which address? +2");
	});

	it("names what stopped work has made", () => {
		expect(needLine(need({ kind: "failed", what: null }))).toBe("Stopped before it was done");
		expect(needLine(need({ kind: "failed", what: "A shorter page" }))).toBe(
			"Stopped, and this is not confirmed: A shorter page",
		);
		expect(needLine(need({ kind: "failed", what: "A shorter page", count: 3 }))).toBe(
			"Stopped, and this is not confirmed: A shorter page +2",
		);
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

	it("never says that work which waits for a sign-in goes on by itself", () => {
		const waiting = [work({ waits: { for: "sign_in", until: null, userId: userA.id } })];
		expect(stillWords(view({ still: still("needs_sign_in"), waiting }), names, NOW)).toMatchObject({
			why: "Its work waits because your login has to be signed in again.",
			next: "It goes on after a new sign-in, not by itself.",
			act: "logins",
		});
		const theirs = [work({ waits: { for: "sign_in", until: null, userId: id(9) } })];
		const words = stillWords(view({ still: still("needs_sign_in"), waiting: theirs }), names, NOW)!;
		expect(words.why).toBe("Its work waits because Bo's login has to be signed in again.");
		expect(words.act).toBeUndefined();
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
		expect(words.nothing).toBe("As far as Qorpera can see, nothing changed for anybody outside the company.");
		expect(words.facts).toEqual([{ label: "The company worked", value: "Not at all", note: "stood still 24 h" }]);
	});

	it("shows three facts and keeps the rest", () => {
		const words = dayWords(
			day({
				atWorkSeconds: 74_400,
				live: [wentLive({ changes: 3 })],
				strangerCan: ["A stranger can see a price", "A stranger can book"],
				mailsSent: 2,
			}),
			names,
		);
		expect(words.nothing).toBeUndefined();
		expect(words.facts.map(({ label, value, note }) => [label, value, note])).toEqual([
			["The company worked", "20 h 40 min", "stood still 3 h 20 min"],
			["Went live", "Website", "3 changes, you said yes"],
			["Tried by another agent, and it works", "A stranger can see a price", "and 1 more"],
			["Letters", "2 went out", undefined],
		]);
		expect(words.more).toEqual([]);
	});

	it("counts the yeses of whoever reads, with the time of the last one", () => {
		const note = (live: readonly CompanyWentLive[]) => dayWords(day({ live }), names, NOW).facts[1]!.note;
		const at = back(20);
		expect(note([wentLive({ changes: 1, yours: 1, yoursAt: at })])).toMatch(/^1 change, you said yes \d/);
		expect(note([wentLive({ changes: 2, yours: 1, yoursAt: at })])).toMatch(
			/^2 changes, you said yes to 1 of them \S/,
		);
		expect(note([wentLive({ changes: 2, yours: 0, yesBy: names.me })])).toBe("2 changes");
		expect(note([wentLive({ changes: 3, yours: 1, yoursAt: null, withoutYes: 1 })])).toBe(
			"3 changes, 1 without a yes, you said yes to 1 of them",
		);
	});

	it.each([
		[{ callsMade: 1 }, ["Phone calls", "1 was made"]],
		[{ serviceActs: 3 }, ["In other services", "3 things done"]],
		[{ browserRuns: 2 }, ["On websites, with a browser", "2 pieces of work"]],
		[{ mailsSent: 1 }, ["Letters", "1 went out"]],
		[{ mailsSent: 2, mailsWait: 1 }, ["Letters", "2 went out · 1 waits for your yes"]],
		[{ mailsWait: 2 }, ["Letters", "2 wait for your yes"]],
		[{ privateActs: 1 }, ["In members' private talks", "1 thing done there"]],
		[{ privateActs: 4 }, ["In members' private talks", "4 things done there"]],
		[{ closed: [{ title: "Website", at: back(9) }] }, ["Closed to the public", "Website"]],
		[{ live: [wentLive({ opened: true, changes: 0 })] }, ["Opened to everybody", "Website"]],
		[{ live: [wentLive({ ownHost: true })] }, ["Sent to the company's own host", "Website"]],
		[{ live: [wentLive()] }, ["Went live", "Website"]],
		[{ strangerCan: ["A stranger can pay"] }, ["Tried by another agent, and it works", "A stranger can pay"]],
	] as const)("does not say that nothing changed outside when something did: %j", (changed, fact) => {
		const words = dayWords(day(changed as Partial<CompanySessionsView["day"]>), names);
		expect(words.nothing).toBeUndefined();
		expect([...words.facts, ...words.more].map(({ label, value }) => [label, value])).toEqual([
			["The company worked", "Not at all"],
			fact,
		]);
	});
});

describe("the read", () => {
	const wire = () => ({ ...JSON.parse(JSON.stringify(view({ working: [work()], made: [thing()] }))) });

	it("reads what was taken back of a thing, and a thing where nothing was", () => {
		const gone = { title: "Prices", byUserId: userA.id, at: back(5) };
		const read = (more: object) =>
			parseCompanySessions({ schema: "qorpera.company-sessions/v1", ...wire(), made: [{ ...thing(), ...more }] })
				.made[0];
		expect(read({ gone })?.gone).toEqual(gone);
		expect(read({ gone: null })).not.toHaveProperty("gone");
	});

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

	it("leaves out the one element it cannot read, not the whole page", () => {
		const answer = { schema: "qorpera.company-sessions/v1", ...wire() };
		answer.working.push({ ...answer.working[0], id: "x" });
		answer.made.push({ ...answer.made[0], title: null });
		answer.needs.push({ ...need(), count: -1 });
		answer.day.live = [
			{ ...wentLive(), what: [null, "Prices", " "] },
			{ ...wentLive(), at: "yesterday" },
		];
		answer.day.strangerCan = [null, "A stranger can pay"];
		const read = parseCompanySessions(answer);
		expect([read.working.length, read.made.length, read.needs.length]).toEqual([1, 1, 0]);
		expect(read.day.live).toEqual([wentLive()]);
		expect(read.day.strangerCan).toEqual(["A stranger can pay"]);
	});

	it("refuses an answer of another shape", () => {
		expect(() => parseCompanySessions({ ...wire(), schema: "other" })).toThrow();
		expect(() => parseCompanySessions({ schema: "qorpera.company-sessions/v1", ...wire(), places: -1 })).toThrow();
	});

	it("reads every minute while it is open, keeps what it knew, and says when a read failed", async () => {
		const abort = new AbortController();
		const read = vi.fn(async () => view());
		const sessions = new CompanySessions(read, abort.signal);
		sessions.setActive(true);
		await vi.advanceTimersByTimeAsync(0);
		expect(sessions.state).toMatchObject({ failed: false, view: view() });
		read.mockRejectedValueOnce(new Error("down"));
		await vi.advanceTimersByTimeAsync(60_000);
		expect(read).toHaveBeenCalledTimes(2);
		expect(sessions.state).toMatchObject({ failed: true, missing: false, view: view() });
		sessions.setActive(false);
		await vi.advanceTimersByTimeAsync(300_000);
		expect(read).toHaveBeenCalledTimes(2);
		abort.abort();
	});

	it("reads for hints at most every 20 seconds, however many come", async () => {
		const abort = new AbortController();
		const read = vi.fn(async () => view());
		const sessions = new CompanySessions(read, abort.signal);
		sessions.hint("activity");
		sessions.setActive(true);
		await vi.advanceTimersByTimeAsync(0);
		for (let second = 0; second < 50; second++) {
			sessions.hint("activity");
			sessions.hint("sessions");
			await vi.advanceTimersByTimeAsync(1_000);
		}
		expect(read).toHaveBeenCalledTimes(3);
		await sessions.refresh();
		expect(read).toHaveBeenCalledTimes(4);
		abort.abort();
	});

	it("lets neither its own clock nor a tab that comes back read again within 20 seconds", async () => {
		const abort = new AbortController();
		const at: number[] = [];
		const sessions = new CompanySessions(async () => {
			at.push((Date.now() - NOW) / 1000);
			return view();
		}, abort.signal);
		sessions.setActive(true);
		await vi.advanceTimersByTimeAsync(50_000);
		sessions.hint("activity");
		await vi.advanceTimersByTimeAsync(15_000);
		document.dispatchEvent(new Event("visibilitychange"));
		document.dispatchEvent(new Event("visibilitychange"));
		await vi.advanceTimersByTimeAsync(120_000);
		expect(at.slice(0, 3)).toEqual([0, 50, 70]);
		for (let index = 1; index < at.length; index++) expect(at[index]! - at[index - 1]!).toBeGreaterThanOrEqual(20);
		abort.abort();
	});

	it("stops asking a database that does not have it yet", async () => {
		const abort = new AbortController();
		const read = vi.fn(async (): Promise<CompanySessionsView> => {
			throw new CloudRpcError("qorpera_read_company_sessions", { message: "No function", code: "PGRST202" }, 404);
		});
		const sessions = new CompanySessions(read, abort.signal);
		sessions.setActive(true);
		await vi.advanceTimersByTimeAsync(0);
		expect(sessions.state).toMatchObject({ failed: true, missing: true });
		sessions.hint("activity");
		await vi.advanceTimersByTimeAsync(600_000);
		expect(read).toHaveBeenCalledTimes(1);
		abort.abort();
	});
});

async function opened(
	facts: CompanySessionsView,
	host: Partial<CompanyHomeHost> = {},
	before?: (company: CompanyController) => void,
) {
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
	before?.(company);
	const home = new CompanyHome(company, {
		companyName: "Wheelhouse",
		send: vi.fn(async () => id(77)),
		pictured: () => false,
		picture: () => document.createElement("span"),
		openLogins: vi.fn(),
		turnCheckInOn: vi.fn(),
		answerAgreement: vi.fn(async () => undefined),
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
		expect(text(".company-aim-line")).toBe("You have not written yet what you want to achieve.");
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
			"Another agent is trying it",
		]);
		expect(document.querySelector(".company-thing img, .company-thing iframe")).toBeNull();
		expect(text(".company-thing-words")).toBe("Pick a timeA visitor picks a day.");
	});

	it("keeps a live page's frame where it stands while the words around it change", async () => {
		const stops: AbortSignal[] = [];
		const picture = vi.fn((_thing: CompanyThing, _shown: (shown: boolean) => void, signal: AbortSignal) => {
			stops.push(signal);
			return document.createElement("span");
		});
		const site = thing({ id: id(101), state: "live", site: { id: id(90), slug: "shop" }, at: back(60) });
		const other = thing({ id: id(102), at: back(10) });
		const { to } = await opened(view({ made: [other, site] }), { pictured: (item) => item.site !== null, picture });
		const frame = document.querySelector(`[data-thing="${id(101)}"] .company-thing-view > span:last-child`)!;
		const moved = vi.spyOn(Element.prototype, "insertBefore");
		await to(
			view({
				made: [
					{ ...site, at: back(1), waiting: 2, lastSummary: "New words." },
					{ ...other, at: back(10) },
				],
			}),
		);
		const first = document.querySelector(".company-thing")!;
		expect(first.getAttribute("data-thing")).toBe(id(101));
		expect(first.textContent).toContain("New words.");
		expect(first.contains(frame)).toBe(true);
		expect(picture).toHaveBeenCalledOnce();
		expect(moved.mock.calls.some(([node]) => node === first)).toBe(false);
		await to(view({ made: [{ ...site, site: null, state: "closed" }] }));
		expect(stops[0]!.aborted).toBe(true);
		expect(frame.isConnected).toBe(false);
	});

	it("says when the first of several plans has room again", () => {
		const still = {
			why: "plans_used_up" as const,
			since: back(60),
			worked: true,
			until: new Date(NOW + 3_600_000).toISOString(),
		};
		const said = stillWords(view({ still, working: [], workingElsewhere: 0 }), names, NOW)!;
		expect(said.why).toBe("No plan has room for this company's work right now.");
		expect(said.next).toMatch(/^There is room again .+, and then it goes on by itself\.$/);
		expect(JSON.stringify(said)).not.toContain("login is used up");
	});

	it("tells an undo as an undo, with who did it, and never that nothing changed", async () => {
		const undone = (changes: Partial<CompanySessionsView["day"]["undone"][number]> = {}) => ({
			title: "Website",
			surfaceSlug: "website",
			what: "New prices",
			back: true,
			byUserId: userA.id,
			at: back(60),
			ownHost: false,
			...changes,
		});
		const facts = (...steps: ReturnType<typeof undone>[]) =>
			dayWords(day({ undone: steps }), names).facts.map(({ label, value, note }) => [label, value, note]);
		expect(facts(undone())[1]).toEqual(["Undone", "Website", "by you"]);
		expect(dayWords(day({ undone: [undone()] }), names).nothing).toBeUndefined();
		expect(facts(undone({ byUserId: id(9) }), undone()).slice(1)).toEqual([["Undone", "Website", ""]]);
		expect(facts(undone({ back: false, byUserId: id(9) }))[1]).toEqual(["Brought back", "Website", "by Bo"]);
		expect(
			dayWords(day({ live: [wentLive({ ownHost: true })], undone: [undone({ ownHost: true })] }), names)
				.facts.slice(1)
				.map(({ label, value }) => [label, value]),
		).toEqual([["Sent to the company's own host", "Website"]]);
		expect(undoneLine(undone({ ownHost: true }), names, NOW)).toMatch(
			/^Undone, sent to the company's own host, by you, /,
		);
		await opened(view({ day: day({ undone: [undone({ byUserId: id(9) })] }) }));
		expect(text(".company-live li")).toMatch(/^Website: New pricesUndone, by .+, 11:00 AM$/);
	});

	it("tells a viewer that a change waits for a member's yes, never for theirs", () => {
		const waits = thing({ state: "live", waiting: 2 });
		expect([thingLine(waits, NOW, true), thingLine(waits, NOW, false)]).toEqual([
			"2 changes wait for your yes",
			"2 changes wait for a member's yes",
		]);
		expect(thingLine({ ...waits, waiting: 1 }, NOW, false)).toBe("1 change waits for a member's yes");
		expect([stateWords("waits", true), stateWords("waits", false)]).toEqual([
			"Waits for your yes",
			"Waits for a member's yes",
		]);
	});

	it("puts what waits and who works first on a phone, and keeps the day first where there is a list beside", async () => {
		const order = () => [...document.querySelector(".company-home-inner")!.children].map((part) => part.className);
		const wide = await opened(view());
		const at = (name: string) => order().indexOf(name);
		expect(at("company-day")).toBeLessThan(at("company-home-sessions"));
		vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
		wide.home.update();
		expect(order().slice(1, 5)).toEqual([
			"company-home-head",
			expect.stringContaining("company-still"),
			"company-home-sessions",
			"company-old",
		]);
		expect(at("agreements")).toBe(at("company-old") + 1);
		expect(at("company-day")).toBeLessThan(at("company-ask"));
	});

	it("loses no agreement below the list on a phone: one without an agent there has a row of its own", async () => {
		vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
		const waits = need({ kind: "agreement", title: "Look at the kitchen", sessionId: id(990), surfaceSlug: null });
		const example = threadExample.qorpera_read_agreements.answer as unknown as Agreements;
		const standing = [{ ...example.standing[0]!, agreementId: id(990), needsYou: true }];
		await opened(view({ needs: [waits] }), {}, (company) =>
			attachAgreements(company, { state: { view: { standing, past: [] } } } as unknown as CompanyAgreements),
		);
		expect(document.querySelector(".company-home-sessions")!.textContent).toContain("Look at the kitchen");
	});

	it("offers a new agent beside the list on a phone, to who may start one", async () => {
		vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
		const offer = () =>
			[...document.querySelectorAll<HTMLButtonElement>(".company-home-sessions > button")].find(
				(item) => !item.hidden,
			);
		const on = (mayStart: boolean) => (company: CompanyController) =>
			attachThreads(company, {
				on: true,
				state: { view: { on: true, mayStart, threads: [] } },
			} as unknown as Threads);
		await opened(view(), {}, on(false));
		expect(offer()).toBeUndefined();
		document.body.replaceChildren();
		await opened(view(), {}, on(true));
		offer()!.click();
		expect([offer()!.textContent, location.hash]).toEqual(["New agent", `#/c/${profileA.profileId}/thread/new`]);
		location.hash = "";
	});

	it("counts the letters in one place, and leads to them", async () => {
		await opened(view({ day: day({ atWorkSeconds: 600, mailsSent: 2, mailsWait: 1 }) }));
		const link = [...document.querySelectorAll<HTMLAnchorElement>(".company-day a")].find((item) =>
			item.textContent?.includes("went out"),
		)!;
		expect([link.textContent, linkHref(link)]).toEqual([
			"2 went out · 1 waits for your yes",
			lettersHash(profileA.profileId),
		]);
	});

	it("says of each piece that went live when, and who decided", async () => {
		const pieces = [
			{
				title: "Prices",
				at: back(70),
				decided: { how: "yes" as const, byUserId: userA.id, at: back(75) },
				undone: false,
			},
			{ title: "A map", at: back(20), decided: { how: "nobody" as const, byUserId: null, at: null }, undone: true },
			{ title: "Older", at: back(200), decided: null, undone: false },
		];
		await opened(view({ day: day({ atWorkSeconds: 600, live: [wentLive({ changes: 3, pieces })] }) }));
		const lines = [...document.querySelectorAll(".company-live-pieces li")].map((item) => item.textContent ?? "");
		expect(lines[0]).toMatch(/^PricesWent live .+ · You said yes .+\.$/);
		expect(lines[1]).toMatch(/Nobody said yes: it went live by itself\. · It has been taken back\.$/);
		expect(lines[2]).toMatch(/Who decided, we do not know\.$/);
	});

	it("says on the card who decided what is live there, and says so where nobody knows", async () => {
		await opened(
			view({
				made: [
					thing({ state: "live", at: back(20), decided: { how: "yes", byUserId: userA.id, at: back(25) } }),
					thing({ id: id(820), slug: "older", state: "live", at: back(90) }),
					thing({ id: id(821), slug: "empty", state: "live", at: null }),
					thing({ id: id(822), slug: "draft", state: "draft", at: back(5) }),
				],
			}),
		);
		const words = [...document.querySelectorAll(".company-thing-decided")].map((item) => item.textContent);
		expect(words).toEqual([expect.stringMatching(/^You said yes .+\.$/), "Who decided, we do not know."]);
	});

	it("says on the card who took back what was there, and does not then say that nobody knows who decided", async () => {
		const yes = { how: "yes" as const, byUserId: userA.id, at: back(25) };
		await opened(
			view({
				made: [
					thing({ at: back(5), gone: { title: "Prices", byUserId: userA.id, at: back(5) } }),
					thing({
						id: id(820),
						slug: "two",
						state: "live",
						at: back(5),
						decided: yes,
						gone: { title: "A map", byUserId: null, at: back(4) },
					}),
					thing({
						id: id(821),
						slug: "going",
						state: "live",
						at: back(5),
						decided: { ...yes, takenBack: { byUserId: userA.id, at: null } },
					}),
				],
			}),
		);
		const words = [...document.querySelectorAll(".company-thing-decided")].map((item) => item.textContent);
		expect(words).toEqual([
			expect.stringMatching(/^You took “Prices” back .+\.$/),
			expect.stringMatching(/^You said yes .+\. “A map” was taken back .+\. By whom, we do not know\.$/),
			expect.stringMatching(/^You said yes .+\. You took it back\.$/),
		]);
	});

	it("says of a piece that went live who took it back", async () => {
		const pieces = [
			{
				title: "Prices",
				at: back(70),
				decided: {
					how: "yes" as const,
					byUserId: userA.id,
					at: back(75),
					takenBack: { byUserId: userA.id, at: back(60) },
				},
				undone: true,
			},
		];
		await opened(view({ day: day({ atWorkSeconds: 600, live: [wentLive({ changes: 1, pieces })] }) }));
		expect(document.querySelector(".company-live-pieces li")?.textContent).toMatch(
			/ · You said yes [^·]+\. You took it back [^·]+\.$/,
		);
	});

	it("reads who took something back, and when nobody knows the minute", () => {
		const taken = { byUserId: userA.id, at: null };
		expect(parseDecided({ how: "yes", byUserId: userA.id, at: back(5), takenBack: taken })?.takenBack).toEqual(taken);
		expect(parseDecided({ how: "yes", byUserId: userA.id, at: back(5) })).not.toHaveProperty("takenBack");
		const named = { me: id(70), agent: () => "An agent", member: () => "Kim" };
		expect(tookBackWords(taken, named, NOW)).toBe("Kim took it back.");
		expect(tookBackWords(taken, { ...named, me: userA.id }, NOW)).toBe("You took it back.");
		expect(tookBackWords(taken, named, NOW, "Prices")).toBe("Kim took “Prices” back.");
	});

	it("names a letter of one's own that did not arrive", () => {
		const names = { me: userA.id, agent: () => "An agent", member: () => "Anna" };
		const failed = need({
			kind: "letter_failed",
			title: "Your bike",
			what: "ole@example.invalid",
			sessionId: id(903),
		});
		expect([needName(failed, names), needLine(failed)]).toEqual([
			"Not sent: letter to ole@example.invalid",
			"Your bike",
		]);
	});

	it("says what fell because somebody ended the agent, and never calls that a no", () => {
		const names = { me: userA.id, agent: () => "An agent", member: () => "Kim" };
		const at = back(5);
		const said = (decided: Decided) => decidedWords(decided, names, NOW);
		expect(said({ how: "dropped", byUserId: id(70), at, with: "agent" })).toMatch(
			/^Dropped .+, when Kim ended the agent\.$/,
		);
		expect(said({ how: "dropped", byUserId: userA.id, at, with: "thing" })).toMatch(
			/, when you put the whole thing away\.$/,
		);
		expect(said({ how: "dropped", byUserId: null, at, with: undefined })).toMatch(
			/Whether somebody said no, we do not know\.$/,
		);
		expect(said({ how: "no", byUserId: id(70), at })).toMatch(/^Kim said no .+\.$/);
		onTestFinished(() => void setLanguagePreference("en"));
		setLanguagePreference("da");
		expect(said({ how: "dropped", byUserId: userA.id, at, with: "agent" })).toMatch(/, da du [^.]+\.$/);
		expect(said({ how: "dropped", byUserId: userA.id, at, with: "thing" })).toMatch(/, da du [^.]+\.$/);
	});

	it("says of a letter nobody knows about that it may have been sent", () => {
		const names = { me: userA.id, agent: () => "An agent", member: () => "Anna" };
		expect(needName(need({ kind: "letter_unsure", title: "Your bike", what: "Ole" }), names)).toBe(
			"Maybe sent: letter to Ole",
		);
	});

	it("shows an agreement once: as its card where that stands, and as a line elsewhere", async () => {
		const { company } = await opened(view());
		const standing = [{ agreementId: id(990), needsYou: true, day: "2027-01-06", time: null, with: { name: "Kim" } }];
		attachAgreements(company, { state: { view: { standing, past: [] } } } as unknown as CompanyAgreements);
		const waits = (sessionId: string) =>
			need({ kind: "agreement", title: "Look at the kitchen", sessionId, surfaceSlug: null });
		const list = new SessionList(company, vi.fn());
		list.update(view({ needs: [waits(id(990))] }), NOW);
		expect(list.el.textContent).toContain("Look at the kitchen");
		list.beside = (item) => hasAgreementCard(company, item);
		list.update(view({ needs: [waits(id(990))] }), NOW);
		expect(list.el.textContent).not.toContain("Look at the kitchen");
		list.update(view({ needs: [waits(id(991))] }), NOW);
		expect(list.el.textContent).toContain("Look at the kitchen");
	});

	it("promises nothing a database from before does not answer", async () => {
		const now = view({
			made: [thing({ state: "live", at: back(20) })],
			day: day({ atWorkSeconds: 600, mailsSent: 2 }),
		});
		const before = { ...JSON.parse(JSON.stringify(now)), schema: "qorpera.company-sessions/v1" };
		delete before.day.lettersOpen;
		for (const item of before.made) {
			delete item.decided;
			delete item.publishedAt;
		}
		const read = parseCompanySessions(before);
		expect([read.day.lettersOpen, read.made[0]!.decided]).toEqual([false, undefined]);
		await opened(read);
		expect(document.querySelector(".company-home")!.textContent).toContain("2 went out");
		const links = [...document.querySelectorAll<HTMLAnchorElement>(".company-home a")].map((item) => linkHref(item));
		expect(links.filter((href) => href?.includes("/letters"))).toEqual([]);
		expect(document.querySelector(".company-home")!.textContent).not.toMatch(/we do not know/);
		expect(document.querySelectorAll(".company-thing-decided, .company-home [role=alert]:not(:empty)")).toHaveLength(
			0,
		);
	});

	it("drops an agreement from what waits as soon as it is answered", async () => {
		const { company } = await opened(view());
		const agreement = { agreementId: id(990), needsYou: false };
		attachAgreements(company, {
			state: { view: { standing: [agreement], past: [] } },
		} as unknown as CompanyAgreements);
		const list = new SessionList(company, vi.fn());
		const waits = (sessionId: string) =>
			need({ kind: "agreement", title: "Look at the kitchen", sessionId, surfaceSlug: null });
		list.update(view({ needs: [waits(id(990))] }), NOW);
		expect(list.el.textContent).not.toContain("Look at the kitchen");
		list.update(view({ needs: [waits(id(991))] }), NOW);
		expect(list.el.textContent).toContain("Look at the kitchen");
	});

	it("leads from a letter that waits to that letter, and names whom it is for", () => {
		const names = { me: userA.id, agent: () => "An agent", member: () => "Anna" };
		const letter = need({ kind: "letter", title: "Your flat tyre", what: "ole@example.invalid", sessionId: id(901) });
		expect(needLine(letter)).toBe("Your flat tyre");
		expect(needName(letter, names)).toBe("A letter to ole@example.invalid");
	});

	it("says in fitting words that a message did not go, and keeps it", async () => {
		const send = vi.fn(async () => {
			throw new Error("Account usage could not be refreshed. Try again shortly.");
		});
		await opened(view(), { send });
		const field = document.querySelector<HTMLTextAreaElement>(".company-ask-input")!;
		field.value = "Children's bikes too";
		field.dispatchEvent(new Event("input"));
		document.querySelector<HTMLFormElement>(".company-ask-form")!.requestSubmit();
		await vi.advanceTimersByTimeAsync(0);
		expect([field.value, text(".company-ask .notice")]).toEqual([
			"Children's bikes too",
			expect.stringContaining("Your message was not sent. It still stands here."),
		]);
	});

	it("sends what a press under the field says", async () => {
		const send = vi.fn(async () => id(77));
		await opened(view({ day: day({ atWorkSeconds: 600 }) }), { send });
		const chip = [...document.querySelectorAll<HTMLButtonElement>(".company-ask-chips button")].find(
			(item) => item.textContent === "What did you do today?",
		);
		chip!.click();
		await vi.advanceTimersByTimeAsync(0);
		expect(send).toHaveBeenCalledExactlyOnceWith("What did you do today?", expect.any(AbortSignal));
	});

	it("says what it does not see, where the day's details are", async () => {
		const { to } = await opened(view());
		const unseen = () => [text(".company-unseen > p"), text(".company-unseen details")];
		const both = [
			"Qorpera does not see everything an agent does on its own machine.",
			expect.stringMatching(/^Read moreEverything from the company's own addresses stands here\./),
		];
		expect(text(".company-each summary")).toBe("What Qorpera does not see");
		expect(unseen()).toEqual(both);
		await to(view({ day: day({ live: [wentLive()] }) }));
		expect(text(".company-each summary")).toBe("See details");
		expect(unseen()).toEqual(both);
	});

	it("opens a page outside in a tab of its own, and one of the app in this one", async () => {
		const outside = thing({ kind: "site", address: "https://shop.example/", site: null });
		const { to } = await opened(view({ made: [outside] }));
		const card = document.querySelector<HTMLAnchorElement>(".company-thing")!;
		expect([card.getAttribute("href"), card.target, card.rel]).toEqual([
			"https://shop.example/",
			"_blank",
			"noopener noreferrer",
		]);
		await to(view({ made: [{ ...outside, site: { id: id(90), slug: "shop" }, slug: "shop" }] }));
		expect(document.querySelector(".company-thing")).toBe(card);
		expect(linkHref(card)).toBe(`#/c/${profileA.profileId}/site/shop`);
		expect([card.hasAttribute("target"), card.hasAttribute("rel")]).toEqual([false, false]);
	});

	it("offers the check-in's switch to those who may turn it on, and never turns it off", async () => {
		const turnCheckInOn = vi.fn();
		const off = view({ still: still("check_in_off"), checkIn: { ...view().checkIn!, on: false } });
		const { company, home } = await opened(off, { turnCheckInOn });
		const press = () =>
			[...document.querySelectorAll<HTMLButtonElement>(".company-still button")].find((item) =>
				item.textContent?.includes("check-in"),
			);
		press()!.click();
		expect(turnCheckInOn).toHaveBeenCalledOnce();
		company.store.set({ team: { ...team, role: "viewer", capabilities: { ...team.capabilities, write: false } } });
		home.update();
		expect(press()).toBeUndefined();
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
		expect(text(".company-ask-problem")).toBe("Your message was not sent. It still stands here. Try again shortly.");
		expect(input.value).toBe("Show me the prices");
		form.dispatchEvent(new Event("submit", { cancelable: true }));
		await vi.advanceTimersByTimeAsync(0);
		expect(send).toHaveBeenCalledTimes(2);
		expect(location.hash).toBe(`#/c/${profileA.profileId}/chat/${id(77)}`);
	});

	it("keeps what the member opened and where the keyboard stands while the numbers change", async () => {
		const live = wentLive();
		const facts = (seconds: number) =>
			view({
				still: still("waits"),
				needs: [need()],
				day: day({ atWorkSeconds: seconds, live: [live] }),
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
			view({ day: day({ atWorkSeconds: 600, live: [wentLive({ changes: 2, yesBy: null, withoutYes: 2 })] }) }),
		);
		expect(document.querySelector<HTMLDetailsElement>(".company-each")!.open).toBe(true);
		expect(text(".company-live-when")).toContain("without a yes");
	});

	it("counts another member's private work without a word of it", async () => {
		await opened(view({ working: [work()], workingElsewhere: 1 }));
		expect(text(".company-aim-line")).toBe(
			"You have not written yet what you want to achieve. 2 at work right now. 1 in another member's private talk.",
		);
	});
});

describe("the sessions in the rail", () => {
	it("takes an old sign out of the green, and a silent one out of what works now", async () => {
		const { company } = await opened(view());
		const list = new SessionList(company, vi.fn());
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
		const openOld = vi.fn();
		const list = new SessionList(company, openOld);
		const shown = () => list.el.querySelectorAll(".is-needs .session-row").length;
		const [more, old] = [...list.el.querySelectorAll<HTMLButtonElement>(".session-list-more")] as [
			HTMLButtonElement,
			HTMLButtonElement,
		];
		const many = Array.from({ length: 6 }, (_, index) => need({ sessionId: id(310 + index) }));
		list.update(view({ needs: many }), NOW);
		expect([shown(), more.textContent]).toEqual([3, "3 more wait for you"]);
		more.click();
		expect([shown(), more.textContent, more.getAttribute("aria-expanded")]).toEqual([6, "Show less", "true"]);
		more.click();
		list.update(view({ needs: [need({ since: back(60 * 24 * 30) })] }), NOW);
		expect([shown(), more.hidden, old.hidden, old.textContent]).toEqual([
			0,
			true,
			false,
			"1 has waited more than a week",
		]);
		old.click();
		expect(openOld).toHaveBeenCalledOnce();
		expect(list.el.querySelector<HTMLElement>(".session-list-group.is-needs")!.hidden).toBe(false);
	});

	it("keeps a session's figure while its words change", async () => {
		const { company } = await opened(view());
		const list = new SessionList(company, vi.fn());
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
		rail.update({ home: true });
		expect(places()).toEqual(["1 at work", 0]);
		expect(linkHref(rail.el.querySelector("a")!)).toBe(`#/c/${profileA.profileId}`);
		await to(view({ working: [work()], places: 3, plans: 2 }));
		rail.update({ home: false });
		expect(places()).toEqual(["1 of 3 at work2 Claude plans", 3]);
		await to(view({ working: [work(), work({ id: id(201) })], places: 1, plans: 1 }));
		rail.update({ home: false });
		expect(places()).toEqual(["2 at workroom for 1", 1]);
		await to(view({ working: [work()], workingElsewhere: 2, places: 3, plans: 1 }));
		rail.update({ home: false });
		expect(places()).toEqual(["3 of 3 at work1 Claude plan", 3]);
		expect(rail.el.querySelector(".session-list-group.is-working .session-list-none")?.textContent).toBe(
			"2 in other members' private talks",
		);
		await to(view({ places: 0, plans: 1 }));
		rail.update({ home: false });
		expect(places()).toEqual(["0 at workno room right now", 0]);
	});

	it("opens the session a row names where it lies, and on its own page once threads are on", async () => {
		const { company } = await opened(view());
		const list = new SessionList(company, vi.fn());
		document.body.append(list.el);
		list.update(view({ working: [work()], needs: [need({ kind: "publish", sessionId: null })] }), NOW);
		const [publish, row] = [...list.el.querySelectorAll<HTMLAnchorElement>("a.session-row")];
		expect(linkHref(publish!)).toBe(`#/c/${profileA.profileId}/s/booking`);
		expect(linkHref(row!)).toBe(`#/c/${profileA.profileId}/s/booking`);
		attachThreads(company, { on: true } as Threads);
		list.update(view({ working: [work()] }), NOW);
		list.el.querySelector<HTMLAnchorElement>("a.session-row")!.click();
		expect(location.hash).toBe(`#/c/${profileA.profileId}/session/${id(200)}`);
	});

	it("says plainly which keys the agents do not get yet, and nothing where there is none", async () => {
		const keys =
			(secretsNotReleased?: readonly { name: string; changed: boolean }[]) => (company: CompanyController) =>
				attachThreads(company, {
					on: true,
					state: { view: { threads: [], ...(secretsNotReleased && { secretsNotReleased }) } },
				} as unknown as Threads);
		const lines = () => [...document.querySelectorAll(".company-stale p")].map((item) => item.textContent);
		await opened(
			view(),
			{},
			keys([
				{ name: "NEWSLETTER_KEY", changed: false },
				{ name: "PAY_KEY", changed: true },
			]),
		);
		expect(lines()).toEqual([
			"Your agents don't get NEWSLETTER_KEY yet. Qorpera looks at each new key first.",
			"PAY_KEY has been changed. Your agents don't get the new one before Qorpera has looked at it.",
		]);
		document.body.replaceChildren();
		await opened(view(), {}, keys());
		expect(lines()).toEqual([]);
	});

	it("opens the list of what has waited long, from wherever the member is", async () => {
		const { home } = await opened(view({ needs: [need({ since: back(60 * 24 * 30) })] }));
		const old = document.querySelector<HTMLDetailsElement>(".company-old")!;
		expect([old.hidden, old.open]).toEqual([false, false]);
		home.openOld();
		expect(old.open).toBe(true);
		expect(document.activeElement).toBe(old.querySelector("summary"));
	});

	it("offers the one thing to do where nobody has written what the company is after, and only to who may write", async () => {
		const { home } = await opened(view());
		const offer = () =>
			[...document.querySelectorAll<HTMLButtonElement>(".company-home-head button")].find((item) => !item.hidden);
		offer()!.click();
		const input = document.querySelector<HTMLTextAreaElement>(".company-ask-input")!;
		expect([offer()!.textContent, input.value, document.activeElement === input]).toEqual([
			"Write what you want to achieve",
			"This is what we want to achieve: ",
			true,
		]);
		home.dispose();
		document.body.replaceChildren();
		await opened(view({ aim: { says: "Ten customers", line: null, at: new Date().toISOString(), from: "aim" } }));
		expect(offer()).toBeUndefined();
		document.body.replaceChildren();
		await opened(view(), {}, (company) =>
			company.store.set({ team: { ...team, capabilities: { ...team.capabilities, write: false } } }),
		);
		expect(offer()).toBeUndefined();
	});

	it("says that the company worked a little, where it did", async () => {
		await opened(view({ day: day({ atWorkSeconds: 38 }) }));
		expect(text(".company-day-facts dd strong")).toBe("Less than a minute");
	});

	it("reads its facts again as soon as an agent begins or ends", async () => {
		const abort = new AbortController();
		const read = vi.fn(async () => view());
		const sessions = new CompanySessions(read, abort.signal);
		sessions.setActive(true);
		await vi.advanceTimersByTimeAsync(10_000);
		const before = read.mock.calls.length;
		sessions.hint("threads");
		await vi.advanceTimersByTimeAsync(20_000);
		expect(read.mock.calls.length).toBe(before + 1);
		abort.abort();
	});
});
