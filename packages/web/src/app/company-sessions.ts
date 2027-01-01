import { CloudRpcError } from "../cloud/client.ts";
import type { CompanySessionsView } from "../cloud/company-sessions.ts";
import type { RealtimeResource } from "../cloud/realtime.ts";
import { Store } from "./state.ts";

const REFRESH_MS = 60_000;
const BETWEEN_MS = 20_000;
const HINTS: ReadonlySet<RealtimeResource> = new Set(["surfaces", "activity", "sessions", "staff", "company-file"]);

export interface CompanySessionsState {
	readonly view?: CompanySessionsView;
	readonly failed: boolean;
	readonly missing?: boolean;
}

const kept = new WeakMap<object, CompanySessions>();

export class CompanySessions {
	readonly store = new Store<CompanySessionsState>({ failed: false });
	readonly #read: (signal: AbortSignal) => Promise<CompanySessionsView>;
	readonly #signal: AbortSignal;
	#hinted: ReturnType<typeof setTimeout> | undefined;
	#readAt = Number.NEGATIVE_INFINITY;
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
		if (!this.#active || !HINTS.has(resource) || this.#hinted !== undefined || this.state.missing) return;
		this.#hinted = setTimeout(
			() => {
				this.#hinted = undefined;
				if (document.visibilityState !== "hidden") void this.refresh();
			},
			Math.max(0, this.#readAt + BETWEEN_MS - Date.now()),
		);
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
		void this.refresh();
		this.#timer = setInterval(() => void this.refresh(), REFRESH_MS);
	}

	#rest(): void {
		clearInterval(this.#timer);
		clearTimeout(this.#hinted);
		this.#timer = undefined;
		this.#hinted = undefined;
	}

	#dispose(): void {
		this.#rest();
		this.store.dispose();
	}
}

export function attachCompanySessions(owner: object, sessions: CompanySessions): void {
	kept.set(owner, sessions);
}

export function companySessionsOf(owner: object): CompanySessions | undefined {
	return kept.get(owner);
}
