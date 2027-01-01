import type { Cloud } from "./client.ts";
import { each, maybeUuid, text, words, yes } from "./company-sessions.ts";
import { CloudShapeError, cloudRecord, cloudUuid, oneOf, timestamp } from "./parse.ts";

export const LETTERS_SCHEMA = "qorpera.letters/v1";
const STATES = ["sent", "sending", "waits", "failed"] as const;

export interface LetterAnswer {
	readonly at: string;
	readonly from: string;
	readonly text: string | null;
	readonly cut: boolean;
}

export interface Letter {
	readonly letterId: string;
	readonly state: (typeof STATES)[number];
	readonly at: string;
	readonly to: readonly string[];
	readonly cc: readonly string[];
	readonly bcc: readonly string[];
	readonly subject: string | null;
	readonly text: string | null;
	readonly cut: boolean;
	readonly by: string;
	readonly threadId: string | null;
	readonly answers: readonly LetterAnswer[];
	readonly answerIn: string | null;
}

export interface Letters {
	readonly letters: readonly Letter[];
	readonly more: boolean;
}

const spoken = (value: unknown): string => (typeof value === "string" ? value : "");

export function parseLetters(value: unknown): Letters {
	const input = cloudRecord(value, "letters");
	if (input.schema !== LETTERS_SCHEMA) throw new CloudShapeError("Unknown letters schema");
	return {
		letters: each(input.letters, "letter", (item) => {
			const letter = cloudRecord(item, "letter");
			return {
				letterId: cloudUuid(letter.letterId, "letter"),
				state: oneOf(letter.state, STATES, "letter"),
				at: timestamp(letter.at, "letter"),
				to: each(letter.to, "letter", (address) => words(address, "letter")),
				cc: each(letter.cc, "letter", (address) => words(address, "letter")),
				bcc: each(letter.bcc ?? [], "letter", (address) => words(address, "letter")),
				subject: letter.subject === null ? null : spoken(letter.subject),
				text: letter.text === null ? null : spoken(letter.text),
				cut: letter.cut !== false,
				by: spoken(letter.by),
				threadId: maybeUuid(letter.threadId, "letter"),
				answers: each(letter.answers, "letter", (entry) => {
					const answer = cloudRecord(entry, "letter");
					return {
						at: timestamp(answer.at, "letter"),
						from: text(answer.fromName, "letter") ?? text(answer.fromAddress, "letter") ?? "",
						text: answer.text === null ? null : spoken(answer.text),
						cut: answer.cut === true,
					};
				}),
				answerIn: maybeUuid(letter.answerIn, "letter"),
			};
		}),
		more: yes(input.more, "letters"),
	};
}

export async function readLetters(
	cloud: Cloud,
	profileId: string,
	of: { readonly threadId: string } | { readonly hours: number },
	signal?: AbortSignal,
): Promise<Letters> {
	const args = "threadId" in of ? { p_thread_id: of.threadId } : { p_hours: of.hours };
	return parseLetters(await cloud.rpc("qorpera_read_letters", { p_profile_id: profileId, ...args }, signal));
}
