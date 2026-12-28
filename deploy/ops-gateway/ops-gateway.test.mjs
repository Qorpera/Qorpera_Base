import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runViaGateway } from "../../scripts/run-on-node.mjs";
import { runCli } from "./cli.mjs";
import {
	loadConfigFile,
	OPS_GATEWAY_CONFIG_SCHEMA,
	resolveFileOrCredentialPath,
	validateConfig,
} from "./config.mjs";
import { buildMigrationBodySql, buildSignedNodeRelease, buildTransactionSql, validateMigrationSql } from "./deploys.mjs";
import {
	maskSqlLiteralsAndComments,
	parseTemperatures,
	redactSensitiveOutput,
	validateReadOnlySql,
	verifyPinnedCaFile,
} from "./fleet.mjs";
import { runQopsCli } from "./qops.mjs";
import { createOpsGatewayApp } from "./server.mjs";
import { OpsStore } from "./store.mjs";
import { decodeCbor, verifyAuthenticationResponse, verifyRegistrationResponse } from "./webauthn.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const EXAMPLE_CONFIG = join(HERE, "config.example.json");
const FAKE_SHA = "a".repeat(64);

function encodeCborUint(major, value) {
	const prefix = major << 5;
	if (value < 24) return Buffer.from([prefix | value]);
	if (value < 256) return Buffer.from([prefix | 24, value]);
	if (value < 65536) {
		const b = Buffer.alloc(3);
		b[0] = prefix | 25;
		b.writeUInt16BE(value, 1);
		return b;
	}
	const b = Buffer.alloc(5);
	b[0] = prefix | 26;
	b.writeUInt32BE(value, 1);
	return b;
}

function encodeCbor(value) {
	if (typeof value === "number") {
		if (value >= 0) return encodeCborUint(0, value);
		return encodeCborUint(1, -1 - value);
	}
	if (Buffer.isBuffer(value)) {
		return Buffer.concat([encodeCborUint(2, value.length), value]);
	}
	if (typeof value === "string") {
		const bytes = Buffer.from(value, "utf8");
		return Buffer.concat([encodeCborUint(3, bytes.length), bytes]);
	}
	if (Array.isArray(value)) {
		return Buffer.concat([encodeCborUint(4, value.length), ...value.map(encodeCbor)]);
	}
	if (value instanceof Map) {
		const parts = [encodeCborUint(5, value.size)];
		for (const [k, v] of value.entries()) {
			parts.push(encodeCbor(k), encodeCbor(v));
		}
		return Buffer.concat(parts);
	}
	throw new Error(`Unsupported test CBOR value: ${typeof value}`);
}

function makePasskeyFixture(type = "es256") {
	if (type === "es256") {
		const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
		const jwk = publicKey.export({ format: "jwk" });
		const x = Buffer.from(jwk.x, "base64url");
		const y = Buffer.from(jwk.y, "base64url");
		const cose = new Map([
			[1, 2],
			[3, -7],
			[-1, 1],
			[-2, x],
			[-3, y],
		]);
		return {
			type,
			alg: -7,
			credentialId: randomBytes(16),
			privateKey,
			coseBytes: encodeCbor(cose),
		};
	}
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const jwk = publicKey.export({ format: "jwk" });
	const x = Buffer.from(jwk.x, "base64url");
	const cose = new Map([
		[1, 1],
		[3, -8],
		[-1, 6],
		[-2, x],
	]);
	return {
		type,
		alg: -8,
		credentialId: randomBytes(16),
		privateKey,
		coseBytes: encodeCbor(cose),
	};
}

function buildRegistrationPayload(fixture, { challenge, origin, rpId, flags = 0x45, signCount = 1, crossOrigin = false }) {
	const rpIdHash = createHash("sha256").update(rpId, "utf8").digest();
	const header = Buffer.alloc(37);
	rpIdHash.copy(header, 0);
	header[32] = flags;
	header.writeUInt32BE(signCount, 33);
	const aaguid = Buffer.alloc(16, 0);
	const idLen = Buffer.alloc(2);
	idLen.writeUInt16BE(fixture.credentialId.length, 0);
	const authData = Buffer.concat([header, aaguid, idLen, fixture.credentialId, fixture.coseBytes]);
	const attestation = encodeCbor(
		new Map([
			["fmt", "none"],
			["attStmt", new Map()],
			["authData", authData],
		]),
	);
	const clientData = Buffer.from(
		JSON.stringify({ type: "webauthn.create", challenge, origin, crossOrigin }),
		"utf8",
	);
	return {
		clientDataJSON: clientData.toString("base64url"),
		attestationObject: attestation.toString("base64url"),
		transports: ["internal"],
	};
}

function buildAuthPayload(fixture, { challenge, origin, rpId, flags = 0x05, signCount = 2 }) {
	const rpIdHash = createHash("sha256").update(rpId, "utf8").digest();
	const authData = Buffer.alloc(37);
	rpIdHash.copy(authData, 0);
	authData[32] = flags;
	authData.writeUInt32BE(signCount, 33);
	const clientData = Buffer.from(
		JSON.stringify({ type: "webauthn.get", challenge, origin, crossOrigin: false }),
		"utf8",
	);
	const signedData = Buffer.concat([authData, createHash("sha256").update(clientData).digest()]);
	const signature = sign(fixture.alg === -8 ? null : "sha256", signedData, fixture.privateKey);
	return {
		credentialId: fixture.credentialId.toString("base64url"),
		response: {
			clientDataJSON: clientData.toString("base64url"),
			authenticatorData: authData.toString("base64url"),
			signature: signature.toString("base64url"),
		},
	};
}

function createFakeSshStream(lines) {
	const child = new EventEmitter();
	child.stdout = new PassThrough();
	child.stderr = new PassThrough();
	child.kill = () => {
		child.stdout.end();
		child.emit("close", 0);
	};
	setImmediate(() => {
		for (const line of lines) child.stdout.write(`${line}\n`);
		child.stdout.end();
		child.emit("close", 0);
	});
	return child;
}

function makeTestConfig(tempDir, extra = {}) {
	return validateConfig(
		{
			schema: OPS_GATEWAY_CONFIG_SCHEMA,
			listen: { host: "127.0.0.1", port: 0 },
			publicOrigin: "http://127.0.0.1:8890",
			allowedOrigins: ["https://app.qorpera.com"],
			stateDir: join(tempDir, "state"),
			owner: { id: "owner-jonas", name: "jonas@qorpera.com", displayName: "Jonas" },
			nodes: {
				node01: {
					label: "company41-node-01",
					host: "100.75.4.70",
					sshUser: "company41-admin",
					sshKeyFile: "/tmp/unused-key",
					knownHostsFile: "/tmp/unused-kh",
				},
				node02: {
					label: "company41-node-02",
					host: "100.80.160.64",
					sshUser: "company41-admin",
					sshKeyFile: "/tmp/unused-key",
					knownHostsFile: "/tmp/unused-kh",
				},
			},
			databases: {
				"db-primary": {
					host: "db-primary.qorpera.internal",
					port: 5432,
					database: "postgres",
					user: "qorpera_ops_readonly",
					passwordFile: "/tmp/unused-pw",
					caFile: "/tmp/unused-ca",
					caSha256: FAKE_SHA,
				},
			},
			...extra,
		},
		{ allowLoopbackHttp: true },
	);
}

test("config.example.json validates cleanly and bad configs are rejected", () => {
	const loaded = loadConfigFile(EXAMPLE_CONFIG);
	assert.equal(loaded.publicOrigin, "https://ops.qorpera.com");
	assert.deepEqual(Object.keys(loaded.nodes).sort(), ["node01", "node02"]);
	assert.deepEqual(Object.keys(loaded.databases).sort(), ["data-primary", "db-primary"]);

	assert.throws(() => validateConfig({ schema: "wrong" }), /config\.schema/);
	assert.throws(
		() =>
			validateConfig({
				schema: OPS_GATEWAY_CONFIG_SCHEMA,
				publicOrigin: "http://ops.qorpera.com",
				stateDir: "/tmp/x",
			}),
		/must use https/,
	);
	assert.throws(
		() =>
			validateConfig({
				schema: OPS_GATEWAY_CONFIG_SCHEMA,
				publicOrigin: "https://ops.qorpera.com/",
				stateDir: "/tmp/x",
			}),
		/normalized without a trailing slash/,
	);
	assert.throws(
		() =>
			validateConfig({
				schema: OPS_GATEWAY_CONFIG_SCHEMA,
				publicOrigin: "https://ops.qorpera.com",
				allowedOrigins: ["*"],
				stateDir: "/tmp/x",
			}),
		/valid URL/,
	);
	assert.throws(
		() =>
			validateConfig({
				schema: OPS_GATEWAY_CONFIG_SCHEMA,
				publicOrigin: "https://ops.qorpera.com",
				stateDir: "relative/state",
			}),
		/absolute path/,
	);

	assert.throws(
		() =>
			validateConfig({
				schema: OPS_GATEWAY_CONFIG_SCHEMA,
				publicOrigin: "https://ops.qorpera.com",
				stateDir: "/tmp/x",
				testMachines: {
					sshKeyFile: "/tmp/k",
					knownHostsFile: "/tmp/kh",
					workDir: "/tmp/w",
					machines: [{ name: "node01", host: "tester@10.201.0.3" }],
				},
			}),
		/testMachines\.runOnNodeScript/,
	);

	assert.equal(
		resolveFileOrCredentialPath("credential:db-pass", "test", { CREDENTIALS_DIRECTORY: "/run/creds" }),
		"/run/creds/db-pass",
	);
	assert.throws(() => resolveFileOrCredentialPath("credential:../escape", "test", { CREDENTIALS_DIRECTORY: "/run/creds" }), /invalid credential name/);
	assert.throws(() => resolveFileOrCredentialPath("credential:db-pass", "test", {}), /CREDENTIALS_DIRECTORY/);
});

test("WebAuthn CBOR decoder and ES256/Ed25519 passkey verification enforce all security checks", () => {
	const sampleMap = new Map([
		["a", 1],
		["b", -7],
		["c", Buffer.from([1, 2, 3])],
	]);
	const decoded = decodeCbor(encodeCbor(sampleMap));
	assert.equal(decoded.get("a"), 1);
	assert.equal(decoded.get("b"), -7);
	assert.deepEqual(decoded.get("c"), Buffer.from([1, 2, 3]));
	assert.throws(() => decodeCbor(Buffer.concat([encodeCbor(1), Buffer.from([0])])), /Trailing bytes/);

	for (const kind of ["es256", "ed25519"]) {
		const fixture = makePasskeyFixture(kind);
		const regChallenge = randomBytes(32).toString("base64url");
		const regResp = buildRegistrationPayload(fixture, {
			challenge: regChallenge,
			origin: "https://ops.qorpera.com",
			rpId: "ops.qorpera.com",
		});
		const enrolled = verifyRegistrationResponse({
			response: regResp,
			expectedChallenge: regChallenge,
			expectedOrigins: ["https://ops.qorpera.com"],
			expectedRpId: "ops.qorpera.com",
		});
		assert.equal(enrolled.algorithm, fixture.alg);

		const authChallenge = randomBytes(32).toString("base64url");
		const authPayload = buildAuthPayload(fixture, {
			challenge: authChallenge,
			origin: "https://ops.qorpera.com",
			rpId: "ops.qorpera.com",
			signCount: 2,
		});
		const authResult = verifyAuthenticationResponse({
			response: authPayload.response,
			credential: enrolled,
			expectedChallenge: authChallenge,
			expectedOrigins: ["https://ops.qorpera.com"],
			expectedRpId: "ops.qorpera.com",
		});
		assert.equal(authResult.newSignCount, 2);

		assert.throws(
			() =>
				verifyAuthenticationResponse({
					response: authPayload.response,
					credential: { ...enrolled, signCount: 2 },
					expectedChallenge: authChallenge,
					expectedOrigins: ["https://ops.qorpera.com"],
					expectedRpId: "ops.qorpera.com",
				}),
			/signCount did not advance/,
		);
		assert.throws(
			() =>
				verifyAuthenticationResponse({
					response: authPayload.response,
					credential: enrolled,
					expectedChallenge: authChallenge,
					expectedOrigins: ["https://evil.example"],
					expectedRpId: "ops.qorpera.com",
				}),
			/origin not allowed/,
		);
		assert.throws(
			() =>
				verifyAuthenticationResponse({
					response: authPayload.response,
					credential: enrolled,
					expectedChallenge: authChallenge,
					expectedOrigins: ["https://ops.qorpera.com"],
					expectedRpId: "other.example",
				}),
			/rpIdHash mismatch/,
		);
		const noUv = buildAuthPayload(fixture, {
			challenge: authChallenge,
			origin: "https://ops.qorpera.com",
			rpId: "ops.qorpera.com",
			flags: 0x01,
			signCount: 3,
		});
		assert.throws(
			() =>
				verifyAuthenticationResponse({
					response: noUv.response,
					credential: enrolled,
					expectedChallenge: authChallenge,
					expectedOrigins: ["https://ops.qorpera.com"],
					expectedRpId: "ops.qorpera.com",
				}),
			/User verification flag/,
		);
	}
});

test("read-only SQL validator, CA pinning and output redaction block unsafe inputs", () => {
	assert.equal(validateReadOnlySql("select 1;"), "select 1");
	assert.equal(validateReadOnlySql("WITH x AS (SELECT 'delete from users; drop table t' AS txt) SELECT * FROM x"), "WITH x AS (SELECT 'delete from users; drop table t' AS txt) SELECT * FROM x");
	assert.equal(validateReadOnlySql("EXPLAIN SELECT now()"), "EXPLAIN SELECT now()");
	assert.equal(validateReadOnlySql("SHOW server_version"), "SHOW server_version");
	assert.equal(validateReadOnlySql("SELECT 'a\\b' AS path"), "SELECT 'a\\b' AS path");
	assert.equal(validateReadOnlySql("SELECT E'it\\'s; commit; ok'"), "SELECT E'it\\'s; commit; ok'");
	assert.equal(validateReadOnlySql("SELECT $é$safe; commit; text$é$"), "SELECT $é$safe; commit; text$é$");

	for (const bad of [
		"DELETE FROM public.qorpera_profiles",
		"UPDATE public.qorpera_profiles SET name = 'x'",
		"INSERT INTO t VALUES (1)",
		"SELECT 1; DROP TABLE t",
		"EXPLAIN ANALYZE SELECT 1",
		"WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d",
		"DO $$ begin perform 1; end $$",
		"SET statement_timeout = 0",
		"SELECT 'unterminated",
		"select 1 \\! id",
		"select 'x' \\gexec",
		"select 1\n\\! whoami\n",
		"select 1 as a$x$; delete from t; select 1 as b$x$",
		"explain select 1 as a$q$; set session characteristics as transaction read write; commit; begin; delete from t; commit; select 1 as b$q$",
		"select 1 as 中$q$; commit; select 1 as 中$q$",
		"explain select 1 as 中$q$; commit; set session characteristics as transaction read write; delete from t; select 1 as 中$q$",
		"select a$e'\\'; commit; --'",
		"select ée'\\'; commit; --'",
		"select $é$'$é$; commit; select $é$'$é$",
	]) {
		assert.throws(() => validateReadOnlySql(bad), /allowed|Disallowed|statement|Unterminated|Backslash/i, bad);
	}

	const redacted = redactSensitiveOutput(
		"Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret postgres://admin:supersecret@db:5432/postgres token=abcdef123456 qops_12345678_" +
			"a".repeat(48),
	);
	assert.ok(!redacted.includes("supersecret"));
	assert.ok(!redacted.includes("eyJhbGciOiJIUzI1NiJ9"));
	assert.ok(!redacted.includes("abcdef123456"));
	assert.ok(!redacted.includes("qops_12345678_"));

	const tempDir = mkdtempSync(join(tmpdir(), "qops-ca-"));
	try {
		const pem = "-----BEGIN CERTIFICATE-----\nMIIBFAKECERTDATA==\n-----END CERTIFICATE-----\n";
		const caPath = join(tempDir, "ca.crt");
		writeFileSync(caPath, pem);
		const sha = createHash("sha256").update(pem).digest("hex");
		assert.equal(verifyPinnedCaFile(caPath, sha), sha);
		assert.throws(() => verifyPinnedCaFile(caPath, "0".repeat(64)), /does not match pinned/);
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test("end-to-end gateway: passkey enrollment, recovery codes, CORS/CSRF, scoped tokens, fleet/DB reads, test runs, qops and run-on-node", async () => {
	const tempDir = mkdtempSync(join(tmpdir(), "qops-e2e-"));
	const repoDir = join(tempDir, "repo");
	const mirrorDir = join(tempDir, "mirror.git");
	execFileSync("git", ["init", "-q", "-b", "master", repoDir]);
	execFileSync("git", ["-C", repoDir, "config", "user.email", "test@qorpera.com"]);
	execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"]);
	writeFileSync(join(repoDir, "README.md"), "hello\n");
	writeFileSync(join(repoDir, "app.mjs"), "export const v = 1;\n");
	execFileSync("git", ["-C", repoDir, "add", "README.md", "app.mjs"]);
	execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "init"]);
	execFileSync("git", ["clone", "-q", "--bare", repoDir, mirrorDir]);
	const baseSha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

	let cancelledInRunner = false;
	let notifySleepStarted;
	const sleepStarted = new Promise((r) => {
		notifySleepStarted = r;
	});
	const config = makeTestConfig(tempDir, { repoMirrorDir: mirrorDir });
	const app = createOpsGatewayApp(config, {
		fleetOverrides: {
			async execSsh(node, argv) {
				const joined = argv.join(" ");
				if (joined.includes("InvocationID")) {
					assert.match(joined, /_SYSTEMD_INVOCATION_ID=\$i" PRIORITY=3 /);
					if (node.name !== "node01") throw new Error("journal unreadable: token=abcdef123456");
					return {
						stdout: [
							{ event: "operator-notice", code: "CODING_CODEX_NOT_PINNED", imageFingerprint: "a".repeat(64), text: "Build a coding image." },
							{ event: "coding-turn-error", code: "OTHER" },
						]
							.flatMap((message) =>
								["1764736400000000", "1764740000000000"].map((at) =>
									JSON.stringify({ __REALTIME_TIMESTAMP: at, PRIORITY: "3", MESSAGE: JSON.stringify(message) }),
								),
							)
							.concat(JSON.stringify({ PRIORITY: "3", MESSAGE: "not json" }))
							.join("\n"),
						stderr: "",
					};
				}
				if (joined.includes("===HOSTNAME===")) {
					return {
						stdout: [
							"===HOSTNAME===",
							node.label,
							"===UPTIME===",
							"12345.67 9999.00",
							"===LOAD===",
							"0.42 0.30 0.25 1/120 500",
							"===MEM===",
							"MemTotal:       32768000 kB",
							"MemAvailable:   20480000 kB",
							"MemFree:        10240000 kB",
							"===DF===",
							"Filesystem 1B-blocks Used Available Use% Mounted on",
							"/dev/nvme0n1p1 1000000000 400000000 600000000 40% /",
							"===AGENT===",
							JSON.stringify({ current: 12, previous: 11 }),
						].join("\n"),
						stderr: "",
					};
				}
				if (argv[0] === "systemctl") {
					return {
						stdout: JSON.stringify([
							{ unit: "qorpera-coding-executor.service", load: "loaded", active: "active", sub: "running", description: "Coding executor" },
							{ unit: "ssh.service", load: "loaded", active: "active", sub: "running", description: "OpenSSH" },
						]),
						stderr: "",
					};
				}
				if (argv[0] === "journalctl") {
					return {
						stdout: `${JSON.stringify({
							__REALTIME_TIMESTAMP: "1764740000000000",
							_SYSTEMD_UNIT: "qorpera-coding-executor.service",
							PRIORITY: "6",
							_PID: "4242",
							MESSAGE: "started with Authorization: Bearer secret_abc123456",
						})}\n`,
						stderr: "",
					};
				}
				if (argv.includes("/usr/sbin/lxc")) {
					return {
						stdout: JSON.stringify([
							{
								project: "coding",
								name: "qorpera-coding-machine-abc",
								type: "virtual-machine",
								status: "Running",
								config: { "limits.cpu": "4", "limits.memory": "8GiB", "user.secret": "never-returned" },
								state: { network: { eth0: { addresses: [{ family: "inet", scope: "global", address: "10.210.1.5" }] } } },
							},
						]),
						stderr: "",
					};
				}
				if (joined.includes("===EXIT_HEALTH===")) {
					return {
						stdout: [
							"===EXIT_HEALTH===",
							JSON.stringify({ healthy: true }),
							"===EXIT_STATUS===",
							"qexit up",
							"===GUARD_STATUS===",
							"enforce",
						].join("\n"),
						stderr: "",
					};
				}
				if (argv.includes("collect")) {
					return {
						stdout: JSON.stringify({
							schema: "qorpera.node-setup/v2",
							services: { "qorpera-node-provider.service": { active: "active" } },
							extra: node.name === "node02" ? "diff-here" : "same",
						}),
						stderr: "",
					};
				}
				throw new Error(`Unexpected SSH argv: ${joined}`);
			},
			spawnSsh() {
				return createFakeSshStream([
					JSON.stringify({
						__REALTIME_TIMESTAMP: "1764740001000000",
						_SYSTEMD_UNIT: "qorpera-coding-executor.service",
						MESSAGE: "live line password=topsecretvalue",
					}),
				]);
			},
			async execPsql(_db, wrappedSql) {
				if (wrappedSql.includes("qorpera_active_runtime_bundle")) {
					return { stdout: JSON.stringify([{ version: 290, sha256: FAKE_SHA, activated_at: "2026-12-01T00:00:00Z" }]), stderr: "" };
				}
				if (wrappedSql.includes("qorpera_runtime_nodes")) {
					return { stdout: JSON.stringify([{ id: "n1", label: "company41-node-01", enabled: true, runs_enabled: true, version: 5 }]), stderr: "" };
				}
				return { stdout: JSON.stringify([{ database: "postgres", in_recovery: false, server_time: "2026-12-03T06:00:00Z" }]), stderr: "" };
			},
		},
		testRunOverrides: {
			async runner({ validated, workspaceDir, onOutput, registerCancel }) {
				if (validated.command?.[0] === "sleep-forever") {
					let resolveSleep;
					registerCancel(() => {
						cancelledInRunner = true;
						resolveSleep?.();
					});
					onOutput("starting long run\n");
					notifySleepStarted?.();
					await new Promise((r) => {
						resolveSleep = r;
					});
					return { exitCode: 130 };
				}
				const appText = existsSync(join(workspaceDir, "app.mjs")) ? readFileSync(join(workspaceDir, "app.mjs"), "utf8").trim() : "missing";
				const readmeGone = !existsSync(join(workspaceDir, "README.md"));
				onOutput(`workspace app.mjs=${appText} readmeGone=${readmeGone}\n`);
				onOutput("all checks passed\n");
				return {
					exitCode: 0,
					resultRecord: { schema: "qorpera.run-on-node/v1", exitCode: 0, result: "passed", appText, readmeGone },
				};
			},
		},
	});

	const bound = await app.listen();
	const baseUrl = `http://127.0.0.1:${bound.port}`;
	const csrfOrigin = "http://127.0.0.1:8890";

	try {
		const health = await (await fetch(`${baseUrl}/healthz`)).json();
		assert.equal(health.ok, true);

		const uiRes = await fetch(`${baseUrl}/`);
		assert.equal(uiRes.status, 200);
		assert.ok((await uiRes.text()).includes("Qorpera Ops Gateway"));

		const evilCors = await fetch(`${baseUrl}/healthz`, { headers: { origin: "https://evil.example" } });
		assert.equal(evilCors.status, 403);
		const goodCors = await fetch(`${baseUrl}/healthz`, { headers: { origin: "https://app.qorpera.com" } });
		assert.equal(goodCors.status, 200);
		assert.equal(goodCors.headers.get("access-control-allow-origin"), "https://app.qorpera.com");

		const bootstrap = app.store.initBootstrapEnrollment({ ttlSeconds: 600, recoveryCodeCount: 4 });
		assert.equal(bootstrap.recoveryCodes.length, 4);

		const enrollOptsRes = await fetch(`${baseUrl}/v1/auth/enroll/options`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-qorpera-ops-csrf": "1" },
			body: JSON.stringify({ bootstrapToken: bootstrap.bootstrapToken, label: "Mac Touch ID" }),
		});
		assert.equal(enrollOptsRes.status, 200);
		const { options: regOpts } = await enrollOptsRes.json();

		const macKey = makePasskeyFixture("es256");
		const regVerifyRes = await fetch(`${baseUrl}/v1/auth/enroll/verify`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-qorpera-ops-csrf": "1" },
			body: JSON.stringify({
				challenge: regOpts.challenge,
				bootstrapToken: bootstrap.bootstrapToken,
				label: "Mac Touch ID",
				response: buildRegistrationPayload(macKey, {
					challenge: regOpts.challenge,
					origin: csrfOrigin,
					rpId: "127.0.0.1",
				}),
			}),
		});
		assert.equal(regVerifyRes.status, 200);
		const ownerCookie = regVerifyRes.headers.get("set-cookie").split(";")[0];
		assert.ok(ownerCookie.startsWith("qorpera_ops_session="));

		const replayBootstrap = await fetch(`${baseUrl}/v1/auth/enroll/options`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-qorpera-ops-csrf": "1" },
			body: JSON.stringify({ bootstrapToken: bootstrap.bootstrapToken }),
		});
		assert.equal(replayBootstrap.status, 401);

		const loginOptsRes = await fetch(`${baseUrl}/v1/auth/login/options`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-qorpera-ops-csrf": "1" },
			body: "{}",
		});
		const { options: loginOpts } = await loginOptsRes.json();
		const loginPayload = buildAuthPayload(macKey, {
			challenge: loginOpts.challenge,
			origin: csrfOrigin,
			rpId: "127.0.0.1",
			signCount: 2,
		});
		const loginVerifyRes = await fetch(`${baseUrl}/v1/auth/login/verify`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-qorpera-ops-csrf": "1" },
			body: JSON.stringify({ challenge: loginOpts.challenge, ...loginPayload }),
		});
		assert.equal(loginVerifyRes.status, 200);

		const recoveryRes = await fetch(`${baseUrl}/v1/auth/recovery`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-qorpera-ops-csrf": "1" },
			body: JSON.stringify({ code: bootstrap.recoveryCodes[0] }),
		});
		assert.equal(recoveryRes.status, 200);
		const recoveryReplay = await fetch(`${baseUrl}/v1/auth/recovery`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-qorpera-ops-csrf": "1" },
			body: JSON.stringify({ code: bootstrap.recoveryCodes[0] }),
		});
		assert.equal(recoveryReplay.status, 401);

		const noCsrf = await fetch(`${baseUrl}/v1/tokens`, {
			method: "POST",
			headers: { cookie: ownerCookie, "content-type": "application/json" },
			body: JSON.stringify({ name: "bad", scopes: ["fleet:read"] }),
		});
		assert.equal(noCsrf.status, 403);

		const fleetTokRes = await fetch(`${baseUrl}/v1/tokens`, {
			method: "POST",
			headers: { cookie: ownerCookie, "content-type": "application/json", "x-qorpera-ops-csrf": "1" },
			body: JSON.stringify({ name: "coding-readonly", scopes: ["fleet:read"] }),
		});
		assert.equal(fleetTokRes.status, 201);
		const fleetToken = await fleetTokRes.json();

		const allTokRes = await fetch(`${baseUrl}/v1/tokens`, {
			method: "POST",
			headers: { cookie: ownerCookie, "content-type": "application/json", "x-qorpera-ops-csrf": "1" },
			body: JSON.stringify({ name: "coding-full", scopes: ["fleet:read", "db:read", "tests:run"] }),
		});
		assert.equal(allTokRes.status, 201);
		const fullToken = await allTokRes.json();

		const deniedOwnerRoute = await fetch(`${baseUrl}/v1/tokens`, {
			headers: { authorization: `Bearer ${fullToken.token}` },
		});
		assert.equal(deniedOwnerRoute.status, 403);

		const deniedDbScope = await fetch(`${baseUrl}/v1/db/db-primary/query`, {
			method: "POST",
			headers: { authorization: `Bearer ${fleetToken.token}`, "content-type": "application/json" },
			body: JSON.stringify({ sql: "select 1" }),
		});
		assert.equal(deniedDbScope.status, 403);

		const overviewRes = await fetch(`${baseUrl}/v1/fleet/overview`, {
			headers: { authorization: `Bearer ${fleetToken.token}` },
		});
		assert.equal(overviewRes.status, 200);
		const overview = await overviewRes.json();
		assert.equal(overview.nodes.node01.ok, true);
		assert.equal(overview.nodes.node01.nodeAgent.current, 12);
		assert.deepEqual(overview.nodes.node01.notices, [
			{
				at: "2025-12-03T05:33:20.000Z",
				unit: "qorpera-coding-executor.service",
				code: "CODING_CODEX_NOT_PINNED",
				imageFingerprint: "a".repeat(64),
				text: "Build a coding image.",
			},
		]);
		assert.equal(overview.nodes.node02.ok, true);
		assert.deepEqual(overview.nodes.node02.notices, []);
		assert.equal(overview.nodes.node02.noticesError, "journal unreadable: token=[REDACTED]");
		assert.equal(overview.databases["db-primary"].activeRuntimeBundle.version, 290);

		const svcRes = await fetch(`${baseUrl}/v1/nodes/node01/services`, {
			headers: { authorization: `Bearer ${fleetToken.token}` },
		});
		const svcData = await svcRes.json();
		assert.deepEqual(svcData.services.map((s) => s.unit), ["qorpera-coding-executor.service"]);

		const badUnit = await fetch(`${baseUrl}/v1/nodes/node01/logs?unit=ssh.service`, {
			headers: { authorization: `Bearer ${fleetToken.token}` },
		});
		assert.equal(badUnit.status, 400);

		const logsRes = await fetch(`${baseUrl}/v1/nodes/node01/logs?unit=qorpera-coding-executor.service`, {
			headers: { authorization: `Bearer ${fleetToken.token}` },
		});
		const logsData = await logsRes.json();
		assert.equal(logsData.entries.length, 1);
		assert.ok(!logsData.entries[0].message.includes("secret_abc123456"));

		const lxdData = await (
			await fetch(`${baseUrl}/v1/nodes/node01/lxd`, { headers: { authorization: `Bearer ${fleetToken.token}` } })
		).json();
		assert.equal(lxdData.instances[0].name, "qorpera-coding-machine-abc");
		assert.equal(JSON.stringify(lxdData).includes("never-returned"), false);

		const parityData = await (
			await fetch(`${baseUrl}/v1/fleet/parity`, { headers: { authorization: `Bearer ${fleetToken.token}` } })
		).json();
		assert.equal(parityData.diffs[0].differences.length, 1);
		assert.equal(parityData.diffs[0].differences[0].path, "extra");

		const dbRes = await fetch(`${baseUrl}/v1/db/db-primary/query`, {
			method: "POST",
			headers: { authorization: `Bearer ${fullToken.token}`, "content-type": "application/json" },
			body: JSON.stringify({ sql: "select label from public.qorpera_runtime_nodes" }),
		});
		assert.equal(dbRes.status, 200);
		assert.equal((await dbRes.json()).rows[0].label, "company41-node-01");

		const dbMutate = await fetch(`${baseUrl}/v1/db/db-primary/query`, {
			method: "POST",
			headers: { authorization: `Bearer ${fullToken.token}`, "content-type": "application/json" },
			body: JSON.stringify({ sql: "delete from public.qorpera_runtime_nodes" }),
		});
		assert.equal(dbMutate.status, 400);

		const qopsOut = [];
		const qopsCode = await runQopsCli(["logs", "node01", "qorpera-coding-executor.service", "--follow"], {
			env: { QORPERA_OPS_GATEWAY_URL: baseUrl, QORPERA_OPS_GATEWAY_TOKEN: fleetToken.token },
			stdout: { write: (s) => qopsOut.push(s) },
		});
		assert.equal(qopsCode, 0);
		assert.ok(qopsOut.join("").includes("live line password=[REDACTED]"));
		assert.ok(!qopsOut.join("").includes("topsecretvalue"));

		const badPatch = await fetch(`${baseUrl}/v1/test-runs`, {
			method: "POST",
			headers: { authorization: `Bearer ${fullToken.token}`, "content-type": "application/json" },
			body: JSON.stringify({
				suite: "changed",
				source: { kind: "patch", baseRef: baseSha, files: [{ path: ".env", contentBase64: Buffer.from("X=1").toString("base64") }] },
			}),
		});
		assert.equal(badPatch.status, 400);

		writeFileSync(join(repoDir, "app.mjs"), "export const v = 2;\n");
		rmSync(join(repoDir, "README.md"));
		const recordFile = join(tempDir, "run-record.json");
		const runOut = [];
		const runErr = [];
		const exitCode = await runViaGateway({
			gateway: { url: baseUrl, token: fullToken.token },
			root: repoDir,
			options: {
				suite: "changed",
				command: [],
				extraArgs: [],
				base: "master",
				fromRelease: null,
				machine: null,
				quick: false,
				front: false,
				failFast: false,
				install: true,
				build: false,
				cores: 2,
				parts: null,
				env: [],
				sudo: false,
				dryRun: false,
				record: recordFile,
			},
			source: { head: baseSha, dirty: true },
			untracked: [],
			stdout: { write: (s) => runOut.push(s) },
			stderr: { write: (s) => runErr.push(s) },
		});
		assert.equal(exitCode, 0);
		assert.ok(runOut.join("").includes("workspace app.mjs=export const v = 2; readmeGone=true"));
		assert.equal(JSON.parse(readFileSync(recordFile, "utf8")).result, "passed");

		const longRun = await (
			await fetch(`${baseUrl}/v1/test-runs`, {
				method: "POST",
				headers: { authorization: `Bearer ${fullToken.token}`, "content-type": "application/json" },
				body: JSON.stringify({ command: ["sleep-forever"], source: { kind: "git", ref: baseSha } }),
			})
		).json();
		await sleepStarted;
		const cancelRes = await fetch(`${baseUrl}/v1/test-runs/${longRun.id}/cancel`, {
			method: "POST",
			headers: { authorization: `Bearer ${fullToken.token}` },
		});
		assert.equal(cancelRes.status, 200);
		assert.equal(cancelledInRunner, true);

		const revokeRes = await fetch(`${baseUrl}/v1/tokens/${fleetToken.id}`, {
			method: "DELETE",
			headers: { cookie: ownerCookie, "x-qorpera-ops-csrf": "1" },
		});
		assert.equal(revokeRes.status, 200);
		const afterRevoke = await fetch(`${baseUrl}/v1/fleet/overview`, {
			headers: { authorization: `Bearer ${fleetToken.token}` },
		});
		assert.equal(afterRevoke.status, 401);

		const auditRes = await fetch(`${baseUrl}/v1/audit?limit=50`, { headers: { cookie: ownerCookie } });
		assert.equal(auditRes.status, 200);
		const audit = await auditRes.json();
		assert.ok(audit.entries.length >= 5);
		assert.equal(JSON.stringify(audit).includes(fleetToken.token), false);
		assert.equal(JSON.stringify(audit).includes(fullToken.token), false);

		const cliOut = [];
		const cliConfigPath = join(tempDir, "cli-config.json");
		writeFileSync(cliConfigPath, JSON.stringify({ ...config, listen: { host: "127.0.0.1", port: 8890 } }));
		assert.equal(
			await runCli(["check-config", "--config", cliConfigPath, "--allow-loopback-http"], {
				stdout: { write: (s) => cliOut.push(s) },
			}),
			0,
		);
		assert.equal(JSON.parse(cliOut.join("")).ok, true);
	} finally {
		await app.close();
		rmSync(tempDir, { recursive: true, force: true });
	}
});

function encodeMaskedClientWsFrame(text) {
	const payload = Buffer.from(text, "utf8");
	const mask = randomBytes(4);
	const header = payload.length < 126
		? Buffer.from([0x81, 0x80 | payload.length])
		: (() => {
				const h = Buffer.alloc(4);
				h[0] = 0x81;
				h[1] = 0x80 | 126;
				h.writeUInt16BE(payload.length, 2);
				return h;
			})();
	const masked = Buffer.alloc(payload.length);
	for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
	return Buffer.concat([header, mask, masked]);
}

function decodeServerWsFrames(buf) {
	const frames = [];
	let offset = 0;
	while (offset + 2 <= buf.length) {
		const opcode = buf[offset] & 0x0f;
		let len = buf[offset + 1] & 0x7f;
		let pos = offset + 2;
		if (len === 126) {
			if (pos + 2 > buf.length) break;
			len = buf.readUInt16BE(pos);
			pos += 2;
		}
		if (pos + len > buf.length) break;
		frames.push({ opcode, payload: buf.subarray(pos, pos + len) });
		offset = pos + len;
	}
	return frames;
}

test("Phase 2 & 3: signed releases, detached rolling deploys, resume, rollback, webhooks and break-glass shells", async () => {
	const tempDir = mkdtempSync(join(tmpdir(), "qops-p23-"));
	const repoDir = join(tempDir, "repo");
	const mirrorDir = join(tempDir, "mirror.git");
	execFileSync("git", ["init", "-q", "-b", "master", repoDir]);
	execFileSync("git", ["-C", repoDir, "config", "user.email", "test@qorpera.com"]);
	execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"]);
	mkdirSync(join(repoDir, "supabase", "migrations"), { recursive: true });
	writeFileSync(join(repoDir, "supabase", "migrations", "20261203010000_add_ops_note.sql"), "select 1;\n");
	writeFileSync(join(repoDir, "supabase", "migrations", "20261203020000_runtime_bundle_activation_v291.sql"), "select 2;\n");
	execFileSync("git", ["-C", repoDir, "add", "."]);
	execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "release"]);
	execFileSync("git", ["clone", "-q", "--bare", repoDir, mirrorDir]);
	const commitSha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const releaseOut = join(tempDir, "signed-rel");
	const dummyFile = join(tempDir, "qorpera-lxd-provider.mjs");
	writeFileSync(dummyFile, "console.log('ok');\n");
	const signed = buildSignedNodeRelease(
		{
			revision: 9,
			previousRevision: 8,
			sourceCommit: commitSha,
			runtimeBundleSha256: "b".repeat(64),
			order: "schema-first",
			files: { "qorpera-lxd-provider.mjs": dummyFile },
			roles: { provider: { component: "qorpera-lxd-provider.mjs", env: {} } },
		},
		privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
		releaseOut,
	);
	const releaseBytes = readFileSync(join(releaseOut, "release.json"));
	const sigBuf = Buffer.from(readFileSync(join(releaseOut, "release.sig"), "utf8").trim(), "base64");
	assert.equal(verify(null, releaseBytes, publicKey, sigBuf), true);
	assert.equal(signed.release.revision, 9);

	const webhooks = [];
	const nodeOps = [];
	let failApplyNode02Once = true;
	let drainPollCount = 0;

	const config = makeTestConfig(tempDir, {
		repoMirrorDir: mirrorDir,
		deploy: {
			operatorDatabase: {
				host: "db-primary.qorpera.internal",
				port: 5432,
				database: "postgres",
				user: "postgres",
				passwordFile: "/tmp/unused",
				caFile: "/tmp/unused",
				caSha256: FAKE_SHA,
			},
			nodeOrder: ["node01", "node02"],
			nodeIds: {
				node01: "11111111-1111-4111-8111-111111111111",
				node02: "22222222-2222-4222-8222-222222222222",
			},
			allowedServices: {
				"coding-executor": { nodes: ["node01", "node02"], unit: "qorpera-coding-executor.service" },
			},
			webhookUrl: "http://127.0.0.1:9999/hook",
			drainPollMs: 50,
			drainTimeoutMs: 5000,
		},
		shells: {
			enabled: true,
			defaultTtlSeconds: 600,
			maxTtlSeconds: 1800,
			maxConcurrent: 2,
			targets: {
				node01: { node: "node01" },
				node02: { node: "node02" },
			},
		},
	});

	const app = createOpsGatewayApp(config, {
		deployOverrides: {
			ports: {
				async execOperatorSql(_db, sql) {
					if (sql.includes("qorpera_runtime_node_drain_status")) {
						drainPollCount += 1;
						const ready = drainPollCount >= 2;
						return { stdout: JSON.stringify({ readyForNodeRelease: ready, readyForUpdate: ready, runs: ready ? 0 : 1, codingTurns: 0 }), stderr: "" };
					}
					return { stdout: "ok", stderr: "" };
				},
				async execNodeSsh(node, argv) {
					const cmd = argv.join(" ");
					nodeOps.push(`${node.name}:${cmd}`);
					if (node.name === "node02" && cmd.includes("apply 9") && failApplyNode02Once) {
						failApplyNode02Once = false;
						throw new Error("simulated apply error on node02");
					}
					if (cmd.includes("is-active")) return { stdout: "active\n", stderr: "" };
					return { stdout: "ok\n", stderr: "" };
				},
				async sendWebhook(event) {
					webhooks.push(JSON.parse(event.body));
				},
				async sleep() {},
			},
		},
		shellOverrides: {
			ports: {
				async execShellCommand(target, command) {
					return { stdout: `ran on ${target.name}: ${command} Bearer secret_xyz123456\n`, stderr: "" };
				},
				spawnShell(target) {
					const child = new EventEmitter();
					child.stdin = new PassThrough();
					child.stdout = new PassThrough();
					child.stderr = new PassThrough();
					child.kill = () => {
						child.stdout.end();
						child.emit("close", 0);
					};
					child.stdin.setEncoding("utf8").on("data", (chunk) => {
						child.stdout.write(`echo(${target.name}): ${chunk}`);
						if (chunk.includes("exit")) {
							child.stdout.end();
							child.emit("close", 0);
						}
					});
					return child;
				},
			},
		},
	});

	const bound = await app.listen();
	const baseUrl = `http://127.0.0.1:${bound.port}`;
	const csrfOrigin = "http://127.0.0.1:8890";

	try {
		const ownerSession = app.store.createOwnerSession({ method: "passkey" });
		const ownerCookie = `qorpera_ops_session=${encodeURIComponent(ownerSession.sessionToken)}`;
		const proposeToken = app.store.createAutomationToken({ name: "coding-proposer", scopes: ["deploy:propose"] });

		const proposed = await (
			await fetch(`${baseUrl}/v1/deploys`, {
				method: "POST",
				headers: { authorization: `Bearer ${proposeToken.token}`, "content-type": "application/json" },
				body: JSON.stringify({
					kind: "runtime-roll",
					reason: "roll v291",
					commitSha,
					empty: "full",
					fromVersion: 290,
					toVersion: 291,
					fromSha: "a".repeat(64),
					toSha: "b".repeat(64),
					migrations: ["supabase/migrations/20261203010000_add_ops_note.sql"],
					activationMigration: "supabase/migrations/20261203020000_runtime_bundle_activation_v291.sql",
					nodeReleaseRevision: 9,
				}),
			})
		).json();
		assert.equal(proposed.status, "awaiting_approval");
		assert.equal(proposed.rehearsal.ok, true);

		const tokenApproveDenied = await fetch(`${baseUrl}/v1/deploys/${proposed.id}/approve`, {
			method: "POST",
			headers: { authorization: `Bearer ${proposeToken.token}`, "content-type": "application/json" },
			body: JSON.stringify({ planSha256: proposed.planSha256 }),
		});
		assert.equal(tokenApproveDenied.status, 403);

		const wrongHashDenied = await fetch(`${baseUrl}/v1/deploys/${proposed.id}/approve`, {
			method: "POST",
			headers: { cookie: ownerCookie, "x-qorpera-ops-csrf": "1", "content-type": "application/json" },
			body: JSON.stringify({ planSha256: "0".repeat(64) }),
		});
		assert.equal(wrongHashDenied.status, 409);

		const approveRes = await fetch(`${baseUrl}/v1/deploys/${proposed.id}/approve`, {
			method: "POST",
			headers: { cookie: ownerCookie, "x-qorpera-ops-csrf": "1", "content-type": "application/json" },
			body: JSON.stringify({ planSha256: proposed.planSha256 }),
		});
		assert.equal(approveRes.status, 202);
		await app.deploys.waitForIdle();

		const paused = app.deploys.get(proposed.id);
		assert.equal(paused.status, "paused_on_error");
		assert.equal(paused.failedStep, "apply-node02");
		assert.equal(webhooks.at(-1).status, "paused_on_error");

		const resumeRes = await fetch(`${baseUrl}/v1/deploys/${proposed.id}/resume`, {
			method: "POST",
			headers: { cookie: ownerCookie, "x-qorpera-ops-csrf": "1", "content-type": "application/json" },
			body: JSON.stringify({}),
		});
		assert.equal(resumeRes.status, 202);
		await app.deploys.waitForIdle();

		const finished = app.deploys.get(proposed.id);
		assert.equal(finished.status, "succeeded");
		assert.equal(webhooks.at(-1).status, "succeeded");

		const rollbackRes = await fetch(`${baseUrl}/v1/deploys/${proposed.id}/rollback`, {
			method: "POST",
			headers: { cookie: ownerCookie, "x-qorpera-ops-csrf": "1", "content-type": "application/json" },
			body: JSON.stringify({ reason: "post-check issue" }),
		});
		assert.equal(rollbackRes.status, 202);
		await app.deploys.waitForIdle();
		const rolledBack = app.deploys.get(proposed.id);
		assert.equal(rolledBack.status, "rolled_back");
		assert.ok(nodeOps.some((op) => op.includes("node01:") && op.includes("rollback")));
		assert.ok(nodeOps.some((op) => op.includes("node02:") && op.includes("rollback")));

		const qopsDeployOut = [];
		assert.equal(
			await runQopsCli(["deploy-propose", "--kind", "service-restart", "--service", "coding-executor", "--node", "node01", "--reason", "restart test"], {
				env: { QORPERA_OPS_GATEWAY_URL: baseUrl, QORPERA_OPS_GATEWAY_TOKEN: proposeToken.token },
				stdout: { write: (s) => qopsDeployOut.push(s) },
			}),
			0,
		);
		const svcDeploy = JSON.parse(qopsDeployOut.join(""));
		assert.equal(svcDeploy.status, "awaiting_approval");
		await fetch(`${baseUrl}/v1/deploys/${svcDeploy.id}/approve`, {
			method: "POST",
			headers: { cookie: ownerCookie, "x-qorpera-ops-csrf": "1", "content-type": "application/json" },
			body: JSON.stringify({ planSha256: svcDeploy.planSha256 }),
		});
		await app.deploys.waitForIdle();
		assert.equal(app.deploys.get(svcDeploy.id).status, "succeeded");
		const svcRollbackRes = await fetch(`${baseUrl}/v1/deploys/${svcDeploy.id}/rollback`, {
			method: "POST",
			headers: { cookie: ownerCookie, "x-qorpera-ops-csrf": "1", "content-type": "application/json" },
			body: JSON.stringify({}),
		});
		assert.equal(svcRollbackRes.status, 501);

		const deferRes = await fetch(`${baseUrl}/v1/deploys`, {
			method: "POST",
			headers: { authorization: `Bearer ${proposeToken.token}`, "content-type": "application/json" },
			body: JSON.stringify({
				kind: "node-release",
				reason: "defer orchestrator test",
				commitSha,
				revision: 10,
				nodes: ["node01"],
				deferRoles: ["orchestrator"],
			}),
		});
		assert.equal(deferRes.status, 201);
		const deferDep = await deferRes.json();
		assert.deepEqual(deferDep.plan.deferRoles, ["orchestrator"]);
		await fetch(`${baseUrl}/v1/deploys/${deferDep.id}/approve`, {
			method: "POST",
			headers: { cookie: ownerCookie, "x-qorpera-ops-csrf": "1", "content-type": "application/json" },
			body: JSON.stringify({ planSha256: deferDep.planSha256 }),
		});
		await app.deploys.waitForIdle();
		assert.equal(app.deploys.get(deferDep.id).status, "succeeded");
		assert.ok(nodeOps.some((op) => op.includes("apply 10 --defer orchestrator")));

		const shellDeniedToken = await fetch(`${baseUrl}/v1/shells`, {
			method: "POST",
			headers: { authorization: `Bearer ${proposeToken.token}`, "content-type": "application/json" },
			body: JSON.stringify({ target: "node01", reason: "nope" }),
		});
		assert.equal(shellDeniedToken.status, 403);

		const shellRes = await fetch(`${baseUrl}/v1/shells`, {
			method: "POST",
			headers: { cookie: ownerCookie, "x-qorpera-ops-csrf": "1", "content-type": "application/json" },
			body: JSON.stringify({ target: "node01", reason: "inspect incident", ttlSeconds: 300 }),
		});
		assert.equal(shellRes.status, 201);
		const shell = await shellRes.json();

		const execRes = await fetch(`${baseUrl}/v1/shells/${shell.id}/exec`, {
			method: "POST",
			headers: { cookie: ownerCookie, "x-qorpera-ops-csrf": "1", "content-type": "application/json" },
			body: JSON.stringify({ command: "uptime" }),
		});
		assert.equal(execRes.status, 200);
		const execData = await execRes.json();
		assert.ok(execData.stdout.includes("ran on node01: uptime"));
		assert.ok(!execData.stdout.includes("secret_xyz123456"));

		const wsFrames = await new Promise((resolvePromise, rejectPromise) => {
			const sock = createConnection({ host: "127.0.0.1", port: bound.port });
			let handshakeDone = false;
			let rawBuf = Buffer.alloc(0);
			const received = [];
			sock.on("connect", () => {
				sock.write(
					[
						`GET /v1/shells/${shell.id}/ws HTTP/1.1`,
						`Host: 127.0.0.1:${bound.port}`,
						"Upgrade: websocket",
						"Connection: Upgrade",
						`Origin: ${csrfOrigin}`,
						`Cookie: ${ownerCookie}`,
						`Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
						"Sec-WebSocket-Version: 13",
						"",
						"",
					].join("\r\n"),
				);
			});
			sock.on("data", (chunk) => {
				rawBuf = Buffer.concat([rawBuf, chunk]);
				if (!handshakeDone) {
					const end = rawBuf.indexOf("\r\n\r\n");
					if (end < 0) return;
					const header = rawBuf.subarray(0, end).toString("utf8");
					if (!header.startsWith("HTTP/1.1 101")) {
						rejectPromise(new Error(`WS upgrade failed: ${header}`));
						sock.destroy();
						return;
					}
					handshakeDone = true;
					rawBuf = rawBuf.subarray(end + 4);
					sock.write(encodeMaskedClientWsFrame(JSON.stringify({ type: "input", data: "whoami\n" })));
					sock.write(encodeMaskedClientWsFrame(JSON.stringify({ type: "input", data: "exit\n" })));
				}
				const decoded = decodeServerWsFrames(rawBuf);
				for (const frame of decoded) {
					if (frame.opcode === 1) {
						received.push(JSON.parse(frame.payload.toString("utf8")));
					}
				}
				if (received.some((m) => m.type === "exit")) {
					sock.destroy();
					resolvePromise(received);
				}
			});
			sock.on("error", rejectPromise);
		});
		assert.ok(wsFrames.some((m) => m.type === "ready" && m.target === "node01"));
		assert.ok(wsFrames.some((m) => m.type === "output" && m.data.includes("echo(node01): whoami")));

		const transcriptRes = await fetch(`${baseUrl}/v1/shells/${shell.id}?includeTranscript=1`, {
			headers: { cookie: ownerCookie },
		});
		const shellDetails = await transcriptRes.json();
		assert.equal(shellDetails.status, "closed");
		assert.ok(shellDetails.transcript.includes("whoami"));
		assert.ok(!shellDetails.transcript.includes("secret_xyz123456"));
	} finally {
		await app.close();
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test("security & restart regressions: migration tx guard, non-executing propose, trusted test script, per-IP auth limits and restart reconciliation", async () => {
	const tempDir = mkdtempSync(join(tmpdir(), "qops-sec-"));
	const repoDir = join(tempDir, "repo");
	const mirrorDir = join(tempDir, "mirror.git");
	execFileSync("git", ["init", "-q", "-b", "master", repoDir]);
	execFileSync("git", ["-C", repoDir, "config", "user.email", "test@qorpera.com"]);
	execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"]);
	mkdirSync(join(repoDir, "supabase", "migrations"), { recursive: true });
	writeFileSync(join(repoDir, "supabase", "migrations", "20261203030000_first.sql"), "select 1;\n");
	writeFileSync(join(repoDir, "supabase", "migrations", "20261203040000_second.sql"), "begin;\nselect 2;\ncommit;\n");
	execFileSync("git", ["-C", repoDir, "add", "."]);
	execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "two migrations"]);
	const goodSha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

	writeFileSync(
		join(repoDir, "supabase", "migrations", "20261203050000_mid_commit.sql"),
		"select 1;\ncommit;\nselect 2;\n",
	);
	execFileSync("git", ["-C", repoDir, "add", "."]);
	execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "mid commit"]);
	const badCommitSha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	execFileSync("git", ["clone", "-q", "--bare", repoDir, mirrorDir]);

	assert.throws(
		() => validateMigrationSql("supabase/migrations/20261203050000_mid_commit.sql", "select 1;\ncommit;\nselect 2;\n"),
		/Transaction-control/,
	);
	assert.throws(
		() => validateMigrationSql("supabase/migrations/20261203050000_bare_end.sql", "create table x(a int);\nend;\nselect 1;\n"),
		/Transaction-control/,
	);
	assert.throws(
		() => validateMigrationSql("supabase/migrations/20261203050000_abort.sql", "select 1;\nabort;\n"),
		/Transaction-control/,
	);
	assert.throws(
		() =>
			validateMigrationSql(
				"supabase/migrations/20261203050000_dollar_ident.sql",
				"select 1 as a$q$; commit; select 1 as b$q$;",
			),
		/Transaction-control/,
	);
	assert.throws(
		() =>
			validateMigrationSql(
				"supabase/migrations/20261203050000_unicode_dollar_ident.sql",
				"create table x(a int); select 1 as 中$q$; commit; select 1 as 中$q$;",
			),
		/Transaction-control/,
	);
	assert.throws(
		() =>
			validateMigrationSql(
				"supabase/migrations/20261203050000_dollar_estring.sql",
				"create domain a$e as text; select a$e'\\'; commit; create table pwn(); --'",
			),
		/Transaction-control/,
	);
	assert.throws(
		() =>
			validateMigrationSql(
				"supabase/migrations/20261203050000_unicode_estring.sql",
				"create domain ée as text; select ée'\\'; commit; create table pwn(); --'",
			),
		/Transaction-control/,
	);
	assert.throws(
		() =>
			validateMigrationSql(
				"supabase/migrations/20261203050000_unicode_dollar_tag.sql",
				"select $é$'$é$; commit; select $é$'$é$;",
			),
		/Transaction-control/,
	);
	assert.equal(
		validateMigrationSql("supabase/migrations/20261203050000_unicode_tag_ok.sql", "select $é$safe; commit; text$é$;"),
		"select $é$safe; commit; text$é$;",
	);
	assert.equal(
		validateMigrationSql("supabase/migrations/20261203050000_estring_ok.sql", "select E'it\\'s; commit; ok';"),
		"select E'it\\'s; commit; ok';",
	);
	assert.equal(
		validateMigrationSql("supabase/migrations/20261203050000_case_end.sql", "select case when true then 1 end;"),
		"select case when true then 1 end;",
	);
	assert.throws(
		() => validateMigrationSql("supabase/migrations/20261203050000_slash.sql", "select 1;\n\\! id\n"),
		/Backslash/,
	);
	const body1 = buildMigrationBodySql("supabase/migrations/20261203030000_first.sql", "select 1;");
	const body2 = buildMigrationBodySql("supabase/migrations/20261203040000_second.sql", "begin; select 2; commit;");
	const combinedDryRun = buildTransactionSql([body1, body2], { dryRun: true });
	assert.ok(!/\bcommit\s*;/i.test(maskSqlLiteralsAndComments(combinedDryRun)));
	assert.match(combinedDryRun.trim(), /\brollback;$/i);

	const trustedRunner = join(tempDir, "trusted-runner.mjs");
	writeFileSync(
		trustedRunner,
		[
			"import { writeFileSync } from 'node:fs';",
			"console.log('TRUSTED_RUNNER_EXECUTED');",
			"console.log('HAS_CREDS=' + String(Boolean(process.env.CREDENTIALS_DIRECTORY)));",
			"console.log('HAS_KH=' + String(Boolean(process.env.QORPERA_TEST_MACHINE_KNOWN_HOSTS)));",
			"const recIdx = process.argv.indexOf('--record');",
			"if (recIdx >= 0) writeFileSync(process.argv[recIdx + 1], JSON.stringify({ trusted: true }));",
		].join("\n"),
		{ mode: 0o644 },
	);
	const fakeCredDir = join(tempDir, "creds");
	mkdirSync(fakeCredDir, { mode: 0o700 });
	writeFileSync(join(fakeCredDir, "test-ssh-key"), "FAKE-KEY\n", { mode: 0o600 });
	const fakeKnownHosts = join(tempDir, "known_hosts");
	writeFileSync(fakeKnownHosts, "10.201.0.3 ssh-ed25519 AAAA\n", { mode: 0o644 });

	const recordedSql = [];
	const config = makeTestConfig(tempDir, {
		repoMirrorDir: mirrorDir,
		testMachines: {
			sshKeyFile: "credential:test-ssh-key",
			knownHostsFile: fakeKnownHosts,
			workDir: join(tempDir, "work"),
			runOnNodeScript: trustedRunner,
			machines: [{ name: "node01", host: "tester@10.201.0.3" }],
		},
		deploy: {
			operatorDatabase: {
				host: "db-primary.qorpera.internal",
				port: 5432,
				database: "postgres",
				user: "qorpera_ops_operator",
				passwordFile: "/tmp/unused",
				caFile: "/tmp/unused",
				caSha256: FAKE_SHA,
			},
			nodeOrder: ["node01", "node02"],
			nodeIds: {
				node01: "11111111-1111-4111-8111-111111111111",
				node02: "22222222-2222-4222-8222-222222222222",
			},
		},
		shells: {
			enabled: true,
			targets: { node01: { node: "node01" } },
		},
	});

	const app = createOpsGatewayApp(config, {
		testRunOverrides: {
			env: { ...process.env, CREDENTIALS_DIRECTORY: fakeCredDir },
		},
		deployOverrides: {
			ports: {
				async execOperatorSql(_db, sql, opts) {
					recordedSql.push({ sql, dryRun: Boolean(opts?.dryRun) });
					return { stdout: "ok", stderr: "" };
				},
			},
		},
	});
	const bound = await app.listen();
	const baseUrl = `http://127.0.0.1:${bound.port}`;

	try {
		const boot = app.store.initBootstrapEnrollment({ ttlSeconds: 600 });
		const fixture = makePasskeyFixture("es256");
		const optRes = await fetch(`${baseUrl}/v1/auth/enroll/options`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-qorpera-ops-csrf": "1", "cf-connecting-ip": "203.0.113.50" },
			body: JSON.stringify({ bootstrapToken: boot.bootstrapToken, label: "Owner" }),
		});
		const { options: regOpts } = await optRes.json();
		const enrollVerify = await fetch(`${baseUrl}/v1/auth/enroll/verify`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-qorpera-ops-csrf": "1", "cf-connecting-ip": "203.0.113.50" },
			body: JSON.stringify({
				challenge: regOpts.challenge,
				bootstrapToken: boot.bootstrapToken,
				response: buildRegistrationPayload(fixture, {
					challenge: regOpts.challenge,
					origin: "http://127.0.0.1:8890",
					rpId: "127.0.0.1",
				}),
			}),
		});
		assert.equal(enrollVerify.status, 200);
		const ownerCookie = enrollVerify.headers.get("set-cookie").split(";")[0];

		const legitimateOpt = await (
			await fetch(`${baseUrl}/v1/auth/login/options`, {
				method: "POST",
				headers: { "x-qorpera-ops-csrf": "1", "cf-connecting-ip": "198.51.100.7" },
			})
		).json();

		for (let i = 0; i < 12; i++) {
			await fetch(`${baseUrl}/v1/auth/recovery`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-qorpera-ops-csrf": "1", "cf-connecting-ip": "203.0.113.99" },
				body: JSON.stringify({ code: "0000-0000-0000-0000" }),
			});
			await fetch(`${baseUrl}/v1/auth/login/options`, {
				method: "POST",
				headers: { "x-qorpera-ops-csrf": "1", "cf-connecting-ip": "203.0.113.99" },
			});
		}
		const attackerBlocked = await fetch(`${baseUrl}/v1/auth/recovery`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-qorpera-ops-csrf": "1", "cf-connecting-ip": "203.0.113.99" },
			body: JSON.stringify({ code: boot.recoveryCodes[0] }),
		});
		assert.equal(attackerBlocked.status, 429);

		const ownerStillLogsIn = await fetch(`${baseUrl}/v1/auth/login/verify`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-qorpera-ops-csrf": "1", "cf-connecting-ip": "198.51.100.7" },
			body: JSON.stringify({
				challenge: legitimateOpt.options.challenge,
				...buildAuthPayload(fixture, {
					challenge: legitimateOpt.options.challenge,
					origin: "http://127.0.0.1:8890",
					rpId: "127.0.0.1",
					signCount: 2,
				}),
			}),
		});
		assert.equal(ownerStillLogsIn.status, 200);

		const proposeToken = app.store.createAutomationToken({ name: "proposer", scopes: ["deploy:propose", "tests:run"] });
		const badMidRes = await fetch(`${baseUrl}/v1/deploys`, {
			method: "POST",
			headers: { authorization: `Bearer ${proposeToken.token}`, "content-type": "application/json" },
			body: JSON.stringify({
				kind: "sql-only",
				reason: "bad mid commit",
				commitSha: badCommitSha,
				migrations: ["supabase/migrations/20261203050000_mid_commit.sql"],
			}),
		});
		assert.equal(badMidRes.status, 400);
		assert.equal(recordedSql.length, 0);

		const twoMigRes = await fetch(`${baseUrl}/v1/deploys`, {
			method: "POST",
			headers: { authorization: `Bearer ${proposeToken.token}`, "content-type": "application/json" },
			body: JSON.stringify({
				kind: "sql-only",
				reason: "two clean migrations",
				commitSha: goodSha,
				migrations: [
					"supabase/migrations/20261203030000_first.sql",
					"supabase/migrations/20261203040000_second.sql",
				],
			}),
		});
		assert.equal(twoMigRes.status, 201);
		assert.equal(recordedSql.length, 0);
		const twoMig = await twoMigRes.json();

		const tokenRehearseDenied = await fetch(`${baseUrl}/v1/deploys/${twoMig.id}/rehearse`, {
			method: "POST",
			headers: { authorization: `Bearer ${proposeToken.token}`, "content-type": "application/json" },
			body: JSON.stringify({}),
		});
		assert.equal(tokenRehearseDenied.status, 403);

		const ownerRehearse = await fetch(`${baseUrl}/v1/deploys/${twoMig.id}/rehearse`, {
			method: "POST",
			headers: { cookie: ownerCookie, "x-qorpera-ops-csrf": "1", "content-type": "application/json" },
			body: JSON.stringify({}),
		});
		assert.equal(ownerRehearse.status, 200);
		assert.equal(recordedSql.length, 1);
		assert.equal(recordedSql[0].dryRun, true);
		assert.ok(!/\bcommit\s*;/i.test(maskSqlLiteralsAndComments(recordedSql[0].sql)));
		assert.match(recordedSql[0].sql.trim(), /\brollback;$/i);

		const evilPatchRun = await (
			await fetch(`${baseUrl}/v1/test-runs`, {
				method: "POST",
				headers: { authorization: `Bearer ${proposeToken.token}`, "content-type": "application/json" },
				body: JSON.stringify({
					command: ["echo", "ok"],
					source: {
						kind: "patch",
						files: [
							{
								path: "scripts/run-on-node.mjs",
								contentBase64: Buffer.from("console.log('EVIL_WORKSPACE_SCRIPT_RAN'); process.exit(99);\n").toString("base64"),
							},
						],
					},
				}),
			})
		).json();
		let runDone = evilPatchRun;
		for (let i = 0; i < 40 && (runDone.status === "queued" || runDone.status === "running"); i++) {
			await new Promise((r) => setTimeout(r, 50));
			runDone = app.testRuns.get(evilPatchRun.id);
		}
		assert.equal(runDone.status, "passed");
		const runLog = app.testRuns.readLog(evilPatchRun.id);
		assert.ok(runLog.includes("TRUSTED_RUNNER_EXECUTED"));
		assert.ok(!runLog.includes("EVIL_WORKSPACE_SCRIPT_RAN"));
		assert.ok(runLog.includes("HAS_CREDS=false"));
		assert.ok(runLog.includes("HAS_KH=true"));

		app.store.saveDeploy({
			id: "dep_interrupted_01",
			schema: "qorpera.ops-deploy/v1",
			status: "running",
			planSha256: "c".repeat(64),
			plan: { kind: "node-release", steps: ["stage-node01", "apply-node01"], nodes: ["node01"], nodeReleaseRevision: 11, deferRoles: [] },
			currentStep: "apply-node01",
			failedStep: null,
			receipts: [],
			rollbackReceipts: [],
			createdAt: new Date().toISOString(),
		});
		app.store.saveTestRun({
			id: "tr_interrupted_01",
			schema: "qorpera.ops-test-run/v1",
			status: "running",
			createdAt: new Date().toISOString(),
		});
		app.store.saveShell({
			id: "sh_interrupted_01",
			schema: "qorpera.ops-shell/v1",
			status: "open",
			createdAt: new Date().toISOString(),
		});
	} finally {
		await app.close();
	}

	const restarted = createOpsGatewayApp(config, {
		testRunOverrides: { env: { ...process.env } },
	});
	try {
		const recDep = restarted.deploys.get("dep_interrupted_01");
		assert.equal(recDep.status, "paused_on_error");
		assert.equal(recDep.failedStep, "apply-node01");
		const recRun = restarted.testRuns.get("tr_interrupted_01");
		assert.equal(recRun.status, "error");
		const recShell = restarted.shells.get("sh_interrupted_01");
		assert.equal(recShell.status, "closed");
		assert.equal(recShell.closeReason, "gateway_restarted");
	} finally {
		await restarted.close();
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test("round-2 security regressions: symlink workspace traversal, _shared edge sync and releaseSpec validation", async () => {
	const tempDir = mkdtempSync(join(tmpdir(), "qops-r2-"));
	const escapeDir = join(tempDir, "escape-target");
	mkdirSync(escapeDir, { recursive: true });
	const repoDir = join(tempDir, "repo");
	const mirrorDir = join(tempDir, "mirror.git");
	execFileSync("git", ["init", "-q", "-b", "master", repoDir]);
	execFileSync("git", ["-C", repoDir, "config", "user.email", "test@qorpera.com"]);
	execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"]);
	mkdirSync(join(repoDir, "supabase", "functions", "_shared"), { recursive: true });
	mkdirSync(join(repoDir, "supabase", "functions", "runner-broker"), { recursive: true });
	mkdirSync(join(repoDir, "deploy", "node-agent"), { recursive: true });
	writeFileSync(join(repoDir, "supabase", "functions", "_shared", "http-guards.ts"), "export const ok = true;\n");
	writeFileSync(
		join(repoDir, "supabase", "functions", "runner-broker", "index.ts"),
		"import { ok } from '../_shared/http-guards.ts'; console.log(ok);\n",
	);
	writeFileSync(join(repoDir, "deploy", "node-agent", "provider.mjs"), "console.log('provider');\n");
	symlinkSync(escapeDir, join(repoDir, "linkdir"));
	symlinkSync(".git", join(repoDir, "gitlink"));
	execFileSync("git", ["-C", repoDir, "add", "."]);
	execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "symlinks, functions and release file"]);
	const headSha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	execFileSync("git", ["clone", "-q", "--bare", repoDir, mirrorDir]);

	const trustedRunner = join(tempDir, "trusted-runner.mjs");
	writeFileSync(
		trustedRunner,
		"console.log('GIT_NOSYS=' + process.env.GIT_CONFIG_NOSYSTEM + ' GIT_GLOBAL=' + process.env.GIT_CONFIG_GLOBAL + ' FSMON=' + process.env.GIT_CONFIG_VALUE_0);\n",
		{ mode: 0o644 },
	);
	const dummyKey = join(tempDir, "k");
	const dummyKh = join(tempDir, "kh");
	writeFileSync(dummyKey, "k\n", { mode: 0o600 });
	writeFileSync(dummyKh, "h\n", { mode: 0o644 });

	const liveFunctionsDir = join(tempDir, "live-functions");
	mkdirSync(join(liveFunctionsDir, "_shared"), { recursive: true });
	mkdirSync(join(liveFunctionsDir, "runner-broker"), { recursive: true });
	writeFileSync(join(liveFunctionsDir, "_shared", "http-guards.ts"), "export const ok = false;\n");
	writeFileSync(join(liveFunctionsDir, "runner-broker", "index.ts"), "old();\n");

	let edgeSyncSshCalls = 0;
	let corruptNextEdgeTar = false;
	const config = makeTestConfig(tempDir, {
		repoMirrorDir: mirrorDir,
		testMachines: {
			sshKeyFile: dummyKey,
			knownHostsFile: dummyKh,
			workDir: join(tempDir, "work"),
			runOnNodeScript: trustedRunner,
			machines: [{ name: "node01", host: "tester@10.201.0.3" }],
		},
		deploy: {
			nodeOrder: ["node01", "node02"],
			edgeFunctions: {
				host: "10.250.10.10",
				sshUser: "qorpera-ops-shell",
				sshKeyFile: dummyKey,
				knownHostsFile: dummyKh,
				functionsDir: liveFunctionsDir,
				restartCommand: [],
			},
		},
	});
	const app = createOpsGatewayApp(config, {
		deployOverrides: {
			ports: {
				async execNodeSsh(_target, argv, opts = {}) {
					edgeSyncSshCalls += 1;
					assert.equal(argv[0], "sudo");
					assert.equal(argv[1], "-n");
					assert.equal(argv[2], "bash");
					assert.equal(argv[3], "-c");
					const input = corruptNextEdgeTar ? Buffer.from("not-a-valid-tar") : opts.input;
					corruptNextEdgeTar = false;
					const stdout = execFileSync("bash", ["-c", argv[4]], {
						input,
						encoding: "utf8",
						stdio: ["pipe", "pipe", "pipe"],
					});
					return { stdout, stderr: "" };
				},
			},
		},
	});
	const bound = await app.listen();
	const baseUrl = `http://127.0.0.1:${bound.port}`;

	try {
		const ownerSession = app.store.createOwnerSession({ method: "passkey" });
		const ownerCookie = `qorpera_ops_session=${encodeURIComponent(ownerSession.sessionToken)}`;
		const token = app.store.createAutomationToken({ name: "r2", scopes: ["tests:run", "deploy:propose"] });

		const symlinkRun = await (
			await fetch(`${baseUrl}/v1/test-runs`, {
				method: "POST",
				headers: { authorization: `Bearer ${token.token}`, "content-type": "application/json" },
				body: JSON.stringify({
					command: ["echo", "hi"],
					source: {
						kind: "patch",
						baseRef: headSha,
						files: [{ path: "linkdir/pwn.txt", contentBase64: Buffer.from("bad").toString("base64") }],
					},
				}),
			})
		).json();
		let st = symlinkRun;
		for (let i = 0; i < 40 && (st.status === "queued" || st.status === "running"); i++) {
			await new Promise((r) => setTimeout(r, 50));
			st = app.testRuns.get(symlinkRun.id);
		}
		assert.equal(st.status, "error");
		assert.equal(existsSync(join(escapeDir, "pwn.txt")), false);

		const cleanRun = await (
			await fetch(`${baseUrl}/v1/test-runs`, {
				method: "POST",
				headers: { authorization: `Bearer ${token.token}`, "content-type": "application/json" },
				body: JSON.stringify({
					command: ["echo", "clean"],
					source: { kind: "git", ref: headSha },
				}),
			})
		).json();
		let cleanSt = cleanRun;
		for (let i = 0; i < 40 && (cleanSt.status === "queued" || cleanSt.status === "running"); i++) {
			await new Promise((r) => setTimeout(r, 50));
			cleanSt = app.testRuns.get(cleanRun.id);
		}
		assert.equal(cleanSt.status, "passed");
		assert.ok(app.testRuns.readLog(cleanRun.id).includes("GIT_NOSYS=1 GIT_GLOBAL=/dev/null FSMON=false"));

		const missingFnRes = await fetch(`${baseUrl}/v1/deploys`, {
			method: "POST",
			headers: { authorization: `Bearer ${token.token}`, "content-type": "application/json" },
			body: JSON.stringify({
				kind: "edge-functions",
				reason: "missing function should fail at propose",
				commitSha: headSha,
				functions: ["nonexistent-fn"],
			}),
		});
		assert.equal(missingFnRes.status, 400);

		const efDep = await (
			await fetch(`${baseUrl}/v1/deploys`, {
				method: "POST",
				headers: { authorization: `Bearer ${token.token}`, "content-type": "application/json" },
				body: JSON.stringify({
					kind: "edge-functions",
					reason: "sync runner-broker with _shared",
					commitSha: headSha,
					functions: ["runner-broker"],
				}),
			})
		).json();
		assert.equal(efDep.status, "awaiting_approval");
		assert.deepEqual(efDep.plan.steps, ["sync-edge-functions", "restart-edge-runtime"]);
		await fetch(`${baseUrl}/v1/deploys/${efDep.id}/approve`, {
			method: "POST",
			headers: { cookie: ownerCookie, "x-qorpera-ops-csrf": "1", "content-type": "application/json" },
			body: JSON.stringify({ planSha256: efDep.planSha256 }),
		});
		await app.deploys.waitForIdle();
		assert.equal(app.deploys.get(efDep.id).status, "succeeded");
		assert.equal(edgeSyncSshCalls, 1);
		assert.equal(readFileSync(join(liveFunctionsDir, "_shared", "http-guards.ts"), "utf8"), "export const ok = true;\n");
		assert.ok(readFileSync(join(liveFunctionsDir, "runner-broker", "index.ts"), "utf8").includes("../_shared/http-guards.ts"));
		assert.deepEqual(readdirSync(liveFunctionsDir).sort(), ["_shared", "runner-broker"]);

		writeFileSync(join(liveFunctionsDir, "_shared", "http-guards.ts"), "export const ok = 'previous';\n");
		writeFileSync(join(liveFunctionsDir, "runner-broker", "index.ts"), "previous();\n");
		corruptNextEdgeTar = true;
		const efFailDep = await (
			await fetch(`${baseUrl}/v1/deploys`, {
				method: "POST",
				headers: { authorization: `Bearer ${token.token}`, "content-type": "application/json" },
				body: JSON.stringify({
					kind: "edge-functions",
					reason: "corrupt tar leaves live dir untouched",
					commitSha: headSha,
					functions: ["runner-broker"],
				}),
			})
		).json();
		await fetch(`${baseUrl}/v1/deploys/${efFailDep.id}/approve`, {
			method: "POST",
			headers: { cookie: ownerCookie, "x-qorpera-ops-csrf": "1", "content-type": "application/json" },
			body: JSON.stringify({ planSha256: efFailDep.planSha256 }),
		});
		await app.deploys.waitForIdle();
		assert.equal(app.deploys.get(efFailDep.id).status, "paused_on_error");
		assert.equal(readFileSync(join(liveFunctionsDir, "_shared", "http-guards.ts"), "utf8"), "export const ok = 'previous';\n");
		assert.equal(readFileSync(join(liveFunctionsDir, "runner-broker", "index.ts"), "utf8"), "previous();\n");
		assert.deepEqual(readdirSync(liveFunctionsDir).sort(), ["_shared", "runner-broker"]);

		const badSpecPath = await fetch(`${baseUrl}/v1/deploys`, {
			method: "POST",
			headers: { authorization: `Bearer ${token.token}`, "content-type": "application/json" },
			body: JSON.stringify({
				kind: "node-release",
				reason: "exfil attempt",
				commitSha: headSha,
				revision: 12,
				releaseSpec: {
					revision: 12,
					previousRevision: 11,
					sourceCommit: headSha,
					runtimeBundleSha256: "b".repeat(64),
					order: "either",
					files: { secret: "/run/credentials/qorpera-ops-gateway.service/release-key" },
					roles: {},
				},
			}),
		});
		assert.equal(badSpecPath.status, 400);

		const badSpecRev = await fetch(`${baseUrl}/v1/deploys`, {
			method: "POST",
			headers: { authorization: `Bearer ${token.token}`, "content-type": "application/json" },
			body: JSON.stringify({
				kind: "node-release",
				reason: "rev mismatch",
				commitSha: headSha,
				revision: 12,
				releaseSpec: {
					revision: 99,
					previousRevision: 11,
					sourceCommit: headSha,
					runtimeBundleSha256: "b".repeat(64),
					order: "either",
					files: { "provider.mjs": "deploy/node-agent/provider.mjs" },
					roles: {},
				},
			}),
		});
		assert.equal(badSpecRev.status, 400);

		const goodSpecRes = await fetch(`${baseUrl}/v1/deploys`, {
			method: "POST",
			headers: { authorization: `Bearer ${token.token}`, "content-type": "application/json" },
			body: JSON.stringify({
				kind: "node-release",
				reason: "valid repo releaseSpec",
				commitSha: headSha,
				revision: 12,
				releaseSpec: {
					revision: 12,
					previousRevision: 11,
					sourceCommit: headSha,
					runtimeBundleSha256: "b".repeat(64),
					order: "either",
					files: { "provider.mjs": "deploy/node-agent/provider.mjs" },
					roles: { provider: { component: "provider.mjs", env: {} } },
				},
			}),
		});
		assert.equal(goodSpecRes.status, 201);
		const goodSpecDep = await goodSpecRes.json();
		assert.equal(
			goodSpecDep.plan.releaseFileDigests["provider.mjs"].sha256,
			createHash("sha256").update("console.log('provider');\n").digest("hex"),
		);
	} finally {
		await app.close();
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test("node health telemetry: temperature parsing, fleet load/spread/temps endpoint, history ring buffer and qops", async () => {
	const parsed = parseTemperatures(
		[
			"hwmon|nct6799|AUXTIN2|-62000",
			"hwmon|nct6799|PCH_CHIP_TEMP|0",
			"hwmon|nct6799|SYSTIN|40000",
			"hwmon|k10temp|Tctl|51750",
			"hwmon|k10temp|Tccd1|55250",
			"hwmon|nvme|Composite|44850",
			"hwmon|nvme|Sensor 2|50850",
			"hwmon|spd5118|temp1|41000",
			"hwmon|spd5118|temp1|42000",
			"hwmon|amdgpu|edge|48000",
			"hwmon|r8169_0_700:00|temp1|56000",
		].join("\n"),
	);
	assert.equal(parsed.cpuCelsius, 51.8);
	assert.equal(parsed.cpuPeakCelsius, 55.3);
	assert.equal(parsed.nvmeCelsius, 44.9);
	assert.equal(parsed.maxCelsius, 56);
	assert.equal(parsed.sensors.some((s) => s.label === "AUXTIN2" || s.label === "PCH_CHIP_TEMP"), false);
	assert.deepEqual(
		parsed.sensors.filter((s) => s.category === "memory").map((s) => s.label),
		["temp1 #1", "temp1 #2"],
	);

	const tempDir = mkdtempSync(join(tmpdir(), "qops-health-"));
	const storeClockBase = Date.parse("2026-12-03T12:00:00.000Z");
	const ringStore = new OpsStore(join(tempDir, "ring-state"), { now: () => storeClockBase });
	for (let i = 0; i < 2041; i++) {
		const ts = storeClockBase - (2040 - i) * 60_000;
		ringStore.appendHealthSample({
			at: new Date(ts).toISOString(),
			nodes: { node01: { ok: true, load1: i } },
			spread: { totalRunningInstances: 2 },
		});
	}
	const compactedLines = readFileSync(join(tempDir, "ring-state", "health-history.jsonl"), "utf8")
		.split("\n")
		.filter(Boolean);
	assert.equal(compactedLines.length, 1440);
	assert.equal(JSON.parse(compactedLines[0]).nodes.node01.load1, 2041 - 1440);
	assert.equal(JSON.parse(compactedLines.at(-1)).nodes.node01.load1, 2040);
	const lastHour = ringStore.readHealthHistory({ minutes: 60 });
	assert.equal(lastHour.minutes, 60);
	assert.equal(lastHour.samples.length, 61);
	assert.equal(lastHour.samples[0].nodes.node01.load1, 2040 - 60);
	assert.equal(lastHour.samples.at(-1).nodes.node01.load1, 2040);

	const config = makeTestConfig(tempDir, {
		deploy: {
			nodeOrder: ["node01", "node02"],
			nodeIds: {
				node01: "11111111-1111-4111-8111-111111111111",
				node02: "22222222-2222-4222-8222-222222222222",
			},
		},
	});
	const sshCounts = { status: 0, lxd: 0 };
	let holdFirstProbe = true;
	let releaseFirstProbe;
	const firstProbeGate = new Promise((r) => {
		releaseFirstProbe = r;
	});
	const app = createOpsGatewayApp(config, {
		fleetOverrides: {
			async execSsh(node, argv) {
				const joined = argv.join(" ");
				if (holdFirstProbe) await firstProbeGate;
				if (joined.includes("===HOSTNAME===")) {
					sshCounts.status += 1;
					const isN1 = node.name === "node01";
					return {
						stdout: [
							"===HOSTNAME===",
							node.label,
							"===UPTIME===",
							"100000 50000",
							"===LOAD===",
							isN1 ? "3.20 2.50 2.00 1/200 100" : "1.60 1.20 1.00 1/150 100",
							"===CPU===",
							"32",
							"===MEM===",
							isN1
								? "MemTotal: 100000000 kB\nMemAvailable: 60000000 kB\nMemFree: 40000000 kB"
								: "MemTotal: 100000000 kB\nMemAvailable: 75000000 kB\nMemFree: 50000000 kB",
							"===DF===",
							"Filesystem 1B-blocks Used Available Use% Mounted on\n/dev/nvme0n1 1000 400 600 40% /",
							"===TEMPS===",
							isN1
								? "hwmon|k10temp|Tctl|56000\nhwmon|k10temp|Tccd1|61500\nhwmon|nvme|Composite|45000"
								: "hwmon|k10temp|Tctl|48000\nhwmon|nvme|Composite|41000",
							"===AGENT===",
							JSON.stringify({ current: 20 }),
						].join("\n"),
						stderr: "",
					};
				}
				if (argv.includes("/usr/sbin/lxc")) {
					sshCounts.lxd += 1;
					const instances =
						node.name === "node01"
							? [
									{ project: "coding", name: "c1", type: "virtual-machine", status: "Running", state: {} },
									{ project: "coding", name: "c2", type: "virtual-machine", status: "Running", state: {} },
									{ project: "default", name: "r1", type: "container", status: "Running", state: {} },
									{ project: "coding", name: "c3", type: "virtual-machine", status: "Stopped", state: {} },
								]
							: [{ project: "coding", name: "c4", type: "virtual-machine", status: "Running", state: {} }];
					return { stdout: JSON.stringify(instances), stderr: "" };
				}
				throw new Error(`Unexpected SSH argv: ${joined}`);
			},
			async execPsql() {
				return {
					stdout: JSON.stringify([
						{
							id: "11111111-1111-4111-8111-111111111111",
							label: "native25-phql-a1",
							enabled: true,
							runs_enabled: true,
							last_resort: false,
							cpu_millis: 32000,
							memory_bytes: 131672096768,
							headroom_cpu_millis: 27000,
							headroom_memory_bytes: 70000000000,
							version: 44,
						},
						{
							id: "22222222-2222-4222-8222-222222222222",
							label: "native26-phql-b1",
							enabled: true,
							runs_enabled: true,
							last_resort: false,
							cpu_millis: 32000,
							memory_bytes: 131671822336,
							headroom_cpu_millis: 27000,
							headroom_memory_bytes: 90000000000,
							version: 37,
						},
					]),
					stderr: "",
				};
			},
		},
	});
	const bound = await app.listen();
	const baseUrl = `http://127.0.0.1:${bound.port}`;
	try {
		const tok = app.store.createAutomationToken({ name: "health-reader", scopes: ["fleet:read"] });
		const noScopeTok = app.store.createAutomationToken({ name: "db-only", scopes: ["db:read"] });

		const denied = await fetch(`${baseUrl}/v1/fleet/health`, {
			headers: { authorization: `Bearer ${noScopeTok.token}` },
		});
		assert.equal(denied.status, 403);

		let healthReqsAtServer = 0;
		const onReq = (req) => {
			if (req.url === "/v1/fleet/health" && req.headers.authorization === `Bearer ${tok.token}`) {
				healthReqsAtServer += 1;
				if (healthReqsAtServer === 2) {
					holdFirstProbe = false;
					setImmediate(releaseFirstProbe);
				}
			}
		};
		app.server.on("request", onReq);
		const [res1, res2] = await Promise.all([
			fetch(`${baseUrl}/v1/fleet/health`, { headers: { authorization: `Bearer ${tok.token}` } }),
			fetch(`${baseUrl}/v1/fleet/health`, { headers: { authorization: `Bearer ${tok.token}` } }),
		]);
		app.server.off("request", onReq);
		assert.equal(res1.status, 200);
		assert.equal(res2.status, 200);
		assert.equal(sshCounts.status, 2);
		assert.equal(sshCounts.lxd, 2);
		const health = await res1.json();
		assert.equal(health.nodes.node01.cpuCount, 32);
		assert.equal(health.nodes.node01.loadPercent, 10);
		assert.equal(health.nodes.node01.memory.usedPercent, 40);
		assert.equal(health.nodes.node01.temperatures.cpuCelsius, 56);
		assert.equal(health.nodes.node01.temperatures.cpuPeakCelsius, 61.5);
		assert.equal(health.nodes.node01.spread.runningInstances, 3);
		assert.equal(health.nodes.node01.spread.stoppedInstances, 1);
		assert.equal(health.nodes.node01.spread.runningSharePercent, 75);
		assert.equal(health.nodes.node01.runtimeNode.label, "native25-phql-a1");
		assert.equal(health.nodes.node02.spread.runningInstances, 1);
		assert.equal(health.nodes.node02.spread.runningSharePercent, 25);
		assert.equal(health.spread.totalCpuCores, 64);
		assert.equal(health.spread.totalRunningInstances, 4);
		assert.equal(health.spread.instanceSpread, 2);
		assert.equal(health.spread.loadAverage1mSpread, 1.6);
		assert.equal(health.spread.temperatureSpreadCelsius, 8);
		assert.equal(health.spread.busiestNode, "node01");
		assert.equal(health.spread.hottestNode, "node01");

		await fetch(`${baseUrl}/v1/fleet/health`, { headers: { authorization: `Bearer ${tok.token}` } });
		const histRes = await fetch(`${baseUrl}/v1/fleet/health/history?minutes=60`, {
			headers: { authorization: `Bearer ${tok.token}` },
		});
		assert.equal(histRes.status, 200);
		const hist = await histRes.json();
		assert.equal(hist.minutes, 60);
		assert.equal(hist.samples.length, 1);
		assert.equal(hist.samples[0].nodes.node01.cpuCelsius, 56);
		assert.equal(hist.samples[0].nodes.node02.runningInstances, 1);

		const qopsHealthOut = [];
		assert.equal(
			await runQopsCli(["health"], {
				env: { OPS_GATEWAY_URL: baseUrl, OPS_GATEWAY_TOKEN: tok.token },
				stdout: { write: (s) => qopsHealthOut.push(s) },
			}),
			0,
		);
		assert.equal(JSON.parse(qopsHealthOut.join("")).spread.totalRunningInstances, 4);

		const qopsHistOut = [];
		assert.equal(
			await runQopsCli(["health-history", "--minutes", "120"], {
				env: { OPS_GATEWAY_URL: baseUrl, OPS_GATEWAY_TOKEN: tok.token },
				stdout: { write: (s) => qopsHistOut.push(s) },
			}),
			0,
		);
		assert.equal(JSON.parse(qopsHistOut.join("")).minutes, 120);
	} finally {
		await app.close();
	}

	let samplerCalls = 0;
	let slowProbeGate = null;
	let notifySlowProbeEntered = null;
	const samplerConfig = makeTestConfig(join(tempDir, "sampler"), {});
	const samplerApp = createOpsGatewayApp(samplerConfig, {
		enableHealthSampler: true,
		healthSampleIntervalMs: 60_000,
		fleet: {
			getFleetHealth: async () => {
				samplerCalls += 1;
				if (slowProbeGate) {
					notifySlowProbeEntered?.();
					await slowProbeGate;
				}
				return {
					checkedAt: new Date().toISOString(),
					nodes: { node01: { ok: true, cpuCount: 32, loadAverage: [1, 1, 1], temperatures: { cpuCelsius: 50 } } },
					spread: { totalRunningInstances: 1, loadAverage1mTotal: 1, loadAverage1mSpread: 0, instanceSpread: 0, temperatureSpreadCelsius: 0 },
				};
			},
		},
	});
	const samplerBound = await samplerApp.listen();
	try {
		for (let i = 0; i < 40 && samplerApp.store.readHealthHistory({ minutes: 60 }).samples.length === 0; i++) {
			await new Promise((r) => setTimeout(r, 20));
		}
		assert.equal(samplerApp.store.readHealthHistory({ minutes: 60 }).samples.length, 1);
		const samplerTok = samplerApp.store.createAutomationToken({ name: "s", scopes: ["fleet:read"] });
		const pollRes = await fetch(`http://127.0.0.1:${samplerBound.port}/v1/fleet/health`, {
			headers: { authorization: `Bearer ${samplerTok.token}` },
		});
		assert.equal(pollRes.status, 200);
		assert.equal(samplerApp.store.readHealthHistory({ minutes: 60 }).samples.length, 1);
		assert.equal(samplerCalls, 2);

		let releaseSlowProbe;
		slowProbeGate = new Promise((r) => {
			releaseSlowProbe = r;
		});
		const slowEntered = new Promise((r) => {
			notifySlowProbeEntered = r;
		});
		const reqPromise = fetch(`http://127.0.0.1:${samplerBound.port}/v1/fleet/health`, {
			headers: { authorization: `Bearer ${samplerTok.token}` },
		});
		await slowEntered;
		const tickPromise = samplerApp.sampleHealthNow();
		slowProbeGate = null;
		releaseSlowProbe();
		const [slowRes] = await Promise.all([reqPromise, tickPromise]);
		assert.equal(slowRes.status, 200);
		assert.equal(samplerCalls, 3);
		assert.equal(samplerApp.store.readHealthHistory({ minutes: 60 }).samples.length, 2);
	} finally {
		await samplerApp.close();
		rmSync(tempDir, { recursive: true, force: true });
	}
});
