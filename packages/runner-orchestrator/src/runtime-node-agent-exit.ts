import { randomUUID } from "node:crypto";
import { isUuid } from "@qorpera/contracts";
import { readLxdOfficeProtectedFile } from "./lxd-office-physical-host.ts";
import {
	type RuntimeNodeObserverReason,
	type RuntimeNodeObserverRegistry,
	runtimeNodeObserverCode,
} from "./runtime-node-observer.ts";

/** The node's agent exit writes its own health check here every 10 seconds (deploy/agent-exit, `health`). */
export const AGENT_EXIT_HEALTH_PATH = "/run/qorpera-agent-exit/health.json";
export const AGENT_EXIT_RULES_APPLIED_PATH = "/run/qorpera-agent-exit/rules-applied.json";
const RULES_APPLIED_FRESH_MS = 60_000;
const RULES_APPLIED_MAX = 500;
const SHA = /^[0-9a-f]{64}$/;

export interface RuntimeNodeAgentExit {
	schema: "qorpera.runtime-node-agent-exit/v1";
	nodeId: string;
	machineIdSha256: string;
	policySha256: string;
	observationId: string;
	observedAt: string;
	/** When the exit checked itself; null when its answer could not be read. */
	checkedAt: string | null;
	healthy: boolean;
	problemCount: number;
	rulesApplied?: AgentExitRulesApplied;
}

export type AgentExitRulesApplied = Record<string, string | null> | null;
export type AgentExitHealth = Pick<RuntimeNodeAgentExit, "checkedAt" | "healthy" | "problemCount">;
/** The exit's answer: {schema, healthy, checkedAt (seconds, UTC), problems}. Only whether it is healthy, how many
 * problems it saw and when it checked leave the node: the problem texts name machines and addresses. Anything else
 * (a missing, unprotected or malformed file) is an unhealthy exit with no check. */
export function parseAgentExitHealth(bytes: Buffer | null): AgentExitHealth {
	return readAgentExitHealth(bytes).health;
}
/** The answer, and the closed code for why it is unhealthy (null when healthy): unreadable, malformed, problems seen,
 * or unhealthy by its own word. Only the observer's log line reads the code; the report's fields stay as they are. */
function readAgentExitHealth(bytes: Buffer | null): { health: AgentExitHealth; code: string | null } {
	const unknown = (code: string) => ({ health: { checkedAt: null, healthy: false, problemCount: 0 }, code });
	if (!bytes) return unknown("NODE_AGENT_EXIT_HEALTH_UNREADABLE");
	let value: Record<string, unknown>;
	try {
		value = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes));
	} catch {
		return unknown("NODE_AGENT_EXIT_HEALTH_MALFORMED");
	}
	const checked = typeof value?.checkedAt === "string" ? value.checkedAt : "";
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).sort().join() !== "checkedAt,healthy,problems,schema" ||
		value.schema !== "qorpera.agent-exit-health/v1" ||
		typeof value.healthy !== "boolean" ||
		!Array.isArray(value.problems) ||
		!value.problems.every((problem) => typeof problem === "string") ||
		!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(checked) ||
		!Number.isFinite(Date.parse(checked)) ||
		new Date(checked).toISOString() !== checked.replace("Z", ".000Z")
	)
		return unknown("NODE_AGENT_EXIT_HEALTH_MALFORMED");
	const problemCount = Math.min(value.problems.length, 1000);
	// Healthy only as the exit said it, with no problem.
	const healthy = value.healthy && problemCount === 0;
	return {
		health: { checkedAt: new Date(checked).toISOString(), healthy, problemCount },
		code: problemCount ? "NODE_AGENT_EXIT_PROBLEMS" : healthy ? null : "NODE_AGENT_EXIT_UNHEALTHY",
	};
}

export function parseAgentExitRulesApplied(bytes: Buffer | null, now: number): AgentExitRulesApplied | undefined {
	if (!bytes) return undefined;
	let value: Record<string, unknown> | null;
	try {
		value = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes));
	} catch {
		return null;
	}
	if (value?.schema !== "qorpera.agent-exit-rules-applied/v1" || typeof value.at !== "string") return null;
	if (!(Math.abs(now - Date.parse(value.at)) <= RULES_APPLIED_FRESH_MS)) return undefined;
	const { companies } = value;
	if (!companies || typeof companies !== "object" || Array.isArray(companies)) return null;
	const entries = Object.entries(companies);
	const known = entries.every(([company, version]) => isUuid(company) && (version === null || isUuid(version)));
	return known && entries.length <= RULES_APPLIED_MAX ? Object.fromEntries(entries) : null;
}

/** Reports the node's agent exit to the database (qorpera_observe_runtime_node_agent_exit) on its own connection, apart
 * from the inventory: an unhealthy exit keeps new agent road machines off this node, never runs or sign-ins. One report
 * at a time. */
export class RuntimeNodeAgentExitPublisher {
	readonly #nodeId: string;
	readonly #machineIdSha256: string;
	readonly #policySha256: string;
	readonly #registry: RuntimeNodeObserverRegistry;
	readonly #read: () => Promise<Buffer | null>;
	readonly #readApplied: () => Promise<Buffer | null>;
	#pending = false;
	constructor(
		nodeId: string,
		machineIdSha256: string,
		policySha256: string,
		registry: RuntimeNodeObserverRegistry,
		// A file that cannot be read (missing, unprotected) is an unhealthy exit with no check (observe).
		read: () => Promise<Buffer | null> = () => readLxdOfficeProtectedFile(AGENT_EXIT_HEALTH_PATH, 65536),
		readApplied: () => Promise<Buffer | null> = () =>
			readLxdOfficeProtectedFile(AGENT_EXIT_RULES_APPLIED_PATH, 65536).catch(() => null),
	) {
		if (!isUuid(nodeId) || !SHA.test(machineIdSha256) || !SHA.test(policySha256))
			throw new Error("INVALID_NODE_AGENT_EXIT_PUBLISHER");
		this.#nodeId = nodeId;
		this.#machineIdSha256 = machineIdSha256;
		this.#policySha256 = policySha256;
		this.#registry = registry;
		this.#read = read;
		this.#readApplied = readApplied;
	}
	/** Posts the exit's answer and returns it, with why it is unhealthy for the observer's log line: the read's own code
	 * (a missing or unprotected file) or the answer's (readAgentExitHealth). The report never carries the reason. */
	async observe(
		signal: AbortSignal,
	): Promise<{ healthy: boolean; reason: RuntimeNodeObserverReason | null; observation: RuntimeNodeAgentExit }> {
		if (this.#pending) throw new Error("NODE_AGENT_EXIT_REPORT_PENDING");
		this.#pending = true;
		try {
			signal.throwIfAborted();
			const read = await this.#read().then(
				(bytes) => ({ bytes, failed: null }),
				(error: unknown) => ({ bytes: null, failed: runtimeNodeObserverCode(error) }),
			);
			const { health, code } = readAgentExitHealth(read.bytes);
			const rulesApplied = parseAgentExitRulesApplied(await this.#readApplied(), Date.now());
			const observation: RuntimeNodeAgentExit = {
				schema: "qorpera.runtime-node-agent-exit/v1",
				nodeId: this.#nodeId,
				machineIdSha256: this.#machineIdSha256,
				policySha256: this.#policySha256,
				observationId: randomUUID(),
				observedAt: new Date().toISOString(),
				...health,
				...(rulesApplied === undefined ? {} : { rulesApplied }),
			};
			signal.throwIfAborted();
			const answer = (await this.#registry.call(
				"qorpera_observe_runtime_node_agent_exit",
				{ p_observation: observation },
				signal,
			)) as Record<string, unknown> | null;
			if (!answer || answer.nodeId !== this.#nodeId || typeof answer.healthy !== "boolean")
				throw new Error("NODE_AGENT_EXIT_REPORT_UNCONFIRMED");
			const failed = read.failed ?? code;
			return {
				healthy: observation.healthy,
				reason: failed ? { check: "exit-health", code: failed } : null,
				observation,
			};
		} finally {
			this.#pending = false;
		}
	}
}
