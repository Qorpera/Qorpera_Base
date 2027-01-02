import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { readCodingServiceCredential } from "../../../deploy/coding-worker/credentials.ts";
import {
	clearsCodingStorage,
	errorCode,
	logCodeHost,
	loggedError,
	parseCodingExecutorConfiguration,
} from "../../../deploy/coding-worker/executor.ts";
import { codingHostWatchdogProject } from "../../../deploy/coding-worker/host-watchdog.ts";
import { CodeHostJobFailure, CodeHostRefusal } from "../../runner-orchestrator/src/code-host-jobs.ts";
import { CodingWorkspaceFailed } from "../../runner-orchestrator/src/coding-executor.ts";

function fixture() {
	return {
		schema: "qorpera.coding-executor-service/v7",
		owner: "node-coding",
		supabaseUrl: "https://project.supabase.co",
		commandPort: 8789,
		peerCommandPort: 8790,
		commandPeers: [],
		storagePolicy: {
			schema: "qorpera.coding-nas-policy/v1",
			mountPoint: "/srv/coding",
			rootPath: "/srv/coding/executor",
			source: "192.168.1.40:/coding",
			serverAddress: "192.168.1.40",
		},
		vmPolicy: {
			providerId: "native-node",
			providerPolicySha256: "a".repeat(64),
			project: "coding",
			imageFingerprint: "b".repeat(64),
			bootstrapSha256: "c".repeat(64),
			storagePool: "coding-disks",
			network: "qagent0",
			cpus: 2,
			memoryBytes: 4096 * 1024 ** 2,
			rootDiskBytes: 64 * 1024 ** 3,
		},
		guest: {
			uid: 1000,
			gid: 1000,
			storageHelperSha256: "d".repeat(64),
			resourceProfile: {
				maxLogBytes: 67108864,
			},
			commandHelperSha256: "a".repeat(64),
			gitHelperSha256: "b".repeat(64),
			watchdogHelperSha256: "c".repeat(64),
		},
		repositories: [
			{
				repository: { host: "github.com", owner: "Qorpera", name: "test", baseBranch: "main" },
				credential: "qorpera-coding-repository-test",
			},
		],
	};
}
const broker = { origin: "https://secrets.qorpera.test", executorTokenCredential: "qorpera-coding-broker-executor" };
describe("coding executor service configuration", () => {
	it("accepts pinned VM policy with repository-specific systemd credentials", () => {
		const config = parseCodingExecutorConfiguration(fixture());
		expect(parseCodingExecutorConfiguration(fixture()).repositories[0].credential).toBe(
			"qorpera-coding-repository-test",
		);
		expect(parseCodingExecutorConfiguration(fixture()).snapshots).toBeNull();
		expect(parseCodingExecutorConfiguration(fixture()).standbyPoolSize).toBe(0);
		expect(parseCodingExecutorConfiguration(fixture()).machineStandby).toBeNull();
		const withStandby = parseCodingExecutorConfiguration({
			...fixture(),
			snapshots: { enabled: true, ttlSeconds: 86400, housekeepIntervalMs: 60000 },
			standbyPoolSize: 2,
			machines: {
				helperSha256: "b".repeat(64),
				policy: {
					providerId: "native-node",
					providerPolicySha256: "e".repeat(64),
					project: "machines",
					imageFingerprint: "f".repeat(64),
					bootstrapSha256: "a".repeat(64),
					storagePool: "qorpera-vm",
					network: "qagent0",
				},
			},
			machineStandby: {
				poolSize: 3,
				cpus: 2,
				memoryBytes: 4294967296,
				rootDiskBytes: 42949672960,
			},
		});
		expect(withStandby.snapshots).toEqual({
			enabled: true,
			ttlSeconds: 86400,
			housekeepIntervalMs: 60000,
		});
		expect(withStandby.standbyPoolSize).toBe(2);
		expect(withStandby.machineStandby).toEqual({
			poolSize: 3,
			cpus: 2,
			memoryBytes: 4294967296,
			rootDiskBytes: 42949672960,
		});
		for (const bad of [
			{ snapshots: { enabled: "yes" } },
			{ snapshots: { enabled: true, ttlSeconds: 10 } },
			{ snapshots: { enabled: true, builderNetwork: "qsnap0" } },
			{ snapshots: { enabled: true, extra: 1 } },
			{ standbyPoolSize: -1 },
			{ standbyPoolSize: 99 },
			{ machineStandby: { poolSize: 2, cpus: 2, memoryBytes: 4294967296, rootDiskBytes: 42949672960 } },
			{
				machines: {
					helperSha256: "b".repeat(64),
					policy: {
						providerId: "native-node",
						providerPolicySha256: "e".repeat(64),
						project: "machines",
						imageFingerprint: "f".repeat(64),
						bootstrapSha256: "a".repeat(64),
						storagePool: "qorpera-vm",
						network: "qagent0",
					},
				},
				machineStandby: { poolSize: -1, cpus: 2, memoryBytes: 4294967296, rootDiskBytes: 42949672960 },
			},
			{
				machines: {
					helperSha256: "b".repeat(64),
					policy: {
						providerId: "native-node",
						providerPolicySha256: "e".repeat(64),
						project: "machines",
						imageFingerprint: "f".repeat(64),
						bootstrapSha256: "a".repeat(64),
						storagePool: "qorpera-vm",
						network: "qagent0",
					},
				},
				machineStandby: { poolSize: 2, cpus: 2, memoryBytes: 123, rootDiskBytes: 42949672960 },
			},
			{ statefulSleep: true },
		]) {
			expect(() => parseCodingExecutorConfiguration({ ...fixture(), ...bad })).toThrow(
				"CODING_EXECUTOR_CONFIG_INVALID",
			);
		}
		expect(config.repositories[0].credential).toBe("qorpera-coding-repository-test");
		expect(config.broker).toBeNull();
	});
	it("only counts what settled sessions left on the storage, unless it says remove", () => {
		expect(parseCodingExecutorConfiguration(fixture()).storageClearing).toBe("count");
		for (const mode of ["count", "remove"])
			expect(parseCodingExecutorConfiguration({ ...fixture(), storageClearing: mode }).storageClearing).toBe(mode);
		for (const mode of ["", "Remove", true, null, { mode: "remove" }])
			expect(() => parseCodingExecutorConfiguration({ ...fixture(), storageClearing: mode })).toThrow(
				"CODING_EXECUTOR_CONFIG_INVALID",
			);
	});

	it("looks at the storage again and again, says what each pass found, and goes on after one that failed", async () => {
		const [log, error] = [vi.spyOn(console, "log"), vi.spyOn(console, "error")].map((spy) =>
			spy.mockImplementation(() => undefined),
		);
		try {
			const stop = new AbortController();
			const found = { mode: "remove", mark: "same", removed: 1 };
			const pass = vi
				.fn()
				.mockResolvedValueOnce(found)
				.mockRejectedValueOnce(new Error("CODING_STORAGE_ROOT_CHANGED"))
				.mockResolvedValueOnce({ ...found, mark: "different", removed: 0 })
				.mockImplementationOnce(async () => stop.abort());
			await clearsCodingStorage({ pass }, "remove", stop.signal, { first: 1, count: 60_000, remove: 1 });
			expect(pass).toHaveBeenCalledTimes(4);
			expect(log?.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
				{ event: "coding-storage-settled", ...found },
			]);
			expect(error?.mock.calls.map(([line]) => JSON.parse(line))).toMatchObject([
				{ event: "coding-storage-settled-error", code: "CODING_STORAGE_ROOT_CHANGED" },
				{ event: "coding-storage-settled", mark: "different" },
			]);
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("serves a repository through the company's GitHub connection when it names no static credential", () => {
		const config = fixture();
		const parsed = parseCodingExecutorConfiguration({
			...config,
			broker,
			repositories: [
				{ repository: config.repositories[0].repository },
				{
					repository: { host: "github.com", owner: "Qorpera", name: "proof", baseBranch: "main" },
					credential: "qorpera-coding-repository-proof",
				},
			],
		});
		expect(parsed.broker).toEqual(broker);
		expect(parsed.repositories.map((entry) => entry.credential)).toEqual([null, "qorpera-coding-repository-proof"]);
		// Without a broker there is no path for a repository without a static file.
		expect(() =>
			parseCodingExecutorConfiguration({
				...config,
				repositories: [{ repository: config.repositories[0].repository }],
			}),
		).toThrow("CONFIG_INVALID");
	});
	it("carries company machines only with a closed node policy on the coding provider's identity", () => {
		const machines = {
			policy: {
				providerId: "native-node",
				providerPolicySha256: "e".repeat(64),
				project: "machines",
				imageFingerprint: "f".repeat(64),
				bootstrapSha256: "a".repeat(64),
				storagePool: "machines",
				network: "qagent0",
			},
			helperSha256: "b".repeat(64),
		};
		expect(parseCodingExecutorConfiguration(fixture()).machines).toBeNull();
		expect(parseCodingExecutorConfiguration({ ...fixture(), machines }).machines).toEqual({
			...machines,
			previousHelperSha256s: [],
			folder: false,
		});
		// The helpers of earlier images whose machines this node still runs or wakes; without a list of those that take
		// the company folder, none is named (every one of them does).
		const upgraded = { ...machines, previousHelperSha256s: ["c".repeat(64), "d".repeat(64)] };
		const parsed = parseCodingExecutorConfiguration({ ...fixture(), broker, machines: upgraded }).machines;
		expect(parsed).toEqual({ ...upgraded, folder: false });
		expect(parsed).not.toHaveProperty("folderHelperSha256s");
		// Each boot's company folder through the node's folder service (F3 6d): switched on only by true.
		expect(
			parseCodingExecutorConfiguration({ ...fixture(), machines: { ...upgraded, folder: true } }).machines,
		).toEqual({ ...upgraded, folder: true });
		// A list names exactly the earlier helpers that take the folder: none, or some of them, kept as given.
		for (const folderHelperSha256s of [[], ["d".repeat(64)], ["c".repeat(64), "d".repeat(64)]]) {
			const listed = { ...upgraded, folderHelperSha256s, folder: true };
			expect(parseCodingExecutorConfiguration({ ...fixture(), machines: listed }).machines).toEqual(listed);
		}
		expect(
			parseCodingExecutorConfiguration({ ...fixture(), machines: { ...machines, folderHelperSha256s: [] } })
				.machines,
		).toEqual({ ...machines, previousHelperSha256s: [], folderHelperSha256s: [], folder: false });
		for (const bad of [
			{ ...machines, helperSha256: "x" },
			{ ...machines, previousHelperSha256s: ["b".repeat(64)] },
			{ ...machines, previousHelperSha256s: "c".repeat(64) },
			{ ...machines, folderHelperSha256s: ["c".repeat(64)] },
			{ ...upgraded, folderHelperSha256s: ["b".repeat(64)] },
			{ ...upgraded, folderHelperSha256s: ["e".repeat(64)] },
			{ ...upgraded, folderHelperSha256s: ["c".repeat(64), "c".repeat(64)] },
			{ ...upgraded, folderHelperSha256s: "c".repeat(64) },
			{ ...machines, policy: { ...machines.policy, providerId: "other-node" } },
			{ ...machines, policy: { ...machines.policy, cpus: 4 } },
			{ ...machines, extra: true },
			{ ...machines, folder: false },
			{ ...machines, folder: "true" },
		])
			expect(() => parseCodingExecutorConfiguration({ ...fixture(), machines: bad })).toThrow();
	});
	it("carries the folder model only with pinned agent and program files and an absolute control socket", () => {
		const folder = {
			agent: { path: "/opt/qorpera-coding/folder/coding-guest-agent.mjs", sha256: "a".repeat(64) },
			program: { path: "/opt/qorpera-coding/folder/qorpera-folder", sha256: "b".repeat(64) },
		};
		expect(parseCodingExecutorConfiguration(fixture()).folder).toBeNull();
		expect(parseCodingExecutorConfiguration({ ...fixture(), folder }).folder).toEqual({
			...folder,
			controlSocket: null,
		});
		const socket = { ...folder, controlSocket: "/run/qorpera-folder-control/control.sock" };
		expect(parseCodingExecutorConfiguration({ ...fixture(), broker, folder: socket }).folder).toEqual(socket);
		for (const bad of [
			null,
			{ agent: folder.agent },
			{ ...folder, extra: true },
			{ ...folder, agent: { ...folder.agent, sha256: "A".repeat(64) } },
			{ ...folder, agent: { ...folder.agent, size: 1 } },
			{ ...folder, agent: { ...folder.agent, path: "opt/agent.mjs" } },
			{ ...folder, agent: { ...folder.agent, path: "/opt/../etc/agent.mjs" } },
			{ ...folder, agent: { ...folder.agent, path: "/opt/agent/" } },
			{ ...folder, agent: { ...folder.agent, path: "/opt/agent\n.mjs" } },
			{ ...folder, program: { ...folder.program, path: folder.agent.path } },
			{ ...folder, controlSocket: null },
			{ ...folder, controlSocket: "run/control.sock" },
			{ ...folder, controlSocket: `/run/${"s".repeat(110)}` },
		])
			expect(() => parseCodingExecutorConfiguration({ ...fixture(), folder: bad })).toThrow("CONFIG_INVALID");
	});
	it("takes members' looks only on a loopback port of its own, with a publishable key (20260930712000)", () => {
		const memberScreens = { port: 8791, publishableKey: "sb_publishable_xn-Yy0QJ5iGEFmsiJGmw7w_JMsDTo8N" };
		expect(parseCodingExecutorConfiguration(fixture()).memberScreens).toBeNull();
		expect(parseCodingExecutorConfiguration({ ...fixture(), memberScreens }).memberScreens).toEqual(memberScreens);
		// A legacy anon key, a JWT, is publishable too.
		expect(
			parseCodingExecutorConfiguration({
				...fixture(),
				memberScreens: { ...memberScreens, publishableKey: "eyJh.eyJy.c2ln" },
			}).memberScreens,
		).toMatchObject({ publishableKey: "eyJh.eyJy.c2ln" });
		for (const bad of [
			null,
			{ port: 8791 },
			{ ...memberScreens, extra: true },
			{ ...memberScreens, port: 8789 },
			{ ...memberScreens, port: 8790 },
			{ ...memberScreens, port: 80 },
			{ ...memberScreens, port: "8791" },
			{ ...memberScreens, publishableKey: "" },
			{ ...memberScreens, publishableKey: "sb publishable" },
			{ ...memberScreens, publishableKey: "sb_publishable_x\n" },
		])
			expect(
				() => parseCodingExecutorConfiguration({ ...fixture(), memberScreens: bad }),
				JSON.stringify(bad),
			).toThrow("CONFIG_INVALID");
	});
	it("makes code hosts only with the node inventory policy's code host block", () => {
		const codeHost = {
			imageFingerprint: "e".repeat(64),
			storagePool: "qorpera-vm",
			cpus: 2,
			memoryBytes: 4 * 1024 ** 3,
			rootDiskBytes: 20 * 1024 ** 3,
			running: 2,
		};
		expect(parseCodingExecutorConfiguration(fixture()).codeHost).toBeNull();
		expect(parseCodingExecutorConfiguration({ ...fixture(), codeHost }).codeHost).toEqual(codeHost);
		for (const bad of [
			null,
			{},
			{ ...codeHost, extra: true },
			{ ...codeHost, imageFingerprint: "x" },
			{ ...codeHost, memoryBytes: 4 * 1024 ** 3 + 1 },
			{ ...codeHost, running: 0 },
		])
			expect(() => parseCodingExecutorConfiguration({ ...fixture(), codeHost: bad })).toThrow(
				"CODING_EXECUTOR_CONFIG_INVALID",
			);
	});
	it("refuses a broker that is not an HTTPS origin or reuses another credential's name", () => {
		const config = fixture();
		for (const origin of [
			"http://secrets.qorpera.test",
			"https://user:secret@secrets.qorpera.test",
			"https://secrets.qorpera.test/v1",
			"https://secrets.qorpera.test/?company=x",
		])
			expect(() => parseCodingExecutorConfiguration({ ...config, broker: { ...broker, origin } })).toThrow();
		for (const executorTokenCredential of [
			"qorpera-coding-registry",
			"qorpera-coding-command",
			"qorpera-coding-executor-config",
			"qorpera-coding-repository-test",
			"../broker",
			"broker-runtime",
		])
			expect(() =>
				parseCodingExecutorConfiguration({ ...config, broker: { ...broker, executorTokenCredential } }),
			).toThrow("CONFIG_INVALID");
		expect(() =>
			parseCodingExecutorConfiguration({ ...config, broker: { ...broker, token: "inline-secret" } }),
		).toThrow("CONFIG_INVALID");
	});
	it("refuses the previous schema and unknown keys", () => {
		expect(() =>
			parseCodingExecutorConfiguration({ ...fixture(), schema: "qorpera.coding-executor-service/v5" }),
		).toThrow("CONFIG_INVALID");
		expect(() => parseCodingExecutorConfiguration({ ...fixture(), token: "inline-secret" })).toThrow(
			"CONFIG_INVALID",
		);
		const config = fixture();
		expect(() =>
			parseCodingExecutorConfiguration({
				...config,
				broker,
				repositories: [{ repository: config.repositories[0].repository, credential: null }],
			}),
		).toThrow("CONFIG_INVALID");
	});
	it("gives the host watchdog the executor's own LXD project, and no project the executor refuses", () => {
		const config = fixture();
		expect(codingHostWatchdogProject(config)).toBe(parseCodingExecutorConfiguration(config).vmPolicy.project);
		expect(codingHostWatchdogProject({ ...config, broker })).toBe("coding");
		for (const refused of [
			{ ...config, schema: "qorpera.coding-executor-service/v6" },
			{ ...config, vmPolicy: { ...config.vmPolicy, project: "Coding" } },
			{ ...config, vmPolicy: { ...config.vmPolicy, project: "coding_" } },
			{ ...config, vmPolicy: { ...config.vmPolicy, project: 7 } },
			{ ...config, vmPolicy: [config.vmPolicy] },
			{ ...config, vmPolicy: undefined },
			[config],
			null,
		]) {
			expect(() => parseCodingExecutorConfiguration(refused)).toThrow();
			expect(() => codingHostWatchdogProject(refused)).toThrow("CODING_EXECUTOR_CONFIG_INVALID");
		}
	});
	it("accepts trusted peer identities and rejects ambiguous routes or credential reuse", () => {
		const peer = {
			owner: "node-other",
			providerId: "native-other",
			origin: "https://peer.qorpera.test",
			tokenCredential: "qorpera-coding-peer-other",
		};
		expect(parseCodingExecutorConfiguration({ ...fixture(), commandPeers: [peer] }).commandPeers).toEqual([peer]);
		for (const commandPeers of [
			[peer, peer],
			[{ ...peer, owner: fixture().owner }],
			[{ ...peer, origin: "http://peer.qorpera.test" }],
			[{ ...peer, origin: "https://peer.qorpera.test/commands" }],
			[{ ...peer, tokenCredential: "qorpera-coding-peer-command" }],
			[{ ...peer, tokenCredential: "qorpera-coding-command" }],
			[{ ...peer, tokenCredential: "qorpera-coding-registry" }],
			[{ ...peer, tokenCredential: "qorpera-coding-repository-test" }],
		])
			expect(() => parseCodingExecutorConfiguration({ ...fixture(), commandPeers })).toThrow();
		expect(() => parseCodingExecutorConfiguration({ ...fixture(), peerCommandPort: 8789 })).toThrow();
		expect(() =>
			parseCodingExecutorConfiguration({
				...fixture(),
				commandPeers: [peer],
				broker: { ...broker, executorTokenCredential: peer.tokenCredential },
			}),
		).toThrow();
	});
	it.each(["supabaseUrl"])("rejects secret-bearing or non-origin %s", (key) => {
		expect(() =>
			parseCodingExecutorConfiguration({ ...fixture(), [key]: "https://user:secret@example.com" }),
		).toThrow();
		expect(() =>
			parseCodingExecutorConfiguration({ ...fixture(), [key]: "https://example.com/arbitrary" }),
		).toThrow();
	});
	it("rejects configured workspace paths, a session-range coding uid and missing NAS policy", () => {
		const config = fixture();
		expect(() => parseCodingExecutorConfiguration({ ...config, storagePolicy: undefined })).toThrow();
		// Every session's folders derive from the session; none is configured.
		expect(() =>
			parseCodingExecutorConfiguration({ ...config, guest: { ...config.guest, workspacePath: "/tmp/repo" } }),
		).toThrow("CONFIG_INVALID");
		// The image's coding user and group stay below the uids SQL gives sessions.
		for (const ids of [
			{ uid: 200000, gid: 200000 },
			{ uid: 1100, gid: 200000 },
		])
			expect(() => parseCodingExecutorConfiguration({ ...config, guest: { ...config.guest, ...ids } })).toThrow(
				"RESOURCE_POLICY_INVALID",
			);
	});
	it("rejects arbitrary credential paths, duplicated repositories and missing watchdog pins", () => {
		const config = fixture();
		expect(() =>
			parseCodingExecutorConfiguration({
				...config,
				repositories: [{ ...config.repositories[0], credential: "../secret" }],
			}),
		).toThrow();
		expect(() =>
			parseCodingExecutorConfiguration({
				...config,
				repositories: [...config.repositories, ...config.repositories],
			}),
		).toThrow();
		expect(() =>
			parseCodingExecutorConfiguration({ ...config, guest: { ...config.guest, watchdogHelperSha256: "" } }),
		).toThrow();
	});
});

describe("executor error codes", () => {
	it("logs only the fixed CODING_* and LXD codes, never other text", () => {
		expect(errorCode(new Error("CODING_HOST_GUEST_NOT_READY"))).toBe("CODING_HOST_GUEST_NOT_READY");
		expect(errorCode(new Error("LXD instance command failed"))).toBe("LXD instance command failed");
		expect(errorCode(new Error("token ghp_abcdefghijklmnopqrstuvwxyz0123 refused"))).toBe("UNCLASSIFIED");
		expect(errorCode(new Error("LXD request failed: https://x/?token=abc"))).toBe("UNCLASSIFIED");
		expect(errorCode("CODING_X")).toBe("UNCLASSIFIED");
	});
	it("keeps a coded reason and an LXD status, never free text after them", () => {
		expect(errorCode(new Error("CODING_HOST_MACHINE_REFUSED:MACHINE_CAPACITY_EXHAUSTED"))).toBe(
			"CODING_HOST_MACHINE_REFUSED:MACHINE_CAPACITY_EXHAUSTED",
		);
		expect(errorCode(new Error("LXD request failed (404)"))).toBe("LXD request failed (404)");
		expect(errorCode(new Error("CODING_HOST_MACHINE_REFUSED:"))).toBe("UNCLASSIFIED");
		expect(errorCode(new Error("CODING_X:reason with spaces"))).toBe("UNCLASSIFIED");
		expect(errorCode(new Error("CODING_X:A:B"))).toBe("UNCLASSIFIED");
		expect(errorCode(new Error("LXD request failed (4040)"))).toBe("UNCLASSIFIED");
		expect(errorCode(new Error("LXD: VM agent isn't currently running"))).toBe("UNCLASSIFIED");
	});
	it("names aborts and timeouts, preferring their coded reason", () => {
		expect(errorCode(new DOMException("The operation was aborted due to timeout", "TimeoutError"))).toBe(
			"TimeoutError",
		);
		const aborted = new AbortController();
		aborted.abort();
		expect(errorCode(aborted.signal.reason)).toBe("AbortError");
		const lease = Object.assign(new Error("The operation was aborted"), {
			name: "AbortError",
			cause: new Error("CODING_EXECUTOR_LEASE_LOST"),
		});
		expect(errorCode(lease)).toBe("CODING_EXECUTOR_LEASE_LOST");
		const leaky = Object.assign(new Error("aborted"), { name: "AbortError", cause: new Error("secret text") });
		expect(errorCode(leaky)).toBe("AbortError");
	});
	it("names a code host's own error by its code (C8 C4-1, 26 Oct 2026: it was UNCLASSIFIED)", () => {
		expect(errorCode(new CodeHostJobFailure("CODE_HOST_WORKTREE_FAILED", "fatal: could not lock"))).toBe(
			"CODE_HOST_WORKTREE_FAILED",
		);
		expect(errorCode(new CodeHostRefusal("CODE_HOST_WORKTREE_NO_BRANCH", ["code/a/worktrees/x"]))).toBe(
			"CODE_HOST_WORKTREE_NO_BRANCH",
		);
		expect(errorCode(new CodeHostJobFailure("CODE_HOST_TREE_UNREADABLE"))).toBe("CODE_HOST_TREE_UNREADABLE");
		// Its message alone names no code: only the code host's own error does.
		expect(errorCode(new Error("CODE_HOST_WORKTREE_FAILED: fatal: could not lock"))).toBe("UNCLASSIFIED");
	});
	it("logs what an error says beyond its code, on one line, with credentials taken out", () => {
		const git = new CodeHostJobFailure(
			"CODE_HOST_WORKTREE_FAILED",
			"Preparing worktree (new branch 'qorpera/coding/x')\nfatal: could not create work tree dir '/company/code/acme/app/worktrees/x': Input/output error\n",
		);
		const said =
			"Preparing worktree (new branch 'qorpera/coding/x') fatal: could not create work tree dir '/company/code/acme/app/worktrees/x': Input/output error";
		expect(loggedError(git)).toEqual({ code: "CODE_HOST_WORKTREE_FAILED", detail: said });
		// The turn's failure names the code host's code; its detail is its cause's.
		expect(loggedError(new CodingWorkspaceFailed(git.code, "Making it failed.", { cause: git }))).toEqual({
			code: "CODE_HOST_WORKTREE_FAILED",
			detail: said,
		});
		// One the log cannot name is still UNCLASSIFIED, with what it said.
		expect(loggedError(new Error("LXD: Instance is not running"))).toEqual({
			code: "UNCLASSIFIED",
			detail: "LXD: Instance is not running",
		});
		// A token in a URL never reaches the log.
		const token = "ghs_16C7e42F292c6912E7710c838347Ae178B4a";
		const seed = loggedError(
			new CodeHostJobFailure(
				"CODE_HOST_SEED_FAILED",
				`fatal: unable to access 'https://x-access-token:${token}@github.com/acme/app.git/': error: 403`,
			),
		);
		expect(seed).toEqual({
			code: "CODE_HOST_SEED_FAILED",
			detail: "fatal: unable to access 'https://[redacted]@github.com/acme/app.git/': error: 403",
		});
		// A bare code says nothing more.
		expect(loggedError(new Error("CODING_HOST_GUEST_NOT_READY"))).toEqual({ code: "CODING_HOST_GUEST_NOT_READY" });
	});
	it("keeps a system error's errno code, never its message", () => {
		expect(
			errorCode(Object.assign(new Error("EACCES: permission denied, open '/secret/path'"), { code: "EACCES" })),
		).toBe("ERRNO:EACCES");
		expect(errorCode(Object.assign(new Error("free text"), { code: "not an errno" }))).toBe("UNCLASSIFIED");
	});
});

describe("executor code host log", () => {
	it("logs a code host's events as they are, and its errors and its jobs' errors by their code and what they say", () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
		const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const project = "qorpera-code-host-1";
		const lxd = new Error("LXD request failed (500)");
		const text = new Error("fatal: /company/code/acme/app");
		const coded = new Error("CODE_HOST_VIEW_OPEN");
		try {
			logCodeHost({ event: "code-host", step: "project-made", project });
			logCodeHost({ event: "code-host-error", step: "refused", project });
			logCodeHost({ event: "code-host-error", step: "stop", project, error: lxd });
			logCodeHost({ event: "code-host-view-error", step: "clean", project, error: text });
			logCodeHost({ event: "code-host-view-error", step: "close", project, error: coded });
			expect(log.mock.calls).toEqual([[JSON.stringify({ event: "code-host", step: "project-made", project })]]);
			expect(error.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
				{ event: "code-host-error", step: "refused", project },
				{ event: "code-host-error", step: "stop", project, code: "LXD request failed (500)" },
				{
					event: "code-host-view-error",
					step: "clean",
					project,
					code: "UNCLASSIFIED",
					detail: "fatal: /company/code/acme/app",
				},
				{ event: "code-host-view-error", step: "close", project, code: "CODE_HOST_VIEW_OPEN" },
			]);
		} finally {
			log.mockRestore();
			error.mockRestore();
		}
	});
});

describe("readCodingServiceCredential", () => {
	it("loads both qorpera-coding-* and webHosting qorpera-web-* credentials and rejects unrelated names", async () => {
		const rawDir = await mkdtemp(join(tmpdir(), "qorpera-cred-test-"));
		const dir = await realpath(rawDir);
		try {
			const codingPath = join(dir, "qorpera-coding-registry");
			const webPath = join(dir, "qorpera-web-router-control");
			await writeFile(codingPath, "coding-secret\n", { mode: 0o400 });
			await writeFile(webPath, "web-secret\n", { mode: 0o400 });
			await chmod(codingPath, 0o400);
			await chmod(webPath, 0o400);
			expect(await readCodingServiceCredential(dir, "qorpera-coding-registry")).toBe("coding-secret");
			expect(await readCodingServiceCredential(dir, "qorpera-web-router-control")).toBe("web-secret");
			await expect(readCodingServiceCredential(dir, "qorpera-other-secret")).rejects.toThrow(
				"CODING_CREDENTIAL_PATH_INVALID",
			);
			await expect(readCodingServiceCredential(dir, "../qorpera-coding-registry")).rejects.toThrow(
				"CODING_CREDENTIAL_PATH_INVALID",
			);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});
