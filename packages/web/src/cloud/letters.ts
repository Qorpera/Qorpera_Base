import type { Cloud } from "./client.ts";
import { each, known, maybe, maybeUuid, text, time, words, yes } from "./company-sessions.ts";
import { CloudShapeError, cloudRecord, cloudUuid, oneOf, timestamp } from "./parse.ts";

export const LETTERS_SCHEMA = "qorpera.letters/v1";
const STATES = ["sent", "sending", "waits", "failed"] as const;
const RETRY = ["new", "same", "ask", "gone"] as const;
const WHY = [
	"yes",
	"member",
	"corrected",
	"rule",
	"answers",
	"wrote",
	"known",
	"checked",
	"unknown",
	"every_letter",
	"asks_rule",
	"first_letter",
	"doubt",
] as const;

export interface LetterWhy {
	readonly kind: (typeof WHY)[number];
	readonly by: string | null;
	readonly at: string | null;
	readonly says: string | null;
}

export interface LetterReceived {
	readonly at: string;
	readonly from: string;
	readonly address: string | null;
	readonly subject: string | null;
	readonly text: string | null;
	readonly cut: boolean;
}

export interface LettersAskedFirst {
	readonly on: boolean;
	readonly by: string | null;
	readonly at: string | null;
	readonly mayChange: boolean;
}

export interface LetterAnswer {
	readonly at: string;
	readonly from: string;
	readonly text: string | null;
	readonly cut: boolean;
}

const OTHER_STATES = ["waits", "allowed", "on_its_way", "sent", "maybe_sent"] as const;

export interface LetterOther {
	readonly by: string;
	readonly at: string;
	readonly to: string;
	readonly subject: string;
	readonly says: string;
	readonly state: (typeof OTHER_STATES)[number];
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
	readonly why: LetterWhy | null;
	readonly answersTo: LetterReceived | null;
	readonly mayCorrect: boolean;
	readonly maybeSent: boolean;
	readonly retry: (typeof RETRY)[number] | null;
	readonly sentBy: string | null;
	readonly others: readonly LetterOther[];
}

export interface Letters {
	readonly letters: readonly Letter[];
	readonly more: boolean;
	readonly askFirst: LettersAskedFirst | null;
}

const spoken = (value: unknown): string => (typeof value === "string" ? value : "");

export function parseLetterOthers(value: unknown): LetterOther[] {
	return each(value, "letter", (item) => {
		const other = cloudRecord(item, "letter");
		return {
			by: words(other.by, "letter"),
			at: timestamp(other.at, "letter"),
			to: words(other.to, "letter"),
			subject: spoken(other.subject),
			says: spoken(other.says),
			state: known(other.state, OTHER_STATES) ?? "sent",
		};
	});
}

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
				why: maybe(letter.why ?? null, (item) => {
					const why = cloudRecord(item, "letter");
					return {
						kind: known(why.kind, WHY) ?? "unknown",
						by: text(why.by, "letter"),
						at: time(why.at, "letter"),
						says: text(why.says, "letter"),
					};
				}),
				answersTo: maybe(letter.answersTo ?? null, (item) => {
					const received = cloudRecord(item, "letter");
					return {
						at: timestamp(received.at, "letter"),
						from: spoken(received.from),
						address: text(received.address ?? null, "letter"),
						subject: text(received.subject, "letter"),
						text: received.text === null ? null : spoken(received.text),
						cut: received.cut === true,
					};
				}),
				mayCorrect: letter.mayCorrect === true,
				maybeSent: letter.maybeSent === true,
				retry: known(letter.retry, RETRY) ?? null,
				sentBy: text(letter.sentBy ?? null, "letter"),
				others: parseLetterOthers(letter.othersSince ?? []),
			};
		}),
		more: yes(input.more, "letters"),
		askFirst: maybe(input.askFirst ?? null, parseAskedFirst),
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

function parseAskedFirst(value: unknown): LettersAskedFirst {
	const input = cloudRecord(value, "letters");
	return {
		on: yes(input.on, "letters"),
		by: text(input.by, "letters"),
		at: time(input.at, "letters"),
		mayChange: yes(input.mayChange, "letters"),
	};
}

export async function askBeforeLetters(cloud: Cloud, profileId: string, on: boolean): Promise<LettersAskedFirst> {
	return parseAskedFirst(await cloud.rpc("qorpera_set_letters_ask_first", { p_profile_id: profileId, p_on: on }));
}

export async function sendLetterCorrected(
	cloud: Cloud,
	letterId: string,
	sendId: string,
	subject: string,
	body: string,
): Promise<void> {
	await cloud.rpc("qorpera_send_letter_corrected", {
		p_review_id: letterId,
		p_client_input_id: sendId,
		p_subject: subject,
		p_text: body,
	});
}

export type LetterRetry = "again" | "sure" | "leave";

export async function answerFailedLetter(
	cloud: Cloud,
	letterId: string,
	sendId: string,
	retry: LetterRetry,
): Promise<void> {
	await cloud.rpc("qorpera_answer_failed_letter", {
		p_mail_id: letterId,
		p_client_input_id: sendId,
		p_again: retry !== "leave",
		p_sure: retry === "sure",
	});
}

export async function sawLettersOfOthers(cloud: Cloud, letterId: string, newestAt: string): Promise<void> {
	await cloud.rpc("qorpera_letter_others_seen", { p_review_id: letterId, p_to: newestAt });
}
