export interface AbortScope {
	readonly signal: AbortSignal;
	dispose(): void;
}

interface UnrefTimer {
	unref?: () => void;
}

const MAX_TIMER_MS = 2_147_483_647;

function timeoutReason(): DOMException {
	return new DOMException("The operation was aborted due to timeout", "TimeoutError");
}

export function createAbortScope(parents: readonly (AbortSignal | undefined)[], timeoutMs?: number): AbortScope {
	const scope = new AbortController();
	for (const parent of parents) {
		if (parent?.aborted) {
			scope.abort(parent.reason);
			return { signal: scope.signal, dispose: () => undefined };
		}
	}
	if (timeoutMs !== undefined) {
		if (Number.isNaN(timeoutMs)) {
			throw new RangeError("AbortScope timeoutMs must not be NaN");
		}
		if (timeoutMs <= 0) {
			scope.abort(timeoutReason());
			return { signal: scope.signal, dispose: () => undefined };
		}
	}
	const listeners: Array<readonly [AbortSignal, () => void]> = [];
	let timer: ReturnType<typeof setTimeout> | undefined;
	let disposed = false;
	const dispose = (): void => {
		if (disposed) return;
		disposed = true;
		if (timer !== undefined) {
			clearTimeout(timer);
			timer = undefined;
		}
		for (const [parent, forward] of listeners) parent.removeEventListener("abort", forward);
		listeners.length = 0;
	};
	for (const parent of parents) {
		if (!parent || listeners.some(([seen]) => seen === parent)) continue;
		const forward = (): void => {
			dispose();
			scope.abort(parent.reason);
		};
		parent.addEventListener("abort", forward, { once: true });
		listeners.push([parent, forward]);
	}
	if (timeoutMs !== undefined && Number.isFinite(timeoutMs)) {
		const schedule = (remaining: number): void => {
			const delay = remaining > MAX_TIMER_MS ? MAX_TIMER_MS : remaining;
			timer = setTimeout(() => {
				if (disposed) return;
				const next = remaining - delay;
				if (next > 0) {
					schedule(next);
					return;
				}
				dispose();
				scope.abort(timeoutReason());
			}, delay);
			(timer as UnrefTimer).unref?.();
		};
		schedule(timeoutMs);
	}
	return { signal: scope.signal, dispose };
}

export async function withAbortScope<T>(parent: AbortSignal, use: (signal: AbortSignal) => Promise<T>): Promise<T> {
	const scope = createAbortScope([parent]);
	try {
		return await use(scope.signal);
	} finally {
		scope.dispose();
	}
}

export async function withAbortScopes<T>(
	parents: readonly (AbortSignal | undefined)[],
	use: (signal: AbortSignal) => Promise<T>,
	timeoutMs?: number,
): Promise<T> {
	const scope = createAbortScope(parents, timeoutMs);
	try {
		return await use(scope.signal);
	} finally {
		scope.dispose();
	}
}

export async function withTimeoutScope<T>(
	parent: AbortSignal | undefined,
	timeoutMs: number,
	use: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	const scope = createAbortScope([parent], timeoutMs);
	try {
		return await use(scope.signal);
	} finally {
		scope.dispose();
	}
}

export function withDefaultTimeout<T>(
	signal: AbortSignal | undefined,
	defaultMs: number,
	use: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	return signal ? use(signal) : withAbortScopes([], use, defaultMs);
}
