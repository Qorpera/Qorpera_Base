import { isRecord, type ThreadHeardOutside } from "@qorpera/contracts";
import type { CloudNativeTool } from "./cloud-native-tool-boundary.ts";

const PLACES: Readonly<Record<string, ThreadHeardOutside>> = {
	"digital-post": "letters",
	bank: "entries",
	hooks: "entries",
};
const FOLDER = Object.keys(PLACES).join("|");
const A_PATH = new RegExp(`^(?:/company/|\\./)?(${FOLDER})(?:/|$)`, "i");
const RESULT_LINES = new RegExp(`^(?:/company/|\\./)?(${FOLDER})/`, "gim");
const IN_A_COMMAND = new RegExp(
	`(?:^|[\\s"'\`=(:<>;&|])(?:/company/(${FOLDER})(?![\\w-])|cd\\s+(${FOLDER})(?![\\w-])|(?:\\./)?(${FOLDER})/)`,
	"gi",
);

const placeOf = (found: RegExpMatchArray): ThreadHeardOutside =>
	PLACES[found.slice(1).find(Boolean)!.toLowerCase()] as ThreadHeardOutside;
const places = (text: string, kind: RegExp): ThreadHeardOutside[] => [...text.matchAll(kind)].map(placeOf);

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : "")).join("\n");
}

export class ThreadOutsideWords {
	readonly #searches = new Set<unknown>();

	in(line: string): ThreadHeardOutside[] {
		if (!/"tool_(?:use|result)"/.test(line)) return [];
		let event: unknown;
		try {
			event = JSON.parse(line);
		} catch {
			return [];
		}
		if (!isRecord(event) || !isRecord(event.message) || !Array.isArray(event.message.content)) return [];
		return event.message.content.filter(isRecord).flatMap((block) => {
			if (block.type === "tool_result")
				return this.#searches.delete(block.tool_use_id) ? places(textOf(block.content), RESULT_LINES) : [];
			return block.type === "tool_use" && isRecord(block.input) ? this.#asked(block, block.input) : [];
		});
	}

	#asked({ name, id }: Record<string, unknown>, input: Record<string, unknown>): ThreadHeardOutside[] {
		if (name === "WebSearch") return ["web"];
		if (name === "Bash" || name === "Monitor") return places(String(input.command ?? ""), IN_A_COMMAND);
		if (name === "Write") return [];
		if (name === "Grep" || name === "Glob") this.#searches.add(id);
		return [input.file_path, input.notebook_path, input.path, name === "Glob" ? input.pattern : undefined].flatMap(
			(path) => {
				const found = typeof path === "string" ? path.match(A_PATH) : null;
				return found ? [placeOf(found)] : [];
			},
		);
	}
}

export class CloudThreadHeard {
	readonly #say: (what: ThreadHeardOutside) => Promise<boolean>;
	readonly #heard = new Set<ThreadHeardOutside>();
	readonly #said = new Set<ThreadHeardOutside>();
	readonly #going = new Map<ThreadHeardOutside, Promise<void>>();

	constructor(say: (what: ThreadHeardOutside) => Promise<boolean>) {
		this.#say = say;
	}

	get kinds(): readonly ThreadHeardOutside[] {
		return [...this.#heard].sort();
	}

	hears(kinds: readonly ThreadHeardOutside[]): void {
		for (const what of kinds) {
			if (this.#heard.has(what)) continue;
			this.#heard.add(what);
			void this.#try(what);
		}
	}

	async told(): Promise<void> {
		await Promise.all([...this.#heard].filter((what) => !this.#said.has(what)).map((what) => this.#try(what)));
	}

	#try(what: ThreadHeardOutside): Promise<void> {
		const going =
			this.#going.get(what) ??
			this.#say(what).then((said) => {
				if (said) this.#said.add(what);
				this.#going.delete(what);
			});
		this.#going.set(what, going);
		return going;
	}
}

const SAID_FIRST: ReadonlySet<string> = new Set(["hand_in", "tell_thread"]);

export function threadToolHeard(tool: CloudNativeTool, heard: CloudThreadHeard): CloudNativeTool {
	if (SAID_FIRST.has(tool.name))
		return {
			...tool,
			execute: async (input, context) => {
				await heard.told();
				return await tool.execute(input, context);
			},
		};
	if (tool.name !== "company_search") return tool;
	return {
		...tool,
		execute: async (input, context) => {
			const found = await tool.execute(input, context);
			heard.hears(places(textOf(found.kind === "text" ? found.value : ""), RESULT_LINES));
			await heard.told();
			return found;
		},
	};
}
