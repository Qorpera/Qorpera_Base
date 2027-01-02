import {
	AGREEMENT_EVENTS,
	AGREEMENT_STATES,
	isRecord,
	type JsonValue,
	parseBoundedText,
	parseInteger,
	parseRecord,
	parseUuid,
	type SurfaceSessionQuestion,
	THREAD_GOAL_CALLS,
	THREAD_HAND_IN_STATES,
	THREAD_LETTER_RESENDS,
	THREAD_LIMITS,
	THREAD_MEMORY_KEY,
	THREAD_NAMES_FROM,
	THREAD_REFUSALS,
	THREAD_ROUND_REASONS,
	THREAD_SENT_LETTER_STATES,
	THREAD_WISH_ANSWERS,
	type ThreadAgreement,
	type ThreadAgreementAnswer,
	type ThreadAgreementAsk,
	type ThreadCallName,
	type ThreadCalls,
	type ThreadFoundFalse,
	type ThreadHandInAsk,
	type ThreadLeaves,
	type ThreadLetter,
	type ThreadLetterHeld,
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

export type ThreadVision = { readonly text: string; readonly characters: number } | "none" | "unread";

export type ThreadTurnRead = Omit<ThreadTurn, "memoryKey" | "agreements" | "letters"> & {
	readonly agreements: readonly ThreadAgreement[] | null;
	readonly vision?: ThreadVision;
	readonly letters: readonly (Omit<ThreadLetter, "letterId" | "from" | "subject"> & {
		readonly letterId: string | null;
		readonly from: string | null;
		readonly subject: string | null;
		readonly hasIt?: { readonly agent: string; readonly routine: string } | null;
	})[];
};

const OTHERS_LETTER_STATES = ["waits", "allowed", "on_its_way", "sent", "maybe_sent"] as const;

function whoHasIt(value: unknown, label: string): { readonly agent: string; readonly routine: string } {
	const who = parseRecord(value, label);
	return { agent: text(who.agent, `${label}.agent`, 400), routine: text(who.routine, `${label}.routine`, 400) };
}

function parseAgreement(value: unknown, label: string): ThreadAgreement {
	const agreement = parseRecord(value, label);
	const outside = parseRecord(agreement.with, `${label}.with`);
	const last = agreement.lastWord === null ? null : parseRecord(agreement.lastWord, `${label}.lastWord`);
	if (typeof agreement.mayPromise !== "boolean") throw new WireValueError(`${label}.mayPromise`);
	return {
		agreement: count(agreement.agreement, `${label}.agreement`),
		version: count(agreement.version, `${label}.version`),
		state: oneOf(agreement.state, AGREEMENT_STATES, `${label}.state`),
		what: text(agreement.what, `${label}.what`, 2 * THREAD_LIMITS.agreementWhatChars),
		where: maybe(agreement.where, `${label}.where`, 2 * THREAD_LIMITS.agreementWhereChars),
		day: maybe(agreement.day, `${label}.day`, 10),
		time: maybe(agreement.time, `${label}.time`, 8),
		zone: text(agreement.zone, `${label}.zone`, 64),
		with: {
			name: text(outside.name, `${label}.with.name`, 2 * THREAD_LIMITS.agreementNameChars),
			reach: maybe(outside.reach, `${label}.with.reach`, 2 * THREAD_LIMITS.agreementReachChars),
		},
		for: maybe(agreement.for, `${label}.for`, 200),
		takenBy: maybe(agreement.takenBy, `${label}.takenBy`, 200),
		mayPromise: agreement.mayPromise,
		lastWord: last && {
			kind: oneOf(last.kind, AGREEMENT_EVENTS, `${label}.lastWord.kind`),
			by: text(last.by, `${label}.lastWord.by`, 200),
			says: maybe(last.says, `${label}.lastWord.says`, 2 * THREAD_LIMITS.agreementWordChars),
			at: text(last.at, `${label}.lastWord.at`, 40),
		},
	};
}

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
			...(thread.nameFrom === undefined
				? {}
				: { nameFrom: oneOf(thread.nameFrom, THREAD_NAMES_FROM, "turn.thread.nameFrom") }),
			...(typeof thread.nameWanted === "boolean" ? { nameWanted: thread.nameWanted } : {}),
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
				...(handIn.previewWithout === undefined
					? {}
					: {
							previewWithout: list(handIn.previewWithout, `${label}.previewWithout`, 256).map((name, nth) =>
								text(name, `${label}.previewWithout[${nth}]`, 64),
							),
						}),
				...(handIn.previewWithoutDatabase === undefined
					? {}
					: {
							previewWithoutDatabase: text(handIn.previewWithoutDatabase, `${label}.previewWithoutDatabase`, 63),
						}),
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
		...(turn.approved === undefined
			? {}
			: {
					approved: list(turn.approved, "turn.approved", 50).map((item, at) => {
						const label = `turn.approved[${at}]`;
						const call = parseRecord(item, label);
						return {
							tool: text(call.tool, `${label}.tool`, 200),
							title: text(call.title, `${label}.title`, 2_000),
							arguments: text(call.arguments, `${label}.arguments`, 65_536),
							by: text(call.by, `${label}.by`, 200),
							at: text(call.at, `${label}.at`, 64),
							...(call.until === undefined ? {} : { until: text(call.until, `${label}.until`, 64) }),
						};
					}),
				}),
		sentLetters: list(turn.sentLetters, "turn.sentLetters", 50).map((item, at) => {
			const label = `turn.sentLetters[${at}]`;
			const letter = parseRecord(item, label);
			return {
				at: text(letter.at, `${label}.at`, 64),
				to: list(letter.to, `${label}.to`, 100).map((to) => text(to, `${label}.to`, 320)),
				subject: text(letter.subject, `${label}.subject`, 1_000),
				...(letter.state === undefined
					? {}
					: { state: oneOf(letter.state, THREAD_SENT_LETTER_STATES, `${label}.state`) }),
				...(letter.wordsBy === undefined ? {} : { wordsBy: text(letter.wordsBy, `${label}.wordsBy`, 200) }),
				...(letter.resend === undefined
					? {}
					: { resend: oneOf(letter.resend, THREAD_LETTER_RESENDS, `${label}.resend`) }),
			};
		}),
		letters: list(turn.letters, "turn.letters", 50).map((item, at) => {
			const label = `turn.letters[${at}]`;
			const letter = parseRecord(item, label);
			return {
				letterId: letter.letterId === undefined ? null : parseUuid(letter.letterId, `${label}.letterId`),
				at: text(letter.at, `${label}.at`, 40),
				mailbox: text(letter.mailbox, `${label}.mailbox`, 320),
				from: maybe(letter.from, `${label}.from`, 400),
				subject: typeof letter.subject === "string" ? letter.subject.slice(0, 300) : null,
				...(letter.hasIt === undefined
					? {}
					: { hasIt: letter.hasIt === null ? null : whoHasIt(letter.hasIt, `${label}.hasIt`) }),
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
		agreements:
			turn.agreements === undefined
				? null
				: list(turn.agreements, "turn.agreements", 500).map((item, at) =>
						parseAgreement(item, `turn.agreements[${at}]`),
					),
		people:
			turn.people === undefined
				? []
				: list(turn.people, "turn.people", 200).map((name, at) => text(name, `turn.people[${at}]`, 200)),
		mails: turn.mails === true,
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
	namesItself(name: string, signal: AbortSignal): AnswerOf<"qorpera_thread_names_itself">;
	agrees(agreement: ThreadAgreementAsk, signal: AbortSignal): Promise<ThreadAgreementAnswer | ThreadRefused>;
	asksOfLetter(request: JsonValue, signal: AbortSignal): Promise<ThreadLetterHeld>;
	leaves(heardTo: number, leaves: ThreadLeaves, signal: AbortSignal): Promise<void>;
}

const AS_THEY_ARE: ReadonlySet<string> = new Set([
	"key",
	"letter",
	"p_key",
	"thing",
	"headSha",
	"conversationId",
	"called",
]);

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
		namesItself: async (name, signal) =>
			refusedOr(await call("qorpera_thread_names_itself", { p_name: name }, signal), "namesItself", (answer) => ({
				name: text(answer.name, "namesItself.name", THREAD_LIMITS.ownNameChars),
			})),
		agrees: async (agreement, signal) =>
			refusedOr(await call("qorpera_thread_agrees", { p_agreement: agreement }, signal), "agrees", (answer) => {
				if (typeof answer.mayPromise !== "boolean") throw new WireValueError("agrees.mayPromise");
				return {
					agreement: count(answer.agreement, "agrees.agreement"),
					agreementId: parseUuid(answer.agreementId, "agrees.agreementId"),
					version: count(answer.version, "agrees.version"),
					mayPromise: answer.mayPromise,
					says: text(answer.says, "agrees.says", 2_000),
				};
			}),
		// WHY: not masked like the other calls, because the database compares these arguments with those of the letter that is sent.
		asksOfLetter: async (request, signal) => {
			const asked = parseRecord(
				await cloudToolRequest(
					(checked) =>
						control.call("qorpera_thread_letter_asks", { p_binding: binding, p_request: request }, checked),
					signal,
				),
				"letter",
			);
			if (asked.schema !== "qorpera.thread-letter/v1" || typeof asked.held !== "boolean")
				throw new WireValueError("letter.schema");
			return {
				schema: asked.schema,
				held: asked.held,
				says: asked.held ? text(asked.says, "letter.says", 4_000) : null,
				others: list(asked.others, "letter.others", 50).map((item, at) => {
					const label = `letter.others[${at}]`;
					const other = parseRecord(item, label);
					return {
						by: text(other.by, `${label}.by`, 200),
						at: text(other.at, `${label}.at`, 64),
						to: text(other.to, `${label}.to`, 320),
						subject: text(other.subject, `${label}.subject`, 1_000),
						says: parseBoundedText(other.says, `${label}.says`, 20_000, 0),
						state: oneOf(other.state, OTHERS_LETTER_STATES, `${label}.state`),
					};
				}),
			};
		},
		leaves: async (heardTo, leaves, signal) => {
			recorded(await call("qorpera_thread_leaves", { p_heard_to: heardTo, p_leaves: leaves }, signal), "leaves");
		},
	};
}
