import {
	AGREEMENT_ANSWERS,
	AGREEMENT_EVENTS,
	AGREEMENT_STATES,
	type Agreement,
	type AgreementAnswer,
	type AgreementDetails,
	type Agreements,
	THREAD_STATES,
} from "@qorpera/contracts";
import type { Cloud } from "./client.ts";
import { each, known, maybe, text, time, words, yes } from "./company-sessions.ts";
import { boundedInteger, CloudShapeError, cloudRecord, cloudUuid, oneOf, timestamp } from "./parse.ts";

const MANY = 1_000_000;
export interface AgreementsClient {
	read(signal?: AbortSignal): Promise<Agreements>;
	answer(agreementId: string, version: number, answer: AgreementAnswer, says?: string): Promise<Agreement>;
}

function details(input: Record<string, unknown>): AgreementDetails {
	const person = cloudRecord(input.with, "agreement");
	return {
		what: words(input.what, "agreement"),
		where: text(input.where, "agreement"),
		day: text(input.day, "agreement"),
		time: text(input.time, "agreement"),
		zone: words(input.zone, "agreement"),
		with: { name: words(person.name, "agreement"), reach: text(person.reach, "agreement") },
	};
}

export function parseAgreement(value: unknown): Agreement {
	const input = cloudRecord(value, "agreement");
	const thread = cloudRecord(input.thread, "agreement");
	return {
		...details(input),
		agreementId: cloudUuid(input.agreementId, "agreement"),
		number: boundedInteger(input.number, "agreement", 1, MANY),
		version: boundedInteger(input.version, "agreement", 1, MANY),
		state: oneOf(input.state, AGREEMENT_STATES, "agreement"),
		thread: {
			threadId: cloudUuid(thread.threadId, "agreement"),
			number: boundedInteger(thread.number, "agreement", 1, MANY),
			name: words(thread.name, "agreement"),
			state: oneOf(thread.state, THREAD_STATES, "agreement"),
		},
		at: time(input.at, "agreement"),
		for: text(input.for, "agreement"),
		waitsFor: text(input.waitsFor, "agreement"),
		takenBy: maybe(input.takenBy, (item) => {
			const taken = cloudRecord(item, "agreement");
			return {
				name: words(taken.name, "agreement"),
				at: timestamp(taken.at, "agreement"),
				you: yes(taken.you, "agreement"),
			};
		}),
		before: maybe(input.before, (item) => details(cloudRecord(item, "agreement"))),
		said: each(input.said, "agreement", (item) => {
			const line = cloudRecord(item, "agreement");
			return { by: words(line.by, "agreement"), says: words(line.says, "agreement") };
		}),
		cancelledWhy: text(input.cancelledWhy, "agreement"),
		letter: maybe(input.letter, (item) => {
			const letter = cloudRecord(item, "agreement");
			return {
				letterId: cloudUuid(letter.letterId, "agreement"),
				mailThreadId: words(letter.mailThreadId, "agreement"),
				from: words(letter.from, "agreement"),
				subject: text(letter.subject, "agreement"),
				at: timestamp(letter.at, "agreement"),
			};
		}),
		happened: each(input.happened, "agreement", (item) => {
			const event = cloudRecord(item, "agreement");
			const kind = known(event.kind, AGREEMENT_EVENTS);
			if (!kind) return [];
			return {
				kind,
				by: words(event.by, "agreement"),
				says: text(event.says, "agreement"),
				at: timestamp(event.at, "agreement"),
				version: boundedInteger(event.version, "agreement", 1, MANY),
			};
		}),
		loud: input.loud === true,
		nobodyAnswers: input.nobodyAnswers === true,
		needsYou: input.needsYou === true,
		mayAnswer: AGREEMENT_ANSWERS.filter(
			(answer) => Array.isArray(input.mayAnswer) && input.mayAnswer.includes(answer),
		),
	};
}

export function parseAgreements(value: unknown): Agreements {
	const input = cloudRecord(value, "agreements");
	if (input.schema !== "qorpera.agreements/v1") throw new CloudShapeError("Unknown agreements schema");
	return {
		schema: input.schema,
		mails: input.mails === true,
		needsYou: boundedInteger(input.needsYou, "agreements", 0, MANY),
		standing: each(input.standing, "agreement", parseAgreement),
		past: each(input.past, "agreement", parseAgreement),
	};
}

export function createWebAgreements(cloud: Cloud, profileId: string): AgreementsClient {
	return {
		read: async (signal) =>
			parseAgreements(await cloud.rpc("qorpera_read_agreements", { p_profile_id: profileId }, signal)),
		answer: async (agreementId, version, answer, says) =>
			parseAgreement(
				await cloud.rpc("qorpera_answer_agreement", {
					p_agreement_id: agreementId,
					p_version: version,
					p_answer: answer,
					...(says ? { p_says: says } : {}),
				}),
			),
	};
}
