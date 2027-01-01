import {
	isRecord,
	parseBoundedText,
	parseInteger,
	parseRecord,
	parseUuid,
	type SurfaceSessionQuestion,
	THREAD_GOAL_CALLS,
	THREAD_HAND_IN_STATES,
	THREAD_LIMITS,
	THREAD_MEMORY_KEY,
	THREAD_REFUSALS,
	THREAD_ROUND_REASONS,
	THREAD_WISH_ANSWERS,
	type ThreadCallName,
	type ThreadCalls,
	type ThreadFoundFalse,
	type ThreadHandInAsk,
	type ThreadLeaves,
	type ThreadLine,
	type ThreadRefused,
	type ThreadTurn,
	type ThreadWake,
	type ThreadWord,
	type ThreadWords,
	WireValueError,
} from "@qorpera/contracts";
import { type CloudNativeToolBinding, cloudToolRequest } from "./cloud-native-tool-authority.ts";
import { redactCloudWebhookSecrets } from "./cloud-native-tool-boundary.ts";

export type ThreadTurnCallName = {
	[Name in ThreadCallName]: ThreadCalls[Name]["by"] extends "turn" ? Name : never;
}[ThreadCallName];

export interface CloudThreadControl {
	call(method: ThreadTurnCallName, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
}

const TEXT = 60_000;

const list = (value: unknown, label: string, most: number): unknown[] => {
	if (!Array.isArray(value) || value.length > most) throw new WireValueError(label);
	return value;
};
const text = (value: unknown, label: string, most = TEXT): string => parseBoundedText(value, label, most);
const maybe = (value: unknown, label: string, most = TEXT): string | null =>
	value === null ? null : text(value, label, most);
const oneOf = <const Known extends readonly string[]>(value: unknown, known: Known, label: string): Known[number] => {
	if (typeof value !== "string" || !known.includes(value)) throw new WireValueError(label);
	return value;
};
const maybeUuid = (value: unknown, label: string): string | null => (value === null ? null : parseUuid(value, label));
const count = (value: unknown, label: string): number => parseInteger(value, label, 0, 1_000_000_000);

export function parseThreadWake(value: unknown): ThreadWake {
	const wake = parseRecord(value, "thread");
	if (Object.keys(wake).sort().join() !== "number,round,threadId") throw new WireValueError("thread");
	return {
		threadId: parseUuid(wake.threadId, "thread.threadId"),
		number: parseInteger(wake.number, "thread.number", 1, 1_000_000),
		round: parseInteger(wake.round, "thread.round", 1, 1_000_000_000),
	};
}

function parseWord(value: unknown, label: string): ThreadWord {
	const word = parseRecord(value, label);
	const from = parseRecord(word.from, `${label}.from`);
	return {
		seq: count(word.seq, `${label}.seq`),
		at: text(word.at, `${label}.at`, 40),
		from: {
			kind: oneOf(from.kind, ["member", "thread", "agent", "platform"], `${label}.from.kind`),
			name: text(from.name, `${label}.from.name`, 200),
			number: from.number === null ? null : count(from.number, `${label}.from.number`),
		},
		says: text(word.says, `${label}.says`, THREAD_LIMITS.wordChars),
		answers: maybeUuid(word.answers, `${label}.answers`),
		handInId: maybeUuid(word.handInId, `${label}.handInId`),
	};
}

const words = (value: unknown, label: string): ThreadWord[] =>
	list(value, label, 500).map((word, at) => parseWord(word, `${label}[${at}]`));

function parseLeaves(value: unknown): ThreadLeaves {
	const left = parseRecord(value, "turn.left");
	if (
		typeof left.resumed !== "boolean" ||
		typeof left.began !== "boolean" ||
		typeof left.stopped !== "boolean" ||
		typeof left.saved !== "boolean"
	)
		throw new WireValueError("turn.left");
	return {
		conversationId: maybe(left.conversationId, "turn.left.conversationId", 128),
		resumed: left.resumed,
		left: text(left.left, "turn.left.left", THREAD_LIMITS.leftChars),
		sign: maybe(left.sign, "turn.left.sign", THREAD_LIMITS.signChars),
		called: left.called === null ? null : oneOf(left.called, THREAD_GOAL_CALLS, "turn.left.called"),
		calledWhy: maybe(left.calledWhy, "turn.left.calledWhy", THREAD_LIMITS.calledWhyChars),
		stopped: left.stopped,
		began: left.began,
		saved: left.saved,
	};
}

export type ThreadTurnRead = Omit<ThreadTurn, "memoryKey">;

export function parseThreadTurn(
	value: unknown,
	wake: ThreadWake,
): { readonly turn: ThreadTurnRead; readonly memoryKey: string } {
	const turn = parseRecord(value, "turn");
	const thread = parseRecord(turn.thread, "turn.thread");
	const round = parseRecord(turn.round, "turn.round");
	if (turn.schema !== "qorpera.thread-turn/v1") throw new WireValueError("turn.schema");
	if (thread.threadId !== wake.threadId || round.number !== wake.round)
		throw new WireValueError("turn", "is another one's");
	if (typeof turn.memoryKey !== "string" || !THREAD_MEMORY_KEY.test(turn.memoryKey))
		throw new WireValueError("turn.memoryKey");
	const read: ThreadTurnRead = {
		schema: turn.schema,
		thread: {
			threadId: wake.threadId,
			number: parseInteger(thread.number, "turn.thread.number", 1, 1_000_000),
			name: text(thread.name, "turn.thread.name", THREAD_LIMITS.nameChars),
			goal: text(thread.goal, "turn.thread.goal", THREAD_LIMITS.goalChars),
			sign: maybe(thread.sign, "turn.thread.sign", THREAD_LIMITS.signChars),
		},
		round: { number: wake.round, reason: oneOf(round.reason, THREAD_ROUND_REASONS, "turn.round.reason") },
		left: turn.left === null ? null : parseLeaves(turn.left),
		resumes: maybe(turn.resumes, "turn.resumes", 128),
		resumesFrom: turn.resumesFrom === null ? null : count(turn.resumesFrom, "turn.resumesFrom"),
		notesPath: text(turn.notesPath, "turn.notesPath", 1_000),
		things: list(turn.things, "turn.things", 64).map((item, at) => {
			const label = `turn.things[${at}]`;
			const thing = parseRecord(item, label);
			return {
				surfaceId: parseUuid(thing.surfaceId, `${label}.surfaceId`),
				slug: text(thing.slug, `${label}.slug`, 64),
				title: text(thing.title, `${label}.title`, 200),
				path: maybe(thing.path, `${label}.path`, 1_000),
				unavailable: maybe(thing.unavailable, `${label}.unavailable`, 2_000),
				behindMain: count(thing.behindMain, `${label}.behindMain`),
				stillHolds: maybe(thing.stillHolds, `${label}.stillHolds`, 4_000),
				liveUrl: maybe(thing.liveUrl, `${label}.liveUrl`, 2_000),
			};
		}),
		handIns: list(turn.handIns, "turn.handIns", 100).map((item, at) => {
			const label = `turn.handIns[${at}]`;
			const handIn = parseRecord(item, label);
			return {
				handInId: parseUuid(handIn.handInId, `${label}.handInId`),
				thing: text(handIn.thing, `${label}.thing`, 64),
				state: oneOf(handIn.state, THREAD_HAND_IN_STATES, `${label}.state`),
				title: text(handIn.title, `${label}.title`, THREAD_LIMITS.titleChars),
				says: text(handIn.says, `${label}.says`, THREAD_LIMITS.saysChars),
				lastWord: maybe(handIn.lastWord, `${label}.lastWord`),
			};
		}),
		heardTo: count(turn.heardTo, "turn.heardTo"),
		words: words(turn.words, "turn.words"),
		lately: words(turn.lately, "turn.lately"),
		own: maybe(turn.own, "turn.own"),
		others: list(turn.others, "turn.others", 64).map((item, at) => {
			const label = `turn.others[${at}]`;
			const other = parseRecord(item, label);
			return {
				number: parseInteger(other.number, `${label}.number`, 1, 1_000_000),
				name: text(other.name, `${label}.name`, THREAD_LIMITS.nameChars),
				goal: text(other.goal, `${label}.goal`, THREAD_LIMITS.goalChars),
				doing: maybe(other.doing, `${label}.doing`, THREAD_LIMITS.doingChars),
				showing: list(other.showing, `${label}.showing`, 32).map((says, n) =>
					text(says, `${label}.showing[${n}]`, 500),
				),
				left: maybe(other.left, `${label}.left`, THREAD_LIMITS.leftChars),
			};
		}),
		toProve: maybe(turn.toProve, "turn.toProve"),
		sentLetters: list(turn.sentLetters, "turn.sentLetters", 50).map((item, at) => {
			const label = `turn.sentLetters[${at}]`;
			const letter = parseRecord(item, label);
			return {
				at: text(letter.at, `${label}.at`, 64),
				to: list(letter.to, `${label}.to`, 100).map((to) => text(to, `${label}.to`, 320)),
				subject: text(letter.subject, `${label}.subject`, 1_000),
			};
		}),
		letters: list(turn.letters, "turn.letters", 50).map((item, at) => {
			const label = `turn.letters[${at}]`;
			const letter = parseRecord(item, label);
			return {
				at: text(letter.at, `${label}.at`, 40),
				mailbox: text(letter.mailbox, `${label}.mailbox`, 320),
				from: text(letter.from, `${label}.from`, 400),
				subject: typeof letter.subject === "string" ? letter.subject.slice(0, 300) : "",
			};
		}),
		mailboxes: list(turn.mailboxes, "turn.mailboxes", 50).map((box, at) => text(box, `turn.mailboxes[${at}]`, 320)),
		wishes:
			turn.wishes === undefined
				? []
				: list(turn.wishes, "turn.wishes", 500).map((item, at) => {
						const label = `turn.wishes[${at}]`;
						const wish = parseRecord(item, label);
						if (wish.done !== null && typeof wish.done !== "boolean") throw new WireValueError(`${label}.done`);
						return {
							wish: count(wish.wish, `${label}.wish`),
							thing: text(wish.thing, `${label}.thing`, 64),
							by: text(wish.by, `${label}.by`, 200),
							at: text(wish.at, `${label}.at`, 40),
							says: text(wish.says, `${label}.says`, 2 * THREAD_LIMITS.wishChars),
							done: wish.done,
							did: maybe(wish.did, `${label}.did`, 2 * THREAD_LIMITS.wishDidChars),
							met: wish.met === null ? null : oneOf(wish.met, THREAD_WISH_ANSWERS, `${label}.met`),
							saw: maybe(wish.saw, `${label}.saw`, 2 * THREAD_LIMITS.wishSawChars),
						};
					}),
		wishesBehind:
			turn.wishesBehind === undefined
				? []
				: list(turn.wishesBehind, "turn.wishesBehind", 64).map((item, at) => {
						const label = `turn.wishesBehind[${at}]`;
						const behind = parseRecord(item, label);
						return { thing: text(behind.thing, `${label}.thing`, 64), more: count(behind.more, `${label}.more`) };
					}),
		company: maybe(turn.company, "turn.company"),
		standing:
			turn.standing === undefined
				? []
				: list(turn.standing, "turn.standing", THREAD_LIMITS.standing).map((item, at) => {
						const label = `turn.standing[${at}]`;
						const word = parseRecord(item, label);
						return {
							wordId: parseUuid(word.wordId, `${label}.wordId`),
							says: text(word.says, `${label}.says`, THREAD_LIMITS.wordChars),
							by: text(word.by, `${label}.by`, 200),
							at: text(word.at, `${label}.at`, 40),
						};
					}),
	};
	return { turn: read, memoryKey: turn.memoryKey };
}

function refusedOr<Answer>(
	value: unknown,
	label: string,
	parse: (answer: Record<string, unknown>) => Answer,
): Answer | ThreadRefused {
	const answer = parseRecord(value, label);
	if (!Object.hasOwn(answer, "refused")) return parse(answer);
	return {
		refused: oneOf(answer.refused, THREAD_REFUSALS, `${label}.refused`),
		says: text(answer.says, `${label}.says`, 2_000),
	};
}

function recorded(value: unknown, label: string): { readonly recorded: true } {
	if (parseRecord(value, label).recorded !== true) throw new WireValueError(label);
	return { recorded: true };
}

type AnswerOf<Name extends ThreadTurnCallName> = Promise<ThreadCalls[Name]["answer"]>;

export interface CloudThreadCalls {
	turn(signal: AbortSignal): Promise<ReturnType<typeof parseThreadTurn>>;
	words(heardTo: number, signal: AbortSignal): Promise<ThreadWords>;
	says(lines: readonly ThreadLine[], signal: AbortSignal): Promise<void>;
	asks(key: string, question: SurfaceSessionQuestion, signal: AbortSignal): AnswerOf<"qorpera_thread_asks">;
	tells(key: string, number: number, says: string, signal: AbortSignal): AnswerOf<"qorpera_thread_tells">;
	handsIn(handIn: ThreadHandInAsk, signal: AbortSignal): AnswerOf<"qorpera_thread_hands_in">;
	foundFalse(found: ThreadFoundFalse, signal: AbortSignal): AnswerOf<"qorpera_thread_found_false">;
	leaves(heardTo: number, leaves: ThreadLeaves, signal: AbortSignal): Promise<void>;
}

const AS_THEY_ARE: ReadonlySet<string> = new Set(["key", "p_key", "thing", "headSha", "conversationId", "called"]);

function masked<Value>(value: Value, name = ""): Value {
	if (typeof value === "string") return (AS_THEY_ARE.has(name) ? value : redactCloudWebhookSecrets(value)) as Value;
	if (Array.isArray(value)) return value.map((item) => masked(item)) as Value;
	if (!isRecord(value)) return value;
	return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, masked(item, key)])) as Value;
}

export function cloudThreadCalls(
	control: CloudThreadControl,
	binding: CloudNativeToolBinding,
	wake: ThreadWake,
): CloudThreadCalls {
	const call = <Name extends ThreadTurnCallName>(
		name: Name,
		args: Omit<ThreadCalls[Name]["args"], "p_binding">,
		signal: AbortSignal,
	): Promise<unknown> =>
		cloudToolRequest((checked) => control.call(name, { p_binding: binding, ...masked(args) }, checked), signal);
	return {
		turn: async (signal) => parseThreadTurn(await call("qorpera_thread_turn", {}, signal), wake),
		words: async (heardTo, signal) => {
			const answer = parseRecord(await call("qorpera_thread_words", { p_heard_to: heardTo }, signal), "words");
			return {
				words: words(answer.words, "words.words"),
				stop: answer.stop === null ? null : oneOf(answer.stop, ["paused", "ended"], "words.stop"),
			};
		},
		says: async (lines, signal) => {
			count(parseRecord(await call("qorpera_thread_says", { p_lines: lines }, signal), "says").recorded, "says");
		},
		asks: async (key, question, signal) =>
			refusedOr(
				await call("qorpera_thread_asks", { p_key: key, p_question: question }, signal),
				"asks",
				(answer) => ({ askId: parseUuid(answer.askId, "asks.askId") }),
			),
		tells: async (key, number, says, signal) =>
			refusedOr(
				await call("qorpera_thread_tells", { p_key: key, p_number: number, p_says: says }, signal),
				"tells",
				(answer) => ({ told: text(answer.told, "tells.told", 200) }),
			),
		handsIn: async (handIn, signal) =>
			refusedOr(await call("qorpera_thread_hands_in", { p_hand_in: handIn }, signal), "handsIn", (answer) => {
				if (typeof answer.revises !== "boolean") throw new WireValueError("handsIn.revises");
				return { handInId: parseUuid(answer.handInId, "handsIn.handInId"), revises: answer.revises };
			}),
		foundFalse: async (found, signal) =>
			refusedOr(await call("qorpera_thread_found_false", { p_found: found }, signal), "foundFalse", (answer) =>
				recorded(answer, "foundFalse"),
			),
		leaves: async (heardTo, leaves, signal) => {
			recorded(await call("qorpera_thread_leaves", { p_heard_to: heardTo, p_leaves: leaves }, signal), "leaves");
		},
	};
}
