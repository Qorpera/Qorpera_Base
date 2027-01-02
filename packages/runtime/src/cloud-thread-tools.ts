import { createHash } from "node:crypto";
import {
	type JsonValue,
	parseBoundedText,
	parseClosedRecord,
	parseInteger,
	parseRecord,
	parseUuid,
	THREAD_GOAL_CALLS,
	THREAD_LIMITS,
	type ThreadAgreementAsk,
	type ThreadFoundFalse,
	type ThreadGoalCall,
	type ThreadHandInAsk,
	type ThreadRefused,
	type ThreadThing,
	type ThreadTool,
} from "@qorpera/contracts";
import type { PageCheckReport } from "./cloud-coding-page-check.ts";
import {
	type CloudNativeTool,
	CloudToolArgumentRefusal,
	type CloudToolContent,
	type CloudToolContext,
	CloudToolRefusal,
	redactCloudWebhookSecrets,
} from "./cloud-native-tool-boundary.ts";
import type { CloudThreadCalls, ThreadTurnRead } from "./cloud-thread-calls.ts";
import { threadReads } from "./cloud-thread-words.ts";

export interface ThreadGoalWords {
	sign: string | null;
	called: ThreadGoalCall | null;
	calledWhy: string | null;
}

const said = (value: string): CloudToolContent => ({ kind: "text", value });
const line = (maxLength: number, description: string) => ({ type: "string", minLength: 1, maxLength, description });
const keyOf = (name: string, ...of: readonly JsonValue[]): string =>
	`${name}-${createHash("sha256").update(JSON.stringify(of)).digest("hex").slice(0, 32)}`;

function taken<Answer extends object>(answer: Answer | ThreadRefused): Answer {
	if ("refused" in answer) throw new CloudToolRefusal(answer.says);
	return answer;
}

function threadTool(options: {
	readonly name: ThreadTool;
	readonly description: string;
	readonly required: readonly string[];
	readonly properties: Record<string, JsonValue>;
	readonly parse: (input: Record<string, unknown>) => Record<string, JsonValue>;
	readonly execute: (input: Record<string, JsonValue>, context: CloudToolContext) => Promise<CloudToolContent>;
}): CloudNativeTool {
	const { name, properties } = options;
	const parseArguments = (value: JsonValue): JsonValue => {
		try {
			return options.parse(parseClosedRecord(value, name, [], Object.keys(properties)));
		} catch (error) {
			throw new CloudToolArgumentRefusal(error instanceof Error ? error.message : `${name} is invalid`);
		}
	};
	return {
		name,
		source: "worker",
		description: options.description,
		inputSchema: { type: "object", additionalProperties: false, required: [...options.required], properties },
		parseArguments,
		execute: (value, context) => options.execute(parseArguments(value) as Record<string, JsonValue>, context),
	};
}

function pageWords(report: PageCheckReport): string | null {
	if (report.state === "uncommitted")
		return [
			"Not handed in yet. These files lie in its folder and were never committed, so nobody else would get them:",
			...report.files.map((file) => `- ${file}`),
			...(report.more > 0 ? [`- and ${report.more} more`] : []),
			"Commit what belongs to it, leave out what does not, and hand in again.",
		].join("\n");
	if (report.state !== "opened" || report.faults.length === 0) return null;
	return [
		"Not handed in yet. It was opened in a browser, wide and on a phone, and this is wrong:",
		...report.faults.map((fault) => `- ${fault.text} (${fault.pages.join(", ")})`),
		"Mend what is yours to mend, commit, and hand in again. You are told this once.",
	].join("\n");
}

function pageRemark(report: PageCheckReport): string {
	if (report.state === "opened")
		return report.faults.length > 0
			? `Still seen when it was opened: ${report.faults.map((fault) => fault.text).join(" ")}`
			: "";
	if (report.state === "uncommitted") return "Some files in its folder were never committed.";
	return "Qorpera could not open it on this machine, so only its maker has seen it.";
}

export const AGREEMENT_TOOL = "agreement";
const SAID_BY = ["you", "outside"] as const;

const AGREEMENT_DESCRIPTION = [
	"Put before the people here what one of them has to do, bring, decide or turn up for because of somebody outside: what, where, when and with whom. Make it at once when somebody outside asks for such a thing or says yes to it. It stands until somebody here has seen it, also when you have stopped.",
	"For those outside it is an offer until the answer here says that you may promise. Until then say to them that you will ask and come back to them.",
	"To change one, give its number and every detail anew. To call one off, give its number and `cancelled`. What somebody here says to it, they say themselves, never you.",
].join("\n");

// WHY: what a letter agrees on binds a person here, so letters go out only from a thread that can tell that person, and
// only while the platform tells people here of an agreement by mail.
export function threadWritesOutside(
	own: readonly Pick<CloudNativeTool, "name">[],
	turn: Pick<ThreadTurnRead, "mails">,
): boolean {
	return turn.mails && own.some(({ name }) => name === AGREEMENT_TOOL);
}

export const HAND_IN_DESCRIPTION = [
	"Hand in what you have finished in one of the company's things: a commit on your own copy. Hand in each thing by itself. You can hand in several, and go on working afterwards.",
	"Handing in says: I have seen every part of this hold, myself, on the real thing. If one part is false, all of it is false. Leave out of the sentence what you have not seen.",
	"It is looked at when you stop. Then somebody who knows nothing of it tries what you say is true now, and after that a person can say yes. Handing in the same thing again replaces what is not in yet, also while it waits for a yes. It always holds everything your copy has beyond main.",
	'A thing that has to be built says how in `.qorpera/checks.json`, such as {"preview":{"run":"npm ci && npm run build","folder":"dist"}}. A plain page needs nothing. Look at it yourself first, wide and on a phone.',
].join("\n");

const READ_CHARS = 8_000;

function parseWishes(value: unknown): { wish: number; done: boolean; did: string }[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.length > THREAD_LIMITS.wishes)
		throw new Error(`wishes holds at most ${THREAD_LIMITS.wishes}`);
	const answers = value.map((item, at) => {
		const answer = parseRecord(item, `wishes[${at}]`);
		if (typeof answer.done !== "boolean") throw new Error("done is true or false for each wish");
		return {
			wish: parseInteger(answer.wish, "wish", 0, 1_000_000_000),
			done: answer.done,
			did: parseBoundedText(answer.did, "did", THREAD_LIMITS.wishDidChars).trim(),
		};
	});
	if (new Set(answers.map(({ wish }) => wish)).size < answers.length) throw new Error("Name each wish once");
	return answers;
}

export function createThreadTools(options: {
	readonly turn: ThreadTurnRead;
	readonly calls: CloudThreadCalls;
	readonly goal: ThreadGoalWords;
	readonly look: (thing: ThreadThing, headSha: string, context: CloudToolContext) => Promise<PageCheckReport | null>;
}): CloudNativeTool[] {
	const { turn, calls, goal } = options;
	const round = turn.round.number;
	const things = turn.things.filter((thing) => thing.path !== null);
	const told = new Map<string, { readonly headSha: string; readonly report: PageCheckReport }>();
	let tells = 0;
	const slugOf = (value: unknown): string => {
		const thing = things.find((candidate) => candidate.slug === value);
		if (!thing) throw new Error(`thing is one of: ${things.map((candidate) => candidate.slug).join(", ")}`);
		return thing.slug;
	};

	const handIn = threadTool({
		name: "hand_in",
		description: HAND_IN_DESCRIPTION,
		required: ["thing", "commit", "title", "summary", "trueNow", "tryIt"],
		properties: {
			thing: { type: "string", enum: things.map((thing) => thing.slug) },
			commit: { type: "string", pattern: "^[0-9a-f]{40}$", description: "git rev-parse HEAD in your copy." },
			title: line(THREAD_LIMITS.titleChars, "What it is, in a few plain words."),
			summary: line(THREAD_LIMITS.summaryChars, "What is different now, for a person who reads no code."),
			trueNow: line(THREAD_LIMITS.saysChars, "One sentence that was not true before and can be tried."),
			tryIt: line(THREAD_LIMITS.shownWhenChars, "What somebody does, and sees, when it is true."),
			wishes: {
				type: "array",
				maxItems: THREAD_LIMITS.wishes,
				description: "What people asked for on this thing's card, each by its number.",
				items: {
					type: "object",
					additionalProperties: false,
					required: ["wish", "done", "did"],
					properties: {
						wish: { type: "integer", minimum: 0, description: "Its number." },
						done: { type: "boolean", description: "true: it is so now. false: you did not do it." },
						did: line(
							THREAD_LIMITS.wishDidChars,
							"One sentence: what you changed because of it, or why you did not.",
						),
					},
				},
			},
		},
		parse: (input) => {
			if (typeof input.commit !== "string" || !/^[0-9a-f]{40}$/.test(input.commit))
				throw new Error("commit is the whole commit, 40 characters");
			return {
				thing: slugOf(input.thing),
				commit: input.commit,
				title: parseBoundedText(input.title, "title", THREAD_LIMITS.titleChars).trim(),
				summary: parseBoundedText(input.summary, "summary", THREAD_LIMITS.summaryChars).trim(),
				trueNow: parseBoundedText(input.trueNow, "trueNow", THREAD_LIMITS.saysChars).trim(),
				tryIt: parseBoundedText(input.tryIt, "tryIt", THREAD_LIMITS.shownWhenChars).trim(),
				wishes: parseWishes(input.wishes),
			};
		},
		execute: async (input, context) => {
			const thing = things.find((candidate) => candidate.slug === input.thing)!;
			const headSha = input.commit as string;
			const before = told.get(thing.slug);
			const report =
				before?.headSha === headSha && before.report.state === "opened"
					? before.report
					: await options.look(thing, headSha, context);
			const wrong = report && !before ? pageWords(report) : null;
			if (report && wrong) {
				told.set(thing.slug, { headSha, report });
				return said(wrong);
			}
			const remark = report ? pageRemark(report) : "";
			const room = THREAD_LIMITS.summaryChars - (remark ? remark.length + 2 : 0);
			const summary = [redactCloudWebhookSecrets(input.summary as string).slice(0, Math.max(0, room)), remark]
				.filter(Boolean)
				.join("\n\n");
			const answer = taken(
				await calls.handsIn(
					{
						key: keyOf("hand-in", context.callId),
						thing: thing.slug,
						headSha,
						title: input.title as string,
						summary: summary.slice(0, THREAD_LIMITS.summaryChars),
						says: input.trueNow as string,
						shownWhen: input.tryIt as string,
						wishes: input.wishes as unknown as NonNullable<ThreadHandInAsk["wishes"]>,
					},
					context.signal,
				),
			);
			told.delete(thing.slug);
			return said(
				answer.revises
					? `Handed in. It replaces what you had handed in for ${thing.title} before.`
					: `Handed in for ${thing.title}. You hear here what comes of it.`,
			);
		},
	});

	const ask = threadTool({
		name: "ask_member",
		description:
			"Ask the people of the company one thing that only they can decide or know: money, a promise, a taste that is theirs, a fact nobody has written down. Prepare it so far that a short answer is enough. The answer comes to you here. Do not wait for it: go on with something else, or stop.",
		required: ["question"],
		properties: {
			question: line(THREAD_LIMITS.questionChars, "The question, with what they need to know to answer it."),
			answers: {
				type: "array",
				maxItems: THREAD_LIMITS.options,
				items: { type: "string", minLength: 1, maxLength: THREAD_LIMITS.optionChars },
				description: "Short answers to choose from, when there are natural ones, in the language of the question.",
			},
		},
		parse: (input) => {
			const answers = input.answers ?? [];
			if (!Array.isArray(answers) || answers.length > THREAD_LIMITS.options)
				throw new Error(`answers holds at most ${THREAD_LIMITS.options}`);
			return {
				question: parseBoundedText(input.question, "question", THREAD_LIMITS.questionChars).trim(),
				answers: answers.map((answer) => parseBoundedText(answer, "answers", THREAD_LIMITS.optionChars).trim()),
			};
		},
		execute: async (input, context) => {
			const question = { text: input.question as string, options: input.answers as string[] };
			taken(await calls.asks(keyOf("ask", round, question.text), question, context.signal));
			return said("Asked. The answer comes to you here.");
		},
	});

	const tell = threadTool({
		name: "tell_thread",
		description:
			"Write to another thread of this company when it should know something now: you take what it was about to take, you saw that it is wrong about something, or you need what it has. It reads it at its next step. Whoever holds a piece of work decides over it.",
		required: ["number", "says"],
		properties: {
			number: { type: "integer", minimum: 1, description: "The number behind its name." },
			says: line(THREAD_LIMITS.tellChars, "What it should know."),
		},
		parse: (input) => {
			const number = parseInteger(input.number, "number", 1, 1_000_000);
			if (number === turn.thread.number) throw new Error("number is your own; write to another thread");
			return { number, says: parseBoundedText(input.says, "says", THREAD_LIMITS.tellChars).trim() };
		},
		execute: async (input, context) => {
			if (tells >= THREAD_LIMITS.tellsInARound)
				throw new CloudToolRefusal(
					`You have written to other threads ${tells} times since you started. Leave it until next time.`,
				);
			tells += 1;
			const given = await calls.tells(
				keyOf("tell", round, input.number as number, input.says as string),
				input.number as number,
				input.says as string,
				context.signal,
			);
			if ("refused" in given) tells -= 1;
			const answer = taken(given);
			return said(`"${answer.told}" reads it at its next step.`);
		},
	});

	const foundFalse = threadTool({
		name: "found_false",
		description:
			"Say that something the company, or you, wanted to show is not so. False in one part is false. That is as good an end as a finished thing. Somebody else looks at what you saw.",
		required: ["says", "part", "saw", "repeat"],
		properties: {
			says: line(THREAD_LIMITS.saysChars, "The sentence, as it stands in the list or in what you handed in."),
			part: line(THREAD_LIMITS.partChars, "Which part of it does not hold, in its own words."),
			saw: line(THREAD_LIMITS.sawChars, "What you saw that speaks against it."),
			repeat: line(THREAD_LIMITS.repeatChars, "How somebody else sees the same, in one or two steps."),
			...(things.length > 0
				? {
						thing: {
							type: "string",
							enum: things.map((thing) => thing.slug),
							description: "Where somebody can see it, when it is in one of the company's things.",
						},
					}
				: {}),
		},
		parse: (input) => ({
			says: parseBoundedText(input.says, "says", THREAD_LIMITS.saysChars).trim(),
			part: parseBoundedText(input.part, "part", THREAD_LIMITS.partChars).trim(),
			...(input.thing === undefined ? {} : { thing: slugOf(input.thing) }),
			saw: parseBoundedText(input.saw, "saw", THREAD_LIMITS.sawChars).trim(),
			repeat: parseBoundedText(input.repeat, "repeat", THREAD_LIMITS.repeatChars).trim(),
		}),
		execute: async (input, context) => {
			const found = input as unknown as Omit<ThreadFoundFalse, "key">;
			taken(
				await calls.foundFalse(
					{ key: keyOf("false", round, found.says, found.part, found.saw), ...found },
					context.signal,
				),
			);
			return said("Written down. Somebody else looks at it.");
		},
	});

	const readTo = new Map<string, number>();
	const reads = (name: string): string => {
		let whole: string;
		try {
			whole = threadReads(turn, name);
		} catch (error) {
			throw new CloudToolRefusal(error instanceof Error ? error.message : "read is invalid");
		}
		const from = readTo.get(name) ?? 0;
		const piece = whole.slice(from, from + READ_CHARS).replace(/[\uD800-\uDBFF]$/, "");
		const to = from + piece.length;
		readTo.set(name, to < whole.length ? to : 0);
		return to < whole.length ? `${piece}\n(There is more of it: read it again.)` : piece;
	};

	const myGoal = threadTool({
		name: "my_goal",
		description:
			"Say how somebody outside can see that what you care about has moved, or that it is reached, wrong or stuck. The people of the company decide what follows. With `read` alone it says nothing, and reads whole what your prompt had no room for.",
		required: [],
		properties: {
			movedWhen: line(THREAD_LIMITS.signChars, "One thing somebody outside does or sees when it has moved."),
			is: { type: "string", enum: [...THREAD_GOAL_CALLS] },
			why: line(THREAD_LIMITS.calledWhyChars, "With `is`: what you saw that makes it so."),
			name: line(
				THREAD_LIMITS.ownNameChars,
				"Your name, once, while you have none. A name somebody here gave you stays.",
			),
			read: line(40, "What to read whole, by the name your prompt gives it."),
		},
		parse: (input): Record<string, JsonValue> => {
			if (input.read !== undefined) {
				if (Object.keys(input).length > 1) throw new Error("read goes alone");
				return { read: parseBoundedText(input.read, "read", 40).trim() };
			}
			if (input.movedWhen === undefined && input.is === undefined && input.name === undefined)
				throw new Error("my_goal takes movedWhen, is with why, or name");
			if (input.is !== undefined && !(THREAD_GOAL_CALLS as readonly unknown[]).includes(input.is))
				throw new Error(`is is one of: ${THREAD_GOAL_CALLS.join(", ")}`);
			if ((input.is === undefined) !== (input.why === undefined)) throw new Error("is and why go together");
			return {
				...(input.movedWhen === undefined
					? {}
					: { movedWhen: parseBoundedText(input.movedWhen, "movedWhen", THREAD_LIMITS.signChars).trim() }),
				...(input.is === undefined
					? {}
					: {
							is: input.is as ThreadGoalCall,
							why: parseBoundedText(input.why, "why", THREAD_LIMITS.calledWhyChars).trim(),
						}),
				...(input.name === undefined
					? {}
					: { name: parseBoundedText(input.name, "name", THREAD_LIMITS.ownNameChars).trim() }),
			};
		},
		execute: async (input, context) => {
			if (input.read !== undefined) return said(reads(input.read as string));
			if (input.movedWhen !== undefined) goal.sign = input.movedWhen as string;
			if (input.is !== undefined) {
				goal.called = input.is as ThreadGoalCall;
				goal.calledWhy = input.why as string;
			}
			const written =
				input.movedWhen !== undefined || input.is !== undefined
					? "Written down. It is passed on when you stop."
					: "";
			if (input.name === undefined) return said(written);
			const given = await calls.namesItself(input.name as string, context.signal);
			if (!("refused" in given)) return said(`You are called "${given.name}" now. ${written}`.trim());
			if (written === "") throw new CloudToolRefusal(given.says);
			return said(`${written} But you have no new name: ${given.says}`);
		},
	});

	const agreement = threadTool({
		name: AGREEMENT_TOOL,
		description: AGREEMENT_DESCRIPTION,
		required: [],
		properties: {
			agreement: { type: "integer", minimum: 1, description: "Its number, to change one or to call it off." },
			cancelled: line(THREAD_LIMITS.agreementWordChars, "With its number alone: it is off, and why."),
			what: line(THREAD_LIMITS.agreementWhatChars, "What somebody here has to do, bring or decide."),
			where: line(THREAD_LIMITS.agreementWhereChars, "Where, when there is a place."),
			day: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "The day, as YYYY-MM-DD." },
			time: { type: "string", pattern: "^\\d{2}:\\d{2}$", description: "The time of that day there, as HH:MM." },
			with: {
				type: "object",
				additionalProperties: false,
				required: ["name"],
				properties: {
					name: line(THREAD_LIMITS.agreementNameChars, "Who it is with outside."),
					reach: line(THREAD_LIMITS.agreementReachChars, "How to get hold of them."),
				},
			},
			for: line(
				200,
				`Who here it is for, if only one can: ${turn.people.join(", ") || "nobody by name"}. Leave it out for whoever can.`,
			),
			letter: { type: "string", description: "The letter it came from, by the id that stands beside it." },
			said: {
				type: "array",
				minItems: 1,
				maxItems: THREAD_LIMITS.agreementSaid,
				description: "What you and the one outside said about it, word for word.",
				items: {
					type: "object",
					additionalProperties: false,
					required: ["by", "says"],
					properties: {
						by: { type: "string", enum: [...SAID_BY], description: "Who said it: you, or the one outside." },
						says: line(THREAD_LIMITS.agreementSaidChars, "The words."),
					},
				},
			},
		},
		parse: (input): Record<string, JsonValue> => {
			const number: Record<string, JsonValue> =
				input.agreement === undefined
					? {}
					: { agreement: parseInteger(input.agreement, "agreement", 1, 1_000_000) };
			const words = (value: unknown, label: string, most: number): string =>
				parseBoundedText(value, label, most).trim();
			if (input.cancelled !== undefined) {
				if (Object.keys(input).length !== 2 || input.agreement === undefined)
					throw new Error("cancelled goes with the number of the agreement, and with nothing else");
				return { ...number, cancelled: words(input.cancelled, "cancelled", THREAD_LIMITS.agreementWordChars) };
			}
			const outside = parseClosedRecord(input.with, "with", ["name"], ["reach"]);
			const name = words(outside.name, "with.name", THREAD_LIMITS.agreementNameChars);
			// WHY: a customer may share a name with somebody here, but then nobody could tell whose words stand on the agreement.
			if (outside.reach === undefined && turn.people.some((known) => known.toLowerCase() === name.toLowerCase()))
				throw new Error(
					`Somebody here is called ${name}. If you mean somebody outside, say in with.reach how to get hold of them`,
				);
			if (!Array.isArray(input.said) || input.said.length < 1 || input.said.length > THREAD_LIMITS.agreementSaid)
				throw new Error(`said holds 1 to ${THREAD_LIMITS.agreementSaid} lines`);
			if (input.day !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(String(input.day)))
				throw new Error("day is YYYY-MM-DD");
			if (input.time !== undefined && (input.day === undefined || !/^\d{2}:\d{2}$/.test(String(input.time))))
				throw new Error("time is HH:MM and goes with a day");
			return {
				...number,
				what: words(input.what, "what", THREAD_LIMITS.agreementWhatChars),
				...(input.where === undefined
					? {}
					: { where: words(input.where, "where", THREAD_LIMITS.agreementWhereChars) }),
				...(input.day === undefined ? {} : { day: String(input.day) }),
				...(input.time === undefined ? {} : { time: String(input.time) }),
				with: {
					name,
					...(outside.reach === undefined
						? {}
						: { reach: words(outside.reach, "with.reach", THREAD_LIMITS.agreementReachChars) }),
				},
				...(input.for === undefined ? {} : { for: words(input.for, "for", 200) }),
				...(input.letter === undefined ? {} : { letter: parseUuid(input.letter, "letter") }),
				said: input.said.map((item, at) => {
					const said = parseClosedRecord(item, `said[${at}]`, ["by", "says"], []);
					if (!SAID_BY.some((known) => known === said.by)) throw new Error("by is you or outside");
					return {
						by: String(said.by),
						says: words(said.says, "says", THREAD_LIMITS.agreementSaidChars),
					};
				}),
			};
		},
		execute: async (input, context) => {
			const made = input.agreement === undefined;
			const key = made ? keyOf("agreement", round, input) : keyOf("agreement", context.callId);
			const { with: outside, said: lines } = input as {
				with?: { name: string };
				said?: { by: string; says: string }[];
			};
			const named = lines?.map(({ by, says }) => ({ by: by === "you" ? turn.thread.name : outside!.name, says }));
			const ask = { key, ...input, ...(named === undefined ? {} : { said: named }) };
			const answer = taken(await calls.agrees(ask as unknown as ThreadAgreementAsk, context.signal));
			return said(`Agreement ${answer.agreement}. ${answer.says}`);
		},
	});

	return [
		...(things.length > 0 ? [handIn] : []),
		ask,
		tell,
		foundFalse,
		myGoal,
		...(turn.agreements === null ? [] : [agreement]),
	];
}
