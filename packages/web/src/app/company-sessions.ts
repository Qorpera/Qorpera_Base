import type { CompanySessionsView } from "../cloud/company-sessions.ts";
import type { RealtimeResource } from "../cloud/realtime.ts";
import { Store, throttle } from "./state.ts";

const REFRESH_MS = 20_000;
const HINT_MS = 1_500;
const HINTS: ReadonlySet<RealtimeResource> = new Set(["surfaces", "activity", "sessions", "staff", "company-file"]);

export interface CompanySessionsState {
	readonly view?: CompanySessionsView;
	readonly failed: boolean;
}

const kept = new WeakMap<object, CompanySessions>();

export class CompanySessions {
	readonly store = new Store<CompanySessionsState>({ failed: false });
	readonly #read: (signal: AbortSignal) => Promise<CompanySessionsView>;
	readonly #signal: AbortSignal;
	readonly #hint = throttle(() => void this.refresh(), HINT_MS);
	#timer: ReturnType<typeof setInterval> | undefined;
	#reading = false;
	#again = false;
	#active = false;

	constructor(read: (signal: AbortSignal) => Promise<CompanySessionsView>, signal: AbortSignal) {
		this.#read = read;
		this.#signal = signal;
		document.addEventListener("visibilitychange", () => this.#active && this.#seen(), { signal });
		signal.addEventListener("abort", () => this.#dispose(), { once: true });
	}

	get state(): CompanySessionsState {
		return this.store.get();
	}

	setActive(active: boolean): void {
		if (this.#active === active || this.#signal.aborted) return;
		this.#active = active;
		if (active) this.#seen();
		else this.#rest();
	}

	hint(resource: RealtimeResource): void {
		if (this.#active && HINTS.has(resource)) this.#hint();
	}

	async refresh(): Promise<void> {
		if (this.#signal.aborted || !this.#active) return;
		if (this.#reading) {
			this.#again = true;
			return;
		}
		this.#reading = true;
		try {
			const view = await this.#read(this.#signal);
			if (!this.#signal.aborted) this.store.set({ view, failed: false });
		} catch {
			if (!this.#signal.aborted) this.store.set({ failed: true });
		} finally {
			this.#reading = false;
			if (this.#again) {
				this.#again = false;
				this.#hint();
			}
		}
	}

	#seen(): void {
		this.#rest();
		if (document.visibilityState === "hidden") return;
		void this.refresh();
		this.#timer = setInterval(() => void this.refresh(), REFRESH_MS);
	}

	#rest(): void {
		clearInterval(this.#timer);
		this.#timer = undefined;
	}

	#dispose(): void {
		this.#rest();
		this.#hint.cancel();
		this.store.dispose();
	}
}

export function attachCompanySessions(owner: object, sessions: CompanySessions): void {
	kept.set(owner, sessions);
}

export function companySessionsOf(owner: object): CompanySessions | undefined {
	return kept.get(owner);
}
