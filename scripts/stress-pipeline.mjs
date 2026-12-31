import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { JSDOM } from "jsdom";
import {
	answering,
	outboundDataTraceHeaders,
	parseDataTraceparent,
	snapshotDataTraces,
} from "../deploy/company-data/gateway/http-server.mjs";
import { outboundTraceHeaders } from "../packages/cloud-client/src/node/trace-context.ts";
import {
	createTraceContext,
	formatTraceparent,
	parseServerTiming,
	parseTraceparent,
	QORPERA_TRACE_ID_HEADER,
	SERVER_TIMING_HEADER,
	TRACEPARENT_HEADER,
	TraceRecorder,
} from "../packages/contracts/src/trace.ts";
import { FileSystemObjectStore } from "../packages/object-gateway/src/object-store.ts";
import { createObjectGatewayHandler } from "../packages/object-gateway/src/service.ts";
import { HttpCloudRunnerProviderService } from "../packages/runner-orchestrator/src/provider-service.ts";
import { getOrchestratorTraceContext } from "../packages/runner-orchestrator/src/trace-context.ts";
import { DiagnosticsView } from "../packages/web/src/app/views/settings-diagnostics.ts";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function pct(values, p) {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
	return Math.round(sorted[idx] * 100) / 100;
}

function summarizeLatencies(values) {
	return {
		count: values.length,
		p50Ms: pct(values, 0.5),
		p95Ms: pct(values, 0.95),
		p99Ms: pct(values, 0.99),
		maxMs: values.length > 0 ? Math.round(Math.max(...values) * 100) / 100 : 0,
	};
}

async function runPool(total, concurrency, worker) {
	let next = 0;
	const runners = Array.from({ length: Math.min(concurrency, total) }, async () => {
		while (true) {
			const idx = next++;
			if (idx >= total) return;
			await worker(idx);
		}
	});
	await Promise.all(runners);
}

function sendAbruptDisconnect(port, rawRequest, delayMs = 2) {
	return new Promise((resolve) => {
		const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
			socket.write(rawRequest);
			setTimeout(() => {
				socket.destroy();
				resolve();
			}, delayMs);
		});
		socket.on("error", () => resolve());
	});
}

async function stressObjectGateway() {
	const dir = await mkdtemp(join(tmpdir(), "qorpera-stress-og-"));
	const store = new FileSystemObjectStore(dir);
	const profileId = "11111111-1111-4111-8111-111111111111";
	const payload = Buffer.alloc(4096, 0x61);
	const sha256 = createHash("sha256").update(payload).digest("hex");
	await store.put(profileId, sha256, payload);

	const controlToken = "control-token-stress-test-1234567890abcdefg";
	const mailObjectToken = "internal-token-stress-test-0987654321abcdef";
	const traces = new TraceRecorder(200);

	const expectedTraceByLease = new Map();
	let alsCrossContaminations = 0;
	let alsChecks = 0;

	const authority = {
		authorizeDelete: async (_pid, _sha, _bytes, leaseId) => {
			const expected = expectedTraceByLease.get(leaseId);
			const before = parseTraceparent(outboundTraceHeaders()[TRACEPARENT_HEADER])?.traceId;
			await sleep(2 + (Number.parseInt(leaseId.slice(-2), 16) % 10));
			const after = parseTraceparent(outboundTraceHeaders()[TRACEPARENT_HEADER])?.traceId;
			alsChecks++;
			if (expected && (before !== expected || after !== expected)) {
				alsCrossContaminations++;
			}
			return { state: "completed" };
		},
		resumeDelete: async () => ({ state: "completed" }),
		finalizeDelete: async () => undefined,
		readLegacyObject: async () => new Uint8Array(),
	};

	const server = http.createServer(
		createObjectGatewayHandler({
			store,
			authority,
			controlToken,
			mailObjects: { token: mailObjectToken, authority: { mailDeliversObject: async () => true } },
			traces,
		}),
	);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address();
	const baseUrl = `http://127.0.0.1:${port}`;
	const rssBefore = process.memoryUsage().rss;

	const latencies = [];
	const serverTimings = [];
	let serverTimingPresent = 0;
	let traceMismatches = 0;
	let statusErrors = 0;
	let pollErrors = 0;
	let maxObservedSpans = 0;
	let polling = true;

	const poller = (async () => {
		while (polling) {
			try {
				const res = await fetch(`${baseUrl}/v1/traces`, {
					headers: { authorization: `Bearer ${controlToken}` },
				});
				if (!res.ok) pollErrors++;
				else {
					const body = await res.json();
					if (body.spans.length > maxObservedSpans) maxObservedSpans = body.spans.length;
				}
			} catch {
				pollErrors++;
			}
			await sleep(15);
		}
	})();

	const started = performance.now();
	const totalRequests = 500;
	const aborts = [];

	await runPool(totalRequests, 40, async (i) => {
		const ctx = createTraceContext(true);
		const reqStart = performance.now();
		if (i % 8 === 0) {
			const leaseId = `22222222-2222-4222-8222-${String(i).padStart(12, "0")}`;
			aborts.push(
				sendAbruptDisconnect(
					port,
					`DELETE /v1/profile-objects/${profileId}/${sha256} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${controlToken}\r\nx-qorpera-object-bytes: 4096\r\nx-qorpera-gc-lease-id: ${leaseId}\r\ntraceparent: ${formatTraceparent(ctx)}\r\nConnection: close\r\n\r\n`,
					2,
				),
			);
			return;
		}
		let res;
		if (i % 3 === 0) {
			const leaseId = `33333333-3333-4333-8333-${String(i).padStart(12, "0")}`;
			expectedTraceByLease.set(leaseId, ctx.traceId);
			res = await fetch(`${baseUrl}/v1/profile-objects/${profileId}/${sha256}`, {
				method: "DELETE",
				headers: {
					authorization: `Bearer ${controlToken}`,
					"x-qorpera-object-bytes": "4096",
					"x-qorpera-gc-lease-id": leaseId,
					[TRACEPARENT_HEADER]: formatTraceparent(ctx),
				},
			});
			expectedTraceByLease.delete(leaseId);
			if (res.status !== 204) statusErrors++;
		} else if (i % 3 === 1) {
			res = await fetch(`${baseUrl}/v1/mail-objects/${profileId}/${sha256}`, {
				headers: {
					authorization: `Bearer ${mailObjectToken}`,
					[TRACEPARENT_HEADER]: formatTraceparent(ctx),
				},
			});
			await res.arrayBuffer();
			if (res.status !== 200) statusErrors++;
		} else {
			res = await fetch(`${baseUrl}/livez`, {
				headers: { [TRACEPARENT_HEADER]: formatTraceparent(ctx) },
			});
			await res.text();
			if (res.status !== 200) statusErrors++;
		}
		latencies.push(performance.now() - reqStart);
		if (res.headers.get(QORPERA_TRACE_ID_HEADER) !== ctx.traceId) traceMismatches++;
		const st = res.headers.get(SERVER_TIMING_HEADER);
		if (st) {
			serverTimingPresent++;
			const parsed = parseServerTiming(st);
			if (parsed[0]?.durationMs !== undefined) serverTimings.push(parsed[0].durationMs);
		}
	});

	await Promise.all(aborts);

	const hugeHeader = `00-${"a".repeat(8192)}`;
	await runPool(100, 20, async () => {
		const res = await fetch(`${baseUrl}/livez`, {
			headers: { [TRACEPARENT_HEADER]: hugeHeader },
		});
		await res.text();
		if (res.status !== 200) statusErrors++;
	});

	const elapsedSec = (performance.now() - started) / 1000;
	polling = false;
	await poller;
	await sleep(100);

	const finalStats = traces.stats();
	const rssDeltaMb = Math.round(((process.memoryUsage().rss - rssBefore) / (1024 * 1024)) * 100) / 100;

	await new Promise((resolve) => server.close(resolve));
	await rm(dir, { recursive: true, force: true });

	return {
		probe: "object_gateway",
		completedRequests: latencies.length,
		abruptDisconnects: aborts.length,
		reqPerSec: Math.round((latencies.length / elapsedSec) * 10) / 10,
		latency: summarizeLatencies(latencies),
		serverTimingPresentPct: Math.round((serverTimingPresent / Math.max(1, latencies.length)) * 1000) / 10,
		serverTiming: summarizeLatencies(serverTimings),
		alsChecks,
		alsCrossContaminations,
		traceMismatches,
		statusErrors,
		pollErrors,
		leakedActiveSpans: finalStats.activeCount,
		maxObservedSpans,
		rssDeltaMb,
	};
}

async function stressCompanyDataGateway() {
	let alsCrossContaminations = 0;
	let alsChecks = 0;
	let abortSignalsFired = 0;

	const server = http.createServer(
		answering(async (_method, pathname, headers, read, gone) => {
			if (pathname === "/v1/admin/traces") return snapshotDataTraces();
			const expectedTraceId = headers["x-expected-trace"];
			const body = await read(65_536);
			const before = parseDataTraceparent(outboundDataTraceHeaders()[TRACEPARENT_HEADER])?.traceId;
			const jitter = body.length % 12;
			await sleep(2 + jitter);
			if (gone.aborted) {
				abortSignalsFired++;
				return { aborted: true };
			}
			const after = parseDataTraceparent(outboundDataTraceHeaders()[TRACEPARENT_HEADER])?.traceId;
			if (expectedTraceId) {
				alsChecks++;
				if (before !== expectedTraceId || after !== expectedTraceId) {
					alsCrossContaminations++;
				}
			}
			return { rows: [{ ok: true }] };
		}, 2000),
	);

	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address();
	const baseUrl = `http://127.0.0.1:${port}`;
	const rssBefore = process.memoryUsage().rss;

	const latencies = [];
	const serverTimings = [];
	let traceMismatches = 0;
	let statusErrors = 0;
	let pollErrors = 0;
	let maxObservedSpans = 0;
	let polling = true;

	const poller = (async () => {
		while (polling) {
			try {
				const res = await fetch(`${baseUrl}/v1/admin/traces`);
				if (!res.ok) pollErrors++;
				else {
					const snap = await res.json();
					if (snap.spans.length > maxObservedSpans) maxObservedSpans = snap.spans.length;
				}
			} catch {
				pollErrors++;
			}
			await sleep(15);
		}
	})();

	const started = performance.now();
	const aborts = [];

	await runPool(600, 48, async (i) => {
		const ctx = createTraceContext(true);
		if (i % 8 === 0) {
			aborts.push(
				sendAbruptDisconnect(
					port,
					`POST /v1/company-data/00000000-0000-4000-8000-000000000001/query HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: 4096\r\ntraceparent: ${formatTraceparent(ctx)}\r\nConnection: close\r\n\r\n{"partial":true`,
					3,
				),
			);
			return;
		}
		const reqStart = performance.now();
		const body = JSON.stringify({ q: "x".repeat(i % 20) });
		const res = await fetch(`${baseUrl}/v1/company-data/00000000-0000-4000-8000-000000000001/query`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				[TRACEPARENT_HEADER]: formatTraceparent(ctx),
				"x-expected-trace": ctx.traceId,
			},
			body,
		});
		await res.text();
		latencies.push(performance.now() - reqStart);
		if (res.status !== 200) statusErrors++;
		if (res.headers.get(QORPERA_TRACE_ID_HEADER) !== ctx.traceId) traceMismatches++;
		const parsed = parseServerTiming(res.headers.get(SERVER_TIMING_HEADER));
		if (parsed[0]?.durationMs !== undefined) serverTimings.push(parsed[0].durationMs);
	});

	await Promise.all(aborts);

	const hugeHeader = `00-${"b".repeat(8192)}`;
	await runPool(100, 20, async () => {
		const res = await fetch(`${baseUrl}/v1/company-data/00000000-0000-4000-8000-000000000001/query`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				[TRACEPARENT_HEADER]: hugeHeader,
			},
			body: "{}",
		});
		await res.text();
		if (res.status !== 200) statusErrors++;
	});

	const elapsedSec = (performance.now() - started) / 1000;
	polling = false;
	await poller;
	await sleep(60);

	const finalSnap = snapshotDataTraces();
	const rssDeltaMb = Math.round(((process.memoryUsage().rss - rssBefore) / (1024 * 1024)) * 100) / 100;
	await new Promise((resolve) => server.close(resolve));

	return {
		probe: "company_data_gateway",
		completedRequests: latencies.length,
		abruptDisconnects: aborts.length,
		reqPerSec: Math.round((latencies.length / elapsedSec) * 10) / 10,
		latency: summarizeLatencies(latencies),
		serverTiming: summarizeLatencies(serverTimings),
		alsChecks,
		alsCrossContaminations,
		abortSignalsFired,
		traceMismatches,
		statusErrors,
		pollErrors,
		finalRetainedSpans: finalSnap.spans.length,
		maxObservedSpans,
		rssDeltaMb,
	};
}

async function stressRunnerProvider() {
	const token = "provider-stress-token-1234567890abcdef";
	const adapterId = "managed";
	const expectedTraceBySession = new Map();
	let alsChecks = 0;
	let alsCrossContaminations = 0;
	let surfaceChecks = 0;
	let surfaceTraceMismatches = 0;

	const service = new HttpCloudRunnerProviderService(
		{
			adapterId,
			reconcile: async () => {
				const before = getOrchestratorTraceContext()?.traceId;
				await sleep(3);
				const after = getOrchestratorTraceContext()?.traceId;
				alsChecks++;
				if (!before || before !== after) alsCrossContaminations++;
			},
			acquire: async () => {
				throw new Error("unused");
			},
			deliver: async () => undefined,
			stop: async () => undefined,
			deliverSurfaceSession: async (session) => {
				const expected = expectedTraceBySession.get(session.sessionId);
				const before = getOrchestratorTraceContext()?.traceId;
				await sleep(5);
				const after = getOrchestratorTraceContext()?.traceId;
				surfaceChecks++;
				if (expected && (before !== expected || after !== expected)) {
					surfaceTraceMismatches++;
				}
			},
		},
		token,
		"127.0.0.1",
		0,
		{ maxConcurrentSurfaceDeliveries: 128 },
	);

	const port = await service.start();
	const baseUrl = `http://127.0.0.1:${port}`;
	const rssBefore = process.memoryUsage().rss;
	const latencies = [];
	const serverTimings = [];
	let traceMismatches = 0;
	let statusErrors = 0;
	let pollErrors = 0;
	let maxObservedSpans = 0;
	let polling = true;

	const poller = (async () => {
		while (polling) {
			try {
				const res = await fetch(`${baseUrl}/v1/traces`, {
					headers: { authorization: `Bearer ${token}` },
				});
				if (!res.ok) pollErrors++;
				else {
					const snap = await res.json();
					if (snap.spans.length > maxObservedSpans) maxObservedSpans = snap.spans.length;
				}
			} catch {
				pollErrors++;
			}
			await sleep(15);
		}
	})();

	const started = performance.now();
	const aborts = [];

	await runPool(400, 32, async (i) => {
		const ctx = createTraceContext(true);
		if (i % 8 === 0) {
			const body = JSON.stringify({ schema: "qorpera.runner-provider/v1", action: "reconcile", adapter_id: adapterId });
			aborts.push(
				sendAbruptDisconnect(
					port,
					`POST /v1/qorpera-runner-provider HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\ntraceparent: ${formatTraceparent(ctx)}\r\nConnection: close\r\n\r\n${body}`,
					1,
				),
			);
			return;
		}
		const reqStart = performance.now();
		let res;
		if (i % 3 === 0) {
			const sessionId = `44444444-4444-4444-8444-${String(i).padStart(12, "0")}`;
			expectedTraceBySession.set(sessionId, ctx.traceId);
			res = await fetch(`${baseUrl}/v1/qorpera-runner-provider`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${token}`,
					"content-type": "application/json",
					[TRACEPARENT_HEADER]: formatTraceparent(ctx),
				},
				body: JSON.stringify({
					schema: "qorpera.runner-provider/v1",
					action: "surface_session",
					adapter_id: adapterId,
					machine_id: "66666666-6666-4666-8666-666666666666",
					session: {
						sessionId,
						surfaceId: "22222222-2222-4222-8222-222222222222",
						profileId: "88888888-8888-4888-8888-888888888888",
						state: "queued",
						prompt: "Stress probe",
						originKind: "member",
						originRef: { selector: "main.hero" },
						repositoryKey: "surfaces/website",
						folderRoot: null,
						surfaceSlug: "website",
						surfaceTitle: "Website",
						surfaceArchetype: "live_build",
						surfaceSourceKind: "code_repo",
						surfaceKind: "website",
						siteSlug: "thetaband",
						identityFolderRoot: "identity",
						productFolderRoots: ["surfaces/thetabands"],
						briefSummary: "Public site",
						retryCount: 0,
						sponsor: {
							sponsorBindingId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
							sponsorVersion: 4,
						},
						leaseToken: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
						placement: {
							strategy: "reuse_machine",
							machineId: "66666666-6666-4666-8666-666666666666",
							activeTurns: 0,
							targetDensity: 6,
						},
					},
				}),
			});
			await res.text();
			if (res.status !== 202) statusErrors++;
		} else if (i % 3 === 1) {
			res = await fetch(`${baseUrl}/v1/qorpera-runner-provider`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${token}`,
					"content-type": "application/json",
					[TRACEPARENT_HEADER]: formatTraceparent(ctx),
				},
				body: JSON.stringify({ schema: "qorpera.runner-provider/v1", action: "reconcile", adapter_id: adapterId }),
			});
			await res.text();
			if (res.status !== 200) statusErrors++;
		} else {
			res = await fetch(`${baseUrl}/healthz`, {
				headers: { [TRACEPARENT_HEADER]: formatTraceparent(ctx) },
			});
			await res.text();
			if (res.status !== 200) statusErrors++;
		}
		latencies.push(performance.now() - reqStart);
		if (res.headers.get(QORPERA_TRACE_ID_HEADER) !== ctx.traceId) traceMismatches++;
		const parsed = parseServerTiming(res.headers.get(SERVER_TIMING_HEADER));
		if (parsed[0]?.durationMs !== undefined) serverTimings.push(parsed[0].durationMs);
	});

	await Promise.all(aborts);
	const elapsedSec = (performance.now() - started) / 1000;
	polling = false;
	await poller;
	await sleep(100);

	const finalDiagRes = await fetch(`${baseUrl}/v1/traces`, {
		headers: { authorization: `Bearer ${token}` },
	});
	const finalDiag = await finalDiagRes.json();
	const rssDeltaMb = Math.round(((process.memoryUsage().rss - rssBefore) / (1024 * 1024)) * 100) / 100;
	await service.close();

	return {
		probe: "runner_provider",
		completedRequests: latencies.length,
		abruptDisconnects: aborts.length,
		reqPerSec: Math.round((latencies.length / elapsedSec) * 10) / 10,
		latency: summarizeLatencies(latencies),
		serverTiming: summarizeLatencies(serverTimings),
		alsChecks,
		alsCrossContaminations,
		surfaceChecks,
		surfaceTraceMismatches,
		traceMismatches,
		statusErrors,
		pollErrors,
		leakedActiveSpans: finalDiag.stats.activeCount,
		maxObservedSpans,
		rssDeltaMb,
	};
}

function stressTraceRecorderAndParser() {
	const recorder = new TraceRecorder(200);
	const t0 = performance.now();
	for (let i = 0; i < 50_000; i++) {
		const s = recorder.startSpan({ service: "stress", name: `rpc_${i % 10}` });
		s.end({ status: "ok", statusCode: 200 });
	}
	const ring50kMs = Math.round((performance.now() - t0) * 100) / 100;

	const leakRecorder = new TraceRecorder(200);
	for (let i = 0; i < 2000; i++) {
		leakRecorder.startSpan({ service: "stress", name: "abandoned_span" });
	}
	const abandonedActiveCount = leakRecorder.stats().activeCount;
	const abandonedSnapshotLen = leakRecorder.snapshot().length;

	const hugeMalformed = `00-${"A".repeat(16_384)}`;
	const t1 = performance.now();
	let accepted = 0;
	for (let i = 0; i < 20_000; i++) {
		if (parseTraceparent(hugeMalformed) !== null) accepted++;
	}
	const hugeHeader20kMs = Math.round((performance.now() - t1) * 100) / 100;

	return {
		probe: "trace_recorder_and_parser",
		ring50kSpansMs: ring50kMs,
		ringSpansPerSec: Math.round((50_000 / (ring50kMs / 1000)) * 10) / 10,
		abandoned2000ActiveCount: abandonedActiveCount,
		abandonedSnapshotLen,
		huge16kHeader20kMs: hugeHeader20kMs,
		hugeMalformedAccepted: accepted,
	};
}

async function stressDiagnosticsView() {
	const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://app.qorpera.test/" });
	globalThis.window = dom.window;
	globalThis.document = dom.window.document;
	globalThis.HTMLElement = dom.window.HTMLElement;
	globalThis.HTMLButtonElement = dom.window.HTMLButtonElement;
	globalThis.Node = dom.window.Node;
	Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
	Object.defineProperty(globalThis, "localStorage", { value: dom.window.localStorage, configurable: true });
	globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 16);
	globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

	const recorder = new TraceRecorder(200);
	for (let i = 0; i < 60; i++) {
		const sp = recorder.startSpan({ service: "web", name: `rpc.op_${i % 10}` });
		sp.end({ status: i % 15 === 0 ? "error" : "ok", statusCode: i % 15 === 0 ? 500 : 200 });
	}
	const view = new DiagnosticsView(recorder);
	document.body.append(view.el);

	let renderCalls = 0;
	const renderDurations = [];
	const origRender = view.render.bind(view);
	view.render = () => {
		const start = performance.now();
		origRender();
		renderDurations.push(performance.now() - start);
		renderCalls++;
	};

	const burstCount = 150;
	const burstStart = performance.now();
	for (let i = 0; i < burstCount; i++) {
		const sp = recorder.startSpan({ service: "web", name: `rpc.burst_${i % 8}` });
		await sleep(2);
		sp.end({ status: "ok", statusCode: 200, serverTiming: [{ name: "edge", durationMs: 12.4 }] });
	}
	await sleep(200);
	const burstTotalMs = Math.round((performance.now() - burstStart) * 100) / 100;
	view.dispose();
	dom.window.close();

	const totalRenderCpuMs = Math.round(renderDurations.reduce((a, b) => a + b, 0) * 100) / 100;
	return {
		probe: "diagnostics_view_burst",
		burstSpans: burstCount,
		burstWindowMs: burstTotalMs,
		renderCalls,
		totalRenderCpuMs,
		renderLatency: summarizeLatencies(renderDurations),
	};
}

async function main() {
	const results = [];
	results.push(await stressObjectGateway());
	results.push(await stressCompanyDataGateway());
	results.push(await stressRunnerProvider());
	results.push(stressTraceRecorderAndParser());
	results.push(await stressDiagnosticsView());
	process.stdout.write(`${JSON.stringify({ schema: "qorpera.stress-pipeline/v1", results }, null, 2)}\n`);
}

await main();
