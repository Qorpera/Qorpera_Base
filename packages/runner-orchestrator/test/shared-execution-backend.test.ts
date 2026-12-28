import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { parseEphemeralCloudRunnerServiceConfig } from "../../runtime/src/cloud-runner-service.ts";
import type { LxdNativeCompanyRuntimeConfig } from "../src/lxd-company-runtime.ts";
import type { CloudRunnerAssignmentDelivery, CloudRunnerWork } from "../src/orchestrator.ts";
import { ProviderAdmissionRefused } from "../src/provider-shared.ts";
import {
	parseUnitStates,
	SharedExecutionAdmissionRefused,
	SharedExecutionProviderBackend,
	type SharedExecutionProviderConfig,
	type SharedExecutionUnitControl,
	sharedExecutionAcquisitionId,
} from "../src/shared-execution-backend.ts";
import { folderSearch } from "../src/shared-execution-cli.ts";
import type { SharedExecutionIdentityState } from "../src/shared-execution-identity.ts";

const roots: string[] = [];
const runId = "30000000-0000-4000-8000-000000000001";
const runnerId = "30000000-0000-4000-8000-000000000002";
const computeIdentityId = "30000000-0000-4000-8000-000000000011";
const companyId = "30000000-0000-4000-8000-000000000004";
const secretBrokerCa = readFileSync(new URL("../../runtime/test/fixtures/test-ca.crt", import.meta.url), "utf-8");
const sha256Hex = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");
const token = (): string => randomBytes(32).toString("base64url");
/** The execution host's own credential (G2-3e): every database call of the service goes through its entry points. */
const hostCredential = token();

afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function root(): Promise<string> {
	const value = await mkdtemp(join(tmpdir(), "qorpera-shared-execution-"));
	roots.push(value);
	return value;
}

function work(overrides: Partial<CloudRunnerWork> = {}): CloudRunnerWork {
	return {
		runId,
		jobId: "30000000-0000-4000-8000-000000000003",
		profileId: companyId,
		environmentId: "30000000-0000-4000-8000-000000000005",
		sourceKind: "session_turn",
		sourceId: runId,
		sessionId: "30000000-0000-4000-8000-000000000006",
		substrateVersionId: "30000000-0000-4000-8000-000000000007",
		companySnapshotId: "30000000-0000-4000-8000-000000000008",
		staffAgentId: "30000000-0000-4000-8000-000000000009",
		staffVersion: 1,
		inputIds: ["30000000-0000-4000-8000-000000000010"],
		transcriptStartSequence: 1,
		deadlineAt: "2099-08-21T18:00:00.000Z",
		requiredCapability: "agent_turn",
		jobType: "agent_turn",
		payload: {},
		publicationMode: "automatic",
		reviewerStaffIds: [],
		computeIdentityId,
		computeIdentityOwnershipKind: "member",
		computeIdentityOwnerUserId: "30000000-0000-4000-8000-000000000012",
		computeTemplateKey: "qorpera-member-linux",
		computeTemplateVersion: "v1",
		computePolicySha256: "f".repeat(64),
		workerClass: "managed_sandbox",
		requestedByUserId: "30000000-0000-4000-8000-000000000012",
		sponsoredByUserId: "30000000-0000-4000-8000-000000000012",
		sponsor: {
			bindingId: "30000000-0000-4000-8000-000000000013",
			version: 1,
			kind: "member_connection",
			providerConnectionId: "30000000-0000-4000-8000-000000000014",
			providerConnectionVersion: 1,
			provider: "openai",
			authenticationMode: "native_subscription",
			nativeHarness: "codex-cli",
			allowAutonomous: false,
		},
		modelPolicy: {
			provider: "openai",
			model: "gpt-test",
			maxCalls: 1,
			maxInputTokens: 1_000_000,
			maxOutputTokens: 100_000,
			maxCostMicrousd: 1,
		},
		attempt: 1,
		...overrides,
	};
}

class FakeUnits implements SharedExecutionUnitControl {
	readonly activeUnits = new Set<string>();
	readonly log: string[] = [];
	/** Units that ignore stop, like a native host that never answers SIGTERM. */
	readonly stuck = new Set<string>();
	/** Units that survive even SIGKILL (a process stuck in the kernel). */
	readonly unkillable = new Set<string>();
	/** Running units whose health endpoint does not answer yet (still loading). */
	readonly loading = new Set<string>();
	/** Units whose start fails. */
	readonly failing = new Set<string>();
	async start(unit: string): Promise<void> {
		this.log.push(`start ${unit}`);
		if (this.failing.has(unit)) throw new Error(`${unit} failed`);
		this.activeUnits.add(unit);
	}
	/** What each stop was told to wait at most, by unit. */
	readonly stopWaits = new Map<string, number | undefined>();
	async stop(unit: string, _signal?: AbortSignal, waitMs?: number): Promise<void> {
		this.log.push(`stop ${unit}`);
		this.stopWaits.set(unit, waitMs);
		if (!this.stuck.has(unit)) this.activeUnits.delete(unit);
	}
	async kill(unit: string): Promise<void> {
		this.log.push(`kill ${unit}`);
		if (!this.unkillable.has(unit)) this.activeUnits.delete(unit);
	}
	async active(unit: string): Promise<boolean> {
		return this.activeUnits.has(unit);
	}
	async activeSet(units: readonly string[]): Promise<Set<string>> {
		return new Set(units.filter((unit) => this.activeUnits.has(unit)));
	}
}

interface Fixture {
	backend: SharedExecutionProviderBackend;
	units: FakeUnits;
	rpc: Array<{ name: string; body: Record<string, unknown> }>;
	/** Calls that came through the execution host's entry points (G2-3e), unwrapped into `rpc` as well. */
	hostCalls: Array<{
		entry: string;
		name: string;
		hostId: unknown;
		credential: unknown;
		apikey: string | null;
		authorization: string | null;
	}>;
	deliveries: Array<{ port: number; authorization: string | null; body: Record<string, unknown> }>;
	deliverBodiesCancelled: number;
	stateRoot: string;
	runRoot: string;
	identityRoot: string;
	masterKey: string;
	runtime: LxdNativeCompanyRuntimeConfig;
	reservation: { state: string; reason?: string };
	/** How the fake control plane answers a release: confirmed, an unconfirmed shape, the host call's refusal (42501,
	 * which PostgREST answers 401 to the publishable key), another 4xx (the function missing while the schema cache
	 * reloads), or no answer from the database (an edge 525, as in an outage). */
	release: "released" | "unconfirmed" | "refused" | "missing" | "outage";
	identityState: SharedExecutionIdentityState;
	/** Whether the identity's login is kept by the vault (Stateless Compute step 1). */
	loginInVault: boolean;
	provisioned: number;
	activations: Map<string, string>;
	clock: { now: number };
	/** Runner ids the control plane reports as ended; undefined: a database without the check. */
	endedRunners?: string[];
}

async function fixture(
	options: {
		slotCount?: number;
		maxActiveRuns?: number;
		epoch?: number;
		codingCommand?: { origin: string; token: string };
		companyData?: { origin: string; token: string; caCertificate: string; caSha256: string };
		mountInfoPath?: string;
		warmIdleMs?: number;
		folderSearch?: boolean;
		surfaceFirst?: boolean;
		claudeRuns?: boolean;
		executionHostCredential?: string;
		runnerIdFor?: (runId: string) => string;
		onRpc?: (name: string, body: Record<string, unknown>) => Promise<void> | void;
		onIdentityAuthority?: (runId?: string) => Promise<void> | void;
	} = {},
): Promise<Fixture> {
	const stateRoot = join(await root(), "state");
	const runRoot = join(await root(), "run");
	const identityRoot = join(await root(), "identities");
	const masterKey = token();
	const keySha256 = sha256Hex(Buffer.from(masterKey, "base64url"));
	const epoch = options.epoch ?? 1;
	const volume = join(identityRoot, computeIdentityId);
	await mkdir(volume, { recursive: true, mode: 0o700 });
	await writeFile(
		join(volume, "qorpera-compute-identity.json"),
		JSON.stringify({ schema: "qorpera.compute-identity-volume/v1", compute_identity_id: computeIdentityId }),
		{ mode: 0o600 },
	);
	await writeFile(join(volume, "qorpera-native-provider-master-key"), `${masterKey}\n`, { mode: 0o600 });
	if (epoch > 0) {
		await writeFile(
			join(volume, `qorpera-identity-recovery-${epoch}.json`),
			JSON.stringify({
				schema: "qorpera.compute-identity-recovery/v1",
				companyId,
				computeIdentityId,
				epoch,
				keySha256,
				recoveryId: "30000000-0000-4000-8000-000000000021",
				receiptId: "30000000-0000-4000-8000-000000000022",
				releaseSha256: "a".repeat(64),
			}),
			{ mode: 0o600 },
		);
	}
	const runtime: LxdNativeCompanyRuntimeConfig = {
		mode: "company-path-v1",
		codexPath: "/opt/qorpera-harnesses/native-company/codex",
		binarySha256: "b".repeat(64),
		objectGatewayUrl: "https://objects.example.test",
		objectGatewayToken: token(),
		secretBroker: {
			origin: "https://broker.example.test",
			runtimeToken: token(),
			caCertificate: secretBrokerCa,
			caSha256: sha256Hex(secretBrokerCa),
		},
		network: "qorpera0",
		recoveryVolumePrefix: "phql-a1-recovery-",
		recoveryVolumeSize: "4GiB",
		...(options.codingCommand ? { codingCommand: options.codingCommand } : {}),
		...(options.companyData ? { companyData: options.companyData } : {}),
		...(options.surfaceFirst ? { surfaceFirst: true } : {}),
	};
	const state: Fixture = {
		backend: undefined as unknown as SharedExecutionProviderBackend,
		units: new FakeUnits(),
		rpc: [],
		hostCalls: [],
		deliveries: [],
		deliverBodiesCancelled: 0,
		stateRoot,
		runRoot,
		identityRoot,
		masterKey,
		runtime,
		reservation: { state: "reserved" },
		release: "released",
		identityState: { companyId, computeIdentityId, epoch, blocked: false, keySha256, canInitialize: false },
		loginInVault: false,
		provisioned: 0,
		activations: new Map<string, string>(),
		clock: { now: Date.parse("2026-09-22T12:00:00Z") },
	};
	const config: SharedExecutionProviderConfig = {
		adapterId: "native26-test",
		hostId: "qorpera-exec-test",
		supabaseUrl: "https://project.supabase.test",
		supabasePublishableKey: "publishable-key",
		stateRoot,
		runRoot,
		identityRoot,
		slotCount: options.slotCount ?? 4,
		...(options.maxActiveRuns === undefined ? {} : { maxActiveRuns: options.maxActiveRuns }),
		portBase: 20_000,
		hostUnitPrefix: "qorpera-shared-run-host@",
		runnerUnitPrefix: "qorpera-shared-runner@",
		hostAccountPrefix: "qorpera-shared-host",
		runnerAccountPrefix: "qorpera-shared-runner",
		runnerImage: `localhost/qorpera/sandbox-probe:test@sha256:${"1".repeat(64)}`,
		runnerPodmanPath: "/usr/bin/podman",
		runnerEntrypoint: "/qorpera/bin/run-job",
		runnerVersion: "test",
		codexPath: "/opt/qorpera-harnesses/native-company/codex",
		claudePath: "/usr/local/bin/claude",
		nativeCompanyRuntime: runtime,
		startTimeoutMs: 5000,
		...(options.warmIdleMs === undefined ? {} : { warmIdleMs: options.warmIdleMs }),
		...(options.claudeRuns !== undefined ? { claudeRuns: options.claudeRuns } : {}),
		...(options.folderSearch ? { folderSearch: true } : {}),
		executionHostCredential: options.executionHostCredential ?? hostCredential,
	};
	const fakeFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
		const url = new URL(String(input));
		if (url.pathname.startsWith("/rest/v1/rpc/")) {
			let name = url.pathname.slice("/rest/v1/rpc/".length);
			let body = JSON.parse(String(init?.body)) as Record<string, unknown>;
			if (name === "qorpera_execution_host_call" || name === "qorpera_execution_host_call_long") {
				const headers = new Headers(init?.headers);
				state.hostCalls.push({
					entry: name,
					name: String(body.p_name),
					hostId: body.p_host_id,
					credential: body.p_credential,
					apikey: headers.get("apikey"),
					authorization: headers.get("authorization"),
				});
				name = String(body.p_name);
				body = body.p_args as Record<string, unknown>;
				if (headers.get("apikey") !== "publishable-key" || headers.get("authorization") !== null)
					return new Response("not the publishable key", { status: 401 });
			} else {
				// The service never calls the database but through the execution host's entry points (G2-3e).
				return new Response("a direct database call", { status: 403 });
			}
			state.rpc.push({ name, body });
			await options.onRpc?.(name, body);
			if (name === "qorpera_compute_identity_login_in_vault") return Response.json(state.loginInVault);
			if (name === "qorpera_runtime_ended_runners")
				return state.endedRunners === undefined
					? Response.json({ code: "PGRST202" }, { status: 404 })
					: Response.json((body.p_runner_ids as string[]).filter((id) => state.endedRunners?.includes(id)));
			if (name === "qorpera_provision_execution_runner") {
				// The control plane binds the client runner id to its first activation
				// secret: a second, different secret for the same id is refused.
				const bound = state.activations.get(String(body.p_client_runner_id));
				if (bound !== undefined && bound !== body.p_activation_token_sha256)
					return Response.json({ code: "23505", message: "runner activation is bound" }, { status: 409 });
				state.activations.set(String(body.p_client_runner_id), String(body.p_activation_token_sha256));
				state.provisioned++;
				return Response.json({
					runner_id: options.runnerIdFor ? options.runnerIdFor(String(body.p_run_id)) : runnerId,
					runner_kind: "qorpera_computer",
					provider_adapter: "native26-test",
					status: "provisioned",
					compute_identity_id: computeIdentityId,
					logical_computer_id: null,
					worker_class: "managed_sandbox",
					template_key: "qorpera-member-linux",
					template_version: "v1",
					compute_policy_sha256: "f".repeat(64),
					capabilities: ["agent_turn"],
				});
			}
			if (name === "qorpera_bind_native_identity_credential")
				return Response.json({ allocationId: body.p_allocation_id, holderKind: body.p_holder_kind });
			if (name === "qorpera_reserve_runtime_machine") {
				if (state.reservation.state !== "reserved") return Response.json(state.reservation);
				return Response.json({
					state: "reserved",
					allocationId: body.p_allocation_id,
					instanceSha256: body.p_instance_sha256,
				});
			}
			if (name === "qorpera_release_runtime_machine") {
				if (state.release === "refused")
					return Response.json({ code: "42501", message: "execution host call is refused" }, { status: 401 });
				if (state.release === "missing") return Response.json({ code: "PGRST202" }, { status: 404 });
				if (state.release === "outage") return new Response("<html>origin unreachable</html>", { status: 525 });
				if (state.release === "unconfirmed") return Response.json({ state: "refused" });
				return Response.json({
					state: "released",
					allocationId: body.p_allocation_id,
					instanceSha256: body.p_instance_sha256,
				});
			}
			return new Response("unknown rpc", { status: 404 });
		}
		if (url.hostname === "127.0.0.1") {
			const port = Number(url.port);
			const slot = Math.floor((port - 20_000) / 2);
			const unit =
				port % 2 === 0 ? `qorpera-shared-run-host@${slot}.service` : `qorpera-shared-runner@${slot}.service`;
			if (url.pathname === "/healthz")
				return state.units.activeUnits.has(unit) && !state.units.loading.has(unit)
					? Response.json({ ok: true })
					: new Response("", { status: 503 });
			if (url.pathname === "/v1/assignment" && init?.method === "POST") {
				const headers = new Headers(init.headers);
				state.deliveries.push({
					port,
					authorization: headers.get("authorization"),
					body: JSON.parse(String(init.body)),
				});
				const stream = new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode("accepted"));
					},
					cancel() {
						state.deliverBodiesCancelled++;
					},
				});
				return new Response(stream, { status: 202 });
			}
		}
		return new Response("not found", { status: 404 });
	};
	state.backend = new SharedExecutionProviderBackend(config, {
		fetch: fakeFetch as typeof fetch,
		units: state.units,
		identityAuthority: async (_id, _signal, activeRunId) => {
			await options.onIdentityAuthority?.(activeRunId);
			return state.identityState;
		},
		account: async () => ({ uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 }),
		...(options.mountInfoPath
			? { requireIdentityMount: true, mountInfoPath: options.mountInfoPath }
			: { requireIdentityMount: false }),
		identityOwnerUid: process.getuid?.() ?? 0,
		now: () => state.clock.now,
	});
	return state;
}

function delivery(assignmentToken?: string): CloudRunnerAssignmentDelivery {
	return {
		assignment: {
			assignmentId: "30000000-0000-4000-8000-000000000031",
			claimId: "30000000-0000-4000-8000-000000000032",
			runId,
			jobId: "30000000-0000-4000-8000-000000000003",
			runnerId,
			capabilitySha256: "c".repeat(64),
			expiresAt: "2099-08-21T18:00:00.000Z",
		},
		capability: assignmentToken ?? token(),
		work: work(),
	};
}

/** The live journal, or the newest archived one once the sandbox is terminal. */
async function journal(f: Fixture, acquisitionId = runId): Promise<Record<string, unknown>> {
	try {
		return JSON.parse(await readFile(join(f.stateRoot, "journals", `${acquisitionId}.json`), "utf-8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const archive = join(f.stateRoot, "journals", "archive");
	const names = (await readdir(archive)).filter((name) => name.startsWith(`${acquisitionId}.`)).sort();
	const newest = names.at(-1);
	if (!newest) throw new Error(`no journal for ${acquisitionId}`);
	return JSON.parse(await readFile(join(archive, newest), "utf-8"));
}

async function liveJournalNames(f: Fixture): Promise<string[]> {
	try {
		return (await readdir(join(f.stateRoot, "journals"))).filter((name) => name.endsWith(".json")).sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

describe("shared execution provider backend", () => {
	it("sends the service's own calls through the execution host's entry points with its credential (G2-3e)", async () => {
		const credential = token();
		const f = await fixture({ executionHostCredential: credential });
		const signal = new AbortController().signal;
		const runner = await f.backend.acquire(runId, work(), signal);
		// G2-5: no service key reaches the slot.
		await expect(
			stat(join(f.runRoot, "slots", "0", "credentials", "qorpera-supabase-service-key")),
		).rejects.toMatchObject({ code: "ENOENT" });
		await f.backend.deliver(runner, delivery(token()));
		f.units.activeUnits.delete("qorpera-shared-runner@0.service");
		await f.backend.reconcile();
		expect(await journal(f)).toMatchObject({ physicalState: "stopped", capacityReleased: true });
		const host = { hostId: "qorpera-exec-test", credential, apikey: "publishable-key", authorization: null };
		expect(f.hostCalls).toEqual([
			{ entry: "qorpera_execution_host_call", name: "qorpera_provision_execution_runner", ...host },
			{ entry: "qorpera_execution_host_call", name: "qorpera_reserve_runtime_machine", ...host },
			{ entry: "qorpera_execution_host_call", name: "qorpera_bind_native_identity_credential", ...host },
			{ entry: "qorpera_execution_host_call", name: "qorpera_compute_identity_login_in_vault", ...host },
			{ entry: "qorpera_execution_host_call_long", name: "qorpera_release_runtime_machine", ...host },
		]);
		// Every database call went through an entry point; an identity read names the run it is read for.
		expect(f.rpc.map((call) => call.name)).toEqual(f.hostCalls.map((call) => call.name));
		expect(f.rpc[3]?.body).toEqual({ p_compute_identity_id: computeIdentityId, p_run_id: runId });
	});

	it("refuses an execution host credential that is not 32 base64url bytes (G2-3e)", async () => {
		await expect(fixture({ executionHostCredential: "short" })).rejects.toThrow(
			"Execution host credential is invalid",
		);
		await expect(fixture({ executionHostCredential: "" })).rejects.toThrow("Execution host credential is invalid");
	});

	it("hands the sandbox the coding command gateway when the host is configured for it", async () => {
		const gateway = { origin: "https://coding.example.test:8789", token: token() };
		const f = await fixture({ codingCommand: gateway });
		await f.backend.acquire(runId, work(), new AbortController().signal);
		const slotRun = join(f.runRoot, "slots", "0");
		expect(await readFile(join(slotRun, "credentials", "qorpera-coding-command"), "utf-8")).toBe(
			`${gateway.token}\n`,
		);
		expect((await stat(join(slotRun, "credentials", "qorpera-coding-command"))).mode & 0o077).toBe(0);
		const environment = await readFile(join(slotRun, "native-provider.env"), "utf-8");
		expect(environment).toContain(`QORPERA_CODING_COMMAND_URL=${gateway.origin}\n`);
		expect(environment).not.toContain(gateway.token);
	});

	it("hands the sandbox the company data run door, its token and its CA when the host is configured for it", async () => {
		const door = {
			origin: "https://10.41.0.1:8481",
			token: token(),
			caCertificate: secretBrokerCa,
			caSha256: sha256Hex(secretBrokerCa),
		};
		const f = await fixture({ companyData: door });
		await f.backend.acquire(runId, work(), new AbortController().signal);
		const slotRun = join(f.runRoot, "slots", "0");
		expect(await readFile(join(slotRun, "credentials", "qorpera-company-data"), "utf-8")).toBe(`${door.token}\n`);
		expect(await readFile(join(slotRun, "credentials", "qorpera-company-data-ca"), "utf-8")).toBe(secretBrokerCa);
		for (const name of ["qorpera-company-data", "qorpera-company-data-ca"])
			expect((await stat(join(slotRun, "credentials", name))).mode & 0o077).toBe(0);
		const environment = await readFile(join(slotRun, "native-provider.env"), "utf-8");
		expect(environment).toContain(`QORPERA_COMPANY_DATA_URL=${door.origin}\n`);
		// The CA's path is the unit's own (%d), never the slot's env.
		expect(environment).not.toContain("QORPERA_COMPANY_DATA_CA_FILE");
		expect(environment).not.toContain(door.token);
		// A token another credential of the node holds is refused when the service starts.
		const shared = { origin: "https://coding.example.test:8789", token: token() };
		await expect(fixture({ codingCommand: shared, companyData: { ...door, token: shared.token } })).rejects.toThrow(
			"Company databases require",
		);
	});

	it("gives the native host the node's folder search when it is on: the slot's relay socket, started first", async () => {
		const f = await fixture({ folderSearch: true });
		await f.backend.acquire(runId, work(), new AbortController().signal);
		expect(f.units.log).toEqual([
			"start qorpera-folder-relay@0.socket",
			"start qorpera-shared-run-host@0.service",
			"start qorpera-shared-runner@0.service",
		]);
		const environment = await readFile(join(f.runRoot, "slots", "0", "native-provider.env"), "utf-8");
		expect(environment).toContain("QORPERA_FOLDER_SEARCH_SOCKET=/run/qorpera-folder-relay/0.sock\n");
		// On unless an operator set it off (keyholes S4: search for every run); anything else is refused at start.
		expect(folderSearch({})).toBe(true);
		expect(folderSearch({ QORPERA_SHARED_EXECUTION_FOLDER_SEARCH: "off" })).toBe(false);
		expect(folderSearch({ QORPERA_SHARED_EXECUTION_FOLDER_SEARCH: "on" })).toBe(true);
		expect(() => folderSearch({ QORPERA_SHARED_EXECUTION_FOLDER_SEARCH: "yes" })).toThrow("on or off");
		// A relay that does not start costs the run its search, never the run.
		const broken = await fixture({ folderSearch: true });
		broken.units.failing.add("qorpera-folder-relay@0.socket");
		await expect(broken.backend.acquire(runId, work(), new AbortController().signal)).resolves.toMatchObject({
			runnerId,
		});
		const off = await fixture();
		await off.backend.acquire(runId, work(), new AbortController().signal);
		expect(await readFile(join(off.runRoot, "slots", "0", "native-provider.env"), "utf-8")).not.toContain(
			"QORPERA_FOLDER_SEARCH_SOCKET",
		);
		expect(await readFile(join(off.runRoot, "slots", "0", "native-provider.env"), "utf-8")).not.toContain(
			"QORPERA_SURFACE_FIRST",
		);
	});

	it("forwards QORPERA_SURFACE_FIRST=1 into slot native-provider.env when surfaceFirst is enabled", async () => {
		const f = await fixture({ surfaceFirst: true });
		await f.backend.acquire(runId, work(), new AbortController().signal);
		const environment = await readFile(join(f.runRoot, "slots", "0", "native-provider.env"), "utf-8");
		expect(environment).toContain("QORPERA_SURFACE_FIRST=1\n");
	});

	it("starts a sandbox pair on a free slot, delivers the assignment, and retires the slot when the runner exits", async () => {
		const f = await fixture();
		const signal = new AbortController().signal;
		const runner = await f.backend.acquire(runId, work(), signal);
		expect(runner).toMatchObject({ runnerId, providerAdapter: "native26-test", computeIdentityId });
		expect(f.rpc.map((call) => call.name)).toEqual([
			"qorpera_provision_execution_runner",
			"qorpera_reserve_runtime_machine",
			// G2-3: this run's machine's identity credential, bound as an exec slot once the machine is reserved.
			"qorpera_bind_native_identity_credential",
			// The host's material asks whether the identity's login is in the vault.
			"qorpera_compute_identity_login_in_vault",
		]);
		expect(f.rpc[1]?.body).toMatchObject({
			p_allocation_id: runId,
			p_provider_adapter: "native26-test",
			p_run_id: runId,
			p_runner_id: runnerId,
		});
		expect(f.units.log).toEqual(["start qorpera-shared-run-host@0.service", "start qorpera-shared-runner@0.service"]);
		const slotRun = join(f.runRoot, "slots", "0");
		const credentials = await readdir(join(slotRun, "credentials"));
		expect(credentials.sort()).toEqual([
			"qorpera-cloud-secret-ca",
			"qorpera-cloud-secret-runtime",
			"qorpera-coding-command",
			"qorpera-company-data",
			"qorpera-company-data-ca",
			"qorpera-native-bridge",
			"qorpera-native-identity",
			"qorpera-native-identity-epoch",
			"qorpera-native-identity-token",
			"qorpera-native-object-token",
			"qorpera-native-provider-master-key",
			"qorpera-office-native",
			"qorpera-runner-activation",
			"qorpera-runner-assignment",
		]);
		for (const name of credentials) expect((await stat(join(slotRun, "credentials", name))).mode & 0o077).toBe(0);
		// G2-3: the run's machine's identity credential, bound by its hash only, for the slot's native host.
		const identityToken = (
			await readFile(join(slotRun, "credentials", "qorpera-native-identity-token"), "utf-8")
		).trim();
		expect(identityToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(JSON.parse(await readFile(join(slotRun, "credentials", "qorpera-native-identity"), "utf-8"))).toEqual({
			schema: "qorpera.native-identity-credential/v1",
			compute_identity_id: computeIdentityId,
			credential: identityToken,
			publishable_key: "publishable-key",
		});
		expect(f.rpc[2]?.body).toEqual({
			p_allocation_id: runId,
			p_provider_adapter: "native26-test",
			p_instance_sha256: (f.rpc[1]?.body as { p_instance_sha256: string }).p_instance_sha256,
			p_holder_kind: "exec_slot",
			p_credential_sha256: sha256Hex(identityToken),
		});
		expect(JSON.stringify(f.rpc)).not.toContain(identityToken);
		expect(await journal(f)).toMatchObject({ credentials: { nativeIdentitySha256: sha256Hex(identityToken) } });
		expect((await readFile(join(slotRun, "credentials", "qorpera-native-provider-master-key"), "utf-8")).trim()).toBe(
			f.masterKey,
		);
		expect(
			JSON.parse(await readFile(join(slotRun, "credentials", "qorpera-native-identity-epoch"), "utf-8")),
		).toEqual({
			computeIdentityId,
			companyId,
			epoch: 1,
			keySha256: sha256Hex(Buffer.from(f.masterKey, "base64url")),
		});
		expect(await readFile(join(slotRun, "credentials", "qorpera-office-native"), "utf-8")).toBe("");
		expect(await readFile(join(slotRun, "credentials", "qorpera-coding-command"), "utf-8")).toBe("");
		// Without a run door the two credential sources still exist, empty, and the host offers no data tools.
		expect(await readFile(join(slotRun, "credentials", "qorpera-company-data"), "utf-8")).toBe("");
		expect(await readFile(join(slotRun, "credentials", "qorpera-company-data-ca"), "utf-8")).toBe("");
		const environment = await readFile(join(slotRun, "native-provider.env"), "utf-8");
		expect(environment).not.toContain("QORPERA_COMPANY_DATA_URL");
		expect(environment).toContain("QORPERA_NATIVE_PROVIDER_PORT=20000\n");
		expect(environment).toContain(`QORPERA_NATIVE_PROVIDER_COMPUTE_IDENTITY_ID=${computeIdentityId}\n`);
		expect(environment).toContain(
			`QORPERA_NATIVE_PROVIDER_TEMPORARY_ROOT=${join(f.stateRoot, "slots", "0", "host")}\n`,
		);
		expect(environment).toContain("QORPERA_NATIVE_RUNTIME=company-path-v1\n");
		expect(environment).not.toContain("QORPERA_CODING_COMMAND_URL");
		expect(environment).not.toContain("TOKEN");
		const runnerConfigPath = join(f.stateRoot, "slots", "0", "runner", "config.json");
		expect((await stat(runnerConfigPath)).mode & 0o077).toBe(0);
		const runnerConfig = JSON.parse(await readFile(runnerConfigPath, "utf-8"));
		expect(runnerConfig).toMatchObject({
			schema: "qorpera.ephemeral-runner-service/v1",
			runner_id: runnerId,
			native_bridge_url: "http://127.0.0.1:20000/",
			native_bridge_boundary: "virtual_machine",
			native_identity_credential: identityToken,
			assignment_host: "127.0.0.1",
			assignment_port: 20001,
			max_assignments: 1,
			environment: {},
			authority_state_path: join(f.stateRoot, "slots", "0", "runner", "state", "authority.json"),
			temporary_root: join(f.stateRoot, "slots", "0", "runner", "workspace"),
		});
		// The slot's runner reads what the service wrote.
		expect(parseEphemeralCloudRunnerServiceConfig(runnerConfig)).toMatchObject({
			nativeBridgeUrl: "http://127.0.0.1:20000/",
			nativeIdentityCredential: identityToken,
		});
		expect(await journal(f)).toMatchObject({
			physicalState: "registered",
			slot: 0,
			hostPort: 20000,
			inboxPort: 20001,
			capacityRegistered: true,
		});

		const assignmentToken = (
			await readFile(join(slotRun, "credentials", "qorpera-runner-assignment"), "utf-8")
		).trim();
		const capability = token();
		await f.backend.deliver(runner, delivery(capability));
		expect(f.deliveries).toEqual([
			{
				port: 20001,
				authorization: `Bearer ${assignmentToken}`,
				body: {
					schema: "qorpera.runner-assignment-delivery/v1",
					assignment_id: "30000000-0000-4000-8000-000000000031",
					job_id: "30000000-0000-4000-8000-000000000003",
					capability,
				},
			},
		]);
		expect(await journal(f)).toMatchObject({
			physicalState: "assigned",
			assignmentId: "30000000-0000-4000-8000-000000000031",
		});

		await f.backend.reconcile();
		expect(await journal(f)).toMatchObject({ physicalState: "assigned" });
		expect(f.rpc.filter((call) => call.name === "qorpera_release_runtime_machine")).toHaveLength(0);

		f.units.activeUnits.delete("qorpera-shared-runner@0.service");
		await f.backend.reconcile();
		expect(await journal(f)).toMatchObject({ physicalState: "stopped", stopReason: "idle", capacityReleased: true });
		expect(f.units.log.slice(2)).toEqual([
			"stop qorpera-shared-runner@0.service",
			"stop qorpera-shared-run-host@0.service",
		]);
		expect(f.rpc.filter((call) => call.name === "qorpera_release_runtime_machine")).toHaveLength(1);
		await expect(stat(slotRun)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readdir(join(f.stateRoot, "slots", "0", "host"))).toEqual([]);
		// The runner's configuration, with its run's identity credential, goes with the runner.
		await expect(stat(runnerConfigPath)).rejects.toMatchObject({ code: "ENOENT" });
		await f.backend.reconcile();
		expect(f.rpc.filter((call) => call.name === "qorpera_release_runtime_machine")).toHaveLength(1);
		expect(await liveJournalNames(f)).toEqual([]);
	});

	it("replays an acquisition without provisioning again and refuses foreign work on the same id", async () => {
		const f = await fixture();
		const signal = new AbortController().signal;
		const first = await f.backend.acquire(runId, work(), signal);
		const second = await f.backend.acquire(runId, work(), signal);
		expect(second).toEqual(first);
		expect(f.provisioned).toBe(1);
		expect(f.units.log).toHaveLength(2);
		await expect(
			f.backend.acquire(runId, work({ jobId: "30000000-0000-4000-8000-000000000099" }), signal),
		).rejects.toThrow("bound to another immutable work request");
	});

	it("defers a run when every slot is busy and reuses a retired slot with fresh credentials", async () => {
		const f = await fixture({ slotCount: 1 });
		const signal = new AbortController().signal;
		await f.backend.acquire(runId, work(), signal);
		const firstAssignment = await readFile(
			join(f.runRoot, "slots", "0", "credentials", "qorpera-runner-assignment"),
			"utf-8",
		);
		const otherRun = "30000000-0000-4000-8000-000000000041";
		const error = await f.backend
			.acquire(otherRun, work({ runId: otherRun, sourceId: otherRun }), signal)
			.catch((value) => value);
		expect(error).toBeInstanceOf(SharedExecutionAdmissionRefused);
		expect(error).toMatchObject({
			category: "admission_refused",
			state: "deferred",
			reason: "SANDBOX_CAPACITY_EXHAUSTED",
		});
		expect(f.provisioned).toBe(1);
		await f.backend.stop({ ...(await f.backend.acquire(runId, work(), signal)) }, "revoked");
		expect(await journal(f)).toMatchObject({
			physicalState: "stopped",
			stopReason: "revoked",
			capacityReleased: true,
		});
		await f.backend.acquire(otherRun, work({ runId: otherRun, sourceId: otherRun }), signal);
		expect(await journal(f, otherRun)).toMatchObject({ physicalState: "registered", slot: 0 });
		const secondAssignment = await readFile(
			join(f.runRoot, "slots", "0", "credentials", "qorpera-runner-assignment"),
			"utf-8",
		);
		expect(secondAssignment).not.toBe(firstAssignment);
	});

	it("surfaces a company ceiling refusal as an admission refusal without starting units", async () => {
		const f = await fixture();
		f.reservation = { state: "refused", reason: "MACHINE_CAPACITY_EXHAUSTED" };
		const error = await f.backend.acquire(runId, work(), new AbortController().signal).catch((value) => value);
		expect(error).toMatchObject({
			category: "admission_refused",
			state: "refused",
			reason: "MACHINE_CAPACITY_EXHAUSTED",
		});
		expect(f.units.log.filter((entry) => entry.startsWith("start "))).toEqual([]);
		expect(await journal(f)).toMatchObject({ physicalState: "stopped", stopReason: "delivery_failed" });
		expect(f.rpc.filter((call) => call.name === "qorpera_release_runtime_machine")).toHaveLength(0);
	});

	it("refuses an identity whose key or recovery generation differs from cloud authority and releases the reservation", async () => {
		const f = await fixture();
		f.identityState = { ...f.identityState, keySha256: "d".repeat(64) };
		await expect(f.backend.acquire(runId, work(), new AbortController().signal)).rejects.toThrow(
			"Local identity key differs from cloud recovery history",
		);
		expect(f.units.log.filter((entry) => entry.startsWith("start "))).toEqual([]);
		expect(f.rpc.filter((call) => call.name === "qorpera_release_runtime_machine")).toHaveLength(1);
		expect(await journal(f)).toMatchObject({ physicalState: "stopped", capacityReleased: true });
		await expect(stat(join(f.runRoot, "slots", "0"))).rejects.toMatchObject({ code: "ENOENT" });

		const g = await fixture({ epoch: 2 });
		await rm(join(g.identityRoot, computeIdentityId, "qorpera-identity-recovery-2.json"));
		await expect(g.backend.acquire(runId, work(), new AbortController().signal)).rejects.toThrow();
		expect(g.units.log.filter((entry) => entry.startsWith("start "))).toEqual([]);
	});

	it("keeps concurrent runs on distinct slots and ports and derives a new acquisition for a later attempt", async () => {
		const f = await fixture();
		const signal = new AbortController().signal;
		const otherRun = "30000000-0000-4000-8000-000000000051";
		await f.backend.acquire(runId, work(), signal);
		const firstMachine = ((await journal(f, runId)) as { instanceSha256: string }).instanceSha256;
		await f.backend.acquire(otherRun, work({ runId: otherRun, sourceId: otherRun }), signal);
		expect(await journal(f, otherRun)).toMatchObject({ slot: 1, hostPort: 20002, inboxPort: 20003 });
		expect(f.units.activeUnits).toEqual(
			new Set([
				"qorpera-shared-run-host@0.service",
				"qorpera-shared-runner@0.service",
				"qorpera-shared-run-host@1.service",
				"qorpera-shared-runner@1.service",
			]),
		);
		const retry = sharedExecutionAcquisitionId(runId, 2);
		expect(retry).not.toBe(runId);
		const retiring = await f.backend.acquire(runId, work({ attempt: 2 }), signal).catch((value) => value);
		expect(retiring).toBeInstanceOf(ProviderAdmissionRefused);
		expect(retiring).toMatchObject({ state: "deferred", reason: "SANDBOX_RETIRING" });
		f.units.activeUnits.delete("qorpera-shared-runner@0.service");
		await f.backend.reconcile();
		await f.backend.acquire(runId, work({ attempt: 2 }), signal);
		expect(await journal(f, retry)).toMatchObject({ physicalState: "registered", attempt: 2, slot: 0 });
		// Same slot, new attempt: its own machine key (the first attempt's stays taken by its allocation).
		expect(((await journal(f, retry)) as { instanceSha256: string }).instanceSha256).not.toBe(firstMachine);
	});

	it("admits a run a Claude login pays for", async () => {
		const f = await fixture();
		const sponsor = { ...work().sponsor, provider: "anthropic", nativeHarness: "claude-code" };
		const modelPolicy = { ...work().modelPolicy, provider: "anthropic", model: "claude-opus-5-6" };
		await f.backend.acquire(runId, work({ sponsor, modelPolicy }), new AbortController().signal);
		expect(await liveJournalNames(f)).toHaveLength(1);
	});

	it("leaves a Claude run to another host when this one lacks a part of the Claude Code box", async () => {
		const f = await fixture({ claudeRuns: false });
		const signal = new AbortController().signal;
		const sponsor = { ...work().sponsor, provider: "anthropic", nativeHarness: "claude-code" };
		const modelPolicy = { ...work().modelPolicy, provider: "anthropic", model: "claude-opus-5-6" };
		const refused = await f.backend.acquire(runId, work({ sponsor, modelPolicy }), signal).catch((value) => value);
		expect(refused).toMatchObject({ state: "deferred", reason: "NODE_NOT_PREFERRED" });
		expect(f.provisioned).toBe(0);
		await f.backend.acquire(runId, work(), signal);
		expect(await liveJournalNames(f)).toHaveLength(1);
	});

	it("refuses work outside the governed native runtime", async () => {
		const f = await fixture();
		const signal = new AbortController().signal;
		const review = await f.backend
			.acquire(runId, work({ jobType: "proposal_review" }), signal)
			.catch((value) => value);
		expect(review).toBeInstanceOf(ProviderAdmissionRefused);
		expect(review).toMatchObject({ category: "admission_refused", state: "deferred", reason: "NODE_NOT_PREFERRED" });
		for (const payer of [
			{ provider: "openai", nativeHarness: "claude-code" },
			{ provider: "anthropic", nativeHarness: "codex-cli" },
			{ provider: "google", nativeHarness: "codex-cli" },
		]) {
			const modelPolicy = { ...work().modelPolicy, provider: payer.provider };
			const harness = await f.backend
				.acquire(runId, work({ sponsor: { ...work().sponsor, ...payer }, modelPolicy }), signal)
				.catch((value) => value);
			expect(harness).toMatchObject({
				category: "admission_refused",
				state: "deferred",
				reason: "NODE_NOT_PREFERRED",
			});
		}
		expect(f.provisioned).toBe(0);
		expect(await liveJournalNames(f)).toEqual([]);
	});

	it("fails a same-attempt retry fast after its sandbox was retired, without a sandbox or a reservation", async () => {
		const f = await fixture();
		const signal = new AbortController().signal;
		await f.backend.acquire(runId, work(), signal);
		f.units.activeUnits.delete("qorpera-shared-runner@0.service");
		await f.backend.reconcile();
		expect(await journal(f)).toMatchObject({ physicalState: "stopped" });
		await expect(f.backend.acquire(runId, work(), signal)).rejects.toThrow(
			"cannot be replayed after its sandbox retired",
		);
		expect(f.provisioned).toBe(1);
		expect(await liveJournalNames(f)).toEqual([]);
		expect(f.rpc.filter((call) => call.name === "qorpera_reserve_runtime_machine")).toHaveLength(1);
		expect(f.rpc.filter((call) => call.name === "qorpera_release_runtime_machine")).toHaveLength(1);
		expect(f.units.log.filter((entry) => entry.startsWith("start"))).toHaveLength(2);
	});

	it("defers a retry while the same acquisition is still retiring", async () => {
		const f = await fixture();
		const signal = new AbortController().signal;
		await f.backend.acquire(runId, work(), signal);
		f.units.stuck.add("qorpera-shared-run-host@0.service");
		f.units.unkillable.add("qorpera-shared-run-host@0.service");
		f.units.activeUnits.delete("qorpera-shared-runner@0.service");
		await expect(f.backend.reconcile()).rejects.toThrow("quarantined");
		expect(f.units.log).toContain("kill qorpera-shared-run-host@0.service");
		expect(await journal(f)).toMatchObject({ physicalState: "stopping", retireAttempts: 1 });
		const retry = await f.backend.acquire(runId, work(), signal).catch((value) => value);
		expect(retry).toMatchObject({ category: "admission_refused", state: "deferred", reason: "SANDBOX_RETIRING" });
		expect(f.provisioned).toBe(1);
	});

	it("defers a run whose identity volume is not attached yet, before any runner row or unit", async () => {
		const mountInfo = join(await root(), "mountinfo");
		await writeFile(mountInfo, "22 1 0:21 / / rw,relatime shared:1 - ext4 /dev/sda1 rw\n");
		const f = await fixture({ mountInfoPath: mountInfo });
		const refused = await f.backend.acquire(runId, work(), new AbortController().signal).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(refused).toBeInstanceOf(ProviderAdmissionRefused);
		expect(refused).toMatchObject({ reason: "NODE_IDENTITY_ELSEWHERE" });
		// Only the question whether the login is kept by the vault (it is not) comes before.
		expect(f.rpc.map((call) => call.name)).toEqual(["qorpera_compute_identity_login_in_vault"]);
		expect(f.units.log).toEqual([]);
		// The wait is bounded: after two minutes the start fails like any other, visibly.
		f.clock.now += 60_000;
		await expect(f.backend.acquire(runId, work(), new AbortController().signal)).rejects.toBeInstanceOf(
			ProviderAdmissionRefused,
		);
		f.clock.now += 60_000;
		const expired = await f.backend.acquire(runId, work(), new AbortController().signal).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(expired).toBeInstanceOf(Error);
		expect(expired).not.toBeInstanceOf(ProviderAdmissionRefused);
		expect(String(expired)).toContain("not attached to this execution host in time");
		expect(f.rpc.every((call) => call.name === "qorpera_compute_identity_login_in_vault")).toBe(true);
		const volume = join(f.identityRoot, computeIdentityId).replaceAll(" ", "\\040");
		await writeFile(mountInfo, `22 1 0:21 / / rw - ext4 /dev/sda1 rw\n90 22 0:50 / ${volume} rw - virtiofs id rw\n`);
		await expect(f.backend.acquire(runId, work(), new AbortController().signal)).resolves.toMatchObject({ runnerId });
	});

	it("starts the runner while the host is still loading and returns only once both answer", async () => {
		const f = await fixture();
		f.units.loading.add("qorpera-shared-run-host@0.service");
		let acquired = false;
		const acquisition = f.backend.acquire(runId, work(), new AbortController().signal).then((runner) => {
			acquired = true;
			return runner;
		});
		while (!f.units.log.includes("start qorpera-shared-runner@0.service")) await delay(5);
		await delay(60);
		expect(acquired).toBe(false);
		expect(f.deliveries).toHaveLength(0);
		f.units.loading.delete("qorpera-shared-run-host@0.service");
		await expect(acquisition).resolves.toMatchObject({ runnerId });
	});

	it("restarts the units when a journal left in 'starting' is replayed after a restart", async () => {
		const f = await fixture();
		const signal = new AbortController().signal;
		await f.backend.acquire(runId, work(), signal);
		// Simulate a process death after the journal was written but before the units came up.
		const path = join(f.stateRoot, "journals", `${runId}.json`);
		const current = JSON.parse(await readFile(path, "utf-8"));
		await writeFile(path, JSON.stringify({ ...current, physicalState: "starting" }));
		f.units.activeUnits.clear();
		f.units.log.length = 0;
		await f.backend.acquire(runId, work(), signal);
		expect(f.units.log).toEqual(["start qorpera-shared-run-host@0.service", "start qorpera-shared-runner@0.service"]);
		expect(await journal(f)).toMatchObject({ physicalState: "registered" });
		expect(f.provisioned).toBe(1);
	});

	it.each([
		// The host call refuses the release (42501): the host may release only its own run's allocation, so none was made.
		["refused", "refused", 1],
		// Any other answer (3 Nov 2026) leaves the reservation owed, which may have committed: a 4xx that is not the
		// host call's refusal, or a database that does not answer.
		["missing", "missing", 2],
		["unanswered", "outage", 2],
	] as const)(
		"retires a sandbox stuck in 'reserving' after ten minutes and releases a reservation whose reply was lost (release %s)",
		async (_label, release, calls) => {
			const f = await fixture();
			const path = join(f.stateRoot, "journals", `${runId}.json`);
			await mkdir(join(f.stateRoot, "journals"), { recursive: true });
			await writeFile(
				path,
				JSON.stringify({
					schema: "qorpera.shared-execution-journal/v1",
					acquisitionId: runId,
					runId,
					attempt: 1,
					workSha256: "a".repeat(64),
					jobType: "agent_turn",
					profileId: companyId,
					computeIdentityId,
					slot: 2,
					hostPort: 20004,
					inboxPort: 20005,
					instanceSha256: "b".repeat(64),
					runner: {
						runnerId,
						workerClass: "managed_sandbox",
						providerAdapter: "native26-test",
						capabilities: ["agent_turn"],
						templateKey: "qorpera-member-linux",
						templateVersion: "v1",
						policySha256: "f".repeat(64),
						computeIdentityId,
					},
					physicalState: "reserving",
					credentials: {
						activationSha256: "c".repeat(64),
						assignmentSha256: "d".repeat(64),
						nativeBridgeSha256: "e".repeat(64),
					},
					capacityRequested: true,
					createdAt: new Date(f.clock.now).toISOString(),
					updatedAt: new Date(f.clock.now).toISOString(),
				}),
			);
			await f.backend.reconcile();
			expect(await journal(f)).toMatchObject({ physicalState: "reserving" });
			f.clock.now += 11 * 60_000;
			f.release = release;
			if (release !== "refused") {
				// Not archived as released: the sandbox stays retiring, and the next pass asks again.
				await expect(f.backend.reconcile()).rejects.toThrow(
					`Runner provisioning failed (${release === "missing" ? 404 : 525})`,
				);
				expect(await journal(f)).toMatchObject({ physicalState: "stopping", retireAttempts: 1 });
				expect(await journal(f)).not.toHaveProperty("capacityReleased");
				f.release = "released";
			}
			await f.backend.reconcile();
			expect(await journal(f)).toMatchObject({
				physicalState: "stopped",
				stopReason: "delivery_failed",
				capacityReleased: true,
			});
			expect(f.rpc.filter((call) => call.name === "qorpera_release_runtime_machine")).toHaveLength(calls);
			expect(await liveJournalNames(f)).toEqual([]);
		},
	);

	it("retires a sandbox whose runner still waits two minutes after its job ended", async () => {
		// 29 Sep 2026 (company deletion): an unknown assign or delivery keeps the runner up for a
		// replay, but an ended job is never replayed; the runner waited on its inbox forever.
		const f = await fixture();
		const signal = new AbortController().signal;
		await f.backend.acquire(runId, work(), signal);
		f.endedRunners = [];
		const asked = () => f.rpc.filter((call) => call.name === "qorpera_runtime_ended_runners");
		await f.backend.reconcile(signal);
		expect(asked()).toHaveLength(0);
		// Waiting two minutes, its job going on: asked, and the sandbox stays; asked again only a minute later.
		f.clock.now += 2 * 60_000 + 1_000;
		await f.backend.reconcile(signal);
		await f.backend.reconcile(signal);
		expect(asked().map((call) => call.body)).toEqual([{ p_runner_ids: [runnerId] }]);
		expect(await journal(f)).toMatchObject({ physicalState: "registered" });
		// Its job ended: the next check retires the sandbox and releases its allocation.
		f.endedRunners = [runnerId];
		f.clock.now += 60_000;
		await f.backend.reconcile(signal);
		expect(await journal(f)).toMatchObject({ physicalState: "stopped" });
		expect(f.units.log).toContain("stop qorpera-shared-runner@0.service");
		expect(f.rpc.filter((call) => call.name === "qorpera_release_runtime_machine")).toHaveLength(1);
	});

	it("keeps waiting sandboxes when the database has no ended-runner check yet", async () => {
		const f = await fixture();
		const signal = new AbortController().signal;
		await f.backend.acquire(runId, work(), signal);
		f.clock.now += 10 * 60_000;
		await f.backend.reconcile(signal);
		expect(f.rpc.filter((call) => call.name === "qorpera_runtime_ended_runners")).toHaveLength(1);
		expect(await journal(f)).toMatchObject({ physicalState: "registered" });
	});

	it("gives a sandbox up as lost after repeated unconfirmed releases, keeping the reason in the archive", async () => {
		const f = await fixture();
		const signal = new AbortController().signal;
		await f.backend.acquire(runId, work(), signal);
		f.units.activeUnits.delete("qorpera-shared-runner@0.service");
		f.release = "unconfirmed";
		for (let attempt = 1; attempt < 12; attempt++) {
			await expect(f.backend.reconcile()).rejects.toThrow("release was not confirmed");
			expect(await journal(f)).toMatchObject({ physicalState: "stopping", retireAttempts: attempt });
		}
		await f.backend.reconcile();
		const lost = await journal(f);
		expect(lost).toMatchObject({ physicalState: "lost", retireAttempts: 12 });
		expect(String(lost.stopReason)).toContain("release was not confirmed");
		expect(lost).toMatchObject({ capacityRegistered: true });
		expect(lost.capacityReleased).not.toBe(true);
		expect(await liveJournalNames(f)).toEqual([]);
		// The slot is clean and returns to service; the allocation stays owed until confirmed.
		f.release = "released";
		const releasesBefore = f.rpc.filter((call) => call.name === "qorpera_release_runtime_machine").length;
		await f.backend.reconcile();
		expect(f.rpc.filter((call) => call.name === "qorpera_release_runtime_machine")).toHaveLength(releasesBefore + 1);
		expect(await journal(f)).toMatchObject({ physicalState: "lost", capacityReleased: true });
		const otherRun = "30000000-0000-4000-8000-000000000042";
		await f.backend.acquire(otherRun, work({ runId: otherRun, sourceId: otherRun }), signal);
		expect(await journal(f, otherRun)).toMatchObject({ physicalState: "registered", slot: 0 });
	});

	it("kills a unit that ignores stop and quarantines the slot while anything still runs in it", async () => {
		const f = await fixture();
		const signal = new AbortController().signal;
		const runner = await f.backend.acquire(runId, work(), signal);
		f.units.stuck.add("qorpera-shared-run-host@0.service");
		f.units.log.length = 0;
		await f.backend.stop(runner, "revoked");
		// A revoked run's host may be in the middle of something: it keeps the full wait, and is killed only after that.
		expect(f.units.log).toEqual([
			"stop qorpera-shared-runner@0.service",
			"stop qorpera-shared-run-host@0.service",
			"kill qorpera-shared-run-host@0.service",
		]);
		expect(f.units.stopWaits.get("qorpera-shared-run-host@0.service")).toBeUndefined();
		expect(await journal(f)).toMatchObject({ physicalState: "stopped", capacityReleased: true });
	});

	it("gives a host whose runner unit exited a moment, then kills it, so the slot is soon free", async () => {
		const f = await fixture();
		const signal = new AbortController().signal;
		await f.backend.acquire(runId, work(), signal);
		f.units.stuck.add("qorpera-shared-run-host@0.service");
		f.units.activeUnits.delete("qorpera-shared-runner@0.service");
		f.units.log.length = 0;
		await f.backend.reconcile();
		expect(f.units.log).toEqual([
			"stop qorpera-shared-runner@0.service",
			"stop qorpera-shared-run-host@0.service",
			"kill qorpera-shared-run-host@0.service",
		]);
		// Not the 15 s every other stop may wait, nor the unit's own 10 s TimeoutStopSec.
		expect(f.units.stopWaits.get("qorpera-shared-run-host@0.service")).toBe(1_000);
		expect(f.units.stopWaits.get("qorpera-shared-runner@0.service")).toBeUndefined();
		expect(await journal(f)).toMatchObject({ physicalState: "stopped", stopReason: "idle", capacityReleased: true });
		const otherRun = "30000000-0000-4000-8000-000000000062";
		await f.backend.acquire(otherRun, work({ runId: otherRun, sourceId: otherRun }), signal);
		expect(await journal(f, otherRun)).toMatchObject({ physicalState: "registered", slot: 0 });
	});

	it("reads unit states strictly", () => {
		expect(parseUnitStates(["a", "b", "c"], "active\ninactive\nactivating\n")).toEqual(new Set(["a", "c"]));
		expect(parseUnitStates(["a", "b"], "reloading\nfailed\n")).toEqual(new Set(["a"]));
		expect(() => parseUnitStates(["a", "b"], "active\n")).toThrow("Unit state is unavailable");
		expect(() => parseUnitStates(["a"], "")).toThrow("Unit state is unavailable");
	});

	it("moves a terminal journal left in the live directory into the archive", async () => {
		const f = await fixture();
		const signal = new AbortController().signal;
		await f.backend.acquire(runId, work(), signal);
		f.units.activeUnits.delete("qorpera-shared-runner@0.service");
		await f.backend.reconcile();
		const archived = await journal(f);
		// An older service wrote terminal journals in place; simulate one.
		await writeFile(join(f.stateRoot, "journals", `${runId}.json`), JSON.stringify(archived));
		expect(await liveJournalNames(f)).toEqual([`${runId}.json`]);
		await f.backend.reconcile();
		expect(await liveJournalNames(f)).toEqual([]);
		expect(f.rpc.filter((call) => call.name === "qorpera_release_runtime_machine")).toHaveLength(1);
	});

	it("starts a vault login's sandbox without any volume, key or epoch file", async () => {
		const mountInfo = join(await root(), "mountinfo");
		await writeFile(mountInfo, "22 1 0:21 / / rw,relatime shared:1 - ext4 /dev/sda1 rw\n");
		const f = await fixture({ mountInfoPath: mountInfo });
		f.loginInVault = true;
		await expect(f.backend.acquire(runId, work(), new AbortController().signal)).resolves.toMatchObject({ runnerId });
		const credentials = join(f.runRoot, "slots", "0", "credentials");
		expect(await readFile(join(credentials, "qorpera-native-provider-master-key"), "utf8")).toBe("");
		expect(await readFile(join(credentials, "qorpera-native-identity-epoch"), "utf8")).toBe("");
		expect(await readFile(join(f.runRoot, "slots", "0", "native-provider.env"), "utf8")).toContain(
			"QORPERA_NATIVE_LOGIN_CUSTODY=vault",
		);
		expect(f.rpc.filter((call) => call.name === "qorpera_compute_identity_login_in_vault")).toHaveLength(1);
	});

	it("does not hold the service lock while units are stopping", async () => {
		const f = await fixture();
		const signal = new AbortController().signal;
		const runner = await f.backend.acquire(runId, work(), signal);
		let releaseStop: () => void = () => undefined;
		const blocked = new Promise<void>((resolveStop) => {
			releaseStop = resolveStop;
		});
		const slowStop = f.units.stop.bind(f.units);
		f.units.stop = async (unit: string) => {
			await blocked;
			await slowStop(unit);
		};
		const stopping = f.backend.stop(runner, "revoked");
		await new Promise((resolveTick) => setTimeout(resolveTick, 20));
		const otherRun = "30000000-0000-4000-8000-000000000061";
		const started = await Promise.race([
			f.backend.acquire(otherRun, work({ runId: otherRun, sourceId: otherRun }), signal).then(() => "acquired"),
			new Promise<string>((resolveWait) => setTimeout(() => resolveWait("blocked"), 500)),
		]);
		expect(started).toBe("acquired");
		releaseStop();
		await stopping;
		expect(await journal(f)).toMatchObject({ physicalState: "stopped", stopReason: "revoked" });
	});

	it("acquires distinct slots in parallel without holding the service lock across RPCs or material writes", async () => {
		const f = await fixture({ slotCount: 4 });
		const signal = new AbortController().signal;
		const stateRoot = join(await root(), "state");
		const runRoot = join(await root(), "run");
		const identityRoot = f.identityRoot;
		const units = new FakeUnits();
		let inFlightProvisions = 0;
		let maxConcurrentProvisions = 0;
		let allFourProvisioning: () => void = () => undefined;
		const fourEntered = new Promise<void>((resolveWait) => {
			allFourProvisioning = resolveWait;
		});
		let releaseProvisions: () => void = () => undefined;
		const gateProvisions = new Promise<void>((resolveWait) => {
			releaseProvisions = resolveWait;
		});
		let runnerSeq = 0;
		const gatedFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
			const url = new URL(String(input));
			if (url.pathname.startsWith("/rest/v1/rpc/")) {
				const outer = JSON.parse(String(init?.body)) as { p_name: string; p_args: Record<string, unknown> };
				const name = outer.p_name;
				const body = outer.p_args;
				if (name === "qorpera_compute_identity_login_in_vault") return Response.json(false);
				if (name === "qorpera_provision_execution_runner") {
					inFlightProvisions++;
					maxConcurrentProvisions = Math.max(maxConcurrentProvisions, inFlightProvisions);
					if (inFlightProvisions === 4) allFourProvisioning();
					await gateProvisions;
					inFlightProvisions--;
					return Response.json({
						runner_id: `30000000-0000-4000-8009-${String(++runnerSeq).padStart(12, "0")}`,
						runner_kind: "qorpera_computer",
						provider_adapter: "native26-test",
						status: "provisioned",
						compute_identity_id: computeIdentityId,
						logical_computer_id: null,
						worker_class: "managed_sandbox",
						template_key: "qorpera-member-linux",
						template_version: "v1",
						compute_policy_sha256: "f".repeat(64),
						capabilities: ["agent_turn"],
					});
				}
				if (name === "qorpera_reserve_runtime_machine")
					return Response.json({
						state: "reserved",
						allocationId: body.p_allocation_id,
						instanceSha256: body.p_instance_sha256,
					});
				if (name === "qorpera_bind_native_identity_credential")
					return Response.json({ allocationId: body.p_allocation_id, holderKind: body.p_holder_kind });
				if (name === "qorpera_release_runtime_machine")
					return Response.json({
						state: "released",
						allocationId: body.p_allocation_id,
						instanceSha256: body.p_instance_sha256,
					});
			}
			if (url.hostname === "127.0.0.1" && url.pathname === "/healthz") return Response.json({ ok: true });
			return new Response("not found", { status: 404 });
		};
		const backend = new SharedExecutionProviderBackend(
			{
				adapterId: "native26-test",
				hostId: "qorpera-exec-test",
				supabaseUrl: "https://project.supabase.test",
				supabasePublishableKey: "publishable-key",
				executionHostCredential: hostCredential,
				stateRoot,
				runRoot,
				identityRoot,
				slotCount: 4,
				portBase: 20_000,
				hostUnitPrefix: "qorpera-shared-run-host@",
				runnerUnitPrefix: "qorpera-shared-runner@",
				hostAccountPrefix: "qorpera-shared-host",
				runnerAccountPrefix: "qorpera-shared-runner",
				runnerImage: `localhost/qorpera/sandbox-probe:test@sha256:${"1".repeat(64)}`,
				runnerPodmanPath: "/usr/bin/podman",
				runnerEntrypoint: "/qorpera/bin/run-job",
				runnerVersion: "test",
				codexPath: "/opt/qorpera-harnesses/native-company/codex",
				claudePath: "/usr/local/bin/claude",
				nativeCompanyRuntime: f.runtime,
				startTimeoutMs: 5000,
			},
			{
				fetch: gatedFetch as typeof fetch,
				units,
				identityAuthority: async () => f.identityState,
				account: async () => ({ uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 }),
				requireIdentityMount: false,
				identityOwnerUid: process.getuid?.() ?? 0,
			},
		);
		const runIds = [1, 2, 3, 4].map((n) => `30000000-0000-4000-8000-00000000010${n}`);
		const fifthRun = "30000000-0000-4000-8000-000000000105";
		const acquires = runIds.map((id) => backend.acquire(id, work({ runId: id, sourceId: id }), signal));
		await Promise.race([
			fourEntered,
			delay(2000).then(() => {
				throw new Error(`Expected 4 concurrent provisions, saw max=${maxConcurrentProvisions}`);
			}),
		]);
		expect(maxConcurrentProvisions).toBe(4);
		const fifthError = await backend
			.acquire(fifthRun, work({ runId: fifthRun, sourceId: fifthRun }), signal)
			.catch((error) => error);
		expect(fifthError).toBeInstanceOf(ProviderAdmissionRefused);
		expect(fifthError).toMatchObject({ reason: "SANDBOX_CAPACITY_EXHAUSTED" });
		await backend.reconcile(signal);
		releaseProvisions();
		const runners = await Promise.all(acquires);
		expect(runners).toHaveLength(4);
		const slots = new Set<number>();
		for (const id of runIds) {
			const record = JSON.parse(await readFile(join(stateRoot, "journals", `${id}.json`), "utf-8")) as {
				slot: number;
				physicalState: string;
			};
			expect(record.physicalState).toBe("registered");
			slots.add(record.slot);
		}
		expect(slots).toEqual(new Set([0, 1, 2, 3]));
	});
});

describe("warm conversations", () => {
	const secondRun = "30000000-0000-4000-8000-000000000021";
	const hostUnit = (slot: number) => `qorpera-shared-run-host@${slot}.service`;
	const runnerUnit = (slot: number) => `qorpera-shared-runner@${slot}.service`;

	async function finishRun(f: Fixture, slot = 0): Promise<void> {
		f.units.activeUnits.delete(runnerUnit(slot));
		await f.backend.reconcile();
	}

	it("parks the host of an attended run and serves the conversation's next run with it", async () => {
		const f = await fixture({ warmIdleMs: 300_000 });
		const signal = new AbortController().signal;
		await f.backend.acquire(runId, work(), signal);
		const environment = await readFile(join(f.runRoot, "slots", "0", "native-provider.env"), "utf-8");
		expect(environment).toContain("QORPERA_NATIVE_WARM_IDLE_MS=300000\n");
		const bridge = await readFile(join(f.runRoot, "slots", "0", "credentials", "qorpera-native-bridge"), "utf-8");
		// The host keeps its opened capsule in its own scratch between runs.
		const kept = join(f.stateRoot, "slots", "0", "host", "kept-capsule-root");
		await writeFile(kept, "kept");
		await finishRun(f);
		expect(f.units.activeUnits.has(hostUnit(0))).toBe(true);
		expect(f.rpc.map((call) => call.name)).toContain("qorpera_release_runtime_machine");
		f.units.log.length = 0;
		await f.backend.acquire(secondRun, work({ runId: secondRun, sourceId: secondRun }), signal);
		// Only the new run's runner starts; the host, its bridge and its scratch are the parked ones.
		expect(f.units.log).toEqual([`start ${runnerUnit(0)}`]);
		expect(await readFile(join(f.runRoot, "slots", "0", "credentials", "qorpera-native-bridge"), "utf-8")).toBe(
			bridge,
		);
		expect(await readFile(kept, "utf-8")).toBe("kept");
		// G2-3: the next run is a new machine with its own identity credential, bound to its allocation and handed to
		// the parked host through the new runner's configuration (the host's systemd credentials are the first run's).
		const credentials = join(f.runRoot, "slots", "0", "credentials");
		const identityToken = (await readFile(join(credentials, "qorpera-native-identity-token"), "utf-8")).trim();
		const binds = f.rpc.filter((call) => call.name === "qorpera_bind_native_identity_credential");
		expect(binds.map((call) => call.body.p_allocation_id)).toEqual([runId, secondRun]);
		expect(binds[0]?.body.p_credential_sha256).not.toBe(binds[1]?.body.p_credential_sha256);
		expect(binds[1]?.body.p_credential_sha256).toBe(sha256Hex(identityToken));
		const runnerConfig = JSON.parse(
			await readFile(join(f.stateRoot, "slots", "0", "runner", "config.json"), "utf-8"),
		);
		expect(runnerConfig.native_identity_credential).toBe(identityToken);
		expect(parseEphemeralCloudRunnerServiceConfig(runnerConfig).nativeIdentityCredential).toBe(identityToken);
		expect(JSON.parse(await readFile(join(credentials, "qorpera-native-identity"), "utf-8")).credential).toBe(
			identityToken,
		);
	});

	it("never gives a parked host to another conversation, and parks nothing for unattended work", async () => {
		const f = await fixture({ warmIdleMs: 300_000 });
		const signal = new AbortController().signal;
		await f.backend.acquire(runId, work(), signal);
		await finishRun(f);
		f.units.log.length = 0;
		await f.backend.acquire(
			secondRun,
			work({ runId: secondRun, sourceId: secondRun, sessionId: "30000000-0000-4000-8000-000000000022" }),
			signal,
		);
		expect(f.units.log).toEqual([`start ${hostUnit(1)}`, `start ${runnerUnit(1)}`]);
		const cold = await fixture({ warmIdleMs: 300_000 });
		await cold.backend.acquire(
			runId,
			work({ sourceKind: "wake", inputIds: [], sponsor: { ...work().sponsor, allowAutonomous: true } }),
			signal,
		);
		await finishRun(cold);
		expect(cold.units.activeUnits.has(hostUnit(0))).toBe(false);
	});

	it("ends a parked host when its window passes or the login changed", async () => {
		const f = await fixture({ warmIdleMs: 60_000 });
		const signal = new AbortController().signal;
		await f.backend.acquire(runId, work(), signal);
		await finishRun(f);
		f.clock.now += 61_000;
		await f.backend.reconcile();
		expect(f.units.activeUnits.has(hostUnit(0))).toBe(false);
		const changed = await fixture({ warmIdleMs: 300_000 });
		await changed.backend.acquire(runId, work(), signal);
		await finishRun(changed);
		// A recovery moved the login to a new epoch: the parked host holds the old one.
		changed.identityState = { ...changed.identityState, epoch: changed.identityState.epoch + 1 };
		changed.units.log.length = 0;
		await changed.backend
			.acquire(secondRun, work({ runId: secondRun, sourceId: secondRun }), signal)
			.catch(() => undefined);
		expect(changed.units.log[0]).toBe(`kill ${hostUnit(0)}`);
	});

	it("parks a vault login's host and reuses it only while the identity's login stays in the vault", async () => {
		const mountInfo = join(await root(), "mountinfo");
		await writeFile(mountInfo, "22 1 0:21 / / rw,relatime shared:1 - ext4 /dev/sda1 rw\n");
		const f = await fixture({ warmIdleMs: 300_000, mountInfoPath: mountInfo });
		f.loginInVault = true;
		const signal = new AbortController().signal;
		await f.backend.acquire(runId, work(), signal);
		expect(f.rpc.filter((call) => call.name === "qorpera_compute_identity_login_in_vault")).toHaveLength(1);
		await finishRun(f);
		expect(f.units.activeUnits.has(hostUnit(0))).toBe(true);
		f.units.log.length = 0;
		f.rpc.length = 0;
		await f.backend.acquire(secondRun, work({ runId: secondRun, sourceId: secondRun }), signal);
		expect(f.rpc.filter((call) => call.name === "qorpera_compute_identity_login_in_vault")).toHaveLength(1);
		expect(f.units.log).toEqual([`start ${runnerUnit(0)}`]);
		expect(
			await readFile(join(f.runRoot, "slots", "0", "credentials", "qorpera-native-provider-master-key"), "utf8"),
		).toBe("");
		await finishRun(f);
		// The member signed in on a node again: the parked host holds no key and must not serve.
		f.loginInVault = false;
		await writeFile(
			mountInfo,
			`22 1 0:21 / / rw,relatime shared:1 - ext4 /dev/sda1 rw\n23 22 0:30 / ${join(f.identityRoot, computeIdentityId)} rw - ext4 /dev/sdb rw\n`,
		);
		f.units.log.length = 0;
		const thirdRun = "30000000-0000-4000-8000-000000000023";
		await f.backend.acquire(thirdRun, work({ runId: thirdRun, sourceId: thirdRun }), signal).catch(() => undefined);
		expect(f.units.log[0]).toBe(`kill ${hostUnit(0)}`);
	});

	it("keeps a slot parked when its claim fails before the run's journal holds it", async () => {
		const f = await fixture({ warmIdleMs: 300_000 });
		const signal = new AbortController().signal;
		await f.backend.acquire(runId, work(), signal);
		await finishRun(f);
		// The control plane refuses the second run's runner row (bound to another activation).
		f.activations.set(sharedExecutionAcquisitionId(secondRun, 1), "a".repeat(64));
		await expect(
			f.backend.acquire(secondRun, work({ runId: secondRun, sourceId: secondRun }), signal),
		).rejects.toThrow();
		expect(await readdir(join(f.stateRoot, "warm"))).toEqual(["0.json"]);
		expect(f.units.activeUnits.has(hostUnit(0))).toBe(true);
		await f.backend.reconcile();
		expect(f.units.activeUnits.has(hostUnit(0))).toBe(true);
	});

	it("ends a conversation's parked host when its next run differs, and stops orphaned hosts", async () => {
		const f = await fixture({ warmIdleMs: 300_000 });
		const signal = new AbortController().signal;
		await f.backend.acquire(runId, work(), signal);
		await finishRun(f);
		f.units.log.length = 0;
		// Same conversation and login, new agent version: the parked host must not linger.
		await f.backend.acquire(secondRun, work({ runId: secondRun, sourceId: secondRun, staffVersion: 2 }), signal);
		expect(f.units.log.slice(0, 1)).toEqual([`kill ${hostUnit(0)}`]);
		// The new version's run took slot 0 again. Another agent of the same room on the
		// same login leaves that run's parked host alone.
		await finishRun(f, 0);
		expect(await readdir(join(f.stateRoot, "warm"))).toEqual(["0.json"]);
		f.units.log.length = 0;
		const thirdRun = "30000000-0000-4000-8000-000000000023";
		await f.backend.acquire(
			thirdRun,
			work({ runId: thirdRun, sourceId: thirdRun, staffAgentId: "30000000-0000-4000-8000-000000000024" }),
			signal,
		);
		expect(f.units.log.some((entry) => entry === `kill ${hostUnit(0)}`)).toBe(false);
		expect(f.units.activeUnits.has(hostUnit(0))).toBe(true);
		// A host no journal or warm record tracks (a crash between the two) is stopped.
		f.units.activeUnits.add(hostUnit(3));
		await f.backend.reconcile();
		expect(f.units.activeUnits.has(hostUnit(3))).toBe(false);
	});

	it("gives a parked host way when every slot is taken", async () => {
		const f = await fixture({ warmIdleMs: 300_000, slotCount: 1 });
		const signal = new AbortController().signal;
		await f.backend.acquire(runId, work(), signal);
		await finishRun(f);
		f.units.log.length = 0;
		await f.backend.acquire(
			secondRun,
			work({ runId: secondRun, sourceId: secondRun, sessionId: "30000000-0000-4000-8000-000000000022" }),
			signal,
		);
		expect(f.units.log).toEqual([`kill ${hostUnit(0)}`, `start ${hostUnit(0)}`, `start ${runnerUnit(0)}`]);
	});

	it("serializes concurrent duplicate acquire() of the same run via per-slot lock without retiring the live sandbox", async () => {
		let inMaterial!: () => void;
		let releaseMaterial!: () => void;
		const entered = new Promise<void>((resolve) => {
			inMaterial = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			releaseMaterial = resolve;
		});
		let authorityCalls = 0;
		const f = await fixture({
			onIdentityAuthority: async () => {
				authorityCalls++;
				inMaterial();
				await gate;
			},
		});
		const signal = new AbortController().signal;
		const first = f.backend.acquire(runId, work(), signal);
		await entered;
		const second = f.backend.acquire(runId, work(), signal);
		await new Promise<void>((resolve) => setTimeout(resolve, 20));
		releaseMaterial();
		const [r1, r2] = await Promise.all([first, second]);
		expect(r1.runnerId).toBe(runnerId);
		expect(r2.runnerId).toBe(runnerId);
		expect(authorityCalls).toBe(1);
		expect(f.units.activeUnits.has(hostUnit(0))).toBe(true);
		expect(f.units.activeUnits.has(runnerUnit(0))).toBe(true);
	});

	it("serializes stop() during materialization against slot wipe and never resurrects an archived journal", async () => {
		let inMaterial!: () => void;
		let releaseMaterial!: () => void;
		const entered = new Promise<void>((resolve) => {
			inMaterial = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			releaseMaterial = resolve;
		});
		let holdFirst = true;
		const f = await fixture({
			slotCount: 1,
			runnerIdFor: (id) => (id === runId ? runnerId : "30000000-0000-4000-8000-000000000099"),
			onIdentityAuthority: async (id) => {
				if (holdFirst && id === runId) {
					holdFirst = false;
					inMaterial();
					await gate;
				}
			},
		});
		const signal = new AbortController().signal;
		const first = f.backend.acquire(runId, work(), signal);
		await entered;
		const stopping = f.backend.stop(
			{
				runnerId,
				computeIdentityId,
				workerClass: "managed_sandbox",
				providerAdapter: "native26-test",
				capabilities: ["agent_turn"],
				templateKey: "qorpera-member-linux",
				templateVersion: "v1",
				policySha256: "f".repeat(64),
			},
			"revoked",
			signal,
		);
		await new Promise<void>((resolve) => setTimeout(resolve, 20));
		releaseMaterial();
		await expect(first).rejects.toThrow("Shared execution sandbox stopped before start");
		await stopping;
		expect(await liveJournalNames(f)).toEqual([]);
		expect(f.units.activeUnits.size).toBe(0);
		const runTwo = await f.backend.acquire(secondRun, work({ runId: secondRun, sourceId: secondRun }), signal);
		expect(runTwo.runnerId).toBe("30000000-0000-4000-8000-000000000099");
		expect(f.units.activeUnits.has(hostUnit(0))).toBe(true);
	});

	it("keeps an unexpired warm slot parked when a concurrent claim fails while reconcile() runs", async () => {
		let inProvision!: () => void;
		let releaseProvision!: () => void;
		const entered = new Promise<void>((resolve) => {
			inProvision = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			releaseProvision = resolve;
		});
		const f = await fixture({
			warmIdleMs: 300_000,
			onRpc: async (name, body) => {
				if (name === "qorpera_provision_execution_runner" && body.p_run_id === secondRun) {
					inProvision();
					await gate;
				}
			},
		});
		const signal = new AbortController().signal;
		await f.backend.acquire(runId, work(), signal);
		await finishRun(f);
		f.activations.set(sharedExecutionAcquisitionId(secondRun, 1), "a".repeat(64));
		const failingClaim = f.backend.acquire(secondRun, work({ runId: secondRun, sourceId: secondRun }), signal);
		await entered;
		const reconciling = f.backend.reconcile(signal);
		await new Promise<void>((resolve) => setTimeout(resolve, 20));
		releaseProvision();
		await expect(failingClaim).rejects.toThrow();
		await reconciling;
		expect(await readdir(join(f.stateRoot, "warm"))).toEqual(["0.json"]);
		expect(f.units.activeUnits.has(hostUnit(0))).toBe(true);
	});

	it("releases a claimed slot when provisioning fails and overlaps concurrent retirements across distinct slots", async () => {
		const single = await fixture({ slotCount: 1 });
		const signal = new AbortController().signal;
		single.activations.set(sharedExecutionAcquisitionId(runId, 1), "a".repeat(64));
		await expect(single.backend.acquire(runId, work(), signal)).rejects.toThrow();
		const reused = await single.backend.acquire(secondRun, work({ runId: secondRun, sourceId: secondRun }), signal);
		expect(reused.runnerId).toBe(runnerId);

		let inRelease = 0;
		let maxRelease = 0;
		let bothInRelease!: () => void;
		const reachedBoth = new Promise<void>((resolve) => {
			bothInRelease = resolve;
		});
		const pair = await fixture({
			slotCount: 2,
			runnerIdFor: (id) => (id === runId ? runnerId : "30000000-0000-4000-8000-000000000099"),
			onRpc: async (name) => {
				if (name !== "qorpera_release_runtime_machine") return;
				inRelease++;
				maxRelease = Math.max(maxRelease, inRelease);
				if (inRelease === 2) bothInRelease();
				await reachedBoth;
				inRelease--;
			},
		});
		const [r1, r2] = await Promise.all([
			pair.backend.acquire(runId, work(), signal),
			pair.backend.acquire(secondRun, work({ runId: secondRun, sourceId: secondRun }), signal),
		]);
		await Promise.all([pair.backend.stop(r1, "revoked", signal), pair.backend.stop(r2, "revoked", signal)]);
		expect(maxRelease).toBe(2);
		expect(await liveJournalNames(pair)).toEqual([]);
	});

	it("does not resurrect an archived journal or disturb a reused slot when stop() retires during qorpera_reserve_runtime_machine", async () => {
		let inReserve!: () => void;
		let releaseReserve!: () => void;
		const entered = new Promise<void>((resolve) => {
			inReserve = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			releaseReserve = resolve;
		});
		let holdFirstReserve = true;
		let releasesForFirst = 0;
		const firstAcq = sharedExecutionAcquisitionId(runId, 1);
		const f = await fixture({
			slotCount: 1,
			runnerIdFor: (id) => (id === runId ? runnerId : "30000000-0000-4000-8000-000000000099"),
			onRpc: async (name, body) => {
				if (name === "qorpera_reserve_runtime_machine" && holdFirstReserve && body.p_allocation_id === firstAcq) {
					holdFirstReserve = false;
					inReserve();
					await gate;
				}
				if (name === "qorpera_release_runtime_machine" && body.p_allocation_id === firstAcq) {
					releasesForFirst++;
				}
			},
		});
		const signal = new AbortController().signal;
		const first = f.backend.acquire(runId, work(), signal);
		await entered;
		f.release = "refused";
		await f.backend.stop(
			{
				runnerId,
				computeIdentityId,
				workerClass: "managed_sandbox",
				providerAdapter: "native26-test",
				capabilities: ["agent_turn"],
				templateKey: "qorpera-member-linux",
				templateVersion: "v1",
				policySha256: "f".repeat(64),
			},
			"revoked",
			signal,
		);
		expect(await liveJournalNames(f)).toEqual([]);
		f.release = "released";
		const runTwo = await f.backend.acquire(secondRun, work({ runId: secondRun, sourceId: secondRun }), signal);
		expect(runTwo.runnerId).toBe("30000000-0000-4000-8000-000000000099");
		f.units.log.length = 0;
		releaseReserve();
		await expect(first).rejects.toThrow("Shared execution sandbox stopped before start");
		expect(await liveJournalNames(f)).toEqual([`${sharedExecutionAcquisitionId(secondRun, 1)}.json`]);
		expect(f.units.activeUnits.has(hostUnit(0))).toBe(true);
		expect(f.units.activeUnits.has(runnerUnit(0))).toBe(true);
		expect(f.units.log).toEqual([]);
		expect(releasesForFirst).toBe(2);
	});

	it("keeps a live sandbox intact when a duplicate acquire's reserve RPC returns after the first acquire registered", async () => {
		let aInReserve!: () => void;
		let releaseA!: () => void;
		let bInReserve!: () => void;
		let releaseB!: () => void;
		const aEntered = new Promise<void>((resolve) => {
			aInReserve = resolve;
		});
		const gateA = new Promise<void>((resolve) => {
			releaseA = resolve;
		});
		const bEntered = new Promise<void>((resolve) => {
			bInReserve = resolve;
		});
		const gateB = new Promise<void>((resolve) => {
			releaseB = resolve;
		});
		let reserveCalls = 0;
		let releaseCalls = 0;
		const f = await fixture({
			slotCount: 1,
			onRpc: async (name) => {
				if (name === "qorpera_reserve_runtime_machine") {
					reserveCalls++;
					if (reserveCalls === 1) {
						aInReserve();
						await gateA;
					} else if (reserveCalls === 2) {
						bInReserve();
						await gateB;
					}
				}
				if (name === "qorpera_release_runtime_machine") {
					releaseCalls++;
				}
			},
		});
		const signal = new AbortController().signal;
		const first = f.backend.acquire(runId, work(), signal);
		await aEntered;
		const second = f.backend.acquire(runId, work(), signal);
		await bEntered;
		releaseA();
		const runnerA = await first;
		releaseB();
		const runnerB = await second;
		expect(runnerB).toEqual(runnerA);
		expect(releaseCalls).toBe(0);
		expect(f.units.activeUnits.has(hostUnit(0))).toBe(true);
		expect(f.units.activeUnits.has(runnerUnit(0))).toBe(true);
		expect(await liveJournalNames(f)).toEqual([`${sharedExecutionAcquisitionId(runId, 1)}.json`]);
	});

	it("does not block concurrent free-slot acquires during slow warm-slot eviction and cancels deliver response bodies", async () => {
		const f = await fixture({ warmIdleMs: 300_000, slotCount: 4 });
		const signal = new AbortController().signal;
		await f.backend.acquire(runId, work(), signal);
		await finishRun(f);

		let enteredKill!: () => void;
		let releaseKill!: () => void;
		const killStarted = new Promise<void>((resolve) => {
			enteredKill = resolve;
		});
		const killGate = new Promise<void>((resolve) => {
			releaseKill = resolve;
		});
		const origKill = f.units.kill.bind(f.units);
		f.units.kill = async (unit: string) => {
			if (unit === hostUnit(0)) {
				enteredKill();
				await killGate;
			}
			return origKill(unit);
		};

		const secondWork = work({ runId: secondRun, sourceId: secondRun, staffVersion: 2 });
		const evicting = f.backend.acquire(secondRun, secondWork, signal);
		await killStarted;

		const thirdRun = "30000000-0000-4000-8000-000000000097";
		const otherSession = "30000000-0000-4000-8000-000000000098";
		const concurrent = await f.backend.acquire(
			thirdRun,
			work({ runId: thirdRun, sourceId: thirdRun, sessionId: otherSession }),
			signal,
		);
		expect(concurrent.runnerId).toBeTruthy();

		releaseKill();
		const evictedRunner = await evicting;
		expect(evictedRunner.runnerId).toBeTruthy();
		const baseDelivery = delivery(token());
		await f.backend.deliver(evictedRunner, {
			...baseDelivery,
			assignment: { ...baseDelivery.assignment, runId: secondRun, runnerId: evictedRunner.runnerId },
			work: secondWork,
		});
		expect(f.deliverBodiesCancelled).toBe(1);
	});

	it("keeps a stale slot reserved until its own eviction finishes even when another stale eviction fails", async () => {
		const f = await fixture({
			warmIdleMs: 300_000,
			slotCount: 4,
			runnerIdFor: (id) => id.replace(/^30000000/, "40000000"),
		});
		const signal = new AbortController().signal;
		const runA = "30000000-0000-4000-8000-0000000000a1";
		const runB = "30000000-0000-4000-8000-0000000000a2";
		const runC = "30000000-0000-4000-8000-0000000000a3";
		const runD = "30000000-0000-4000-8000-0000000000a4";
		await Promise.all([
			f.backend.acquire(runA, work({ runId: runA, sourceId: runA, staffVersion: 1 }), signal),
			f.backend.acquire(runB, work({ runId: runB, sourceId: runB, staffVersion: 2 }), signal),
		]);
		await finishRun(f, 0);
		await finishRun(f, 1);

		let enteredKill0!: () => void;
		let releaseKill0!: () => void;
		let failedKill1!: () => void;
		const kill0Started = new Promise<void>((resolve) => {
			enteredKill0 = resolve;
		});
		const kill0Gate = new Promise<void>((resolve) => {
			releaseKill0 = resolve;
		});
		const kill1Failed = new Promise<void>((resolve) => {
			failedKill1 = resolve;
		});
		const origKill = f.units.kill.bind(f.units);
		f.units.kill = async (unit: string) => {
			if (unit === hostUnit(0)) {
				enteredKill0();
				await kill0Gate;
			}
			if (unit === hostUnit(1)) {
				failedKill1();
				throw new Error("stale slot 1 kill failed");
			}
			return origKill(unit);
		};

		let settled = false;
		const failingAcquire = f.backend
			.acquire(runC, work({ runId: runC, sourceId: runC, staffVersion: 3 }), signal)
			.then(
				() => {
					settled = true;
					return "resolved";
				},
				(error: unknown) => {
					settled = true;
					return error;
				},
			);
		await Promise.all([kill0Started, kill1Failed]);
		await delay(20);
		expect(settled).toBe(false);

		const concurrent = await f.backend.acquire(
			runD,
			work({ runId: runD, sourceId: runD, sessionId: "30000000-0000-4000-8000-0000000000a9" }),
			signal,
		);
		expect(concurrent.runnerId).toBe(runD.replace(/^30000000/, "40000000"));
		expect(f.units.activeUnits.has(hostUnit(2))).toBe(true);

		releaseKill0();
		const outcome = await failingAcquire;
		expect(outcome).toBeInstanceOf(Error);
		expect((outcome as Error).message).toContain("stale slot 1 kill failed");
	});

	it("does not block concurrent free-slot acquires while reconcile evicts an expired warm slot", async () => {
		const f = await fixture({
			warmIdleMs: 300_000,
			slotCount: 4,
			runnerIdFor: (id) => id.replace(/^30000000/, "50000000"),
		});
		const signal = new AbortController().signal;
		await f.backend.acquire(runId, work(), signal);
		await finishRun(f, 0);
		f.clock.now += 400_000;

		let enteredKill!: () => void;
		let releaseKill!: () => void;
		const killStarted = new Promise<void>((resolve) => {
			enteredKill = resolve;
		});
		const killGate = new Promise<void>((resolve) => {
			releaseKill = resolve;
		});
		const origKill = f.units.kill.bind(f.units);
		f.units.kill = async (unit: string) => {
			if (unit === hostUnit(0)) {
				enteredKill();
				await killGate;
			}
			return origKill(unit);
		};

		const reconciling = f.backend.reconcile(signal);
		await killStarted;

		const otherRun = "30000000-0000-4000-8000-0000000000b1";
		const concurrent = await f.backend.acquire(
			otherRun,
			work({ runId: otherRun, sourceId: otherRun, sessionId: "30000000-0000-4000-8000-0000000000b9" }),
			signal,
		);
		expect(concurrent.runnerId).toBeTruthy();
		expect(f.units.activeUnits.has(hostUnit(1))).toBe(true);

		releaseKill();
		await reconciling;
	});

	it("escalates an in-flight parking retirement when stop(revoked) races during runner stop and awaits full host termination", async () => {
		const f = await fixture({ warmIdleMs: 300_000, slotCount: 2 });
		const signal = new AbortController().signal;
		const runner = await f.backend.acquire(runId, work(), signal);
		f.units.activeUnits.delete(runnerUnit(0));

		let enteredRunnerStop!: () => void;
		let releaseRunnerStop!: () => void;
		const runnerStopStarted = new Promise<void>((resolve) => {
			enteredRunnerStop = resolve;
		});
		const runnerStopGate = new Promise<void>((resolve) => {
			releaseRunnerStop = resolve;
		});
		const origStop = f.units.stop.bind(f.units);
		f.units.stop = async (unit: string, stopSignal?: AbortSignal, waitMs?: number) => {
			if (unit === runnerUnit(0)) {
				enteredRunnerStop();
				await runnerStopGate;
			}
			return origStop(unit, stopSignal, waitMs);
		};

		const reconciling = f.backend.reconcile(signal);
		await runnerStopStarted;

		let stopSettled = false;
		const revoking = f.backend.stop(runner, "revoked", signal).then(() => {
			stopSettled = true;
		});
		await delay(20);
		expect(stopSettled).toBe(false);
		expect(f.units.activeUnits.has(hostUnit(0))).toBe(true);

		releaseRunnerStop();
		await Promise.all([reconciling, revoking]);
		expect(stopSettled).toBe(true);
		expect(f.units.activeUnits.has(hostUnit(0))).toBe(false);
		await expect(stat(join(f.stateRoot, "warm", "0.json"))).rejects.toThrow();
		await expect(stat(join(f.runRoot, "slots", "0"))).rejects.toThrow();
	});

	it("escalates an in-flight parking retirement when stop(revoked) races during capacity release and never writes a warm slot", async () => {
		let enteredRelease!: () => void;
		let releaseRelease!: () => void;
		const releaseStarted = new Promise<void>((resolve) => {
			enteredRelease = resolve;
		});
		const releaseGate = new Promise<void>((resolve) => {
			releaseRelease = resolve;
		});
		const f = await fixture({
			warmIdleMs: 300_000,
			slotCount: 2,
			onRpc: async (name) => {
				if (name === "qorpera_release_runtime_machine") {
					enteredRelease();
					await releaseGate;
				}
			},
		});
		const signal = new AbortController().signal;
		const runner = await f.backend.acquire(runId, work(), signal);
		f.units.activeUnits.delete(runnerUnit(0));

		const reconciling = f.backend.reconcile(signal);
		await releaseStarted;
		expect(f.units.activeUnits.has(hostUnit(0))).toBe(true);

		let stopSettled = false;
		const revoking = f.backend.stop(runner, "revoked", signal).then(() => {
			stopSettled = true;
		});
		await delay(20);
		expect(stopSettled).toBe(false);

		releaseRelease();
		await Promise.all([reconciling, revoking]);
		expect(stopSettled).toBe(true);
		expect(f.units.activeUnits.has(hostUnit(0))).toBe(false);
		await expect(stat(join(f.stateRoot, "warm", "0.json"))).rejects.toThrow();
		await expect(stat(join(f.runRoot, "slots", "0"))).rejects.toThrow();
	});

	it("accepts up to 128 slots and rejects 129", async () => {
		const max = await fixture({ slotCount: 128 });
		expect(max.backend.slotCount).toBe(128);
		await expect(fixture({ slotCount: 129 })).rejects.toThrow("Slot count is outside the supported range");
	});

	it("caps concurrent active runs at maxActiveRuns while preserving parked warm slots", async () => {
		await expect(fixture({ slotCount: 4, maxActiveRuns: 0 })).rejects.toThrow(
			"Max active runs is outside the supported range",
		);
		await expect(fixture({ slotCount: 4, maxActiveRuns: 5 })).rejects.toThrow(
			"Max active runs is outside the supported range",
		);

		const f = await fixture({
			slotCount: 4,
			maxActiveRuns: 2,
			warmIdleMs: 300_000,
			runnerIdFor: (id) => id.replace(/^30000000/, "60000000"),
		});
		const signal = new AbortController().signal;
		const run1 = "30000000-0000-4000-8000-0000000000c1";
		const run2 = "30000000-0000-4000-8000-0000000000c2";
		const run3 = "30000000-0000-4000-8000-0000000000c3";
		const run4 = "30000000-0000-4000-8000-0000000000c4";

		await f.backend.acquire(
			run1,
			work({ runId: run1, sourceId: run1, sessionId: "30000000-0000-4000-8000-0000000000d1" }),
			signal,
		);
		await finishRun(f, 0);
		expect(f.units.activeUnits.has(hostUnit(0))).toBe(true);

		const w2 = work({ runId: run2, sourceId: run2, sessionId: "30000000-0000-4000-8000-0000000000d2" });
		const w3 = work({ runId: run3, sourceId: run3, sessionId: "30000000-0000-4000-8000-0000000000d3" });
		const w4 = work({ runId: run4, sourceId: run4, sessionId: "30000000-0000-4000-8000-0000000000d4" });
		const r2 = await f.backend.acquire(run2, w2, signal);
		await f.backend.acquire(run3, w3, signal);

		await expect(f.backend.acquire(run4, w4, signal)).rejects.toMatchObject({
			state: "deferred",
			reason: "SANDBOX_CAPACITY_EXHAUSTED",
		});
		expect(f.units.activeUnits.has(hostUnit(0))).toBe(true);

		const replay2 = await f.backend.acquire(run2, w2, signal);
		expect(replay2.runnerId).toBe(r2.runnerId);

		await finishRun(f, 1);
		const r4 = await f.backend.acquire(run4, w4, signal);
		expect(r4.runnerId).toBe(run4.replace(/^30000000/, "60000000"));
	});
});
