import { type Cloud, CloudRpcError } from "./client.ts";
import { each, words, yes } from "./company-sessions.ts";
import { boundedInteger, CloudShapeError, cloudRecord, cloudUuid } from "./parse.ts";

const A_WEEK_OF_EVERYBODY = 1_000_000_000;

export interface AgentAtWork {
	readonly threadId: string;
	readonly name: string;
	readonly ended: boolean;
	readonly seconds: number;
}

export async function readAgentsAtWork(
	cloud: Cloud,
	profileId: string,
	signal?: AbortSignal,
): Promise<readonly AgentAtWork[]> {
	let value: unknown;
	try {
		value = await cloud.rpc("qorpera_read_agents_use", { p_profile_id: profileId }, signal);
	} catch (error) {
		if (error instanceof CloudRpcError && error.missing) return [];
		throw error;
	}
	const input = cloudRecord(value, "agents at work");
	if (input.schema !== "qorpera.agents-use/v1") throw new CloudShapeError("Unknown agents at work");
	return each(input.agents, "agents at work", (item) => {
		const agent = cloudRecord(item, "agents at work");
		return {
			threadId: cloudUuid(agent.threadId, "agents at work"),
			name: words(agent.name, "agents at work"),
			ended: yes(agent.ended, "agents at work"),
			seconds: boundedInteger(agent.seconds, "agents at work", 0, A_WEEK_OF_EVERYBODY),
		};
	});
}
