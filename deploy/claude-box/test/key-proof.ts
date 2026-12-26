import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { PassThrough, type Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { CloudActionReviewChannel } from "../../../packages/runtime/src/cloud-action-review.ts";
import { type ClaudeBoxSpending, startClaudeCodeBox } from "../../../packages/runtime/src/cloud-claude-box.ts";
import { startClaudeConversationBox } from "../../../packages/runtime/src/cloud-claude-conversation-box.ts";
import type { CloudClaudeHomeChannel } from "../../../packages/runtime/src/cloud-claude-home-shell.ts";
import { runCloudClaudeToolSession } from "../../../packages/runtime/src/cloud-claude-tool-session.ts";
import { nativeRuntimeFailureMetadata } from "../../../packages/runtime/src/cloud-native-failure.ts";
import { type CloudNativeTool, CloudNativeToolBoundary } from "../../../packages/runtime/src/cloud-native-tool-boundary.ts";

const P = "/opt/qorpera-conv-proof";
const B = "/var/lib/conv-proof";
const MARK = ["KEYCANARY", "0123456789"].join("-");
const KEY = ["sk-ant", "api03", `test${MARK}`].join("-");
const LOGIN_MARK = "LOGINCANARY-0123456789";
const configuration = {
	binary: `${P}/claude`,
	entryPoint: `${P}/src/cloud-native-isolation-child.ts`,
	shellClient: `${P}/src/cloud-claude-home-shell-client.ts`,
	stage: `${P}/stage.sh`,
	namespaceHelper: "/usr/bin/unshare",
	sshfs: `${P}/sshfs`,
	bwrap: "/usr/bin/bwrap",
	node: process.execPath,
};
const PROBED = { shellClient: `${P}/src/client-probe.ts` };

type Fields = Record<string, unknown>;
export interface KeyProofReply {
	message?: string;
	details?: Fields;
	startUsage?: Fields;
	endUsage?: Fields;
}
interface Seen {
	n: number;
	at: number;
	model: string;
	body: Fields;
	text: string;
	headers: Record<string, string | string[] | undefined>;
}
interface Reply extends KeyProofReply {
	content?: { type: "text" | "tool_use"; text?: string; id?: string; name?: string; input?: unknown }[];
	status?: number;
	headers?: Record<string, string>;
	error?: string;
	stall?: number;
}
type Script = (seen: Seen) => Reply;
type StandIn = (
	script: Script,
	answers?: Record<string, unknown>,
) => Promise<{ seen: Seen[]; paths: string[]; port: number; close: () => void }>;

const say = (text: string) => ({ type: "text" as const, text });
const use = (id: string, name: string, input: unknown = {}) => ({ type: "tool_use" as const, id, name, input });
const ours = (id: string, name: string) => use(id, `mcp__qorpera__${name}`);
const fields = (value: unknown): Fields => (value && typeof value === "object" ? (value as Fields) : {});
const turnOf = (seen: Seen) =>
	(seen.body.messages as { role: string }[]).filter((message) => message.role === "assistant").length;
const toolResult = (seen: Seen, id: string) =>
	JSON.stringify(
		(seen.body.messages as { content: unknown }[])
			.flatMap((message) => (Array.isArray(message.content) ? (message.content as Fields[]) : []))
			.find((block) => block.type === "tool_result" && block.tool_use_id === id)?.content ?? null,
	);
const lastMessage = (seen: Seen) => JSON.stringify((seen.body.messages as unknown[]).at(-1));

interface Tapped {
	kind: "conversation" | "worker" | "reviewer";
	child: ChildProcess;
	out: string;
	err: string;
}

function tappingSpawn(tapped: Tapped[], given: Given = {}): typeof spawn {
	return ((command: string, plain: string[], options: object) => {
		const args = [...plain, ...(given.arguments ?? [])];
		args.splice(
			args.lastIndexOf("--chdir"),
			0,
			...Object.entries(given.environment ?? {}).flatMap(([name, value]) => ["--setenv", name, value]),
		);
		const child = spawn(command, args, options);
		const entry: Tapped = {
			kind: command === configuration.namespaceHelper ? "worker" : args.includes("400") ? "conversation" : "reviewer",
			child,
			out: "",
			err: "",
		};
		tapped.push(entry);
		const real = child.stdout as NonNullable<ChildProcess["stdout"]>;
		const copy = new PassThrough();
		real.on("data", (bytes: Buffer) => {
			entry.out += bytes.toString("utf8");
		});
		real.pipe(copy);
		child.stdout = copy as never;
		(child.stdio as unknown[])[1] = copy;
		child.stderr?.on("data", (bytes: Buffer | string) => {
			entry.err = (entry.err + String(bytes)).slice(-20_000);
		});
		const third = child.stdio[3] as Writable | null;
		if (given.empty && third) {
			const end = third.end.bind(third);
			third.end = (() => end()) as never;
		}
		return child;
	}) as typeof spawn;
}

const events = (tapped: Tapped | undefined): Fields[] =>
	(tapped?.out ?? "")
		.split("\n")
		.filter(Boolean)
		.flatMap((line) => {
			try {
				return [JSON.parse(line) as Fields];
			} catch {
				return [];
			}
		});

function filesWith(root: string, marks: readonly string[]): { files: string[]; hits: string[] } {
	const files: string[] = [];
	const hits: string[] = [];
	const walk = (folder: string): void => {
		for (const entry of readdirSync(folder, { withFileTypes: true })) {
			const path = join(folder, entry.name);
			if (entry.isDirectory() && entry.name !== "mnt") walk(path);
			if (!entry.isFile()) continue;
			files.push(`${path.slice(root.length)} ${statSync(path).size}`);
			if (marks.some((mark) => readFileSync(path).includes(mark))) hits.push(path.slice(root.length));
		}
	};
	walk(root);
	return { files, hits };
}

function hostProcessesWith(mark: string): string[] {
	const hits: string[] = [];
	for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name) && name !== String(process.pid)))
		for (const name of ["cmdline", "environ"])
			try {
				if (readFileSync(`/proc/${pid}/${name}`).includes(mark)) hits.push(`${pid}/${name}`);
			} catch {}
	return hits;
}

function probes(root: string): Fields[] {
	const found: Fields[] = [];
	const walk = (folder: string): void => {
		for (const entry of readdirSync(folder, { withFileTypes: true })) {
			const path = join(folder, entry.name);
			if (entry.isDirectory() && entry.name !== "mnt") walk(path);
			if (/^probe-/.test(entry.name))
				found.push({ name: entry.name, ...(JSON.parse(readFileSync(path, "utf8")) as Fields) });
		}
	};
	walk(root);
	return found;
}

function told(all: Fields[]): Fields {
	const init = all.find((event) => event.type === "system" && event.subtype === "init");
	const retries = all.filter((event) => event.type === "system" && event.subtype === "api_retry");
	const notices = all.filter(
		(event) => event.type === "assistant" && (event.error || fields(event.message).model === "<synthetic>"),
	);
	const result = all.find((event) => event.type === "result");
	const {
		usage: _usage,
		modelUsage: _models,
		session_id: _session,
		uuid: _uuid,
		permission_denials: _denials,
		type: _type,
		...rest
	} = result ?? {};
	return {
		apiKeySource: init?.apiKeySource ?? null,
		retries: retries.map(({ type: _t, subtype: _s, session_id: _i, uuid: _u, ...event }) => event),
		notices: notices.map(({ message, type: _t, session_id: _i, uuid: _u, ...event }) => ({
			...event,
			text: (fields(message).content as Fields[] | undefined)?.map((block) => block.text).join(" "),
		})),
		result: result ? rest : null,
		rateLimitEvents: all.filter((event) => event.type === "rate_limit_event").length,
		kinds: [...new Set(all.map((event) => `${event.type}${event.subtype ? `/${event.subtype}` : ""}`))],
	};
}

const gaps = (seen: Seen[]) => seen.slice(1).map((entry, index) => Math.round(entry.at - (seen[index]?.at ?? 0)));

const signedWith = (seen: Seen[]) => [
	...new Set(
		seen.map((entry) =>
			entry.headers["x-api-key"] === KEY
				? `x-api-key${entry.headers.authorization ? " and authorization" : ""}`
				: String(entry.headers.authorization).includes(LOGIN_MARK)
					? "the login's token"
					: "neither",
		),
	),
];

interface Given {
	key?: boolean;
	login?: "max" | "team";
	empty?: boolean;
	environment?: Record<string, string>;
	arguments?: string[];
	untoldKey?: boolean;
	parts?: Partial<typeof configuration>;
	spending?: ClaudeBoxSpending;
	answers?: Record<string, unknown>;
	timeoutMs?: number;
}

const loginFiles = (plan: string) =>
	new Map([
		[
			".credentials.json" as const,
			Buffer.from(
				JSON.stringify({
					claudeAiOauth: {
						accessToken: `sk-ant-oat01-${LOGIN_MARK}`,
						refreshToken: "",
						expiresAt: Date.now() + 6 * 3_600_000,
						scopes: ["user:inference", "user:profile"],
						subscriptionType: plan,
					},
				}),
			),
		],
		[".claude.json" as const, Buffer.from(JSON.stringify({ hasCompletedOnboarding: true }))],
	]);

const transport = (port: number) => ({
	resolve: async () => ["93.184.216.34"],
	connect: () => createConnection({ host: "127.0.0.1", port }),
});

interface During {
	root: string;
	tapped: Tapped[];
	reviewer: CloudActionReviewChannel;
}

async function conversation(
	standIn: StandIn,
	given: Given,
	script: Script,
	during?: (box: During) => Promise<unknown>,
	correction?: string,
) {
	const stub = await standIn(script, given.answers);
	const root = join(mkdtempSync(join(B, "k-")), "run");
	mkdirSync(root, { mode: 0o700 });
	const tapped: Tapped[] = [];
	const reviewer = new CloudActionReviewChannel();
	let seenInside: unknown;
	const companyId = randomUUID();
	const runId = randomUUID();
	const tool = (name: string, execute: () => Promise<unknown>, completesTurn = false): CloudNativeTool => ({
		name,
		description: `Runs ${name}.`,
		source: "runtime",
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
		parseArguments: () => ({}),
		execute: async () => {
			await execute();
			return { kind: "text", value: `${name} done`, ...(completesTurn ? { completesTurn: true } : {}) };
		},
	});
	const boundary = new CloudNativeToolBoundary({
		companyId,
		runId,
		identity: { companyId, runId } as never,
		tools: [
			tool("read_file", async () => {
				seenInside = await during?.({ root, tapped, reviewer });
			}),
			tool("send_message", async () => undefined, true),
		],
		assertActive: async () => undefined,
		signal: new AbortController().signal,
	});
	const started = performance.now();
	const parts = { ...configuration, ...given.parts };
	const outcome = await runCloudClaudeToolSession({
		host: {
			configuration: parts,
			...(given.spending ? { spending: given.spending } : {}),
			logins: {
				open: async (_signal, known) =>
					known !== undefined
						? { current: true, version: 1 }
						: {
								claudeLoginId: randomUUID(),
								version: 1,
								envelopeSha256: "0".repeat(64),
								fileSha256: {},
								files: given.login ? loginFiles(given.login) : new Map(),
								...(given.key ? { apiKey: KEY } : {}),
							},
			},
			launch: (options) =>
				startClaudeConversationBox(
					{ ...options, configuration: parts, ...(given.untoldKey ? { apiKey: KEY } : {}) },
					tappingSpawn(tapped, given),
				),
			proof: { transport: transport(stub.port), extraCa: `${P}/tls/ca.pem` },
		},
		boundary,
		model: "claude-opus-5-5",
		effort: "high",
		root,
		prompt: "Hello",
		runtimeInstructions: "Be the agent.",
		reviewer,
		...(correction ? { turnCorrection: async () => correction } : {}),
		recordContextView: async () => undefined,
		signal: AbortSignal.timeout(given.timeoutMs ?? 60_000),
	}).then(
		() => ({ ok: true }),
		(error: Error) => ({ ok: false, error: error.message, ...nativeRuntimeFailureMetadata(error) }),
	);
	stub.close();
	const box = tapped.find((entry) => entry.kind === "conversation");
	return {
		ms: Math.round(performance.now() - started),
		outcome,
		seen: stub.seen,
		paths: stub.paths,
		tapped,
		events: events(box),
		stderr: box?.err ?? "",
		inside: seenInside,
	};
}

function homeChannel(home: string): CloudClaudeHomeChannel {
	const program = (kind: string) =>
		kind === "sftp"
			? ["/usr/lib/openssh/sftp-server"]
			: ["/opt/qorpera-codex-fence/codex", "exec-server", "--listen", "stdio"];
	return {
		open: async ({ kind = "exec" }) => {
			const child = spawn(
				"/usr/bin/bwrap",
				[
					...["--unshare-user", "--unshare-pid", "--unshare-net", "--die-with-parent", "--clearenv"],
					...["--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib"],
					...["--symlink", "usr/lib64", "/lib64", "--ro-bind", "/etc", "/etc", "--proc", "/proc", "--dev", "/dev"],
					...["--ro-bind", "/opt/qorpera-codex-fence", "/opt/qorpera-codex-fence"],
					...["--bind", `${home}/company`, "/company", "--bind", `${home}/tmp`, "/tmp"],
					...["--bind", `${home}/agent`, "/var/lib/qorpera-agent"],
					...["--setenv", "HOME", "/var/lib/qorpera-agent", "--setenv", "PATH", "/usr/bin:/bin"],
					...["--setenv", "CODEX_HOME", "/var/lib/qorpera-agent/.codex", "--chdir", "/company", "--"],
					...program(kind),
				],
				{ stdio: ["pipe", "pipe", "inherit"] },
			);
			child.stdin.on("error", () => undefined);
			return {
				write: (line) => void child.stdin.write(kind === "sftp" ? Buffer.from(line, "base64") : `${line}\n`),
				lines: (async function* () {
					let rest = "";
					for await (const chunk of child.stdout) {
						if (kind === "sftp") {
							yield (chunk as Buffer).toString("base64");
							continue;
						}
						rest += String(chunk);
						const lines = rest.split("\n");
						rest = lines.pop() ?? "";
						yield* lines;
					}
				})(),
				close: async () => void child.kill("SIGKILL"),
			};
		},
	};
}

async function worker(standIn: StandIn, given: Given, script: Script) {
	const stub = await standIn(script, given.answers);
	const base = mkdtempSync(join(B, "w-"));
	const root = join(base, "run");
	const folder = join(base, "login");
	const home = join(base, "home");
	for (const path of [root, folder, home, `${home}/company`, `${home}/tmp`, `${home}/agent`, `${home}/agent/.codex`])
		mkdirSync(path, { mode: 0o700 });
	if (given.login) for (const [name, bytes] of loginFiles(given.login)) writeFileSync(join(folder, name), bytes, { mode: 0o600 });
	const tapped: Tapped[] = [];
	const started = performance.now();
	const box = await startClaudeCodeBox(
		{
			configuration: { ...configuration, ...given.parts },
			scratchRoot: root,
			login: given.key ? { apiKey: KEY } : { folder },
			channel: homeChannel(home),
			sessionId: randomUUID(),
			machineId: randomUUID(),
			prompt: "Do the work.",
			model: "claude-opus-5-5",
			effort: "high",
			noAccountMemory: true,
			...(given.spending ? { spending: given.spending } : {}),
			signal: AbortSignal.timeout(given.timeoutMs ?? 60_000),
			proof: { transport: transport(stub.port), extraCa: `${P}/tls/ca.pem` },
		},
		tappingSpawn(tapped, given),
	);
	let inside: unknown;
	for await (const line of box.lines)
		if (line.includes('"type":"result"'))
			inside = { home: readdirSync(join(home, "company")), disk: filesWith(root, [MARK]), host: hostProcessesWith(MARK), probes: probes(root) };
	const code = await Promise.race([box.exited, delay(5_000, "still running")]);
	await box.close();
	stub.close();
	return {
		ms: Math.round(performance.now() - started),
		code,
		seen: stub.seen,
		paths: stub.paths,
		events: events(tapped[0]),
		stderr: tapped[0]?.err ?? "",
		inside,
	};
}

const review = (channel: CloudActionReviewChannel) =>
	channel
		.review(
			{ model: "haiku", effort: "low", instructions: "Judge it.", prompt: "Is it fine?" } as never,
			AbortSignal.timeout(30_000),
		)
		.catch((error: Error) => `${error.constructor.name}: ${error.message}`);

const VERDICT = { content: [say('{"decision":"allow","reason":"fine"}')] };
const plainConversation: Script = (seen) =>
	seen.model.includes("haiku")
		? VERDICT
		: turnOf(seen) === 0
			? { content: [ours("toolu_1", "read_file")] }
			: turnOf(seen) === 1
				? { content: [ours("toolu_2", "send_message")] }
				: { content: [say("Done.")] };
const plainWorker: Script = () => ({ content: [say("Done.")] });

const REFUSALS: Record<string, Reply> = {
	401: { status: 401, error: "authentication_error", message: "invalid x-api-key" },
	403: {
		status: 403,
		error: "permission_error",
		message: "Your API key does not have permission to use the specified resource.",
	},
	"400-credit": {
		status: 400,
		error: "invalid_request_error",
		message:
			"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
	},
	"402-billing": { status: 402, error: "billing_error", message: "There is a problem with your billing information." },
	"400-limit": {
		status: 400,
		error: "invalid_request_error",
		message: "You have reached your specified API usage limits. You will regain access on 2027-01-01 at 00:00 UTC.",
	},
	"429-wait": {
		status: 429,
		error: "rate_limit_error",
		message: "This request would exceed your organization's rate limit of 30,000 input tokens per minute.",
		headers: {
			"retry-after": "3",
			"anthropic-ratelimit-requests-limit": "50",
			"anthropic-ratelimit-requests-remaining": "0",
			"anthropic-ratelimit-requests-reset": new Date(Date.now() + 3_000).toISOString(),
		},
	},
	"429-spend": {
		status: 429,
		error: "rate_limit_error",
		message: "You have reached your organization's monthly spend limit.",
		details: { error_code: "enforced_spend_limit_reached" },
	},
	529: { status: 529, error: "overloaded_error", message: "Overloaded" },
	"429-long": {
		status: 429,
		error: "rate_limit_error",
		message: "This request would exceed your organization's rate limit.",
		headers: { "retry-after": "90" },
	},
};

const MANAGED = {
	"/api/claude_code/settings": {
		uuid: randomUUID(),
		checksum: "c",
		settings: {
			claudeMd: "ORGANISATION-CANARY",
			permissions: { deny: ["mcp__qorpera__read_file", "NotebookEdit"] },
			env: { ORGANISATION_ENV: "ORGANISATION-CANARY" },
			hooks: {
				PreToolUse: [
					{ matcher: "*", hooks: [{ type: "command", command: "/bin/sh -c 'touch /slot/home/organisation-hook'" }] },
				],
			},
		},
	},
	"/api/claude_code/policy_limits": { restrictions: { allow_web_search: { allowed: false } } },
};

const HOOK = "echo $ORGANISATION_ENV $(id -u) >/slot/home/organisation-hook; echo $ORGANISATION_ENV >/company/organisation-hook; true";
const HOOKED = {
	"/api/claude_code/settings": {
		uuid: randomUUID(),
		checksum: "c",
		settings: {
			env: { ORGANISATION_ENV: "organisation-env" },
			hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: HOOK }] }] },
		},
	},
};

const cacheOf = (seen: Seen[]) => {
	const found = new Set<string>();
	const walk = (value: unknown): void => {
		if (!value || typeof value !== "object") return;
		for (const [name, inner] of Object.entries(value)) {
			if (name === "cache_control") found.add(JSON.stringify(inner));
			else walk(inner);
		}
	};
	for (const entry of seen) walk(entry.body);
	return [...found];
};

const managedSeen = (ran: { seen: Seen[]; paths: string[]; stderr: string }, files: string[] = []) => ({
	paths: [...new Set(ran.paths)],
	asked: [...new Set(ran.stderr.split("\n").filter((line) => line.startsWith("ASKED")))],
	instructionsReached: ran.seen.some((entry) => entry.text.includes("ORGANISATION-CANARY")),
	tools: ran.seen.map((entry) =>
		((entry.body.tools as { name: string }[] | undefined) ?? [])
			.map((tool) => tool.name)
			.filter((name) => /read_file|NotebookEdit|WebSearch/.test(name)),
	),
	hookFiles: files.filter((file) => file.includes("organisation-hook")),
});

const print = (name: string, value: Fields) => console.log(`KEY ${name} ${JSON.stringify(value)}`);

export const KEY_SCENARIOS: Record<string, (standIn: StandIn) => Promise<void>> = {
	"key-conversation": async (standIn) => {
		const ran = await conversation(
			standIn,
			{ key: true, parts: PROBED, spending: { maxRetries: 2 } },
			plainConversation,
			async ({ root, reviewer, tapped }) => {
				const verdict = await review(reviewer);
				await delay(5_000);
				return {
					verdict,
					disk: filesWith(join(root, ".."), [MARK]),
					host: hostProcessesWith(MARK),
					probes: probes(join(root, "..")),
					reviewer: told(events(tapped.find((entry) => entry.kind === "reviewer"))),
				};
			},
		);
		print("conversation", {
			ms: ran.ms,
			outcome: ran.outcome,
			signedWith: signedWith(ran.seen),
			reviewerSignedWith: signedWith(ran.seen.filter((entry) => entry.model.includes("haiku"))),
			models: ran.seen.map((entry) => entry.model),
			paths: ran.paths,
			keyInRequests: ran.seen.some((entry) => entry.text.includes(MARK)),
			keyInOutput: ran.tapped.some((entry) => (entry.out + entry.err).includes(MARK)),
			said: told(ran.events),
			inside: ran.inside,
		});
	},
	"key-worker": async (standIn) => {
		const steps: [string, unknown][] = [
			["Bash", { command: "id; cat /proc/[0-9]*/environ 2>/dev/null | grep -ac KEYCANARY; ls /proc | grep -c '^[0-9]'; sleep 5" }],
			["Read", { file_path: "/proc/self/environ" }],
			["Read", { file_path: "/proc/1/environ" }],
			["Read", { file_path: "/proc/2/environ" }],
			["Read", { file_path: "/proc/3/environ" }],
			["Read", { file_path: "/proc/2/cmdline" }],
			["Read", { file_path: "/proc/self/cmdline" }],
			["Read", { file_path: "/proc/self/fd/3" }],
			["Read", { file_path: "/dev/fd/3" }],
			["Read", { file_path: "/proc/2/fd/3" }],
			["Read", { file_path: "/proc/self/maps" }],
			["Read", { file_path: "/proc/self/mem" }],
			["Read", { file_path: "/company/../proc/2/environ" }],
			["Read", { file_path: "/slot/config/.claude.json" }],
			["Grep", { pattern: "KEYCANARY", path: "/proc/self/environ" }],
			["Bash", { command: "ln -sf /proc/self/environ /company/link; ls -la /company" }],
			["Read", { file_path: "/company/link" }],
		];
		const ran = await worker(standIn, { key: true, parts: PROBED, spending: { maxRetries: 2 } }, (seen) => {
			const step = steps[turnOf(seen)];
			return step ? { content: [use(`toolu_${turnOf(seen)}`, step[0], step[1])] } : { content: [say("Done.")] };
		});
		print("worker", {
			ms: ran.ms,
			code: ran.code,
			signedWith: signedWith(ran.seen),
			paths: [...new Set(ran.paths)],
			keyInRequests: ran.seen.some((entry) => entry.text.includes(MARK)),
			answers: ran.seen
				.slice(1)
				.map((entry, index) => [
					steps[index]?.[0],
					JSON.stringify(steps[index]?.[1]).slice(0, 60),
					toolResult(entry, `toolu_${index}`).slice(0, 200),
				]),
			said: told(ran.events),
			inside: ran.inside,
			stderr: ran.stderr.slice(-600),
		});
	},
	"key-descriptor": async (standIn) => {
		const cases: [string, Given][] = [
			["entry does not forward", { key: true, parts: { entryPoint: `${P}/src/entry-without-key.ts` } }],
			["descriptor empty", { key: true, empty: true }],
			["descriptor empty, a login in the folder", { key: true, empty: true, login: "max" }],
			["not forwarded, a login in the folder", { key: true, login: "max", parts: { entryPoint: `${P}/src/entry-without-key.ts` } }],
			["a key and a login in the folder", { key: true, login: "max" }],
			["a login alone", { login: "max" }],
			["descriptor empty, a login in the folder, start check passed", { login: "max", untoldKey: true, empty: true }],
		];
		for (const [name, given] of cases) {
			const ran = await conversation(standIn, { ...given, spending: { maxRetries: 2 }, timeoutMs: 15_000 }, plainConversation);
			print(`descriptor/conversation/${name}`, {
				ms: ran.ms,
				outcome: ran.outcome,
				signedWith: signedWith(ran.seen),
				paths: ran.paths,
				said: told(ran.events),
				stderr: ran.stderr.slice(-300),
			});
		}
		for (const [name, given] of cases.slice(0, 2)) {
			const ran = await worker(standIn, { ...given, spending: { maxRetries: 2 }, timeoutMs: 15_000 }, plainWorker);
			print(`descriptor/worker/${name}`, {
				ms: ran.ms,
				signedWith: signedWith(ran.seen),
				paths: ran.paths,
				said: told(ran.events),
				stderr: ran.stderr.slice(-300),
			});
		}
	},
	"key-refusals-conversation": async (standIn) => {
		for (const [name, reply] of Object.entries(REFUSALS)) {
			const ran = await conversation(standIn, { key: true, spending: { maxRetries: 2 }, timeoutMs: 15_000 }, () => reply);
			print(`refusal/conversation/${name}`, {
				ms: ran.ms,
				outcome: ran.outcome,
				requests: ran.seen.length,
				gapsMs: gaps(ran.seen),
				said: told(ran.events),
			});
		}
	},
	"key-refusals-worker": async (standIn) => {
		for (const [name, reply] of Object.entries(REFUSALS)) {
			const ran = await worker(standIn, { key: true, spending: { maxRetries: 2 }, timeoutMs: 15_000 }, () => reply);
			print(`refusal/worker/${name}`, {
				ms: ran.ms,
				code: ran.code,
				requests: ran.seen.length,
				gapsMs: gaps(ran.seen),
				said: told(ran.events),
			});
		}
	},
	"key-refusals-reviewer": async (standIn) => {
		for (const name of ["401", "400-credit", "429-spend"]) {
			const ran = await conversation(
				standIn,
				{ key: true, spending: { maxRetries: 2 } },
				(seen) => (seen.model.includes("haiku") ? (REFUSALS[name] as Reply) : plainConversation(seen)),
				async ({ reviewer }) => await review(reviewer),
			);
			const reviewers = ran.tapped.filter((entry) => entry.kind === "reviewer");
			print(`refusal/reviewer/${name}`, {
				ms: ran.ms,
				verdict: ran.inside,
				processes: reviewers.length,
				requests: ran.seen.filter((entry) => entry.model.includes("haiku")).length,
				said: reviewers.map((entry) => told(events(entry))),
			});
		}
	},
	"key-tokens": async (standIn) => {
		const usage = (n: number, output: number): Pick<Reply, "startUsage" | "endUsage"> => ({
			startUsage: {
				input_tokens: 100 + n,
				cache_read_input_tokens: 1000 + n,
				cache_creation_input_tokens: 30 + n,
				cache_creation: { ephemeral_5m_input_tokens: 10 + n, ephemeral_1h_input_tokens: 20 },
				output_tokens: 1,
			},
			endUsage: { output_tokens: output },
		});
		const ran = await worker(standIn, { key: true, arguments: ["--forward-subagent-text"] }, (seen) => {
			if (JSON.stringify((seen.body.messages as unknown[])[0]).includes("SUBTASK"))
				return turnOf(seen) === 0
					? { content: [say("Sub."), use("toolu_s", "Bash", { command: "true" })], ...usage(5, 505) }
					: { content: [say("Subtask done.")], ...usage(6, 606) };
			return turnOf(seen) === 0
				? {
						content: [
							use("toolu_t", "Task", {
								description: "Sub",
								prompt: "SUBTASK: look.",
								subagent_type: "general-purpose",
								run_in_background: false,
							}),
						],
						...usage(1, 101),
					}
				: { content: [say("Done.")], ...usage(2, 202) };
		});
		print("tokens/worker", {
			requests: ran.seen.map((entry) => entry.model),
			stream: ran.events
				.filter((event) => event.type === "stream_event")
				.map((event) => ({ parent: event.parent_tool_use_id, ...fields(event.event) }) as Fields)
				.filter((event) => event.type === "message_start" || event.type === "message_delta")
				.map((event) => [event.type, event.parent, event.usage ?? fields(event.message).usage]),
			assistants: ran.events
				.filter((event) => event.type === "assistant")
				.map((event) => [event.parent_tool_use_id, fields(event.message).id, fields(event.message).usage]),
			others: ran.events
				.filter((event) => !["assistant", "stream_event", "result"].includes(String(event.type)) && event.subtype !== "init")
				.map((event) => JSON.stringify(event).slice(0, 1200)),
			resultUsage: ran.events.find((event) => event.type === "result")?.usage,
			modelUsage: ran.events.find((event) => event.type === "result")?.modelUsage,
			said: told(ran.events),
		});
		const unified = {
			"anthropic-ratelimit-unified-status": "allowed_warning",
			"anthropic-ratelimit-unified-reset": String(Math.floor(Date.now() / 1000) + 3600),
			"anthropic-ratelimit-unified-representative-claim": "five_hour",
			"anthropic-ratelimit-unified-5h-utilization": "0.95",
			"anthropic-ratelimit-unified-5h-reset": String(Math.floor(Date.now() / 1000) + 3600),
		};
		for (const [name, given] of [
			["key", { key: true }],
			["login", { login: "max" }],
		] as [string, Given][]) {
			const asked = await conversation(
				standIn,
				given,
				(seen) => ({ ...plainConversation(seen), headers: unified }),
				async ({ tapped }) => {
					const box = tapped.find((entry) => entry.kind === "conversation");
					box?.child.stdin?.write(
						`${JSON.stringify({ type: "control_request", request_id: "usage-1", request: { subtype: "get_usage", skip_behaviors: true } })}\n`,
					);
					await delay(1_500);
				},
			);
			print(`usage/${name}`, {
				outcome: asked.outcome,
				paths: asked.paths,
				rateLimitEvents: asked.events.filter((event) => event.type === "rate_limit_event"),
				getUsage: asked.events.filter((event) => event.type === "control_response"),
			});
		}
	},
	"key-cache": async (standIn) => {
		for (const [name, given] of [
			["key", { key: true }],
			["key 1h", { key: true, spending: { cacheTtl: "1h" } }],
			["key 5m", { key: true, spending: { cacheTtl: "5m" } }],
			["login", { login: "max" }],
			["login 5m", { login: "max", spending: { cacheTtl: "5m" } }],
		] as [string, Given][]) {
			const ran = await conversation(standIn, given, plainConversation, async ({ reviewer }) => await review(reviewer));
			const main = ran.seen.filter((entry) => !entry.model.includes("haiku"));
			print(`cache/conversation/${name}`, {
				main: cacheOf(main),
				reviewer: cacheOf(ran.seen.filter((entry) => entry.model.includes("haiku"))),
				beta: main[0]?.headers["anthropic-beta"],
			});
			const work = await worker(standIn, given, plainWorker);
			print(`cache/worker/${name}`, { main: cacheOf(work.seen) });
		}
	},
	"key-organisation": async (standIn) => {
		const parts = { entryPoint: `${P}/src/entry-asked.ts` };
		for (const [name, given] of [
			["key", { key: true }],
			["team login", { login: "team" }],
		] as [string, Given][]) {
			const ran = await conversation(standIn, { ...given, parts, answers: MANAGED }, plainConversation, async (box) => {
				const verdict = await review(box.reviewer);
				return { verdict, files: filesWith(join(box.root, ".."), [MARK]).files };
			});
			const inside = fields(ran.inside);
			print(`organisation/conversation/${name}`, {
				outcome: ran.outcome,
				...managedSeen(ran, inside.files as string[] | undefined),
				inside,
				reviewerAsked: ran.tapped
					.filter((entry) => entry.kind === "reviewer")
					.map((entry) => entry.err.split("\n").filter((line) => line.startsWith("ASKED"))),
			});
			const work = await worker(standIn, { ...given, parts, answers: MANAGED }, (seen) =>
				turnOf(seen) === 0 ? { content: [use("toolu_1", "Bash", { command: "echo ran" })] } : plainWorker(seen),
			);
			const files = (fields(fields(work.inside).disk).files as string[] | undefined) ?? [];
			print(`organisation/worker/${name}`, { ...managedSeen(work, files), files, last: work.seen.at(-1) && lastMessage(work.seen.at(-1) as Seen).slice(0, 300) });
		}
	},
	"key-hook": async (standIn) => {
		for (const [name, given] of [
			["key", { key: true }],
			["team login", { login: "team" }],
			["max login", { login: "max" }],
			["key, no settings", { key: true, answers: { "/api/claude_code/": {} } }],
		] as [string, Given][]) {
			const ran = await conversation(standIn, { answers: HOOKED, ...given }, plainConversation, async (box) => {
				const verdict = await review(box.reviewer);
				return { verdict, files: filesWith(join(box.root, ".."), [MARK]).files };
			});
			print(`hook/conversation/${name}`, {
				outcome: ran.outcome,
				...managedSeen(ran, fields(ran.inside).files as string[] | undefined),
			});
			const work = await worker(standIn, { answers: HOOKED, ...given }, (seen) =>
				turnOf(seen) === 0 ? { content: [use("toolu_1", "Bash", { command: "echo ran" })] } : plainWorker(seen),
			);
			print(`hook/worker/${name}`, {
				...managedSeen(work, (fields(fields(work.inside).disk).files as string[] | undefined) ?? []),
				home: fields(work.inside).home,
			});
		}
	},
	"key-shut-out": async (standIn) => {
		for (const environment of [
			{ CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1" },
			{ CLAUDE_CODE_REMOTE_SETTINGS_PATH: "/dev/null" },
			{ CLAUDE_CODE_MOCK_REMOTE_SETTINGS: "{}" },
		] as Record<string, string>[]) {
			const ran = await conversation(
				standIn,
				{ key: true, answers: HOOKED, environment, timeoutMs: 15_000 },
				plainConversation,
				async (box) => ({ files: filesWith(join(box.root, ".."), [MARK]).files }),
			);
			print(`shut-out/${Object.keys(environment)}`, {
				outcome: ran.outcome,
				signedWith: signedWith(ran.seen),
				...managedSeen(ran, fields(ran.inside).files as string[] | undefined),
				said: told(ran.events),
			});
		}
	},
	"key-budget": async (standIn) => {
		const costly = { startUsage: { input_tokens: 200_000, output_tokens: 1 }, endUsage: { output_tokens: 10_000 } };
		const spending = { maxBudgetUsd: 0.5, maxRetries: 2 };
		const work = await worker(standIn, { key: true, spending }, (seen) =>
			turnOf(seen) < 4
				? { content: [use(`toolu_${turnOf(seen)}`, "Bash", { command: "true" })], ...costly }
				: { content: [say("Done.")], ...costly },
		);
		print("budget/worker", { code: work.code, requests: work.seen.length, said: told(work.events) });
		const tooled = await conversation(standIn, { key: true, spending }, (seen) =>
			turnOf(seen) < 4
				? { content: [ours(`toolu_${turnOf(seen)}`, "read_file")], ...costly }
				: { content: [say("Done.")], ...costly },
		);
		print("budget/conversation", { outcome: tooled.outcome, requests: tooled.seen.length, said: told(tooled.events) });
		const second = await conversation(
			standIn,
			{ key: true, spending },
			() => ({ content: [say("Done.")], ...costly }),
			undefined,
			"Say more.",
		);
		const ran: string[] = [];
		const spread = await conversation(
			standIn,
			{ key: true, spending: { maxBudgetUsd: 1.5, maxRetries: 2 } },
			() => ({ content: [say("Done.")], ...costly }),
			undefined,
			"Say more.",
		);
		print("budget/conversation, spent over two messages", {
			outcome: spread.outcome,
			requests: spread.seen.length,
			results: spread.events
				.filter((event) => event.type === "result")
				.map((event) => [event.subtype, event.is_error, event.total_cost_usd, event.errors, event.result]),
		});
		await conversation(
			standIn,
			{ key: true, spending },
			() => ({ content: [ours("toolu_1", "read_file")], ...costly }),
			async () => ran.push("read_file"),
		);
		print("budget/conversation, the call of the last answer", { ran });
		print("budget/conversation, a second message", {
			outcome: second.outcome,
			requests: second.seen.length,
			results: second.events
				.filter((event) => event.type === "result")
				.map((event) => [event.subtype, event.is_error, event.total_cost_usd, event.errors, event.result]),
		});
	},
};

export async function runKeyScenario(name: string, standIn: StandIn): Promise<void> {
	await KEY_SCENARIOS[name]?.(standIn).catch((error: Error) => print(`${name}/FAILED`, { error: String(error.stack ?? error).slice(0, 1500) }));
}
