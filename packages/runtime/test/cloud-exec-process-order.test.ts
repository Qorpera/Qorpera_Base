import { type CloudExecEvent, cloudExecProcessOrder } from "@qorpera/runtime/cloud-exec-process-order";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const output = (chunk: string, seq?: number, stream = "stdout"): CloudExecEvent => ({
	method: "process/output",
	params: { chunk, stream, ...(seq === undefined ? {} : { seq }) },
});
const exited = (seq: number): CloudExecEvent => ({ method: "process/exited", params: { seq, exitCode: 0 } });
const closed = (seq: number): CloudExecEvent => ({ method: "process/closed", params: { seq } });

function taking(events: readonly CloudExecEvent[]) {
	const got: string[] = [];
	const order = cloudExecProcessOrder((event) => {
		const { chunk } = (event.params ?? {}) as { chunk?: string };
		got.push(event.lost ? "lost" : (chunk ?? String(event.method).slice(8)));
	}, 1_000);
	for (const event of events) order.take(event);
	return { got, order };
}

it("gives events in the order of their numbers, at once when none is missing", () => {
	expect(taking([output("a", 1), exited(2), closed(3)]).got).toEqual(["a", "exited", "closed"]);
	expect(taking([closed(4), exited(3), output("b", 2, "stderr"), output("a", 1)]).got).toEqual([
		"a",
		"b",
		"exited",
		"closed",
	]);
	expect(vi.getTimerCount()).toBe(0);
});

it("keeps the unnumbered end of a masked stream behind that stream's last output", () => {
	expect(taking([output("a", 1), closed(4), output("b", 2), output("b-tail"), exited(3)]).got).toEqual([
		"a",
		"b",
		"b-tail",
		"exited",
		"closed",
	]);
	expect(taking([output("b", 2), output("b-tail"), output("a", 1, "stderr"), exited(3), closed(4)]).got).toEqual([
		"a",
		"b",
		"b-tail",
		"exited",
		"closed",
	]);
});

it("waits a bounded time for a missing event, then gives what it has and drops nothing that comes later", () => {
	const { got, order } = taking([output("b", 2)]);
	vi.advanceTimersByTime(999);
	expect(got).toEqual([]);
	vi.advanceTimersByTime(1);
	expect(got).toEqual(["b"]);
	order.take(output("a", 1));
	order.take(closed(4));
	expect(got).toEqual(["b", "a"]);
	vi.advanceTimersByTime(1_000);
	expect(got).toEqual(["b", "a", "closed"]);
	order.take(exited(3));
	expect(got).toHaveLength(3);
	expect(vi.getTimerCount()).toBe(0);
});

it("gives a lost connection as lost, after the output it holds, and stops when told", () => {
	const lost = { method: "process/closed", lost: true };
	expect(taking([output("b", 2), closed(4), lost, exited(3)]).got).toEqual(["b", "lost"]);
	const { got, order } = taking([output("b", 2)]);
	order.stop();
	vi.advanceTimersByTime(5_000);
	expect(got).toEqual([]);
	expect(vi.getTimerCount()).toBe(0);
});
