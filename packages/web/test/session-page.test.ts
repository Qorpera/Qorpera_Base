// @vitest-environment jsdom
import type { SurfaceSession, SurfaceWorkspace } from "@qorpera/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CompanyController } from "../src/app/company.ts";
import { attachCompanySessions, CompanySessions } from "../src/app/company-sessions.ts";
import type { CompanyNames } from "../src/app/company-words.ts";
import { parseRoute, routeHash } from "../src/app/router.ts";
import { SessionThread, type SessionThreadHost } from "../src/app/session-thread.ts";
import { madeState, sentenceWords, sessionState, startedWords } from "../src/app/session-words.ts";
import { answeredTo, attachSurfaces, showsAlone } from "../src/app/surfaces-store.ts";
import { attachThreads, type Threads } from "../src/app/threads.ts";
import { OldList } from "../src/app/views/old-list.ts";
import { SessionList } from "../src/app/views/session-list.ts";
import { ThreadPage } from "../src/app/views/thread-page.ts";
import { CloudRpcError } from "../src/cloud/client.ts";
import type { CompanyNeed, CompanySessionsView, CompanyWork } from "../src/cloud/company-sessions.ts";
import { parseSessionPage, type SessionMade, type SessionPageFacts } from "../src/cloud/session-page.ts";
import { linkHref } from "../src/ui/dom.ts";
import { fixture, id, profileA, stubFigureMotion, team, userA } from "./fixtures.ts";
import {
	CHANGES,
	fakeClient,
	previewFrame,
	SESSION,
	SURFACE,
	session,
	sessionMessage,
	storeWith,
	workspace,
} from "./surface-fixtures.ts";

const NOW = Date.parse("2027-01-04T12:00:00Z");
const back = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const names: CompanyNames = { me: userA.id, agent: () => "Co-Founder", member: () => "Bo" };
const OTHER = "33333333-3333-4333-8333-333333333334";
const CHOICE = "55555555-5555-4555-8555-555555555555";

const made = (changes: Partial<SessionMade> = {}): SessionMade => ({
	changeId: CHANGES[0],
	title: "Parts with a price",
	says: "A customer sees what a part costs.",
	status: "staged",
	at: back(40),
	liveAt: null,
	yes: false,
	yesBy: null,
	decided: null,
	takeBack: null,
	takesBack: null,
	...changes,
});
const facts = (changes: Partial<SessionPageFacts> = {}): SessionPageFacts => ({
	at: back(0),
	sessionId: SESSION,
	surfaceId: SURFACE,
	surfaceSlug: "website",
	surfaceTitle: "Website",
	startedAt: back(170),
	askedBy: null,
	work: null,
	seen: true,
	ownHost: false,
	goesLive: "after_yes",
	made: [],
	sentence: null,
	tried: null,
	...changes,
});
const work = (changes: Partial<CompanyWork> = {}) => ({
	id: SESSION,
	kind: "session" as const,
	title: "Spare parts",
	about: null,
	doing: "Reads the list",
	surfaceSlug: "website",
	surfaceTitle: "Website",
	sessionId: SESSION,
	conversationId: null,
	staffAgentId: null,
	reason: null,
	startedAt: back(20),
	signAt: back(1),
	askedBy: null,
	waits: null,
	alive: true,
	...changes,
});
const sentence = (changes: Partial<NonNullable<SessionPageFacts["sentence"]>> = {}) => ({
	says: "A stranger can find a price",
	ended: null,
	note: null,
	at: null,
	current: false,
	...changes,
});

const cleanup: (() => void)[] = [];
beforeEach(() => {
	vi.useFakeTimers({ now: NOW, toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
	stubFigureMotion();
	localStorage.clear();
	localStorage.setItem("qorpera.web.time-zone", "UTC");
	Element.prototype.scrollIntoView = vi.fn();
	vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
		},
	);
});
afterEach(() => {
	for (const dispose of cleanup.splice(0).reverse()) dispose();
	document.body.replaceChildren();
	history.replaceState(null, "", "/#/");
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("a session in words", () => {
	it("says who asked for it, and when", () => {
		expect(startedWords(facts(), names, NOW)).toBe("The company started this today 09:10 AM");
		expect(startedWords(facts({ askedBy: userA.id }), names, NOW)).toBe("You asked for this today 09:10 AM");
		expect(startedWords(facts({ askedBy: id(9), startedAt: back(1_500) }), names, NOW)).toBe(
			"Bo asked for this yesterday 11:00 AM",
		);
	});

	it("is at work only while it gives signs", () => {
		const state = (changes: Partial<SessionPageFacts>, of?: SurfaceSession) =>
			sessionState(facts(changes), of, names, NOW, true);
		expect(state({ work: work() })).toEqual({ tone: "working", says: "Working now", doing: "Reads the list" });
		expect(state({ work: work({ signAt: back(7) }) })).toEqual({ tone: "quiet", says: "Last sign 7 minutes ago" });
		expect(
			state({ work: { ...work({ waits: { for: "start", until: null, userId: null } }), alive: false } }),
		).toMatchObject({ tone: "quiet", says: "Waits to start" });
		expect(state({}, session([], { state: "needs_input", question: { text: "A?", options: [] } }))).toMatchObject({
			tone: "needs",
			says: "Needs you",
		});
		expect(state({ made: [made()] }, session(["staged"]))).toMatchObject({ says: "Waits for your yes" });
		expect(state({ made: [made()] }, session(["staged"], { approvalBlock: "verification" }))).toMatchObject({
			tone: "plain",
			says: "Is being checked",
		});
	});

	it("takes a sentence found false for an answer, never for a failure", () => {
		const answered = facts({
			sentence: sentence({ ended: "false", note: "Two of 41 did.", at: back(14), current: true }),
		});
		for (const state of ["failed", "completed", "discarded"] as const)
			expect(sessionState(answered, session([], { state }), names, NOW, true)).toEqual({
				tone: "plain",
				says: "Found to be false",
			});
		expect(sentenceWords(answered, NOW)).toEqual({
			says: "A stranger can find a price",
			result: "Found to be false, 11:46 AM",
			found: "Two of 41 did.",
		});
	});

	it("never lets a try of another version speak for this one", () => {
		const result = (changes: Partial<SessionPageFacts>) =>
			sentenceWords(facts({ sentence: sentence(), ...changes }), NOW)?.result;
		const tried = { saw: "The cart stayed empty.", passed: false, at: back(22), current: true };
		expect(result({})).toBe("Nobody has tried it yet");
		expect(result({ tried })).toBe("Another agent tried it as a newcomer would, and it does not work yet, 11:38 AM");
		expect(result({ tried: { ...tried, current: false } })).toBe(
			"Another agent tried an earlier version, and it did not work, 11:38 AM",
		);
		const proven = sentence({ ended: "proven", at: back(22), current: true });
		expect(result({ sentence: proven })).toBe("Another agent tried it as a newcomer would, and it works, 11:38 AM");
		expect(result({ sentence: { ...proven, current: false } })).toBe(
			"Another agent tried an earlier version, and it worked, 11:38 AM",
		);
	});

	it("calls live only what somebody outside can open", () => {
		const merged = made({ status: "merged", liveAt: back(20), yes: true });
		expect(madeState(merged, facts(), NOW, true)).toBe("Live since 11:40 AM");
		expect(madeState(merged, facts({ seen: false }), NOW, true)).toBe("On the page, but the page is not public");
		expect(madeState(merged, facts({ seen: false, ownHost: true }), NOW, true)).toBe(
			"Sent to the company's own host 11:40 AM",
		);
		expect(madeState({ ...merged, liveAt: null }, facts(), NOW, true)).toBe("Approved, not live yet");
		expect(madeState(merged, facts({ goesLive: null }), NOW, true)).toBe("In use");
		expect(madeState(made(), facts({ work: work() }), NOW, true)).toBe("Not finished yet");
		expect([madeState(made(), facts(), NOW, true), madeState(made(), facts(), NOW, false)]).toEqual([
			"Waits for your yes",
			"Waits for a member's yes",
		]);
		expect(sessionState(facts({ made: [made()] }), session(["staged"]), names, NOW, false)).toEqual({
			tone: "plain",
			says: "Waits for a member's yes",
		});
	});

	it("reads the answer, and leaves out a change it cannot read", () => {
		const answer = { schema: "qorpera.session-page/v1", ...facts({ made: [made()], sentence: sentence() }) };
		expect(parseSessionPage({ ...answer, made: [...answer.made, { ...made(), title: " " }] })).toEqual(
			facts({ made: [made()], sentence: sentence() }),
		);
		expect(() => parseSessionPage({ ...answer, schema: "other" })).toThrow();
	});

	it("has an address of its own", () => {
		const route = { name: "company", profileId: profileA.profileId, section: "session", id: SESSION } as const;
		expect(routeHash(route)).toBe(`#/c/${profileA.profileId}/session/${SESSION}`);
		expect(parseRoute(routeHash(route))).toEqual(route);
	});
});

const shownBy = (of: SurfaceSession) => Object.fromEntries(of.changes.map((change) => [change.id, change.headSha]));

async function opened(page: SessionPageFacts, space: SurfaceWorkspace, host: Partial<SessionThreadHost> = {}) {
	const f = fixture();
	const company = new CompanyController(f.api, profileA, userA.id);
	company.store.set({ loading: false, team });
	let now = page;
	let here = space;
	const client = fakeClient({
		getSurfaceWorkspace: vi.fn(async () => here),
		setPreviewSelection: vi.fn(async () => here.previewState),
		discardSurfaceSession: vi.fn(async (sessionId: string) => ({
			...here.activeSessions.find((item) => item.id === sessionId)!,
			state: "discarded" as const,
			changes: [],
		})),
		answerShownWork: vi.fn(async (sessionId: string, _shown: object, yes: boolean) => ({
			...here.activeSessions.find((item) => item.id === sessionId)!,
			...(yes ? {} : { state: "discarded" as const }),
			changes: [],
		})),
		discardExploration: vi.fn(async () => undefined),
	} as Partial<Parameters<typeof fakeClient>[0]>);
	const store = storeWith(client, { signal: company.signal });
	await store.load();
	attachSurfaces(company, store);
	cleanup.push(() => {
		store.dispose();
		company.stop();
	});
	const calls = {
		read: vi.fn(async () => now),
		live: vi.fn(() => document.createElement("span")),
		hasLive: vi.fn(() => true),
		moved: vi.fn(),
		left: vi.fn(),
		takeBack: vi.fn(async (_change: string) => undefined),
	};
	attachThreads(company, { on: true } as Threads);
	const view = new ThreadPage(
		company,
		new SessionThread(company, store, SESSION, { canWrite: () => true, ...calls, ...host }),
	);
	cleanup.push(() => view.dispose());
	document.body.append(view.el);
	for (let turn = 0; turn < 6; turn++) await vi.advanceTimersByTimeAsync(0);
	return {
		company,
		store,
		client,
		view,
		calls,
		to: (next: SessionPageFacts, space_?: SurfaceWorkspace) => {
			now = next;
			if (space_) here = space_;
		},
	};
}
const text = (selector: string) => document.querySelector(selector)?.textContent ?? null;
const button = (words: string) =>
	[...document.querySelectorAll<HTMLButtonElement>(".thread-page button")].find((item) =>
		item.textContent?.includes(words),
	);

describe("the session's page", () => {
	it("holds the conversation with its question, and beside it what was made", async () => {
		const asks = session(["staged"], {
			title: "Spare parts",
			state: "needs_input",
			question: { text: "May the prices be on the page?", options: ["Yes, show them", "No prices"] },
			messages: [sessionMessage("77777777-7777-4777-8777-777777777771", "session", "I read the list.")],
		});
		const { client } = await opened(facts({ made: [made()], sentence: sentence() }), workspace([asks]));
		expect(text(".thread-page-line h1")).toBe("Spare parts");
		expect(text(".thread-page-state")).toBe("Needs you");
		expect(text(".thread-page-started")).toBe("The company started this today 09:10 AM");
		expect(text(".thread-page-talk .surface-message.is-session")).toContain("I read the list.");
		expect(text(".surface-question-text")).toContain("May the prices be on the page?");
		expect(document.querySelector<HTMLInputElement>(".surface-drawer-input")!.placeholder).toBe(
			"Answer, or ask for a change",
		);
		expect(text(".thread-thing li")).toBe("Parts with a priceWaits for your yesA customer sees what a part costs.");
		expect(text(".thread-sentence")).toContain("Nobody has tried it yet");
		vi.mocked(client.replySurfaceSession).mockResolvedValue({ ...asks, question: null, state: "running" });
		button("Yes, show them")!.click();
		await vi.advanceTimersByTimeAsync(0);
		expect(vi.mocked(client.replySurfaceSession).mock.calls[0]?.slice(0, 2)).toEqual([SESSION, "Yes, show them"]);
	});

	it("shows the page itself only when what is built holds this session's work", async () => {
		const ready = session(["staged"]);
		const built = (toggledChangeIds: readonly string[]) =>
			workspace([ready], {
				previewState: {
					surfaceId: SURFACE,
					mode: "single",
					primary: previewFrame({ toggledChangeIds }),
					compareFrames: [],
				},
			});
		const live = { ...workspace([]).surface, siteSlug: "wheelhouse" } as SurfaceWorkspace["surface"];
		const show = async (toggled: readonly string[]) => {
			const space = { ...built(toggled), surface: live };
			const page = facts({ made: [made()], goesLive: "after_yes", seen: true });
			const { view } = await opened(page, space);
			const shown = [
				document.querySelector(".thread-yes .thread-thing-view.is-door") !== null,
				text(".thread-yes-caption"),
				document.querySelector(".thread-page-made .is-door"),
			];
			view.dispose();
			view.el.remove();
			return shown;
		};
		expect((await show([CHANGES[0], CHANGES[1]])).slice(0, 2)).toEqual([
			false,
			expect.stringContaining("Being built, it takes a few minutes."),
		]);
		expect(await show([CHANGES[0]])).toEqual([true, null, null]);
		expect((await show([CHANGES[1]]))[0]).toBe(false);
	});

	it("offers no yes to a thread's work here, for that one stands on its agent's page", async () => {
		const ready = session(["staged"], { state: "ready" });
		const page = facts({ made: [made()], goesLive: "after_yes", seen: true });
		const one = await opened(page, workspace([ready]));
		expect(document.querySelector(".thread-yes")).not.toBeNull();
		one.view.dispose();
		one.view.el.remove();
		await opened(page, workspace([{ ...ready, originKind: "thread" }]));
		expect(document.querySelector(".thread-yes")).toBeNull();
		expect(text(".thread-page-state")).toBe("Waits for a yes on its agent's page");
	});

	it("does not call it being built because another change is just being put in, and knows a picked version", () => {
		const own = session(["staged"], { state: "ready" });
		const other = { ...session(["staged"]), id: "other", changes: [{ ...own.changes[0]!, id: "other-change" }] };
		const alone = (shown: readonly string[], more: object = {}, mine = own) =>
			showsAlone(mine, { activeSessions: [mine, { ...other, ...more }] }, shown);
		const landing = { changes: [{ ...other.changes[0]!, status: "merging" as const }] };
		expect([alone([CHANGES[0]]), alone([CHANGES[0], "other-change"]), alone([]), alone(["other-change"])]).toEqual([
			true,
			false,
			false,
			false,
		]);
		expect([alone([CHANGES[0], "other-change"], landing), alone(["other-change"], landing)]).toEqual([true, false]);
		const versions = ["day", "night"].map((id) => ({ ...own.changes[0]!, id, optionGroupKey: "tone" }));
		const offers = { ...own, changes: [own.changes[0]!, ...versions] };
		expect([alone([CHANGES[0], "day"], {}, offers), alone([CHANGES[0]], {}, offers)]).toEqual([true, false]);
		expect(alone([CHANGES[0], "day", "night"], {}, offers)).toBe(false);
	});

	it("answers by version where the database asks for it, all of them or none", () => {
		const one = (id: string, more: object) => ({ ...session(["staged"]).changes[0]!, id, ...more });
		const text = one("a", { headSha: null, version: "d1" });
		const code = one("b", { headSha: "c1", version: "c1" });
		const old = one("c", { headSha: "c2" });
		expect(answeredTo({ shownBy: "version" }, [text, code])).toEqual({ a: "d1", b: "c1" });
		expect(answeredTo({ shownBy: "version" }, [text, old])).toEqual({ a: null, c: "c2" });
		expect(answeredTo({ shownBy: "version" }, [one("a", { headSha: "c1", version: null })])).toEqual({ a: null });
		expect(answeredTo({}, [text, code])).toEqual({ a: null, b: "c1" });
		expect(answeredTo(undefined, [code])).toEqual({ b: "c1" });
	});

	it("names the version of a document in the answer on a session's page", async () => {
		const ready = session(["staged"], { state: "ready" });
		const written = {
			...ready,
			shownBy: "version",
			changes: ready.changes.map((change) => ({ ...change, headSha: null, version: "d1" })),
		};
		const { client, view } = await opened(
			facts({ made: [made()], goesLive: "after_yes", seen: true }),
			workspace([written]),
		);
		await vi.advanceTimersByTimeAsync(61_000);
		button("Yes, put it live")!.click();
		await vi.advanceTimersByTimeAsync(0);
		expect(vi.mocked(client.answerShownWork).mock.calls[0]!.slice(0, 2)).toEqual([
			SESSION,
			{ [ready.changes[0]!.id]: "d1" },
		]);
		view.dispose();
	});

	it("holds the yes as long as the picture is being built, and a minute where nothing is", async () => {
		const ready = session(["staged"], { state: "ready" });
		const held = async (status: "building" | "live_baseline", minutes: number) => {
			const space = workspace([ready]);
			const primary = previewFrame({ toggledChangeIds: [CHANGES[0]], status, previewId: null });
			const { view } = await opened(facts({ made: [made()], goesLive: "after_yes", seen: true }), {
				...space,
				previewState: { ...space.previewState, primary },
			});
			await vi.advanceTimersByTimeAsync(minutes * 60_000);
			const disabled = button("Yes, put it live")!.disabled;
			view.dispose();
			view.el.remove();
			return disabled;
		};
		expect([await held("building", 9), await held("building", 10.1)]).toEqual([true, false]);
		expect([await held("live_baseline", 0.5), await held("live_baseline", 1.1)]).toEqual([true, false]);
	});

	it("says calmly what was found false, without a word of failure", async () => {
		const ended = session([], { state: "failed", messages: [] });
		await opened(
			facts({ sentence: sentence({ ended: "false", note: "Two of 41 did.", at: back(14), current: true }) }),
			workspace([ended]),
		);
		expect(text(".thread-page-state")).toBe("Found to be false");
		expect(text(".thread-found")).toBe(
			"It set out to show this:A stranger can find a priceThat is not so.Two of 41 did.",
		);
		expect(text(".thread-page")).not.toMatch(/failed/i);
	});

	it("asks for the yes to a good change beside a sentence found false, and says both", async () => {
		const good = session(["staged"], { state: "ready" });
		const { client } = await opened(
			facts({
				made: [made()],
				sentence: sentence({ ended: "false", note: "Two of 41 did.", at: back(14), current: true }),
			}),
			workspace([good]),
		);
		expect(text(".thread-page-state")).toBe("Waits for your yes");
		expect(text(".thread-cards")).toMatch(/^It set out to show this:.*That is not so\..*May this go live\?/);
		expect(text(".thread-yes-seen")).toBe("Nobody has tried it");
		await vi.advanceTimersByTimeAsync(60_000);
		button("Yes, put it live")!.click();
		await vi.advanceTimersByTimeAsync(0);
		expect(client.answerShownWork).toHaveBeenCalledExactlyOnceWith(SESSION, shownBy(good), true, undefined);
	});

	it("says in its own words what a change is built on, and shows the way there", async () => {
		const good = session(["staged"], { state: "ready" });
		const { client } = await opened(facts({ made: [made()] }), workspace([good]));
		const refuse = async (details: string) => {
			vi.mocked(client.answerShownWork).mockRejectedValue(
				new CloudRpcError("qorpera_answer_shown_work", { message: "Opening hours", code: "55000", details }, 400),
			);
			await vi.advanceTimersByTimeAsync(60_000);
			button("Yes, put it live")!.click();
			for (let turn = 0; turn < 4; turn++) await vi.advanceTimersByTimeAsync(0);
			const way = document.querySelector<HTMLAnchorElement>(".thread-yes-way");
			return [text(".thread-yes-problem"), way ? linkHref(way) : undefined];
		};
		expect(await refuse("built_on_waiting")).toEqual([
			"It is built on something else that still waits: Opening hours. Say yes to that first, and then to this.",
			`#/c/${profileA.profileId}/thing/${facts().surfaceSlug}`,
		]);
		expect(await refuse("built_on_gone")).toEqual([
			"It is built on something that was not kept: Opening hours. Ask for it to be made again without that.",
			undefined,
		]);
		expect(await refuse("changed")).toEqual([
			"It has changed since you looked. Look at it again before you answer.",
			undefined,
		]);
	});

	it("says of each change who decided and when, with no name where nobody knows it", async () => {
		const at = back(20);
		await opened(
			facts({
				seen: true,
				made: [
					made({
						status: "merged",
						liveAt: back(14),
						yes: true,
						yesBy: userA.id,
						decided: { how: "yes", byUserId: userA.id, at },
					}),
					made({
						changeId: CHANGES[1]!,
						status: "merged",
						liveAt: back(14),
						decided: { how: "nobody", byUserId: null, at: null },
					}),
				],
			}),
			workspace([session(["merged"], { state: "completed" })]),
		);
		const notes = [...document.querySelectorAll(".thread-thing-note")].map((item) => item.textContent);
		expect(notes).toEqual([expect.stringMatching(/^You said yes .+\.$/), "Nobody said yes: it went live by itself."]);
	});

	it("keeps the name of a yes where a database from before says no more", async () => {
		await opened(
			facts({ seen: true, made: [made({ status: "merged", liveAt: back(14), yes: true, yesBy: userA.id })] }),
			workspace([session(["merged"], { state: "completed" })]),
		);
		expect(text(".thread-thing-note")).toBe("You said yes.");
	});

	it("takes back what one of its changes put live, and says what stands in the way", async () => {
		const can = (answer: "yes" | "no", why: string | null = null) => ({
			answer,
			why,
			with: null,
			seconds: 3,
			clean: true,
			saved: false,
		});
		const live = made({ status: "merged", liveAt: back(14), takesBack: can("yes") });
		const space = workspace([session(["merged"], { state: "completed" })]);
		const { calls, to } = await opened(facts({ made: [live], seen: true }), space);
		button("Take it back")!.click();
		expect(calls.takeBack).not.toHaveBeenCalled();
		const under = {
			takeBack: { state: "asked" as const, byUserId: userA.id, at: back(0) },
			takesBack: can("no", "under_way"),
		};
		to(facts({ made: [{ ...live, ...under }], seen: true }));
		button("Take it back for everybody?")!.click();
		for (let turn = 0; turn < 6; turn++) await vi.advanceTimersByTimeAsync(0);
		expect(calls.takeBack).toHaveBeenCalledExactlyOnceWith(live.changeId);
		expect(text(".thread-thing li")).toContain("Is being taken back, since ");
		expect(button("Take it back")).toBeUndefined();
		to(
			facts({
				made: [
					{ ...live, takeBack: { ...under.takeBack, state: "not_built" }, takesBack: can("yes", "not_built") },
				],
				seen: true,
			}),
		);
		await vi.advanceTimersByTimeAsync(20_000);
		expect(text(".thread-thing-note")).toBe(
			"The website can not be built without it. It goes off the page once somebody has mended that.",
		);
		to(facts({ made: [{ ...live, takesBack: can("no", "own_host") }], seen: true, ownHost: true }));
		await vi.advanceTimersByTimeAsync(20_000);
		expect([button("Take it back"), text(".thread-thing-note")]).toEqual([undefined, null]);
	});

	it("never calls work failed that has a result, and offers no yes the database would refuse", async () => {
		const stopped = session(["staged"], { state: "failed", approvalBlock: "verification" });
		await opened(facts({ made: [made()] }), workspace([stopped]));
		expect(text(".thread-page-state")).toBe("Finished, but not confirmed");
		expect(text(".thread-page")).not.toMatch(/failed/i);
		expect(text(".surface-failed")).toBe("It stopped before anybody confirmed what it made.Retry");
		expect(document.querySelector(".thread-yes")).toBeNull();
	});

	it("keeps the card one began to answer when something newer comes, and sends only what one has seen", async () => {
		const older = session(["staged"]);
		const newest = session(["staged", "staged"]);
		const { client, store } = await opened(facts({ made: [made()] }), workspace([older]));
		button("No")!.click();
		document.querySelector<HTMLTextAreaElement>(".thread-no-why")!.value = "Too long";
		vi.mocked(client.getSurfaceWorkspace).mockResolvedValue(workspace([newest]));
		await store.refreshWorkspace(SURFACE);
		await vi.advanceTimersByTimeAsync(0);
		expect([button("Say no to it")!.disabled, text(".thread-yes-newer")]).toEqual([
			true,
			"Something newer has come.See it",
		]);
		button("See it")!.click();
		expect(text(".thread-yes-newer")).toBeNull();
		button("Say no to all of it")!.click();
		for (let turn = 0; turn < 6; turn++) await vi.advanceTimersByTimeAsync(0);
		expect(client.answerShownWork).toHaveBeenCalledExactlyOnceWith(SESSION, shownBy(newest), false, "Too long");
	});

	it("becomes the receipt once it is answered, and hears why not", async () => {
		const no = await opened(facts({ made: [made()] }), workspace([session(["staged"])]));
		button("No")!.click();
		expect(no.client.answerShownWork).not.toHaveBeenCalled();
		document.querySelector<HTMLTextAreaElement>(".thread-no-why")!.value = "Too long";
		button("Say no to it")!.click();
		for (let turn = 0; turn < 6; turn++) await vi.advanceTimersByTimeAsync(0);
		expect(no.client.answerShownWork).toHaveBeenCalledExactlyOnceWith(SESSION, expect.any(Object), false, "Too long");
		expect(no.calls.left).not.toHaveBeenCalled();
		expect([text(".thread-yes h3"), text(".thread-yes-told")]).toEqual([
			"Not used",
			expect.stringContaining("It has been told."),
		]);
		no.view.dispose();
		no.view.el.remove();
		const waits = facts({ made: [made()], goesLive: "after_yes", seen: true });
		const yes = await opened(waits, workspace([session(["staged"])]));
		yes.to(
			facts({
				made: [
					made({
						status: "merged",
						liveAt: back(0),
						takesBack: { answer: "yes", why: null, with: null, seconds: 3, clean: true, saved: false },
					}),
				],
				goesLive: "after_yes",
				seen: true,
			}),
		);
		await vi.advanceTimersByTimeAsync(60_000);
		button("Yes, put it live")!.click();
		for (let turn = 0; turn < 6; turn++) await vi.advanceTimersByTimeAsync(0);
		expect(text(".thread-yes h3")).toMatch(/^Live since /);
		expect(document.querySelector(".thread-yes-state button")?.textContent).toBe("Take it back");
		expect(text(".thread-yes-told")).toMatch(/^You said yes /);
		expect(yes.calls.left).not.toHaveBeenCalled();
	});

	it("shows one of several options as the choice it is, and discards them together", async () => {
		const option = (sessionId: string, label: string) => ({
			...session(["staged"]),
			id: sessionId,
			title: label,
			explorationId: CHOICE,
			explorationVariantLabel: label,
		});
		const space = workspace([option(OTHER, "Calm"), option(SESSION, "Loud")], {
			explorations: [
				{
					id: CHOICE,
					surfaceId: SURFACE,
					title: "Two front pages",
					status: "open",
					chosenSessionId: null,
					variantSessionIds: [OTHER, SESSION],
					createdAt: back(90),
					resolvedAt: null,
				},
			],
		});
		const { calls, client } = await opened(facts({ made: [made()] }), space);
		expect(text(".thread-page-line h1")).toBe("Two front pages");
		expect(text(".thread-page-state")).toBe("Pick one of 2");
		expect(document.querySelector('[role="radio"][aria-checked="true"]')?.textContent).toBe("Loud");
		expect(calls.moved).not.toHaveBeenCalled();
		button("Discard all 2")!.click();
		expect(client.discardExploration).not.toHaveBeenCalled();
		document.querySelector<HTMLButtonElement>('[role="radio"][aria-checked="false"]')!.click();
		await vi.advanceTimersByTimeAsync(0);
		expect(calls.moved).toHaveBeenCalledWith(OTHER);
	});

	it("leads from a stranger's try to what it tries, and says when a session cannot be read", async () => {
		const first = await opened(facts({ sessionId: OTHER }), workspace([]));
		expect(first.calls.moved).toHaveBeenCalledWith(OTHER);
		first.view.dispose();
		first.view.el.remove();
		await opened(facts(), workspace([]), { read: async () => Promise.reject(new Error("down")) });
		expect(text(".thread-page-problem")).toBe("This conversation could not be read. Trying again.");
	});
});

describe("what has waited long", () => {
	const need = (changes: Partial<CompanyNeed> = {}): CompanyNeed => ({
		kind: "changes",
		title: "Opening hours",
		what: "Hours from November",
		count: 1,
		surfaceSlug: "website",
		surfaceTitle: "Website",
		sessionId: SESSION,
		conversationId: null,
		staffAgentId: null,
		since: back(60 * 24 * 30),
		...changes,
	});
	const choice = workspace(
		[
			{ ...session(["staged"]), title: "Hours" },
			{ ...session(["staged"]), id: OTHER, explorationId: CHOICE, explorationVariantLabel: "Calm" },
			{ ...session(["staged"]), id: id(77), explorationId: CHOICE, explorationVariantLabel: "Loud" },
		],
		{
			explorations: [
				{
					id: CHOICE,
					surfaceId: SURFACE,
					title: "Two front pages",
					status: "open",
					chosenSessionId: null,
					variantSessionIds: [OTHER, id(77)],
					createdAt: back(90),
					resolvedAt: null,
				},
			],
		},
	);
	const pick = need({ kind: "choice", title: "Two front pages", what: null, count: 2, sessionId: OTHER });
	async function list(needs: readonly CompanyNeed[], space: SurfaceWorkspace) {
		const { company, client, store, view } = await opened(facts(), space);
		view.dispose();
		view.el.remove();
		const sessions = new CompanySessions(async () => ({}) as CompanySessionsView, company.signal);
		attachCompanySessions(company, sessions);
		const old = new OldList(company, company.signal);
		document.body.append(old.el);
		old.update(needs, true);
		old.open();
		const press = async (name: string) => {
			[...old.el.querySelectorAll<HTMLButtonElement>("button")]
				.find((item) => item.getAttribute("aria-label") === name)!
				.click();
			for (let turn = 0; turn < 4; turn++) await vi.advanceTimersByTimeAsync(0);
		};
		const answer = async (yes: boolean) => {
			const dialog = document.querySelector(".confirm-dialog")!;
			const said = dialog.textContent ?? "";
			dialog.querySelector<HTMLButtonElement>(`.modal-actions button:${yes ? "last" : "first"}-child`)!.click();
			for (let turn = 0; turn < 6; turn++) await vi.advanceTimersByTimeAsync(0);
			return said;
		};
		return { old, client, store, press, answer };
	}

	it("names each thing, what it was and since when, and leads to it", async () => {
		const { old } = await list([need(), pick], choice);
		expect(old.el.querySelector("summary")?.textContent).toBe("2 have waited more than a week");
		expect([...old.el.querySelectorAll(".company-old-copy")].map((item) => item.textContent)).toEqual([
			"Opening hoursHours from November · Website · Dec 5",
			"Two front pagesPick one of 2 · Website · Dec 5",
		]);
		expect(linkHref(old.el.querySelector("a")!)).toBe(`#/c/${profileA.profileId}/session/${SESSION}`);
	});

	it("says that it is final before it discards, and what goes with it", async () => {
		const { client, press, answer } = await list([need(), pick], choice);
		await press("Discard Two front pages");
		expect(client.discardExploration).not.toHaveBeenCalled();
		const said = await answer(true);
		expect(said).toContain(
			"Discard Two front pages? What was made is deleted soon afterwards, and then nobody can bring it back.",
		);
		expect(said).toContain("Two front pages, all 2 versions: Calm, Loud");
		expect(client.discardExploration).toHaveBeenCalledOnce();
		expect(client.discardSurfaceSession).not.toHaveBeenCalled();
	});

	it("discards all in one step, and names what would not go", async () => {
		const { old, client, press, answer } = await list(
			[need(), pick, need({ title: "Gone", sessionId: id(88) })],
			choice,
		);
		await press("Discard all");
		const said = await answer(true);
		expect(said).toContain("Discard these 2?");
		expect(said).toContain("Opening hours");
		expect(client.discardExploration).toHaveBeenCalledOnce();
		expect(vi.mocked(client.discardSurfaceSession).mock.calls[0]?.[0]).toBe(SESSION);
		expect(old.el.querySelector('[role="alert"]')?.textContent).toBe("Could not be discarded: Gone");
	});

	it("does nothing on a no, and offers nothing to somebody who may not", async () => {
		const { old, client, press, answer } = await list([need()], choice);
		await press("Discard Opening hours");
		await answer(false);
		expect(client.discardSurfaceSession).not.toHaveBeenCalled();
		expect(document.activeElement).toBe(old.el.querySelector("summary"));
		old.update([need()], false);
		expect(old.el.querySelector("button")).toBeNull();
	});

	it("never offers to discard what is no work of a session", async () => {
		const { old } = await list(
			[need({ kind: "publish", sessionId: null }), need({ kind: "card", surfaceSlug: null, sessionId: null })],
			choice,
		);
		expect(old.el.querySelector("button")).toBeNull();
	});
});

it("marks the open session in the sidebar", async () => {
	const { company } = await opened(facts(), workspace([session(["staged"])]));
	const list = new SessionList(company, vi.fn());
	const { alive: _alive, ...row } = work();
	const view = {
		working: [row, { ...row, id: OTHER, sessionId: OTHER }],
		waiting: [],
		needs: [],
		workingElsewhere: 0,
	};
	list.update(view as unknown as CompanySessionsView, NOW, SESSION);
	expect([...list.el.querySelectorAll(".session-row")].map((item) => item.getAttribute("aria-current"))).toEqual([
		"page",
		null,
	]);
});
