import { timingSafeEqual } from "node:crypto";
import {
	createServer as createHttpServer,
	type Server as HttpServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { isIP } from "node:net";
import { performance } from "node:perf_hooks";
import {
	formatServerTiming,
	isUuidAnyCase,
	parseRecord,
	QORPERA_TRACE_ID_HEADER,
	SERVER_TIMING_HEADER,
	TRACEPARENT_HEADER,
	TraceRecorder,
} from "@qorpera/contracts";
import { withAbortScope } from "./abort-scope.ts";
import { NODE_OBSERVATIONS_PATH, type ProviderNodeObservability } from "./node-observability.ts";
import type { CloudRunnerAssignmentDelivery, CloudRunnerInstance, CloudRunnerWork } from "./orchestrator.ts";
import { validateCloudRunnerWork } from "./orchestrator.ts";
import { parseClaimedSurfaceSessionJobWire } from "./orchestrator-surface-wire.ts";
import type { ClaimedSurfaceSessionJob } from "./surface-worker-loop.ts";
import { runWithOrchestratorIncomingTrace } from "./trace-context.ts";

const REQUEST_SCHEMA = "qorpera.runner-provider/v1";
const REQUEST_PATH = "/v1/qorpera-runner-provider";
const PROVIDER_TRACES_PATH = "/v1/traces";
const ADAPTER_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const MAX_REQUEST_BYTES = 256 * 1024;
const DEFAULT_MAX_CONCURRENT_SURFACE_DELIVERIES = 32;
const MAX_CONCURRENT_SURFACE_DELIVERIES_LIMIT = 256;

export interface CloudRunnerProviderServiceBackend {
	readonly adapterId: string;
	reconcile(signal?: AbortSignal): Promise<void>;
	acquire(acquisitionId: string, work: CloudRunnerWork, signal: AbortSignal): Promise<CloudRunnerInstance>;
	deliver(runner: CloudRunnerInstance, delivery: CloudRunnerAssignmentDelivery, signal?: AbortSignal): Promise<void>;
	stop(
		runner: CloudRunnerInstance,
		reason: "delivery_failed" | "idle" | "revoked",
		signal?: AbortSignal,
	): Promise<void>;
	deliverSurfaceSession?(job: ClaimedSurfaceSessionJob, machineId: string, signal?: AbortSignal): Promise<void>;
	close?(): Promise<void>;
}

export interface CloudRunnerProviderServiceTlsConfig {
	certificate: Buffer;
	privateKey: Buffer;
}

export interface CloudRunnerProviderServiceNetworkOptions {
	trustedSource?: string;
	tls?: CloudRunnerProviderServiceTlsConfig;
	nodeObservations?: ProviderNodeObservability;
	maxConcurrentSurfaceDeliveries?: number;
}

type ProviderRequest =
	| { action: "reconcile" }
	| { action: "acquire"; acquisitionId: string; work: CloudRunnerWork }
	| { action: "deliver"; runner: CloudRunnerInstance; delivery: CloudRunnerAssignmentDelivery }
	| {
			action: "stop";
			runner: CloudRunnerInstance;
			reason: "delivery_failed" | "idle" | "revoked";
	  }
	| {
			action: "surface_session";
			machineId: string;
			session: ClaimedSurfaceSessionJob;
	  };

function exactKeys(input: Record<string, unknown>, allowed: readonly string[], label: string): void {
	const allowedKeys = new Set(allowed);
	if (Object.keys(input).some((key) => !allowedKeys.has(key))) throw new Error(`${label} has unknown fields`);
}

function providerUuid(value: unknown, label: string): string {
	if (!isUuidAnyCase(value)) throw new Error(`${label} is invalid`);
	return value;
}

function parseRunner(value: unknown, adapterId: string): CloudRunnerInstance {
	const input = parseRecord(value, "Runner instance");
	exactKeys(
		input,
		[
			"runnerId",
			"logicalComputerId",
			"computeIdentityId",
			"workerClass",
			"providerAdapter",
			"capabilities",
			"templateKey",
			"templateVersion",
			"policySha256",
		],
		"Runner instance",
	);
	if (
		input.providerAdapter !== adapterId ||
		(input.workerClass !== "managed_sandbox" && input.workerClass !== "company_computer") ||
		!Array.isArray(input.capabilities) ||
		input.capabilities.length < 1 ||
		input.capabilities.length > 3 ||
		new Set(input.capabilities).size !== input.capabilities.length ||
		!input.capabilities.every(
			(value) => value === "agent_turn" || value === "git_worktree" || value === "company_substrate",
		) ||
		typeof input.templateKey !== "string" ||
		!/^[a-z][a-z0-9._-]{0,119}$/.test(input.templateKey) ||
		typeof input.templateVersion !== "string" ||
		input.templateVersion !== input.templateVersion.trim() ||
		input.templateVersion.length < 1 ||
		input.templateVersion.length > 120 ||
		typeof input.policySha256 !== "string" ||
		!/^[0-9a-f]{64}$/.test(input.policySha256)
	) {
		throw new Error("Runner instance is invalid");
	}
	return {
		runnerId: providerUuid(input.runnerId, "Runner id"),
		...(input.logicalComputerId === null || input.logicalComputerId === undefined
			? {}
			: { logicalComputerId: providerUuid(input.logicalComputerId, "Logical computer id") }),
		...(input.computeIdentityId === null || input.computeIdentityId === undefined
			? {}
			: { computeIdentityId: providerUuid(input.computeIdentityId, "Compute identity id") }),
		workerClass: input.workerClass,
		providerAdapter: adapterId,
		capabilities: input.capabilities,
		templateKey: input.templateKey,
		templateVersion: input.templateVersion,
		policySha256: input.policySha256,
	};
}

function parseDelivery(value: unknown): CloudRunnerAssignmentDelivery {
	const input = parseRecord(value, "Assignment delivery");
	exactKeys(input, ["assignment", "capability", "work"], "Assignment delivery");
	const assignment = parseRecord(input.assignment, "Assignment");
	exactKeys(
		assignment,
		["assignmentId", "claimId", "runId", "jobId", "runnerId", "capabilitySha256", "expiresAt"],
		"Assignment",
	);
	if (
		typeof input.capability !== "string" ||
		!/^[A-Za-z0-9_-]{43}$/.test(input.capability) ||
		typeof assignment.capabilitySha256 !== "string" ||
		!/^[0-9a-f]{64}$/.test(assignment.capabilitySha256) ||
		typeof assignment.expiresAt !== "string" ||
		!Number.isFinite(Date.parse(assignment.expiresAt))
	) {
		throw new Error("Assignment delivery is invalid");
	}
	const work = input.work as CloudRunnerWork;
	validateCloudRunnerWork(work);
	return {
		assignment: {
			assignmentId: providerUuid(assignment.assignmentId, "Assignment id"),
			claimId: providerUuid(assignment.claimId, "Claim id"),
			runId: providerUuid(assignment.runId, "Assignment run id"),
			jobId: providerUuid(assignment.jobId, "Assignment job id"),
			runnerId: providerUuid(assignment.runnerId, "Assignment runner id"),
			capabilitySha256: assignment.capabilitySha256,
			expiresAt: new Date(assignment.expiresAt).toISOString(),
		},
		capability: input.capability,
		work,
	};
}

function runnerResponse(runner: CloudRunnerInstance): Record<string, unknown> {
	return {
		runner_id: runner.runnerId,
		logical_computer_id: runner.logicalComputerId ?? null,
		compute_identity_id: runner.computeIdentityId ?? null,
		worker_class: runner.workerClass,
		provider_adapter: runner.providerAdapter,
		capabilities: [...runner.capabilities],
		template_key: runner.templateKey,
		template_version: runner.templateVersion,
		policy_sha256: runner.policySha256,
	};
}

async function executeParsedRequest(
	backend: CloudRunnerProviderServiceBackend,
	parsed: ProviderRequest,
	signal?: AbortSignal,
): Promise<unknown> {
	switch (parsed.action) {
		case "reconcile":
			await backend.reconcile(signal);
			return null;
		case "acquire":
			return runnerResponse(
				await backend.acquire(parsed.acquisitionId, parsed.work, signal ?? new AbortController().signal),
			);
		case "deliver":
			await backend.deliver(parsed.runner, parsed.delivery, signal);
			return null;
		case "stop":
			await backend.stop(parsed.runner, parsed.reason, signal);
			return null;
		case "surface_session":
			await backend.deliverSurfaceSession?.(parsed.session, parsed.machineId, signal);
			return null;
	}
}

function parseRequest(value: unknown, adapterId: string): ProviderRequest {
	const input = parseRecord(value, "Provider request");
	if (input.schema !== REQUEST_SCHEMA || input.adapter_id !== adapterId) {
		throw new Error("Provider request authority is invalid");
	}
	switch (input.action) {
		case "reconcile":
			exactKeys(input, ["schema", "action", "adapter_id"], "Provider reconcile request");
			return { action: "reconcile" };
		case "acquire": {
			exactKeys(input, ["schema", "action", "adapter_id", "acquisition_id", "work"], "Provider acquire request");
			const acquisitionId = providerUuid(input.acquisition_id, "Acquisition id");
			const work = input.work as CloudRunnerWork;
			validateCloudRunnerWork(work);
			if (acquisitionId !== work.runId) throw new Error("Acquisition id does not name the immutable run");
			return { action: "acquire", acquisitionId, work };
		}
		case "deliver": {
			exactKeys(input, ["schema", "action", "adapter_id", "runner", "delivery"], "Provider delivery request");
			const runner = parseRunner(input.runner, adapterId);
			const delivery = parseDelivery(input.delivery);
			if (
				delivery.assignment.runnerId !== runner.runnerId ||
				delivery.assignment.runId !== delivery.work.runId ||
				delivery.assignment.jobId !== delivery.work.jobId
			) {
				throw new Error("Assignment delivery names inconsistent authority");
			}
			return { action: "deliver", runner, delivery };
		}
		case "stop": {
			exactKeys(input, ["schema", "action", "adapter_id", "runner", "reason"], "Provider stop request");
			if (input.reason !== "delivery_failed" && input.reason !== "idle" && input.reason !== "revoked") {
				throw new Error("Provider stop reason is invalid");
			}
			return { action: "stop", runner: parseRunner(input.runner, adapterId), reason: input.reason };
		}
		case "surface_session": {
			exactKeys(
				input,
				["schema", "action", "adapter_id", "machine_id", "session"],
				"Provider surface session request",
			);
			return {
				action: "surface_session",
				machineId: providerUuid(input.machine_id, "Machine id"),
				session: parseClaimedSurfaceSessionJobWire(input.session, { exactKeys: true }),
			};
		}
		default:
			throw new Error("Provider request action is invalid");
	}
}

function tokenMatches(expected: string, authorization: string | undefined): boolean {
	if (!authorization?.startsWith("Bearer ")) return false;
	const received = Buffer.from(authorization.slice("Bearer ".length), "utf-8");
	const wanted = Buffer.from(expected, "utf-8");
	return received.length === wanted.length && timingSafeEqual(received, wanted);
}

function sourceMatches(expected: string, received: string | undefined): boolean {
	return received === expected || received === `::ffff:${expected}`;
}

function admissionRefusal(error: unknown): { state: "refused" | "deferred"; reason: string } | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	const candidate = error as { category?: unknown; state?: unknown; reason?: unknown };
	if (
		candidate.category !== "admission_refused" ||
		(candidate.state !== "refused" && candidate.state !== "deferred") ||
		typeof candidate.reason !== "string" ||
		!/^[A-Z_]{3,64}$/.test(candidate.reason)
	)
		return undefined;
	return { state: candidate.state, reason: candidate.reason };
}

function stepFailure(error: unknown): Record<string, string | number> | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	const candidate = error as {
		category?: unknown;
		stage?: unknown;
		rpc?: unknown;
		rpcStatus?: unknown;
		rpcCode?: unknown;
	};
	if (
		candidate.category !== "provider_step" ||
		typeof candidate.stage !== "string" ||
		!/^[a-z][a-z_]{1,39}$/.test(candidate.stage)
	)
		return undefined;
	return {
		stage: candidate.stage,
		...(typeof candidate.rpc === "string" && /^qorpera_[a-z0-9_]{1,80}$/.test(candidate.rpc)
			? { rpc: candidate.rpc }
			: {}),
		...(typeof candidate.rpcStatus === "number" &&
		Number.isSafeInteger(candidate.rpcStatus) &&
		candidate.rpcStatus >= 100 &&
		candidate.rpcStatus <= 599
			? { rpcStatus: candidate.rpcStatus }
			: {}),
		...(typeof candidate.rpcCode === "string" && /^(?:[0-9A-Z]{5}|PGRST[0-9X][0-9]{2})$/.test(candidate.rpcCode)
			? { rpcCode: candidate.rpcCode }
			: {}),
	};
}

export class HttpCloudRunnerProviderService {
	readonly #backend: CloudRunnerProviderServiceBackend;
	readonly #token: string;
	readonly #host: string;
	readonly #port: number;
	readonly #trustedSource?: string;
	readonly #tls?: CloudRunnerProviderServiceTlsConfig;
	readonly #nodeObservations?: ProviderNodeObservability;
	readonly #maxConcurrentSurfaceDeliveries: number;
	readonly #surfaceDeliveries = new Set<Promise<void>>();
	readonly #traces = new TraceRecorder(200);
	#surfaceController = new AbortController();
	#nodeObservationsStarted = false;
	#server?: HttpServer | HttpsServer;

	constructor(
		backend: CloudRunnerProviderServiceBackend,
		token: string,
		host = "127.0.0.1",
		port = 0,
		options: CloudRunnerProviderServiceNetworkOptions = {},
	) {
		if (!ADAPTER_PATTERN.test(backend.adapterId)) throw new Error("Provider adapter id is invalid");
		if (!token.trim() || token.length > 4096 || /[\0\r\n]/.test(token)) throw new Error("Provider token is invalid");
		if (!host.trim() || host.length > 255 || /[\0\r\n]/.test(host)) throw new Error("Provider host is invalid");
		if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) throw new Error("Provider port is invalid");
		if (options.trustedSource !== undefined && isIP(options.trustedSource) !== 4) {
			throw new Error("Provider trusted source must be an IPv4 address");
		}
		if (
			options.tls &&
			(options.tls.certificate.byteLength < 1 ||
				options.tls.certificate.byteLength > 1024 * 1024 ||
				options.tls.privateKey.byteLength < 1 ||
				options.tls.privateKey.byteLength > 1024 * 1024)
		) {
			throw new Error("Provider TLS material is invalid");
		}
		const maxSurface = options.maxConcurrentSurfaceDeliveries ?? DEFAULT_MAX_CONCURRENT_SURFACE_DELIVERIES;
		if (!Number.isSafeInteger(maxSurface) || maxSurface < 1 || maxSurface > MAX_CONCURRENT_SURFACE_DELIVERIES_LIMIT) {
			throw new Error("Provider maxConcurrentSurfaceDeliveries is invalid");
		}
		this.#backend = backend;
		this.#token = token;
		this.#host = host;
		this.#port = port;
		this.#trustedSource = options.trustedSource;
		this.#tls = options.tls;
		this.#nodeObservations = options.nodeObservations;
		this.#maxConcurrentSurfaceDeliveries = maxSurface;
	}

	async start(): Promise<number> {
		if (this.#server) throw new Error("Runner provider service is already started");
		this.#surfaceController = new AbortController();
		const handle = (request: IncomingMessage, response: ServerResponse): void => {
			void this.#handle(request, response);
		};
		const server = this.#tls
			? createHttpsServer({ cert: this.#tls.certificate, key: this.#tls.privateKey }, handle)
			: createHttpServer(handle);
		this.#server = server;
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(this.#port, this.#host, () => {
				server.off("error", reject);
				resolve();
			});
		});
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Runner provider address is unavailable");
		try {
			this.#nodeObservations?.start();
			this.#nodeObservationsStarted = this.#nodeObservations !== undefined;
		} catch {
			// WHY: Optional diagnostics must never turn a working provider into an outage.
			this.#nodeObservationsStarted = false;
		}
		return address.port;
	}

	async close(): Promise<void> {
		const server = this.#server;
		this.#server = undefined;
		this.#nodeObservationsStarted = false;
		this.#surfaceController.abort(new Error("Provider service stopping"));
		try {
			this.#nodeObservations?.stop();
		} catch {}
		if (!server) return;
		await new Promise<void>((resolve, reject) => {
			server.close((error) => (error ? reject(error) : resolve()));
		});
		await Promise.allSettled([...this.#surfaceDeliveries]);
		await this.#backend.close?.();
	}

	async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const startedAtMs = performance.now();
		return runWithOrchestratorIncomingTrace(request.headers[TRACEPARENT_HEADER], async (trace) => {
			response.setHeader("cache-control", "no-store");
			response.setHeader(QORPERA_TRACE_ID_HEADER, trace.traceId);
			const stampTiming = (): void => {
				if (!response.headersSent) {
					response.setHeader(
						SERVER_TIMING_HEADER,
						formatServerTiming([{ name: "provider", durationMs: Math.max(0, performance.now() - startedAtMs) }]),
					);
				}
			};
			if (this.#trustedSource && !sourceMatches(this.#trustedSource, request.socket.remoteAddress)) {
				stampTiming();
				response.writeHead(403).end();
				return;
			}
			if (request.method === "GET" && request.url === "/healthz") {
				stampTiming();
				response.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}\n');
				return;
			}
			if (request.method === "GET" && request.url === PROVIDER_TRACES_PATH) {
				if (!tokenMatches(this.#token, request.headers.authorization)) {
					stampTiming();
					response.writeHead(401).end();
					return;
				}
				stampTiming();
				const encoded = `${JSON.stringify({
					schema: "qorpera.service-traces/v1",
					service: "runner-provider",
					stats: this.#traces.stats(),
					operations: this.#traces.operations(),
					spans: this.#traces.snapshot(),
				})}\n`;
				response.writeHead(200, { "content-type": "application/json" }).end(encoded);
				return;
			}
			if (request.method === "GET" && request.url === NODE_OBSERVATIONS_PATH) {
				if (!tokenMatches(this.#token, request.headers.authorization)) {
					stampTiming();
					response.writeHead(401).end();
					return;
				}
				try {
					if (!this.#nodeObservations || !this.#nodeObservationsStarted)
						throw new Error("Observations unavailable");
					const encoded = `${JSON.stringify(this.#nodeObservations.snapshot())}\n`;
					stampTiming();
					response.writeHead(200, { "content-type": "application/json" }).end(encoded);
				} catch {
					stampTiming();
					response.writeHead(503, { "content-type": "application/json" }).end(
						`${JSON.stringify({
							schema: "qorpera.node-observation-error/v1",
							status: this.#nodeObservations ? "unavailable" : "unknown",
							reason: this.#nodeObservations ? "observation_failed" : "not_configured",
						})}\n`,
					);
				}
				return;
			}
			if (request.method !== "POST" || request.url !== REQUEST_PATH) {
				stampTiming();
				response.writeHead(404).end();
				return;
			}
			if (!tokenMatches(this.#token, request.headers.authorization)) {
				stampTiming();
				response.writeHead(401).end();
				return;
			}
			const controller = new AbortController();
			const abort = (): void => controller.abort(new Error("Provider request disconnected"));
			const responseClosed = (): void => {
				if (!response.writableFinished) abort();
			};
			request.once("aborted", abort);
			response.once("close", responseClosed);
			let action: ProviderRequest["action"] | "validation" = "validation";
			const span = this.#traces.startSpan({
				trace,
				service: "runner-provider",
				name: "provider_request",
				stage: "parse",
			});
			try {
				const chunks: Buffer[] = [];
				let totalBytes = 0;
				for await (const chunk of request) {
					const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf-8");
					totalBytes += buf.byteLength;
					if (totalBytes > MAX_REQUEST_BYTES) throw new Error("Provider request is too large");
					chunks.push(buf);
				}
				const encoded =
					chunks.length === 0
						? ""
						: chunks.length === 1
							? chunks[0]!.toString("utf-8")
							: Buffer.concat(chunks, totalBytes).toString("utf-8");
				const parsed = parseRequest(JSON.parse(encoded) as unknown, this.#backend.adapterId);
				action = parsed.action;
				span.setStage(action);
				if (parsed.action === "surface_session") {
					const deliver = this.#backend.deliverSurfaceSession;
					if (!deliver) {
						span.end({ status: "error", statusCode: 501, error: "surface_session_disabled" });
						stampTiming();
						response
							.writeHead(501, { "content-type": "application/json" })
							.end(
								`${JSON.stringify({ error: "Surface session execution is not enabled on this provider" })}\n`,
							);
						return;
					}
					if (this.#surfaceDeliveries.size >= this.#maxConcurrentSurfaceDeliveries) {
						span.end({ status: "error", statusCode: 429, error: "surface_capacity_reached" });
						stampTiming();
						response
							.writeHead(429, { "content-type": "application/json", "retry-after": "5" })
							.end(`${JSON.stringify({ error: "Provider surface session capacity reached" })}\n`);
						return;
					}
					// WHY: Acknowledge delivery immediately with 202 so a long surface turn never stalls orchestrator claim ticks.
					const deliverySignal = this.#surfaceController.signal;
					const delivery = Promise.resolve()
						.then(() =>
							withAbortScope(deliverySignal, (scoped) => deliver(parsed.session, parsed.machineId, scoped)),
						)
						.catch((error) => {
							if (deliverySignal.aborted) return;
							console.error(
								JSON.stringify({
									schema: "qorpera.provider-surface-error/v1",
									providerAdapter: this.#backend.adapterId,
									sessionId: parsed.session.sessionId,
									errorCategory: error instanceof Error ? error.name : "unknown",
								}),
							);
						})
						.finally(() => {
							this.#surfaceDeliveries.delete(delivery);
						});
					this.#surfaceDeliveries.add(delivery);
					span.end({ status: "ok", statusCode: 202 });
					stampTiming();
					response.writeHead(202, { "content-type": "application/json" }).end('{"ok":true}\n');
					return;
				}
				const value = await executeParsedRequest(this.#backend, parsed, controller.signal);
				span.end({ status: "ok", statusCode: 200 });
				stampTiming();
				response.writeHead(200, { "content-type": "application/json" }).end(`${JSON.stringify({ value })}\n`);
			} catch (error) {
				if (controller.signal.aborted) {
					span.end({ status: "error", error: "aborted" });
					return;
				}
				// WHY: Never log raw backend exceptions to the journal because they can hold bodies, paths, or credentials.
				const refusal = admissionRefusal(error);
				const step = refusal ? undefined : stepFailure(error);
				console.error(
					JSON.stringify({
						schema: "qorpera.provider-request-error/v1",
						providerAdapter: this.#backend.adapterId,
						status: "rejected",
						action,
						traceId: trace.traceId,
						errorCategory:
							error instanceof SyntaxError ? "invalid_arguments" : refusal ? "admission_refused" : "unknown",
						...(refusal ? { state: refusal.state, reason: refusal.reason } : {}),
						...step,
					}),
				);
				const status = error instanceof SyntaxError ? 400 : 422;
				span.end({ status: "error", statusCode: status, error: refusal?.reason ?? action });
				stampTiming();
				response
					.writeHead(status, { "content-type": "application/json" })
					.end(
						refusal
							? `${JSON.stringify({ error: "request rejected", category: "admission_refused", state: refusal.state, reason: refusal.reason })}\n`
							: '{"error":"request rejected"}\n',
					);
			} finally {
				request.off("aborted", abort);
				response.off("close", responseClosed);
			}
		});
	}
}
