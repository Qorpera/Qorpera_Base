import type { ThreadTurn } from "@qorpera/contracts";
import { threadExample } from "../../../contracts/test/thread-example.ts";

const example = threadExample.qorpera_thread_turn.answer;
const [website, app] = example.things as [ThreadTurn["things"][number], ThreadTurn["things"][number]];
const ida = { kind: "member", name: "Ida", number: null } as const;
const platform = { kind: "platform", name: "Qorpera", number: null } as const;
const own = { kind: "thread", name: example.thread.name, number: example.thread.number } as const;
const other = { kind: "thread", name: "Being found", number: 2 } as const;
const handIn = (last: number) => `7a000000-0000-4000-8000-0000000001${String(last).padStart(2, "0")}`;

export const firstRound: ThreadTurn = {
	...example,
	thread: { ...example.thread, sign: null },
	round: { number: 1, reason: "place" },
	resumes: null,
	things: [
		{ ...website, behindMain: 0 },
		{ ...app, behindMain: 0 },
	],
	handIns: [],
	heardTo: 0,
	words: [],
	lately: [],
	own: null,
	letters: [],
	sentLetters: [],
	toProve:
		"1. Somebody who has never heard of us gets a time without calling.\n2. People pay before the repair. (taken by Being found)",
};

export const tenthRound: ThreadTurn = {
	...example,
	round: { number: 10, reason: "words" },
	resumes: null,
	things: [
		{ ...website, behindMain: 3 },
		{
			...app,
			behindMain: 0,
			stillHolds:
				"It still holds what a person turned down (Pay when you book), and work you did later builds on it. Begin again from main and bring over only what should stay.",
		},
	],
	handIns: [
		{
			handInId: handIn(1),
			thing: "website",
			state: "waiting",
			title: "Book a time from the front page",
			says: "One gets from the front page to a booked time.",
			lastWord: "I booked Wednesday at ten.",
		},
		{
			handInId: handIn(2),
			thing: "app",
			state: "dropped",
			title: "Pay when you book",
			says: "One pays while booking.",
			lastWord: "We want to see the bike first.",
		},
	],
	heardTo: 41,
	words: [
		{
			seq: 42,
			at: "2027-01-06T07:58:00.000Z",
			from: platform,
			says: "Ida said no: We want to see the bike first.",
			answers: null,
			handInId: handIn(2),
		},
		{
			seq: 43,
			at: "2027-01-06T08:10:00.000Z",
			from: ida,
			says: "Can people also write what is wrong with the bike?\nThat would save us a lot of calls.",
			answers: null,
			handInId: null,
		},
		{
			seq: 44,
			at: "2027-01-06T08:12:00.000Z",
			from: other,
			says: "I changed the headline of the front page. Your button still stands where it was.",
			answers: null,
			handInId: null,
		},
	],
	lately: [
		{
			seq: 40,
			at: "2027-01-05T15:30:00.000Z",
			from: ida,
			says: "Tuesdays we are closed.",
			answers: null,
			handInId: null,
		},
		{
			seq: 41,
			at: "2027-01-05T15:31:00.000Z",
			from: own,
			says: "Then nobody can pick a Tuesday any more.",
			answers: null,
			handInId: null,
		},
	],
	own: "5 January: One can book from the front page, and Tuesdays are closed.\n4 January: Somebody tried the payment and it worked, but it needs a yes.",
	letters: [
		{
			letterId: "7a000000-0000-4000-8000-0000000000b1",
			at: "2027-01-06T06:40:00.000Z",
			mailbox: "hello@example.invalid",
			from: "kim@example.invalid",
			subject: "Flat tyre, can you come today?",
		},
	],
	sentLetters: [{ at: "2027-01-05T14:20:00.000Z", to: ["kim@example.invalid"], subject: "Your brakes have come" }],
};
