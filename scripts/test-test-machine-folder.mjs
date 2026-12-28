import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID, X509Certificate } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { companyDatabase, Gateway, Platform, serveRuns } from "../deploy/company-data/gateway/gateway.mjs";
import {
	postgrestEndpoints,
	postgrestFailure,
	postgrestStatus,
	sha256 as sha256hex,
	sqlLiteral as literal,
} from "./lib/prove-standin.mjs";
import { checkLocale, expandTestFixture, LOCALE_QUERY, POSTGRES_IMAGE, POSTGRES_LOCALE } from "./test-hosted-db.mjs";
import { hostedDatabase } from "./test-hosted-db-cluster.mjs";

export { literal, postgrestFailure, postgrestStatus };

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const USAGE =
	"usage: test-test-machine-folder.mjs --project <qtm-x> --pool <qtm-x> --image <sha256> --bootstrap-sha256 <sha256> " +
	"--helper-sha256 <sha256> --folder-binary <path> --work <dir> --record <file> --execute";
const DATABASE = "qorpera_p4_test_machine";
const SERVICE = { role: "service_role" };
const ORIGIN = "https://postgrest.p4.invalid";
const STAND_IN = "p4-stand-in";
const OWNER = "92400000-0000-4000-8000-000000000001";
const ENV = "92400000-0000-4000-8000-000000000020";
const STAFF = {
	alice: "92400000-0000-4000-8000-000000000030",
	bob: "92400000-0000-4000-8000-000000000031",
	carol: "92400000-0000-4000-8000-000000000032",
};
const NODE_ID = "92400000-0000-4000-8000-0000000004a0";
const EXECUTOR = "p4-executor";
const PROVIDER = "machine-fixture";
const MACHINE = "p4";
const HELPER = "/opt/qorpera-machine/cloud-machine-guest.mjs";
const FIXTURE_CUT = "-- 1. Without a machine executor";
const SEED = "# P4\n\nThe company folder, as a test machine reads it.\n";
const MOUNTED = "FOLDER_MOUNTED";
export const V2 = "qorpera.lxd-company-machine/v2";
const QUIET_MS = 2000;
const VSOCK_REFUSED = Object.freeze(["ECONNRESET", "ECONNREFUSED"]);
export const NEW_DISK = "qorpera.test-machine/new-disk";
export const WORDS = Object.freeze({
	heldStart: "a start shows no output: machine_read shows it once the company folder has released what the machine read",
	heldUnanswered: "the company folder has not said yet whether what the machine read may be shown; read again",
	heldEnded: "this boot's output stays on the machine: the boot no longer has /company, as `why` says",
	endedViewClosed: "the executor is restarting the machine because its /company view was closed",
	refused: "the company folder refused this machine's view",
	lostViewClosed: "the executor restarted the machine because its /company view was closed",
});

export const DATA_DB = "p4desk";
export const DATA_FILES = Object.freeze({
	"database.toml": 'format = "qorpera.database/v1"\nname = "P4 desk"\n',
	"tables/001-tickets.sql":
		"create table tickets (\n\tid bigint generated always as identity primary key,\n\ttitle text not null,\n\tpoints int not null default 0\n);\ninsert into tickets (title, points) values ('First', 1);\n",
	"queries/open.sql": "-- The tickets, oldest first.\nselect id, title, points from tickets order by id;\n",
	"actions/add-ticket.sql":
		"-- Add a ticket called :title worth :points.\ninsert into tickets (title, points) values (:title, :points::int) returning id, title, points;\n",
});
export const DATA_HELD_STEP = Object.freeze({ "tables/002-drop-points.sql": "alter table tickets drop column points;\n" });
const PUBLISHABLE = "sb_publishable_p4-stand-in";

export const loopFileSha256 = (n, t, last = false) => sha256hex(`${n}${last ? " last" : ""} ${t}\n`);
const token = () => randomBytes(32).toString("base64url");

export function parseArgs(argv) {
	const names = {
		"--project": "project",
		"--pool": "pool",
		"--image": "image",
		"--bootstrap-sha256": "bootstrapSha256",
		"--helper-sha256": "helperSha256",
		"--folder-binary": "folderBinary",
		"--work": "work",
		"--record": "record",
	};
	const options = { execute: false };
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--execute" && !options.execute) {
			options.execute = true;
			continue;
		}
		const name = names[argv[i]];
		if (!name || name in options || i + 1 >= argv.length) throw new Error(USAGE);
		options[name] = argv[++i];
	}
	if (!options.execute) return options;
	if (Object.values(names).some((name) => typeof options[name] !== "string")) throw new Error(USAGE);
	if (!/^qtm-[0-9a-f]{8}$/.test(options.project) || options.pool !== options.project)
		throw new Error("The project and pool are the claimed qtm-<8 hex> names");
	for (const name of ["image", "bootstrapSha256", "helperSha256"])
		if (!/^[0-9a-f]{64}$/.test(options[name])) throw new Error(`--${name} is a sha-256`);
	for (const name of ["folderBinary", "work", "record"])
		if (!isAbsolute(options[name]) || resolve(options[name]) !== options[name]) throw new Error(`${name} is an absolute path`);
	if (dirname(options.record) !== options.work) throw new Error("The record is written in the work directory");
	return options;
}

export function sqlError(text) {
	const sections = {};
	let at = null;
	for (const line of String(text).split("\n")) {
		const error = /ERROR:\s+([0-9A-Z]{5}):\s*(.*)$/.exec(line);
		const start = /^(DETAIL|HINT|CONTEXT|LOCATION|QUERY|STATEMENT):\s+(.*)$/.exec(line);
		if (error && !sections.ERROR) {
			sections.ERROR = [error[2]];
			sections.code = error[1];
			at = "ERROR";
		} else if (start && sections.ERROR && !sections[start[1]]) {
			at = start[1];
			sections[at] = [start[2]];
		} else if (at) sections[at].push(line);
	}
	if (!sections.code) return null;
	const context = (sections.CONTEXT ?? []).join("\n");
	const lock = /while (\w+) tuple \(([0-9]+,[0-9]+)\) in relation "([^"]+)"/.exec(context);
	return {
		code: sections.code,
		message: sections.ERROR[0].slice(0, 300),
		details: sections.DETAIL ? sections.DETAIL.join("\n").trim().slice(0, 600) : null,
		lock: lock ? { relation: lock[3], tuple: `(${lock[2]})`, while: lock[1] } : null,
		functions: [...context.matchAll(/^PL\/pgSQL function ([A-Za-z0-9_.]+)\(/gm)].map((m) => m[1]),
	};
}

export function deadlocksIn(evidence) {
	return [...(evidence.service?.rpcFailures ?? []), ...(evidence.keeper?.errors ?? [])]
		.filter((f) => f?.code === "40P01")
		.map((f) => ({ t: f.t, function: f.method ?? f.function ?? null, code: f.code, in: f.in ?? [], lock: f.lock ?? null,
			waits: f.waits ?? f.details ?? null }))
		.sort((a, b) => a.t - b.t);
}

export function answeredUnit(ops, serviceLog, path, sinceAt, sinceT) {
	for (const o of ops.filter((x) => x.at >= sinceAt && x.answer?.views))
		for (const view of o.answer.views)
			for (const entry of view.report?.paths ?? [])
				if (entry.path === path && entry.outcome !== "waiting") return { op: o.op, t: o.t, ...entry };
	const quoted = path.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
	const pattern = new RegExp(`^([0-9.]+) .*: ${quoted}: ([a-z_]+)(?: \\((.*)\\))?$`);
	for (const line of serviceLog) {
		const logged = pattern.exec(line);
		if (logged && logged[2] !== "waiting" && Number(logged[1]) >= sinceT)
			return { op: "quiet", t: Number(logged[1]), path, outcome: logged[2], reason: logged[3] ?? null };
	}
	return null;
}

export function replaceCounted(text, from, to, count) {
	const found = text.split(from).length - 1;
	if (count === null ? found === 0 : found !== count)
		throw new Error(`P4_FIXTURE_CHANGED: ${JSON.stringify(from)} occurs ${found} times`);
	return text.replaceAll(from, to);
}

export function fixtureSql(expanded, setup) {
	const cut = expanded.indexOf(FIXTURE_CUT);
	if (cut < 0) throw new Error("P4_FIXTURE_CHANGED: no cut");
	let body = expanded.slice(0, cut);
	body = replaceCounted(body, "repeat('3', 64)", "pg_temp.p4_lease_sha()", 3);
	body = replaceCounted(body, "pg_temp.mc_", "p4.mc_", null);
	body = replaceCounted(body, "'project','machines','name'", `'project',${literal(setup.project)},'name'`, 1);
	// WHY: Splitting mc_observe avoids deadlocking with host reserve on node-then-allocation lock order.
	const observe = /^create function p4\.mc_observe\(p_id uuid,p_sha text,p_cpu bigint,p_memory bigint\) returns void language plpgsql as \$\$\n[\s\S]*?^\$\$;$/m.exec(body);
	if (!observe) throw new Error("P4_FIXTURE_CHANGED: no mc_observe");
	let observeWith = replaceCounted(observe[0], "create function p4.mc_observe(p_id uuid,p_sha text,p_cpu bigint,p_memory bigint)",
		"create function p4.mc_observe_with(p_id uuid,p_sha text,p_cpu bigint,p_memory bigint,p_context jsonb)", 1);
	observeWith = replaceCounted(observeWith, "declare v_context jsonb := public.qorpera_runtime_node_inventory_context(p_id);\n", "", 1);
	observeWith = replaceCounted(observeWith, "v_context", "p_context", 2);
	const run = (name, text) => `select set_config('p4.lease_sha', ${literal(setup.leaseSha[name])}, false) \\g /dev/null
do $$
declare v_wakes jsonb := pg_temp.base_post(${literal(OWNER)}, ${literal(STAFF[name])}, ${literal(text)});
	v_pass jsonb; v_binding jsonb;
begin
	perform pg_temp.base_assert(jsonb_array_length(v_wakes) = 1, 'P4: the post wakes ${name} once: ' || v_wakes::text);
	v_pass := pg_temp.base_materialize();
	perform pg_temp.base_assert(v_pass ->> 'state' = 'done' and jsonb_array_length(v_pass -> 'run_ids') = 1,
		'P4: ${name}''s run: ' || v_pass::text);
	v_binding := pg_temp.base_start((v_pass -> 'run_ids' ->> 0)::uuid);
	insert into p4.setup values (${literal(name)}, v_binding);
	perform pg_temp.base_public_send(v_binding, 'progress', 'machine-ack');
end
$$;
select pg_temp.base_claims('service_role') \\g /dev/null`;
	return [
		"create schema p4;",
		"create table p4.setup(name text primary key, value jsonb not null);",
		`select set_config('p4.lease_sha', ${literal(setup.leaseSha.alice)}, false) \\g /dev/null`,
		"create function pg_temp.p4_lease_sha() returns text language sql as $$ select current_setting('p4.lease_sha') $$;",
		body,
		observeWith,
		"insert into p4.setup values ('alice', current_setting('qorpera_test.base_binding')::jsonb);",
		run("bob", "Prove the test machine with Bob."),
		run("carol", "Prove the test machine with Carol."),
		`do $$
begin
	perform p4.mc_node(${literal(NODE_ID)}, ${literal(setup.nodeSha)}, 'p4-node', 16000, 68719476736);
	perform public.qorpera_enroll_runtime_node_provider(${literal(NODE_ID)}, ${literal(setup.nodeSha)}, 'machine', ${literal(PROVIDER)},
		repeat('f', 64), 8000, 34359738368);
	perform public.qorpera_configure_machine_executor(${literal(EXECUTOR)}, ${literal(setup.nodeSha)}, true, ${literal(setup.policy)},
		322122547200);
	perform pg_temp.base_assert(public.qorpera_company_machines_available(), 'P4: the executor offers machines');
end
$$;`,
		"select '@@p4-' || name || ' ' || value::text from p4.setup order by name;",
		"commit;",
		"",
	].join("\n");
}

export function nicStandIn(client, nics = new Map(), onHandover = () => {}) {
	const withNic = (instance, nic) => {
		if (!instance || typeof instance !== "object") return instance;
		const next = { ...instance };
		for (const key of ["devices", "expandedDevices", "expanded_devices"])
			if (next[key] && typeof next[key] === "object") next[key] = { ...next[key], network: nic };
		return next;
	};
	return new Proxy(client, {
		get(target, property) {
			if (property === "submitInstanceOperation")
				return async (project, operation, signal) => {
					if (operation?.action === "create" && operation.request?.devices?.network) {
						const { network, ...devices } = operation.request.devices;
						nics.set(operation.request.name, network);
						operation = { ...operation, request: { ...operation.request, devices } };
					}
					return target.submitInstanceOperation(project, operation, signal);
				};
			if (property === "getInstance")
				return async (project, name, signal) => {
					const instance = await target.getInstance(project, name, signal);
					return nics.has(name) ? withNic(instance, nics.get(name)) : instance;
				};
			if (property === "execInstanceStream")
				return async (project, name, request, signal) => {
					if (request?.command?.at(-1) === "folder-mount")
						onHandover({ project, name, stdin: Buffer.from(request.stdin) });
					return target.execInstanceStream(project, name, request, signal);
				};
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

export function keepHandover(handovers, secrets) {
	return (handover) => {
		const text = handover.stdin.toString("utf8");
		let said = null;
		try {
			said = JSON.parse(text);
		} catch {}
		secrets[`viewPass${handovers.length + 1}`] = typeof said?.pass === "string" ? said.pass : text;
		handovers.push({ ...handover, viewId: typeof said?.viewId === "string" ? said.viewId : null });
	};
}

export function findSecrets(text, secrets) {
	return Object.entries(secrets)
		.filter(([, value]) => typeof value === "string" && value.length >= 16 && text.includes(value))
		.map(([name]) => name);
}

const unitOf = (commits, path) => {
	for (const commit of [...(commits ?? [])].reverse()) {
		const unit = (commit.units ?? []).find((u) => u.path === path);
		if (unit)
			return Array.isArray(unit.credits)
				? { commit, unit, credits: unit.credits, from: "unit" }
				: { commit, unit, credits: commit.credits ?? null, from: "commit" };
	}
	return null;
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sameSet = (a, b) => Array.isArray(a) && Array.isArray(b) && same([...a].sort(), [...b].sort());

const LXD_DAEMON = /^\/snap\/lxd\/[^/]+\/sbin\/lxd$/;

export function vsockOwnerRule(vsock) {
	const vm = typeof vsock?.virt === "string" && vsock.virt !== "" && vsock.virt !== "none";
	const listeners = Array.isArray(vsock?.listeners) ? vsock.listeners : [];
	const answered = Array.isArray(vsock?.probe?.answered) ? vsock.probe.answered : [];
	const bridgePid = Number.isSafeInteger(vsock?.bridgePid) && vsock.bridgePid > 0 ? vsock.bridgePid : null;
	const ownedBy = (l, test) => Array.isArray(l.processes) && l.processes.length > 0 && l.processes.every(test);
	let lxd = 0;
	return answered.map((port) => {
		const on = listeners.filter((l) => l.port === port && (l.cid === "*" || l.cid === "2"));
		if (on.length !== 1) return { port, owner: null, why: on.length ? "more than one listener" : "no owner" };
		const [l] = on;
		if (port === 5250)
			return { port, owner: bridgePid !== null && ownedBy(l, (p) => p.pid === bridgePid) ? "bridge" : null };
		if (l.cid === "2" && ownedBy(l, (p) => p.name === "lxd" && LXD_DAEMON.test(p.exe ?? "")))
			return ++lxd === 1 ? { port, owner: "lxd" } : { port, owner: null, why: "a second LXD port" };
		if (port === 22 && vm && l.unit === "sshd-vsock.socket" && ownedBy(l, (p) => p.pid === 1 && p.name === "systemd"))
			return { port, owner: "sshd-vsock" };
		if (port === 8443 && vm && ownedBy(l, (p) => p.name === "lxd-agent" && /\/lxd-agent$/.test(p.exe ?? "")))
			return { port, owner: "lxd-agent" };
		return { port, owner: null };
	});
}

export function judge(evidence, leaks = []) {
	const s = evidence.steps ?? {};
	const checks = {};
	const check = (name, ok, why) => {
		checks[name] = { ok: Boolean(ok), why };
	};
	const boot = s.boot ?? {};
	check(
		"bootMounted",
		boot.mounted === true && boot.view?.kind === "test_machine" && boot.view?.state === "open" &&
			boot.receipt?.state === "succeeded" && boot.receipt?.exitCode === 0 && boot.receipt?.output?.includes(SEED.trim().split("\n").at(-1)),
		"the host's pass mounted the boot's test_machine view and a command read the company's file under /company",
	);
	const placement = boot.placement ?? {};
	check(
		"v2Binding",
		placement.id === boot.placementId && placement.schema === V2 && placement.repositoryWorkerId === false &&
			Array.isArray(boot.devices) && boot.devices.length > 0 &&
			!boot.devices.some((d) => d.name === "repository" || String(d.path ?? "").startsWith("/mnt/repository")) &&
			/^no-repository$/m.test(boot.receipt?.output ?? "") && !boot.receipt.output.includes("repository-present"),
		"the placement's binding is v2 (no repository worker), the VM has no repository disk, and the machine has no " +
			"/mnt/repository",
	);
	const credit = s.credit ?? {};
	const refusals = s.refusals ?? {};
	const k = refusals.k ?? {};
	const stop = s.stop ?? {};
	const wake = stop.wake ?? {};
	const folderOf = (r) => r?.companyFolder ?? null;
	const plainMounted = (r) => {
		const f = folderOf(r);
		return f?.company === "mounted" && f.why == null && f.heldBack == null && f.lost == null;
	};
	const heldWith = (r, words) => {
		const f = folderOf(r);
		return f?.company === "mounted" && f.why == null && f.heldBack === words && f.lost == null;
	};
	const endedUnlost = (refused) =>
		refused?.code === "MACHINE_COMMAND_ENDED" && refused.lost == null && refused.folderLost == null;
	check(
		"reportOnReceipts",
		heldWith(boot.startReceipt, WORDS.heldStart) && plainMounted(boot.receipt) && heldWith(credit.start, WORDS.heldStart) &&
			heldWith(credit.heldRead, WORDS.heldUnanswered) && plainMounted(credit.released) && endedUnlost(k.resent) &&
			(k.read?.receipt ? k.read.receipt.companyFolder?.company === "mounted" && k.read.receipt.companyFolder.lost == null
				: endedUnlost(k.read?.refused)) &&
			plainMounted(refusals.stillReads) && plainMounted(wake.receipt),
		"company mounted on the boot's commands; heldBack on a start and on A's held read, gone once released; K, which SQL " +
			"(not the folder) ended, refused MACHINE_COMMAND_ENDED on its resend and mounted or refused the same way on its " +
			"read, never lost",
	);
	const withheld = (r) => r?.state === "running" && r.output === "" && r.exitCode === null && r.totalBytes === 0;
	check(
		"heldUntilReleased",
		withheld(credit.start) && withheld(credit.heldRead) && credit.heldBoundaries > 0 &&
			credit.released?.state === "succeeded" && credit.released?.exitCode === 0 &&
			credit.released?.output?.includes("wrote-alice") && credit.released?.totalBytes > 0 && credit.releasedFirst === true,
		"while no boundary answered, the start and a read of the finished command both got running, no output, no exit " +
			"code and an empty log; the output and its end came after a released boundary",
	);
	const a = unitOf(credit.commits, "p4/alice.txt");
	check(
		"creditedToCommand",
		a && same(a.credits, [credit.commandId]) && a.commit.actorKind === "staff_agent" && a.commit.actorId === STAFF.alice &&
			a.commit.runId === credit.runId && a.commit.requesterId === OWNER && a.commit.viewKind === "test_machine",
		"p4/alice.txt is committed with credits [A], actor Alice's staff agent, run R and requester M, from the test_machine view",
	);
	const overlap = s.overlap ?? {};
	const bobOnly = unitOf(overlap.commits, "p4/bob-only.txt");
	const shared = unitOf(overlap.commits, "p4/shared.txt");
	const after = unitOf(overlap.commits, "p4/carol-after.txt");
	check(
		"overlapCredited",
		bobOnly && same(bobOnly.credits, [overlap.b]) && bobOnly.commit.actorId === STAFF.bob &&
			shared && sameSet(shared.credits, [overlap.b, overlap.c]) &&
			after && same(after.credits, [overlap.c]) && after.commit.actorId === STAFF.carol &&
			overlap.receipts?.b?.exitCode === 0 && overlap.receipts?.c?.exitCode === 0,
		"overlapping commands of Bob's and Carol's runs: bob-only.txt [B], shared.txt [B,C], carol-after.txt [C]",
	);
	const reads = s.reads ?? {};
	const took = (t) =>
		t?.schema === "qorpera.folder-inherit/v1" && t.viewId === reads.viewId && t.replay === false && Number.isInteger(t.reads) &&
		t.reads > 0;
	const bob = reads.bobAuthority ?? {};
	check(
		"readsTakenIn",
		reads.viewId && reads.viewId === boot.view?.id && reads.viewReads?.includes("p4/seed.md") &&
			reads.aliceRunReads?.includes("p4/seed.md") && took(reads.alice) &&
			bob.staffAgentId === STAFF.bob && bob.staffAgentId !== boot.view?.staffAgentId && bob.audience === "company" &&
			bob.readsRoot === true && Array.isArray(reads.bobBefore) && reads.bobBefore.length === 0 && took(reads.bob) &&
			sameSet(reads.bobAfter, reads.viewReads),
		"the view's reads reached Alice's run and her run took them in (6a-3, through SQL); Bob's run, another agent's with " +
			"the company audience and the root, had none and took in exactly the view's",
	);
	const vsock = s.vsockPorts ?? {};
	const owned = vsockOwnerRule(vsock);
	const answeredPorts = Array.isArray(vsock.probe?.answered) ? vsock.probe.answered : [];
	const errnos = vsock.probe?.errnos;
	const errnoCounts = errnos && typeof errnos === "object" && !Array.isArray(errnos) ? Object.entries(errnos) : [];
	const refusedCount = errnoCounts.reduce((sum, [, n]) => sum + (Number.isInteger(n) ? n : Number.NaN), 0);
	check(
		"vsockPorts",
		vsock.receipt?.exitCode === 0 && vsock.probe?.scanned === 65535 && vsock.probe.timeoutCount === 0 &&
			errnoCounts.length > 0 && errnoCounts.every(([name, n]) => VSOCK_REFUSED.includes(name) && Number.isInteger(n) && n > 0) &&
			answeredPorts.length + refusedCount === vsock.probe.scanned &&
			typeof vsock.virt === "string" && new Set(answeredPorts).size === answeredPorts.length &&
			owned.some((o) => o.port === 5250 && o.owner === "bridge") && owned.every((o) => o.owner !== null) &&
			sameSet(vsock.ports?.map((p) => p.port), answeredPorts),
		`from inside the guest, of the host's (CID 2) vsock ports 1 to 65535 every one that answered has an allowed owner ` +
			`(${owned.map((o) => `${o.port} ${o.owner ?? o.why ?? "not allowed"}`).join(", ")}; systemd-detect-virt ` +
			`${vsock.virt ?? "unread"}): 5250 is this run's bridge, LXD's own CID-2 listener is one port whatever its number, 22 and 8443 only on ` +
			`a VM; every other port was refused at once (${errnoCounts.map(([name, n]) => `${name} ${n}`).join(", ") || "no errnos"}; ` +
			`${answeredPorts.length} answered + ${refusedCount} refused of ${vsock.probe?.scanned ?? "none"} scanned; only ` +
			`${VSOCK_REFUSED.join(" or ")} is a refusal)`,
	);
	const detached = s.detached ?? {};
	const d = unitOf(detached.commits, "p4/detached.txt");
	const dAt = Number(d?.commit?.createdAtMs);
	check(
		"detached",
		d && !(d.credits?.length > 0) && !(d.commit.credits?.length > 0) && d.commit.actorKind === "staff_agent" &&
			d.commit.actorId === STAFF.alice && d.commit.requesterId === OWNER && d.commit.viewKind === "test_machine" &&
			d.commit.viewId === boot.view?.id && d.commit.runId === credit.runId &&
			detached.receipt?.exitCode === 0 && /^started$/m.test(detached.receipt.output ?? "") && detached.go === 0 &&
			Number.isFinite(detached.endedAtMs) && Number.isFinite(detached.closedAt) && dAt > detached.endedAtMs &&
			dAt > detached.closedAt && dAt >= detached.goAt && same(detached.running, []) && same(detached.unclosed, []),
		"a writer a command left running wrote after the command's end was recorded and every window closed: the commit " +
			"names the starter (Alice's agent, her run, M) and credits no command",
	);
	const loop = s.loop ?? {};
	const unc = (loop.clock?.uncertaintyMs ?? Number.NaN) + 50;
	const loopCommits = loop.commits ?? [];
	const ticks = loop.ticks ?? [];
	const saves = loopCommits.filter((c) => c.seq != null && c.outcome === "saved" && typeof c.version === "string" && c.version !== "");
	const savedAs = (sha) => saves.filter((c) => c.fileSha256 === sha).sort((x, y) => x.createdAtMs - y.createdAtMs)[0] ?? null;
	const boundarySeqs = new Set(Array.isArray(loop.boundarySeqs) ? loop.boundarySeqs.map(String) : []);
	const ticked = ticks.map((t) => {
		const save = savedAs(loopFileSha256(t.n, t.t));
		return { ...t, save, delay: save ? save.createdAtMs - t.at : Number.NaN };
	});
	const inQuiet = (t) => t.at >= loop.quiet?.fromAt && t.at <= loop.quiet?.toAt - 4000;
	const quietTicks = ticked.filter(inQuiet);
	const readHit = (loop.reads ?? []).find((r) => r.hit)?.hit;
	const readSave = readHit ? saves.find((c) => String(c.seq) === String(readHit.seq)) : undefined;
	const lastSave = loop.last?.last === true ? savedAs(loopFileSha256(loop.last.n, loop.last.t, true)) : null;
	check(
		"loop",
		Number.isFinite(unc) && ticks.length >= 4 && ticks.every((t, i) => t.n === i + 1 && Number.isFinite(t.t)) &&
			ticked.every((t) => t.save && t.delay >= -unc && t.delay <= 10000) && quietTicks.length >= 2 &&
			quietTicks.every((t) => !boundarySeqs.has(String(t.save.seq)) && t.delay >= QUIET_MS - 500 - unc &&
				t.delay <= QUIET_MS + 6000 + unc) &&
			loop.quiet?.boundaries === 0 && Array.isArray(loop.boundarySeqs) &&
			loopCommits.length > 0 && loopCommits.every((c) => same(c.credits, [loop.commandId])) &&
			readHit?.outcome === "saved" && boundarySeqs.has(String(readHit.seq)) && readSave !== undefined &&
			ticked.some((t) => t.save === readSave) &&
			loop.cancel?.report?.outcome === "saved" && boundarySeqs.has(String(loop.cancel.report.seq)) && lastSave !== null &&
			String(lastSave.seq) === String(loop.cancel.report.seq) &&
			loop.final?.state === "cancelled" && loop.last.n === ticks.length + 1,
		"L wrote under /company every 10 s, and each tick's own bytes were saved (a commit with a seq, its unit saved as a " +
			"version with that tick's sha256) within 10 s: with no boundary asked, each quiet tick by the quiet publish (a seq " +
			"no boundary published) about 2 s later; a read right after a write saved that tick first at the read's boundary; " +
			"the cancel's boundary saved L's last change; every commit credits L (" +
			ticked.map((t) => `tick ${t.n} ${t.save ? `seq ${t.save.seq} +${t.delay} ms${inQuiet(t) ? " quiet" : ""}` : "unsaved"}`).join(", ") +
			`; last ${lastSave ? `seq ${lastSave.seq}` : "unsaved"}; ${loopCommits.length - saves.length} attempts not saved)`,
	);
	check(
		"stopClosed",
		stop.outcome?.state === "done" && stop.finalBoundary?.final?.includes(stop.viewId) && stop.restarted === true &&
			stop.view?.state === "closed" && stop.view?.closedAt && /stopped/i.test(stop.instanceStatus ?? ""),
		"the stop ran the final boundary, closed the view in SQL, powered the VM off and said restarted",
	);
	const sl = stop.loop ?? {};
	const sUnc = (sl.clock?.uncertaintyMs ?? Number.NaN) + 50;
	const writtenAt = sl.last?.t - (sl.clock?.offsetMs ?? Number.NaN);
	const finalSaved = (sl.reports ?? []).filter((r) => r.outcome === "saved" && r.final?.includes(stop.viewId)).at(-1);
	check(
		"stopWhileRunning",
		sl.last?.last === true && Number.isFinite(writtenAt) && Number.isFinite(sUnc) && finalSaved && finalSaved.seq != null &&
			finalSaved.at >= writtenAt - sUnc && finalSaved.at <= writtenAt + QUIET_MS + sUnc &&
			Number.isFinite(sl.powerOffAt) && finalSaved.answeredAt <= sl.powerOffAt,
		"S wrote while the machine stopped: its last change, made less than the quiet period before the boot's folder " +
			"ended, was saved by the final boundary before the power-off, and the next boot reads it",
	);
	check(
		"secondBoot",
		wake.mounted === true && wake.bootId && wake.bootId !== stop.bootId && wake.view?.id && wake.view.id !== stop.viewId &&
			wake.view.state === "open" && wake.receipt?.exitCode === 0 && wake.receipt?.output?.includes("a"),
		"a second start booted anew with a new view, and the folder still reads",
	);
	check(
		"endedRefused",
		k.row?.state === "lost" && k.row?.endedAt && /MACHINE_COMMAND_ENDED/.test(k.resend ?? "") &&
			/command_ended/.test(JSON.stringify(k.report ?? null)) && k.entries === 0 && refusals.m?.entries === 1 &&
			same(unitOf(refusals.commits, "p4/m.txt")?.credits, [refusals.m?.commandId]),
		"a command ended in SQL is refused again at the gateway and its write is refused command_ended at the boundary",
	);
	const intruder = refusals.intruder ?? {};
	check(
		"otherMachineRefused",
		intruder.viewId && intruder.viewId === wake.view?.id && intruder.answer?.schema === "qorpera.machine-guest-folder/v1" &&
			intruder.answer.viewId === intruder.viewId && intruder.answer.mount === "closed" && intruder.mount === "closed" &&
			intruder.opens?.length > 0 &&
			intruder.opens.every(
				(o) => o.viewId === intruder.viewId && o.machine === intruder.name && o.lookup === "found" && o.ok === false &&
					o.code === "VIEW_REFUSED",
			) &&
			refusals.stillReads?.exitCode === 0 && refusals.stillReads?.output?.includes("a"),
		"a second machine in the project, with this view's hand-over, was refused the view (VIEW_REFUSED) by the service " +
			"and its folder program closed; the machine still reads",
	);
	const bare = s.noRootRead ?? {};
	const refusedWhy = (f) =>
		f?.company === "none" && typeof f.why === "string" && (f.why === WORDS.refused || f.why.startsWith(`${WORDS.refused}: `));
	const lineIn = (r, line) => new RegExp(`^${line}$`, "m").test(r?.output ?? "");
	check(
		"noRootRead",
		bare.revoked?.count > 0 && bare.readsRoot === false && bare.outcome?.folder === "FOLDER_NONE:REFUSED" &&
			refusedWhy(bare.look?.start?.companyFolder) && refusedWhy(bare.look?.receipt?.companyFolder) &&
			bare.look.receipt.exitCode === 0 && lineIn(bare.look.receipt, "no-company") && lineIn(bare.look.receipt, "entries 0") &&
			same(bare.views, []) && Boolean(bare.placement?.folderUncheckedAt) &&
			(bare.openFailures ?? []).some(
				(f) => f.code === "42501" && /Folder view needs the company-wide view/.test(f.message) && f.details == null,
			),
		"a machine started by a run whose agent does not read the root: the core refused its open, it has no /company, and " +
			"its receipts say company none with the refusal's why",
	);
	const rev = s.reverse ?? {};
	check(
		"reverse",
		rev.install?.exitCode === 0 && lineIn(rev.install, "marker") && lineIn(rev.install, "installed") && rev.restored > 0 &&
			rev.readsRoot === true && rev.stopped?.state === "done" && rev.retired?.folder === "FOLDER_RETIRED:UNCHECKED" &&
			rev.retired.placementId === bare.outcome?.placementId && rev.old?.id === rev.retired.placementId &&
			Boolean(rev.old.retiredAt) && rev.old.folderRetireReason === "unchecked" &&
			(rev.openFailures ?? []).some((f) => /used without the folder check/.test(f.message) && f.details === NEW_DISK) &&
			rev.mounted?.folder === MOUNTED && rev.mounted.placementId !== rev.old.id && rev.placement?.id === rev.mounted.placementId &&
			rev.placement.schema === V2 && rev.look?.receipt?.exitCode === 0 && lineIn(rev.look.receipt, "company-mounted") &&
			lineIn(rev.look.receipt, "no-unit") && lineIn(rev.look.receipt, "no-marker") &&
			rev.look.receipt.output.includes(SEED.trim().split("\n").at(-1)) && rev.look.receipt.companyFolder?.company === "mounted",
		"a boot-time service installed on that machine without the root read: once the starter reads the root again, the " +
			"next boot's open was refused (unchecked disk), the placement retired, and the machine started on a new disk with " +
			"/company and without the service or its marker",
	);
	const narrow = s.narrowed ?? {};
	const carol = narrow.carol ?? {};
	const narrowOld = narrow.mounted?.placementId;
	const lostReason = narrow.aLongRow?.folderLostReason;
	const endedFolder = narrow.ended?.receipt?.companyFolder;
	const endedLater = narrow.aliceAfter?.refused;
	check(
		"narrowed",
		narrow.mounted?.folder === MOUNTED && narrow.aliceBefore?.receipt?.companyFolder?.company === "mounted" &&
			narrow.revoked?.count > 0 && narrow.readsRoot === false && Boolean(carol.run?.refused) && !carol.run.receipt &&
			Boolean(carol.read?.refused) && Boolean(carol.cancel?.refused) &&
			(narrow.carolFailures ?? []).filter((f) => f.code === "42501" && /Machine needs the company-wide view/.test(f.message))
				.length >= 3 &&
			Boolean(narrow.aliceDuring?.receipt) && narrow.viewClosed?.folder === "FOLDER_RESTART:VIEW_CLOSED" &&
			endedFolder?.company === "none" && endedFolder.why === WORDS.endedViewClosed && endedFolder.heldBack === WORDS.heldEnded &&
			narrow.retired?.folder === "FOLDER_RETIRED:STARTER" && narrow.retired.placementId === narrowOld &&
			narrow.old?.id === narrowOld && narrow.old.folderRetireReason === "starter" && Boolean(narrow.old.retiredAt) &&
			(narrow.openFailures ?? []).some((f) => /company-wide view/.test(f.message) && f.details === NEW_DISK) &&
			narrow.restored > 0 && narrow.readsRootAgain === true && narrow.newMounted?.folder === MOUNTED &&
			narrow.newMounted.placementId !== narrowOld && narrow.aLongRow?.state === "lost" &&
			["restart_view_closed", "moved_starter"].includes(lostReason) && endedLater?.code === "MACHINE_COMMAND_ENDED" &&
			endedLater.folderLost === lostReason && typeof endedLater.lost === "string" && endedLater.lost.length > 0 &&
			(lostReason !== "restart_view_closed" || endedLater.lost === WORDS.lostViewClosed) &&
			narrow.look?.receipt?.exitCode === 0 &&
			lineIn(narrow.look.receipt, "company-mounted") && narrow.look.receipt.companyFolder?.company === "mounted",
		"the starter lost the root read while the machine ran with /company: Carol's run was refused every command (42501), " +
			"the core closed the view and the host restarted the guest (company none, heldBack), the refused open retired the " +
			"placement, and the machine started on a new disk; the boot's command is refused ended with the folder's lost",
	);
	const data = s.data ?? {};
	const toml = `data/${DATA_DB}/database.toml`;
	const question = `data/${DATA_DB}/queries/open.sql`;
	const answered = (r) => r?.exitCode === 0 && r.answer !== null && typeof r.answer === "object" && !Array.isArray(r.answer);
	const rowsWith = (r, ...titles) =>
		Array.isArray(r?.answer?.rows) && titles.every((t) => r.answer.rows.some((row) => Array.isArray(row) && row.includes(t)));
	const p4Hellos = (data.hellos ?? []).filter((h) => h.machine === boot.lxdName);
	check(
		"dataStoreAndDoor",
		data.store?.ready === true && data.tls?.scheme === "https:" && /^[0-9A-F:]{95}$/.test(data.tls.caSha256 ?? "") &&
			data.probes?.wrongToken?.status === 401 && /^(UNABLE_TO_|SELF_SIGNED|DEPTH_ZERO)/.test(data.probes?.unpinned?.error ?? "") &&
			data.redeems?.length > 0 &&
			data.redeems.every((r) => r.publishable === true && r.bearer === false && r.as === "anon" && !r.refused && !r.error &&
				r.kind === "machine" && r.viewId === wake.view?.id && (r.database === DATA_DB || r.database === null)) &&
			data.door?.some((x) => x.status === 200 && /^\/v1\/run-data\/(describe|apply|query|change)$/.test(x.path)) &&
			p4Hellos.length > 0 && p4Hellos.every((h) => h.role === "data" && h.ok === true && h.viewId === wake.view?.id),
		"a throwaway store made from store/cluster.sql and template.sql; the gateway's run door over TLS answered 401 to a " +
			"wrong token and could not be reached without the throwaway CA pinned; every pass the gateway redeemed went as the " +
			"publishable key alone, as the anon role, in this run's database, and answered a machine pass of the second " +
			"boot's view; the folder service took p4's data hellos for that view and the door answered its calls",
	);
	check(
		"dataCommand",
		data.write?.receipt?.exitCode === 0 && Object.keys(DATA_FILES).every((p) => data.write.saved?.[`data/${DATA_DB}/${p}`] === 1) &&
			answered(data.apply) && data.apply.answer.applied === true &&
			same(data.apply.answer.results?.map((r) => `${r.name} ${r.state}`), ["001-tickets applied"]) &&
			answered(data.change) && data.change.answer.changed === 1 && rowsWith(data.change, "Second") &&
			answered(data.queryPlain) && rowsWith(data.queryPlain, "First", "Second") &&
			answered(data.describe) && JSON.stringify(data.describe.answer).includes(DATA_DB) &&
			answered(data.describeOne) && JSON.stringify(data.describeOne.answer).includes("tickets"),
		"a command wrote the database's files under /company/data and they were saved; then `data apply` applied 001, " +
			"`data change ... add-ticket title=Second points:=3` wrote a row and printed it, `data query` printed both rows, " +
			"and `data describe` (all, and the one database) answered",
	);
	const rd = data.reads ?? {};
	check(
		"dataReadTakenIn",
		/ --root \/root\/p4-data query /.test(data.query?.line ?? "") && answered(data.query) && data.query.by === "bob" &&
			rowsWith(data.query, "First", "Second") && rd.viewId === wake.view?.id && Array.isArray(rd.viewBefore) &&
			!rd.viewBefore.includes(question) && Array.isArray(rd.bobBefore) && !rd.bobBefore.includes(toml) &&
			!rd.bobBefore.includes(question) && rd.bobAfter?.includes(toml) && rd.bobAfter.includes(question) &&
			rd.viewAfter?.includes(toml) && rd.viewAfter.includes(question),
		"Bob's command asked the question with the texts read from a copy outside /company and printed the rows; before " +
			"it neither the view nor Bob's run had read the question, nor Bob's run database.toml; after its output was read, " +
			"the view's and Bob's run's read records hold both",
	);
	const heldOf = (r) => r?.answer?.results?.find((x) => x.name === "002-drop-points");
	const held = heldOf(data.held);
	const heldAgain = heldOf(data.heldAgain);
	check(
		"dataHeld",
		data.heldWrite?.receipt?.exitCode === 0 && data.heldWrite.saved?.[`data/${DATA_DB}/tables/002-drop-points.sql`] === 1 &&
			answered(data.held) && data.held.answer.applied === false && held?.state === "held" &&
			/^002-drop-points\.[0-9a-f]{64}\.[0-9a-f]{64}$/.test(held.allow ?? "") &&
			(held.destroys ?? []).some((x) => x.what === "dropped table column" && /tickets\.points$/.test(x.object ?? "")) &&
			answered(data.heldAgain) && heldAgain?.state === "held" && heldAgain.allow === held.allow &&
			data.heldUsage?.exitCode === 2 && data.heldUsage.doorCalls === 0 && answered(data.afterHeld) &&
			(data.afterHeld.answer.columns ?? []).includes("points") && rowsWith(data.afterHeld, "First", "Second") &&
			same(data.storeAfter?.steps, ["001-tickets"]) && data.storeAfter.points === 1 && data.storeAfter.tickets === 2 &&
			data.passes?.machine > 0 && data.passes.withAllow === 0,
		"a step that drops a column was held with its allow, twice, and what it would drop was named; `data apply` takes no " +
			"allow (exit 2, no call made); the column and both rows are still in the store, which has applied 001 only; no " +
			"machine pass carries an allow",
	);
	const other = data.other ?? {};
	check(
		"dataOtherMachineRefused",
		other.exitCode === 3 && other.stdout === "" && /cannot be reached from this machine now/.test(other.stderr ?? "") &&
			/did not match/.test(other.stderr ?? "") && other.hellos?.length > 0 &&
			other.hellos.every((h) => h.role === "data" && h.machine === refusals.intruder?.name && h.lookup === "found" &&
				h.viewId === wake.view?.id && h.ok === false && h.code === "VIEW_REFUSED") &&
			other.doorCalls === 0 && other.passCalls === 0 && other.redeems === 0 && answered(data.still) && rowsWith(data.still, "Second"),
		"the second VM, given the first machine's view file, ran `data` and got exit 3 with the refusal's words: the service " +
			"refused its hello VIEW_REFUSED for that VM, no pass was made and nothing reached the run door; the first machine " +
			"still asks",
	);
	const disk = data.disk ?? {};
	check(
		"dataSecretsNotOnMachine",
		disk.error === null && disk.status === 0 && disk.marker > 0 && Array.isArray(disk.secrets) &&
			["dataDoorToken", "dataCaKey", "dataDoorKey"].every((n) => disk.secrets.some((x) => x.name === n)) &&
			disk.secrets.every((x) => x.found === 0),
		"the first machine's whole disk, read on the host after a sync, holds the marker its command wrote and none of the run " +
			"door's token, the CA's or the door's key, the store's passwords or a data pass",
	);
	const deadlocks = deadlocksIn(evidence);
	check(
		"serviceClean",
		!evidence.error && !(evidence.cleanupErrors?.length > 0) && evidence.service?.bridgeExit === null &&
			!(evidence.service?.passErrors?.length > 0) && !evidence.service?.outcomes?.some((o) => o.state === "failed") &&
			deadlocks.length === 0,
		"no step failed, no host pass failed or threw, no SQL call deadlocked, the folder bridge ran to the end, and " +
			"everything this run made in-process closed" +
			(deadlocks.length > 0
				? `; deadlocks: ${deadlocks.map((d) => `t ${d.t} ${d.function} (${d.in.join(" in ") || "?"}) on ${d.lock ? `${d.lock.relation} ${d.lock.tuple}` : "?"}`).join("; ")}`
				: ""),
	);
	check(
		"noSecretsInEvidence",
		leaks.length === 0,
		"the record holds no holder token, view pass, service token, run door token, CA or door key, store password or data pass",
	);
	return checks;
}

class Database {
	constructor(cluster, name) {
		this.cluster = cluster;
		this.name = name;
		this.calls = {};
		this.failures = [];
	}
	query(sql) {
		return this.cluster.psql(this.name, sql, ["-qAt"]).trim();
	}
	json(sql) {
		const out = this.query(sql);
		return out ? JSON.parse(out) : null;
	}
	session(sql) {
		const child = this.cluster.spawnPsql(this.name, ["-qAt"]);
		let out = "";
		let err = "";
		child.stdout.on("data", (d) => {
			out += d;
		});
		child.stderr.on("data", (d) => {
			err += d;
		});
		child.stdin.end(sql);
		return new Promise((done, fail) => {
			child.on("error", fail);
			child.on("close", (code) => (code === 0 ? done(out.trim()) : fail(new Error(err.trim() || `psql exit ${code}`))));
		});
	}
	async rpc(method, args, claims = SERVICE) {
		assert(/^qorpera_[a-z0-9_]+$/.test(method));
		const parameters = Object.entries(args).map(([name, value]) => {
			assert(/^p_[a-z][a-z0-9_]*$/.test(name));
			return `${name}=>${literal(value)}`;
		});
		this.calls[method] = (this.calls[method] ?? 0) + 1;
		const out = await this.session(`\\set VERBOSITY verbose
begin;
select set_config('request.jwt.claims', ${literal(JSON.stringify(claims))}, true) \\g /dev/null
select to_jsonb(public.${method}(${parameters.join(",")}));
commit;
`);
		return out ? JSON.parse(out) : null;
	}
	async asAnon(method, args) {
		assert(/^qorpera_[a-z0-9_]+$/.test(method));
		const parameters = Object.entries(args).map(([name, value]) => {
			assert(/^p_[a-z][a-z0-9_]*$/.test(name));
			return `${name}=>${literal(value)}`;
		});
		this.calls[`anon:${method}`] = (this.calls[`anon:${method}`] ?? 0) + 1;
		const out = await this.session(`\\set VERBOSITY verbose
begin;
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true) \\g /dev/null
select jsonb_build_object('as', current_user, 'answer', to_jsonb(public.${method}(${parameters.join(",")})));
commit;
`);
		return JSON.parse(out);
	}
	async asRun(binding, expression) {
		const out = await this.session(`\\set VERBOSITY verbose
begin;
select set_config('request.jwt.claims', ${literal(JSON.stringify(SERVICE))}, true) \\g /dev/null
select set_config('qorpera_test.base_binding', ${literal(JSON.stringify(binding))}, true) \\g /dev/null
select to_jsonb(${expression});
commit;
`);
		return out ? JSON.parse(out) : null;
	}
}

function postgrest(db) {
	return postgrestEndpoints(db, {
		queryClocks: async (ids) =>
			JSON.parse(
				await db.session(`select coalesce(jsonb_agg(jsonb_build_object('environment_id', environment_id,
					'last_seq', last_seq)), '[]') from public.qorpera_folder_clocks
					where environment_id = any(${literal(`{${ids.join(",")}}`)}::uuid[]);`),
			),
		onError: (failed, error, method) => {
			if (db.failures.length >= 2000) return;
			const why = sqlError(error?.message ?? "");
			db.failures.push({
				t: elapsed(),
				method,
				code: failed.value.code,
				details: failed.value.details,
				message: failed.value.message.slice(0, 300),
				in: why?.functions ?? [],
				lock: why?.lock ?? null,
				...(failed.value.code === "40P01" ? { waits: why?.details ?? null } : {}),
			});
		},
	});
}

const started = Date.now();
const elapsed = () => Math.round((Date.now() - started) / 100) / 10;
const say = (line) => process.stdout.write(`P4 ${elapsed()}s ${line}\n`);

const NAS_STAND_IN = `export function createCodingNasStorage(policy) {
	const controlPath = \`\${policy.rootPath}/control\`;
	return { controlPath, async assertControl() {}, async prepareControl() { return controlPath; }, async prepare() {}, async assert() {} };
}`;

async function bundle(work) {
	const modulePath = join(work, "p4-code.mjs");
	await build({
		absWorkingDir: repositoryRoot,
		stdin: {
			resolveDir: repositoryRoot,
			contents: [
				'export {createControlServer} from "./packages/object-gateway/src/folder-service/control.ts";',
				'export {httpsDataDoor} from "./packages/object-gateway/src/folder-service/data-door.ts";',
				'export {createFolderServer} from "./packages/object-gateway/src/folder-service/server.ts";',
				'export {FolderService} from "./packages/object-gateway/src/folder-service/service.ts";',
				'export {FolderStaging, GatewayUploads} from "./packages/object-gateway/src/folder-service/staging.ts";',
				'export {MountGrants} from "./packages/object-gateway/src/folder-service/mounts.ts";',
				'export {NasObjects} from "./packages/object-gateway/src/folder-service/objects.ts";',
				'export {SupabaseFolderCore} from "./packages/object-gateway/src/folder-service/core.ts";',
				'export {FileSystemObjectStore} from "./packages/object-gateway/src/object-store.ts";',
				'export {PlatformFolderWriter} from "./packages/object-gateway/src/platform-folder-writer.ts";',
				'export {createObjectGatewayHandler} from "./packages/object-gateway/src/service.ts";',
				'export {SupabaseObjectAuthority} from "./packages/object-gateway/src/supabase-authority.ts";',
				'export {LxdCompanyMachineHost} from "./packages/runner-orchestrator/src/company-machine-host.ts";',
				'export {UnixFolderControl} from "./packages/runner-orchestrator/src/folder-control.ts";',
				'export {LxdUnixClient} from "./packages/runner-orchestrator/src/lxd-client.ts";',
				'export {lxdCompanyMachineName} from "./packages/runner-orchestrator/src/company-machine.ts";',
				'export {CodingExecutorHttpControl} from "./deploy/coding-worker/control.ts";',
				'export {MachineCommandRouter} from "./deploy/coding-worker/machine-command-routing.ts";',
				'export {authorizeMachineCommand} from "./deploy/coding-worker/machine-command-authority.ts";',
				'export {proveNativeBinding} from "./deploy/coding-worker/command-authority.ts";',
				'export {HttpCloudCodingCommandService} from "./packages/runtime/src/cloud-coding-command-http.ts";',
				'export {CLOUD_MACHINE_TOOL_VERSION, createHttpCloudMachineCommandGateway} from "./packages/runtime/src/cloud-machine-command-http.ts";',
				'export {cloudNativeToolOperationEnvelope} from "./packages/runtime/src/cloud-native-tool-operations.ts";',
				'export {parseCloudNativeToolAuthority} from "./packages/runtime/src/cloud-native-tool-authority.ts";',
				'export {CLOUD_MACHINE_FOLDER_LOST} from "./packages/contracts/src/cloud-machine.ts";',
			].join("\n"),
		},
		plugins: [
			{
				name: "p4-coding-nas-stand-in",
				setup(builder) {
					builder.onResolve({ filter: /^\.\/coding-storage\.ts$/ }, (args) =>
						args.importer.endsWith("company-machine-host.ts") ? { path: "coding-storage", namespace: "p4-nas" } : undefined,
					);
					builder.onLoad({ filter: /.*/, namespace: "p4-nas" }, () => ({ contents: NAS_STAND_IN, loader: "js" }));
				},
			},
		],
		platform: "node",
		format: "esm",
		target: "node22",
		bundle: true,
		outfile: modulePath,
		logLevel: "silent",
	});
	return import(pathToFileURL(modulePath).href);
}

async function until(label, probe, { timeoutMs, everyMs = 2000, signal }) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		signal?.throwIfAborted();
		const value = await probe();
		if (value) return value;
		if (Date.now() > deadline) throw new Error(`P4_TIMEOUT: ${label}`);
		await sleep(everyMs, undefined, { signal });
	}
}

function lxc(project, args, { timeoutMs = 600_000 } = {}) {
	return new Promise((answered) => {
		const child = spawn("lxc", ["--force-local", "--project", project, ...args], {
			stdio: ["ignore", "pipe", "pipe"],
			timeout: timeoutMs,
		});
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8").on("data", (d) => {
			stdout += d;
		});
		child.stderr.setEncoding("utf8").on("data", (d) => {
			stderr = (stderr + d).slice(-2000);
		});
		child.on("error", (error) => answered({ status: null, stdout, stderr: String(error.message).slice(0, 2000) }));
		child.on("close", (status) => answered({ status, stdout, stderr }));
	});
}

const receiptOf = (r) =>
	r
		? { state: r.state, exitCode: r.exitCode, output: r.output, totalBytes: r.log?.totalBytes, companyFolder: r.companyFolder ?? null }
		: null;

// WHY: uutils date on Ubuntu 26.04 prints unpadded nanoseconds for %3N, so divide %s%N instead.
export const msFromNanoseconds = (text) =>
	/^[0-9]{19,}$/.test(text) ? Number(BigInt(text) / 1_000_000n) : Number.NaN;

async function guestClock(project, name) {
	let best = null;
	for (let i = 0; i < 5; i++) {
		const before = Date.now();
		const said = await lxc(project, ["exec", name, "--", "date", "+%s%N"], { timeoutMs: 30_000 });
		const after = Date.now();
		const guest = msFromNanoseconds(said.stdout.trim());
		if (said.status !== 0 || !Number.isSafeInteger(guest)) continue;
		const sample = { offsetMs: guest - Math.round((before + after) / 2), uncertaintyMs: Math.ceil((after - before) / 2) };
		if (!best || sample.uncertaintyMs < best.uncertaintyMs) best = sample;
	}
	if (!best) throw new Error(`P4: no clock from ${name}`);
	return best;
}

export function parseVsockListener(line) {
	const local = /^(\*|\d+):(\d+)$/.exec(line.split(" ")[4] ?? "");
	const processes = [...line.matchAll(/\("([^"]*)",pid=(\d+),fd=\d+\)/g)].map(([, name, pid]) => ({ name, pid: Number(pid) }));
	return { cid: local ? local[1] : null, port: local ? Number(local[2]) : null, processes };
}

export function parseSocketUnits(text) {
	const units = {};
	for (const line of String(text).split("\n")) {
		const [listen, unit] = line.trim().split(/\s+/);
		const vsock = /^vsock:[^:]*:(\d+)$/.exec(listen ?? "");
		if (vsock && unit?.endsWith(".socket")) units[vsock[1]] = unit;
	}
	return units;
}

function readOnly(command, args) {
	return new Promise((done) => {
		const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
		let out = "";
		child.stdout.setEncoding("utf8").on("data", (d) => {
			out += d;
		});
		child.on("error", (error) => done({ status: null, out: "", error: error.message }));
		child.on("close", (status) => done({ status, out }));
	});
}

async function vsockOwners() {
	const [ss, virt, sockets] = await Promise.all([
		readOnly("ss", ["-H", "-l", "-p", "--vsock"]),
		readOnly("systemd-detect-virt", ["--vm"]),
		readOnly("systemctl", ["list-sockets", "--all", "--no-legend", "--full"]),
	]);
	const lines = ss.out.split("\n").map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean).slice(0, 50);
	const units = parseSocketUnits(sockets.out);
	const exe = (pid) =>
		readOnly("readlink", [`/proc/${pid}/exe`]).then((said) => (said.status === 0 ? said.out.trim() : null));
	const listeners = await Promise.all(
		lines.map(async (line) => {
			const listener = parseVsockListener(line);
			for (const p of listener.processes) p.exe = await exe(p.pid);
			return { ...listener, unit: listener.port === null ? null : (units[listener.port] ?? null) };
		}),
	);
	return {
		virt: virt.out.trim() || null,
		virtExit: virt.status,
		lines,
		listeners,
		ssError: ss.error ?? (ss.status === 0 ? null : `ss exited ${ss.status}`),
	};
}

const VSOCK_PROBE = `python3 - <<'PY'
import errno, json, socket
from concurrent.futures import ThreadPoolExecutor
def probe(port):
    s = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
    s.settimeout(3)
    try:
        s.connect((2, port))
        return port, "answered"
    except socket.timeout:
        return port, "timeout"
    except OSError as e:
        return port, errno.errorcode.get(e.errno, str(e.errno))
    finally:
        s.close()
with ThreadPoolExecutor(64) as pool:
    said = list(pool.map(probe, range(1, 65536)))
errnos = {}
for _, how in said:
    if how not in ("answered", "timeout"):
        errnos[how] = errnos.get(how, 0) + 1
timeouts = [port for port, how in said if how == "timeout"]
print(json.dumps({"scanned": len(said), "answered": [port for port, how in said if how == "answered"],
    "timeoutCount": len(timeouts), "timeouts": timeouts[:50], "errnos": errnos}))
PY`;

export const NOW_MS = "now() { echo $(( $(date +%s%N) / 1000000 )); }";
const LOOP_COMMAND = [
	"f=/company/p4/loop.txt; n=0",
	NOW_MS,
	`trap 'n=$((n+1)); t=$(now); echo "$n last $t" > $f; echo "last $n $t"; exit 0' TERM`,
	"while [ $n -lt 60 ]; do",
	"ms=$(( $(now) % 10000 )); w=$(( 10000 - ms ))",
	`sleep "$((w / 1000)).$(printf %03d $((w % 1000)))" & wait $!`,
	`n=$((n+1)); t=$(now); echo "$n $t" > $f; echo "tick $n $t"`,
	"done",
].join("\n");

const STOP_LOOP_COMMAND = [
	"f=/company/p4/stop-loop.txt; n=0",
	NOW_MS,
	`trap 'n=$((n+1)); echo "$n last $(now)" > $f; exit 0' TERM`,
	`while :; do n=$((n+1)); echo "$n $(now)" > $f; sleep 0.5 & wait $!; done`,
].join("\n");

function runProgram(command, args, { input = null, timeoutMs = 120_000, maxOut = 1024 * 1024 } = {}) {
	return new Promise((done) => {
		const child = spawn(command, args, { stdio: [input === null ? "ignore" : "pipe", "pipe", "pipe"], timeout: timeoutMs });
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8").on("data", (d) => {
			if (stdout.length < maxOut) stdout += d;
		});
		child.stderr.setEncoding("utf8").on("data", (d) => {
			stderr = (stderr + d).slice(-2000);
		});
		child.on("error", (error) => done({ status: null, stdout, stderr: String(error.message).slice(0, 2000) }));
		child.on("close", (status) => done({ status, stdout, stderr }));
		if (input !== null) {
			child.stdin.on("error", () => undefined);
			child.stdin.end(input);
		}
	});
}

function keySecrets(secrets, name, pem) {
	const lines = pem.split("\n").filter((line) => line && !line.startsWith("-----"));
	secrets[name] = lines.join("");
	lines.forEach((line, i) => {
		secrets[`${name}${i + 1}`] = line;
	});
}

async function startCompanyData({ work, db, secrets, cleanups }) {
	const evidence = { store: { ready: false }, tls: {}, probes: {}, redeems: [], door: [], doorRequests: 0, hellos: [] };
	const container = `p4-data-store-${randomBytes(4).toString("hex")}`;
	const superPassword = randomBytes(16).toString("hex");
	const logins = {
		...Object.fromEntries(["admin", "keeper", "watch"].map((login) => [login, randomBytes(16).toString("hex")])),
		folderKey: randomBytes(32).toString("hex"),
	};
	secrets.dataStoreSuper = superPassword;
	for (const [name, value] of Object.entries(logins)) secrets[`dataStore:${name}`] = value;
	cleanups.push(async () => {
		await runProgram("docker", ["rm", "-f", "-v", container]);
	});
	const started = await runProgram("docker", [
		"run", "-d", "--name", container, "--cpus", "2", "--memory", "4g", "--shm-size", "256m",
		"-e", `POSTGRES_PASSWORD=${superPassword}`, ...POSTGRES_LOCALE, "-p", "127.0.0.1::5432", POSTGRES_IMAGE, "-c", "max_connections=100",
	]);
	if (started.status !== 0) throw new Error(`P4: the data store did not start: ${started.stderr}`);
	const published = (await runProgram("docker", ["port", container, "5432/tcp"])).stdout;
	const storePort = Number(/^127\.0\.0\.1:(\d+)$/m.exec(published)?.[1]);
	assert(storePort > 0, `P4: the data store has no loopback port: ${published}`);
	const inStore = (args, input = null) =>
		runProgram("docker", ["exec", ...(input === null ? [] : ["-i"]), container, "psql", "-X", "-q", "-h", "127.0.0.1", "-U", "postgres", ...args],
			{ input });
	let ready = false;
	for (let attempt = 0; attempt < 240 && !ready; attempt++) {
		ready = (await inStore(["-Atc", "select 1"])).status === 0;
		if (!ready) await sleep(250);
	}
	assert(ready, "P4: the data store did not become ready");
	checkLocale((await inStore(["-Atc", LOCALE_QUERY])).stdout);
	for (const [database, file, variables] of [
		["postgres", "cluster.sql", { admin_password: logins.admin, keeper_password: logins.keeper, watch_password: logins.watch }],
		["qorpera_company_template", "template.sql", {}],
	]) {
		const made = await inStore(
			["-d", database, "-v", "ON_ERROR_STOP=1", ...Object.entries(variables).flatMap(([name, value]) => ["-v", `${name}=${value}`])],
			readFileSync(join(repositoryRoot, "deploy", "company-data", "store", file)),
		);
		if (made.status !== 0) throw new Error(`P4: the data store's ${file}: ${made.stderr}`);
	}
	evidence.store = { ready: true, container, image: POSTGRES_IMAGE };

	const pki = join(work, "company-data-pki");
	mkdirSync(pki, { mode: 0o700 });
	const at = (name) => join(pki, name);
	const openssl = async (args) => {
		const said = await runProgram("openssl", args);
		if (said.status !== 0) throw new Error(`P4: openssl ${args[0]}: ${said.stderr}`);
	};
	const ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];
	await openssl(["req", "-x509", ...ec, "-keyout", at("ca.key"), "-out", at("ca.crt"), "-days", "2", "-subj", "/CN=P4 company data CA",
		"-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign"]);
	await openssl(["req", ...ec, "-keyout", at("door.key"), "-out", at("door.csr"), "-subj", "/CN=P4 run door"]);
	writeFileSync(at("door.ext"),
		"subjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n");
	await openssl(["x509", "-req", "-in", at("door.csr"), "-CA", at("ca.crt"), "-CAkey", at("ca.key"),
		"-set_serial", `0x${randomBytes(8).toString("hex")}`, "-days", "2", "-out", at("door.crt"), "-extfile", at("door.ext")]);
	const ca = readFileSync(at("ca.crt"), "utf8");
	const key = readFileSync(at("door.key"), "utf8");
	keySecrets(secrets, "dataCaKey", readFileSync(at("ca.key"), "utf8"));
	keySecrets(secrets, "dataDoorKey", key);
	secrets.dataDoorToken = token();

	let passes = 0;
	const redeemFetch = async (input, init = {}) => {
		const url = new URL(String(input));
		const entry = { t: elapsed(), path: url.pathname, publishable: init.headers?.apikey === PUBLISHABLE,
			bearer: init.headers?.authorization !== undefined, as: null };
		if (evidence.redeems.length < 400) evidence.redeems.push(entry);
		const reply = (status, value) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
		if (url.origin !== ORIGIN || url.pathname !== "/rest/v1/rpc/qorpera_data_pass_redeem" || init.method !== "POST" ||
			!entry.publishable || entry.bearer) {
			entry.refused = true;
			return reply(400, { code: "PGRST000", details: null, hint: null, message: "Not what the gateway calls" });
		}
		let pass = null;
		try {
			pass = JSON.parse(init.body)?.p_pass ?? null;
		} catch {}
		if (typeof pass === "string") secrets[`dataPass${++passes}`] = pass;
		try {
			const ran = await db.asAnon("qorpera_data_pass_redeem", { p_pass: pass });
			entry.as = ran.as;
			const kept = ran.answer;
			Object.assign(entry, kept
				? { kind: kept.kind ?? null, viewId: kept.viewId ?? null, machineId: kept.machineId ?? null, database: kept.database ?? null,
					allow: kept.allow ?? null, files: Array.isArray(kept.files) ? kept.files.map((f) => f.path) : null }
				: { kind: null });
			return reply(200, kept);
		} catch (error) {
			const failed = postgrestFailure(error?.message ?? "");
			entry.error = failed?.value.code ?? String(error?.message ?? error).slice(0, 200);
			return reply(failed?.status ?? 500, failed?.value ?? { message: "The stand-in failed" });
		}
	};
	const gateway = new Gateway({
		store: { host: "127.0.0.1", port: storePort, logins },
		platform: new Platform({ url: ORIGIN, publishableKey: PUBLISHABLE, fetch: redeemFetch }),
		runs: { token: secrets.dataDoorToken },
	});
	cleanups.push(() => gateway.close());
	const door = await serveRuns(gateway, { host: "127.0.0.1", port: 0, cert: readFileSync(at("door.crt"), "utf8"), key });
	cleanups.push(() => new Promise((closed) => {
		door.close(() => closed());
		door.closeAllConnections();
	}));
	door.on("request", (request, response) => {
		const entry = { n: ++evidence.doorRequests, t: elapsed(), method: request.method, path: request.url, status: null };
		if (evidence.door.length < 400) evidence.door.push(entry);
		response.on("finish", () => {
			entry.status = response.statusCode;
		});
	});
	const url = `https://127.0.0.1:${door.address().port}/`;
	evidence.tls = { scheme: new URL(url).protocol, caSha256: new X509Certificate(ca).fingerprint256 };
	const probe = (options) =>
		new Promise((done) => {
			const asked = httpsRequest({
				host: "127.0.0.1", port: door.address().port, method: "POST", path: "/v1/run-data/describe", agent: false,
				headers: { authorization: `Bearer ${token()}`, "content-type": "application/json", "content-length": "2" }, ...options,
			}, (response) => {
				response.resume();
				response.on("end", () => done({ status: response.statusCode }));
			});
			asked.on("error", (error) => done({ error: error?.code ?? String(error?.message ?? error).slice(0, 200) }));
			asked.end("{}");
		});
	evidence.probes = { wrongToken: await probe({ ca }), unpinned: await probe({}) };
	return {
		url, ca, token: secrets.dataDoorToken, evidence,
		storeSql: (sql, database) => inStore(["-d", database, "-Atc", sql]),
	};
}

async function scanDisk(pool, name, marker, secrets) {
	const base = `/var/snap/lxd/common/lxd/storage-pools/${pool}/virtual-machines`;
	let dir;
	try {
		dir = readdirSync(base).find((entry) => entry === name || entry.endsWith(`_${name}`));
	} catch (error) {
		return { error: String(error?.message ?? error).slice(0, 300) };
	}
	if (!dir) return { error: `no disk of ${name} under ${base}` };
	const image = join(base, dir, "root.img");
	const named = Object.entries(secrets).filter(([n, v]) => n.startsWith("data") && typeof v === "string" && v.length >= 16);
	const said = await runProgram("grep", ["-a", "-o", "-F", "-f", "-", image], {
		input: `${[marker, ...named.map(([, v]) => v)].join("\n")}\n`, timeoutMs: 20 * 60_000, maxOut: 4 * 1024 * 1024,
	});
	const found = said.stdout.split("\n").filter(Boolean);
	return {
		image: `${dir}/root.img`, bytes: statSync(image).size, status: said.status,
		error: said.status === 0 || said.status === 1 ? null : said.stderr.slice(0, 300),
		marker: found.filter((f) => f.includes(marker)).length,
		secrets: named.map(([n, v]) => ({ name: n, found: found.filter((f) => f.includes(v)).length })),
	};
}

async function prove(options, evidence, cleanups, secrets) {
	const signal = AbortSignal.timeout(150 * 60_000);
	const { project, pool, image, work } = options;
	const steps = evidence.steps;
	const code = await bundle(work);
	say("bundled the code under proof");

	const runs = {};
	for (const name of ["alice", "bob", "carol"]) {
		runs[name] = { token: token() };
		secrets[`holder:${name}`] = runs[name].token;
	}
	const nodeSha = sha256hex(`p4-test-machine-node:${project}`);
	const policy = {
		providerId: PROVIDER,
		providerPolicySha256: "f".repeat(64),
		project,
		imageFingerprint: image,
		bootstrapSha256: options.bootstrapSha256,
		storagePool: pool,
		network: "qagent0",
	};

	const database = await hostedDatabase(DATABASE);
	cleanups.push(async () => database.close());
	const db = new Database(database.cluster, DATABASE);
	const expanded = expandTestFixture("628_runtime_company_machines.test.sql", (name) =>
		readFileSync(join(repositoryRoot, "supabase", "tests", name), "utf8"),
	);
	const fixture = db.query(
		fixtureSql(expanded, {
			project,
			nodeSha,
			policy,
			leaseSha: Object.fromEntries(Object.entries(runs).map(([name, run]) => [name, sha256hex(run.token)])),
		}),
	);
	for (const [, name, value] of fixture.matchAll(/^@@p4-([a-z]+) (.*)$/gm)) runs[name].binding = JSON.parse(value);
	for (const name of Object.keys(runs)) assert(runs[name].binding?.runId, `P4: no binding for ${name}`);
	evidence.runs = Object.fromEntries(
		Object.entries(runs).map(([name, run]) => [name, { runId: run.binding.runId, jobId: run.binding.jobId, staffAgentId: STAFF[name] }]),
	);
	say(`fixture: company ${ENV}, runs ${Object.values(runs).map((r) => r.binding.runId).join(", ")}`);

	let observed = Promise.resolve();
	const observeNode = (step = {}) => {
		observed = observed.catch(() => undefined).then(async () => {
			step.calling = "qorpera_runtime_node_inventory_context";
			const context = await db.asRun(runs.alice.binding, `public.qorpera_runtime_node_inventory_context(${literal(NODE_ID)})`);
			step.calling = "p4.mc_observe_with";
			await db.asRun(runs.alice.binding,
				`p4.mc_observe_with(${literal(NODE_ID)}, ${literal(nodeSha)}, 16000, 68719476736, ${literal(context)})`);
		});
		return observed;
	};
	const keeper = { renewals: 0, errors: [], stop: false };
	for (const run of Object.values(runs)) run.session = "2".repeat(64);
	let rotated = Date.now();
	const failedKeep = (name, error) => {
		if (keeper.errors.length >= 50) return;
		const why = sqlError(error?.message ?? "");
		keeper.errors.push(why
			? { t: elapsed(), function: name, code: why.code, message: why.message.slice(0, 200), waits: why.details, lock: why.lock, in: why.functions }
			: { t: elapsed(), function: name, error: String(error?.message ?? error).slice(0, 400) });
	};
	const keep = async () => {
		const rotate = Date.now() - rotated > 5 * 60_000;
		if (rotate) rotated = Date.now();
		for (const run of Object.values(runs)) {
			const b = run.binding;
			const lease = sha256hex(run.token);
			let calling = null;
			try {
				if (rotate) {
					const next = randomBytes(32).toString("hex");
					calling = "qorpera_heartbeat_runner";
					await db.rpc("qorpera_heartbeat_runner", {
						p_runner_id: b.runnerId, p_current_token_sha256: run.session, p_next_token_sha256: next, p_renewal_id: randomUUID(),
					});
					run.session = next;
				}
				calling = "qorpera_renew_runner_job";
				await db.rpc("qorpera_renew_runner_job", {
					p_runner_id: b.runnerId, p_session_token_sha256: run.session, p_job_id: b.jobId, p_lease_token_sha256: lease,
				});
				calling = "qorpera_renew_native_provider_connection_lease";
				await db.rpc("qorpera_renew_native_provider_connection_lease", {
					p_lease_id: b.leaseId, p_runner_id: b.runnerId, p_session_token_sha256: run.session, p_job_id: b.jobId,
					p_lease_token_sha256: lease, p_lease_seconds: 120,
				});
				keeper.renewals++;
			} catch (error) {
				failedKeep(calling, error);
			}
		}
		const observing = {};
		try {
			await observeNode(observing);
		} catch (error) {
			failedKeep(observing.calling, error);
		}
	};
	const keeping = (async () => {
		while (!keeper.stop) {
			await keep();
			await sleep(20_000).catch(() => undefined);
		}
	})();
	cleanups.push(async () => {
		keeper.stop = true;
		await keeping;
	});
	evidence.keeper = keeper;

	const stand = postgrest(db);
	const store = new code.FileSystemObjectStore(join(work, "objects"));
	const replication = {
		async uploadWithAuthority(profile, hash, bytes, callbacks) {
			await callbacks.authorize();
			const result = await store.put(profile, hash, bytes);
			await callbacks.confirm();
			return result;
		},
	};
	const authority = new code.SupabaseObjectAuthority({
		projectUrl: ORIGIN, publishableKey: STAND_IN, secretKey: STAND_IN, fetch: stand.fetch,
	});
	secrets.objectsToken = token();
	secrets.controlToken = token();
	const gatewayServer = createServer(
		code.createObjectGatewayHandler({
			store, authority, controlToken: secrets.controlToken, replication,
			folderServiceObjects: { token: secrets.objectsToken, authority },
		}),
	);
	await new Promise((listening, failed) => {
		gatewayServer.once("error", failed);
		gatewayServer.listen(0, "127.0.0.1", listening);
	});
	cleanups.push(() => new Promise((closed) => gatewayServer.close(() => closed())));
	const member = { kind: "member", userId: OWNER };
	const writer = new code.PlatformFolderWriter({ authority: { publisher: (m, a) => db.rpc(m, a) }, actor: member, store, replication });
	const seedFile = await writer.stage(ENV, new TextEncoder().encode(SEED), { mediaType: "text/markdown", executable: false }, signal);
	const seeded = await db.rpc("qorpera_folder_commit", {
		p_environment_id: ENV, p_actor: member, p_operation_key: `member:${OWNER}:p4-seed-001`,
		p_units: [{ op: "mkdir", path: "p4" }, { op: "write", path: "p4/seed.md", file: seedFile }],
	});
	assert(seeded?.units?.every((u) => u.outcome === "saved"), `P4: the seed did not save: ${JSON.stringify(seeded)}`);
	say(`seeded p4/seed.md at seq ${seeded.seq}`);
	const companyData = await startCompanyData({ work, db, secrets, cleanups });
	steps.data = companyData.evidence;
	say("company data: the store, the gateway and its run door are up");

	const opens = [];
	const serviceLog = [];
	const log = (line) => {
		serviceLog.push(`${elapsed()} ${line}`);
		if (serviceLog.length > 400) serviceLog.shift();
	};
	const core = new code.SupabaseFolderCore({ projectUrl: ORIGIN, secretKey: STAND_IN, transport: stand.transport });
	const objects = new code.NasObjects({ root: join(work, "objects"), cacheBytes: 64 * 1024 * 1024 });
	const uploads = new code.GatewayUploads({ url: `http://127.0.0.1:${gatewayServer.address().port}/`, token: secrets.objectsToken });
	const service = new (class extends code.FolderService {
		async open(hello, bridge) {
			const entry = { t: elapsed(), viewId: hello.viewId, role: hello.role, cid: bridge.cid, lookup: bridge.lookup,
				machine: bridge.machine?.name ?? null };
			opens.push(entry);
			try {
				const handle = await super.open(hello, bridge);
				entry.ok = true;
				return handle;
			} catch (error) {
				entry.ok = false;
				entry.code = error?.code ?? String(error?.message ?? error).slice(0, 200);
				throw error;
			}
		}
		data(hello, bridge) {
			const entry = { t: elapsed(), viewId: hello.viewId, role: hello.role, cid: bridge.cid, lookup: bridge.lookup,
				machine: bridge.machine?.name ?? null };
			if (companyData.evidence.hellos.length < 400) companyData.evidence.hellos.push(entry);
			try {
				const handle = super.data(hello, bridge);
				entry.ok = true;
				return handle;
			} catch (error) {
				entry.ok = false;
				entry.code = error?.code ?? String(error?.message ?? error).slice(0, 200);
				throw error;
			}
		}
	})({
		core, objects, grants: new code.MountGrants([], [], [], [], [project]),
		staging: new code.FolderStaging(core, uploads, objects), log,
		dataDoor: code.httpsDataDoor({ url: companyData.url, ca: companyData.ca, token: companyData.token }),
	});
	const controlPath = join(work, "control.sock");
	const folderPath = join(work, "folder.sock");
	const controlServer = code.createControlServer({ target: service, path: controlPath, executorUid: 0, log });
	const folderServer = code.createFolderServer(service, log);
	for (const [server, path] of [[controlServer, controlPath], [folderServer, folderPath]]) {
		await new Promise((listening, failed) => {
			server.once("error", failed);
			server.listen(path, listening);
		});
		chmodSync(path, 0o600);
		cleanups.push(() => new Promise((closed) => server.close(() => closed())));
	}
	service.start();
	cleanups.push(async () => service.stop());
	const bridge = spawn(
		options.folderBinary,
		["bridge", "--service", `unix:${folderPath}`, "--listen", "vsock:any:5250", "--lxd-socket", "/var/snap/lxd/common/lxd/unix.socket"],
		{ stdio: ["ignore", "pipe", "pipe"] },
	);
	const bridgeLog = [];
	let stopping = false;
	evidence.service = { bridgeExit: null };
	for (const stream of [bridge.stdout, bridge.stderr])
		stream.on("data", (d) => {
			for (const line of String(d).split("\n").filter(Boolean)) {
				bridgeLog.push(`${elapsed()} ${line.slice(0, 300)}`);
				if (bridgeLog.length > 200) bridgeLog.shift();
			}
		});
	bridge.on("exit", (status, sig) => {
		if (!stopping) evidence.service.bridgeExit = { status, signal: sig };
	});
	cleanups.push(async () => {
		stopping = true;
		if (bridge.exitCode === null && bridge.signalCode === null) {
			bridge.kill("SIGTERM");
			await new Promise((exited) => bridge.once("exit", exited));
		}
	});
	say("folder service and bridge up");

	const ops = [];
	const tags = new AsyncLocalStorage();
	const inner = new code.UnixFolderControl(controlPath);
	const folder = {
		held: false,
		async op(op, machine, detail, call) {
			const tag = tags.getStore();
			const entry = { t: elapsed(), at: Date.now(), op, machine, ...detail, by: tag?.by ?? null, byCommand: tag?.commandId ?? null };
			ops.push(entry);
			if (folder.held && (op === "boundary" || op === "closeWindow")) {
				entry.answer = "held";
				throw new Error("FOLDER_CONTROL_UNANSWERED");
			}
			try {
				const answer = await call();
				entry.answer = answer ?? "ok";
				entry.answeredAt = Date.now();
				return answer;
			} catch (error) {
				entry.error = error?.code ?? String(error?.message ?? error).slice(0, 200);
				throw error;
			}
		},
		boundary: (machine, final, s) => folder.op("boundary", machine, { final: [...final] }, () => inner.boundary(machine, final, s)),
		restarted: (machine, s) => folder.op("restarted", machine, {}, () => inner.restarted(machine, s)),
		openWindow: (machine, window, s) =>
			folder.op("openWindow", machine, { commandId: window.commandId, runId: window.runId }, () => inner.openWindow(machine, window, s)),
		closeWindow: (machine, commandId, s) =>
			folder.op("closeWindow", machine, { commandId }, () => inner.closeWindow(machine, commandId, s)),
	};
	const journalRoot = join(work, "nas", "control");
	mkdirSync(journalRoot, { recursive: true, mode: 0o700 });
	chmodSync(join(work, "nas"), 0o700);
	chmodSync(journalRoot, 0o700);
	assert.equal(realpathSync(journalRoot), journalRoot);
	const lxd = new code.LxdUnixClient();
	const lxdOps = [];
	const recordedLxd = new Proxy(lxd, {
		get(target, property) {
			if (property === "submitInstanceOperation")
				return async (project, operation, s) => {
					const entry = { t: elapsed(), at: Date.now(), action: operation?.action ?? null,
						name: operation?.name ?? operation?.request?.name ?? null, force: operation?.force === true };
					if (lxdOps.length < 400) lxdOps.push(entry);
					try {
						const submitted = await target.submitInstanceOperation(project, operation, s);
						entry.submittedAt = Date.now();
						return submitted;
					} catch (error) {
						entry.error = String(error?.message ?? error).slice(0, 200);
						throw error;
					}
				};
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const handovers = [];
	const control = new code.CodingExecutorHttpControl({ supabaseUrl: `${ORIGIN}/`, serviceRoleKey: STAND_IN, fetch: stand.fetch });
	const host = new code.LxdCompanyMachineHost({
		control, owner: EXECUTOR, machineIdSha256: nodeSha, policy,
		client: nicStandIn(recordedLxd, new Map(), keepHandover(handovers, secrets)), journalRoot,
		storagePolicy: {
			schema: "qorpera.coding-nas-policy/v1", mountPoint: join(work, "nas"), source: "192.0.2.1:/p4", serverAddress: "192.0.2.1",
			rootPath: join(work, "nas"),
		},
		helperSha256: options.helperSha256, folder, agentPlug: async () => "0e:51:0a:d2:01:0a",
		// WHY: Nested VMs can exceed the 180s default guest-ready timeout under parallel boot load.
		guestReadyTimeoutMs: 900_000,
	});
	const router = new code.MachineCommandRouter({
		owner: EXECUTOR, providerId: PROVIDER, peers: [], control,
		credential: async () => {
			throw new Error("P4_NO_PEERS");
		},
		executeLocal: (request, authority, s) =>
			tags.run({ by: request.action, commandId: request.input.commandId }, () =>
				host.command(
					{ machineId: authority.machineId, placementId: authority.placementId, commandId: request.input.commandId,
						inputSha256: authority.inputSha256, bootId: authority.bootId, runId: authority.runId,
						staffAgentId: authority.staffAgentId, requestedByUserId: authority.requestedByUserId },
					request.action === "start"
						? { action: "start", commandId: request.input.commandId, inputSha256: request.input.inputSha256,
							command: request.input.command, timeoutMs: request.input.timeoutMs }
						: request.action === "read" ? { action: "read", read: request.input } : { action: "cancel", commandId: request.input.commandId },
					s,
				),
			),
	});
	secrets.commandToken = token();
	const commands = new code.HttpCloudCodingCommandService({
		token: secrets.commandToken,
		proveBinding: (binding, holder, s) => code.proveNativeBinding(control, binding, holder, s),
		authorize: async () => {
			throw new Error("P4_NO_CODING_COMMANDS");
		},
		execute: async () => {
			throw new Error("P4_NO_CODING_COMMANDS");
		},
		machines: {
			authorize: (request, s) => code.authorizeMachineCommand(control, request, s),
			execute: (request, s) => router.execute(request, s),
		},
	});
	const port = await commands.start(signal);
	cleanups.push(() => commands.close());
	for (const run of Object.values(runs))
		run.gateway = code.createHttpCloudMachineCommandGateway({
			url: `http://127.0.0.1:${port}/`, token: secrets.commandToken, binding: run.binding,
			holder: () => `job.${run.binding.jobId}.${run.token}`, allowLoopback: true,
		});

	const outcomes = [];
	const passErrors = [];
	const passes = { paused: false, pauses: [], hooks: [], current: Promise.resolve() };
	let passing = true;
	const pauseNow = (why) => {
		if (!passes.paused) passes.pauses.push({ why, from: elapsed(), fromAt: Date.now() });
		passes.paused = true;
	};
	const pausePasses = async (why) => {
		pauseNow(why);
		await passes.current;
	};
	const resumePasses = () => {
		const last = passes.pauses.at(-1);
		if (passes.paused && last) Object.assign(last, { to: elapsed(), toAt: Date.now() });
		passes.paused = false;
	};
	const hearOutcome = async (why, match, { pause = false, timeoutMs = 10 * 60_000 } = {}) => {
		const hook = { why, match, pause };
		const heard = new Promise((resolve) => {
			hook.resolve = resolve;
		});
		passes.hooks.push(hook);
		const timer = new AbortController();
		try {
			return await Promise.race([
				heard,
				sleep(timeoutMs, undefined, { signal: AbortSignal.any([signal, timer.signal]) }).then(() => {
					throw new Error(`P4_TIMEOUT: ${why}`);
				}),
			]);
		} finally {
			timer.abort();
			passes.hooks = passes.hooks.filter((h) => h !== hook);
		}
	};
	const passLoop = (async () => {
		while (passing) {
			if (passes.paused) {
				await sleep(200).catch(() => undefined);
				continue;
			}
			let done;
			passes.current = new Promise((resolve) => {
				done = resolve;
			});
			try {
				const said = await tags.run({ by: "pass" }, () => host.pass(signal));
				for (const outcome of said) {
					const last = outcomes.findLast((o) => o.placementId === outcome.placementId);
					const { t: _t, at: _at, ...was } = last ?? {};
					if (!last || !same(was, outcome)) outcomes.push({ t: elapsed(), at: Date.now(), ...outcome });
					if (outcomes.length > 600) outcomes.splice(0, 100);
				}
				for (const hook of [...passes.hooks]) {
					const outcome = said.find((o) => hook.match(o));
					if (!outcome) continue;
					passes.hooks = passes.hooks.filter((h) => h !== hook);
					if (hook.pause) pauseNow(hook.why);
					hook.resolve({ t: elapsed(), at: Date.now(), ...outcome });
				}
			} catch (error) {
				if (passErrors.length < 100) passErrors.push({ t: elapsed(), error: String(error?.message ?? error).slice(0, 300) });
			} finally {
				done();
			}
			if (!passes.paused) await sleep(2000).catch(() => undefined);
		}
	})();
	cleanups.push(async () => {
		passing = false;
		passes.paused = false;
		await passLoop;
	});
	evidence.service = { ...evidence.service, opens, ops, outcomes, passErrors, rpcCalls: db.calls, rpcFailures: db.failures,
		serviceLog, bridgeLog, pauses: passes.pauses, lxdOps };

	let machineId;
	const p4 = { name: MACHINE, get id() { return machineId; } };
	const views = (id = machineId) =>
		db.json(`select coalesce(jsonb_agg(jsonb_build_object('id', id, 'kind', kind, 'state', state, 'bootId', boot_id,
			'placementId', placement_id, 'runId', run_id, 'staffAgentId', staff_agent_id, 'memberUserId', member_user_id,
			'createdAt', created_at, 'closedAt', closed_at, 'closeReason', close_reason) order by created_at), '[]')
			from public.qorpera_folder_views where company_machine_id = ${literal(id)}`);
	const commandRows = (id = machineId) =>
		db.json(`select coalesce(jsonb_agg(jsonb_build_object('id', id, 'runId', run_id, 'staffAgentId', staff_agent_id,
			'placementId', placement_id, 'state', state, 'exitCode', exit_code, 'startedAt', started_at, 'endedAt', ended_at,
			'endedAtMs', (extract(epoch from ended_at) * 1000)::bigint, 'folderLostReason', folder_lost_reason) order by started_at), '[]')
			from public.qorpera_company_machine_commands where machine_id = ${literal(id)}`);
	const commits = () =>
		db.json(`select coalesce(jsonb_agg(jsonb_build_object('seq', c.seq, 'operationKey', c.operation_key,
			'actorKind', c.actor_kind, 'actorId', c.actor_id, 'requesterKind', c.requester_kind, 'requesterId', c.requester_id,
			'runId', c.run_id, 'turnRunId', c.turn_run_id, 'viewId', c.view_id, 'viewKind', c.view_kind,
			'createdAtMs', (extract(epoch from c.created_at) * 1000)::bigint,
			'credits', to_jsonb(c.credits), 'units', (select coalesce(jsonb_agg(jsonb_build_object('op', u ->> 'op', 'path', u ->> 'path',
				'credits', u -> 'credits', 'outcome', u ->> 'outcome', 'reason', u ->> 'reason', 'version', u ->> 'version',
				'fileSha256', (select v.file_sha256 from public.qorpera_folder_path_versions v where v.version = case
					when u ->> 'version' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then (u ->> 'version')::uuid end))), '[]')
				from jsonb_array_elements(c.units) u)) order by c.seq), '[]')
			from public.qorpera_folder_commits c where c.environment_id = ${literal(ENV)} and c.view_id is not null`);
	const placements = (id) =>
		db.json(`select coalesce(jsonb_agg(jsonb_build_object('id', id, 'schema', binding ->> 'schema',
			'repositoryWorkerId', binding ? 'repositoryWorkerId', 'bootId', boot_id, 'runningAt', running_at,
			'retiredAt', retired_at, 'removedAt', removed_at, 'folderUncheckedAt', folder_unchecked_at,
			'folderRetireReason', folder_retire_reason) order by created_at, id), '[]')
			from public.qorpera_company_machine_placements where machine_id = ${literal(id)}`);
	const machineRow = (name) =>
		db.json(`select jsonb_build_object('id', id, 'desiredState', desired_state, 'removedAt', removed_at)
			from public.qorpera_company_machines where name = ${literal(name)} order by created_at desc limit 1`);
	const readsRoot = (agent) =>
		db.query(`select public.qorpera_folder_reads_root(f.environment_id, f.profile_id, ${literal(agent)}::uuid, ${literal(OWNER)}::uuid)
			from public.qorpera_company_files f where f.environment_id = ${literal(ENV)}`) === "t";
	const revokeRoot = (agent) =>
		db.json(`begin;
			set local session_replication_role = replica;
			with revoked as (update public.qorpera_company_path_grants set revoked_at = clock_timestamp()
				where principal_kind = 'staff_agent' and principal_id = ${literal(agent)} and revoked_at is null returning revoked_at)
			select jsonb_build_object('count', count(*), 'since', min(revoked_at)) from revoked;
			commit;`);
	const restoreRoot = (agent, since) =>
		Number(db.query(`begin;
			set local session_replication_role = replica;
			with restored as (update public.qorpera_company_path_grants set revoked_at = null
				where principal_kind = 'staff_agent' and principal_id = ${literal(agent)} and revoked_at >= ${literal(since)}::timestamptz
				returning 1)
			select count(*) from restored;
			commit;`));
	const openFailures = (from) => db.failures.slice(from).filter((f) => f.method === "qorpera_folder_view_open");
	const entries = (path) =>
		Number(db.query(`select count(*) from public.qorpera_folder_entries where environment_id = ${literal(ENV)}
			and key_text = public.qorpera_folder_key(${literal(path)}) and kind <> 'claim'`));
	const readPaths = (table, column, id) =>
		db.json(`select coalesce(jsonb_agg(distinct x ->> 'path' order by x ->> 'path'), '[]')
			from public.${table} rec, jsonb_array_elements(rec.reads) x where rec.${column} = ${literal(id)}`);
	const commandRow = (id, mach = p4) => commandRows(mach.id).find((row) => row.id === id);
	const folderOutcome = (label, at, mach, match, timeoutMs = 15 * 60_000) =>
		until(label, () => {
			const ids = new Set(placements(mach.id).map((p) => p.id));
			return outcomes.find((o) => o.at >= at && ids.has(o.placementId) && match(o));
		}, { timeoutMs, signal });
	const mountedSince = (at, mach = p4) =>
		folderOutcome(`${mach.name}'s folder mounts after ${elapsed()}s`, at, mach, (o) => o.folder === MOUNTED);
	const refusalOf = (error) => {
		const folderLost = typeof error?.folderLost === "string" ? error.folderLost : null;
		return { t: elapsed(), message: String(error?.message ?? error).slice(0, 300), code: typeof error?.code === "string" ? error.code : null,
			folderLost, lost: folderLost ? (code.CLOUD_MACHINE_FOLDER_LOST[folderLost] ?? null) : null };
	};
	assert.equal(code.CLOUD_MACHINE_FOLDER_LOST.restart_view_closed, WORDS.lostViewClosed, "P4: the folder's lost words changed");

	const machineRun = async (who, key, command, input, mach = p4) => {
		const run = runs[who];
		let inputSha256 = input?.inputSha256;
		const commandId = input?.commandId ?? randomUUID();
		if (!input) {
			const described = await db.rpc("qorpera_describe_native_tool_authority", { p_binding: run.binding });
			const identity = code.parseCloudNativeToolAuthority(
				{ schema: "qorpera.native-tool-authority/v1", identity: described.identity, validForMs: 1 },
				run.binding,
			).identity;
			inputSha256 = sha256hex(
				code.cloudNativeToolOperationEnvelope(identity, {
					tool: "machine_run", toolVersion: code.CLOUD_MACHINE_TOOL_VERSION, logicalOperationKey: key,
					arguments: { operationKey: key, machine: mach.name, command, notify: false },
					target: { realm: "company_machine", machineId: mach.id }, requiresCompanyRevision: false,
				}),
			);
			await db.rpc("qorpera_begin_native_tool_operation", {
				p_binding: run.binding, p_receipt_id: commandId, p_logical_operation_key: `machine_run:${key}`,
				p_input_sha256: inputSha256, p_downstream_idempotency_sha256: "5".repeat(64), p_requires_company_revision: false,
			});
		}
		const startInput = { commandId, inputSha256, command, timeoutMs: null, notify: false };
		let receipt = null;
		let refusal = null;
		let refused = null;
		try {
			receipt = await run.gateway.start({ machineId: mach.id }, startInput, signal);
		} catch (error) {
			refusal = String(error?.message ?? error);
			refused = refusalOf(error);
		}
		if (!input)
			await db.rpc("qorpera_complete_native_tool_operation", {
				p_binding: run.binding, p_receipt_id: commandId, p_input_sha256: inputSha256,
				p_result: receipt ?? { error: refusal },
			});
		say(`${who} ${key}: ${receipt ? `start ${receipt.state}` : `refused ${refusal}`}`);
		return { commandId, input: startInput, receipt: receiptOf(receipt), refusal, refused };
	};
	const read = async (who, commandId, mach = p4) =>
		receiptOf(await runs[who].gateway.read({ machineId: mach.id }, { commandId }, signal));
	const tryRead = async (who, commandId, mach = p4) => {
		try {
			return { receipt: await read(who, commandId, mach), at: Date.now() };
		} catch (error) {
			return { refused: refusalOf(error), at: Date.now() };
		}
	};
	const tryCancel = async (who, commandId, mach = p4) => {
		try {
			return { receipt: receiptOf(await runs[who].gateway.cancel({ machineId: mach.id }, commandId, signal)), at: Date.now() };
		} catch (error) {
			return { refused: refusalOf(error), at: Date.now() };
		}
	};
	const readDone = (who, commandId, timeoutMs = 180_000, mach = p4) =>
		until(`${who}'s command ${commandId} ends`, async () => {
			const receipt = await read(who, commandId, mach);
			return receipt.state === "running" ? null : receipt;
		}, { timeoutMs, signal });
	const reportsOf = (path, at, placement) =>
		ops
			.filter((o) => o.op === "boundary" && o.at >= at && o.machine === placement && o.answer?.views)
			.flatMap((o) =>
				o.answer.views.flatMap((view) =>
					(view.report?.paths ?? [])
						.filter((p) => p.path === path)
						.map((p) => ({ t: o.t, at: o.at, answeredAt: o.answeredAt, by: o.by, byCommand: o.byCommand, final: o.final,
							seq: view.report.seq, ...p })),
				),
			);
	const makeMachine = async (who, name, key) => {
		const at = Date.now();
		const answer = await db.asRun(
			runs[who].binding,
			`p4.mc_start(${literal(key)}, ${literal({ name, purpose: "Prove the test machine folder", cpus: 2, memoryGiB: 2, diskGiB: 10, lifetime: "always-on" })})`,
		);
		const id = db.query(`select id from public.qorpera_company_machines where name = ${literal(name)} and removed_at is null`);
		assert(id, `P4: ${name} was not made: ${JSON.stringify(answer)}`);
		return { mach: { name, id }, answer, at };
	};
	const removeMachine = async (who, mach) => {
		const lxdNames = placements(mach.id).map((p) => code.lxdCompanyMachineName(p.id));
		const request = await db.asRun(
			runs[who].binding,
			`public.qorpera_native_machine_manage(p4.mc_binding(), ${literal({ action: "delete", machine: mach.name })})`,
		);
		await until(`${mach.name} is removed`, async () => {
			if (!machineRow(mach.name)?.removedAt) return false;
			const listed = JSON.parse((await lxc(project, ["list", "--format", "json"])).stdout || "[]").map((i) => i.name);
			return !lxdNames.some((n) => listed.includes(n));
		}, { timeoutMs: 6 * 60_000, everyMs: 3000, signal });
		return { request, removed: true, t: elapsed() };
	};

	const bootAt = Date.now();
	await observeNode();
	const startAnswer = await db.asRun(
		runs.alice.binding,
		`p4.mc_start('p4-boot', ${literal({ name: MACHINE, purpose: "Prove the test machine folder", cpus: 2, memoryGiB: 2, diskGiB: 10, lifetime: "always-on" })})`,
	);
	machineId = db.query(`select id from public.qorpera_company_machines where name = ${literal(MACHINE)} and removed_at is null`);
	steps.boot = { machineId, startAnswer };
	assert(machineId, `P4: the machine was not made: ${JSON.stringify(startAnswer)}`);
	say(`machine ${machineId} started; waiting for its folder`);
	const mounted = await mountedSince(bootAt);
	const placementId = mounted.placementId;
	const lxdName = code.lxdCompanyMachineName(placementId);
	steps.boot = { ...steps.boot, placementId, lxdName, mounted: true, mountedAt: mounted.t };
	const bootView = views().find((v) => v.state === "open");
	steps.boot.view = bootView;
	steps.boot.opens = opens.filter((o) => o.viewId === bootView?.id);
	steps.boot.placement = placements(machineId).find((p) => p.id === placementId) ?? null;
	const listedBoot = JSON.parse((await lxc(project, ["list", lxdName, "--format", "json"])).stdout || "[]")[0];
	steps.boot.devices = Object.entries(listedBoot?.expanded_devices ?? {}).map(([name, d]) => ({ name, type: d.type ?? null,
		path: d.path ?? null }));
	const looked = await machineRun(
		"alice", "p4-boot-look",
		"ls /company; ls /company/p4; cat /company/p4/seed.md; test -e /mnt/repository && echo repository-present || echo no-repository",
	);
	steps.boot.command = looked.commandId;
	steps.boot.startReceipt = looked.receipt;
	steps.boot.receipt = await readDone("alice", looked.commandId);
	await until("the boot command's end is recorded", () => commandRow(looked.commandId)?.endedAt, { timeoutMs: 120_000, signal });
	say(`boot: view ${bootView?.id} boot ${bootView?.bootId}; read ${JSON.stringify(steps.boot.receipt.output)}`);

	folder.held = true;
	const heldAt = Date.now();
	const credit = await machineRun("alice", "p4-credit", "echo a > /company/p4/alice.txt; echo wrote-alice");
	steps.credit = { commandId: credit.commandId, runId: runs.alice.binding.runId, start: credit.receipt };
	await sleep(6000, undefined, { signal });
	steps.credit.heldRead = await read("alice", credit.commandId);
	await sleep(4000, undefined, { signal });
	steps.credit.heldBoundaries = ops.filter((o) => o.at >= heldAt && o.answer === "held").length;
	steps.credit.committedWhileHeld = entries("p4/alice.txt");
	folder.held = false;
	const releasedAt = Date.now();
	steps.credit.released = await readDone("alice", credit.commandId);
	const readBackAt = Date.now();
	steps.credit.releasedFirst = ops.some(
		(o) => o.at >= releasedAt && o.answeredAt <= readBackAt && o.answer?.reads === "released",
	);
	await until("alice.txt is committed", () => entries("p4/alice.txt") === 1, { timeoutMs: 120_000, signal });
	await until("the credit command's end is recorded", () => commandRow(credit.commandId)?.endedAt, { timeoutMs: 120_000, signal });
	steps.credit.commits = commits();
	say(`credit: held read ${JSON.stringify(steps.credit.heldRead)}; released ${JSON.stringify(steps.credit.released)}`);

	steps.reads = { viewId: bootView.id };
	steps.reads.viewReads = readPaths("qorpera_folder_view_read_records", "view_id", bootView.id);
	steps.reads.aliceRunReads = readPaths("qorpera_folder_run_read_records", "run_id", runs.alice.binding.runId);
	steps.reads.bobBefore = readPaths("qorpera_folder_run_read_records", "run_id", runs.bob.binding.runId);
	steps.reads.bobAuthority = db.json(`select jsonb_build_object('audience', r.audience_kind, 'staffAgentId', r.staff_agent_id,
		'requesterUserId', r.requested_by_user_id, 'readsRoot', public.qorpera_folder_reads_root(r.environment_id, f.profile_id,
			r.staff_agent_id, r.requested_by_user_id))
		from public.qorpera_execution_runs r join public.qorpera_company_files f on f.environment_id = r.environment_id
		where r.id = ${literal(runs.bob.binding.runId)}`);
	const takeIn = async (who) => {
		const b = runs[who].binding;
		try {
			const inherited = await db.rpc("qorpera_folder_run_inherit_view_reads", {
				p_environment_id: ENV,
				p_run_actor: { kind: "run", runId: b.runId, jobId: b.jobId, runnerId: b.runnerId, assignmentId: b.assignmentId },
				p_view_id: bootView.id, p_inherit_id: randomUUID(),
			});
			return { schema: inherited?.schema, viewId: inherited?.viewId, reads: inherited?.reads, replay: inherited?.replay };
		} catch (error) {
			return { error: String(error?.message ?? error).slice(0, 600) };
		}
	};
	steps.reads.bob = await takeIn("bob");
	steps.reads.bobAfter = readPaths("qorpera_folder_run_read_records", "run_id", runs.bob.binding.runId);
	steps.reads.alice = await takeIn("alice");
	say(
		`reads: view ${JSON.stringify(steps.reads.viewReads)}; alice ${JSON.stringify(steps.reads.alice)}; bob ` +
			`${JSON.stringify(steps.reads.bobBefore)} -> ${JSON.stringify(steps.reads.bobAfter)} ${JSON.stringify(steps.reads.bob)}`,
	);

	const overB = await machineRun(
		"bob", "p4-overlap-b",
		"echo b > /company/p4/bob-only.txt; sleep 6; echo b >> /company/p4/shared.txt; sleep 2; echo bob-done",
	);
	await sleep(3000, undefined, { signal });
	const overC = await machineRun(
		"carol", "p4-overlap-c",
		"sleep 1; echo c >> /company/p4/shared.txt; sleep 24; echo carol > /company/p4/carol-after.txt; echo carol-done",
	);
	const [receiptB, receiptC] = await Promise.all([readDone("bob", overB.commandId), readDone("carol", overC.commandId)]);
	await until("carol-after.txt is committed", () => entries("p4/carol-after.txt") === 1, { timeoutMs: 120_000, signal });
	await until(
		"B's and C's ends are recorded",
		() => commandRow(overB.commandId)?.endedAt && commandRow(overC.commandId)?.endedAt,
		{ timeoutMs: 120_000, signal },
	);
	steps.overlap = { b: overB.commandId, c: overC.commandId, receipts: { b: receiptB, c: receiptC }, commits: commits() };
	say(`overlap: B ${receiptB.state} C ${receiptC.state}`);

	const closedOn = (id, placement = placementId) =>
		ops.find((o) => o.op === "closeWindow" && o.machine === placement && o.commandId === id && o.answeredAt) ?? null;
	const soft = (p) => p.catch((error) => ({ error: String(error?.message ?? error).slice(0, 300) }));

	const probe = await machineRun("alice", "p4-vsock", VSOCK_PROBE);
	const ownersAtProbe = vsockOwners();
	const probed = await soft(readDone("alice", probe.commandId, 600_000));
	if (probed.error) await tryCancel("alice", probe.commandId);
	const probeLine = String(probed.output ?? "").trim().split("\n").at(-1) ?? "";
	let probeAnswer;
	try {
		probeAnswer = JSON.parse(probeLine);
	} catch {
		probeAnswer = { unparsed: probeLine.slice(0, 300), error: probed.error ?? null };
	}
	const owners = await ownersAtProbe;
	const ports = (Array.isArray(probeAnswer.answered) ? probeAnswer.answered : []).map((port) => {
		const on = owners.listeners.filter((l) => l.port === port && (l.cid === "*" || l.cid === "2"));
		return { port, cid: on.map((l) => l.cid), owners: on.map((l) => ({ processes: l.processes, unit: l.unit })) };
	});
	steps.vsockPorts = { commandId: probe.commandId, receipt: { state: probed.state ?? null, exitCode: probed.exitCode ?? null,
		companyFolder: probed.companyFolder ?? null }, probe: probeAnswer, bridgePid: bridge.pid ?? null, virt: owners.virt,
		virtExit: owners.virtExit, ports, listeners: owners.listeners, ssLines: owners.lines, ssError: owners.ssError };
	await soft(until("the probe's window closes", () => closedOn(probe.commandId), { timeoutMs: 120_000, signal }));
	say(`vsock: ${JSON.stringify(probeAnswer)}; virt ${owners.virt}; answering ${JSON.stringify(ports)}`);

	const detachedUnit = `p4-detached-${randomBytes(4).toString("hex")}`;
	const detachedRun = await machineRun("alice", "p4-detached",
		`systemd-run --no-block --quiet --unit=${detachedUnit} /bin/sh -c 'while [ ! -e /run/p4-go ]; do sleep 1; done; echo detached > /company/p4/detached.txt'; echo started`);
	const detachedReceipt = await readDone("alice", detachedRun.commandId);
	const detachedEnd = await soft(until("the detached starter's end is recorded and its window closed", () => {
		const row = commandRow(detachedRun.commandId);
		const closed = closedOn(detachedRun.commandId);
		return row?.endedAtMs && closed ? { endedAtMs: Number(row.endedAtMs), closedAt: closed.answeredAt } : null;
	}, { timeoutMs: 180_000, signal }));
	const detached = { commandId: detachedRun.commandId, unit: detachedUnit, start: detachedRun.receipt, receipt: detachedReceipt,
		...detachedEnd };
	steps.detached = detached;
	detached.running = commandRows().filter((r) => r.placementId === placementId && !r.endedAt).map((r) => r.id);
	detached.unclosed = commandRows()
		.filter((r) => r.placementId === placementId && r.id !== detachedRun.commandId && !closedOn(r.id))
		.map((r) => r.id);
	detached.goAt = Date.now();
	detached.go = (await lxc(project, ["exec", lxdName, "--", "touch", "/run/p4-go"])).status;
	detached.committed = await soft(until("detached.txt is committed", () => entries("p4/detached.txt") === 1, { timeoutMs: 120_000, signal }));
	detached.commits = commits().filter((c) => c.units.some((u) => u.path === "p4/detached.txt"));
	say(`detached: ${JSON.stringify(detached.commits.map((c) => ({ actor: c.actorId, credits: c.credits })))}`);

	const loop = {};
	steps.loop = loop;
	await pausePasses("loop");
	let loopRun;
	try {
		loop.clock = await guestClock(project, lxdName);
		const off = loop.clock.offsetMs;
		const tickAfter = (h) => Math.floor((h + off) / 10000 + 1) * 10000 - off;
		loopRun = await machineRun("alice", "p4-loop", LOOP_COMMAND);
		loop.commandId = loopRun.commandId;
		loop.start = loopRun.receipt;
		const fromAt = Date.now();
		const toAt = tickAfter(tickAfter(tickAfter(fromAt))) + 6000;
		await sleep(Math.max(0, toAt - Date.now()), undefined, { signal });
		loop.quiet = {
			fromAt, toAt,
			boundaries: ops.filter((o) => (o.op === "boundary" || o.op === "closeWindow") && o.machine === placementId && o.at >= fromAt && o.at <= toAt).length,
		};
		loop.reads = [];
		let lag = 1000;
		for (let attempt = 0; attempt < 4; attempt++) {
			const tick = tickAfter(Date.now() + lag);
			await sleep(Math.max(0, tick + 600 - lag - Date.now()), undefined, { signal });
			const calledAt = Date.now();
			const tried = await tryRead("alice", loopRun.commandId);
			const boundary = ops.find((o) => o.op === "boundary" && o.machine === placementId && o.by === "read" &&
				o.byCommand === loopRun.commandId && o.at >= calledAt);
			const hit = reportsOf("p4/loop.txt", calledAt, placementId)
				.find((r) => r.by === "read" && r.byCommand === loopRun.commandId && r.outcome === "saved") ?? null;
			loop.reads.push({ tick, calledAt, lag, boundaryAt: boundary?.at ?? null, receipt: tried.receipt ? { state: tried.receipt.state,
				companyFolder: tried.receipt.companyFolder } : null, refused: tried.refused ?? null, hit });
			if (boundary) lag = Math.max(0, boundary.at - calledAt);
			if (hit) break;
		}
		const cancelAt = tickAfter(Date.now()) + 5000;
		await sleep(Math.max(0, cancelAt - Date.now()), undefined, { signal });
		const cancelled = await tryCancel("alice", loopRun.commandId);
		loop.cancel = { at: cancelAt, receipt: cancelled.receipt ?? null, refused: cancelled.refused ?? null,
			report: reportsOf("p4/loop.txt", cancelAt, placementId).find((r) => r.by === "cancel" && r.byCommand === loopRun.commandId) ?? null };
	} finally {
		resumePasses();
	}
	loop.final = await soft(readDone("alice", loopRun.commandId));
	const offset = loop.clock.offsetMs;
	loop.ticks = [...String(loop.final.output ?? "").matchAll(/^tick (\d+) (\d+)$/gm)].map((m) => ({ n: Number(m[1]), t: Number(m[2]),
		at: Number(m[2]) - offset }));
	const loopLook = await machineRun("alice", "p4-loop-look", "cat /company/p4/loop.txt");
	const loopLooked = await readDone("alice", loopLook.commandId);
	const lastLine = String(loopLooked.output ?? "").trim().split("\n").at(-1) ?? "";
	const lastMatch = /^(\d+) last (\d+)$/.exec(lastLine);
	loop.last = lastMatch ? { n: Number(lastMatch[1]), t: Number(lastMatch[2]), last: true } : { line: lastLine.slice(0, 200), last: false };
	await soft(until("L's and the look's windows close", () => closedOn(loopRun.commandId) && closedOn(loopLook.commandId), {
		timeoutMs: 120_000, signal,
	}));
	loop.commits = commits().flatMap((c) =>
		c.units.filter((u) => u.path === "p4/loop.txt").map((u) => ({ seq: c.seq, createdAtMs: Number(c.createdAtMs),
			credits: Array.isArray(u.credits) ? u.credits : c.credits, actorId: c.actorId, outcome: u.outcome ?? null,
			reason: u.reason ?? null, version: u.version ?? null, fileSha256: u.fileSha256 ?? null })),
	);
	loop.boundarySeqs = [...new Set(ops.filter((o) => (o.op === "boundary" || o.op === "closeWindow") && o.answer?.views)
		.flatMap((o) => o.answer.views.map((view) => view.report?.seq).filter((seq) => seq != null)))];
	say(`loop: ${loop.ticks.length} ticks, ${loop.commits.length} commits; reads ${JSON.stringify(loop.reads.map((r) => r.hit?.outcome ?? null))}; cancel ${loop.cancel?.report?.outcome}`);

	const stopClock = await guestClock(project, lxdName);
	const stopLoop = await machineRun("alice", "p4-stop-loop", STOP_LOOP_COMMAND);
	await sleep(4000, undefined, { signal });
	const stopAt = Date.now();
	steps.stop = { viewId: bootView.id, bootId: bootView.bootId };
	steps.stop.request = await db.asRun(
		runs.alice.binding,
		`public.qorpera_native_machine_manage(p4.mc_binding(), ${literal({ action: "stop", machine: MACHINE })})`,
	);
	steps.stop.outcome = await until(
		"the machine stops",
		() => outcomes.find((o) => o.at >= stopAt && o.placementId === placementId && o.step === "stop" && o.state === "done"),
		{ timeoutMs: 6 * 60_000, signal },
	);
	steps.stop.finalBoundary = ops.find((o) => o.at >= stopAt && o.op === "boundary" && o.final.length > 0) ?? null;
	steps.stop.restarted = ops.some((o) => o.at >= stopAt && o.op === "restarted" && o.answer === "ok");
	steps.stop.view = views().find((v) => v.id === bootView.id);
	steps.stop.instanceStatus = JSON.parse((await lxc(project, ["list", lxdName, "--format", "json"])).stdout || "[]")[0]?.status ?? null;
	steps.stop.loop = {
		commandId: stopLoop.commandId, start: stopLoop.receipt, clock: stopClock,
		reports: reportsOf("p4/stop-loop.txt", stopAt, placementId),
		powerOffAt: lxdOps.find((o) => o.at >= stopAt && o.action === "stop" && o.name === lxdName)?.at ?? null,
		row: commandRow(stopLoop.commandId),
	};
	say(`stop: view ${steps.stop.view?.state} (${steps.stop.view?.closeReason}); VM ${steps.stop.instanceStatus}`);
	const wakeAt = Date.now();
	steps.stop.wake = { request: await db.asRun(runs.alice.binding, `p4.mc_start('p4-again', ${literal({ machine: MACHINE })})`) };
	await mountedSince(wakeAt);
	steps.stop.wake.mounted = true;
	const wakeView = views().find((v) => v.state === "open");
	steps.stop.wake.view = wakeView;
	steps.stop.wake.bootId = wakeView?.bootId ?? null;
	const again = await machineRun("alice", "p4-again-look", "cat /company/p4/alice.txt /company/p4/carol-after.txt /company/p4/stop-loop.txt");
	steps.stop.wake.receipt = await readDone("alice", again.commandId);
	const stopLast = /^(\d+) last (\d+)$/m.exec(String(steps.stop.wake.receipt.output ?? ""));
	steps.stop.loop.last = stopLast ? { n: Number(stopLast[1]), t: Number(stopLast[2]), last: true } : { last: false };
	await soft(until("the wake look's window closes", () => closedOn(again.commandId), { timeoutMs: 120_000, signal }));
	say(`wake: view ${wakeView?.id} boot ${wakeView?.bootId}; read ${JSON.stringify(steps.stop.wake.receipt.output)}`);

	const data = steps.data;
	const dataPaths = (files) => Object.keys(files).map((path) => `data/${DATA_DB}/${path}`);
	const dataCommands = [];
	const dataRun = async (who, key, line) => {
		const from = { door: data.doorRequests, passes: db.calls.qorpera_machine_data_pass ?? 0 };
		const ran = await machineRun(who, key, `out=$(${line} 2>&1); code=$?; echo "data-exit $code"; printf '%s\\n' "$out"`);
		dataCommands.push(ran.commandId);
		const done = ran.receipt ? await soft(readDone(who, ran.commandId)) : { error: ran.refusal };
		const output = String(done.output ?? "");
		const exit = /^data-exit (\d+)$/m.exec(output);
		const json = output.split("\n").find((l) => l.startsWith("{"));
		let answer = null;
		try {
			answer = json ? JSON.parse(json) : null;
		} catch {
			answer = { unparsed: json.slice(0, 300) };
		}
		return {
			commandId: ran.commandId, by: who, line, exitCode: exit ? Number(exit[1]) : null, answer,
			words: output.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(0, 300)), output: output.slice(0, 1500),
			receipt: { state: done.state ?? null, exitCode: done.exitCode ?? null, error: done.error ?? null, companyFolder: done.companyFolder ?? null },
			doorCalls: data.doorRequests - from.door, passCalls: (db.calls.qorpera_machine_data_pass ?? 0) - from.passes,
			door: data.door.filter((x) => x.n > from.door).map((x) => `${x.path} ${x.status}`),
		};
	};
	const writeFiles = (root, files) =>
		Object.entries(files).flatMap(([path, text]) => [`cat > ${root}/data/${DATA_DB}/${path} <<'P4DATA'`, text.replace(/\n$/, ""), "P4DATA"]);
	const savedNow = (files) => Object.fromEntries(dataPaths(files).map((path) => [path, entries(path)]));
	const writeData = async (key, lines, files) => {
		const earlier = [...dataCommands];
		const settled = await soft(until(`${key} waits for the earlier data commands' windows`,
			() => earlier.every((id) => commandRow(id)?.endedAt && closedOn(id)), { timeoutMs: 180_000, signal }));
		const ran = await machineRun("alice", key, ["set -e", ...lines, "echo written"].join("\n"));
		dataCommands.push(ran.commandId);
		const receipt = ran.receipt ? await soft(readDone("alice", ran.commandId)) : { error: ran.refusal };
		await soft(until(`${key}'s files are saved`, () => Object.values(savedNow(files)).every((n) => n === 1), { timeoutMs: 120_000, signal }));
		return { commandId: ran.commandId, receipt: { state: receipt.state ?? null, exitCode: receipt.exitCode ?? null, error: receipt.error ?? null },
			waitedFor: earlier.length, settled: settled?.error ?? true, saved: savedNow(files) };
	};
	if (!wakeView) data.error = "no open view on the second boot";
	else {
		const copy = "/root/p4-data";
		const marker = `p4-data-disk-marker-${randomBytes(12).toString("hex")}`;
		data.write = await writeData("p4-data-write", [
			`mkdir -p ${copy}/data/${DATA_DB}/tables ${copy}/data/${DATA_DB}/queries ${copy}/data/${DATA_DB}/actions`,
			...writeFiles(copy, DATA_FILES),
			`echo ${marker} > ${copy}/marker`,
			`mkdir -p /company/data/${DATA_DB}`,
			`cp -r ${copy}/data/${DATA_DB}/. /company/data/${DATA_DB}/`,
		], DATA_FILES);
		data.apply = await dataRun("alice", "p4-data-apply", `data apply ${DATA_DB}`);
		data.change = await dataRun("alice", "p4-data-change", `data change ${DATA_DB} add-ticket title=Second points:=3`);
		const viewReadsNow = () => readPaths("qorpera_folder_view_read_records", "view_id", wakeView.id);
		const bobReads = () => readPaths("qorpera_folder_run_read_records", "run_id", runs.bob.binding.runId);
		const tomlPath = `data/${DATA_DB}/database.toml`;
		const questionPath = `data/${DATA_DB}/queries/open.sql`;
		data.reads = { viewId: wakeView.id, viewBefore: viewReadsNow(), bobBefore: bobReads() };
		data.query = await dataRun("bob", "p4-data-query", `data --root ${copy} query ${DATA_DB} open`);
		data.reads.bobAfter = await until("Bob's run has the database's reads", () => {
			const reads = bobReads();
			return reads.includes(tomlPath) && reads.includes(questionPath) ? reads : null;
		}, { timeoutMs: 60_000, signal }).catch(() => bobReads());
		data.reads.viewAfter = viewReadsNow();
		data.queryPlain = await dataRun("alice", "p4-data-query-plain", `data query ${DATA_DB} open`);
		data.describe = await dataRun("alice", "p4-data-describe", "data describe");
		data.describeOne = await dataRun("alice", "p4-data-describe-one", `data describe ${DATA_DB}`);
		say(`data: apply ${data.apply.exitCode} change ${data.change.exitCode} query ${data.query.exitCode} (${JSON.stringify(data.query.answer?.rows ?? null)}); bob's reads ${JSON.stringify(data.reads.bobAfter)}`);
		data.heldWrite = await writeData("p4-data-held-write", writeFiles("/company", DATA_HELD_STEP), DATA_HELD_STEP);
		data.held = await dataRun("alice", "p4-data-held", `data apply ${DATA_DB}`);
		data.heldAgain = await dataRun("alice", "p4-data-held-again", `data apply ${DATA_DB}`);
		const allow = data.held.answer?.results?.find((r) => r.state === "held")?.allow ?? "002-drop-points";
		data.heldUsage = await dataRun("alice", "p4-data-held-usage", `data apply ${DATA_DB} ${allow}`);
		data.afterHeld = await dataRun("alice", "p4-data-after-held", `data query ${DATA_DB} open`);
		const storeSaid = async (sql) => {
			const said = await companyData.storeSql(sql, companyDatabase(ENV));
			return said.status === 0 ? said.stdout.trim() : `error: ${said.stderr.slice(0, 300)}`;
		};
		data.storeAfter = {
			steps: (await storeSaid(`select string_agg(name, ',' order by name) from qorpera_data.steps where database = '${DATA_DB}'`))
				.split(",").filter(Boolean),
			points: Number(await storeSaid(`select count(*) from information_schema.columns where table_schema = '${DATA_DB}'
				and table_name = 'tickets' and column_name = 'points'`)),
			tickets: Number(await storeSaid(`select count(*) from ${DATA_DB}.tickets`)),
		};
		data.passes = db.json(`select jsonb_build_object('machine', count(*), 'withAllow', count(*) filter (where allow is not null),
			'redeemed', count(*) filter (where redeemed_at is not null)) from public.qorpera_data_passes
			where kind = 'machine' and environment_id = ${literal(ENV)}`);
		say(`data held: ${JSON.stringify(data.held.answer?.results ?? data.held.words)}; usage exit ${data.heldUsage.exitCode}; store ${JSON.stringify(data.storeAfter)}`);
		const synced = await machineRun("alice", "p4-data-sync", "sync; echo synced");
		dataCommands.push(synced.commandId);
		data.synced = synced.receipt ? (await soft(readDone("alice", synced.commandId))).exitCode ?? null : null;
		data.disk = await scanDisk(pool, lxdName, marker, secrets);
		say(`data disk: ${JSON.stringify({ ...data.disk, secrets: data.disk.secrets?.filter((x) => x.found > 0).map((x) => x.name) })}`);
		data.closedBeforeM = (await soft(until("8b's commands' windows close before M",
			() => dataCommands.every((id) => commandRow(id)?.endedAt && closedOn(id)), { timeoutMs: 180_000, signal })))?.error ?? true;
	}

	const m = await machineRun("carol", "p4-m", "echo m > /company/p4/m.txt; echo wrote-m");
	const mReceipt = await readDone("carol", m.commandId);
	await until("m.txt is committed and M's end recorded", () => entries("p4/m.txt") === 1 && commandRow(m.commandId)?.endedAt, {
		timeoutMs: 120_000, signal,
	});
	const k = await machineRun("bob", "p4-k", "sleep 5; echo k > /company/p4/k.txt; sleep 15; echo k-done");
	const endedAt = Date.now();
	db.query(`do $$ declare m public.qorpera_company_machines;
		begin
			select * into m from public.qorpera_company_machines where id = ${literal(machineId)} for update;
			perform public.qorpera_end_company_machine_commands(m, 'stopped', ${literal([k.commandId])});
		end $$;`);
	const kRow = commandRow(k.commandId);
	const resend = await machineRun("bob", "p4-k", k.input.command, k.input);
	const kRead = await tryRead("bob", k.commandId);
	await sleep(8000, undefined, { signal });
	const mAgain = await read("carol", m.commandId);
	const kReport = await until("k.txt's unit is answered",
		() => answeredUnit(ops, serviceLog, "p4/k.txt", endedAt, (endedAt - started) / 1000),
		{ timeoutMs: 90_000, signal }).catch((error) => ({ error: error.message }));
	steps.refusals = {
		m: { commandId: m.commandId, receipt: mReceipt, readAgain: mAgain, entries: entries("p4/m.txt") },
		k: { commandId: k.commandId, start: k.receipt, row: kRow, resend: resend.refusal, resent: resend.refused, read: kRead,
			report: kReport, entries: entries("p4/k.txt") },
		commits: commits(),
	};
	say(`ended: K ${kRow?.state}; resend ${resend.refusal}; k.txt ${JSON.stringify(kReport)}`);

	const handover = handovers.at(-1);
	assert(handover?.name === lxdName, "P4: no hand-over of the machine's view was seen");
	const intruder = `qorpera-machine-${randomBytes(16).toString("hex")}`;
	steps.refusals.intruder = { name: intruder, viewId: handover.viewId };
	const made = await lxc(project, ["init", image, intruder, "--vm", "--no-profiles", "--storage", pool, "-d", "root,size=10GiB",
		"-c", "limits.cpu=1", "-c", "limits.memory=1GiB", "-c", "boot.mode=uefi-secureboot", "-c", "boot.autostart=false"]);
	const ran = made.status === 0 ? await lxc(project, ["start", intruder]) : made;
	steps.refusals.intruder.made = { status: ran.status, stderr: ran.stderr };
	if (ran.status === 0) {
		await until(
			"the second machine's agent answers",
			async () => (await lxc(project, ["exec", intruder, "--", "true"], { timeoutMs: 30_000 })).status === 0,
			{ timeoutMs: 300_000, everyMs: 3000, signal },
		);
		const guest = async (args, stdin) => {
			const nonce = randomUUID();
			try {
				if (stdin)
					await lxd.execInstanceStream(project, intruder, {
						command: ["/usr/bin/node", HELPER, nonce, ...args], stdin, maxStdoutBytes: 65536, maxStderrBytes: 65536,
						timeoutMs: 100_000,
					}, signal);
				else await lxd.execInstance(project, intruder, ["/usr/bin/node", HELPER, nonce, ...args], signal);
			} catch (error) {
				return { exec: String(error?.message ?? error).slice(0, 300) };
			}
			try {
				const file = await lxd.readInstanceFile(project, intruder, `/run/qorpera-machine/replies/${nonce}.json`, 65536, signal);
				return JSON.parse(new TextDecoder().decode(file.content));
			} catch (error) {
				return { reply: String(error?.message ?? error).slice(0, 300) };
			}
		};
		const triedAt = elapsed();
		steps.refusals.intruder.prepare = await guest(["prepare", machineId, "1"]);
		const answer = await guest(["folder-mount"], handover.stdin);
		steps.refusals.intruder.answer = answer;
		steps.refusals.intruder.mount = answer?.mount ?? null;
		steps.refusals.intruder.opens = opens.filter((o) => o.t >= triedAt && o.machine === intruder);
		const execIn = (name, command, stdin = Buffer.alloc(0)) =>
			lxd.execInstanceStream(project, name, { command, stdin, maxStdoutBytes: 65536, maxStderrBytes: 65536, timeoutMs: 120_000 }, signal)
				.catch((error) => ({ error: String(error?.message ?? error).slice(0, 300) }));
		const viewFile = await execIn(lxdName, ["cat", "/run/qorpera-folder/view.json"]);
		const before = { door: data.doorRequests, passes: db.calls.qorpera_machine_data_pass ?? 0, redeems: data.redeems.length,
			hellos: data.hellos.length };
		const other = viewFile.exitCode === 0
			? await execIn(intruder, ["sh", "-c", `umask 077; cat > /root/p4-view.json && exec data --view-file /root/p4-view.json describe ${DATA_DB}`],
				viewFile.stdout)
			: { error: `p4's view file: ${viewFile.error ?? `exit ${viewFile.exitCode}`}` };
		data.other = {
			machine: intruder, exitCode: other.exitCode ?? null, error: other.error ?? null,
			stdout: other.stdout ? other.stdout.toString("utf8").slice(0, 2000) : null,
			stderr: other.stderr ? other.stderr.toString("utf8").slice(0, 2000) : null,
			hellos: data.hellos.slice(before.hellos), doorCalls: data.doorRequests - before.door,
			passCalls: (db.calls.qorpera_machine_data_pass ?? 0) - before.passes, redeems: data.redeems.length - before.redeems,
		};
		steps.refusals.intruder.removed = (await lxc(project, ["delete", "--force", intruder])).status;
	}
	const still = await machineRun("alice", "p4-still", "cat /company/p4/alice.txt");
	steps.refusals.stillReads = await readDone("alice", still.commandId);
	say(`other machine: ${JSON.stringify(steps.refusals.intruder.mount)}; opens ${JSON.stringify(steps.refusals.intruder.opens)}`);
	data.still = await dataRun("alice", "p4-data-still", `data query ${DATA_DB} open`);
	say(`data, other machine: exit ${data.other?.exitCode} ${JSON.stringify(data.other?.stderr)}; p4 still asks: exit ${data.still.exitCode}`);
	evidence.sql = { views: views(), commands: commandRows(), commits: commits() };
	steps.p4Removed = await removeMachine("alice", p4);
	say("p4 removed");

	const LOOK = [
		"if findmnt /company >/dev/null; then echo company-mounted; else echo no-company; fi",
		"echo \"entries $(ls -A /company | wc -l)\"",
		"test -e /etc/systemd/system/p4-marker.service && echo unit-present || echo no-unit",
		"test -e /var/lib/p4-marker && echo marker-present || echo no-marker",
		"cat /company/p4/seed.md 2>/dev/null || true",
	].join("\n");
	const looked2 = async (who, key, mach) => {
		const ran = await machineRun(who, key, LOOK, undefined, mach);
		return { commandId: ran.commandId, start: ran.receipt, refused: ran.refused,
			receipt: ran.receipt ? await readDone(who, ran.commandId, 180_000, mach) : null };
	};

	const bare = {};
	steps.noRootRead = bare;
	bare.revoked = revokeRoot(STAFF.bob);
	bare.readsRoot = readsRoot(STAFF.bob);
	const bareFrom = db.failures.length;
	const madeBare = await makeMachine("bob", "p4-bare", "p4-bare-start");
	const bareMach = madeBare.mach;
	bare.machineId = bareMach.id;
	bare.outcome = await folderOutcome("p4-bare's boot settles", madeBare.at, bareMach, (o) =>
		/^FOLDER_(NONE|FENCED|MOUNTED|HELD)/.test(o.folder ?? ""),
	);
	const bareOld = bare.outcome.placementId;
	bare.look = await looked2("bob", "p4-bare-look", bareMach);
	bare.placement = placements(bareMach.id).find((p) => p.id === bareOld) ?? null;
	bare.views = views(bareMach.id);
	bare.openFailures = openFailures(bareFrom);
	say(`no root read: ${bare.outcome.folder}; ${JSON.stringify(bare.look.receipt?.output)} ${JSON.stringify(bare.look.receipt?.companyFolder)}`);

	const reverse = {};
	steps.reverse = reverse;
	const install = await machineRun("bob", "p4-bare-install", [
		"cat > /etc/systemd/system/p4-marker.service <<'UNIT'",
		"[Unit]",
		"Description=P4 marker written at boot",
		"[Service]",
		"Type=oneshot",
		"ExecStart=/bin/sh -c 'echo marker > /var/lib/p4-marker'",
		"[Install]",
		"WantedBy=multi-user.target",
		"UNIT",
		"systemctl daemon-reload && systemctl enable --quiet p4-marker.service && systemctl start p4-marker.service",
		"cat /var/lib/p4-marker && echo installed",
	].join("\n"), undefined, bareMach);
	reverse.install = install.receipt ? await readDone("bob", install.commandId, 180_000, bareMach) : { refused: install.refused };
	reverse.restored = restoreRoot(STAFF.bob, bare.revoked?.since);
	reverse.readsRoot = readsRoot(STAFF.bob);
	const bareStopAt = Date.now();
	reverse.stop = await db.asRun(
		runs.bob.binding,
		`public.qorpera_native_machine_manage(p4.mc_binding(), ${literal({ action: "stop", machine: "p4-bare" })})`,
	);
	reverse.stopped = await until(
		"p4-bare stops",
		() => outcomes.find((o) => o.at >= bareStopAt && o.placementId === bareOld && o.step === "stop" && o.state === "done"),
		{ timeoutMs: 6 * 60_000, signal },
	);
	const reverseFrom = db.failures.length;
	const bareAgainAt = Date.now();
	reverse.start = await db.asRun(runs.bob.binding, `p4.mc_start('p4-bare-again', ${literal({ machine: "p4-bare" })})`);
	reverse.retired = await folderOutcome("p4-bare's disk is retired", bareAgainAt, bareMach, (o) =>
		o.placementId === bareOld && /^FOLDER_RETIRED/.test(o.folder ?? ""),
	);
	reverse.mounted = await folderOutcome("p4-bare mounts on a new disk", bareAgainAt, bareMach, (o) =>
		o.placementId !== bareOld && o.folder === MOUNTED,
	);
	reverse.old = placements(bareMach.id).find((p) => p.id === bareOld) ?? null;
	reverse.placement = placements(bareMach.id).find((p) => p.id === reverse.mounted.placementId) ?? null;
	reverse.openFailures = openFailures(reverseFrom);
	reverse.look = await looked2("bob", "p4-bare-new-look", bareMach);
	reverse.commands = commandRows(bareMach.id);
	reverse.removed = await removeMachine("bob", bareMach);
	say(`reverse: ${reverse.retired.folder} -> ${reverse.mounted.folder}; ${JSON.stringify(reverse.look.receipt?.output)}`);

	const narrow = {};
	steps.narrowed = narrow;
	const madeNarrow = await makeMachine("carol", "p4-narrow", "p4-narrow-start");
	const narrowMach = madeNarrow.mach;
	narrow.machineId = narrowMach.id;
	narrow.mounted = await mountedSince(madeNarrow.at, narrowMach);
	const narrowOld = narrow.mounted.placementId;
	const aLong = await machineRun("alice", "p4-narrow-a", "echo a-long; sleep 600", undefined, narrowMach);
	const c0 = await machineRun("carol", "p4-narrow-c0", "echo c0; sleep 600", undefined, narrowMach);
	Object.assign(narrow, { aLong: aLong.commandId, c0: c0.commandId, aLongStart: aLong.receipt, c0Start: c0.receipt });
	await sleep(3000, undefined, { signal });
	narrow.aliceBefore = await tryRead("alice", aLong.commandId, narrowMach);
	const viewClosed = hearOutcome(
		"p4-narrow's view is closed and its guest restarted",
		(o) => o.placementId === narrowOld && /^FOLDER_RESTART:/.test(o.folder ?? ""),
		{ pause: true, timeoutMs: 5 * 60_000 },
	).catch((error) => ({ error: String(error?.message ?? error) }));
	const retired = hearOutcome(
		"p4-narrow's disk is retired",
		(o) => o.placementId === narrowOld && /^FOLDER_RETIRED/.test(o.folder ?? ""),
		{ pause: true, timeoutMs: 20 * 60_000 },
	).catch((error) => ({ error: String(error?.message ?? error) }));
	narrow.revoked = revokeRoot(STAFF.carol);
	narrow.readsRoot = readsRoot(STAFF.carol);
	const carolFrom = db.failures.length;
	const carolRun = await machineRun("carol", "p4-narrow-c1", "echo c1", undefined, narrowMach);
	narrow.carol = {
		run: { receipt: carolRun.receipt, refused: carolRun.refused },
		read: await tryRead("carol", c0.commandId, narrowMach),
		cancel: await tryCancel("carol", c0.commandId, narrowMach),
	};
	narrow.carolFailures = db.failures.slice(carolFrom).filter((f) => f.method === "qorpera_authorize_machine_command");
	narrow.aliceDuring = await tryRead("alice", aLong.commandId, narrowMach);
	narrow.viewClosed = await viewClosed;
	narrow.endedTries = [];
	narrow.ended = await until("Alice's read says the boot ended", async () => {
		const tried = await tryRead("alice", aLong.commandId, narrowMach);
		if (narrow.endedTries.length < 20) narrow.endedTries.push(tried);
		const f = tried.receipt?.companyFolder;
		return f?.company === "none" && f.heldBack === WORDS.heldEnded ? tried : null;
	}, { timeoutMs: 120_000, everyMs: 3000, signal }).catch((error) => ({ error: String(error?.message ?? error) }));
	const narrowFrom = db.failures.length;
	resumePasses();
	narrow.retired = await retired;
	narrow.restored = restoreRoot(STAFF.carol, narrow.revoked?.since);
	narrow.readsRootAgain = readsRoot(STAFF.carol);
	const restoredAt = Date.now();
	resumePasses();
	narrow.old = placements(narrowMach.id).find((p) => p.id === narrowOld) ?? null;
	narrow.openFailures = openFailures(narrowFrom);
	narrow.oldViews = views(narrowMach.id).filter((v) => v.placementId === narrowOld);
	narrow.newMounted = await folderOutcome("p4-narrow mounts on a new disk", restoredAt, narrowMach, (o) =>
		o.placementId !== narrowOld && o.folder === MOUNTED,
	);
	narrow.aLongRow = commandRow(aLong.commandId, narrowMach);
	narrow.c0Row = commandRow(c0.commandId, narrowMach);
	narrow.aliceAfter = await tryRead("alice", aLong.commandId, narrowMach);
	narrow.look = await looked2("carol", "p4-narrow-look", narrowMach);
	narrow.removed = await removeMachine("carol", narrowMach);
	say(`narrowed: ${narrow.viewClosed?.folder} ${narrow.retired?.folder} -> ${narrow.newMounted.folder}; after ${JSON.stringify(narrow.aliceAfter)}`);
}

async function main() {
	const options = parseArgs(process.argv.slice(2));
	if (!options.execute) {
		process.stderr.write(`${USAGE}\n`);
		process.exit(2);
	}
	const evidence = {
		schema: "qorpera.p4-test-machine-folder/v1",
		startedAt: new Date(started).toISOString(),
		project: options.project,
		image: options.image,
		helperSha256: options.helperSha256,
		steps: {},
		cleanupErrors: [],
	};
	const cleanups = [];
	const secrets = {};
	try {
		await prove(options, evidence, cleanups, secrets);
	} catch (error) {
		evidence.error = String(error?.stack ?? error).slice(0, 4000);
		say(`FAILED: ${String(error?.message ?? error).slice(0, 500)}`);
	} finally {
		for (const cleanup of cleanups.reverse())
			await cleanup().catch((error) => evidence.cleanupErrors.push(String(error?.message ?? error).slice(0, 300)));
	}
	evidence.finishedAt = new Date().toISOString();
	evidence.deadlocks = deadlocksIn(evidence);
	let text = JSON.stringify(evidence, null, "\t");
	const leaks = findSecrets(text, secrets);
	for (const name of leaks) text = text.replaceAll(secrets[name], `[${name} redacted]`);
	const recorded = JSON.parse(text);
	recorded.leaks = leaks;
	recorded.checks = judge(recorded, leaks);
	recorded.result = Object.values(recorded.checks).every((c) => c.ok) ? "passed" : "failed";
	writeFileSync(options.record, JSON.stringify(recorded, null, "\t"), { mode: 0o600 });
	for (const [name, c] of Object.entries(recorded.checks)) process.stdout.write(`${c.ok ? "PASS" : "FAIL"} ${name}: ${c.why}\n`);
	process.stdout.write(`P4 result: ${recorded.result}\n`);
	process.exitCode = recorded.result === "passed" ? 0 : 1;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await main();
