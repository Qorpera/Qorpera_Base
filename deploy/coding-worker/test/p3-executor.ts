// P3's coding executor, inside the proof's throwaway node (test/prove-coding-session-vm.sh). It is
// runCodingExecutorMain (../executor.ts) with the same configuration, credentials, host (on the folder model when the
// configuration has `folder`, with its start and mount lines, and the company's code host for its repositories when it
// has `codeHost` as well), router, command service and loops, and two stand-ins, because the node has no network card:
//   - the control's network: the control is production's (../control.ts), but its PostgREST requests go to the proof's
//     driver over stdio ("rest" lines), which answers them as its stand-in PostgREST answers the folder service: each
//     RPC as service_role on the test database, a failure with PostgREST's status and error body;
//   - the agent plug: no agent exit here (it would have no network to give); the machine's card goes on a bare
//     qagent0 bridge with the MAC the plug tool gives the first machine address;
//   - longer waits for a machine's guest to come up and for a session's mount (see the host's options below);
//   - the secret broker's network, when the configuration has `broker` (the custody proof): the executor's own broker
//     client asks for a session's vault environment as in production (../coding-environment.ts), but its request goes
//     to the driver ("broker" lines), which hands it to the proof's broker (p3-broker.ts) and answers its status and body.
//     The folder service then gets the machine's secret values for its save check, as executor.ts gives them.
// The driver also reaches the command service through stdio ("http" lines), as the runtime's gateway would through
// the node's proxy, and asks what a company's code area holds ("inspect" lines: a code host job of its own, as a
// session's attach runs one). Protocol lines on stdout start with "P3 "; every log line goes to stderr.
// Start it with `node -e 'import("/opt/p3/p3-executor.mjs")'`: the bundle holds executor.ts, whose own main runs
// when argv[1] is the bundle.
import { createHash } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { posix } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout } from "node:timers/promises";
import { LxdCodeHosts } from "../../../packages/runner-orchestrator/src/code-host.ts";
import { inspectCodeArea } from "../../../packages/runner-orchestrator/src/code-host-jobs.ts";
import { approveAndSyncSurfaceChanges } from "../../../packages/runner-orchestrator/src/surface-change-dispatcher.ts";
import { CodeHostRepositories } from "../../../packages/runner-orchestrator/src/code-host-repositories.ts";
import { CodeHostJobs } from "../../../packages/runner-orchestrator/src/code-host-views.ts";
import { CodingMachineCommandSecrets } from "../../../packages/runner-orchestrator/src/coding-command-secrets.ts";
import { CloudCodingExecutor } from "../../../packages/runner-orchestrator/src/coding-executor.ts";
import { LxdCodingExecutorHost, type LxdCodingExecutorHostOptions } from "../../../packages/runner-orchestrator/src/coding-executor-host.ts";
import { codingCommandExecution } from "../../../packages/runner-orchestrator/src/coding-folder-command-transport.ts";
import { CODING_FOLDER_CONTROL_SOCKET, CodingFolderControl } from "../../../packages/runner-orchestrator/src/coding-folder-control.ts";
import { CodingFolderSecretKey } from "../../../packages/runner-orchestrator/src/coding-folder-secrets.ts";
import { CodingFolderViews } from "../../../packages/runner-orchestrator/src/coding-folder-views.ts";
import { CodingUnsavedFiles } from "../../../packages/runner-orchestrator/src/coding-unsaved-files.ts";
import { createCodingNasStorage } from "../../../packages/runner-orchestrator/src/coding-storage.ts";
import { LxdUnixClient } from "../../../packages/runner-orchestrator/src/lxd-client.ts";
import { HttpCloudCodingCommandService } from "../../../packages/runtime/src/cloud-coding-command-http.ts";
import { BrokerCodingEnvironment } from "../coding-environment.ts";
import { authorizeCodingCommand, proveNativeBinding } from "../command-authority.ts";
import { CodingCommandRouter } from "../command-routing.ts";
import { CodingExecutorHttpControl } from "../control.ts";
import { readCodingServiceCredential } from "../credentials.ts";
import { errorCode, logCodeHost, logCodeRecord, parseCodingExecutorConfiguration } from "../executor.ts";
import { REPOSITORY_TOKEN } from "../repository-credentials.ts";

const log = (value: Record<string, unknown>) => process.stderr.write(`${JSON.stringify(value)}\n`);
console.log = console.error;
const send = (value: Record<string, unknown>) => process.stdout.write(`P3 ${JSON.stringify(value)}\n`);
/** The codes along an error's causes: what failed under a fixed outer code. */
function causes(error: unknown): string[] {
	const codes: string[] = [];
	// A git failure's message is git's stderr, whose own error comes last (after any hints).
	for (let at = error; at instanceof Error && codes.length < 6; at = at.cause)
		codes.push(at.message.length > 1600 ? `${at.message.slice(0, 200)} … ${at.message.slice(-1400)}` : at.message);
	return codes;
}

/** The file's bytes, refused unless they are the pinned ones (as executor.ts reads them). */
async function readPinned(file: { path: string; sha256: string }): Promise<Buffer> {
	const bytes = await readFile(file.path);
	if (createHash("sha256").update(bytes).digest("hex") !== file.sha256) throw new Error("CODING_EXECUTOR_FOLDER_PROGRAM_CHANGED");
	return bytes;
}

/** A socket in front of the folder service's control socket that logs each boundary's answer whole: CodingFolderControl
 * keeps of a view's report only how many paths are unsaved, and a held boundary needs each path's outcome and reason. */
async function boundaryWitness(target: string): Promise<string> {
	const path = posix.join(await mkdtemp(posix.join(tmpdir(), "p3-folder-control-")), "control.sock");
	const server = createServer({ allowHalfOpen: true }, (client) => {
		const upstream = connect({ path: target, allowHalfOpen: true });
		const asked: Buffer[] = [];
		const answered: Buffer[] = [];
		client.on("data", (chunk: Buffer) => asked.push(chunk));
		upstream.on("data", (chunk: Buffer) => answered.push(chunk));
		client.on("error", () => upstream.destroy());
		upstream.on("error", () => client.destroy());
		upstream.on("end", () => {
			const request = Buffer.concat(asked).toString("utf8");
			if (!/"op":"boundary"/.test(request)) return;
			const answer = Buffer.concat(answered).toString("utf8").trim();
			console.log(JSON.stringify({ event: "coding-folder-boundary-answer", request: request.trim(), answer: answer.slice(0, 30_000),
				...(answer.length > 30_000 ? { cut: answer.length } : {}) }));
		});
		client.pipe(upstream);
		upstream.pipe(client);
	});
	await new Promise<void>((resolve, reject) => server.once("error", reject).listen(path, () => resolve()));
	// The executor ends when its work does (nothing closes this socket): run 9 hung 15 min on it after its FAIL.
	server.unref();
	return path;
}

/** The control's network: each PostgREST request goes to the driver ("rest" lines), which answers it with a status
 * and body as its stand-in PostgREST answers the folder service (p3-driver.mjs `restAnswer`). So the control is
 * production's own, and tells a busy row and a refusal apart as it does there. */
class DriverRest {
	#next = 0;
	readonly #pending = new Map<number, (message: Record<string, unknown>) => void>();
	readonly fetch: typeof fetch = (input, init) => {
		const url = new URL(input instanceof Request ? input.url : input);
		const id = ++this.#next;
		const signal = init?.signal;
		return new Promise((resolve, reject) => {
			const abort = () => {
				this.#pending.delete(id);
				reject(signal?.reason ?? new Error("aborted"));
			};
			if (signal?.aborted) return abort();
			signal?.addEventListener("abort", abort, { once: true });
			this.#pending.set(id, (message) => {
				signal?.removeEventListener("abort", abort);
				const headers = { "content-type": "application/json" };
				resolve(new Response(String(message.body), { status: Number(message.status), headers }));
			});
			send({ t: "rest", id, method: init?.method ?? "GET", path: `${url.pathname}${url.search}`,
				body: typeof init?.body === "string" ? init.body : null });
		});
	};
	answer(message: Record<string, unknown>): void {
		const settle = this.#pending.get(Number(message.id));
		this.#pending.delete(Number(message.id));
		settle?.(message);
	}
}

/** The secret broker's network: each request of the executor's broker client goes to the driver ("broker" lines), which
 * hands it to the proof's broker and answers its status and body, or status 0 when the broker is not reached. */
class DriverBroker {
	#next = 0;
	readonly #pending = new Map<number, (message: Record<string, unknown>) => void>();
	readonly fetch: typeof fetch = (input, init) => {
		const url = new URL(input instanceof Request ? input.url : input);
		const id = ++this.#next;
		const signal = init?.signal;
		return new Promise((resolve, reject) => {
			const abort = () => {
				this.#pending.delete(id);
				reject(signal?.reason ?? new Error("aborted"));
			};
			if (signal?.aborted) return abort();
			signal?.addEventListener("abort", abort, { once: true });
			this.#pending.set(id, (message) => {
				signal?.removeEventListener("abort", abort);
				if (Number(message.status) === 0) return reject(new Error("P3_BROKER_UNREACHABLE"));
				const headers = { "content-type": "application/json" };
				resolve(new Response(String(message.body), { status: Number(message.status), headers }));
			});
			send({ t: "broker", id, method: init?.method ?? "GET", path: `${url.pathname}${url.search}`,
				headers: Object.fromEntries(new Headers(init?.headers).entries()), body: typeof init?.body === "string" ? init.body : null });
		});
	};
	answer(message: Record<string, unknown>): void {
		const settle = this.#pending.get(Number(message.id));
		this.#pending.delete(Number(message.id));
		settle?.(message);
	}
}

// WHY: a session's shell is Claude Code's, over this channel. The proof speaks the channel's protocol itself.
async function channelShell(
	host: LxdCodingExecutorHost,
	scope: Parameters<LxdCodingExecutorHost["openCodingChannel"]>[0],
	command: string,
	cwd: string,
): Promise<{ code: number | null; out: string }> {
	const channel = await host.openCodingChannel(scope, "exec", AbortSignal.timeout(300_000));
	const say = (message: Record<string, unknown>) => channel.write(JSON.stringify(message));
	const out: Buffer[] = [];
	let code: number | null = null;
	try {
		say({ id: 1, method: "initialize", params: { clientName: "p3-threads" } });
		for await (const line of channel.lines) {
			const message = JSON.parse(line) as { id?: number; method?: string; error?: unknown; params?: Record<string, unknown> };
			if (message.error) throw new Error(`P3_CHANNEL_REFUSED ${JSON.stringify(message.error).slice(0, 500)}`);
			if (message.id === 1) {
				say({ method: "initialized", params: {} });
				say({ id: 2, method: "process/start", params: { processId: "p3", argv: ["/bin/bash", "-c", command], cwd: `file://${encodeURI(cwd)}`,
					env: {}, tty: false, pipeStdin: false, arg0: null } });
			} else if (message.method === "process/output") out.push(Buffer.from(String(message.params?.chunk ?? ""), "base64"));
			else if (message.method === "process/exited") code = Number(message.params?.exitCode);
			else if (message.method === "process/closed") break;
		}
	} finally {
		await channel.close();
	}
	return { code, out: Buffer.concat(out).toString("utf8") };
}

type ChannelScope = Parameters<LxdCodingExecutorHost["openCodingChannel"]>[0];
type Said = { code: number | null; out: string };

// WHY: Claude's box keeps one line open for every command of a round, so a thread's rounds do here too. A line for each
// command would ask for the secrets each time, and hide what an open line goes on holding.
class RoundLines {
	readonly #host: LxdCodingExecutorHost;
	readonly #open = new Map<string, Promise<(command: string, cwd: string) => Promise<Said>>>();
	#count = 0;
	constructor(host: LxdCodingExecutorHost) {
		this.#host = host;
	}
	async run(scope: ChannelScope, command: string, cwd: string): Promise<Said & { line: number }> {
		const key = JSON.stringify(scope);
		let line = this.#open.get(key);
		if (!line) {
			this.#count += 1;
			line = this.#opens(scope, () => this.#open.delete(key));
			this.#open.set(key, line);
			line.catch(() => this.#open.delete(key));
		}
		return { ...(await (await line)(command, cwd)), line: this.#count };
	}
	async #opens(scope: ChannelScope, ended: () => void): Promise<(command: string, cwd: string) => Promise<Said>> {
		const channel = await this.#host.openCodingChannel(scope, "exec", new AbortController().signal);
		const say = (message: Record<string, unknown>) => channel.write(JSON.stringify(message));
		const waiting = new Map<number, { out: Buffer[]; code: number | null; settle: (said: Said) => void; fail: (error: unknown) => void }>();
		const ready = Promise.withResolvers<void>();
		const reads = async (): Promise<void> => {
			for await (const line of channel.lines) {
				const message = JSON.parse(line) as { id?: number; method?: string; error?: unknown; params?: Record<string, unknown> };
				const refused = message.error ? new Error(`P3_CHANNEL_REFUSED ${JSON.stringify(message.error).slice(0, 500)}`) : undefined;
				if (message.id === 0) {
					if (refused) throw refused;
					say({ method: "initialized", params: {} });
					ready.resolve();
					continue;
				}
				const id = message.id ?? Number(String(message.params?.processId).slice(3));
				const command = waiting.get(id);
				if (!command) continue;
				if (refused) command.fail(refused);
				else if (message.method === "process/output") command.out.push(Buffer.from(String(message.params?.chunk ?? ""), "base64"));
				else if (message.method === "process/exited") command.code = Number(message.params?.exitCode);
				else if (message.method === "process/closed") command.settle({ code: command.code, out: Buffer.concat(command.out).toString("utf8") });
				if (refused || message.method === "process/closed") waiting.delete(id);
			}
			throw new Error("P3_CHANNEL_CLOSED");
		};
		void reads().catch(async (error) => {
			ended();
			ready.reject(error);
			for (const command of waiting.values()) command.fail(error);
			waiting.clear();
			await channel.close();
		});
		say({ id: 0, method: "initialize", params: { clientName: "p3-threads" } });
		await ready.promise;
		let last = 0;
		return (command, cwd) =>
			new Promise<Said>((settle, fail) => {
				const id = ++last;
				waiting.set(id, { out: [], code: null, settle, fail });
				say({ id, method: "process/start", params: { processId: `p3-${id}`, argv: ["/bin/bash", "-c", command], cwd: `file://${encodeURI(cwd)}`,
					env: {}, tty: false, pipeStdin: false, arg0: null } });
			});
	}
}

async function main(): Promise<void> {
	if (process.platform !== "linux" || !process.getuid?.() || !process.geteuid?.()) throw new Error("UNPRIVILEGED_LINUX_REQUIRED");
	const directory = process.env.CREDENTIALS_DIRECTORY;
	if (!directory) throw new Error("CODING_CREDENTIALS_REQUIRED");
	const credential = (name: string) => readCodingServiceCredential(directory, name);
	const config = parseCodingExecutorConfiguration(JSON.parse(await credential("qorpera-coding-executor-config")));
	const machine = (await readFile("/etc/machine-id", "utf8")).trim();
	if (!/^[0-9a-f]{32}$/.test(machine)) throw new Error("CODING_NODE_IDENTITY_INVALID");
	const rest = new DriverRest();
	const broker = new DriverBroker();
	// The driver runs each request as service_role and reads no key: this one is a placeholder, not a secret.
	const control = new CodingExecutorHttpControl({
		supabaseUrl: "https://p3-supabase.test", serviceRoleKey: "p3", fetch: rest.fetch,
	});
	// The broker gives each command its session's vault environment (5j-4), as in executor.ts.
	const commandSecrets = config.broker ? new CodingMachineCommandSecrets(new BrokerCodingEnvironment({ origin: config.broker.origin,
		executorToken: await credential(config.broker.executorTokenCredential), executorOwner: config.owner, fetch: broker.fetch })) : null;
	const stop = new AbortController();
	const lines = createInterface({ input: process.stdin });
	const storage = createCodingNasStorage(config.storagePolicy);
	const journalRoot = await storage.prepareControl();
	const lxd = new LxdUnixClient();
	// The code host is three levels deep too, on one CPU: its agent took about 2 minutes in phase B's run 2 and more
	// than production's 2-minute wait in run 3.
	const codeHosts = config.codeHost
		? new LxdCodeHosts({ client: new LxdUnixClient(), policy: config.codeHost, log: logCodeHost, agentWaitMs: 600_000 })
		: undefined;
	const codeHostJobs = codeHosts ? new CodeHostJobs({ hosts: codeHosts, client: lxd, control, log: logCodeHost }) : undefined;
	let folder: LxdCodingExecutorHostOptions["folder"];
	if (config.folder) {
		const agent = await readPinned(config.folder.agent), program = await readPinned(config.folder.program);
		// The folder service's save check gets the machine's secret values as keyed hashes, as executor.ts gives them.
		const folderSecretKey = new CodingFolderSecretKey();
		const omitted = new Map<string, number>();
		const secrets = (machineId: string) => {
			const values = commandSecrets ? commandSecrets.values(machineId) : [];
			if (values === undefined) return undefined;
			const { set, omitted: count } = folderSecretKey.set(values);
			if ((omitted.get(machineId) ?? 0) !== count) console.log(JSON.stringify({ event: "coding-folder-secrets-omitted", machineId, omitted: count }));
			if (count) omitted.set(machineId, count);
			else omitted.delete(machineId);
			return set;
		};
		// The views it holds are recorded beside its journals, on the NAS: a restarted executor still ends them.
		const records = { root: posix.join(journalRoot, "folder-views"), assert: (signal: AbortSignal) => storage.assertControl(signal) };
		// Each boundary's answer goes to the log, so a CODING_FOLDER_BOUNDARY_HELD shows which view held and why: whole
		// from the witness socket, and as the host reads it. The views ask theirs (a session's final boundary) the same way.
		// WHY: a storage object runs one check at a time and refuses a second. So each writer has its own, or one of two fails.
		const unsavedStorage = createCodingNasStorage(config.storagePolicy);
		const unsaved = new CodingUnsavedFiles({ root: posix.join(journalRoot, "folder-unsaved"), assert: (signal) => unsavedStorage.assertControl(signal), report: logCodeRecord });
		await unsaved.load(AbortSignal.timeout(10_000)).catch(() => undefined);
		const witnessed: CodingFolderControl = new CodingFolderControl({ path: await boundaryWitness(config.folder.controlSocket ?? CODING_FOLDER_CONTROL_SOCKET), secrets,
			onPaths: (viewId, paths) => {
				const workerId = views.workerOf(viewId);
				return workerId !== undefined && unsaved.note(workerId, paths);
			} });
		const boundaries: Pick<CodingFolderControl, "boundary" | "releaseReads" | "restarted" | "secrets"> = {
			releaseReads: (machine, signal) => witnessed.releaseReads(machine, signal),
			restarted: (machine, signal) => witnessed.restarted(machine, signal),
			secrets: (machine, signal) => witnessed.secrets(machine, signal),
			async boundary(machine, final, signal) {
				try {
					const answer = await witnessed.boundary(machine, final, signal);
					console.log(JSON.stringify({ event: "coding-folder-boundary", final, ...answer }));
					return answer;
				} catch (error) {
					console.log(JSON.stringify({ event: "coding-folder-boundary-failed", machine, final, error: causes(error) }));
					throw error;
				}
			},
		};
		const views = new CodingFolderViews({ control, folder: boundaries, client: lxd, agent, program, records });
		folder = {
			views, control: boundaries, client: lxd, unsaved,
			report: logCodeRecord,
			...(codeHostJobs ? { repositories: new CodeHostRepositories(codeHostJobs, { report: logCodeRecord }) } : {}),
			onMount: (mount) => console.log(JSON.stringify({ event: "coding-folder-mount", ...mount })),
		};
		console.log(JSON.stringify({ event: "coding-executor-folder", agentSha256: config.folder.agent.sha256, programSha256: config.folder.program.sha256,
			repositories: codeHostJobs ? "code-host" : "none" }));
	}
	const host = new LxdCodingExecutorHost({
		control, owner: config.owner, machineIdSha256: createHash("sha256").update(machine).digest("hex"),
		vmPolicy: config.vmPolicy, storagePolicy: config.storagePolicy, client: lxd, guest: config.guest, journalRoot, ...(folder ? { folder } : {}),
		...(commandSecrets ? { commandSecrets } : {}),
		agentPlug: async () => "0e:51:0a:d2:01:0a",
		// A coding machine here is three levels deep (test machine, node, machine): its agent took 4 minutes and
		// its systemd 6 in the first run, against production's one level.
		guestReadyTimeoutMs: 900_000,
		attachTimeoutMs: 180_000,
		repositoryCredentials: {
			async withRepositoryToken(_scope, repository, use, signal) {
				signal.throwIfAborted();
				const entry = config.repositories.find((r) => JSON.stringify(r.repository) === JSON.stringify(repository));
				if (!entry?.credential) throw new Error("CODING_REPOSITORY_CREDENTIAL_UNAVAILABLE");
				const token = await credential(entry.credential);
				if (!REPOSITORY_TOKEN.test(token)) throw new Error("CODING_REPOSITORY_CREDENTIAL_INVALID");
				signal.throwIfAborted();
				return use(token);
			},
		},
	});
	const router = new CodingCommandRouter({
		owner: config.owner, providerId: config.vmPolicy.providerId, peers: config.commandPeers, control, credential,
		async executeLocal(request, signal) {
			const transport = await host.commandTransport(request.scope, async (action, scope, commandId, inputSha256, checked) => {
				if (action !== request.action || JSON.stringify(scope) !== JSON.stringify(request.scope) || commandId !== request.input.commandId ||
					(request.action === "start" && inputSha256 !== request.input.inputSha256)) throw new Error("CODING_COMMAND_REQUEST_CHANGED");
				await authorizeCodingCommand(control, request, checked);
			}, signal);
			// F3 5g-5: the command service asks the folder model's transport what the receipt shows, after its final authorization,
			// and only then answers what the transport held of the call.
			return codingCommandExecution(transport, request.input.commandId, request.action === "start" ? transport.start(request.scope, request.input, signal) :
				request.action === "read" ? transport.read(request.scope, request.input, signal) : transport.cancel(request.scope, request.input.commandId, signal));
		},
	});
	const commands = new HttpCloudCodingCommandService({
		token: await credential("qorpera-coding-command"), port: config.commandPort,
		proveBinding: (binding, holder, signal) => proveNativeBinding(control, binding, holder, signal),
		authorize: (request, signal) => authorizeCodingCommand(control, request, signal),
		execute: (request, signal) => router.execute(request, signal),
	});
	const roundLines = new RoundLines(host);
	lines.on("line", (line) => {
		let message: Record<string, unknown>;
		try {
			message = JSON.parse(line) as Record<string, unknown>;
		} catch {
			return log({ event: "p3-bad-line" });
		}
		if (message.t === "rest") rest.answer(message);
		else if (message.t === "broker") broker.answer(message);
		else if (message.t === "stop") stop.abort(new Error("CODING_EXECUTOR_SHUTDOWN"));
		else if (message.t === "inspect")
			void (async () => {
				try {
					if (!codeHostJobs) throw new Error("P3_NO_CODE_HOST");
					const value = { repository: message.repository, commit: message.commit } as Parameters<typeof inspectCodeArea>[1];
					const state = await codeHostJobs.run(String(message.companyId), String(message.environmentId), stop.signal,
						(job) => inspectCodeArea(job, value));
					send({ t: "inspect", id: message.id, ok: true, state });
				} catch (error) {
					send({ t: "inspect", id: message.id, ok: false, error: causes(error) });
				}
			})();
		else if (message.t === "lands")
			void (async () => {
				try {
					if (!codeHostJobs) throw new Error("P3_NO_CODE_HOST");
					const request = message.request as Parameters<typeof approveAndSyncSurfaceChanges>[1];
					const state = await codeHostJobs.run(String(message.companyId), String(message.environmentId), stop.signal,
						(job) => approveAndSyncSurfaceChanges(job, request));
					send({ t: "lands", id: message.id, ok: true, state });
				} catch (error) {
					send({ t: "lands", id: message.id, ok: false, error: causes(error) });
				}
			})();
		else if (message.t === "shell")
			void (message.round
				? roundLines.run(message.scope as ChannelScope, String(message.command), String(message.cwd))
				: channelShell(host, message.scope as ChannelScope, String(message.command), String(message.cwd))
			).then(
				(said) => send({ t: "shell", id: message.id, ok: true, ...said }),
				(error) => send({ t: "shell", id: message.id, ok: false, error: causes(error) }),
			);
		else if (message.t === "http")
			void (async () => {
				try {
					const response = await fetch(`http://127.0.0.1:${config.commandPort}${String(message.path)}`, {
						method: "POST", redirect: "error", headers: message.headers as Record<string, string>, body: String(message.body),
						signal: AbortSignal.timeout(60000),
					});
					send({ t: "http", id: message.id, status: response.status, body: await response.text() });
				} catch (error) {
					send({ t: "http", id: message.id, status: 0, body: "", error: causes(error) });
				}
			})();
	});
	lines.on("close", () => stop.abort(new Error("CODING_EXECUTOR_SHUTDOWN")));
	let executor: CloudCodingExecutor | undefined;
	try {
		await commands.start(stop.signal);
		const running = new CloudCodingExecutor({
			control, host, owner: config.owner,
			report: (stage, error) => log({ event: "coding-turn-error", stage, code: errorCode(error), causes: causes(error) }),
		});
		executor = running;
		send({ t: "ready" });
		const claiming = (async () => {
			while (!stop.signal.aborted) {
				let claimed = false;
				try {
					const result = await running.claim(stop.signal);
					claimed = result.state === "claimed";
					if (result.state === "claimed") {
						send({ t: "claimed" });
						void result.turn.then((status) => {
							log({ event: "coding-turn", status });
							send({ t: "turn", status });
						});
					}
				} catch (error) {
					if (!stop.signal.aborted) log({ event: "coding-tick-unconfirmed", causes: causes(error) });
				}
				if (!claimed) await setTimeout(2000, undefined, { signal: stop.signal }).catch(() => undefined);
			}
		})();
		const keeping = (async () => {
			while (!stop.signal.aborted) {
				const started = performance.now();
				try {
					const outcomes = await running.keep(stop.signal);
					for (const outcome of outcomes)
						if (outcome.state === "failed") log({ event: "coding-session-error", ...outcome });
						else if (outcome.step === "detach" || outcome.state === "not-now") log({ event: "coding-session", ...outcome });
					// And the pass's end, with every outcome, done ones too: the driver judges turn 9's keep by a pass that ended
					// (c2.judgeKeep), never by SQL's lease alone, which a keep renews before its pass ends.
					if (outcomes.length) log({ event: "coding-keep-pass", outcomes });
				} catch (error) {
					if (!stop.signal.aborted) log({ event: "coding-session-error", code: errorCode(error), causes: causes(error) });
				}
				await setTimeout(Math.max(0, 10_000 - (performance.now() - started)), undefined, { signal: stop.signal }).catch(() => undefined);
			}
		})();
		const housekeeping = (async () => {
			while (!stop.signal.aborted) {
				try {
					for (const outcome of await running.housekeep(stop.signal))
						log({ event: outcome.state === "failed" ? "coding-machine-error" : "coding-machine", ...outcome });
				} catch (error) {
					if (!stop.signal.aborted) log({ event: "coding-machine-error", code: errorCode(error), causes: causes(error) });
				}
				await setTimeout(30_000, undefined, { signal: stop.signal }).catch(() => undefined);
			}
		})();
		const hosting = (async () => {
			if (!codeHosts) return;
			try {
				log({ event: "code-host", step: "housekept", stopped: await codeHosts.housekeep(stop.signal) });
			} catch (error) {
				if (!stop.signal.aborted) log({ event: "code-host-error", step: "housekeep", code: errorCode(error), causes: causes(error) });
			}
		})();
		await Promise.all([claiming, keeping, housekeeping, hosting]);
	} finally {
		stop.abort();
		await executor?.drain();
		for (const outcome of await host.settled())
			log({ event: outcome.state === "failed" ? "coding-session-error" : "coding-session", ...outcome });
		await codeHosts?.close();
		await commands.close();
		lines.close();
	}
}

main().then(() => send({ t: "exit", ok: true }), (error) => {
	log({ event: "p3-executor-failed", causes: causes(error) });
	send({ t: "exit", ok: false, causes: causes(error) });
	// stdin's reader keeps the process up when main fails before its own finally.
	process.stdout.write("", () => process.exit(1));
});
