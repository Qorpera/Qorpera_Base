import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createSocket } from "node:dgram";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { readCodeChecks } from "../src/code-checks.ts";
import { codeSiteCollectAnswer, codeSiteReported } from "../src/code-site.ts";
import { type CodeSiteUploadFile, CodeSiteUploads } from "../src/code-site-uploads.ts";
import { CompanyMachineSecretsManager, maskAppLogText } from "../src/company-machine-secrets.ts";
import {
	APP_HOST_CONTROL_TIMEOUT_MS,
	APP_HOST_DEPLOY_TIMEOUT_MS,
	AppHostDeployFailed,
	buildNativeAppEnvSpec,
	createRepoBuildSerializer,
	deployCodeSiteToNativeEdge,
	fetchAppLogs,
	isDefiniteAppHostDeployRefusal,
	NATIVE_WEB_HOSTING_RPCS,
	parseNativeCodeSiteSpec,
	provisionCompanyDataDirectLogin,
	resolveAppRuntimeEnv,
	revokeCompanyDataDirectLogin,
	stopHostedAppDeployment,
	triggerBlueGreenAppDeploy,
} from "../src/native-webapp-deploy.ts";
import { parseHeadersFile, parseRedirectsFile, uploadSiteBlobsToEdge } from "../src/site-blob-upload.ts";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const ROUTER_BIN = join(REPO_ROOT, "crates/qorpera-web-router/target/debug/qorpera-web-router");
const APP_HOST_BIN = join(REPO_ROOT, "crates/qorpera-app-host/target/debug/qorpera-app-host");

const BLOB_SHA = "a".repeat(40);
const TREE_SHA = "b".repeat(40);
const COMPANY = "11111111-1111-4111-8111-111111111111";
const ENVIRONMENT = "22222222-2222-4222-8222-222222222222";
const SITE_ID = "33333333-3333-4333-8333-333333333333";
const VERSION_ID = "44444444-4444-4444-8444-444444444444";
const DEPLOYMENT_ID = "55555555-5555-4555-8555-555555555555";
const MACHINE_SHA = "c".repeat(64);
const IMAGE_REF = `127.0.0.1:5000/qorpera-apps/demo@sha256:${"d".repeat(64)}`;

function makeFile(path: string, body: string): CodeSiteUploadFile {
	const content = new TextEncoder().encode(body);
	const sha256 = createHash("sha256").update(content).digest("hex");
	return { path, bytes: content.byteLength, sha256, content };
}

function readChecksObj(obj: Record<string, unknown>) {
	return readCodeChecks({
		blob: BLOB_SHA,
		entry: { kind: "file", bytes: new TextEncoder().encode(JSON.stringify(obj)) },
	});
}

async function freePort(): Promise<number> {
	return await new Promise((resolvePort, reject) => {
		const srv = createServer();
		srv.listen(0, "127.0.0.1", () => {
			const address = srv.address();
			if (!address || typeof address === "string") {
				srv.close();
				reject(new Error("no port"));
				return;
			}
			const port = address.port;
			srv.close(() => resolvePort(port));
		});
		srv.on("error", reject);
	});
}

async function waitForHealth(url: string, timeoutMs = 8000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const res = await fetch(url);
			if (res.ok) return;
		} catch {}
		await new Promise((r) => setTimeout(r, 100));
	}
	throw new Error(`Timed out waiting for ${url}`);
}

describe("checks.json static, server, and hybrid site recipes", () => {
	const baseChecks = [{ name: "build", run: "npm run build" }];

	it("parses server webapp recipes without requiring a static folder", () => {
		const read = readChecksObj({
			checks: baseChecks,
			site: {
				kind: "server",
				name: "booking-app",
				title: "Booking App",
				port: 3000,
				healthPath: "/api/health",
				dockerfile: "Dockerfile",
				idleTimeoutSec: 600,
				memoryMb: 1024,
				vcpuLimit: 2,
			},
		});
		expect(read.state).toBe("ok");
		if (read.state !== "ok") return;
		expect(read.site).toEqual({
			folder: ".",
			name: "booking-app",
			title: "Booking App",
			kind: "server",
			port: 3000,
			healthPath: "/api/health",
			dockerfile: "Dockerfile",
			idleTimeoutSec: 600,
			memoryMb: 1024,
			vcpuLimit: 2,
		});
	});

	it("parses hybrid and SPA recipes and rejects invalid values", () => {
		const hybrid = readChecksObj({
			checks: baseChecks,
			site: {
				kind: "hybrid",
				folder: "dist/client",
				port: 8080,
				spaFallback: "index.html",
			},
		});
		expect(hybrid.state).toBe("ok");
		if (hybrid.state === "ok") {
			expect(hybrid.site?.kind).toBe("hybrid");
			expect(hybrid.site?.folder).toBe("dist/client");
			expect(hybrid.site?.spaFallback).toBe("index.html");
		}

		const missingFolder = readChecksObj({
			checks: baseChecks,
			site: { kind: "hybrid", port: 8080 },
		});
		expect(missingFolder.state).toBe("refused");

		const badPort = readChecksObj({
			checks: baseChecks,
			site: { kind: "server", port: 70000 },
		});
		expect(badPort.state).toBe("refused");

		const badHealth = readChecksObj({
			checks: baseChecks,
			site: { kind: "server", healthPath: "health" },
		});
		expect(badHealth.state).toBe("refused");
	});

	it("emits v2 code-site report for server/hybrid and parses v2 collect answers", () => {
		const parsed = codeSiteCollectAnswer(`tree ${TREE_SHA}\nfiles 0\nbytes 0\n`, 0, { allowEmpty: true });
		expect(parsed).toEqual({ made: { tree: TREE_SHA, files: 0, bytes: 0 } });
		expect(codeSiteCollectAnswer(`tree ${TREE_SHA}\nfiles 0\nbytes 0\n`, 0)).toBeNull();

		const reported = codeSiteReported({
			state: "made",
			tree: TREE_SHA,
			files: 0,
			bytes: 0,
			folder: ".",
			name: "booking-app",
			title: "Booking App",
			kind: "server",
			port: 3000,
			healthPath: "/api/health",
		});
		expect(reported).toEqual({
			state: "made",
			site: {
				schema: "qorpera.code-site/v2",
				kind: "server",
				tree: TREE_SHA,
				files: 0,
				bytes: 0,
				folder: ".",
				name: "booking-app",
				title: "Booking App",
				port: 3000,
				healthPath: "/api/health",
			},
		});
		expect(parseNativeCodeSiteSpec(reported?.site)).toMatchObject({
			schema: "qorpera.code-site/v2",
			kind: "server",
			port: 3000,
			healthPath: "/api/health",
		});
	});
});

describe("_redirects and _headers parsing", () => {
	it("parses Cloudflare/Netlify compatible _redirects and _headers", () => {
		const redirects = parseRedirectsFile(
			["# comment", "/old/* /new/:splat 301", "/app/* /index.html 200", "/blog https://blog.example.dk/ 302"].join(
				"\n",
			),
		);
		expect(redirects).toEqual([
			{ from: "/old/*", to: "/new/:splat", status: 301 },
			{ from: "/app/*", to: "/index.html", status: 200 },
			{ from: "/blog", to: "https://blog.example.dk/", status: 302 },
		]);

		const headers = parseHeadersFile(
			[
				"/assets/*",
				"  Cache-Control: public, max-age=31536000",
				"  X-Custom-Tag: v1",
				"/*",
				"  X-Frame-Options: DENY",
			].join("\n"),
		);
		expect(headers).toEqual([
			{ path_prefix: "/assets/", headers: { "cache-control": "public, max-age=31536000", "x-custom-tag": "v1" } },
			{ path_prefix: "/", headers: { "x-frame-options": "DENY" } },
		]);
	});
});

describe("CodeSiteUploads with nativeEdge for static and full-stack webapps", () => {
	it("uploads static assets to blob store and builds server webapps into native deployments", async () => {
		expect(NATIVE_WEB_HOSTING_RPCS).toEqual([
			"qorpera_web_code_deployment_register",
			"qorpera_code_site_for_auto_redeploy",
			"qorpera_code_site_auto_redeploy_switch",
			"qorpera_emit_app_unhealthy_routine_wakes",
		]);
		expect(
			buildNativeAppEnvSpec({
				port: 3000,
				repositoryOwner: "company",
				repositoryName: "booking",
				companyDataUrl: "http://127.0.0.1:8088",
			}),
		).toEqual({
			PORT: "3000",
			NODE_ENV: "production",
			QORPERA_REPOSITORY: "company/booking",
			QORPERA_COMPANY_DATA_URL: "http://127.0.0.1:8088",
		});

		const storedBlobs = new Map<string, Uint8Array>();
		const blobFetch = vi.fn(async (url: string, init: { method: "HEAD" | "PUT" | "POST"; body?: Uint8Array }) => {
			if (init.method === "POST" && url.endsWith("/_internal/blobs/exists")) {
				const parsed = JSON.parse(new TextDecoder().decode(init.body)) as { hashes: string[] };
				return {
					status: 200,
					json: async () => ({ existing: parsed.hashes.filter((h) => storedBlobs.has(h)) }),
				};
			}
			const sha = url.split("/").at(-1) as string;
			if (init.method === "HEAD") return { status: storedBlobs.has(sha) ? 200 : 404 };
			if (init.body) storedBlobs.set(sha, init.body);
			return { status: 201 };
		});
		const buildAppImage = vi.fn(async () => ({ ociImageRef: IMAGE_REF, builtMs: 42 }));
		const registeredCalls: Record<string, unknown>[] = [];

		const control = {
			call: vi.fn(async (method: string, args: Record<string, unknown>) => {
				if (method === "qorpera_code_sites_due") {
					return {
						schema: "qorpera.code-sites-due/v1",
						sites: [
							{
								companyId: COMPANY,
								environmentId: ENVIRONMENT,
								owner: "company",
								name: "marketing",
								change: 5,
								site: {
									schema: "qorpera.code-site/v1",
									tree: TREE_SHA,
									files: 2,
									bytes: 60,
									folder: "dist",
									name: "nordic-marketing",
									title: "Nordic Marketing",
								},
							},
							{
								companyId: COMPANY,
								environmentId: ENVIRONMENT,
								owner: "company",
								name: "booking",
								change: 8,
								site: {
									schema: "qorpera.code-site/v2",
									kind: "server",
									tree: TREE_SHA,
									files: 0,
									bytes: 0,
									folder: ".",
									name: "booking-app",
									title: "Booking App",
									port: 3000,
									healthPath: "/health",
								},
							},
						],
					};
				}
				if (method === "qorpera_web_code_deployment_register") {
					registeredCalls.push(args);
					return {
						schema: "qorpera.web-code-deployment/v1",
						state: "ready",
						siteId: SITE_ID,
						slug: args.p_name === "booking" ? "booking-app" : "nordic-marketing",
						versionId: VERSION_ID,
						deploymentId: DEPLOYMENT_ID,
						versionNumber: 1,
						kind: args.p_kind,
					};
				}
				throw new Error(`unexpected rpc ${method}`);
			}),
		};

		const staticFiles = [
			makeFile("index.html", "<html><body>Hej</body></html>"),
			makeFile("_redirects", "/old / 301\n"),
		];
		const manifestSha256 = createHash("sha256")
			.update(staticFiles.map((f) => `${f.path}\t${f.sha256}\t${f.bytes}`).join("\n"))
			.digest("hex");

		const uploads = new CodeSiteUploads({
			control,
			hosts: {
				run: async (_c, _e, _s, fn) => await fn({} as Parameters<typeof fn>[0], {} as Parameters<typeof fn>[1]),
			},
			read: async () => ({ files: staticFiles, manifestSha256 }),
			owner: "node-1",
			machineIdSha256: MACHINE_SHA,
			nativeEdge: {
				routerInternalUrl: "http://127.0.0.1:8094",
				controlToken: "edge-token",
				buildAppImage,
				fetchImpl: blobFetch,
			},
		});

		const result = await uploads.pass(new AbortController().signal);
		expect(result).toEqual({ uploaded: 2, failed: 0 });
		expect(storedBlobs.size).toBe(1);
		expect(buildAppImage).toHaveBeenCalledTimes(1);
		expect(registeredCalls).toHaveLength(2);
		expect(registeredCalls[0]).toMatchObject({
			p_name: "marketing",
			p_kind: "static",
			p_file_count: 1,
			p_oci_image_ref: null,
		});
		expect((registeredCalls[0]?.p_manifest_json as { redirects: unknown[] }).redirects).toEqual([
			{ from: "/old", to: "/", status: 301 },
		]);
		expect(registeredCalls[1]).toMatchObject({
			p_name: "booking",
			p_kind: "server",
			p_file_count: 0,
			p_oci_image_ref: IMAGE_REF,
			p_app_port: 3000,
			p_health_path: "/health",
		});

		const blueGreen = await triggerBlueGreenAppDeploy({
			appHostInternalUrl: "http://127.0.0.1:8096",
			controlToken: "app-token",
			deploymentId: DEPLOYMENT_ID,
			siteId: SITE_ID,
			ociImageRef: IMAGE_REF,
			healthPath: "/health",
			idleTimeoutSec: 600,
			memoryMb: 512,
			vcpuLimit: 1,
			env: { PORT: "3000" },
			fetchImpl: async () => ({ status: 200, body: JSON.stringify({ upstream_addr: "127.0.0.1:41234" }) }),
		});
		expect(blueGreen).toEqual({ upstreamAddr: "127.0.0.1:41234" });
	});

	it("registers server uploads without prematurely deploying ready versions, masks fetched logs, and emits app_unhealthy on deploy failure", async () => {
		const rootDir = await mkdtemp(join(tmpdir(), "qorpera-webapp-secrets-"));
		const secretsManager = new CompanyMachineSecretsManager({ rootDir, verifyTmpfs: async () => true });
		try {
			const controlCalls: { method: string; args: Record<string, unknown> }[] = [];
			const control = {
				call: vi.fn(async (method: string, args: Record<string, unknown>) => {
					controlCalls.push({ method, args });
					if (method === "qorpera_web_code_deployment_register") {
						return {
							schema: "qorpera.web-code-deployment/v1",
							state: "ready",
							siteId: SITE_ID,
							slug: "booking-app",
							versionId: VERSION_ID,
							deploymentId: DEPLOYMENT_ID,
							versionNumber: 2,
							kind: "server",
						};
					}
					return { schema: "qorpera.app-unhealthy-wakes/v1", state: "emitted", wakes: 1, skipped: 0, wakeIds: [] };
				}),
			};
			const appHostFetch = vi.fn(async () => ({
				status: 200,
				body: JSON.stringify({ upstream_addr: "127.0.0.1:41230" }),
			}));

			const uploaded = await deployCodeSiteToNativeEdge({
				control,
				owner: "node-1",
				machineIdSha256: MACHINE_SHA,
				target: { companyId: COMPANY, environmentId: ENVIRONMENT, owner: "company", name: "booking" },
				change: 9,
				spec: parseNativeCodeSiteSpec({
					schema: "qorpera.code-site/v2",
					kind: "server",
					tree: TREE_SHA,
					files: 0,
					bytes: 0,
					folder: ".",
					name: "booking-app",
					title: "Booking App",
					port: 3000,
					healthPath: "/health",
				})!,
				files: [],
				edge: {
					routerInternalUrl: "http://127.0.0.1:8094",
					controlToken: "edge-token",
					appHostInternalUrl: "http://127.0.0.1:8096",
					appHostControlToken: "app-token",
					appHostFetchImpl: appHostFetch,
					buildAppImage: async () => ({ ociImageRef: IMAGE_REF, builtMs: 12 }),
				},
				signal: new AbortController().signal,
			});
			expect(uploaded.state).toBe("ready");
			expect(appHostFetch).not.toHaveBeenCalled();

			const runtimeSecret = "sk-runtime-secret-value-999999";
			await secretsManager.deliver({
				siteId: SITE_ID,
				slug: "booking-app",
				scope: "runtime",
				targetEnv: "prod",
				secrets: { OPENAI_API_KEY: runtimeSecret },
			});
			const logs = await fetchAppLogs({
				appHostInternalUrl: "http://127.0.0.1:8096",
				controlToken: "app-token",
				deploymentId: DEPLOYMENT_ID,
				secretsManager,
				slug: "booking-app",
				fetchImpl: async () => ({
					status: 200,
					body: JSON.stringify({
						entries: [{ ts_ms: 1, stream: "stdout", line: `using key ${runtimeSecret}` }],
					}),
				}),
			});
			expect(logs[0]?.line).not.toContain(runtimeSecret);

			await expect(
				triggerBlueGreenAppDeploy({
					appHostInternalUrl: "http://127.0.0.1:8096",
					controlToken: "app-token",
					deploymentId: DEPLOYMENT_ID,
					siteId: SITE_ID,
					slug: "booking-app",
					environmentId: ENVIRONMENT,
					control,
					ociImageRef: IMAGE_REF,
					healthPath: "/health",
					idleTimeoutSec: 600,
					memoryMb: 512,
					vcpuLimit: 1,
					env: { PORT: "3000" },
					fetchImpl: async () => ({ status: 503, body: "unhealthy" }),
				}),
			).rejects.toThrow("APP_HOST_NOT_AVAILABLE\n");

			expect(controlCalls).toContainEqual({
				method: "qorpera_emit_app_unhealthy_routine_wakes",
				args: {
					p_environment_id: ENVIRONMENT,
					p_site_id: SITE_ID,
					p_event: {
						status: "deploy_failed",
						restartCount: 0,
						error: expect.stringMatching(/^APP_HOST_NOT_AVAILABLE\n.*no fault of this work/),
					},
				},
			});

			for (const status of [400, 401, 403, 404, 409, 422]) {
				expect(isDefiniteAppHostDeployRefusal(new AppHostDeployFailed(status, "")), String(status)).toBe(true);
			}
			for (const status of [408, 429, 500, 502, 503, 504]) {
				expect(isDefiniteAppHostDeployRefusal(new AppHostDeployFailed(status, "")), String(status)).toBe(false);
			}
			expect(isDefiniteAppHostDeployRefusal(new Error("TimeoutError"))).toBe(false);

			const abortedController = new AbortController();
			abortedController.abort(new Error("caller-aborted"));
			let unhealthySignalAborted: boolean | null = null;
			let emittedUnhealthyError = "";
			const secretToken = "sk-live-unhealthy-leak-test-987654";
			await expect(
				triggerBlueGreenAppDeploy({
					appHostInternalUrl: "http://127.0.0.1:8096",
					controlToken: "app-control-secret-token",
					deploymentId: DEPLOYMENT_ID,
					siteId: SITE_ID,
					slug: "booking-app",
					environmentId: ENVIRONMENT,
					control: {
						call: async (_method, args, sig) => {
							unhealthySignalAborted = sig.aborted;
							emittedUnhealthyError = String((args.p_event as { error?: string }).error ?? "");
							return { ok: true };
						},
					},
					ociImageRef: IMAGE_REF,
					healthPath: "/health",
					idleTimeoutSec: 600,
					memoryMb: 512,
					vcpuLimit: 1,
					env: { PORT: "3000", STRIPE_KEY: secretToken },
					signal: abortedController.signal,
					fetchImpl: async () => {
						throw new Error(`boom with ${secretToken} and app-control-secret-token`);
					},
				}),
			).rejects.toThrow(/boom/);
			expect(unhealthySignalAborted).toBe(false);
			expect(emittedUnhealthyError).not.toContain(secretToken);
			expect(emittedUnhealthyError).not.toContain("app-control-secret-token");
			expect(emittedUnhealthyError).toContain("***");
		} finally {
			await rm(rootDir, { recursive: true, force: true });
		}
	});

	describe("whose fault it is that an app does not come up", () => {
		const held = /^(PREVIEW_BUILD_FAILED|PREVIEW_BUILD_TOO_LARGE|APP_HOST_DEPLOY_FAILED_(400|409|422))/;
		const failed = (reason: string, status = 422) =>
			new AppHostDeployFailed(status, JSON.stringify({ error: reason }));

		it.each([
			[
				"health_check_failed: status_500",
				"The app answers its health check with the status 500, and not with success.",
			],
			[
				"health_check_failed: status_404",
				"The app answers its health check with the status 404, and not with success.",
			],
			...[
				"not_ready",
				"connect_timeout",
				"connect: Connection refused (os error 111)",
				"handshake_timeout",
				"handshake: connection closed",
				"request: connection closed before message completed",
				"response_timeout",
			].map((why) => [`health_check_failed: ${why}`, "Nothing answered on the app's address within the time."]),
			["oci_image_exceeds_max_size", "The built app is too large to start."],
			["oci_image_exceeds_max_uncompressed_size", "The built app is too large to start."],
		])("is the app's: %s", (reason, says) => {
			const error = failed(reason as string);
			expect(error.message).toBe(`APP_HOST_DEPLOY_FAILED_422 APP_START_FAILED\n${says}`);
			expect(error.isTheApps).toBe(true);
			expect(error.message).toMatch(held);
		});

		it.each([
			["web_app_budget_exceeded: total memory 9 exceeds limit 8", 422],
			["port_reservation_exhausted", 422],
			["lxd_request_timeout", 422],
			["deploy_task_panicked", 422],
			["something nobody has heard of", 422],
			["health_check_failed: something nobody has heard of", 422],
			["health_check_failed: status_500", 503],
			["invalid_json: expected value", 400],
		])("is ours: %s (%i)", (reason, status) => {
			const error = failed(reason as string, status as number);
			expect(error.message).toMatch(/^APP_HOST_NOT_AVAILABLE\n.*no fault of this work.*a session may finish\.$/);
			expect(error.message).not.toContain(reason);
			expect(error.message).not.toMatch(held);
			expect(error).toMatchObject({ isTheApps: false, reason, status });
		});

		it.each(["", "unhealthy", "[]", '{"error":7}', "null"])(
			"is ours when the host's answer is no reason: %s",
			(body) => {
				expect(new AppHostDeployFailed(422, body)).toMatchObject({ isTheApps: false, reason: "" });
			},
		);

		const deploys = (thrown: Error, signal?: AbortSignal) =>
			triggerBlueGreenAppDeploy({
				appHostInternalUrl: "http://app-host.invalid",
				controlToken: "control-token",
				deploymentId: "7a000000-0000-4000-8000-000000000001",
				siteId: "7a000000-0000-4000-8000-000000000002",
				ociImageRef: "image",
				healthPath: "/",
				idleTimeoutSec: 60,
				memoryMb: 256,
				vcpuLimit: 1,
				env: {},
				fetchImpl: async () => {
					throw thrown;
				},
				...(signal ? { signal } : {}),
			}).catch((error: unknown) => error);

		it.each([
			[new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }), "fetch failed: ECONNREFUSED"],
			[
				new DOMException("The operation was aborted due to timeout", "TimeoutError"),
				"The operation was aborted due to timeout",
			],
		])("is ours when the host gives no answer, and nobody knows whether the app runs: %s", async (thrown, reason) => {
			const error = await deploys(thrown);
			expect(error).toMatchObject({ isTheApps: false, status: 0, reason });
			expect((error as Error).message).toMatch(/^APP_HOST_NOT_AVAILABLE\n/);
			expect((error as Error).message).not.toContain(reason);
			expect(isDefiniteAppHostDeployRefusal(error)).toBe(false);
		});

		it("is nobody's when the job itself was ended", async () => {
			const ended = new Error("The lease is gone");
			expect(await deploys(ended, AbortSignal.abort(ended))).toBe(ended);
		});
	});

	it("allows blue-green app deploys longer than the 30s control timeout", async () => {
		expect(APP_HOST_DEPLOY_TIMEOUT_MS).toBeGreaterThanOrEqual(180_000);
		expect(APP_HOST_DEPLOY_TIMEOUT_MS).toBeGreaterThan(APP_HOST_CONTROL_TIMEOUT_MS);
		vi.useFakeTimers();
		const originalFetch = globalThis.fetch;
		try {
			globalThis.fetch = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
				const signal = init?.signal;
				return new Promise<Response>((resolve, reject) => {
					const timer = setTimeout(() => {
						resolve(
							new Response(JSON.stringify({ upstream_addr: "127.0.0.1:41234" }), {
								status: 200,
								headers: { "content-type": "application/json" },
							}),
						);
					}, APP_HOST_CONTROL_TIMEOUT_MS + 15_000);
					signal?.addEventListener(
						"abort",
						() => {
							clearTimeout(timer);
							reject(signal.reason);
						},
						{ once: true },
					);
				});
			}) as typeof fetch;

			const pending = triggerBlueGreenAppDeploy({
				appHostInternalUrl: "http://127.0.0.1:8096",
				controlToken: "app-token",
				deploymentId: DEPLOYMENT_ID,
				siteId: SITE_ID,
				ociImageRef: IMAGE_REF,
				healthPath: "/health",
				idleTimeoutSec: 600,
				memoryMb: 512,
				vcpuLimit: 1,
				env: { PORT: "3000" },
			});

			await vi.advanceTimersByTimeAsync(APP_HOST_CONTROL_TIMEOUT_MS + 15_000);
			await expect(pending).resolves.toEqual({ upstreamAddr: "127.0.0.1:41234" });
		} finally {
			globalThis.fetch = originalFetch;
			vi.useRealTimers();
		}
	});

	it("serializes repo builds without unhandled rejections when a build fails", async () => {
		const serialize = createRepoBuildSerializer();
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);
		try {
			const order: string[] = [];
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const first = serialize("env:owner/repo", async () => {
				order.push("first-start");
				await gate;
				order.push("first-fail");
				throw new Error("DEPLOY_TIMED_OUT");
			});
			const second = serialize("env:owner/repo", async () => {
				order.push("second-run");
				return "ok";
			});
			await vi.waitFor(() => expect(order).toEqual(["first-start"]));
			release();
			await expect(first).rejects.toThrow("DEPLOY_TIMED_OUT");
			await expect(second).resolves.toBe("ok");
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(order).toEqual(["first-start", "first-fail", "second-run"]);
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});
});

const hasRustBinaries = existsSync(ROUTER_BIN) && existsSync(APP_HOST_BIN);

describe.skipIf(!hasRustBinaries)("cross-process E2E: live qorpera-web-router + qorpera-app-host + UDP DNS", () => {
	const children: ReturnType<typeof spawn>[] = [];
	const tempDirs: string[] = [];

	afterAll(async () => {
		for (const child of children) {
			child.kill("SIGTERM");
		}
		for (const dir of tempDirs) {
			await rm(dir, { recursive: true, force: true }).catch(() => undefined);
		}
	});

	it("deploys static website and dynamic webapp to qorpera.site then transitions to verified custom domain", async () => {
		const blobDir = await mkdtemp(join(tmpdir(), "qorpera-e2e-blobs-"));
		tempDirs.push(blobDir);

		const routerPubPort = await freePort();
		const routerIntPort = await freePort();
		const appHostPort = await freePort();

		const dnsSocket = createSocket("udp4");
		const dnsPort = await new Promise<number>((resolvePort) => {
			dnsSocket.bind(0, "127.0.0.1", () => resolvePort(dnsSocket.address().port));
		});
		let dnsConfigured = false;
		dnsSocket.on("message", (msg, rinfo) => {
			if (msg.length < 12) return;
			let offset = 12;
			const labels: string[] = [];
			while (offset < msg.length && msg[offset] !== 0) {
				const len = msg[offset] as number;
				offset += 1;
				labels.push(msg.subarray(offset, offset + len).toString("utf8"));
				offset += len;
			}
			const qname = labels.join(".");
			const afterName = offset + 1;
			const qtype = msg.readUInt16BE(afterName);
			let rdata: { type: number; data: Buffer } | null = null;
			if (dnsConfigured && qname === "minbutik.dk" && qtype === 1) {
				rdata = { type: 1, data: Buffer.from([93, 164, 62, 162]) };
			} else if (dnsConfigured && qname === "_qorpera.minbutik.dk" && qtype === 16) {
				const txt = Buffer.from("qorpera-verify=e2etoken1234", "utf8");
				rdata = { type: 16, data: Buffer.concat([Buffer.from([txt.length]), txt]) };
			}
			const header = Buffer.alloc(12);
			msg.copy(header, 0, 0, 2);
			header.writeUInt16BE(0x8180, 2);
			header.writeUInt16BE(1, 4);
			header.writeUInt16BE(rdata ? 1 : 0, 6);
			const question = msg.subarray(12, afterName + 4);
			const parts: Uint8Array[] = [header, question];
			if (rdata) {
				const rr = Buffer.alloc(12);
				rr[0] = 0xc0;
				rr[1] = 0x0c;
				rr.writeUInt16BE(rdata.type, 2);
				rr.writeUInt16BE(1, 4);
				rr.writeUInt32BE(60, 6);
				rr.writeUInt16BE(rdata.data.length, 10);
				parts.push(rr, rdata.data);
			}
			dnsSocket.send(Buffer.concat(parts), rinfo.port, rinfo.address);
		});

		const token = "e2e-shared-control-token";
		const appHost = spawn(APP_HOST_BIN, [], {
			env: {
				PATH: process.env.PATH ?? "",
				QORPERA_APP_HOST_BIND: `127.0.0.1:${appHostPort}`,
				QORPERA_APP_HOST_CONTROL_TOKEN: token,
				QORPERA_APP_HOST_DRIVER: "local",
			},
			stdio: "ignore",
		});
		children.push(appHost);

		const router = spawn(ROUTER_BIN, [], {
			env: {
				PATH: process.env.PATH ?? "",
				QORPERA_WEB_ROUTER_PUBLIC_BIND: `127.0.0.1:${routerPubPort}`,
				QORPERA_WEB_ROUTER_INTERNAL_BIND: `127.0.0.1:${routerIntPort}`,
				QORPERA_WEB_ROUTER_BLOB_ROOT: blobDir,
				QORPERA_WEB_ROUTER_CONTROL_TOKEN: token,
				QORPERA_WEB_ROUTER_COOKIE_SECRET: "e2e-cookie-signing-secret-32-bytes!",
				QORPERA_WEB_APP_HOST_URL: `http://127.0.0.1:${appHostPort}`,
				QORPERA_WEB_DNS_SERVERS: `127.0.0.1:${dnsPort}`,
			},
			stdio: "ignore",
		});
		children.push(router);

		const routerIntUrl = `http://127.0.0.1:${routerIntPort}`;
		const routerPubUrl = `http://127.0.0.1:${routerPubPort}`;
		const appHostUrl = `http://127.0.0.1:${appHostPort}`;

		try {
			await waitForHealth(`${routerIntUrl}/_internal/health`);
			await waitForHealth(`${appHostUrl}/_internal/health`);

			const files = [
				makeFile("index.html", "<html><body><h1>Nordic Shop Static</h1></body></html>"),
				makeFile("_redirects", "/old-home / 301\n"),
				makeFile("_headers", "/*\n  X-Powered-By: qorpera-native\n"),
			];
			const uploaded = await uploadSiteBlobsToEdge({
				routerInternalUrl: routerIntUrl,
				controlToken: token,
				files,
			});
			expect(uploaded.uploadedBlobs).toBe(1);

			const nodeScript =
				"const http=require('http');const port=Number(process.env.PORT);console.log('webapp-started');http.createServer((req,res)=>{if(req.url==='/health'){res.writeHead(200);res.end('ok');return;}res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({host:req.headers['x-forwarded-host'],path:req.url}));}).listen(port,'127.0.0.1');";
			const deployRes = await fetch(`${appHostUrl}/_internal/apps/deploy`, {
				method: "POST",
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				body: JSON.stringify({
					deployment_id: "dep-hybrid-e2e",
					site_id: "site-e2e",
					command: ["node", "-e", nodeScript],
					health_path: "/health",
					idle_timeout_sec: 300,
					env: { APP_MODE: "prod" },
				}),
			});
			expect(deployRes.status).toBe(200);
			const deployed = (await deployRes.json()) as { upstream_addr: string };

			let sawStartLog = false;
			for (let attempt = 0; attempt < 20; attempt += 1) {
				const logs = await fetchAppLogs({
					appHostInternalUrl: appHostUrl,
					controlToken: token,
					deploymentId: "dep-hybrid-e2e",
				});
				if (logs.some((e) => e.line.includes("webapp-started"))) {
					sawStartLog = true;
					break;
				}
				await new Promise((r) => setTimeout(r, 50));
			}
			expect(sawStartLog).toBe(true);

			const snapshot = {
				hosts_domain: "qorpera.site",
				legacy_hosts_domains: ["qorpera.com"],
				hosts_enabled: true,
				public_enabled: true,
				domains_enabled: true,
				edge_ipv4: "93.164.62.162",
				edge_ipv6: null,
				edge_cname_target: "sites.qorpera.site",
				sites: [
					{
						id: "site-e2e",
						slug: "nordic-shop",
						is_public: true,
						taken_down: false,
						password_sha256: null,
						password_version: 1,
						primary_custom_domain: "minbutik.dk",
						live_deployment: {
							id: "dep-hybrid-e2e",
							kind: "hybrid",
							manifest: uploaded.manifest,
							upstream_addr: deployed.upstream_addr,
							oci_image_ref: null,
							health_path: "/health",
							idle_timeout_sec: 300,
						},
						preview_deployments: {},
					},
				],
				custom_domains: [
					{
						id: "dom-e2e",
						site_id: "site-e2e",
						hostname: "minbutik.dk",
						is_apex: true,
						is_primary: true,
						status: "pending_dns",
						verification_token: "e2etoken1234",
					},
				],
			};

			const snapRes = await fetch(`${routerIntUrl}/_internal/routes/snapshot`, {
				method: "POST",
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				body: JSON.stringify(snapshot),
			});
			expect(snapRes.status).toBe(200);

			const staticBeforeDomain = await fetch(`${routerPubUrl}/`, {
				headers: { "x-forwarded-host": "nordic-shop.qorpera.site" },
			});
			expect(staticBeforeDomain.status).toBe(200);
			expect(await staticBeforeDomain.text()).toContain("Nordic Shop Static");
			expect(staticBeforeDomain.headers.get("x-powered-by")).toBe("qorpera-native");

			const apiBeforeDomain = await fetch(`${routerPubUrl}/api/orders`, {
				headers: { "x-forwarded-host": "nordic-shop.qorpera.site" },
			});
			expect(apiBeforeDomain.status).toBe(200);
			expect(await apiBeforeDomain.json()).toEqual({
				host: "nordic-shop.qorpera.site",
				path: "/api/orders",
			});

			expect((await fetch(`${routerIntUrl}/_internal/tls/allow?domain=minbutik.dk`)).status).toBe(403);

			dnsConfigured = true;
			const verifyRes = await fetch(`${routerIntUrl}/_internal/domains/verify`, {
				method: "POST",
				headers: { authorization: `Bearer ${token}` },
			});
			expect(verifyRes.status).toBe(200);

			expect((await fetch(`${routerIntUrl}/_internal/tls/allow?domain=minbutik.dk`)).status).toBe(200);

			const redirectRes = await fetch(`${routerPubUrl}/shop?ref=1`, {
				headers: { "x-forwarded-host": "nordic-shop.qorpera.site" },
				redirect: "manual",
			});
			expect(redirectRes.status).toBe(308);
			expect(redirectRes.headers.get("location")).toBe("https://minbutik.dk/shop?ref=1");

			const customApiRes = await fetch(`${routerPubUrl}/api/orders`, {
				headers: { "x-forwarded-host": "minbutik.dk" },
			});
			expect(customApiRes.status).toBe(200);
			expect(await customApiRes.json()).toEqual({
				host: "minbutik.dk",
				path: "/api/orders",
			});

			await fetch(`${appHostUrl}/_internal/apps/dep-hybrid-e2e/stop`, {
				method: "POST",
				headers: { authorization: `Bearer ${token}` },
			});
		} finally {
			dnsSocket.close();
		}
	});

	it("forwards is_preview on triggerBlueGreenAppDeploy and stops hosted deployments cleanly", async () => {
		const calls: { url: string; method: string; body?: string }[] = [];
		const deployed = await triggerBlueGreenAppDeploy({
			appHostInternalUrl: "http://127.0.0.1:8096/",
			controlToken: "app-token",
			deploymentId: DEPLOYMENT_ID,
			siteId: SITE_ID,
			ociImageRef: IMAGE_REF,
			healthPath: "/health",
			idleTimeoutSec: 300,
			memoryMb: 512,
			vcpuLimit: 1,
			env: { PORT: "3000" },
			isPreview: true,
			fetchImpl: async (url, init) => {
				calls.push({ url, method: init.method, ...(init.body !== undefined ? { body: init.body } : {}) });
				return { status: 200, body: JSON.stringify({ upstream_addr: "127.0.0.1:41901" }) };
			},
		});
		expect(deployed).toEqual({ upstreamAddr: "127.0.0.1:41901" });
		expect(JSON.parse(calls[0]!.body!)).toMatchObject({
			deployment_id: DEPLOYMENT_ID,
			site_id: SITE_ID,
			is_preview: true,
		});

		await stopHostedAppDeployment({
			appHostInternalUrl: "http://127.0.0.1:8096",
			controlToken: "app-token",
			deploymentId: DEPLOYMENT_ID,
			fetchImpl: async (url, init) => {
				calls.push({ url, method: init.method });
				return { status: 404, body: '{"error":"not_found"}' };
			},
		});
		expect(calls[1]).toEqual({
			url: `http://127.0.0.1:8096/_internal/apps/${DEPLOYMENT_ID}/stop`,
			method: "POST",
		});

		await expect(
			stopHostedAppDeployment({
				appHostInternalUrl: "http://127.0.0.1:8096",
				controlToken: "app-token",
				deploymentId: DEPLOYMENT_ID,
				fetchImpl: async () => ({ status: 500, body: "boom" }),
			}),
		).rejects.toThrow("APP_HOST_STOP_FAILED_500");
	});
});

describe("hosted app runtime env, broker secret resolution, direct-login DB provisioning, and edge nftables", () => {
	it("merges non-secret runtimeEnvConfig and companyDataPublicUrl while rejecting platform/reserved overrides", () => {
		expect(
			buildNativeAppEnvSpec({
				port: 4000,
				repositoryOwner: "company",
				repositoryName: "portal",
				companyDataUrl: "http://127.0.0.1:8088",
				companyDataPublicUrl: "https://data.qorpera.com",
				runtimeEnvConfig: {
					PUBLIC_APP_NAME: "Portal",
					PORT: "9999",
					NODE_ENV: "development",
					DATABASE_URL: "postgres://spoofed",
					QORPERA_COMPANY_DATA_URL: "http://evil",
					BAD_CTRL: "line1\nline2",
				},
			}),
		).toEqual({
			PUBLIC_APP_NAME: "Portal",
			PORT: "4000",
			NODE_ENV: "production",
			QORPERA_REPOSITORY: "company/portal",
			QORPERA_COMPANY_DATA_URL: "http://127.0.0.1:8088",
			QORPERA_COMPANY_DATA_PUBLIC_URL: "https://data.qorpera.com",
		});
	});

	it("provisions and revokes scoped Postgres direct-login credentials per principal", async () => {
		const calls: Array<{ url: string; method: string; body?: string; auth?: string }> = [];
		const conn = "postgresql://qorpera_app_1:s3cr3tpass@10.99.0.10:5432/co_shop?sslmode=require";
		const result = await provisionCompanyDataDirectLogin({
			companyDataUrl: "http://127.0.0.1:8088/",
			directLoginToken: "direct-admin-tok",
			environmentId: ENVIRONMENT,
			database: "shop",
			principal: DEPLOYMENT_ID,
			fetchImpl: async (url, init) => {
				calls.push({
					url,
					method: init.method,
					...(init.body !== undefined ? { body: init.body } : {}),
					auth: init.headers.authorization,
				});
				return {
					status: 200,
					body: JSON.stringify({
						connectionString: conn,
						host: "10.99.0.10",
						port: 5432,
						database: "co_shop",
						schema: "public",
						user: "qorpera_app_1",
					}),
				};
			},
		});
		expect(result.connectionString).toBe(conn);
		expect(calls).toEqual([
			{
				url: `http://127.0.0.1:8088/v1/admin/company-data/${ENVIRONMENT}/direct-login`,
				method: "POST",
				auth: "Bearer direct-admin-tok",
				body: JSON.stringify({
					database: "shop",
					access: "read-write",
					connectionLimit: 4,
					principal: DEPLOYMENT_ID,
				}),
			},
		]);

		const revoked = await revokeCompanyDataDirectLogin({
			companyDataUrl: "http://127.0.0.1:8088/",
			directLoginToken: "direct-admin-tok",
			environmentId: ENVIRONMENT,
			database: "shop",
			principal: DEPLOYMENT_ID,
			fetchImpl: async (url, init) => {
				calls.push({ url, method: init.method, auth: init.headers.authorization });
				return { status: 200, body: JSON.stringify({ revoked: true }) };
			},
		});
		expect(revoked).toBe(true);
		expect(calls[1]).toEqual({
			url: `http://127.0.0.1:8088/v1/admin/company-data/${ENVIRONMENT}/direct-login/shop?principal=${DEPLOYMENT_ID}`,
			method: "DELETE",
			auth: "Bearer direct-admin-tok",
		});

		await expect(
			provisionCompanyDataDirectLogin({
				companyDataUrl: "http://127.0.0.1:8088",
				directLoginToken: "tok",
				environmentId: "not-a-uuid",
				database: "shop",
			}),
		).rejects.toThrow("COMPANY_DATA_DIRECT_LOGIN_ENV_INVALID");

		await expect(
			provisionCompanyDataDirectLogin({
				companyDataUrl: "http://127.0.0.1:8088",
				directLoginToken: "tok",
				environmentId: ENVIRONMENT,
				database: "qorpera",
			}),
		).rejects.toThrow("COMPANY_DATA_DIRECT_LOGIN_DATABASE_INVALID");

		await expect(
			provisionCompanyDataDirectLogin({
				companyDataUrl: "http://127.0.0.1:8088",
				directLoginToken: "tok",
				environmentId: ENVIRONMENT,
				database: "shop",
				fetchImpl: async () => ({ status: 503, body: "unavailable" }),
			}),
		).rejects.toThrow("COMPANY_DATA_DIRECT_LOGIN_FAILED_503");

		await expect(
			provisionCompanyDataDirectLogin({
				companyDataUrl: "http://127.0.0.1:8088",
				directLoginToken: "tok",
				environmentId: ENVIRONMENT,
				database: "shop",
				fetchImpl: async () => ({ status: 200, body: JSON.stringify({ connectionString: "http://not-pg" }) }),
			}),
		).rejects.toThrow("COMPANY_DATA_DIRECT_LOGIN_INVALID_RESPONSE");
	});

	it("resolves broker secrets and per-deployment DATABASE_URL with read-only dev previews", async () => {
		const baseEnvSpec = Object.freeze({
			PORT: "3000",
			NODE_ENV: "production",
			QORPERA_REPOSITORY: "company/portal",
			PUBLIC_ORIGIN: "https://portal.example.com",
		});
		const secretVal = "sk-live-secret-token-778899";
		const dbUrlProd = "postgresql://app_prod:db-pass-998877@10.99.0.10:5432/co_shop?sslmode=require";
		const dbUrlDev = "postgresql://app_dev:db-pass-112233@10.99.0.10:5432/co_shop?sslmode=require";
		const directPayloads: Array<Record<string, unknown>> = [];

		const brokerUrls: string[] = [];

		const resolved = await resolveAppRuntimeEnv({
			baseEnvSpec,
			companyId: COMPANY,
			siteId: SITE_ID,
			environmentId: ENVIRONMENT,
			deploymentId: DEPLOYMENT_ID,
			targetEnv: "prod",
			hasRuntimeSecrets: true,
			linkedDatabaseName: "shop",
			nativeEdge: {
				routerInternalUrl: "http://127.0.0.1:8094",
				controlToken: "edge-tok",
				companyDataUrl: "http://127.0.0.1:8088",
				companyDataDirectLoginToken: "direct-tok",
				companyDataFetchImpl: async (_url, init) => {
					directPayloads.push(JSON.parse(init.body ?? "{}") as Record<string, unknown>);
					return {
						status: 200,
						body: JSON.stringify({
							connectionString: dbUrlProd,
							host: "10.99.0.10",
							port: 5432,
							database: "co_shop",
							schema: "public",
							user: "app_prod",
						}),
					};
				},
				broker: {
					origin: "https://broker.internal",
					executorToken: "exec-tok",
					executorOwner: "node-1",
					machineIdSha256: MACHINE_SHA,
					fetchImpl: async (url) => {
						brokerUrls.push(String(url));
						return new Response(
							JSON.stringify({
								schema: "qorpera.app-secrets/v1",
								siteId: SITE_ID,
								slug: "portal",
								scope: "runtime",
								targetEnv: "prod",
								secrets: {
									STRIPE_API_KEY: secretVal,
									PORT: "99999999",
								},
							}),
							{ status: 200, headers: { "content-type": "application/json" } },
						);
					},
				},
			},
		});

		expect(brokerUrls).toEqual([`https://broker.internal/v1/app-secrets?company=${COMPANY}`]);
		expect(baseEnvSpec).not.toHaveProperty("STRIPE_API_KEY");
		expect(baseEnvSpec).not.toHaveProperty("DATABASE_URL");
		expect(resolved.runtimeEnv).toEqual({
			PORT: "3000",
			NODE_ENV: "production",
			QORPERA_REPOSITORY: "company/portal",
			PUBLIC_ORIGIN: "https://portal.example.com",
			STRIPE_API_KEY: secretVal,
			DATABASE_URL: dbUrlProd,
		});
		expect(directPayloads[0]).toEqual({
			database: "shop",
			access: "read-write",
			connectionLimit: 4,
			principal: DEPLOYMENT_ID,
		});
		expect(resolved.secretNames).toEqual(["DATABASE_URL", "STRIPE_API_KEY"]);
		const masked = maskAppLogText(resolved.mask, `failed connecting ${dbUrlProd} with ${secretVal}`);
		expect(masked).not.toContain(secretVal);
		expect(masked).not.toContain(dbUrlProd);

		const previewDepId = "66666666-6666-4666-8666-666666666666";
		const resolvedDev = await resolveAppRuntimeEnv({
			baseEnvSpec,
			companyId: COMPANY,
			siteId: SITE_ID,
			environmentId: ENVIRONMENT,
			deploymentId: previewDepId,
			targetEnv: "dev",
			hasRuntimeSecrets: false,
			linkedDatabaseName: "shop",
			nativeEdge: {
				routerInternalUrl: "http://127.0.0.1:8094",
				controlToken: "edge-tok",
				companyDataUrl: "http://127.0.0.1:8088",
				companyDataDirectLoginToken: "direct-tok",
				companyDataFetchImpl: async (_url, init) => {
					directPayloads.push(JSON.parse(init.body ?? "{}") as Record<string, unknown>);
					return {
						status: 200,
						body: JSON.stringify({
							connectionString: dbUrlDev,
							host: "10.99.0.10",
							port: 5432,
							database: "co_shop",
							schema: "public",
							user: "app_dev",
						}),
					};
				},
			},
		});
		expect(resolvedDev.runtimeEnv.DATABASE_URL).toBe(dbUrlDev);
		expect(directPayloads[1]).toEqual({
			database: "shop",
			access: "read-only",
			connectionLimit: 2,
			principal: previewDepId,
		});

		const rollbackGenCalls: Array<{ method: string; url: string; body?: string }> = [];
		const resolvedRollback = await resolveAppRuntimeEnv({
			baseEnvSpec,
			companyId: COMPANY,
			siteId: SITE_ID,
			environmentId: ENVIRONMENT,
			deploymentId: DEPLOYMENT_ID,
			directLoginGeneration: previewDepId,
			targetEnv: "prod",
			hasRuntimeSecrets: false,
			linkedDatabaseName: "shop",
			nativeEdge: {
				routerInternalUrl: "http://127.0.0.1:8094",
				controlToken: "edge-tok",
				companyDataUrl: "http://127.0.0.1:8088",
				companyDataDirectLoginToken: "direct-tok",
				companyDataFetchImpl: async (url, init) => {
					rollbackGenCalls.push({ method: init.method, url, ...(init.body ? { body: init.body } : {}) });
					return {
						status: 200,
						body: JSON.stringify({
							connectionString: dbUrlProd,
							host: "10.99.0.10",
							port: 5432,
							database: "co_shop",
							schema: "public",
							user: "app_prod_rb",
						}),
					};
				},
			},
		});
		expect(resolvedRollback.runtimeEnv.DATABASE_URL).toBe(dbUrlProd);
		expect(JSON.parse(rollbackGenCalls[0]!.body!)).toEqual({
			database: "shop",
			access: "read-write",
			connectionLimit: 4,
			principal: DEPLOYMENT_ID,
			generation: previewDepId,
		});

		const revokeUrls: string[] = [];
		const revokedNoDb = await revokeCompanyDataDirectLogin({
			companyDataUrl: "http://127.0.0.1:8088",
			directLoginToken: "direct-tok",
			environmentId: ENVIRONMENT,
			database: null,
			principal: DEPLOYMENT_ID,
			generation: previewDepId,
			fetchImpl: async (url, init) => {
				expect(init.method).toBe("DELETE");
				revokeUrls.push(url);
				return { status: 200, body: JSON.stringify({ revoked: true }) };
			},
		});
		expect(revokedNoDb).toBe(true);
		expect(revokeUrls[0]).toBe(
			`http://127.0.0.1:8088/v1/admin/company-data/${ENVIRONMENT}/direct-login?principal=${DEPLOYMENT_ID}&generation=${previewDepId}`,
		);
		expect(
			await revokeCompanyDataDirectLogin({
				companyDataUrl: "http://127.0.0.1:8088",
				directLoginToken: "direct-tok",
				environmentId: ENVIRONMENT,
				database: null,
			}),
		).toBe(false);

		await expect(
			resolveAppRuntimeEnv({
				baseEnvSpec,
				companyId: COMPANY,
				siteId: SITE_ID,
				environmentId: ENVIRONMENT,
				deploymentId: DEPLOYMENT_ID,
				targetEnv: "prod",
				hasRuntimeSecrets: true,
				linkedDatabaseName: null,
				nativeEdge: { routerInternalUrl: "http://127.0.0.1:8094", controlToken: "edge-tok" },
			}),
		).rejects.toThrow("APP_SECRETS_BROKER_UNAVAILABLE");

		await expect(
			resolveAppRuntimeEnv({
				baseEnvSpec,
				companyId: COMPANY,
				siteId: SITE_ID,
				environmentId: ENVIRONMENT,
				deploymentId: DEPLOYMENT_ID,
				targetEnv: "prod",
				hasRuntimeSecrets: false,
				linkedDatabaseName: "shop",
				nativeEdge: { routerInternalUrl: "http://127.0.0.1:8094", controlToken: "edge-tok" },
			}),
		).rejects.toThrow("COMPANY_DATA_DIRECT_LOGIN_UNAVAILABLE");
	});

	it("keeps company_data_endpoints allow rule before @blocked_v4 reject in nftables-edge.nft and validates install-web-hosting.sh syntax", () => {
		const nft = readFileSync(join(REPO_ROOT, "deploy/web-hosting/nftables-edge.nft"), "utf8");
		expect(nft).toContain("set company_data_endpoints {");
		expect(nft).toContain("type ipv4_addr . inet_service");
		const allowRule = 'iifname "qweb0" ip daddr . tcp dport @company_data_endpoints accept';
		const blockRule = 'iifname "qweb0" ip daddr @blocked_v4 reject';
		const allowIdx = nft.indexOf(allowRule);
		const blockIdx = nft.indexOf(blockRule);
		expect(allowIdx).toBeGreaterThan(-1);
		expect(blockIdx).toBeGreaterThan(allowIdx);

		execFileSync("bash", ["-n", join(REPO_ROOT, "deploy/web-hosting/install-web-hosting.sh")], { stdio: "pipe" });
		execFileSync("bash", ["-n", join(REPO_ROOT, "deploy/web-hosting/builder-railpack.sh")], { stdio: "pipe" });
	});

	it("scopes Buildah layer cache per company and keeps build-cache tag while rejecting unsafe cache scopes", async () => {
		const dir = await mkdtemp(join(tmpdir(), "qorpera-builder-cache-"));
		try {
			const srcDir = join(dir, "src");
			const binDir = join(dir, "bin");
			const homeDir = join(dir, "home");
			const logFile = join(dir, "buildah.log");
			await mkdir(srcDir, { recursive: true });
			await mkdir(binDir, { recursive: true });
			await mkdir(homeDir, { recursive: true });
			await writeFile(join(srcDir, "Dockerfile"), "FROM scratch\n");
			await writeFile(join(binDir, "pasta"), "#!/usr/bin/env bash\nexit 0\n");
			await chmod(join(binDir, "pasta"), 0o755);
			const fakeDigest = `sha256:${"e".repeat(64)}`;
			await writeFile(
				join(binDir, "buildah"),
				[
					"#!/usr/bin/env bash",
					"set -euo pipefail",
					`printf '%s\\n' "$*" >> "${logFile}"`,
					`if [ "\${1:-}" = "unshare" ]; then`,
					"  shift",
					'  "$@"',
					"  exit $?",
					"fi",
					"for ((i=1; i<=$#; i++)); do",
					`  arg="\${!i}"`,
					'  if [ "$arg" = "images" ]; then',
					'    printf "2026-11-28 20:00:00 +0000 UTC\\t127.0.0.1:5000/qorpera-apps/newest:build-cache\\n"',
					'    printf "2026-11-28 19:00:00 +0000 UTC\\t127.0.0.1:5000/qorpera-apps/middle:build-cache\\n"',
					'    printf "2026-11-28 18:00:00 +0000 UTC\\t127.0.0.1:5000/qorpera-apps/oldest:build-cache\\n"',
					"    exit 0",
					"  fi",
					'  if [ "$arg" = "--digestfile" ]; then',
					"    next=$((i + 1))",
					`    printf '%s\\n' "${fakeDigest}" > "\${!next}"`,
					"  fi",
					"done",
					"exit 0",
				].join("\n"),
			);
			await chmod(join(binDir, "buildah"), 0o755);

			const scriptPath = join(REPO_ROOT, "deploy/web-hosting/builder-railpack.sh");
			const baseEnv = {
				PATH: `${binDir}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
				HOME: homeDir,
			};

			execFileSync(scriptPath, [srcDir, "127.0.0.1:5000/qorpera-apps/unscoped:c0-abcdef123456"], {
				env: baseEnv,
				encoding: "utf8",
			});
			const unscopedBud = readFileSync(logFile, "utf8")
				.trim()
				.split("\n")
				.find((line) => line.includes(" bud "));
			expect(unscopedBud).toBeTruthy();
			expect(unscopedBud).not.toContain("--layers");
			await writeFile(logFile, "");

			const staleScopeDir = join(homeDir, ".local/share/containers/storage-scopes/stale-company-old");
			await mkdir(staleScopeDir, { recursive: true });
			const staleMarker = join(staleScopeDir, ".last-used");
			await writeFile(staleMarker, "");
			const twoHoursAgo = new Date(Date.now() - 2 * 3600 * 1000);
			await utimes(staleMarker, twoHoursAgo, twoHoursAgo);

			const env = {
				...baseEnv,
				QORPERA_BUILDAH_CACHE_SCOPE: COMPANY,
				QORPERA_BUILDAH_CACHE_MAX_REPOS: "2",
				QORPERA_BUILDAH_MAX_SCOPES: "1",
			};
			const out = execFileSync(scriptPath, [srcDir, "127.0.0.1:5000/qorpera-apps/demo:c1-abcdef123456"], {
				env,
				encoding: "utf8",
			}).trim();
			expect(out).toBe(`127.0.0.1:5000/qorpera-apps/demo@${fakeDigest}`);

			const invocations = readFileSync(logFile, "utf8").trim().split("\n");
			const budLine = invocations.find((line) => line.includes(" bud "));
			expect(budLine).toBeTruthy();
			expect(budLine).toContain("--layers");
			expect(budLine).toContain(`storage-scopes/${COMPANY}`);
			expect(
				invocations.some((line) =>
					line.includes(
						" tag 127.0.0.1:5000/qorpera-apps/demo:c1-abcdef123456 127.0.0.1:5000/qorpera-apps/demo:build-cache",
					),
				),
			).toBe(true);
			expect(
				invocations.some((line) => line.includes(" rmi 127.0.0.1:5000/qorpera-apps/demo:c1-abcdef123456")),
			).toBe(true);
			expect(invocations.some((line) => line.includes(" rmi 127.0.0.1:5000/qorpera-apps/oldest:build-cache"))).toBe(
				true,
			);
			expect(invocations.some((line) => line.includes(" rmi 127.0.0.1:5000/qorpera-apps/newest:build-cache"))).toBe(
				false,
			);
			expect(invocations.some((line) => line.includes(" rmi --prune"))).toBe(true);
			expect(invocations.some((line) => line.includes("rmi --all --force"))).toBe(true);
			expect(existsSync(staleScopeDir)).toBe(false);

			expect(() =>
				execFileSync(scriptPath, [srcDir, "127.0.0.1:5000/qorpera-apps/demo:c2-abcdef123456"], {
					env: { ...env, QORPERA_BUILDAH_CACHE_SCOPE: "../escape" },
					stdio: "pipe",
				}),
			).toThrow();
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});
