import {
	NETWORK_RULES_PATH,
	type NetworkRulesFile,
	parseNetworkRulesFile,
	writeNetworkRules,
} from "@qorpera/cloud-client/network-rules";
import { type Cloud, CloudRpcError } from "./client.ts";
import {
	commitUnit,
	parentPath,
	parseStateFile,
	readStateFile,
	unsaved,
	type WebMemberFolder,
	withProblems,
} from "./company-folder-writes.ts";
import { CloudShapeError, cloudRecord } from "./parse.ts";

export interface NetworkRulesState {
	readonly version: string | null;
	readonly hosts: boolean;
	readonly held: boolean;
	readonly soon: boolean;
}

export async function readNetworkRulesState(
	cloud: Cloud,
	profileId: string,
	signal?: AbortSignal,
): Promise<NetworkRulesState | undefined> {
	let value: unknown;
	try {
		value = await cloud.rpc("qorpera_read_network_rules_state", { p_profile_id: profileId }, signal);
	} catch (error) {
		if (error instanceof CloudRpcError && error.missing) return undefined;
		throw error;
	}
	const input = cloudRecord(value, "network rules");
	if (input.schema !== "qorpera.network-rules-state/v1") throw new CloudShapeError("Unknown network rules state");
	return {
		version: typeof input.version === "string" ? input.version : null,
		hosts: input.hosts === true,
		held: input.held === true,
		soon: input.soon === true,
	};
}

export interface NetworkRulesShown {
	readonly text: string | null;
	readonly version: string | null;
	readonly rules: NetworkRulesFile;
}

export class NetworkRulesUnreadableError extends Error {
	readonly problems: readonly string[];
	constructor(problems: readonly string[]) {
		super(problems.join(" "));
		this.name = "NetworkRulesUnreadableError";
		this.problems = problems;
	}
}

export async function readNetworkRules(folder: WebMemberFolder, signal: AbortSignal): Promise<NetworkRulesShown> {
	const read = await readStateFile(folder, NETWORK_RULES_PATH, signal);
	if (!read)
		return { text: null, version: null, rules: { kind: "network-rules", mode: "open", block: [], allow: [] } };
	const parsed = parseNetworkRulesFile(read.text);
	if (!parsed.ok) throw new NetworkRulesUnreadableError(parsed.problems.map(({ message }) => message));
	return { text: read.text, version: read.entry.version, rules: parsed.file };
}

export async function saveNetworkRules(
	folder: WebMemberFolder,
	shown: NetworkRulesShown,
	rules: Pick<NetworkRulesFile, "mode" | "allow">,
	failure: string,
	signal: AbortSignal,
): Promise<"saved" | "changed"> {
	const text = writeNetworkRules(shown.text, rules);
	const parsed = parseStateFile(NETWORK_RULES_PATH, text);
	if (!parsed.ok) throw new Error(withProblems(failure, parsed.problems));
	const commit = (unit: Parameters<typeof commitUnit>[2]) =>
		commitUnit(folder, `web:network-rules:${crypto.randomUUID()}`, unit, signal);
	// WHY: without a version the core writes only where nothing is there yet, so a file somebody made meanwhile is never written over.
	const write = {
		op: "write",
		path: NETWORK_RULES_PATH,
		text,
		...(shown.version ? { expectedVersion: shown.version } : {}),
	} as const;
	let result = await commit(write);
	if (result.reason === "parent_missing") {
		await commit({ op: "mkdir", path: parentPath(NETWORK_RULES_PATH) });
		result = await commit(write);
	}
	if (result.outcome === "saved") return "saved";
	if (result.outcome === "conflict") return "changed";
	throw unsaved(result, failure);
}
