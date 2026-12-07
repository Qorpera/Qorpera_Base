#!/usr/bin/env node
import { pathToFileURL } from "node:url";

const USAGE = `Usage: qops [--url <gateway-url>] [--token <token>] <command> [args]

Commands:
  overview
  health
  health-history [--minutes <n>]
  nodes
  status <node>
  services <node>
  logs <node> <unit> [--lines <n>] [--since <spec>] [--follow]
  lxd <node>
  guard <node>
  parity
  databases
  sql <target> <query> [--max-rows <n>]
  test-list [--limit <n>]
  test-status <runId>
  test-logs <runId>
  test-cancel <runId>
  deploy-list [--limit <n>]
  deploy-propose --kind <sql-only|runtime-roll|node-release|edge-functions|service-restart> --reason <text> [flags]
  deploy-status <deployId>
  deploy-logs <deployId>

Environment:
  OPS_GATEWAY_URL             Gateway origin (e.g. https://ops.qorpera.com; fallback QORPERA_OPS_GATEWAY_URL)
  OPS_GATEWAY_TOKEN           Scoped automation API token (qops_...; fallback QORPERA_OPS_GATEWAY_TOKEN)`;

export async function consumeSseStream(response, onEvent) {
	if (!response.body) throw new Error("Empty SSE stream body");
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let eventName = "message";
	let dataLines = [];

	const dispatch = () => {
		if (dataLines.length === 0) {
			eventName = "message";
			return;
		}
		const data = dataLines.join("\n");
		const name = eventName;
		eventName = "message";
		dataLines = [];
		onEvent(name, data);
	};

	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		buffer += decoder.decode(value, { stream: true });
		for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
			const rawLine = buffer.slice(0, nl).replace(/\r$/, "");
			buffer = buffer.slice(nl + 1);
			if (rawLine === "") {
				dispatch();
			} else if (rawLine.startsWith(":")) {
				continue;
			} else if (rawLine.startsWith("event:")) {
				eventName = rawLine.slice(6).trim();
			} else if (rawLine.startsWith("data:")) {
				const rest = rawLine.slice(5);
				dataLines.push(rest.startsWith(" ") ? rest.slice(1) : rest);
			}
		}
	}
	buffer += decoder.decode();
	if (buffer.trim()) {
		if (buffer.startsWith("data:")) dataLines.push(buffer.slice(5).trimStart());
	}
	dispatch();
}

export function createOpsClient({ url, token, fetchImpl = fetch } = {}) {
	if (typeof url !== "string" || !url.trim()) {
		throw new Error("Ops gateway URL is required (OPS_GATEWAY_URL or --url)");
	}
	if (typeof token !== "string" || !token.trim()) {
		throw new Error("Ops gateway token is required (OPS_GATEWAY_TOKEN or --token)");
	}
	const base = url.replace(/\/+$/, "");

	async function requestJson(path, { method = "GET", body = undefined, signal = undefined } = {}) {
		const headers = { authorization: `Bearer ${token}` };
		if (body !== undefined) headers["content-type"] = "application/json";
		const res = await fetchImpl(`${base}${path}`, {
			method,
			headers,
			body: body !== undefined ? JSON.stringify(body) : undefined,
			redirect: "error",
			signal,
		});
		const data = await res.json().catch(() => ({}));
		if (!res.ok) {
			const err = new Error(data.error || `Ops gateway HTTP ${res.status}`);
			err.statusCode = res.status;
			throw err;
		}
		return data;
	}

	async function requestSse(path, onEvent, { signal = undefined } = {}) {
		const res = await fetchImpl(`${base}${path}`, {
			method: "GET",
			headers: {
				authorization: `Bearer ${token}`,
				accept: "text/event-stream",
			},
			redirect: "error",
			signal,
		});
		if (!res.ok) {
			const data = await res.json().catch(() => ({}));
			const err = new Error(data.error || `Ops gateway HTTP ${res.status}`);
			err.statusCode = res.status;
			throw err;
		}
		await consumeSseStream(res, onEvent);
	}

	return {
		overview: () => requestJson("/v1/fleet/overview"),
		health: () => requestJson("/v1/fleet/health"),
		healthHistory: (minutes = 60) => requestJson(`/v1/fleet/health/history?minutes=${encodeURIComponent(String(minutes))}`),
		nodes: () => requestJson("/v1/nodes"),
		nodeStatus: (node) => requestJson(`/v1/nodes/${encodeURIComponent(node)}/status`),
		nodeServices: (node) => requestJson(`/v1/nodes/${encodeURIComponent(node)}/services`),
		nodeLogs: (node, { unit, lines = 100, since = null }) => {
			const params = new URLSearchParams({ unit, lines: String(lines) });
			if (since) params.set("since", since);
			return requestJson(`/v1/nodes/${encodeURIComponent(node)}/logs?${params}`);
		},
		streamNodeLogs: (node, { unit, lines = 100 }, onEntry, { signal } = {}) => {
			const params = new URLSearchParams({ unit, lines: String(lines), follow: "1" });
			return requestSse(
				`/v1/nodes/${encodeURIComponent(node)}/logs?${params}`,
				(event, raw) => {
					if (event === "log") onEntry(JSON.parse(raw));
				},
				{ signal },
			);
		},
		nodeLxd: (node) => requestJson(`/v1/nodes/${encodeURIComponent(node)}/lxd`),
		nodeGuard: (node) => requestJson(`/v1/nodes/${encodeURIComponent(node)}/guard`),
		parity: () => requestJson("/v1/fleet/parity"),
		databases: () => requestJson("/v1/databases"),
		queryDb: (target, { sql, maxRows }) =>
			requestJson(`/v1/db/${encodeURIComponent(target)}/query`, { method: "POST", body: { sql, maxRows } }),
		listTestRuns: (limit = 30) => requestJson(`/v1/test-runs?limit=${encodeURIComponent(String(limit))}`),
		startTestRun: (payload) => requestJson("/v1/test-runs", { method: "POST", body: payload }),
		getTestRun: (runId, { includeLog = false } = {}) =>
			requestJson(`/v1/test-runs/${encodeURIComponent(runId)}${includeLog ? "?includeLog=1" : ""}`),
		streamTestRun: (runId, onEvent, { signal } = {}) =>
			requestSse(`/v1/test-runs/${encodeURIComponent(runId)}/stream`, onEvent, { signal }),
		cancelTestRun: (runId) => requestJson(`/v1/test-runs/${encodeURIComponent(runId)}/cancel`, { method: "POST" }),
		listDeploys: (limit = 30) => requestJson(`/v1/deploys?limit=${encodeURIComponent(String(limit))}`),
		proposeDeploy: (payload) => requestJson("/v1/deploys", { method: "POST", body: payload }),
		getDeploy: (deployId, { includeLog = false } = {}) =>
			requestJson(`/v1/deploys/${encodeURIComponent(deployId)}${includeLog ? "?includeLog=1" : ""}`),
		streamDeploy: (deployId, onEvent, { signal } = {}) =>
			requestSse(`/v1/deploys/${encodeURIComponent(deployId)}/stream`, onEvent, { signal }),
	};
}

export async function runQopsCli(argv, { env = process.env, stdout = process.stdout, fetchImpl = fetch } = {}) {
	let url = env.OPS_GATEWAY_URL || env.QORPERA_OPS_GATEWAY_URL || "";
	let token = env.OPS_GATEWAY_TOKEN || env.QORPERA_OPS_GATEWAY_TOKEN || "";
	const args = [...argv];
	while (args.length > 0) {
		if (args[0] === "--url") {
			url = args[1] ?? "";
			args.splice(0, 2);
		} else if (args[0] === "--token") {
			token = args[1] ?? "";
			args.splice(0, 2);
		} else if (args[0] === "--help" || args[0] === "-h") {
			stdout.write(`${USAGE}\n`);
			return 0;
		} else break;
	}
	const [cmd, ...rest] = args;
	if (!cmd) {
		stdout.write(`${USAGE}\n`);
		return 0;
	}
	const client = createOpsClient({ url, token, fetchImpl });
	const printJson = (data) => stdout.write(`${JSON.stringify(data, null, 2)}\n`);

	if (cmd === "overview") {
		printJson(await client.overview());
		return 0;
	}
	if (cmd === "health") {
		printJson(await client.health());
		return 0;
	}
	if (cmd === "health-history") {
		let minutes = 60;
		for (let i = 0; i < rest.length; i++) {
			if (rest[i] === "--minutes") {
				minutes = Number(rest[++i]);
				if (!Number.isFinite(minutes) || minutes < 1) throw new Error("--minutes must be a positive number");
			} else throw new Error(`Unknown health-history flag: ${rest[i]}`);
		}
		printJson(await client.healthHistory(minutes));
		return 0;
	}
	if (cmd === "nodes") {
		printJson(await client.nodes());
		return 0;
	}
	if (cmd === "status" && rest[0]) {
		printJson(await client.nodeStatus(rest[0]));
		return 0;
	}
	if (cmd === "services" && rest[0]) {
		printJson(await client.nodeServices(rest[0]));
		return 0;
	}
	if (cmd === "lxd" && rest[0]) {
		printJson(await client.nodeLxd(rest[0]));
		return 0;
	}
	if (cmd === "guard" && rest[0]) {
		printJson(await client.nodeGuard(rest[0]));
		return 0;
	}
	if (cmd === "parity") {
		printJson(await client.parity());
		return 0;
	}
	if (cmd === "databases") {
		printJson(await client.databases());
		return 0;
	}
	if (cmd === "logs" && rest[0] && rest[1]) {
		const [node, unit, ...flags] = rest;
		let lines = 100;
		let since = null;
		let follow = false;
		for (let i = 0; i < flags.length; i++) {
			if (flags[i] === "--lines") lines = Number(flags[++i]);
			else if (flags[i] === "--since") since = flags[++i];
			else if (flags[i] === "--follow" || flags[i] === "-f") follow = true;
			else throw new Error(`Unknown logs flag: ${flags[i]}`);
		}
		if (follow) {
			await client.streamNodeLogs(node, { unit, lines }, (entry) => {
				stdout.write(`${entry.timestamp ?? ""} ${entry.message}\n`);
			});
			return 0;
		}
		const data = await client.nodeLogs(node, { unit, lines, since });
		for (const entry of data.entries) {
			stdout.write(`${entry.timestamp ?? ""} ${entry.message}\n`);
		}
		return 0;
	}
	if (cmd === "sql" && rest[0] && rest[1]) {
		const [target, sql, ...flags] = rest;
		let maxRows;
		for (let i = 0; i < flags.length; i++) {
			if (flags[i] === "--max-rows") maxRows = Number(flags[++i]);
			else throw new Error(`Unknown sql flag: ${flags[i]}`);
		}
		printJson(await client.queryDb(target, { sql, maxRows }));
		return 0;
	}
	if (cmd === "test-list") {
		let limit = 30;
		for (let i = 0; i < rest.length; i++) {
			if (rest[i] === "--limit") limit = Number(rest[++i]);
		}
		printJson(await client.listTestRuns(limit));
		return 0;
	}
	if (cmd === "test-status" && rest[0]) {
		printJson(await client.getTestRun(rest[0]));
		return 0;
	}
	if (cmd === "test-logs" && rest[0]) {
		let exitCode = 0;
		await client.streamTestRun(rest[0], (event, raw) => {
			if (event === "chunk") stdout.write(JSON.parse(raw).text);
			else if (event === "done") exitCode = JSON.parse(raw).exitCode ?? 0;
		});
		return exitCode;
	}
	if (cmd === "test-cancel" && rest[0]) {
		printJson(await client.cancelTestRun(rest[0]));
		return 0;
	}
	if (cmd === "deploy-list") {
		let limit = 30;
		for (let i = 0; i < rest.length; i++) {
			if (rest[i] === "--limit") limit = Number(rest[++i]);
		}
		printJson(await client.listDeploys(limit));
		return 0;
	}
	if (cmd === "deploy-status" && rest[0]) {
		printJson(await client.getDeploy(rest[0]));
		return 0;
	}
	if (cmd === "deploy-logs" && rest[0]) {
		let failed = false;
		await client.streamDeploy(rest[0], (event, raw) => {
			if (event === "chunk") stdout.write(JSON.parse(raw).text);
			else if (event === "done") {
				const rec = JSON.parse(raw);
				failed = ["paused_on_error", "rollback_failed", "rehearsal_failed", "rejected"].includes(rec.status);
			}
		});
		return failed ? 1 : 0;
	}
	if (cmd === "deploy-propose") {
		const payload = {};
		const migrations = [];
		const functions = [];
		const nodes = [];
		for (let i = 0; i < rest.length; i++) {
			const flag = rest[i];
			const val = rest[++i];
			if (val === undefined) throw new Error(`Flag ${flag} requires a value`);
			if (flag === "--kind") payload.kind = val;
			else if (flag === "--reason") payload.reason = val;
			else if (flag === "--commit") payload.commitSha = val;
			else if (flag === "--base-commit") payload.baseCommit = val;
			else if (flag === "--migration") migrations.push(val);
			else if (flag === "--activation") payload.activationMigration = val;
			else if (flag === "--from-version") payload.fromVersion = Number(val);
			else if (flag === "--to-version") payload.toVersion = Number(val);
			else if (flag === "--from-sha") payload.fromSha = val;
			else if (flag === "--to-sha") payload.toSha = val;
			else if (flag === "--empty") payload.empty = val;
			else if (flag === "--node-release") payload.nodeReleaseRevision = Number(val);
			else if (flag === "--revision") payload.revision = Number(val);
			else if (flag === "--function") functions.push(val);
			else if (flag === "--service") payload.service = val;
			else if (flag === "--node") nodes.push(val);
			else throw new Error(`Unknown deploy-propose flag: ${flag}`);
		}
		if (migrations.length) payload.migrations = migrations;
		if (functions.length) payload.functions = functions;
		if (nodes.length) payload.nodes = nodes;
		printJson(await client.proposeDeploy(payload));
		return 0;
	}
	throw new Error(`Invalid arguments for '${cmd}'\n\n${USAGE}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	runQopsCli(process.argv.slice(2)).then(
		(code) => process.exit(code),
		(error) => {
			console.error(`qops: ${error.message}`);
			process.exit(1);
		},
	);
}
