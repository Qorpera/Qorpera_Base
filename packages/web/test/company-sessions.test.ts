// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CompanyController } from "../src/app/company.ts";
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
import { parseRoute } from "../src/app/router.ts";
import { attachSurfaces } from "../src/app/surfaces-store.ts";
import { CompanyHome, type CompanyHomeHost } from "../src/app/views/company-home.ts";
import { SessionList } from "../src/app/views/session-list.ts";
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
	site: null,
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

	it("says who wrote and since when nobody has answered, as a letter and never as one of ours", () => {
		const letter = (changes: Partial<CompanyNeed> = {}) =>
			need({
				kind: "letter_unanswered",
				title: "Anna",
				what: null,
				surfaceSlug: null,
				surfaceTitle: null,
				sessionId: null,
				since: back(60 * 20),
				mailThread: "m".repeat(43),
				...changes,
			});
		expect(needName(letter(), names)).toBe("Letter from Anna");
		expect(needName(letter({ title: null }), names)).toBe("Letter from Unknown sender");
		expect(needLine(letter(), NOW)).toMatch(/^Without an answer since yesterday [^.]+\.$/);
		expect(needLine(letter({ count: 3, what: "The brakes" }), NOW)).toMatch(
			/^3 letters without an answer since yesterday [^.]+\. “The brakes”$/,
		);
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
		expect(words.facts).toEqual([{ label: "At work", value: "Nobody", note: "stood still 24 h" }]);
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
			["At work", "20 h 40 min", "stood still 3 h 20 min"],
			["Went live", "Website", "3 changes, you said yes"],
			["A stranger tried it, and it works", "A stranger can see a price", "and 1 more"],
		]);
		expect(words.more.map(({ value }) => value)).toEqual(["2 went out"]);
	});

	it.each([
		[{ callsMade: 1 }, ["Phone calls", "1 was made"]],
		[{ serviceActs: 3 }, ["In other services", "3 things done"]],
		[{ browserRuns: 2 }, ["On websites, with a browser", "2 pieces of work"]],
		[{ mailsSent: 1 }, ["Emails", "1 went out"]],
		[{ privateActs: 1 }, ["In members' private talks", "1 thing done there"]],
		[{ privateActs: 4 }, ["In members' private talks", "4 things done there"]],
		[{ closed: [{ title: "Website", at: back(9) }] }, ["Closed to the public", "Website"]],
		[{ live: [wentLive({ opened: true, changes: 0 })] }, ["Opened to everybody", "Website"]],
		[{ live: [wentLive({ ownHost: true })] }, ["Sent to the company's own host", "Website"]],
		[{ live: [wentLive()] }, ["Went live", "Website"]],
		[{ strangerCan: ["A stranger can pay"] }, ["A stranger tried it, and it works", "A stranger can pay"]],
	] as const)("does not say that nothing changed outside when something did: %j", (changed, fact) => {
		const words = dayWords(day(changed as Partial<CompanySessionsView["day"]>), names);
		expect(words.nothing).toBeUndefined();
		expect([...words.facts, ...words.more].map(({ label, value }) => [label, value])).toEqual([
			["At work", "Nobody"],
			fact,
		]);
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

	it("reads a letter nobody has answered only with its conversation, and leaves the kinds it does not know", () => {
		const answer = { schema: "qorpera.company-sessions/v1", ...wire() } as unknown as { needs: object[] };
		const letter = { ...need(), kind: "letter_unanswered", sessionId: null, mailThread: "m".repeat(43) };
		answer.needs = [
			letter,
			{ ...letter, mailThread: null },
			{ ...letter, mailThread: "short" },
			{ ...letter, kind: "new" },
		];
		expect(parseCompanySessions(answer).needs.map(({ kind, mailThread }) => [kind, mailThread])).toEqual([
			["letter_unanswered", "m".repeat(43)],
		]);
		answer.needs = [
			{ ...letter, title: "  ", what: "" },
			{ ...letter, title: "\u2003", what: "\n" },
		];
		const blank = parseCompanySessions(answer).needs;
		expect(blank.map(({ title, what }) => [title, what])).toEqual([
			[null, null],
			[null, null],
		]);
		expect(needName(blank[0]!, names)).toBe("Letter from Unknown sender");
		answer.needs = [{ ...letter, title: "😀".repeat(5_000), what: "x".repeat(9_000) }];
		const [long] = parseCompanySessions(answer).needs;
		expect([[...long!.title!].length, long!.what!.length]).toEqual([300, 300]);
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

	it("says what it does not see, where the day's details are", async () => {
		const { to } = await opened(view());
		const unseen =
			"Not seen here: what is done on a company machine, with commands or on its screen, unless a member approved it or its review found that it reaches out, and what a live app's own server sends.";
		expect(text(".company-each summary")).toBe("What this does not see");
		expect(text(".company-unseen")).toBe(unseen);
		await to(view({ day: day({ live: [wentLive()] }) }));
		expect(text(".company-each summary")).toBe("See each");
		expect(text(".company-unseen")).toBe(unseen);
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
		expect(text(".company-ask-problem")).toBe("No account");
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
			"It has not written what it is trying to do. 2 at work right now. 1 in another member's private talk.",
		);
	});
});

describe("the sessions in the rail", () => {
	it("opens the conversation of a letter nobody has answered, and shows it as a letter and not as an agent", async () => {
		const mailThread = `${"Mm_-".repeat(10)}abc`;
		const letter = need({
			kind: "letter_unanswered",
			title: "Anna <b>Krog</b>",
			what: null,
			surfaceSlug: null,
			surfaceTitle: null,
			sessionId: null,
			since: back(60),
			mailThread,
		});
		const { company } = await opened(view());
		const list = new SessionList(company);
		list.update(view({ needs: [letter, { ...letter, mailThread: "n".repeat(43) }] }), NOW);
		const rows = [...list.el.querySelectorAll<HTMLAnchorElement>(".session-row")];
		expect(rows.map((row) => linkHref(row))).toEqual([
			`#/c/${profileA.profileId}/s/inbox/${mailThread}`,
			`#/c/${profileA.profileId}/s/inbox/${"n".repeat(43)}`,
		]);
		expect(rows[0]!.querySelector("strong")!.textContent).toBe("Letter from Anna <b>Krog</b>");
		expect(rows[0]!.querySelector(".session-row-letter")).not.toBeNull();
		rows[0]!.click();
		expect(location.hash).toBe(`#/c/${profileA.profileId}/s/inbox/${mailThread}`);
		expect(parseRoute(location.hash)).toMatchObject({ section: "surface", id: "inbox" });
		location.hash = "";
	});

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
		await to(view({ working: [work()], workingElsewhere: 2, places: 3, plans: 1 }));
		rail.update(false);
		expect(places()).toEqual(["3 of 3 at work1 plan", 3]);
		expect(rail.el.querySelector(".session-list-group.is-working .session-list-none")?.textContent).toBe(
			"2 in other members' private talks",
		);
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
		const row = list.el.querySelector<HTMLAnchorElement>("a.session-row")!;
		expect(linkHref(row)).toBe(`#/c/${profileA.profileId}/s/${known.slug}`);
		row.click();
		expect(location.hash).toBe(`#/c/${profileA.profileId}/s/${known.slug}`);
		expect(open).toHaveBeenCalledExactlyOnceWith(known.id, id(200));
	});
});
