#!/usr/bin/env node
// Node agent (phase B of the node auto-update plan): installs a signed release in place of the running one and keeps
// exactly one earlier release to roll back to. Commands (root):
//   stage <folder>      verify release.json + release.sig and every file, then write /opt/qorpera-node/releases/<revision>
//   adopt <revision>    first release only (migration): point current and every role at it, restarting nothing
//   apply <revision>    quiet gate, swap current/previous, then per changed role: re-check quiet, point the role at the
//                       release, restart and verify it; a failed check rolls back by itself only when the release
//                       keeps the runtime bundle
//                       [--defer <role>]... leaves a role on its old release, even across a systemd restart, until
//                       `restart <role>`; a release with order "pause" must defer the node's pauseDeferredRoles
//                       [--wait <seconds>] waits for a quiet node instead of refusing at once
//   rollback [--defer <role>]...  swap back to the previous release and restart what differs
//   switch <role> <old unit>      migration: after the quiet gate, stop and disable the old unit, enable and start the
//                       role's new unit and verify it; a failed check switches back at once
//   unswitch <role> <old unit>    migration rollback: stop and disable the new unit, enable and start the old one
//   restart <role>      point the role at the current release, restart and verify it (a deferred role after resume)
//   status              JSON: current, previous, staged, each role's release, unit, process and health
//   gc                  delete releases no role, current or previous uses (staged newer ones stay), leftovers of
//                       interrupted operations, and journal records of deleted releases
// Each role runs the release its own link names: /opt/qorpera-node/roles/<role> -> ../releases/<n>.
// Mutating commands hold an flock on the root-owned /run/lock/qorpera-node-update.lock; a held lock refuses (exit 75).
// Every node interaction goes through `ports`, so the logic is tested without a node.

import { execFile, spawnSync } from "node:child_process";
import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { constants } from "node:fs";
import {
	chmod,
	chown,
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	readlink,
	rename,
	rm,
	symlink,
} from "node:fs/promises";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const RELEASE_SCHEMA = "qorpera.node-release/v1";
const NODE_SCHEMA = "qorpera.node/v1";
const ORDERS = ["code-first", "schema-first", "either", "pause"];
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ROLE = /^[a-z][a-z0-9-]{0,31}$/;
const ENV_KEY = /^[A-Z][A-Z0-9_]{0,127}$/;
const RUN_MACHINE = /^qorpera-(login-|refresh-)?[0-9a-f]{32}$/;
const REFUSAL = "QORPERA_NODE_ROLE_START_REFUSED";
const MIGRATE_HELPER = "/usr/local/libexec/qorpera-node/qorpera-node-migrate.py"; // switch compares units with it
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_SIGNATURE_BYTES = 4096;
const MAX_REVISION = 999_999_999;
const START_ATTEMPTS = 120; // 500 ms apart: a role has one minute to exec its program
const LOCK = "/run/lock/qorpera-node-update.lock";
const RELEASE_KEY_NAME = /^[0-9a-f]{16}\.pem$/;
const RELEASE_KEY_PEM = /^-----BEGIN PUBLIC KEY-----\n([A-Za-z0-9+/=\n]+)-----END PUBLIC KEY-----\n?$/;
const MAX_RELEASE_KEYS = 8;
const MAX_RELEASE_KEY_BYTES = 4096;

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const need = (ok, message) => {
	if (!ok) throw new Error(message);
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Validates a release manifest's structure. */
export function parseRelease(bytes) {
	const value = JSON.parse(bytes.toString("utf8"));
	const keys = ["schema", "revision", "previousRevision", "sourceCommit", "runtimeBundleSha256", "order", "files", "roles"];
	need(
		value && typeof value === "object" && Object.keys(value).sort().join() === [...keys].sort().join(),
		"RELEASE_FIELDS",
	);
	need(value.schema === RELEASE_SCHEMA, "RELEASE_SCHEMA");
	need(Number.isSafeInteger(value.revision) && value.revision >= 0 && value.revision <= MAX_REVISION, "RELEASE_REVISION");
	need(
		value.previousRevision === null ||
			(Number.isSafeInteger(value.previousRevision) &&
				value.previousRevision >= 0 &&
				value.previousRevision < value.revision),
		"RELEASE_PREVIOUS",
	);
	need(/^[0-9a-f]{40}$/.test(value.sourceCommit) && /^[0-9a-f]{64}$/.test(value.runtimeBundleSha256), "RELEASE_SOURCE");
	need(ORDERS.includes(value.order), "RELEASE_ORDER");
	need(Array.isArray(value.files) && value.files.length > 0, "RELEASE_FILES");
	const names = new Set();
	for (const file of value.files) {
		need(Object.keys(file).sort().join() === "bytes,name,sha256", "RELEASE_FILE_FIELDS");
		need(FILE_NAME.test(file.name) && !["release.json", "release.sig"].includes(file.name), "RELEASE_FILE_NAME");
		need(/^[0-9a-f]{64}$/.test(file.sha256) && Number.isSafeInteger(file.bytes) && file.bytes > 0, "RELEASE_FILE_DIGEST");
		need(file.bytes <= MAX_FILE_BYTES && !names.has(file.name), "RELEASE_FILE_UNIQUE");
		names.add(file.name);
	}
	need(value.roles && typeof value.roles === "object" && Object.keys(value.roles).length > 0, "RELEASE_ROLES");
	for (const [role, entry] of Object.entries(value.roles)) {
		need(ROLE.test(role) && Object.keys(entry).sort().join() === "component,env", "RELEASE_ROLE");
		need(names.has(entry.component), "RELEASE_ROLE_COMPONENT");
		need(entry.env && typeof entry.env === "object", "RELEASE_ROLE_ENV");
		for (const [key, text] of Object.entries(entry.env))
			need(ENV_KEY.test(key) && typeof text === "string" && text && !/[\0\n]/.test(text), "RELEASE_ROLE_VALUE");
	}
	return value;
}

const lstatOrNull = (path) =>
	lstat(path).catch((error) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
const ownedSafely = (info, owner) => info.uid === owner && (info.mode & 0o022) === 0;

/** One release key file, already checked by lstat: opened without following a link and without blocking, it must
 * still be that file, and hold exactly one PEM public key, Ed25519. */
async function readReleaseKey(path, before, owner, label) {
	const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	let bytes;
	try {
		const info = await handle.stat();
		need(
			info.isFile() &&
				info.dev === before.dev &&
				info.ino === before.ino &&
				ownedSafely(info, owner) &&
				info.size <= MAX_RELEASE_KEY_BYTES,
			`RELEASE_KEYS_FILE ${label}`,
		);
		bytes = await handle.readFile();
	} finally {
		await handle.close();
	}
	need(bytes.length <= MAX_RELEASE_KEY_BYTES, `RELEASE_KEYS_FILE ${label}`);
	const pem = RELEASE_KEY_PEM.exec(bytes.toString("latin1"));
	let key = null;
	try {
		if (pem)
			key = createPublicKey({
				key: Buffer.from(pem[1].replaceAll("\n", ""), "base64"),
				format: "der",
				type: "spki",
			});
	} catch {
		/* not a public key */
	}
	need(key?.asymmetricKeyType === "ed25519", `RELEASE_KEYS_TYPE ${label}`);
	return key;
}

/** The release keys a release may verify with (README.md "Release keys"): every `<key id>.pem` directly in `folder`,
 * plus the `legacy` key file while the two overlap. A key id is the first 16 hex characters of sha256 over the key's
 * SPKI DER. The folders and files must belong to `owner` and not be group- or world-writable, checked without
 * following links before anything is read. Any other entry, a bad file, more than 8 keys or no key at all refuses the
 * whole set. Returns `[{ id, key }]`, sorted by id. */
export async function readReleaseKeys({ folder, legacy, owner = 0 }) {
	const files = [];
	const folderInfo = await lstatOrNull(folder);
	if (folderInfo) {
		need(folderInfo.isDirectory() && ownedSafely(folderInfo, owner), "RELEASE_KEYS_FOLDER");
		const names = (await readdir(folder)).sort();
		need(names.length <= MAX_RELEASE_KEYS, "RELEASE_KEYS_COUNT");
		const stats = await Promise.all(names.map((name) => lstat(join(folder, name))));
		for (let i = 0; i < names.length; i++) {
			const name = names[i];
			const info = stats[i];
			need(info.isFile(), `RELEASE_KEYS_ENTRY ${name}`);
			need(ownedSafely(info, owner) && info.size <= MAX_RELEASE_KEY_BYTES, `RELEASE_KEYS_FILE ${name}`);
			need(RELEASE_KEY_NAME.test(name), `RELEASE_KEYS_NAME ${name}`);
			files.push({ path: join(folder, name), info, label: name });
		}
	}
	const legacyInfo = await lstatOrNull(legacy);
	if (legacyInfo) {
		const parent = await lstat(dirname(legacy));
		need(parent.isDirectory() && ownedSafely(parent, owner), "RELEASE_KEYS_FOLDER legacy");
		need(legacyInfo.isFile(), "RELEASE_KEYS_ENTRY legacy");
		need(ownedSafely(legacyInfo, owner) && legacyInfo.size <= MAX_RELEASE_KEY_BYTES, "RELEASE_KEYS_FILE legacy");
		files.push({ path: legacy, info: legacyInfo, label: "legacy" });
	}
	const keys = new Map();
	const settled = await Promise.allSettled(
		files.map(async ({ path, info, label }) => {
			const key = await readReleaseKey(path, info, owner, label);
			const id = sha256(key.export({ type: "spki", format: "der" })).slice(0, 16);
			need(label === "legacy" || label === `${id}.pem`, `RELEASE_KEYS_NAME ${label}`);
			return [id, key];
		}),
	);
	for (const outcome of settled) {
		if (outcome.status === "rejected") throw outcome.reason;
		const [id, key] = outcome.value;
		keys.set(id, key);
	}
	need(keys.size <= MAX_RELEASE_KEYS, "RELEASE_KEYS_COUNT");
	need(keys.size > 0, "RELEASE_KEYS_NONE");
	return [...keys.keys()].sort().map((id) => ({ id, key: keys.get(id) }));
}

async function readBoundedRegularFile(path, maxBytes, errorCode) {
	// WHY: Open untrusted release files with O_NOFOLLOW | O_NONBLOCK and a hard byte cap to block symlinks, FIFOs, and oversized payloads.
	const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const info = await handle.stat();
		need(info.isFile() && info.size <= maxBytes, errorCode);
		const chunks = [];
		let total = 0;
		const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1, maxBytes + 1)));
		for (;;) {
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
			if (bytesRead === 0) break;
			total += bytesRead;
			need(total <= maxBytes, errorCode);
			chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
		}
		return Buffer.concat(chunks, total);
	} finally {
		await handle.close();
	}
}

async function copyBoundedRegularFile(sourcePath, destinationPath, maxBytes, owner, errorCode) {
	// WHY: Stream-copy release payloads without following symlinks or blocking on FIFOs and bound bytes before writing to disk.
	const src = await open(sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	let dst = null;
	try {
		const info = await src.stat();
		need(info.isFile() && info.size <= maxBytes, errorCode);
		dst = await open(destinationPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
		const buffer = Buffer.allocUnsafe(64 * 1024);
		let total = 0;
		for (;;) {
			const { bytesRead } = await src.read(buffer, 0, buffer.length, null);
			if (bytesRead === 0) break;
			total += bytesRead;
			need(total <= maxBytes, errorCode);
			let offset = 0;
			while (offset < bytesRead) {
				const { bytesWritten } = await dst.write(buffer, offset, bytesRead - offset);
				need(bytesWritten > 0, errorCode);
				offset += bytesWritten;
			}
		}
		if (owner !== null) await dst.chown(owner, owner);
		await dst.chmod(0o444);
		await dst.sync();
	} finally {
		await src.close();
		if (dst !== null) await dst.close();
	}
}

async function runBoundedReleaseFiles(items, workerCount, work) {
	const errors = new Array(items.length);
	let next = 0;
	const workers = Math.min(workerCount, items.length);
	await Promise.all(
		Array.from({ length: workers }, async () => {
			while (next < items.length) {
				const index = next++;
				try {
					await work(items[index]);
				} catch (error) {
					errors[index] = error;
				}
			}
		}),
	);
	for (let i = 0; i < errors.length; i++) {
		if (errors[i] !== undefined) throw errors[i];
	}
}

/** Reads and verifies a release folder: the signature over release.json by one of the release keys, and every listed
 * file. `keyId` names the key that verified it. */
export async function verifyReleaseFolder(folder, keys) {
	const [manifestRes, sigRes] = await Promise.allSettled([
		readBoundedRegularFile(join(folder, "release.json"), MAX_MANIFEST_BYTES, "RELEASE_MANIFEST_UNSAFE"),
		readBoundedRegularFile(join(folder, "release.sig"), MAX_SIGNATURE_BYTES, "RELEASE_SIGNATURE_UNSAFE"),
	]);
	if (manifestRes.status === "rejected") throw manifestRes.reason;
	if (sigRes.status === "rejected") throw sigRes.reason;
	const bytes = manifestRes.value;
	const signature = Buffer.from(sigRes.value.toString("utf8").trim(), "base64");
	const keyId = keys.find(({ key }) => verify(null, bytes, key, signature))?.id;
	need(keyId, "RELEASE_SIGNATURE");
	const release = parseRelease(bytes);
	await runBoundedReleaseFiles(release.files, 4, async (file) => {
		const content = await readBoundedRegularFile(join(folder, file.name), file.bytes, `RELEASE_FILE_MISMATCH ${file.name}`);
		need(content.length === file.bytes && sha256(content) === file.sha256, `RELEASE_FILE_MISMATCH ${file.name}`);
	});
	return { release, bytes, keyId };
}

/** A role changes when its program or its release values change. */
export function roleChanged(before, after, role) {
	const digest = (release, name) => release.files.find((file) => file.name === name)?.sha256 ?? null;
	// A value like `${release}/image-provenance.json` keeps its text across releases while the file changes: compare
	// the digests of the files the role's values name, too.
	const named = (release) =>
		Object.entries(release.roles[role].env).flatMap(([key, value]) =>
			[...String(value).matchAll(/\$\{release\}\/([^\s/]+)/g)].map((match) => [key, match[1], digest(release, match[1])]),
		);
	return (
		!before?.roles[role] ||
		digest(before, before.roles[role].component) !== digest(after, after.roles[role].component) ||
		!same(before.roles[role].env, after.roles[role].env) ||
		!same(named(before), named(after))
	);
}

export function parseNodeConfig(bytes) {
	const value = JSON.parse(bytes.toString("utf8"));
	need(value.schema === NODE_SCHEMA && value.roles && typeof value.roles === "object", "NODE_CONFIG");
	for (const [role, settings] of Object.entries(value.roles)) {
		need(ROLE.test(role) && /^qorpera-[a-z0-9-]+\.service$/.test(settings.unit), `NODE_ROLE ${role}`);
		need(Array.isArray(settings.exec) && settings.exec[0]?.startsWith("/"), `NODE_ROLE_EXEC ${role}`);
		need(Array.isArray(settings.health), `NODE_ROLE_HEALTH ${role}`);
	}
	const roles = Object.keys(value.roles);
	need(
		Array.isArray(value.restartOrder) &&
			value.restartOrder.length === roles.length &&
			roles.every((role) => value.restartOrder.includes(role)),
		"NODE_RESTART_ORDER",
	);
	need(
		Array.isArray(value.pauseDeferredRoles) && value.pauseDeferredRoles.every((role) => value.roles[role]),
		"NODE_PAUSE_DEFERRED_ROLES",
	);
	return value;
}

export class NodeAgent {
	constructor({ root = "/", ports, owner = 0, now = () => new Date() }) {
		this.nodeRoot = join(root, "opt/qorpera-node");
		this.releases = join(this.nodeRoot, "releases");
		this.roles = join(this.nodeRoot, "roles");
		this.nodeConfig = join(root, "etc/qorpera-node/node.json");
		this.releaseKeys = join(root, "usr/share/qorpera/release-keys");
		this.releaseKey = join(root, "etc/qorpera-node/keys/release.pem"); // the legacy key, read until a follow-up drops it
		this.journal = join(root, "var/lib/qorpera-node-agent/journal");
		this.ports = ports;
		this.owner = owner;
		this.now = now;
	}

	async config() {
		return parseNodeConfig(await readFile(this.nodeConfig));
	}

	async readLink(path, prefix) {
		try {
			const target = await readlink(path);
			need(
				target.startsWith(prefix) && /^(0|[1-9][0-9]{0,8})$/.test(target.slice(prefix.length)),
				`NODE_LINK ${path}`,
			);
			return Number(target.slice(prefix.length));
		} catch (error) {
			if (error.code === "ENOENT") return null;
			throw error;
		}
	}

	revisionOf(link) {
		return this.readLink(join(this.nodeRoot, link), "releases/");
	}

	roleRevision(role) {
		return this.readLink(join(this.roles, role), "../releases/");
	}

	async release(revision) {
		return revision === null
			? null
			: parseRelease(await readFile(join(this.releases, String(revision), "release.json")));
	}

	/** The tests run unprivileged (`owner: null`): there the files belong to the test's own user. */
	releaseKeySet() {
		return readReleaseKeys({
			folder: this.releaseKeys,
			legacy: this.releaseKey,
			owner: this.owner ?? process.getuid(),
		});
	}

	/** An fsynced, never overwritten record; `revision` ties it to a release so gc can prune it with the release. */
	async record(kind, revision, value) {
		await mkdir(this.journal, { recursive: true, mode: 0o700 });
		const at = this.now().toISOString();
		const name = `${at.replaceAll(":", "")}-${kind}-r${revision ?? "none"}-${randomUUID()}.json`;
		const handle = await open(join(this.journal, name), "wx", 0o600);
		try {
			await handle.writeFile(`${JSON.stringify({ kind, revision, at, ...value })}\n`);
			await handle.sync();
		} finally {
			await handle.close();
		}
		await syncPath(this.journal);
	}

	async stage(source) {
		const keys = await this.releaseKeySet();
		const { release, bytes, keyId } = await verifyReleaseFolder(source, keys);
		const current = await this.revisionOf("current");
		need(release.previousRevision === current, `STAGE_PREVIOUS expected ${current} got ${release.previousRevision}`);
		const target = join(this.releases, String(release.revision));
		try {
			await lstat(target);
			const existing = await verifyReleaseFolder(target, keys);
			need(sha256(existing.bytes) === sha256(bytes), "STAGE_CONFLICT");
			// A crash between rename and chmod leaves the folder writable; the launcher refuses it until this repairs it.
			await chmod(target, 0o555);
			return { staged: release.revision, already: true };
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
		await mkdir(this.releases, { recursive: true, mode: 0o755 });
		const temporary = join(this.releases, `.stage-${release.revision}-${randomUUID()}`);
		await mkdir(temporary, { mode: 0o700 });
		try {
			const stagedFiles = [
				{ name: "release.json", maxBytes: MAX_MANIFEST_BYTES, code: "RELEASE_MANIFEST_UNSAFE" },
				{ name: "release.sig", maxBytes: MAX_SIGNATURE_BYTES, code: "RELEASE_SIGNATURE_UNSAFE" },
				...release.files.map((file) => ({
					name: file.name,
					maxBytes: file.bytes,
					code: `RELEASE_FILE_MISMATCH ${file.name}`,
				})),
			];
			await runBoundedReleaseFiles(stagedFiles, 4, async (entry) => {
				await copyBoundedRegularFile(
					join(source, entry.name),
					join(temporary, entry.name),
					entry.maxBytes,
					this.owner,
					entry.code,
				);
			});
			// The copy must be the manifest verified above, not a second one swapped into the source meanwhile.
			const copied = await verifyReleaseFolder(temporary, keys);
			need(sha256(copied.bytes) === sha256(bytes), "STAGE_SOURCE_CHANGED");
			if (this.owner !== null) await chown(temporary, this.owner, this.owner);
			await syncPath(temporary);
			await rename(temporary, target);
			await chmod(target, 0o555);
			await syncPath(target);
			await syncPath(this.releases);
		} catch (error) {
			await chmod(temporary, 0o700).catch(() => undefined);
			await rm(temporary, { recursive: true, force: true });
			throw error;
		}
		await this.record("stage", release.revision, { sourceCommit: release.sourceCommit, keyId });
		return { staged: release.revision, already: false };
	}

	/** Points `link` (relative to the node root) at releases/<revision> atomically. The agent runs as root, so the
	 * link is root-owned (chown would follow it to the release folder). */
	async point(link, revision) {
		const inRoles = link.startsWith("roles/");
		const folder = inRoles ? this.roles : this.nodeRoot;
		if (inRoles) await mkdir(this.roles, { recursive: true, mode: 0o755 });
		const temporary = join(folder, `.link-${randomUUID()}`);
		await symlink(`${inRoles ? "../" : ""}releases/${revision}`, temporary);
		await rename(temporary, join(this.nodeRoot, link));
		await syncPath(folder);
	}

	async verifiedRelease(revision) {
		const { release } = await verifyReleaseFolder(join(this.releases, String(revision)), await this.releaseKeySet());
		need(release.revision === revision, `RELEASE_FOLDER_HOLDS ${release.revision} NOT ${revision}`);
		return release;
	}

	/** True when no run or login machine runs; unlike `quiet`, it never waits or throws for a busy node. */
	async isQuiet() {
		return this.quiet(0).then(
			() => true,
			(error) => {
				if (error.message.startsWith("NODE_NOT_QUIET")) return false;
				throw error;
			},
		);
	}

	async quiet(waitSeconds) {
		need(Number.isFinite(waitSeconds) && waitSeconds >= 0, "INVALID_WAIT");
		const deadline = Date.now() + waitSeconds * 1000;
		for (;;) {
			// WHY: Treat transitional LXD states (Starting, Stopping, Restarting, etc.) as busy so updates never interrupt a booting/stopping VM.
			const busy = (await this.ports.instances())
				.filter((instance) => instance.status !== "Stopped" && instance.status !== "Error" && RUN_MACHINE.test(instance.name))
				.map((instance) => instance.name);
			if (!busy.length) return;
			const remainingMs = deadline - Date.now();
			need(remainingMs > 0, `NODE_NOT_QUIET ${busy.join(",")}`);
			this.ports.log?.(`waiting for a quiet node: ${busy.join(",")}`);
			await this.ports.sleep(Math.min(10_000, remainingMs));
		}
	}

	validDefer(config, defer) {
		const unknown = defer.filter((role) => !config.roles[role]);
		need(!unknown.length, `DEFER_UNKNOWN_ROLES ${unknown.join(",")}`);
	}

	/** Restarts one role on the release its link names, then verifies it: within a minute the unit's main process is
	 * exactly exec + that release's program (the launcher execs it after its checks), health answers, and the journal
	 * shows no launcher refusal. */
	async restartRole(config, role) {
		const settings = config.roles[role];
		const revision = await this.roleRevision(role);
		need(revision !== null, `ROLE_HAS_NO_RELEASE ${role}`);
		const release = await this.release(revision);
		const expected = [...settings.exec, join(this.releases, String(revision), release.roles[role].component)];
		const since = this.now();
		await this.ports.restart(settings.unit);
		let pid = 0;
		let command = [];
		for (let attempt = 0; attempt < START_ATTEMPTS; attempt++) {
			pid = await this.ports.mainPid(settings.unit);
			command = pid > 0 ? await this.ports.cmdline(pid).catch(() => []) : [];
			if (same(command, expected)) break;
			await this.ports.sleep(500);
		}
		need(same(command, expected), `ROLE_COMMAND ${role} ${command.join(" ")}`);
		await Promise.all(
			settings.health.map(async (url) => {
				need(await this.ports.healthy(url), `ROLE_HEALTH ${role} ${url}`);
			}),
		);
		// WHY: Filter journalctl with millisecond --since and --grep so any refusal since restart (including a failed first try before Restart=always) is caught without maxBuffer overflow.
		need(
			!(await this.ports.journalSince(settings.unit, since, { grep: REFUSAL })).includes(REFUSAL),
			`ROLE_REFUSED ${role}`,
		);
		return { role, revision, pid };
	}

	/** A role runs under its new unit once `switch` enabled it. Until every role has switched, releases do not apply:
	 * an old and a new unit enabled side by side would conflict at boot. */
	async assertSwitched(config, roles) {
		const checks = await Promise.all(
			roles.map(async (role) => ((await this.ports.isEnabled(config.roles[role].unit)) ? null : role)),
		);
		const unswitched = checks.filter((role) => role !== null);
		need(!unswitched.length, `ROLES_NOT_SWITCHED ${unswitched.join(",")}`);
	}

	/** Polls a unit until its main process runs exactly `expected`, within a minute. */
	async awaitCommand(unit, expected) {
		let command = [];
		for (let attempt = 0; attempt < START_ATTEMPTS; attempt++) {
			const pid = await this.ports.mainPid(unit);
			command = pid > 0 ? await this.ports.cmdline(pid).catch(() => []) : [];
			if (same(command, expected)) return command;
			await this.ports.sleep(500);
		}
		throw new Error(`UNIT_COMMAND ${unit} ${command.join(" ")}`);
	}

	/** Moves roles to `revision` one at a time, re-checking quiet right before each restart. */
	async moveRoles(config, roles, revision) {
		const moved = [];
		for (const role of roles) {
			await this.quiet(0);
			const from = await this.roleRevision(role);
			await this.point(`roles/${role}`, revision);
			moved.push({ role, from });
			await this.restartRole(config, role);
		}
		return moved;
	}

	async adopt(revision) {
		need((await this.revisionOf("current")) === null, "ADOPT_ONLY_WITHOUT_CURRENT");
		const release = await this.verifiedRelease(revision);
		need(release.previousRevision === null, "ADOPT_NEEDS_A_FIRST_RELEASE");
		const config = await this.config();
		const missing = Object.keys(config.roles).filter((role) => !release.roles[role]);
		need(!missing.length, `ADOPT_RELEASE_LACKS_ROLES ${missing.join(",")}`);
		for (const role of Object.keys(config.roles)) await this.point(`roles/${role}`, revision);
		await this.point("current", revision);
		await this.record("adopt", revision, {});
		return { adopted: revision };
	}

	async apply(revision, { defer = [], waitSeconds = 0 } = {}) {
		const config = await this.config();
		this.validDefer(config, defer);
		const current = await this.revisionOf("current");
		const after = await this.verifiedRelease(revision);
		need(after.previousRevision === current, `APPLY_PREVIOUS expected ${current} got ${after.previousRevision}`);
		const roles = config.restartOrder;
		const missing = roles.filter((role) => !after.roles[role]);
		need(!missing.length, `APPLY_RELEASE_LACKS_ROLES ${missing.join(",")}`);
		await this.assertSwitched(config, roles);
		// A role's link may stay on an older release whose program and values for that role equal current's (it did
		// not change); only a role that differs from current is still deferred. What changes is decided per role,
		// against the release that role runs.
		const before = await this.release(current);
		const running = {};
		for (const role of roles) running[role] = await this.release(await this.roleRevision(role));
		const lagging = roles.filter((role) => before && roleChanged(running[role], before, role));
		need(!lagging.length, `APPLY_ROLES_STILL_DEFERRED ${lagging.join(",")}`);
		const changed = roles.filter((role) => roleChanged(running[role], after, role));
		if (after.order === "pause") {
			const undeferred = config.pauseDeferredRoles.filter((role) => changed.includes(role) && !defer.includes(role));
			need(!undeferred.length, `APPLY_PAUSE_REQUIRES_DEFER ${undeferred.join(",")}`);
		}
		await this.quiet(waitSeconds);
		const previous = await this.revisionOf("previous");
		const intent = { from: current, changed, defer };
		await this.record("apply-intent", revision, intent);
		if (current !== null) await this.point("previous", current);
		await this.point("current", revision);
		let moved = [];
		try {
			moved = await this.moveRoles(
				config,
				changed.filter((role) => !defer.includes(role)),
				revision,
			);
		} catch (error) {
			const onNew = [];
			for (const role of roles) if ((await this.roleRevision(role)) === revision) onNew.push(role);
			// A machine that started meanwhile must not be cut off by a rollback either: stop and report. The roles on
			// the new release stay there; `restart <role>` finishes the rest, or `rollback` undoes it, once quiet.
			const notQuiet = error.message.startsWith("NODE_NOT_QUIET");
			const bundleKept = before && before.runtimeBundleSha256 === after.runtimeBundleSha256;
			if (notQuiet || !bundleKept) {
				await this.record("apply-receipt", revision, {
					...intent,
					state: notQuiet ? "stopped-not-quiet" : "failed",
					onNew,
					error: error.message,
					rolledBack: false,
				});
				const reason = notQuiet ? "APPLY_STOPPED_NOT_QUIET" : "APPLY_FAILED_NO_AUTOMATIC_ROLLBACK";
				throw new Error(`${reason} ${error.message}`);
			}
			// The role whose check failed is the last one moved. It is down already, so it goes back at once. A role that
			// passed its checks goes back only while the node is quiet: a machine that started meanwhile keeps it on the
			// new release, and `restart <role>` puts it back later.
			await this.point("current", current);
			if (previous !== null) await this.point("previous", previous);
			else await rm(join(this.nodeRoot, "previous"), { force: true });
			const failed = onNew.at(-1);
			const stillOnNew = [];
			try {
				if (failed !== undefined) {
					await this.point(`roles/${failed}`, running[failed].revision);
					await this.restartRole(config, failed);
				}
				for (const role of onNew.slice(0, -1)) {
					if (stillOnNew.length || !(await this.isQuiet())) {
						stillOnNew.push(role);
						continue;
					}
					await this.point(`roles/${role}`, running[role].revision);
					await this.restartRole(config, role);
				}
			} catch (rollbackError) {
				await this.record("apply-receipt", revision, {
					...intent,
					state: "rollback-failed",
					onNew,
					error: error.message,
					rollbackError: rollbackError.message,
					rolledBack: false,
				});
				throw new Error(`APPLY_ROLLBACK_FAILED ${error.message}; ${rollbackError.message}`);
			}
			await this.record("apply-receipt", revision, {
				...intent,
				state: stillOnNew.length ? "rolled-back-partly" : "rolled-back",
				onNew,
				stillOnNew,
				error: error.message,
				rolledBack: !stillOnNew.length,
			});
			if (stillOnNew.length) throw new Error(`APPLY_ROLLED_BACK_PARTLY ${stillOnNew.join(",")} ${error.message}`);
			throw new Error(`APPLY_ROLLED_BACK ${error.message}`);
		}
		const deferred = changed.filter((role) => defer.includes(role));
		await this.record("apply-receipt", revision, { ...intent, state: "applied", moved, deferred });
		return { applied: revision, restarted: moved.map((entry) => entry.role), deferred };
	}

	async rollback({ defer = [] } = {}) {
		const config = await this.config();
		this.validDefer(config, defer);
		const current = await this.revisionOf("current");
		const previous = await this.revisionOf("previous");
		need(previous !== null && previous !== current, "ROLLBACK_NO_PREVIOUS");
		await this.assertSwitched(config, config.restartOrder);
		const target = await this.verifiedRelease(previous);
		const changed = [];
		for (const role of config.restartOrder) {
			const running = await this.release(await this.roleRevision(role));
			if (roleChanged(running, target, role)) changed.push(role);
		}
		await this.quiet(0);
		await this.record("rollback-intent", previous, { from: current, changed, defer });
		try {
			await this.point("current", previous);
			await this.point("previous", current);
			const moved = await this.moveRoles(
				config,
				changed.filter((role) => !defer.includes(role)),
				previous,
			);
			await this.record("rollback-receipt", previous, { from: current, state: "rolled-back", moved });
			return {
				rolledBackTo: previous,
				restarted: moved.map((entry) => entry.role),
				deferred: changed.filter((role) => defer.includes(role)),
			};
		} catch (error) {
			await this.record("rollback-receipt", previous, { from: current, state: "failed", error: error.message });
			throw new Error(`ROLLBACK_FAILED ${error.message}`);
		}
	}

	/** Migration: moves a role from its old unit (versioned launcher, stacked drop-ins) to its new unit. The old unit
	 * must be one the new unit conflicts with, so a unit of another role can never be taken down by mistake. */
	async switch(role, fromUnit) {
		const config = await this.config();
		const settings = config.roles[role];
		need(settings, `NODE_ROLE_UNKNOWN ${role}`);
		need(/^qorpera-[a-z0-9-]+\.service$/.test(fromUnit) && fromUnit !== settings.unit, "SWITCH_OLD_UNIT");
		need((await this.ports.conflicts(settings.unit)).includes(fromUnit), `SWITCH_OLD_UNIT_NOT_CONFLICTED ${fromUnit}`);
		need(!(await this.ports.isEnabled(settings.unit)), `SWITCH_ALREADY_SWITCHED ${role}`);
		const revision = await this.roleRevision(role);
		need(revision !== null, "SWITCH_NEEDS_AN_ADOPTED_RELEASE");
		await this.quiet(0);
		const oldPid = await this.ports.mainPid(fromUnit);
		const before = oldPid > 0 ? await this.ports.cmdline(oldPid).catch(() => []) : [];
		need(before.length > 0, `SWITCH_OLD_UNIT_NOT_RUNNING ${fromUnit}`);
		// Migration records carry no release, so gc never prunes them: unswitch needs the old unit's command.
		let diff = null;
		await this.record("switch-intent", null, { release: revision, role, from: fromUnit, to: settings.unit, before });
		try {
			await this.ports.disable(fromUnit, true);
			await this.ports.enable(settings.unit, false);
			const result = await this.restartRole(config, role);
			need(await this.ports.isEnabled(settings.unit), `SWITCH_NEW_UNIT_NOT_ENABLED ${settings.unit}`);
			// Now that the new unit runs and the old one is stopped, their settings must still read the same.
			diff = await this.ports.unitDiff(fromUnit, settings.unit);
			need(diff.equivalent === true, `SWITCH_UNITS_DIFFER ${JSON.stringify(diff.unexpectedDifferences ?? diff)}`);
			const after = await this.ports.cmdline(result.pid);
			await this.record("switch-receipt", null, {
				release: revision,
				role,
				from: fromUnit,
				to: settings.unit,
				state: "switched",
				before,
				after,
				diff,
			});
			return { switched: role, from: fromUnit, to: settings.unit, before, after };
		} catch (error) {
			// The old unit comes back even when the new one will not disable (it conflicts, so starting it stops the new
			// one), but that is a failed switch-back: never report one with both units enabled, which would fight over the
			// ports at boot.
			const problems = [];
			await this.ports.disable(settings.unit, true).catch((failure) => problems.push(failure.message));
			try {
				await this.ports.enable(fromUnit, true);
				await this.awaitCommand(fromUnit, before);
				need(await this.ports.isEnabled(fromUnit), `SWITCH_BACK_OLD_UNIT_NOT_ENABLED ${fromUnit}`);
				need(!(await this.ports.isEnabled(settings.unit)), `SWITCH_BACK_NEW_UNIT_STILL_ENABLED ${settings.unit}`);
			} catch (failure) {
				problems.push(failure.message);
			}
			if (problems.length) {
				await this.record("switch-receipt", null, {
					release: revision,
					role,
					from: fromUnit,
					to: settings.unit,
					state: "switch-back-failed",
					error: error.message,
					backError: problems.join("; "),
					diff,
				});
				throw new Error(`SWITCH_BACK_FAILED ${error.message}; ${problems.join("; ")}`);
			}
			await this.record("switch-receipt", null, {
				release: revision,
				role,
				from: fromUnit,
				to: settings.unit,
				state: "switched-back",
				error: error.message,
				diff,
			});
			throw new Error(`SWITCH_REVERTED ${error.message}`);
		}
	}

	/** The command the old unit ran when `role` last switched away from it: from the last switch receipt, or, when that
	 * switch could not switch back by itself (switch-back-failed), from its intent. A switched-back role has nothing to
	 * undo. */
	async switchedFrom(role, fromUnit) {
		// WHY: Replay switch and unswitch records chronologically so interrupted switch() intents remain recoverable and completed unswitches clear active state.
		const names = (await readdir(this.journal).catch(() => [])).filter((name) =>
			/-((un)?switch)-(intent|receipt)-rnone-/.test(name),
		);
		let lastIntent = null;
		let activeSwitch = null;
		for (const name of names.sort()) {
			const record = JSON.parse(await readFile(join(this.journal, name), "utf8"));
			if (record.role !== role) continue;
			if (record.kind === "switch-intent") {
				lastIntent = record;
				activeSwitch = { from: record.from, before: record.before };
			} else if (record.kind === "switch-receipt") {
				if (record.state === "switched") activeSwitch = { from: record.from, before: record.before };
				else if (record.state === "switch-back-failed")
					activeSwitch = lastIntent?.from === record.from ? { from: record.from, before: lastIntent.before } : null;
				else activeSwitch = null;
			} else if (record.kind === "unswitch-receipt" && record.state === "unswitched") {
				activeSwitch = null;
			}
		}
		return activeSwitch?.from === fromUnit ? activeSwitch.before : null;
	}

	/** Whether a role's unit runs and every health URL answers. */
	async roleUp(settings) {
		if ((await this.ports.mainPid(settings.unit)) <= 0) return false;
		return (await Promise.all(settings.health.map((url) => this.ports.healthy(url, { attempts: 1 })))).every(Boolean);
	}

	/** `force` skips the quiet gate, for a new role that is down already; it refuses while the role still runs. */
	async unswitch(role, toUnit, { force = false } = {}) {
		const config = await this.config();
		const settings = config.roles[role];
		need(settings && /^qorpera-[a-z0-9-]+\.service$/.test(toUnit) && toUnit !== settings.unit, "UNSWITCH_UNITS");
		need((await this.ports.conflicts(settings.unit)).includes(toUnit), `UNSWITCH_OLD_UNIT_NOT_CONFLICTED ${toUnit}`);
		const before = await this.switchedFrom(role, toUnit);
		need(before, `UNSWITCH_NO_SWITCH_FROM ${toUnit}`);
		if (force) need(!(await this.roleUp(settings)), `UNSWITCH_FORCE_ROLE_UP ${role}: it runs and answers; wait for quiet`);
		else await this.quiet(0);
		await this.record("unswitch-intent", null, { role, from: settings.unit, to: toUnit, expected: before, force });
		try {
			await this.ports.disable(settings.unit, true);
			await this.ports.enable(toUnit, true);
			// The old unit's launcher is versioned and unchanged: it must run exactly what it ran before the switch.
			const command = await this.awaitCommand(toUnit, before);
			need(await this.ports.isEnabled(toUnit), `UNSWITCH_OLD_UNIT_NOT_ENABLED ${toUnit}`);
			need(!(await this.ports.isEnabled(settings.unit)), `UNSWITCH_NEW_UNIT_STILL_ENABLED ${settings.unit}`);
			await this.record("unswitch-receipt", null, {
				role,
				from: settings.unit,
				to: toUnit,
				state: "unswitched",
				command,
			});
			return { unswitched: role, to: toUnit, command };
		} catch (error) {
			await this.record("unswitch-receipt", null, {
				role,
				from: settings.unit,
				to: toUnit,
				state: "failed",
				error: error.message,
			});
			throw new Error(`UNSWITCH_FAILED ${error.message}`);
		}
	}

	/** Points a role at the current release and restarts it: a deferred role after resume. */
	async restart(role) {
		const config = await this.config();
		need(config.roles[role], `NODE_ROLE_UNKNOWN ${role}`);
		const current = await this.revisionOf("current");
		need(current !== null, "RESTART_NO_CURRENT");
		await this.assertSwitched(config, [role]);
		const [moved] = await this.moveRoles(config, [role], current);
		await this.record("restart-receipt", current, { role, from: moved.from });
		return { restarted: role, revision: current, from: moved.from };
	}

	async status() {
		const config = await this.config();
		const staged = (await readdir(this.releases).catch(() => []))
			.filter((name) => /^(0|[1-9][0-9]*)$/.test(name))
			.map(Number)
			.sort((a, b) => a - b);
		const roles = Object.fromEntries(
			await Promise.all(
				Object.entries(config.roles).map(async ([role, settings]) => {
					const pid = await this.ports.mainPid(settings.unit);
					const [release, command, healthy] = await Promise.all([
						this.roleRevision(role),
						pid > 0 ? this.ports.cmdline(pid).catch(() => []) : Promise.resolve([]),
						Promise.all(settings.health.map((url) => this.ports.healthy(url, { attempts: 1 }))),
					]);
					return [role, { release, unit: settings.unit, pid, command, healthy }];
				}),
			),
		);
		return { current: await this.revisionOf("current"), previous: await this.revisionOf("previous"), staged, roles };
	}

	async gc() {
		const config = await this.config();
		const current = await this.revisionOf("current");
		need(current !== null, "GC_NO_CURRENT");
		const keep = new Set([current, await this.revisionOf("previous")]);
		for (const role of Object.keys(config.roles)) keep.add(await this.roleRevision(role));
		const removed = [];
		const remaining = new Set();
		for (const name of await readdir(this.releases)) {
			const folder = join(this.releases, name);
			if (name.startsWith(".stage-")) {
				await chmod(folder, 0o700).catch(() => undefined);
				await rm(folder, { recursive: true, force: true });
				continue;
			}
			if (!/^(0|[1-9][0-9]*)$/.test(name)) continue;
			const revision = Number(name);
			if (keep.has(revision) || revision > current) {
				remaining.add(revision);
				continue;
			}
			await chmod(folder, 0o700);
			await rm(folder, { recursive: true, force: true });
			removed.push(revision);
		}
		for (const folder of [this.nodeRoot, this.roles])
			for (const name of await readdir(folder).catch(() => []))
				if (name.startsWith(".link-")) await rm(join(folder, name), { force: true });
		await syncPath(this.releases);
		let pruned = 0;
		for (const name of await readdir(this.journal).catch(() => [])) {
			const revision = /-r(\d+)-[0-9a-f-]{36}\.json$/.exec(name)?.[1];
			// WHY: Prune journal records for any deleted revision even if an earlier gc crashed between rm(folder) and journal cleanup.
			if (revision !== undefined && !remaining.has(Number(revision)) && !keep.has(Number(revision))) {
				await rm(join(this.journal, name), { force: true });
				pruned++;
			}
		}
		if (removed.length) await this.record("gc", current, { removed, prunedRecords: pruned });
		return { removed, prunedRecords: pruned };
	}
}

async function syncPath(path) {
	const handle = await open(path, "r");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

/** Runs `action` holding the node update lock. /run/lock is world-writable, so the lock file must be root-owned and
 * writable only by root; a file another user created first is refused, never trusted. */
export async function withNodeLock(action, lockPath = LOCK) {
	const handle = await open(lockPath, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
	try {
		const info = await handle.stat();
		need(info.isFile() && info.uid === 0 && (info.mode & 0o022) === 0 && info.nlink === 1, "NODE_LOCK_UNSAFE");
		// flock(1) locks the inherited descriptor: the lock belongs to this open file until this process closes it.
		const locked = spawnSync("/usr/bin/flock", ["--nonblock", "--conflict-exit-code", "75", "3"], {
			stdio: ["ignore", "inherit", "inherit", handle.fd],
		});
		if (locked.status === 75) return { refused: "NODE_LOCK_HELD" };
		need(locked.status === 0, "NODE_LOCK_FAILED");
		return await action();
	} finally {
		await handle.close();
	}
}

const run = promisify(execFile);

/** The real node: systemd, /proc, the LXD socket and the health ports. */
export function nodePorts(lxdSocket = "/var/snap/lxd/common/lxd/unix.socket", { exec = run } = {}) {
	const lxdGet = (path) =>
		new Promise((resolve, reject) => {
			let settled = false;
			const finish = (error, value) => {
				if (settled) return;
				settled = true;
				clearTimeout(deadline);
				if (error) reject(error);
				else resolve(value);
			};
			const req = request({ socketPath: lxdSocket, path, headers: { host: "lxd" }, timeout: 30_000 }, (response) => {
				const chunks = [];
				let bytes = 0;
				response.on("data", (chunk) => {
					if (settled) return;
					bytes += chunk.byteLength;
					if (bytes > 32 * 1024 * 1024) {
						const overflow = new Error("LXD response exceeded 32 MiB");
						req.destroy(overflow);
						finish(overflow);
						return;
					}
					chunks.push(chunk);
				});
				response.on("aborted", () => finish(new Error("LXD response aborted")));
				response.on("error", (error) => finish(error));
				response.on("close", () => {
					if (!response.complete) finish(new Error("LXD response closed before completing"));
				});
				response.on("end", () => {
					if (!response.complete) {
						finish(new Error("LXD response truncated"));
						return;
					}
					try {
						const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
						if ((response.statusCode ?? 0) >= 400 || body?.type === "error") {
							finish(new Error(`LXD GET ${path}: ${body?.error ?? `HTTP ${response.statusCode}`}`));
							return;
						}
						finish(null, body);
					} catch (error) {
						finish(error);
					}
				});
			});
			const deadline = setTimeout(() => {
				const timeout = new Error("LXD request timed out");
				req.destroy(timeout);
				finish(timeout);
			}, 30_000);
			deadline.unref?.();
			req.on("timeout", () => {
				const timeout = new Error("LXD request timed out");
				req.destroy(timeout);
				finish(timeout);
			});
			req.on("error", (error) => finish(error));
			req.end();
		});
	return {
		async instances() {
			const body = await lxdGet("/1.0/instances?recursion=1&all-projects=true");
			if (!Array.isArray(body?.metadata)) throw new Error("LXD instances response missing metadata array");
			return body.metadata.map((instance) => ({ name: instance.name, status: instance.status }));
		},
		async restart(unit) {
			await exec("/usr/bin/systemctl", ["restart", unit], { timeout: 180_000 });
		},
		async enable(unit, now) {
			await exec("/usr/bin/systemctl", ["enable", ...(now ? ["--now"] : []), unit], { timeout: 180_000 });
		},
		async disable(unit, now) {
			await exec("/usr/bin/systemctl", ["disable", ...(now ? ["--now"] : []), unit], { timeout: 180_000 });
		},
		async mainPid(unit) {
			const { stdout } = await exec("/usr/bin/systemctl", ["show", unit, "-p", "MainPID", "--value"], {
				timeout: 30_000,
			});
			return Number(stdout.trim());
		},
		async isEnabled(unit) {
			const result = await exec("/usr/bin/systemctl", ["is-enabled", unit], { timeout: 30_000 }).catch((error) => error);
			if (result instanceof Error && (result.killed || result.signal || typeof result.code !== "number")) throw result;
			return String(result.stdout ?? "").trim() === "enabled";
		},
		async unitDiff(oldUnit, newUnit) {
			const { stdout } = await exec(
				"/usr/bin/python3",
				["-I", MIGRATE_HELPER, "show-diff", "--old", oldUnit, "--new", newUnit],
				{ timeout: 150_000 },
			);
			return JSON.parse(stdout);
		},
		async conflicts(unit) {
			const { stdout } = await exec("/usr/bin/systemctl", ["show", unit, "-p", "Conflicts", "--value"], {
				timeout: 30_000,
			});
			return stdout.trim().split(/\s+/).filter(Boolean);
		},
		async cmdline(pid) {
			return (await readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0").filter(Boolean);
		},
		async healthy(url, { attempts = 60 } = {}) {
			const limit = Math.max(1, attempts);
			for (let attempt = 0; attempt < limit; attempt++) {
				const controller = new AbortController();
				const timer = setTimeout(() => controller.abort(), 3000);
				timer.unref?.();
				let ok = false;
				try {
					const response = await fetch(url, { signal: controller.signal });
					await response.body?.cancel().catch(() => undefined);
					ok = response.ok;
				} catch {
					ok = false;
				} finally {
					clearTimeout(timer);
				}
				if (ok) return true;
				if (attempt + 1 < limit) await new Promise((resolve) => setTimeout(resolve, 1000));
			}
			return false;
		},
		async journalSince(unit, since, { grep } = {}) {
			// WHY: Use millisecond UTC --since plus --grep through the injected exec port to catch every refusal since restart without sub-second overlap or maxBuffer overflow.
			const args = [
				"-u",
				unit,
				"--since",
				since.toISOString().replace("T", " ").replace("Z", " UTC"),
				"--no-pager",
				"-o",
				"cat",
			];
			if (grep) args.push("--grep", grep);
			try {
				const { stdout } = await exec("/usr/bin/journalctl", args, {
					maxBuffer: grep ? 4 * 1024 * 1024 : 32 * 1024 * 1024,
					timeout: 30_000,
				});
				return stdout;
			} catch (error) {
				if (grep && !error?.killed && !error?.signal && error?.code === 1 && !String(error.stderr ?? "").trim()) {
					return "";
				}
				throw error;
			}
		},
		sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		log: (line) => process.stderr.write(`${line}\n`),
	};
}

async function main(argv) {
	const [command, ...rest] = argv;
	need(process.getuid?.() === 0, "NODE_AGENT_REQUIRES_ROOT");
	const agent = new NodeAgent({ ports: nodePorts() });
	const values = (name) => {
		const found = [];
		for (let index = 0; index < rest.length; index++) {
			if (rest[index] === name) {
				const value = rest[index + 1];
				need(value !== undefined && !value.startsWith("--"), `CLI_OPTION_VALUE ${name}`);
				found.push(value);
			}
		}
		return found;
	};
	const waitRaw = values("--wait")[0];
	const waitSeconds = waitRaw === undefined ? 0 : Number(waitRaw);
	if (command === "apply") need(Number.isFinite(waitSeconds) && waitSeconds >= 0, "INVALID_WAIT");
	const actions = {
		stage: () => agent.stage(rest[0]),
		adopt: () => agent.adopt(Number(rest[0])),
		apply: () => agent.apply(Number(rest[0]), { defer: values("--defer"), waitSeconds }),
		rollback: () => agent.rollback({ defer: values("--defer") }),
		switch: () => agent.switch(rest[0], rest[1]),
		unswitch: () => agent.unswitch(rest[0], rest[1], { force: rest.includes("--force") }),
		restart: () => agent.restart(rest[0]),
		gc: () => agent.gc(),
	};
	let result;
	if (command === "status") result = await agent.status();
	else if (actions[command]) result = await withNodeLock(actions[command]);
	else throw new Error("usage: qorpera-node-agent stage|adopt|apply|rollback|switch|unswitch|restart|status|gc");
	process.stdout.write(`${JSON.stringify(result)}\n`);
	return result?.refused ? 75 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main(process.argv.slice(2)).then(
		(code) => process.exit(code),
		(error) => {
			process.stderr.write(`qorpera-node-agent: ${error.message}\n`);
			process.exit(1);
		},
	);
}
