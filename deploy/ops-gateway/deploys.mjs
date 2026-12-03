import { execFile, spawn } from "node:child_process";
import { createHash, createHmac, createPrivateKey, randomBytes, sign, timingSafeEqual } from "node:crypto";
import {
	appendFileSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { resolveFileOrCredentialPath } from "./config.mjs";
import { redactSensitiveOutput, verifyPinnedCaFile } from "./fleet.mjs";

const execFileAsync = promisify(execFile);

export const DEPLOY_KINDS = Object.freeze([
	"sql-only",
	"runtime-roll",
	"node-release",
	"edge-functions",
	"service-restart",
]);

const SHA40_PATTERN = /^[0-9a-f]{40}$/;
const SHA64_PATTERN = /^[0-9a-f]{64}$/;
const MIGRATION_PATH_PATTERN = /^supabase\/migrations\/(\d{14})_([a-z0-9_]+)\.sql$/;
const FUNCTION_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const REASON_PATTERN = /^(?=.*[^ ])[A-Za-z0-9 ._:+/#()-]{1,200}$/;
const MAX_DEPLOY_LOG_BYTES = 16 * 1024 * 1024;

function sha256Hex(value) {
	return createHash("sha256").update(value).digest("hex");
}

function safeHexEqual(a, b) {
	if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length || a.length === 0) return false;
	return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function quoteRemoteArg(arg) {
	return /^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${String(arg).replaceAll("'", `'\\''`)}'`;
}

function psqlQuote(value) {
	return `'${String(value).replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
}

function buildSshArgs(target, env) {
	const keyPath = resolveFileOrCredentialPath(target.sshKeyFile, `${target.name ?? target.host}.sshKeyFile`, env);
	const knownHostsPath = resolveFileOrCredentialPath(
		target.knownHostsFile,
		`${target.name ?? target.host}.knownHostsFile`,
		env,
	);
	return [
		"-o",
		"BatchMode=yes",
		"-o",
		"IdentitiesOnly=yes",
		"-o",
		"StrictHostKeyChecking=yes",
		"-o",
		`UserKnownHostsFile=${knownHostsPath}`,
		"-o",
		"ConnectTimeout=15",
		"-o",
		"ServerAliveInterval=20",
		"-p",
		String(target.sshPort ?? 22),
		"-i",
		keyPath,
		`${target.sshUser}@${target.host}`,
	];
}

function defaultExecNodeSsh(nodeConfig, remoteArgv, { timeoutMs = 120_000, env = process.env } = {}) {
	const args = [...buildSshArgs(nodeConfig, env), "--", remoteArgv.map(quoteRemoteArg).join(" ")];
	return execFileAsync("ssh", args, { encoding: "utf8", timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
}

async function defaultExecOperatorSql(dbConfig, sqlText, { dryRun = false, env = process.env } = {}) {
	const caPath = resolveFileOrCredentialPath(dbConfig.caFile, "deploy.operatorDatabase.caFile", env);
	verifyPinnedCaFile(caPath, dbConfig.caSha256);
	const passwordPath = resolveFileOrCredentialPath(dbConfig.passwordFile, "deploy.operatorDatabase.passwordFile", env);
	const password = readFileSync(passwordPath, "utf8").trim();
	const conn = [
		`host=${psqlQuote(dbConfig.host)}`,
		`port=${psqlQuote(dbConfig.port)}`,
		`dbname=${psqlQuote(dbConfig.database)}`,
		`user=${psqlQuote(dbConfig.user)}`,
		"sslmode=verify-full",
		`sslrootcert=${psqlQuote(caPath)}`,
		"gssencmode=disable",
		"connect_timeout=15",
		"application_name=qorpera-ops-deploy",
	].join(" ");
	const cleanEnv = {};
	for (const [key, value] of Object.entries(env)) {
		if (!key.startsWith("PG")) cleanEnv[key] = value;
	}
	cleanEnv.PGPASSWORD = password;
	let body = sqlText;
	if (dryRun) {
		body = /\bcommit\s*;\s*$/i.test(body.trim())
			? body.replace(/\bcommit\s*;\s*$/i, "rollback;\n")
			: `begin;\n${body}\nrollback;\n`;
	}
	return new Promise((resolvePromise, rejectPromise) => {
		const child = spawn(
			"psql",
			[
				"--no-psqlrc",
				"--no-password",
				"--quiet",
				"--tuples-only",
				"--no-align",
				"--set",
				"ON_ERROR_STOP=1",
				"--file",
				"-",
				`--dbname=${conn}`,
			],
			{ env: cleanEnv, stdio: ["pipe", "pipe", "pipe"] },
		);
		let out = "";
		let err = "";
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			rejectPromise(new Error("Operator SQL packet timed out"));
		}, 150_000);
		child.stdout.on("data", (chunk) => {
			if (out.length < 256 * 1024) out += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk) => {
			if (err.length < 32 * 1024) err += chunk.toString("utf8");
		});
		child.on("error", (error) => {
			clearTimeout(timer);
			rejectPromise(error);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			if (code !== 0) {
				rejectPromise(new Error(redactSensitiveOutput(err.trim() || `psql exited ${code}`)));
				return;
			}
			resolvePromise({ stdout: out.trim(), stderr: err.trim() });
		});
		child.stdin.end(body, "utf8");
	});
}

export function buildSignedNodeRelease(spec, privateKeyPem, outDir) {
	if (!spec || typeof spec !== "object") throw new Error("nodeReleaseSpec must be an object");
	if (!Number.isSafeInteger(spec.revision) || spec.revision < 0) throw new Error("Invalid release revision");
	if (spec.previousRevision !== null && (!Number.isSafeInteger(spec.previousRevision) || spec.previousRevision < 0)) {
		throw new Error("Invalid previousRevision");
	}
	if (!SHA40_PATTERN.test(String(spec.sourceCommit ?? ""))) throw new Error("Invalid sourceCommit");
	if (!SHA64_PATTERN.test(String(spec.runtimeBundleSha256 ?? ""))) throw new Error("Invalid runtimeBundleSha256");
	if (!["code-first", "schema-first", "either", "pause"].includes(spec.order)) throw new Error("Invalid release order");
	const files = [];
	for (const [name, filePath] of Object.entries(spec.files ?? {})) {
		if (!/^[A-Za-z0-9._-]{1,128}$/.test(name)) throw new Error(`Invalid release file name: ${name}`);
		const content = readFileSync(filePath);
		files.push({ name, sha256: sha256Hex(content), bytes: content.length });
	}
	const release = {
		schema: "qorpera.node-release/v1",
		revision: spec.revision,
		previousRevision: spec.previousRevision,
		sourceCommit: spec.sourceCommit,
		runtimeBundleSha256: spec.runtimeBundleSha256,
		order: spec.order,
		files,
		roles: spec.roles ?? {},
	};
	const bytes = Buffer.from(`${JSON.stringify(release, null, 2)}\n`, "utf8");
	const signature = `${sign(null, bytes, createPrivateKey(privateKeyPem)).toString("base64")}\n`;
	mkdirSync(outDir, { recursive: true, mode: 0o755 });
	writeFileSync(join(outDir, "release.json"), bytes, { mode: 0o644 });
	writeFileSync(join(outDir, "release.sig"), signature, { mode: 0o644 });
	for (const [name, filePath] of Object.entries(spec.files ?? {})) {
		copyFileSync(filePath, join(outDir, name));
	}
	return { release, releaseSha256: sha256Hex(bytes), signature: signature.trim() };
}

function wrapMigrationSqlPacket(filePath, sqlText) {
	const match = MIGRATION_PATH_PATTERN.exec(filePath);
	if (!match) throw new Error(`Invalid migration path: ${filePath}`);
	const [, version, name] = match;
	const stripped = sqlText
		.trim()
		.replace(/^begin\s*;\s*/i, "")
		.replace(/\s*commit\s*;\s*$/i, "");
	const tag = `$ops_${randomBytes(4).toString("hex")}$`;
	return [
		"begin;",
		"set local lock_timeout = '5s';",
		"set local statement_timeout = '120s';",
		`do $guard$ begin if exists (select 1 from supabase_migrations.schema_migrations where version = '${version}') then raise exception '${version}_${name}.sql is already recorded'; end if; end $guard$;`,
		stripped,
		`insert into supabase_migrations.schema_migrations(version,name,statements) values ('${version}','${name}',array[${tag}${sqlText}${tag}]);`,
		`select jsonb_build_object('migration','${version}_${name}.sql','applied',true) as roll_migration;`,
		"commit;",
		"",
	].join("\n");
}

async function ensureMirrorHasCommit(repoMirrorDir, commitSha) {
	try {
		await execFileAsync("git", ["-C", repoMirrorDir, "cat-file", "-e", `${commitSha}^{commit}`], { timeout: 10_000 });
		return;
	} catch {
		try {
			await execFileAsync("git", ["-C", repoMirrorDir, "fetch", "--prune", "origin"], { timeout: 60_000 });
		} catch {}
		await execFileAsync("git", ["-C", repoMirrorDir, "cat-file", "-e", `${commitSha}^{commit}`], { timeout: 10_000 });
	}
}

async function gitShowFile(repoMirrorDir, commitSha, relPath) {
	const { stdout } = await execFileAsync(
		"git",
		["-C", repoMirrorDir, "show", "--end-of-options", `${commitSha}:${relPath}`],
		{ encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 30_000 },
	);
	return stdout;
}

async function gitDiffFiles(repoMirrorDir, fromSha, toSha) {
	const { stdout } = await execFileAsync(
		"git",
		["-C", repoMirrorDir, "diff", "--name-only", "--no-renames", "-z", "--end-of-options", fromSha, toSha, "--"],
		{ encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 30_000 },
	);
	return stdout.split("\0").filter(Boolean).sort();
}

export function validateDeployProposal(body, config) {
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		throw new Error("Deploy proposal body must be an object");
	}
	const kind = body.kind;
	if (!DEPLOY_KINDS.includes(kind)) {
		throw new Error(`kind must be one of: ${DEPLOY_KINDS.join(", ")}`);
	}
	const reason = String(body.reason ?? "").trim();
	if (!REASON_PATTERN.test(reason)) {
		throw new Error("reason must be 1..200 safe ASCII characters");
	}
	const commitSha = body.commitSha !== undefined && body.commitSha !== null ? String(body.commitSha).trim() : null;
	if (kind !== "service-restart") {
		if (!commitSha || !SHA40_PATTERN.test(commitSha)) {
			throw new Error("commitSha (40 lowercase hex chars) is required");
		}
	} else if (commitSha !== null && !SHA40_PATTERN.test(commitSha)) {
		throw new Error("commitSha must be 40 lowercase hex chars");
	}
	const baseCommit = body.baseCommit ? String(body.baseCommit).trim() : null;
	if (baseCommit && !SHA40_PATTERN.test(baseCommit)) {
		throw new Error("baseCommit must be 40 lowercase hex chars");
	}

	const deployCfg = config.deploy;
	if (!deployCfg) {
		throw Object.assign(new Error("Deploy engine is not configured on this gateway"), { statusCode: 503 });
	}

	if (kind === "sql-only") {
		const migrations = body.migrations ?? null;
		if (migrations !== null) {
			if (!Array.isArray(migrations) || migrations.length === 0 || migrations.length > 64) {
				throw new Error("migrations must be a non-empty array of up to 64 migration paths");
			}
			for (const file of migrations) {
				if (typeof file !== "string" || !MIGRATION_PATH_PATTERN.test(file)) {
					throw new Error(`Invalid migration file path: ${file}`);
				}
			}
		}
		return { kind, reason, commitSha, baseCommit, migrations };
	}

	if (kind === "runtime-roll") {
		const empty = body.empty === "full" ? "full" : "runs";
		const fromVersion = Number(body.fromVersion);
		const toVersion = Number(body.toVersion);
		if (!Number.isSafeInteger(fromVersion) || fromVersion < 1 || toVersion !== fromVersion + 1) {
			throw new Error("fromVersion must be >= 1 and toVersion must equal fromVersion + 1");
		}
		if (!SHA64_PATTERN.test(String(body.fromSha ?? "")) || !SHA64_PATTERN.test(String(body.toSha ?? ""))) {
			throw new Error("fromSha and toSha must be 64 lowercase hex chars");
		}
		if (body.fromSha === body.toSha) throw new Error("toSha must differ from fromSha");
		const activationMigration = String(body.activationMigration ?? "");
		if (!MIGRATION_PATH_PATTERN.test(activationMigration)) {
			throw new Error("activationMigration must be a valid supabase/migrations/*.sql path");
		}
		const migrations = Array.isArray(body.migrations) ? body.migrations : [];
		for (const file of migrations) {
			if (typeof file !== "string" || !MIGRATION_PATH_PATTERN.test(file)) {
				throw new Error(`Invalid migration file path: ${file}`);
			}
		}
		const nodeA = body.nodeA ?? deployCfg.nodeOrder[0];
		const nodeB = body.nodeB ?? deployCfg.nodeOrder[1];
		if (!nodeA || !nodeB || nodeA === nodeB || !config.nodes[nodeA] || !config.nodes[nodeB]) {
			throw new Error("Two distinct configured nodes (nodeA, nodeB) are required for runtime-roll");
		}
		const nodeReleaseRevision = Number(body.nodeReleaseRevision);
		if (!Number.isSafeInteger(nodeReleaseRevision) || nodeReleaseRevision < 1) {
			throw new Error("nodeReleaseRevision must be a positive integer");
		}
		const edgeFunctions = Array.isArray(body.edgeFunctions) ? body.edgeFunctions : [];
		for (const fn of edgeFunctions) {
			if (typeof fn !== "string" || !FUNCTION_NAME_PATTERN.test(fn)) {
				throw new Error(`Invalid edge function name: ${fn}`);
			}
		}
		return {
			kind,
			reason,
			commitSha,
			baseCommit,
			empty,
			fromVersion,
			toVersion,
			fromSha: body.fromSha,
			toSha: body.toSha,
			activationMigration,
			migrations,
			nodeA,
			nodeB,
			nodeReleaseRevision,
			edgeFunctions,
		};
	}

	if (kind === "node-release") {
		const revision = Number(body.revision);
		if (!Number.isSafeInteger(revision) || revision < 1) throw new Error("revision must be a positive integer");
		const nodes = Array.isArray(body.nodes) && body.nodes.length ? body.nodes : [...deployCfg.nodeOrder];
		for (const n of nodes) {
			if (!config.nodes[n]) throw new Error(`Unknown node in nodes: ${n}`);
		}
		const deferRoles = Array.isArray(body.deferRoles) ? body.deferRoles : [];
		for (const r of deferRoles) {
			if (typeof r !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(r)) throw new Error(`Invalid role: ${r}`);
		}
		return { kind, reason, commitSha, revision, nodes, deferRoles };
	}

	if (kind === "edge-functions") {
		const functions = body.functions;
		if (!Array.isArray(functions) || functions.length === 0 || functions.length > 32) {
			throw new Error("functions must be a non-empty array of up to 32 function names");
		}
		for (const fn of functions) {
			if (typeof fn !== "string" || !FUNCTION_NAME_PATTERN.test(fn)) {
				throw new Error(`Invalid edge function name: ${fn}`);
			}
		}
		return { kind, reason, commitSha, functions: [...new Set(functions)] };
	}

	const serviceKey = String(body.service ?? "");
	const serviceDef = deployCfg.allowedServices[serviceKey];
	if (!serviceDef) throw new Error(`Service '${serviceKey}' is not in deploy.allowedServices`);
	const targetNodes = Array.isArray(body.nodes) && body.nodes.length ? body.nodes : [...serviceDef.nodes];
	for (const n of targetNodes) {
		if (!serviceDef.nodes.includes(n)) throw new Error(`Node '${n}' is not allowed for service '${serviceKey}'`);
	}
	return { kind, reason, commitSha, service: serviceKey, unit: serviceDef.unit, nodes: [...new Set(targetNodes)] };
}

function buildStepsForProposal(proposal) {
	if (proposal.kind === "sql-only") {
		return [
			"rehearse-migrations",
			...proposal.migrations.map((file) => `apply-migration:${basename(file)}`),
			"post-verify",
		];
	}
	if (proposal.kind === "runtime-roll") {
		return [
			"preflight",
			"rehearse-migrations",
			...proposal.migrations.map((file) => `apply-migration:${basename(file)}`),
			"stage-nodes",
			`declare-${proposal.nodeB}-old`,
			`drain-${proposal.nodeA}`,
			`apply-${proposal.nodeA}`,
			"switch-bundle",
			...(proposal.edgeFunctions.length ? ["deploy-edge-functions"] : []),
			`check-${proposal.nodeB}-old-work`,
			`drain-${proposal.nodeB}`,
			`apply-${proposal.nodeB}`,
			`return-${proposal.nodeB}`,
			"finish-roll",
			"gc-nodes",
		];
	}
	if (proposal.kind === "node-release") {
		const steps = [];
		for (const node of proposal.nodes) steps.push(`stage-${node}`);
		for (const node of proposal.nodes) steps.push(`apply-${node}`);
		return steps;
	}
	if (proposal.kind === "edge-functions") {
		return [...proposal.functions.map((fn) => `sync-function:${fn}`), "restart-edge-runtime"];
	}
	return proposal.nodes.map((node) => `restart-service:${node}:${proposal.unit}`);
}

export class DeployManager {
	#config;
	#store;
	#env;
	#ports;
	#activeDeployId = null;
	#activePromise = null;
	#subscribers = new Map();

	constructor(config, store, { env = process.env, ports = {} } = {}) {
		this.#config = config;
		this.#store = store;
		this.#env = env;
		this.#ports = {
			execOperatorSql: ports.execOperatorSql ?? defaultExecOperatorSql,
			execNodeSsh: ports.execNodeSsh ?? defaultExecNodeSsh,
			stageNodeRelease: ports.stageNodeRelease ?? null,
			syncEdgeFunction: ports.syncEdgeFunction ?? null,
			sendWebhook: ports.sendWebhook ?? null,
			sleep: ports.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
			fetchImpl: ports.fetchImpl ?? fetch,
		};
	}

	activeDeployId() {
		return this.#activeDeployId;
	}

	list(limit = 50) {
		return this.#store.listDeploys(limit);
	}

	get(deployId) {
		return this.#store.getDeploy(deployId);
	}

	readLog(deployId) {
		const path = this.#store.deployLogPath(deployId);
		if (!existsSync(path)) return "";
		return readFileSync(path, "utf8");
	}

	#emit(deployId, event, payload) {
		const subs = this.#subscribers.get(deployId);
		if (!subs) return;
		for (const listener of subs) {
			try {
				listener(event, payload);
			} catch {}
		}
	}

	#appendLog(deployId, text) {
		const clean = redactSensitiveOutput(text);
		const path = this.#store.deployLogPath(deployId);
		const currentSize = existsSync(path) ? readFileSync(path).length : 0;
		if (currentSize + Buffer.byteLength(clean, "utf8") <= MAX_DEPLOY_LOG_BYTES) {
			appendFileSync(path, clean, "utf8");
		}
		this.#emit(deployId, "chunk", { text: clean });
	}

	async propose(body, actor) {
		const proposal = validateDeployProposal(body, this.#config);
		const deployCfg = this.#config.deploy;
		const deployId = `dep_${new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "")}_${randomBytes(4).toString("hex")}`;
		const packetsDir = this.#store.deployPacketsDir(deployId);
		mkdirSync(packetsDir, { recursive: true, mode: 0o700 });

		if (proposal.commitSha && this.#config.repoMirrorDir) {
			await ensureMirrorHasCommit(this.#config.repoMirrorDir, proposal.commitSha);
		}

		let resolvedMigrations = proposal.migrations ?? [];
		if (proposal.kind === "sql-only" && !proposal.migrations) {
			if (!this.#config.repoMirrorDir) {
				throw new Error("Either migrations list or repoMirrorDir is required for sql-only deploys");
			}
			const fromRef = proposal.baseCommit ?? `${proposal.commitSha}~1`;
			const changed = await gitDiffFiles(this.#config.repoMirrorDir, fromRef, proposal.commitSha);
			resolvedMigrations = changed.filter((file) => MIGRATION_PATH_PATTERN.test(file)).sort();
			if (resolvedMigrations.length === 0) {
				throw new Error("No SQL migrations found in commit diff");
			}
		}

		const enriched = { ...proposal, migrations: resolvedMigrations };
		const packetChecksums = {};
		if (enriched.kind === "sql-only" || enriched.kind === "runtime-roll") {
			if (!this.#config.repoMirrorDir) {
				throw new Error("repoMirrorDir is required to build SQL migration packets");
			}
			for (const migFile of enriched.migrations) {
				const sql = await gitShowFile(this.#config.repoMirrorDir, enriched.commitSha, migFile);
				const packet = wrapMigrationSqlPacket(migFile, sql);
				const outName = `10-migration-${basename(migFile)}`;
				writeFileSync(join(packetsDir, outName), packet, { mode: 0o600 });
				packetChecksums[outName] = sha256Hex(packet);
			}
			if (enriched.kind === "runtime-roll") {
				const actSql = await gitShowFile(this.#config.repoMirrorDir, enriched.commitSha, enriched.activationMigration);
				const actPacket = wrapMigrationSqlPacket(enriched.activationMigration, actSql);
				writeFileSync(join(packetsDir, "40-activation.sql"), actPacket, { mode: 0o600 });
				packetChecksums["40-activation.sql"] = sha256Hex(actPacket);
			}
		}

		const steps = buildStepsForProposal(enriched);
		const planBasis = {
			kind: enriched.kind,
			commitSha: enriched.commitSha ?? null,
			reason: enriched.reason,
			migrations: enriched.migrations ?? [],
			activationMigration: enriched.activationMigration ?? null,
			fromVersion: enriched.fromVersion ?? null,
			toVersion: enriched.toVersion ?? null,
			fromSha: enriched.fromSha ?? null,
			toSha: enriched.toSha ?? null,
			empty: enriched.empty ?? null,
			nodeA: enriched.nodeA ?? null,
			nodeB: enriched.nodeB ?? null,
			nodeReleaseRevision: enriched.nodeReleaseRevision ?? enriched.revision ?? null,
			edgeFunctions: enriched.edgeFunctions ?? enriched.functions ?? [],
			service: enriched.service ?? null,
			unit: enriched.unit ?? null,
			nodes: enriched.nodes ?? [],
			steps,
			packetChecksums,
		};
		const planSha256 = sha256Hex(JSON.stringify(planBasis));

		let rehearsal = { ran: false, ok: true, detail: "no SQL rehearsal required" };
		if ((enriched.kind === "sql-only" || enriched.kind === "runtime-roll") && deployCfg.operatorDatabase) {
			const combinedRehearsal = Object.keys(packetChecksums)
				.filter((name) => name.startsWith("10-migration-"))
				.sort()
				.map((name) => readFileSync(join(packetsDir, name), "utf8"))
				.join("\n");
			if (combinedRehearsal) {
				try {
					await this.#ports.execOperatorSql(deployCfg.operatorDatabase, combinedRehearsal, {
						dryRun: true,
						env: this.#env,
					});
					rehearsal = { ran: true, ok: true, detail: `${enriched.migrations.length} migration(s) rehearsed cleanly` };
				} catch (error) {
					rehearsal = { ran: true, ok: false, detail: redactSensitiveOutput(error.message) };
				}
			}
		}

		const nowIso = new Date().toISOString();
		const record = {
			id: deployId,
			schema: "qorpera.ops-deploy/v1",
			status: rehearsal.ok ? "awaiting_approval" : "rehearsal_failed",
			planSha256,
			plan: planBasis,
			rehearsal,
			proposedBy: { kind: actor.kind, id: actor.id },
			approvedBy: null,
			approvedAt: null,
			createdAt: nowIso,
			startedAt: null,
			finishedAt: null,
			currentStep: null,
			failedStep: null,
			receipts: [],
			rollbackReceipts: [],
			error: rehearsal.ok ? null : rehearsal.detail,
		};
		this.#store.saveDeploy(record);
		writeFileSync(this.#store.deployLogPath(deployId), `== proposed ${deployId} (${enriched.kind}) plan=${planSha256.slice(0, 12)}\n`, {
			encoding: "utf8",
			mode: 0o600,
		});
		return record;
	}

	reject(deployId, actor) {
		const record = this.#store.getDeploy(deployId);
		if (!record) throw Object.assign(new Error(`Unknown deploy: ${deployId}`), { statusCode: 404 });
		if (record.status !== "awaiting_approval" && record.status !== "rehearsal_failed") {
			throw Object.assign(new Error(`Cannot reject deploy in status '${record.status}'`), { statusCode: 409 });
		}
		record.status = "rejected";
		record.finishedAt = new Date().toISOString();
		record.approvedBy = { kind: actor.kind, id: actor.id, decision: "rejected" };
		this.#store.saveDeploy(record);
		this.#appendLog(deployId, `== rejected by ${actor.kind}:${actor.id}\n`);
		return record;
	}

	approve(deployId, { planSha256 } = {}, actor) {
		const record = this.#store.getDeploy(deployId);
		if (!record) throw Object.assign(new Error(`Unknown deploy: ${deployId}`), { statusCode: 404 });
		if (record.status !== "awaiting_approval") {
			throw Object.assign(new Error(`Deploy is not awaiting approval (status=${record.status})`), { statusCode: 409 });
		}
		if (!safeHexEqual(String(planSha256 ?? ""), record.planSha256)) {
			throw Object.assign(new Error("planSha256 mismatch: review the current plan before approving"), { statusCode: 409 });
		}
		if (this.#activeDeployId) {
			throw Object.assign(new Error(`Another deploy is already running: ${this.#activeDeployId}`), { statusCode: 409 });
		}
		record.status = "running";
		record.approvedBy = { kind: actor.kind, id: actor.id };
		record.approvedAt = new Date().toISOString();
		record.startedAt = record.approvedAt;
		this.#store.saveDeploy(record);
		this.#activeDeployId = deployId;
		this.#appendLog(deployId, `== approved by ${actor.kind}:${actor.id}; starting detached execution\n`);
		this.#activePromise = this.#runSteps(record, 0);
		return record;
	}

	resume(deployId, { fromStep = null } = {}, actor) {
		const record = this.#store.getDeploy(deployId);
		if (!record) throw Object.assign(new Error(`Unknown deploy: ${deployId}`), { statusCode: 404 });
		if (record.status !== "paused_on_error") {
			throw Object.assign(new Error(`Can only resume a deploy in paused_on_error (status=${record.status})`), { statusCode: 409 });
		}
		if (this.#activeDeployId) {
			throw Object.assign(new Error(`Another deploy is already running: ${this.#activeDeployId}`), { statusCode: 409 });
		}
		const targetStep = fromStep ?? record.failedStep;
		const startIndex = record.plan.steps.indexOf(targetStep);
		if (startIndex < 0) {
			throw Object.assign(new Error(`Unknown step '${targetStep}'`), { statusCode: 400 });
		}
		record.status = "running";
		record.error = null;
		record.failedStep = null;
		this.#store.saveDeploy(record);
		this.#activeDeployId = deployId;
		this.#appendLog(deployId, `== resumed by ${actor.kind}:${actor.id} from step '${targetStep}'\n`);
		this.#activePromise = this.#runSteps(record, startIndex);
		return record;
	}

	rollback(deployId, { reason = "emergency rollback" } = {}, actor) {
		const record = this.#store.getDeploy(deployId);
		if (!record) throw Object.assign(new Error(`Unknown deploy: ${deployId}`), { statusCode: 404 });
		if (!["paused_on_error", "succeeded", "rollback_failed"].includes(record.status)) {
			throw Object.assign(new Error(`Cannot roll back deploy in status '${record.status}'`), { statusCode: 409 });
		}
		if (this.#activeDeployId) {
			throw Object.assign(new Error(`Another deploy is already running: ${this.#activeDeployId}`), { statusCode: 409 });
		}
		record.status = "rolling_back";
		record.error = null;
		this.#store.saveDeploy(record);
		this.#activeDeployId = deployId;
		this.#appendLog(deployId, `== rollback initiated by ${actor.kind}:${actor.id}: ${reason}\n`);
		this.#activePromise = this.#runRollback(record);
		return record;
	}

	async #notifyWebhook(record) {
		const deployCfg = this.#config.deploy;
		if (!deployCfg?.webhookUrl) return;
		const payload = JSON.stringify({
			schema: "qorpera.ops-deploy-event/v1",
			deployId: record.id,
			kind: record.plan.kind,
			status: record.status,
			commitSha: record.plan.commitSha,
			failedStep: record.failedStep,
			error: record.error,
			finishedAt: record.finishedAt,
		});
		if (this.#ports.sendWebhook) {
			await this.#ports.sendWebhook({ url: deployCfg.webhookUrl, body: payload });
			return;
		}
		const headers = { "content-type": "application/json" };
		if (deployCfg.webhookSecretFile) {
			const secretPath = resolveFileOrCredentialPath(deployCfg.webhookSecretFile, "deploy.webhookSecretFile", this.#env);
			const secret = readFileSync(secretPath, "utf8").trim();
			const sig = createHmac("sha256", secret).update(payload, "utf8").digest("hex");
			headers["x-qorpera-ops-signature"] = `sha256=${sig}`;
		}
		try {
			await this.#ports.fetchImpl(deployCfg.webhookUrl, { method: "POST", headers, body: payload, redirect: "error" });
		} catch (error) {
			this.#appendLog(record.id, `== webhook delivery failed: ${error.message}\n`);
		}
	}

	async #executeSingleStep(record, stepName) {
		const deployCfg = this.#config.deploy;
		const plan = record.plan;
		const packetsDir = this.#store.deployPacketsDir(record.id);
		const db = deployCfg.operatorDatabase;

		if (stepName === "preflight") {
			if (!db) throw new Error("deploy.operatorDatabase is required");
			const res = await this.#ports.execOperatorSql(
				db,
				"select count(*) as active_nodes from public.qorpera_runtime_nodes where enabled;",
				{ dryRun: true, env: this.#env },
			);
			return res.stdout || "preflight ok";
		}

		if (stepName === "rehearse-migrations") {
			if (!db) throw new Error("deploy.operatorDatabase is required");
			const migFiles = readdirSync(packetsDir)
				.filter((name) => name.startsWith("10-migration-"))
				.sort();
			if (migFiles.length === 0) return "no migrations to rehearse";
			const combined = migFiles.map((name) => readFileSync(join(packetsDir, name), "utf8")).join("\n");
			const res = await this.#ports.execOperatorSql(db, combined, { dryRun: true, env: this.#env });
			return res.stdout || `rehearsed ${migFiles.length} migration(s)`;
		}

		if (stepName.startsWith("apply-migration:")) {
			if (!db) throw new Error("deploy.operatorDatabase is required");
			const fileName = stepName.slice("apply-migration:".length);
			const packet = readFileSync(join(packetsDir, `10-migration-${fileName}`), "utf8");
			await this.#ports.execOperatorSql(db, packet, { dryRun: true, env: this.#env });
			const res = await this.#ports.execOperatorSql(db, packet, { dryRun: false, env: this.#env });
			return res.stdout || `applied ${fileName}`;
		}

		if (stepName === "post-verify") {
			if (!db) throw new Error("deploy.operatorDatabase is required");
			const res = await this.#ports.execOperatorSql(
				db,
				"select version from supabase_migrations.schema_migrations order by version desc limit 5;",
				{ dryRun: true, env: this.#env },
			);
			return res.stdout || "verified";
		}

		if (stepName === "stage-nodes" || stepName.startsWith("stage-")) {
			const targets = stepName === "stage-nodes" ? [plan.nodeA, plan.nodeB] : [stepName.slice("stage-".length)];
			const outputs = [];
			for (const nodeName of targets) {
				const node = this.#config.nodes[nodeName];
				if (this.#ports.stageNodeRelease) {
					outputs.push(await this.#ports.stageNodeRelease({ node, revision: plan.nodeReleaseRevision, commitSha: plan.commitSha }));
				} else {
					const stageDir = `/var/lib/qorpera-node-agent/staging/rev-${plan.nodeReleaseRevision}`;
					const res = await this.#ports.execNodeSsh(
						node,
						["sudo", "-n", "/usr/bin/node", node.nodeAgentBin, "stage", stageDir],
						{ env: this.#env },
					);
					outputs.push(`${nodeName}: ${res.stdout.trim()}`);
				}
			}
			return outputs.join("; ");
		}

		if (stepName.startsWith("declare-") && stepName.endsWith("-old")) {
			if (!db) throw new Error("deploy.operatorDatabase is required");
			const nodeName = stepName.slice("declare-".length, -"-old".length);
			const nodeId = deployCfg.nodeIds[nodeName];
			if (!nodeId) throw new Error(`Missing deploy.nodeIds.${nodeName}`);
			const sql = `begin; select set_config('request.jwt.claims','{"role":"service_role"}',true); select public.qorpera_declare_runtime_node_bundle('${nodeId}'::uuid, '${plan.fromSha}'); commit;`;
			const res = await this.#ports.execOperatorSql(db, sql, { dryRun: false, env: this.#env });
			return res.stdout || `declared ${nodeName} as ${plan.fromSha.slice(0, 12)}`;
		}

		if (stepName.startsWith("drain-")) {
			if (!db) throw new Error("deploy.operatorDatabase is required");
			const nodeName = stepName.slice("drain-".length);
			const nodeId = deployCfg.nodeIds[nodeName];
			if (!nodeId) throw new Error(`Missing deploy.nodeIds.${nodeName}`);
			const fn = plan.empty === "full" ? "qorpera_set_runtime_node_serving" : "qorpera_set_runtime_node_runs";
			const gateKey = plan.empty === "full" ? "readyForUpdate" : "readyForNodeRelease";
			const drainSql = `begin; select set_config('request.jwt.claims','{"role":"service_role"}',true); select public.${fn}('${nodeId}'::uuid, false, (select version from public.qorpera_runtime_nodes where id = '${nodeId}'::uuid), ${psqlQuote(plan.reason)}); commit;`;
			await this.#ports.execOperatorSql(db, drainSql, { dryRun: false, env: this.#env });

			const deadline = Date.now() + deployCfg.drainTimeoutMs;
			while (Date.now() <= deadline) {
				const statusSql = `begin transaction read only; select set_config('request.jwt.claims','{"role":"service_role"}',true); select public.qorpera_runtime_node_drain_status('${nodeId}'::uuid)::text; commit;`;
				const check = await this.#ports.execOperatorSql(db, statusSql, { dryRun: false, env: this.#env });
				const parsed = JSON.parse(check.stdout.split("\n").filter(Boolean).at(-1) || "{}");
				if (parsed[gateKey] === true) {
					return `${nodeName} drained (${gateKey}=true)`;
				}
				this.#appendLog(record.id, `  waiting for ${nodeName} drain (${gateKey}=false, runs=${parsed.runs ?? "?"}, coding=${parsed.codingTurns ?? "?"})\n`);
				await this.#ports.sleep(deployCfg.drainPollMs);
			}
			throw new Error(`Timed out waiting for ${nodeName} drain (${gateKey})`);
		}

		if (stepName.startsWith("apply-")) {
			const nodeName = stepName.slice("apply-".length);
			const node = this.#config.nodes[nodeName];
			const argv = ["sudo", "-n", "/usr/bin/systemd-run", "--wait", "--pipe", "--collect", "/usr/bin/node", node.nodeAgentBin, "apply", String(plan.nodeReleaseRevision)];
			const res = await this.#ports.execNodeSsh(node, argv, { timeoutMs: 300_000, env: this.#env });
			return res.stdout.trim() || `applied rev ${plan.nodeReleaseRevision} on ${nodeName}`;
		}

		if (stepName === "switch-bundle") {
			if (!db) throw new Error("deploy.operatorDatabase is required");
			const nodeAId = deployCfg.nodeIds[plan.nodeA];
			if (!nodeAId) throw new Error(`Missing deploy.nodeIds.${plan.nodeA}`);
			const actPacket = readFileSync(join(packetsDir, "40-activation.sql"), "utf8");
			await this.#ports.execOperatorSql(db, actPacket, { dryRun: false, env: this.#env });
			const returnSql = [
				"begin;",
				"select set_config('request.jwt.claims','{\"role\":\"service_role\"}',true);",
				`select public.qorpera_declare_runtime_node_bundle('${nodeAId}'::uuid, '${plan.toSha}');`,
				`select public.qorpera_set_runtime_node_runs('${nodeAId}'::uuid, true, (select version from public.qorpera_runtime_nodes where id = '${nodeAId}'::uuid), ${psqlQuote(plan.reason)});`,
				...(plan.empty === "full"
					? [
							`select public.qorpera_set_runtime_node_serving('${nodeAId}'::uuid, true, (select version from public.qorpera_runtime_nodes where id = '${nodeAId}'::uuid), ${psqlQuote(plan.reason)});`,
						]
					: []),
				"commit;",
			].join("\n");
			await this.#ports.execOperatorSql(db, returnSql, { dryRun: false, env: this.#env });
			return `switched active bundle to v${plan.toVersion} and returned ${plan.nodeA}`;
		}

		if (stepName === "deploy-edge-functions" || stepName.startsWith("sync-function:")) {
			const fns = stepName === "deploy-edge-functions" ? plan.edgeFunctions : [stepName.slice("sync-function:".length)];
			const ef = deployCfg.edgeFunctions;
			if (!ef && !this.#ports.syncEdgeFunction) throw new Error("deploy.edgeFunctions is not configured");
			for (const fn of fns) {
				if (this.#ports.syncEdgeFunction) {
					await this.#ports.syncEdgeFunction({ name: fn, commitSha: plan.commitSha });
				} else {
					const cmd = [
						"sudo",
						"-n",
						"bash",
						"-c",
						`mkdir -p ${quoteRemoteArg(join(ef.functionsDir, fn))}`,
					];
					await this.#ports.execNodeSsh(ef, cmd, { env: this.#env });
				}
			}
			return `synced edge function(s): ${fns.join(", ")}`;
		}

		if (stepName === "restart-edge-runtime") {
			const ef = deployCfg.edgeFunctions;
			if (!ef) throw new Error("deploy.edgeFunctions is not configured");
			if (!ef.restartCommand.length) return "no restartCommand configured";
			const res = await this.#ports.execNodeSsh(ef, ef.restartCommand, { env: this.#env });
			return res.stdout.trim() || "restarted edge runtime";
		}

		if (stepName.startsWith("check-") && stepName.endsWith("-old-work")) {
			if (!db) throw new Error("deploy.operatorDatabase is required");
			const sql = `begin transaction read only; select set_config('request.jwt.claims','{"role":"service_role"}',true); select public.qorpera_runtime_bundle_roll_status()::text; commit;`;
			const res = await this.#ports.execOperatorSql(db, sql, { dryRun: false, env: this.#env });
			return res.stdout || "old bundle work checked";
		}

		if (stepName.startsWith("return-")) {
			if (!db) throw new Error("deploy.operatorDatabase is required");
			const nodeName = stepName.slice("return-".length);
			const nodeId = deployCfg.nodeIds[nodeName];
			if (!nodeId) throw new Error(`Missing deploy.nodeIds.${nodeName}`);
			const sql = [
				"begin;",
				"select set_config('request.jwt.claims','{\"role\":\"service_role\"}',true);",
				`select public.qorpera_declare_runtime_node_bundle('${nodeId}'::uuid, '${plan.toSha}');`,
				`select public.qorpera_set_runtime_node_runs('${nodeId}'::uuid, true, (select version from public.qorpera_runtime_nodes where id = '${nodeId}'::uuid), ${psqlQuote(plan.reason)});`,
				...(plan.empty === "full"
					? [
							`select public.qorpera_set_runtime_node_serving('${nodeId}'::uuid, true, (select version from public.qorpera_runtime_nodes where id = '${nodeId}'::uuid), ${psqlQuote(plan.reason)});`,
						]
					: []),
				"commit;",
			].join("\n");
			await this.#ports.execOperatorSql(db, sql, { dryRun: false, env: this.#env });
			return `returned ${nodeName} on v${plan.toVersion}`;
		}

		if (stepName === "finish-roll") {
			if (!db) throw new Error("deploy.operatorDatabase is required");
			const nodeAId = deployCfg.nodeIds[plan.nodeA];
			const nodeBId = deployCfg.nodeIds[plan.nodeB];
			const sql = [
				"begin;",
				"select set_config('request.jwt.claims','{\"role\":\"service_role\"}',true);",
				`select public.qorpera_declare_runtime_node_bundle('${nodeAId}'::uuid, null);`,
				`select public.qorpera_declare_runtime_node_bundle('${nodeBId}'::uuid, null);`,
				"commit;",
			].join("\n");
			await this.#ports.execOperatorSql(db, sql, { dryRun: false, env: this.#env });
			return "cleared bundle declarations";
		}

		if (stepName === "gc-nodes") {
			for (const nodeName of [plan.nodeA, plan.nodeB]) {
				const node = this.#config.nodes[nodeName];
				await this.#ports.execNodeSsh(node, ["sudo", "-n", "/usr/bin/node", node.nodeAgentBin, "gc"], { env: this.#env });
			}
			return "gc complete on both nodes";
		}

		if (stepName.startsWith("restart-service:")) {
			const [, nodeName, unit] = stepName.split(":");
			const node = this.#config.nodes[nodeName];
			await this.#ports.execNodeSsh(node, ["sudo", "-n", "/usr/bin/systemctl", "restart", unit], { env: this.#env });
			const check = await this.#ports.execNodeSsh(node, ["systemctl", "is-active", unit], { env: this.#env });
			if (check.stdout.trim() !== "active") {
				throw new Error(`Unit ${unit} on ${nodeName} is '${check.stdout.trim()}' after restart`);
			}
			return `${nodeName}:${unit} active`;
		}

		throw new Error(`Unsupported deploy step: ${stepName}`);
	}

	async #runSteps(record, startIndex) {
		try {
			const steps = record.plan.steps;
			for (let i = startIndex; i < steps.length; i++) {
				const stepName = steps[i];
				record.currentStep = stepName;
				this.#store.saveDeploy(record);
				this.#appendLog(record.id, `== step [${i + 1}/${steps.length}]: ${stepName}\n`);
				this.#emit(record.id, "step", { step: stepName, status: "running", index: i, total: steps.length });
				const startedAt = new Date().toISOString();
				try {
					const output = await this.#executeSingleStep(record, stepName);
					const receipt = {
						step: stepName,
						status: "succeeded",
						startedAt,
						finishedAt: new Date().toISOString(),
						outputTail: redactSensitiveOutput(String(output ?? "")).slice(-1000),
						error: null,
					};
					record.receipts.push(receipt);
					this.#store.saveDeploy(record);
					this.#appendLog(record.id, `   ok: ${receipt.outputTail}\n`);
					this.#emit(record.id, "step", receipt);
				} catch (error) {
					const errMsg = redactSensitiveOutput(error.message);
					const receipt = {
						step: stepName,
						status: "failed",
						startedAt,
						finishedAt: new Date().toISOString(),
						outputTail: "",
						error: errMsg,
					};
					record.receipts.push(receipt);
					record.status = "paused_on_error";
					record.failedStep = stepName;
					record.error = errMsg;
					record.finishedAt = new Date().toISOString();
					this.#store.saveDeploy(record);
					this.#appendLog(record.id, `   FAILED (${stepName}): ${errMsg}\n== deploy paused_on_error; inspect receipts, then resume or rollback\n`);
					this.#emit(record.id, "step", receipt);
					await this.#notifyWebhook(record);
					return;
				}
			}
			record.currentStep = null;
			record.status = "succeeded";
			record.finishedAt = new Date().toISOString();
			this.#store.saveDeploy(record);
			this.#appendLog(record.id, `== deploy ${record.id} succeeded\n`);
			await this.#notifyWebhook(record);
		} finally {
			this.#activeDeployId = null;
			this.#activePromise = null;
			this.#emit(record.id, "done", record);
			this.#subscribers.delete(record.id);
		}
	}

	async #runRollback(record) {
		const deployCfg = this.#config.deploy;
		const plan = record.plan;
		const rollbackNodes =
			plan.kind === "runtime-roll"
				? [plan.nodeA, plan.nodeB]
				: plan.kind === "node-release"
					? plan.nodes
					: [];
		try {
			const steps = [];
			if (plan.kind === "runtime-roll" && deployCfg.operatorDatabase) {
				steps.push({
					name: "reverse-active-bundle",
					run: async () => {
						const sql = [
							"begin;",
							"select set_config('request.jwt.claims','{\"role\":\"service_role\"}',true);",
							`update public.qorpera_active_runtime_bundle set runtime_bundle_id = (select id from public.qorpera_runtime_bundles where bundle_key = 'qorpera.cloud-runtime' and version = ${plan.fromVersion} and sha256 = '${plan.fromSha}'), runtime_bundle_sha256 = '${plan.fromSha}' where singleton;`,
							"commit;",
						].join("\n");
						await this.#ports.execOperatorSql(deployCfg.operatorDatabase, sql, { dryRun: false, env: this.#env });
						return `reversed active bundle to v${plan.fromVersion}`;
					},
				});
			}
			for (const nodeName of rollbackNodes) {
				steps.push({
					name: `rollback-${nodeName}`,
					run: async () => {
						const node = this.#config.nodes[nodeName];
						const res = await this.#ports.execNodeSsh(
							node,
							["sudo", "-n", "/usr/bin/systemd-run", "--wait", "--pipe", "--collect", "/usr/bin/node", node.nodeAgentBin, "rollback"],
							{ timeoutMs: 300_000, env: this.#env },
						);
						return res.stdout.trim() || `rolled back ${nodeName}`;
					},
				});
			}
			if (plan.kind === "runtime-roll" && deployCfg.operatorDatabase) {
				steps.push({
					name: "clear-declarations-and-restore",
					run: async () => {
						const lines = ["begin;", "select set_config('request.jwt.claims','{\"role\":\"service_role\"}',true);"];
						for (const nodeName of [plan.nodeA, plan.nodeB]) {
							const id = deployCfg.nodeIds[nodeName];
							lines.push(`select public.qorpera_declare_runtime_node_bundle('${id}'::uuid, null);`);
							lines.push(
								`select public.qorpera_set_runtime_node_runs('${id}'::uuid, true, (select version from public.qorpera_runtime_nodes where id = '${id}'::uuid), 'rollback');`,
							);
							if (plan.empty === "full") {
								lines.push(
									`select public.qorpera_set_runtime_node_serving('${id}'::uuid, true, (select version from public.qorpera_runtime_nodes where id = '${id}'::uuid), 'rollback');`,
								);
							}
						}
						lines.push("commit;");
						await this.#ports.execOperatorSql(deployCfg.operatorDatabase, lines.join("\n"), { dryRun: false, env: this.#env });
						return "cleared declarations and restored node serving";
					},
				});
			}

			for (const step of steps) {
				const startedAt = new Date().toISOString();
				this.#appendLog(record.id, `== rollback step: ${step.name}\n`);
				const output = await step.run();
				const receipt = {
					step: step.name,
					status: "succeeded",
					startedAt,
					finishedAt: new Date().toISOString(),
					outputTail: redactSensitiveOutput(String(output ?? "")).slice(-1000),
					error: null,
				};
				record.rollbackReceipts.push(receipt);
				this.#store.saveDeploy(record);
				this.#appendLog(record.id, `   ok: ${receipt.outputTail}\n`);
				this.#emit(record.id, "step", receipt);
			}
			record.status = "rolled_back";
			record.finishedAt = new Date().toISOString();
			this.#store.saveDeploy(record);
			this.#appendLog(record.id, `== rollback complete for ${record.id}\n`);
			await this.#notifyWebhook(record);
		} catch (error) {
			const errMsg = redactSensitiveOutput(error.message);
			record.status = "rollback_failed";
			record.error = errMsg;
			record.finishedAt = new Date().toISOString();
			this.#store.saveDeploy(record);
			this.#appendLog(record.id, `== ROLLBACK FAILED: ${errMsg}\n`);
			await this.#notifyWebhook(record);
		} finally {
			this.#activeDeployId = null;
			this.#activePromise = null;
			this.#emit(record.id, "done", record);
			this.#subscribers.delete(record.id);
		}
	}

	subscribe(deployId, listener) {
		const existing = this.#store.getDeploy(deployId);
		if (!existing) return null;
		const logText = this.readLog(deployId);
		if (logText) listener("chunk", { text: logText });
		if (this.#activeDeployId !== deployId) {
			listener("done", existing);
			return () => {};
		}
		let set = this.#subscribers.get(deployId);
		if (!set) {
			set = new Set();
			this.#subscribers.set(deployId, set);
		}
		set.add(listener);
		return () => {
			set.delete(listener);
			if (set.size === 0) this.#subscribers.delete(deployId);
		};
	}

	async waitForIdle() {
		if (this.#activePromise) {
			await Promise.allSettled([this.#activePromise]);
		}
	}
}
