import type { AgreementAnswer, Agreements } from "@qorpera/contracts";
import type { AgreementsClient } from "../cloud/agreements.ts";
import { CloudRpcError, describeError } from "../cloud/client.ts";
import type { RealtimeResource } from "../cloud/realtime.ts";
import { t } from "../ui/preferences.ts";
import { SteadyRead } from "./steady-read.ts";

const attached = new WeakMap<object, CompanyAgreements>();

export class CompanyAgreements extends SteadyRead<Agreements> {
	readonly #client: AgreementsClient;

	constructor(client: AgreementsClient, signal: AbortSignal) {
		super((reading) => client.read(reading), signal, { everyMs: 60_000, betweenMs: 5_000 });
		this.#client = client;
	}

	hint(resource: RealtimeResource): void {
		if (resource === "threads") this.soon();
	}

	async answer(
		agreementId: string,
		version: number,
		answer: AgreementAnswer,
		says?: string,
	): Promise<string | undefined> {
		try {
			await this.#client.answer(agreementId, version, answer, says);
			return undefined;
		} catch (error) {
			if (error instanceof CloudRpcError && error.code === "55000")
				switch (error.details) {
					case "changed":
						return t("It has changed since you looked. Look once more.");
					case "taken":
						return t("Somebody else has taken it meanwhile.");
					case "over":
						return t("It is over already.");
				}
			if (error instanceof CloudRpcError && error.code === "42501") return t("It waits for somebody else.");
			return describeError(error);
		} finally {
			await this.refresh();
		}
	}
}

export function attachAgreements(owner: object, agreements: CompanyAgreements): void {
	attached.set(owner, agreements);
}

export function agreementsOf(owner: object): CompanyAgreements | undefined {
	return attached.get(owner);
}
