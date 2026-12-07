import { createHash } from "node:crypto";
import { isIP } from "node:net";
import {
	type CloudCodingRepository,
	isUuid,
	parseBoundedText,
	parseClosedRecord,
	parseInteger,
} from "@qorpera/contracts";
import type { CodeHostJob } from "./code-host-jobs.ts";
import type { CodeHostJobs } from "./code-host-views.ts";
import type { CodingAutoRedeployContext, CodingExecutorPublication, CodingSessionClaim } from "./coding-executor.ts";
import { CodingSecretMask } from "./coding-secret-mask.ts";
import {
	APP_SLUG_PATTERN,
	type CompanyMachineSecretsManager,
	type HostedAppSecretBundle,
	type HostedAppTargetEnv,
	maskAppLogText,
} from "./company-machine-secrets.ts";
import {
	type BuildAppImageFn,
	buildAppImageWithScript,
	buildNativeAppEnvSpec,
	isDefiniteAppHostDeployRefusal,
	type NativeEdgeHostingConfig,
	resolveAppRuntimeEnv,
	revokeCompanyDataDirectLogin,
	triggerBlueGreenAppDeploy,
} from "./native-webapp-deploy.ts";
import {
	type RoutineProbeDnsLookup,
	resolveAndValidateProbeAddress,
	sendPinnedIpProbe,
	validateRoutineProbeUrl,
} from "./routine-check-gate.ts";

export const APP_DEPLOY_CONFIG_SCHEMA = "qorpera.app-deploy/v1";
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const COMMIT_SHA = /^[0-9a-f]{40}$/;

export interface AppAutoRedeployConfig {
	readonly schema: typeof APP_DEPLOY_CONFIG_SCHEMA;
	readonly autoRedeploy: boolean;
	readonly site: string;
	readonly targetEnv: HostedAppTargetEnv;
	readonly paths: readonly string[];
	readonly buildCommand: string;
	readonly reloadCommand: string;
	readonly rollbackCommand?: string;
	readonly healthUrl: string;
	readonly healthExpectStatus: number;
	readonly healthTimeoutMs: number;
	readonly healthAttempts: number;
	readonly healthIntervalMs: number;
	readonly injectRuntimeSecrets: boolean;
	readonly injectDatabaseUrl: boolean;
}

export interface CodeChangeLandedEvent {
	readonly kind: "landed" | "undone" | "checks_failed" | "conflict";
	readonly repo: string;
	readonly change: string;
	readonly mainBefore: string | null;
	readonly mainAfter: string;
	readonly paths: readonly string[];
}

export interface AppAutoRedeployHooks {
	readonly runtimeEnvManagedByReload?: boolean;
	serialize?<T>(fn: () => Promise<T>): Promise<T>;
	currentReleaseId(site: string, signal: AbortSignal): Promise<string | null>;
	loadBuildSecrets?(
		site: string,
		targetEnv: HostedAppTargetEnv,
		signal: AbortSignal,
	): Promise<HostedAppSecretBundle | null>;
	loadRuntimeSecrets?(
		site: string,
		targetEnv: HostedAppTargetEnv,
		signal: AbortSignal,
	): Promise<HostedAppSecretBundle>;
	build(
		input: {
			readonly site: string;
			readonly commitSha: string;
			readonly command: string;
			readonly envPath: string | null;
		},
		signal: AbortSignal,
	): Promise<{ readonly releaseId: string }>;
	reload(
		input: {
			readonly site: string;
			readonly commitSha: string;
			readonly releaseId: string;
			readonly command: string;
			readonly envPath: string | null;
		},
		signal: AbortSignal,
	): Promise<void>;
	rollback(
		input: {
			readonly site: string;
			readonly previousReleaseId: string | null;
			readonly failedReleaseId: string;
			readonly command: string | undefined;
		},
		signal: AbortSignal,
	): Promise<void>;
	lookup?: RoutineProbeDnsLookup;
	probeHealth?(
		input: { readonly url: string; readonly expectStatus: number; readonly timeoutMs: number },
		signal: AbortSignal,
	): Promise<{ readonly ok: boolean; readonly status: number | null; readonly error?: string }>;
	emitAppUnhealthy?(
		input: {
			readonly site: string;
			readonly status: string;
			readonly restartCount: number;
			readonly error: string;
		},
		signal: AbortSignal,
	): Promise<void>;
}

export type AppAutoRedeployResult =
	| { readonly status: "skipped"; readonly reason: "disabled" | "event_kind" | "paths_unmatched" }
	| {
			readonly status: "deployed";
			readonly site: string;
			readonly commitSha: string;
			readonly releaseId: string;
			readonly healthStatus: number | null;
			readonly attempts: number;
	  }
	| {
			readonly status: "build_failed";
			readonly site: string;
			readonly commitSha: string;
			readonly rolledBack: false;
			readonly error: string;
	  }
	| {
			readonly status: "rolled_back";
			readonly site: string;
			readonly commitSha: string;
			readonly failedReleaseId: string;
			readonly restoredReleaseId: string | null;
			readonly error: string;
	  }
	| {
			readonly status: "rollback_failed";
			readonly site: string;
			readonly commitSha: string;
			readonly failedReleaseId: string;
			readonly restoredReleaseId: string | null;
			readonly error: string;
			readonly rollbackError: string;
	  };

function parseHealthUrl(raw: unknown, allowLocalhost: boolean): string {
	const value = parseBoundedText(raw, "deploy.json healthUrl", 1024);
	if (CONTROL_CHARS.test(value)) throw new RangeError("deploy.json healthUrl contains control characters");
	const parsed = validateRoutineProbeUrl(value, allowLocalhost);
	return parsed.toString();
}

export function parseAppDeployConfig(
	raw: string | unknown,
	options?: {
		readonly allowRuntimeSecretInjection?: boolean;
		readonly allowDatabaseUrlInjection?: boolean;
		readonly allowLocalhost?: boolean;
	},
): AppAutoRedeployConfig {
	let decoded: unknown = raw;
	if (typeof raw === "string") {
		if (Buffer.byteLength(raw, "utf8") > 32 * 1024) {
			throw new RangeError("deploy.json exceeds maximum size");
		}
		try {
			decoded = JSON.parse(raw) as unknown;
		} catch {
			throw new SyntaxError("deploy.json is not valid JSON");
		}
	}
	const input = parseClosedRecord(
		decoded,
		"deploy.json",
		["site", "buildCommand", "reloadCommand", "healthUrl"],
		[
			"schema",
			"autoRedeploy",
			"targetEnv",
			"paths",
			"rollbackCommand",
			"healthExpectStatus",
			"healthTimeoutMs",
			"healthAttempts",
			"healthIntervalMs",
			"injectRuntimeSecrets",
			"injectDatabaseUrl",
		],
	);
	const schema = input.schema ?? APP_DEPLOY_CONFIG_SCHEMA;
	if (schema !== APP_DEPLOY_CONFIG_SCHEMA) throw new RangeError("deploy.json schema is unsupported");
	const autoRedeploy = input.autoRedeploy === undefined ? false : input.autoRedeploy;
	if (typeof autoRedeploy !== "boolean") throw new RangeError("deploy.json autoRedeploy must be boolean");
	const site = parseBoundedText(input.site, "deploy.json site", 48);
	if (!APP_SLUG_PATTERN.test(site)) throw new RangeError("deploy.json site slug is invalid");
	const targetEnv = input.targetEnv === undefined ? "prod" : input.targetEnv;
	if (targetEnv !== "dev" && targetEnv !== "prod") throw new RangeError("deploy.json targetEnv must be dev or prod");
	let paths: readonly string[] = ["**"];
	if (input.paths !== undefined) {
		if (!Array.isArray(input.paths) || input.paths.length < 1 || input.paths.length > 20) {
			throw new RangeError("deploy.json paths must have 1 to 20 glob entries");
		}
		const seen = new Set<string>();
		const parsedPaths: string[] = [];
		for (const item of input.paths) {
			const pat = parseBoundedText(item, "deploy.json path glob", 256);
			if (CONTROL_CHARS.test(pat) || seen.has(pat)) {
				throw new RangeError("deploy.json paths contains an invalid or duplicate glob");
			}
			seen.add(pat);
			parsedPaths.push(pat);
		}
		paths = Object.freeze(parsedPaths);
	}
	const buildCommand = parseBoundedText(input.buildCommand, "deploy.json buildCommand", 2048);
	const reloadCommand = parseBoundedText(input.reloadCommand, "deploy.json reloadCommand", 2048);
	if (buildCommand.includes("\0") || reloadCommand.includes("\0")) {
		throw new RangeError("deploy.json command contains NUL byte");
	}
	const rollbackCommand =
		input.rollbackCommand === undefined
			? undefined
			: parseBoundedText(input.rollbackCommand, "deploy.json rollbackCommand", 2048);
	if (rollbackCommand?.includes("\0")) throw new RangeError("deploy.json rollbackCommand contains NUL byte");
	const healthUrl = parseHealthUrl(input.healthUrl, options?.allowLocalhost === true);
	const healthExpectStatus =
		input.healthExpectStatus === undefined
			? 200
			: parseInteger(input.healthExpectStatus, "deploy.json healthExpectStatus", 100, 599);
	const healthTimeoutMs =
		input.healthTimeoutMs === undefined
			? 5000
			: parseInteger(input.healthTimeoutMs, "deploy.json healthTimeoutMs", 500, 30_000);
	const healthAttempts =
		input.healthAttempts === undefined ? 3 : parseInteger(input.healthAttempts, "deploy.json healthAttempts", 1, 10);
	const healthIntervalMs =
		input.healthIntervalMs === undefined
			? 500
			: parseInteger(input.healthIntervalMs, "deploy.json healthIntervalMs", 0, 10_000);
	const injectRuntimeSecrets = input.injectRuntimeSecrets === undefined ? false : input.injectRuntimeSecrets;
	if (typeof injectRuntimeSecrets !== "boolean") {
		throw new RangeError("deploy.json injectRuntimeSecrets must be boolean");
	}
	const injectDatabaseUrl = input.injectDatabaseUrl === undefined ? false : input.injectDatabaseUrl;
	if (typeof injectDatabaseUrl !== "boolean") {
		throw new RangeError("deploy.json injectDatabaseUrl must be boolean");
	}
	if (injectRuntimeSecrets && !options?.allowRuntimeSecretInjection) {
		throw new RangeError("deploy.json runtime secret injection is not yet supported by app-host");
	}
	if (injectDatabaseUrl && !options?.allowDatabaseUrlInjection) {
		throw new RangeError("deploy.json database URL injection is not yet supported by app-host");
	}
	return Object.freeze({
		schema: APP_DEPLOY_CONFIG_SCHEMA,
		autoRedeploy,
		site,
		targetEnv,
		paths,
		buildCommand,
		reloadCommand,
		...(rollbackCommand === undefined ? {} : { rollbackCommand }),
		healthUrl,
		healthExpectStatus,
		healthTimeoutMs,
		healthAttempts,
		healthIntervalMs,
		injectRuntimeSecrets,
		injectDatabaseUrl,
	});
}

function matchSegment(pattern: string, value: string): boolean {
	let p = 0;
	let v = 0;
	let star = -1;
	let match = 0;
	while (v < value.length) {
		if (p < pattern.length && (pattern[p] === "?" || pattern[p] === value[v])) {
			p += 1;
			v += 1;
		} else if (p < pattern.length && pattern[p] === "*") {
			star = p;
			match = v;
			p += 1;
		} else if (star !== -1) {
			p = star + 1;
			match += 1;
			v = match;
		} else {
			return false;
		}
	}
	while (p < pattern.length && pattern[p] === "*") p += 1;
	return p === pattern.length;
}

export function globMatchesPath(pattern: string, targetPath: string): boolean {
	if (!pattern || !targetPath || pattern.length > 256 || targetPath.length > 4096) return false;
	if (CONTROL_CHARS.test(pattern) || CONTROL_CHARS.test(targetPath)) return false;
	const normPattern = pattern.replace(/\*{3,}/g, "**");
	const pSegs = normPattern.split("/");
	const tSegs = targetPath.split("/");
	const rows = pSegs.length + 1;
	const cols = tSegs.length + 1;
	const dp = new Uint8Array(rows * cols);
	dp[0] = 1;
	for (let i = 1; i <= pSegs.length; i += 1) {
		if (pSegs[i - 1] === "**") dp[i * cols] = dp[(i - 1) * cols]!;
	}
	for (let i = 1; i <= pSegs.length; i += 1) {
		const pSeg = pSegs[i - 1]!;
		for (let j = 1; j <= tSegs.length; j += 1) {
			if (pSeg === "**") {
				dp[i * cols + j] = dp[(i - 1) * cols + j]! | dp[i * cols + (j - 1)]!;
			} else if (matchSegment(pSeg, tSegs[j - 1]!)) {
				dp[i * cols + j] = dp[(i - 1) * cols + (j - 1)]!;
			}
		}
	}
	return dp[pSegs.length * cols + tSegs.length] === 1;
}

export function shouldAutoRedeployOnCodeChange(
	config: AppAutoRedeployConfig,
	event: CodeChangeLandedEvent,
): { readonly matched: boolean; readonly reason?: "disabled" | "event_kind" | "paths_unmatched" } {
	if (!config.autoRedeploy) return { matched: false, reason: "disabled" };
	if (event.kind !== "landed") return { matched: false, reason: "event_kind" };
	const hit = event.paths.some((filePath) => config.paths.some((pattern) => globMatchesPath(pattern, filePath)));
	if (!hit) return { matched: false, reason: "paths_unmatched" };
	return { matched: true };
}

async function defaultHttpProbe(
	input: { readonly url: string; readonly expectStatus: number; readonly timeoutMs: number },
	signal: AbortSignal,
	lookup?: RoutineProbeDnsLookup,
): Promise<{ readonly ok: boolean; readonly status: number | null; readonly error?: string }> {
	const controller = new AbortController();
	const onAbort = () => controller.abort();
	signal.addEventListener("abort", onAbort, { once: true });
	const timer = setTimeout(() => controller.abort(), input.timeoutMs);
	try {
		const parsed = validateRoutineProbeUrl(input.url, false);
		const resolved = await resolveAndValidateProbeAddress(parsed, { allowLocalhost: false, lookup });
		const answer = await sendPinnedIpProbe(parsed, resolved, controller.signal);
		const ok = answer.status === input.expectStatus;
		return ok
			? { ok: true, status: answer.status }
			: {
					ok: false,
					status: answer.status,
					error: `Expected HTTP ${input.expectStatus}, received ${answer.status}`,
				};
	} catch (error) {
		if (signal.aborted) throw error;
		const message = error instanceof Error ? error.message : "Health probe failed";
		return { ok: false, status: null, error: message };
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", onAbort);
	}
}

async function probePinnedUpstreamHealth(
	upstreamAddr: string,
	healthPath: string,
	expectStatus: number,
	timeoutMs: number,
	signal: AbortSignal,
): Promise<{ readonly ok: boolean; readonly status: number | null; readonly error?: string }> {
	if (
		!upstreamAddr ||
		/[\s\u0000-\u001f\u007f/@?]/.test(upstreamAddr) ||
		!healthPath.startsWith("/") ||
		healthPath.startsWith("//") ||
		CONTROL_CHARS.test(healthPath) ||
		healthPath.length > 256
	) {
		return { ok: false, status: null, error: "Deployed upstream health target is invalid" };
	}
	let parsed: URL;
	try {
		parsed = new URL(`http://${upstreamAddr}${healthPath}`);
	} catch {
		return { ok: false, status: null, error: "Deployed upstream health target is malformed" };
	}
	const bareHost =
		parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]") ? parsed.hostname.slice(1, -1) : parsed.hostname;
	const family = isIP(bareHost);
	const port = parsed.port ? Number.parseInt(parsed.port, 10) : 0;
	if (parsed.host !== upstreamAddr || family === 0 || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
		return { ok: false, status: null, error: "Deployed upstream address must be a valid IP:port" };
	}
	const controller = new AbortController();
	const onAbort = () => controller.abort();
	signal.addEventListener("abort", onAbort, { once: true });
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const answer = await sendPinnedIpProbe(parsed, { address: bareHost, family }, controller.signal);
		const ok = answer.status === expectStatus;
		return ok
			? { ok: true, status: answer.status }
			: {
					ok: false,
					status: answer.status,
					error: `Expected HTTP ${expectStatus}, received ${answer.status}`,
				};
	} catch (error) {
		if (signal.aborted) throw error;
		const message = error instanceof Error ? error.message : "Health probe failed";
		return { ok: false, status: null, error: message };
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", onAbort);
	}
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
	if (ms <= 0) return Promise.resolve();
	return new Promise((resolvePromise, rejectPromise) => {
		if (signal.aborted) {
			rejectPromise(signal.reason ?? new Error("Aborted"));
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			rejectPromise(signal.reason ?? new Error("Aborted"));
		};
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolvePromise();
		}, ms);
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

export async function runPostLandAppAutoRedeploy(options: {
	readonly config: AppAutoRedeployConfig;
	readonly event: CodeChangeLandedEvent;
	readonly hooks: AppAutoRedeployHooks;
	readonly secretsManager?: CompanyMachineSecretsManager;
	readonly signal: AbortSignal;
}): Promise<AppAutoRedeployResult> {
	const { config, event, hooks, secretsManager, signal } = options;
	const check = shouldAutoRedeployOnCodeChange(config, event);
	if (!check.matched) {
		return { status: "skipped", reason: check.reason ?? "paths_unmatched" };
	}
	if (!COMMIT_SHA.test(event.mainAfter)) {
		throw new RangeError("Code change mainAfter SHA is invalid");
	}
	const execute = async (): Promise<AppAutoRedeployResult> => {
		signal.throwIfAborted();
		const previousReleaseId = await hooks.currentReleaseId(config.site, signal);

		let buildEnvPath: string | null = null;
		let buildMask = new CodingSecretMask();
		let deliveredBuild: Awaited<ReturnType<CompanyMachineSecretsManager["deliverBuild"]>> | null = null;
		if (hooks.loadBuildSecrets && secretsManager) {
			const buildBundle = await hooks.loadBuildSecrets(config.site, config.targetEnv, signal);
			if (buildBundle !== null) {
				deliveredBuild = await secretsManager.deliverBuild(buildBundle);
				buildEnvPath = deliveredBuild.envPath;
				buildMask = deliveredBuild.mask;
			}
		}

		let releaseId: string;
		try {
			const built = await hooks.build(
				{ site: config.site, commitSha: event.mainAfter, command: config.buildCommand, envPath: buildEnvPath },
				signal,
			);
			releaseId = built.releaseId;
		} catch (error) {
			if (signal.aborted) throw error;
			const rawMessage = error instanceof Error ? error.message : "Build failed";
			return {
				status: "build_failed",
				site: config.site,
				commitSha: event.mainAfter,
				rolledBack: false,
				error: maskAppLogText(buildMask, rawMessage),
			};
		} finally {
			if (deliveredBuild) {
				await deliveredBuild.scrub().catch(() => undefined);
			}
		}

		let runtimeEnvPath: string | null = null;
		let runtimeMask = new CodingSecretMask();
		let runtimeEnvUpdated = false;
		let previousRuntimeEnv: Buffer | null = null;
		try {
			if (config.injectRuntimeSecrets && !hooks.runtimeEnvManagedByReload) {
				if (!hooks.loadRuntimeSecrets || !secretsManager) {
					throw new Error("APP_SECRETS_DELIVERY_UNAVAILABLE");
				}
				previousRuntimeEnv = await secretsManager.snapshot(config.site);
				const loaded = await hooks.loadRuntimeSecrets(config.site, config.targetEnv, signal);
				const bundle: HostedAppSecretBundle = config.injectDatabaseUrl
					? loaded
					: {
							siteId: loaded.siteId,
							slug: loaded.slug,
							scope: loaded.scope,
							targetEnv: loaded.targetEnv,
							secrets: loaded.secrets,
							...(loaded.config === undefined ? {} : { config: loaded.config }),
							...(loaded.maskHistory === undefined ? {} : { maskHistory: loaded.maskHistory }),
						};
				const delivered = await secretsManager.deliver(bundle);
				runtimeEnvPath = delivered.envPath;
				runtimeMask = delivered.mask;
				runtimeEnvUpdated = true;
			}

			let lastError = "Health check failed";
			let reloadFailed = false;
			try {
				await hooks.reload(
					{
						site: config.site,
						commitSha: event.mainAfter,
						releaseId,
						command: config.reloadCommand,
						envPath: runtimeEnvPath,
					},
					signal,
				);
			} catch (error) {
				if (signal.aborted) throw error;
				reloadFailed = true;
				lastError = error instanceof Error ? error.message : "Reload failed";
			}

			if (!reloadFailed) {
				const probe = hooks.probeHealth ?? ((input, s) => defaultHttpProbe(input, s, hooks.lookup));
				for (let attempt = 1; attempt <= config.healthAttempts; attempt += 1) {
					signal.throwIfAborted();
					const result = await probe(
						{ url: config.healthUrl, expectStatus: config.healthExpectStatus, timeoutMs: config.healthTimeoutMs },
						signal,
					);
					if (result.ok) {
						return {
							status: "deployed",
							site: config.site,
							commitSha: event.mainAfter,
							releaseId,
							healthStatus: result.status,
							attempts: attempt,
						};
					}
					lastError = result.error ?? `Unhealthy response (${String(result.status ?? "no status")})`;
					if (attempt < config.healthAttempts) {
						await pause(config.healthIntervalMs, signal);
					}
				}
			}

			const maskedError = maskAppLogText(runtimeMask, lastError);
			if (runtimeEnvUpdated && secretsManager) {
				await secretsManager.restore(config.site, previousRuntimeEnv).catch(() => undefined);
			}
			try {
				await hooks.rollback(
					{
						site: config.site,
						previousReleaseId,
						failedReleaseId: releaseId,
						command: config.rollbackCommand,
					},
					signal,
				);
			} catch (rollbackFailure) {
				if (signal.aborted) throw rollbackFailure;
				const rawRollbackError = rollbackFailure instanceof Error ? rollbackFailure.message : "Rollback failed";
				const maskedRollbackError = maskAppLogText(runtimeMask, rawRollbackError);
				if (hooks.emitAppUnhealthy) {
					await hooks.emitAppUnhealthy(
						{
							site: config.site,
							status: "rollback_failed",
							restartCount: config.healthAttempts,
							error: `${maskedError}; rollback failed: ${maskedRollbackError}`,
						},
						signal,
					);
				}
				return {
					status: "rollback_failed",
					site: config.site,
					commitSha: event.mainAfter,
					failedReleaseId: releaseId,
					restoredReleaseId: previousReleaseId,
					error: maskedError,
					rollbackError: maskedRollbackError,
				};
			}

			if (hooks.emitAppUnhealthy) {
				await hooks.emitAppUnhealthy(
					{
						site: config.site,
						status: "rollback_triggered",
						restartCount: config.healthAttempts,
						error: maskedError,
					},
					signal,
				);
			}
			return {
				status: "rolled_back",
				site: config.site,
				commitSha: event.mainAfter,
				failedReleaseId: releaseId,
				restoredReleaseId: previousReleaseId,
				error: maskedError,
			};
		} finally {
			previousRuntimeEnv?.fill(0);
		}
	};
	return hooks.serialize ? await hooks.serialize(execute) : await execute();
}

export interface NativeEdgeAutoRedeployOptions {
	readonly control: { call(method: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> };
	readonly codeHostJobs: Pick<CodeHostJobs, "run">;
	readonly nativeEdge: NativeEdgeHostingConfig;
	readonly owner: string;
	readonly machineIdSha256: string;
	readonly readDeployConfig: (
		job: CodeHostJob,
		value: { repository: CloudCodingRepository; commitSha: string },
	) => Promise<{ rawConfig: string; paths: string[] } | null>;
	readonly exportSource: (
		job: CodeHostJob,
		value: { repository: CloudCodingRepository; tree: string; kind?: "static" | "server" | "hybrid" },
	) => Promise<{ sourceDir: string; cleanup?: () => Promise<void> }>;
	readonly serialize?: <T>(repoKey: string, fn: () => Promise<T>) => Promise<T>;
	readonly onRegistered?: (changeKey: string) => void;
}

const OCI_DIGEST_REF = /^[^\s\x00-\x1f]+@sha256:[0-9a-f]{64}$/;

interface ParsedAutoRedeploySiteState {
	readonly siteId: string;
	readonly slug: string;
	readonly currentDeploymentId: string;
	readonly currentImageRef: string;
	readonly tree: string;
	readonly dockerfile: string | null;
	readonly appPort: number;
	readonly healthPath: string;
	readonly idleTimeoutSec: number;
	readonly memoryMb: number;
	readonly vcpuLimit: number;
	readonly runtimeEnvConfig: Record<string, string>;
	readonly linkedDatabaseName: string | null;
	readonly hasGrantedSecrets: boolean;
}

function parseAutoRedeploySiteState(
	lookup: Record<string, unknown> | null,
	expectedSlug: string,
	targetEnv: HostedAppTargetEnv,
	fallbackTree: string,
): ParsedAutoRedeploySiteState | null {
	if (
		!lookup ||
		lookup.schema !== "qorpera.code-site-auto-redeploy/v1" ||
		lookup.found !== true ||
		lookup.kind !== "server" ||
		!isUuid(lookup.siteId) ||
		typeof lookup.slug !== "string" ||
		lookup.slug !== expectedSlug ||
		!isUuid(lookup.currentDeploymentId) ||
		typeof lookup.currentImageRef !== "string" ||
		!OCI_DIGEST_REF.test(lookup.currentImageRef)
	) {
		return null;
	}
	const runtimeEnvConfig: Record<string, string> = {};
	if (
		lookup.runtimeEnvConfig &&
		typeof lookup.runtimeEnvConfig === "object" &&
		!Array.isArray(lookup.runtimeEnvConfig)
	) {
		for (const [k, v] of Object.entries(lookup.runtimeEnvConfig as Record<string, unknown>)) {
			if (typeof v === "string") runtimeEnvConfig[k] = v;
		}
	}
	const healthPath =
		typeof lookup.healthPath === "string" &&
		lookup.healthPath.startsWith("/") &&
		!lookup.healthPath.startsWith("//") &&
		!CONTROL_CHARS.test(lookup.healthPath) &&
		lookup.healthPath.length <= 256
			? lookup.healthPath
			: "/";
	return {
		siteId: lookup.siteId,
		slug: lookup.slug,
		currentDeploymentId: lookup.currentDeploymentId,
		currentImageRef: lookup.currentImageRef,
		tree: typeof lookup.tree === "string" && COMMIT_SHA.test(lookup.tree) ? lookup.tree : fallbackTree,
		dockerfile: typeof lookup.dockerfile === "string" && lookup.dockerfile.length > 0 ? lookup.dockerfile : null,
		appPort: typeof lookup.appPort === "number" && Number.isSafeInteger(lookup.appPort) ? lookup.appPort : 3000,
		healthPath,
		idleTimeoutSec:
			typeof lookup.idleTimeoutSec === "number" && Number.isSafeInteger(lookup.idleTimeoutSec)
				? lookup.idleTimeoutSec
				: 900,
		memoryMb: typeof lookup.memoryMb === "number" && Number.isSafeInteger(lookup.memoryMb) ? lookup.memoryMb : 512,
		vcpuLimit: typeof lookup.vcpuLimit === "number" && Number.isFinite(lookup.vcpuLimit) ? lookup.vcpuLimit : 1,
		runtimeEnvConfig,
		linkedDatabaseName:
			typeof lookup.linkedDatabaseName === "string" && lookup.linkedDatabaseName.length > 0
				? lookup.linkedDatabaseName
				: null,
		hasGrantedSecrets:
			targetEnv === "prod" ? lookup.hasRuntimeProdSecrets === true : lookup.hasRuntimeDevSecrets === true,
	};
}

export function createNativeEdgeAutoRedeploy(
	options: NativeEdgeAutoRedeployOptions,
): (
	claim: CodingSessionClaim,
	landed: NonNullable<CodingExecutorPublication["landed"]>,
	signal: AbortSignal,
) => Promise<CodingAutoRedeployContext | null> {
	return async (claim, landed, signal) => {
		const repository = claim.repository;
		if (!repository || repository.host !== "qorpera" || landed.state === "unchanged") return null;
		const change = landed.change;
		if (change === null || !Number.isSafeInteger(change) || change < 1) return null;
		const appHostInternalUrl = options.nativeEdge.appHostInternalUrl;
		const appHostControlToken = options.nativeEdge.appHostControlToken;
		if (!appHostInternalUrl || !appHostControlToken) return null;

		const configResult = await options.codeHostJobs.run(
			claim.profileId,
			claim.environmentId,
			signal,
			(job) => options.readDeployConfig(job, { repository, commitSha: landed.mainSha }),
			{ yields: true },
		);
		if (!configResult) return null;

		const canInjectRuntimeSecrets = Boolean(options.nativeEdge.broker);
		const canInjectDatabaseUrl = Boolean(
			options.nativeEdge.companyDataUrl && options.nativeEdge.companyDataDirectLoginToken,
		);
		const parsedConfig = parseAppDeployConfig(configResult.rawConfig, {
			allowRuntimeSecretInjection: canInjectRuntimeSecrets,
			allowDatabaseUrlInjection: canInjectDatabaseUrl,
		});
		const match = shouldAutoRedeployOnCodeChange(parsedConfig, {
			kind: "landed",
			repo: `${repository.owner}/${repository.name}`,
			change: String(change),
			mainBefore: landed.mainBefore ?? null,
			mainAfter: landed.mainSha,
			paths: configResult.paths,
		});
		if (!match.matched) return null;

		const lookupSite = async (hookSignal: AbortSignal) =>
			(await options.control.call(
				"qorpera_code_site_for_auto_redeploy",
				{
					p_owner: options.owner,
					p_machine_id_sha256: options.machineIdSha256,
					p_environment_id: claim.environmentId,
					p_repository_owner: repository.owner,
					p_name: repository.name,
					p_change: change,
				},
				hookSignal,
			)) as Record<string, unknown> | null;

		const initialLookup = await lookupSite(signal);
		const initialState = parseAutoRedeploySiteState(
			initialLookup,
			parsedConfig.site,
			parsedConfig.targetEnv,
			landed.mainSha,
		);
		if (!initialState) return null;

		const buildEnvForState = (state: ParsedAutoRedeploySiteState) =>
			buildNativeAppEnvSpec({
				port: state.appPort,
				repositoryOwner: repository.owner,
				repositoryName: repository.name,
				companyDataUrl: options.nativeEdge.companyDataUrl,
				companyDataPublicUrl: options.nativeEdge.companyDataPublicUrl,
				objectStorageUrl: options.nativeEdge.objectStorageUrl,
				runtimeEnvConfig: state.runtimeEnvConfig,
			});

		const validateEnvCapabilities = (state: ParsedAutoRedeploySiteState) => {
			const injectSecrets = parsedConfig.injectRuntimeSecrets || state.hasGrantedSecrets;
			const injectDatabaseUrl = parsedConfig.injectDatabaseUrl || state.linkedDatabaseName !== null;
			if (injectSecrets && !canInjectRuntimeSecrets) {
				throw new Error("APP_SECRETS_BROKER_UNAVAILABLE");
			}
			if (parsedConfig.injectDatabaseUrl && !state.linkedDatabaseName) {
				throw new Error("APP_LINKED_DATABASE_NOT_CONFIGURED");
			}
			if (injectDatabaseUrl && !canInjectDatabaseUrl) {
				throw new Error("COMPANY_DATA_DIRECT_LOGIN_UNAVAILABLE");
			}
			return { shouldInjectSecrets: injectSecrets, shouldInjectDatabaseUrl: injectDatabaseUrl };
		};

		let siteState = initialState;
		let { shouldInjectSecrets, shouldInjectDatabaseUrl } = validateEnvCapabilities(siteState);
		let envSpec = buildEnvForState(siteState);
		const siteId = siteState.siteId;
		const slug = siteState.slug;
		const releaseImages = new Map<string, string>([[siteState.currentDeploymentId, siteState.currentImageRef]]);
		let freshLookupForBuild: Record<string, unknown> | null = null;
		let deployedUpstreamAddr: string | null = null;
		let startedNewOnAppHost = false;
		let promotedNewInDb = false;
		let provisionedNewDbLogin = false;

		const resolveDeployEnv = async (
			deploymentId: string,
			hookSignal: AbortSignal,
			directLoginGeneration?: string,
		) => {
			return await resolveAppRuntimeEnv({
				baseEnvSpec: envSpec,
				companyId: claim.profileId,
				siteId,
				environmentId: claim.environmentId,
				deploymentId,
				...(directLoginGeneration !== undefined ? { directLoginGeneration } : {}),
				targetEnv: parsedConfig.targetEnv,
				hasRuntimeSecrets: shouldInjectSecrets,
				linkedDatabaseName: shouldInjectDatabaseUrl ? siteState.linkedDatabaseName : null,
				nativeEdge: options.nativeEdge,
				signal: hookSignal,
			});
		};
		const revokeDirectLoginBestEffort = async (principal: string, generation?: string): Promise<void> => {
			if (!options.nativeEdge.companyDataUrl || !options.nativeEdge.companyDataDirectLoginToken) return;
			await revokeCompanyDataDirectLogin({
				companyDataUrl: options.nativeEdge.companyDataUrl,
				directLoginToken: options.nativeEdge.companyDataDirectLoginToken,
				environmentId: claim.environmentId,
				database: null,
				principal,
				...(generation !== undefined ? { generation } : {}),
				fetchImpl: options.nativeEdge.companyDataFetchImpl,
				signal: AbortSignal.timeout(5_000),
			}).catch(() => undefined);
		};
		const repoKey = `${claim.environmentId}:${repository.owner.toLowerCase()}/${repository.name.toLowerCase()}`;
		const changeKey = `${repoKey}:${change}`;

		const switchLiveDeployment = async (
			deploymentId: string,
			upstreamAddr: string,
			mode: "release" | "back",
			hookSignal: AbortSignal,
		): Promise<void> => {
			const switched = (await options.control.call(
				"qorpera_code_site_auto_redeploy_switch",
				{
					p_owner: options.owner,
					p_machine_id_sha256: options.machineIdSha256,
					p_environment_id: claim.environmentId,
					p_site_id: siteId,
					p_deployment_id: deploymentId,
					p_upstream_addr: upstreamAddr,
					p_mode: mode,
				},
				hookSignal,
			)) as Record<string, unknown> | null;
			if (
				!switched ||
				switched.schema !== "qorpera.code-site-auto-redeploy-switch/v1" ||
				switched.state !== "live"
			) {
				const code = typeof switched?.code === "string" ? switched.code : String(switched?.state ?? "UNCONFIRMED");
				throw new Error(`AUTO_REDEPLOY_SWITCH_FAILED_${code}`);
			}
		};

		return {
			rawConfig: configResult.rawConfig,
			siteId,
			paths: configResult.paths,
			allowRuntimeSecretInjection: canInjectRuntimeSecrets,
			allowDatabaseUrlInjection: canInjectDatabaseUrl,
			hooks: {
				runtimeEnvManagedByReload: true,
				...(options.serialize ? { serialize: <T>(fn: () => Promise<T>) => options.serialize!(repoKey, fn) } : {}),
				currentReleaseId: async (_site, hookSignal) => {
					const fresh = await lookupSite(hookSignal);
					const refreshed = parseAutoRedeploySiteState(
						fresh,
						parsedConfig.site,
						parsedConfig.targetEnv,
						landed.mainSha,
					);
					if (!refreshed || refreshed.siteId !== siteId) {
						throw new Error("AUTO_REDEPLOY_SITE_UNAVAILABLE");
					}
					siteState = refreshed;
					({ shouldInjectSecrets, shouldInjectDatabaseUrl } = validateEnvCapabilities(siteState));
					envSpec = buildEnvForState(siteState);
					releaseImages.set(siteState.currentDeploymentId, siteState.currentImageRef);
					freshLookupForBuild = fresh;
					deployedUpstreamAddr = null;
					startedNewOnAppHost = false;
					promotedNewInDb = false;
					provisionedNewDbLogin = false;
					return siteState.currentDeploymentId;
				},
				build: async (_input, hookSignal) => {
					const fresh = freshLookupForBuild ?? (await lookupSite(hookSignal));
					freshLookupForBuild = null;
					if (
						fresh &&
						fresh.schema === "qorpera.code-site-auto-redeploy/v1" &&
						fresh.found === true &&
						isUuid(fresh.existingDeploymentId) &&
						typeof fresh.existingImageRef === "string" &&
						OCI_DIGEST_REF.test(fresh.existingImageRef)
					) {
						if (fresh.existingDeploymentId === siteState.currentDeploymentId) {
							throw new Error("AUTO_REDEPLOY_UNCHANGED_DEPLOYMENT");
						}
						releaseImages.set(fresh.existingDeploymentId, fresh.existingImageRef);
						return { releaseId: fresh.existingDeploymentId };
					}
					const exported = await options.codeHostJobs.run(
						claim.profileId,
						claim.environmentId,
						hookSignal,
						(job) =>
							options.exportSource(job, {
								repository,
								tree: siteState.tree,
								kind: "server",
							}),
						{ yields: true },
					);
					try {
						const builderFn: BuildAppImageFn =
							options.nativeEdge.buildAppImage ??
							((buildInput, buildSignal) =>
								buildAppImageWithScript(
									options.nativeEdge.builderScriptPath ??
										"/usr/local/libexec/qorpera-web-hosting/builder-railpack.sh",
									buildInput,
									buildSignal,
								));
						const built = await builderFn(
							{
								target: {
									companyId: claim.profileId,
									environmentId: claim.environmentId,
									owner: repository.owner,
									name: repository.name,
								},
								change,
								tree: siteState.tree,
								sourceDir: exported.sourceDir,
								dockerfile: siteState.dockerfile,
								port: siteState.appPort,
								registryPrefix: options.nativeEdge.registryPrefix ?? "127.0.0.1:5000/qorpera-apps",
							},
							hookSignal,
						);
						if (!OCI_DIGEST_REF.test(built.ociImageRef)) {
							throw new Error("APP_IMAGE_REF_INVALID");
						}
						const manifestSha256 = createHash("sha256").update(`server:${siteState.tree}`, "utf8").digest("hex");
						const registered = (await options.control.call(
							"qorpera_web_code_deployment_register",
							{
								p_owner: options.owner,
								p_machine_id_sha256: options.machineIdSha256,
								p_environment_id: claim.environmentId,
								p_repository_owner: repository.owner,
								p_name: repository.name,
								p_change: change,
								p_kind: "server",
								p_manifest_sha256: manifestSha256,
								p_manifest_json: {
									files: {},
									redirects: [],
									headers: [],
									spa_fallback: null,
									not_found_page: null,
								},
								p_file_count: 0,
								p_total_bytes: 0,
								p_oci_image_ref: built.ociImageRef,
								p_app_port: siteState.appPort,
								p_health_path: siteState.healthPath,
								p_idle_timeout_sec: siteState.idleTimeoutSec,
								p_memory_mb: siteState.memoryMb,
								p_vcpu_limit: siteState.vcpuLimit,
								p_has_credential_inputs: false,
								p_upstream_addr: null,
								p_env_spec: envSpec,
							},
							hookSignal,
						)) as Record<string, unknown> | null;
						if (
							!registered ||
							registered.schema !== "qorpera.web-code-deployment/v1" ||
							(registered.state !== "ready" && registered.state !== "live" && registered.state !== "kept") ||
							!isUuid(registered.deploymentId)
						) {
							const code =
								typeof registered?.code === "string"
									? registered.code
									: String(registered?.state ?? "UNCONFIRMED");
							throw new Error(`AUTO_REDEPLOY_REGISTER_FAILED_${code}`);
						}
						if (registered.deploymentId === siteState.currentDeploymentId) {
							throw new Error("AUTO_REDEPLOY_UNCHANGED_DEPLOYMENT");
						}
						options.onRegistered?.(changeKey);
						releaseImages.set(registered.deploymentId, built.ociImageRef);
						return { releaseId: registered.deploymentId };
					} finally {
						if (exported.cleanup) {
							await exported.cleanup().catch(() => undefined);
						}
					}
				},
				reload: async (input, hookSignal) => {
					const ociImageRef = releaseImages.get(input.releaseId);
					if (!ociImageRef) throw new Error("AUTO_REDEPLOY_IMAGE_MISSING");
					const resolved = await resolveDeployEnv(input.releaseId, hookSignal);
					provisionedNewDbLogin = resolved.secretNames.includes("DATABASE_URL");
					let deployed: { upstreamAddr: string };
					try {
						deployed = await triggerBlueGreenAppDeploy({
							appHostInternalUrl,
							controlToken: appHostControlToken,
							deploymentId: input.releaseId,
							siteId,
							slug,
							ociImageRef,
							healthPath: siteState.healthPath,
							idleTimeoutSec: siteState.idleTimeoutSec,
							memoryMb: siteState.memoryMb,
							vcpuLimit: siteState.vcpuLimit,
							env: resolved.runtimeEnv,
							mask: resolved.mask,
							...(options.nativeEdge.appHostFetchImpl ? { fetchImpl: options.nativeEdge.appHostFetchImpl } : {}),
							signal: hookSignal,
						});
					} catch (error) {
						if (isDefiniteAppHostDeployRefusal(error)) {
							if (provisionedNewDbLogin) {
								await revokeDirectLoginBestEffort(input.releaseId);
							}
						} else {
							startedNewOnAppHost = true;
						}
						if (error instanceof Error) {
							const masked = maskAppLogText(resolved.mask, error.message);
							if (masked !== error.message) throw new Error(masked);
						}
						throw error;
					}
					startedNewOnAppHost = true;
					deployedUpstreamAddr = deployed.upstreamAddr;
					await switchLiveDeployment(input.releaseId, deployed.upstreamAddr, "release", hookSignal);
					promotedNewInDb = true;
				},
				probeHealth: async (input, hookSignal) => {
					if (!deployedUpstreamAddr) {
						return { ok: false, status: null, error: "Deployed upstream address unavailable" };
					}
					return await probePinnedUpstreamHealth(
						deployedUpstreamAddr,
						siteState.healthPath,
						input.expectStatus,
						input.timeoutMs,
						hookSignal,
					);
				},
				rollback: async (input, hookSignal) => {
					if (!input.previousReleaseId || (!startedNewOnAppHost && !promotedNewInDb)) return;
					const previousImage = releaseImages.get(input.previousReleaseId);
					if (!previousImage) throw new Error("AUTO_REDEPLOY_PREVIOUS_IMAGE_MISSING");
					const rollbackGeneration = input.failedReleaseId;
					const resolved = await resolveDeployEnv(input.previousReleaseId, hookSignal, rollbackGeneration);
					const provisionedRollbackDbLogin = resolved.secretNames.includes("DATABASE_URL");
					let restored: { upstreamAddr: string };
					try {
						restored = await triggerBlueGreenAppDeploy({
							appHostInternalUrl,
							controlToken: appHostControlToken,
							deploymentId: input.previousReleaseId,
							siteId,
							slug,
							ociImageRef: previousImage,
							healthPath: siteState.healthPath,
							idleTimeoutSec: siteState.idleTimeoutSec,
							memoryMb: siteState.memoryMb,
							vcpuLimit: siteState.vcpuLimit,
							env: resolved.runtimeEnv,
							mask: resolved.mask,
							...(options.nativeEdge.appHostFetchImpl ? { fetchImpl: options.nativeEdge.appHostFetchImpl } : {}),
							signal: hookSignal,
						});
					} catch (error) {
						if (provisionedRollbackDbLogin && isDefiniteAppHostDeployRefusal(error)) {
							await revokeDirectLoginBestEffort(input.previousReleaseId, rollbackGeneration);
						}
						if (error instanceof Error) {
							const masked = maskAppLogText(resolved.mask, error.message);
							if (masked !== error.message) throw new Error(masked);
						}
						throw error;
					}
					if (promotedNewInDb) {
						await switchLiveDeployment(input.previousReleaseId, restored.upstreamAddr, "back", hookSignal);
					}
					if (provisionedNewDbLogin) {
						await revokeDirectLoginBestEffort(input.failedReleaseId);
					}
				},
			},
		};
	};
}
