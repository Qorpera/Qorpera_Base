import { CloudRpcError } from "../cloud/client.ts";
import type { ScreensInUse } from "../cloud/screens-in-use.ts";

export interface AgentAtComputer {
	machineId: string;
	since: string;
	until: number;
}

export type AgentsAtComputers = Readonly<Record<string, AgentAtComputer>>;

export const READ_PAST_END_MS = 1000;
export const HINT_SETTLE_MS = 300;
export const RETRY_MS = 15_000;
export const RETRY_MAX_MS = 60_000;
const UNTIL_JITTER_TOLERANCE_MS = 1000;

function sameAtComputers(prev: AgentsAtComputers, next: AgentsAtComputers): boolean {
	let prevCount = 0;
	for (const id in prev) {
		if (!Object.hasOwn(prev, id)) continue;
		prevCount += 1;
		if (!Object.hasOwn(next, id)) return false;
		const left = prev[id]!;
		const right = next[id]!;
		if (
			left.machineId !== right.machineId ||
			left.since !== right.since ||
			Math.abs(left.until - right.until) >= UNTIL_JITTER_TOLERANCE_MS
		) {
			return false;
		}
	}
	let nextCount = 0;
	for (const id in next) {
		if (Object.hasOwn(next, id)) nextCount += 1;
	}
	return prevCount === nextCount;
}

export interface AtComputerWatchOptions {
	read(): Promise<ScreensInUse>;
	onChange(agents: AgentsAtComputers): void;
	onUnavailable(): void;
	resting?(): boolean;
	now?(): number;
}

export class AtComputerWatch {
	readonly #options: AtComputerWatchOptions;
	#agents: AgentsAtComputers = {};
	#timer: ReturnType<typeof setTimeout> | undefined;
	#hint: ReturnType<typeof setTimeout> | undefined;
	#reading = false;
	#failures = 0;
	#again = false;
	#owed = false;
	#done = false;
	#paused = false;

	constructor(options: AtComputerWatchOptions) {
		this.#options = options;
	}

	// WHY: Parked company controllers stop background computer polling while inactive and resume cleanly on return.
	pause(): void {
		if (this.#done || this.#paused) return;
		this.#paused = true;
		clearTimeout(this.#timer);
		clearTimeout(this.#hint);
		this.#timer = this.#hint = undefined;
		this.#again = false;
	}

	resume(): void {
		if (this.#done || !this.#paused) return;
		this.#paused = false;
		this.read();
	}

	get agents(): AgentsAtComputers {
		return this.#agents;
	}

	#now(): number {
		return this.#options.now?.() ?? Date.now();
	}

	read(): void {
		if (this.#done || this.#paused) return;
		if (this.#options.resting?.()) {
			this.#owed = true;
			this.#expire();
			return;
		}
		if (this.#reading) {
			this.#again = true;
			return;
		}
		this.#reading = true;
		this.#owed = false;
		void this.#options.read().then(
			(answer) => {
				this.#reading = false;
				if (this.#done || this.#paused) return;
				this.#failures = 0;
				this.#take(answer);
				this.#next();
			},
			(error: unknown) => {
				this.#reading = false;
				if (this.#done || this.#paused) return;
				if (error instanceof CloudRpcError && error.missing) {
					this.dispose();
					this.#agents = {};
					this.#options.onUnavailable();
					return;
				}
				this.#expire();
				this.#failures++;
				this.#next(Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** (this.#failures - 1)));
			},
		);
	}

	hinted(): void {
		if (this.#done || this.#paused || this.#hint) return;
		this.#hint = setTimeout(() => {
			this.#hint = undefined;
			this.read();
		}, HINT_SETTLE_MS);
	}

	returned(): void {
		if (!this.#paused && this.#owed) this.read();
	}

	dispose(): void {
		this.#done = true;
		clearTimeout(this.#timer);
		clearTimeout(this.#hint);
		this.#timer = this.#hint = undefined;
	}

	#take(answer: ScreensInUse): void {
		const now = this.#now();
		const offset = Date.parse(answer.now) - now;
		const agents: Record<string, AgentAtComputer> = {};
		for (const screen of answer.screens) {
			const until = Date.parse(screen.until) - offset;
			if (!(until > now)) continue;
			const known = agents[screen.staffAgentId];
			if (known && known.until >= until) continue;
			agents[screen.staffAgentId] = { machineId: screen.machineId, since: screen.since, until };
		}
		this.#set(agents);
	}

	#expire(): void {
		const now = this.#now();
		const kept: Record<string, AgentAtComputer> = {};
		let dropped = false;
		for (const [id, agent] of Object.entries(this.#agents)) {
			if (agent.until > now) kept[id] = agent;
			else dropped = true;
		}
		if (dropped) this.#set(kept);
	}

	#set(agents: AgentsAtComputers): void {
		const unchanged = sameAtComputers(this.#agents, agents);
		this.#agents = agents;
		if (unchanged) return;
		this.#options.onChange(agents);
	}

	#next(retry?: number): void {
		clearTimeout(this.#timer);
		this.#timer = undefined;
		if (this.#done || this.#paused) return;
		if (this.#again) {
			this.#again = false;
			this.read();
			return;
		}
		let minEnd = Number.POSITIVE_INFINITY;
		for (const id in this.#agents) {
			if (Object.hasOwn(this.#agents, id)) {
				const until = this.#agents[id]!.until;
				if (until < minEnd) minEnd = until;
			}
		}
		const end = Number.isFinite(minEnd) ? Math.max(0, minEnd - this.#now()) + READ_PAST_END_MS : undefined;
		const wait = end === undefined ? retry : retry === undefined ? end : Math.min(end, retry);
		if (wait === undefined) return;
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			this.#expire();
			this.read();
		}, wait);
	}
}
