import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { performance } from "node:perf_hooks";

export const RAW_JSON = Symbol("rawJson");
export const BODY_READ_TIMEOUT_MS = 15_000;
export const TRACEPARENT_HEADER = "traceparent";
export const QORPERA_TRACE_ID_HEADER = "x-qorpera-trace-id";
export const SERVER_TIMING_HEADER = "server-timing";

const TRACEPARENT_PATTERN = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(?:-.+)?$/;
const ALL_ZERO_TRACE = "0".repeat(32);
const ALL_ZERO_SPAN = "0".repeat(16);
const dataTraceStorage = new AsyncLocalStorage();
const MAX_DATA_TRACE_SPANS = 200;
const dataTraceRing = new Array(MAX_DATA_TRACE_SPANS);
let dataTraceHead = 0;
let dataTraceCount = 0;

function randomNonZeroHex(bytes) {
	for (let attempt = 0; attempt < 8; attempt++) {
		const hex = randomBytes(bytes).toString("hex");
		if (hex !== "0".repeat(bytes * 2)) return hex;
	}
	return "1".padStart(bytes * 2, "0");
}

export function parseDataTraceparent(header) {
	if (typeof header !== "string") return null;
	let start = 0;
	let end = header.length;
	while (start < end && header.charCodeAt(start) <= 32) start++;
	while (end > start && header.charCodeAt(end - 1) <= 32) end--;
	const len = end - start;
	if (len < 55 || len > 256) return null;
	const trimmed = (start === 0 && end === header.length ? header : header.slice(start, end)).toLowerCase();
	const match = TRACEPARENT_PATTERN.exec(trimmed);
	if (!match) return null;
	const [, version, traceId, spanId, flagsHex] = match;
	if (version === "ff" || (version === "00" && len !== 55)) return null;
	if (traceId === ALL_ZERO_TRACE || spanId === ALL_ZERO_SPAN) return null;
	return { traceId, spanId, flags: Number.parseInt(flagsHex, 16) };
}

export function formatDataTraceparent(trace) {
	return `00-${trace.traceId}-${trace.spanId}-${(trace.flags & 0xff).toString(16).padStart(2, "0")}`;
}

export function resolveDataTrace(header) {
	const parsed = parseDataTraceparent(Array.isArray(header) ? header[0] : header);
	if (parsed) {
		return {
			traceId: parsed.traceId,
			spanId: randomNonZeroHex(8),
			parentSpanId: parsed.spanId,
			flags: parsed.flags,
		};
	}
	return { traceId: randomNonZeroHex(16), spanId: randomNonZeroHex(8), flags: 1 };
}

export function currentDataTrace() {
	return dataTraceStorage.getStore();
}

export function outboundDataTraceHeaders() {
	const active = currentDataTrace();
	return active ? { [TRACEPARENT_HEADER]: formatDataTraceparent(active) } : {};
}

function recordDataTraceSpan(span) {
	dataTraceRing[dataTraceHead] = span;
	dataTraceHead = (dataTraceHead + 1) % MAX_DATA_TRACE_SPANS;
	if (dataTraceCount < MAX_DATA_TRACE_SPANS) dataTraceCount++;
}

export function snapshotDataTraces() {
	const spans = [];
	for (let i = 0; i < dataTraceCount; i++) {
		const idx = (dataTraceHead - 1 - i + MAX_DATA_TRACE_SPANS) % MAX_DATA_TRACE_SPANS;
		const span = dataTraceRing[idx];
		if (span) spans.push(span);
	}
	const durations = spans.map((s) => s.durationMs).filter((d) => typeof d === "number").sort((a, b) => a - b);
	const pct = (p) => (durations.length === 0 ? 0 : durations[Math.min(durations.length - 1, Math.max(0, Math.ceil(durations.length * p) - 1))]);
	return {
		schema: "qorpera.service-traces/v1",
		service: "company-data-gateway",
		stats: {
			count: spans.length,
			errorCount: spans.filter((s) => s.status === "error").length,
			p50Ms: pct(0.5),
			p95Ms: pct(0.95),
			p99Ms: pct(0.99),
			maxMs: durations.at(-1) ?? 0,
		},
		spans,
	};
}

function tracePathLabel(method, pathname) {
	const verb = method ?? "POST";
	const dataMatch = /^\/v1\/(company-data|company-data-public|run-data)\/(?:[^/]+\/)?([^/]+)$/.exec(pathname);
	if (dataMatch) return `${verb} /v1/${dataMatch[1]}/${dataMatch[2]}`;
	return `${verb} ${pathname}`;
}

export class Refusal extends Error {
	constructor(status, message, extra = {}) {
		super(message);
		this.status = status;
		this.extra = extra;
	}
}

export const refuse = (status, message, extra) => {
	throw new Refusal(status, message, extra);
};

export function bearerIs(header, token) {
	return (
		typeof header === "string" &&
		header.startsWith("Bearer ") &&
		timingSafeEqual(createHash("sha256").update(header.slice(7)).digest(), createHash("sha256").update(token).digest())
	);
}

let cachedIsoMs = -1;
let cachedIsoText = "";
export const isoNow = () => {
	const ms = Date.now();
	if (ms !== cachedIsoMs) {
		cachedIsoMs = ms;
		cachedIsoText = new Date(ms).toISOString();
	}
	return cachedIsoText;
};

export async function withFetchTimeout(timeoutMs, use) {
	const controller = new AbortController();
	const timer = setTimeout(
		() => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")),
		timeoutMs,
	);
	timer.unref?.();
	try {
		return await use(controller.signal);
	} finally {
		clearTimeout(timer);
	}
}

export function answering(handle, bodyTimeoutMs = BODY_READ_TIMEOUT_MS) {
	return async (request, response) => {
		const startedAtMs = performance.now();
		const startedWallMs = Date.now();
		const trace = resolveDataTrace(request.headers[TRACEPARENT_HEADER]);
		return dataTraceStorage.run(trace, async () => {
			const gone = new AbortController();
			response.once("close", () => {
				if (!response.writableEnded) gone.abort();
			});
			const read = (maximum) =>
				new Promise((resolve, reject) => {
					const declared = Number(request.headers["content-length"]);
					if (!Number.isSafeInteger(declared) || declared < 0) return reject(new Refusal(411, "Say the body's length"));
					if (declared > maximum) return reject(new Refusal(413, "The body is too large"));
					if (declared === 0 && request.complete) return resolve("");
					const parts = [];
					let bytes = 0;
					let settled = false;
					const finish = (fn, value) => {
						if (settled) return;
						settled = true;
						clearTimeout(timer);
						request.off("data", onData);
						request.off("end", onEnd);
						request.off("error", onFailed);
						request.off("aborted", onFailed);
						request.off("close", onFailed);
						fn(value);
					};
					const onData = (part) => {
						bytes += part.length;
						if (bytes > maximum) {
							request.pause();
							finish(reject, new Refusal(413, "The body is too large"));
						} else parts.push(part);
					};
					const onEnd = () =>
						finish(resolve, parts.length === 0 ? "" : parts.length === 1 ? parts[0].toString("utf8") : Buffer.concat(parts).toString("utf8"));
					const onFailed = () => finish(reject, new Refusal(400, "The body did not arrive"));
					const timer = setTimeout(() => {
						request.pause();
						finish(reject, new Refusal(408, "The body took too long"));
					}, bodyTimeoutMs);
					timer.unref?.();
					request.on("data", onData);
					request.on("end", onEnd);
					request.on("error", onFailed);
					request.on("aborted", onFailed);
					request.on("close", onFailed);
				});
			let status = 200;
			let value;
			let pathname = "/";
			try {
				const rawUrl = request.url ?? "/";
				let search = "";
				if (rawUrl.startsWith("/") && !rawUrl.includes("..") && !rawUrl.includes("#")) {
					const q = rawUrl.indexOf("?");
					pathname = q >= 0 ? rawUrl.slice(0, q) : rawUrl;
					search = q >= 0 ? rawUrl.slice(q) : "";
				} else {
					const parsed = new URL(rawUrl, "http://gateway");
					pathname = parsed.pathname;
					search = parsed.search;
				}
				const remoteAddress = request.socket?.remoteAddress ?? "";
				value = await handle(request.method, pathname, request.headers, read, gone.signal, search, remoteAddress);
			} catch (error) {
				const refusal = error instanceof Refusal ? error : new Refusal(500, "The data gateway failed");
				status = refusal.status;
				value = { error: refusal.message, ...refusal.extra };
			}
			const durationMs = Math.max(0, Math.round((performance.now() - startedAtMs) * 10) / 10);
			if (pathname !== "/v1/admin/traces") {
				recordDataTraceSpan({
					traceId: trace.traceId,
					spanId: trace.spanId,
					...(trace.parentSpanId ? { parentSpanId: trace.parentSpanId } : {}),
					service: "company-data-gateway",
					name: tracePathLabel(request.method, pathname),
					startedAtMs: startedWallMs,
					durationMs,
					status: gone.signal.aborted || status >= 500 ? "error" : "ok",
					statusCode: status,
				});
			}
			if (gone.signal.aborted) {
				request.destroy();
				return;
			}
			const text = value && typeof value === "object" && typeof value[RAW_JSON] === "string" ? value[RAW_JSON] : JSON.stringify(value);
			const payload = Buffer.from(text, "utf8");
			const hasDeclaredBody =
				(request.headers["content-length"] !== undefined && request.headers["content-length"] !== "0") ||
				request.headers["transfer-encoding"] !== undefined;
			const closeUnread = hasDeclaredBody && !request.complete;
			response.writeHead(status, {
				"content-type": "application/json",
				"content-length": payload.length,
				"cache-control": "no-store",
				[QORPERA_TRACE_ID_HEADER]: trace.traceId,
				[SERVER_TIMING_HEADER]: `data_gw;dur=${durationMs}`,
				...(closeUnread ? { connection: "close" } : {}),
			});
			if (closeUnread) response.end(payload, () => request.destroy());
			else response.end(payload);
		});
	};
}

function listenServer(server, port, host) {
	return new Promise((resolve, reject) => {
		const onError = (error) => reject(error);
		server.once("error", onError);
		server.listen(port, host, () => {
			server.removeListener("error", onError);
			resolve(server);
		});
	});
}

export function serve(gateway, { host = "127.0.0.1", port = 0, bodyTimeoutMs = BODY_READ_TIMEOUT_MS } = {}) {
	const server = http.createServer(
		answering(
			(method, path, headers, read, gone, search, remoteAddress) => gateway.handle(method, path, headers, read, gone, search, remoteAddress),
			bodyTimeoutMs,
		),
	);
	server.keepAliveTimeout = 65_000;
	server.headersTimeout = 70_000;
	return listenServer(server, port, host);
}

export function createClusterWorkerCallbacks(send) {
	return {
		onAgentRead: ({ pid, delta }) => send({ type: "agentRead", pid, delta }),
		onDrop: (event) => send({ type: "drop", ...event }),
		onTestSchemaDrop: (event) => send({ type: "testSchemaDrop", ...event }),
		onSchemaChange: (event) => send({ type: "schemaChange", ...event }),
		onMakeRoom: (event) => send({ type: "makeRoom", ...event }),
		onUnsettledTx: (database, txid) => send({ type: "unsettledTx", database, txid }),
	};
}

export function applyClusterBroadcast(gateway, message) {
	if (message?.type === "testSchemaDrop" && typeof message.database === "string" && typeof message.schema === "string") {
		void gateway.evictTestSchema(message.database, message.schema);
		return true;
	}
	if (message?.type === "schemaChange" && typeof message.database === "string" && typeof message.schema === "string") {
		gateway.notifySchemaChange(message.database, message.schema);
		return true;
	}
	if (message?.type === "makeRoom" && typeof message.database === "string") {
		void gateway.reclaimIdlePools(message.database);
		return true;
	}
	if (message?.type === "drop") {
		if (message.kind === "company" && typeof message.database === "string") void gateway.evictCompany(message.database);
		else if (message.kind === "database" && typeof message.database === "string" && typeof message.schema === "string")
			void gateway.evictDatabase(message.database, message.schema, message.n ?? null);
		return true;
	}
	return false;
}

export function relayClusterBroadcast(gateway, message, senderId, workers, send) {
	if (!applyClusterBroadcast(gateway, message)) return false;
	for (const peer of Object.values(workers ?? {})) {
		if (peer && peer.id !== senderId && peer.isConnected()) send(peer, message);
	}
	return true;
}

export function serveRuns(gateway, { host = "127.0.0.1", port = 0, cert = null, key = null, bodyTimeoutMs = BODY_READ_TIMEOUT_MS } = {}) {
	if ((cert === null) !== (key === null)) throw new Error("The run door needs both a certificate and its key, or neither");
	if (cert === null && !["127.0.0.1", "::1", "localhost"].includes(host)) throw new Error("The run door off loopback needs TLS");
	const handler = answering(
		(method, path, headers, read, gone, search) => gateway.handleRun(method, path, headers, read, gone, search),
		bodyTimeoutMs,
	);
	const server = cert === null ? http.createServer(handler) : https.createServer({ cert, key, minVersion: "TLSv1.2" }, handler);
	server.keepAliveTimeout = 65_000;
	server.headersTimeout = 70_000;
	return listenServer(server, port, host);
}
