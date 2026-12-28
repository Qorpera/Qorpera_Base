import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { nativeRunRootPrefix } from "../../../packages/runtime/src/cloud-native-provider-host.ts";
import { CLAUDE_BOX_CONFIGURATION } from "../../../packages/runtime/src/cloud-claude-box.ts";
import { claudeWorkerScratchPrefix } from "../../../packages/runtime/src/cloud-claude-worker.ts";
import type { CloudClaudeHomeChannel, CloudClaudeHomeStream } from "../../../packages/runtime/src/cloud-claude-home-shell.ts";

export const P = "/opt/qorpera-conv-proof";
const GATEWAY = process.env.PROOF_GATEWAY?.split(":");
export const IMAGE = GATEWAY !== undefined;
export const B = IMAGE ? "/var/lib/qorpera-shared-execution/slots/0/host" : "/var/lib/conv-proof";
export const ENTRY = (name: "without-key" | "asked"): string => `${P}/src/entry-${name}.${IMAGE ? "mjs" : "ts"}`;

export const configuration = IMAGE
	? { ...CLAUDE_BOX_CONFIGURATION }
	: {
			...CLAUDE_BOX_CONFIGURATION,
			binary: `${P}/claude`,
			entryPoint: `${P}/src/cloud-native-isolation-child.ts`,
			shellClient: `${P}/src/client.mjs`,
			stage: `${P}/stage.sh`,
			namespaceHelper: "/usr/bin/unshare",
			sshfs: `${P}/sshfs`,
			node: process.execPath,
		};

function connected(first: object): Promise<CloudClaudeHomeStream> {
	const [host, port] = GATEWAY as [string, string];
	return new Promise((resolve, reject) => {
		const socket = createConnection({ host, port: Number(port) });
		socket.once("error", reject);
		socket.setEncoding("utf8");
		socket.write(`${JSON.stringify(first)}\n`);
		const queue: string[] = [];
		let wake: () => void = () => undefined;
		let ended = false;
		let ready = false;
		let rest = "";
		const lines = (async function* () {
			for (;;) {
				while (queue.length) yield queue.shift() as string;
				if (ended) return;
				await new Promise<void>((done) => {
					wake = done;
				});
			}
		})();
		socket.on("data", (chunk) => {
			const parts = (rest + String(chunk)).split("\n");
			rest = parts.pop() ?? "";
			for (const line of parts) {
				if (ready) queue.push(line);
				else {
					ready = true;
					if (!(JSON.parse(line) as { ok: boolean }).ok) return reject(new Error("The home refused"));
					resolve({
						write: (text) => void (socket.writable && socket.write(`${text}\n`)),
						lines,
						close: async () => void socket.destroy(),
					});
				}
			}
			wake();
		});
		socket.once("close", () => {
			ended = true;
			wake();
		});
	});
}

export const imageHome: CloudClaudeHomeChannel = {
	open: ({ kind = "exec", sessionId }) => connected({ kind, sessionId: sessionId ?? randomUUID() }),
};

export async function onImageHome(script: string): Promise<string> {
	const stream = await connected({ kind: "run", sessionId: randomUUID(), script });
	let said = "";
	for await (const line of stream.lines) said += `${line}\n`;
	return said.trim();
}

export const EMPTY_HOME =
	"cd /; shopt -s dotglob nullglob; sudo rm -rf /company/* /tmp/x /tmp/claude-* /tmp/qc-* /var/lib/qorpera-agent/x; ls -A /company | wc -l";

// WHY: on the image a run lies where a slot's run host puts it, so every socket path is as long as in production.
export function runPlace(prefix: string): { base: string; root: string } {
	if (!IMAGE) {
		const base = mkdtempSync(join(B, prefix));
		const root = join(base, "run");
		mkdirSync(root, { mode: 0o700 });
		return { base, root };
	}
	for (const name of readdirSync(B).filter((entry) => !entry.startsWith("resume-")))
		rmSync(join(B, name), { recursive: true, force: true });
	return { base: B, root: mkdtempSync(nativeRunRootPrefix(B, randomUUID())) };
}

export const boxScratch = (root: string): string => (IMAGE ? mkdtempSync(claudeWorkerScratchPrefix(root)) : root);
