import type { StandingWords } from "@qorpera/contracts";
import { CloudRpcError, connectionLost, describeError } from "../cloud/client.ts";
import type { RealtimeResource } from "../cloud/realtime.ts";
import { STANDING_CHARS, type StandingWordsClient } from "../cloud/standing-words.ts";
import { t } from "../ui/preferences.ts";
import { SteadyRead } from "./steady-read.ts";

const attached = new WeakMap<object, Everybody>();

export class Everybody extends SteadyRead<StandingWords> {
	readonly agents: () => number;
	readonly #client: StandingWordsClient;
	#tried: { readonly says: string; readonly clientId: string } | undefined;

	constructor(client: StandingWordsClient, signal: AbortSignal, agents: () => number = () => 0) {
		super((reading) => client.read(reading), signal, { everyMs: 60_000, betweenMs: 5_000 });
		this.#client = client;
		this.agents = agents;
	}

	hint(resource: RealtimeResource): void {
		if (resource === "threads") this.soon();
	}

	async say(words: string): Promise<string | undefined> {
		const says = words.trim();
		if (says.length > STANDING_CHARS)
			return t("It can be at most {count} characters, and this is {long}.", {
				count: STANDING_CHARS,
				long: says.length,
			});
		if (this.#tried?.says !== says) this.#tried = { says, clientId: crypto.randomUUID() };
		try {
			await this.#client.say(this.#tried.clientId, says);
			this.#tried = undefined;
		} catch (error) {
			return refused(error) ?? t("Nobody has been told. Your words still stand here. Try again shortly.");
		}
		await this.refresh();
		return undefined;
	}

	async correct(wordId: string, words: string): Promise<string | undefined> {
		const says = words.trim();
		if (this.#tried?.says !== `${wordId}:${says}`)
			this.#tried = { says: `${wordId}:${says}`, clientId: crypto.randomUUID() };
		try {
			await this.#client.correct(wordId, this.#tried.clientId, says);
			this.#tried = undefined;
		} catch (error) {
			if (error instanceof CloudRpcError && error.code === "55000")
				return t("Somebody has taken it back or corrected it meanwhile.");
			return refused(error) ?? t("It was not corrected, and the old one still stands. Try again shortly.");
		}
		await this.refresh();
		return undefined;
	}

	async takeBack(wordId: string): Promise<string | undefined> {
		try {
			await this.#client.takeBack(wordId);
		} catch (error) {
			return refused(error) ?? t("It still stands. Try again shortly.");
		}
		await this.refresh();
		return undefined;
	}
}

function refused(error: unknown): string | undefined {
	if (connectionLost(error)) return describeError(error);
	if (!(error instanceof CloudRpcError)) return undefined;
	switch (error.code) {
		case "23505":
			return t("They have been told that already, and it still stands.");
		case "54000":
			return t("Twelve things stand already. Take one of them back first.");
		case "42501":
			return t(
				"Only an owner, an admin or the one whose Claude plan pays for the agents can tell all of them something.",
			);
		default:
			return undefined;
	}
}

export function attachEverybody(owner: object, everybody: Everybody): void {
	attached.set(owner, everybody);
}

export function everybodyOf(owner: object): Everybody | undefined {
	return attached.get(owner);
}
