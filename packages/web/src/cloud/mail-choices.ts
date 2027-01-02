import { type Cloud, CloudRpcError } from "./client.ts";
import { CloudShapeError, cloudRecord } from "./parse.ts";

export interface MailChoices {
	readonly waiting: boolean;
}

function parseMailChoices(value: unknown): MailChoices | undefined {
	const input = cloudRecord(value, "mail choices");
	if (input.schema !== "qorpera.mail-choices/v1" || typeof input.waiting !== "boolean")
		throw new CloudShapeError("Unknown mail choices");
	return input.sends === true ? { waiting: input.waiting } : undefined;
}

export async function readMailChoices(cloud: Cloud, signal?: AbortSignal): Promise<MailChoices | undefined> {
	try {
		return parseMailChoices(await cloud.rpc("qorpera_read_mail_choices", {}, signal));
	} catch (error) {
		if (error instanceof CloudRpcError && error.missing) return undefined;
		throw error;
	}
}

export async function chooseMail(cloud: Cloud, on: boolean): Promise<MailChoices | undefined> {
	return parseMailChoices(await cloud.rpc("qorpera_set_mail_choice", { p_mail: "waiting", p_on: on }));
}
