import type { StandingWord, StandingWords } from "@qorpera/contracts";
import type { Cloud } from "./client.ts";
import { each, maybe, words, yes } from "./company-sessions.ts";
import { boundedInteger, CloudShapeError, cloudRecord, cloudUuid, timestamp } from "./parse.ts";

const MANY = 100_000;
export const STANDING_CHARS = 600;

export interface StandingWordsClient {
	read(signal?: AbortSignal): Promise<StandingWords>;
	say(clientId: string, says: string): Promise<StandingWord>;
	takeBack(wordId: string): Promise<StandingWord>;
	correct(wordId: string, clientId: string, says: string): Promise<StandingWord>;
}

function parseWord(value: unknown): StandingWord {
	const word = cloudRecord(value, "standing word");
	return {
		wordId: cloudUuid(word.wordId, "standing word"),
		says: words(word.says, "standing word"),
		by: words(word.by, "standing word"),
		at: timestamp(word.at, "standing word"),
		heard: boundedInteger(word.heard, "standing word", 0, MANY),
		of: boundedInteger(word.of, "standing word", 0, MANY),
		takenBack: maybe(word.takenBack, (item) => {
			const back = cloudRecord(item, "standing word");
			return {
				by: words(back.by, "standing word"),
				at: timestamp(back.at, "standing word"),
				left: back.left === true,
			};
		}),
		mayTakeBack: word.mayTakeBack === true,
		threads: each(word.threads ?? [], "standing word", (item) => {
			const thread = cloudRecord(item, "standing word");
			return {
				threadId: cloudUuid(thread.threadId, "standing word"),
				name: words(thread.name, "standing word"),
				heard: yes(thread.heard, "standing word"),
			};
		}),
	};
}

export function parseStandingWords(value: unknown): StandingWords {
	const input = cloudRecord(value, "standing words");
	if (input.schema !== "qorpera.standing-words/v1") throw new CloudShapeError("Unknown standing words schema");
	return {
		schema: input.schema,
		words: each(input.words, "standing word", parseWord),
		takenBack: each(input.takenBack, "standing word", parseWord),
		maySay: yes(input.maySay, "standing words"),
	};
}

export function createWebStandingWords(cloud: Cloud, profileId: string): StandingWordsClient {
	return {
		read: async (signal) =>
			parseStandingWords(await cloud.rpc("qorpera_read_standing_words", { p_profile_id: profileId }, signal)),
		say: async (clientId, says) =>
			parseWord(
				await cloud.rpc("qorpera_say_to_threads", { p_profile_id: profileId, p_client_id: clientId, p_says: says }),
			),
		correct: async (wordId, clientId, says) =>
			parseWord(
				await cloud.rpc("qorpera_correct_standing_word", {
					p_word_id: wordId,
					p_client_id: clientId,
					p_says: says,
				}),
			),
		takeBack: async (wordId) => parseWord(await cloud.rpc("qorpera_take_back_standing_word", { p_word_id: wordId })),
	};
}
