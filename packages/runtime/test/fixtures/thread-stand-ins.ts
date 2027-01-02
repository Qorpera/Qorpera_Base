import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type {
	JsonValue,
	ThreadBoxTalk,
	ThreadLeaves,
	ThreadLine,
	ThreadMemoryStore,
	ThreadTurn,
	ThreadWord,
	ThreadWords,
} from "@qorpera/contracts";
import { exampleWake, threadExample } from "../../../contracts/test/thread-example.ts";
import { CLAUDE_BOX_TOOLS, type ClaudeCodeBox } from "../../src/cloud-claude-box.ts";
import type { ClaudeWorkerLogins } from "../../src/cloud-claude-worker.ts";
import type { CloudCodingCommandGateway } from "../../src/cloud-coding-command-tools.ts";
import type { CloudCodingNativeControl } from "../../src/cloud-native-coding-runtime.ts";
import type { CloudNativeTool } from "../../src/cloud-native-tool-boundary.ts";
import { CLOUD_RUNTIME_NATIVE_BINARY_SHA256 } from "../../src/cloud-runtime-bundle.generated.ts";
import {
	type CloudThreadHost,
	CloudThreadRuntime,
	type CloudThreadTurnContext,
	type ThreadClaudeBoxOptions,
} from "../../src/cloud-thread-runtime.ts";
import type { CloudWakeEnvelope } from "../../src/cloud-wake-bus.ts";
import { nativeToolAuthorityFixture } from "./native-tool-authority-fixture.ts";

const MODEL = "claude-opus-5-6";

export const until = async (check: () => boolean): Promise<void> => {
	for (let tries = 0; !check(); tries += 1) {
		if (tries > 1_000) throw new Error("It never came");
		await new Promise((resolve) => setTimeout(resolve, 2));
	}
};

export class Interrupted extends Error {}

export class StandInClaude {
	readonly options: ThreadClaudeBoxOptions;
	readonly heard: string[] = [];
	readonly conversation: string;
	readonly resumed: boolean;
	saved = 0;
	closed = false;
	hangs = false;
	keeps = true;
	losesNext = false;
	readonly #lines: string[] = [];
	#more: () => void = () => undefined;
	#over = false;
	#shut = false;
	#waiting: { readonly words: string; readonly taken: () => void; readonly lost: (error: Error) => void }[] = [];
	#stop = new AbortController();
	#idle = false;
	#exited!: (code: number) => void;
	readonly exited = new Promise<number>((resolve) => {
		this.#exited = resolve;
	});

	constructor(options: ThreadClaudeBoxOptions, remembers: boolean) {
		this.options = options;
		this.resumed = options.thread.resumes !== null && remembers;
		this.conversation = this.resumed ? options.thread.resumes! : randomUUID();
		this.heard.push(options.thread.resumes !== null && !remembers ? options.thread.whenForgotten : options.prompt);
	}

	get box(): ClaudeCodeBox & { readonly talk: ThreadBoxTalk } {
		const next = async (): Promise<string | undefined> => {
			while (this.#lines.length === 0 && !this.#over)
				await new Promise<void>((resolve) => {
					this.#more = resolve;
				});
			return this.#lines.shift();
		};
		const resumed = this.resumed;
		const savedAtClose = (): boolean => this.closed && this.keeps && !this.hangs;
		return {
			lines: (async function* () {
				for (let line = await next(); line !== undefined; line = await next()) yield line;
			})(),
			exited: this.exited,
			stderr: () => "",
			shell: {} as ClaudeCodeBox["shell"],
			close: async () => {
				this.closed = true;
				this.#end(143);
			},
			talk: {
				resumed,
				get saved() {
					return savedAtClose();
				},
				say: (words) =>
					new Promise<void>((resolve, reject) => {
						if (this.#shut || this.#over) return reject(new Error("THREAD_BOX_CLOSED"));
						if (this.losesNext) {
							this.losesNext = false;
							return reject(new Error("THREAD_WORDS_LOST"));
						}
						this.#waiting.push({ words, taken: resolve, lost: reject });
						this.#more();
						if (this.#idle) this.#wake();
					}),
				interrupt: async () => {
					if (this.hangs) return await new Promise<never>(() => undefined);
					this.#lose();
					this.#stop.abort(new Interrupted());
				},
				finish: async () => {
					this.#shut = true;
					if (this.#idle) this.#wake();
				},
				saveMemory: async () => {
					if (this.hangs) return await new Promise<never>(() => undefined);
					this.saved += 1;
					return true;
				},
			},
		};
	}

	#wake: () => void = () => undefined;

	get untaken(): number {
		return this.#waiting.length;
	}

	#lose(): void {
		for (const word of this.#waiting.splice(0)) word.lost(new Error("THREAD_WORDS_LOST"));
	}

	#end(code: number): void {
		if (this.#over) return;
		this.#over = true;
		this.#lose();
		this.#more();
		this.#wake();
		this.#exited(code);
	}

	line(event: object): void {
		this.#lines.push(JSON.stringify({ session_id: this.conversation, uuid: randomUUID(), ...event }));
		this.#more();
	}

	takeIn(): string[] {
		const words = this.#waiting.splice(0);
		for (const word of words) {
			this.heard.push(word.words);
			word.taken();
		}
		return words.map((word) => word.words);
	}

	says(text: string): void {
		this.line({
			type: "assistant",
			parent_tool_use_id: null,
			message: { id: randomUUID(), model: MODEL, content: [{ type: "text", text }] },
		});
	}

	async step(name: string, input: object, work: () => Promise<string>): Promise<string> {
		const id = `toolu_${randomUUID().slice(0, 8)}`;
		this.line({
			type: "assistant",
			parent_tool_use_id: null,
			message: { id: randomUUID(), model: MODEL, content: [{ type: "tool_use", id, name, input }] },
		});
		const result = await Promise.race([
			work(),
			new Promise<never>((_, reject) => {
				const stopped = () => reject(this.#stop.signal.reason);
				if (this.#stop.signal.aborted) stopped();
				else this.#stop.signal.addEventListener("abort", stopped, { once: true });
			}),
		]);
		this.line({
			type: "user",
			parent_tool_use_id: null,
			message: { content: [{ type: "tool_result", tool_use_id: id, content: result }] },
		});
		this.takeIn();
		return result;
	}

	async runs(description: string, ms = 1): Promise<void> {
		await this.step("Bash", { command: "true", description }, async () => {
			await delay(ms, undefined, { signal: this.#stop.signal, ref: false }).catch(() => undefined);
			return "done";
		});
	}

	takesPrompt(): void {
		this.line({ type: "user", isReplay: true, parent_tool_use_id: null, message: { role: "user", content: [] } });
	}

	async thinks(ms: number): Promise<void> {
		await delay(ms, undefined, { signal: this.#stop.signal, ref: false }).catch(() => {
			throw new Interrupted();
		});
	}

	async uses(tool: string, args: JsonValue): Promise<string> {
		return await this.step(`mcp__qorpera__${tool}`, args as object, () =>
			callTool(this.options.mcp!.socketPath, tool, args),
		);
	}

	dies(): void {
		this.#end(1);
	}

	async play(turns: readonly ((claude: StandInClaude) => Promise<string>)[], failure?: object): Promise<void> {
		for (let at = 0; ; at += 1) {
			if (this.#over) return;
			this.line({
				type: "system",
				subtype: "init",
				apiKeySource: "none",
				model: MODEL,
				tools: [...CLAUDE_BOX_TOOLS, ...(await listTools(this.options.mcp!.socketPath))],
			});
			try {
				const last = await (turns[at] ?? (async () => "Yes."))(this);
				if (this.#over) return;
				if (failure) this.line(failure);
				else {
					this.says(last);
					this.line({ type: "result", subtype: "success", is_error: false, result: last, num_turns: 3 });
				}
			} catch (error) {
				if (!(error instanceof Interrupted)) throw error;
				this.line({ type: "result", subtype: "error_during_execution", is_error: true });
			}
			this.#idle = true;
			while (this.#waiting.length === 0 && !this.#shut && !this.#over)
				await new Promise<void>((resolve) => {
					this.#wake = resolve;
				});
			this.#idle = false;
			if (this.#waiting.length === 0) return this.#end(0);
			this.takeIn();
		}
	}
}

async function exchange(socketPath: string, method: string, params: object): Promise<Record<string, unknown>> {
	return await new Promise((resolve, reject) => {
		const socket = connect(socketPath);
		let text = "";
		socket.setEncoding("utf8");
		socket.on("error", reject);
		socket.on("connect", () => socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })}\n`));
		socket.on("data", (chunk: string) => {
			text += chunk;
			if (!text.includes("\n")) return;
			socket.destroy();
			resolve(JSON.parse(text.slice(0, text.indexOf("\n"))) as Record<string, unknown>);
		});
	});
}

async function listTools(socketPath: string): Promise<string[]> {
	const answer = (await exchange(socketPath, "tools/list", {})) as { result: { tools: { name: string }[] } };
	return answer.result.tools.map((tool) => `mcp__qorpera__${tool.name}`);
}

async function callTool(socketPath: string, name: string, args: JsonValue): Promise<string> {
	const answer = (await exchange(socketPath, "tools/call", { name, arguments: args })) as {
		result?: { content: { text?: string }[] };
		error?: { message: string };
	};
	return answer.result?.content.map((part) => part.text ?? "").join("\n") ?? `error: ${answer.error?.message}`;
}

export class StandInDatabase {
	leaseIsLost = false;
	turn: ThreadTurn;
	readonly waiting: ThreadWord[] = [];
	stop: ThreadWords["stop"] = null;
	heardTo: number;
	readonly lines: ThreadLine[] = [];
	readonly order: string[] = [];
	readonly given: Record<string, unknown[]> = {};
	readonly answers: Partial<Record<string, unknown[]>> = {};
	left: (ThreadLeaves & { readonly heardTo: number }) | undefined;
	broken: ((method: string, times: number) => boolean) | undefined;
	hangs: ((method: string) => boolean) | undefined;

	constructor(turn: ThreadTurn) {
		this.turn = turn;
		this.heardTo = turn.heardTo;
		this.waiting.push(...turn.words);
	}

	writes(says: string, from: ThreadWord["from"] = { kind: "member", name: "Ida", number: null }): ThreadWord {
		const seq = Math.max(this.heardTo, ...this.waiting.map((word) => word.seq)) + 1;
		const word: ThreadWord = { seq, at: "2027-01-04T09:20:00.000Z", from, says, answers: null, handInId: null };
		this.waiting.push(word);
		return word;
	}

	async call(method: string, args: Record<string, unknown>): Promise<unknown> {
		const times = [...(this.given[method] ?? []), args];
		this.given[method] = times;
		if (method !== "qorpera_thread_words" && method !== "qorpera_thread_says") this.order.push(method);
		if (this.broken?.(method, times.length)) throw new Error("THE_DATABASE_DID_NOT_ANSWER");
		if (this.hangs?.(method)) return await new Promise<never>(() => undefined);
		const planned = this.answers[method]?.shift();
		if (planned !== undefined) return planned;
		switch (method) {
			case "qorpera_thread_turn":
				return structuredClone(this.turn);
			case "qorpera_thread_words": {
				this.heardTo = Math.max(this.heardTo, args.p_heard_to as number);
				const words = this.waiting.filter((word) => word.seq > this.heardTo);
				return { words: structuredClone(words), stop: this.stop };
			}
			case "qorpera_thread_says":
				this.lines.push(...(args.p_lines as ThreadLine[]));
				return { recorded: (args.p_lines as ThreadLine[]).length };
			case "qorpera_thread_leaves":
				this.heardTo = Math.max(this.heardTo, args.p_heard_to as number);
				this.left = { ...(args.p_leaves as ThreadLeaves), heardTo: args.p_heard_to as number };
				return { recorded: true };
			case "qorpera_thread_hands_in":
			case "qorpera_thread_asks":
			case "qorpera_thread_tells":
			case "qorpera_thread_found_false":
			case "qorpera_thread_heard":
			case "qorpera_thread_agrees":
				return threadExample[method].answer;
			case "qorpera_thread_letter_asks":
				return { schema: "qorpera.thread-letter/v1", held: false, says: null, others: [] };
			default:
				throw new Error(`The stand-in database knows no ${method}`);
		}
	}
}

export function standInHost(options: {
	readonly claudes: StandInClaude[];
	readonly turns: readonly ((claude: StandInClaude) => Promise<string>)[];
	readonly wordsEveryMs: number;
	readonly failure?: object;
	readonly remembers?: boolean;
	readonly open?: ClaudeWorkerLogins["open"];
	readonly leavingMs?: number;
	readonly heardMs?: number;
	readonly stopMs?: number;
	readonly refreshMs?: number;
	readonly starts?: () => Promise<void>;
	readonly onLogin?: (text: string) => void;
	readonly onBroke?: (error: unknown) => void;
}): CloudThreadHost {
	const store: ThreadMemoryStore = { load: async () => null, save: async () => undefined };
	return {
		launch: async (box) => {
			await options.starts?.();
			const claude = new StandInClaude(box, options.remembers ?? true);
			options.claudes.push(claude);
			const folder = "folder" in box.login ? (box.login.folder ?? "") : "";
			for (const name of await readdir(folder).catch(() => []))
				options.onLogin?.(await readFile(join(folder, name), "utf8"));
			claude.play(options.turns, options.failure).catch((error: unknown) => {
				options.onBroke?.(error);
				claude.dies();
			});
			return claude.box;
		},
		memory: () => store,
		channel: () => ({ open: async () => Promise.reject(new Error("No channel here")) }),
		logins: () => ({
			open:
				options.open ??
				(async () => ({
					claudeLoginId: randomUUID(),
					version: 1,
					envelopeSha256: "c".repeat(64),
					files: new Map([
						[".credentials.json" as const, Buffer.from('{"claudeAiOauth":{"accessToken":"secret","scopes":[]}}')],
					]),
					fileSha256: {},
				})),
		}),
		wordsEveryMs: options.wordsEveryMs,
		refreshMs: options.refreshMs ?? 10_000,
		busyRetryMs: 1,
		leavingMs: options.leavingMs ?? 2_000,
		...(options.heardMs ? { heardMs: options.heardMs } : {}),
		...(options.stopMs ? { stopMs: options.stopMs } : {}),
	};
}

export async function threadTurnFixture(
	options: {
		readonly turn?: Partial<ThreadTurn>;
		readonly claude?: readonly ((claude: StandInClaude) => Promise<string>)[];
		readonly failure?: object;
		readonly remembers?: boolean;
		readonly open?: ClaudeWorkerLogins["open"];
		readonly newDisk?: boolean;
		readonly starts?: () => Promise<void>;
		readonly refreshMs?: number;
		readonly round?: number;
		readonly context?: Record<string, unknown>;
		readonly mailTool?: CloudNativeTool;
		readonly searchTool?: CloudNativeTool;
		readonly heardMs?: number;
		readonly vision?: CloudThreadTurnContext["vision"];
		readonly review?: CloudThreadTurnContext["review"];
		readonly leavingMs?: number;
		readonly stopMs?: number;
	} = {},
) {
	const parent = await mkdtemp(join(tmpdir(), "qth-"));
	const { binding, authority: base } = nativeToolAuthorityFixture();
	const paid = { provider: "anthropic", nativeHarness: "claude-code", model: MODEL } as const;
	Object.assign(binding, paid);
	const authority = { ...base, identity: { ...base.identity, ...paid, sessionId: null } };
	const workerId = randomUUID();
	const coding = {
		workerId,
		sequence: 4,
		turnId: randomUUID(),
		vmId: randomUUID(),
		harness: "claude-code",
		model: null,
		claude: { model: MODEL, effort: "high" },
		repository: { host: "qorpera", owner: "company", name: "desk", baseBranch: "main" },
		branch: `qorpera/coding/${workerId}`,
		baseSha: "0".repeat(40),
		submission: null as Record<string, unknown> | null,
	};
	const database = new StandInDatabase({ ...threadExample.qorpera_thread_turn.answer, ...options.turn });
	const call = async (method: string, args: Record<string, unknown>): Promise<unknown> => {
		if (method.startsWith("qorpera_thread_")) return await database.call(method, args);
		database.order.push(method);
		if (method === "qorpera_authorize_coding_turn") {
			if (database.leaseIsLost) throw new Error("Coding turn authority unavailable");
			return { ...authority, coding };
		}
		if (method === "qorpera_read_coding_turn_context")
			return {
				schema: "qorpera.coding-turn-context/v2",
				workerId,
				sequence: coding.sequence,
				input: { from: "agent", text: "The next round", answers: null },
				earlierTurns: [],
				omittedEarlierTurns: coding.sequence - 1,
				commands: { running: [], stopped: [], omitted: 0 },
				machine: { newDisk: options.newDisk === true },
				...options.context,
			};
		if (method === "qorpera_submit_coding_turn") {
			coding.submission = args.p_submission as Record<string, unknown>;
			return { state: "submitted", sequence: coding.sequence };
		}
		if (method === "qorpera_begin_native_coding_execution") {
			contexts.push(JSON.stringify(args));
			const catalog = JSON.parse(String(args.p_tool_catalog_text)) as { tools: { name: string }[] };
			tools.push(...catalog.tools.map((tool) => tool.name));
			return {
				schema: "qorpera.native-company-execution-start/v1",
				runId: binding.runId,
				jobId: binding.jobId,
				leaseId: binding.leaseId,
				binarySha256: args.p_binary_sha256,
				runtimeBundleSha256: authority.identity.runtimeBundleSha256,
				reasoningEffort: authority.identity.reasoningEffort,
				reasoningPolicySha256: authority.identity.reasoningPolicySha256,
				toolCatalogSha256: createHash("sha256").update(String(args.p_tool_catalog_text)).digest("hex"),
				contextSha256: args.p_context_sha256,
				contextBytes: args.p_context_bytes,
			};
		}
		throw new Error(`No stand-in for ${method}`);
	};
	const control = {
		call,
		describeToolAuthority: async () => authority,
		beginToolOperation: async () => {
			throw new Error("No command runs here");
		},
		completeToolOperation: async () => undefined,
	} as unknown as CloudCodingNativeControl;
	const gateway = { authorize: async () => undefined } as unknown as CloudCodingCommandGateway;
	const claudes: StandInClaude[] = [];
	const tools: string[] = [];
	const contexts: string[] = [];
	let broke: unknown;
	const loginFiles: string[] = [];
	const runtime = new CloudThreadRuntime({
		control,
		threads: { call: (method, args) => database.call(method, args) },
		gateway: () => gateway,
		binarySha256: CLOUD_RUNTIME_NATIVE_BINARY_SHA256,
		host: standInHost({
			claudes,
			turns: options.claude ?? [async () => "Nothing to do."],
			wordsEveryMs: 5,
			onLogin: (text) => loginFiles.push(text),
			onBroke: (error) => {
				broke = error;
			},
			...options,
		}),
	});
	const wake = {
		kind: "agent",
		source: { kind: "worker-dispatch", id: workerId },
		payload: {
			species: "coding",
			workerId,
			sequence: 4,
			thread: { ...exampleWake, round: options.round ?? exampleWake.round },
		},
	} as unknown as CloudWakeEnvelope;
	const limits: string[] = [];
	const context: CloudThreadTurnContext = {
		binding,
		identity: authority.identity,
		wake,
		onClaudeLimit: (at) => limits.push(at),
		...(options.mailTool ? { mailTool: options.mailTool } : {}),
		...(options.searchTool ? { searchTool: options.searchTool } : {}),
		...(options.vision ? { vision: options.vision } : {}),
		...(options.review ? { review: options.review } : {}),
	};
	return {
		database,
		claudes,
		tools,
		contexts,
		coding,
		limits,
		loginFiles,
		run: async (signal: AbortSignal = new AbortController().signal) => {
			const outcome = await runtime.execute(parent, signal, context).then(
				(value) => ({ value, error: undefined }),
				(error: unknown) => ({ value: undefined, error }),
			);
			const left = await readdir(parent);
			await rm(parent, { recursive: true, force: true });
			if (broke) throw broke;
			return { ...outcome, left };
		},
	};
}
