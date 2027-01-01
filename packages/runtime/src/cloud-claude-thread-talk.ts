import { randomUUID } from "node:crypto";
import type { Writable } from "node:stream";

export const CLAUDE_THREAD_INTERRUPT_MS = 10_000;
const MAX_WORDS_BYTES = 4 * 1024 * 1024;
const HEARD = /^\{"type":"(?:user|assistant|system|control_response)"|"type":"result"/;

type Fields = Record<string, unknown>;

interface Word {
	readonly resolve: () => void;
	readonly reject: (error: Error) => void;
}

export const claudeTakesWords = (words: string): boolean =>
	words.trim() !== "" && Buffer.byteLength(words) <= MAX_WORDS_BYTES;

// WHY: Claude Code runs a message that starts with a slash as one of its own commands. The line break stops that, but said
// during a step such a message still waits for the end of the whole turn. A space of no width in front lets it in at once.
function message(words: string, uuid: string): string {
	return `${JSON.stringify({
		type: "user",
		message: { role: "user", content: [{ type: "text", text: `\n${/^\s*\//.test(words) ? "\u200b" : ""}${words}` }] },
		uuid,
	})}\n`;
}

export class ClaudeThreadTalk {
	readonly #stdin: Writable;
	readonly #kill: () => void;
	readonly #recorded: (conversationId: string, row: string, ended: () => boolean) => Promise<boolean>;
	readonly #onTaken: () => void;
	readonly #interruptMs: number;
	readonly #words = new Map<string, Word>();
	readonly #asked = new Map<string, (answer: Fields) => void>();
	readonly #quiet = new Set<() => void>();
	readonly #taking = new Set<Promise<void>>();
	readonly #begun: Promise<boolean>;
	#begin: (begun: boolean) => void = () => undefined;
	readonly #over: Promise<void>;
	#end: () => void = () => undefined;
	#shut = false;
	#ended = false;
	#ending: Promise<void> | undefined;
	#turn = false;
	#interrupting: Promise<void> | undefined;
	conversationId: string | undefined;
	lastRow: string | undefined;

	constructor(options: {
		readonly stdin: Writable;
		readonly kill: () => void;
		readonly recorded: (conversationId: string, row: string, ended: () => boolean) => Promise<boolean>;
		readonly onTaken: () => void;
		readonly resumed?: string | undefined;
		readonly interruptMs?: number;
	}) {
		this.conversationId = options.resumed;
		this.#stdin = options.stdin;
		this.#kill = options.kill;
		this.#recorded = options.recorded;
		this.#onTaken = options.onTaken;
		this.#interruptMs = options.interruptMs ?? CLAUDE_THREAD_INTERRUPT_MS;
		this.#begun = new Promise((resolve) => {
			this.#begin = resolve;
		});
		this.#over = new Promise((resolve) => {
			this.#end = resolve;
		});
	}

	get begun(): Promise<boolean> {
		return this.#begun;
	}

	say(words: string): Promise<void> {
		if (!claudeTakesWords(words)) return Promise.reject(new Error("These words cannot be said to Claude"));
		if (this.#shut || this.#ended || this.#interrupting || this.#stdin.destroyed || this.#stdin.writableEnded)
			return Promise.reject(new Error("Claude no longer listens"));
		const uuid = randomUUID();
		return new Promise<void>((resolve, reject) => {
			this.#words.set(uuid, { resolve, reject });
			this.#stdin.write(message(words, uuid), (error) => {
				if (error) this.#lose(uuid);
			});
		});
	}

	#lose(uuid: string): void {
		const word = this.#words.get(uuid);
		this.#words.delete(uuid);
		word?.reject(new Error("Claude did not take these words in"));
		this.#settle();
	}

	#take(uuid: string): void {
		const word = this.#words.get(uuid);
		if (!word) return;
		this.#words.delete(uuid);
		const id = this.conversationId;
		const taking = (id === undefined ? Promise.resolve(false) : this.#recorded(id, uuid, () => this.#ended))
			.catch(() => false)
			.then((recorded) => {
				this.#taking.delete(taking);
				if (!recorded) return word.reject(new Error("Claude did not take these words in"));
				word.resolve();
				this.#onTaken();
			});
		this.#taking.add(taking);
	}

	#settle(): void {
		if (this.#turn || this.#words.size > 0) return;
		for (const tell of this.#quiet) tell();
		this.#quiet.clear();
	}

	hear(line: string): void {
		if (!HEARD.test(line)) return;
		let event: Fields;
		try {
			event = JSON.parse(line) as Fields;
		} catch {
			return;
		}
		if (event.parent_tool_use_id) return;
		if (event.type === "system" && event.subtype === "init") {
			if (typeof event.session_id === "string") this.conversationId = event.session_id;
			this.#turn = true;
			this.#begin(true);
		} else if (event.type === "user" || event.type === "assistant") {
			if (typeof event.uuid !== "string") return;
			this.lastRow = event.uuid;
			if (event.isReplay !== true) return;
			this.#turn = true;
			this.#take(event.uuid);
		} else if (event.type === "result") {
			this.#turn = false;
			this.#begin(false);
			this.#settle();
		} else if (event.type === "control_response") {
			const answer = (event.response ?? {}) as Fields;
			const id = String(answer.request_id);
			this.#asked.get(id)?.(answer);
			this.#asked.delete(id);
		}
	}

	#ask(request: Fields): Promise<Fields> {
		const id = randomUUID();
		return new Promise((resolve) => {
			this.#asked.set(id, resolve);
			this.#stdin.write(`${JSON.stringify({ type: "control_request", request_id: id, request })}\n`);
		});
	}

	async #stop(): Promise<void> {
		for (const uuid of [...this.#words.keys()])
			void this.#ask({ subtype: "cancel_async_message", message_uuid: uuid }).then((answer) => {
				if ((answer.response as Fields | undefined)?.cancelled === true) this.#lose(uuid);
			});
		await this.#ask({ subtype: "interrupt" });
		if (!this.#turn && this.#words.size === 0) return;
		await new Promise<void>((resolve) => {
			this.#quiet.add(resolve);
		});
	}

	interrupt(): Promise<void> {
		this.#interrupting ??= (async () => {
			if (this.#ended) return;
			if (!this.#shut) {
				let timer: ReturnType<typeof setTimeout> | undefined;
				const stopped = await Promise.race([
					this.#stop().then(() => true),
					this.#over.then(() => true),
					new Promise<boolean>((resolve) => {
						timer = setTimeout(() => resolve(false), this.#interruptMs);
					}),
				]);
				clearTimeout(timer);
				if (stopped) return;
			}
			this.#kill();
			await this.#over;
		})().finally(() => {
			this.#interrupting = undefined;
		});
		return this.#interrupting;
	}

	async finish(): Promise<void> {
		if (this.#shut || this.#ended) return;
		this.#shut = true;
		await Promise.race([new Promise<void>((resolve) => this.#stdin.end(() => resolve())), this.#over]);
	}

	end(): Promise<void> {
		this.#ending ??= this.#endNow();
		return this.#ending;
	}

	async #endNow(): Promise<void> {
		this.#ended = true;
		this.#turn = false;
		this.#begin(false);
		// WHY: Claude Code can die between writing a word down and saying so. Then the word is in the memory that goes on.
		for (const uuid of [...this.#words.keys()]) this.#take(uuid);
		for (const answer of this.#asked.values()) answer({});
		this.#asked.clear();
		this.#end();
		await Promise.all(this.#taking);
	}
}

export function claudeLinesAtOnce(
	source: AsyncIterable<string>,
	maxWaitingChars: number,
	onOverflow: () => void,
): { readonly lines: AsyncGenerator<string>; readonly read: Promise<void> } {
	let waiting: string[] = [];
	let chars = 0;
	let over = false;
	let failure: { readonly error: unknown } | undefined;
	let wake: () => void = () => undefined;
	const read = (async () => {
		try {
			for await (const line of source) {
				chars += line.length;
				if (chars > maxWaitingChars) {
					onOverflow();
					break;
				}
				waiting.push(line);
				wake();
			}
		} catch (error) {
			failure = { error };
		}
		over = true;
		wake();
	})();
	const lines = (async function* () {
		for (;;) {
			const ready = waiting;
			waiting = [];
			for (const line of ready) {
				chars -= line.length;
				yield line;
			}
			if (waiting.length > 0) continue;
			if (over) {
				if (failure) throw failure.error;
				return;
			}
			await new Promise<void>((resolve) => {
				wake = resolve;
			});
		}
	})();
	return { lines, read };
}
