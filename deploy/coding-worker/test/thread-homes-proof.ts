import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CODING_GUEST } from "@qorpera/contracts";
import { CodingFolderViews, type CodingThreadHomesCleared } from "../../../packages/runner-orchestrator/src/coding-folder-views.ts";
import type { LxdInstanceExecStreamClient, LxdInstanceProgramClient } from "../../../packages/runner-orchestrator/src/lxd-client.ts";
import { codingMachineFixture } from "../../../packages/runner-orchestrator/test/helpers/coding-machine.ts";
import type { CloudClaudeHomeChannel } from "../../../packages/runtime/src/cloud-claude-home-shell.ts";
import { machineThreadMemoryStore, sealClaudeMemory } from "../../../packages/runtime/src/cloud-claude-thread-memory.ts";

const [container, agentPath] = process.argv.slice(2) as [string, string];
let failed = 0;
function check(name: string, holds: boolean, more: unknown = ""): void {
	if (!holds) failed += 1;
	console.log(`${holds ? "  holds " : "  FAILS "} ${name}${more === "" ? "" : ` (${typeof more === "string" ? more : JSON.stringify(more)})`}`);
}

function inMachine(command: readonly string[], options: { uid?: number; stdin?: Buffer } = {}): { code: number; out: Buffer } {
	const user = options.uid === undefined ? [] : ["--user", `${options.uid}:${options.uid}`, "--env", `HOME=/home/qorpera-${options.uid}`];
	const ran = spawnSync("docker", ["exec", "-i", ...user, container, ...command], { input: options.stdin ?? Buffer.alloc(0), maxBuffer: 256 * 1024 * 1024 });
	return { code: ran.status ?? -1, out: ran.stdout };
}
const shell = (script: string, uid?: number): string => {
	const { code, out } = inMachine(["/bin/sh", "-c", script], uid === undefined ? {} : { uid });
	if (code !== 0) throw new Error(`The machine failed: ${script}`);
	return out.toString("utf8").trim();
};
const print = (path: string): string => shell(`[ -e ${path} ] && (cd ${path} && find . -type f -exec sha256sum {} + | sort | sha256sum; stat -c '%U %a' ${path}) || echo gone`);

const execs: string[] = [];
const client: LxdInstanceExecStreamClient & LxdInstanceProgramClient = {
	async execInstanceStream(_project, _name, request) {
		const [program, , verb] = request.command;
		execs.push(program === CODING_GUEST.node ? String(verb) : String(program));
		// WHY: a container has no folder service, so the mount alone is answered here and not by the agent.
		if (program === CODING_GUEST.node && verb === "mount") {
			const asked = JSON.parse(request.stdin.toString("utf8"));
			const answer = { schema: "qorpera.coding-guest-mounted/v1", workerId: asked.workerId, viewId: asked.view.viewId, mount: "mounted", packageCaches: true };
			return { exitCode: 0, stdout: Buffer.from(`${JSON.stringify(answer)}\n`), stderr: Buffer.alloc(0) };
		}
		const { code, out } = inMachine(request.command, { stdin: request.stdin });
		return { exitCode: code, stdout: out, stderr: Buffer.alloc(0) };
	},
	async pushInstanceProgram(_project, _name, path, content, mode) {
		const { code } = inMachine(["/bin/sh", "-c", `cat > "$1" && chmod ${mode.toString(8)} "$1"`, "push", path], { stdin: content });
		if (code !== 0) throw new Error("The machine did not take the program");
	},
};

function channelOf(uid: number): CloudClaudeHomeChannel {
	return {
		open: async () => {
			const waiting: string[] = [];
			let wake: () => void = () => undefined;
			let over = false;
			const tell = (message: object): void => {
				waiting.push(JSON.stringify(message));
				wake();
			};
			return {
				write: (line) => {
					const { id, method, params = {} } = JSON.parse(line);
					if (method === "initialize") tell({ id, result: {} });
					else if (method === "fs/writeFile") {
						const path = decodeURIComponent(new URL(params.path).pathname);
						const { code } = inMachine(["/bin/sh", "-c", 'cat > "$1"', "write", path], { uid, stdin: Buffer.from(params.dataBase64, "base64") });
						tell(code === 0 ? { id, result: {} } : { id, error: { message: "not written" } });
					} else if (method === "process/start") {
						const child = spawn("docker", ["exec", "-i", "--user", `${uid}:${uid}`, "--env", `HOME=/home/qorpera-${uid}`, container, ...params.argv]);
						tell({ id, result: {} });
						let seq = 0;
						const say = (said: string, more: object): void => tell({ method: said, params: { processId: params.processId, seq: ++seq, ...more } });
						child.stdout.on("data", (chunk: Buffer) => say("process/output", { stream: "stdout", chunk: chunk.toString("base64") }));
						child.once("close", (exitCode) => {
							say("process/exited", { exitCode });
							say("process/closed", {});
						});
					}
				},
				lines: (async function* () {
					while (!over) {
						while (waiting.length) yield waiting.shift() as string;
						if (!over) await new Promise<void>((resolve) => void (wake = resolve));
					}
				})(),
				close: async () => {
					over = true;
					wake();
				},
			};
		},
	};
}

const KEY = "0123456789abcdef".repeat(4);
const soon = () => AbortSignal.timeout(60_000);
const thread = (uid: number) => {
	const conversation = randomUUID();
	const memory = sealClaudeMemory(KEY, conversation, randomBytes(3 * 1024 * 1024 + uid));
	const store = machineThreadMemoryStore({ channel: channelOf(uid), sessionId: randomUUID(), machineId: randomUUID() });
	return {
		uid,
		home: `/home/qorpera-${uid}`,
		folder: `/home/qorpera-${uid}/.qorpera-thread`,
		save: () => store.save(conversation, memory, soon()),
		remembers: async () => createHash("sha256").update((await store.load(conversation, soon())) ?? "").digest("hex") === createHash("sha256").update(memory).digest("hex"),
	};
};

const ended = new Set<number>();
const asked: number[][] = [];
const told: CodingThreadHomesCleared[] = [];
const records = mkdtempSync(join(tmpdir(), "thread-homes-records-"));
const views = new CodingFolderViews({
	client,
	agent: readFileSync(agentPath),
	program: Buffer.from("the folder program stands in"),
	records: { root: join(records, "views") },
	folder: { boundary: async (machine, final) => ({ machine, reads: "released", views: final.map((viewId) => ({ viewId, unsaved: 0 })) }) },
	control: {
		call: async (method, args) => {
			if (method === "qorpera_folder_view_open") return { schema: "qorpera.folder-view/v1", viewId: randomUUID(), pass: randomBytes(32).toString("base64url"), leaseUntil: "2027-01-01T00:00:00Z" };
			if (method === "qorpera_folder_view_close") return { schema: "qorpera.folder-view-close/v1", state: "closed", reason: "closed" };
			asked.push(args.p_uids as number[]);
			return { schema: "qorpera.code-care-thread-homes/v1", ended: (args.p_uids as number[]).filter((uid) => ended.has(uid)) };
		},
	},
	onThreadHomes: (cleared) => void told.push(cleared),
});
const machine = codingMachineFixture();
let bootId = randomUUID();
const comes = async (uid: number): Promise<number> => {
	const from = performance.now();
	await views.attach({ workerId: randomUUID(), environmentId: machine.environmentId, attachmentToken: randomUUID(), machine, bootId, uid }, Date.now() + 60_000, soon());
	return performance.now() - from;
};
const until = async (holds: () => boolean): Promise<boolean> => {
	for (const end = Date.now() + 15_000; Date.now() < end; await delay(50)) if (holds()) return true;
	return false;
};

const over = thread(200001);
const living = thread(200002);
const hostile = thread(200003);
const later = thread(200004);
try {
	for (const { uid, home } of [over, living, hostile, later])
		shell(`groupadd --gid ${uid} qorpera-${uid} && useradd --uid ${uid} --gid ${uid} --create-home --home-dir ${home} --shell /bin/bash qorpera-${uid} && chmod 0700 ${home}`);
	for (const one of [over, living, later]) {
		await one.save();
		shell("mkdir -p ~/work && echo mine > ~/work/notes.txt", one.uid);
	}
	shell("mkdir -p /srv/others && echo kept > /srv/others/file && chmod -R a+rX /srv/others");
	shell(`ln -s /srv/others ~/.qorpera-thread`, hostile.uid);
	const before = { living: print(living.folder), later: print(later.folder), over: print(`${over.home}/work`) };
	check("the box's own store has put a memory in each home, closed to everybody else", before.living.endsWith(`qorpera-${living.uid} 700`) && (await over.remembers()) && (await living.remembers()));

	const took = await comes(living.uid);
	await until(() => asked.length === 1);
	await delay(300);
	check("the packaged agent is installed and says which homes hold one", JSON.stringify(asked) === "[[200001,200002,200003,200004]]", asked);
	check("while every thread lives, nothing goes", execs.filter((verb) => verb === "thread-homes").length === 1 && print(over.folder) !== "gone" && print(living.folder) === before.living, `the mount took ${Math.round(took)} ms`);

	for (const one of [over, hostile]) ended.add(one.uid);
	await comes(living.uid);
	await delay(500);
	check("within the hour and the same start nobody looks again", asked.length === 1 && print(over.folder) !== "gone");

	const stopped = spawnSync("docker", ["restart", "-t", "1", container]).status === 0;
	bootId = randomUUID();
	await comes(living.uid);
	check("the machine was off and is up again, and the first session that comes sets it going", stopped && (await until(() => told.length === 1)), told);
	check("the memory of the ended thread is gone", print(over.folder) === "gone" && !(await over.remembers()));
	check("and nothing else of its home", print(`${over.home}/work`) === before.over);
	check("a link in its place is gone, and what it led to is not", shell(`[ -L ${hostile.folder} ] && echo there || echo gone`) === "gone" && shell("cat /srv/others/file") === "kept");
	check("the memories of the living threads are the same to the byte, and can be read", print(living.folder) === before.living && print(later.folder) === before.later && (await living.remembers()) && (await later.remembers()));
	check("two were cleared, and that is said without a name or a path", JSON.stringify(told) === JSON.stringify([{ machineId: machine.machineId, cleared: 2 }]), told);

	ended.add(later.uid);
	bootId = randomUUID();
	await comes(living.uid);
	await until(() => told.length === 2);
	check("the next one goes at the next start", print(later.folder) === "gone" && print(living.folder) === before.living, told[1]);
} catch (error) {
	check("ran to its end", false, String(error).slice(0, 600));
} finally {
	rmSync(records, { recursive: true, force: true });
}
console.log(failed === 0 ? "EVERYTHING HOLDS" : `${failed} DO NOT HOLD`);
process.exit(failed === 0 ? 0 : 1);
