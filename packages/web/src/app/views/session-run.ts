import type { CloudSessionRunState } from "@qorpera/cloud-client";
import type { WebSessionRunControl } from "../../cloud/session-run-control.ts";

const RECONCILE_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000, 10_000];

interface RunRenderState {
	readonly runId: string | undefined;
	readonly status: string | undefined;
	readonly canCancel: boolean;
	readonly busy: boolean;
	readonly uncertain: boolean;
	readonly allowCancel: boolean;
	readonly hidden: boolean;
}

export class SessionRunView {
	readonly #control: WebSessionRunControl;
	readonly #sessionId: string;
	readonly #lifetime = new AbortController();
	#staffAgentId: string | undefined;
	#canCancel = false;
	#state: CloudSessionRunState | undefined;
	#request: AbortController | undefined;
	#poll: ReturnType<typeof setTimeout> | undefined;
	#busy = false;
	#uncertain = false;
	#lastRender: RunRenderState | undefined;

	readonly #changed: () => void;
	constructor(control: WebSessionRunControl, sessionId: string, signal: AbortSignal, changed: () => void = () => {}) {
		this.#changed = changed;
		this.#control = control;
		this.#sessionId = sessionId;
		if (signal.aborted) this.dispose();
		else signal.addEventListener("abort", () => this.dispose(), { once: true, signal: this.#lifetime.signal });
		window.addEventListener("online", () => void this.refresh(), { signal: this.#lifetime.signal });
		window.addEventListener("focus", () => void this.refresh(), { signal: this.#lifetime.signal });
		this.#render();
	}

	update(staffAgentId: string | undefined, canCancel: boolean): void {
		if (this.#lifetime.signal.aborted) return;
		this.#canCancel = canCancel;
		if (this.#staffAgentId !== staffAgentId) {
			this.#request?.abort();
			clearTimeout(this.#poll);
			this.#request = undefined;
			this.#state = undefined;
			this.#busy = false;
			this.#uncertain = false;
			this.#staffAgentId = staffAgentId;
			if (staffAgentId) void this.refresh();
		}
		this.#render();
	}

	async refresh(reads = 1): Promise<void> {
		if (this.#lifetime.signal.aborted || !this.#staffAgentId || this.#busy) return;
		clearTimeout(this.#poll);
		const request = new AbortController();
		this.#request = request;
		const signal = request.signal;
		this.#busy = true;
		this.#render();
		try {
			const state = await this.#control.read(this.#sessionId, this.#staffAgentId, signal);
			if (signal.aborted || this.#lifetime.signal.aborted) return;
			this.#state = state;
			this.#uncertain = false;
			if (reads > 1) this.#poll = setTimeout(() => void this.refresh(reads - 1), 1_000);
		} catch {
			if (signal.aborted || this.#lifetime.signal.aborted) return;
		} finally {
			if (this.#request === request) {
				this.#request = undefined;
				this.#busy = false;
				if (!signal.aborted && !this.#lifetime.signal.aborted) this.#render();
			}
		}
	}

	get stoppable(): boolean {
		return Boolean(
			this.#canCancel && this.#state?.run?.canCancel && !this.#uncertain && !this.#lifetime.signal.aborted,
		);
	}
	get stopping(): boolean {
		return this.#uncertain && this.#busy;
	}
	stop(): void {
		const run = this.#state?.run;
		if (run) void this.#cancel(run.runId);
	}

	messageSent(): void {
		if (this.#lifetime.signal.aborted || this.#uncertain) return;
		if (this.#busy && !this.#state) {
			this.#request?.abort();
			this.#request = undefined;
			this.#busy = false;
		}
		void this.refresh(5);
	}

	async #reconcileAfterCancelFailure(attempt = 0): Promise<void> {
		if (this.#lifetime.signal.aborted || !this.#uncertain || !this.#staffAgentId) return;
		await this.refresh();
		if (this.#lifetime.signal.aborted || !this.#uncertain) return;
		const delay = RECONCILE_RETRY_DELAYS_MS[attempt];
		if (delay === undefined) {
			this.#uncertain = false;
			this.#render();
			return;
		}
		clearTimeout(this.#poll);
		this.#poll = setTimeout(() => void this.#reconcileAfterCancelFailure(attempt + 1), delay);
	}

	async #cancel(runId: string): Promise<void> {
		if (
			this.#lifetime.signal.aborted ||
			this.#busy ||
			this.#uncertain ||
			!this.#canCancel ||
			!this.#state?.run?.canCancel ||
			this.#state.run.runId !== runId
		)
			return;
		clearTimeout(this.#poll);
		const request = new AbortController();
		this.#request = request;
		const signal = request.signal;
		this.#busy = true;
		this.#uncertain = true;
		this.#state = undefined;
		this.#render();
		let confirmed = false;
		try {
			await this.#control.cancel(this.#sessionId, runId, signal);
			if (signal.aborted || this.#lifetime.signal.aborted) return;
			confirmed = true;
		} catch {
			if (signal.aborted || this.#lifetime.signal.aborted) return;
		} finally {
			if (this.#request === request) {
				this.#request = undefined;
				this.#busy = false;
				if (!signal.aborted && !this.#lifetime.signal.aborted) this.#render();
			}
		}
		if (this.#lifetime.signal.aborted) return;
		if (confirmed) await this.refresh();
		else await this.#reconcileAfterCancelFailure(0);
	}

	#render(): void {
		const run = this.#state?.run;
		const hidden = !this.#staffAgentId || this.#lifetime.signal.aborted || (!run && !this.#uncertain);
		const next: RunRenderState = {
			runId: run?.runId,
			status: run?.status,
			canCancel: Boolean(run?.canCancel),
			busy: this.#busy,
			uncertain: this.#uncertain,
			allowCancel: this.#canCancel,
			hidden,
		};
		const prev = this.#lastRender;
		if (
			prev &&
			prev.runId === next.runId &&
			prev.status === next.status &&
			prev.canCancel === next.canCancel &&
			prev.busy === next.busy &&
			prev.uncertain === next.uncertain &&
			prev.allowCancel === next.allowCancel &&
			prev.hidden === next.hidden
		)
			return;
		this.#lastRender = next;
		this.#changed();
	}

	dispose(): void {
		this.#lifetime.abort();
		this.#request?.abort();
		clearTimeout(this.#poll);
		this.#state = undefined;
	}
}
