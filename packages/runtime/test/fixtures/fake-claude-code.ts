import { connect, type Socket } from "node:net";
import type {
	ClaudeConversationBox,
	ClaudeConversationBoxOptions,
} from "@qorpera/runtime/cloud-claude-conversation-box";

export type FakeClaudeCall = { readonly id: string; readonly name: string; readonly input?: unknown };
export type FakeClaudeEvent = Record<string, unknown>;
type Call = FakeClaudeCall;
type Event = FakeClaudeEvent;
export type FakeClaudeScript = (claude: FakeClaude, message: number) => Promise<void>;

export class FakeClaude {
	readonly options: ClaudeConversationBoxOptions;
	readonly heard: string[] = [];
	readonly results: { id: string; content: unknown; isError: boolean }[] = [];
	offered: { name: string; description: string }[] = [];
	closed = false;
	model?: string;
	stopReason = "tool_use";
	#messages = 0;
	#lines: string[] = [];
	#wake: () => void = () => undefined;
	#socket?: Socket;
	#rpc = 0;
	#replies = new Map<number, (value: Event) => void>();
	#exit!: () => void;
	readonly exited = new Promise<void>((resolve) => {
		this.#exit = resolve;
	});

	constructor(options: ClaudeConversationBoxOptions) {
		this.options = options;
	}

	emit(event: Event): void {
		this.#lines.push(JSON.stringify(event));
		this.#wake();
	}

	async *lines(): AsyncGenerator<string> {
		while (true) {
			while (this.#lines.length) yield this.#lines.shift() as string;
			if (this.closed) return;
			await new Promise<void>((resolve) => {
				this.#wake = resolve;
			});
		}
	}

	stop(): void {
		this.closed = true;
		this.#socket?.destroy();
		this.#wake();
		this.#exit();
	}

	async #ask(method: string, params: Event = {}): Promise<Event> {
		if (!this.#socket) {
			this.#socket = connect(this.options.mcpSocketPath);
			let pending = "";
			this.#socket.on("error", () => undefined);
			this.#socket.on("data", (chunk) => {
				pending += chunk.toString();
				for (let at = pending.indexOf("\n"); at >= 0; at = pending.indexOf("\n")) {
					const reply = JSON.parse(pending.slice(0, at)) as Event;
					pending = pending.slice(at + 1);
					this.#replies.get(reply.id as number)?.(reply.result as Event);
				}
			});
		}
		const id = ++this.#rpc;
		const reply = new Promise<Event>((resolve) => this.#replies.set(id, resolve));
		this.#socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
		return await reply;
	}

	async tools(): Promise<{ name: string; description: string }[]> {
		return (await this.#ask("tools/list")).tools as { name: string; description: string }[];
	}

	async init(changes: Event = {}): Promise<void> {
		this.offered = await this.tools();
		this.emit({
			type: "system",
			subtype: "init",
			session_id: "11111111-1111-4111-8111-111111111111",
			model: this.options.model,
			tools: this.offered.map((entry) => `mcp__qorpera__${entry.name}`).sort(),
			mcp_servers: [{ name: "qorpera", status: "connected" }],
			apiKeySource: this.options.apiKey ? "ANTHROPIC_API_KEY" : "none",
			...changes,
		});
	}

	async call(call: Call, meta: Event = { "claudecode/toolUseId": call.id }): Promise<void> {
		const result = await this.#ask("tools/call", { name: call.name, arguments: call.input ?? {}, _meta: meta });
		this.results.push({ id: call.id, content: result.content, isError: result.isError as boolean });
	}

	async answer(text: string, calls: readonly Call[] = [], stop = true): Promise<void> {
		const id = `msg_${++this.#messages}`;
		const stream = (event: Event) => this.emit({ type: "stream_event", event });
		stream({
			type: "message_start",
			message: { id, model: this.model ?? this.options.model, usage: { input_tokens: 100, output_tokens: 1 } },
		});
		if (text) {
			stream({ type: "content_block_start", content_block: { type: "text" } });
			this.emit({ type: "assistant", message: { id, model: "m", content: [{ type: "text", text }] } });
		}
		for (const call of calls) {
			stream({
				type: "content_block_start",
				content_block: { type: "tool_use", name: `mcp__qorpera__${call.name}` },
			});
			this.emit({
				type: "assistant",
				message: {
					id,
					model: "m",
					content: [{ type: "tool_use", id: call.id, name: `mcp__qorpera__${call.name}` }],
				},
			});
		}
		if (!stop) return;
		stream({ type: "message_delta", delta: { stop_reason: this.stopReason }, usage: { output_tokens: 7 } });
		stream({ type: "message_stop" });
		for (const call of calls) await this.call(call);
	}

	result(changes: Event = {}): void {
		this.emit({ type: "result", subtype: "success", is_error: false, result: "", ...changes });
	}
}

export function fakeClaudeBox(claude: FakeClaude, script: FakeClaudeScript): ClaudeConversationBox {
	claude.options.signal.addEventListener("abort", () => claude.stop(), { once: true });
	return {
		lines: claude.lines(),
		exited: claude.exited,
		exitCode: () => null,
		overflowed: () => false,
		say: async (text) => {
			claude.heard.push(text);
			void script(claude, claude.heard.length);
		},
		close: async () => claude.stop(),
	};
}
