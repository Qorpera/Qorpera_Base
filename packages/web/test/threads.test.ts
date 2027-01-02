// @vitest-environment jsdom
import {
	type Agreement,
	type Agreements,
	type GoesLive,
	type ThreadPage as Page,
	type SurfaceWorkspace,
	THREAD_CARRIES,
	THREAD_ENTRY_KINDS,
	THREAD_HAND_IN_STATES,
	THREAD_NOW,
	type ThreadCannotOpen,
	type ThreadEntry,
	type ThreadHandIn,
	type ThreadList,
	type ThreadSummary,
	type ThreadWishOnCard,
} from "@qorpera/contracts";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { threadExample } from "../../contracts/test/thread-example.ts";
import { AgentThread } from "../src/app/agent-thread.ts";
import { CompanyController } from "../src/app/company.ts";
import { attachAgreements, CompanyAgreements } from "../src/app/company-agreements.ts";
import { attachCompanySessions, CompanySessions } from "../src/app/company-sessions.ts";
import { parseRoute, routeHash, sessionHash, surfaceHash, threadItem } from "../src/app/router.ts";
import { attachSurfaces, surfacesOf } from "../src/app/surfaces-store.ts";
import {
	cannotOpenWords,
	carriesWords,
	entryLook,
	keysWords,
	madeAfter,
	mayNotWriteWords,
	noLongerFitted,
	nowWords,
	piecesOf,
	resultState,
	threadLine,
	threadStands,
	whyWords,
} from "../src/app/thread-words.ts";
import { attachThreads, type ThreadSurfaces, Threads, threadsOn } from "../src/app/threads.ts";
import { NewThread } from "../src/app/views/new-thread.ts";
import { SessionList } from "../src/app/views/session-list.ts";
import { SessionRail } from "../src/app/views/session-rail.ts";
import { sessionCrew } from "../src/app/views/surface-crew.ts";
import { threadRows } from "../src/app/views/thread-list.ts";
import { ThreadPage } from "../src/app/views/thread-page.ts";
import { AGENT_COLOUR_HEX } from "../src/cloud/agent-colours.ts";
import { CloudRpcError } from "../src/cloud/client.ts";
import type { CompanySessionsView } from "../src/cloud/company-sessions.ts";
import { type Letter, type Letters, parseLetters } from "../src/cloud/letters.ts";
import { parseThread, parseThreadPage, parseThreads, type ThreadsClient } from "../src/cloud/threads.ts";
import { linkHref } from "../src/ui/dom.ts";
import { setLanguagePreference } from "../src/ui/preferences.ts";
import { fixture, id, profileA, stubFigureMotion, team, userA } from "./fixtures.ts";
import { fakeClient, previewFrame, storeWith, summary as surface } from "./surface-fixtures.ts";

const LIST = threadExample.qorpera_read_threads.answer as ThreadList;
const PAGE = threadExample.qorpera_read_thread.answer as unknown as Page;
const THREAD = PAGE.thread.threadId;
const BEYOND: GoesLive["beyond"] = { first: false, fromGitHub: false, apps: [], other: false };
const SITE: ThreadHandIn = { ...PAGE.handIns[0]!, wishes: [] };
const APP: ThreadHandIn = {
	...SITE,
	handInId: id(520),
	sessionId: id(521),
	changeId: id(522),
	thing: { surfaceId: id(523), slug: "app", title: "App" },
	title: "Pick a time",
	summary: "One picks a day and an hour.",
	holds: [{ headSha: "c".repeat(40), title: "Pick a time", saw: "I booked Wednesday at ten.", at: SITE.askedAt }],
};
const NOW = Date.parse("2027-01-04T10:00:00Z");
const back = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const IDA = { kind: "member", name: "Ida", number: null } as const;
const SELF = { kind: "thread", name: "Booking", number: 1 } as const;
const PLATFORM = { kind: "platform", name: "Qorpera", number: null } as const;

const thread = (changes: Partial<ThreadSummary> = {}): ThreadSummary => ({ ...PAGE.thread, asks: null, ...changes });
const entry = (seq: number, changes: Partial<ThreadEntry> = {}): ThreadEntry => ({
	seq,
	at: back(2_100 - seq),
	round: null,
	kind: "said",
	from: SELF,
	says: `Line ${seq}`,
	handInId: null,
	withdraws: null,
	standing: null,
	agreement: null,
	question: null,
	about: null,
	found: null,
	...changes,
});
const page = (changes: Partial<Page> = {}): Page => ({
	...PAGE,
	thread: thread(),
	heardTo: 9_999,
	handIns: [],
	...changes,
});
const list = (changes: Partial<ThreadList> = {}): ThreadList => ({ ...LIST, ...changes });
const offline = () => new TypeError("Failed to fetch");
const refusal = (message: string, code = "P0001", status = 400) =>
	new CloudRpcError("qorpera", { message, code }, status);

const cleanup: (() => void)[] = [];
beforeEach(() => {
	vi.useFakeTimers({ now: NOW, toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
	vi.stubGlobal("requestAnimationFrame", (draw: () => void) => {
		queueMicrotask(draw);
		return 1;
	});
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
		},
	);
	stubFigureMotion();
	localStorage.clear();
	localStorage.setItem("qorpera.web.time-zone", "UTC");
	setLanguagePreference("en");
	Element.prototype.scrollIntoView = vi.fn();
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
const settle = async () => {
	for (let turn = 0; turn < 12; turn++) await vi.advanceTimersByTimeAsync(0);
};

function fakeThreads(shown: { list?: ThreadList; page?: Page } = {}) {
	const now = { list: shown.list ?? list(), page: shown.page ?? page() };
	const client = {
		list: vi.fn(async () => now.list),
		page: vi.fn(async () => now.page),
		start: vi.fn(async () => now.page.thread),
		write: vi.fn(async (_thread: string, _client: string, says: string, _to: object) =>
			entry(900, { from: IDA, says, at: back(0) }),
		),
		change: vi.fn(async () => now.page.thread),
		withdraw: vi.fn(async (_thread: string, wish: number) => entry(901, { from: IDA, withdraws: wish })),
		refuse: vi.fn(async (_handIn: string, _back: readonly string[], _why?: string) => undefined),
		ofThing: vi.fn(async () => [{ threadId: THREAD, sessionIds: [SITE.sessionId!] }]),
	} satisfies { [Name in keyof ThreadsClient]: unknown };
	return { client: client as typeof client & ThreadsClient, now };
}

const HEAD = "a".repeat(40);
type Open = Record<string, readonly { readonly id: string; readonly headSha: string | null }[]>;
const shownOnly: Open = {
	[SITE.sessionId!]: [{ id: SITE.changeId!, headSha: HEAD }],
	[APP.sessionId!]: [{ id: APP.changeId!, headSha: HEAD }],
};

function fakeSurfaces(open: Open = shownOnly) {
	const space = (surfaceId: string, toggled: readonly string[]) =>
		({
			surface: surface({ id: surfaceId }),
			activeSessions: Object.entries(open).map(([session, changes]) => ({
				id: session,
				changes: changes.map((change) => ({ ...change, status: "staged" })),
			})),
			recentHistory: [],
			explorations: [],
			previewState: {
				surfaceId,
				mode: "single",
				primary: previewFrame({ toggledChangeIds: toggled }),
				compareFrames: [],
			},
		}) as unknown as SurfaceWorkspace;
	const shown = new Map<string, readonly string[]>();
	return {
		answerShownWork: vi.fn(async (_session: string, _shown: object, _yes: boolean, _why?: string) => ({}) as never),
		yesPutsItLive: vi.fn(async (_session: string, _shown: object, _along: object) => ({}) as never),
		readGoesLive: vi.fn(
			async (surfaceId: string): Promise<GoesLive> => ({
				surfaceId,
				public: false,
				beyond: BEYOND,
				goes: [],
			}),
		),
		putLiveWhatWasShown: vi.fn(async (_surface: string, _shown: object): Promise<void> => undefined),
		publishSurface: vi.fn(async () => ({}) as never),
		undoSurfaceChange: vi.fn(async () => ({}) as never),
		takeBackChange: vi.fn(async (_change: string) => undefined),
		mintPreviewPass: vi.fn(async () => ({}) as never),
		setPreviewSelection: vi.fn(async (surfaceId: string, selection: { toggledChangeIds: readonly string[] }) => {
			shown.set(surfaceId, selection.toggledChangeIds);
			return space(surfaceId, selection.toggledChangeIds).previewState;
		}),
		getSurfaceWorkspace: vi.fn(async (surfaceId: string) => space(surfaceId, shown.get(surfaceId) ?? [])),
	} satisfies { [Name in keyof ThreadSurfaces]: unknown };
}

async function company(things: Partial<ReturnType<typeof surface>> = {}) {
	const f = fixture();
	const controller = new CompanyController(f.api, profileA, userA.id);
	controller.store.set({ loading: false, team });
	const client = fakeClient({
		listSurfaces: vi.fn(async () => [
			surface({
				id: SITE.thing.surfaceId,
				slug: "website",
				title: "Website",
				sourceKind: "code_repo",
				autoPublish: true,
				...things,
			}),
			surface({ id: APP.thing.surfaceId, slug: "app", title: "App", sourceKind: "code_repo", autoPublish: true }),
		]),
	});
	const store = storeWith(client, { signal: controller.signal });
	await store.load();
	attachSurfaces(controller, store);
	cleanup.push(() => {
		store.dispose();
		controller.stop();
	});
	return controller;
}

function named(controller: CompanyController): void {
	const people = [
		{ userId: userA.id, displayName: "Ida" },
		{ userId: id(900), displayName: "Anna" },
	];
	const members = people.map((person) => ({
		...person,
		email: `${person.displayName.toLowerCase()}@example.invalid`,
		role: "owner" as const,
		joinedAt: back(900),
	}));
	controller.store.set({ team: { ...team, members } });
}
async function opened(
	shown: Page,
	options: {
		owner?: boolean;
		reader?: boolean;
		open?: Open;
		website?: Partial<ReturnType<typeof surface>>;
		state?: string;
		letters?: readonly Letter[];
		agreements?: Agreements;
		prepare?: (surfaces: ReturnType<typeof fakeSurfaces>) => void;
	} = {},
) {
	const controller = await company(options.website);
	if (options.state) {
		const made = [{ id: SITE.thing.surfaceId, state: options.state, site: { id: id(640), slug: "website" } }];
		const before = new CompanySessions(async () => ({ made }) as unknown as CompanySessionsView, controller.signal);
		attachCompanySessions(controller, before);
		before.setActive(true);
	}
	const { client, now } = fakeThreads({ page: shown });
	const surfaces = fakeSurfaces(options.open);
	options.prepare?.(surfaces);
	const threads = new Threads(client, surfaces as unknown as ThreadSurfaces, profileA.profileId, controller.signal);
	attachThreads(controller, threads);
	threads.setActive(true);
	const gone = vi.fn();
	const openLogins = vi.fn();
	const answerLetter = vi.fn(async (_letter: Letter, _yes: boolean): Promise<string | undefined> => undefined);
	const letters = vi.fn(
		async (_thread: string, _signal: AbortSignal): Promise<Letters> => ({
			letters: options.letters ?? [],
			more: false,
			askFirst: null,
		}),
	);
	const openToEverybody = vi.fn(async (_site: string): Promise<void> => undefined);
	const answerAgreement = vi.fn(
		async (_agreement: Agreement, _answer: string, _says?: string): Promise<string | undefined> => undefined,
	);
	if (options.agreements) {
		const agreements = new CompanyAgreements(
			{ read: async () => options.agreements!, answer: vi.fn() },
			controller.signal,
		);
		attachAgreements(controller, agreements);
		agreements.setActive(true);
	}
	const source = new AgentThread(controller, threads, THREAD, {
		live: () => document.createElement("span"),
		hasLive: () => true,
		openLogins,
		letters,
		answerLetter,
		correctLetter: vi.fn(async () => undefined),
		answerAgreement,
		isOwner: () => options.owner === true,
		mayOpen: () => options.owner === true,
		openToEverybody,
		canWrite: () => options.reader !== true,
		gone,
	});
	const view = new ThreadPage(controller, source);
	cleanup.push(() => view.dispose());
	document.body.append(view.el);
	await settle();
	const refresh = async (next?: Page) => {
		if (next) now.page = next;
		await threads.room(THREAD).refresh();
		await settle();
	};
	return {
		controller,
		client,
		now,
		surfaces,
		threads,
		view,
		gone,
		openLogins,
		letters,
		answerLetter,
		answerAgreement,
		openToEverybody,
		refresh,
		room: threads.room(THREAD),
	};
}
const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const text = (selector: string) => document.querySelector(selector)?.textContent ?? null;
const press = async (words: string, within = ".thread-page") => {
	const found = all(`${within} button`).find(
		(item) => item.textContent === words || item.getAttribute("aria-label") === words,
	);
	if (!found) throw new Error(`no button: ${words}`);
	found.click();
	await settle();
};
const type = async (words: string) => {
	const input = document.querySelector<HTMLTextAreaElement>(".thread-input")!;
	input.value = words;
	input.dispatchEvent(new Event("input"));
	input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
	await settle();
};

describe("the words of a thread", () => {
	const facts = [
		{ hasAddress: true, goesLiveByYes: true, ownHost: false, seen: true },
		{ hasAddress: true, goesLiveByYes: false, ownHost: false, seen: false },
		{ hasAddress: true, goesLiveByYes: false, ownHost: false, seen: undefined },
		{ hasAddress: true, goesLiveByYes: false, ownHost: true, seen: false },
		{ hasAddress: false, goesLiveByYes: false, ownHost: false, seen: undefined },
	];
	const said = () => [
		...THREAD_NOW.flatMap((now) => [
			nowWords({ now, restsUntil: null, needsYou: 0, waits: [], startedBy: "Dana" }, NOW),
			nowWords({ now, restsUntil: back(-60), needsYou: 0, waits: [], startedBy: "Dana" }, NOW),
		]),
		...THREAD_HAND_IN_STATES.flatMap((state) =>
			facts.flatMap((thing) => [true, false].map((mayDecide) => resultState({ state, mayDecide }, thing))),
		),
		...THREAD_CARRIES.flatMap((carries) => Object.values(carriesWords(carries))),
		...([null, "reader", "another_pays", "ended"] as const).map((mayNotWrite) => mayNotWriteWords({ mayNotWrite })),
	];
	const looks = () =>
		THREAD_ENTRY_KINDS.flatMap((kind) =>
			THREAD_HAND_IN_STATES.flatMap((state) =>
				[SELF, IDA, PLATFORM].map((from) => ({
					kind,
					state,
					look: entryLook(
						entry(1, { kind, from, says: "These words", handInId: SITE.handInId }),
						{ thread: thread(), handIns: [{ ...SITE, state }] },
						new Set(),
					),
				})),
			),
		);

	it("has words for every state and every kind of entry, in both languages", () => {
		const english = said();
		for (const words of english) expect(words.trim()).not.toBe("");
		for (const { kind, state, look } of looks()) {
			if ((kind === "passed" || kind === "untried") && state === "waiting") expect(look).toEqual({ as: "none" });
			else if (kind === "said" && look.as === "none") continue;
			else expect(look.as === "none" ? "" : look.says, `${kind} ${state}`).toMatch(/\S/);
		}
		const englishEvents = looks().flatMap(({ look }) => (look.as === "event" ? [look.says] : []));
		setLanguagePreference("da");
		const danish = said();
		expect(danish.flatMap((words, index) => (words === english[index] && words !== "Live" ? [words] : []))).toEqual(
			[],
		);
		const danishEvents = looks().flatMap(({ look }) => (look.as === "event" ? [look.says] : []));
		expect(danishEvents.filter((words, index) => words === englishEvents[index] && words !== "These words")).toEqual(
			[],
		);
	});

	it("never uses the words of the machinery", () => {
		const shown = [...said(), ...looks().map(({ look }) => (look.as === "none" ? "" : look.says))].join(" ");
		expect(shown).not.toMatch(/hand.?in|envelope|round|worker|surface|staged|interface|failed/i);
	});

	it("tells people in its own words what the platform writes to the agent, by the title of that moment", async () => {
		const handed = (seq: number, says: string) => entry(seq, { kind: "handed_in", says, handInId: SITE.handInId });
		const told = (seq: number, kind: ThreadEntry["kind"]) =>
			entry(seq, { kind, from: PLATFORM, says: "Hand it in again with what does hold.", handInId: SITE.handInId });
		await opened(
			page({
				entries: [
					handed(1, "First try"),
					told(2, "sent_back"),
					handed(3, "Second try"),
					{ ...told(4, "sent_back"), about: { title: "Second", saw: "The button lies under the keyboard." } },
					told(5, "landed"),
				],
				handIns: [{ ...SITE, title: "Second try", holds: [], state: "landed" }],
			}),
		);
		expect(all(".thread-event > span").map((item) => item.textContent)).toEqual([
			"Finished for Website: First try",
			"Sent back to be mended: First try",
			"Finished for Website: Second try",
			"Sent back to be mended: SecondThe button lies under the keyboard.",
		]);
		expect(text(".thread-log .thread-outcome")).toBe("WebsiteSecond tryApproved. It goes live now.Take it back");
	});

	it("says that something is live only where somebody outside can open it", () => {
		const website = { hasAddress: true, goesLiveByYes: true, ownHost: false, seen: true as boolean | undefined };
		const both = (facts: typeof website) => [
			resultState({ state: "live", mayDecide: false }, facts),
			entryLook(
				entry(1, { kind: "live", from: PLATFORM, handInId: SITE.handInId }),
				{ thread: thread(), handIns: [{ ...SITE, title: "Prices", state: "live" }] },
				new Set(),
				undefined,
				() => facts,
			),
		];
		const event = (says: string) => ({ as: "event", says, good: true });
		expect(both(website)).toEqual(["Live", event("Went live: Prices")]);
		expect(both({ ...website, seen: false })).toEqual([
			"Live, for you in the company only",
			event("On the page: Prices"),
		]);
		expect(both({ ...website, seen: undefined })).toEqual(["On the page", event("On the page: Prices")]);
		expect(both({ ...website, ownHost: true })).toEqual([
			"Sent to the company's own host",
			event("Sent to the company's own host: Prices"),
		]);
		expect(both({ ...website, hasAddress: false })).toEqual(["In use", event("In use: Prices")]);
	});

	it("leaves a title out that nobody knows", () => {
		const look = (kind: ThreadEntry["kind"]) =>
			entryLook(entry(1, { kind, from: PLATFORM, handInId: id(77) }), { thread: thread(), handIns: [] }, new Set());
		const kinds = [
			"refused",
			"unchanged",
			"sent_back",
			"passed",
			"moved",
			"not_landed",
			"landed",
			"live",
			"undone",
			"dropped",
		];
		const says = kinds
			.map((kind) => look(kind as ThreadEntry["kind"]))
			.map((item) => (item.as === "event" ? item.says : ""));
		expect(says.filter((words) => !words || /undefined|null|: $|piece of work/.test(words))).toEqual([]);
		expect(says[2]).toBe("Sent back to be mended");
	});

	it("says that it needs somebody whatever else it waits for", () => {
		const stands = (changes: Partial<ThreadSummary>) => threadStands(thread({ doing: null, ...changes }), NOW);
		expect(stands({ now: "waits_for_place", needsYou: 1 })).toEqual({
			tone: "needs",
			says: "Needs you",
			doing: "It asks you something",
		});
		expect(stands({ now: "working", needsYou: 1, doing: "Reads" })).toMatchObject({
			says: "Working now",
			doing: "It asks you something",
		});
		const both = thread({ now: "working", needsYou: 2, doing: "Reads" });
		expect(threadLine(both, NOW)).toBe("Working now · 2 things wait for you");
		expect(threadLine(thread({ now: "working", needsYou: 0, doing: "Reads" }), NOW)).toBe("Reads");
		expect(stands({ now: "rests", needsYou: 0, nowWhy: "2 rounds in a row moved nothing." }).doing).toBe(
			"The last time moved nothing.",
		);
	});

	it("says what it asks in its own words, also while it works, and what else waits", () => {
		const asks = { askId: id(16), says: "Which hours are right?", at: back(8) };
		const line = (changes: Partial<ThreadSummary>) => threadLine(thread({ doing: "Reads", asks, ...changes }), NOW);
		expect(line({ now: "needs_you", needsYou: 1 })).toContain("Which hours are right?");
		expect(line({ now: "working", needsYou: 1 })).toBe("Working now · Which hours are right?");
		expect(line({ now: "working", needsYou: 2 })).toContain("Which hours are right? 1 more thing waits for you.");
		expect(line({ now: "working", needsYou: 4 })).toContain("Which hours are right? 3 more things wait for you.");
		expect(line({ now: "working", needsYou: 0 })).toBe("Reads");
		const waits = [{ handInId: SITE.handInId, title: "Prices", before: 0, since: back(90) }];
		const long = threadStands(thread({ doing: null, asks, now: "needs_you", needsYou: 2, waits }), NOW).doing;
		expect(long).toMatch(/^Which hours are right\? 1 more thing waits for you\. The oldest since [^,]+\./);
	});

	it("says calmly that a waiting piece no longer fits", () => {
		const look = (state: ThreadHandIn["state"]) =>
			entryLook(
				entry(1, { kind: "moved", from: PLATFORM, handInId: SITE.handInId }),
				{ thread: thread(), handIns: [{ ...SITE, state }] },
				new Set(),
			);
		expect(look("sent_back")).toEqual({
			as: "event",
			says: "Book a time from the front page no longer fits what is live. The agent is mending it.",
		});
		expect(look("waiting")).toEqual({
			as: "event",
			says: "Something newer has come in beside it: Book a time from the front page",
		});
	});

	it("reads the contract's example, and leaves out what it cannot read", () => {
		expect(parseThreads(LIST)).toEqual(LIST);
		expect(parseThreadPage(PAGE)).toEqual(PAGE);
		const odd = { ...PAGE, entries: [...PAGE.entries, { ...PAGE.entries[0]!, kind: "sang" }] };
		expect(parseThreadPage(odd).entries).toHaveLength(PAGE.entries.length);
		const quiet = { ...PAGE.entries[0]!, kind: "landed", says: "", about: { title: "Book a time", saw: "" } };
		const silent = { ...SITE, summary: "", tried: { worked: true, saw: "" } };
		const read = parseThreadPage({ ...PAGE, entries: [quiet], handIns: [silent] });
		expect([read.entries[0]?.about, read.handIns[0]?.tried]).toEqual([
			{ title: "Book a time", saw: "" },
			{ worked: true, saw: "" },
		]);
		expect(() => parseThreadPage({ ...PAGE, heardTo: undefined })).toThrow();
		expect(() => parseThreads({ ...LIST, schema: "other" })).toThrow();
		const secretsNotReleased = [{ name: "PAY_KEY", changed: true }];
		expect(parseThreads({ ...LIST, secretsNotReleased }).secretsNotReleased).toEqual(secretsNotReleased);
	});

	it("keeps a line whose letter it cannot read, without the letter", () => {
		const entry = PAGE.entries.find((one) => one.letter)!;
		const { letter, ...line } = entry;
		for (const odd of [
			{ ...letter, kind: "sang" },
			{ ...letter, letterId: "21" },
			{ ...letter, to: null },
			{ ...letter, subject: 7 },
			"a letter",
			[],
		])
			expect(parseThreadPage({ ...PAGE, entries: [{ ...line, letter: odd }] }).entries).toEqual([
				{ ...line, letter: null },
			]);
		expect(parseThreadPage({ ...PAGE, entries: [{ ...line, letter: null }] }).entries).toEqual([line]);
	});

	it("has an address of its own", () => {
		const route = { name: "company", profileId: profileA.profileId, section: "thread", id: THREAD } as const;
		expect(parseRoute(routeHash(route))).toEqual(route);
	});
});

describe("reading a thread", () => {
	const lines = Array.from({ length: 2_000 }, (_, index) => entry(index + 1));
	const served =
		(entries: () => readonly ThreadEntry[]) =>
		async (_thread: string, before: number | undefined, limit: number): Promise<Page> => {
			const older = entries().filter((item) => before === undefined || item.seq < before);
			const shown = older.slice(-limit);
			return page({ entries: shown, before: older.length > shown.length ? shown[0]!.seq : null });
		};

	it("opens at the newest of 2,000 lines, and reads back to the first without a jump", async () => {
		const { client, room, view } = await opened(page({ entries: [] }));
		client.page.mockImplementation(served(() => lines) as never);
		await room.refresh();
		await settle();
		const seqs = () => all(".thread-log [data-seq]").map((item) => Number(item.dataset.seq));
		expect([seqs()[0], seqs().at(-1), seqs().length]).toEqual([1_901, 2_000, 100]);
		const scroll = view.el.querySelector<HTMLElement>(".thread-scroll")!;
		Object.defineProperty(scroll, "scrollHeight", { get: () => seqs().length * 20 });
		Object.defineProperty(scroll, "clientHeight", { value: 600 });
		for (let pages = 0; pages < 19; pages++) {
			const first = seqs()[0];
			scroll.scrollTop = 40;
			const fromEnd = scroll.scrollHeight - scroll.scrollTop;
			await press("Show earlier");
			expect(seqs()[0]).toBe(first! - 100);
			expect(scroll.scrollHeight - scroll.scrollTop).toBe(fromEnd);
		}
		expect(seqs()).toEqual(lines.map((item) => item.seq));
		expect(view.el.querySelector<HTMLElement>(".thread-lane > .btn")!.hidden).toBe(true);
	});

	it("leaves no gap after a long time away", async () => {
		const { client, room } = await opened(page({ entries: [] }));
		let upTo = 300;
		client.page.mockImplementation(served(() => lines.slice(0, upTo)) as never);
		await room.refresh();
		upTo = 760;
		await room.refresh();
		await settle();
		const seqs = room.state.entries.map((item) => item.seq);
		expect([seqs[0], seqs.at(-1)]).toEqual([201, 760]);
		expect(seqs).toHaveLength(560);
		expect(room.state.before).toBe(201);
	});

	it("stands still when nothing happens", async () => {
		const shown = page({
			entries: [entry(1), entry(2, { from: IDA })],
			handIns: [{ ...SITE, state: "live" }],
			thread: thread({ now: "rests", needsYou: 0 }),
		});
		const { refresh, view } = await opened(shown);
		const changed: string[] = [];
		const watch = new MutationObserver((records) => {
			for (const { type, attributeName, oldValue, target } of records)
				if (type !== "attributes" || (target as HTMLElement).getAttribute(attributeName!) !== oldValue)
					changed.push(`${type} ${attributeName ?? ""}`);
		});
		watch.observe(view.el, {
			subtree: true,
			childList: true,
			characterData: true,
			attributes: true,
			attributeOldValue: true,
		});
		await refresh(structuredClone(shown));
		await refresh(structuredClone(shown));
		expect(changed).toEqual([]);
		watch.disconnect();
	});

	it("goes back to the company when the thread is not there", async () => {
		const { client, gone, room } = await opened(page());
		client.page.mockRejectedValue(new CloudRpcError("qorpera_read_thread", { message: "No", code: "P0002" }, 404));
		await room.refresh();
		await settle();
		expect(gone).toHaveBeenCalled();
	});

	it("keeps what it has when a read fails, and says so", async () => {
		const { client, room } = await opened(page({ entries: [entry(1)] }));
		client.page.mockRejectedValue(offline());
		await room.refresh();
		await settle();
		expect(text(".thread-log")).toContain("Line 1");
		expect(text(".thread-page-problem")).toBe("This agent could not be read just now. Trying again.");
	});
});

describe("writing in a thread", () => {
	const mine = (seq: number, says: string) => entry(seq, { from: IDA, says, at: back(0) });

	it("shows at once what one writes: sending, sent, and heard when the thread has it", async () => {
		const shown = page({ entries: [entry(1)], heardTo: 1, thread: thread({ now: "working" }) });
		const { client, refresh } = await opened(shown);
		let arrive = (_entry: ThreadEntry) => {};
		client.write.mockImplementation(
			(() =>
				new Promise<ThreadEntry>((resolve) => {
					arrive = resolve;
				})) as never,
		);
		await type("Make the button bigger.");
		expect(text(".thread-word")).toBe("Make the button bigger.Sending");
		expect(document.querySelector<HTMLTextAreaElement>(".thread-input")!.value).toBe("");
		arrive(mine(5, "Make the button bigger."));
		await settle();
		expect(all(".thread-word").map((item) => item.textContent)).toEqual([
			"IdaMake the button bigger.10:00 AM · Sent. It reads this after the step it is in.",
		]);
		await refresh({ ...shown, entries: [entry(1), mine(5, "Make the button bigger.")], heardTo: 5 });
		expect(text(".thread-word")).toBe("IdaMake the button bigger.10:00 AM · Heard");
		await refresh({
			...shown,
			thread: thread({ now: "paused" }),
			entries: [entry(1), mine(5, "Make the button bigger."), mine(6, "And blue.")],
			heardTo: 5,
		});
		expect(all(".thread-word .thread-mark").map((item) => item.textContent)).toEqual([
			"10:00 AM",
			"10:00 AM · Sent. It reads this when it goes on.",
		]);
	});

	it("shows one entry when the page is read before the answer comes", async () => {
		const shown = page({ entries: [entry(1)], heardTo: 1 });
		const { client, refresh } = await opened(shown);
		let arrive = (_entry: ThreadEntry) => {};
		client.write.mockImplementation(
			(() =>
				new Promise<ThreadEntry>((resolve) => {
					arrive = resolve;
				})) as never,
		);
		await type("Hello");
		await refresh({ ...shown, entries: [entry(1), mine(5, "Hello")] });
		expect(all(".thread-word")).toHaveLength(1);
		arrive(mine(5, "Hello"));
		await settle();
		expect(all(".thread-word")).toHaveLength(1);
	});

	it("keeps words while offline, and sends them once: back online, reloaded, or from a second window", async () => {
		const { client, controller, threads } = await opened(page({ entries: [entry(1)] }));
		client.write.mockRejectedValueOnce(refusal("canceling statement due to lock timeout", "55P03", 500));
		client.write.mockRejectedValue(offline());
		await type("Close on Tuesdays");
		await type("And on Christmas Eve");
		expect(all(".thread-word .thread-mark").map((item) => item.textContent)).toEqual([
			"Not sent yet. It is tried again by itself.",
			"Sending",
		]);
		const second = new Threads(client, threads.surfaces, profileA.profileId, controller.signal);
		expect(second.room(THREAD).state.sent.map((word) => word.says)).toEqual([
			"Close on Tuesdays",
			"And on Christmas Eve",
		]);
		client.write.mockClear();
		const written = new Map<string, ThreadEntry>();
		client.write.mockImplementation((async (_thread: string, clientId: string, says: string) => {
			if (!written.has(clientId)) written.set(clientId, mine(10 + written.size, says));
			return written.get(clientId)!;
		}) as never);
		second.room(THREAD).setActive(true);
		window.dispatchEvent(new Event("online"));
		await settle();
		expect([...written.values()].map((item) => item.says)).toEqual(["Close on Tuesdays", "And on Christmas Eve"]);
		expect(all(".thread-word")).toHaveLength(2);
		expect(threads.room(THREAD).state.sent).toEqual([]);
		expect(
			new Threads(client, threads.surfaces, profileA.profileId, controller.signal).room(THREAD).state.sent,
		).toEqual([]);
	});

	it("gives back words that are refused, with the reason", async () => {
		const { client } = await opened(page({ entries: [entry(1)] }));
		client.write.mockRejectedValue(refusal("This thread has ended.", "55000", 500));
		await type("One more thing");
		expect(text(".thread-sent .thread-mark")).toBe("Not sent. This thread has ended.");
		await vi.advanceTimersByTimeAsync(60_000);
		expect(client.write).toHaveBeenCalledOnce();
		await press("Edit it");
		expect(document.querySelector<HTMLTextAreaElement>(".thread-input")!.value).toBe("One more thing");
		expect(all(".thread-sent > *")).toHaveLength(0);
	});

	it("keeps a refused word with its reason over a reload, until somebody throws it away", async () => {
		const { client, controller, threads } = await opened(page({ entries: [entry(1)] }));
		client.write.mockRejectedValue(refusal("This thread has ended.", "55000", 500));
		await type("One more thing");
		const reloaded = () =>
			new Threads(client, threads.surfaces, profileA.profileId, controller.signal).room(THREAD).state.sent;
		expect(reloaded()).toMatchObject([{ says: "One more thing", state: "refused", why: "This thread has ended." }]);
		expect(client.write).toHaveBeenCalledOnce();
		await press("Throw it away");
		expect(all(".thread-sent > *")).toHaveLength(0);
		expect(reloaded()).toEqual([]);
	});

	it("says in one sentence why somebody may not write, and still shows everything", async () => {
		await opened(page({ entries: [entry(1)], mayWrite: false, mayNotWrite: "another_pays" }));
		expect(document.querySelector<HTMLElement>(".thread-write")!.hidden).toBe(true);
		expect(text(".thread-may-not")).toBe("Only the member whose plan pays for this agent can write to it.");
		expect(text(".thread-log")).toContain("Line 1");
		expect(all(".thread-page-more, .thread-goal button")).toHaveLength(0);
	});
});

describe("what needs a person", () => {
	const asked = entry(4, {
		kind: "asked",
		says: "May one book on a Sunday?\n\nFour looked on a Sunday.",
		question: { askId: id(61), options: ["Yes", "No"], answeredBy: null },
	});
	const input = () => document.querySelector<HTMLTextAreaElement>(".thread-input")!;
	const cardButtons = () => all(".thread-yes button").map((item) => item.textContent);
	const head = (card = 0) => all(".thread-yes")[card]!.querySelector("h3")!.textContent;

	it("puts a question with its answers as buttons, and keeps it with the answer", async () => {
		const { client, refresh } = await opened(page({ entries: [entry(1), asked] }));
		expect(text(".thread-ask-text")).toContain("May one book on a Sunday?");
		client.write.mockImplementation((() => new Promise(() => {})) as never);
		await press("Yes");
		expect(client.write.mock.calls[0]).toEqual([THREAD, expect.any(String), "Yes", { answers: id(61) }]);
		expect(document.querySelector(".thread-ask")).toBeNull();
		expect(document.activeElement).toBe(document.querySelector(".thread-scroll"));
		expect(text(".thread-sent .thread-word")).toBe("Answer to: May one book on a Sunday?YesSending");
		const answered = { ...asked, question: { ...asked.question!, answeredBy: 5 } };
		await refresh(page({ entries: [entry(1), answered, entry(5, { from: IDA, says: "Yes" })], heardTo: 5 }));
		expect(text(".thread-log")).toContain("May one book on a Sunday?");
		expect(text(".thread-log .thread-word")).toBe(
			"IdaAnswer to: May one book on a Sunday?YesSaturday 11:05 PM · Heard",
		);
	});

	it("takes an answer in one's own words in the question's own card, and finds a question further up", async () => {
		const { client, room } = await opened(
			page({ entries: [entry(200)], before: 200, thread: thread({ now: "needs_you", needsYou: 1 }) }),
		);
		expect(document.querySelector(".thread-ask")).toBeNull();
		client.page.mockImplementation((async (_thread: string, before?: number) =>
			before === undefined
				? page({ entries: [entry(200)], before: 200, thread: thread({ needsYou: 1, changedAt: back(1) }) })
				: page({ entries: [asked], before: null })) as never);
		await room.refresh();
		await settle();
		await press("Answer in your own words");
		const field = document.querySelector<HTMLTextAreaElement>(".thread-ask textarea")!;
		expect(document.activeElement).toBe(field);
		await press("Send the answer");
		expect(client.write).not.toHaveBeenCalled();
		await press("Cancel");
		expect(document.querySelector(".thread-ask textarea")).toBeNull();
		await press("Answer in your own words");
		field.value = "Only in summer";
		field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		await settle();
		expect(client.write.mock.calls.at(-1)?.slice(2)).toEqual(["Only in summer", { answers: id(61) }]);
	});

	it("never takes what is written in the field below for an answer", async () => {
		const { client } = await opened(page({ entries: [entry(1), asked], handIns: [SITE] }));
		expect(input().placeholder).toBe("Say something. The question stays open.");
		client.write.mockImplementation((async (_thread: string, _client: string, says: string) =>
			entry(900, { from: IDA, says })) as never);
		await type("Make the button bigger");
		expect(client.write.mock.calls.map((call) => call.slice(2))).toEqual([["Make the button bigger", {}]]);
		expect(text(".thread-ask-text")).toContain("May one book on a Sunday?");
	});

	it("opens at the question when things wait for a yes as well, and leads to what waits when asked", async () => {
		const tops = new Map([
			["thread-ask", 100],
			["thread-yes", 900],
			["thread-scroll", 200],
		]);
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			const name = [...tops.keys()].find((item) => this.classList.contains(item));
			return { top: (name && tops.get(name)) ?? 0 } as DOMRect;
		});
		const seen: string[] = [];
		vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function (this: Element, to: number) {
			seen.push(`${this.className} ${to}`);
		});
		const waits = [{ handInId: SITE.handInId, title: SITE.title, before: 0, since: back(20) }];
		const shown = page({
			entries: [entry(1), asked],
			handIns: [SITE, APP],
			thread: thread({ now: "needs_you", waits }),
		});
		const { view } = await opened(shown);
		expect(seen).toContain("thread-scroll -144");
		seen.length = 0;
		tops.set("thread-word", -400);
		await type("Make the button bigger");
		expect(seen).toContain("thread-scroll -644");
		await press("What it has made");
		expect(view.el.dataset.tab).toBe("made");
		await press("See it and answer", ".thread-thing:nth-of-type(2)");
		expect(view.el.dataset.tab).toBe("talk");
		expect(document.activeElement).toBe(all(".thread-yes")[1]);
		document.querySelector<HTMLElement>(".thread-page-state > button")!.click();
		expect(document.activeElement?.className).toBe("thread-ask");
	});

	it("asks for a yes to each of two things, with the picture in the card and what was seen, once", async () => {
		const passed = entry(6, { kind: "passed", from: PLATFORM, says: SITE.title, handInId: SITE.handInId });
		const { surfaces } = await opened(page({ entries: [entry(1), passed], handIns: [SITE, APP] }));
		expect(all(".thread-yes").map((item) => item.getAttribute("aria-label"))).toEqual([
			"Website: May this go live?",
			"App: May this go live?",
		]);
		expect(text(".thread-log")).not.toContain("Another agent tried it");
		expect(
			all(".thread-page").map((item) => item.textContent!.split("I booked Wednesday at ten.").length - 1),
		).toEqual([2]);
		expect(all(".thread-yes .thread-thing-view.is-door")).toHaveLength(2);
		expect(all(".thread-page-made .is-door")).toHaveLength(0);
		await press("Now", ".thread-yes:nth-of-type(2)");
		const panes = all(".thread-yes:nth-of-type(2) .thread-thing-view").map((pane) => pane.hidden);
		expect(panes).toEqual([true, false]);
		await press("Yes, put it live", ".thread-yes:nth-of-type(2)");
		expect(surfaces.answerShownWork.mock.calls.map((call) => call.slice(0, 3))).toEqual([
			[APP.sessionId, { [APP.changeId!]: HEAD }, true],
		]);
	});

	it("leaves the room an answered card no longer fills free below it, so the next card stays where it is", async () => {
		let height = 620;
		const freeWhenMeasured: string[] = [];
		vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
			freeWhenMeasured.push(this.style.getPropertyValue("--thread-yes-free"));
			return height;
		});
		const { client, surfaces } = await opened(page({ handIns: [SITE, APP] }));
		const free = () => all(".thread-yes").map((card) => card.style.getPropertyValue("--thread-yes-free"));
		expect(free()).toEqual(["0px", "0px"]);
		client.page.mockResolvedValueOnce(page({ handIns: [SITE, APP] }));
		client.page.mockResolvedValue(page({ handIns: [APP, { ...SITE, state: "landing", mayDecide: false }] }));
		surfaces.answerShownWork.mockImplementation(async () => {
			height = 500;
			return {} as never;
		});
		await press("Yes, put it live", ".thread-yes:nth-of-type(1)");
		expect(free()).toEqual(["120px", "0px"]);
		expect(freeWhenMeasured).toContain("620px");
	});

	it("opens the version in full size and closes it with Escape", async () => {
		await opened(page({ handIns: [SITE] }));
		await press("Open it in full size");
		const picture = document.querySelector<HTMLElement>(".thread-yes-picture")!;
		expect([picture.classList.contains("is-whole"), document.activeElement?.textContent]).toEqual([true, "Close"]);
		document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		expect(picture.classList.contains("is-whole")).toBe(false);
		expect(document.activeElement?.textContent).toBe("Open it in full size");
	});

	it("says when the page can not be shown in the card", async () => {
		const { surfaces, client, room } = await opened(page({ handIns: [] }));
		surfaces.setPreviewSelection.mockRejectedValue(offline());
		surfaces.getSurfaceWorkspace.mockRejectedValue(offline());
		client.page.mockResolvedValue(page({ handIns: [SITE] }));
		await room.refresh();
		await settle();
		expect(text(".thread-yes-caption")).toBe(
			"There is no picture of this version. The page could not be built for a look. Website, as it is right now",
		);
	});

	it("turns the card into the receipt where it stands, and never lets the next one under the finger", async () => {
		const { client, surfaces, refresh } = await opened(page({ handIns: [SITE, APP] }), { state: "live" });
		const now = (state: ThreadHandIn["state"]) =>
			page({ handIns: [APP, { ...SITE, state, mayDecide: false, changedAt: back(0) }] });
		client.page.mockResolvedValueOnce(page({ handIns: [SITE, APP] }));
		client.page.mockResolvedValue(now("landing"));
		all(".thread-yes button")
			.find((item) => item.textContent === "Yes, put it live")!
			.focus();
		await press("Yes, put it live", ".thread-yes:nth-of-type(1)");
		expect(all(".thread-yes").map((card) => card.dataset.card)).toEqual([SITE.handInId, APP.handInId]);
		expect([head(0), head(1)]).toEqual(["Approved. It goes live now.", "May this go live?"]);
		expect(text(".thread-yes-told")).toBe("You said yes 10:00 AM.");
		expect(all(".thread-yes")[0]!.contains(document.activeElement)).toBe(true);
		await press("Yes, put it live", ".thread-yes:nth-of-type(2)");
		expect(surfaces.answerShownWork).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(1_000);
		client.page.mockResolvedValue(now("live"));
		await refresh();
		expect(head(0)).toBe("Live since 10:00 AM");
		expect(all(".thread-yes")[0]!.querySelector(".thread-yes-state button")!.textContent).toBe("Take it back");
		client.write.mockImplementation((() => new Promise(() => {})) as never);
		await press("Take it back", ".thread-yes-state");
		expect(client.write).not.toHaveBeenCalled();
		await press("Ask the agent to take it back?", ".thread-yes-state");
		expect(client.write).toHaveBeenCalledOnce();
		expect(text(".thread-yes-note")).toBe("Asked to take this back 10:00 AM.");
		client.page.mockResolvedValue(now("waiting"));
		await refresh();
		expect(head(0)).toBe("May this go live?");
	});

	it("says no with a reason, which the agent hears, and keeps the card as the receipt", async () => {
		const { client, surfaces } = await opened(page({ handIns: [SITE] }));
		await press("No");
		expect(surfaces.answerShownWork).not.toHaveBeenCalled();
		await press("Cancel");
		expect(document.activeElement?.textContent).toBe("No");
		await press("No");
		const why = document.querySelector<HTMLTextAreaElement>(".thread-no-why")!;
		expect(document.activeElement).toBe(why);
		why.value = " Tuesdays must be open. ";
		client.page.mockResolvedValueOnce(page({ handIns: [SITE] }));
		client.page.mockResolvedValue(page({ handIns: [{ ...SITE, state: "dropped", mayDecide: false }] }));
		await press("Say no to it");
		expect(surfaces.answerShownWork.mock.calls).toEqual([
			[SITE.sessionId, { [SITE.changeId!]: HEAD }, false, "Tuesdays must be open."],
		]);
		expect([head(), text(".thread-yes-told")]).toEqual(["Not used", "You said no 10:00 AM. It has been told."]);
	});

	it("shows my wish on the card, puts the yes away until the new version is there, and says what came of it", async () => {
		const { client, surfaces, refresh } = await opened(page({ handIns: [SITE] }), { state: "live" });
		client.write.mockImplementation((() => new Promise(() => {})) as never);
		await press("Ask for a change");
		await press("Send", ".thread-yes");
		expect(client.write).not.toHaveBeenCalled();
		document.querySelector<HTMLTextAreaElement>(".thread-no-why")!.value = "15.30 instead of 14.00";
		await press("Send", ".thread-yes");
		expect(client.write.mock.calls[0]?.slice(2)).toEqual(["15.30 instead of 14.00", { handInId: SITE.handInId }]);
		expect(text(".thread-yes-wish")).toBe(
			"Not in this version yet: “15.30 instead of 14.00”The new version is on its way. What you see here is the old one.",
		);
		expect(cardButtons().slice(-3)).toEqual(["Ask for something more", "No", "Put the old one live anyway"]);
		expect(document.activeElement?.textContent).toBe("Ask for something more");
		expect(document.querySelector(".thread-yes .btn-primary")).toBeNull();
		await press("Put the old one live anyway");
		expect(surfaces.answerShownWork).not.toHaveBeenCalled();
		const wish = entry(20, { from: IDA, says: "15.30 instead of 14.00", handInId: SITE.handInId, at: back(3) });
		const made = entry(21, { kind: "handed_in", says: SITE.title, handInId: SITE.handInId, at: back(1) });
		const next = { ...SITE, changeId: id(77), changedAt: back(0) };
		client.write.mockRejectedValue(refusal("no"));
		await refresh(page({ entries: [wish, made], handIns: [next], heardTo: 21 }));
		expect(text(".thread-yes-note")).toBe("New version 10:00 AM, after you asked: “15.30 instead of 14.00”");
		expect(madeAfter(next, [made])).toBeUndefined();
		expect(madeAfter(next, [wish])).toBeUndefined();
	});

	it("says of each wish what came of it, and never calls done what nobody has looked at", async () => {
		const asked = (wish: number, more: Partial<ThreadWishOnCard>): ThreadWishOnCard => ({
			wish,
			by: "Ida",
			at: back(9),
			says: "The button must be green",
			done: true,
			did: "It is green now",
			met: null,
			saw: null,
			stands: "in",
			mayWithdraw: false,
			...more,
		});
		const wishes = [
			asked(1, { met: "met", saw: "it is green" }),
			asked(2, { by: "Anna", met: "unseen", saw: "The letter goes out at night." }),
			asked(3, { done: false, did: "You close on Tuesdays" }),
			asked(4, {}),
			asked(5, { done: null, did: null }),
		];
		const { controller, view } = await opened(page({ handIns: [{ ...SITE, wishes }] }), { state: "live" });
		named(controller);
		view.update();
		expect(text(".thread-yes-note")).toMatch(/^New version /);
		const shown = all(".thread-yes-wishes li").map((item) => [...item.children].map((part) => part.textContent));
		expect(shown.map(([, answer]) => answer)).toEqual([
			"Another agent has looked: it is green.",
			"It can not be seen from outside: The letter goes out at night.",
			"It was not done: You close on Tuesdays.",
			"The agent says: It is green now. Nobody has looked whether it is so.",
			"Nobody has looked whether it is so.",
		]);
		expect(shown.map(([wish]) => wish).slice(0, 2)).toEqual([
			"You asked: “The button must be green”",
			"Anna asked: “The button must be green”",
		]);
		expect(all(".thread-yes-wishes .is-good")).toHaveLength(1);
		const parsed = parseThreadPage({ ...JSON.parse(JSON.stringify(page({ handIns: [{ ...SITE, wishes }] }))) });
		expect(parsed.handIns[0]!.wishes).toEqual(wishes);
		const { wishes: _none, ...older } = SITE;
		expect(
			parseThreadPage({ ...JSON.parse(JSON.stringify(page({ handIns: [older as ThreadHandIn] }))) }).handIns[0]!
				.wishes,
		).toEqual([]);
	});

	const wished = (wish: number, more: Partial<ThreadWishOnCard> = {}): ThreadWishOnCard => ({
		wish,
		by: "Ida",
		at: back(2),
		says: `Wish ${wish}`,
		done: null,
		did: null,
		met: null,
		saw: null,
		stands: "in",
		mayWithdraw: false,
		...more,
	});

	it("keeps the yes away while a wish is not in the version, and lets one take one's own back", async () => {
		const wishes = [
			wished(1, { met: "met", saw: "it is so", mayWithdraw: true }),
			wished(2, { mayWithdraw: true }),
			...[3, 4].map((wish) => wished(wish, { stands: "behind" })),
			wished(5, { stands: "after", mayWithdraw: true }),
			wished(6, { stands: "after", by: "Anna" }),
		];
		const { client, refresh } = await opened(page({ handIns: [{ ...SITE, wishes }] }), { state: "live" });
		expect(all(".thread-yes-wishes li > strong").map((item) => item.textContent)).toEqual([
			"Ida asked: “Wish 1”",
			"Ida asked: “Wish 2”",
		]);
		expect(text(".thread-yes .thread-yes-may")).toBe("Nobody has looked at 2 more wishes yet.");
		expect(all(".thread-yes-wish strong").map((item) => item.textContent)).toEqual([
			"Not in this version yet: “Wish 5”",
			"Not in this version yet: “Wish 6”",
		]);
		expect(document.querySelector(".thread-yes-acts .btn-primary")).toBeNull();
		expect(cardButtons().filter((label) => label === "Take the wish back")).toHaveLength(2);
		await press("Take the wish back", ".thread-yes-wish");
		expect(client.withdraw).not.toHaveBeenCalled();
		await press("Take back what you asked for?", ".thread-yes-wish");
		expect(client.withdraw).toHaveBeenCalledExactlyOnceWith(THREAD, 5);
		await refresh(page({ handIns: [{ ...SITE, wishes: wishes.slice(0, 2) }] }));
		expect([text(".thread-yes-wish"), document.querySelector(".thread-yes-acts .btn-primary")?.textContent]).toEqual([
			null,
			"Yes, put it live",
		]);
	});

	it("says why a wish can not be taken back any more", async () => {
		const wishes = [wished(5, { stands: "after", mayWithdraw: true })];
		const { client } = await opened(page({ handIns: [{ ...SITE, wishes }] }), { state: "live" });
		client.withdraw.mockRejectedValueOnce(refusal("no", "55000"));
		await press("Take the wish back", ".thread-yes-wish");
		await press("Take back what you asked for?", ".thread-yes-wish");
		expect(text(".thread-yes-problem")).toBe("The version that answered it has had its yes or no already.");
	});

	it("shows in the talk what was taken back, and keeps what is still open on the receipt", async () => {
		const about = { handInId: SITE.handInId };
		const entries = [
			entry(1, { ...about, kind: "handed_in", from: SELF, says: SITE.title }),
			entry(2, { ...about, from: IDA, says: "Make it blue" }),
			entry(3, { ...about, from: IDA, says: "Make it round" }),
			entry(4, { ...about, from: IDA, says: "I take back what I asked for here", withdraws: 2 }),
		];
		const wishes = [wished(3, { says: "Make it round", stands: "after" })];
		const waiting = { ...SITE, wishes, changedAt: back(9_000) };
		const { client, refresh } = await opened(page({ entries, handIns: [waiting] }), { state: "live" });
		const log = text(".thread-log") ?? "";
		expect([
			log.includes("Ida took this back: “Make it blue”"),
			log.includes("Taken back"),
			log.includes("I take back"),
		]).toEqual([true, true, false]);
		expect(text(".thread-yes-wish")).toContain("Make it round");
		expect(text(".thread-yes-wish")).not.toContain("Make it blue");
		await press("Put the old one live anyway");
		const landed = entry(5, { ...about, kind: "landed", from: SELF, says: SITE.title });
		const after = page({
			entries: [...entries, landed],
			handIns: [{ ...waiting, wishes: [], state: "landed", mayDecide: false }],
		});
		client.page.mockResolvedValueOnce(page({ entries, handIns: [waiting] }));
		client.page.mockResolvedValue(after);
		await press("The old one, without what you asked for?");
		await refresh(after);
		expect(text(".thread-yes")).toContain("Still open, for a later version: “Make it round”");
		expect(text(".thread-yes")).not.toContain("Make it blue");
	});

	it("says in one's own language that a word to everybody no longer holds", async () => {
		const word = { wordId: id(70) };
		const says = 'What I said to all of you on 1 Jan 20:36 UTC does not hold any more: "We close on Tuesdays"';
		const over = entry(2, { from: IDA, says, standing: { ...word, over: true } });
		const first = entry(1, { from: IDA, says: "We close on Tuesdays", standing: { ...word, over: false } });
		const { view } = await opened(page({ entries: [first, over] }));
		expect([text(".thread-word p"), text(".thread-event span")]).toEqual([
			"We close on Tuesdays",
			"It no longer holds for anybody: “We close on Tuesdays”",
		]);
		view.el.remove();
		await opened(page({ entries: [over] }));
		expect(text(".thread-event span")).toBe("A word to everybody no longer holds");
	});

	describe("with something newer in the middle of an answer", () => {
		const NEXT = {
			...SITE,
			changeId: id(77),
			title: "Second version",
			summary: "It is green.",
			holds: [],
			changedAt: back(0),
		};
		const NEXT_HEAD = "e".repeat(40);
		const held = (headSha: string, title: string) => ({
			headSha: headSha.repeat(40),
			title,
			saw: "Seen.",
			at: back(9),
		});
		const first = { ...SITE, holds: [held("1", "Prices"), held("2", SITE.title)] };
		const next = { ...NEXT, holds: [held("1", "Prices"), held("4", "A map"), held("5", NEXT.title)] };
		async function began(handIn: ThreadHandIn, newer: ThreadHandIn) {
			const open: Record<string, { id: string; headSha: string }[]> = {
				[SITE.sessionId!]: [{ id: SITE.changeId!, headSha: HEAD }],
			};
			const made = await opened(page({ handIns: [handIn] }), { open, state: "live" });
			const arrives = async () => {
				open[SITE.sessionId!] = [{ id: newer.changeId!, headSha: NEXT_HEAD }];
				await made.refresh(page({ handIns: [newer] }));
			};
			return { ...made, arrives };
		}
		const titles = () => all(".thread-yes-change > strong").map((item) => item.textContent);
		const submit = () => document.querySelector<HTMLButtonElement>('.thread-no [type="submit"]')!;
		const words = () => document.querySelector<HTMLTextAreaElement>(".thread-no-why")!;
		const newer = () => text(".thread-yes-newer");
		const pick = (index: number, label: string) =>
			[...all(".thread-yes-pick")[index]!.querySelectorAll("button")]
				.find((item) => item.textContent === label)!
				.click();

		it("keeps what one marked against what it shows, and starts the marks again with the new version", async () => {
			const { client, surfaces, arrives } = await began(first, next);
			pick(0, "Not good");
			pick(1, "Not good");
			words().value = "Too small";
			expect(document.querySelector(".thread-yes-covers")).toBeNull();
			await arrives();
			expect([titles(), newer(), submit().disabled]).toEqual([
				["Prices", SITE.title],
				"Something newer has come.See it",
				true,
			]);
			submit().click();
			expect(client.refuse).not.toHaveBeenCalled();
			await press("See it");
			expect([titles(), newer(), submit()]).toEqual([["Prices", "A map", NEXT.title], null, null]);
			pick(2, "Not good");
			expect(words().value).toBe("Too small");
			await press(`Send back without “${NEXT.title}”`);
			expect(client.refuse).toHaveBeenCalledExactlyOnceWith(
				SITE.handInId,
				{ [NEXT.changeId]: NEXT_HEAD },
				["1".repeat(40), "4".repeat(40)],
				"Too small",
			);
			expect(surfaces.answerShownWork).not.toHaveBeenCalled();
		});

		it("holds a no until one has looked, and keeps the words", async () => {
			const { surfaces, arrives } = await began(SITE, NEXT);
			await press("No");
			words().value = "Too loud";
			await arrives();
			expect([titles(), submit().disabled, words().value]).toEqual([[SITE.title], true, "Too loud"]);
			submit().click();
			expect(surfaces.answerShownWork).not.toHaveBeenCalled();
			await press("See it");
			expect([titles(), submit().disabled, words().value]).toEqual([[NEXT.title], false, "Too loud"]);
			await press("Say no to it");
			expect(surfaces.answerShownWork.mock.calls).toEqual([
				[SITE.sessionId, { [NEXT.changeId]: NEXT_HEAD }, false, "Too loud"],
			]);
		});

		it("sends a wish only about the version one looked at, also when the page did not know of the newer one", async () => {
			const { client, arrives } = await began(SITE, NEXT);
			await press("Ask for a change");
			words().value = "Make it green";
			client.page.mockResolvedValue(page({ handIns: [NEXT] }));
			await press("Send", ".thread-yes");
			expect(client.write).not.toHaveBeenCalled();
			expect([words().value, titles(), newer()]).toEqual([
				"Make it green",
				[SITE.title],
				"Something newer has come.See it",
			]);
			expect(text(".thread-yes-problem")).toContain("It has changed since you looked.");
			await arrives();
			await press("See it");
			client.write.mockImplementation((() => new Promise(() => {})) as never);
			await press("Send", ".thread-yes");
			expect(client.write.mock.calls[0]?.slice(2)).toEqual(["Make it green", { handInId: SITE.handInId }]);
			expect(words()).toBeNull();
		});

		it("never lets a yes fall on a version that came under the finger", async () => {
			const { surfaces, arrives } = await began(SITE, NEXT);
			const yes = () => document.querySelector<HTMLButtonElement>(".thread-yes-acts .btn-primary")!;
			yes().dispatchEvent(new Event("pointerdown", { bubbles: true }));
			await arrives();
			expect([titles(), yes().disabled]).toEqual([[SITE.title], true]);
			window.dispatchEvent(new Event("pointerup"));
			yes().click();
			await settle();
			expect(surfaces.answerShownWork).not.toHaveBeenCalled();
			expect([titles(), yes().disabled, text(".thread-yes-acts > p")]).toEqual([
				[NEXT.title],
				true,
				"It has just changed. Look at it once more.",
			]);
			await vi.advanceTimersByTimeAsync(2_000);
			await press("Yes, put it live");
			expect(surfaces.answerShownWork.mock.calls.map((call) => call.slice(0, 3))).toEqual([
				[SITE.sessionId, { [NEXT.changeId]: NEXT_HEAD }, true],
			]);
		});

		it("says who has answered meanwhile, and shows the receipt once one has looked", async () => {
			const { controller, refresh } = await began(SITE, NEXT);
			named(controller);
			await press("No");
			words().value = "Too loud";
			const answered = { yes: true, byUserId: id(900), at: back(0) };
			await refresh(page({ handIns: [{ ...SITE, state: "live", mayDecide: false, answered, changedAt: back(0) }] }));
			expect([titles(), newer(), submit().disabled]).toEqual([
				[SITE.title],
				"Anna answered meanwhile: yes, 10:00 AM.See it",
				true,
			]);
			await press("See it");
			expect([text(".thread-yes h3"), text(".thread-yes-told")]).toEqual([
				"Live since 10:00 AM",
				expect.stringContaining("Anna answered meanwhile: yes"),
			]);
		});

		it("says no where a colleague said no meanwhile", async () => {
			const { controller, refresh } = await began(SITE, NEXT);
			named(controller);
			await press("No");
			const answered = { yes: false, byUserId: id(900), at: back(0) };
			await refresh(
				page({ handIns: [{ ...SITE, state: "dropped", mayDecide: false, answered, changedAt: back(0) }] }),
			);
			expect(newer()).toBe("Anna answered meanwhile: no, 10:00 AM.See it");
		});

		it("says du where one has answered elsewhere meanwhile", async () => {
			onTestFinished(() => void setLanguagePreference("en"));
			setLanguagePreference("da");
			const { controller, refresh } = await began(SITE, NEXT);
			named(controller);
			await press("Nej");
			const answered = { yes: false, byUserId: userA.id, at: back(0) };
			await refresh(
				page({ handIns: [{ ...SITE, state: "dropped", mayDecide: false, answered, changedAt: back(0) }] }),
			);
			expect(newer()).toMatch(/^Du har svaret imens: nej, /);
		});

		it("says that it no longer waits when the work is gone, and keeps no form open", async () => {
			const { refresh } = await began(SITE, NEXT);
			await press("No");
			await refresh(page({ handIns: [] }));
			expect([titles(), newer(), submit().disabled]).toEqual([[SITE.title], "It no longer waits.See it", true]);
			await press("See it");
			expect(document.querySelector(".thread-yes")).toBeNull();
		});

		it("keeps the rule for the version after the next, while the form is open", async () => {
			const { refresh, arrives } = await began(SITE, NEXT);
			await press("No");
			await arrives();
			await press("See it");
			await refresh(
				page({
					handIns: [
						{ ...NEXT, changeId: id(79), title: "Third version", changedAt: new Date(NOW + 1_000).toISOString() },
					],
				}),
			);
			expect([titles(), newer(), submit().disabled]).toEqual([
				[NEXT.title],
				"Something newer has come.See it",
				true,
			]);
		});
	});

	it("has no yes as long as the picture is being built, and then a way on if none came", async () => {
		const { surfaces, client, room } = await opened(page({ handIns: [] }), { state: "live" });
		surfaces.setPreviewSelection.mockImplementation((() => new Promise(() => {})) as never);
		client.page.mockResolvedValue(page({ handIns: [SITE] }));
		await room.refresh();
		await settle();
		const acts = () => all(".thread-yes-acts button").map((item) => item.textContent);
		const held = () => [
			(all(".thread-yes-acts button")[0] as HTMLButtonElement).disabled,
			text(".thread-yes-acts > p"),
		];
		const comes = "The picture is on its way. You can say yes once you have seen it.";
		expect([acts()[0], held()]).toEqual(["Yes, put it live", [true, comes]]);
		expect(text(".thread-yes-caption")).toContain("Being built, it takes a few minutes.");
		await vi.advanceTimersByTimeAsync(9 * 60_000);
		expect(held()).toEqual([true, comes]);
		await vi.advanceTimersByTimeAsync(61_000);
		expect(acts()).toEqual(["Open it again", "Ask for a change", "No"]);
		expect(text(".thread-yes-note")).toBe("There is no picture of this version, so there is no yes to it yet.");
	});

	it("offers the old one anyway only once it can be seen", async () => {
		const wishes: ThreadWishOnCard[] = [
			{ ...PAGE.handIns[0]!.wishes[0]!, stands: "after", says: "Blue, please" } as ThreadWishOnCard,
		];
		const acts = () => all(".thread-yes-acts button").map((item) => item.textContent);
		const seen = await opened(page({ handIns: [{ ...SITE, wishes }] }), { state: "live" });
		expect(acts()).toContain("Put the old one live anyway");
		seen.view.el.remove();
		await opened(page({ handIns: [{ ...SITE, wishes }] }), {
			state: "live",
			prepare: (fake) => fake.setPreviewSelection.mockImplementation((() => new Promise(() => {})) as never),
		});
		expect(acts()).not.toContain("Put the old one live anyway");
		expect(text(".thread-yes-acts > p")).toContain("The picture is on its way.");
	});

	describe("waits for nothing without an end", () => {
		const acts = () => all(".thread-yes-acts button").map((item) => item.textContent);
		const hold = () => text(".thread-yes-acts > .thread-yes-may");
		const never = (() => new Promise(() => {})) as never;

		it("says of a version without its change what is wrong, and never that a picture is on its way", async () => {
			const { surfaces } = await opened(page({ handIns: [{ ...SITE, changeId: null }] }), { state: "live" });
			expect(hold()).toBe("Its change is not there, so it can be neither shown nor answered. Ask for it again.");
			expect(acts()).toEqual(["Yes, put it live", "Ask for a change", "No"]);
			expect(surfaces.setPreviewSelection).not.toHaveBeenCalled();
		});

		it("lets the next card ask when the one before it never hears back", async () => {
			const second = { ...SITE, handInId: id(620), sessionId: id(621), changeId: id(622), title: "Hours" };
			const { surfaces } = await opened(page({ handIns: [SITE, second] }), {
				state: "live",
				open: { ...shownOnly, [second.sessionId]: [{ id: second.changeId, headSha: HEAD }] },
				prepare: (fake) => fake.setPreviewSelection.mockImplementationOnce(never),
			});
			expect(surfaces.setPreviewSelection).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(65_000);
			await settle();
			expect(surfaces.setPreviewSelection.mock.calls.map(([, one]) => one.toggledChangeIds)).toEqual([
				[SITE.changeId],
				[second.changeId],
			]);
		});

		it("says after a minute that the app could not be read, and reads it again", async () => {
			const open = await opened(page({ handIns: [] }), { state: "live" });
			const store = surfacesOf(open.controller)!;
			const surfaces = store.state.surfaces;
			store.store.set({ surfaces: [] });
			await open.refresh(page({ handIns: [SITE] }));
			expect(hold()).toBe("The picture is on its way. You can say yes once you have seen it.");
			await vi.advanceTimersByTimeAsync(61_000);
			expect(text(".thread-yes-note")).toBe(
				`${SITE.thing.title} could not be read, so this can not be answered yet.`,
			);
			const again = vi.spyOn(store, "refreshSurfaces").mockImplementation(async () => {
				store.store.set({ surfaces });
			});
			await press("Try again");
			expect(again).toHaveBeenCalledOnce();
			await settle();
			expect(acts()[0]).toBe("Yes, put it live");
		});

		it("opens the card again when a press never hears back, and says so", async () => {
			const { surfaces } = await opened(page({ handIns: [SITE] }), { state: "live" });
			surfaces.answerShownWork.mockImplementationOnce(never);
			await press("Yes, put it live");
			await vi.advanceTimersByTimeAsync(59_000);
			expect(text(".thread-yes-problem")).toBeNull();
			await vi.advanceTimersByTimeAsync(3_000);
			await settle();
			expect(text(".thread-yes-problem")).toBe(
				"No answer came within a minute. Look whether it went through before you try again.",
			);
			expect((all(".thread-yes-acts button")[0] as HTMLButtonElement).disabled).toBe(false);
		});
	});

	it("lets the yes stand where there is nothing to look at, and says so", async () => {
		await opened(page({ handIns: [SITE] }), {
			website: { archetype: "studio", sourceKind: "folder", liveUrl: null },
		});
		expect(all(".thread-yes-may").map((item) => item.textContent)).toContain(
			"There is nothing to look at in this one.",
		);
		expect((all(".thread-yes-acts button")[0] as HTMLButtonElement).disabled).toBe(false);
	});

	describe("opens exactly what its yes puts live", () => {
		type Fake = ReturnType<typeof fakeSurfaces>;
		const yes = () =>
			all(".thread-yes-acts button").find((item) => /^Yes/.test(item.textContent ?? "")) as
				| HTMLButtonElement
				| undefined;
		const door = () => document.querySelector(".thread-yes .thread-thing-view.is-door:not([hidden])") !== null;
		const reads = (surfaces: Fake, change: (space: SurfaceWorkspace) => object) => {
			const real = surfaces.getSurfaceWorkspace.getMockImplementation()!;
			surfaces.getSurfaceWorkspace.mockImplementation(async (surfaceId: string) => {
				const space = await real(surfaceId);
				return { ...space, ...change(space) } as SurfaceWorkspace;
			});
		};
		const primary = (space: SurfaceWorkspace, change: object) => ({
			previewState: { ...space.previewState, primary: { ...space.previewState.primary, ...change } },
		});
		const asked = (surfaces: Fake) => surfaces.setPreviewSelection.mock.calls.map(([, one]) => one.toggledChangeIds);

		it("and never a mix somebody chose in another window: it asks anew for this one alone", async () => {
			let mixed = true;
			const { surfaces } = await opened(page({ handIns: [SITE] }), {
				state: "live",
				prepare: (fake) => {
					const real = fake.setPreviewSelection.getMockImplementation()!;
					fake.setPreviewSelection.mockImplementationOnce(async (surfaceId, selection) => {
						const state = await real(surfaceId, selection);
						return { ...state, primary: { ...state.primary, status: "building", previewId: null } };
					});
					reads(fake, (space) =>
						mixed ? primary(space, { toggledChangeIds: [SITE.changeId!, APP.changeId!] }) : {},
					);
				},
			});
			expect([door(), yes()!.disabled]).toEqual([false, true]);
			expect(text(".thread-yes-caption")).toContain("Being built, it takes a few minutes.");
			mixed = false;
			await vi.advanceTimersByTimeAsync(4_000);
			await settle();
			expect(asked(surfaces)).toEqual([[SITE.changeId]]);
			expect([door(), yes()!.disabled]).toEqual([true, false]);
		});

		it("asks for it again when the other window's choice stays", async () => {
			const { surfaces } = await opened(page({ handIns: [SITE] }), {
				state: "live",
				prepare: (fake) => {
					const real = fake.setPreviewSelection.getMockImplementation()!;
					fake.setPreviewSelection.mockImplementationOnce(async (surfaceId, selection) => {
						const state = await real(surfaceId, selection);
						return { ...state, primary: { ...state.primary, status: "building", previewId: null } };
					});
					reads(fake, (space) => primary(space, { toggledChangeIds: [APP.changeId!] }));
				},
			});
			expect(door()).toBe(false);
			await vi.advanceTimersByTimeAsync(4_000);
			await settle();
			expect(asked(surfaces)).toEqual([[SITE.changeId], [SITE.changeId]]);
			expect(door()).toBe(true);
		});

		it("and lets two cards of one app ask one after the other, so that neither throws the other's away", async () => {
			const second = { ...SITE, handInId: id(620), sessionId: id(621), changeId: id(622), title: "Hours" };
			let begun = false;
			const { surfaces } = await opened(page({ handIns: [SITE, second] }), {
				state: "live",
				open: { ...shownOnly, [second.sessionId]: [{ id: second.changeId, headSha: HEAD }] },
				prepare: (fake) => {
					const real = fake.setPreviewSelection.getMockImplementation()!;
					fake.setPreviewSelection.mockImplementation(async (surfaceId, selection) => {
						const state = await real(surfaceId, selection);
						return begun
							? state
							: { ...state, primary: { ...state.primary, status: "composing", previewId: null } };
					});
					reads(fake, (space) => (begun ? {} : primary(space, { status: "composing", previewId: null })));
				},
			});
			expect(asked(surfaces)).toEqual([[SITE.changeId]]);
			begun = true;
			await vi.advanceTimersByTimeAsync(4_000);
			await settle();
			expect(asked(surfaces)).toEqual([[SITE.changeId], [second.changeId]]);
		});

		it("and asks anew, without a yes meanwhile, when the app has moved since", async () => {
			const head = { now: "1".repeat(40) };
			const { surfaces, controller } = await opened(page({ handIns: [SITE] }), {
				state: "live",
				website: { liveHeadSha: head.now },
				prepare: (fake) => reads(fake, (space) => ({ surface: { ...space.surface, liveHeadSha: head.now } })),
			});
			expect([asked(surfaces).length, door(), yes()!.disabled]).toEqual([1, true, false]);
			await vi.advanceTimersByTimeAsync(61_000);
			head.now = "2".repeat(40);
			let answer = (): void => undefined;
			const real = surfaces.setPreviewSelection.getMockImplementation()!;
			surfaces.setPreviewSelection.mockImplementationOnce(async (surfaceId, selection) => {
				await new Promise<void>((done) => {
					answer = done;
				});
				return real(surfaceId, selection);
			});
			const store = surfacesOf(controller)!;
			store.store.set({
				surfaces: store.state.surfaces.map((item) =>
					item.id === SITE.thing.surfaceId ? { ...item, liveHeadSha: head.now } : item,
				),
			});
			await settle();
			expect([asked(surfaces).length, door(), yes()!.disabled]).toEqual([2, false, true]);
			answer();
			await settle();
			expect([door(), yes()!.disabled]).toEqual([true, false]);
			expect(asked(surfaces)).toHaveLength(2);
		});

		it("and takes no yes to a picture of an app that has moved unseen: it says so and looks anew", async () => {
			const head = { now: "1".repeat(40) };
			const { surfaces } = await opened(page({ handIns: [SITE] }), {
				state: "live",
				website: { liveHeadSha: head.now },
				prepare: (fake) => reads(fake, (space) => ({ surface: { ...space.surface, liveHeadSha: head.now } })),
			});
			head.now = "2".repeat(40);
			await press("Yes, put it live");
			expect(surfaces.answerShownWork).not.toHaveBeenCalled();
			expect(text(".thread-yes-problem")).toBe(
				"It has changed since you looked. Look at it again before you answer.",
			);
			expect([asked(surfaces).length, door()]).toEqual([2, true]);
			await vi.advanceTimersByTimeAsync(2_000);
			await press("Yes, put it live");
			expect(surfaces.answerShownWork).toHaveBeenCalledOnce();
		});

		it("and looks at the page's own copy where the company hosts it elsewhere, and takes a no all the same", async () => {
			const website = { commitSha: "1".repeat(40) };
			const { surfaces } = await opened(page({ handIns: [SITE] }), {
				state: "live",
				prepare: (fake) =>
					reads(fake, (space) => ({ previewState: { ...space.previewState, website: { ...website } } })),
			});
			website.commitSha = "2".repeat(40);
			await press("Yes, put it live");
			expect(surfaces.answerShownWork).not.toHaveBeenCalled();
			website.commitSha = "3".repeat(40);
			await vi.advanceTimersByTimeAsync(2_000);
			await press("No");
			document.querySelector<HTMLButtonElement>('.thread-no [type="submit"]')!.click();
			await settle();
			expect(surfaces.answerShownWork).toHaveBeenCalledOnce();
		});

		describe("and one that builds on another waiting change", () => {
			const other = id(640);
			const stands = (paths: readonly string[], base: object = {}) => ({
				state: "live",
				prepare: (fake: Fake) =>
					reads(fake, (space) => ({
						activeSessions: [
							...space.activeSessions.map((one) => ({
								...one,
								changes: one.changes.map((change) => ({
									...change,
									affectedPaths: ["src/a.ts"],
									previewBaseChangeIds: [other],
								})),
							})),
							{
								id: id(641),
								title: "Opening hours",
								state: "ready",
								changes: [{ id: other, status: "staged", affectedPaths: paths }],
								...base,
							},
						],
					})),
			});
			const hold = () => text(".thread-yes-acts > .thread-yes-may");

			it("starts nothing by being looked at, has no yes, and says which one comes first", async () => {
				const { surfaces } = await opened(page({ handIns: [SITE] }), stands(["src/a.ts"]));
				expect(surfaces.setPreviewSelection).not.toHaveBeenCalled();
				expect(hold()).toBe("It builds on another change. Say yes to “Opening hours” first.");
				expect(yes()!.disabled).toBe(true);
			});

			it.each([
				["twenty seconds later", async () => void (await vi.advanceTimersByTimeAsync(20_000))],
				[
					"as soon as something else on the page changes",
					async (open: Awaited<ReturnType<typeof opened>>) =>
						open.refresh(page({ handIns: [SITE, { ...APP, state: "dropped", mayDecide: false }] })),
				],
			])("is shown once the other one is gone, without anybody loading the page anew: %s", async (_when, later) => {
				const base = { state: "ready" };
				const open = await opened(page({ handIns: [SITE] }), stands(["src/a.ts"], base));
				expect(hold()).toContain("Say yes to “Opening hours” first.");
				Object.assign(base, { changes: [{ id: other, status: "discarded", affectedPaths: ["src/a.ts"] }] });
				const real = open.surfaces.getSurfaceWorkspace.getMockImplementation()!;
				open.surfaces.getSurfaceWorkspace.mockImplementation(async (surfaceId: string) => {
					const space = await real(surfaceId);
					return {
						...space,
						activeSessions: space.activeSessions.filter((one) => one.id !== id(641)),
					} as SurfaceWorkspace;
				});
				await later(open as never);
				await settle();
				expect(asked(open.surfaces)).toEqual([[SITE.changeId]]);
				expect([door(), yes()!.disabled, hold()]).toEqual([true, false, null]);
			});

			it("is shown alone where the two share no file, or the other one is being put in", async () => {
				const apart = await opened(page({ handIns: [SITE] }), stands(["src/b.ts"]));
				expect([asked(apart.surfaces), hold()]).toEqual([[[SITE.changeId]], null]);
				document.body.replaceChildren();
				const landing = { changes: [{ id: other, status: "merging", affectedPaths: ["src/a.ts"] }] };
				const going = await opened(page({ handIns: [SITE] }), stands(["src/a.ts"], landing));
				expect([asked(going.surfaces), hold()]).toEqual([[[SITE.changeId]], null]);
			});

			it.each([
				["at work", { state: "running" }, "It can be seen once “Opening hours” is finished."],
				[
					"being checked",
					{ state: "needs_input", approvalBlock: "verification" },
					"It can be seen once “Opening hours” is finished.",
				],
				[
					"asking",
					{ state: "needs_input", question: { text: "Blue?", options: [] } },
					"Answer what “Opening hours” asks first.",
				],
				["failed", { state: "failed" }, "“Opening hours” has to be fixed first."],
				[
					"no longer fitting",
					{ clashes: [{ sessionId: null, title: null }] },
					"“Opening hours” has to be fixed first.",
				],
				[
					"waiting for something else",
					{ state: "needs_input" },
					"It cannot be seen yet, because of “Opening hours”.",
				],
			])("says what the other one needs first: %s", async (_state, base, line) => {
				await opened(page({ handIns: [SITE] }), stands(["src/a.ts"], base));
				expect(hold()).toBe(`It builds on another change. ${line}`);
			});
		});

		it("and names what goes along where a person publishes, and nothing where a yes puts it live", async () => {
			const landed = (space: SurfaceWorkspace) => ({
				recentHistory: [
					{ id: id(700), changes: [{ id: id(701), title: "Opening hours", status: "merged", publishedAt: null }] },
					{ id: id(702), changes: [{ id: id(703), title: "Old one", status: "merged", publishedAt: back(90) }] },
				] as unknown as SurfaceWorkspace["recentHistory"],
				surface: space.surface,
			});
			const says = () => all(".thread-yes-may").map((item) => item.textContent);
			const line = "Together with: Opening hours, which already has a yes.";
			const byHand = await opened(page({ handIns: [SITE] }), {
				state: "live",
				website: { autoPublish: false },
				prepare: (fake) => reads(fake, landed),
			});
			expect(says()).toContain(line);
			byHand.view.el.remove();
			await opened(page({ handIns: [SITE] }), { state: "live", prepare: (fake) => reads(fake, landed) });
			expect(says()).not.toContain(line);
		});
	});

	describe("what nobody has been able to open", () => {
		const stuck = (kind: NonNullable<ThreadHandIn["cannotOpen"]>["kind"], saw?: string): ThreadHandIn => ({
			...SITE,
			cannotOpen: { kind, since: back(5), ...(saw ? { saw } : {}) },
		});

		it("has no yes, says why, and can be opened again and turned down", async () => {
			const { surfaces, now, refresh } = await opened(page({ handIns: [stuck("our_server")] }), {
				state: "live",
			});
			expect(all(".thread-yes-acts button").map((item) => item.textContent)).toEqual([
				"Open it again",
				"Ask for a change",
				"No",
			]);
			expect(text(".thread-yes-note")).toBe(
				"Nobody has been able to open this, so nobody can say yes to it yet. Our own server could not start it. That is not the work's fault. Try again in a while.",
			);
			expect(surfaces.setPreviewSelection).not.toHaveBeenCalled();
			let answer = (): void => undefined;
			const real = surfaces.setPreviewSelection.getMockImplementation()!;
			surfaces.setPreviewSelection.mockImplementationOnce(async (surfaceId, selection) => {
				await new Promise<void>((done) => {
					answer = done;
				});
				return real(surfaceId, selection);
			});
			await press("Open it again");
			const yes = () => all(".thread-yes-acts button")[0] as HTMLButtonElement;
			expect([yes().textContent, yes().disabled, text(".thread-yes-note")]).toEqual([
				"Yes, put it live",
				true,
				null,
			]);
			now.page = page({ handIns: [SITE] });
			answer();
			await settle();
			expect([yes().textContent, yes().disabled]).toEqual(["Yes, put it live", false]);
			expect(surfaces.setPreviewSelection).toHaveBeenCalledOnce();
			await refresh(page({ handIns: [stuck("no_hours")] }));
			expect(text(".thread-yes-note")).toContain("The company has no computer hours left");
			expect(all(".thread-yes-acts button").some((item) => /^Yes/.test(item.textContent ?? ""))).toBe(false);
		});

		it("says so again when it could not be opened this time either", async () => {
			const { surfaces } = await opened(page({ handIns: [stuck("no_machine")] }), {
				state: "live",
				prepare: (fake) => {
					const real = fake.getSurfaceWorkspace.getMockImplementation()!;
					fake.getSurfaceWorkspace.mockImplementation(async (surfaceId: string) => {
						const space = await real(surfaceId);
						const primary = { ...space.previewState.primary, status: "failed" as const, previewId: null };
						return { ...space, previewState: { ...space.previewState, primary } };
					});
				},
			});
			await press("Open it again");
			expect(surfaces.setPreviewSelection).toHaveBeenCalledOnce();
			expect(text(".thread-yes-note")).toContain("No machine could be had for it.");
			expect(text(".thread-yes-acts button")).toBe("Open it again");
		});

		it.each([
			["working", {}, "", true],
			["next", {}, "", true],
			["waits_for_place", {}, "", true],
			["being_tried", {}, "", true],
			["rests", {}, "Its agent rests, and goes on with it afterwards.", false],
			["needs_you", {}, "Its agent waits for an answer first.", false],
			["back", { whyCode: "back_not_starting", needsYou: 1 }, "Its agent waits for a word from you.", false],
			["back", { whyCode: "back_not_starting", needsYou: 0 }, "Its agent waits for a word from Ada.", false],
			["back", { whyCode: "back_stuck", needsYou: 1 }, "Nobody is at it just now.", false],
			["stopping", {}, "Nobody is at it just now.", false],
			["stopped", {}, "Nobody is at it just now.", false],
			["paused", {}, "Nobody is at it just now.", false],
			["ended", {}, "Nobody is at it just now.", false],
		] as const)("says that a piece is being mended only while somebody is at it: %s %o", (now, more, idle, mends) => {
			const thread = { ...PAGE.thread, whyCode: null, needsYou: 0, startedBy: "Ada", now, ...more };
			const facts = { hasAddress: true } as never;
			const stopped = { ...stuck("does_not_start"), state: "sent_back" as const };
			const back = { ...SITE, state: "sent_back" as const };
			const moved = { ...PAGE.entries[0]!, kind: "moved", handInId: back.handInId, about: { title: "Prices" } };
			const look = entryLook(moved as ThreadEntry, { thread, handIns: [back] }, new Set());
			expect([
				resultState(stopped, facts, thread),
				resultState(back, facts, thread),
				noLongerFitted(thread),
			]).toEqual(
				mends
					? [
							"It does not start, and its agent is at it again",
							"Is being mended",
							"It no longer fitted. The agent is mending it.",
						]
					: [`It does not start. ${idle}`, `It came back. ${idle}`, `It no longer fitted. ${idle}`],
			);
			expect(look).toEqual({
				as: "event",
				says: `Prices no longer fits what is live. ${mends ? "The agent is mending it." : idle}`,
			});
		});

		it("says under what an agent made that it waits for a word, once three versions did not start", async () => {
			const thread = { ...PAGE.thread, now: "back" as const, whyCode: "back_not_starting", needsYou: 1, asks: null };
			await opened(page({ thread, handIns: [{ ...stuck("does_not_start"), state: "sent_back" }] }), {
				state: "live",
			});
			expect(text(".thread-thing li")).toContain("It does not start. Its agent waits for a word from you.");
			expect(text(".thread-thing li")).not.toContain("at it again");
		});

		it("offers no old version anyway, and says of one that went back that it does not start", async () => {
			expect(resultState({ ...stuck("does_not_start"), state: "sent_back" }, { hasAddress: true } as never)).toBe(
				"It does not start, and its agent is at it again",
			);
			expect(resultState({ ...SITE, state: "sent_back" }, { hasAddress: true } as never)).toBe("Is being mended");
			const saw = "Nothing answered on the app's address within the time.";
			await opened(page({ handIns: [{ ...stuck("does_not_start", saw), state: "sent_back" }] }), { state: "live" });
			expect(text(".thread-thing li")).toContain(saw);
			const wishes: ThreadWishOnCard[] = [
				{ ...PAGE.handIns[0]!.wishes[0]!, stands: "after", says: "Blue, please" } as ThreadWishOnCard,
			];
			document.body.replaceChildren();
			await opened(page({ handIns: [{ ...stuck("unknown"), wishes }] }), { state: "live" });
			expect(all(".thread-yes-acts button").map((item) => item.textContent)).not.toContain(
				"Put the old one live anyway",
			);
		});
	});

	it("asks for a word, and not for another try, when three versions in a row did not start", async () => {
		await opened(
			page({ thread: thread({ now: "back", needsYou: 1, whyCode: "back_not_starting", nowWhy: "Three versions" }) }),
		);
		expect(text('[data-card="stands"]')).toBe(
			"It needs a word from youThree versions in a row were built and do not start. Write to it what it should try, and it goes on.",
		);
		expect(threadLine(thread({ now: "back", needsYou: 1, whyCode: "back_not_starting" }), NOW)).toContain(
			"Needs a word from you. Its work does not start.",
		);
	});

	describe("and a piece nobody can open", () => {
		const shut = (kind: string, title = "Prices") => ({
			handInId: id(700),
			title,
			kind: kind as ThreadCannotOpen["kind"],
			since: back(5),
		});
		const stuckWith = (saw: string): ThreadHandIn => ({
			...SITE,
			cannotOpen: { kind: "does_not_start", since: back(5), saw },
		});
		const resting = (changes: Partial<ThreadSummary>) =>
			thread({ now: "rests", needsYou: 0, waits: [], doing: null, restsUntil: null, ...changes });

		it.each([
			["does_not_start", "it does not start."],
			["no_hours", "no computer hours."],
			["no_machine", "no free machine."],
			["our_upload", "the fault is ours."],
			["our_server", "the fault is ours."],
			["unknown", "nobody knows why."],
		])("is no yes in the list, and says whose it is: %s", (kind, whose) => {
			const one = resting({ whyCode: "cannot_open", cannotOpen: [shut(kind)] });
			expect(threadLine(one, NOW)).toBe(`Can not be opened yet: ${whose} “Prices”`);
			expect(threadStands(one, NOW)).toEqual({
				tone: "plain",
				says: "Rests for now",
				doing: `Can not be opened yet: ${whose} “Prices”`,
			});
			expect(threadRows(id(1), [one], NOW).needs).toEqual([]);
		});

		it("counts several, and lets what does wait for a yes come first", () => {
			const two = [shut("no_hours"), shut("unknown", "Hours")];
			expect(threadLine(resting({ whyCode: "cannot_open", cannotOpen: two }), NOW)).toBe(
				"2 things can not be opened yet.",
			);
			const waits = [{ handInId: id(701), title: "Menu", before: 0, since: back(3) }];
			expect(threadLine(resting({ now: "needs_you", needsYou: 1, waits, cannotOpen: two }), NOW)).toBe(
				"“Menu” waits for your yes",
			);
		});

		it("is told from a yes that is on its way in, and from a round that moved nothing", () => {
			expect(threadLine(resting({ whyCode: "on_its_way", cannotOpen: [] }), NOW)).toBe(
				"What was approved is not in yet.",
			);
			expect(threadStands(resting({ whyCode: null, cannotOpen: [] }), NOW).doing).toBe(
				"The last time moved nothing.",
			);
			expect(threadLine(resting({ whyCode: null }), NOW)).toBe("Rests for now");
		});

		it("is not called a yes under what the agent made either", () => {
			const facts = { hasAddress: true } as never;
			const cannotOpen = { kind: "no_hours" as const, since: back(5) };
			expect(resultState({ ...SITE, cannotOpen }, facts)).toBe("Can not be opened yet");
			expect(resultState({ ...SITE, mayDecide: false, cannotOpen }, facts)).toBe("Can not be opened yet");
			expect(resultState(SITE, facts)).toBe("Waits for your yes");
		});

		it("does not hide a question that lies further up", async () => {
			const stuck = { ...SITE, cannotOpen: { kind: "no_hours" as const, since: back(5) } };
			const reads = async (cannotOpen?: ThreadSummary["cannotOpen"]) => {
				const { client } = await opened(
					page({
						thread: thread({
							now: "needs_you",
							needsYou: 1,
							waits: [],
							asks: null,
							...(cannotOpen ? { cannotOpen } : {}),
						}),
						handIns: [stuck],
						entries: [],
						before: 50,
					} as never),
				);
				document.body.replaceChildren();
				return client.page.mock.calls.length;
			};
			expect(await reads([{ ...shut("no_hours"), handInId: SITE.handInId }])).toBeGreaterThan(await reads());
		});

		it("waits for a word, and gives no goal back, once three versions did not start", () => {
			const stands = (needsYou: number) =>
				threadStands(resting({ now: "back", whyCode: "back_not_starting", needsYou, startedBy: "Ada" }), NOW).says;
			expect([stands(1), stands(0)]).toEqual(["Needs you", "Waits for a word from Ada"]);
			expect(nowWords(thread({ now: "back", whyCode: "back_not_starting", needsYou: 1 }), NOW)).toBe(
				"Waits for a word from you",
			);
		});

		it.each([
			["back_not_starting", "Needs a word from you. Its work does not start.", "Waits for a word from Anna"],
			["back_stuck", "Gives its goal back to you", "Gave its goal back to Anna"],
		])(
			"and its word is only for the member who pays, while another has just a yes waiting: %s",
			(whyCode, own, whose) => {
				const waits = [{ handInId: id(701), title: "Menu", before: 0, since: back(3) }];
				const seen = (needsYou: number, waiting = waits) =>
					resting({ now: "back", whyCode, needsYou, waits: waiting, startedBy: "Anna" });
				const facts = { hasAddress: true } as never;
				const stopped = { ...SITE, state: "sent_back" as const };
				const word = (thread: ThreadSummary) => resultState(stopped, facts, thread);
				const [anna, bo] = [seen(2), seen(1)];
				expect([threadLine(anna, NOW), threadLine(bo, NOW)]).toEqual([
					"2 things wait for you",
					"“Menu” waits for your yes",
				]);
				expect([nowWords(anna, NOW), nowWords(bo, NOW)]).toEqual([expect.stringContaining("you"), whose]);
				expect([threadLine(seen(1, []), NOW), threadStands(seen(0), NOW).says]).toEqual([own, whose]);
				if (whyCode === "back_not_starting")
					expect([word(anna), word(bo)]).toEqual([
						"It came back. Its agent waits for a word from you.",
						"It came back. Its agent waits for a word from Anna.",
					]);
			},
		);

		describe("and whose word it is, where the database says so", () => {
			const you = { you: true, name: "Anna" };
			const anna = { you: false, name: "Anna" };
			const wait = { handInId: id(701), title: "Menu", before: 0, since: back(3) };
			const asks = { askId: id(61), says: "Which hours?", at: back(2) };
			const word = (changes: Partial<ThreadSummary>) => resting({ startedBy: "Old name", asks: null, ...changes });

			it.each([
				[
					"a word from you",
					{ now: "back", whyCode: "back_not_starting", needsYou: 1, wordOf: you },
					"Needs a word from you. Its work does not start.",
				],
				[
					"the goal back to you",
					{ now: "back", whyCode: "back_stuck", needsYou: 1, wordOf: you },
					"Gives its goal back to you",
				],
				[
					"somebody else's word, and an agreement of yours",
					{ now: "back", whyCode: "back_not_starting", needsYou: 1, wordOf: anna },
					"1 thing waits for you",
				],
				[
					"somebody else's word, and a yes of yours",
					{ now: "back", whyCode: "back_not_starting", needsYou: 1, waits: [wait], wordOf: anna },
					"“Menu” waits for your yes",
				],
				["a question to you", { now: "needs_you", needsYou: 1, asks, wordOf: you }, "Which hours?"],
				[
					"a question to you, from a database without its words",
					{ now: "needs_you", needsYou: 1, wordOf: you },
					"It asks you something",
				],
				[
					"a question to somebody else, and an agreement of yours",
					{ now: "needs_you", needsYou: 1, asks, wordOf: anna },
					"1 thing waits for you",
				],
				[
					"nobody's word, and an agreement of yours",
					{ now: "rests", needsYou: 1, wordOf: null },
					"1 thing waits for you",
				],
			] as const)("says in the list: %s", (_what, changes, line) => {
				expect(threadLine(word(changes as Partial<ThreadSummary>), NOW)).toBe(line);
			});

			it("names whoever it is asked of, by the name of today", () => {
				const says = (changes: Partial<ThreadSummary>) => threadStands(word(changes), NOW).says;
				expect(says({ now: "needs_you", needsYou: 0, asks, wordOf: anna })).toBe("Waits for a word from Anna");
				expect(says({ now: "needs_you", needsYou: 0, waits: [wait], wordOf: null })).toBe("Waits for a member");
				expect(says({ now: "back", whyCode: "back_not_starting", needsYou: 0, wordOf: anna })).toBe(
					"Waits for a word from Anna",
				);
				const facts = { hasAddress: true } as never;
				const stopped = { ...SITE, state: "sent_back" as const };
				const below = (wordOf: ThreadSummary["wordOf"]) =>
					resultState(stopped, facts, word({ now: "back", whyCode: "back_not_starting", needsYou: 1, wordOf }));
				expect([below(you), below(anna)]).toEqual([
					"It came back. Its agent waits for a word from you.",
					"It came back. Its agent waits for a word from Anna.",
				]);
			});

			it("looks further up only for a question that is asked of oneself", async () => {
				const reads = async (changes: Partial<ThreadSummary>) => {
					const { client } = await opened(
						page({ thread: word({ needsYou: 1, ...changes }), handIns: [], entries: [], before: 50 } as never),
					);
					document.body.replaceChildren();
					return client.page.mock.calls.length;
				};
				const none = await reads({ now: "rests", wordOf: null });
				expect(await reads({ now: "needs_you", wordOf: you })).toBeGreaterThan(none);
				expect(await reads({ now: "needs_you", wordOf: anna })).toBe(none);
				expect(await reads({ now: "back", whyCode: "back_not_starting", wordOf: you })).toBe(none);
			});

			it("is read as it comes, and stays away where it does not", () => {
				const read = (more: object) => parseThread({ ...PAGE.thread, ...more });
				expect(read({ wordOf: you }).wordOf).toEqual(you);
				expect(read({ wordOf: null }).wordOf).toBeNull();
				expect("wordOf" in read({})).toBe(false);
				expect(() => read({ wordOf: { you: "yes", name: "Anna" } })).toThrow();
			});
		});

		it.each([
			[
				"Nothing answered on the app's address within the time.",
				"Der kom ikke noget svar på appens adresse i tide.",
			],
			["The built app is too large to start.", "Den byggede app er for stor til at starte."],
			[
				"The app answers its health check with the status 503, and not with success.",
				"Appen svarer med status 503, når vi spørger, om den er oppe, og ikke med at alt er i orden.",
			],
			["Something only this app says.", "Something only this app says."],
		])("says what was seen in the reader's language, and leaves what it does not know: %s", async (saw, danish) => {
			setLanguagePreference("da");
			try {
				const own = `The last time: ${saw}`;
				const back = thread({ now: "back", whyCode: "back_not_starting", needsYou: 1, whyOwn: own, nowWhy: own });
				expect(whyWords(back)).toContain(`Sidste gang: ${danish}`);
				expect(cannotOpenWords({ kind: "does_not_start", since: SITE.changedAt, saw })).toContain(
					`Den starter ikke: ${danish}`,
				);
				await opened(page({ thread: back, handIns: [{ ...stuckWith(saw), state: "sent_back" }] }), {
					state: "live",
				});
				expect(text(".thread-thing li")).toContain(danish);
				if (saw !== danish) expect(document.body.textContent).not.toContain(saw);
			} finally {
				setLanguagePreference("en");
			}
		});

		it("is read as the server sends it, with a kind this page does not know as unknown", () => {
			const read = parseThread({ ...PAGE.thread, cannotOpen: [{ ...shut("on_the_moon"), saw: "Nothing." }] });
			expect(read.cannotOpen).toEqual([{ ...shut("unknown"), saw: "Nothing." }]);
			expect("cannotOpen" in parseThread(PAGE.thread)).toBe(false);
		});
	});

	it("says how many changes the press puts live", async () => {
		const label = async (unpublishedChangeCount: number) => {
			await opened(page({ handIns: [{ ...SITE, state: "landed", mayDecide: false }] }), {
				state: "live",
				website: { autoPublish: false, unpublishedChangeCount, hasUnpublishedChanges: true },
			});
			const words = all(".thread-page button").map((item) => item.textContent);
			document.body.replaceChildren();
			return words.find((item) => /live$/.test(item ?? ""));
		};
		expect([await label(1), await label(3)]).toEqual(["Put it live", "Put 3 changes live"]);
	});

	it("is opened by a link at the very card, and goes to another one while it is open", async () => {
		const at = (item?: string) => `#/c/${profileA.profileId}/thread/${THREAD}${item ? `/${item}` : ""}`;
		expect([threadItem(at(SITE.handInId), THREAD), threadItem(at(), THREAD), threadItem(at(id(1)), id(2))]).toEqual([
			SITE.handInId,
			undefined,
			undefined,
		]);
		expect(parseRoute(at(SITE.handInId))).toMatchObject({ section: "thread", id: THREAD });
		history.replaceState(null, "", at(APP.handInId));
		await opened(page({ handIns: [SITE, APP] }), { state: "live" });
		const focused = () => (document.activeElement as HTMLElement | null)?.dataset.card;
		expect(focused()).toBe(APP.handInId);
		history.replaceState(null, "", at(SITE.handInId));
		window.dispatchEvent(new HashChangeEvent("hashchange"));
		expect(focused()).toBe(SITE.handInId);
	});

	it("lists everything one yes covers, the oldest first, and can say no to some of it", async () => {
		const holds = [
			{ headSha: "1".repeat(40), title: "Prices", saw: "I saw 249.", at: back(50) },
			{ headSha: null, title: "A map", saw: null, at: back(40) },
			{ headSha: "3".repeat(40), title: SITE.title, saw: "Older.", at: back(20) },
		];
		const several = { ...SITE, holds };
		expect(piecesOf(several)).toEqual([
			{ headSha: "1".repeat(40), title: "Prices", saw: "I saw 249." },
			{ title: "A map" },
			{ headSha: "3".repeat(40), title: SITE.title, saw: SITE.tried!.saw },
		]);
		expect(piecesOf({ ...SITE, holds: [], tried: null })).toEqual([{ title: SITE.title }]);
		const { client, surfaces } = await opened(page({ handIns: [several] }));
		expect(text(".thread-yes-covers")).toBe("One yes covers all 3.");
		expect(all(".thread-yes-change").map((item) => [...item.children].map((part) => part.textContent))).toEqual([
			["Prices", "Another agent tried it: I saw 249.", "GoodNot good"],
			["A map", "Nobody has tried this one by itself.", "GoodNot good"],
			[SITE.title, SITE.summary, `Another agent tried it: ${SITE.tried!.saw}`, "GoodNot good"],
		]);
		expect(text(".thread-thing li")).toContain("Together with Prices and A map");
		const pick = (index: number, label: string) =>
			[...all(".thread-yes-pick")[index]!.querySelectorAll("button")]
				.find((item) => item.textContent === label)!
				.click();
		const submit = () => document.querySelector<HTMLButtonElement>('.thread-no [type="submit"]');
		expect([submit(), cardButtons().at(-3)]).toEqual([null, "Yes, put it live"]);
		pick(2, "Not good");
		expect([submit()!.textContent, text(".thread-no > p")]).toEqual([
			`Send back without “${SITE.title}”`,
			`What is good comes back for your yes, without “${SITE.title}”. “A map” goes back with it, because nobody has tried it by itself.`,
		]);
		pick(0, "Not good");
		expect([submit()!.textContent, text(".thread-no > p")]).toEqual(["Say no to all of it", "None of it is used."]);
		pick(2, "Good");
		pick(0, "Good");
		expect(submit()).toBeNull();
		pick(2, "Not good");
		pick(1, "Not good");
		document.querySelector<HTMLTextAreaElement>(".thread-no-why")!.value = "No map";
		client.page.mockResolvedValueOnce(page({ handIns: [several] }));
		client.page.mockResolvedValue(page({ handIns: [{ ...several, state: "dropped", mayDecide: false }] }));
		await press(`Send back without “A map and ${SITE.title}”`);
		expect(client.refuse).toHaveBeenCalledExactlyOnceWith(
			SITE.handInId,
			{ [SITE.changeId!]: HEAD },
			["1".repeat(40)],
			"No map",
		);
		expect(document.querySelector(".thread-yes-covers")).toBeNull();
		expect(text(".thread-yes-told")).toBe("You said no 10:00 AM. It has been told. This may come back: Prices.");
		expect(surfaces.answerShownWork).not.toHaveBeenCalled();
	});

	it("says yes to what the card shows and nothing else, with or without a picture of it", async () => {
		const answer = async (open: Open, website = {}) => {
			const { surfaces, view } = await opened(page({ handIns: [SITE] }), { open, website });
			const shown = surfaces.getSurfaceWorkspace.mock.calls.length > 0;
			await press(Object.keys(website).length ? "Yes, use it" : "Yes, put it live");
			const problem = text(".thread-yes-problem");
			view.el.remove();
			return [surfaces.answerShownWork.mock.calls.map((call) => call.slice(0, 3)), problem, shown];
		};
		const mine = { id: SITE.changeId!, headSha: HEAD };
		const studio = { archetype: "studio" } as const;
		const again = "It has changed since you looked. Look at it again before you answer.";
		const yes = [[SITE.sessionId, { [SITE.changeId!]: HEAD }, true]];
		expect(await answer(shownOnly)).toEqual([yes, null, true]);
		expect(await answer(shownOnly, studio)).toEqual([yes, null, false]);
		const more = { [SITE.sessionId!]: [mine, { id: id(88), headSha: HEAD }] };
		expect(await answer(more, studio)).toEqual([[], again, false]);
		expect(await answer(more)).toEqual([[], again, true]);
		expect(await answer({ [SITE.sessionId!]: [{ ...mine, id: id(88) }] }, studio)).toEqual([[], again, false]);
		expect(await answer({}, studio)).toEqual([[], again, false]);
	});

	it("refuses a yes to another version than the one in the picture, and shows the new one", async () => {
		const open: Record<string, { id: string; headSha: string }[]> = {
			[SITE.sessionId!]: [{ id: SITE.changeId!, headSha: HEAD }],
		};
		const { surfaces } = await opened(page({ handIns: [SITE] }), { open });
		open[SITE.sessionId!] = [{ id: SITE.changeId!, headSha: "b".repeat(40) }];
		await press("Yes, put it live");
		expect(surfaces.answerShownWork).not.toHaveBeenCalled();
		expect(text(".thread-yes-problem")).toContain("It has changed since you looked.");
		await vi.advanceTimersByTimeAsync(1_000);
		await press("Yes, put it live");
		expect(surfaces.answerShownWork.mock.calls.map((call) => call.slice(0, 3))).toEqual([
			[SITE.sessionId, { [SITE.changeId!]: "b".repeat(40) }, true],
		]);
	});

	it("does not say yes to what has changed since one looked", async () => {
		const { client, surfaces } = await opened(page({ handIns: [SITE] }));
		client.page.mockResolvedValue(page({ handIns: [{ ...SITE, state: "sent_back", changedAt: back(0) }] }));
		await press("Yes, put it live");
		expect(surfaces.answerShownWork).not.toHaveBeenCalled();
		expect(document.querySelector(".thread-yes")).toBeNull();
		expect(text(".thread-thing li")).toContain("Is being mended");
	});

	it("shows the reason when the database refuses a yes, and lets it go once one is back online", async () => {
		const { surfaces } = await opened(page({ handIns: [SITE] }));
		surfaces.answerShownWork.mockRejectedValue(refusal("Finish verification before shipping this track"));
		await press("Yes, put it live");
		expect(text(".thread-yes-problem")).toContain("Finish verification before shipping this track");
		await vi.advanceTimersByTimeAsync(1_000);
		expect(all(".thread-yes-acts button").map((item) => (item as HTMLButtonElement).disabled)).toEqual([
			false,
			false,
			false,
		]);
		window.dispatchEvent(new Event("online"));
		expect(document.querySelector(".thread-yes-problem")).toBeNull();
	});

	it("gives no buttons to somebody who may not say yes, and never calls it theirs", async () => {
		const waits = [{ handInId: SITE.handInId, title: SITE.title, before: 1, since: back(20) }];
		await opened(
			page({
				handIns: [{ ...SITE, mayDecide: false }],
				mayWrite: false,
				mayNotWrite: "reader",
				thread: thread({ now: "needs_you", needsYou: 0, waits }),
			}),
			{ reader: true },
		);
		expect(all(".thread-yes-acts button")).toHaveLength(0);
		expect(text(".thread-yes-may")).toBe("It waits for somebody who may say yes to this.");
		expect(text(".thread-thing li")).toContain("Waits for a member's yes");
		expect(text(".thread-page-state")).toBe(
			`Waits for a member·“${SITE.title}” and 1 more wait for a member's yes, since 09:40 AM. It does nothing more until then.`,
		);
	});

	it("says what was false before it asks about the change, and who has looked", async () => {
		const found = {
			says: "People know their wheel size and can pick it alone.",
			part: "People know their wheel size.",
			saw: "Two of 41 wrote it.",
			looked: null,
		};
		const shown = page({
			entries: [entry(1), entry(2, { kind: "found_false", says: found.says, found })],
			handIns: [{ ...SITE, tried: null }],
		});
		const { refresh } = await opened(shown);
		expect(text(".thread-found")).toBe(
			`It set out to show this:${found.says}This part is not so: ${found.part}${found.saw}Nobody else has looked yet.`,
		);
		const order = document
			.querySelector(".thread-found")!
			.compareDocumentPosition(document.querySelector(".thread-yes")!);
		expect(order & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(text(".thread-yes")).not.toMatch(/false|not so/i);
		expect(text(".thread-yes-seen")).toContain("Nobody has tried it");
		await refresh({
			...shown,
			entries: [entry(2, { kind: "found_false", found: { ...found, looked: { same: true, saw: "Same." } } })],
		});
		expect(text(".thread-found-looked")).toBe("Another agent looked, and sees the same.");
	});

	it("says what a stranger could not try, and never that it was not tried or that it failed", async () => {
		const untried = { parts: [{ part: "the payment", needs: "STRIPE_KEY" }], saw: "I chose a time and it was kept." };
		const { refresh } = await opened(page({ handIns: [{ ...SITE, tried: null, untried }] }));
		const seen = text(".thread-yes-seen")!;
		expect(seen).toContain("Another agent tried it, except the payment. What it tried works.");
		expect(seen).toContain("I chose a time and it was kept.");
		expect(seen).toContain("Not tried: the payment. It needs STRIPE_KEY, and the agent that tries gets no keys.");
		expect(seen).not.toMatch(/Nobody has tried|does not work/);
		const before = { headSha: "a".repeat(40), title: "Prices", saw: "I saw three.", at: "2027-01-04T10:00:00.000Z" };
		await refresh(page({ handIns: [{ ...SITE, tried: null, untried, holds: [before] }] }));
		expect(text(".thread-yes")).not.toContain("Nobody has tried this one by itself.");
		expect(text(".thread-yes-seen")).toContain("Not tried: the payment.");
	});

	it("names the keys the live page gets and who gave each, in one line once nothing has changed", async () => {
		const liveGets = {
			secrets: [
				{ name: "MAIL_KEY", by: { kind: "agent" as const } },
				{ name: "STRIPE_KEY", by: { kind: "member" as const, name: "Dana" } },
				{ name: "MAP_KEY", by: { kind: "session" as const } },
			],
			sameAsLastYes: false,
		};
		const { refresh } = await opened(
			page({ handIns: [{ ...SITE, liveGets, previewWithout: ["STRIPE_KEY"], previewWithoutDatabase: "orders" }] }),
		);
		const keys = () =>
			[...document.querySelector(".thread-yes-keys")!.querySelectorAll("strong, li, p")].map(
				(item) => item.textContent,
			);
		expect(keys()).toEqual([
			"When it is live, it gets these keys:",
			"MAIL_KEY, given by an agent",
			"STRIPE_KEY, given by Dana",
			"MAP_KEY, given by an agent that writes code",
		]);
		expect(text(".thread-yes")).toContain(
			"The preview runs without STRIPE_KEY: not released for agents. The preview runs without the database orders: nobody has allowed it for agents yet.",
		);
		await refresh(page({ handIns: [{ ...SITE, liveGets: { ...liveGets, sameAsLastYes: true } }] }));
		expect(keys()).toEqual(["Live it gets the same keys as before: MAIL_KEY, STRIPE_KEY, and MAP_KEY"]);
		await refresh(page({ handIns: [{ ...SITE, liveGets: { secrets: [], sameAsLastYes: false } }] }));
		expect(keys()).toEqual(["When it is live, it gets no keys any more."]);
		await refresh(page({ handIns: [SITE] }));
		expect(document.querySelector(".thread-yes-keys")).toBeNull();
		expect(text(".thread-yes")).not.toContain("The preview runs without");
	});

	it("reads the keys and what was not tried, and has neither where the database says nothing", () => {
		const more = {
			previewWithout: ["STRIPE_KEY"],
			previewWithoutDatabase: "orders",
			liveGets: { secrets: [{ name: "STRIPE_KEY", by: { kind: "member", name: "Dana" } }], sameAsLastYes: true },
			untried: { parts: [{ part: "the payment", needs: "STRIPE_KEY" }], saw: "The rest works." },
		};
		const [read] = parseThreadPage({ ...PAGE, handIns: [{ ...PAGE.handIns[0], tried: null, ...more }] }).handIns;
		expect(read).toMatchObject(more);
		const odd = [{ name: "PAY_KEY", by: { kind: "robot" } }, { name: "MAP_KEY" }, { by: { kind: "agent" } }];
		const [kept] = parseThreadPage({
			...PAGE,
			handIns: [{ ...PAGE.handIns[0], liveGets: { secrets: odd, sameAsLastYes: false } }],
		}).handIns;
		expect(keysWords(kept!.liveGets!, () => false).each).toEqual([
			"PAY_KEY, given by somebody",
			"MAP_KEY, given by somebody",
			"?, given by an agent",
		]);
		const [plain] = parseThreadPage({ ...PAGE, handIns: [{ ...PAGE.handIns[0] }] }).handIns;
		expect(Object.keys(plain!)).not.toEqual(expect.arrayContaining(["untried"]));
	});

	it("stands under what waits only for whoever can answer, and under its state for the others", () => {
		const back_ = thread({ now: "back", needsYou: 1, nowWhy: "Ten rounds moved nothing.", startedBy: "Mette" });
		const seen = (item: ThreadSummary) => {
			const rows = threadRows(profileA.profileId, [item], NOW);
			return Object.entries(rows).flatMap(([group, found]) => found.map((row) => [group, row.line]));
		};
		expect(seen(back_)).toEqual([["needs", "Gives its goal back to you"]]);
		expect(nowWords({ ...back_, needsYou: 0 }, NOW)).toBe("Gave its goal back to Mette");
		expect(seen({ ...back_, needsYou: 0 })[0]![0]).toBe("resting");
		expect(seen(thread({ now: "needs_you", needsYou: 0 }))[0]![0]).toBe("resting");
	});

	it("says on the receipt only what is true of the page", async () => {
		const receipt = async (state: "landing" | "landed", more: object, website = {}) => {
			const open = await opened(page({ handIns: [SITE] }), { ...more, website });
			open.client.page.mockResolvedValueOnce(page({ handIns: [SITE] }));
			open.client.page.mockResolvedValue(page({ handIns: [{ ...SITE, state, mayDecide: false }] }));
			await press(all(".thread-yes-acts .btn-primary")[0]!.textContent!);
			const says = [text(".thread-yes h3"), document.querySelector(".thread-yes h3.is-good") !== null];
			open.view.el.remove();
			return says;
		};
		expect(await receipt("landing", { state: "live" })).toEqual(["Approved. It goes live now.", true]);
		expect(await receipt("landing", { state: "closed" })).toEqual([
			"Approved. It goes live now, for you in the company only.",
			true,
		]);
		expect(await receipt("landed", { state: "live" }, { publishStatus: "failed" })).toEqual([
			"Approved, but it could not be put live",
			false,
		]);
	});

	it("lets a question before a big step rest again after ten seconds, or when one scrolls on", async () => {
		const { client } = await opened(page({ handIns: [{ ...SITE, state: "live", mayDecide: false }] }));
		const label = () => text(".thread-thing li button");
		await press("Take it back", ".thread-thing li");
		await vi.advanceTimersByTimeAsync(9_000);
		expect(label()).toBe("Ask the agent to take it back?");
		await vi.advanceTimersByTimeAsync(1_500);
		expect(label()).toBe("Take it back");
		await press("Take it back", ".thread-thing li");
		document.querySelector(".thread-scroll")!.dispatchEvent(new Event("scroll"));
		expect(label()).toBe("Ask the agent to take it back?");
		await vi.advanceTimersByTimeAsync(400);
		document.querySelector(".thread-scroll")!.dispatchEvent(new Event("scroll"));
		expect(label()).toBe("Take it back");
		expect(client.write).not.toHaveBeenCalled();
	});

	it("keeps what was answered in the conversation, with its state now, for whoever comes back", async () => {
		const went = entry(7, { kind: "live", from: PLATFORM, handInId: SITE.handInId, at: back(5) });
		const asks = entry(8, {
			from: IDA,
			says: `Please take “${SITE.title}” back.`,
			handInId: SITE.handInId,
			at: back(0),
		});
		const live = { ...SITE, state: "live" as const, mayDecide: false, changedAt: back(5) };
		const landed = { ...went, seq: 6, kind: "landed" as const };
		const { refresh } = await opened(page({ entries: [landed, went], handIns: [live] }), { state: "live" });
		const shown = () => all(".thread-log .thread-outcome").map((item) => item.textContent);
		expect(shown()).toEqual([`Website${SITE.title}Live since 09:55 AMTake it back`]);
		await refresh(page({ entries: [landed, went, asks], handIns: [live], heardTo: 8 }));
		expect(shown()).toEqual([`Website${SITE.title}Live since 09:55 AMAsked to take this back 10:00 AM.`]);
		const gone = entry(9, { kind: "undone", from: PLATFORM, handInId: SITE.handInId });
		const undone = { ...live, state: "undone" as const, changedAt: back(0) };
		await refresh(page({ entries: [landed, went, asks, gone], handIns: [undone], heardTo: 9 }));
		expect(shown()).toEqual([`Website${SITE.title}Gone since 10:00 AM`]);
	});

	it("opens every letter it wrote: to whom, when, the whole text and the answer", async () => {
		const sent: Letter = {
			letterId: id(900),
			state: "sent",
			at: back(60),
			to: ["kim@example.invalid"],
			cc: ["shop@example.invalid"],
			subject: "Your flat tyre",
			text: "Hello Kim\n\nWe come on Wednesday.",
			by: "Booking",
			threadId: THREAD,
			answers: [{ at: back(30), from: "Kim", text: "Fine.", cut: false }],
			answerIn: null,
			why: null,
			answersTo: null,
			mayCorrect: false,
			maybeSent: false,
			retry: null,
			sentBy: null,
			cut: false,
			bcc: [],
		};
		const waits = {
			...sent,
			letterId: id(901),
			state: "waits" as const,
			answers: [],
			answerIn: id(50),
			why: null,
			answersTo: null,
			mayCorrect: false,
			maybeSent: false,
			retry: null,
			sentBy: null,
			cut: false,
			subject: "",
		};
		const none = await opened(page({ handIns: [] }));
		expect(text(".thread-page-made")).toContain("Nothing yet.");
		none.view.el.remove();
		const { letters, room } = await opened(page({ handIns: [] }), {
			letters: [sent, waits, { ...sent, letterId: id(902), text: null, answers: [] }],
		});
		expect(text(".thread-page-made")).not.toContain("Nothing yet.");
		const rows = all(".letter").map((row) => [
			row.querySelector("summary")!.textContent,
			row.querySelector(".letter-body")!.textContent,
		]);
		expect(rows).toEqual([
			[
				"To kim@example.invalidYour flat tyreSent 09:00 AM · answered",
				"Copy to shop@example.invalidHello Kim\n\nWe come on Wednesday.Kim answered 09:30 AMFine.",
			],
			[
				"To kim@example.invalidNo subjectNot sent. It waits for a yes",
				"Copy to shop@example.invalidHello Kim\n\nWe come on Wednesday.Yes, send itNo",
			],
			[
				"To kim@example.invalidYour flat tyreSent 09:00 AM",
				"Copy to shop@example.invalidThe text is no longer kept.No answer yet",
			],
		]);
		(all(".letter")[0] as HTMLDetailsElement).open = true;
		letters.mockResolvedValue({ letters: [{ ...sent, answers: [] }], more: false, askFirst: null });
		letters.mockResolvedValue({
			letters: [
				{ ...waits, subject: null, text: null },
				{ ...sent, answers: [] },
			],
			more: false,
			askFirst: null,
		});
		await vi.advanceTimersByTimeAsync(60_000);
		await room.refresh();
		await settle();
		expect(text(".letter")).toBe(
			"To kim@example.invalidThis letter can not be read here.Not sent. It waits for a yesCopy to shop@example.invalidIts text can not be read here. Look at it before you answer.See it and answer",
		);
		letters.mockResolvedValue({ letters: [{ ...sent, answers: [] }], more: false, askFirst: null });
		await vi.advanceTimersByTimeAsync(60_000);
		await room.refresh();
		await settle();
		expect(all(".letter").map((row) => (row as HTMLDetailsElement).open)).toEqual([true]);
		letters.mockRejectedValue(offline());
		await vi.advanceTimersByTimeAsync(60_000);
		await room.refresh();
		await settle();
		expect(text(".thread-page-letters")).toContain("Its letters could not be read just now. Trying again.");
		expect(all(".letter")).toHaveLength(1);
	});

	it("gives a yes only to a letter that stands here in full, and says who else gets it", async () => {
		const waits: Letter = {
			letterId: id(901),
			state: "waits",
			at: back(2),
			to: ["kim@example.invalid"],
			cc: ["ole@example.invalid"],
			bcc: ["lise@example.invalid"],
			subject: "Hello",
			text: "May I ask?",
			cut: true,
			by: "Booking",
			threadId: THREAD,
			answers: [],
			answerIn: id(50),
			why: null,
			answersTo: null,
			mayCorrect: false,
			maybeSent: false,
			retry: null,
			sentBy: null,
		};
		await opened(page({ handIns: [] }), { letters: [waits] });
		expect(all(".letter-body button")).toEqual([]);
		expect(linkHref(document.querySelector(".letter-body a")!)).toBe(sessionHash(profileA.profileId, id(50)));
		expect(text(".letter-none")).toBe(
			"The letter is longer than what stands here. Read all of it before you answer.",
		);
		expect(all(".letter-cc").map((item) => item.textContent)).toEqual([
			"Copy to ole@example.invalid",
			"Hidden copy to lise@example.invalid",
		]);
		const { cut: _cut, bcc: _bcc, ...older } = { ...waits, at: back(2) };
		const answers = [{ at: back(1), fromName: null, fromAddress: "kim@example.invalid", text: "Yes", cut: true }];
		const read = parseLetters({
			schema: "qorpera.letters/v1",
			letters: [{ ...older, answers }],
			more: false,
			askFirst: null,
		});
		expect([read.letters[0]!.cut, read.letters[0]!.answers[0]!.cut]).toEqual([true, true]);
	});

	it("does not send a wish that would be cut for the agent that looks at it", async () => {
		const { client } = await opened(page({ handIns: [SITE] }), { state: "live" });
		await press("Ask for a change");
		const words = document.querySelector<HTMLTextAreaElement>(".thread-no-why")!;
		words.value = "x".repeat(1_001);
		await press("Send", ".thread-yes");
		expect(client.write).not.toHaveBeenCalled();
		expect([text(".thread-no .thread-yes-problem"), words.value.length]).toEqual([
			"It can be at most 1000 characters, and this is 1001.",
			1_001,
		]);
		words.value = "x".repeat(1_000);
		await press("Send", ".thread-yes");
		expect(client.write).toHaveBeenCalledOnce();
	});

	it("answers a letter that waits where it stands, once, and leads to its card when that fails", async () => {
		const waits: Letter = {
			letterId: id(901),
			state: "waits",
			at: back(2),
			to: ["kim@example.invalid"],
			cc: [],
			subject: "Hello",
			text: "May I ask?",
			by: "Booking",
			threadId: THREAD,
			answers: [],
			answerIn: id(50),
			why: null,
			answersTo: null,
			mayCorrect: false,
			maybeSent: false,
			retry: null,
			sentBy: null,
			cut: false,
			bcc: [],
		};
		const { answerLetter } = await opened(page({ handIns: [] }), { letters: [waits] });
		answerLetter.mockResolvedValueOnce("The company is paused.");
		await press("Yes, send it", ".letter");
		expect([text(".letter-answers p"), linkHref(document.querySelector(".letter-answers a")!)]).toEqual([
			"The company is paused. Open its card",
			sessionHash(profileA.profileId, id(50)),
		]);
		await press("Yes, send it", ".letter");
		expect(answerLetter.mock.calls.map(([letter, yes]) => [letter.letterId, yes])).toEqual([
			[id(901), true],
			[id(901), true],
		]);
		expect([text(".letter-answers"), all(".letter-answers button")]).toEqual(["You said yes. It is sent now.", []]);
	});

	it("gives a press to an agent that gives its goal back, and to one without a login", async () => {
		const back_ = page({ thread: thread({ now: "back", needsYou: 1, nowWhy: "Ten rounds moved nothing." }) });
		const { client, refresh, openLogins } = await opened(back_);
		expect(text(".thread-ask")).toContain("It gives its goal back to youTen rounds moved nothing.");
		await press("Let it try again");
		expect(client.change).toHaveBeenLastCalledWith(THREAD, { state: "at_work" });
		await press("Give it a new goal");
		expect(document.activeElement).toBe(document.querySelector(".thread-goal textarea"));
		const stopped = (whyCode: string, nowWhy: string) =>
			refresh(page({ thread: thread({ now: "stopped", needsYou: 0, whyCode, nowWhy }) }));
		await stopped("sign_in", "Words nobody decides by.");
		expect(text(".thread-ask")).toContain("The Claude login that pays is signed out.");
		await press("See your logins");
		expect(openLogins).toHaveBeenCalledOnce();
		await stopped("used_up", "The Claude plan that pays is used up until 4 Jan 12:00 UTC.");
		expect(document.querySelector(".thread-ask")).toBeNull();
		expect(text(".thread-page-state")).toBe("Cannot work right now·The Claude plan that pays is used up for now.");
		await stopped("could_not_start", "Could not start since 9:40: busy. Tries again 10:10.");
		expect(text(".thread-page-state")).toContain("It could not start. It tries again by itself.");
		await stopped("restarted", "Qorpera was restarted in the middle of its last 3 rounds.");
		expect(text(".thread-page-state")).toContain("It goes on by itself.");
		const gave = thread({
			now: "back",
			needsYou: 1,
			whyCode: "back_empty",
			whyOwn: "I do not know your hours.",
			nowWhy: "Three rounds moved nothing. I do not know your hours.",
		});
		await refresh(page({ thread: gave }));
		expect(text(".thread-ask p")).toBe("Three times in a row its work moved nothing. I do not know your hours.");
		await stopped("other", "A round could not begin.");
		expect(text(".thread-page-state")).toContain("A round could not begin.");
	});

	it("takes back what is approved and not live yet, on a second press", async () => {
		const landed = page({ handIns: [{ ...SITE, state: "landed", mayDecide: false }] });
		const { surfaces, view } = await opened(landed);
		await press("Take it back");
		expect(surfaces.undoSurfaceChange).not.toHaveBeenCalled();
		await press("Take it back for everybody?");
		expect(surfaces.undoSurfaceChange).toHaveBeenCalledExactlyOnceWith(SITE.changeId);
		view.el.remove();
		const reader = await opened({ ...landed, mayWrite: false }, { reader: true });
		expect(all(".thread-thing li button")).toHaveLength(0);
		reader.view.el.remove();
		await opened(landed, { website: { sourceKind: "folder" } });
		await press("Take it back");
		expect(all(".thread-thing li button").map((item) => item.textContent)).toEqual([
			"Ask the agent to take it back?",
		]);
	});

	it("asks for what a yes does: on a page nobody can open yet, and on a host of the company's own", async () => {
		const closed = await opened(page({ handIns: [SITE] }), { state: "closed" });
		expect(cardButtons()).toContain("Yes, put it live");
		expect(text(".thread-yes-reach")).toBe("Only you in the company can see the page so far.");
		closed.view.el.remove();
		const own = { publishTarget: "github_pr", autoPublish: false, unpublishedChangeCount: 1 } as const;
		await opened(page({ handIns: [SITE, { ...SITE, handInId: id(91), state: "landed" }] }), { website: own });
		expect(cardButtons()).toContain("Yes, approve it");
		expect(text(".thread-yes-reach")).toBe("After that you look it through and send it to the company's own host.");
		await press("Look it through and send it");
		expect(location.hash).toBe(surfaceHash(profileA.profileId, "website"));
	});

	const can = (answer: "yes" | "tries" | "no", why: string | null = null, seconds: number | null = 3) => ({
		answer,
		why,
		with: null,
		seconds,
		clean: answer === "yes",
		saved: false,
	});
	const going = (state: NonNullable<ThreadHandIn["takeBack"]>["state"]) => ({
		state,
		byUserId: userA.id,
		at: back(0),
	});
	const isLive = (more: Partial<ThreadHandIn>): ThreadHandIn => ({
		...SITE,
		state: "live",
		mayDecide: false,
		changedAt: back(0),
		...more,
	});

	it("takes back what is live with one press, where the receipt stands, and says how far it is", async () => {
		const { client, surfaces, refresh } = await opened(page({ handIns: [SITE] }));
		const now = async (more: Partial<ThreadHandIn>) => {
			client.page.mockResolvedValue(page({ handIns: [isLive(more)] }));
			await refresh();
			return [
				text(".thread-yes h3"),
				all(".thread-yes-state button").map((item) => item.textContent),
				text(".thread-yes-note"),
				document.querySelector(".thread-yes h3.is-good") !== null,
			];
		};
		client.page.mockResolvedValueOnce(page({ handIns: [SITE] }));
		client.page.mockResolvedValue(page({ handIns: [isLive({ takesBack: can("yes") })] }));
		await press("Yes, put it live");
		await vi.advanceTimersByTimeAsync(1_000);
		expect(await now({ takesBack: can("yes") })).toEqual(["Live since 10:00 AM", ["Take it back"], null, true]);
		await press("Take it back", ".thread-yes-state");
		expect(surfaces.takeBackChange).not.toHaveBeenCalled();
		await press("Take it back for everybody?", ".thread-yes-state");
		expect(surfaces.takeBackChange).toHaveBeenCalledExactlyOnceWith(SITE.changeId);
		expect([surfaces.undoSurfaceChange.mock.calls, client.write.mock.calls]).toEqual([[], []]);
		const under = { takeBack: going("asked"), takesBack: can("no", "under_way") };
		expect(await now(under)).toEqual(["Is being taken back, since 10:00 AM", [], null, false]);
		expect(text(".thread-thing li")).toContain("Is being taken back, since 10:00 AM");
		const stays = "Taken out, but the page outside still has it";
		expect(await now({ takeBack: going("not_published"), takesBack: can("tries", "not_published") })).toEqual([
			stays,
			["Take it off the page"],
			null,
			false,
		]);
		await press("Take it off the page", ".thread-yes-state");
		expect(surfaces.takeBackChange).toHaveBeenCalledTimes(2);
		expect(await now({ takeBack: going("not_built"), takesBack: can("tries", "not_built") })).toEqual([
			stays,
			["Try again"],
			"The website can not be built without it. Mending that is the agent's next piece of work.",
			false,
		]);
		expect(await now({ takeBack: going("failed"), takesBack: can("yes") })).toEqual([
			"Live since 10:00 AM",
			["Take it back"],
			"It could not be taken back just now. Press again.",
			true,
		]);
		expect((await now({ state: "undone" }))[0]).toBe("Gone since 10:00 AM");
	});

	it("says beforehand what stands in the way of taking something back, and asks the agent where only it can", async () => {
		const row = async (takesBack: ThreadHandIn["takesBack"], reader = false) => {
			const { view } = await opened(page({ handIns: [isLive({ takesBack })] }), { reader });
			const act = () => all(".thread-thing li button").map((item) => item.textContent);
			const before = act();
			if (before.length) await press("Take it back", ".thread-thing li");
			const shown = [text(".thread-thing-note"), before, act()];
			view.el.remove();
			return shown;
		};
		const asks = [["Take it back"], ["Ask the agent to take it back?"]];
		expect(await row(can("tries", "slow", 200))).toEqual([
			null,
			["Take it back"],
			["It takes about 3 minutes, because the website is built first. Take it back for everybody?"],
		]);
		expect(await row({ ...can("yes"), saved: true })).toEqual([
			null,
			["Take it back"],
			["What has been saved meanwhile does not come back. Take it back for everybody?"],
		]);
		expect(await row(can("tries", "time_unknown", null))).toEqual([
			null,
			["Take it back"],
			["Take it back for everybody?"],
		]);
		expect(await row(can("tries", "later_work"))).toEqual([
			null,
			["Take it back"],
			["Newer work may be built on it. Try to take it back?"],
		]);
		expect((await row(can("tries", "paused")))[2]).toEqual(["The company is paused. Take it back once it goes on?"]);
		expect((await row(can("tries", "no_hours")))[2]).toEqual([
			"The company has no computer hours left, so the page outside keeps it for now. Take it back?",
		]);
		expect((await row(can("tries", "busy")))[2]).toEqual(["Take it back for everybody?"]);
		expect(await row(can("no", "others_wait"))).toEqual([
			"Something else is approved and not live yet, and it would go live with this. Settle that first.",
			[],
			[],
		]);
		expect(await row(can("no", "built_on"))).toEqual([
			"Something newer is built on this, so it can not be taken back alone. Nothing was changed.",
			...asks,
		]);
		for (const why of ["own_host", "went_together", "not_by_itself"])
			expect(await row(can("no", why))).toEqual([null, ...asks]);
	});

	it("says why a press was refused after all, and never that nothing was changed when nobody knows", async () => {
		const { surfaces, client } = await opened(page({ handIns: [isLive({ takesBack: can("yes") })] }));
		surfaces.takeBackChange.mockRejectedValue(
			new CloudRpcError("qorpera_take_back_change", { message: "No", code: "55000", details: "went_together" }, 400),
		);
		client.page.mockResolvedValue(page({ handIns: [isLive({ takesBack: can("no", "went_together") })] }));
		await press("Take it back", ".thread-thing li");
		await press("Take it back for everybody?", ".thread-thing li");
		expect(text(".thread-thing .thread-yes-problem")).toBe(
			"It went live in one piece with other work, so it can not be taken back alone.",
		);
		await press("Take it back", ".thread-thing li");
		await press("Ask the agent to take it back?", ".thread-thing li");
		expect(client.write).toHaveBeenCalledOnce();
	});

	it("tells a website that can not be built without a thing from work that is sent back", () => {
		const told = entry(9, {
			kind: "sent_back",
			from: PLATFORM,
			handInId: SITE.handInId,
			at: back(0),
			about: { title: "Prices", saw: "No prices.ts" },
		});
		const says = (handIn: ThreadHandIn) => entryLook(told, page({ handIns: [handIn] }), new Set());
		expect(says(isLive({ takeBack: { ...going("not_built"), at: back(5) } }))).toMatchObject({
			says: "Taken out, but the website can not be built without it: Prices",
			saw: "No prices.ts",
		});
		expect(says(SITE)).toMatchObject({ says: "Sent back to be mended: Prices" });
	});

	it("asks the agent at once to take back what is live, after one confirmation, and says when", async () => {
		const live = page({ handIns: [{ ...SITE, state: "live", mayDecide: false }] });
		const { client, surfaces, refresh } = await opened(live);
		client.write.mockImplementation((() => new Promise(() => {})) as never);
		await press("Take it back");
		expect(client.write).not.toHaveBeenCalled();
		await press("Ask the agent to take it back?");
		const asks = `Please take “${SITE.title}” back.`;
		expect(client.write.mock.calls[0]?.slice(2)).toEqual([asks, { handInId: SITE.handInId }]);
		expect(surfaces.undoSurfaceChange).not.toHaveBeenCalled();
		expect(text(".thread-thing-note")).toBe("Asked to take this back 10:00 AM.");
		expect(all(".thread-thing li button")).toHaveLength(0);
		const danish = `Tag “${SITE.title}” tilbage, tak.`;
		const said = entry(5, { from: IDA, says: danish, handInId: SITE.handInId, at: back(0) });
		await refresh({ ...live, entries: [said] });
		expect(text(".thread-thing-note")).toBe("Asked to take this back 10:00 AM.");
	});
});

describe("changing a thread", () => {
	it("changes the goal in place, and lets it be on Escape", async () => {
		const { client } = await opened(page());
		await press("Change the goal");
		const input = () => document.querySelector<HTMLTextAreaElement>(".thread-goal textarea");
		input()!.value = "Nobody waits for an answer.";
		input()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		await settle();
		expect([input(), client.change.mock.calls.length]).toEqual([null, 0]);
		await press("Change the goal");
		input()!.value = "Nobody waits for an answer.";
		input()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		await settle();
		expect(client.change).toHaveBeenCalledExactlyOnceWith(THREAD, { goal: "Nobody waits for an answer." });
	});

	it("pauses at once and ends on a second press", async () => {
		const { client } = await opened(page());
		await press("Settings of this agent");
		expect(all(".thread-carries label")).toHaveLength(THREAD_CARRIES.length);
		await press("Pause it");
		expect(client.change).toHaveBeenLastCalledWith(THREAD, { state: "paused" });
		await press("End it");
		expect(client.change).toHaveBeenCalledOnce();
		await press("End it for good?");
		expect(client.change).toHaveBeenLastCalledWith(THREAD, { state: "ended" });
	});

	it("lets an owner who does not pay pause and end it, and nothing more", async () => {
		await opened(page({ mayWrite: false, mayNotWrite: "another_pays" }), { owner: true });
		await press("Settings of this agent");
		expect(all(".thread-settings button").map((item) => item.textContent)).toEqual(["Pause it", "End it"]);
		expect(all(".thread-settings input, .thread-goal button")).toHaveLength(0);
	});

	it("tells stopping from paused, and both from what cannot work", () => {
		const words = (now: ThreadSummary["now"]) =>
			nowWords({ now, restsUntil: null, needsYou: 0, waits: [], startedBy: "Dana" }, NOW);
		expect([words("stopping"), words("paused"), words("stopped")]).toEqual([
			"Is stopping",
			"Paused",
			"Cannot work right now",
		]);
	});
});

describe("what an agent is for, and how it looks", () => {
	it("asks for the goal of one that only has a name, and never says a goal twice", async () => {
		const named = await opened(page({ thread: thread({ name: "Prices", goal: "Prices.", sign: null }) }));
		expect(text(".thread-goal p")).toBe("It has a name, but nobody has said what it should achieve.");
		await press("Write its goal");
		const field = document.querySelector<HTMLTextAreaElement>(".thread-goal textarea")!;
		field.value = "We earn money on every repair.";
		await press("Save");
		expect(named.client.change).toHaveBeenCalledWith(THREAD, { goal: "We earn money on every repair." });
		named.view.el.remove();
		const goal = "Nobody waits for an answer until tomorrow";
		await opened(page({ thread: thread({ name: goal, goal, sign: null }) }));
		expect([text(".thread-page-line h1"), text(".thread-goal p")]).toEqual([goal, ""]);
		await opened(page({ thread: thread({ name: "Answers", goal, sign: null }) }));
		expect(all(".thread-goal p").at(-1)!.textContent).toBe(`Goal: ${goal}`);
	});

	it("has one figure wherever it stands, and never the brown one", () => {
		const looks = Array.from({ length: 400 }, (_, index) => sessionCrew(id(3_000 + index)));
		expect(looks.filter((look) => look.color === AGENT_COLOUR_HEX.brown)).toEqual([]);
		expect(sessionCrew(THREAD)).toEqual(sessionCrew(THREAD));
	});
});

describe("starting a thread", () => {
	it("asks one thing, and starts once however often one presses or tries again", async () => {
		const controller = await company();
		const { client } = fakeThreads();
		const threads = new Threads(client, fakeSurfaces() as never, profileA.profileId, controller.signal);
		threads.setActive(true);
		await settle();
		const started = vi.fn();
		const view = new NewThread(threads, started);
		document.body.append(view.el);
		expect(all(".new-thread textarea, .new-thread input, .new-thread select")).toHaveLength(1);
		expect(document.querySelector<HTMLButtonElement>(".new-thread .btn-primary")!.disabled).toBe(true);
		const input = document.querySelector<HTMLTextAreaElement>(".new-thread textarea")!;
		input.value = "Nobody waits for an answer.";
		input.dispatchEvent(new Event("input"));
		client.start.mockRejectedValueOnce(offline());
		const enter = () =>
			input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		enter();
		enter();
		await settle();
		expect(client.start).toHaveBeenCalledOnce();
		expect(started).not.toHaveBeenCalled();
		expect(text(".new-thread-problem")).not.toBe("");
		expect(new NewThread(threads, started).el.querySelector("textarea")!.value).toBe("Nobody waits for an answer.");
		enter();
		await settle();
		const ids = (client.start.mock.calls as unknown as [string, string][]).map(([clientId]) => clientId);
		expect(ids[0]).toBe(ids[1]);
		expect(started).toHaveBeenCalledExactlyOnceWith(THREAD);
		expect(threads.startDraft).toBe("");
	});
});

describe("the list", () => {
	const other = (number: number, now: ThreadSummary["now"], changes: Partial<ThreadSummary> = {}) =>
		thread({ threadId: id(400 + number), number, name: `T${number}`, now, needsYou: 0, doing: null, ...changes });
	const sessions = (changes: Partial<CompanySessionsView> = {}) =>
		({
			working: [],
			waiting: [],
			needs: [],
			workingElsewhere: 0,
			places: 5,
			plans: 2,
			...changes,
		}) as unknown as CompanySessionsView;

	async function rail(shown: ThreadList | Error, view = sessions()) {
		const controller = await company();
		const { client } = fakeThreads();
		if (shown instanceof Error) client.list.mockRejectedValue(shown);
		else client.list.mockResolvedValue(shown);
		const threads = new Threads(client, fakeSurfaces() as never, profileA.profileId, controller.signal);
		attachThreads(controller, threads);
		threads.setActive(true);
		const before = new CompanySessions(async () => view, controller.signal);
		attachCompanySessions(controller, before);
		before.setActive(true);
		await settle();
		const made = new SessionRail(controller, vi.fn());
		document.body.append(made.el, made.places, made.plain);
		made.update({ home: false, id: id(402), members: { people: 2, unread: 3, active: false } }, NOW);
		return { controller, made, client, threads };
	}
	const groups = () =>
		all(".session-list-group:not([hidden])").map((group) => [
			group.querySelector(".session-list-title")!.textContent,
			...[...group.querySelectorAll(".session-row-copy")].map((row) => row.textContent),
		]);

	it("puts what needs a person first, then who is at work, and says why the rest is not", async () => {
		const { made } = await rail(
			list({
				places: { places: 3, atWork: 2, waiting: 1 },
				threads: [
					other(1, "rests", { restsUntil: back(-60) }),
					other(2, "working", { doing: "Reads the list", changedAt: back(1) }),
					other(3, "being_tried", { changedAt: back(2) }),
					other(4, "needs_you", { needsYou: 1, nowWhy: "May one book on a Sunday?" }),
					other(8, "waits_for_place", { needsYou: 2, changedAt: back(50) }),
					other(5, "waits_for_place"),
					other(6, "stopped", { nowWhy: "Your Claude login is signed out" }),
					other(7, "ended"),
				],
			}),
		);
		expect(groups()).toEqual([
			["Needs you", "T82 things wait for you", "T4May one book on a Sunday?"],
			["Working now", "T2Reads the list", "T3Another agent is trying it"],
			["Waiting to start", "T5Waits for a free place"],
			["Not at work", "T1Rests until 11:00 AM", "T6Your Claude login is signed out"],
		]);
		expect(text(".session-places-line strong")).toBe("2 of 3 at work");
		const active = all('.session-row[aria-current="page"]');
		expect(active.map((row) => linkHref(row as HTMLAnchorElement))).toEqual([
			`#/c/${profileA.profileId}/thread/${id(402)}`,
		]);
		await press("1 agent has ended", ".session-rail");
		expect(groups().at(-1)).toContain("T7Ended");
		expect(made.el.querySelector(".session-new")!.textContent).toBe("New agent");
		made.el.querySelector<HTMLButtonElement>(".session-new")!.click();
		expect(location.hash).toBe(`#/c/${profileA.profileId}/thread/new`);
	});

	it("shows no number of places that nobody knows", async () => {
		const works = [
			thread({ now: "working" }),
			thread({ now: "being_tried", threadId: id(3) }),
			thread({ now: "next", threadId: id(4) }),
		];
		await rail(list({ places: { places: null, atWork: 9, waiting: 0 }, threads: works }));
		expect(text(".session-places-line strong")).toBe("2 at work");
		expect(all(".session-places-squares")).toHaveLength(0);
	});

	it("says when it can not be read, and reads again when asked", async () => {
		const { client, made } = await rail(offline());
		const unread = () => made.el.querySelector<HTMLElement>(".threads-unread")!;
		expect([unread().hidden, unread().textContent]).toEqual([
			false,
			"The agents could not be read just now. Try again",
		]);
		client.list.mockResolvedValue(list({ threads: [other(1, "working")] }));
		unread().querySelector("button")!.click();
		await settle();
		made.update({ home: true }, NOW);
		expect(unread().hidden).toBe(true);
		expect(groups()).toEqual([["Working now", "T1Working now"]]);
	});

	it("finds the threads of a thing in one read, and leaves out who is gone", async () => {
		const { client, threads, controller } = await rail(list());
		client.page.mockClear();
		client.ofThing.mockResolvedValue([
			{ threadId: THREAD, sessionIds: [SITE.sessionId!] },
			{ threadId: id(99), sessionIds: [] },
		]);
		const found = await threads.about(SITE.thing.surfaceId, controller.signal);
		expect(found).toEqual([
			{ thread: LIST.threads.find((item) => item.threadId === THREAD), sessionIds: [SITE.sessionId] },
		]);
		expect([client.ofThing.mock.calls.length, client.page.mock.calls.length]).toEqual([1, 0]);
	});

	it("keeps mail, files and members in one quiet row", async () => {
		const { made } = await rail(list());
		expect([...made.plain.children].map((item) => item.textContent)).toEqual(["Members3"]);
		made.plain.querySelector("button")!.click();
		expect(made.membersOpen).toBe(true);
	});

	it("leaves everything as it was where threads are off, or the database has none", async () => {
		const off = await rail(list({ on: false, threads: [] }));
		expect(off.made.el.querySelector(".session-new")!.textContent).toBe("New session");
		expect([threadsOn(off.controller), off.made.plain.children.length]).toEqual([false, 0]);
		expect(text(".session-places-line strong")).toBe("0 of 5 at work");
		document.body.replaceChildren();
		const old = await rail(new CloudRpcError("qorpera_read_threads", { message: "No", code: "PGRST202" }, 404));
		expect(old.made.el.querySelector(".session-new")!.textContent).toBe("New session");
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		expect(old.client.list).toHaveBeenCalledOnce();
	});

	describe("a pause at hand", () => {
		const pause = () => all(".thread-page-pause button").map((item) => item.textContent);
		const working = { now: "working", state: "at_work", needsYou: 0 } as const;

		it("stands beside what the agent does, takes one press, and has the way back in the same place", async () => {
			const { client, refresh } = await opened(page({ thread: thread(working) }));
			expect(pause()).toEqual(["Put it on pause"]);
			expect([...document.querySelector(".thread-page-now")!.children].map((item) => item.className)).toEqual([
				"thread-page-state is-working",
				"thread-page-pause",
			]);
			client.change.mockResolvedValueOnce({ ...thread(working), state: "paused", now: "stopping" } as never);
			await press("Put it on pause", ".thread-page-pause");
			expect(client.change.mock.calls[0]?.slice(0, 2)).toEqual([THREAD, { state: "paused" }]);
			await refresh(page({ thread: thread({ ...working, state: "paused", now: "stopping" }) }));
			expect(pause()).toEqual(["Let it go on"]);
			await press("Let it go on", ".thread-page-pause");
			expect(client.change.mock.calls[1]?.slice(0, 2)).toEqual([THREAD, { state: "at_work" }]);
		});

		it("is there while it works or is paused, and only for who may", async () => {
			for (const [now, state, shown] of [
				["next", "at_work", 0],
				["needs_you", "at_work", 0],
				["ended", "ended", 0],
				["paused", "paused", 1],
			] as const) {
				const open = await opened(page({ thread: thread({ ...working, now, state }) }));
				expect([now, pause().length]).toEqual([now, shown]);
				open.view.el.remove();
			}
			await opened(page({ thread: thread(working), mayWrite: false, mayNotWrite: "reader" }));
			expect(pause()).toEqual([]);
		});

		it("says why it could not be paused", async () => {
			const { client } = await opened(page({ thread: thread(working) }));
			client.change.mockRejectedValueOnce(
				new CloudRpcError("qorpera_change_thread", { message: "No", code: "57014" }),
			);
			await press("Put it on pause", ".thread-page-pause");
			expect(document.querySelector<HTMLElement>(".thread-page-problem")!.hidden).toBe(false);
		});
	});

	describe("what the database says of a press", () => {
		const LETTER = { letterId: id(950), to: ["ole@example.com"], subject: "Your brakes", word: null } as const;

		it("goes by the sign of a letter and not by its sentence, whoever the line is from", async () => {
			const member = { kind: "member", name: "Anna", number: null } as const;
			await opened(
				page({
					entries: [
						entry(1, {
							from: member,
							says: "A sentence for the agent.",
							letter: { ...LETTER, kind: "no", word: "Too long." },
						}),
						entry(2, { from: PLATFORM, says: "Another sentence.", letter: { ...LETTER, kind: "lapsed" } }),
						entry(3, {
							from: member,
							says: 'Yes to your letter to kim@example.com, "Hello". It is on its way.',
						}),
					],
					handIns: [],
				}),
			);
			expect(all(".thread-event > span").map((item) => item.textContent)).toEqual([
				"Anna said no to the letter to ole@example.com: “Your brakes”Too long.",
				"The yes to the letter to ole@example.com was never used and no longer holds: “Your brakes”",
				"Anna said yes to the letter to kim@example.com",
			]);
		});

		it("never puts a sentence in somebody's mouth where the sign of a letter is one it does not know", async () => {
			const member = { kind: "member", name: "Anna", number: null } as const;
			const sentence = 'Yes to your letter to kim@example.com, "Hello". A sentence nobody here has seen.';
			const raw = JSON.parse(
				JSON.stringify(
					page({
						entries: [
							entry(1, { from: member, says: sentence }),
							entry(2, { from: PLATFORM, says: sentence }),
							entry(3, { from: member, says: sentence }),
						],
						handIns: [],
					}),
				),
			);
			raw.entries[0].letter = { ...LETTER, kind: "a kind of tomorrow" };
			raw.entries[1].letter = { ...LETTER, kind: "a kind of tomorrow" };
			raw.entries[2].letter = null;
			await opened(parseThreadPage(raw));
			expect(all(".thread-event > span").map((item) => item.textContent)).toEqual([
				"Anna answered about a letter",
				"There is news of a letter",
				"Anna said yes to the letter to kim@example.com",
			]);
			expect(text(".thread-log")).not.toContain("nobody here has seen");
		});

		it("says you to the one who reads it, by a sign as by a sentence", async () => {
			const me = { kind: "member", name: "Ida", number: null } as const;
			const said = page({
				entries: [
					entry(1, { from: me, letter: { ...LETTER, kind: "yes" } }),
					entry(2, { from: me, letter: { ...LETTER, kind: "again" } }),
					entry(3, {
						from: me,
						says: "I am sending my letter to kim@example.com once more. Do not send yours.",
					}),
				],
				handIns: [],
			});
			const { controller, refresh } = await opened(said);
			named(controller);
			await refresh(said);
			expect(all(".thread-event > span").map((item) => item.textContent)).toEqual([
				"You said yes to the letter to ole@example.com: “Your brakes”",
				"You are sending the letter to ole@example.com once more: “Your brakes”",
				"You are sending the letter to kim@example.com once more",
			]);
		});

		it("calls the one who reads it du, and never dig, where they did something", async () => {
			onTestFinished(() => void setLanguagePreference("en"));
			setLanguagePreference("da");
			const me = { kind: "member", name: "Ida", number: null } as const;
			const others = [
				{ by: "Ida", byUserId: userA.id, to: "ole@example.com", at: back(5), subject: "Hej", state: "maybe_sent" },
			] as const;
			const kinds = ["yes", "no", "corrected", "again", "left"] as const;
			const said = page({
				entries: [
					...kinds.map((kind, at) => entry(at + 1, { from: me, letter: { ...LETTER, kind } })),
					entry(9, { from: PLATFORM, letter: { ...LETTER, kind: "others", others } }),
				],
				handIns: [],
			});
			const { controller, refresh } = await opened(said);
			named(controller);
			await refresh(said);
			const lines = all(".thread-event > span").map((item) => item.textContent ?? "");
			expect(lines).toHaveLength(6);
			for (const line of lines.slice(0, 5)) expect(line).toMatch(/^Du [a-zæøå]+ /);
			expect(lines[5]).toContain(" Du har måske skrevet til ole@example.com ");
			expect(lines.join(" ")).not.toMatch(/\bdig\b/i);
		});

		it("says who took a piece back beside who said yes, also where nobody knows the minute", async () => {
			const answered = { yes: true, byUserId: userA.id, at: null, takenBack: { byUserId: userA.id, at: null } };
			const raw = JSON.parse(
				JSON.stringify(page({ handIns: [{ ...SITE, state: "undone", mayDecide: false, answered }] })),
			);
			await opened(parseThreadPage(raw));
			expect(text(".thread-thing")).toContain("You said yes. You took it back.");
		});

		it("reads who else has written, and keeps the line where one of them can not be read", () => {
			const other = {
				by: "Kim",
				byUserId: null,
				to: "ole@example.com",
				at: back(5),
				subject: "Hello",
				state: "maybe_sent",
			};
			const read = (others: unknown) =>
				parseThreadPage({
					...JSON.parse(JSON.stringify(page({ entries: [entry(1, { from: PLATFORM, says: "While…" })] }))),
					entries: [
						{
							...JSON.parse(JSON.stringify(entry(1, { from: PLATFORM, says: "While…" }))),
							letter: { ...LETTER, kind: "others", others },
						},
					],
				}).entries;
			expect(read([other])[0]?.letter?.others).toEqual([other]);
			expect(read([{ ...other, state: "unheard of" }])).toHaveLength(1);
		});
	});

	describe("a yes that puts a page live", () => {
		const OURS = { autoPublish: false, yesPutsLive: true } as const;
		const shown = { [SITE.changeId!]: "a".repeat(40) };
		const piece = (n: number, title: string, landed = true) => ({
			changeId: id(n),
			sessionId: id(n + 1),
			title,
			headSha: String(n % 10).repeat(40),
			landed,
			takenBack: false,
		});
		const goes =
			(open: boolean, ...all: GoesLive["goes"]) =>
			(surfaces: ReturnType<typeof fakeSurfaces>) =>
				void surfaces.readGoesLive.mockImplementation(async (surfaceId) => ({
					surfaceId,
					public: open,
					beyond: BEYOND,
					goes: all,
				}));

		it("does what its button says: it goes live with the yes, and nothing else does", async () => {
			const { surfaces } = await opened(page({ handIns: [SITE] }), { website: OURS, prepare: goes(true) });
			expect([text(".thread-yes h3"), text(".thread-yes-reach")]).toEqual([
				"May this go live?",
				"The page is public, so everybody sees it at once.",
			]);
			await press("Yes, put it live");
			expect(surfaces.yesPutsItLive.mock.calls).toEqual([[SITE.sessionId, shown, {}]]);
			expect(surfaces.answerShownWork).not.toHaveBeenCalled();
		});

		it("names all that goes live with it, and carries exactly that", async () => {
			const { surfaces } = await opened(page({ handIns: [SITE] }), {
				website: OURS,
				prepare: goes(false, piece(701, "A map"), piece(703, "New hours", false)),
			});
			expect(text(".thread-yes-acts > .thread-yes-reach")).toBe(
				"Together with: A map and New hours, which already have a yes. Only you in the company can see the page so far.",
			);
			await press("Yes, put it live");
			expect(surfaces.yesPutsItLive.mock.calls[0]?.[2]).toEqual({
				[id(701)]: "1".repeat(40),
				[id(703)]: "3".repeat(40),
			});
		});

		it("names what it takes away as well, for that changes the page outside too", async () => {
			const { surfaces } = await opened(page({ handIns: [SITE] }), {
				website: OURS,
				prepare: goes(true, { ...piece(701, "The old map"), takenBack: true }),
			});
			expect(text(".thread-yes")).toContain("It also takes away what was taken back: The old map.");
			expect(text(".thread-yes")).not.toContain("Together with");
			await press("Yes, put it live");
			expect(surfaces.yesPutsItLive.mock.calls[0]?.[2]).toEqual({ [id(701)]: "1".repeat(40) });
		});

		it.each([
			["it was never live", { first: true }, "The page has not been live before, so all of it goes live."],
			[
				"GitHub",
				{ fromGitHub: true },
				"The page also follows GitHub. What has come from there since last time goes live too.",
			],
			[
				"an app in the same code",
				{ apps: ["The portal"] },
				"It shares its code with The portal. What has come from there since last time can go live too.",
			],
			["anything else", { other: true }, "Something else has come into the code since last time. It goes live too."],
			["nothing", {}, ""],
		])("says what goes live that no change here stands for: %s", async (_what, beside, words) => {
			await opened(page({ handIns: [SITE] }), {
				website: OURS,
				prepare: (surfaces) =>
					void surfaces.readGoesLive.mockImplementation(async (surfaceId) => ({
						surfaceId,
						public: true,
						beyond: { ...BEYOND, ...beside },
						goes: [],
					})),
			});
			expect(text(".thread-yes-reach")).toBe(`${words} The page is public, so everybody sees it at once.`.trim());
		});

		it("takes no yes before it knows all that goes along", async () => {
			let tell: ((goes: GoesLive) => void) | undefined;
			const known = new Promise<GoesLive>((done) => {
				tell = done;
			});
			const { surfaces } = await opened(page({ handIns: [SITE] }), {
				website: OURS,
				prepare: (given) => void given.readGoesLive.mockReturnValue(known),
			});
			const yes = () => all(".thread-yes-acts .btn-primary")[0] as HTMLButtonElement;
			expect([yes().disabled, text(".thread-yes-may")]).toEqual([true, "Looking at what else goes live with it."]);
			tell?.({ surfaceId: SITE.thing.surfaceId, public: true, beyond: BEYOND, goes: [] });
			await settle();
			expect([yes().disabled, document.querySelector(".thread-yes-may")]).toEqual([false, null]);
			expect(surfaces.readGoesLive).toHaveBeenCalledTimes(1);
		});

		it("promises nothing where that can not be read", async () => {
			await opened(page({ handIns: [SITE] }), {
				website: OURS,
				prepare: (given) => void given.readGoesLive.mockRejectedValue(new Error("offline")),
			});
			expect(text(".thread-yes-acts .btn-primary")).toBe("Yes, approve it");
		});

		it("shows what has come when a yes is refused for it, and asks again", async () => {
			const { surfaces } = await opened(page({ handIns: [SITE] }), { website: OURS, prepare: goes(true) });
			surfaces.yesPutsItLive.mockRejectedValueOnce(
				new CloudRpcError("qorpera_yes_puts_it_live", {
					message: "More",
					code: "55000",
					details: "more_goes_live",
				}),
			);
			goes(true, piece(701, "A map"))(surfaces);
			await press("Yes, put it live");
			await settle();
			expect(text(".thread-yes")).toContain("More has come to the page since. Look at it, and say yes again.");
			expect(text(".thread-yes")).toContain("Together with: A map, which already has a yes.");
			await vi.advanceTimersByTimeAsync(2_000);
			await press("Yes, put it live");
			expect(surfaces.yesPutsItLive.mock.calls.map((call) => Object.keys(call[2]))).toEqual([[], [id(701)]]);
		});

		it("says that it is in and not live where more came before it landed, and puts live what one sees there", async () => {
			const landed = { ...SITE, state: "landed" as const, mayDecide: false };
			const went = entry(7, { kind: "landed", from: PLATFORM, handInId: SITE.handInId, at: back(5) });
			const own = { ...piece(0, SITE.title), changeId: SITE.changeId! };
			const { surfaces } = await opened(page({ entries: [went], handIns: [landed] }), {
				website: { ...OURS, unpublishedChangeCount: 2 },
				prepare: goes(true, own, piece(701, "A map")),
			});
			expect(text(".thread-outcome b")).toBe("Approved, not live yet");
			expect(text(".thread-outcome .thread-yes-note")).toBe("Together with: A map, which already has a yes.");
			expect(text(".thread-thing li > span")).toBe("Approved, not live yet");
			await press("Put 2 changes live", ".thread-outcome");
			expect(surfaces.putLiveWhatWasShown.mock.calls).toEqual([
				[SITE.thing.surfaceId, { [SITE.changeId!]: "0".repeat(40), [id(701)]: "1".repeat(40) }],
			]);
			expect(surfaces.publishSurface).not.toHaveBeenCalled();
		});

		it("says no as ever, and leaves a page that publishes by itself to do so", async () => {
			const first = await opened(page({ handIns: [SITE] }), { website: OURS });
			await press("No");
			await press("Say no to it");
			expect([
				first.surfaces.yesPutsItLive.mock.calls.length,
				first.surfaces.answerShownWork.mock.calls[0]?.[2],
			]).toEqual([0, false]);
			first.view.el.remove();
			const { surfaces } = await opened(page({ handIns: [SITE] }), {
				website: { autoPublish: true, yesPutsLive: true },
			});
			await press("Yes, put it live");
			expect([surfaces.yesPutsItLive.mock.calls.length, surfaces.answerShownWork.mock.calls[0]?.[2]]).toEqual([
				0,
				true,
			]);
		});

		it("promises nothing where the database can not do it yet", async () => {
			const { surfaces } = await opened(page({ handIns: [SITE] }), { website: { autoPublish: false } });
			expect([text(".thread-yes h3"), text(".thread-yes-reach")]).toEqual([
				"May this be approved?",
				"It goes live only when somebody presses “Put it live” after that.",
			]);
			await press("Yes, approve it");
			expect([surfaces.yesPutsItLive.mock.calls.length, surfaces.answerShownWork.mock.calls.length]).toEqual([0, 1]);
		});

		it("says that it could not be put live, and offers it again", async () => {
			const { surfaces } = await opened(page({ handIns: [{ ...SITE, state: "landed", mayDecide: false }] }), {
				website: { ...OURS, publishStatus: "failed", unpublishedChangeCount: 1 },
				prepare: goes(true, { ...piece(700, SITE.title), changeId: SITE.changeId! }),
			});
			expect(text(".thread-thing li > span")).toBe("Approved, but it could not be put live");
			expect(all(".thread-thing .btn").map((item) => item.textContent)).toContain("Put it live");
			await press("Put it live");
			expect(surfaces.putLiveWhatWasShown.mock.calls).toEqual([
				[SITE.thing.surfaceId, { [SITE.changeId!]: "0".repeat(40) }],
			]);
		});

		it("says that it goes live until it is there", async () => {
			await opened(page({ handIns: [{ ...SITE, state: "landed", mayDecide: false }] }), {
				website: { ...OURS, publishStatus: "publishing" },
			});
			expect(text(".thread-thing li > span")).toBe("Goes live now");
		});

		describe("that only the company can see", () => {
			const live = entry(7, { kind: "live", from: PLATFORM, handInId: SITE.handInId, at: back(5) });
			const lives = page({
				entries: [live],
				handIns: [{ ...SITE, state: "live", mayDecide: false, changedAt: back(5) }],
			});
			const buttons = () => all(".thread-outcome button").map((item) => item.textContent);

			it("is opened to everybody by a press of its own, asked twice, and only by who may", async () => {
				const member = await opened(lives, { website: OURS, state: "closed" });
				expect(text(".thread-outcome b")).toMatch(/^Live since .*, for you in the company only$/);
				expect(buttons()).not.toContain("Make it public for everybody");
				member.view.el.remove();
				const { openToEverybody } = await opened(lives, { website: OURS, state: "closed", owner: true });
				await press("Make it public for everybody");
				expect([openToEverybody.mock.calls.length, buttons()[0]]).toEqual([
					0,
					"Open it to everybody on the internet?",
				]);
				await press("Open it to everybody on the internet?");
				expect(openToEverybody.mock.calls).toEqual([[id(640)]]);
			});

			it("offers it no more once it is public", async () => {
				await opened(lives, { website: OURS, state: "live", owner: true });
				expect(buttons()).not.toContain("Make it public for everybody");
			});

			it("says why it could not be opened", async () => {
				const { openToEverybody } = await opened(lives, { website: OURS, state: "closed", owner: true });
				openToEverybody.mockRejectedValueOnce(
					new CloudRpcError("qorpera_set_company_site_public", {
						message: "PUBLIC_SITES_DISABLED",
						code: "42501",
					}),
				);
				await press("Make it public for everybody");
				await press("Open it to everybody on the internet?");
				expect(document.querySelector(".thread-page")!.textContent).toContain(
					"Sites cannot go live for everyone yet.",
				);
			});
		});
	});

	describe("as a person meets it in a real browser", () => {
		const EXAMPLE = threadExample.qorpera_read_agreements.answer as unknown as Agreements;
		const promise = (more: object = {}) =>
			({
				...EXAMPLE.standing[0]!,
				thread: { ...EXAMPLE.standing[0]!.thread, threadId: THREAD },
				needsYou: true,
				mayAnswer: ["seen", "cannot"],
				...more,
			}) as Agreements["standing"][number];
		const waits = thread({ now: "needs_you", needsYou: 1, waits: [], asks: null, wordOf: null });

		it("shows the agreement that waits where the agent asks, and the line above leads to it", async () => {
			const { answerAgreement } = await opened(page({ thread: waits }), {
				agreements: {
					...EXAMPLE,
					standing: [
						promise(),
						promise({ agreementId: id(881), needsYou: false }),
						promise({ agreementId: id(882), thread: { ...EXAMPLE.standing[0]!.thread, threadId: id(883) } }),
					],
				},
			});
			expect(all(".thread-cards .agreement")).toHaveLength(1);
			await press("An agreement waits for your answer");
			expect(document.activeElement).toBe(document.querySelector(".thread-cards .agreements"));
			await press("Seen, I do it");
			expect(answerAgreement.mock.calls[0]?.slice(1, 2)).toEqual(["seen"]);
		});

		it("names it in the list as well, and counts it apart from what the agent asks", () => {
			const line = (needsYou: number, standing: Agreements["standing"], more: object = {}) =>
				threadRows(profileA.profileId, [thread({ ...waits, needsYou, ...more })], NOW, { ...EXAMPLE, standing })
					.needs[0]!.line;
			expect(line(1, [promise()])).toBe("An agreement waits for your answer");
			expect(line(1, [promise()], { wordOf: undefined })).toBe("An agreement waits for your answer");
			expect(line(2, [promise(), promise({ agreementId: id(881) })])).toBe("2 agreements wait for your answer");
			expect(line(2, [promise()])).toBe("2 things wait for you");
			expect(line(1, [promise({ needsYou: false })])).toBe("1 thing waits for you");
			const both = {
				...waits,
				needsYou: 2,
				waits: [{ handInId: SITE.handInId, title: "Prices", before: 0, since: back(90) }],
			};
			for (const wordOf of [null, undefined])
				expect(threadStands(thread({ ...both, wordOf }), NOW, 1).doing).toMatch(
					/^2 things wait for you, the oldest since .*\. It does nothing more until then\.$/,
				);
		});

		it("tells one truth in the list: an agreement once, and nobody at work only where nobody is", async () => {
			const controller = await company();
			const agreements = new CompanyAgreements(
				{ read: async () => ({ ...EXAMPLE, standing: [promise()] }), answer: vi.fn() },
				controller.signal,
			);
			attachAgreements(controller, agreements);
			agreements.setActive(true);
			await settle();
			const need = {
				kind: "agreement",
				title: "Look at the kitchen",
				what: null,
				count: 1,
				surfaceSlug: null,
				surfaceTitle: null,
				sessionId: promise().agreementId,
				conversationId: null,
				staffAgentId: null,
				since: back(5),
			};
			const view = {
				working: [],
				waiting: [],
				workingElsewhere: 0,
				needs: [need],
				still: null,
			} as unknown as CompanySessionsView;
			const list = new SessionList(controller, () => undefined);
			document.body.append(list.el);
			const shown = (now: ThreadSummary["now"], needsYou: number) => {
				list.update(
					view,
					NOW,
					undefined,
					threadRows(profileA.profileId, [thread({ ...waits, now, needsYou })], NOW, agreements.state.view),
				);
				return [
					all(".session-list .session-row").length,
					text(".session-list-group.is-working:not([hidden]) .session-list-none:not([hidden])"),
				];
			};
			expect(shown("working", 1)).toEqual([1, null]);
			expect(shown("needs_you", 1)).toEqual([1, "Nobody right now"]);
			expect(shown("rests", 0)).toEqual([2, "Nobody right now"]);
			expect(threadLine(thread({ now: "stopping", needsYou: 0, doing: "Reads the letters" }), NOW)).toBe(
				"Is stopping",
			);
		});

		it("says what was pressed as a quiet line, and nothing that was written for the agent", async () => {
			await opened(
				page({
					entries: [
						entry(1, {
							kind: "said",
							from: IDA,
							says: 'Yes to your letter to ole@example.com, "Brakes". It is on its way, word for word as you wrote it. Do not send it again.',
						}),
						entry(2, { kind: "said", from: PLATFORM, says: "Do what you like with this." }),
						entry(3, {
							kind: "round_ended",
							from: PLATFORM,
							says: "This round moved nothing. All other work is welcome. You left: The prices are in.",
						}),
						entry(4, { kind: "goal_changed", from: PLATFORM, says: "Taken back: Three rounds moved nothing." }),
					],
				}),
			);
			expect(all(".thread-word")).toEqual([]);
			expect(all(".thread-event > span").map((item) => item.textContent)).toEqual([
				`${IDA.name} said yes to the letter to ole@example.com`,
				"Where it stands: The prices are in.",
				"It gave its goal back",
			]);
		});

		it("says in an empty conversation that it has not begun", async () => {
			const { refresh } = await opened(
				page({ thread: thread({ now: "next" }), entries: [], handIns: [], before: null }),
			);
			const line = () => document.querySelector<HTMLElement>(".thread-not-begun")!;
			expect([line().hidden, line().textContent]).toEqual([
				false,
				"It has not begun yet. You can write to it already, and it reads that first.",
			]);
			await refresh(
				page({
					thread: thread({ now: "working" }),
					entries: [entry(1, { kind: "said", says: "I begin." })],
					handIns: [],
				}),
			);
			expect(line().hidden).toBe(true);
		});

		it("shows no answer as chosen already", async () => {
			await opened(
				page({
					entries: [
						entry(1, {
							kind: "asked",
							says: "Which hours?",
							question: { askId: id(61), options: ["Weekdays", "Saturday"], answeredBy: null },
						}),
					],
				}),
			);
			expect(all(".thread-question .btn-primary")).toEqual([]);
		});

		it("asks only who may answer to answer, and says that it goes live once that was pressed", async () => {
			const shown = { title: "Prices", changeId: id(71) };
			await opened(page({ handIns: [{ ...SITE, ...shown, state: "waiting", mayDecide: false }] }), { reader: true });
			expect(all(".thread-thing li .btn").map((item) => item.textContent)).toEqual(["See it"]);
			document.body.replaceChildren();
			await opened(page({ handIns: [{ ...SITE, ...shown, state: "landed" }] }), {
				website: { autoPublish: false, publishStatus: "publishing", unpublishedChangeCount: 1 },
			});
			expect(text(".thread-thing li > span")).toBe("Goes live now");
		});

		it("names whoever is asked in one way, and a member without a name too", () => {
			const gone = thread({ now: "back", whyCode: "back_stuck", needsYou: 0, waits: [], startedBy: "Old name" });
			expect(nowWords({ ...gone, wordOf: { you: false, name: "Anna" } }, NOW)).toBe("Gave its goal back to Anna");
			expect(nowWords({ ...gone, wordOf: { you: false, name: "" } }, NOW)).toBe("Gave its goal back to a member");
			expect(nowWords(gone, NOW)).toBe("Gave its goal back to Old name");
			expect(parseThread({ ...PAGE.thread, wordOf: { you: false, name: " " } }).wordOf).toEqual({
				you: false,
				name: "",
			});
		});
	});
});
