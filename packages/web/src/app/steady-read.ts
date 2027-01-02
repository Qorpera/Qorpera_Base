import { CloudRpcError } from "../cloud/client.ts";
import { Store } from "./state.ts";

export interface SteadyState<View> {
	readonly view?: View;
	readonly failed: boolean;
	readonly missing?: boolean;
}

export class SteadyRead<View> {
	readonly store = new Store<SteadyState<View>>({ failed: false });
	readonly #read: (signal: AbortSignal) => Promise<View>;
	readonly #signal: AbortSignal;
	readonly #everyMs: number;
	readonly #betweenMs: number;
	#waiting: ReturnType<typeof setTimeout> | undefined;
	#readAt = Number.NEGATIVE_INFINITY;
	#timer: ReturnType<typeof setInterval> | undefined;
	#reading = false;
	#again = false;
	#active = false;

	constructor(
		read: (signal: AbortSignal) => Promise<View>,
		signal: AbortSignal,
		pace: { readonly everyMs: number; readonly betweenMs: number },
	) {
		this.#read = read;
		this.#signal = signal;
		this.#everyMs = pace.everyMs;
		this.#betweenMs = pace.betweenMs;
		document.addEventListener("visibilitychange", () => this.#active && this.#seen(), { signal });
		signal.addEventListener("abort", () => this.#dispose(), { once: true });
	}

	get state(): SteadyState<View> {
		return this.store.get();
	}

	setActive(active: boolean): void {
		if (this.#active === active || this.#signal.aborted) return;
		this.#active = active;
		if (active) this.#seen();
		else this.#rest();
	}

	soon(): void {
		if (!this.#active || this.#waiting !== undefined || this.state.missing) return;
		const wait = this.#readAt + this.#betweenMs - Date.now();
		if (wait <= 0) {
			void this.refresh();
			return;
		}
		this.#waiting = setTimeout(() => {
			this.#waiting = undefined;
			if (document.visibilityState !== "hidden") this.soon();
		}, wait);
	}

	async refresh(): Promise<void> {
		if (this.#signal.aborted || !this.#active) return;
		if (this.#reading) {
			this.#again = true;
			return;
		}
		this.#reading = true;
		this.#readAt = Date.now();
		try {
			const view = await this.#read(this.#signal);
			if (!this.#signal.aborted) this.store.set({ view, failed: false, missing: false });
		} catch (error) {
			if (this.#signal.aborted) return;
			const missing = error instanceof CloudRpcError && error.missing;
			this.store.set({ failed: true, missing });
			if (missing) this.#rest();
		} finally {
			this.#reading = false;
			if (this.#again) {
				this.#again = false;
				void this.refresh();
			}
		}
	}

	#seen(): void {
		this.#rest();
		if (document.visibilityState === "hidden") return;
		if (this.state.missing) return;
		this.soon();
		this.#timer = setInterval(() => this.soon(), this.#everyMs);
	}

	#rest(): void {
		clearInterval(this.#timer);
		clearTimeout(this.#waiting);
		this.#timer = undefined;
		this.#waiting = undefined;
	}

	#dispose(): void {
		this.#rest();
		this.store.dispose();
	}
}
