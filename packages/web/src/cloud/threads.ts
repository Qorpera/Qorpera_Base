import {
	AGREEMENT_EVENTS,
	THREAD_CARRIES,
	THREAD_ENTRY_KINDS,
	THREAD_HAND_IN_STATES,
	THREAD_LETTER_SIGNS,
	THREAD_LIMITS,
	THREAD_NAMES_FROM,
	THREAD_NOW,
	THREAD_STATES,
	THREAD_WISH_ANSWERS,
	THREAD_WISH_STANDS,
	type ThreadCannotOpen,
	type ThreadChange,
	type ThreadEntry,
	type ThreadHandIn,
	type ThreadLetterSign,
	type ThreadList,
	type ThreadLiveGets,
	type ThreadPage,
	type ThreadSpeaker,
	type ThreadSummary,
} from "@qorpera/contracts";
import type { Cloud } from "./client.ts";
import { each, known, maybe, maybeUuid, text, time, words, yes } from "./company-sessions.ts";
import { parseTakenBack } from "./decided.ts";
import { boundedInteger, CloudShapeError, cloudRecord, cloudUuid, oneOf, timestamp } from "./parse.ts";
import { parseTakeBack, parseTakesBack } from "./take-back.ts";

export const THREADS_SCHEMA = "qorpera.threads/v1";
export const THREAD_PAGE_SCHEMA = "qorpera.thread/v1";
const MANY = 1_000_000_000;
const SPEAKERS = ["member", "thread", "agent", "platform"] as const;
const MAY_NOT = ["reader", "another_pays", "ended"] as const;

const spoken = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const count = (value: unknown, label: string) => boundedInteger(value, label, 0, MANY);

function parseSpeaker(value: unknown): ThreadSpeaker {
	const from = cloudRecord(value, "thread speaker");
	return {
		kind: oneOf(from.kind, SPEAKERS, "thread speaker"),
		name: words(from.name, "thread speaker"),
		number: maybe(from.number, (item) => count(item, "thread speaker")),
	};
}

function parseShut(stuck: Record<string, unknown>): ThreadCannotOpen {
	return {
		kind: CANNOT_OPEN.find((kind) => kind === stuck.kind) ?? "unknown",
		...(stuck.saw === undefined || stuck.saw === null ? {} : { saw: words(stuck.saw, "thread preview") }),
		since: timestamp(stuck.since, "thread preview"),
	};
}

export function parseThread(value: unknown): ThreadSummary {
	const input = cloudRecord(value, "thread");
	const nameFrom = known(input.nameFrom, THREAD_NAMES_FROM);
	return {
		threadId: cloudUuid(input.threadId, "thread"),
		number: count(input.number, "thread"),
		name: words(input.name, "thread name"),
		...(nameFrom ? { nameFrom } : {}),
		goal: words(input.goal, "thread goal"),
		sign: text(input.sign, "thread sign"),
		state: oneOf(input.state, THREAD_STATES, "thread state"),
		now: oneOf(input.now, THREAD_NOW, "thread now"),
		nowWhy: text(input.nowWhy, "thread now"),
		whyCode: text(input.whyCode ?? null, "thread now"),
		whyOwn: text(input.whyOwn ?? null, "thread now"),
		waits: each(input.waits ?? [], "thread waits", (item) => {
			const wait = cloudRecord(item, "thread waits");
			return {
				handInId: cloudUuid(wait.handInId, "thread waits"),
				title: words(wait.title, "thread waits"),
				before: count(wait.before, "thread waits"),
				since: timestamp(wait.since, "thread waits"),
			};
		}),
		...given("cannotOpen", input.cannotOpen, (list) =>
			each(list, "thread preview", (item) => {
				const shut = cloudRecord(item, "thread preview");
				return {
					...parseShut(shut),
					handInId: cloudUuid(shut.handInId, "thread preview"),
					title: words(shut.title, "thread preview"),
				};
			}),
		),
		asks: maybe(input.asks ?? null, (item) => {
			const ask = cloudRecord(item, "thread question");
			return {
				askId: cloudUuid(ask.askId, "thread question"),
				says: words(ask.says, "thread question"),
				at: timestamp(ask.at, "thread question"),
			};
		}),
		doing: text(input.doing, "thread doing"),
		round: count(input.round, "thread round"),
		carries: oneOf(input.carries, THREAD_CARRIES, "thread memory"),
		restsUntil: time(input.restsUntil, "thread rest"),
		needsYou: count(input.needsYou, "thread needs"),
		...(input.wordOf === undefined
			? {}
			: {
					wordOf: maybe(input.wordOf, (item) => {
						const word = cloudRecord(item, "thread word");
						return {
							you: yes(word.you, "thread word"),
							name: typeof word.name === "string" ? word.name.trim() : "",
						};
					}),
				}),
		startedBy: words(input.startedBy, "thread start"),
		changedAt: timestamp(input.changedAt, "thread change"),
	};
}

export interface SecretNotReleased {
	readonly name: string;
	readonly changed: boolean;
}

export type ThreadsRead = ThreadList & { readonly secretsNotReleased?: readonly SecretNotReleased[] };

export function parseThreads(value: unknown): ThreadsRead {
	const input = cloudRecord(value, "threads");
	if (input.schema !== THREADS_SCHEMA) throw new CloudShapeError("threads");
	const places = cloudRecord(input.places, "thread places");
	return {
		schema: THREADS_SCHEMA,
		on: yes(input.on, "threads"),
		agreementsNeedYou: count(input.agreementsNeedYou ?? 0, "threads"),
		mayStart: yes(input.mayStart, "threads"),
		places: {
			places: maybe(places.places, (item) => count(item, "thread places")),
			atWork: count(places.atWork, "thread places"),
			waiting: count(places.waiting, "thread places"),
		},
		threads: each(input.threads, "threads", parseThread),
		...(input.secretsNotReleased === undefined
			? {}
			: {
					secretsNotReleased: each(input.secretsNotReleased, "threads", (item) => {
						const secret = cloudRecord(item, "threads");
						return { name: words(secret.name, "threads"), changed: secret.changed === true };
					}),
				}),
	};
}

const LETTER_OF_ANOTHER = ["on_its_way", "sent", "maybe_sent"] as const;

function parseLetterSign(value: unknown): ThreadLetterSign | null {
	try {
		const letter = cloudRecord(value, "thread letter");
		const kind = known(letter.kind, THREAD_LETTER_SIGNS);
		if (!kind) return null;
		return {
			kind,
			letterId: cloudUuid(letter.letterId, "thread letter"),
			to: each(letter.to, "thread letter", (one) => words(one, "thread letter")),
			subject: maybe(letter.subject ?? null, (said) => words(said, "thread letter")),
			word: maybe(letter.word ?? null, (said) => words(said, "thread letter")),
			...(kind === "others"
				? {
						others: each(letter.others ?? [], "thread letter", (item) => {
							const other = cloudRecord(item, "thread letter");
							return {
								by: words(other.by, "thread letter"),
								byUserId: maybeUuid(other.byUserId ?? null, "thread letter"),
								to: words(other.to, "thread letter"),
								at: timestamp(other.at, "thread letter"),
								subject: words(other.subject, "thread letter"),
								state: oneOf(other.state, LETTER_OF_ANOTHER, "thread letter"),
							};
						}),
					}
				: {}),
		};
	} catch (error) {
		if (error instanceof CloudShapeError) return null;
		throw error;
	}
}

export function parseThreadEntry(value: unknown): ThreadEntry {
	const input = cloudRecord(value, "thread entry");
	return {
		seq: count(input.seq, "thread entry"),
		at: timestamp(input.at, "thread entry"),
		round: maybe(input.round, (item) => count(item, "thread entry")),
		kind: oneOf(input.kind, THREAD_ENTRY_KINDS, "thread entry"),
		from: parseSpeaker(input.from),
		says: spoken(input.says),
		handInId: maybe(input.handInId, (item) => cloudUuid(item, "thread entry")),
		withdraws: maybe(input.withdraws ?? null, (item) => count(item, "thread entry")),
		agreement:
			maybe(input.agreement ?? null, (item) => {
				const agreement = cloudRecord(item, "thread entry");
				const kind = known(agreement.kind, AGREEMENT_EVENTS);
				return (
					kind && {
						agreementId: cloudUuid(agreement.agreementId, "thread entry"),
						number: count(agreement.number, "thread entry"),
						kind,
					}
				);
			}) ?? null,
		standing: maybe(input.standing ?? null, (item) => {
			const standing = cloudRecord(item, "thread entry");
			return { wordId: cloudUuid(standing.wordId, "thread entry"), over: yes(standing.over, "thread entry") };
		}),
		question: maybe(input.question, (item) => {
			const question = cloudRecord(item, "thread question");
			return {
				askId: cloudUuid(question.askId, "thread question"),
				options: each(question.options, "thread question", (option) => words(option, "thread question")),
				answeredBy: maybe(question.answeredBy, (seq) => count(seq, "thread question")),
			};
		}),
		// WHY: null is a sign this page cannot read, and a line without one has no letter at all. Only the second may still go by its sentence.
		...(input.letter === undefined || input.letter === null ? {} : { letter: parseLetterSign(input.letter) }),
		about: maybe(input.about ?? null, (item) => {
			const about = cloudRecord(item, "thread entry");
			return { title: words(about.title, "thread entry"), saw: spoken(about.saw) };
		}),
		found: maybe(input.found ?? null, (item) => {
			const found = cloudRecord(item, "thread finding");
			return {
				says: words(found.says, "thread finding"),
				part: words(found.part, "thread finding"),
				saw: words(found.saw, "thread finding"),
				looked: maybe(found.looked, (seen) => {
					const looked = cloudRecord(seen, "thread finding");
					return { same: yes(looked.same, "thread finding"), saw: spoken(looked.saw) };
				}),
			};
		}),
	};
}

// WHY: a key that cannot be read whole is still a key the live page gets, so it is never left out of the list.
function keyRead(value: unknown): ThreadLiveGets["secrets"][number] {
	const secret = value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
	const by = secret.by !== null && typeof secret.by === "object" ? (secret.by as Record<string, unknown>) : {};
	const name = typeof secret.name === "string" && secret.name.trim() ? secret.name : "?";
	const giver = typeof by.name === "string" ? by.name : "";
	return {
		name,
		by: by.kind === "agent" || by.kind === "session" ? { kind: by.kind } : { kind: "member", name: giver },
	};
}

function given<Name extends string, Value>(
	name: Name,
	value: unknown,
	read: (value: unknown) => Value,
): { readonly [Key in Name]?: Value } {
	return value === undefined || value === null ? {} : ({ [name]: read(value) } as { readonly [Key in Name]: Value });
}

const CANNOT_OPEN = ["does_not_start", "no_hours", "no_machine", "our_upload", "our_server", "unknown"] as const;

function parseHandIn(value: unknown): ThreadHandIn {
	const input = cloudRecord(value, "thread result");
	const thing = cloudRecord(input.thing, "thread thing");
	return {
		handInId: cloudUuid(input.handInId, "thread result"),
		thing: {
			surfaceId: cloudUuid(thing.surfaceId, "thread thing"),
			slug: words(thing.slug, "thread thing"),
			title: words(thing.title, "thread thing"),
		},
		sessionId: maybe(input.sessionId, (item) => cloudUuid(item, "thread result")),
		changeId: maybe(input.changeId, (item) => cloudUuid(item, "thread result")),
		round: count(input.round, "thread result"),
		state: oneOf(input.state, THREAD_HAND_IN_STATES, "thread result"),
		title: words(input.title, "thread result"),
		summary: spoken(input.summary),
		says: spoken(input.says),
		holds: each(input.holds ?? [], "thread result", (item) => {
			const held = cloudRecord(item, "thread result");
			return {
				headSha: text(held.headSha, "thread result"),
				title: words(held.title, "thread result"),
				saw: held.saw === null ? null : spoken(held.saw),
				at: timestamp(held.at, "thread result"),
			};
		}),
		tried: maybe(input.tried, (item) => {
			const tried = cloudRecord(item, "thread trial");
			return { worked: yes(tried.worked, "thread trial"), saw: spoken(tried.saw) };
		}),
		mayDecide: yes(input.mayDecide, "thread result"),
		takeBack: parseTakeBack(input.takeBack),
		takesBack: parseTakesBack(input.takesBack),
		answered: maybe(input.answered ?? null, (item) => {
			const answered = cloudRecord(item, "thread answer");
			const takenBack = parseTakenBack(answered.takenBack);
			return {
				yes: yes(answered.yes, "thread answer"),
				byUserId: maybeUuid(answered.byUserId, "thread answer"),
				at: time(answered.at, "thread answer"),
				...(takenBack ? { takenBack } : {}),
			};
		}),
		wishes: each(input.wishes ?? [], "thread wish", (item) => {
			const wish = cloudRecord(item, "thread wish");
			return {
				wish: count(wish.wish, "thread wish"),
				by: words(wish.by, "thread wish"),
				at: timestamp(wish.at, "thread wish"),
				says: words(wish.says, "thread wish"),
				done: maybe(wish.done, (done) => yes(done, "thread wish")),
				did: text(wish.did, "thread wish"),
				met: known(wish.met, THREAD_WISH_ANSWERS) ?? null,
				saw: text(wish.saw, "thread wish"),
				stands: known(wish.stands, THREAD_WISH_STANDS) ?? "in",
				mayWithdraw: wish.mayWithdraw === true,
			};
		}),
		askedAt: timestamp(input.askedAt, "thread result"),
		changedAt: timestamp(input.changedAt, "thread result"),
		...given("previewWithout", input.previewWithout, (item) =>
			each(item, "thread preview", (name) => words(name, "thread preview")),
		),
		...given("previewWithoutDatabase", input.previewWithoutDatabase, (item) => words(item, "thread preview")),
		...given("cannotOpen", input.cannotOpen, (item) => parseShut(cloudRecord(item, "thread preview"))),
		...given("liveGets", input.liveGets, (item) => {
			const gets = cloudRecord(item, "thread keys");
			return {
				secrets: each(gets.secrets, "thread keys", keyRead),
				sameAsLastYes: yes(gets.sameAsLastYes, "thread keys"),
			};
		}),
		...given("untried", input.untried, (item) => {
			const untried = cloudRecord(item, "thread trial");
			return {
				parts: each(untried.parts, "thread trial", (one) => {
					const part = cloudRecord(one, "thread trial");
					return { part: words(part.part, "thread trial"), needs: words(part.needs, "thread trial") };
				}),
				saw: spoken(untried.saw),
			};
		}),
	};
}

export function parseThreadPage(value: unknown): ThreadPage {
	const input = cloudRecord(value, "thread page");
	if (input.schema !== THREAD_PAGE_SCHEMA) throw new CloudShapeError("thread page");
	return {
		schema: THREAD_PAGE_SCHEMA,
		thread: parseThread(input.thread),
		entries: each(input.entries, "thread page", parseThreadEntry).sort((a, b) => a.seq - b.seq),
		before: maybe(input.before, (item) => count(item, "thread page")),
		handIns: each(input.handIns, "thread page", parseHandIn),
		mayWrite: yes(input.mayWrite, "thread page"),
		mayNotWrite: known(input.mayNotWrite, MAY_NOT) ?? null,
		heardTo: count(input.heardTo, "thread page"),
	};
}

export interface ThingThread {
	readonly threadId: string;
	readonly sessionIds: readonly string[];
}

export function parseThingThreads(value: unknown): readonly ThingThread[] {
	return each(cloudRecord(value, "threads of a thing").threads, "threads of a thing", (item) => {
		const input = cloudRecord(item, "threads of a thing");
		return {
			threadId: cloudUuid(input.threadId, "threads of a thing"),
			sessionIds: each(input.sessionIds, "threads of a thing", (id) => cloudUuid(id, "threads of a thing")),
		};
	});
}

export interface ThreadsClient {
	list(signal?: AbortSignal): Promise<ThreadsRead>;
	page(threadId: string, before: number | undefined, limit: number, signal?: AbortSignal): Promise<ThreadPage>;
	start(clientId: string, goal: string): Promise<ThreadSummary>;
	write(
		threadId: string,
		clientId: string,
		says: string,
		to: { readonly answers?: string; readonly handInId?: string },
	): Promise<ThreadEntry>;
	change(threadId: string, change: ThreadChange): Promise<ThreadSummary>;
	withdraw(threadId: string, wish: number): Promise<ThreadEntry>;
	ofThing(surfaceId: string, signal?: AbortSignal): Promise<readonly ThingThread[]>;
	refuse(
		handInId: string,
		shown: Readonly<Record<string, string | null>>,
		mayComeBack: readonly string[],
		why?: string,
	): Promise<void>;
}

export function createWebThreads(cloud: Cloud, profileId: string): ThreadsClient {
	return {
		list: async (signal) =>
			parseThreads(await cloud.rpc("qorpera_read_threads", { p_profile_id: profileId }, signal)),
		page: async (threadId, before, limit, signal) =>
			parseThreadPage(
				await cloud.rpc(
					"qorpera_read_thread",
					{
						p_thread_id: threadId,
						p_limit: Math.min(limit, THREAD_LIMITS.pageEntries),
						...(before === undefined ? {} : { p_before: before }),
					},
					signal,
				),
			),
		start: async (clientId, goal) =>
			parseThread(
				await cloud.rpc("qorpera_start_thread", { p_profile_id: profileId, p_client_id: clientId, p_goal: goal }),
			),
		write: async (threadId, clientId, says, to) =>
			parseThreadEntry(
				await cloud.rpc("qorpera_write_in_thread", {
					p_thread_id: threadId,
					p_client_id: clientId,
					p_says: says,
					...(to.answers ? { p_answers: to.answers } : {}),
					...(to.handInId ? { p_hand_in_id: to.handInId } : {}),
				}),
			),
		change: async (threadId, change) =>
			parseThread(await cloud.rpc("qorpera_change_thread", { p_thread_id: threadId, p_change: change })),
		withdraw: async (threadId, wish) =>
			parseThreadEntry(await cloud.rpc("qorpera_withdraw_wish", { p_thread_id: threadId, p_wish: wish })),
		refuse: async (handInId, shown, mayComeBack, why) => {
			await cloud.rpc("qorpera_refuse_hand_in", {
				p_hand_in_id: handInId,
				p_shown: shown,
				p_may_come_back: mayComeBack,
				...(why ? { p_reason: why } : {}),
			});
		},
		ofThing: async (surfaceId, signal) =>
			parseThingThreads(await cloud.rpc("qorpera_read_thing_threads", { p_surface_id: surfaceId }, signal)),
	};
}
