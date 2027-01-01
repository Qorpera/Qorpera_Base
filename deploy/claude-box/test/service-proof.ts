import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { request as plainRequest } from "node:http";
import { createServer, type Server } from "node:https";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { build } from "esbuild";
import { codingSessionChannelEnvironment, injectCodingChannelExecEnv } from "../../../packages/runner-orchestrator/src/coding-channel-proxy.ts";
import { codingFolderGitEnvironment } from "../../../packages/runner-orchestrator/src/coding-host-utils.ts";
import { HttpCloudCodingCommandService } from "../../../packages/runtime/src/cloud-coding-command-http.ts";
import { cloudRunnerJobFailureIsCutOff } from "../../../packages/runtime/src/cloud-runner-worker.ts";
import { HttpNativeProviderComputerBridge } from "../../../packages/runtime/src/cloud-native-provider.ts";
import { CLOUD_RUNTIME_BUNDLE_SHA256, CLOUD_RUNTIME_MODEL_POLICY_SHA256, CLOUD_RUNTIME_NATIVE_BINARY_SHA256 } from "../../../packages/runtime/src/cloud-runtime-bundle.generated.ts";
import { postgrestStatus } from "../../../scripts/lib/prove-standin.mjs";
import { runtimeAssetsPlugin } from "../../../scripts/runtime-assets-plugin.mjs";
import { expandTestFixture } from "../../../scripts/test-hosted-db.mjs";
import { hostedDatabase } from "../../../scripts/test-hosted-db-cluster.mjs";
import { literal, quoted, READY, Session, STEPS } from "../../../scripts/test-thread-round.mjs";

const P = "/opt/qorpera-service-proof";
const B = "/var/lib/service-proof";
const MACHINE = "service-proof-machine";
const UNIT = "qorpera-service-proof.service";
const ROOT = new URL("../../../", import.meta.url).pathname;
const PORT = 18_082;
const YEAR_KEY = `sk-ant-oat01-${"m".repeat(60)}`;
const token = () => randomBytes(32).toString("base64url");
type Fields = Record<string, any>;
type Block = { type: string; [name: string]: unknown };
const exec = promisify(execFile);
let failed = 0;
const check = (name: string, holds: boolean, more: unknown = ""): void => {
	if (!holds) failed += 1;
	console.log(`${holds ? "  holds " : "  FAILS "} ${name}${more === "" || (holds && typeof more !== "string") ? "" : ` (${typeof more === "string" ? more : JSON.stringify(more)})`}`.slice(0, 6_000));
};
const systemctl = async (...args: string[]): Promise<string> => (await exec("sudo", ["systemctl", ...args]).catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }))).stdout.trim();
const onMachine = async (line: string): Promise<string> => (await exec("docker", ["exec", "-i", MACHINE, "/bin/bash", "-c", line], { maxBuffer: 16_777_216 }).catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }))).stdout;

const whole = expandTestFixture("1516_agent_threads.test.sql", (file: string) => readFileSync(join(ROOT, "supabase/tests", file), "utf8"));
const database = await hostedDatabase("qorpera_service_proof");
const session = new Session(database.cluster, "qorpera_service_proof");
const end = async (code: number): Promise<never> => {
	await systemctl("stop", UNIT);
	await commands.close();
	session.close();
	database.close();
	process.exit(code);
};
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => void end(143));
session.open(whole.slice(0, whole.indexOf(READY)));
await session.run(STEPS);
session.open("\\set VERBOSITY verbose\n");
const sql = (text: string): Promise<string> => session.run(text);
const row = (text: string): Promise<Fields> => session.json(`select to_jsonb(whole_row)::text from (${text}) as whole_row;`);
const service = (asked: string): Promise<any> => session.json(`select pg_temp.cis_service(${quoted(asked)})::text;`);
const active = await row("select runtime_bundle_sha256 as sha from public.qorpera_active_runtime_bundle where singleton");
const swapped = (text: string, from: string, to: string): string => text.replaceAll(from, to);

const calls: string[] = [];
const refusals: string[] = [];
async function rest(name: string, raw: string): Promise<{ status: number; body: string }> {
	const asked = JSON.parse(swapped(raw, CLOUD_RUNTIME_BUNDLE_SHA256, active.sha)) as Fields;
	if (name === "qorpera_native_identity_call") {
		const answer = asked.p_name === "qorpera_identity_recovery_runtime_state"
			? await service(`select public.qorpera_identity_recovery_runtime_state(${literal(asked.p_compute_identity_id)})`)
			: asked.p_name === "qorpera_compute_identity_login_in_vault" ? true : asked.p_name === "qorpera_list_native_provider_account_refreshes" ? [] : null;
		return { status: 200, body: JSON.stringify(answer) };
	}
	if (name !== "qorpera_native_host_call" && name !== "qorpera_native_host_call_long") return { status: 404, body: '{"code":"42883","message":"no such call"}' };
	calls.push(asked.p_name);
	try {
		const answer = await sql(`select set_config('request.jwt.claims', '{"role":"anon"}', true) \\g /dev/null
set local role anon;
select public.${name}(${literal(asked.p_job_id)}, ${literal(asked.p_job_lease_token)}, ${literal(asked.p_name)}, ${literal(asked.p_args)})::text;
reset role;`);
		return { status: 200, body: swapped(answer || "null", active.sha, CLOUD_RUNTIME_BUNDLE_SHA256) };
	} catch (error) {
		const [, code = "XX000", message = "The call failed"] = /ERROR:\s+([0-9A-Z]{5}): (.*)/.exec(String(error)) ?? [];
		refusals.push(`${asked.p_name}: ${code} ${message}`);
		return { status: postgrestStatus(code), body: JSON.stringify({ code, message, details: null, hint: null }) };
	}
}

const channels: { readonly at: number; readonly kind: string; readonly answer: string }[] = [];
async function channel(socket: Duplex, first: Buffer): Promise<void> {
	socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: qorpera-home-session/1\r\n\r\n");
	let rest = first;
	let forward: ((line: string) => void) | undefined;
	const waiting: string[] = [];
	const hear = (line: string): void => {
		if (line === '{"qorpera":"keepalive"}') return;
		if (forward) forward(line);
		else waiting.push(line);
	};
	let greeted = false;
	const greet = async (line: string): Promise<void> => {
		const { binding, scope, kind = "exec" } = JSON.parse(line) as Fields;
		const held = await service(`select public.qorpera_authorize_coding_turn(${literal(binding)})`).then(
			({ coding }: Fields) => (coding.submission === null && coding.workerId === scope.workerId && coding.vmId === scope.vmId && coding.turnId === scope.requestId ? undefined : "differs"),
			(error: Error) => error.message.split("\n")[0],
		);
		channels.push({ at: Date.now(), kind, answer: held ?? "opened" });
		if (held) return void socket.end(`${JSON.stringify({ ok: false, reason: "authority" })}\n`);
		const environment = { ...codingSessionChannelEnvironment(2001), ...codingFolderGitEnvironment(scope.workerId) };
		const child = spawn("docker", ["exec", "-i", MACHINE, ...(kind === "sftp" ? ["/usr/lib/openssh/sftp-server"] : ["/codex/codex", "exec-server", "--listen", "stdio"])], { stdio: ["pipe", "pipe", "pipe"] });
		child.stderr.on("data", (chunk: Buffer) => channels.push({ at: Date.now(), kind, answer: `says ${String(chunk).slice(0, 200)}` }));
		child.on("close", (code) => channels.push({ at: Date.now(), kind, answer: `ended ${code}` }));
		child.stdin.on("error", () => undefined);
		socket.write(`${JSON.stringify({ ok: true, workerId: scope.workerId, vmId: scope.vmId })}\n`);
		if (kind === "sftp") child.stdout.on("data", (chunk: Buffer) => void socket.write(`${chunk.toString("base64")}\n`));
		else child.stdout.pipe(socket, { end: false });
		forward = (sent) => void child.stdin.write(kind === "sftp" ? Buffer.from(sent, "base64") : `${injectCodingChannelExecEnv(sent, environment)}\n`);
		for (const sent of waiting.splice(0)) forward(sent);
		socket.on("close", () => {
			child.stdin.end();
			setTimeout(() => child.kill("SIGKILL"), 1_000).unref();
		});
		child.on("close", () => socket.destroy());
	};
	const take = (chunk: Buffer): void => {
		rest = Buffer.concat([rest, chunk]);
		for (let at = rest.indexOf(10); at >= 0; at = rest.indexOf(10)) {
			const line = rest.subarray(0, at).toString("utf8");
			rest = rest.subarray(at + 1);
			if (greeted) hear(line);
			else {
				greeted = true;
				void greet(line).catch(() => socket.destroy());
			}
		}
	};
	socket.on("error", () => undefined);
	socket.on("data", take);
	take(Buffer.alloc(0));
}

const bridgeToken = token();
const tokens = { object: token(), vault: token(), coding: token(), identity: token() };
const looks: string[] = [];
let answersGetLost = false;
const commands = new HttpCloudCodingCommandService({
	token: tokens.coding,
	proveBinding: async (binding, holder) => {
		if (!holder.startsWith(`job.${binding.jobId}.`)) throw new Error("Another job");
	},
	authorize: async ({ action, binding, input }) => {
		const { coding } = await service(`select public.qorpera_authorize_coding_turn(${literal(binding)})`);
		if (coding.submission !== null || action !== "start") throw new Error("Every command here is answered whole");
		return { inputSha256: input.inputSha256 };
	},
	execute: async ({ scope, input }) => {
		const { command, commandId, inputSha256 } = input as { command: string; commandId: string; inputSha256: string };
		const ran = await exec("docker", ["exec", "-i", MACHINE, "/bin/bash", "-c", command], { maxBuffer: 1_048_576 }).then(
			({ stdout }) => ({ code: 0, out: stdout }),
			(error: { code?: number; stdout?: string }) => ({ code: Number(error.code) || 1, out: error.stdout ?? "" }),
		);
		looks.push(answersGetLost ? "lost" : `ended ${ran.code}`);
		if (answersGetLost) throw new Error("The answer is lost");
		const bytes = Buffer.byteLength(ran.out);
		const receipt = { schema: "qorpera.coding-command-result/v2", workerId: scope.workerId, commandId, inputSha256, state: ran.code === 0 ? "succeeded" : "failed", exitCode: ran.code, output: ran.out, truncated: false, log: { offset: 0, nextOffset: bytes, totalBytes: bytes, limitBytes: 1_048_576, limitReached: false } };
		return { receipt, hidden: async () => undefined };
	},
});
const commandPort = await commands.start();
const passedOn = (path: string, headers: Record<string, unknown>, raw: string): Promise<{ status: number; body: string }> =>
	new Promise((done, fail) => {
		const sent = plainRequest({ host: "127.0.0.1", port: commandPort, path, method: "POST", headers: { ...headers, host: "localhost" } as never }, (answer) => {
			let body = "";
			answer.on("data", (chunk) => {
				body += String(chunk);
			});
			answer.on("end", () => done({ status: answer.statusCode ?? 500, body }));
		});
		sent.on("error", fail);
		sent.end(raw);
	});

const tls = { cert: readFileSync(`${P}/tls/server.pem`), key: readFileSync(`${P}/tls/server.key`) };
const listening = async (server: Server): Promise<number> => {
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const address = server.address();
	return address && typeof address === "object" ? address.port : 0;
};
const logins: Fields[] = [];
const heartbeatsLost: string[] = [];
const platform = createServer(tls, async (request, response) => {
	let raw = "";
	for await (const chunk of request) raw += String(chunk);
	const path = new URL(String(request.url), "https://localhost").pathname;
	const said = path.startsWith("/rest/v1/rpc/")
		? await rest(path.slice("/rest/v1/rpc/".length), raw)
		: path === "/v1/claude-logins/open"
			? (logins.push({ ...(JSON.parse(raw) as Fields), holder: request.headers["x-qorpera-identity"] }),
				{ status: 200, body: JSON.stringify({ schema: "qorpera.claude-year-key-for-run/v1", state: "open", claudeLoginId: login, version: 1, yearKey: YEAR_KEY }) })
			: path.startsWith("/v1/coding-commands/")
				? await passedOn(path, request.headers, raw)
				: { status: 404, body: "{}" };
	response.writeHead(said.status, { "content-type": "application/json" }).end(said.body);
});
platform.on("upgrade", (_request, socket, head) => void channel(socket, head));

const text = (said: string): Block => ({ type: "text", text: said });
const tool = (name: string, input: unknown): Block => ({ type: "tool_use", id: `toolu_${randomUUID().slice(0, 12)}`, name, input });
const bash = (command: string, description: string): Block => tool("Bash", { command, description, timeout: 600_000 });
const HANG = "trap '' INT TERM HUP; echo begun > /tmp/begun; while :; do date +%s%N > /tmp/alive; sleep 0.2; done";
let script: (first: string) => AsyncGenerator<Block[], string, string>;
let playing: AsyncGenerator<Block[], string, string> | undefined;
const requests: string[] = [];
const anthropic = createServer(tls, async (request, response) => {
	let raw = "";
	for await (const chunk of request) raw += String(chunk);
	const now = Math.floor(Date.now() / 1_000);
	const limits = {
		"anthropic-ratelimit-unified-status": "allowed",
		"anthropic-ratelimit-unified-representative-claim": "five_hour",
		"anthropic-ratelimit-unified-reset": String(now + 9_660),
		"anthropic-ratelimit-unified-5h-status": "allowed",
		"anthropic-ratelimit-unified-5h-utilization": "0.28",
		"anthropic-ratelimit-unified-5h-reset": String(now + 9_660),
		"anthropic-ratelimit-unified-7d-status": "allowed",
		"anthropic-ratelimit-unified-7d-utilization": "0.5",
		"anthropic-ratelimit-unified-7d-reset": String(now + 360_000),
	};
	const json = (status: number, body: unknown): void => void response.writeHead(status, { "content-type": "application/json", ...limits }).end(JSON.stringify(body));
	if (request.url?.includes("count_tokens")) return json(200, { input_tokens: 10 });
	if (!request.url?.includes("/v1/messages")) return json(404, { type: "error", error: { type: "not_found_error", message: "Not found" } });
	const body = JSON.parse(raw) as Fields;
	let content: Block[] = [text("ok")];
	if ((body.tools ?? []).some(({ name }: Fields) => name === "Bash")) {
		const messages = body.messages as Fields[];
		requests.push(JSON.stringify(messages));
		playing ??= script(JSON.stringify(messages).replaceAll("\\n", "\n"));
		const step = await playing.next(JSON.stringify(messages.slice(messages.findLastIndex(({ role }) => role === "assistant") + 1)));
		content = step.done ? [text(step.value)] : step.value;
	}
	const stop = content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn";
	const message = { id: `msg_${randomUUID().slice(0, 8)}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } };
	if (!body.stream) return json(200, { ...message, content, stop_reason: stop });
	const events: Fields[] = [{ type: "message_start", message }];
	content.forEach((block, index) => {
		events.push({ type: "content_block_start", index, content_block: block.type === "text" ? text("") : { ...block, input: {} } });
		events.push({ type: "content_block_delta", index, delta: block.type === "text" ? { type: "text_delta", text: block.text } : { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
		events.push({ type: "content_block_stop", index });
	});
	events.push({ type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } }, { type: "message_stop" });
	response.writeHead(200, { "content-type": "text/event-stream", ...limits }).end(events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
});
const platformPort = await listening(platform);
const anthropicPort = await listening(anthropic);
const origin = `https://localhost:${platformPort}`;
const company = await sql("select pg_temp.clp_company();");
const login = await sql("select pg_temp.cis('login');");

const PLACES: Record<string, string> = {
	"/opt/qorpera-harnesses/native-claude/claude": `${P}/claude`,
	"/opt/qorpera-runner/qorpera-native-isolation-child.mjs": `${P}/src/entry.ts`,
	"/opt/qorpera-runner/qorpera-claude-home-shell.mjs": `${P}/src/client.mjs`,
	"/opt/qorpera-runner/qorpera-claude-box-stage.sh": `${P}/stage.sh`,
	"/opt/qorpera-runner/qorpera-claude-box-ns": "/usr/bin/unshare",
	"/usr/bin/sshfs": `${P}/sshfs`,
	"/usr/bin/node": process.execPath,
};
await build({
	absWorkingDir: ROOT,
	entryPoints: ["deploy/claude-box/test/service-proof-entry.ts"],
	outfile: `${B}/build/service.mjs`,
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	logLevel: "error",
	alias: { "@qorpera/contracts": join(ROOT, "packages/contracts/src/index.ts") },
	banner: { js: 'import { createRequire as requireOfTheProof } from "node:module"; const require = requireOfTheProof(import.meta.url);' },
	plugins: [
		runtimeAssetsPlugin(ROOT.replace(/\/$/, "")),
		{
			name: "only-the-edges",
			setup: (made) => {
				made.onLoad({ filter: /(?:cloud-claude-box|claude-box-host)\.ts$/ }, ({ path }) => {
					const source = readFileSync(path, "utf8");
					let contents = Object.entries(PLACES).reduce((held, [from, to]) => held.replaceAll(`"${from}"`, JSON.stringify(to)), source);
					if (path.endsWith("cloud-claude-box.ts")) {
						contents = contents.replace("export async function launchClaudeCodeBox(", "async function launchedAsBuilt(");
						if (!contents.includes("launchedAsBuilt(")) throw new Error("The box is not the one this proof knows");
						contents += "\nexport const launchClaudeCodeBox = (options) => launchedAsBuilt({ ...options, proof: globalThis.proofOfTheBox });\n";
					}
					if (contents === source) throw new Error("The box's places are not the ones this proof knows");
					return { loader: "ts", contents };
				});
			},
		},
	],
});

const publishable = `sb_publishable_${"p".repeat(24)}`;
const KEYS = {
	coding: "QORPERA_CODING_COMMAND_URL",
	vault: "QORPERA_CLOUD_SECRET_BROKER_URL",
} as const;
async function starts(computeIdentityId: string, without: readonly (keyof typeof KEYS)[] = []): Promise<void> {
	const environment: Record<string, string> = {
		QORPERA_NATIVE_RUNTIME: "company-path-v1",
		QORPERA_NATIVE_CODEX_FENCE_PATH: `${P}/codex/codex`,
		QORPERA_NATIVE_CODEX_FENCE_SHA256: CLOUD_RUNTIME_NATIVE_BINARY_SHA256,
		QORPERA_NATIVE_OBJECT_GATEWAY_URL: origin,
		QORPERA_SUPABASE_URL: origin,
		QORPERA_NATIVE_LOGIN_CUSTODY: "vault",
		QORPERA_NATIVE_PROVIDER_EXECUTION_BOUNDARY: "virtual_machine",
		QORPERA_NATIVE_PROVIDER_COMPUTE_IDENTITY_ID: computeIdentityId,
		QORPERA_NATIVE_PROVIDER_HOST: "127.0.0.1",
		QORPERA_NATIVE_PROVIDER_PORT: String(PORT),
		QORPERA_NATIVE_PROVIDER_TEMPORARY_ROOT: `${B}/host`,
		[KEYS.coding]: origin,
		[KEYS.vault]: origin,
		PROOF_ANTHROPIC_PORT: String(anthropicPort),
		PROOF_CA: `${P}/tls/ca.pem`,
	};
	for (const piece of without) delete environment[KEYS[piece]];
	writeFileSync(`${B}/native-provider.env`, Object.entries(environment).map(([name, value]) => `${name}=${value}\n`).join(""));
	const credentials: Record<string, string> = {
		"qorpera-native-bridge": bridgeToken,
		"qorpera-native-identity": JSON.stringify({ schema: "qorpera.native-identity-credential/v1", compute_identity_id: computeIdentityId, credential: tokens.identity, publishable_key: publishable }),
		"qorpera-native-object-token": tokens.object,
		"qorpera-coding-command": tokens.coding,
		"qorpera-cloud-secret-runtime": tokens.vault,
		"qorpera-cloud-secret-ca": readFileSync(`${P}/tls/ca.pem`, "utf8"),
	};
	for (const name of ["qorpera-office-native", "qorpera-company-data", "qorpera-company-data-ca", "qorpera-native-provider-master-key", "qorpera-native-identity-epoch"]) credentials[name] = "";
	for (const [name, value] of Object.entries(credentials)) writeFileSync(`${B}/credentials/${name}`, value);
	await systemctl("restart", UNIT);
}
const journal = async (): Promise<string> => (await exec("sudo", ["journalctl", "-u", UNIT, "--no-pager", "-o", "cat", "-n", "60"])).stdout;

interface Played {
	readonly code: string;
	readonly message: string;
	readonly ms: number;
	readonly requests: readonly string[];
	readonly binding: Fields;
	readonly leaseHash: string;
	readonly endedAt: number;
}
async function plays(name: string, given: typeof script, during: (runner: { terminate(reason: string): Promise<void> }) => Promise<void> = async () => undefined, without: readonly (keyof typeof KEYS)[] = []): Promise<Played> {
	console.log(`== ${name}`);
	script = given;
	playing = undefined;
	const binding = await session.json("select pg_temp.tr_goes()::text;");
	const leaseToken = token();
	const leaseHash = createHash("sha256").update(leaseToken).digest("hex");
	await sql(`update public.qorpera_runner_jobs set lease_token_sha256 = '${leaseHash}' where id = '${binding.jobId}'; update public.qorpera_native_provider_connection_leases set lease_token_sha256 = '${leaseHash}' where id = '${binding.leaseId}';`);
	const { worker_id: worker } = await row("select * from pg_temp.tr_thread()");
	await onMachine(`for n in shop portal; do d=/company/code/surfaces/$n/worktrees/${worker}; [ -d $d ] && continue; mkdir -p $d && cd $d && git init -q && echo '<h1>'$n'</h1>' > index.html && git add . && git -c user.name=S -c user.email=s@example.invalid commit -qm first; done; mkdir -p /company/code/company/desk/worktrees/${worker}`);
	await starts(binding.computeIdentityId, without);
	const bridge = new HttpNativeProviderComputerBridge(`http://127.0.0.1:${PORT}/`, bridgeToken, fetch, { executionBoundary: "virtual_machine", publishableKey: publishable });
	await bridge.waitUntilListening(AbortSignal.timeout(20_000)).catch(async (error: unknown) => {
		throw new Error(`The service did not start: ${String(error)}\n${await journal()}`);
	});
	const from = Date.now();
	const before = requests.length;
	const beats = setInterval(() => void sql(HEARTBEATS(binding)).catch((error: unknown) => heartbeatsLost.push(String(error).slice(0, 300))), 15_000);
	const lease = await row(`select * from public.qorpera_native_provider_connection_leases where id = '${binding.leaseId}'`);
	const work = await bridge.startCompany(
		{
			...binding,
			encryptedCapsuleReference: `claude-login/${login}`,
			attestationPolicySha256: "a".repeat(64),
			expiresAt: new Date(Date.now() + 100_000).toISOString(),
			authenticationMode: "native_subscription",
			providerConnectionId: lease.provider_connection_id,
			providerConnectionVersion: lease.provider_connection_version,
			computeIdentityOwnershipKind: "member",
			computeIdentityOwnerUserId: lease.id,
			credentialOwnershipKind: "member",
			credentialOwnerUserId: lease.id,
		} as never,
		{ jobId: binding.jobId, attemptCount: 1, leaseToken },
	);
	const message = (work as unknown as { result: Promise<unknown> }).result.then(() => "completed", (error: Error) => error.message);
	const result = message.then((said) => /\[code=([A-Z0-9_:]+)\]/.exec(said)?.[1] ?? said);
	const beside = during(work as never).catch((error: unknown) => check("what happened beside the round", false, String(error)));
	const giveUp = setTimeout(() => void systemctl("kill", "-s", "KILL", UNIT), 120_000);
	const code = await result;
	clearTimeout(giveUp);
	clearInterval(beats);
	const endedAt = Date.now();
	if (code !== "completed")
		await service(`select to_jsonb(public.qorpera_release_native_provider_connection_lease('${binding.leaseId}', '${binding.runnerId}', repeat('2', 64), '${binding.jobId}', '${leaseHash}', '${/stopped/.test(await message) ? "revoked" : "released"}'))`);
	await beside;
	return { code, message: await message, ms: endedAt - from, requests: requests.slice(before), binding, leaseHash, endedAt };
}
const HEARTBEATS = (binding: Fields): string => `select pg_temp.cis_service(format('select to_jsonb(public.qorpera_heartbeat_coding_session(%L, %L, 60))', (pg_temp.tr_thread()).worker_id, pg_temp.tr_token())) is not null;
${[["qorpera_runner_jobs", "lease_expires_at"], ["qorpera_runner_job_claims", "lease_expires_at"], ["qorpera_runner_assignments", "expires_at"], ["qorpera_native_provider_connection_leases", "expires_at"]].map(([table, column]) => `update public.${table} as whole_row set ${column} = clock_timestamp() + interval '120 seconds' where to_jsonb(whole_row)::text ~ '${binding.jobId}|${binding.runId}' and whole_row.${column} > clock_timestamp();`).join("\n")}`;
const ends = (binding: Fields) => sql(`select pg_temp.tr_ends(${literal(binding)});`);
const goOn = async (): Promise<void> => {
	const { id } = await row("select * from pg_temp.tr_thread()");
	await session.json(`select pg_temp.cis_member(pg_temp.cis_dana(), ${quoted(`select public.qorpera_write_in_thread('${id}', '${randomUUID()}', 'Go on, please.')`)})::text;`);
};
// The runner is gone and reports nothing: the run ends when its lease has lapsed.
const lapses = async ({ binding }: Played): Promise<void> => {
	await sql(`select pg_temp.tr_breaks(${literal(binding)}); select pg_temp.tr_committed();`);
	await goOn();
};
// What the runner reports, through the function it calls, and then what the coding executor makes of it.
const reports = async ({ binding, leaseHash, message }: Played): Promise<string> => {
	const said = message.replace(/[A-Za-z0-9_-]{43}/g, "[redacted]").slice(0, 1_000).trim();
	const again = cloudRunnerJobFailureIsCutOff(new Error(said), 1);
	await service(`select public.qorpera_fail_runner_job('${binding.runnerId}', repeat('2', 64), '${binding.jobId}', '${leaseHash}', ${literal(said)}, ${again})`);
	const job = await row(`select status, last_error from public.qorpera_runner_jobs where id = '${binding.jobId}'`);
	check("the run has ended for good and is not started again", job.status === "failed", job);
	const { worker_id: worker } = await row("select * from pg_temp.tr_thread()");
	const held = await sql("select pg_temp.tr_token();");
	await service(`select to_jsonb(public.qorpera_complete_coding_turn(p_worker_id => '${worker}', p_lease_token => '${held}', p_outcome => 'failed', p_summary => ${literal(`The coding turn did not finish: ${String(job.last_error).slice(0, 500)}`)}))`);
	await sql("select pg_temp.tr_committed(); select pg_temp.tr_pass();");
	return String(job.last_error);
};
const until = async (what: string, test: () => Promise<boolean>, ms = 60_000): Promise<void> => {
	for (const last = Date.now() + ms; Date.now() < last; await delay(150)) if (await test()) return;
	throw new Error(`It never came: ${what}`);
};
const hanging = () => until("the long command", async () => (await onMachine("cat /tmp/begun 2>/dev/null")).includes("begun"));
const alive = async (): Promise<boolean> => {
	const before = await onMachine("cat /tmp/alive");
	await delay(900);
	return (await onMachine("cat /tmp/alive")) !== before;
};
const saves = async (): Promise<string> => (await onMachine("stat -c '%Y %s' /home/qorpera-2001/.qorpera-thread/* 2>/dev/null")).trim();
const processes = async (): Promise<number> => Number((await exec("bash", ["-c", "pgrep -fc '[q]orpera-service-proof/claude' || true"])).stdout.trim());

const KEPT = ["/var/crash", "/var/lib/apport", "/var/lib/systemd/coredump"];
const kept = async (): Promise<string[]> =>
	(await exec("sudo", ["bash", "-c", `find ${KEPT.join(" ")} -type f -printf '%p %s %T@\\n' 2>/dev/null; find ${B}/host -name 'core*' -type f 2>/dev/null; true`])).stdout.split("\n").filter(Boolean).sort();

async function everything(): Promise<void> {
	const first = await plays("a round on the service as built", async function* (prompt) {
		const shop = /`shop`[^\n]*?Your copy: (\/company\/\S+?)\.(?:\s|$)/.exec(prompt)?.[1] ?? "/nowhere";
		yield [text("I look first."), bash("echo HERON; ls /company", "Looking around")];
		const seen = yield [bash(`cd ${shop} && echo '<p>Book</p>' >> index.html && git add -A && git commit -qm Book && echo HEAD=$(git rev-parse HEAD)`, "Adding a way to book")];
		yield [tool("mcp__qorpera__hand_in", { thing: "shop", commit: /HEAD=([0-9a-f]{40})/.exec(seen)?.[1] ?? "", title: "Book", summary: "One can book.", trueNow: "One can book on a phone.", tryIt: "Open it." })];
		return "One can book now.";
	});
	check("it completes", first.code === "completed", `${first.code}, ${first.ms} ms`);
	if (first.code !== "completed") throw new Error(`refused: ${refusals.join(" | ")}\nchannels: ${JSON.stringify(channels)}\nheartbeats lost: ${heartbeatsLost.join(" | ")}\ncalls: ${calls.join(" ")}\n${await journal()}`);
	check("through the host's own door, with the job's own token", calls.includes("qorpera_thread_turn") && calls.includes("qorpera_thread_leaves") && calls.includes("qorpera_submit_coding_turn"));
	check("nothing was refused on the way", refusals.length === 0, refusals);
	check("the login came from the vault for this very run", logins.length > 0 && logins.every(({ binding, holder }) => binding.runId === first.binding.runId && String(holder).startsWith(`job.${first.binding.jobId}.`)));
	check("what it used of the plan is recorded", calls.includes("qorpera_record_claude_run_usage"));
	check("it looked at the page after the hand-in", looks.length > 0, looks);
	check("the hand-in is there, and the memory on the machine", (await row("select * from pg_temp.tr_hand_in('shop')")).state === "asked" && (await saves()) !== "");
	const { leaves } = await row("select * from pg_temp.tr_round()");
	check("the round left with its memory saved", leaves?.saved === true && leaves?.began === true, leaves);
	await ends(first.binding);
	await sql("select pg_temp.tr_tries((pg_temp.tr_hand_in('shop')).session_id, 'failed', 'The button is not there.'); select pg_temp.tr_committed(); select pg_temp.tr_pass();");

	await onMachine("rm -f /tmp/begun");
	let stop = { asked: 0, done: 0 };
	const memory = await saves();
	const restarted = await plays("the service is restarted in the middle of a round", async function* (prompt) {
		const shop = /`shop`[^\n]*?Your copy: (\/company\/\S+?)\.(?:\s|$)/.exec(prompt)?.[1] ?? "/nowhere";
		const seen = yield [bash(`cd ${shop} && echo '<p>Soon</p>' >> index.html && git add -A && git commit -qm Soon && echo HEAD=$(git rev-parse HEAD); echo OSPREY`, "A step before the restart")];
		yield [tool("mcp__qorpera__hand_in", { thing: "shop", commit: /HEAD=([0-9a-f]{40})/.exec(seen)?.[1] ?? "", title: "Soon", summary: "It says soon.", trueNow: "One sees that it comes soon.", tryIt: "Open it." })];
		yield [bash(HANG, "Something long")];
		return "Never said.";
	}, async () => {
		await hanging();
		await delay(1_000);
		stop = { asked: Date.now(), done: 0 };
		await systemctl("restart", UNIT);
		stop.done = Date.now();
	});
	check("the round goes on in the same conversation", restarted.requests[0]!.includes("HERON") && restarted.requests[0]!.includes("The button is not there."));
	check("the runner hears that it was cut off, by name", restarted.code === "THREAD_CUT_OFF", restarted.code);
	check("the service is back within its ten seconds", stop.done - stop.asked < 10_000, `${stop.done - stop.asked} ms`);
	check("the host stays until the runner can have written down why", stop.done - restarted.endedAt >= 1_500, `${stop.done - restarted.endedAt} ms`);
	check("the memory was saved on the way out", (await saves()) !== memory);
	const savedIn = channels.filter(({ at, answer }) => at >= stop.asked && !/^(?:ended|says) /.test(answer));
	check("before the runner gave the lease back", savedIn.length > 0 && savedIn.every(({ answer }) => answer === "opened"), savedIn);
	check("no Claude is left, and its command is gone from the machine", (await processes()) === 0 && !(await alive()), await processes());
	const recorded = await reports(restarted);
	check("the run had output, so what is recorded does not end with the name", /\[code=THREAD_CUT_OFF\]; durable attempt output requires review$/.test(recorded), recorded);
	check("what it handed in before the cut is not lost", (await row("select * from pg_temp.tr_hand_in('shop')")).state === "asked");
	const cut = await row("select failed, rests_until, trouble, due from pg_temp.tr_thread()");
	check("the database knows it for what it was: no failure, no rest, and the next round is due without anybody's word", cut.failed === 0 && cut.rests_until === null && cut.trouble === null && cut.due !== null, cut);

	answersGetLost = true;
	const after = await plays("the next round after the restart, in which the answer of a look at the page gets lost", async function* (prompt) {
		const shop = /`shop`[^\n]*?Your copy: (\/company\/\S+?)\.(?:\s|$)/.exec(prompt)?.[1] ?? "/nowhere";
		const seen = yield [bash(`cd ${shop} && echo '<button>Book</button>' >> index.html && git add -A && git commit -qm Button && echo HEAD=$(git rev-parse HEAD)`, "The button")];
		yield [tool("mcp__qorpera__hand_in", { thing: "shop", commit: /HEAD=([0-9a-f]{40})/.exec(seen)?.[1] ?? "", title: "The button", summary: "It is there.", trueNow: "One can book on a phone.", tryIt: "Press it." })];
		return "I go on.";
	});
	answersGetLost = false;
	check("the look was asked for and its answer lost", looks.includes("lost"), looks);
	check("it completes, and remembers the step before the restart", after.code === "completed" && after.requests[0]!.includes("OSPREY") && after.requests[0]!.includes("HERON"), after.code);
	check("it is told that it was cut off", /You were stopped in the middle/.test(after.requests[0] ?? ""));
	await ends(after.binding);

	await onMachine("rm -f /tmp/begun");
	await session.json(`select pg_temp.cis_member(pg_temp.cis_dana(), ${quoted(`select public.qorpera_write_in_thread('${(await row("select * from pg_temp.tr_thread()")).id}', '${randomUUID()}', 'One more thing.')`)})::text;`);
	const killed = await plays("the service is killed, as when a host goes down", async function* () {
		yield [bash("echo KESTREL", "A step before the kill")];
		yield [bash(HANG, "Something long")];
		return "Never said.";
	}, async () => {
		await hanging();
		await delay(500);
		await systemctl("kill", "-s", "KILL", UNIT);
	});
	check("the runner hears it at once", killed.code !== "completed" && killed.ms < 60_000, `${killed.code}, ${killed.ms} ms`);
	check("no Claude is left", (await processes()) === 0);
	check("its command is gone from the machine", !(await alive()));
	await reports(killed);
	await goOn();
	const back = await plays("the next round after the kill", async function* () {
		return "Here again.";
	});
	check("it completes, with what the last save held or with the whole picture", back.code === "completed" && /HERON|What you care about now/.test(back.requests[0] ?? ""), back.code);
	console.log(`          (it ${back.requests[0]?.includes("HERON") ? "remembers" : "begins with an empty head"}${back.requests[0]?.includes("KESTREL") ? ", also the step before the kill" : ""})`);
	await ends(back.binding);

	await onMachine("rm -f /tmp/begun");
	await session.json(`select pg_temp.cis_member(pg_temp.cis_dana(), ${quoted(`select public.qorpera_write_in_thread('${(await row("select * from pg_temp.tr_thread()")).id}', '${randomUUID()}', 'And the price.')`)})::text;`);
	const without = await plays("the runner goes first, as when systemd stops both, and the host is killed a second later", async function* () {
		yield [bash("echo PLOVER", "A step before the runner goes")];
		yield [bash(HANG, "Something long")];
		return "Never said.";
	}, async (runner) => {
		await hanging();
		await delay(500);
		await runner.terminate("cancelled").catch(() => undefined);
		await delay(1_000);
		await systemctl("kill", "-s", "KILL", UNIT);
	});
	check("the round ends", without.code !== "completed", without.code);
	check("no Claude is left, and its command is gone from the machine", (await processes()) === 0 && !(await alive()));
	await lapses(without);
	const later = await plays("the next round after that", async function* () {
		return "Once more.";
	});
	check("it completes in the same conversation", later.code === "completed" && /KESTREL|HERON/.test(later.requests[0] ?? ""), later.code);
	console.log(`          (${later.requests[0]?.includes("PLOVER") ? "also with" : "without"} the step before the runner went)`);
	await ends(later.binding);

	await onMachine("rm -f /tmp/begun");
	await session.json(`select pg_temp.cis_member(pg_temp.cis_dana(), ${quoted(`select public.qorpera_write_in_thread('${(await row("select * from pg_temp.tr_thread()")).id}', '${randomUUID()}', 'And the hours.')`)})::text;`);
	const files = await kept();
	let limits = "";
	const crashed = await plays("everything in the slot crashes at once, the service, Claude and the mount", async function* () {
		yield [bash(HANG, "Something long")];
		return "Never said.";
	}, async () => {
		await hanging();
		const main = await systemctl("show", "-p", "MainPID", "--value", UNIT);
		limits = (await exec("sudo", ["bash", "-c", `readlink /proc/${Number(main)}/exe; grep 'core file' /proc/${Number(main)}/limits; cat /proc/${Number(main)}/coredump_filter`])).stdout.replace(/\s+/g, " ").trim();
		await systemctl("kill", "-s", "SEGV", UNIT);
	});
	await delay(6_000);
	const newFiles = (await kept()).filter((file) => !files.includes(file));
	check("the service runs under the unit's own limits", /^\/usr\/(?!local).* size 1 1 bytes 00000000$/.test(limits), limits);
	check("a crash keeps nothing on the disk", newFiles.length === 0, newFiles);
	await reports(crashed);
	await goOn();

	for (const [without, named] of [["coding", "THREAD_HOST_HAS_NO_CODING"], ["box", "THREAD_HOST_HAS_NO_CLAUDE_BOX"]] as const) {
		if (without === "box") await exec("sudo", ["rm", `${P}/sshfs`]);
		await session.json(`select pg_temp.cis_member(pg_temp.cis_dana(), ${quoted(`select public.qorpera_write_in_thread('${(await row("select * from pg_temp.tr_thread()")).id}', '${randomUUID()}', 'And now?')`)})::text;`);
		const asked = requests.length;
		const refused = await plays(without === "box" ? "a host without one of the box's programs" : "a host without the coding service", async function* () {
			return "Never said.";
		}, async () => undefined, without === "box" ? [] : [without]);
		check("refuses at once and by name", refused.code === named && refused.ms < 10_000, `${refused.code}, ${refused.ms} ms`);
		check("says so when it starts", (await journal()).includes(`This host carries no threads: ${named}`));
		check("and starts no Claude", requests.length === asked);
		await reports(refused);
		await goOn();
		await sql("update public.qorpera_threads set rests_until = null;");
	}
	check("no heartbeat was lost", heartbeatsLost.length === 0, heartbeatsLost);
	check("the key is in no log of the service", !(await journal()).includes(YEAR_KEY.slice(0, 40)));
}

try {
	await everything();
} catch (error) {
	check("played to its end", false, error instanceof Error ? (error.stack ?? error.message) : String(error));
}
console.log(failed === 0 ? "EVERYTHING HOLDS" : `${failed} DO NOT HOLD`);
await end(failed === 0 ? 0 : 1);
