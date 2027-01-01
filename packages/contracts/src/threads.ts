import type { CloudCodingRepository } from "./cloud-coding.ts";
import type { KnownRpcName } from "./rpc-catalog.generated.ts";
import type { SurfaceChangeDiffStats, SurfaceSessionQuestion } from "./surfaces.ts";

export const THREAD_STATES = ["at_work", "paused", "back", "ended"] as const;
export type ThreadState = (typeof THREAD_STATES)[number];

export const THREAD_NOW = [
	"working",
	"next",
	"waits_for_place",
	"being_tried",
	"needs_you",
	"rests",
	"stopped",
	"paused",
	"back",
	"ended",
] as const;
export type ThreadNow = (typeof THREAD_NOW)[number];

export const THREAD_CARRIES = ["piece", "always"] as const;
export type ThreadCarries = (typeof THREAD_CARRIES)[number];

export const THREAD_ROUND_REASONS = ["place", "words", "answer", "sent_back", "cut_off"] as const;
export type ThreadRoundReason = (typeof THREAD_ROUND_REASONS)[number];

export const THREAD_ROUND_ENDS = ["moved", "nothing", "found", "passed_on", "failed"] as const;
export type ThreadRoundEnd = (typeof THREAD_ROUND_ENDS)[number];

export const THREAD_GOAL_CALLS = ["wrong", "reached", "stuck"] as const;
export type ThreadGoalCall = (typeof THREAD_GOAL_CALLS)[number];

export const THREAD_HAND_IN_STATES = [
	"asked",
	"refused",
	"unchanged",
	"trying",
	"sent_back",
	"waiting",
	"landing",
	"landed",
	"live",
	"undone",
	"dropped",
] as const;
export type ThreadHandInState = (typeof THREAD_HAND_IN_STATES)[number];

export const THREAD_HAND_IN_NEXT = {
	asked: ["refused", "unchanged", "trying", "waiting", "dropped"],
	refused: ["asked", "dropped"],
	unchanged: ["asked"],
	trying: ["sent_back", "waiting", "dropped"],
	sent_back: ["asked", "dropped"],
	waiting: ["asked", "sent_back", "landing", "dropped"],
	landing: ["waiting", "sent_back", "landed"],
	landed: ["live", "undone"],
	live: ["undone"],
	undone: [],
	dropped: [],
} as const satisfies { readonly [State in ThreadHandInState]: readonly ThreadHandInState[] };

export const THREAD_OPEN_PIECE_STATES = [
	"asked",
	"refused",
	"trying",
	"sent_back",
] as const satisfies readonly ThreadHandInState[];

export const THREAD_UNLANDED_STATES = [
	...THREAD_OPEN_PIECE_STATES,
	"waiting",
	"landing",
] as const satisfies readonly ThreadHandInState[];

export const THREAD_ENTRY_KINDS = [
	"said",
	"asked",
	"told",
	"found_false",
	"handed_in",
	"refused",
	"sent_back",
	"passed",
	"landed",
	"live",
	"undone",
	"dropped",
	"round_ended",
	"goal_changed",
] as const;
export type ThreadEntryKind = (typeof THREAD_ENTRY_KINDS)[number];

export const THREAD_REFUSALS = [
	"no_such_thing",
	"no_such_thread",
	"taken",
	"shown_before",
	"shares_a_repository",
	"one_question",
	"too_much",
	"ended",
	"not_allowed",
] as const;
export type ThreadRefusal = (typeof THREAD_REFUSALS)[number];

export const THREAD_LIMITS = {
	nameChars: 60,
	goalChars: 300,
	signChars: 200,
	calledWhyChars: 400,
	leftChars: 600,
	saidChars: 16_000,
	doingChars: 240,
	wordChars: 16_000,
	tellChars: 2_000,
	tellsInARound: 10,
	questionChars: 1_000,
	options: 4,
	optionChars: 40,
	titleChars: 160,
	summaryChars: 2_000,
	saysChars: 160,
	shownWhenChars: 200,
	partChars: 160,
	sawChars: 500,
	repeatChars: 200,
	things: 8,
	pageEntries: 100,
} as const;

export interface ThreadRefused {
	readonly refused: ThreadRefusal;
	readonly says: string;
}

export interface ThreadSpeaker {
	readonly kind: "member" | "thread" | "agent" | "platform";
	readonly name: string;
	readonly number: number | null;
}

export interface ThreadWord {
	readonly seq: number;
	readonly at: string;
	readonly from: ThreadSpeaker;
	readonly says: string;
	readonly answers: string | null;
	readonly handInId: string | null;
}

export interface ThreadClaimedThing {
	readonly surfaceId: string;
	readonly slug: string;
	readonly title: string;
	readonly repository: CloudCodingRepository;
	readonly subpath: string | null;
	readonly started: boolean;
	readonly unlanded: boolean;
}

export interface ThreadClaim {
	readonly threadId: string;
	readonly number: number;
	readonly round: number;
	readonly things: readonly ThreadClaimedThing[];
}

export interface ThreadCheckout {
	readonly surfaceId: string;
	readonly path: string;
	readonly mainSha: string;
	readonly headSha: string;
	readonly behindMain: number;
}

export interface ThreadCheckoutFailed {
	readonly surfaceId: string;
	readonly says: string;
}

export interface ThreadHandInToCheck {
	readonly handInId: string;
	readonly surfaceId: string;
	readonly repository: CloudCodingRepository;
	readonly headSha: string;
	readonly checks: boolean;
}

export type ThreadHandInChecked =
	| {
			readonly outcome: "staged";
			readonly parentSha: string;
			readonly headSha: string;
			readonly affectedPaths: readonly string[];
			readonly diffStats: SurfaceChangeDiffStats;
	  }
	| { readonly outcome: "unchanged" }
	| { readonly outcome: "refused"; readonly says: string };

export interface ThreadWake {
	readonly threadId: string;
	readonly number: number;
	readonly round: number;
}

export interface ThreadThing {
	readonly surfaceId: string;
	readonly slug: string;
	readonly title: string;
	readonly path: string | null;
	readonly unavailable: string | null;
	readonly behindMain: number;
	readonly liveUrl: string | null;
}

export interface ThreadHandInBrief {
	readonly handInId: string;
	readonly thing: string;
	readonly state: ThreadHandInState;
	readonly title: string;
	readonly says: string;
	readonly lastWord: string | null;
}

export interface ThreadOther {
	readonly number: number;
	readonly name: string;
	readonly goal: string;
	readonly doing: string | null;
	readonly showing: readonly string[];
	readonly left: string | null;
}

export interface ThreadLetter {
	readonly at: string;
	readonly mailbox: string;
	readonly from: string;
	readonly subject: string;
}

export interface ThreadTurn {
	readonly schema: "qorpera.thread-turn/v1";
	readonly thread: {
		readonly threadId: string;
		readonly number: number;
		readonly name: string;
		readonly goal: string;
		readonly sign: string | null;
	};
	readonly round: { readonly number: number; readonly reason: ThreadRoundReason };
	readonly resumes: string | null;
	readonly notesPath: string;
	readonly things: readonly ThreadThing[];
	readonly handIns: readonly ThreadHandInBrief[];
	readonly heardTo: number;
	readonly words: readonly ThreadWord[];
	readonly lately: readonly ThreadWord[];
	readonly own: string | null;
	readonly others: readonly ThreadOther[];
	readonly toProve: string | null;
	readonly letters: readonly ThreadLetter[];
	readonly mailboxes: readonly string[];
	readonly company: string | null;
}

export interface ThreadWords {
	readonly words: readonly ThreadWord[];
	readonly stop: "paused" | "ended" | null;
}

export type ThreadLine =
	| { readonly key: string; readonly kind: "said"; readonly says: string }
	| { readonly key: string; readonly kind: "doing"; readonly says: string };

export interface ThreadHandInAsk {
	readonly key: string;
	readonly thing: string;
	readonly headSha: string;
	readonly title: string;
	readonly summary: string;
	readonly says: string;
	readonly shownWhen: string;
}

export interface ThreadFoundFalse {
	readonly key: string;
	readonly says: string;
	readonly part: string;
	readonly thing?: string;
	readonly saw: string;
	readonly repeat: string;
}

export interface ThreadLeaves {
	readonly conversationId: string | null;
	readonly resumed: boolean;
	readonly left: string;
	readonly sign: string | null;
	readonly called: ThreadGoalCall | null;
	readonly calledWhy: string | null;
}

export type ThreadCompanyRequest =
	| { readonly action: "read" }
	| { readonly action: "start"; readonly goal: string; readonly name?: string }
	| { readonly action: "change"; readonly number: number; readonly goal?: string; readonly name?: string }
	| { readonly action: "end"; readonly number: number; readonly why: string }
	| { readonly action: "tell"; readonly number: number; readonly says: string };

export interface ThreadSummary {
	readonly threadId: string;
	readonly number: number;
	readonly name: string;
	readonly goal: string;
	readonly sign: string | null;
	readonly state: ThreadState;
	readonly now: ThreadNow;
	readonly nowWhy: string | null;
	readonly doing: string | null;
	readonly round: number;
	readonly carries: ThreadCarries;
	readonly restsUntil: string | null;
	readonly needsYou: number;
	readonly startedBy: string;
	readonly changedAt: string;
}

export interface ThreadPlaces {
	readonly places: number | null;
	readonly atWork: number;
	readonly waiting: number;
}

export interface ThreadList {
	readonly schema: "qorpera.threads/v1";
	readonly on: boolean;
	readonly mayStart: boolean;
	readonly places: ThreadPlaces;
	readonly threads: readonly ThreadSummary[];
}

export interface ThreadEntry {
	readonly seq: number;
	readonly at: string;
	readonly round: number | null;
	readonly kind: ThreadEntryKind;
	readonly from: ThreadSpeaker;
	readonly says: string;
	readonly handInId: string | null;
	readonly question: {
		readonly askId: string;
		readonly options: SurfaceSessionQuestion["options"];
		readonly answeredBy: number | null;
	} | null;
}

export interface ThreadHandIn {
	readonly handInId: string;
	readonly thing: { readonly surfaceId: string; readonly slug: string; readonly title: string };
	readonly sessionId: string | null;
	readonly changeId: string | null;
	readonly round: number;
	readonly state: ThreadHandInState;
	readonly title: string;
	readonly summary: string;
	readonly says: string;
	readonly tried: { readonly worked: boolean; readonly saw: string } | null;
	readonly mayDecide: boolean;
	readonly askedAt: string;
	readonly changedAt: string;
}

export interface ThreadPage {
	readonly schema: "qorpera.thread/v1";
	readonly thread: ThreadSummary;
	readonly entries: readonly ThreadEntry[];
	readonly before: number | null;
	readonly handIns: readonly ThreadHandIn[];
	readonly mayWrite: boolean;
	readonly mayNotWrite: "reader" | "another_pays" | "ended" | null;
}

export interface ThreadChange {
	readonly name?: string;
	readonly goal?: string;
	readonly carries?: ThreadCarries;
	readonly state?: Exclude<ThreadState, "back">;
}

export interface ThreadMemoryStore {
	load(conversationId: string, signal: AbortSignal): Promise<Uint8Array | null>;
	save(conversationId: string, memory: Uint8Array, signal: AbortSignal): Promise<void>;
}

export interface ThreadBoxAsk {
	readonly resumes: string | null;
	readonly store: ThreadMemoryStore;
	readonly saveEveryMs: number;
}

export interface ThreadBoxTalk {
	readonly resumed: boolean;
	say(words: string): Promise<void>;
	finish(): Promise<void>;
	saveMemory(conversationId: string, signal: AbortSignal): Promise<boolean>;
}

export interface ThreadRunBinding {
	readonly leaseId: string;
	readonly runId: string;
	readonly jobId: string;
}

export type ThreadSide = "database" | "box" | "turn" | "executor" | "web";

export interface ThreadCall<By extends ThreadSide, Args extends object, Answer> {
	readonly by: By;
	readonly args: Args;
	readonly answer: Answer;
}

export interface ThreadCalls {
	readonly qorpera_thread_checked_out: ThreadCall<
		"executor",
		{
			readonly p_worker_id: string;
			readonly p_lease_token: string;
			readonly p_checkouts: readonly (ThreadCheckout | ThreadCheckoutFailed)[];
		},
		{ readonly recorded: number }
	>;
	readonly qorpera_thread_hand_ins_to_check: ThreadCall<
		"executor",
		{ readonly p_worker_id: string; readonly p_lease_token: string },
		{ readonly handIns: readonly ThreadHandInToCheck[] }
	>;
	readonly qorpera_thread_hand_in_checked: ThreadCall<
		"executor",
		{
			readonly p_worker_id: string;
			readonly p_lease_token: string;
			readonly p_hand_in_id: string;
			readonly p_checked: ThreadHandInChecked;
		},
		{ readonly state: ThreadHandInState }
	>;
	readonly qorpera_thread_turn: ThreadCall<"turn", { readonly p_binding: ThreadRunBinding }, ThreadTurn>;
	readonly qorpera_thread_words: ThreadCall<
		"turn",
		{ readonly p_binding: ThreadRunBinding; readonly p_heard_to: number },
		ThreadWords
	>;
	readonly qorpera_thread_says: ThreadCall<
		"turn",
		{ readonly p_binding: ThreadRunBinding; readonly p_lines: readonly ThreadLine[] },
		{ readonly recorded: number }
	>;
	readonly qorpera_thread_asks: ThreadCall<
		"turn",
		{ readonly p_binding: ThreadRunBinding; readonly p_key: string; readonly p_question: SurfaceSessionQuestion },
		{ readonly askId: string } | ThreadRefused
	>;
	readonly qorpera_thread_tells: ThreadCall<
		"turn",
		{
			readonly p_binding: ThreadRunBinding;
			readonly p_key: string;
			readonly p_number: number;
			readonly p_says: string;
		},
		{ readonly told: string } | ThreadRefused
	>;
	readonly qorpera_thread_hands_in: ThreadCall<
		"turn",
		{ readonly p_binding: ThreadRunBinding; readonly p_hand_in: ThreadHandInAsk },
		{ readonly handInId: string; readonly revises: boolean } | ThreadRefused
	>;
	readonly qorpera_thread_found_false: ThreadCall<
		"turn",
		{ readonly p_binding: ThreadRunBinding; readonly p_found: ThreadFoundFalse },
		{ readonly recorded: true } | ThreadRefused
	>;
	readonly qorpera_thread_leaves: ThreadCall<
		"turn",
		{ readonly p_binding: ThreadRunBinding; readonly p_leaves: ThreadLeaves },
		{ readonly recorded: true }
	>;
	readonly qorpera_company_threads: ThreadCall<
		"turn",
		{ readonly p_binding: ThreadRunBinding; readonly p_request: ThreadCompanyRequest },
		{ readonly threads: readonly ThreadSummary[] } | ThreadRefused
	>;
	readonly qorpera_read_threads: ThreadCall<"web", { readonly p_profile_id: string }, ThreadList>;
	readonly qorpera_read_thread: ThreadCall<
		"web",
		{ readonly p_thread_id: string; readonly p_before?: number; readonly p_limit?: number },
		ThreadPage
	>;
	readonly qorpera_start_thread: ThreadCall<
		"web",
		{
			readonly p_profile_id: string;
			readonly p_client_id: string;
			readonly p_goal: string;
			readonly p_name?: string;
		},
		ThreadSummary
	>;
	readonly qorpera_write_in_thread: ThreadCall<
		"web",
		{
			readonly p_thread_id: string;
			readonly p_client_id: string;
			readonly p_says: string;
			readonly p_answers?: string;
			readonly p_hand_in_id?: string;
		},
		ThreadEntry
	>;
	readonly qorpera_change_thread: ThreadCall<
		"web",
		{ readonly p_thread_id: string; readonly p_change: ThreadChange },
		ThreadSummary
	>;
}
export type ThreadCallName = keyof ThreadCalls;

type ArgsOf<Name extends ThreadCallName> = ThreadCalls[Name]["args"];

export const THREAD_CALLS = {
	qorpera_thread_checked_out: {
		by: "executor",
		args: { p_worker_id: "required", p_lease_token: "required", p_checkouts: "required" },
	},
	qorpera_thread_hand_ins_to_check: {
		by: "executor",
		args: { p_worker_id: "required", p_lease_token: "required" },
	},
	qorpera_thread_hand_in_checked: {
		by: "executor",
		args: { p_worker_id: "required", p_lease_token: "required", p_hand_in_id: "required", p_checked: "required" },
	},
	qorpera_thread_turn: { by: "turn", args: { p_binding: "required" } },
	qorpera_thread_words: { by: "turn", args: { p_binding: "required", p_heard_to: "required" } },
	qorpera_thread_says: { by: "turn", args: { p_binding: "required", p_lines: "required" } },
	qorpera_thread_asks: { by: "turn", args: { p_binding: "required", p_key: "required", p_question: "required" } },
	qorpera_thread_tells: {
		by: "turn",
		args: { p_binding: "required", p_key: "required", p_number: "required", p_says: "required" },
	},
	qorpera_thread_hands_in: { by: "turn", args: { p_binding: "required", p_hand_in: "required" } },
	qorpera_thread_found_false: { by: "turn", args: { p_binding: "required", p_found: "required" } },
	qorpera_thread_leaves: { by: "turn", args: { p_binding: "required", p_leaves: "required" } },
	qorpera_company_threads: { by: "turn", args: { p_binding: "required", p_request: "required" } },
	qorpera_read_threads: { by: "web", args: { p_profile_id: "required" } },
	qorpera_read_thread: {
		by: "web",
		args: { p_thread_id: "required", p_before: "optional", p_limit: "optional" },
	},
	qorpera_start_thread: {
		by: "web",
		args: { p_profile_id: "required", p_client_id: "required", p_goal: "required", p_name: "optional" },
	},
	qorpera_write_in_thread: {
		by: "web",
		args: {
			p_thread_id: "required",
			p_client_id: "required",
			p_says: "required",
			p_answers: "optional",
			p_hand_in_id: "optional",
		},
	},
	qorpera_change_thread: { by: "web", args: { p_thread_id: "required", p_change: "required" } },
} as const satisfies {
	readonly [Name in ThreadCallName]: {
		readonly by: ThreadCalls[Name]["by"];
		readonly args: {
			readonly [Arg in keyof ArgsOf<Name>]-?: object extends Pick<ArgsOf<Name>, Arg> ? "optional" : "required";
		};
	};
};

export const THREAD_CALLS_KEPT = {
	executor: ["qorpera_claim_coding_session", "qorpera_describe_coding_turn", "qorpera_complete_coding_turn"],
	turn: [
		"qorpera_authorize_coding_turn",
		"qorpera_read_coding_turn_context",
		"qorpera_begin_native_coding_execution",
		"qorpera_submit_coding_turn",
		"qorpera_send_agent_mail",
	],
	web: ["qorpera_approve_session_all", "qorpera_discard_surface_session", "qorpera_publish_surface"],
} as const satisfies { readonly [Side in ThreadSide]?: readonly KnownRpcName[] };

export const THREAD_TOOLS = ["hand_in", "ask_member", "tell_thread", "send_mail", "found_false", "my_goal"] as const;
export type ThreadTool = (typeof THREAD_TOOLS)[number];

export const THREAD_TOOLS_KEPT = ["company_search"] as const;

export const THREAD_LIVE_TOPIC = "threads";

export const THREAD_PROMISES = {
	database: [
		"One thread has one coding worker for life and at most one open round; a new round is a new turn of that worker.",
		"The claim of such a turn carries `thread` beside what it carries today, and the wake of its run carries `thread` in its payload. Without `thread` nothing changes for anybody.",
		"That wake has no parent run, names claude-code as its harness with a model and an effort, and has a followUp from the second turn on.",
		"The tools a thread may be given are THREAD_TOOLS and THREAD_TOOLS_KEPT, each at most once, and no others.",
		"Words stay unheard until qorpera_thread_words or the next qorpera_thread_turn is called with a p_heard_to at or past them. Unheard words start a round as soon as the thread has none.",
		"A hand-in that was asked for is never lost: it is offered by qorpera_thread_hand_ins_to_check until qorpera_thread_hand_in_checked has answered it, in this turn or a later one.",
		"A thread has at most one unlanded hand-in for each repository. Handing the same thing in again revises it, also while it waits for a yes. Another thing in that repository is refused with shares_a_repository, in words that name both ways out: hand both in as one, or wait for the first.",
		"started and unlanded speak of the repository, so they are the same for every thing that lies in it. started is false only while it has never had a commit. checks is the switch of the repository of that hand-in.",
		"What is sent back becomes a word in the thread and never a run of its own. No hand-in starts a run except a stranger.",
		"resumes is set while a piece is open, after an answer and after a round that was cut off; with carries always, in every round that left a conversation. Otherwise it is null.",
		"A stranger who looks at what was found false hears which part was doubted. Without a thing it looks in the one the sentence was handed in for, otherwise in the one of the last hand-in of the thread.",
		"Calls with a key may be made again with the same key: the first answer comes back and nothing is written twice.",
		"Only the member whose plan pays writes in a thread. Everybody who may read the company reads. Who may say yes to a hand-in is the rule of its thing, and mayDecide tells it.",
	],
	box: [
		"say resolves when the words are on their way to Claude; Claude sees them at its next step, in the same run. Words said before finish are heard before the process ends. After finish or the end of the process say rejects.",
		"The process stays up after a result and waits for words until finish or close is called.",
		"Memory is saved every saveEveryMs while the process lives, when saveMemory is called and before close resolves. It holds no login.",
		"When the memory asked for is gone or unreadable, Claude starts with an empty head and resumed is false. That is never an error.",
		"attachReviewer hands over the reviewer that judges mail, as the conversation box does, and the shell is not reviewed for it.",
	],
	turn: [
		"qorpera_thread_turn is called once, before the model starts, and qorpera_thread_leaves once, before the turn is submitted.",
		"p_heard_to is the highest word Claude was given, never one that is still on its way.",
		"Every hand-in names a commit that lies on the branch of this worker in the repository of that thing.",
		"A hand-in says that its maker saw every part of its sentence hold: false in any part is false. What was found false names the part, and the thing where a stranger can look when it is known.",
		"The turn ends with a finish whose commit is the base of the home repository, so nothing is landed from there.",
	],
	executor: [
		"Before qorpera_begin_coding_turn every thing of the claim is checked out at path or reported as failed, and qorpera_thread_checked_out has answered. One failed thing does not stop the round.",
		"A thing without an unlanded hand-in and without work of its own stands on main. Work that is there is never thrown away.",
		"A first repository is made only for a thing that was never started. One that is missing though it was started is reported as failed and never replaced by an empty one.",
		"After the run has ended, whatever its outcome, and while the lease holds, every hand-in to check is answered before qorpera_complete_coding_turn.",
		"parentSha is where the branch left main as it is now, so a staged hand-in is all that the branch has beyond main.",
	],
	web: [
		"The yes, the no and going live use the calls that exist, with the sessionId of the hand-in.",
		"A hand-in is shown in its thread and under what was made, never as a session of its own.",
		"Nothing is drawn as true before the database has said so: a word that was sent shows as sent until its entry comes back.",
	],
} as const satisfies { readonly [Side in ThreadSide]: readonly string[] };
