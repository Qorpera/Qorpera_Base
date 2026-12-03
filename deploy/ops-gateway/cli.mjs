#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { loadConfigFile } from "./config.mjs";
import { createOpsGatewayApp } from "./server.mjs";
import { AUTOMATION_SCOPES, OpsStore } from "./store.mjs";

const USAGE = `Usage:
  qorpera-ops-gateway serve --config <path> [--allow-loopback-http]
  qorpera-ops-gateway check-config --config <path> [--allow-loopback-http]
  qorpera-ops-gateway init-enrollment --config <path> [--ttl-seconds <n>]
  qorpera-ops-gateway create-token --config <path> --name <label> --scopes <csv> [--expires-days <n>]`;

function parseFlags(argv) {
	const flags = {};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--allow-loopback-http") {
			flags.allowLoopbackHttp = true;
			continue;
		}
		if (!arg.startsWith("--")) throw new Error(`Unexpected argument: ${arg}`);
		const key = arg.slice(2);
		const value = argv[++i];
		if (value === undefined) throw new Error(`Flag --${key} requires a value`);
		flags[key] = value;
	}
	return flags;
}

export async function runCli(argv, io = {}) {
	const stdout = io.stdout ?? process.stdout;
	const [action, ...rest] = argv;
	if (!action || action === "--help" || action === "-h") {
		stdout.write(`${USAGE}\n`);
		return 0;
	}
	const flags = parseFlags(rest);
	if (!flags.config) throw new Error("--config <path> is required");
	const config = loadConfigFile(flags.config, { allowLoopbackHttp: Boolean(flags.allowLoopbackHttp) });

	if (action === "check-config") {
		stdout.write(
			`${JSON.stringify(
				{
					ok: true,
					schema: config.schema,
					publicOrigin: config.publicOrigin,
					listen: config.listen,
					nodes: Object.keys(config.nodes),
					databases: Object.keys(config.databases),
					testMachines: config.testMachines ? config.testMachines.machines.map((m) => m.name) : [],
				},
				null,
				2,
			)}\n`,
		);
		return 0;
	}

	if (action === "init-enrollment") {
		const store = new OpsStore(config.stateDir, {
			sessionTtlSeconds: config.limits.sessionTtlSeconds,
			challengeTtlSeconds: config.limits.challengeTtlSeconds,
		});
		const ttlSeconds = flags["ttl-seconds"] ? Number(flags["ttl-seconds"]) : 1800;
		const result = store.initBootstrapEnrollment({ ttlSeconds });
		const enrollUrl = `${config.publicOrigin}/?bootstrap=${encodeURIComponent(result.bootstrapToken)}`;
		stdout.write(
			`${JSON.stringify(
				{
					enrollUrl,
					bootstrapToken: result.bootstrapToken,
					expiresAt: result.expiresAt,
					recoveryCodes: result.recoveryCodes,
				},
				null,
				2,
			)}\n`,
		);
		return 0;
	}

	if (action === "create-token") {
		const store = new OpsStore(config.stateDir);
		const scopes = String(flags.scopes ?? "")
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean);
		if (!scopes.length) throw new Error(`--scopes is required (${AUTOMATION_SCOPES.join(",")})`);
		const created = store.createAutomationToken({
			name: flags.name ?? "",
			scopes,
			expiresInDays: flags["expires-days"] ? Number(flags["expires-days"]) : 90,
		});
		stdout.write(`${JSON.stringify(created, null, 2)}\n`);
		return 0;
	}

	if (action === "serve") {
		const app = createOpsGatewayApp(config, { enableHealthSampler: true });
		const bound = await app.listen();
		stdout.write(
			`${JSON.stringify({
				event: "ops-gateway-listening",
				host: bound.host,
				port: bound.port,
				publicOrigin: config.publicOrigin,
			})}\n`,
		);
		await new Promise((resolvePromise) => {
			const stop = () => {
				void app.close().finally(resolvePromise);
			};
			process.once("SIGINT", stop);
			process.once("SIGTERM", stop);
		});
		return 0;
	}

	throw new Error(`Unknown command: ${action}\n${USAGE}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	runCli(process.argv.slice(2)).then(
		(code) => process.exit(code),
		(error) => {
			console.error(`ops-gateway: ${error.message}`);
			process.exit(1);
		},
	);
}
