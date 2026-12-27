#!/usr/bin/env node
import { execFile } from "node:child_process";
import { constants, realpathSync } from "node:fs";
import { lstat, open, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { claudeBoxHostProblem } from "@qorpera/contracts";
import { withAbortScope } from "./abort-scope.ts";
import { lxdNativeCompanyRuntimeFromEnvironment } from "./lxd-company-runtime.ts";
import { nodeHttpFetch } from "./node-http-fetch.ts";
import { ProviderNodeObservability } from "./node-observability.ts";
import { HttpCloudRunnerProviderService } from "./provider-service.ts";
import { SharedExecutionProviderBackend, type SharedExecutionProviderConfig } from "./shared-execution-backend.ts";

/** Shared execution service entry point. Runs as root inside the execution
 * host VM: it owns per-slot credentials on tmpfs, starts and stops the
 * per-run units, and answers the orchestrator on loopback. Every secret it
 * holds arrives as a systemd credential; nothing is read from the process
 * environment that a `systemctl show` would print. */

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const MAX_CREDENTIAL_BYTES = 8192;

function required(name: string, environment: NodeJS.ProcessEnv = process.env): string {
	const value = environment[name];
	if (!value || value !== value.trim() || /[\0\r\n]/.test(value)) throw new Error(`${name} is required`);
	return value;
}

const DEFAULT_WARM_IDLE_MS = 300_000;
const MAX_WARM_IDLE_MS = 5 * 60_000;

// WHY: Warm conversation slots default to 5 minutes in production while supporting explicit 0 or "off" opt-out.
export function warmIdleMs(environment: NodeJS.ProcessEnv = process.env): number | undefined {
	const raw = environment.QORPERA_SHARED_EXECUTION_WARM_IDLE_MS?.trim();
	if (raw === undefined || raw === "") return DEFAULT_WARM_IDLE_MS;
	if (raw === "0" || raw === "off") return undefined;
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value < 1 || value > MAX_WARM_IDLE_MS)
		throw new Error("QORPERA_SHARED_EXECUTION_WARM_IDLE_MS is invalid");
	return value;
}

/** QORPERA_SHARED_EXECUTION_FOLDER_SEARCH: each slot's native host gets the node's folder search unless an operator set
 * it "off" (keyholes S4: search for every run; it was off unless "on" until then). */
export function folderSearch(environment: NodeJS.ProcessEnv = process.env): boolean {
	const value = environment.QORPERA_SHARED_EXECUTION_FOLDER_SEARCH;
	if (value === undefined || value === "on") return true;
	if (value === "off") return false;
	throw new Error("QORPERA_SHARED_EXECUTION_FOLDER_SEARCH must be on or off");
}

export function maxActiveRuns(slotCount: number, environment: NodeJS.ProcessEnv = process.env): number | undefined {
	const raw = environment.QORPERA_SHARED_EXECUTION_MAX_ACTIVE_RUNS?.trim();
	if (raw === undefined || raw === "") return undefined;
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value < 1 || value > slotCount)
		throw new Error("QORPERA_SHARED_EXECUTION_MAX_ACTIVE_RUNS is invalid");
	return value;
}

function integer(name: string, fallback: number, minimum: number, maximum: number): number {
	const encoded = process.env[name];
	const value = encoded === undefined ? fallback : Number(encoded);
	if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error(`${name} is invalid`);
	return value;
}

async function systemdCredential(name: string): Promise<string | undefined> {
	const directory = process.env.CREDENTIALS_DIRECTORY;
	if (!directory) return undefined;
	if (!isAbsolute(directory)) throw new Error("CREDENTIALS_DIRECTORY must be absolute");
	const flags = process.platform === "linux" ? constants.O_RDONLY | constants.O_NOFOLLOW : constants.O_RDONLY;
	let handle: Awaited<ReturnType<typeof open>>;
	try {
		handle = await open(join(directory, name), flags);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	try {
		const metadata = await handle.stat();
		if (!metadata.isFile() || metadata.size > MAX_CREDENTIAL_BYTES || (metadata.mode & 0o077) !== 0)
			throw new Error(`Systemd credential ${name} is unsafe`);
		return (await handle.readFile({ encoding: "utf-8" })).trim();
	} finally {
		await handle.close();
	}
}

/** The service key's credential name, which the execution host may not hold (G2-5). */
const SERVICE_KEY_CREDENTIAL = "qorpera-supabase-service-key";

/** Where rebuild-exec-host.sh puts the host's credentials, which qorpera-shared-execution.service loads from. */
function credentialSource(): string {
	const directory =
		process.env.QORPERA_SHARED_EXECUTION_CREDENTIAL_SOURCE ?? "/etc/qorpera/shared-execution-credentials";
	if (!isAbsolute(directory)) throw new Error("QORPERA_SHARED_EXECUTION_CREDENTIAL_SOURCE must be absolute");
	return directory;
}

async function pathExists(path: string): Promise<boolean> {
	return lstat(path).then(
		() => true,
		(error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return false;
			throw error;
		},
	);
}

async function credential(credentialName: string, environmentName: string): Promise<string> {
	const value = (await systemdCredential(credentialName)) ?? process.env[environmentName];
	if (!value || /[\0\r\n]/.test(value)) throw new Error(`${environmentName} is required as a systemd credential`);
	return value.trim();
}

export async function sharedExecutionConfigFromEnvironment(): Promise<{
	config: SharedExecutionProviderConfig;
	providerToken: string;
	host: string;
	port: number;
}> {
	// G2-5: the execution host holds no service key, and gives its slots none. One delivered anyway (a systemd
	// credential, the environment, or a file left in the host's credential source, which no unit loads) stops it.
	if (
		process.env.QORPERA_SUPABASE_SERVICE_KEY !== undefined ||
		(await systemdCredential(SERVICE_KEY_CREDENTIAL)) !== undefined ||
		(await pathExists(join(credentialSource(), SERVICE_KEY_CREDENTIAL)))
	)
		throw new Error("The shared execution service must hold no service key");
	const nativeCompanyRuntime = lxdNativeCompanyRuntimeFromEnvironment(process.env);
	if (!nativeCompanyRuntime) throw new Error("Shared execution requires the governed company-path-v1 runtime");
	// G2-3e: the execution host's own credential, minted and bound by the node host (create-/rebuild-exec-host.sh).
	// The service's own database calls use it.
	const executionHostCredential = await credential("qorpera-execution-host", "QORPERA_EXECUTION_HOST_CREDENTIAL");
	if (!TOKEN_PATTERN.test(executionHostCredential))
		throw new Error("The execution host credential must contain 32 base64url bytes");
	const providerToken = await credential("qorpera-runner-provider", "QORPERA_RUNNER_PROVIDER_TOKEN");
	if (!TOKEN_PATTERN.test(providerToken)) throw new Error("Runner provider token must contain 32 base64url bytes");
	const host = process.env.QORPERA_RUNNER_PROVIDER_HOST ?? "127.0.0.1";
	if (host !== "127.0.0.1" && host !== "localhost")
		throw new Error("The shared execution service answers its co-located orchestrator on loopback only");
	const slotCount = integer("QORPERA_SHARED_EXECUTION_SLOTS", 16, 1, 128);
	const activeRunCap = maxActiveRuns(slotCount);
	const config: SharedExecutionProviderConfig = {
		adapterId: required("QORPERA_RUNNER_PROVIDER_ADAPTER"),
		hostId: required("QORPERA_SHARED_EXECUTION_HOST_ID"),
		supabaseUrl: required("QORPERA_SUPABASE_URL"),
		supabasePublishableKey: required("QORPERA_SUPABASE_PUBLISHABLE_KEY"),
		executionHostCredential,
		stateRoot: resolve(process.env.QORPERA_SHARED_EXECUTION_STATE_ROOT ?? "/var/lib/qorpera-shared-execution"),
		runRoot: resolve(process.env.QORPERA_SHARED_EXECUTION_RUN_ROOT ?? "/run/qorpera-shared-execution"),
		identityRoot: resolve(process.env.QORPERA_SHARED_EXECUTION_IDENTITY_ROOT ?? "/var/lib/qorpera/identities"),
		slotCount,
		...(activeRunCap !== undefined ? { maxActiveRuns: activeRunCap } : {}),
		portBase: integer("QORPERA_SHARED_EXECUTION_PORT_BASE", 20_000, 1024, 65_535 - slotCount * 2),
		hostUnitPrefix: "qorpera-shared-run-host@",
		runnerUnitPrefix: "qorpera-shared-runner@",
		hostAccountPrefix: "qorpera-shared-host",
		runnerAccountPrefix: "qorpera-shared-runner",
		runnerImage: required("QORPERA_EPHEMERAL_RUNNER_IMAGE"),
		runnerPodmanPath: resolve(required("QORPERA_EPHEMERAL_RUNNER_PODMAN")),
		runnerEntrypoint: required("QORPERA_EPHEMERAL_RUNNER_ENTRYPOINT"),
		runnerVersion: process.env.QORPERA_EPHEMERAL_RUNNER_VERSION ?? "dev",
		codexPath: process.env.QORPERA_CODEX_PATH ?? "/usr/local/bin/codex",
		claudePath: process.env.QORPERA_CLAUDE_PATH ?? "/usr/local/bin/claude",
		nativeCompanyRuntime,
		startTimeoutMs: integer("QORPERA_SHARED_EXECUTION_START_TIMEOUT_MS", 30_000, 1000, 600_000),
		// WHY: Default warm conversation slots to 300000 ms unless explicitly set to 0 or off.
		...(warmIdleMs() !== undefined ? { warmIdleMs: warmIdleMs() } : {}),
		// The node's folder search (F3): on unless an operator set it off.
		...(folderSearch() ? { folderSearch: true } : {}),
	};
	return { config, providerToken, host, port: integer("QORPERA_RUNNER_PROVIDER_PORT", 18_450, 1, 65_535) };
}

function claudeBoxProblemHere(): Promise<string | null> {
	return claudeBoxHostProblem({
		platform: process.platform,
		architecture: process.arch,
		isFile: (path) =>
			stat(path).then(
				(found) => found.isFile(),
				() => false,
			),
		help: async (program) => (await promisify(execFile)(program, ["--help"], { timeout: 10_000 })).stdout,
	});
}

async function main(): Promise<void> {
	const { config, providerToken, host, port } = await sharedExecutionConfigFromEnvironment();
	const claudeProblem = await claudeBoxProblemHere();
	if (claudeProblem) console.error(`This host offers no Claude runs: ${claudeProblem}`);
	const backend = new SharedExecutionProviderBackend(
		{ ...config, claudeRuns: claudeProblem === null },
		{ fetch: nodeHttpFetch },
	);
	const service = new HttpCloudRunnerProviderService(backend, providerToken, host, port, {
		nodeObservations: new ProviderNodeObservability({
			providerAdapter: backend.adapterId,
			nodeId: process.env.QORPERA_RUNNER_NODE_ID,
			softwareVersion: process.env.QORPERA_RUNNER_PROVIDER_SOFTWARE_VERSION,
		}),
	});
	const shutdown = new AbortController();
	const stop = (): void => shutdown.abort();
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	// Retirement must not depend on the orchestrator being up: a finished
	// run's slot and its company-ceiling reservation are released within a few
	// seconds either way. Failures are counted, never printed with their text.
	let reconcileFailures = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const reconcile = async (): Promise<void> => {
		try {
			await withAbortScope(shutdown.signal, (scoped) => backend.reconcile(scoped));
			reconcileFailures = 0;
		} catch {
			if (++reconcileFailures === 1 || reconcileFailures % 60 === 0)
				console.error(
					JSON.stringify({ schema: "qorpera.shared-execution-reconcile/v1", failures: reconcileFailures }),
				);
		}
	};
	const schedule = (): void => {
		if (shutdown.signal.aborted) return;
		timer = setTimeout(() => {
			void reconcile().finally(schedule);
		}, 5000);
		timer.unref();
	};
	schedule();
	try {
		await service.start();
		await new Promise<void>((resolveWait) =>
			shutdown.signal.addEventListener("abort", () => resolveWait(), { once: true }),
		);
	} finally {
		if (timer) clearTimeout(timer);
		process.removeListener("SIGINT", stop);
		process.removeListener("SIGTERM", stop);
		await service.close();
		await backend.close();
	}
}

const executablePath = process.argv[1];
if (executablePath && realpathSync(resolve(executablePath)) === realpathSync(fileURLToPath(import.meta.url))) {
	main().catch((error: unknown) => {
		console.error(
			(error instanceof Error ? error.message : String(error)).replace(/[A-Za-z0-9_-]{43}/g, "[redacted]"),
		);
		process.exitCode = 1;
	});
}
