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
import { maskSqlLiteralsAndComments, redactSensitiveOutput, verifyPinnedCaFile } from "./fleet.mjs";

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
const RELEASE_FILE_NAME_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const TX_STMT_START_PATTERN =
	/^(begin|start\s+transaction|commit|end|abort|rollback|savepoint|prepare\s+transaction)\b/i;
const FORBIDDEN_MIGRATION_TX_PATTERN =
	/\b(start\s+transaction|commit|end\s+transaction|end\s+work|abort|rollback|savepoint|prepare\s+transaction)\b/i;
const MAX_DEPLOY_LOG_BYTES = 16 * 1024 * 1024;

function splitMaskedStatements(maskedSql) {
	return maskedSql
		.split(";")
		.map((part) => part.trim())
		.filter(Boolean);
}

function assertSafeRepoRelativePath(relPath, label) {
	if (typeof relPath !== "string" || relPath.length === 0 || relPath.length > 512) {
		throw new Error(`${label} must be a non-empty relative repo path`);
	}
	if (relPath.includes("\0") || relPath.includes("\\") || relPath.startsWith("/")) {
		throw new Error(`${label} must be a safe repo-relative path: ${relPath}`);
	}
	const segments = relPath.split("/");
	if (segments.some((seg) => seg === "" || seg === "." || seg === ".." || seg === ".git")) {
		throw new Error(`${label} must not traverse or reference .git: ${relPath}`);
	}
	return relPath;
}

function validateReleaseSpecInput(raw, { expectedRevision, expectedCommit }) {
	if (raw === undefined || raw === null) return null;
	if (typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error("releaseSpec must be an object");
	}
	if (!Number.isSafeInteger(raw.revision) || raw.revision !== expectedRevision) {
		throw new Error(`releaseSpec.revision must match target revision (${expectedRevision})`);
	}
	if (raw.previousRevision !== null && (!Number.isSafeInteger(raw.previousRevision) || raw.previousRevision < 0)) {
		throw new Error("releaseSpec.previousRevision must be null or a non-negative integer");
	}
	if (String(raw.sourceCommit ?? "") !== expectedCommit) {
		throw new Error("releaseSpec.sourceCommit must match commitSha");
	}
	if (!SHA64_PATTERN.test(String(raw.runtimeBundleSha256 ?? ""))) {
		throw new Error("releaseSpec.runtimeBundleSha256 must be 64 lowercase hex chars");
	}
	if (!["code-first", "schema-first", "either", "pause"].includes(raw.order)) {
		throw new Error("releaseSpec.order must be code-first, schema-first, either or pause");
	}
	if (!raw.files || typeof raw.files !== "object" || Array.isArray(raw.files)) {
		throw new Error("releaseSpec.files must be an object mapping file names to repo-relative paths");
	}
	const fileEntries = Object.entries(raw.files);
	if (fileEntries.length === 0 || fileEntries.length > 32) {
		throw new Error("releaseSpec.files must contain 1..32 entries");
	}
	const files = {};
	for (const [name, repoPath] of fileEntries) {
		if (!RELEASE_FILE_NAME_PATTERN.test(name)) {
			throw new Error(`Invalid releaseSpec file name: ${name}`);
		}
		files[name] = assertSafeRepoRelativePath(repoPath, `releaseSpec.files.${name}`);
	}
	if (!raw.roles || typeof raw.roles !== "object" || Array.isArray(raw.roles)) {
		throw new Error("releaseSpec.roles must be an object");
	}
	return {
		revision: raw.revision,
		previousRevision: raw.previousRevision,
		sourceCommit: raw.sourceCommit,
		runtimeBundleSha256: raw.runtimeBundleSha256,
		order: raw.order,
		files,
		roles: raw.roles,
	};
}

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

function libpqQuote(value) {
	return `'${String(value).replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
}

export function sqlLiteral(value) {
	return `'${String(value).replaceAll("'", "''")}'`;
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

function defaultExecNodeSsh(nodeConfig, remoteArgv, { timeoutMs = 120_000, env = process.env, input = null } = {}) {
	const args = [...buildSshArgs(nodeConfig, env), "--", remoteArgv.map(quoteRemoteArg).join(" ")];
	if (input !== null) {
		return new Promise((resolvePromise, rejectPromise) => {
			const child = spawn("ssh", args, { stdio: ["pipe", "pipe", "pipe"] });
			let out = "";
			let err = "";
			const timer = setTimeout(() => {
				child.kill("SIGKILL");
				rejectPromise(new Error("SSH command timed out"));
			}, timeoutMs);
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
					rejectPromise(new Error(redactSensitiveOutput(err.trim() || `ssh exited ${code}`)));
					return;
				}
				resolvePromise({ stdout: out, stderr: err });
			});
			child.stdin.end(input);
		});
	}
	return execFileAsync("ssh", args, { encoding: "utf8", timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
}

async function defaultExecOperatorSql(dbConfig, sqlText, { dryRun = false, env = process.env } = {}) {
	const caPath = resolveFileOrCredentialPath(dbConfig.caFile, "deploy.operatorDatabase.caFile", env);
	verifyPinnedCaFile(caPath, dbConfig.caSha256);
	const passwordPath = resolveFileOrCredentialPath(dbConfig.passwordFile, "deploy.operatorDatabase.passwordFile", env);
	const password = readFileSync(passwordPath, "utf8").trim();
	const masked = maskSqlLiteralsAndComments(sqlText);
	if (masked.includes("\\")) {
		throw new Error("Backslash commands are not allowed in operator SQL");
	}
	if (dryRun) {
		const stmts = splitMaskedStatements(masked);
		if (stmts.length < 2 || !/^begin\b/i.test(stmts[0]) || !/^rollback$/i.test(stmts[stmts.length - 1])) {
			throw new Error("Dry-run SQL must begin with BEGIN; and end with ROLLBACK;");
		}
		for (const stmt of stmts.slice(1, -1)) {
			if (TX_STMT_START_PATTERN.test(stmt) || FORBIDDEN_MIGRATION_TX_PATTERN.test(stmt)) {
				throw new Error("Dry-run SQL must not contain inner transaction-control statements");
			}
		}
	}
	const conn = [
		`host=${libpqQuote(dbConfig.host)}`,
		`port=${libpqQuote(dbConfig.port)}`,
		`dbname=${libpqQuote(dbConfig.database)}`,
		`user=${libpqQuote(dbConfig.user)}`,
		"sslmode=verify-full",
		`sslrootcert=${libpqQuote(caPath)}`,
		"gssencmode=disable",
		"connect_timeout=15",
		"application_name=qorpera-ops-deploy",
		`options=${libpqQuote("-c standard_conforming_strings=on")}`,
	].join(" ");
	const cleanEnv = {};
	for (const [key, value] of Object.entries(env)) {
		if (!key.startsWith("PG")) cleanEnv[key] = value;
	}
	cleanEnv.PGPASSWORD = password;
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
				`--dbname=${conn}`,
				"--command",
				sqlText,
			],
			{ env: cleanEnv, stdio: ["ignore", "pipe", "pipe"] },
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
	});
}

export function validateMigrationSql(filePath, sqlText) {
	if (!MIGRATION_PATH_PATTERN.test(filePath)) throw new Error(`Invalid migration path: ${filePath}`);
	if (typeof sqlText !== "string" || sqlText.includes("\0")) throw new Error(`Invalid SQL text in ${filePath}`);
	const masked = maskSqlLiteralsAndComments(sqlText);
	if (masked.includes("\\")) {
		throw new Error(`Backslash commands are not allowed in migration ${filePath}`);
	}
	let startIdx = 0;
	let endIdx = sqlText.length;
	const leadBegin = /^\s*begin\s*;/i.exec(masked);
	if (leadBegin) startIdx = leadBegin[0].length;
	const tailCommit = /\bcommit\s*;\s*$/i.exec(masked.slice(startIdx));
	if (tailCommit) endIdx = startIdx + tailCommit.index;
	const innerMasked = masked.slice(startIdx, endIdx);
	for (const stmt of splitMaskedStatements(innerMasked)) {
		const startMatch = TX_STMT_START_PATTERN.exec(stmt);
		if (startMatch) {
			throw new Error(
				`Transaction-control statement (${startMatch[1].toUpperCase()}) is not allowed inside migration ${filePath}`,
			);
		}
		const txMatch = FORBIDDEN_MIGRATION_TX_PATTERN.exec(stmt);
		if (txMatch) {
			throw new Error(
				`Transaction-control statement (${txMatch[1].toUpperCase()}) is not allowed inside migration ${filePath}`,
			);
		}
	}
	return sqlText.slice(startIdx, endIdx).trim();
}

export function buildMigrationBodySql(filePath, sqlText) {
	const match = MIGRATION_PATH_PATTERN.exec(filePath);
	if (!match) throw new Error(`Invalid migration path: ${filePath}`);
	const [, version, name] = match;
	const stripped = validateMigrationSql(filePath, sqlText);
	let tag = `$ops_${randomBytes(6).toString("hex")}$`;
	while (sqlText.includes(tag)) tag = `$ops_${randomBytes(6).toString("hex")}$`;
	return [
		`do $guard_${version}$ begin if exists (select 1 from supabase_migrations.schema_migrations where version = ${sqlLiteral(version)}) then raise exception '${version}_${name}.sql is already recorded'; end if; end $guard_${version}$;`,
		stripped.endsWith(";") ? stripped : `${stripped};`,
		`insert into supabase_migrations.schema_migrations(version,name,statements) values (${sqlLiteral(version)},${sqlLiteral(name)},array[${tag}${sqlText}${tag}]);`,
		`select jsonb_build_object('migration',${sqlLiteral(`${version}_${name}.sql`)},'applied',true) as roll_migration;`,
	].join("\n");
}

export function buildTransactionSql(bodies, { dryRun = false } = {}) {
	const joined = Array.isArray(bodies) ? bodies.join("\n") : String(bodies);
	return [
		"begin;",
		"set local lock_timeout = '5s';",
		"set local statement_timeout = '120s';",
		joined,
		dryRun ? "rollback;" : "commit;",
		"",
	].join("\n");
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

async function gitShowBuffer(repoMirrorDir, commitSha, relPath) {
	const { stdout } = await execFileAsync(
		"git",
		["-C", repoMirrorDir, "show", "--end-of-options", `${commitSha}:${relPath}`],
		{ encoding: "buffer", maxBuffer: 64 * 1024 * 1024, timeout: 30_000 },
	);
	return stdout;
}

async function gitPathExists(repoMirrorDir, commitSha, relPath) {
	try {
		await execFileAsync("git", ["-C", repoMirrorDir, "cat-file", "-e", `${commitSha}:${relPath}`], { timeout: 10_000 });
		return true;
	} catch {
		return false;
	}
}

async function gitArchivePathsBuffer(repoMirrorDir, commitSha, relPaths) {
	const { stdout } = await execFileAsync(
		"git",
		["-C", repoMirrorDir, "archive", "--format=tar", commitSha, "--", ...relPaths],
		{ encoding: "buffer", maxBuffer: 64 * 1024 * 1024, timeout: 60_000 },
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

async function defaultSyncEdgeFunctions(ef, { repoMirrorDir, commitSha, names, env, execNodeSsh }) {
	if (!repoMirrorDir) throw new Error("repoMirrorDir is required to sync edge functions");
	if (!Array.isArray(names) || names.length === 0) {
		throw new Error("At least one edge function name is required");
	}
	const relPaths = [];
	for (const name of names) {
		const relPath = `supabase/functions/${name}`;
		if (!(await gitPathExists(repoMirrorDir, commitSha, relPath))) {
			throw new Error(`Edge function ${relPath} not found at ${commitSha}`);
		}
		relPaths.push(relPath);
	}
	const archiveBuf = await gitArchivePathsBuffer(repoMirrorDir, commitSha, relPaths);
	if (!archiveBuf || archiveBuf.length === 0) {
		throw new Error(`Failed to archive edge functions at ${commitSha}`);
	}
	const nonce = randomBytes(4).toString("hex");
	const stageRoot = join(ef.functionsDir, `.ops-stage-${nonce}`);
	const backupRoot = join(ef.functionsDir, `.ops-backup-${nonce}`);
	const quotedNames = names.map(quoteRemoteArg).join(" ");
	const remoteScript = [
		"set -euo pipefail",
		`functions_dir=${quoteRemoteArg(ef.functionsDir)}`,
		`stage_root=${quoteRemoteArg(stageRoot)}`,
		`backup_root=${quoteRemoteArg(backupRoot)}`,
		"committed=0",
		"touched=()",
		'cleanup() { if [ "$committed" -eq 0 ] && [ "${#touched[@]}" -gt 0 ]; then for n in "${touched[@]}"; do rm -rf "$functions_dir/$n" || true; if [ -e "$backup_root/$n" ]; then mv "$backup_root/$n" "$functions_dir/$n" || true; fi; done; fi; rm -rf "$stage_root" "$backup_root"; }',
		"trap cleanup EXIT",
		'rm -rf "$stage_root" "$backup_root"',
		'mkdir -p "$functions_dir" "$stage_root" "$backup_root"',
		'tar -xf - --strip-components=2 -C "$stage_root"',
		`for n in ${quotedNames}; do test -d "$stage_root/$n"; done`,
		`for n in ${quotedNames}; do if [ -e "$functions_dir/$n" ]; then mv "$functions_dir/$n" "$backup_root/$n"; touched+=("$n"); mv "$stage_root/$n" "$functions_dir/$n"; else mv "$stage_root/$n" "$functions_dir/$n"; touched+=("$n"); fi; done`,
		"committed=1",
	].join("\n");
	await execNodeSsh(ef, ["sudo", "-n", "bash", "-c", remoteScript], { env, input: archiveBuf, timeoutMs: 120_000 });
}

async function uploadAndStageSignedRelease({ node, releaseSpec, releaseKeyFile, stageDir, workDir, env, execNodeSsh }) {
	const keyPath = resolveFileOrCredentialPath(releaseKeyFile, "deploy.releaseKeyFile", env);
	const privateKeyPem = readFileSync(keyPath, "utf8");
	const localOut = join(workDir, `signed-rev-${releaseSpec.revision}-${randomBytes(4).toString("hex")}`);
	try {
		const signed = buildSignedNodeRelease(releaseSpec, privateKeyPem, localOut);
		const { stdout: tarBuf } = await execFileAsync("tar", ["-cf", "-", "-C", localOut, "."], {
			encoding: "buffer",
			maxBuffer: 64 * 1024 * 1024,
			timeout: 60_000,
		});
		const remotePrep = [
			"set -euo pipefail",
			`rm -rf ${quoteRemoteArg(stageDir)}`,
			`mkdir -p ${quoteRemoteArg(stageDir)}`,
			`tar -xf - -C ${quoteRemoteArg(stageDir)}`,
		].join("; ");
		await execNodeSsh(node, ["bash", "-c", remotePrep], { env, input: tarBuf, timeoutMs: 120_000 });
		const res = await execNodeSsh(node, ["sudo", "-n", "/usr/bin/node", node.nodeAgentBin, "stage", stageDir], { env });
		return `${node.name}: signed(${signed.releaseSha256.slice(0, 12)}) ${res.stdout.trim()}`;
	} finally {
		rmSync(localOut, { recursive: true, force: true });
	}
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
		const releaseSpec = validateReleaseSpecInput(body.releaseSpec, {
			expectedRevision: nodeReleaseRevision,
			expectedCommit: commitSha,
		});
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
			releaseSpec,
		};
	}

	if (kind === "node-release") {
		const revision = Number(body.revision);
		if (!Number.isSafeInteger(revision) || revision < 1) throw new Error("revision must be a positive integer");
		const nodes = Array.isArray(body.nodes) && body.nodes.length ? body.nodes : [...deployCfg.nodeOrder];
		for (const n of nodes) {
			if (!config.nodes[n]) throw new Error(`Unknown node in nodes: ${n}`);
		}
		const deferRoles = Array.isArray(body.deferRoles) ? [...new Set(body.deferRoles)] : [];
		for (const r of deferRoles) {
			if (typeof r !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(r)) throw new Error(`Invalid role: ${r}`);
		}
		const releaseSpec = validateReleaseSpecInput(body.releaseSpec, {
			expectedRevision: revision,
			expectedCommit: commitSha,
		});
		return { kind, reason, commitSha, revision, nodes, deferRoles, releaseSpec };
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
		return ["sync-edge-functions", "restart-edge-runtime"];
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
	#stopping = false;
	#sleepWake = null;
	#subscribers = new Map();

	constructor(config, store, { env = process.env, ports = {} } = {}) {
		this.#config = config;
		this.#store = store;
		this.#env = env;
		this.#ports = {
			execOperatorSql: ports.execOperatorSql ?? defaultExecOperatorSql,
			execNodeSsh: ports.execNodeSsh ?? defaultExecNodeSsh,
			stageNodeRelease: ports.stageNodeRelease ?? null,
			syncEdgeFunctions: ports.syncEdgeFunctions ?? null,
			sendWebhook: ports.sendWebhook ?? null,
			sleep: ports.sleep ?? null,
			fetchImpl: ports.fetchImpl ?? fetch,
		};
		this.#reconcileInterrupted();
	}

	#reconcileInterrupted() {
		const nowIso = new Date().toISOString();
		for (const record of this.#store.listDeploys(200)) {
			if (record.status === "running") {
				record.status = "paused_on_error";
				record.failedStep = record.currentStep ?? record.plan?.steps?.[0] ?? null;
				record.error = "Gateway restarted while step was in progress; inspect state before resuming or rolling back";
				record.finishedAt = nowIso;
				this.#store.saveDeploy(record);
				try {
					appendFileSync(this.#store.deployLogPath(record.id), "== gateway restarted; deploy paused_on_error\n", "utf8");
				} catch {}
			} else if (record.status === "rolling_back") {
				record.status = "rollback_failed";
				record.error = "Gateway restarted during rollback; inspect state before retrying";
				record.finishedAt = nowIso;
				this.#store.saveDeploy(record);
				try {
					appendFileSync(this.#store.deployLogPath(record.id), "== gateway restarted; rollback marked failed\n", "utf8");
				} catch {}
			}
		}
	}

	#interruptibleSleep(ms) {
		if (this.#ports.sleep) return this.#ports.sleep(ms);
		return new Promise((resolvePromise) => {
			const timer = setTimeout(() => {
				this.#sleepWake = null;
				resolvePromise();
			}, ms);
			this.#sleepWake = () => {
				clearTimeout(timer);
				this.#sleepWake = null;
				resolvePromise();
			};
		});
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
				const bodySql = buildMigrationBodySql(migFile, sql);
				const outName = `10-migration-${basename(migFile)}`;
				writeFileSync(join(packetsDir, outName), bodySql, { mode: 0o600 });
				packetChecksums[outName] = sha256Hex(bodySql);
			}
			if (enriched.kind === "runtime-roll") {
				const actSql = await gitShowFile(this.#config.repoMirrorDir, enriched.commitSha, enriched.activationMigration);
				const actBody = buildMigrationBodySql(enriched.activationMigration, actSql);
				writeFileSync(join(packetsDir, "40-activation.sql"), actBody, { mode: 0o600 });
				packetChecksums["40-activation.sql"] = sha256Hex(actBody);
			}
		}

		const requestedEdgeFunctions = enriched.edgeFunctions ?? enriched.functions ?? [];
		if (requestedEdgeFunctions.length > 0 && this.#config.repoMirrorDir) {
			for (const fn of requestedEdgeFunctions) {
				if (!(await gitPathExists(this.#config.repoMirrorDir, enriched.commitSha, `supabase/functions/${fn}`))) {
					throw new Error(`Edge function supabase/functions/${fn} not found at ${enriched.commitSha}`);
				}
			}
		}

		const releaseFileDigests = {};
		if (enriched.releaseSpec) {
			if (!this.#config.repoMirrorDir) {
				throw new Error("repoMirrorDir is required to materialize releaseSpec files from commitSha");
			}
			const releaseFilesDir = join(packetsDir, "release-files");
			mkdirSync(releaseFilesDir, { recursive: true, mode: 0o700 });
			for (const [name, repoPath] of Object.entries(enriched.releaseSpec.files)) {
				const content = await gitShowBuffer(this.#config.repoMirrorDir, enriched.commitSha, repoPath);
				writeFileSync(join(releaseFilesDir, name), content, { mode: 0o600 });
				releaseFileDigests[name] = { repoPath, sha256: sha256Hex(content), bytes: content.length };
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
			deferRoles: enriched.deferRoles ?? [],
			releaseSpec: enriched.releaseSpec ?? null,
			releaseFileDigests,
			edgeFunctions: enriched.edgeFunctions ?? enriched.functions ?? [],
			service: enriched.service ?? null,
			unit: enriched.unit ?? null,
			nodes: enriched.nodes ?? [],
			steps,
			packetChecksums,
		};
		const planSha256 = sha256Hex(JSON.stringify(planBasis));

		const rehearsal = {
			ran: false,
			ok: true,
			detail:
				enriched.kind === "sql-only" || enriched.kind === "runtime-roll"
					? `${enriched.migrations.length} migration(s) statically validated; live rollback rehearsal runs after owner approval`
					: "no SQL rehearsal required",
		};

		const nowIso = new Date().toISOString();
		const record = {
			id: deployId,
			schema: "qorpera.ops-deploy/v1",
			status: "awaiting_approval",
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
			error: null,
		};
		this.#store.saveDeploy(record);
		writeFileSync(
			this.#store.deployLogPath(deployId),
			`== proposed ${deployId} (${enriched.kind}) plan=${planSha256.slice(0, 12)}\n`,
			{ encoding: "utf8", mode: 0o600 },
		);
		return record;
	}

	async rehearse(deployId, actor) {
		const record = this.#store.getDeploy(deployId);
		if (!record) throw Object.assign(new Error(`Unknown deploy: ${deployId}`), { statusCode: 404 });
		if (record.status !== "awaiting_approval" && record.status !== "rehearsal_failed") {
			throw Object.assign(new Error(`Cannot rehearse deploy in status '${record.status}'`), { statusCode: 409 });
		}
		const db = this.#config.deploy?.operatorDatabase;
		if (!db) throw Object.assign(new Error("deploy.operatorDatabase is not configured"), { statusCode: 503 });
		const packetsDir = this.#store.deployPacketsDir(deployId);
		const migFiles = readdirSync(packetsDir)
			.filter((name) => name.startsWith("10-migration-"))
			.sort();
		if (migFiles.length === 0) {
			return record;
		}
		const combinedSql = buildTransactionSql(
			migFiles.map((name) => readFileSync(join(packetsDir, name), "utf8")),
			{ dryRun: true },
		);
		try {
			await this.#ports.execOperatorSql(db, combinedSql, { dryRun: true, env: this.#env });
			record.rehearsal = { ran: true, ok: true, detail: `${migFiles.length} migration(s) rehearsed cleanly (rolled back)` };
			record.status = "awaiting_approval";
			record.error = null;
			this.#appendLog(deployId, `== owner rehearsal by ${actor.kind}:${actor.id}: ok\n`);
		} catch (error) {
			const msg = redactSensitiveOutput(error.message);
			record.rehearsal = { ran: true, ok: false, detail: msg };
			record.status = "rehearsal_failed";
			record.error = msg;
			this.#appendLog(deployId, `== owner rehearsal by ${actor.kind}:${actor.id}: FAILED (${msg})\n`);
		}
		this.#store.saveDeploy(record);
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
		if (record.plan.kind !== "runtime-roll" && record.plan.kind !== "node-release") {
			throw Object.assign(
				new Error(
					`Automatic rollback is not supported for '${record.plan.kind}' deploys; propose a forward fix or previous commit instead`,
				),
				{ statusCode: 501 },
			);
		}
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
			const sql = buildTransactionSql("select count(*) as active_nodes from public.qorpera_runtime_nodes where enabled;", {
				dryRun: true,
			});
			const res = await this.#ports.execOperatorSql(db, sql, { dryRun: true, env: this.#env });
			return res.stdout || "preflight ok";
		}

		if (stepName === "rehearse-migrations") {
			if (!db) throw new Error("deploy.operatorDatabase is required");
			const migFiles = readdirSync(packetsDir)
				.filter((name) => name.startsWith("10-migration-"))
				.sort();
			if (migFiles.length === 0) return "no migrations to rehearse";
			const combined = buildTransactionSql(
				migFiles.map((name) => readFileSync(join(packetsDir, name), "utf8")),
				{ dryRun: true },
			);
			const res = await this.#ports.execOperatorSql(db, combined, { dryRun: true, env: this.#env });
			return res.stdout || `rehearsed ${migFiles.length} migration(s)`;
		}

		if (stepName.startsWith("apply-migration:")) {
			if (!db) throw new Error("deploy.operatorDatabase is required");
			const fileName = stepName.slice("apply-migration:".length);
			const bodySql = readFileSync(join(packetsDir, `10-migration-${fileName}`), "utf8");
			await this.#ports.execOperatorSql(db, buildTransactionSql(bodySql, { dryRun: true }), { dryRun: true, env: this.#env });
			const res = await this.#ports.execOperatorSql(db, buildTransactionSql(bodySql, { dryRun: false }), {
				dryRun: false,
				env: this.#env,
			});
			return res.stdout || `applied ${fileName}`;
		}

		if (stepName === "post-verify") {
			if (!db) throw new Error("deploy.operatorDatabase is required");
			const sql = buildTransactionSql("select version from supabase_migrations.schema_migrations order by version desc limit 5;", {
				dryRun: true,
			});
			const res = await this.#ports.execOperatorSql(db, sql, { dryRun: true, env: this.#env });
			return res.stdout || "verified";
		}

		if (stepName === "stage-nodes" || stepName.startsWith("stage-")) {
			const targets = stepName === "stage-nodes" ? [plan.nodeA, plan.nodeB] : [stepName.slice("stage-".length)];
			const outputs = [];
			for (const nodeName of targets) {
				const node = this.#config.nodes[nodeName];
				if (this.#ports.stageNodeRelease) {
					outputs.push(
						await this.#ports.stageNodeRelease({
							node,
							revision: plan.nodeReleaseRevision,
							commitSha: plan.commitSha,
							releaseSpec: plan.releaseSpec,
						}),
					);
				} else if (plan.releaseSpec) {
					if (!deployCfg.releaseKeyFile) {
						throw new Error("deploy.releaseKeyFile is required to sign releaseSpec");
					}
					const releaseFilesDir = join(packetsDir, "release-files");
					const verifiedFiles = {};
					for (const [name, digestInfo] of Object.entries(plan.releaseFileDigests ?? {})) {
						const storedPath = join(releaseFilesDir, name);
						const content = readFileSync(storedPath);
						if (!safeHexEqual(sha256Hex(content), digestInfo.sha256)) {
							throw new Error(`Staged release file digest mismatch for ${name}`);
						}
						verifiedFiles[name] = storedPath;
					}
					const localReleaseSpec = { ...plan.releaseSpec, files: verifiedFiles };
					const stageDir = `/var/lib/qorpera-node-agent/staging/rev-${plan.nodeReleaseRevision}`;
					const workDir = deployCfg.workDir ?? join(this.#config.stateDir, "deploy-work");
					mkdirSync(workDir, { recursive: true, mode: 0o700 });
					outputs.push(
						await uploadAndStageSignedRelease({
							node,
							releaseSpec: localReleaseSpec,
							releaseKeyFile: deployCfg.releaseKeyFile,
							stageDir,
							workDir,
							env: this.#env,
							execNodeSsh: this.#ports.execNodeSsh,
						}),
					);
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
			const sql = `begin; select set_config('request.jwt.claims','{"role":"service_role"}',true); select public.qorpera_declare_runtime_node_bundle(${sqlLiteral(nodeId)}::uuid, ${sqlLiteral(plan.fromSha)}); commit;`;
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
			const drainSql = `begin; select set_config('request.jwt.claims','{"role":"service_role"}',true); select public.${fn}(${sqlLiteral(nodeId)}::uuid, false, (select version from public.qorpera_runtime_nodes where id = ${sqlLiteral(nodeId)}::uuid), ${sqlLiteral(plan.reason)}); commit;`;
			await this.#ports.execOperatorSql(db, drainSql, { dryRun: false, env: this.#env });

			const deadline = Date.now() + deployCfg.drainTimeoutMs;
			while (Date.now() <= deadline) {
				if (this.#stopping) throw new Error("Gateway shutting down during node drain; resume after restart");
				const statusSql = `begin transaction read only; select set_config('request.jwt.claims','{"role":"service_role"}',true); select public.qorpera_runtime_node_drain_status(${sqlLiteral(nodeId)}::uuid)::text; commit;`;
				const check = await this.#ports.execOperatorSql(db, statusSql, { dryRun: false, env: this.#env });
				const parsed = JSON.parse(check.stdout.split("\n").filter(Boolean).at(-1) || "{}");
				if (parsed[gateKey] === true) {
					return `${nodeName} drained (${gateKey}=true)`;
				}
				this.#appendLog(
					record.id,
					`  waiting for ${nodeName} drain (${gateKey}=false, runs=${parsed.runs ?? "?"}, coding=${parsed.codingTurns ?? "?"})\n`,
				);
				await this.#interruptibleSleep(deployCfg.drainPollMs);
			}
			throw new Error(`Timed out waiting for ${nodeName} drain (${gateKey})`);
		}

		if (stepName.startsWith("apply-")) {
			const nodeName = stepName.slice("apply-".length);
			const node = this.#config.nodes[nodeName];
			const deferArgs = (plan.deferRoles ?? []).flatMap((role) => ["--defer", role]);
			const argv = [
				"sudo",
				"-n",
				"/usr/bin/systemd-run",
				"--wait",
				"--pipe",
				"--collect",
				"/usr/bin/node",
				node.nodeAgentBin,
				"apply",
				String(plan.nodeReleaseRevision),
				...deferArgs,
			];
			const res = await this.#ports.execNodeSsh(node, argv, { timeoutMs: 300_000, env: this.#env });
			return res.stdout.trim() || `applied rev ${plan.nodeReleaseRevision} on ${nodeName}`;
		}

		if (stepName === "switch-bundle") {
			if (!db) throw new Error("deploy.operatorDatabase is required");
			const nodeAId = deployCfg.nodeIds[plan.nodeA];
			if (!nodeAId) throw new Error(`Missing deploy.nodeIds.${plan.nodeA}`);
			const actBody = readFileSync(join(packetsDir, "40-activation.sql"), "utf8");
			const combinedSwitch = buildTransactionSql(
				[
					"select set_config('request.jwt.claims','{\"role\":\"service_role\"}',true);",
					actBody,
					`select public.qorpera_declare_runtime_node_bundle(${sqlLiteral(nodeAId)}::uuid, ${sqlLiteral(plan.toSha)});`,
					`select public.qorpera_set_runtime_node_runs(${sqlLiteral(nodeAId)}::uuid, true, (select version from public.qorpera_runtime_nodes where id = ${sqlLiteral(nodeAId)}::uuid), ${sqlLiteral(plan.reason)});`,
					...(plan.empty === "full"
						? [
								`select public.qorpera_set_runtime_node_serving(${sqlLiteral(nodeAId)}::uuid, true, (select version from public.qorpera_runtime_nodes where id = ${sqlLiteral(nodeAId)}::uuid), ${sqlLiteral(plan.reason)});`,
							]
						: []),
				],
				{ dryRun: false },
			);
			await this.#ports.execOperatorSql(db, combinedSwitch, { dryRun: false, env: this.#env });
			return `switched active bundle to v${plan.toVersion} and returned ${plan.nodeA}`;
		}

		if (stepName === "deploy-edge-functions" || stepName === "sync-edge-functions") {
			const ef = deployCfg.edgeFunctions;
			if (!ef && !this.#ports.syncEdgeFunctions) throw new Error("deploy.edgeFunctions is not configured");
			const names = [];
			if (
				this.#config.repoMirrorDir &&
				(await gitPathExists(this.#config.repoMirrorDir, plan.commitSha, "supabase/functions/_shared"))
			) {
				names.push("_shared");
			}
			for (const fn of plan.edgeFunctions) {
				if (!names.includes(fn)) names.push(fn);
			}
			if (this.#ports.syncEdgeFunctions) {
				await this.#ports.syncEdgeFunctions({ names, commitSha: plan.commitSha });
			} else {
				await defaultSyncEdgeFunctions(ef, {
					repoMirrorDir: this.#config.repoMirrorDir,
					commitSha: plan.commitSha,
					names,
					env: this.#env,
					execNodeSsh: this.#ports.execNodeSsh,
				});
			}
			return `synced edge function(s): ${names.join(", ")}`;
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
				`select public.qorpera_declare_runtime_node_bundle(${sqlLiteral(nodeId)}::uuid, ${sqlLiteral(plan.toSha)});`,
				`select public.qorpera_set_runtime_node_runs(${sqlLiteral(nodeId)}::uuid, true, (select version from public.qorpera_runtime_nodes where id = ${sqlLiteral(nodeId)}::uuid), ${sqlLiteral(plan.reason)});`,
				...(plan.empty === "full"
					? [
							`select public.qorpera_set_runtime_node_serving(${sqlLiteral(nodeId)}::uuid, true, (select version from public.qorpera_runtime_nodes where id = ${sqlLiteral(nodeId)}::uuid), ${sqlLiteral(plan.reason)});`,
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
				`select public.qorpera_declare_runtime_node_bundle(${sqlLiteral(nodeAId)}::uuid, null);`,
				`select public.qorpera_declare_runtime_node_bundle(${sqlLiteral(nodeBId)}::uuid, null);`,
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
				if (this.#stopping) {
					record.status = "paused_on_error";
					record.failedStep = stepName;
					record.error = "Gateway shutting down; resume after restart";
					record.finishedAt = new Date().toISOString();
					this.#store.saveDeploy(record);
					this.#appendLog(record.id, `== paused before step '${stepName}' due to gateway shutdown\n`);
					return;
				}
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
					this.#appendLog(
						record.id,
						`   FAILED (${stepName}): ${errMsg}\n== deploy paused_on_error; inspect receipts, then resume or rollback\n`,
					);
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
		const rollbackNodes = plan.kind === "runtime-roll" ? [plan.nodeA, plan.nodeB] : plan.nodes;
		try {
			const steps = [];
			if (plan.kind === "runtime-roll" && deployCfg.operatorDatabase) {
				steps.push({
					name: "reverse-active-bundle",
					run: async () => {
						const sql = [
							"begin;",
							"set local lock_timeout = '5s';",
							"select set_config('request.jwt.claims','{\"role\":\"service_role\"}',true);",
							`do $rb$
declare
  v_cur_sha text;
  v_target_id uuid;
begin
  select runtime_bundle_sha256 into v_cur_sha from public.qorpera_active_runtime_bundle where singleton for update;
  if v_cur_sha is null then raise exception 'active runtime bundle row missing'; end if;
  if v_cur_sha <> ${sqlLiteral(plan.toSha)} and v_cur_sha <> ${sqlLiteral(plan.fromSha)} then
    raise exception 'active runtime bundle changed unexpectedly: %', v_cur_sha;
  end if;
  select id into v_target_id from public.qorpera_runtime_bundles
    where bundle_key = 'qorpera.cloud-runtime' and version = ${plan.fromVersion} and sha256 = ${sqlLiteral(plan.fromSha)};
  if v_target_id is null then
    raise exception 'rollback target bundle v% (%) not found', ${plan.fromVersion}, ${sqlLiteral(plan.fromSha)};
  end if;
  update public.qorpera_active_runtime_bundle
    set runtime_bundle_id = v_target_id, runtime_bundle_sha256 = ${sqlLiteral(plan.fromSha)}, activated_at = statement_timestamp()
    where singleton;
end $rb$;`,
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
							lines.push(`select public.qorpera_declare_runtime_node_bundle(${sqlLiteral(id)}::uuid, null);`);
							lines.push(
								`select public.qorpera_set_runtime_node_runs(${sqlLiteral(id)}::uuid, true, (select version from public.qorpera_runtime_nodes where id = ${sqlLiteral(id)}::uuid), 'rollback');`,
							);
							if (plan.empty === "full") {
								lines.push(
									`select public.qorpera_set_runtime_node_serving(${sqlLiteral(id)}::uuid, true, (select version from public.qorpera_runtime_nodes where id = ${sqlLiteral(id)}::uuid), 'rollback');`,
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
				if (this.#stopping) throw new Error("Gateway shutting down during rollback");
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

	async shutdown() {
		this.#stopping = true;
		if (this.#sleepWake) this.#sleepWake();
		if (this.#activePromise) {
			await Promise.allSettled([this.#activePromise]);
		}
	}

	async waitForIdle() {
		if (this.#activePromise) {
			await Promise.allSettled([this.#activePromise]);
		}
	}
}
