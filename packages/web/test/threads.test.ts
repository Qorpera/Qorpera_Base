// @vitest-environment jsdom
import {
	type ThreadPage as Page,
	type SurfaceWorkspace,
	THREAD_CARRIES,
	THREAD_ENTRY_KINDS,
	THREAD_HAND_IN_STATES,
	THREAD_NOW,
	type ThreadEntry,
	type ThreadHandIn,
	type ThreadList,
	type ThreadSummary,
} from "@qorpera/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { threadExample } from "../../contracts/test/thread-example.ts";
import { AgentThread } from "../src/app/agent-thread.ts";
import { CompanyController } from "../src/app/company.ts";
import { attachCompanySessions, CompanySessions } from "../src/app/company-sessions.ts";
import { parseRoute, routeHash, surfaceHash } from "../src/app/router.ts";
import { attachSurfaces } from "../src/app/surfaces-store.ts";
import {
	carriesWords,
	entryLook,
	mayNotWriteWords,
	nowWords,
	piecesOf,
	resultState,
	threadStands,
} from "../src/app/thread-words.ts";
import { attachThreads, type ThreadSurfaces, Threads, threadsOn } from "../src/app/threads.ts";
import { NewThread } from "../src/app/views/new-thread.ts";
import { SessionRail } from "../src/app/views/session-rail.ts";
import { ThreadPage } from "../src/app/views/thread-page.ts";
import { CloudRpcError } from "../src/cloud/client.ts";
import type { CompanySessionsView } from "../src/cloud/company-sessions.ts";
import { parseThreadPage, parseThreads, type ThreadsClient } from "../src/cloud/threads.ts";
import { linkHref } from "../src/ui/dom.ts";
import { setLanguagePreference } from "../src/ui/preferences.ts";
import { fixture, id, profileA, stubFigureMotion, team, userA } from "./fixtures.ts";
import { fakeClient, previewFrame, storeWith, summary as surface } from "./surface-fixtures.ts";

const LIST = threadExample.qorpera_read_threads.answer as ThreadList;
const PAGE = threadExample.qorpera_read_thread.answer as unknown as Page;
const THREAD = PAGE.thread.threadId;
const SITE = PAGE.handIns[0]!;
const APP: ThreadHandIn = {
	...SITE,
	handInId: id(520),
	sessionId: id(521),
	changeId: id(522),
	thing: { surfaceId: id(523), slug: "app", title: "App" },
	title: "Pick a time",
	summary: "One picks a day and an hour.",
};
const NOW = Date.parse("2027-01-04T10:00:00Z");
const back = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const IDA = { kind: "member", name: "Ida", number: null } as const;
const SELF = { kind: "thread", name: "Booking", number: 1 } as const;
const PLATFORM = { kind: "platform", name: "Qorpera", number: null } as const;

const thread = (changes: Partial<ThreadSummary> = {}): ThreadSummary => ({ ...PAGE.thread, ...changes });
const entry = (seq: number, changes: Partial<ThreadEntry> = {}): ThreadEntry => ({
	seq,
	at: back(2_100 - seq),
	round: null,
	kind: "said",
	from: SELF,
	says: `Line ${seq}`,
	handInId: null,
	question: null,
	about: null,
	found: null,
	...changes,
});
const page = (changes: Partial<Page> = {}): Page => ({ ...PAGE, heardTo: 9_999, handIns: [], ...changes });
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
			previewState: {
				surfaceId,
				mode: "single",
				primary: previewFrame({ toggledChangeIds: toggled }),
				compareFrames: [],
			},
		}) as unknown as SurfaceWorkspace;
	const shown = new Map<string, readonly string[]>();
	return {
		answerShownWork: vi.fn(async (_session: string, _shown: object, _yes: boolean) => ({}) as never),
		publishSurface: vi.fn(async () => ({}) as never),
		undoSurfaceChange: vi.fn(async () => ({}) as never),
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

async function opened(
	shown: Page,
	options: {
		owner?: boolean;
		reader?: boolean;
		open?: Open;
		website?: Partial<ReturnType<typeof surface>>;
		state?: string;
	} = {},
) {
	const controller = await company(options.website);
	if (options.state) {
		const made = [{ id: SITE.thing.surfaceId, state: options.state }];
		const before = new CompanySessions(async () => ({ made }) as unknown as CompanySessionsView, controller.signal);
		attachCompanySessions(controller, before);
		before.setActive(true);
	}
	const { client, now } = fakeThreads({ page: shown });
	const surfaces = fakeSurfaces(options.open);
	const threads = new Threads(client, surfaces as unknown as ThreadSurfaces, profileA.profileId, controller.signal);
	attachThreads(controller, threads);
	threads.setActive(true);
	const gone = vi.fn();
	const source = new AgentThread(controller, threads, THREAD, {
		live: () => document.createElement("span"),
		isOwner: () => options.owner === true,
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
	return { controller, client, surfaces, threads, view, gone, refresh, room: threads.room(THREAD) };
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
			nowWords({ now, restsUntil: null }, NOW),
			nowWords({ now, restsUntil: back(-60) }, NOW),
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
			if (kind === "passed" && state === "waiting") expect(look).toEqual({ as: "none" });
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
				handIns: [{ ...SITE, title: "Second try", state: "landed" }],
			}),
		);
		expect(all(".thread-event > span").map((item) => item.textContent)).toEqual([
			"Finished for Website: First try",
			"Sent back to be mended: First try",
			"Finished for Website: Second try",
			"Sent back to be mended: SecondThe button lies under the keyboard.",
			"Approved: Second try",
		]);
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
			"Published, but not open to the public",
			event("Published: Prices"),
		]);
		expect(both({ ...website, seen: undefined })).toEqual(["Published", event("Published: Prices")]);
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
			doing: "1 thing waits for you",
		});
		expect(stands({ now: "working", needsYou: 1, doing: "Reads" })).toMatchObject({
			says: "Working now",
			doing: "Reads",
		});
		expect(stands({ now: "rests", needsYou: 0, nowWhy: "2 rounds in a row moved nothing." }).doing).toBe(
			"The last time moved nothing.",
		);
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
			says: "Book a time from the front page no longer fits what is live. The thread is mending it.",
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
		expect(text(".thread-page-problem")).toBe("This thread could not be read just now. Trying again.");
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
			"IdaMake the button bigger.Sent. It reads this after the step it is in.",
		]);
		await refresh({ ...shown, entries: [entry(1), mine(5, "Make the button bigger.")], heardTo: 5 });
		expect(text(".thread-word")).toBe("IdaMake the button bigger.Heard");
		await refresh({
			...shown,
			thread: thread({ now: "paused" }),
			entries: [entry(1), mine(5, "Make the button bigger."), mine(6, "And blue.")],
			heardTo: 5,
		});
		expect(all(".thread-word .thread-mark").map((item) => item.textContent)).toEqual([
			"Sent. It reads this when it goes on.",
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
		expect(text(".thread-may-not")).toBe("Only the member whose plan pays for this thread can write in it.");
		expect(text(".thread-log")).toContain("Line 1");
		expect(all(".thread-page-more, .thread-goal button")).toHaveLength(0);
	});
});

describe("what needs a person", () => {
	const asked = entry(4, {
		kind: "asked",
		says: "May one book on a Sunday?",
		question: { askId: id(61), options: ["Yes", "No"], answeredBy: null },
	});

	it("puts a question with its answers as buttons, and takes one answer", async () => {
		const { client } = await opened(page({ entries: [entry(1), asked] }));
		expect(text(".thread-ask-text")).toContain("May one book on a Sunday?");
		client.write.mockImplementation((() => new Promise(() => {})) as never);
		await press("Yes");
		expect(client.write.mock.calls[0]).toEqual([THREAD, expect.any(String), "Yes", { answers: id(61) }]);
		expect(document.querySelector(".thread-ask")).toBeNull();
		expect(all(".thread-log > *, .thread-sent > *").map((item) => item.textContent?.trim())).toEqual([
			"Line 1",
			"May one book on a Sunday?",
			"YesSending",
		]);
	});

	it("takes what one types for the answer, and finds a question further up", async () => {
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
		expect(text(".thread-ask-text")).toContain("May one book on a Sunday?");
		await type("Only in summer");
		expect(client.write.mock.calls.at(-1)?.slice(2)).toEqual(["Only in summer", { answers: id(61) }]);
	});

	it("shows what a word answers, and lets one write something else while the question stays open", async () => {
		const { client } = await opened(page({ entries: [entry(1), asked] }));
		const input = document.querySelector<HTMLTextAreaElement>(".thread-input")!;
		expect([text(".thread-about"), input.placeholder]).toEqual(["Answers: May one book on a Sunday?", "Your answer"]);
		expect(document.getElementById(input.getAttribute("aria-describedby")!)!.textContent).toContain("Answers:");
		let seq = 900;
		client.write.mockImplementation((async (_thread: string, _client: string, says: string) =>
			entry(seq++, { from: IDA, says })) as never);
		await press("Write something else, and leave the question open");
		expect(document.querySelector<HTMLElement>(".thread-about")!.hidden).toBe(true);
		expect(input.placeholder).toBe("Say something. The question stays open.");
		await type("Make the button bigger");
		await type("And blue");
		expect(client.write.mock.calls.map((call) => call[3])).toEqual([{}, {}]);
		expect(text(".thread-ask-text")).toContain("May one book on a Sunday?");
		await press("Answer in your own words");
		expect([text(".thread-about"), document.activeElement]).toEqual(["Answers: May one book on a Sunday?", input]);
		input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		expect(input.placeholder).toBe("Say something. The question stays open.");
		await press("Answer in your own words");
		await type("Only in summer");
		expect(client.write.mock.calls.at(-1)?.[3]).toEqual({ answers: id(61) });
	});

	it("opens at the question when things wait for a yes as well", async () => {
		const tops = new Map([
			["thread-ask", 300],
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
		tops.set("thread-ask", 100);
		await opened(page({ entries: [entry(1), asked], handIns: [SITE, APP] }));
		expect(seen).toContain("thread-scroll -144");
		seen.length = 0;
		tops.set("thread-word", -400);
		await press("Write something else, and leave the question open");
		await type("Make the button bigger");
		expect(seen).toContain("thread-scroll -644");
	});

	it("never turns words into the answer to a question that came while they were written", async () => {
		const { client, refresh } = await opened(page({ entries: [entry(1)] }));
		const input = document.querySelector<HTMLTextAreaElement>(".thread-input")!;
		input.value = "Make the button big";
		input.dispatchEvent(new Event("input"));
		await refresh(page({ entries: [entry(1), asked] }));
		expect(document.querySelector<HTMLElement>(".thread-about")!.hidden).toBe(true);
		expect(input.placeholder).toBe("Say something. The question stays open.");
		await type("Make the button bigger");
		expect(client.write.mock.calls.at(-1)?.slice(2)).toEqual(["Make the button bigger", {}]);
		expect(text(".thread-ask-text")).toContain("May one book on a Sunday?");
	});

	it("asks for a yes to each of two things, with what the stranger saw, once", async () => {
		const passed = entry(6, { kind: "passed", from: PLATFORM, says: SITE.title, handInId: SITE.handInId });
		const { surfaces } = await opened(page({ entries: [entry(1), passed], handIns: [SITE, APP] }));
		expect(all(".thread-yes").map((item) => item.getAttribute("aria-label"))).toEqual([
			"Website: May this go live?",
			"App: May this go live?",
		]);
		expect(text(".thread-log")).not.toContain("A stranger tried it");
		expect(
			all(".thread-page").map((item) => item.textContent!.split("I booked Wednesday at ten.").length - 1),
		).toEqual([2]);
		expect(all(".thread-thing-line a").map((item) => item.textContent)).toEqual(["Website", "App"]);
		expect(all(".thread-thing-view.is-door")).toHaveLength(2);
		await press("Yes, put it live", ".thread-yes:nth-of-type(2)");
		expect(surfaces.answerShownWork.mock.calls).toEqual([[APP.sessionId, { [APP.changeId!]: HEAD }, true]]);
	});

	it("keeps the keyboard where the card stood once it is answered", async () => {
		const { client } = await opened(page({ handIns: [SITE, APP] }));
		client.page.mockResolvedValueOnce(page({ handIns: [SITE, APP] }));
		client.page.mockResolvedValue(page({ handIns: [APP] }));
		const yes = all(".thread-yes button")[0]!;
		yes.focus();
		await press("Yes, put it live");
		expect(all(".thread-yes")).toHaveLength(1);
		expect(document.activeElement).toBe(document.querySelector(".thread-cards"));
	});

	const handed = (seq: number, says: string) => entry(seq, { kind: "handed_in", says, handInId: SITE.handInId });
	const told = (seq: number, kind: ThreadEntry["kind"], title: string, saw = "") =>
		entry(seq, { kind, from: PLATFORM, says: title, handInId: SITE.handInId, about: { title, saw } });

	it("knows everything one yes covers, the oldest first", () => {
		const of = (...entries: ThreadEntry[]) => piecesOf({ ...SITE, title: "Opening hours" }, entries);
		const last = { title: "Opening hours", saw: SITE.tried!.saw };
		expect(of()).toEqual([last]);
		expect(of(handed(1, "Opening hours"), told(2, "passed", "Opening hours", "Older."))).toEqual([last]);
		expect(
			of(
				handed(1, "Prices"),
				told(2, "passed", "Prices", "I saw 249."),
				handed(3, "A map"),
				handed(4, "A photo"),
				told(5, "sent_back", "A photo", "It is too dark."),
				handed(6, "Opening hours"),
				told(7, "passed", "Opening hours", "I saw them."),
			),
		).toEqual([{ title: "Prices", saw: "I saw 249." }, { title: "A map" }, last]);
		expect(of(handed(1, "Prices"), told(2, "passed", "Prices"), { ...handed(3, "Else"), handInId: id(77) })).toEqual([
			{ title: "Prices", saw: "" },
			last,
		]);
	});

	it("lists every title one yes covers, with what the stranger saw of each", async () => {
		const shown = page({
			entries: [
				handed(1, "Prices"),
				told(2, "passed", "Prices", "I saw 249."),
				handed(3, "A map"),
				handed(4, SITE.title),
				told(5, "passed", SITE.title, SITE.tried!.saw),
			],
			handIns: [SITE],
		});
		const { surfaces } = await opened(shown);
		expect(text(".thread-yes-covers")).toBe("One yes covers these 3.");
		expect(all(".thread-yes-change").map((item) => [...item.children].map((part) => part.textContent))).toEqual([
			["Prices", "A stranger tried it: I saw 249."],
			["A map", "Nobody has tried this one by itself."],
			[SITE.title, SITE.summary, `A stranger tried it: ${SITE.tried!.saw}`],
		]);
		expect(document.querySelector(".thread-yes-seen")).toBeNull();
		expect(text(".thread-thing li")).toContain("Together with Prices and A map");
		await press("No, discard it");
		expect(surfaces.answerShownWork).not.toHaveBeenCalled();
		await press("Discard all of it for good?");
		expect(surfaces.answerShownWork).toHaveBeenCalledOnce();
	});

	it("reads back to where the waiting work began, and says so when it can not", async () => {
		const waits = { ...SITE, askedAt: back(2_000) };
		const late = (seq: number, item: ThreadEntry, minutes: number) => ({ ...item, seq, at: back(minutes) });
		const begin = [late(1, handed(1, "Prices"), 2_000), late(2, told(2, "passed", "Prices", "I saw 249."), 1_990)];
		const newest = [late(9, told(9, "passed", SITE.title, "I booked."), 10)];
		const first = { entries: newest, before: 9, handIns: [waits] };
		const { client, room, view } = await opened(page({ ...first, before: null }));
		expect(document.querySelector(".thread-yes-covers")).toBeNull();
		client.page.mockImplementation((async (_thread: string, before?: number) =>
			before === undefined ? page(first) : page({ entries: begin, before: null, handIns: [waits] })) as never);
		view.el.remove();
		const fresh = await opened(page(first));
		fresh.client.page.mockImplementation((async (_thread: string, before?: number) =>
			before === undefined
				? page({ ...first, thread: thread({ changedAt: back(1) }) })
				: page({ entries: begin, before: null, handIns: [waits] })) as never);
		await fresh.room.refresh();
		await settle();
		expect(room.state.before).toBeNull();
		expect(text(".thread-yes-covers")).toBe("One yes covers these 2.");
		fresh.view.el.remove();
		const broken = await opened(page(first));
		broken.client.page.mockImplementation((async (_thread: string, before?: number) => {
			if (before !== undefined) throw offline();
			return page({ ...first, thread: thread({ changedAt: back(1) }) });
		}) as never);
		await broken.room.refresh();
		await settle();
		expect(text(".thread-yes-covers")).toContain("what came before them, which could not be read");
	});

	it("says yes to what the card shows and nothing else, with or without a picture of it", async () => {
		const answer = async (open: Open, website = {}) => {
			const { surfaces, view } = await opened(page({ handIns: [SITE] }), { open, website });
			const shown = surfaces.getSurfaceWorkspace.mock.calls.length > 0;
			await press(Object.keys(website).length ? "Yes, use it" : "Yes, put it live");
			const problem = text(".thread-yes-problem");
			view.el.remove();
			return [surfaces.answerShownWork.mock.calls, problem, shown];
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
		await press("Yes, put it live");
		expect(surfaces.answerShownWork.mock.calls).toEqual([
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

	it("shows the reason when the database refuses a yes", async () => {
		const { surfaces } = await opened(page({ handIns: [SITE] }));
		surfaces.answerShownWork.mockRejectedValue(refusal("Finish verification before shipping this track"));
		await press("Yes, put it live");
		expect(text(".thread-yes-problem")).toContain("Finish verification before shipping this track");
		expect(all(".thread-yes button").map((item) => (item as HTMLButtonElement).disabled)).toEqual([
			false,
			false,
			false,
		]);
	});

	it("discards only on a second press, and writes about the thing when asked for a change", async () => {
		const { client, surfaces } = await opened(page({ handIns: [SITE] }));
		await press("No, discard it");
		expect(surfaces.answerShownWork).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(5_000);
		await press("No, discard it");
		expect(surfaces.answerShownWork).not.toHaveBeenCalled();
		await press("Discard it for good?");
		expect(surfaces.answerShownWork).toHaveBeenCalledExactlyOnceWith(
			SITE.sessionId,
			{ [SITE.changeId!]: HEAD },
			false,
		);
		await press("Ask for a change");
		expect(text(".thread-about")).toBe("About Book a time from the front page");
		await type("Say what it costs");
		expect(client.write.mock.calls.at(-1)?.[3]).toEqual({ handInId: SITE.handInId });
	});

	it("gives no buttons to somebody who may not say yes", async () => {
		await opened(page({ handIns: [{ ...SITE, mayDecide: false }] }));
		expect(all(".thread-yes button").map((item) => item.textContent)).toEqual(["Ask for a change"].slice(1));
		expect(text(".thread-yes-may")).toBe("It waits for somebody who may say yes to this.");
		expect(text(".thread-thing li")).toContain("Waits for a member's yes");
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
		expect(text(".thread-found-looked")).toBe("A stranger looked, and sees the same.");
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
		expect(all(".thread-thing li button").map((item) => item.textContent)).toEqual(["Ask it to take this back"]);
	});

	it("asks for what a yes does: on a page nobody can open yet, and on a host of the company's own", async () => {
		const closed = await opened(page({ handIns: [SITE] }), { state: "closed" });
		expect(all(".thread-yes button")[0]!.textContent).toBe("Yes, publish it");
		closed.view.el.remove();
		const own = { publishTarget: "github_pr", autoPublish: false, unpublishedChangeCount: 1 } as const;
		await opened(page({ handIns: [SITE, { ...SITE, handInId: id(91), state: "landed" }] }), { website: own });
		expect(all(".thread-yes button")[0]!.textContent).toBe("Yes, use it");
		await press("Look it through and send it");
		expect(location.hash).toBe(surfaceHash(profileA.profileId, "website"));
	});

	it("asks the thread to take back what is live, and never over words already written", async () => {
		const live = page({ handIns: [{ ...SITE, state: "live", mayDecide: false }] });
		const { client, surfaces } = await opened(live);
		const input = document.querySelector<HTMLTextAreaElement>(".thread-input")!;
		await press("Ask it to take this back");
		expect([text(".thread-about"), input.value]).toEqual([
			"About Book a time from the front page",
			"Please take this back.",
		]);
		expect(surfaces.undoSurfaceChange).not.toHaveBeenCalled();
		await type(input.value);
		expect(client.write.mock.calls.at(-1)?.slice(2)).toEqual(["Please take this back.", { handInId: SITE.handInId }]);
		input.value = "The price is wrong";
		await press("Ask it to take this back");
		expect(input.value).toBe("The price is wrong");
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
		await press("Settings of this thread");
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
		await press("Settings of this thread");
		expect(all(".thread-settings button").map((item) => item.textContent)).toEqual(["Pause it", "End it"]);
		expect(all(".thread-settings input, .thread-goal button")).toHaveLength(0);
	});

	it("tells stopping from paused, and both from what cannot work", () => {
		const words = (now: ThreadSummary["now"]) => nowWords({ now, restsUntil: null }, NOW);
		expect([words("stopping"), words("paused"), words("stopped")]).toEqual([
			"Is stopping",
			"Paused",
			"Cannot work right now",
		]);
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
			["Working now", "T2Reads the list", "T3A stranger is trying it"],
			["Waiting to start", "T5Waits for a free place"],
			["Not at work", "T1Rests until 11:00 AM", "T6Your Claude login is signed out"],
		]);
		expect(text(".session-places-line strong")).toBe("2 of 3 at work");
		const active = all('.session-row[aria-current="page"]');
		expect(active.map((row) => linkHref(row as HTMLAnchorElement))).toEqual([
			`#/c/${profileA.profileId}/thread/${id(402)}`,
		]);
		await press("1 thread has ended", ".session-rail");
		expect(groups().at(-1)).toContain("T7Ended");
		expect(made.el.querySelector(".session-new")!.textContent).toBe("New thread");
		made.el.querySelector<HTMLButtonElement>(".session-new")!.click();
		expect(location.hash).toBe(`#/c/${profileA.profileId}/thread/new`);
	});

	it("shows no number of places that nobody knows", async () => {
		await rail(list({ places: { places: null, atWork: 1, waiting: 0 }, threads: [] }));
		expect(text(".session-places-line strong")).toBe("1 at work");
		expect(all(".session-places-squares")).toHaveLength(0);
	});

	it("says when it can not be read, and reads again when asked", async () => {
		const { client, made } = await rail(offline());
		const unread = () => made.el.querySelector<HTMLElement>(".threads-unread")!;
		expect([unread().hidden, unread().textContent]).toEqual([
			false,
			"The threads could not be read just now. Try again",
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
});
