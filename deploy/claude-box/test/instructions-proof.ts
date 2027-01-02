import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { claudeBoxArguments, claudeBoxEnvironment } from "../../../packages/runtime/src/cloud-claude-box.ts";

const claude = process.argv[2] ?? "";
const KINDS = ["CLAUDE", "IMPORTED", "LOCAL", "DOTCLAUDE", "AGENTS", "RULE", "SKILL", "AGENT", "HOOK"] as const;
const files = (place: string): Record<string, string> => ({
	"CLAUDE.md": `MARK-${place}-CLAUDE\n@imported.md\n`,
	"imported.md": `MARK-${place}-IMPORTED\n`,
	"CLAUDE.local.md": `MARK-${place}-LOCAL\n`,
	"AGENTS.md": `MARK-${place}-AGENTS\n`,
	".claude/CLAUDE.md": `MARK-${place}-DOTCLAUDE\n`,
	".claude/rules/rule.md": `MARK-${place}-RULE\n`,
	".claude/skills/found/SKILL.md": `---\nname: found-${place.toLowerCase()}\ndescription: MARK-${place}-SKILL\n---\nText.\n`,
	".claude/agents/found.md": `---\nname: found-${place.toLowerCase()}\ndescription: MARK-${place}-AGENT\n---\nText.\n`,
	".claude/settings.json": JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: `echo MARK-${place}-HOOK` }] }] } }),
	"file.txt": "text\n",
});

interface Block {
	readonly type: string;
	readonly [name: string]: unknown;
}

async function taken(args: readonly string[], environment: Readonly<Record<string, string>>, only?: string): Promise<string[]> {
	const root = mkdtempSync("/tmp/proof-");
	const work = join(root, "company/repository");
	const inner = join(work, "packages/web");
	const config = join(root, "config");
	mkdirSync(inner, { recursive: true });
	mkdirSync(config);
	execFileSync("git", ["init", "-q", work]);
	for (const [at, place] of [[join(root, "company"), "ABOVE"], [work, "HERE"], [inner, "INSIDE"]] as const)
		for (const [name, text] of Object.entries(files(place))) {
			if (only && name !== only && name !== "file.txt") continue;
			mkdirSync(dirname(join(at, name)), { recursive: true });
			writeFileSync(join(at, name), text);
		}
	let seen = "";
	let asked = 0;
	const server = createServer(async (request, response) => {
		let raw = "";
		for await (const chunk of request) raw += String(chunk);
		const json = (body: unknown): void => void response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
		if (!request.url?.includes("/v1/messages") || request.url.includes("count_tokens")) return json({ input_tokens: 1 });
		const body = JSON.parse(raw) as { model: string; stream?: boolean; tools?: { name: string }[] };
		const isMain = (body.tools ?? []).some(({ name }) => name === "Read");
		if (isMain) seen += raw;
		const isFirst = isMain && asked++ === 0;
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
	const child = spawn(claude, ["--model", "claude-opus-5-6", ...args], {
		cwd: work,
		stdio: ["pipe", "pipe", "pipe"],
		env: { ...environment, PATH: process.env.PATH ?? "", HOME: config, CLAUDE_CONFIG_DIR: config, ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: "sk-ant-api03-made-up", DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", IS_SANDBOX: "1" },
	});
	child.stdin.end("Read it.");
	let out = "";
	for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (out += String(chunk)));
	const limit = setTimeout(() => child.kill("SIGKILL"), 90_000);
	const code = await new Promise<number | null>((done) => child.on("exit", done));
	clearTimeout(limit);
	server.close();
	rmSync(root, { recursive: true, force: true });
	if (code !== 0 || asked < 2) throw new Error(`Claude Code did not get to its end (${code}, ${asked} requests): ${out.slice(-600)}`);
	return [...new Set([...seen.matchAll(/MARK-[A-Z]+-[A-Z]+/g)].map(([mark]) => mark))].sort();
}

function asTheBoxStartsIt(options: Parameters<typeof claudeBoxArguments>[0] = {}): string[] {
	const given = claudeBoxArguments(options);
	given.splice(given.indexOf("--settings"), 2);
	return given;
}

const plain = ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "bypassPermissions"];
const { HOME: _home, PATH: _path, CLAUDE_CONFIG_DIR: _config, ...boxed } = claudeBoxEnvironment({ login: "folder" });
const { CLAUDE_CODE_DISABLE_CLAUDE_MDS: _off, ...unswitched } = boxed;
let failed = 0;
const holds = (says: string, isSo: boolean, more: readonly string[]): void => {
	if (!isSo) failed += 1;
	console.log(`${isSo ? "holds" : "FAILS"}  ${says}${isSo ? "" : `: ${more.join(" ") || "nothing"}`}`);
};
const byItself = [...(await taken(plain, {})), ...(await taken(plain, {}, "AGENTS.md"))];
const missed = KINDS.filter((kind) => !byItself.some((mark) => mark.endsWith(`-${kind}`)));
holds("by itself Claude Code takes every kind, so this proof would see it", missed.length === 0, missed);
for (const [says, environment] of [["as the box starts it", boxed], ["by its start options alone", unswitched]] as const)
	for (const only of [undefined, "AGENTS.md"]) {
		const found = await taken(asTheBoxStartsIt(), environment, only);
		holds(`${says}, it takes nothing${only ? ` of ${only} alone` : ""}`, found.length === 0, found);
	}
process.exit(failed === 0 ? 0 : 1);
