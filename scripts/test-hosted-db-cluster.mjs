import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { buildContainerName, checkLocale, LOCALE_QUERY, POSTGRES_IMAGE, POSTGRES_LOCALE, sortMigrationNames } from "./test-hosted-db.mjs";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const MIGRATIONS = join(repositoryRoot, "supabase", "migrations");
const TESTS = join(repositoryRoot, "supabase", "tests");
const IN_CONTAINER = "/qorpera";
const PASSWORD = "qorpera-test-only";
export const PLATFORM_DEFAULTS = "platform-function-defaults.sql";
const BOOTSTRAP = [`${IN_CONTAINER}/bootstrap.sql`, `${IN_CONTAINER}/${PLATFORM_DEFAULTS}`];
export const MIGRATED = "qorpera_migrated";
export const CLUSTER_ENV = "QORPERA_HOSTED_DB_CLUSTER";
const DATABASE = /^[a-z][a-z0-9_]{0,62}$/;
const CONTAINER = /^qorpera-hosted-db-\d+-[0-9a-f]{8}$/;

const WARM = /^qorpera-hosted-db-warm-([0-9a-f]{32})-(\d{10})-([0-9a-f]{4})(-ready)?$/;
const WARM_KEEP = 10;
const WARM_MAX_AGE_SECONDS = 6 * 3600;
const WARM_UNFINISHED_SECONDS = 3600;
const WARM_FORMAT = "1";
export const WARM_IN = "/qorpera-warm";
const WARM_OUT = "/qorpera-warm-out";
// WHY: copy warm data only into an empty PGDATA so restartable containers keep their own data across restarts.
export const WARM_START = `if [ -d ${WARM_IN}/data ] && [ ! -s "$PGDATA/PG_VERSION" ]; then cp -a ${WARM_IN}/data/. "$PGDATA"/ || find "$PGDATA" -mindepth 1 -delete; fi; exec docker-entrypoint.sh postgres "$@"`;

export const FAST_POSTGRES_ARGS = [
	"-c",
	"fsync=off",
	"-c",
	"synchronous_commit=off",
	"-c",
	"full_page_writes=off",
	"-c",
	"jit=off",
	"-c",
	"shared_buffers=256MB",
	"-c",
	"work_mem=16MB",
	"-c",
	"max_wal_size=512MB",
	"-c",
	"max_locks_per_transaction=640",
	// WHY: an autovacuum between two tests can leave the statistics of an empty table, which the next test then plans on.
	"-c",
	"autovacuum=off",
];

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

const RESERVED_LABEL = "qorpera.hosted-db.reserved-mb";
const MEGABYTES = { B: 1 / 1024 / 1024, KiB: 1 / 1024, MiB: 1, GiB: 1024, TiB: 1024 * 1024 };

export function runGoesOn(container) {
	const pid = Number(/^qorpera-hosted-db-(\d+)-/.exec(container)?.[1]);
	if (!Number.isSafeInteger(pid) || pid < 1) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error.code === "EPERM";
	}
}

export function reservedStillToCome(reservations, usage, goesOn = runGoesOn) {
	const used = new Map(
		usage.split("\n").flatMap((line) => {
			const match = /^(\S+) ([\d.]+)(B|KiB|MiB|GiB|TiB) /.exec(line);
			return match ? [[match[1], Number(match[2]) * MEGABYTES[match[3]]]] : [];
		}),
	);
	return reservations
		.split("\n")
		.map((line) => line.split(" "))
		.filter(([container, reserved]) => /^\d+$/.test(reserved ?? "") && goesOn(container))
		.reduce((sum, [container, reserved]) => sum + Math.max(0, Number(reserved) - (used.get(container) ?? 0)), 0);
}

export function reservedByOtherRuns() {
	const reservations = run("docker", ["ps", "--filter", `label=${RESERVED_LABEL}`, "--format", `{{.Names}} {{.Label "${RESERVED_LABEL}"}}`]).trim();
	if (!reservations) return 0;
	const containers = reservations.split("\n").map((line) => line.split(" ")[0]);
	const usage = spawnSync("docker", ["stats", "--no-stream", "--format", "{{.Name}} {{.MemUsage}}", ...containers], { encoding: "utf8" });
	return reservedStillToCome(reservations, usage.stdout ?? "");
}

// WHY: the lock is on the directory itself, since a lock file in /tmp cannot be opened by another user of the machine,
// and the kernel lets it go when this process dies.
export function machineLock(directory = "/tmp", waitSeconds = 120) {
	return new Promise((resolveLock) => {
		const child = spawn("flock", ["--wait", String(waitSeconds), directory, "sh", "-c", "echo locked; cat"], { stdio: ["pipe", "pipe", "ignore"] });
		child.stdin.on("error", () => {});
		child.stdout.once("data", () => resolveLock(() => child.stdin.end()));
		child.on("error", () => resolveLock(() => {}));
		child.on("close", () => resolveLock(() => {}));
	});
}

export function migrationNames() {
	return sortMigrationNames(readdirSync(MIGRATIONS));
}

export function warmChain(names, read = readFileSync, admin = "postgres") {
	const builders = [
		join(TESTS, "bootstrap.sql"),
		join(TESTS, PLATFORM_DEFAULTS),
		fileURLToPath(import.meta.url),
		join(repositoryRoot, "scripts", "test-hosted-db.mjs"),
	];
	let link = sha256([WARM_FORMAT, POSTGRES_IMAGE, admin, ...builders.map((file) => sha256(read(file)))].join("\n"));
	const chain = [link.slice(0, 32)];
	for (const name of names) {
		link = sha256(`${link}\n${name}\n${sha256(read(join(MIGRATIONS, name)))}`);
		chain.push(link.slice(0, 32));
	}
	return chain;
}

export function warmVolumeName(link, nowSeconds = Math.floor(Date.now() / 1000)) {
	return `qorpera-hosted-db-warm-${link}-${String(nowSeconds).padStart(10, "0")}-${randomBytes(2).toString("hex")}`;
}

export function warmCopy(volumes, chain, nowSeconds) {
	const ready = new Set(volumes.filter((volume) => volume.endsWith("-ready")).map((volume) => volume.slice(0, -"-ready".length)));
	const applied = new Map(chain.map((link, index) => [link, index]));
	let best = null;
	for (const volume of volumes) {
		const match = WARM.exec(volume);
		if (!match || match[4] || !ready.has(volume) || !applied.has(match[1])) continue;
		if (nowSeconds - Number(match[2]) >= WARM_MAX_AGE_SECONDS) continue;
		const candidate = { applied: applied.get(match[1]), volume };
		if (!best || candidate.applied > best.applied || (candidate.applied === best.applied && volume > best.volume)) best = candidate;
	}
	return best;
}

export function warmVolumesToRemove(volumes, nowSeconds) {
	const named = volumes.map((volume) => [volume, WARM.exec(volume)]).filter(([, match]) => match);
	const ready = new Set(named.filter(([, match]) => match[4]).map(([volume]) => volume.slice(0, -"-ready".length)));
	const copies = named.filter(([, match]) => !match[4]);
	const kept = new Set(
		copies
			.filter(([volume]) => ready.has(volume))
			.sort(([left, a], [right, b]) => Number(b[2]) - Number(a[2]) || (left < right ? 1 : -1))
			.slice(0, WARM_KEEP)
			.map(([volume]) => volume),
	);
	const remove = [];
	for (const [volume, match] of copies) {
		const age = nowSeconds - Number(match[2]);
		if (ready.has(volume) && (!kept.has(volume) || age > WARM_MAX_AGE_SECONDS + WARM_UNFINISHED_SECONDS)) remove.push(`${volume}-ready`, volume);
		else if (!ready.has(volume) && age > WARM_UNFINISHED_SECONDS) remove.push(volume);
	}
	for (const volume of ready) if (!copies.some(([copy]) => copy === volume)) remove.push(`${volume}-ready`);
	return remove;
}

export function snapshotPlan(names, snapshotBefore = []) {
	const points = new Set([0, names.length]);
	for (const name of snapshotBefore) {
		const index = names.indexOf(name);
		if (index < 0) throw new Error(`Unknown migration ${name}`);
		points.add(index);
	}
	return [...points].sort((a, b) => a - b).map((applied) => ({
		applied,
		database: applied === names.length ? MIGRATED : `qorpera_snapshot_${String(applied).padStart(4, "0")}`,
	}));
}

export function warmDatabasesToDrop(present, snapshots, applied) {
	const wanted = [...snapshots.filter((snapshot) => snapshot.applied < applied).map((snapshot) => snapshot.database), MIGRATED];
	if (wanted.some((database) => !present.includes(database))) return null;
	const extra = present.filter((database) => !wanted.includes(database));
	return extra.every((database) => /^qorpera_snapshot_\d{4}$/.test(database)) ? extra : null;
}

export function warmVolumes() {
	return run("docker", ["volume", "ls", "--quiet", "--filter", "name=qorpera-hosted-db-warm-"]).split("\n").filter(Boolean);
}

function checkWarmVolume(volume) {
	const match = WARM.exec(volume);
	if (!match || match[4]) throw new Error(`Invalid warm copy volume ${volume}`);
	return volume;
}

export function newestBundleActivation(names) {
	const activations = names.filter((name) => /_runtime_bundle_activation_v\d+\.sql$/.test(name));
	const version = (name) => Number(/_v(\d+)\.sql$/.exec(name)[1]);
	return activations.sort((left, right) => version(left) - version(right)).at(-1);
}

function run(command, args, options = {}) {
	const result = spawnSync(command, args, { cwd: repositoryRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options });
	if (result.error) throw result.error;
	if (result.status !== 0) {
		const detail = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
		throw new Error(`${command} ${args.slice(0, 4).join(" ")} failed (exit ${result.status})${detail ? `:\n${detail.slice(-8000)}` : ""}`);
	}
	return result.stdout;
}

function runAsync(command, args, { input } = {}) {
	return new Promise((resolveRun, rejectRun) => {
		const child = spawn(command, args, { cwd: repositoryRoot, stdio: ["pipe", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8").on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.setEncoding("utf8").on("data", (chunk) => {
			stderr = (stderr + chunk).slice(-8000);
		});
		child.stdin.on("error", () => {});
		if (input !== undefined) child.stdin.end(input);
		else child.stdin.end();
		child.on("error", rejectRun);
		child.on("close", (code, signal) => {
			if (code === 0) resolveRun(stdout);
			else {
				const detail = [stdout, stderr].filter(Boolean).join("\n").trim();
				rejectRun(
					new Error(
						`${command} ${args.slice(0, 4).join(" ")} failed (exit ${code ?? signal})${detail ? `:\n${detail.slice(-8000)}` : ""}`,
					),
				);
			}
		});
	});
}

function checkDatabase(name) {
	if (!DATABASE.test(name)) throw new Error(`Invalid hosted database name ${name}`);
	return name;
}

export function sessionPerFile(database, files, { echo = false } = {}) {
	checkDatabase(database);
	return files
		.map((file) => {
			if (!/^[A-Za-z0-9_./-]+$/.test(file)) throw new Error(`Unsafe SQL file path ${file}`);
			return `${echo ? `\\echo Applying ${file.split("/").at(-1)}\n` : ""}\\connect ${database}\n\\i ${file}\n`;
		})
		.join("");
}

export function plannedMigrations(names, { before, skip = [] } = {}) {
	if (before !== undefined && !names.includes(before)) throw new Error(`Unknown migration ${before}`);
	for (const name of skip) if (!names.includes(name)) throw new Error(`Unknown migration ${name}`);
	const wanted = names.filter((name) => (before === undefined || name < before) && !skip.includes(name));
	let prefix = 0;
	while (prefix < wanted.length && wanted[prefix] === names[prefix]) prefix++;
	return { wanted, prefix };
}

export function bestSnapshot(snapshots, prefix) {
	return snapshots.filter((snapshot) => snapshot.applied <= prefix).sort((a, b) => b.applied - a.applied)[0];
}

export function sessionOutput(child, sql) {
	let output = "";
	let problem = "";
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		output += chunk;
	});
	child.stderr.on("data", (chunk) => {
		problem = (problem + chunk).slice(-8000);
	});
	// WHY: psql that stops on an error before it read everything is reported by its exit below.
	child.stdin.on("error", () => {});
	child.stdin.end(sql);
	return new Promise((resolveOutput, rejectOutput) => {
		child.on("error", rejectOutput);
		child.on("close", (code, signal) => {
			if (code === 0) resolveOutput(output);
			else rejectOutput(new Error(`psql failed (exit ${code ?? signal}):\n${problem.trim()}`));
		});
	});
}

const QUEUE_MARK = "== hosted-db queue:";
export const queueMark = (name) => `\\warn '${QUEUE_MARK}${name}'\n`;

export class HostedDbCluster {
	container;
	snapshots = [];
	#owned;
	#admin;

	constructor(container, snapshots, owned, admin = "postgres") {
		if (!CONTAINER.test(container)) throw new Error(`Invalid hosted database container ${container}`);
		this.container = container;
		this.snapshots = snapshots;
		this.#owned = owned;
		this.#admin = checkDatabase(admin);
	}

	static async start({ restartable = false, admin = "postgres", warm = null, keepIn = null, reservedMb = null, started = () => {} } = {}) {
		run("docker", ["info", "--format", "{{.ServerVersion}}"]);
		const container = buildContainerName(process.pid, randomBytes(4).toString("hex"));
		const postgresArgs = restartable ? ["-c", "jit=off", "-c", "work_mem=16MB"] : FAST_POSTGRES_ARGS;
		run("docker", [
			"run",
			"--detach",
			"--rm",
			"--network",
			"none",
			"--shm-size",
			"512m",
			"--name",
			container,
			...(reservedMb === null ? [] : ["--label", `${RESERVED_LABEL}=${reservedMb}`]),
			"--env",
			`POSTGRES_PASSWORD=${PASSWORD}`,
			...POSTGRES_LOCALE,
			...(admin === "postgres" ? [] : ["--env", `POSTGRES_USER=${checkDatabase(admin)}`]),
			...(restartable ? [] : ["--tmpfs", "/var/lib/postgresql/data:rw,noexec,nosuid,size=4g"]),
			...(warm ? ["--volume", `${checkWarmVolume(warm)}:${WARM_IN}:ro`] : []),
			...(keepIn ? ["--volume", `${checkWarmVolume(keepIn)}:${WARM_OUT}`] : []),
			...(warm
				? ["--entrypoint", "/bin/sh", POSTGRES_IMAGE, "-c", WARM_START, "--", ...postgresArgs]
				: [POSTGRES_IMAGE, ...postgresArgs]),
		]);
		started();
		const cluster = new HostedDbCluster(container, [], true, admin);
		try {
			await cluster.waitForPostgres();
			checkLocale(run("docker", cluster.psqlArgs(admin, ["-qAt"], admin), { input: LOCALE_QUERY }));
			if (admin !== "postgres") cluster.admin("do $$ begin if not exists (select from pg_roles where rolname = 'postgres') then create role postgres login superuser; end if; end $$;");
			run("docker", ["exec", container, "mkdir", "-p", IN_CONTAINER]);
			run("docker", ["cp", MIGRATIONS, `${container}:${IN_CONTAINER}/migrations`]);
			run("docker", ["cp", join(TESTS, "bootstrap.sql"), `${container}:${IN_CONTAINER}/bootstrap.sql`]);
			run("docker", ["cp", join(TESTS, PLATFORM_DEFAULTS), `${container}:${IN_CONTAINER}/${PLATFORM_DEFAULTS}`]);
		} catch (error) {
			cluster.stop();
			throw error;
		}
		return cluster;
	}

	static async startBuilt({ snapshotBefore = [], progress = true, keep = true, restartable = false, admin = "postgres", reservedMb = null, started } = {}) {
		const names = migrationNames();
		const chain = warmChain(names, readFileSync, admin);
		const warm = warmCopy(warmVolumes(), chain, Math.floor(Date.now() / 1000));
		if (warm) {
			const cluster = await HostedDbCluster.start({ warm: warm.volume, restartable, admin, reservedMb, started });
			let drop = null;
			try {
				const present = cluster.psql(admin, "select datname from pg_database where datname like 'qorpera\\_%';", ["-qAt"]);
				drop = warmDatabasesToDrop(present.split("\n").filter(Boolean), snapshotPlan(names, snapshotBefore), warm.applied);
				if (drop) {
					if (drop.length) cluster.admin(drop.map((database) => `drop database ${checkDatabase(database)};`).join("\n"));
					cluster.build({ snapshotBefore, progress, from: warm.applied });
				}
			} catch (error) {
				cluster.stop();
				throw error;
			}
			if (drop) return { cluster, copied: warm.applied };
			cluster.stop();
			process.stdout.write(`The warm copy ${warm.volume} does not hold the databases a build leaves; replaying every migration\n`);
		}
		const out = keep ? warmVolumeName(chain.at(-1)) : null;
		const cluster = await HostedDbCluster.start({ keepIn: out, restartable, admin, reservedMb, started });
		try {
			cluster.build({ snapshotBefore, progress });
		} catch (error) {
			cluster.stop();
			throw error;
		}
		if (out) cluster.keep(out);
		return { cluster, copied: 0 };
	}

	keep(volume) {
		const started = Date.now();
		try {
			run("docker", ["exec", this.container, "sh", "-c", `mkdir ${WARM_OUT}/data && chown postgres:postgres ${WARM_OUT}/data`]);
			run("docker", [
				"exec",
				"--user",
				"postgres",
				this.container,
				"pg_basebackup",
				"--host",
				"/var/run/postgresql",
				"--username",
				"postgres",
				"--pgdata",
				`${WARM_OUT}/data`,
				"--checkpoint",
				"fast",
				"--no-manifest",
			]);
			run("docker", ["volume", "create", `${checkWarmVolume(volume)}-ready`]);
			process.stdout.write(`Kept this build for later runs in ${volume} in ${((Date.now() - started) / 1000).toFixed(1)} s\n`);
		} catch (error) {
			process.stdout.write(`Could not keep this build for later runs: ${error.message}\n`);
		}
		for (const old of warmVolumesToRemove(warmVolumes(), Math.floor(Date.now() / 1000)))
			spawnSync("docker", ["volume", "rm", old], { encoding: "utf8" });
	}

	static attach(environment = process.env) {
		const value = environment[CLUSTER_ENV];
		if (!value) return null;
		const parsed = JSON.parse(value);
		const snapshots = parsed.snapshots.map(({ applied, database }) => {
			if (!Number.isSafeInteger(applied) || applied < 0) throw new Error("Invalid hosted database snapshot");
			return { applied, database: checkDatabase(database) };
		});
		return new HostedDbCluster(parsed.container, snapshots, false);
	}

	environment() {
		return { [CLUSTER_ENV]: JSON.stringify({ container: this.container, snapshots: this.snapshots }) };
	}

	async waitForPostgres() {
		// WHY: the entrypoint init server listens on Unix socket only and restarts once, so two consecutive TCP checks prove final readiness.
		let ready = 0;
		for (let attempt = 0; attempt < 120 && ready < 2; attempt++) {
			const probe = spawnSync("docker", ["exec", this.container, "pg_isready", "-h", "127.0.0.1", "-U", this.#admin], {
				encoding: "utf8",
				timeout: 5000,
			});
			ready = probe.status === 0 ? ready + 1 : 0;
			if (ready < 2) await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
		}
		if (ready < 2) throw new Error("Disposable PostgreSQL did not become ready within 30 seconds");
	}

	psqlArgs(database, options = [], user = "postgres") {
		return [
			"exec",
			"-i",
			this.container,
			"psql",
			"-X",
			...options,
			"-U",
			checkDatabase(user),
			"-d",
			checkDatabase(database),
			"-v",
			"ON_ERROR_STOP=1",
		];
	}

	psql(database, sql, options = []) {
		return run("docker", this.psqlArgs(database, options), { input: sql });
	}

	psqlInBackground(database, sql, options = []) {
		return sessionOutput(this.spawnPsql(database, options), sql);
	}
	admin(sql) {
		return run("docker", this.psqlArgs(this.#admin, [], this.#admin), { input: sql });
	}

	adminAsync(sql) {
		return runAsync("docker", this.psqlArgs(this.#admin, [], this.#admin), { input: sql });
	}

	script(database, text, { progress = false } = {}) {
		const result = spawnSync("docker", this.psqlArgs(database, ["-q"]), {
			cwd: repositoryRoot,
			input: `\\o /dev/null\n${text}`,
			stdio: ["pipe", progress ? "inherit" : "pipe", "pipe"],
			maxBuffer: 256 * 1024 * 1024,
		});
		if (result.error) throw result.error;
		if (result.status !== 0)
			throw new Error(`psql on ${database} failed (exit ${result.status}):\n${result.stderr.toString().slice(-8000)}`);
	}

	scriptInBackground(database, text, { progress = false } = {}) {
		const child = spawn("docker", this.psqlArgs(database, ["-q"]), {
			cwd: repositoryRoot,
			stdio: ["pipe", progress ? "inherit" : "ignore", "pipe"],
		});
		let stderr = "";
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk) => {
			stderr = (stderr + chunk).slice(-8000);
		});
		child.stdin.on("error", () => {});
		child.stdin.end(`\\o /dev/null\n${text}`);
		return new Promise((resolveScript, rejectScript) => {
			child.on("error", rejectScript);
			child.on("close", (code, signal) => {
				if (code === 0) resolveScript();
				else rejectScript(new Error(`psql on ${database} failed (exit ${code ?? signal}):\n${stderr}`));
			});
		});
	}

	queueInBackground(database, next, onTest) {
		const child = spawn("docker", this.psqlArgs(database, ["-q"]), { cwd: repositoryRoot, stdio: ["pipe", "inherit", "pipe"] });
		let stderr = "";
		const feed = () => {
			const text = next();
			if (text === null) child.stdin.end();
			else child.stdin.write(`${text}${queueMark("")}`);
		};
		child.stdin.on("error", () => {});
		createInterface({ input: child.stderr }).on("line", (line) => {
			if (!line.startsWith(QUEUE_MARK)) {
				stderr = `${stderr}${line}\n`.slice(-8000);
				return;
			}
			onTest(line.slice(QUEUE_MARK.length) || null);
			if (line === QUEUE_MARK) feed();
		});
		child.stdin.write("\\o /dev/null\n");
		feed();
		return new Promise((resolveQueue, rejectQueue) => {
			child.on("error", rejectQueue);
			child.on("close", (code, signal) => {
				if (code === 0) resolveQueue();
				else rejectQueue(new Error(`psql on ${database} failed (exit ${code ?? signal}):\n${stderr}`));
			});
		});
	}

	migrate(database, names) {
		if (names.length === 0) return;
		this.script(database, sessionPerFile(database, names.map((name) => `${IN_CONTAINER}/migrations/${name}`)));
	}

	async migrateAsync(database, names) {
		if (names.length === 0) return;
		await this.scriptInBackground(database, sessionPerFile(database, names.map((name) => `${IN_CONTAINER}/migrations/${name}`)));
	}

	build({ snapshotBefore = [], progress = true, from = 0 } = {}) {
		const names = migrationNames();
		const home = this.#admin;
		if (names.length === 0) throw new Error("No hosted database migrations were found");
		const snapshots = snapshotPlan(names, snapshotBefore);
		const snapshotAt = (applied) => {
			const snapshot = snapshots.find((candidate) => candidate.applied === applied);
			return snapshot && snapshot.database !== MIGRATED
				? `\\connect ${home}\ncreate database ${snapshot.database} template ${MIGRATED};\n`
				: "";
		};
		let text = from === 0 ? `\\connect ${home}\ncreate database ${MIGRATED};\n${sessionPerFile(MIGRATED, BOOTSTRAP)}` : "";
		names.forEach((name, index) => {
			if (index < from) return;
			text += snapshotAt(index);
			text += sessionPerFile(MIGRATED, [`${IN_CONTAINER}/migrations/${name}`], { echo: progress });
		});
		text += `\\connect ${home}\n`;
		this.script(home, text, { progress });
		this.snapshots = snapshots;
		return names.length;
	}

	#createSql(name, template = null) {
		const grant = this.#admin === "postgres" ? "" : `\ngrant all on database ${name} to postgres;`;
		const createStmt = template ? `create database ${name} template ${template};` : `create database ${name};`;
		return `drop database if exists ${name} with (force);\n${createStmt}${grant}\n`;
	}

	create(name, { before, skip, empty = false } = {}) {
		checkDatabase(name);
		if (empty) {
			this.admin(`drop database if exists ${name} with (force);\ncreate database ${name} template template1;\n`);
			return { copied: 0, replayed: 0 };
		}
		const names = migrationNames();
		const { wanted, prefix } = plannedMigrations(names, { before, skip });
		const snapshot = bestSnapshot(this.snapshots, prefix);
		if (snapshot) {
			this.admin(this.#createSql(name, snapshot.database));
			this.migrate(name, wanted.slice(snapshot.applied));
			return { copied: snapshot.applied, replayed: wanted.length - snapshot.applied };
		}
		this.admin(this.#createSql(name));
		this.script(name, sessionPerFile(name, BOOTSTRAP));
		this.migrate(name, wanted);
		return { copied: 0, replayed: wanted.length };
	}

	async createAsync(name, { before, skip, empty = false } = {}) {
		checkDatabase(name);
		if (empty) {
			await this.adminAsync(`drop database if exists ${name} with (force);\ncreate database ${name} template template1;\n`);
			return { copied: 0, replayed: 0 };
		}
		const names = migrationNames();
		const { wanted, prefix } = plannedMigrations(names, { before, skip });
		const snapshot = bestSnapshot(this.snapshots, prefix);
		if (snapshot) {
			await this.adminAsync(this.#createSql(name, snapshot.database));
			await this.migrateAsync(name, wanted.slice(snapshot.applied));
			return { copied: snapshot.applied, replayed: wanted.length - snapshot.applied };
		}
		await this.adminAsync(this.#createSql(name));
		await this.scriptInBackground(name, sessionPerFile(name, BOOTSTRAP));
		await this.migrateAsync(name, wanted);
		return { copied: 0, replayed: wanted.length };
	}

	async createManyAsync(databases) {
		if (databases.length === 0) return;
		for (const name of databases) checkDatabase(name);
		const names = migrationNames();
		const snapshot = bestSnapshot(this.snapshots, names.length);
		if (snapshot && snapshot.applied === names.length) {
			const sql = databases.map((name) => this.#createSql(name, snapshot.database)).join("");
			await this.adminAsync(sql);
			return;
		}
		for (const name of databases) await this.createAsync(name);
	}

	drop(name) {
		this.admin(`drop database if exists ${checkDatabase(name)} with (force);`);
	}

	dropAsync(name) {
		return this.adminAsync(`drop database if exists ${checkDatabase(name)} with (force);`);
	}

	copyIn(files) {
		const local = mkdtempSync(join(tmpdir(), "qorpera-hosted-db-"));
		const directory = `${IN_CONTAINER}/files-${randomBytes(4).toString("hex")}`;
		try {
			for (const [name, content] of Object.entries(files)) {
				if (!/^[A-Za-z0-9_.-]+$/.test(name)) throw new Error(`Unsafe file name ${name}`);
				writeFileSync(join(local, name), content);
			}
			run("docker", ["cp", local, `${this.container}:${directory}`]);
		} finally {
			rmSync(local, { recursive: true, force: true });
		}
		return Object.fromEntries(Object.keys(files).map((name) => [name, `${directory}/${name}`]));
	}

	stop() {
		if (this.#owned) spawnSync("docker", ["rm", "--force", "--volumes", this.container], { encoding: "utf8" });
	}

	spawnPsql(database, options = ["-qAt"]) {
		return spawn("docker", this.psqlArgs(database, options), { stdio: ["pipe", "pipe", "pipe"] });
	}
}

export async function hostedDatabase(name, { restartable = false, alterablePostgres = false, ...options } = {}) {
	const shared = restartable || alterablePostgres ? null : HostedDbCluster.attach();
	const admin = alterablePostgres ? "fixture_admin" : "postgres";
	const snapshotBefore = [...(options.before ? [options.before] : []), ...(options.skip ?? [])];
	const cluster =
		shared ??
		(options.empty
			? await HostedDbCluster.start({ restartable, admin })
			: (await HostedDbCluster.startBuilt({ snapshotBefore, progress: false, keep: alterablePostgres, restartable, admin })).cluster);
	try {
		const made = cluster.create(name, options);
		process.stdout.write(
			`Hosted database ${name}: ${made.copied} migrations copied${shared ? " from the suite's replay" : ""}, ${made.replayed} applied\n`,
		);
	} catch (error) {
		cluster.stop();
		throw error;
	}
	return {
		cluster,
		container: cluster.container,
		database: name,
		close: () => (shared ? cluster.drop(name) : cluster.stop()),
	};
}
