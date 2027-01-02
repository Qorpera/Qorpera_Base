import type {
	Agreement,
	AgreementDetails,
	StandingWord,
	ThreadCallName,
	ThreadCalls,
	ThreadClaim,
	ThreadEntry,
	ThreadHandIn,
	ThreadRunBinding,
	ThreadSpeaker,
	ThreadSummary,
	ThreadTurn,
	ThreadWake,
} from "../src/threads.ts";

const id = (last: number): string => `7a000000-0000-4000-8000-${String(last).padStart(12, "0")}`;
const sha = (letter: string): string => letter.repeat(40);
const at = (minute: number): string => `2027-01-04T09:${String(minute).padStart(2, "0")}:00.000Z`;

const profile = id(1);
const thread = id(2);
const worker = id(3);
const lease = id(4);
const website = id(5);
const app = id(6);
const siteHandIn = id(7);
const appHandIn = id(8);
const question = id(9);
const conversation = id(10);
const binding: ThreadRunBinding = { leaseId: id(11), runId: id(12), jobId: id(13) };

const ida: ThreadSpeaker = { kind: "member", name: "Ida", number: null };
const self: ThreadSpeaker = { kind: "thread", name: "Booking", number: 1 };
const platform: ThreadSpeaker = { kind: "platform", name: "Qorpera", number: null };

const repository = (name: string) => ({ host: "qorpera" as const, owner: "example", name, baseBranch: "main" });

export const exampleClaim: ThreadClaim = {
	threadId: thread,
	number: 1,
	round: 4,
	things: [
		{
			surfaceId: website,
			slug: "website",
			title: "Website",
			repository: repository("website"),
			subpath: null,
			started: true,
			recorded: false,
			settled: [{ state: "landed", headSha: sha("9") }],
		},
		{
			surfaceId: app,
			slug: "app",
			title: "App",
			repository: repository("app"),
			subpath: "web",
			started: true,
			recorded: true,
			settled: [],
		},
	],
};

export const exampleWake: ThreadWake = { threadId: thread, number: 1, round: 4 };

const kitchen: AgreementDetails = {
	what: "Look at the kitchen.",
	where: "Main Street 4",
	day: "2027-01-06",
	time: "10:00",
	zone: "Europe/Copenhagen",
	with: { name: "Kim", reach: "kim@example.invalid" },
};

const turn: ThreadTurn = {
	schema: "qorpera.thread-turn/v1",
	thread: {
		threadId: thread,
		number: 1,
		name: "Booking",
		goal: "Somebody with a broken bike gets a time today, alone, on a phone.",
		sign: "A stranger books a time without help.",
	},
	round: { number: 4, reason: "sent_back" },
	left: null,
	resumes: conversation,
	notesPath: `/company/code/example/desk/worktrees/${worker}/NOTES.md`,
	things: [
		{
			surfaceId: website,
			slug: "website",
			title: "Website",
			path: `/company/code/example/website/worktrees/${worker}`,
			unavailable: null,
			behindMain: 0,
			stillHolds: null,
			liveUrl: "https://example.invalid",
		},
		{
			surfaceId: app,
			slug: "app",
			title: "App",
			path: `/company/code/example/app/worktrees/${worker}/web`,
			unavailable: null,
			behindMain: 2,
			stillHolds: null,
			liveUrl: null,
		},
	],
	handIns: [
		{
			handInId: appHandIn,
			thing: "app",
			state: "sent_back",
			title: "Pick a time",
			says: "One can pick a time on a phone.",
			lastWord: "The button lies under the keyboard.",
		},
	],
	heardTo: 11,
	words: [
		{
			seq: 12,
			at: at(1),
			from: platform,
			says: "Somebody tried it and could not: the button lies under the keyboard.",
			answers: null,
			handInId: appHandIn,
		},
		{ seq: 13, at: at(2), from: ida, says: "Tuesdays we are closed.", answers: question, handInId: null },
	],
	lately: [{ seq: 11, at: at(0), from: self, says: "Are you open every day?", answers: null, handInId: null }],
	own: "Round 3: one can pick a time in the app.",
	others: [
		{
			number: 2,
			name: "Being found",
			goal: "People nearby who need a repair find us by themselves.",
			doing: "Reading what others write on their front page",
			showing: ["The front page says what a repair costs."],
			left: null,
		},
	],
	toProve: "1. Somebody can book without calling.",
	letters: [
		{
			letterId: id(21),
			at: at(0),
			mailbox: "hello@example.invalid",
			from: "kim@example.invalid",
			subject: "Flat tyre",
		},
	],
	mailboxes: ["hello@example.invalid"],
	wishes: [
		{
			wish: 9,
			thing: "website",
			by: "Dana",
			at: at(20),
			says: "The button must be green.",
			done: null,
			did: null,
			met: null,
			saw: null,
		},
	],
	wishesBehind: [{ thing: "website", more: 3 }],
	agreements: [
		{
			...kitchen,
			agreement: 1,
			version: 1,
			state: "waits",
			for: null,
			takenBy: null,
			mayPromise: false,
			lastWord: null,
		},
	],
	people: ["Dana", "Ida"],
	mails: false,
	company: null,
	standing: [
		{
			wordId: id(20),
			says: "We do not repair children's bikes any more.",
			by: "Dana",
			at: "2027-01-01T09:00:00.000Z",
		},
	],
};

const summary: ThreadSummary = {
	threadId: thread,
	number: 1,
	name: "Booking",
	goal: turn.thread.goal,
	sign: turn.thread.sign,
	state: "at_work",
	now: "working",
	nowWhy: null,
	whyCode: null,
	whyOwn: null,
	waits: [],
	asks: { askId: id(16), says: "Which hours are right?", at: at(8) },
	doing: "Trying the booking page on a phone",
	round: 4,
	carries: "piece",
	restsUntil: null,
	needsYou: 1,
	startedBy: "Ida",
	changedAt: at(9),
};

const siteOnPage: ThreadHandIn = {
	handInId: siteHandIn,
	thing: { surfaceId: website, slug: "website", title: "Website" },
	sessionId: id(14),
	changeId: id(15),
	round: 4,
	state: "waiting",
	title: "Book a time from the front page",
	summary: "The front page has a button that opens the booking.",
	says: "One gets from the front page to a booked time.",
	holds: [
		{
			headSha: "b".repeat(40),
			title: "Book a time from the front page",
			saw: "I booked Wednesday at ten.",
			at: "2027-01-04T09:40:00.000Z",
		},
	],
	wishes: [
		{
			wish: 9,
			by: "Dana",
			at: at(20),
			says: "The button must be green.",
			done: true,
			did: "Every button is green now.",
			met: "met",
			saw: "The button is green.",
			stands: "in",
			mayWithdraw: true,
		},
		{
			wish: 16,
			by: "Ida",
			at: at(31),
			says: "Make the button bigger.",
			done: null,
			did: null,
			met: null,
			saw: null,
			stands: "after",
			mayWithdraw: true,
		},
	],
	tried: { worked: true, saw: "I booked Wednesday at ten." },
	mayDecide: true,
	takeBack: null,
	takesBack: null,
	answered: null,
	askedAt: at(8),
	changedAt: at(30),
};

const agreement: Agreement = {
	...kitchen,
	agreementId: id(22),
	number: 1,
	version: 2,
	state: "moved",
	thread: { threadId: thread, number: 1, name: "Booking", state: "at_work" },
	at: "2027-01-06T09:00:00.000Z",
	for: null,
	waitsFor: "Ida",
	takenBy: { name: "Ida", at: at(20), you: true },
	before: { ...kitchen, time: "14:30" },
	said: [{ by: "Kim", says: "Ten is better." }],
	cancelledWhy: null,
	letter: {
		letterId: id(21),
		mailThreadId: "a".repeat(43),
		from: "kim@example.invalid",
		subject: "Wednesday",
		at: at(0),
	},
	happened: [
		{ kind: "made", by: "Booking", says: null, at: at(10), version: 1 },
		{ kind: "seen", by: "Ida", says: null, at: at(20), version: 1 },
		{ kind: "moved", by: "Booking", says: null, at: at(30), version: 2 },
	],
	loud: false,
	nobodyAnswers: false,
	needsYou: true,
	mayAnswer: ["seen", "cannot", "done", "fell_through"],
};

const entry: ThreadEntry = {
	seq: 16,
	at: at(31),
	round: null,
	kind: "said",
	from: ida,
	says: "Make the button bigger.",
	handInId: siteHandIn,
	withdraws: null,
	about: null,
	standing: null,
	agreement: null,
	question: null,
	found: null,
};

const letterEntry: ThreadEntry = {
	...entry,
	seq: 17,
	at: at(33),
	says: 'No to your letter to kim@example.invalid, "Wednesday". It does not go ahead. Do not ask for the same again.\n\nWe have called them.',
	handInId: null,
	letter: {
		kind: "no",
		letterId: id(21),
		to: ["kim@example.invalid"],
		subject: "Wednesday",
		word: "We have called them.",
	},
};

const standingWord: StandingWord = {
	wordId: id(20),
	says: "We do not repair children's bikes any more.",
	by: "Dana",
	at: "2027-01-01T09:00:00.000Z",
	heard: 5,
	of: 8,
	takenBack: null,
	mayTakeBack: true,
	threads: [{ threadId: "7a000000-0000-4000-8000-000000000001", name: "Booking", heard: true }],
};

export const threadExample = {
	qorpera_thread_checked_out: {
		args: {
			p_worker_id: worker,
			p_lease_token: lease,
			p_checkouts: [
				{
					surfaceId: website,
					path: `/company/code/example/website/worktrees/${worker}`,
					mainSha: sha("a"),
					headSha: sha("a"),
					behindMain: 0,
					stillHolds: null,
				},
				{
					surfaceId: app,
					path: `/company/code/example/app/worktrees/${worker}/web`,
					mainSha: sha("b"),
					headSha: sha("c"),
					behindMain: 2,
					stillHolds: null,
				},
			],
		},
		answer: { recorded: 2 },
	},
	qorpera_thread_turn: { args: { p_binding: binding }, answer: turn },
	qorpera_thread_words: { args: { p_binding: binding, p_heard_to: 13 }, answer: { words: [], stop: null } },
	qorpera_thread_says: {
		args: {
			p_binding: binding,
			p_lines: [
				{ key: "message-1", kind: "said", says: "I move the button above the keyboard first." },
				{ key: "step-1", kind: "doing", says: "Trying the booking page on a phone" },
			],
		},
		answer: { recorded: 2 },
	},
	qorpera_thread_asks: {
		args: {
			p_binding: binding,
			p_key: "ask-1",
			p_question: { text: "May one book on a Sunday?", options: ["Yes", "No"] },
		},
		answer: { askId: id(16) },
	},
	qorpera_thread_tells: {
		args: { p_binding: binding, p_key: "tell-1", p_number: 2, p_says: "The front page gets a booking button." },
		answer: { told: "Being found" },
	},
	qorpera_thread_hands_in: {
		args: {
			p_binding: binding,
			p_hand_in: {
				key: "hand-in-1",
				thing: "website",
				headSha: sha("d"),
				title: siteOnPage.title,
				summary: siteOnPage.summary,
				says: siteOnPage.says,
				shownWhen: "Open the front page on a phone and book a time.",
			},
		},
		answer: { handInId: siteHandIn, revises: false },
	},
	qorpera_thread_found_false: {
		args: {
			p_binding: binding,
			p_found: {
				key: "false-1",
				says: "People know their wheel size and can pick it alone.",
				part: "People know their wheel size.",
				thing: "app",
				saw: "Nothing on a wheel says it in words people use.",
				repeat: "Look at the side of any tyre.",
			},
		},
		answer: { recorded: true },
	},
	qorpera_thread_letter_asks: {
		args: {
			p_binding: binding,
			p_request: {
				from: "hello",
				to: ["ann@example.com"],
				subject: "A time for your bike",
				text: "Does Wednesday at ten suit you?",
			},
		},
		answer: {
			schema: "qorpera.thread-letter/v1",
			held: true,
			says: 'Nothing of yours was sent. Booking wrote to ann@example.com, 2 Jan 10:05 UTC: "Your flat tyre". Read that first. If your letter is still needed, send it again and say in knowsOf what you know of theirs and why yours is needed.',
			others: [
				{
					by: "Booking",
					at: "2027-01-02T10:05:00.000Z",
					to: "ann@example.com",
					subject: "Your flat tyre",
					says: "We come on Wednesday.",
					state: "sent",
				},
			],
		},
	},
	qorpera_thread_leaves: {
		args: {
			p_binding: binding,
			p_heard_to: 13,
			p_leaves: {
				conversationId: conversation,
				resumed: true,
				left: "One can book from the front page and in the app, on a phone too.",
				sign: null,
				called: null,
				calledWhy: null,
				stopped: false,
			},
		},
		answer: { recorded: true },
	},
	qorpera_company_threads: {
		args: {
			p_binding: binding,
			p_request: { action: "tell", key: "company-tell-1", number: 1, says: "Ida is away until Monday." },
		},
		answer: { threads: [summary] },
	},
	qorpera_thread_hand_ins_to_check: {
		args: { p_worker_id: worker, p_lease_token: lease },
		answer: {
			handIns: [
				{
					handInId: siteHandIn,
					surfaceId: website,
					repository: repository("website"),
					headSha: sha("d"),
					checks: true,
					settled: [{ state: "landed", headSha: sha("9") }],
				},
				{
					handInId: appHandIn,
					surfaceId: app,
					repository: repository("app"),
					headSha: sha("e"),
					checks: false,
					settled: [],
				},
			],
		},
	},
	qorpera_thread_hand_in_checked: {
		args: {
			p_worker_id: worker,
			p_lease_token: lease,
			p_hand_in_id: siteHandIn,
			p_checked: {
				outcome: "staged",
				parentSha: sha("a"),
				headSha: sha("d"),
				affectedPaths: ["index.html"],
				diffStats: { filesChanged: 1, additions: 9, deletions: 2 },
			},
		},
		answer: { state: "trying" },
	},
	qorpera_read_threads: {
		args: { p_profile_id: profile },
		answer: {
			schema: "qorpera.threads/v1",
			on: true,
			mayStart: true,
			agreementsNeedYou: 1,
			places: { places: 3, atWork: 2, waiting: 0 },
			threads: [summary],
		},
	},
	qorpera_read_thread: {
		args: { p_thread_id: thread, p_limit: 50 },
		answer: {
			schema: "qorpera.thread/v1",
			thread: summary,
			entries: [
				{
					seq: 11,
					at: at(0),
					round: 3,
					kind: "asked",
					from: self,
					says: "Are you open every day?",
					handInId: null,
					withdraws: null,
					about: null,
					standing: null,
					agreement: null,
					question: { askId: question, options: [], answeredBy: 13 },
					found: null,
				},
				{
					seq: 13,
					at: at(2),
					round: null,
					kind: "said",
					from: ida,
					says: "Tuesdays we are closed.",
					handInId: null,
					withdraws: null,
					about: null,
					standing: null,
					agreement: null,
					question: null,
					found: null,
				},
				{
					seq: 14,
					at: at(8),
					round: 4,
					kind: "handed_in",
					from: self,
					says: siteOnPage.title,
					handInId: siteHandIn,
					withdraws: null,
					about: null,
					standing: null,
					agreement: null,
					question: null,
					found: null,
				},
				{
					seq: 15,
					at: at(9),
					round: 4,
					kind: "found_false",
					from: self,
					says: "People cannot pick their wheel size alone.",
					handInId: null,
					withdraws: null,
					about: null,
					standing: null,
					agreement: null,
					question: null,
					found: {
						says: "People know their wheel size and can pick it alone.",
						part: "People know their wheel size.",
						saw: "Nothing on a wheel says it in words people use.",
						looked: null,
					},
				},
				letterEntry,
			],
			before: 11,
			heardTo: 13,
			handIns: [siteOnPage],
			mayWrite: true,
			mayNotWrite: null,
		},
	},
	qorpera_start_thread: {
		args: { p_profile_id: profile, p_client_id: id(17), p_goal: turn.thread.goal },
		answer: { ...summary, now: "next", round: 0, sign: null, doing: null, needsYou: 0 },
	},
	qorpera_write_in_thread: {
		args: { p_thread_id: thread, p_client_id: id(18), p_says: entry.says, p_hand_in_id: siteHandIn },
		answer: entry,
	},
	qorpera_thread_agrees: {
		args: {
			p_binding: binding,
			p_agreement: {
				key: "a1",
				what: kitchen.what,
				where: "Main Street 4",
				day: "2027-01-06",
				time: "10:00",
				with: { name: "Kim", reach: "kim@example.invalid" },
				letter: id(21),
				said: [{ by: "Kim", says: "Yes, ten o'clock is fine." }],
			},
		},
		answer: {
			agreement: 1,
			agreementId: id(22),
			version: 1,
			mayPromise: false,
			says: "Promise nothing yet: nobody here has said that they do it. Write that you will ask whoever does it here and come back to them. You hear when somebody has taken it.",
		},
	},
	qorpera_read_agreements: {
		args: { p_profile_id: profile },
		answer: { schema: "qorpera.agreements/v1", mails: false, needsYou: 1, standing: [agreement], past: [] },
	},
	qorpera_answer_agreement: {
		args: { p_agreement_id: id(22), p_version: 2, p_answer: "cannot", p_says: "My car is broken." },
		answer: {
			...agreement,
			state: "cannot",
			takenBy: null,
			waitsFor: null,
			before: null,
			needsYou: false,
			mayAnswer: ["seen"],
		},
	},
	qorpera_withdraw_wish: {
		args: { p_thread_id: thread, p_wish: entry.seq },
		answer: {
			...entry,
			seq: 17,
			at: at(32),
			says: 'I take back what I asked for here: "Make the button bigger."',
			withdraws: entry.seq,
		},
	},
	qorpera_change_thread: {
		args: { p_thread_id: thread, p_change: { carries: "always" } },
		answer: { ...summary, carries: "always" },
	},
	qorpera_refuse_hand_in: {
		args: { p_hand_in_id: siteHandIn, p_shown: { [id(19)]: "b".repeat(40) }, p_reason: "Too loud." },
		answer: { handInId: siteHandIn, state: "dropped" },
	},
	qorpera_say_to_threads: {
		args: { p_profile_id: profile, p_client_id: id(21), p_says: "We do not repair children's bikes any more." },
		answer: standingWord,
	},
	qorpera_take_back_standing_word: {
		args: { p_word_id: id(20) },
		answer: {
			...standingWord,
			takenBack: { by: "Dana", at: "2027-01-02T09:00:00.000Z", left: false },
			mayTakeBack: false,
		},
	},
	qorpera_read_standing_words: {
		args: { p_profile_id: profile },
		answer: { schema: "qorpera.standing-words/v1", words: [standingWord], takenBack: [], maySay: true },
	},
} satisfies { readonly [Name in ThreadCallName]: Pick<ThreadCalls[Name], "args" | "answer"> };
