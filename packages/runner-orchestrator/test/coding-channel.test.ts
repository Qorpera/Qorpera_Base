import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { CLOUD_MACHINE_HOME, CODING_GUEST } from "@qorpera/contracts";
import { describe, expect, it, vi } from "vitest";
import {
	commandThatOnlySays,
	commandWithoutSecretsWords,
	refusedSecretsWords,
	withCommandWords,
} from "../src/coding-channel-proxy.ts";
import { CodingSessionRefused } from "../src/coding-command-secrets.ts";
import {
	CODING_MACHINE_CHANNEL,
	codingMachineChannelCommand,
	injectCodingChannelExecEnv,
	maskCodingChannelExecLines,
} from "../src/coding-executor-host.ts";
import { CodingSecretMask } from "../src/coding-secret-mask.ts";
import { validExecPipe } from "../src/lxd-client.ts";

describe("codingMachineChannelCommand", () => {
	const bootId = randomUUID();
	const workerId = randomUUID();
	const compact = workerId.replaceAll("-", "").toLowerCase();

	it("builds an isolated transient systemd-run unit for exec channels within LXD validExecPipe limits", () => {
		const args = codingMachineChannelCommand({
			bootId,
			workerId,
			uid: 200042,
			cwd: "/company/code/org/repo/worktrees/s1",
			channel: "0123456789abcdef",
			kind: "exec",
		});
		expect(args.length).toBeLessThanOrEqual(64);
		expect(
			validExecPipe({
				command: args,
				environment: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C.UTF-8" },
				cwd: "/",
				maxStdoutBytes: 1024,
				stderrTailBytes: 4096,
			}),
		).toBe(true);
		expect(args.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
		expect(args[2]).toContain("/proc/sys/kernel/random/boot_id");
		expect(args[2]).toContain("user.json");
		expect(args[2]).toContain("qorpera-folder-$worker.service");
		expect(args[2]).toContain("/proc/self/mountinfo");
		expect(args[2]).toContain("/home/qorpera-$uid/.codex");
		expect(args[2]).toContain("/run/systemd/resolve/resolv.conf");
		expect(args.slice(3, 8)).toEqual([bootId, compact, "200042", "1", "/usr/bin/systemd-run"]);
		expect(args).toContain(`--unit=${CODING_MACHINE_CHANNEL.unitPrefix}${compact}-0123456789abcdef`);
		expect(args).toContain(`--slice=qorpera-coding-${compact}.slice`);
		expect(args).toContain("--uid=200042");
		expect(args).toContain("--gid=200042");
		expect(args).toContain("--working-directory=/company/code/org/repo/worktrees/s1");
		expect(args).toContain("--property=ProtectProc=invisible");
		expect(args).toContain("--property=PrivateIPC=yes");
		expect(args).toContain(`--property=NetworkNamespacePath=/run/netns/qorpera-${compact}`);
		expect(args).toContain(`--property=BindPaths=${CODING_GUEST.folder}/mounts/${compact}:/company`);
		expect(args).toContain(
			`--property=BindReadOnlyPaths=${CODING_GUEST.folder}/views/${compact}.json:${CODING_GUEST.folder}/view.json`,
		);
		expect(args).toContain("--setenv=HOME=/home/qorpera-200042");
		expect(args).toContain("--setenv=USER=qorpera-200042");
		expect(args).toContain("--setenv=CODEX_HOME=/home/qorpera-200042/.codex");
		expect(args).toContain("--setenv=DOCKER_HOST=unix:///run/user/200042/docker.sock");
		expect(args.slice(-5)).toEqual(["--", CODING_MACHINE_CHANNEL.codex, "exec-server", "--listen", "stdio"]);
		expect(CODING_MACHINE_CHANNEL.codexSha256).toBe(CLOUD_MACHINE_HOME.codexSha256);
	});

	it("builds a minimal-environment unit for sftp channels within LXD validExecPipe limits", () => {
		const args = codingMachineChannelCommand({
			bootId,
			workerId,
			uid: 200042,
			cwd: "/company",
			channel: "fedcba9876543210",
			kind: "sftp",
		});
		expect(args.length).toBeLessThanOrEqual(64);
		expect(
			validExecPipe({
				command: args,
				environment: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C.UTF-8" },
				cwd: "/",
				maxStdoutBytes: 1024,
				stderrTailBytes: 4096,
			}),
		).toBe(true);
		expect(args[6]).toBe("0");
		expect(args).toContain(`--unit=${CODING_MACHINE_CHANNEL.unitPrefix}${compact}-sftp-fedcba9876543210`);
		expect(args).not.toContain("--setenv=CODEX_HOME=/home/qorpera-200042/.codex");
		expect(args.slice(-2)).toEqual(["--", CODING_MACHINE_CHANNEL.sftpServer]);
	});

	it("rejects invalid uid, channel, or cwd values", () => {
		expect(() =>
			codingMachineChannelCommand({ bootId, workerId, uid: 1000, cwd: "/company", channel: "0123456789abcdef" }),
		).toThrow("CODING_CHANNEL_COMMAND_INVALID");
		expect(() =>
			codingMachineChannelCommand({ bootId, workerId, uid: 200001, cwd: "relative", channel: "0123456789abcdef" }),
		).toThrow("CODING_CHANNEL_COMMAND_INVALID");
		expect(() =>
			codingMachineChannelCommand({ bootId, workerId, uid: 200001, cwd: "/company", channel: "not-hex!" }),
		).toThrow("CODING_CHANNEL_COMMAND_INVALID");
	});
});

describe("injectCodingChannelExecEnv", () => {
	it("merges authoritative session env and keeps only allowlisted client vars on process/start", () => {
		const authoritative = {
			HOME: "/home/qorpera-200001",
			USER: "qorpera-200001",
			SECRET_API_KEY: "sk-live-secret-9999",
			GIT_CONFIG_COUNT: "1",
		};
		const readMap = new Map<string, string>();
		const input = JSON.stringify({
			id: 1,
			method: "process/start",
			params: {
				processId: "p1",
				argv: ["/bin/bash", "-c", "env"],
				env: {
					HOME: "/var/lib/qorpera-agent",
					LD_PRELOAD: "/tmp/evil.so",
					CLAUDECODE: "1",
					TERM: "xterm-256color",
				},
			},
		});
		const out = JSON.parse(injectCodingChannelExecEnv(input, authoritative, readMap)) as {
			params: { env: Record<string, string> };
		};
		expect(out.params.env).toEqual({
			...authoritative,
			CLAUDECODE: "1",
			TERM: "xterm-256color",
		});

		const readReq = JSON.stringify({ id: 7, method: "process/read", params: { processId: "p1" } });
		expect(injectCodingChannelExecEnv(readReq, authoritative, readMap)).toBe(readReq);
		expect(readMap.get("7")).toBe("p1");

		const initLine = '{"id":0,"method":"initialize","params":{}}';
		expect(injectCodingChannelExecEnv(initLine, authoritative, readMap)).toBe(initLine);
	});
});

describe("what a turn hears when a repository's secrets are gone", () => {
	const portal = { repository: "surfaces/portal", why: "taken_off", hadSecrets: true } as const;
	const words = refusedSecretsWords([portal]);
	const event = (method: string, params: Record<string, unknown>) => JSON.stringify({ method, params });
	const heard = async (lines: readonly string[], processId = "p1") => {
		const said = vi.fn(() => words);
		const out: string[] = [];
		const given = (async function* () {
			yield* lines;
		})();
		for await (const line of withCommandWords(given, new Map([[processId, said]]))) out.push(line);
		return { out, said };
	};
	const notice = (processId: string, stream: string) =>
		event("process/output", { processId, stream, chunk: Buffer.from(words).toString("base64") });

	it("stands once in the error output of its command, before anything that one says", async () => {
		const lines = [
			JSON.stringify({ id: 1, result: {} }),
			'not json but "process/output"',
			JSON.stringify({ id: 2, result: { processId: "p1" } }),
			event("process/output", { processId: "p1", stream: "stdout", chunk: "aGk=" }),
			event("process/exited", { processId: "p1", exitCode: 0 }),
			event("process/output", { processId: "p2", stream: "stdout", chunk: "aGk=" }),
		];
		const { out, said } = await heard(lines);
		expect(out).toEqual([...lines.slice(0, 3), notice("p1", "stderr"), ...lines.slice(3)]);
		expect(said).toHaveBeenCalledOnce();
		expect(words).toContain("surfaces/portal are gone, because it was taken off the company while this turn ran");
		const never = refusedSecretsWords([{ ...portal, why: "not_granted", hadSecrets: false }]);
		expect(never).toContain(
			"surfaces/portal has no secrets in this turn, because the company's agent may no longer use it.",
		);
		expect(never).not.toContain("stays unset");
	});

	it("reaches a silent command before its end, a terminal on its own stream, and is not counted as said by no command", async () => {
		const silent = event("process/exited", { processId: "p1", exitCode: 0 });
		expect((await heard([silent])).out).toEqual([notice("p1", "stderr"), silent]);
		const terminal = event("process/output", { processId: "p1", stream: "pty", chunk: "aGk=" });
		expect((await heard([terminal])).out).toEqual([notice("p1", "pty"), terminal]);
		const other = event("process/exited", { processId: "p2", exitCode: 0 });
		const none = await heard([JSON.stringify({ id: 1, result: {} }), other]);
		expect(none.out).toHaveLength(2);
		expect(none.said).not.toHaveBeenCalled();
	});

	it("says nothing when another command said it meanwhile", async () => {
		const silent = event("process/exited", { processId: "p1", exitCode: 0 });
		const given = (async function* () {
			yield silent;
		})();
		const out: string[] = [];
		for await (const line of withCommandWords(given, new Map([["p1", () => refusedSecretsWords([])]])))
			out.push(line);
		expect(out).toEqual([silent]);
	});

	it("turns a command that may not start into one that only says why, and ends with 126", async () => {
		const start = {
			id: 4,
			method: "process/start",
			params: {
				processId: "p4",
				argv: ["/bin/bash", "-c", "rm -rf build"],
				cwd: "file:///company",
				env: {},
				tty: true,
				arg0: "bash",
			},
		};
		const away = commandWithoutSecretsWords(new Error("CODING_ENVIRONMENT_UNAVAILABLE"));
		expect(away).toContain("does not answer, and its last answer is more than two minutes old");
		expect(away).toContain("Nothing was refused");
		const said = JSON.parse(commandThatOnlySays(JSON.stringify(start), `${away}'$(id)'`)) as typeof start;
		expect(said).toMatchObject({
			id: 4,
			method: "process/start",
			params: { processId: "p4", cwd: "file:///company", tty: false },
		});
		expect(JSON.stringify(said)).not.toContain("rm -rf");
		const [program, ...args] = said.params.argv;
		const ran = spawnSync(program as string, args, { encoding: "utf8" });
		expect([ran.status, ran.stdout, ran.stderr]).toEqual([126, "", `${away}'$(id)'`]);

		const over = commandWithoutSecretsWords(new CodingSessionRefused());
		expect(over).toContain("refuses this turn its secrets");
		expect(over).not.toContain("Nothing was refused");

		const large = commandWithoutSecretsWords(new Error("CODING_ENVIRONMENT_TOO_LARGE"));
		expect(large).toContain("(CODING_ENVIRONMENT_TOO_LARGE)");
		expect(large).not.toContain("does not answer");
		expect(commandWithoutSecretsWords(new Error("connect to 10.0.0.1 failed"))).not.toContain("10.0.0.1");
	});
});

describe("maskCodingChannelExecLines", () => {
	it("masks secrets across split process/output, split process/read chunks, fs/readFile dataBase64, stream eviction, and early EOF", async () => {
		const secret = "top-secret-token-12345678";
		const mask = new CodingSecretMask([secret]);
		const readProcessById = new Map<string, string>([
			["2", "p2"],
			["3", "p2"],
		]);
		const rawLines = [
			JSON.stringify({
				method: "process/output",
				params: { processId: "p1", stream: "stdout", chunk: Buffer.from("prefix top-secret-").toString("base64") },
			}),
			JSON.stringify({
				method: "process/output",
				params: {
					processId: "p1",
					stream: "stdout",
					chunk: Buffer.from("token-12345678 suffix").toString("base64"),
				},
			}),
			JSON.stringify({
				method: "process/exited",
				params: { processId: "p1", exitCode: 0 },
			}),
			JSON.stringify({
				id: 2,
				result: {
					chunks: [
						{ stream: "stdout", chunk: Buffer.from("first top-").toString("base64") },
						{ stream: "stdout", chunk: Buffer.from("secret-").toString("base64") },
					],
					note: `saw ${secret}`,
				},
			}),
			JSON.stringify({
				id: 3,
				result: {
					chunks: [{ stream: "stdout", chunk: Buffer.from("token-12345678 end").toString("base64") }],
					closed: true,
				},
			}),
			JSON.stringify({
				id: 4,
				result: {
					dataBase64: Buffer.from(`config=${secret}\n`).toString("base64"),
				},
			}),
			JSON.stringify({
				method: "process/output",
				params: { processId: "p3", stream: "stdout", chunk: Buffer.from("tail top-sec").toString("base64") },
			}),
		];
		const collected: Record<string, unknown>[] = [];
		for await (const line of maskCodingChannelExecLines(
			(async function* () {
				for (const l of rawLines) yield l;
			})(),
			() => mask.stream(),
			readProcessById,
		)) {
			collected.push(JSON.parse(line) as Record<string, unknown>);
		}
		const p1Stdout = collected
			.filter((m) => m.method === "process/output" && (m.params as { processId: string }).processId === "p1")
			.map((m) => Buffer.from(String((m.params as { chunk: string }).chunk), "base64").toString("utf8"))
			.join("");
		expect(p1Stdout).toBe("prefix *** suffix");
		const exitedIdx = collected.findIndex((m) => m.method === "process/exited");
		const lastP1OutputIdx = collected.reduce(
			(last, m, idx) =>
				m.method === "process/output" && (m.params as { processId: string }).processId === "p1" ? idx : last,
			-1,
		);
		expect(exitedIdx).toBe(lastP1OutputIdx + 1);

		const readRes1 = collected.find((m) => m.id === 2)?.result as {
			chunks: { chunk: string }[];
			note: string;
		};
		const readRes2 = collected.find((m) => m.id === 3)?.result as { chunks: { chunk: string }[] };
		const combinedRead = [...readRes1.chunks, ...readRes2.chunks]
			.map((c) => Buffer.from(c.chunk, "base64").toString("utf8"))
			.join("");
		expect(combinedRead).toBe("first *** end");
		expect(readRes1.note).toBe("saw ***");

		const readFileRes = collected.find((m) => m.id === 4)?.result as { dataBase64: string };
		expect(Buffer.from(readFileRes.dataBase64, "base64").toString("utf8")).toBe("config=***\n");

		const p3Stdout = collected
			.filter((m) => m.method === "process/output" && (m.params as { processId: string }).processId === "p3")
			.map((m) => Buffer.from(String((m.params as { chunk: string }).chunk), "base64").toString("utf8"))
			.join("");
		expect(p3Stdout).toBe("tail top-sec");
	});

	it("keeps process/read masks intact across an interleaved process/exited notification until closed read", async () => {
		const secret = "top-secret-token-12345678";
		const mask = new CodingSecretMask([secret]);
		const readProcessById = new Map<string, string>([
			["10", "p-poll"],
			["11", "p-poll"],
		]);
		const rawLines = [
			JSON.stringify({
				id: 10,
				result: {
					chunks: [{ seq: 1, stream: "stdout", chunk: Buffer.from("line top-sec").toString("base64") }],
					closed: false,
				},
			}),
			JSON.stringify({
				method: "process/exited",
				params: { processId: "p-poll", exitCode: 0 },
			}),
			JSON.stringify({
				id: 11,
				result: {
					chunks: [{ seq: 2, stream: "stdout", chunk: Buffer.from("ret-done").toString("base64") }],
					closed: true,
				},
			}),
		];
		const collected: Record<string, unknown>[] = [];
		for await (const line of maskCodingChannelExecLines(
			(async function* () {
				for (const l of rawLines) yield l;
			})(),
			() => mask.stream(),
			readProcessById,
		)) {
			collected.push(JSON.parse(line) as Record<string, unknown>);
		}
		expect(collected.some((m) => m.method === "process/output")).toBe(false);
		const res1 = collected.find((m) => m.id === 10)?.result as { chunks: { seq: number; chunk: string }[] };
		const res2 = collected.find((m) => m.id === 11)?.result as { chunks: { seq: number; chunk: string }[] };
		const combined = [...res1.chunks, ...res2.chunks]
			.map((c) => Buffer.from(c.chunk, "base64").toString("utf8"))
			.join("");
		expect(combined).toBe("line top-secret-done");
		expect(res2.chunks).toHaveLength(1);
		expect(res2.chunks[0]?.seq).toBe(2);
	});

	it("preserves metadata and advances seq when flushing a held-back tail on an empty closed read", async () => {
		const secret = "top-secret-token-12345678";
		const mask = new CodingSecretMask([secret]);
		const readProcessById = new Map<string, string>([
			["20", "p-empty-close"],
			["21", "p-empty-close"],
		]);
		const rawLines = [
			JSON.stringify({
				id: 20,
				result: {
					chunks: [
						{ seq: 4, stream: "stdout", tag: "keep", chunk: Buffer.from("prefix top-sec").toString("base64") },
					],
					closed: false,
				},
			}),
			JSON.stringify({
				id: 21,
				result: {
					chunks: [],
					closed: true,
				},
			}),
		];
		const collected: Record<string, unknown>[] = [];
		for await (const line of maskCodingChannelExecLines(
			(async function* () {
				for (const l of rawLines) yield l;
			})(),
			() => mask.stream(),
			readProcessById,
		)) {
			collected.push(JSON.parse(line) as Record<string, unknown>);
		}
		const res1 = collected.find((m) => m.id === 20)?.result as {
			chunks: { seq: number; stream: string; tag?: string; chunk: string }[];
		};
		const res2 = collected.find((m) => m.id === 21)?.result as {
			chunks: { seq: number; stream: string; tag?: string; chunk: string }[];
		};
		const combined = [...res1.chunks, ...res2.chunks]
			.map((c) => Buffer.from(c.chunk, "base64").toString("utf8"))
			.join("");
		expect(combined).toBe("prefix top-sec");
		expect(res2.chunks).toHaveLength(1);
		expect(res2.chunks[0]).toMatchObject({ seq: 5, stream: "stdout", tag: "keep" });
	});

	it("assigns distinct process-wide seq numbers and advances nextSeq when flushing two streams on an empty closed read", async () => {
		const secret = "top-secret-token-12345678";
		const mask = new CodingSecretMask([secret]);
		const readProcessById = new Map<string, string>([
			["30", "p-two-stream"],
			["31", "p-two-stream"],
		]);
		const rawLines = [
			JSON.stringify({
				id: 30,
				result: {
					chunks: [
						{ seq: 4, stream: "stdout", chunk: Buffer.from("out top-sec").toString("base64") },
						{ seq: 5, stream: "stderr", chunk: Buffer.from("err top-sec").toString("base64") },
					],
					nextSeq: 6,
					closed: false,
				},
			}),
			JSON.stringify({
				id: 31,
				result: {
					chunks: [],
					nextSeq: 6,
					closed: true,
				},
			}),
		];
		const collected: Record<string, unknown>[] = [];
		for await (const line of maskCodingChannelExecLines(
			(async function* () {
				for (const l of rawLines) yield l;
			})(),
			() => mask.stream(),
			readProcessById,
		)) {
			collected.push(JSON.parse(line) as Record<string, unknown>);
		}
		const res1 = collected.find((m) => m.id === 30)?.result as {
			chunks: { seq: number; stream: string; chunk: string }[];
		};
		const res2 = collected.find((m) => m.id === 31)?.result as {
			chunks: { seq: number; stream: string; chunk: string }[];
			nextSeq: number;
		};
		const byStream = (stream: string) =>
			[...res1.chunks, ...res2.chunks]
				.filter((c) => c.stream === stream)
				.map((c) => Buffer.from(c.chunk, "base64").toString("utf8"))
				.join("");
		expect(byStream("stdout")).toBe("out top-sec");
		expect(byStream("stderr")).toBe("err top-sec");
		expect(res2.chunks).toHaveLength(2);
		expect(res2.chunks.map((c) => c.seq)).toEqual([6, 7]);
		expect(res2.nextSeq).toBe(8);
	});

	it("flushes oldest held-back stream bytes cleanly when more than 1024 streams are opened", async () => {
		const secret = "top-secret-token-12345678";
		const mask = new CodingSecretMask([secret]);
		const rawLines: string[] = [];
		for (let i = 0; i < 1026; i += 1) {
			rawLines.push(
				JSON.stringify({
					method: "process/output",
					params: {
						processId: `s-${i}`,
						stream: "stdout",
						chunk: Buffer.from("top-sec").toString("base64"),
					},
				}),
			);
		}
		const byProc = new Map<string, string>();
		for await (const line of maskCodingChannelExecLines(
			(async function* () {
				for (const l of rawLines) yield l;
			})(),
			() => mask.stream(),
		)) {
			const parsed = JSON.parse(line) as { method?: string; params?: { processId: string; chunk: string } };
			if (parsed.method === "process/output" && parsed.params) {
				const prev = byProc.get(parsed.params.processId) ?? "";
				byProc.set(parsed.params.processId, prev + Buffer.from(parsed.params.chunk, "base64").toString("utf8"));
			}
		}
		expect(byProc.get("s-0")).toBe("top-sec");
		expect(byProc.get("s-1")).toBe("top-sec");
		expect(byProc.get("s-1025")).toBe("top-sec");
		expect(byProc.size).toBe(1026);
	});

	it("skips raw base64 payload keys in metadata masking and reuses stateless maskText without per-field stream allocations", async () => {
		const secret = "top-secret-token-12345678";
		const mask = new CodingSecretMask([secret]);
		const seenMetaTexts: string[] = [];
		const origMaskText = mask.maskText.bind(mask);
		mask.maskText = (text: string) => {
			seenMetaTexts.push(text);
			return origMaskText(text);
		};
		let createdStreams = 0;
		const createMask = () => {
			createdStreams += 1;
			return mask.stream();
		};
		const readProcessById = new Map<string, string>([["50", "p-read"]]);
		const outputPayloadB64 = Buffer.from(`out=${secret}`).toString("base64");
		const readPayloadB64 = Buffer.from(`read=${secret}`).toString("base64");
		const filePayloadB64 = Buffer.from(`file=${secret}`).toString("base64");
		const rawLines = [
			JSON.stringify({
				method: "process/output",
				params: { processId: "p-out", stream: "stdout", note: `meta ${secret}`, chunk: outputPayloadB64 },
			}),
			JSON.stringify({
				method: "process/output",
				params: { processId: "p-out", stream: "stdout", note: "second", chunk: outputPayloadB64 },
			}),
			JSON.stringify({
				id: 50,
				result: {
					note: `resp ${secret}`,
					chunks: [{ seq: 1, stream: "stdout", tag: `tag ${secret}`, chunk: readPayloadB64 }],
					closed: true,
				},
			}),
			JSON.stringify({
				id: 51,
				result: { path: `/tmp/${secret}.txt`, dataBase64: filePayloadB64 },
			}),
		];
		const collected: Record<string, unknown>[] = [];
		for await (const line of maskCodingChannelExecLines(
			(async function* () {
				for (const l of rawLines) yield l;
			})(),
			createMask,
			readProcessById,
		)) {
			collected.push(JSON.parse(line) as Record<string, unknown>);
		}
		expect(createdStreams).toBe(2);
		expect(seenMetaTexts).not.toContain(outputPayloadB64);
		expect(seenMetaTexts).not.toContain(readPayloadB64);
		expect(seenMetaTexts).not.toContain(filePayloadB64);
		expect((collected[0]?.params as { note: string; chunk: string }).note).toBe("meta ***");
		expect(Buffer.from((collected[0]?.params as { chunk: string }).chunk, "base64").toString("utf8")).toBe("out=***");
		const readRes = collected.find((m) => m.id === 50)?.result as {
			note: string;
			chunks: { tag: string; chunk: string }[];
		};
		expect(readRes.note).toBe("resp ***");
		expect(readRes.chunks[0]?.tag).toBe("tag ***");
		expect(Buffer.from(readRes.chunks[0]!.chunk, "base64").toString("utf8")).toBe("read=***");
		const fileRes = collected.find((m) => m.id === 51)?.result as { path: string; dataBase64: string };
		expect(fileRes.path).toBe("/tmp/***.txt");
		expect(Buffer.from(fileRes.dataBase64, "base64").toString("utf8")).toBe("file=***");
	});

	it("never emits synthetic process/output notifications when unclosed process/read streams are evicted or hit EOF", async () => {
		const secret = "top-secret-token-12345678";
		const mask = new CodingSecretMask([secret]);
		const rawLines: string[] = [];
		const readProcessById = new Map<string, string>();
		for (let i = 0; i < 1026; i += 1) {
			readProcessById.set(String(i), `p-read-${i}`);
			rawLines.push(
				JSON.stringify({
					id: i,
					result: {
						chunks: [{ seq: 1, stream: "stdout", chunk: Buffer.from("top-sec").toString("base64") }],
						closed: false,
					},
				}),
			);
		}
		const collected: Record<string, unknown>[] = [];
		for await (const line of maskCodingChannelExecLines(
			(async function* () {
				for (const l of rawLines) yield l;
			})(),
			() => mask.stream(),
			readProcessById,
		)) {
			collected.push(JSON.parse(line) as Record<string, unknown>);
		}
		expect(collected).toHaveLength(1026);
		expect(collected.some((m) => m.method === "process/output")).toBe(false);
	});

	describe("the end of a process", () => {
		const secret = "made-up-secret-0123456789";
		const output = (seq: number, text: string, stream = "stdout") => ({
			method: "process/output",
			params: { processId: "p1", seq, stream, chunk: Buffer.from(text).toString("base64") },
		});
		const exited = (seq: number) => ({ method: "process/exited", params: { processId: "p1", seq, exitCode: 0 } });
		const closed = (seq: number) => ({ method: "process/closed", params: { processId: "p1", seq } });
		interface Event {
			method: string;
			params: { stream?: string; chunk?: string };
		}
		const said = (events: readonly Event[], stream = "stdout"): string =>
			Buffer.concat(
				events
					.filter((event) => event.method === "process/output" && event.params.stream === stream)
					.map((event) => Buffer.from(event.params.chunk ?? "", "base64")),
			).toString("utf8");
		const whileOpen = async (sent: readonly object[]): Promise<Event[]> => {
			const mask = new CodingSecretMask([secret]);
			const events: Event[] = [];
			let endChannel = (): void => undefined;
			const channelEnd = new Promise<void>((resolve) => {
				endChannel = resolve;
			});
			let taken = (): void => undefined;
			const allTaken = new Promise<void>((resolve) => {
				taken = resolve;
			});
			const reading = (async () => {
				for await (const line of maskCodingChannelExecLines(
					(async function* () {
						for (const event of sent) yield JSON.stringify(event);
						taken();
						await channelEnd;
					})(),
					() => mask.stream(),
				))
					events.push(JSON.parse(line) as Event);
			})();
			await allTaken;
			const seen = [...events];
			endChannel();
			await reading;
			return seen;
		};

		it("masks a secret whose rest is written after the process exited", async () => {
			for (let cut = 1; cut < secret.length; cut += 1) {
				const events = await whileOpen([
					output(1, `key=${secret.slice(0, cut)}`),
					exited(2),
					output(3, `${secret.slice(cut)} end`),
					closed(4),
				]);
				expect(said(events)).toBe("key=*** end");
			}
		});

		it("masks a secret whose rest was numbered before the exit and arrives after it", async () => {
			const events = await whileOpen([
				output(1, secret.slice(0, 9)),
				output(2, secret.slice(0, 12), "stderr"),
				exited(5),
				output(3, secret.slice(9)),
				output(4, secret.slice(12), "stderr"),
				closed(6),
			]);
			expect(said(events)).toBe("***");
			expect(said(events, "stderr")).toBe("***");
		});

		it("sends the bytes it held back before closed, while the channel stays open", async () => {
			const late = await whileOpen([output(1, "a"), exited(2), output(3, "end made-up"), closed(4)]);
			expect(said(late)).toBe("aend made-up");
			expect(late.at(-1)?.method).toBe("process/closed");
			const closedFirst = await whileOpen([output(1, "end made-up"), closed(3), exited(2)]);
			expect(said(closedFirst)).toBe("end made-up");
			expect(closedFirst.map((event) => event.method)).toEqual([
				"process/output",
				"process/output",
				"process/closed",
				"process/exited",
			]);
		});
	});
});
