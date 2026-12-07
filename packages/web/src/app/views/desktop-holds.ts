import type { MemberAgentMachines, MemberDesktopHold } from "@qorpera/cloud-client/cloud-member-company-computer";
import { withAbortScopes } from "../../cloud/abort-scope.ts";
import type { WebCompanyComputer } from "../../cloud/computer.ts";

export const RELEASE_RETRY_MS = [2000, 4000, 8000, 15_000];
export const HOLD_CALL_MS = 15_000;
const SETTLE_ROUNDS = 3;
const HOLDING_ROUNDS = 3;

export type DesktopTake =
	| { readonly state: "ok" }
	| Extract<MemberDesktopHold, { state: "refused" }>
	| { readonly state: "uncertain" }
	| { readonly state: "called-off" }
	| { readonly state: "releasing" };

export type DesktopRelease = "asking" | "failed" | "pending";

export interface DesktopSeat {
	readonly epoch: number;
	readonly seat: number;
}

interface Hold {
	readonly machineId: string;
	readonly agents: Set<string>;
	epoch: number | undefined;
	state: "queued" | "taking" | "held" | "maybe" | undefined;
	mine: number | undefined;
	unanswered: boolean;
	press: string | undefined;
	seen: number | undefined;
	take?: object;
	pending?: Promise<DesktopTake>;
	calling: boolean;
	callEpoch: number | undefined;
	callSeat: number | null;
	reason: "handed_back" | "closed";
	asking?: Promise<boolean>;
	tries: number;
	failed: boolean;
	timer?: ReturnType<typeof setTimeout>;
	gone?: boolean;
}

export class DesktopHoldLedger {
	readonly #computer: WebCompanyComputer | undefined;
	readonly #holds = new Map<string, Hold>();
	readonly #givenBack = new Set<string>();
	readonly #agentsGivenBack = new Set<string>();
	#pageGivenBack = false;
	readonly #listeners = new Set<() => void>();
	readonly #attempts = new WeakMap<Promise<DesktopTake>, { readonly hold: Hold; readonly ticket: object }>();
	readonly #finishing = new Map<string, number>();
	#left = false;
	#releases = 0;
	readonly #machineReleasedAt = new Map<string, number>();
	readonly #agentReleasedAt = new Map<string, number>();
	#pageReleasedAt = 0;
	readonly #moves = new Map<string, { readonly going: Set<Promise<void>>; unsure: number }>();

	constructor(computer: WebCompanyComputer | undefined, signal?: AbortSignal) {
		this.#computer = computer;
		if (signal?.aborted) {
			this.#left = true;
			return;
		}
		if (typeof window !== "undefined")
			window.addEventListener("pagehide", () => this.#hidden(), signal ? { signal } : undefined);
		signal?.addEventListener(
			"abort",
			() => {
				this.#left = true;
				this.leave();
			},
			{ once: true },
		);
	}

	moveGoing(machineId: string, moved: Promise<void>): void {
		const entry = this.#movesOf(machineId);
		entry.going.add(moved);
		void moved.finally(() => {
			entry.going.delete(moved);
			this.#pruneMoves(machineId);
		});
	}

	moveUnsure(machineId: string, until: number): void {
		const entry = this.#movesOf(machineId);
		entry.unsure = Math.max(entry.unsure, until);
	}

	async movesSettled(machineId: string, signal: AbortSignal): Promise<boolean> {
		let settled = true;
		for (;;) {
			const entry = this.#moves.get(machineId);
			if (!entry || signal.aborted) return settled;
			if (entry.going.size > 0) {
				settled = false;
				await new Promise<void>((resolve, reject) => {
					const onAbort = () => resolve();
					signal.addEventListener("abort", onAbort, { once: true });
					Promise.all(entry.going).then(
						() => {
							signal.removeEventListener("abort", onAbort);
							resolve();
						},
						(error) => {
							signal.removeEventListener("abort", onAbort);
							if (!signal.aborted) reject(error);
						},
					);
				});
				continue;
			}
			const unsure = entry.unsure - Date.now();
			if (unsure <= 0) {
				this.#pruneMoves(machineId);
				return settled;
			}
			settled = false;
			await new Promise<void>((resolve) => {
				const done = () => {
					clearTimeout(timer);
					signal.removeEventListener("abort", done);
					resolve();
				};
				const timer = setTimeout(done, unsure);
				signal.addEventListener("abort", done, { once: true });
			});
		}
	}

	#movesOf(machineId: string): { readonly going: Set<Promise<void>>; unsure: number } {
		let entry = this.#moves.get(machineId);
		if (!entry) {
			entry = { going: new Set(), unsure: Number.NEGATIVE_INFINITY };
			this.#moves.set(machineId, entry);
		}
		return entry;
	}

	#pruneMoves(machineId: string): void {
		const entry = this.#moves.get(machineId);
		if (entry && entry.going.size === 0 && entry.unsure <= Date.now()) this.#moves.delete(machineId);
	}

	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	has(agentId: string): boolean {
		return [...this.#holds.values()].some((hold) => hold.agents.has(agentId) && this.#busy(hold));
	}

	releasing(machineId: string): DesktopRelease | undefined {
		const hold = this.#holds.get(machineId);
		if (!hold?.calling) return undefined;
		return hold.asking ? "asking" : hold.failed ? "failed" : "pending";
	}

	holder(machineId: string): DesktopSeat | undefined {
		const hold = this.#holds.get(machineId);
		return hold?.state === "held" && !hold.calling && hold.epoch !== undefined && hold.mine !== undefined
			? { epoch: hold.epoch, seat: hold.mine }
			: undefined;
	}

	mayHold(machineId: string): boolean {
		const hold = this.#holds.get(machineId);
		return hold !== undefined && (hold.state !== undefined || this.#busy(hold));
	}

	epochOf(machineId: string): number | undefined {
		return this.#holds.get(machineId)?.epoch;
	}

	stamp(): number {
		return this.#releases;
	}

	releasedSince(machineId: string | undefined, agentId: string, at: number): boolean {
		return (
			this.#pageReleasedAt > at ||
			(this.#agentReleasedAt.get(agentId) ?? 0) > at ||
			(machineId !== undefined && (this.#machineReleasedAt.get(machineId) ?? 0) > at)
		);
	}

	take(machineId: string, agentId: string, pressedAt?: number): Promise<DesktopTake> {
		const computer = this.#computer;
		if (!computer || this.#left) return Promise.resolve({ state: "uncertain" });
		if (pressedAt !== undefined && this.releasedSince(machineId, agentId, pressedAt))
			return Promise.resolve({ state: "called-off" });
		const hold = this.#holds.get(machineId) ?? this.#entry(machineId);
		hold.agents.add(agentId);
		if (this.holder(machineId) !== undefined) return Promise.resolve({ state: "ok" });
		if ((hold.state === "queued" || hold.state === "taking") && hold.pending && hold.take) return hold.pending;
		const ticket = {};
		hold.take = ticket;
		this.#state(hold, "queued");
		this.#givenBack.delete(machineId);
		if (hold.unanswered && !hold.calling) this.#void(hold);
		const mine = () => !this.#left && !hold.gone && this.#holds.get(machineId) === hold && hold.take === ticket;
		const pending = (async (): Promise<DesktopTake> => {
			if (hold.calling && !(await this.#settle(hold))) {
				if (!mine() || (pressedAt !== undefined && this.releasedSince(machineId, agentId, pressedAt)))
					return { state: "called-off" };
				if (hold.state === "queued") this.#state(hold, undefined);
				return { state: "releasing" };
			}
			if (!mine() || hold.state !== "queued" || hold.calling) return { state: "called-off" };
			if (hold.epoch === undefined) await this.#readList(agentId);
			if (!mine() || hold.state !== "queued" || hold.calling) return { state: "called-off" };
			const epoch = hold.epoch;
			if (epoch === undefined) {
				this.#state(hold, undefined);
				return { state: "uncertain" };
			}
			if (pressedAt !== undefined && this.releasedSince(machineId, agentId, pressedAt)) {
				if (hold.state === "queued") this.#state(hold, undefined);
				return { state: "called-off" };
			}
			const press = globalThis.crypto.randomUUID();
			hold.unanswered = true;
			hold.press = press;
			this.#state(hold, "taking");
			let answer: MemberDesktopHold | undefined;
			try {
				answer = await withAbortScopes(
					[],
					(signal) => computer.takeDesktop(machineId, epoch, press, signal),
					HOLD_CALL_MS,
				);
			} catch {
				answer = undefined;
			}
			if (answer && hold.epoch === epoch && hold.press === press) hold.unanswered = false;
			if (hold.gone) {
				if (answer?.state === "ok") computer.handBackOnLeave(machineId, epoch, answer.seat);
				return { state: "called-off" };
			}
			if (answer?.state === "refused" && answer.epoch !== null) this.#learn(hold, answer.epoch);
			if (!mine() || hold.calling) return { state: "called-off" };
			if (hold.epoch !== epoch) {
				if ((hold.state as Hold["state"]) === "taking") this.#state(hold, undefined);
				if (answer?.state === "refused") return answer;
				return { state: "refused", reason: "TAKE_CALLED_OFF", memberName: null, epoch: hold.epoch ?? null };
			}
			if (answer?.state === "ok") {
				hold.mine = answer.seat;
				this.#state(hold, "held");
				return { state: "ok" };
			}
			if (answer?.state === "refused") {
				this.#state(hold, undefined);
				return answer;
			}
			this.#state(hold, "maybe");
			return { state: "uncertain" };
		})();
		hold.pending = pending;
		this.#attempts.set(pending, { hold, ticket });
		void pending.finally(() => {
			if (hold.pending === pending) hold.pending = undefined;
		});
		return pending;
	}

	calledOff(answer: Promise<DesktopTake>): boolean {
		const attempt = this.#attempts.get(answer);
		return (
			attempt !== undefined &&
			(attempt.hold.take !== attempt.ticket || this.#holds.get(attempt.hold.machineId) !== attempt.hold)
		);
	}

	owe(machineId: string, agentId: string, epoch: number, seat: number): void {
		if (this.#left || !this.#computer) return;
		const hold = this.#holds.get(machineId) ?? this.#entry(machineId);
		hold.agents.add(agentId);
		if (hold.epoch !== undefined && epoch < hold.epoch) return;
		this.#learn(hold, epoch);
		if (hold.epoch !== epoch) return;
		hold.seen = Math.max(hold.seen ?? seat, seat);
		this.#changed();
	}

	ended(machineId: string, epoch: number, seat: number): void {
		const hold = this.#holds.get(machineId);
		if (!hold || hold.epoch !== epoch || hold.mine !== seat) return;
		hold.mine = undefined;
		if (hold.state === "held") this.#state(hold, undefined);
		else this.#changed();
	}

	release(machineId: string, agentId?: string, reason: Hold["reason"] = "handed_back", elsewhere = false): void {
		if (this.#left || !this.#computer) return;
		this.#machineReleasedAt.set(machineId, ++this.#releases);
		const hold = this.#holds.get(machineId);
		if (!hold) return;
		if (agentId) hold.agents.add(agentId);
		if (hold.state === "queued") this.#state(hold, undefined);
		hold.take = undefined;
		this.#givenBack.add(machineId);
		const form = this.#form(hold, elsewhere);
		if (!hold.calling && (form === undefined || hold.epoch === undefined)) return;
		if (!hold.calling) {
			hold.calling = true;
			hold.callEpoch = hold.epoch;
			hold.callSeat = form ?? null;
			hold.reason = reason;
		}
		this.#changed();
		void this.#ask(hold);
	}

	releaseOthers(agentId: string, keep: string | undefined): void {
		for (const hold of [...this.#holds.values()])
			if (hold.agents.has(agentId) && hold.machineId !== keep) this.release(hold.machineId, agentId);
	}

	async releaseAgent(agentId: string, reason: Hold["reason"] = "handed_back", elsewhere = false): Promise<boolean> {
		const asks = new Map<Hold, Promise<boolean>>();
		const give = (hold: Hold) => {
			this.release(hold.machineId, agentId, reason, elsewhere);
			if (hold.calling) asks.set(hold, this.#ask(hold));
		};
		if (elsewhere) this.#finishing.set(agentId, (this.#finishing.get(agentId) ?? 0) + 1);
		this.#agentsGivenBack.add(agentId);
		this.#agentReleasedAt.set(agentId, ++this.#releases);
		try {
			for (const hold of [...this.#holds.values()]) if (hold.agents.has(agentId)) give(hold);
			for (let round = 0; ; round++) {
				const answered = await Promise.all(asks.values());
				asks.clear();
				if (!answered.every(Boolean)) return false;
				if (!elsewhere) return !this.has(agentId);
				const list = await this.#readList(agentId);
				if (!list) return false;
				const counts = list.machines.every((row) => {
					const known = this.#holds.get(row.machineId)?.epoch;
					return known === undefined || row.epoch >= known;
				});
				if (counts && !this.has(agentId)) return true;
				if (round >= HOLDING_ROUNDS) return false;
				for (const hold of [...this.#holds.values()]) if (hold.agents.has(agentId) && this.#busy(hold)) give(hold);
			}
		} finally {
			if (elsewhere) {
				const left = (this.#finishing.get(agentId) ?? 1) - 1;
				if (left > 0) this.#finishing.set(agentId, left);
				else this.#finishing.delete(agentId);
			}
		}
	}

	listed(list: MemberAgentMachines, agentId: string): void {
		for (const row of list.machines) {
			const hold = this.#holds.get(row.machineId) ?? this.#entry(row.machineId);
			if (hold.epoch !== undefined && row.epoch < hold.epoch) continue;
			this.#coveredBy(hold, agentId);
			hold.agents.add(agentId);
			this.#learn(hold, row.epoch);
			const own = row.control?.mine === true && row.control.seat !== null ? row.control : null;
			if (
				own !== null &&
				own.epoch === row.epoch &&
				(this.#givenBack.has(row.machineId) || [...hold.agents].some((agent) => this.#finishing.has(agent)))
			) {
				const seat = own.seat ?? 0;
				hold.seen = Math.max(hold.seen ?? seat, seat);
				this.#changed();
			}
			if (hold.calling) continue;
			if (
				hold.state === "maybe" &&
				own !== null &&
				own.epoch === hold.epoch &&
				hold.press !== undefined &&
				own.press === hold.press
			) {
				hold.unanswered = false;
				hold.mine = own.seat ?? undefined;
				this.#state(hold, "held");
			}
		}
	}

	leave(): void {
		this.#pageReleasedAt = ++this.#releases;
		for (const hold of this.#holds.values()) {
			hold.gone = true;
			clearTimeout(hold.timer);
			const epoch = hold.calling ? hold.callEpoch : hold.epoch;
			const seat = hold.calling ? hold.callSeat : this.#form(hold, false);
			if (epoch !== undefined && seat !== undefined) this.#computer?.handBackOnLeave(hold.machineId, epoch, seat);
		}
		if (!this.#holds.size) return;
		this.#holds.clear();
		this.#changed();
	}

	#hidden(): void {
		if (this.#left) return;
		this.#pageReleasedAt = ++this.#releases;
		this.#pageGivenBack = true;
		for (const hold of [...this.#holds.values()]) {
			this.release(hold.machineId);
			if (hold.calling && hold.callEpoch !== undefined)
				this.#computer?.handBackOnLeave(hold.machineId, hold.callEpoch, hold.callSeat);
		}
	}

	#form(hold: Hold, elsewhere: boolean): number | null | undefined {
		if (hold.unanswered) return null;
		const seats = [hold.mine, elsewhere ? hold.seen : undefined].filter((seat) => seat !== undefined);
		return seats.length ? Math.max(...seats) : undefined;
	}

	#void(hold: Hold): void {
		if (hold.epoch === undefined) return;
		hold.calling = true;
		hold.callEpoch = hold.epoch;
		hold.callSeat = null;
		hold.reason = "handed_back";
		this.#changed();
		void this.#ask(hold);
	}

	#coveredBy(hold: Hold, agentId: string): void {
		if (!hold.agents.has(agentId) && (this.#pageGivenBack || this.#agentsGivenBack.has(agentId)))
			this.#givenBack.add(hold.machineId);
	}

	#entry(machineId: string): Hold {
		const hold: Hold = {
			machineId,
			agents: new Set(),
			epoch: undefined,
			state: undefined,
			mine: undefined,
			unanswered: false,
			press: undefined,
			seen: undefined,
			calling: false,
			callEpoch: undefined,
			callSeat: null,
			reason: "handed_back",
			tries: 0,
			failed: false,
		};
		this.#holds.set(machineId, hold);
		return hold;
	}

	#learn(hold: Hold, epoch: number): void {
		if (hold.epoch !== undefined && epoch <= hold.epoch) return;
		const moved = hold.epoch !== undefined;
		hold.epoch = epoch;
		hold.mine = undefined;
		hold.unanswered = false;
		hold.seen = undefined;
		hold.press = undefined;
		if (moved && !hold.calling && (hold.state === "held" || hold.state === "maybe")) hold.state = undefined;
		this.#changed();
	}

	#busy(hold: Hold): boolean {
		return hold.unanswered || hold.mine !== undefined || hold.seen !== undefined || hold.calling;
	}

	#state(hold: Hold, state: Hold["state"]): void {
		hold.state = state;
		this.#changed();
	}

	async #readList(agentId: string): Promise<MemberAgentMachines | undefined> {
		const computer = this.#computer;
		if (!computer || this.#left) return undefined;
		try {
			const list = await withAbortScopes([], (signal) => computer.agentMachines(agentId, signal), HOLD_CALL_MS);
			if (this.#left) return undefined;
			this.listed(list, agentId);
			return list;
		} catch {
			return undefined;
		}
	}

	#ask(hold: Hold): Promise<boolean> {
		if (hold.asking) return hold.asking;
		if (!hold.calling) return Promise.resolve(true);
		const computer = this.#computer;
		const epoch = hold.callEpoch;
		const seat = hold.callSeat;
		if (!computer || epoch === undefined || this.#left || this.#holds.get(hold.machineId) !== hold)
			return Promise.resolve(false);
		clearTimeout(hold.timer);
		hold.timer = undefined;
		const asking = (async () => {
			try {
				const answer = await withAbortScopes(
					[],
					(signal) => computer.handBackDesktop(hold.machineId, hold.reason, epoch, seat, signal),
					HOLD_CALL_MS,
				);
				hold.asking = undefined;
				if (this.#left || this.#holds.get(hold.machineId) !== hold) return false;
				hold.failed = false;
				hold.tries = 0;
				hold.calling = false;
				hold.callEpoch = undefined;
				hold.callSeat = null;
				this.#learn(hold, answer.epoch);
				if (seat !== null && answer.epoch === epoch && hold.epoch === epoch) {
					if (hold.mine !== undefined && hold.mine <= seat) hold.mine = undefined;
					if (hold.seen !== undefined && hold.seen <= seat) hold.seen = undefined;
				}
				if (answer.holding && answer.epoch === hold.epoch && answer.seat !== null)
					hold.seen = Math.max(hold.seen ?? answer.seat, answer.seat);
				if (hold.state !== "queued") hold.state = undefined;
				this.#changed();
				return true;
			} catch {
				hold.asking = undefined;
				if (this.#holds.get(hold.machineId) !== hold || this.#left) return false;
				hold.failed = true;
				hold.tries++;
				hold.timer = setTimeout(() => void this.#ask(hold), this.#wait(hold.tries));
				this.#changed();
				return false;
			}
		})();
		hold.asking = asking;
		this.#changed();
		return asking;
	}

	async #settle(hold: Hold): Promise<boolean> {
		for (let round = 0; round < SETTLE_ROUNDS; round++) {
			if (this.#holds.get(hold.machineId) !== hold || !hold.calling) return true;
			if (!(await this.#ask(hold))) return false;
		}
		return this.#holds.get(hold.machineId) !== hold || !hold.calling;
	}

	#wait(tries: number): number {
		return RELEASE_RETRY_MS[Math.min(Math.max(tries, 1), RELEASE_RETRY_MS.length) - 1] as number;
	}

	#changed(): void {
		for (const listener of [...this.#listeners]) listener();
	}
}
