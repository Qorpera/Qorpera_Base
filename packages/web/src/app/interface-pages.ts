import { CloudRpcError } from "../cloud/client.ts";
import type { InterfacePageCalls, InterfacePageName, MemberInterfacePages } from "../cloud/interface-pages.ts";

export type InterfacePagesState = MemberInterfacePages;

const POLL_MS = 60_000;

export class CompanyInterfacePages {
	readonly #calls: InterfacePageCalls;
	readonly #publishTo: (state: InterfacePagesState | undefined) => void;
	readonly #stop = new AbortController();
	#poll?: ReturnType<typeof setInterval>;
	#reading: Promise<void> | null = null;
	#again: Promise<void> | null = null;
	#shown: string | undefined;
	#changes = 0;
	#changing: Promise<void> = Promise.resolve();

	constructor(
		calls: InterfacePageCalls,
		publish: (state: InterfacePagesState | undefined) => void,
		signal: AbortSignal,
	) {
		this.#calls = calls;
		this.#publishTo = publish;
		signal.addEventListener("abort", () => this.dispose(), { once: true, signal: this.#stop.signal });
	}

	open(): void {
		if (this.#stop.signal.aborted || this.#poll) return;
		const listen = { signal: this.#stop.signal };
		const shows = () => document.visibilityState === "visible";
		let lastFront: { type: string; at: number } | undefined;
		const onFront = (event: Event) => {
			if (!shows()) return;
			const now = Date.now();
			if (lastFront && lastFront.type !== event.type && now - lastFront.at < 250) return;
			lastFront = { type: event.type, at: now };
			void this.refresh();
		};
		window.addEventListener("focus", onFront, listen);
		document.addEventListener("visibilitychange", onFront, listen);
		this.#poll = setInterval(() => void (shows() && this.refresh()), POLL_MS);
		void this.refresh();
	}

	dispose(): void {
		if (this.#stop.signal.aborted) return;
		this.#stop.abort();
		clearInterval(this.#poll);
	}

	hide(page: InterfacePageName, hidden: boolean): Promise<void> {
		const run = () => this.#change(page, hidden);
		const next = this.#changing.then(run, run);
		this.#changing = next.catch(() => {});
		return next;
	}

	async #change(page: InterfacePageName, hidden: boolean): Promise<void> {
		if (this.#stop.signal.aborted) return;
		this.#changes++;
		let state: InterfacePagesState;
		try {
			state = await this.#calls.hide(page, hidden, this.#stop.signal);
		} catch (error) {
			this.#changes++;
			await this.refresh();
			throw error;
		}
		if (this.#stop.signal.aborted) return;
		this.#changes++;
		this.#publish(state);
	}

	#publish(state: InterfacePagesState | undefined): void {
		const shown = JSON.stringify(state ?? null);
		if (shown === this.#shown) return;
		this.#shown = shown;
		this.#publishTo(state);
	}

	refresh(): Promise<void> {
		if (this.#stop.signal.aborted) return Promise.resolve();
		if (this.#reading) {
			const next = () => {
				this.#again = null;
				return this.refresh();
			};
			this.#again ??= this.#reading.then(next, next);
			return this.#again;
		}
		this.#reading = this.#read().finally(() => {
			this.#reading = null;
		});
		return this.#reading;
	}

	async #read(): Promise<void> {
		const changes = this.#changes;
		let state: InterfacePagesState | undefined;
		try {
			state = await this.#calls.list(this.#stop.signal);
		} catch (error) {
			if (!(error instanceof CloudRpcError && (error.missing || error.denied))) return;
			state = undefined;
		}
		if (this.#stop.signal.aborted || changes !== this.#changes) return;
		this.#publish(state);
	}
}
