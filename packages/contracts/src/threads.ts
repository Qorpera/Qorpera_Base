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
	"stopping",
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

export const THREAD_ROUND_ENDS = ["moved", "nothing", "found", "passed_on", "stopped", "failed"] as const;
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
	unchanged: ["asked", "waiting"],
	trying: ["asked", "sent_back", "waiting", "dropped"],
	sent_back: ["asked", "dropped"],
	waiting: ["asked", "sent_back", "landing", "dropped"],
	landing: ["waiting", "sent_back", "landed"],
	landed: ["live", "undone"],
	live: ["undone"],
	undone: ["waiting"],
	dropped: ["waiting"],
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
	"unchanged",
	"sent_back",
	"passed",
	"untried",
	"moved",
	"not_landed",
	"landed",
	"live",
	"undone",
	"dropped",
	"round_ended",
	"goal_changed",
] as const;
export type ThreadEntryKind = (typeof THREAD_ENTRY_KINDS)[number];

export const THREAD_PLATFORM_WORDS = {
	refused: "starts_a_round",
	sent_back: "starts_a_round",
	dropped: "starts_a_round",
	undone: "starts_a_round",
	unchanged: "waits_to_be_heard",
	moved: "waits_to_be_heard",
	not_landed: "waits_to_be_heard",
	passed: "waits_to_be_heard",
	untried: "waits_to_be_heard",
	landed: "waits_to_be_heard",
	live: "waits_to_be_heard",
	said: "waits_to_be_heard",
} as const satisfies { readonly [Kind in ThreadEntryKind]?: "starts_a_round" | "waits_to_be_heard" };

export const THREAD_REFUSALS = [
	"no_such_thing",
	"no_such_thread",
	"taken",
	"shown_before",
	"shares_a_repository",
	"landing_now",
	"does_not_start",
	"one_question",
	"too_much",
	"ended",
	"not_allowed",
	"wishes_open",
	"no_such_agreement",
	"agreement_over",
	"not_outside",
	"no_such_person",
	"said_by_member",
	"no_such_letter",
	"day_is_over",
	"too_many_agreements",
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
	settled: 20,
	standing: 12,
	standingChars: 600,
	wishes: 8,
	wishChars: 1_000,
	wishDidChars: 300,
	wishSawChars: 300,
	untriedParts: 4,
	untriedPartChars: 80,
	agreementsWaiting: 12,
	agreementWhatChars: 300,
	agreementWhereChars: 200,
	agreementNameChars: 160,
	agreementReachChars: 320,
	agreementSaid: 6,
	agreementSaidChars: 500,
	agreementWordChars: 300,
	stopMs: 30_000,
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

export interface ThreadStandingWord {
	readonly wordId: string;
	readonly says: string;
	readonly by: string;
	readonly at: string;
}

export const THREAD_WISH_ANSWERS = ["met", "not_met", "unseen"] as const;
export type ThreadWishAnswer = (typeof THREAD_WISH_ANSWERS)[number];

export const THREAD_WISH_STANDS = ["in", "answered", "behind", "after"] as const;
export type ThreadWishStands = (typeof THREAD_WISH_STANDS)[number];

export interface ThreadWish {
	readonly wish: number;
	readonly by: string;
	readonly at: string;
	readonly says: string;
	readonly done: boolean | null;
	readonly did: string | null;
	readonly met: ThreadWishAnswer | null;
	readonly saw: string | null;
}

export interface ThreadWishOnCard extends ThreadWish {
	readonly stands: ThreadWishStands;
	readonly mayWithdraw: boolean;
}

export interface ThreadWishAsked {
	readonly wish: number;
	readonly by: string;
	readonly says: string;
}

export interface ThreadWishSeen {
	readonly wish: number;
	readonly met: ThreadWishAnswer;
	readonly saw: string;
}

export interface ThreadPartUntried {
	readonly part: string;
	readonly needs: string;
}

export const THREAD_SETTLED_STATES = ["landed", "undone", "dropped"] as const satisfies readonly ThreadHandInState[];

export interface ThreadSettled {
	readonly state: (typeof THREAD_SETTLED_STATES)[number];
	readonly headSha: string;
	readonly parts?: readonly string[];
	readonly back?: readonly string[];
}

export interface ThreadClaimedThing {
	readonly surfaceId: string;
	readonly slug: string;
	readonly title: string;
	readonly repository: CloudCodingRepository;
	readonly subpath: string | null;
	readonly started: boolean;
	readonly recorded: boolean;
	readonly settled: readonly ThreadSettled[];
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
	readonly stillHolds: string | null;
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
	readonly settled: readonly ThreadSettled[];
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
	readonly stillHolds: string | null;
	readonly liveUrl: string | null;
}

export interface ThreadHandInBrief {
	readonly handInId: string;
	readonly thing: string;
	readonly state: ThreadHandInState;
	readonly title: string;
	readonly says: string;
	readonly lastWord: string | null;
	readonly previewWithout?: readonly string[];
	readonly previewWithoutDatabase?: string;
}

export interface ThreadOther {
	readonly number: number;
	readonly name: string;
	readonly goal: string;
	readonly doing: string | null;
	readonly showing: readonly string[];
	readonly left: string | null;
}

export const AGREEMENT_STATES = ["waits", "cannot", "taken", "moved", "cancelled", "done", "fell_through"] as const;
export type AgreementState = (typeof AGREEMENT_STATES)[number];
export const AGREEMENT_ANSWERS = ["seen", "cannot", "done", "fell_through"] as const;
export type AgreementAnswer = (typeof AGREEMENT_ANSWERS)[number];
export const AGREEMENT_EVENTS = ["made", "moved", "cancelled", ...AGREEMENT_ANSWERS, "left"] as const;
export type AgreementEventKind = (typeof AGREEMENT_EVENTS)[number];

export interface AgreementDetails {
	readonly what: string;
	readonly where: string | null;
	readonly day: string | null;
	readonly time: string | null;
	readonly zone: string;
	readonly with: { readonly name: string; readonly reach: string | null };
}

export interface AgreementLine {
	readonly by: string;
	readonly says: string;
}

export type ThreadAgreementAsk = { readonly key: string } & (
	| { readonly agreement: number; readonly cancelled: string }
	| {
			readonly agreement?: number;
			readonly what: string;
			readonly where?: string;
			readonly day?: string;
			readonly time?: string;
			readonly with: { readonly name: string; readonly reach?: string };
			readonly for?: string;
			readonly letter?: string;
			readonly said: readonly AgreementLine[];
	  }
);

export interface ThreadAgreementAnswer {
	readonly agreement: number;
	readonly agreementId: string;
	readonly version: number;
	readonly mayPromise: boolean;
	readonly says: string;
}

export interface ThreadAgreement extends AgreementDetails {
	readonly agreement: number;
	readonly version: number;
	readonly state: AgreementState;
	readonly for: string | null;
	readonly takenBy: string | null;
	readonly mayPromise: boolean;
	readonly lastWord: {
		readonly kind: AgreementEventKind;
		readonly by: string;
		readonly says: string | null;
		readonly at: string;
	} | null;
}

export interface Agreement extends AgreementDetails {
	readonly agreementId: string;
	readonly number: number;
	readonly version: number;
	readonly state: AgreementState;
	readonly thread: {
		readonly threadId: string;
		readonly number: number;
		readonly name: string;
		readonly state: ThreadState;
	};
	readonly at: string | null;
	readonly for: string | null;
	readonly waitsFor: string | null;
	readonly takenBy: { readonly name: string; readonly at: string; readonly you: boolean } | null;
	readonly before: AgreementDetails | null;
	readonly said: readonly AgreementLine[];
	readonly cancelledWhy: string | null;
	readonly letter: {
		readonly letterId: string;
		readonly mailThreadId: string;
		readonly from: string;
		readonly subject: string | null;
		readonly at: string;
	} | null;
	readonly happened: readonly {
		readonly kind: AgreementEventKind;
		readonly by: string;
		readonly says: string | null;
		readonly at: string;
		readonly version: number;
	}[];
	readonly loud: boolean;
	readonly nobodyAnswers: boolean;
	readonly needsYou: boolean;
	readonly mayAnswer: readonly AgreementAnswer[];
}

export interface Agreements {
	readonly schema: "qorpera.agreements/v1";
	readonly mails: boolean;
	readonly needsYou: number;
	readonly standing: readonly Agreement[];
	readonly past: readonly Agreement[];
}

export interface ThreadLetter {
	readonly letterId: string;
	readonly at: string;
	readonly mailbox: string;
	readonly from: string;
	readonly subject: string;
}

export const THREAD_SENT_LETTER_STATES = ["waits", "allowed", "on_its_way", "sent", "maybe_sent", "not_sent"] as const;
export type ThreadSentLetterState = (typeof THREAD_SENT_LETTER_STATES)[number];

export interface ThreadApprovedCall {
	readonly tool: string;
	readonly title: string;
	readonly arguments: string;
	readonly by: string;
	readonly at: string;
	readonly until?: string;
}

export const THREAD_LETTER_RESENDS = ["waits", "left"] as const;
export type ThreadLetterResend = (typeof THREAD_LETTER_RESENDS)[number];

export interface ThreadSentLetter {
	readonly at: string;
	readonly to: readonly string[];
	readonly subject: string;
	readonly state?: ThreadSentLetterState;
	readonly wordsBy?: string;
	readonly resend?: ThreadLetterResend;
}

export interface ThreadSecretNotReleased {
	readonly name: string;
	readonly things: readonly string[];
}

export interface ThreadSecrets {
	readonly things: readonly { readonly surfaceId: string; readonly names: readonly string[] }[];
	readonly leftOut: readonly string[];
	readonly notReleased?: readonly ThreadSecretNotReleased[];
	readonly connectionsNotReleased?: readonly string[];
}

/** What somebody else here wrote to one of a letter's receivers, or has waiting for them. */
export interface ThreadLetterOther {
	readonly by: string;
	readonly at: string;
	readonly to: string;
	readonly subject: string;
	readonly says: string;
	readonly state: "waits" | "allowed" | "on_its_way" | "sent" | "maybe_sent";
}

/** The answer before a thread's letter is reviewed: held, with the words for the thread, or not, with what the reviewer should know. */
export interface ThreadLetterHeld {
	readonly schema: "qorpera.thread-letter/v1";
	readonly held: boolean;
	readonly says: string | null;
	readonly others: readonly ThreadLetterOther[];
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
	readonly left: ThreadLeaves | null;
	readonly resumes: string | null;
	readonly resumesFrom: number | null;
	readonly memoryKey: string;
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
	readonly sentLetters: readonly ThreadSentLetter[];
	readonly approved?: readonly ThreadApprovedCall[];
	readonly mailboxes: readonly string[];
	readonly wishes: readonly (ThreadWish & { readonly thing: string })[];
	readonly wishesBehind: readonly { readonly thing: string; readonly more: number }[];
	readonly agreements: readonly ThreadAgreement[];
	readonly people: readonly string[];
	readonly mails: boolean;
	readonly company: string | null;
	readonly standing: readonly ThreadStandingWord[];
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
	readonly wishes?: readonly { readonly wish: number; readonly done: boolean; readonly did: string }[];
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
	readonly began: boolean;
	readonly resumed: boolean;
	readonly saved: boolean;
	readonly left: string;
	readonly sign: string | null;
	readonly called: ThreadGoalCall | null;
	readonly calledWhy: string | null;
	readonly stopped: boolean;
	readonly heard?: readonly ThreadHeardOutside[];
}

export type ThreadCompanyRequest =
	| { readonly action: "read" }
	| { readonly action: "tell"; readonly key: string; readonly number: number; readonly says: string };

export interface ThreadWait {
	readonly handInId: string;
	readonly title: string;
	readonly before: number;
	readonly since: string;
}

export interface ThreadSummary {
	readonly threadId: string;
	readonly number: number;
	readonly name: string;
	readonly goal: string;
	readonly sign: string | null;
	readonly state: ThreadState;
	readonly now: ThreadNow;
	readonly nowWhy: string | null;
	readonly whyCode: string | null;
	readonly whyOwn: string | null;
	readonly waits: readonly ThreadWait[];
	readonly cannotOpen?: readonly ThreadShut[];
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
	readonly agreementsNeedYou: number;
	readonly secretsNotReleased: readonly { readonly name: string; readonly changed: boolean }[];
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
	readonly withdraws: number | null;
	readonly about: { readonly title: string; readonly saw: string } | null;
	readonly standing: { readonly wordId: string; readonly over: boolean } | null;
	readonly agreement: {
		readonly agreementId: string;
		readonly number: number;
		readonly kind: AgreementEventKind;
	} | null;
	readonly question: {
		readonly askId: string;
		readonly options: SurfaceSessionQuestion["options"];
		readonly answeredBy: number | null;
	} | null;
	readonly found: {
		readonly says: string;
		readonly part: string;
		readonly saw: string;
		readonly looked: { readonly same: boolean; readonly saw: string } | null;
	} | null;
}

export interface ThreadLiveGets {
	readonly secrets: readonly {
		readonly name: string;
		readonly by: { readonly kind: "member"; readonly name: string } | { readonly kind: "agent" | "session" };
	}[];
	readonly sameAsLastYes: boolean;
}

export interface ThreadCannotOpen {
	readonly kind: "does_not_start" | "no_hours" | "no_machine" | "our_upload" | "our_server" | "unknown";
	readonly saw?: string;
	readonly since: string;
}

export interface ThreadShut extends ThreadCannotOpen {
	readonly handInId: string;
	readonly title: string;
}

export const THREAD_HEARD_OUTSIDE = ["letters", "web", "entries", "network"] as const;
export type ThreadHeardOutside = (typeof THREAD_HEARD_OUTSIDE)[number];

export const BY_ITSELF_PARTS = ["facts", "reader", "trial"] as const;
export type ByItselfPart = (typeof BY_ITSELF_PARTS)[number];

export interface ByItselfAsked {
	readonly verdictId: string;
	readonly profileId: string;
	readonly surfaceId: string;
	readonly repositoryKey: string;
	readonly repositorySubpath: string | null;
	readonly changeId: string;
	readonly headSha: string;
	readonly parentSha: string;
	readonly claims?: string;
	readonly shownWhen?: string;
}

export interface ByItselfAnswer {
	readonly says: "nothing_found" | "waits";
	readonly why: readonly string[];
	readonly saw?: string;
	readonly by: string;
}

export interface ByItselfSwitch {
	readonly on: boolean;
	readonly offWhy: "member" | "taken_back" | "failed_look" | null;
	readonly since: string | null;
}

export interface ByItselfSwitches {
	readonly schema: "qorpera.by-itself/v1";
	readonly offered: boolean;
	readonly real: boolean;
	readonly mayTurnOn: boolean;
	readonly company: ByItselfSwitch | null;
	readonly things: readonly (ByItselfSwitch & { readonly surfaceId: string })[];
}

export const THREAD_TAKE_BACK_STATES = [
	"asked",
	"publishing",
	"not_published",
	"not_built",
	"done",
	"built_on",
	"failed",
] as const;
export type ThreadTakeBackState = (typeof THREAD_TAKE_BACK_STATES)[number];

export interface ThreadTakeBack {
	readonly state: ThreadTakeBackState;
	readonly byUserId: string | null;
	readonly at: string;
}

export interface ThreadHandInAnswered {
	readonly yes: boolean;
	readonly byUserId: string | null;
	readonly at: string;
}

export const TAKES_BACK_ANSWERS = ["yes", "tries", "no"] as const;
export type TakesBackAnswer = (typeof TAKES_BACK_ANSWERS)[number];

export interface TakesBack {
	readonly answer: TakesBackAnswer;
	readonly why: string | null;
	readonly with: string | null;
	readonly seconds: number | null;
	readonly clean: boolean;
	readonly saved: boolean;
}

export interface ThreadHeld {
	readonly headSha: string | null;
	readonly title: string;
	readonly saw: string | null;
	readonly at: string;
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
	readonly holds: readonly ThreadHeld[];
	readonly wishes: readonly ThreadWishOnCard[];
	readonly tried: { readonly worked: boolean; readonly saw: string } | null;
	readonly untried?: { readonly parts: readonly ThreadPartUntried[]; readonly saw: string };
	readonly mayDecide: boolean;
	readonly takeBack: ThreadTakeBack | null;
	readonly takesBack: TakesBack | null;
	readonly answered: ThreadHandInAnswered | null;
	readonly askedAt: string;
	readonly changedAt: string;
	readonly previewWithout?: readonly string[];
	readonly previewWithoutDatabase?: string;
	readonly cannotOpen?: ThreadCannotOpen;
	readonly liveGets?: ThreadLiveGets;
}

export interface ThreadPage {
	readonly schema: "qorpera.thread/v1";
	readonly thread: ThreadSummary;
	readonly entries: readonly ThreadEntry[];
	readonly before: number | null;
	readonly heardTo: number;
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

export interface StandingWord extends ThreadStandingWord {
	readonly heard: number;
	readonly of: number;
	readonly takenBack: { readonly by: string; readonly at: string; readonly left: boolean } | null;
	readonly mayTakeBack: boolean;
	readonly threads: readonly { readonly threadId: string; readonly name: string; readonly heard: boolean }[];
}

export interface StandingWords {
	readonly schema: "qorpera.standing-words/v1";
	readonly words: readonly StandingWord[];
	readonly takenBack: readonly StandingWord[];
	readonly maySay: boolean;
}

export const THREAD_MEMORY_KEY = /^[0-9a-f]{64}$/;
export const THREAD_MEMORY_FOLDER = ".qorpera-thread";

export interface ThreadMemoryStore {
	load(conversationId: string, signal: AbortSignal): Promise<Uint8Array | null>;
	save(conversationId: string, memory: Uint8Array, signal: AbortSignal): Promise<void>;
}

export interface ThreadBoxAsk {
	readonly round: number;
	readonly resumes: string | null;
	readonly resumesFrom: number | null;
	readonly whenForgotten: string;
	readonly memoryKey: string;
	readonly store: ThreadMemoryStore;
	readonly saveEveryMs: number;
}

export interface ThreadBoxTalk {
	readonly resumed: boolean;
	readonly saved: boolean;
	say(words: string): Promise<void>;
	interrupt(): Promise<void>;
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
	readonly qorpera_thread_agrees: ThreadCall<
		"turn",
		{ readonly p_binding: ThreadRunBinding; readonly p_agreement: ThreadAgreementAsk },
		ThreadAgreementAnswer | ThreadRefused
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
	readonly qorpera_thread_heard: ThreadCall<
		"turn",
		{ readonly p_binding: ThreadRunBinding; readonly p_what: ThreadHeardOutside },
		{ readonly recorded: true }
	>;
	readonly qorpera_thread_leaves: ThreadCall<
		"turn",
		{ readonly p_binding: ThreadRunBinding; readonly p_heard_to: number; readonly p_leaves: ThreadLeaves },
		{ readonly recorded: true }
	>;
	readonly qorpera_thread_letter_asks: ThreadCall<
		"turn",
		{ readonly p_binding: ThreadRunBinding; readonly p_request: Readonly<Record<string, unknown>> },
		ThreadLetterHeld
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
	readonly qorpera_read_agreements: ThreadCall<"web", { readonly p_profile_id: string }, Agreements>;
	readonly qorpera_answer_agreement: ThreadCall<
		"web",
		{
			readonly p_agreement_id: string;
			readonly p_version: number;
			readonly p_answer: AgreementAnswer;
			readonly p_says?: string;
		},
		Agreement
	>;
	readonly qorpera_withdraw_wish: ThreadCall<
		"web",
		{ readonly p_thread_id: string; readonly p_wish: number },
		ThreadEntry
	>;
	readonly qorpera_change_thread: ThreadCall<
		"web",
		{ readonly p_thread_id: string; readonly p_change: ThreadChange },
		ThreadSummary
	>;
	readonly qorpera_refuse_hand_in: ThreadCall<
		"web",
		{
			readonly p_hand_in_id: string;
			readonly p_shown: Readonly<Record<string, string>>;
			readonly p_may_come_back?: readonly string[];
			readonly p_reason?: string;
		},
		{ readonly handInId: string; readonly state: "dropped" }
	>;
	readonly qorpera_say_to_threads: ThreadCall<
		"web",
		{ readonly p_profile_id: string; readonly p_client_id: string; readonly p_says: string },
		StandingWord
	>;
	readonly qorpera_take_back_standing_word: ThreadCall<"web", { readonly p_word_id: string }, StandingWord>;
	readonly qorpera_read_standing_words: ThreadCall<"web", { readonly p_profile_id: string }, StandingWords>;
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
	qorpera_thread_agrees: { by: "turn", args: { p_binding: "required", p_agreement: "required" } },
	qorpera_thread_hands_in: { by: "turn", args: { p_binding: "required", p_hand_in: "required" } },
	qorpera_thread_found_false: { by: "turn", args: { p_binding: "required", p_found: "required" } },
	qorpera_thread_heard: { by: "turn", args: { p_binding: "required", p_what: "required" } },
	qorpera_thread_leaves: { by: "turn", args: { p_binding: "required", p_heard_to: "required", p_leaves: "required" } },
	qorpera_thread_letter_asks: { by: "turn", args: { p_binding: "required", p_request: "required" } },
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
	qorpera_read_agreements: { by: "web", args: { p_profile_id: "required" } },
	qorpera_answer_agreement: {
		by: "web",
		args: { p_agreement_id: "required", p_version: "required", p_answer: "required", p_says: "optional" },
	},
	qorpera_withdraw_wish: { by: "web", args: { p_thread_id: "required", p_wish: "required" } },
	qorpera_change_thread: { by: "web", args: { p_thread_id: "required", p_change: "required" } },
	qorpera_refuse_hand_in: {
		by: "web",
		args: { p_hand_in_id: "required", p_shown: "required", p_may_come_back: "optional", p_reason: "optional" },
	},
	qorpera_say_to_threads: {
		by: "web",
		args: { p_profile_id: "required", p_client_id: "required", p_says: "required" },
	},
	qorpera_take_back_standing_word: { by: "web", args: { p_word_id: "required" } },
	qorpera_read_standing_words: { by: "web", args: { p_profile_id: "required" } },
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
	web: [
		"qorpera_answer_shown_work",
		"qorpera_discard_surface_session",
		"qorpera_publish_surface",
		"qorpera_undo_surface_change",
		"qorpera_take_back_change",
	],
} as const satisfies { readonly [Side in ThreadSide]?: readonly KnownRpcName[] };

export const THREAD_TOOLS = [
	"hand_in",
	"ask_member",
	"tell_thread",
	"send_mail",
	"found_false",
	"my_goal",
	"agreement",
] as const;
export type ThreadTool = (typeof THREAD_TOOLS)[number];

export const THREAD_TOOLS_KEPT = ["company_search"] as const;

export const THREAD_LIVE_TOPIC = "threads";

export const THREAD_PROMISES = {
	database: [
		"One thread has one coding worker for life and at most one open round; a new round is a new turn of that worker.",
		"The claim of such a turn carries `thread` beside what it carries today, and the wake of its run carries `thread` in its payload. Without `thread` nothing changes for anybody.",
		"That wake has no parent run, names claude-code as its harness with a model and an effort, and has a followUp from the second turn on.",
		"The tools a thread may be given are THREAD_TOOLS and THREAD_TOOLS_KEPT, each at most once, and no others.",
		"qorpera_thread_turn may be asked again by the same run and by a run that took its place in the same turn, and tells how things stand then. left is what the round has left already, otherwise null; leaving again changes nothing and is answered the same.",
		"Words stay unheard until qorpera_thread_words, qorpera_thread_leaves or the next qorpera_thread_turn is called with a p_heard_to at or past them. Unheard words start a round as soon as the thread has none, apart from the platform's own words that wait to be heard in THREAD_PLATFORM_WORDS and the words of a run that another member pays. To a thread that was taken back only a person's words start one.",
		"Whatever becomes of a hand-in that the thread did not do itself is a word of the platform in that thread, with the handInId. A thing that moved under a hand-in that waits is such a word too; when the two no longer go together, the hand-in is sent back.",
		"A hand-in that was asked for is never lost: it is offered by qorpera_thread_hand_ins_to_check until qorpera_thread_hand_in_checked has answered it, in this turn or a later one. An answer that comes again, or for a hand-in that has moved on, changes nothing and returns the state it has now.",
		"A thread has at most one unlanded hand-in for each repository. Handing the same thing in again revises it, also while it waits for a yes; while it is being tried the stranger is stopped, and while it is landing it is refused with landing_now. Another thing in that repository is refused with shares_a_repository, in words that say to wait for the first.",
		"A revision may have another parent than the version before it whenever the executor has answered staged. It is recorded as a rebase and nothing is refused for that.",
		"A stranger that is stopped because its hand-in was revised says nothing: no word, and the hand-in stays as it was asked for.",
		"A thread reaches the secrets of its home repository and of the repositories of its things, and no others: qorpera_authorize_coding_environment refuses every other name, in whatever spelling. In a turn of a thread qorpera_read_coding_turn_context carries threadSecrets, a ThreadSecrets with names only, and secretNames are the names that are set in the commands of that turn when it begins.",
		"started, recorded and settled speak of the repository, so they are the same for every thing that lies in it. started is false only while it has never had a commit. recorded is true only while a recorded change there has not landed: not for a hand-in that was only asked for, and not for one that was refused without a recorded change. settled holds what this thread has had landed, undone and dropped there, the newest first. checks is the switch of the repository of that hand-in.",
		"holds lists everything one yes to a hand-in covers, the oldest first: with the commit it ended at and what was seen where a stranger has seen it come true, and with neither where nobody tried it by itself. A no refuses all of it, unless qorpera_refuse_hand_in names what may come back. That call takes what was shown, each open change with its commit, and refuses with changed when it is not that any more. Then settled carries both lists, parts for what is refused and back for what may come back, the oldest first in each and together at most THREAD_LIMITS.settled, and the word to the thread names the commits. What is seen beyond that number joins the newest, so that the ends still cover every commit. Without them everything up to headSha is refused.",
		"A wish is what a person wrote on the card of a hand-in (handInId, and no answer to a question), and wish is its seq. It is open until a yes or a no to a version that answered it, or until the one who wrote it takes it back with qorpera_withdraw_wish. qorpera_thread_hands_in takes wishes: for each, done true with one sentence on what was changed because of it, or done false and why not. When the field is there and leaves out a wish from the turn's list of which nothing was said, or which was not met, it is refused with wishes_open.",
		"A version is looked at for THREAD_LIMITS.wishes open wishes of a thing: those without an answer first, the oldest before the newer. The turn lists them in wishes, and wishesBehind says how many more wait for each thing. Nobody is refused a wish, and none is dropped: what waits behind is asked as soon as those before it have their answer.",
		"wishes on a hand-in holds them all, and stands says where each is: in, it is asked of the stranger who tries this version; answered, an earlier version answered it or the thread says why it was not done; behind, it waits behind the others and nobody has looked; after, it was written after this version was handed in and is not in it yet. A yes or a no closes in and answered. What stands behind or after stays open for the next version.",
		"The stranger gets the wishes that are in the version word for word as ThreadWishAsked, without what the thread says it did. It answers each as ThreadWishSeen in checksSummary.wishes: all of them, once. A report of passed or failed without them is refused. One that is not met sends the hand-in back with what was seen. One that cannot be seen from outside stops nothing and stands there as unseen. met is null where nobody has looked.",
		"A stranger starts the work without any secret of the company. Only the stranger of a thread's hand-in gets keys in its turn: the names of the secrets that thing has, never a value, and no field when it has none. Where one of them alone keeps a part from being tried, and everything else was tried and works, it reports the status skipped with checksSummary.untried, a ThreadPartUntried for each such part. That is neither a try that worked nor one that failed: tried is null and untried on the hand-in holds the parts and what was seen of the rest. Such a hand-in waits for a member's yes, whatever its thing allows now or later, and its sentence does not count as seen come true. Anything that could be tried and does not work is failed, as before. Ordinary sessions have no keys in the turn and no such answer.",
		"An agreement is what somebody here has to do for somebody outside. qorpera_thread_agrees makes one, changes one with its number and all its details anew, or calls it off with cancelled. It belongs to the company: it stands until somebody has answered it, also when its thread has ended. The call has no field for a member's yes, for names a member or is left out for whoever can, and a line in said by a member is refused.",
		"mayPromise on an agreement says whether the thread may tell those outside that it stands. It is true only when both hold: somebody here has seen the newest version and taken it, and the platform reminds people here by mail. mails in the turn says whether it does. Otherwise a thread offers, and says that it will ask and come back. That holds for every letter it writes. When who took it can't after all or is not in the company any more, or when it is changed, it is an offer again.",
		"qorpera_answer_agreement is a member's own press: seen takes it, cannot gives it back, done and fell_through say what became of it. It names the version that was shown, and refuses with changed when there is a newer one. The first to take it has it. cannot and fell_through start a round of the thread, and so does seen when the agreement may be promised from then on, because those outside wait to hear it. Somebody who had taken it and leaves the company starts one too, as a word of the platform. When the thread is paused, has ended or threads are off, the company's check-in comes forward instead, and is given the agreement once. When none can run, or two hours later no letter to the one outside has gone out from that run or from a member, every owner and admin is told.",
		"An agreement whose what, where, day, time, with or for has changed is another version. Who had taken it has to see it again, with what they saw before beside it, and until then it is not taken. One that is called off stands until they have seen that.",
		"Who took it is told the day before and two hours before. What nobody has taken a day ahead is told to every owner and admin and to the one it is for, and once more two hours before; sooner than a day, at once; for a day without a time, until the end of that day; without a day, a day after it was made. Nobody is told the same twice.",
		"sentLetters in a turn holds the last letters that went out for the thread, whoever sent them: itself, the agent whose card held one, or a member who corrected it, with the words that really go out and wordsBy naming whose they are. Each stands there once with its state: waits for a yes, allowed but not out yet, on_its_way, sent, maybe_sent when nobody knows whether it arrived, not_sent when it surely reached nobody. An answer from outside to any of them counts for the thread it was written for.",
		"What a thread has to ask a member (a letter to somebody new, a doubt of the reviewer, a rule of the company, money) gets a card in the conversation of the agent it belongs to, and waits like a hand-in: waits on the thread names it, and the thread is not taken back for it. A yes to a letter without files sends exactly the letter that was shown, in the same step and without a run of anybody's; when it cannot go out, the yes is refused with the reason and the card still waits. A yes to anything else wakes the thread, which may make that call again with the same arguments: approved in a turn lists each such call with tool, title, arguments, by, at and until, it counts once, and after 7 days it lapses and the thread is told. A no wakes the thread too; for a thread's card qorpera_answer_action_review takes the member's words with it in p_rule_text, up to 2000 characters. Who may answer is as for every card; when the member it waits for has left or may only read, the owners and admins may.",
		"A letter that waits for a yes keeps which agreements of its thread could be promised when it was judged, as far as they are with one of its receivers or nobody knows by which address. Once one of them is changed, called off, over, or whoever had taken it cannot any more, a yes is refused with that reason, the card closes itself within a minute in nobody's name, and the thread is woken and may write a new letter. While nobody here is told of agreements by mail, no yes sends a letter of a thread, and the card waits. A promise made without an agreement is not caught by this: there the reviewer alone stands in between.",
		"A thread's letter with the same receivers, subject and text as one that went out for it in the last 7 days, is on its way or may have gone out does not go out again. The call gets the receipt of that letter, with already saying when it went and how it stands. One that surely reached nobody may be sent again, and the same words may answer another letter of theirs.",
		"A thread does not write to somebody outside without knowing that somebody else here (another thread, an agent, a member) has written to them from a mailbox of the company in the last 48 hours, or has a letter to them waiting for a yes. qorpera_thread_letter_asks is called before a letter is reviewed: held is true once, with says naming who wrote, when and what, and nobody is asked; the next try goes the ordinary way when knowsOf in the letter says what the thread knows of it. The sentence counts only after it was told, and for an hour whatever has come since; the receipt then names the newer letter under meanwhile. Recording the review and sending look again, and qorpera_send_agent_mail answers a letter that is held with qorpera.agent-mail-held/v1. The card shows the thread's sentence and who wrote. Not held are a letter to a member, and an answer to whoever wrote to this thread last, unless somebody else here has written to them since. What is sent through a member's or an agent's own connection to a mail account is in no mailbox of the company, so this does not see it.",
		"resend on a letter in sentLetters stands only where a member corrected the letter and it is not_sent or maybe_sent: waits while that member is asked whether to send it again, left once they have decided not to.",
		"A thread is given only secrets that somebody has read and released for agents, by the secret and its version and not by its name alone: another value behind a released name is held back until it is read anew. They are read when an operator switches a company's threads on, and each later one by itself. One that is not released is in no command and in no check of a hand-in; notReleased in threadSecrets names it with the things whose secret it is, none of them when it is the home's, also when the name stands for two secrets and only one of them is not released. qorpera_authorize_coding_environment answers such a session with notReleased, names and ids without a value, and only when there are any. secretsNotReleased on the list of threads holds the names for who may see them, the company's for its owners and admins, their own for a member, and changed says that an earlier value was released. What is taken away has to be released anew when it comes back. A thread is signed in to no MCP server, uses no connector and opens no account of the company; connectionsNotReleased in threadSecrets names the servers where others are signed in. An ordinary coding session is not concerned.",
		"The secrets of an app are granted to the app and not to a thread. A session of a thread is no proof for those it is built or tested with: qorpera_authorize_app_secrets refuses it for the scopes build and test, which no executor asks for yet. The preview of a hand-in runs what the thread wrote before anybody has looked, so it starts with those of the app's dev secrets only that are released for agents. The others are left out and never refused, or nobody would see the work. What a deployment runs is known by the previews it was registered for: one that shows an unlanded change of a thread is a thread's. Without a preview it counts as one if any change of a thread in that app was open since the deployment was made and has not landed with a yes, dropped or not; a build without a deployment, as soon as there is any such change. startedWithout on the preview itself names them to whoever opens it. previewWithout on an open hand-in, in the turn and on the page, names what the newest preview of it went without. A change of a thread's whose app has a secret that is not released for agents never goes live by itself, whatever rule lets changes go live without a person's yes.",
		"liveGets on a hand-in that waits for a yes names the secrets the live app gets and who granted each: a member by name, agent for the Co-Founder or another agent, session for a coding session. Which agent it was is not kept. sameAsLastYes is true when none was granted, taken away or given another value since a person last said yes to something there. It is absent when the live app gets none and nothing has changed.",
		"When the preview of a hand-in does not open because the work itself does not start, the hand-in comes back to its thread with what was seen, and that version is over: the same commit handed in again is refused with does_not_start. cannotOpen stands on it as does_not_start while it is sent back. After three versions in a row the thread stands with that as its reason, whyCode back_not_starting, and a word of its member sets it to work again; a version that opens begins the count anew. When the company has no computer hours left, no machine could be had, our own servers could not take or start it, or nobody knows why, the hand-in stays where it is, cannotOpen says which, and waits on the thread says that nobody can say yes until then. While nobody could open it nobody can say yes, whichever way: the guard on the change asks for all of them, approvalBlock on the session is cannot_open, and the refusal says what can be done. A no is possible all the time. Opening the preview again makes it anew, and once it opens, or has opened for that version before, the yes counts. A preview with the work of several sessions in it says nothing about one of them. A failed build and refused files go back as a build does.",
		"A yes to a thread's work is a yes to what was shown. qorpera_answer_shown_work takes each open change with its commit, and qorpera_review_surface_session what its review saw; both refuse when it is not that any more. Every other way of saying yes names nothing, so for a thread's work the guard on the change refuses it with the detail own_page and says that the yes is given on the page of the work, and nothing goes in. That the work has changed says only a call that has compared. Work of other sessions is not concerned.",
		"A hand-in of which a stranger could not try a part for want of a secret goes on to a person, with the word untried. It counts neither as tried nor as a failed try: its sentence has not come true and goes back to the drawer, and holds does not grow. Nothing but a person's yes ever lets it go live. The stranger starts the work on a machine of its own, without any secret of the company, released or not, and never opens the preview. So any secret the thing has may be the one that was missing, and only such a name counts, at the end as well as when it is said; a wish that is not met sends the hand-in back all the same.",
		"qorpera_switch_threads_on also takes the names of the company databases that the apps of the company are linked to, as qorpera_threads_linked_databases lists them, and switches nothing on while one is missing or no longer there. The preview of a hand-in reads a linked database only when somebody has named it, then or later with qorpera_name_thread_database; one that is linked afterwards waits, and one that no app is linked to any more has to be named anew. The registration of its deployment answers threadDatabase with the database it may read, or none, and the executor signs in to no other. An executor that does not say that it knows this gets no such preview registered while the database has no name for agents, and everything else as before. startedWithoutDatabase on the preview and previewWithoutDatabase on the hand-in name the one it was built without, and naming it builds nothing anew. What is not a thread's work is not concerned.",
		"Nothing of a thread is applied directly, whatever its thing allows: every hand-in waits for a yes.",
		"What goes wrong with a hand-in is sent back with a word: a stranger who could not do it or could not try, a build or a check that failed, a clash when it lands. It starts no reconciliation and no run of the Co-Founder, and the thread's hand-ins start no run at all except a stranger. qorpera_reconcile_surface_changes refuses the change of a hand-in. The session of a hand-in has an origin_kind of its own, thread, which brings no check-in forward.",
		"Nothing that happens to a hand-in cancels, archives or cleans up the worker of its thread. No hand-in names that worker, and that worker names no session.",
		"A thread that is paused is paused by a person; one that is stopped cannot work, and nowWhy says what stands in its way; one that is stopping was paused or ended while a round was open, until that round has closed. From the moment a thread is stopping, qorpera_thread_hands_in is refused with ended, and so it is while a thread is taken back, until a person changes its goal or starts it again. The round_ended of a round that was stopped is a word that waits to be heard.",
		"What is live is taken back by qorpera_take_back_change, which takes exactly that one change out of the code and off the page outside. takeBack on the hand-in says how far it is; the hand-in is undone only once the page outside has been published without it. Where newer work is built on it, nothing is changed and takeBack says built_on. What was live and taken back cannot be brought back; it has to be made again. Where the website cannot be built without it, the page outside keeps it, takeBack says not_built, and the thread is told and woken to mend it. takesBack answers for what is live whether one press would take it back at once, now: yes, tries or no, with why; the call refuses only on no. A yes rests on a number: seconds, the longest of the last publishings with its build, is known and below 60. On a website that is built first a yes also needs that nothing has landed since; on a plain one something later may still miss a file it uses. clean is the stricter answer, for a rule that decides without a person: yes, and nothing at all has landed since, and never on a website with a server of its own, where what a change has saved does not come back with the code. saved says that this change touches such data, and a page says so before the press.",
		"What was undone or refused by a member can be brought back with the calls that exist. It waits for a yes again, with a word, and is settled no more; while newer work of the thread waits there, bringing it back is refused.",
		"While a thread is paused its hand-ins are checked and its strangers wait until it is at work again. When it has ended, what waits for a yes can still get one, what was open is dropped with a word, and its worker is given to the nightly care, in every repository where it ever had a checkout, only when nothing of it waits any more.",
		"resumes is set while a piece is open, after an answer and after a round that was stopped or cut off; with carries always, in every round that left a conversation. Otherwise it is null, and so it is after a round that left saved false.",
		"resumesFrom is set whenever resumes is: the number of the last round before this one that asked for its qorpera_thread_turn, in whatever conversation it ran and whether it left or was cut off. So an older conversation is not gone on with after a round that began with an empty head and was cut off. A round that left began false changes neither: the next one has the resumes and the resumesFrom that it had.",
		"Whatever the memory holds, the turn tells it again: handIns holds every hand-in that is not settled and the last ten that are, lately holds the last words of the people who wrote, the thread's own open questions and its last words to other threads, however much was said after them, and sentLetters holds the last letters of this thread, also one that waits for a yes and one whose fate nobody knows.",
		"memoryKey is 32 random bytes as 64 hex digits, made with the thread and the same in all its rounds. qorpera_thread_turn alone gives it out. No page, no other call, no log and no error text carries it, and nothing that is stored about a run does: no wake, no payload, no snapshot.",
		"A thread belongs to the member whose plan pays for it, and only that member writes in it. Everybody who may read the company reads. Who may say yes to a hand-in is the rule of its thing, and mayDecide tells it.",
		"People start, change and end threads. qorpera_change_thread serves the payer; an owner of the company may also pause and end. A run reads threads and tells them something with qorpera_company_threads, and nothing more.",
		"A stranger who looks at what was found false hears which part was doubted. Without a thing it looks in the one the sentence was handed in for, otherwise in the one of the last hand-in of the thread.",
		"qorpera_say_to_threads is one word of a person to every thread that lives. The member who pays for the threads now may say one, and the owners and admins of the company; they and the one who said it may take it back. It is a line of that person in each and wakes none: a thread at work has it at its next step, the others with their next round. standing in a turn holds all such words that have not been taken back, the newest last, also for a thread started later. Two that go against each other both stand there as they were said. Taking one back is a line in every thread, too. When the one who said it leaves the company it falls by itself: takenBack then has left true, and the line in every thread is a said of the platform. standing on an entry names the word such a line belongs to, and over is true on the one that says it does not hold any more. heard of of says how many of the threads that live have taken it in.",
		"Calls with a key may be made again with the same key: the first answer comes back and nothing is written twice.",
	],
	box: [
		"say resolves when Claude has taken the words in, which it does at its next step and in the same run. Until then the words may still be lost with the process, and say rejects when they are. Words said before finish are taken in before the process ends.",
		"interrupt ends the step Claude is in, at once, and resolves when Claude has stopped. Words it had not taken in are rejected. The process stays up, and what was done so far is in the memory.",
		"The process stays up after a result and waits for words until finish or close is called.",
		"Memory is saved every saveEveryMs while the process lives, when saveMemory is called and before close resolves. It holds no login.",
		"Memory lies in THREAD_MEMORY_FOLDER of the worker's home on its coding machine, sealed with memoryKey, which never goes there, together with the number of the round that saved it. The nightly care removes that folder when the worker of an ended thread is given to it.",
		"When the memory asked for is gone, unreadable, changed on its machine or saved in a round before resumesFrom, Claude starts with an empty head on whenForgotten instead of the prompt, and resumed is false. That is never an error.",
		"saved is read after close. It is true when the store took a save that holds the conversation to its last row; until then, and when that save failed, it is false. An older minute of the same round can still come back, so the turn relies on nothing that only the memory knows.",
		"attachReviewer hands over the reviewer that judges mail, as the conversation box does, and the shell is not reviewed for it.",
	],
	turn: [
		"qorpera_thread_turn is called before the model starts, and qorpera_thread_leaves once, before the turn is submitted.",
		"The parser of qorpera_thread_turn takes memoryKey out of the answer before anything else sees the turn. It goes to the box and nowhere else, least of all into the prompt.",
		"Every round's prompt, with the memory or without it, says what the thread cares about now, how every hand-in stands, everything in lately and which letters the thread has written, so that nothing depends on the memory being whole.",
		"qorpera_thread_leaves carries the saved that the box says after close. When close did not come to its end in time, it is false.",
		"began is false when the round was stopped before Claude started. Nothing of it is in any memory then. Such a round is none: it is neither broken off nor moved, none of its words count as heard, and they begin the next one. Where began is missing, it is true.",
		"The key of a question, of words to another thread and of something found false is made of the round and what is said, not of the call, so that the same thing said again in a round gets its first answer.",
		"p_heard_to is the highest word Claude has taken in, with every word before it.",
		"What stands is in the prompt of every round, with the memory or without it, with who said it and when, and is never cut to make the prompt shorter.",
		"After a stop Claude is interrupted, its memory saved, its process closed, qorpera_thread_leaves called with stopped and the turn submitted, all within stopMs. Nothing is handed in after a stop.",
		"When the round has left already, no model is started: the turn is only submitted.",
		"Every hand-in names a commit that lies on the branch of this worker in the repository of that thing. The turn does not look; the executor refuses one that does not, and the thread hears why.",
		"A hand-in says that its maker saw every part of its sentence hold: false in any part is false. What was found false names the part, and the thing where a stranger can look when it is known.",
		"The thread itself brings its work up to date with main. Nobody else moves its branch while a round is open.",
		"The turn ends with a finish whose commit is the base of the home repository, so nothing is landed from there.",
	],
	executor: [
		"Before qorpera_begin_coding_turn every thing of the claim is checked out at path or reported as failed, and qorpera_thread_checked_out has answered. One failed thing does not stop the round.",
		"A thing without an unlanded hand-in and without work of its own stands on main. Work that is there is never thrown away.",
		"Hand-ins left open are answered before a turn begins. Until then, and for the rest of that round, no branch of their repository is moved. The branch is moved between rounds only, for one reason only, what is settled, and only while nothing recorded waits in that repository and no hand-in of it is asked. One that was answered staged just now counts as recorded, whatever the claim said. Work that came later is the difference between the settled head and the branch, and is put on main as one commit. It can be told apart only when the settled head is an ancestor of the branch or is found again in it; otherwise nothing is moved.",
		"Where that clashes, or work lies there uncommitted, nothing is moved either. In each of these cases stillHolds says to the agent what is still inside and how to get it out.",
		"whyCode names the reason a thread stands for, so that a page never decides by the sentence in nowWhy. A thread that gives its goal back needs whoever pays for it, and nobody else.",
		"waits on a thread names each hand-in that waits for a yes, how many things lie before its last one, and since when.",
		"What a thread handed in may one day go live without a person's yes. Today nothing does: qorpera_by_itself_is_real answers false, and the guard on the change lets nothing through without a yes. For a company Qorpera has named, each commit that waits for a yes gets a verdict that only watches. Three parts speak, each once and about exactly that commit: facts, what the platform finds in the change itself; reader, somebody who did not make it and reads the code; trial, a stranger who tried what would go live. Each says nothing_found, or waits with its reasons as short codes; all three are asked even when one has said waits, and a part that does not answer three times waits. The judge of the facts is given no word of the maker, the other two only what is claimed. Nobody in the company is shown the verdict, and the thread hears nothing of it.",
		"qorpera_thread_heard is said by the program that runs the thread, never by the thread, as soon as words from outside the company reach it: letters, web, entries that visitors wrote, or network for anything its machine fetched. It stays for good, and one marked thread marks all of its company, because each is given the others' last words.",
		"The program says a kind when it sees that such words are about to reach the thread, and tries once more before every hand-in and every word to another thread. It never waits longer than one short try, and the work goes on either way. heard in p_leaves therefore names every kind of the round, also those whose call did not get through. What the program cannot see, such as what a command fetches from an allowed site, it never says: that is what network_open holds back.",
		"cannotOpen on a thread names each hand-in that nobody can open now, with the same kind as on the hand-in. Nobody can say yes to it, so it is neither in waits nor in needsYou. The kind says whose it is: does_not_start is the agent's own work, no_hours the company's computer hours, no_machine, our_upload and our_server the platform's, and unknown nobody knows. A thread that only waits for such a piece rests with the whyCode cannot_open. One that stands after three versions that do not start is back with the whyCode back_not_starting, and needsYou counts it for the member whose word it waits for.",
		"A yes moves the goal once, whether it comes before or after the round of that hand-in is counted. Until what was approved is in, a round that moves nothing is not held against the thread: it rests as if it waited for a yes, with the whyCode on_its_way where nothing else waits, and goes on as soon as the work is in or has come back.",
		"Refused work, dropped or undone, is found by history, and found again after a rebase, a new message, a cherry-pick, an amend and an interactive squash; with new work mixed into it, it is only reported. A hand-in that still holds it is answered refused, in the same words. What has landed is never a reason to refuse.",
		"Refused work is not found after git merge --squash, after git reset --soft with a new commit, or after an amend that changes both message and content. That counts as typed anew and cannot be told from a new try, so a person sees that hand-in again.",
		"A first repository is made only for a thing that was never started. One that is missing though it was started is reported as failed and never replaced by an empty one.",
		"A claim of a thread that the executor cannot read ends its turn as failed, with a word and a line in the operators' log. It is claimed again only when its lease was over already, or when it names no lease or the ending itself fails.",
		"Hand-ins left open are answered before a turn begins. After the run has ended, whatever its outcome, and while the lease holds, every hand-in to check is answered before qorpera_complete_coding_turn.",
		"The checks of a hand-in run with the secrets of its own repository and no others. The commands of a turn have those of all its things, and of its home where no thing has the name. A name that stands for different secrets in two things is left out of the turn, because a guess would run the work of one against the data of the other; leftOut names it, and two secrets differ though they hold the same value. A secret that is not released counts as another one: the executor hears its name and id, never its value, and sets the name for none of the things. The secrets are those that count when a command starts, not when the turn began: an answer of the vault counts for 30 seconds, and for two minutes at most while the vault does not answer at all, so that a short trouble does not stop every thread. After that no command is started, and its error output says why. A refusal is an answer: once it arrives it counts at once, and nothing older does. When a repository is refused while a turn runs, because it was taken off the company or from the agent, the turn goes on without its secrets: commands that start at most 30 seconds later have none of them, and one of them says once which one and why. What runs already keeps what it was started with until it ends. The values stay masked, and no name it had turns into another repository's secret before the next turn. One that was refused before the turn began has none of its secrets in it and adds no names, and the shell says that once too.",
		"parentSha is where the branch left main as it is now, or the newest landed head when the branch stands on that, so a staged hand-in is all that the branch has beyond what is in.",
	],
	web: [
		"The yes, the no, going live and taking back use the calls that exist, with the sessionId or the changeId of the hand-in.",
		"A hand-in is shown in its thread and under what was made, never as a session of its own.",
		"Nothing is drawn as true before the database has said so: a word that was sent shows as sent until its entry comes back, and as heard when heardTo has reached it.",
		"What was found false shows as looked at only when looked is there.",
	],
} as const satisfies { readonly [Side in ThreadSide]: readonly string[] };
