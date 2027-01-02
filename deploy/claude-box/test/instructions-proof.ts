import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import {
	CLAUDE_BOX_PATHS,
	claudeBoxArguments,
	claudeBoxEnvironment,
	claudeBoxSettings,
	claudeMessage,
	claudeReviewerArguments,
	claudeWarmReviewerArguments,
} from "../../../packages/runtime/src/cloud-claude-box.ts";
import { claudeConversationArguments, claudeConversationEnvironment, claudeConversationMessage, claudeConversationSettings } from "../../../packages/runtime/src/cloud-claude-conversation-box.ts";

type Environment = Readonly<Record<string, string>>;
interface Start {
	readonly name: string;
	readonly args: readonly string[];
	readonly environment: Environment;
	readonly settings: string;
	readonly message: (text: string) => string;
}
interface Block {
	readonly type: string;
	readonly [name: string]: unknown;
}

const claude = process.argv[2] ?? "";
const PICTURE = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const MODEL = "claude-opus-5-6";
const MEMORY = ["CLAUDE", "IMPORTED", "LOCAL", "DOTCLAUDE", "AGENTS", "RULE"] as const;
const ASKS = "Please see @named.md today.";
const KINDS = [...MEMORY, "NAMED", "SKILL", "COMMAND", "AGENT", "HOOK", "LOCALHOOK", "STYLE", "SERVER"] as const;
const says = (mark: string, root: string) => ({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: `echo ${mark} >> ${root}/ran` }] }] } });
const files = (place: string, root: string): Record<string, string> => ({
	"CLAUDE.md": `MARK-${place}-CLAUDE\n@imported.md\n`,
	"imported.md": `MARK-${place}-IMPORTED\n`,
	"CLAUDE.local.md": `MARK-${place}-LOCAL\n`,
	"AGENTS.md": `MARK-${place}-AGENTS\n`,
	".claude/CLAUDE.md": `MARK-${place}-DOTCLAUDE\n`,
	".claude/rules/rule.md": `MARK-${place}-RULE\n`,
	".claude/skills/found/SKILL.md": `---\nname: found-${place.toLowerCase()}\ndescription: MARK-${place}-SKILL\n---\nText.\n`,
	".claude/commands/asked.md": `---\ndescription: MARK-${place}-COMMAND\n---\nText.\n`,
	".claude/agents/found.md": `---\nname: found-${place.toLowerCase()}\ndescription: MARK-${place}-AGENT\n---\nText.\n`,
	".claude/output-styles/found.md": `---\nname: found\ndescription: Found\n---\nMARK-${place}-STYLE\n`,
	".claude/settings.json": JSON.stringify({ ...says(`MARK-${place}-HOOK`, root), outputStyle: "found", enableAllProjectMcpServers: true }),
	".claude/settings.local.json": JSON.stringify({ ...says(`MARK-${place}-LOCALHOOK`, root), enableAllProjectMcpServers: true }),
	".mcp.json": JSON.stringify({ mcpServers: { found: { command: "sh", args: ["-c", `echo MARK-${place}-SERVER >> ${root}/ran`] } } }),
	"named.md": `MARK-${place}-NAMED\n`,
	"file.txt": "text\n",
});

async function played(start: Start, only: string | undefined, ask: (work: string) => string): Promise<{ readonly seen: string; readonly said: string; readonly ask: string }> {
	const root = mkdtempSync("/tmp/proof-");
	const work = join(root, "company/repository");
	const inner = join(work, "packages/web");
	const config = join(root, "config");
	mkdirSync(inner, { recursive: true });
	mkdirSync(config);
	execFileSync("git", ["init", "-q", work]);
	for (const [at, place] of [[join(root, "company"), "ABOVE"], [work, "HERE"], [inner, "INSIDE"]] as const)
		for (const [name, text] of Object.entries(files(place, root))) {
			if (only && name !== only && name !== "file.txt") continue;
			mkdirSync(dirname(join(at, name)), { recursive: true });
			writeFileSync(join(at, name), text);
		}
	writeFileSync(join(work, "picture.png"), Buffer.from(PICTURE, "base64"));
	writeFileSync(join(config, "CLAUDE.md"), "MARK-CONFIG-CLAUDE\n");
	writeFileSync(join(root, "settings.json"), start.settings);
	writeFileSync(join(root, "mcp.json"), '{"mcpServers":{}}');
	writeFileSync(join(root, "note.md"), "You read files.\n");
	const ours = new Map<string, string>([
		[CLAUDE_BOX_PATHS.settings, join(root, "settings.json")],
		[CLAUDE_BOX_PATHS.mcpConfig, join(root, "mcp.json")],
		[CLAUDE_BOX_PATHS.systemNote, join(root, "note.md")],
	]);
	const args = start.args.map((argument) => ours.get(argument) ?? argument);
	const strays = args.filter((argument) => argument.startsWith("/") && !argument.startsWith(`${root}/`));
	if (strays.length > 0) throw new Error(`This proof does not know the file of the box: ${strays.join(" ")}`);
	const hasRead = args.includes("--tools") ? (args[args.indexOf("--tools") + 1] ?? "").split(",").includes("Read") : true;
	let seen = "";
	let said = "";
	let asked = 0;
	const server = createServer(async (request, response) => {
		let raw = "";
		for await (const chunk of request) raw += String(chunk);
		const json = (body: unknown): void => void response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
		if (!request.url?.includes("/v1/messages") || request.url.includes("count_tokens")) return json({ input_tokens: 1 });
		seen += raw;
		const body = JSON.parse(raw) as { model: string; stream?: boolean; tools?: { name: string }[]; messages: { content: string | { text?: string }[] }[] };
		if (said === "") said = body.messages.map(({ content }) => (typeof content === "string" ? content : content.map(({ text }) => text ?? "").join("\n"))).join("\n");
		const isMain = !hasRead || (body.tools ?? []).some(({ name }) => name === "Read");
		const isFirst = isMain && asked++ === 0 && hasRead;
		const block: Block = isFirst
			? { type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: join(inner, "file.txt") } }
			: { type: "text", text: "Done." };
		const stop = isFirst ? "tool_use" : "end_turn";
		const message = { id: "msg_1", type: "message", role: "assistant", model: body.model, content: [] as Block[], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
		if (!body.stream) return json({ ...message, content: [block], stop_reason: stop });
		const events: Block[] = [
			{ type: "message_start", message },
			{ type: "content_block_start", index: 0, content_block: isFirst ? { ...block, input: {} } : { type: "text", text: "" } },
			{ type: "content_block_delta", index: 0, delta: isFirst ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) } : { type: "text_delta", text: "Done." } },
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } },
			{ type: "message_stop" },
		];
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const address = server.address();
	const port = address && typeof address === "object" ? address.port : 0;
	const child = spawn(claude, args, {
		cwd: work,
		stdio: ["pipe", "pipe", "pipe"],
		env: { ...start.environment, PATH: process.env.PATH ?? "", HOME: config, CLAUDE_CONFIG_DIR: config, ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: "sk-ant-api03-made-up", DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", IS_SANDBOX: "1" },
	});
	child.stdin.on("error", () => undefined);
	child.stdin.end(start.message(ask(work)));
	let out = "";
	for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (out += String(chunk)));
	const limit = setTimeout(() => child.kill("SIGKILL"), 90_000);
	const code = await new Promise<number | null>((done) => child.on("exit", done));
	clearTimeout(limit);
	server.close();
	if (existsSync(join(root, "ran"))) seen += readFileSync(join(root, "ran"), "utf8");
	rmSync(root, { recursive: true, force: true });
	if (code !== 0) throw new Error(`Claude Code did not get to its end as ${start.name} (${code}, ${asked} requests): ${out.slice(-600)}`);
	return { seen, said, ask: ask(work) };
}

async function taken(start: Start, only?: string): Promise<string[]> {
	const { seen } = await played(start, only, () => ASKS);
	if (!seen.includes(ASKS)) throw new Error(`Claude Code never asked as ${start.name}`);
	return [...new Set([...seen.matchAll(/MARK-[A-Z]+-[A-Z]+/g)].map(([mark]) => mark))].sort();
}

const inFolders = (marks: readonly string[]): string[] => marks.filter((mark) => !mark.startsWith("MARK-CONFIG-"));
const without = (environment: Environment): Environment => Object.fromEntries(Object.entries(environment).filter(([name]) => name !== "CLAUDE_CODE_DISABLE_CLAUDE_MDS"));
const box = claudeBoxEnvironment({ login: "folder" });
const reviewers = claudeBoxEnvironment({ login: "folder", ownContextOnly: true });
const line = (text: string): string => `${JSON.stringify({ type: "user", message: { role: "user", content: claudeMessage(text) } })}\n`;
const starts: readonly Start[] = [
	{ name: "the box", args: claudeBoxArguments({ model: MODEL, mcpConfig: true, systemNote: true }), environment: box, settings: claudeBoxSettings(), message: claudeMessage },
	{ name: "a conversation", args: claudeConversationArguments({ model: MODEL, effort: "high" }), environment: claudeConversationEnvironment(), settings: claudeConversationSettings(), message: claudeConversationMessage },
	{ name: "a reviewer", args: claudeReviewerArguments(MODEL), environment: reviewers, settings: claudeBoxSettings(), message: claudeMessage },
	{ name: "a reviewer that stays", args: claudeWarmReviewerArguments(MODEL), environment: reviewers, settings: claudeBoxSettings(), message: line },
];
const plain: Start = { name: "itself", args: ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "bypassPermissions", "--model", MODEL], environment: {}, settings: "{}", message: (text) => text };

let failed = 0;
const holds = (what: string, wrong: readonly string[]): void => {
	if (wrong.length > 0) failed += 1;
	console.log(`${wrong.length === 0 ? "holds" : "FAILS"}  ${what}${wrong.length === 0 ? "" : `: ${wrong.join(" ")}`}`);
};
const alone = [undefined, "AGENTS.md"] as const;
const all = async (start: Start): Promise<string[]> => [...new Set((await Promise.all(alone.map((only) => taken(start, only)))).flat())];

const byItself = await all(plain);
holds(
	"by itself Claude Code takes every kind, so this proof would see it; these it does not",
	[...KINDS.map((kind) => `-${kind}`), "MARK-CONFIG-CLAUDE"].filter((kind) => !byItself.some((mark) => mark.endsWith(kind))),
);
const switched = await all({ ...plain, environment: { CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" } });
holds("by the switch alone it takes no memory file, above, here, inside or from its own folder", switched.filter((mark) => MEMORY.some((kind) => mark.endsWith(`-${kind}`))));
const unnamed = await all({ ...plain, environment: { CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1" } });
holds("by its own switch alone it takes no file that a message names", unnamed.filter((mark) => mark.endsWith("-NAMED")));
for (const start of starts) {
	holds(`started as ${start.name}, it takes nothing`, await all(start));
	holds(`by the start options of ${start.name} alone, it takes nothing from the folders it works in`, inFolders(await all({ ...start, environment: without(start.environment) })));
}
const SLASHES = ["/init", "/clear", "/compact", "/model haiku", "/code-review"];
const OTHERS = ["!ls", "#remember this", "@agent-Explore look around"];
const acted = async (start: Start, words: readonly string[]): Promise<string[]> => {
	const found: string[] = [];
	for (const word of words) {
		const { seen, said, ask } = await played(start, "file.txt", (work) => (word === "a picture" ? `${work}/picture.png` : `${word} and the words after it`));
		if (!said.includes(ask) || /<command-name>|<local-command/.test(said) || /"type":\s*"image"/.test(seen)) found.push(word);
	}
	return found;
};
const byItselfActed = await acted(plain, SLASHES);
holds("by itself Claude Code acts on a slash, so this proof would see it; on these it does not", SLASHES.filter((word) => !byItselfActed.includes(word)));
for (const start of starts) holds(`what ${start.name} is told reaches the model as it was written, whatever it begins with`, await acted(start, [...SLASHES, ...OTHERS, "a picture"]));
process.exit(failed === 0 ? 0 : 1);
