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
		limits,
	});
}

export function loadConfigFile(configPath, options = {}) {
	assertCondition(existsSync(configPath), `Missing config file: ${configPath}`);
	const parsed = JSON.parse(readFileSync(configPath, "utf8"));
	return validateConfig(parsed, options);
}
