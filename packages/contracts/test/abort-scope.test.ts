import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createAbortScope,
	withAbortScope,
	withAbortScopes,
	withDefaultTimeout,
	withTimeoutScope,
} from "../src/abort-scope.ts";

describe("abort-scope", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("attaches zero listeners to live parents when any parent is already aborted", () => {
		const live = new AbortController();
		const aborted = new AbortController();
		aborted.abort(new Error("already stopped"));

		const addSpy = vi.spyOn(live.signal, "addEventListener");
		const removeSpy = vi.spyOn(live.signal, "removeEventListener");

		const scope = createAbortScope([live.signal, aborted.signal], 5_000);
		expect(scope.signal.aborted).toBe(true);
		expect(scope.signal.reason).toBe(aborted.signal.reason);
		expect(addSpy).not.toHaveBeenCalled();
		expect(removeSpy).not.toHaveBeenCalled();
		scope.dispose();
	});

	it("immediately clears sibling parent listeners and timeout timer when the first parent aborts", () => {
		vi.useFakeTimers();
		const parentA = new AbortController();
		const parentB = new AbortController();
		const addB = vi.spyOn(parentB.signal, "addEventListener");
		const removeB = vi.spyOn(parentB.signal, "removeEventListener");

		const scope = createAbortScope([parentA.signal, parentB.signal], 10_000);
		expect(addB).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(1);

		const reason = new Error("parentA aborted");
		parentA.abort(reason);
		expect(scope.signal.aborted).toBe(true);
		expect(scope.signal.reason).toBe(reason);
		expect(removeB).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("immediately clears parent listeners when timeout fires before dispose", () => {
		vi.useFakeTimers();
		const parent = new AbortController();
		const removeSpy = vi.spyOn(parent.signal, "removeEventListener");

		const scope = createAbortScope([parent.signal], 500);
		expect(scope.signal.aborted).toBe(false);
		vi.advanceTimersByTime(500);

		expect(scope.signal.aborted).toBe(true);
		expect(scope.signal.reason).toBeInstanceOf(DOMException);
		expect((scope.signal.reason as DOMException).name).toBe("TimeoutError");
		expect(removeSpy).toHaveBeenCalledTimes(1);
	});

	it("deduplicates repeated parent signals so only one listener is registered", () => {
		const parent = new AbortController();
		const addSpy = vi.spyOn(parent.signal, "addEventListener");
		const removeSpy = vi.spyOn(parent.signal, "removeEventListener");

		const scope = createAbortScope([parent.signal, undefined, parent.signal]);
		expect(addSpy).toHaveBeenCalledTimes(1);
		scope.dispose();
		expect(removeSpy).toHaveBeenCalledTimes(1);
	});

	it("validates timeoutMs for NaN, non-positive values, Infinity, and delays past 32-bit timer cap", () => {
		vi.useFakeTimers();
		expect(() => createAbortScope([], Number.NaN)).toThrow(RangeError);

		const zeroScope = createAbortScope([], 0);
		expect(zeroScope.signal.aborted).toBe(true);
		expect((zeroScope.signal.reason as DOMException).name).toBe("TimeoutError");
		expect(vi.getTimerCount()).toBe(0);

		const negScope = createAbortScope([], -50);
		expect(negScope.signal.aborted).toBe(true);
		expect((negScope.signal.reason as DOMException).name).toBe("TimeoutError");

		const infScope = createAbortScope([], Number.POSITIVE_INFINITY);
		expect(infScope.signal.aborted).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
		infScope.dispose();

		const largeDelay = 2_147_483_647 + 5_000;
		const longScope = createAbortScope([], largeDelay);
		expect(longScope.signal.aborted).toBe(false);
		vi.advanceTimersByTime(2_147_483_647);
		expect(longScope.signal.aborted).toBe(false);
		vi.advanceTimersByTime(4_999);
		expect(longScope.signal.aborted).toBe(false);
		vi.advanceTimersByTime(1);
		expect(longScope.signal.aborted).toBe(true);
		expect((longScope.signal.reason as DOMException).name).toBe("TimeoutError");
	});

	it("disposes scoped helpers cleanly after async callbacks settle", async () => {
		const parent = new AbortController();
		const removeSpy = vi.spyOn(parent.signal, "removeEventListener");

		const a = await withAbortScope(parent.signal, async (signal) => {
			expect(signal.aborted).toBe(false);
			return "ok";
		});
		expect(a).toBe("ok");

		const b = await withAbortScopes([parent.signal], async () => 2, 5_000);
		expect(b).toBe(2);

		const c = await withTimeoutScope(parent.signal, 5_000, async () => 3);
		expect(c).toBe(3);

		const d = await withDefaultTimeout(undefined, 5_000, async (signal) => {
			expect(signal.aborted).toBe(false);
			return 4;
		});
		expect(d).toBe(4);

		expect(removeSpy).toHaveBeenCalledTimes(3);
	});
});
