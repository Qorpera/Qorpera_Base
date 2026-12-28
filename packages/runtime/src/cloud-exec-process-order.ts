export type CloudExecEvent = Record<string, unknown>;

export const CLOUD_EXEC_ORDER_MS = 5_000;

const paramsOf = (event: CloudExecEvent): Record<string, unknown> => (event.params ?? {}) as Record<string, unknown>;

export interface CloudExecProcessOrder {
	take(event: CloudExecEvent): void;
	stop(): void;
}

// WHY: `codex exec-server` numbers a process's events under a lock but sends them after it, so `process/closed` can
// arrive before `process/exited`. Each event waits for the ones numbered before it, and the end for the exit code.
export function cloudExecProcessOrder(
	deliver: (event: CloudExecEvent) => void,
	waitMs: number = CLOUD_EXEC_ORDER_MS,
): CloudExecProcessOrder {
	const held = new Map<number, CloudExecEvent[]>();
	const newestOutput = new Map<unknown, number>();
	let next = 1;
	let exited = false;
	let ended: CloudExecEvent | undefined;
	let done = false;
	let timer: ReturnType<typeof setTimeout> | undefined;

	const pass = (event: CloudExecEvent): void => {
		if (event.method === "process/closed") ended = event;
		else {
			if (event.method === "process/exited") exited = true;
			deliver(event);
		}
	};
	const finish = (end: CloudExecEvent): void => {
		done = true;
		clearTimeout(timer);
		deliver(end);
	};
	const passHeld = (): void => {
		for (const [seq, events] of [...held].sort(([a], [b]) => a - b)) {
			next = seq + 1;
			for (const event of events) pass(event);
		}
		held.clear();
	};
	const settle = (moved: boolean): void => {
		if (held.size === 0 && ended && exited) {
			finish(ended);
			return;
		}
		if (moved || (held.size === 0 && !ended)) {
			clearTimeout(timer);
			timer = undefined;
		}
		if (timer !== undefined || (held.size === 0 && !ended)) return;
		timer = setTimeout(() => {
			timer = undefined;
			passHeld();
			if (ended) finish(ended);
		}, waitMs);
		timer.unref();
	};

	return {
		take(event) {
			if (done) return;
			if (event.lost === true) {
				passHeld();
				finish(event);
				return;
			}
			const { seq: given, stream } = paramsOf(event);
			const output = event.method === "process/output";
			const numbered = Number.isSafeInteger(given);
			const seq = numbered ? (given as number) : output ? newestOutput.get(stream) : Math.max(...held.keys());
			if (numbered && output) newestOutput.set(stream, seq as number);
			const before = next;
			if (seq !== undefined && (numbered ? seq > next : held.has(seq)))
				held.set(seq, [...(held.get(seq) ?? []), event]);
			else {
				pass(event);
				if (numbered && seq === next) next += 1;
				for (let due = held.get(next); due; due = held.get(next)) {
					held.delete(next);
					next += 1;
					for (const later of due) pass(later);
				}
			}
			settle(next !== before);
		},
		stop() {
			done = true;
			clearTimeout(timer);
		},
	};
}
