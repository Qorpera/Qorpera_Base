export class Store<T extends object> {
	#value: T;
	readonly #listeners = new Set<(value: T) => void>();
	#scheduled = false;
	#disposed = false;

	constructor(initial: T) {
		this.#value = initial;
	}

	get(): T {
		return this.#value;
	}

	get listenerCount(): number {
		return this.#listeners.size;
	}

	set(patch: Partial<T> | ((current: T) => Partial<T>)): void {
		if (this.#disposed) return;
		const next = typeof patch === "function" ? patch(this.#value) : patch;
		let changed = false;
		for (const key of Object.keys(next) as (keyof T)[]) {
			if (!(key in this.#value) || !Object.is(this.#value[key], next[key])) {
				changed = true;
				break;
			}
		}
		if (!changed) return;
		this.#value = { ...this.#value, ...next };
		this.#notify();
	}

	notify(): void {
		if (this.#disposed) return;
		this.#notify();
	}

	subscribe(listener: (value: T) => void): () => void {
		if (this.#disposed) return () => {};
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	dispose(): void {
		this.#disposed = true;
		this.#listeners.clear();
	}

	#notify(): void {
		if (this.#scheduled) return;
		this.#scheduled = true;
		queueMicrotask(() => {
			this.#scheduled = false;
			for (const listener of this.#listeners) listener(this.#value);
		});
	}
}

export interface CancellableDebounce<A extends unknown[]> {
	(...args: A): void;
	cancel(): void;
}

export interface CancellableThrottle {
	(): void;
	cancel(): void;
	reset(): void;
}

export function debounce<A extends unknown[]>(fn: (...args: A) => void, waitMs: number): CancellableDebounce<A> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const call = (...args: A) => {
		if (timer !== undefined) clearTimeout(timer);
		timer = setTimeout(() => {
			timer = undefined;
			fn(...args);
		}, waitMs);
	};
	const cancel = () => {
		if (timer !== undefined) {
			clearTimeout(timer);
			timer = undefined;
		}
	};
	return Object.assign(call, { cancel });
}

export function throttle(fn: () => void, intervalMs: number): CancellableThrottle {
	let last = Number.NEGATIVE_INFINITY;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const run = () => {
		timer = undefined;
		last = Date.now();
		fn();
	};
	const call = () => {
		if (timer !== undefined) return;
		const wait = last + intervalMs - Date.now();
		if (wait <= 0) run();
		else timer = setTimeout(run, wait);
	};
	const cancel = () => {
		if (timer !== undefined) {
			clearTimeout(timer);
			timer = undefined;
		}
	};
	const reset = () => {
		cancel();
		last = Number.NEGATIVE_INFINITY;
	};
	return Object.assign(call, { cancel, reset });
}
