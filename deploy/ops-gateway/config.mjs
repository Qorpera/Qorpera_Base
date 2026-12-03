import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export const OPS_GATEWAY_CONFIG_SCHEMA = "qorpera.ops-gateway/v1";

const NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const HOST_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$/;
const USER_PATTERN = /^[a-z_][a-z0-9_-]{0,31}$/;
const DB_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_$-]{0,62}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const CREDENTIAL_NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
export const ALLOWED_UNIT_PATTERN =
	/^(qorpera-[a-z0-9@._-]+|snap\.lxd\.[a-z0-9@._-]+|lxd|docker|containerd|cloudflared)(\.service|\.timer|\.socket)?$/;

function assertCondition(ok, message) {
	if (!ok) throw new Error(message);
}

function assertObject(value, label) {
	assertCondition(value !== null && typeof value === "object" && !Array.isArray(value), `${label} must be an object`);
}

function assertNonEmptyString(value, label, maxLength = 512) {
	assertCondition(
		typeof value === "string" && value.length > 0 && value.length <= maxLength && !/[\0\r\n]/.test(value),
		`${label} must be a non-empty single-line string`,
	);
	return value;
}

function assertPositiveInt(value, label, min, max) {
	assertCondition(Number.isSafeInteger(value) && value >= min && value <= max, `${label} must be an integer ${min}..${max}`);
	return value;
}

export function normalizeOrigin(raw, label, { allowLoopbackHttp = false } = {}) {
	const value = assertNonEmptyString(raw, label, 256);
	let parsed;
	try {
		parsed = new URL(value);
	} catch {
		throw new Error(`${label} must be a valid URL`);
	}
	const isLoopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1";
	const protocolOk = parsed.protocol === "https:" || (allowLoopbackHttp && isLoopback && parsed.protocol === "http:");
	assertCondition(protocolOk, `${label} must use https (or loopback http in local mode)`);
	assertCondition(!parsed.username && !parsed.password, `${label} must not contain credentials`);
	assertCondition(parsed.pathname === "/" && !parsed.search && !parsed.hash, `${label} must be an origin without path, query or hash`);
	assertCondition(value === parsed.origin, `${label} must be normalized without a trailing slash`);
	return parsed.origin;
}

export function resolveFileOrCredentialPath(spec, label, env = process.env) {
	const value = assertNonEmptyString(spec, label, 1024);
	if (value.startsWith("credential:")) {
		const name = value.slice("credential:".length);
		assertCondition(CREDENTIAL_NAME_PATTERN.test(name), `${label}: invalid credential name`);
		const credDir = env.CREDENTIALS_DIRECTORY;
		assertCondition(typeof credDir === "string" && isAbsolute(credDir), `${label}: CREDENTIALS_DIRECTORY is not set`);
		return join(credDir, name);
	}
	assertCondition(isAbsolute(value), `${label} must be an absolute path or credential:<name>`);
	return resolve(value);
}

function validateNodeConfig(name, raw) {
	assertCondition(NAME_PATTERN.test(name), `nodes.${name}: invalid node name`);
	assertObject(raw, `nodes.${name}`);
	const label = raw.label !== undefined ? assertNonEmptyString(raw.label, `nodes.${name}.label`, 64) : name;
	const host = assertNonEmptyString(raw.host, `nodes.${name}.host`, 253);
	assertCondition(HOST_PATTERN.test(host), `nodes.${name}.host: invalid host`);
	const sshUser = assertNonEmptyString(raw.sshUser, `nodes.${name}.sshUser`, 32);
	assertCondition(USER_PATTERN.test(sshUser), `nodes.${name}.sshUser: invalid sshUser`);
	const sshPort = raw.sshPort !== undefined ? assertPositiveInt(raw.sshPort, `nodes.${name}.sshPort`, 1, 65535) : 22;
	const sshKeyFile = assertNonEmptyString(raw.sshKeyFile, `nodes.${name}.sshKeyFile`, 1024);
	const knownHostsFile = assertNonEmptyString(raw.knownHostsFile, `nodes.${name}.knownHostsFile`, 1024);
	const allowedUnits = raw.allowedUnits ?? null;
	if (allowedUnits !== null) {
		assertCondition(Array.isArray(allowedUnits) && allowedUnits.length <= 128, `nodes.${name}.allowedUnits must be an array`);
		for (const unit of allowedUnits) {
			assertCondition(typeof unit === "string" && ALLOWED_UNIT_PATTERN.test(unit), `nodes.${name}.allowedUnits: invalid unit ${unit}`);
		}
	}
	return Object.freeze({
		name,
		label,
		host,
		sshUser,
		sshPort,
		sshKeyFile,
		knownHostsFile,
		parityBin:
			raw.parityBin !== undefined
				? assertNonEmptyString(raw.parityBin, `nodes.${name}.parityBin`, 256)
				: "/usr/local/libexec/qorpera-node-parity/qorpera-node-parity.mjs",
		nodeAgentBin:
			raw.nodeAgentBin !== undefined
				? assertNonEmptyString(raw.nodeAgentBin, `nodes.${name}.nodeAgentBin`, 256)
				: "/opt/qorpera-node/agent/qorpera-node-agent.mjs",
		agentExitBin:
			raw.agentExitBin !== undefined
				? assertNonEmptyString(raw.agentExitBin, `nodes.${name}.agentExitBin`, 256)
				: "/usr/local/libexec/qorpera-agent-exit/qorpera-agent-exit.sh",
		guestGuardBin:
			raw.guestGuardBin !== undefined
				? assertNonEmptyString(raw.guestGuardBin, `nodes.${name}.guestGuardBin`, 256)
				: "/usr/local/libexec/qorpera-guest-guard/qorpera-guest-guard.sh",
		allowedUnits: allowedUnits ? Object.freeze([...new Set(allowedUnits)]) : null,
	});
}

function validateDatabaseConfig(name, raw) {
	assertCondition(NAME_PATTERN.test(name), `databases.${name}: invalid database target name`);
	assertObject(raw, `databases.${name}`);
	const host = assertNonEmptyString(raw.host, `databases.${name}.host`, 253);
	assertCondition(HOST_PATTERN.test(host), `databases.${name}.host: invalid host`);
	const port = raw.port !== undefined ? assertPositiveInt(raw.port, `databases.${name}.port`, 1, 65535) : 5432;
	const database = raw.database !== undefined ? assertNonEmptyString(raw.database, `databases.${name}.database`, 63) : "postgres";
	assertCondition(DB_NAME_PATTERN.test(database), `databases.${name}.database: invalid database name`);
	const user = assertNonEmptyString(raw.user, `databases.${name}.user`, 63);
	assertCondition(DB_NAME_PATTERN.test(user), `databases.${name}.user: invalid user`);
	const passwordFile = assertNonEmptyString(raw.passwordFile, `databases.${name}.passwordFile`, 1024);
	const caFile = assertNonEmptyString(raw.caFile, `databases.${name}.caFile`, 1024);
	const caSha256 = assertNonEmptyString(raw.caSha256, `databases.${name}.caSha256`, 64);
	assertCondition(SHA256_PATTERN.test(caSha256), `databases.${name}.caSha256 must be 64 lowercase hex chars`);
	const maxRows = raw.maxRows !== undefined ? assertPositiveInt(raw.maxRows, `databases.${name}.maxRows`, 1, 1000) : 200;
	const maxBytes =
		raw.maxBytes !== undefined ? assertPositiveInt(raw.maxBytes, `databases.${name}.maxBytes`, 1024, 4 * 1024 * 1024) : 512 * 1024;
	const statementTimeoutMs =
		raw.statementTimeoutMs !== undefined
			? assertPositiveInt(raw.statementTimeoutMs, `databases.${name}.statementTimeoutMs`, 500, 30_000)
			: 10_000;
	return Object.freeze({
		name,
		host,
		port,
		database,
		user,
		passwordFile,
		caFile,
		caSha256,
		maxRows,
		maxBytes,
		statementTimeoutMs,
	});
}

function validateTestMachinesConfig(raw) {
	if (raw === undefined || raw === null) return null;
	assertObject(raw, "testMachines");
	const sshKeyFile = assertNonEmptyString(raw.sshKeyFile, "testMachines.sshKeyFile", 1024);
	const knownHostsFile = assertNonEmptyString(raw.knownHostsFile, "testMachines.knownHostsFile", 1024);
	const workDir = assertNonEmptyString(raw.workDir, "testMachines.workDir", 1024);
	assertCondition(isAbsolute(workDir), "testMachines.workDir must be an absolute path");
	const runOnNodeScript =
		raw.runOnNodeScript !== undefined ? assertNonEmptyString(raw.runOnNodeScript, "testMachines.runOnNodeScript", 1024) : null;
	if (runOnNodeScript !== null) assertCondition(isAbsolute(runOnNodeScript), "testMachines.runOnNodeScript must be an absolute path");
	const machinesRaw = raw.machines ?? [];
	assertCondition(Array.isArray(machinesRaw) && machinesRaw.length >= 1 && machinesRaw.length <= 8, "testMachines.machines must have 1..8 entries");
	const machines = machinesRaw.map((entry, idx) => {
		assertObject(entry, `testMachines.machines[${idx}]`);
		const name = assertNonEmptyString(entry.name, `testMachines.machines[${idx}].name`, 32);
		assertCondition(NAME_PATTERN.test(name), `testMachines.machines[${idx}].name: invalid machine name`);
		const host = assertNonEmptyString(entry.host, `testMachines.machines[${idx}].host`, 253);
		const jump = entry.jump ? assertNonEmptyString(entry.jump, `testMachines.machines[${idx}].jump`, 253) : null;
		return Object.freeze({ name, host, jump });
	});
	return Object.freeze({
		sshKeyFile,
		knownHostsFile,
		workDir,
		runOnNodeScript,
		machines: Object.freeze(machines),
	});
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SERVICE_KEY_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;

function validateDeployConfig(raw, nodes, { allowLoopbackHttp = false } = {}) {
	if (raw === undefined || raw === null) return null;
	assertObject(raw, "deploy");
	const releaseKeyFile =
		raw.releaseKeyFile !== undefined && raw.releaseKeyFile !== null
			? assertNonEmptyString(raw.releaseKeyFile, "deploy.releaseKeyFile", 1024)
			: null;
	const operatorDatabase =
		raw.operatorDatabase !== undefined && raw.operatorDatabase !== null
			? validateDatabaseConfig("operator", raw.operatorDatabase)
			: null;
	const nodeOrderRaw = raw.nodeOrder ?? Object.keys(nodes).sort();
	assertCondition(Array.isArray(nodeOrderRaw) && nodeOrderRaw.length <= 16, "deploy.nodeOrder must be an array");
	for (const name of nodeOrderRaw) {
		assertCondition(typeof name === "string" && Object.hasOwn(nodes, name), `deploy.nodeOrder references unknown node ${name}`);
	}
	const nodeIdsRaw = raw.nodeIds ?? {};
	assertObject(nodeIdsRaw, "deploy.nodeIds");
	const nodeIds = {};
	for (const [name, id] of Object.entries(nodeIdsRaw)) {
		assertCondition(Object.hasOwn(nodes, name), `deploy.nodeIds references unknown node ${name}`);
		assertCondition(typeof id === "string" && UUID_PATTERN.test(id), `deploy.nodeIds.${name} must be a UUID`);
		nodeIds[name] = id;
	}
	let edgeFunctions = null;
	if (raw.edgeFunctions !== undefined && raw.edgeFunctions !== null) {
		assertObject(raw.edgeFunctions, "deploy.edgeFunctions");
		const host = assertNonEmptyString(raw.edgeFunctions.host, "deploy.edgeFunctions.host", 253);
		assertCondition(HOST_PATTERN.test(host), "deploy.edgeFunctions.host: invalid host");
		const sshUser = assertNonEmptyString(raw.edgeFunctions.sshUser, "deploy.edgeFunctions.sshUser", 32);
		assertCondition(USER_PATTERN.test(sshUser), "deploy.edgeFunctions.sshUser: invalid sshUser");
		const sshPort =
			raw.edgeFunctions.sshPort !== undefined
				? assertPositiveInt(raw.edgeFunctions.sshPort, "deploy.edgeFunctions.sshPort", 1, 65535)
				: 22;
		const sshKeyFile = assertNonEmptyString(raw.edgeFunctions.sshKeyFile, "deploy.edgeFunctions.sshKeyFile", 1024);
		const knownHostsFile = assertNonEmptyString(raw.edgeFunctions.knownHostsFile, "deploy.edgeFunctions.knownHostsFile", 1024);
		const functionsDir = assertNonEmptyString(raw.edgeFunctions.functionsDir, "deploy.edgeFunctions.functionsDir", 512);
		assertCondition(isAbsolute(functionsDir), "deploy.edgeFunctions.functionsDir must be an absolute path");
		const restartCommand = raw.edgeFunctions.restartCommand ?? [];
		assertCondition(
			Array.isArray(restartCommand) && restartCommand.length <= 16 && restartCommand.every((s) => typeof s === "string" && s.length > 0 && !/[\0\r\n]/.test(s)),
			"deploy.edgeFunctions.restartCommand must be an array of non-empty strings",
		);
		edgeFunctions = Object.freeze({
			host,
			sshUser,
			sshPort,
			sshKeyFile,
			knownHostsFile,
			functionsDir,
			restartCommand: Object.freeze([...restartCommand]),
		});
	}
	const allowedServicesRaw = raw.allowedServices ?? {};
	assertObject(allowedServicesRaw, "deploy.allowedServices");
	const allowedServices = {};
	for (const [key, entry] of Object.entries(allowedServicesRaw)) {
		assertCondition(SERVICE_KEY_PATTERN.test(key), `deploy.allowedServices.${key}: invalid service key`);
		assertObject(entry, `deploy.allowedServices.${key}`);
		const unit = assertNonEmptyString(entry.unit, `deploy.allowedServices.${key}.unit`, 128);
		assertCondition(ALLOWED_UNIT_PATTERN.test(unit), `deploy.allowedServices.${key}.unit: disallowed unit ${unit}`);
		assertCondition(Array.isArray(entry.nodes) && entry.nodes.length >= 1, `deploy.allowedServices.${key}.nodes must be non-empty`);
		for (const nodeName of entry.nodes) {
			assertCondition(Object.hasOwn(nodes, nodeName), `deploy.allowedServices.${key}.nodes references unknown node ${nodeName}`);
		}
		allowedServices[key] = Object.freeze({
			key,
			unit,
			nodes: Object.freeze([...new Set(entry.nodes)]),
		});
	}
	let webhookUrl = null;
	if (raw.webhookUrl !== undefined && raw.webhookUrl !== null && raw.webhookUrl !== "") {
		const parsed = new URL(assertNonEmptyString(raw.webhookUrl, "deploy.webhookUrl", 512));
		const isLoopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
		assertCondition(
			parsed.protocol === "https:" || (allowLoopbackHttp && isLoopback && parsed.protocol === "http:"),
			"deploy.webhookUrl must use https",
		);
		webhookUrl = parsed.toString();
	}
	const webhookSecretFile =
		raw.webhookSecretFile !== undefined && raw.webhookSecretFile !== null
			? assertNonEmptyString(raw.webhookSecretFile, "deploy.webhookSecretFile", 1024)
			: null;
	const workDir =
		raw.workDir !== undefined && raw.workDir !== null
			? assertNonEmptyString(raw.workDir, "deploy.workDir", 1024)
			: null;
	if (workDir !== null) assertCondition(isAbsolute(workDir), "deploy.workDir must be an absolute path");
	const drainPollMs =
		raw.drainPollMs !== undefined ? assertPositiveInt(raw.drainPollMs, "deploy.drainPollMs", 50, 60_000) : 5_000;
	const drainTimeoutMs =
		raw.drainTimeoutMs !== undefined
			? assertPositiveInt(raw.drainTimeoutMs, "deploy.drainTimeoutMs", 1_000, 3_600_000)
			: 900_000;
	return Object.freeze({
		releaseKeyFile,
		operatorDatabase,
		nodeOrder: Object.freeze([...nodeOrderRaw]),
		nodeIds: Object.freeze(nodeIds),
		edgeFunctions,
		allowedServices: Object.freeze(allowedServices),
		webhookUrl,
		webhookSecretFile,
		workDir,
		drainPollMs,
		drainTimeoutMs,
	});
}

function validateShellsConfig(raw, nodes) {
	if (raw === undefined || raw === null) return null;
	assertObject(raw, "shells");
	const enabled = raw.enabled !== undefined ? Boolean(raw.enabled) : true;
	const defaultTtlSeconds =
		raw.defaultTtlSeconds !== undefined ? assertPositiveInt(raw.defaultTtlSeconds, "shells.defaultTtlSeconds", 60, 3600) : 900;
	const maxTtlSeconds =
		raw.maxTtlSeconds !== undefined ? assertPositiveInt(raw.maxTtlSeconds, "shells.maxTtlSeconds", 60, 7200) : 3600;
	assertCondition(defaultTtlSeconds <= maxTtlSeconds, "shells.defaultTtlSeconds must be <= maxTtlSeconds");
	const maxConcurrent =
		raw.maxConcurrent !== undefined ? assertPositiveInt(raw.maxConcurrent, "shells.maxConcurrent", 1, 8) : 2;
	const targetsRaw = raw.targets ?? {};
	assertObject(targetsRaw, "shells.targets");
	const targets = {};
	for (const [name, entry] of Object.entries(targetsRaw)) {
		assertCondition(NAME_PATTERN.test(name), `shells.targets.${name}: invalid target name`);
		assertObject(entry, `shells.targets.${name}`);
		if (entry.node !== undefined) {
			const node = nodes[entry.node];
			assertCondition(Boolean(node), `shells.targets.${name}.node references unknown node ${entry.node}`);
			targets[name] = Object.freeze({
				name,
				host: node.host,
				sshUser: node.sshUser,
				sshPort: node.sshPort,
				sshKeyFile: node.sshKeyFile,
				knownHostsFile: node.knownHostsFile,
				jump: null,
			});
		} else {
			const host = assertNonEmptyString(entry.host, `shells.targets.${name}.host`, 253);
			assertCondition(HOST_PATTERN.test(host), `shells.targets.${name}.host: invalid host`);
			const sshUser = assertNonEmptyString(entry.sshUser, `shells.targets.${name}.sshUser`, 32);
			assertCondition(USER_PATTERN.test(sshUser), `shells.targets.${name}.sshUser: invalid sshUser`);
			const sshPort =
				entry.sshPort !== undefined ? assertPositiveInt(entry.sshPort, `shells.targets.${name}.sshPort`, 1, 65535) : 22;
			const sshKeyFile = assertNonEmptyString(entry.sshKeyFile, `shells.targets.${name}.sshKeyFile`, 1024);
			const knownHostsFile = assertNonEmptyString(entry.knownHostsFile, `shells.targets.${name}.knownHostsFile`, 1024);
			const jump = entry.jump ? assertNonEmptyString(entry.jump, `shells.targets.${name}.jump`, 253) : null;
			targets[name] = Object.freeze({
				name,
				host,
				sshUser,
				sshPort,
				sshKeyFile,
				knownHostsFile,
				jump,
			});
		}
	}
	return Object.freeze({
		enabled,
		defaultTtlSeconds,
		maxTtlSeconds,
		maxConcurrent,
		targets: Object.freeze(targets),
	});
}

export function validateConfig(raw, { allowLoopbackHttp = false } = {}) {
	assertObject(raw, "config");
	assertCondition(raw.schema === OPS_GATEWAY_CONFIG_SCHEMA, `config.schema must be ${OPS_GATEWAY_CONFIG_SCHEMA}`);
	const listenRaw = raw.listen ?? {};
	assertObject(listenRaw, "listen");
	const listenHost = listenRaw.host !== undefined ? assertNonEmptyString(listenRaw.host, "listen.host", 128) : "127.0.0.1";
	assertCondition(HOST_PATTERN.test(listenHost), "listen.host: invalid host");
	const listenPort = listenRaw.port !== undefined ? assertPositiveInt(listenRaw.port, "listen.port", 0, 65535) : 8890;

	const publicOrigin = normalizeOrigin(raw.publicOrigin, "publicOrigin", { allowLoopbackHttp });
	const rpId = raw.rpId !== undefined ? assertNonEmptyString(raw.rpId, "rpId", 253) : new URL(publicOrigin).hostname;
	const rpName = raw.rpName !== undefined ? assertNonEmptyString(raw.rpName, "rpName", 120) : "Qorpera Ops Gateway";

	const allowedOriginsRaw = raw.allowedOrigins ?? [];
	assertCondition(Array.isArray(allowedOriginsRaw) && allowedOriginsRaw.length <= 16, "allowedOrigins must be an array of at most 16 origins");
	const allowedOrigins = Object.freeze([
		...new Set([publicOrigin, ...allowedOriginsRaw.map((item, idx) => normalizeOrigin(item, `allowedOrigins[${idx}]`, { allowLoopbackHttp }))]),
	]);

	const stateDir = assertNonEmptyString(raw.stateDir, "stateDir", 1024);
	assertCondition(isAbsolute(stateDir), "stateDir must be an absolute path");

	const repoMirrorDir = raw.repoMirrorDir ? assertNonEmptyString(raw.repoMirrorDir, "repoMirrorDir", 1024) : null;
	if (repoMirrorDir !== null) assertCondition(isAbsolute(repoMirrorDir), "repoMirrorDir must be an absolute path");

	const ownerRaw = raw.owner ?? {};
	assertObject(ownerRaw, "owner");
	const owner = Object.freeze({
		id: ownerRaw.id !== undefined ? assertNonEmptyString(ownerRaw.id, "owner.id", 64) : "owner",
		name: ownerRaw.name !== undefined ? assertNonEmptyString(ownerRaw.name, "owner.name", 128) : "jonas@qorpera.com",
		displayName: ownerRaw.displayName !== undefined ? assertNonEmptyString(ownerRaw.displayName, "owner.displayName", 128) : "Qorpera Owner",
	});

	const nodesRaw = raw.nodes ?? {};
	assertObject(nodesRaw, "nodes");
	const nodes = Object.freeze(
		Object.fromEntries(Object.entries(nodesRaw).map(([name, value]) => [name, validateNodeConfig(name, value)])),
	);

	const databasesRaw = raw.databases ?? {};
	assertObject(databasesRaw, "databases");
	const databases = Object.freeze(
		Object.fromEntries(Object.entries(databasesRaw).map(([name, value]) => [name, validateDatabaseConfig(name, value)])),
	);

	const testMachines = validateTestMachinesConfig(raw.testMachines);
	const deploy = validateDeployConfig(raw.deploy, nodes, { allowLoopbackHttp });
	const shells = validateShellsConfig(raw.shells, nodes);

	const limitsRaw = raw.limits ?? {};
	assertObject(limitsRaw, "limits");
	const limits = Object.freeze({
		maxRequestBodyBytes:
			limitsRaw.maxRequestBodyBytes !== undefined
				? assertPositiveInt(limitsRaw.maxRequestBodyBytes, "limits.maxRequestBodyBytes", 1024, 16 * 1024 * 1024)
				: 1024 * 1024,
		maxPatchBundleBytes:
			limitsRaw.maxPatchBundleBytes !== undefined
				? assertPositiveInt(limitsRaw.maxPatchBundleBytes, "limits.maxPatchBundleBytes", 1024, 64 * 1024 * 1024)
				: 25 * 1024 * 1024,
		maxLogLines:
			limitsRaw.maxLogLines !== undefined ? assertPositiveInt(limitsRaw.maxLogLines, "limits.maxLogLines", 10, 5000) : 1000,
		maxConcurrentTestRuns:
			limitsRaw.maxConcurrentTestRuns !== undefined
				? assertPositiveInt(limitsRaw.maxConcurrentTestRuns, "limits.maxConcurrentTestRuns", 1, 16)
				: 6,
		sessionTtlSeconds:
			limitsRaw.sessionTtlSeconds !== undefined
				? assertPositiveInt(limitsRaw.sessionTtlSeconds, "limits.sessionTtlSeconds", 300, 30 * 86400)
				: 12 * 3600,
		challengeTtlSeconds:
			limitsRaw.challengeTtlSeconds !== undefined
				? assertPositiveInt(limitsRaw.challengeTtlSeconds, "limits.challengeTtlSeconds", 30, 600)
				: 300,
		requireUserVerification:
			limitsRaw.requireUserVerification !== undefined ? Boolean(limitsRaw.requireUserVerification) : true,
	});

	return Object.freeze({
		schema: OPS_GATEWAY_CONFIG_SCHEMA,
		listen: Object.freeze({ host: listenHost, port: listenPort }),
		publicOrigin,
		rpId,
		rpName,
		allowedOrigins,
		stateDir: resolve(stateDir),
		repoMirrorDir: repoMirrorDir ? resolve(repoMirrorDir) : null,
		owner,
		nodes,
		databases,
		testMachines,
		deploy,
		shells,
		limits,
	});
}

export function loadConfigFile(configPath, options = {}) {
	assertCondition(existsSync(configPath), `Missing config file: ${configPath}`);
	const parsed = JSON.parse(readFileSync(configPath, "utf8"));
	return validateConfig(parsed, options);
}
