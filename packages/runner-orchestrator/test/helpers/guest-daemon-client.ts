import type { LxdExecPipeRequest, LxdExecPipeResult, LxdInstanceExecPipeClient } from "../../src/lxd-client.ts";

export interface GuestDaemonFrame extends Record<string, unknown> {
	readonly id: string;
}

export interface GuestDaemonFake {
	readonly schema: string;
	readonly ready?: Record<string, unknown> | false;
	reply(
		frame: GuestDaemonFrame,
		session: number,
	): Record<string, unknown> | undefined | Promise<Record<string, unknown> | undefined>;
}

export class GuestDaemonClient implements LxdInstanceExecPipeClient {
	readonly #fake: GuestDaemonFake;
	readonly #open = new Map<number, () => void>();
	#sessions = 0;

	constructor(fake: GuestDaemonFake) {
		this.#fake = fake;
	}

	get sessions(): number {
		return this.#sessions;
	}

	get open(): readonly number[] {
		return [...this.#open.keys()];
	}

	drop(session: number): void {
		this.#open.get(session)?.();
	}

	async execInstancePipe(
		_project: string,
		_name: string,
		request: LxdExecPipeRequest,
		signal: AbortSignal,
	): Promise<LxdExecPipeResult> {
		return this.#run(request, signal);
	}

	async #run(request: LxdExecPipeRequest, signal: AbortSignal): Promise<LxdExecPipeResult> {
		const session = ++this.#sessions;
		const { schema, ready } = this.#fake;
		const print = (frame: Record<string, unknown>) =>
			request.stdout?.(Buffer.from(`${JSON.stringify({ schema, ...frame })}\n`));
		const ended = new Promise<void>((resolve) => {
			this.#open.set(session, resolve);
			signal.addEventListener("abort", () => resolve(), { once: true });
		});
		if (ready !== false) print({ type: "ready", ...ready });
		void (async () => {
			const working: Promise<void>[] = [];
			let text = "";
			for await (const chunk of request.stdin as AsyncIterable<Uint8Array>) {
				text += Buffer.from(chunk).toString("utf8");
				const lines = text.split("\n");
				text = lines.pop() ?? "";
				for (const line of lines) {
					const frame = JSON.parse(line) as GuestDaemonFrame;
					working.push(
						Promise.resolve(this.#fake.reply(frame, session)).then((reply) => {
							if (reply && this.#open.has(session)) print({ type: "reply", id: frame.id, ...reply });
						}),
					);
				}
			}
			await Promise.all(working);
			this.#open.get(session)?.();
		})();
		await ended;
		this.#open.delete(session);
		return { exitCode: 0, stdout: Buffer.alloc(0), stderrTail: Buffer.alloc(0) };
	}
}
