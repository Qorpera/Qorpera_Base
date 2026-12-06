import { UUID_PATTERN } from "@qorpera/contracts";

export interface HomeFolderSession {
	readonly sessionId: string;
	readonly runId: string;
	readonly staffAgentId: string;
	readonly requestedByUserId: string;
	readonly machineId: string;
	readonly placementId: string;
	readonly bootId: string;
}

export const HOME_FOLDER_REFUSALS = ["HOME_SESSION_ENDED", "HOME_NOT_SHARED"] as const;
export type HomeFolderRefusal = (typeof HOME_FOLDER_REFUSALS)[number];

export type HomeFolderAnswer =
	| { readonly state: "open"; readonly session: HomeFolderSession }
	| { readonly state: "refused"; readonly reason: HomeFolderRefusal };

const SESSION_KEYS = [
	"sessionId",
	"runId",
	"staffAgentId",
	"requestedByUserId",
	"machineId",
	"placementId",
	"bootId",
] as const;

export function parseHomeFolderAnswer(
	value: unknown,
	request: { readonly sessionId: string; readonly placementId: string },
): HomeFolderAnswer {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("HOME_FOLDER_SESSION_INVALID");
	const answer = value as Record<string, unknown>;
	if (answer.schema !== "qorpera.folder-home-session/v1") throw new Error("HOME_FOLDER_SESSION_INVALID");
	if (answer.state === "refused") {
		const reason = answer.reason;
		if (
			Object.keys(answer).length !== 3 ||
			typeof reason !== "string" ||
			!(HOME_FOLDER_REFUSALS as readonly string[]).includes(reason)
		)
			throw new Error("HOME_FOLDER_SESSION_INVALID");
		return { state: "refused", reason: reason as HomeFolderRefusal };
	}
	if (answer.state !== "open" || Object.keys(answer).length !== SESSION_KEYS.length + 2)
		throw new Error("HOME_FOLDER_SESSION_INVALID");
	const session: Record<string, string> = {};
	for (const key of SESSION_KEYS) {
		const id = answer[key];
		if (typeof id !== "string" || !UUID_PATTERN.test(id)) throw new Error("HOME_FOLDER_SESSION_INVALID");
		session[key] = id;
	}
	if (session.sessionId !== request.sessionId || session.placementId !== request.placementId)
		throw new Error("HOME_FOLDER_SESSION_INVALID");
	return { state: "open", session: session as unknown as HomeFolderSession };
}

export interface HomeOutputGateOptions {
	release(): Promise<string | undefined>;
	pass(chunk: Buffer): void;
	fail(why: string): void;
	spacingMs: number;
	burst?: number;
	limitBytes: number;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
}

export class HomeOutputGate {
	readonly #options: HomeOutputGateOptions;
	readonly #now: () => number;
	readonly #sleep: (ms: number) => Promise<void>;
	#waiting: Buffer[] = [];
	#bytes = 0;
	#draining: Promise<void> | undefined;
	#closed = false;
	readonly #burst: number;
	#tokens: number;
	#counted: number;

	constructor(options: HomeOutputGateOptions) {
		this.#options = options;
		this.#now = options.now ?? Date.now;
		this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => globalThis.setTimeout(resolve, ms)));
		this.#burst = Math.max(1, Math.floor(options.burst ?? 1));
		this.#tokens = this.#burst;
		this.#counted = this.#now();
	}

	#wait(): number {
		const now = this.#now();
		const spacing = this.#options.spacingMs;
		const elapsed = Math.max(0, now - this.#counted);
		this.#tokens = spacing > 0 ? Math.min(this.#burst, this.#tokens + elapsed / spacing) : this.#burst;
		this.#counted = now;
		return this.#tokens >= 1 ? 0 : Math.ceil((1 - this.#tokens) * spacing);
	}

	push(chunk: Buffer): void {
		if (this.#closed) return;
		this.#waiting.push(chunk);
		this.#bytes += chunk.byteLength;
		if (this.#bytes > this.#options.limitBytes) {
			this.#stop("HOME_OUTPUT_UNRELEASED");
			return;
		}
		if (!this.#draining) this.#draining = Promise.resolve().then(() => this.#drain());
	}

	async drained(): Promise<void> {
		while (this.#draining) await this.#draining;
	}

	close(): void {
		this.#closed = true;
		this.#waiting = [];
		this.#bytes = 0;
	}

	#stop(why: string): void {
		if (this.#closed) return;
		this.close();
		this.#options.fail(why);
	}

	async #drain(): Promise<void> {
		try {
			while (this.#waiting.length && !this.#closed) {
				for (let wait = this.#wait(); wait > 0; wait = this.#wait()) {
					await this.#sleep(wait);
					if (this.#closed) return;
				}
				if (this.#closed) return;
				this.#tokens -= 1;
				const batch = this.#waiting.splice(0);
				let held: string | undefined;
				try {
					held = await this.#options.release();
				} catch {
					held = "HOME_OUTPUT_UNRELEASED";
				}
				if (this.#closed) return;
				if (held !== undefined) {
					this.#stop(held);
					return;
				}
				for (const chunk of batch) {
					this.#bytes -= chunk.byteLength;
					this.#options.pass(chunk);
				}
			}
		} finally {
			this.#draining = undefined;
		}
	}
}
