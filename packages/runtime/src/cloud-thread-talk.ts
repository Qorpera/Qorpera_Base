import { isRecord, THREAD_LIMITS, type ThreadLine, type ThreadThing } from "@qorpera/contracts";
import { redactCloudWebhookSecrets } from "./cloud-native-tool-boundary.ts";

const LINES = 50;
const KEPT = 500;

export type ThreadSaid = Extract<ThreadLine, { kind: "said" }>;

interface ClaudeMessageLine {
	readonly id: string;
	readonly blocks: readonly Record<string, unknown>[];
}

function messageLine(line: string): ClaudeMessageLine | null {
	let event: unknown;
	try {
		event = JSON.parse(line);
	} catch {
		return null;
	}
	if (!isRecord(event) || event.type !== "assistant" || event.parent_tool_use_id || !isRecord(event.message))
		return null;
	const { id, model, content } = event.message;
	if (model === "<synthetic>" || !Array.isArray(content)) return null;
	const own = typeof event.uuid === "string" && event.uuid ? event.uuid : typeof id === "string" ? id : "";
	return own ? { id: own, blocks: content.filter(isRecord) } : null;
}

export function threadSaid(line: string): ThreadSaid[] {
	const message = messageLine(line);
	return (message?.blocks ?? []).flatMap((block, at) => {
		if (block.type !== "text" || typeof block.text !== "string" || !block.text.trim()) return [];
		const whole = redactCloudWebhookSecrets(block.text.trim());
		const parts: ThreadSaid[] = [];
		for (let from = 0; from < whole.length; from += THREAD_LIMITS.saidChars)
			parts.push({
				key: `${message?.id}:${at}:${parts.length}`.slice(0, 200),
				kind: "said",
				says: whole.slice(from, from + THREAD_LIMITS.saidChars),
			});
		return parts;
	});
}

const OWN_TOOLS: Readonly<Record<string, string>> = {
	hand_in: "Hands in",
	ask_member: "Asks the people of the company",
	tell_thread: "Writes to another thread",
	send_mail: "Writes a letter",
	found_false: "Writes down what is not so",
	agreement: "Arranges something for somebody here",
	my_goal: "Thinks about its goal",
	company_search: "Searches the company",
};

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

function doingWords(tool: string, input: unknown, things: readonly ThreadThing[]): string | null {
	const given = isRecord(input) ? input : {};
	const own = OWN_TOOLS[tool.replace(/^mcp__[a-z0-9]+__/, "")];
	if (own) return own;
	const text = (name: string): string => (typeof given[name] === "string" ? oneLine(given[name]) : "");
	const path = text("file_path") || text("notebook_path") || text("path");
	const thing = things.find((item) => item.path && (path === item.path || path.startsWith(`${item.path}/`)));
	switch (tool) {
		case "Bash":
		case "Monitor":
		case "Task":
		case "Agent":
			return text("description") || (tool === "Bash" || tool === "Monitor" ? "Runs a command" : "Has a helper look");
		case "Edit":
		case "Write":
		case "NotebookEdit":
			return thing ? `Changes ${thing.title}` : "Writes";
		case "Read":
		case "Grep":
		case "Glob":
			return thing ? `Reads ${thing.title}` : "Reads";
		case "WebSearch":
			return text("query") ? `Looks up: ${text("query")}` : "Looks something up";
		default:
			return null;
	}
}

export function threadDoing(line: string, things: readonly ThreadThing[]): string | null {
	const block = messageLine(line)
		?.blocks.filter((item) => item.type === "tool_use")
		.at(-1);
	if (!block || typeof block.name !== "string") return null;
	const words = doingWords(block.name, block.input, things);
	return words ? redactCloudWebhookSecrets(words).slice(0, THREAD_LIMITS.doingChars) : null;
}

export class CloudThreadTalk {
	readonly #send: (lines: readonly ThreadLine[], signal: AbortSignal) => Promise<void>;
	#waiting: ThreadLine[] = [];
	#doing: string | null = null;
	#shown: string | null = null;
	#steps = 0;
	#sending: Promise<void> = Promise.resolve();

	constructor(send: (lines: readonly ThreadLine[], signal: AbortSignal) => Promise<void>) {
		this.#send = send;
	}

	say(lines: readonly ThreadSaid[]): void {
		this.#waiting.push(...lines);
		if (this.#waiting.length > KEPT) this.#waiting.splice(0, this.#waiting.length - KEPT);
	}

	doing(words: string): void {
		this.#doing = words;
	}

	flush(signal: AbortSignal): Promise<void> {
		const next = this.#sending.then(() => this.#flush(signal));
		this.#sending = next.catch(() => undefined);
		return next;
	}

	async #flush(signal: AbortSignal): Promise<void> {
		while (this.#waiting.length > 0) {
			const lines = this.#waiting.slice(0, LINES);
			await this.#send(lines, signal);
			this.#waiting.splice(0, lines.length);
		}
		const doing = this.#doing;
		if (doing === null || doing === this.#shown) return;
		await this.#send([{ key: `doing-${this.#steps}`, kind: "doing", says: doing }], signal);
		this.#steps += 1;
		this.#shown = doing;
	}
}
