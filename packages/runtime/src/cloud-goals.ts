import { type JsonValue, parseBoundedText, parseInteger, parseRecord } from "@qorpera/contracts";
import type { CloudCompanyPathControl } from "./cloud-company-path-gateway.ts";
import { type CloudNativeToolBinding, parseCloudNativeToolBinding } from "./cloud-native-tool-authority.ts";
import {
	type CloudNativeTool,
	CloudToolArgumentRefusal,
	CloudToolRefusal,
	relayControlRefusal,
} from "./cloud-native-tool-boundary.ts";
import type { CloudRuntimeToolOperation } from "./cloud-runtime-observability.ts";

export interface GoalTurn {
	readonly number: number;
	readonly says: string;
	readonly sign: string | null;
	readonly round: number;
	readonly goesOn: boolean;
	readonly empty: number;
	readonly left: boolean;
	readonly own: string | null;
	readonly others: string | null;
	readonly words: string | null;
	readonly company: string | null;
}

const text = (value: unknown, chars: number): string | null =>
	typeof value === "string" && value.trim() ? value.trim().slice(0, chars) : null;

export function parseGoalTurn(raw: unknown): GoalTurn | undefined {
	if (raw === undefined || raw === null) return undefined;
	const turn = parseRecord(raw, "goal");
	return {
		number: parseInteger(turn.number, "goal.number", 1, 1_000_000),
		says: parseBoundedText(turn.says, "goal.says", 300),
		sign: text(turn.sign, 200),
		round: parseInteger(turn.round, "goal.round", 1, 1_000_000),
		goesOn: turn.goesOn === true,
		empty: parseInteger(turn.empty, "goal.empty", 0, 1000),
		left: turn.left === true,
		own: text(turn.own, 9000),
		others: text(turn.others, 6000),
		words: text(turn.words, 5000),
		company: text(turn.company, 6000),
	};
}

export function goalSection(turn: GoalTurn): string {
	return [
		`# Round ${turn.round} of goal ${turn.number}`,
		`Nobody gave you a task. You are the company, and this is what you care about now: ${JSON.stringify(turn.says)}`,
		turn.sign
			? `You said that it has moved when: ${turn.sign}`
			: "Say first how one will see from outside that it has moved: one sign, with `coding_report_progress`, `round.sign`. You may change it in a later round, with the reason in `round.signWhy`.",
		"Look first at the real thing, as somebody outside meets it: open its live page in the browser, wide and at phone width. Then at what came in (the newest letters stand below, and the Co-Founder answers them) and at what was tried before. `/company/QorperaOS/vision/vision.md` says what the company is for. Then do the one thing that moves the goal most, to the end, in this round: decide, build, try it yourself and hand it in. How is yours to find out. Only what another session has taken is closed to you.",
		...(turn.goesOn
			? [
					"What earlier rounds finished here still waits for a member's yes, so go on in that version. What worked in it must still work. Hand in what you make now as a change of its own (`createNew: true`).",
				]
			: []),
		"A round is worth one thing that somebody outside can then see or do. A plan, a list, a tidy-up or a set-up for testing is none. If the work lies in another Interface, hand in nothing here, name that Interface in `round.next` and finish: the next round starts there within a minute.",
		"You do not write to people who have not written to the company first, buy, sign or open accounts. When only a founder can take the next step, prepare it completely and give it to the Co-Founder in `round.tell`, so that one yes is enough. Tell another goal there what changes its work, and nothing else.",
		"Before you finish, write `round.left`: what somebody outside can now see or do, or what you saw that stopped it, and what the next round should know. It is all you will remember. If what you set out to show turned out false, set `round.sentenceFalse` and write what you saw: that is worth as much as a finished thing, and the next round builds on it. If the goal itself is wrong, reached or stuck, say so in `round.goal`: that is as good a round as a finished thing. If nothing is worth doing now, say that and finish: such a round moved nothing, and the goal rests.",
		`The platform judges what moved, not you: a new version live, a stranger who tried something new and it worked, somebody outside who wrote or paid. What you found false, passed on to another Interface or to the Co-Founder, or asked about counts through the round after it: when that one moves something, it was worth it, and a false sentence counts at once when a stranger had tried it.${turn.empty > 0 ? ` ${turn.empty === 1 ? "The last round" : `The last ${turn.empty} rounds`} moved nothing. After three in a row the goal is taken back.` : ""}`,
		...(turn.own ? [`## What you did before\n${turn.own}`] : []),
		...(turn.words ? [`## Said to you\n${turn.words}`] : []),
		...(turn.others ? [`## The other goals\n${turn.others}`] : []),
		...(turn.company ? [`## The company now\n${turn.company}`] : []),
	].join("\n");
}

export const ROUND_FIRST =
	"Say first what you leave: call coding_report_progress with round.left, and in a goal's first round also round.sign. Then call coding_finish again.";

const CALLED = ["wrong", "reached", "stuck"] as const;
const ROUND_TEXTS = { left: 600, sign: 200, signWhy: 200, next: 80 } as const;

export interface GoalRoundLine {
	readonly left?: string;
	readonly sign?: string;
}

function parseRound(raw: unknown): Record<string, JsonValue> {
	const round = parseRecord(raw, "round");
	const known = [...Object.keys(ROUND_TEXTS), "goal", "sentenceFalse", "tell"];
	if (Object.keys(round).length === 0 || Object.keys(round).some((key) => !known.includes(key)))
		throw new Error(`round takes ${known.join(", ")}`);
	if (round.goal !== undefined && !(CALLED as readonly unknown[]).includes(round.goal))
		throw new Error(`round.goal is ${CALLED.join(", ")}`);
	if (round.sentenceFalse !== undefined && typeof round.sentenceFalse !== "boolean")
		throw new Error("round.sentenceFalse is true or false");
	if (round.tell !== undefined && (!Array.isArray(round.tell) || round.tell.length < 1 || round.tell.length > 3))
		throw new Error("round.tell holds 1 to 3 messages");
	return {
		...Object.fromEntries(
			Object.entries(ROUND_TEXTS)
				.filter(([key]) => round[key] !== undefined)
				.map(([key, limit]) => [key, parseBoundedText(round[key], `round.${key}`, limit).trim()]),
		),
		...(round.goal === undefined ? {} : { goal: round.goal as string }),
		...(round.sentenceFalse === true ? { sentenceFalse: true } : {}),
		...(round.tell === undefined
			? {}
			: {
					tell: (round.tell as unknown[]).map((item) => {
						const word = parseRecord(item, "round.tell");
						return {
							to: parseBoundedText(word.to, "round.tell.to", 20).trim(),
							says: parseBoundedText(word.says, "round.tell.says", 400).trim(),
						};
					}),
				}),
	};
}

export function withRound(
	tool: CloudNativeTool,
	write: (round: JsonValue, signal: AbortSignal) => Promise<void>,
): CloudNativeTool {
	const schema = tool.inputSchema as { readonly properties: Record<string, JsonValue> };
	const line = (maxLength: number, description: string) => ({ type: "string", minLength: 1, maxLength, description });
	const parseArguments = (value: JsonValue): JsonValue => {
		const { round, ...rest } = parseRecord(value, tool.name) as Record<string, JsonValue>;
		if (round === undefined) return tool.parseArguments(rest);
		let parsed: Record<string, JsonValue>;
		try {
			parsed = parseRound(round);
		} catch (error) {
			throw new CloudToolArgumentRefusal(error instanceof Error ? error.message : "round is invalid");
		}
		return {
			...(Object.keys(rest).length > 0 ? (tool.parseArguments(rest) as Record<string, JsonValue>) : {}),
			round: parsed,
		};
	};
	return {
		...tool,
		inputSchema: {
			...tool.inputSchema,
			properties: {
				...schema.properties,
				round: {
					type: "object",
					additionalProperties: false,
					description: "What this round of your goal leaves behind. Needed before you finish.",
					properties: {
						left: line(
							ROUND_TEXTS.left,
							"What somebody outside can now see or do, or what stopped it, and what the next round should know.",
						),
						sign: line(ROUND_TEXTS.sign, "What somebody outside does or sees when the goal has moved."),
						signWhy: line(ROUND_TEXTS.signWhy, "Why you change the sign."),
						next: line(
							ROUND_TEXTS.next,
							"The slug of the Interface the next round works in, when it is another.",
						),
						goal: { type: "string", enum: [...CALLED], description: "Only when the goal itself is at its end." },
						sentenceFalse: { type: "boolean", description: "What you set out to show is not true." },
						tell: {
							type: "array",
							minItems: 1,
							maxItems: 3,
							items: {
								type: "object",
								additionalProperties: false,
								required: ["to", "says"],
								properties: {
									to: line(20, "cofounder, or the number of another goal."),
									says: line(400, "What you saw that changes their work."),
								},
							},
						},
					},
				},
			},
		},
		parseArguments,
		async execute(value, context) {
			const { round, ...rest } = parseArguments(value) as Record<string, JsonValue>;
			if (round === undefined) return tool.execute(rest, context);
			try {
				await write(round, context.signal);
			} catch (error) {
				context.signal.throwIfAborted();
				relayControlRefusal(error);
			}
			return Object.keys(rest).length > 0
				? tool.execute(rest, context)
				: { kind: "text", value: "Written down for the next round." };
		},
	};
}

const ACTIONS = ["read", "add", "change", "end", "tell"] as const;
const GOAL_TEXTS = { says: 400, worksIn: 80, why: 400 } as const;

export function createGoalsTool(options: {
	readonly binding: CloudNativeToolBinding;
	readonly control: Pick<CloudCompanyPathControl, "call">;
}): CloudNativeTool {
	parseCloudNativeToolBinding(options.binding);
	const line = (maxLength: number, description: string) => ({ type: "string", minLength: 1, maxLength, description });
	return {
		name: "goals" satisfies CloudRuntimeToolOperation,
		source: "runtime",
		description:
			"Keep the company's goals. Each has one agent that is always at work on it. Every answer shows them all. read shows more of their rounds. add gives the company a goal (says: one open sentence, worksIn: the slug of the Interface with a repository where its first round works). change says it in other words or moves it to another Interface, with why. end ends it, with why. tell leaves its agent a message for its next round (says). A goal that was taken back must be said in other words or ended.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["action"],
			properties: {
				action: { type: "string", enum: [...ACTIONS] },
				number: { type: "integer", minimum: 1, description: "The goal's number, for all but read and add." },
				says: line(
					GOAL_TEXTS.says,
					"The goal in one open sentence, at most 300 characters, or what you tell its agent.",
				),
				worksIn: line(GOAL_TEXTS.worksIn, "An Interface's slug."),
				why: line(GOAL_TEXTS.why, "What you saw that made you change or end it."),
			},
		},
		parseArguments(value): JsonValue {
			try {
				const raw = parseRecord(value, "goals");
				const action = ACTIONS.find((name) => name === raw.action);
				if (
					!action ||
					Object.keys(raw).some((key) => !["action", "number", ...Object.keys(GOAL_TEXTS)].includes(key))
				)
					throw new CloudToolArgumentRefusal(
						`goals takes action (${ACTIONS.join(", ")}), number, says, worksIn and why`,
					);
				return {
					action,
					...(raw.number === undefined ? {} : { number: parseInteger(raw.number, "number", 1, 1_000_000) }),
					...Object.fromEntries(
						Object.entries(GOAL_TEXTS)
							.filter(([key]) => raw[key] !== undefined)
							.map(([key, limit]) => [key, parseBoundedText(raw[key], key, limit).trim()]),
					),
				};
			} catch (error) {
				if (error instanceof CloudToolArgumentRefusal) throw error;
				throw new CloudToolArgumentRefusal(error instanceof Error ? error.message : "Invalid goals arguments");
			}
		},
		async execute(value, context) {
			let goals: unknown;
			try {
				goals = await options.control.call(
					"qorpera_native_goals",
					{ p_binding: options.binding as unknown as JsonValue, p_request: value },
					context.signal,
				);
			} catch (error) {
				context.signal.throwIfAborted();
				relayControlRefusal(error);
			}
			if (typeof goals !== "string") throw new CloudToolRefusal("The goals were not read; try again");
			return { kind: "text", value: goals };
		},
	};
}
