#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	activeBundleIs,
	analyzePgTempHelpers,
	assertOneTransaction,
	dropTempFunction,
	gate,
	historyInsert as buildHistoryInsert,
	literal,
	MIGRATION_NAME,
	migrationBody,
	notRecordedCheck,
	recordedCheck,
	statements,
	wrapPacket,
	writePacketFiles,
} from "./lib/sql-packet.mjs";

export { assertOneTransaction, literal, migrationBody, statements };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA = /^[0-9a-f]{64}$/;

function dollar(text) {
	let tag;
	do tag = `$roll_${randomBytes(6).toString("hex")}$`;
	while (text.includes(tag));
	return `${tag}${text}${tag}`;
}

const SERVICE = `select set_config('request.jwt.claims','{"role":"service_role"}',true);`;
const ORCHESTRATORS_ON = (node) =>
	`select orchestrator.* from public.qorpera_runner_orchestrators orchestrator where orchestrator.status <> 'revoked'
	and exists (select 1 from public.qorpera_runtime_node_providers provider where provider.provider_kind = 'native'
		and provider.provider_id = orchestrator.provider_adapter and provider.node_id = ${literal(node)}::uuid)`;
const NODE_READY = (node) =>
	`exists (select 1 from public.qorpera_runtime_nodes n join public.qorpera_runtime_node_observations o on o.node_id = n.id
		where n.id = ${literal(node)}::uuid and o.observation ->> 'state' = 'ready' and o.observed_at > statement_timestamp() - interval '60 seconds'
			and public.qorpera_runtime_node_inventory_ready(n.id, o.observation_id, n.version))`;
const RUNS_ON = (node) => `(select enabled and runs_enabled from public.qorpera_runtime_nodes where id = ${literal(node)}::uuid)`;
const MARKERS = `select not exists (select 1 from (values
		('qorpera_runtime_orchestrator_nodes(v_adapter)', 'public.qorpera_claim_runner_job_for_orchestrator(uuid,uuid,integer)'),
		('declared.runtime_bundle_sha256', 'public.qorpera_claim_runner_job_for_orchestrator(uuid,uuid,integer)'),
		('qorpera_runtime_claim_turn(p_orchestrator_id, job, run)', 'public.qorpera_claim_runner_job_for_orchestrator(uuid,uuid,integer)'),
		('orchestrator.runtime_bundle_sha256 = p_run.runtime_bundle_sha256', 'public.qorpera_runtime_run_placement(public.qorpera_runner_jobs,public.qorpera_execution_runs)'),
		('node.enabled and node.runs_enabled', 'public.qorpera_runtime_orchestrator_nodes(text)'),
		('or n.runs_enabled)', 'public.qorpera_runtime_node_placement_candidates(text)'),
		('p_provider_kind in (''native'',''login'')))', 'public.qorpera_reserve_runtime_node_machine(uuid,text,text,text,text,text,bigint,bigint)'),
		('qorpera_runtime_adapter_takes_bundle', 'public.qorpera_runtime_node_placement_decide(uuid,text,text,uuid,uuid,text)'),
		('v_run.runtime_bundle_sha256);', 'public.qorpera_reserve_runtime_machine(uuid,text,text,uuid,uuid,uuid,bigint)')
	) m(marker, fn) where to_regprocedure(m.fn) is null or position(m.marker in pg_get_functiondef(to_regprocedure(m.fn))) = 0)`;
const NODE_DISK_LOGINS = `select coalesce(jsonb_agg(jsonb_build_object('computeIdentityId', l.id, 'homes', l.homes) order by l.id), '[]'::jsonb)
	from (select distinct c.compute_identity_id id, public.qorpera_runtime_login_identity_homes(c.compute_identity_id) homes
		from public.qorpera_native_credential_capsules c
		where c.status = 'active' and not public.qorpera_compute_identity_login_in_vault(c.compute_identity_id)) l`;
const NO_LOGIN_HOME = (node) =>
	`not exists (select 1 from public.qorpera_native_credential_capsules c where c.status = 'active'
		and not public.qorpera_compute_identity_login_in_vault(c.compute_identity_id)
		and ${literal(node)}::uuid = any(public.qorpera_runtime_login_identity_homes(c.compute_identity_id)))`;
const N_PENDING = (sha) =>
	`select coalesce(jsonb_agg(jsonb_build_object('id', i.id, 'sessionId', i.session_id, 'createdAt', i.created_at) order by i.created_at, i.id), '[]'::jsonb)
	from public.qorpera_session_inputs i where i.completed_at is null and i.failed_at is null and i.execution_run_id is null
		and i.turn_id is null and i.runtime_bundle_sha256 = ${literal(sha)}`;

const historyInsert = (name, text) => buildHistoryInsert(name, text, dollar);

export function rollPackets(options) {
	const { activation, migrations = [], from, to, nodeA, nodeB, reason, empty = "runs" } = options;
	if (empty !== "runs" && empty !== "full") throw new Error("--empty is runs or full");
	const ready = empty === "full" ? "readyForUpdate" : "readyForNodeRelease";
	if (!UUID.test(nodeA) || !UUID.test(nodeB) || nodeA === nodeB) throw new Error("Two different node ids are required");
	if (!SHA.test(from.sha) || !SHA.test(to.sha) || from.sha === to.sha) throw new Error("Two different bundle digests are required");
	if (!Number.isSafeInteger(from.version) || to.version !== from.version + 1) throw new Error("The new bundle is the next version");
	if (!/^(?=.*[^ ])[A-Za-z0-9 ._:+()-]{1,200}$/.test(reason ?? "")) throw new Error("The reason is 1-200 letters, digits, spaces and ._:+()- only, not only spaces");
	if (!MIGRATION_NAME.test(activation.name)) throw new Error("Activation file name is not a migration name");
	if (
		!new RegExp(`values \\('qorpera\\.cloud-runtime',${to.version},`).test(activation.text) ||
		!activation.text.includes(`b.version=${from.version}`) ||
		!activation.text.includes(`'${from.sha}'`) ||
		!activation.text.includes(`'${to.sha}'`)
	)
		throw new Error(`Activation does not move ${from.version} to ${to.version}`);
	if (/\b(update|delete\s+from)\s+public\.(qorpera_execution_runs|qorpera_session_inputs)\b/i.test(activation.text))
		throw new Error("Activation touches historical provenance");
	const activationBody = migrationBody(activation.text);
	const ordered = [...migrations].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	if (new Set(ordered.map((m) => MIGRATION_NAME.exec(m.name)?.[1])).size !== ordered.length) throw new Error("Two migrations share a version");
	const redeclared = analyzePgTempHelpers(ordered);
	for (const migration of ordered) {
		if (!MIGRATION_NAME.test(migration.name) || migration.name >= activation.name)
			throw new Error(`${migration.name} is no migration that sorts before the activation`);
		if (/runtime_bundle_activation/.test(migration.name)) throw new Error("Only one activation per roll");
	}
	const files = {};
	const nodes = `jsonb_build_object('a', public.qorpera_runtime_node_drain_status(${literal(nodeA)}::uuid), 'b', public.qorpera_runtime_node_drain_status(${literal(nodeB)}::uuid))`;
	const hard = [
		[activeBundleIs(from.version, from.sha), `Runtime ${from.version} is not the active bundle`],
		[`${RUNS_ON(nodeA)} and ${RUNS_ON(nodeB)}`, "Both nodes must serve runs"],
		[`${NODE_READY(nodeA)} and ${NODE_READY(nodeB)}`, "Both nodes must be observed ready"],
		[
			`not exists (select 1 from public.qorpera_runner_orchestrators o where o.status <> 'revoked' and (select count(distinct p.node_id) from public.qorpera_runtime_node_providers p where p.provider_kind = 'native' and p.provider_id = o.provider_adapter) <> 1)`,
			"Every orchestrator maps to exactly one node",
		],
		[`not exists (select 1 from public.qorpera_node_update_targets where resumed_version is null)`, "A signed node update is unfinished"],
		[`not exists (select 1 from public.qorpera_runner_orchestrators where status <> 'revoked' and runtime_bundle_sha256 is not null)`, "An orchestrator declares a bundle"],
		[MARKERS, "A guard the roll relies on is missing"],
		[NO_LOGIN_HOME(nodeA), "Node A is the home of a node-disk login: empty the other node first"],
		[
			`not exists (select 1 from public.qorpera_runner_jobs job join public.qorpera_execution_runs run on run.id = job.run_id where job.status in ('queued','leased') and run.runtime_bundle_sha256 is distinct from ${literal(from.sha)})`,
			"Work of another bundle is still queued or running",
		],
	];
	const check = (title, rows) => wrapPacket([SERVICE, `select jsonb_build_object(${rows.join(", ")}) as ${title};`]);
	files["00-check.sql"] = check("roll_check", [
		`'ok', ${hard.map(([condition]) => `coalesce((${condition}), false)`).join(" and ")}`,
		`'failures', (select coalesce(jsonb_agg(f.message), '[]'::jsonb) from (values ${hard.map(([condition, message]) => `(coalesce((${condition}), false), ${literal(message)})`).join(", ")}) f(ok, message) where not f.ok)`,
		`'nodes', ${nodes}`,
		`'rollStatus', public.qorpera_runtime_bundle_roll_status()`,
		`'nodeDiskLogins', (${NODE_DISK_LOGINS})`,
		`'pendingInputs', (${N_PENDING(from.sha)})`,
	]);
	if (ordered.length)
		files["05-rehearse-migrations.sql"] = wrapPacket([
			gate("roll_gate", [[activeBundleIs(from.version, from.sha), `Runtime ${from.version} is not the active bundle`], ...ordered.map((m) => notRecordedCheck(m.name))]),
			...ordered.flatMap((migration) => {
				const body = migrationBody(migration.text);
				return [
					`set local lock_timeout = '5s';\nset local statement_timeout = '120s';`,
					body,
					historyInsert(migration.name, body),
					...(redeclared.get(migration.name) ?? []).map((name) => dropTempFunction(name)),
				];
			}),
			gate("roll_after", [[MARKERS, "A guard the roll relies on is missing after the release migrations: commit nothing, the release pauses"]]),
			`select jsonb_build_object('rehearsed', jsonb_build_array(${ordered.map((m) => literal(m.name)).join(", ")}), 'ok', true, 'guards', coalesce((${MARKERS}), false)) as roll_rehearsal;`,
		]);
	ordered.forEach((migration, index) => {
		const body = migrationBody(migration.text);
		const previous = index ? [recordedCheck(ordered[index - 1].name)] : [];
		files[`10-migration-${migration.name}`] = wrapPacket([
			gate("roll_gate", [[activeBundleIs(from.version, from.sha), `Runtime ${from.version} is not the active bundle`], ...previous, notRecordedCheck(migration.name)]),
			body,
			historyInsert(migration.name, body),
			`select jsonb_build_object('migration', ${literal(migration.name)}, 'recorded', true) as roll_migration;`,
		]);
	});
	const declared = (node, sha) =>
		`not exists (${ORCHESTRATORS_ON(node)} and orchestrator.runtime_bundle_sha256 is distinct from ${literal(sha)})`;
	files["20-declare-b.sql"] = wrapPacket([
		SERVICE,
		gate("roll_gate", [...hard, ...ordered.map((m) => recordedCheck(m.name))]),
		`select public.qorpera_declare_runtime_node_bundle(${literal(nodeB)}::uuid, ${literal(from.sha)}) as roll_declare;`,
		gate("roll_after", [[declared(nodeB, from.sha), "Node B is not declared for the running bundle"]]),
	]);
	const version = (node) => `(select version from public.qorpera_runtime_nodes where id = ${literal(node)}::uuid)`;
	const runs = (node, on) =>
		`select public.qorpera_set_runtime_node_runs(${literal(node)}::uuid, ${on}, ${version(node)}, ${literal(reason)}) as roll_runs;`;
	const serving = (node, on) =>
		`select public.qorpera_set_runtime_node_serving(${literal(node)}::uuid, ${on}, ${version(node)}, ${literal(reason)}) as roll_serving;`;
	const off = (node) => (empty === "full" ? [runs(node, false), serving(node, false)] : [runs(node, false)]);
	const back = (node) => (empty === "full" ? [serving(node, true), runs(node, true)] : [runs(node, true)]);
	const live = (node) => [
		`not exists (${ORCHESTRATORS_ON(node)} and orchestrator.status = 'active' and orchestrator.last_heartbeat_at < statement_timestamp() - interval '30 seconds')
			and exists (${ORCHESTRATORS_ON(node)} and orchestrator.status = 'active' and orchestrator.last_heartbeat_at >= statement_timestamp() - interval '30 seconds')`,
		`An orchestrator of ${node === nodeA ? "node A" : "node B"} is not running, or it has none`,
	];
	files["30-runs-off-a.sql"] = wrapPacket([
		SERVICE,
		gate("roll_gate", [
			[activeBundleIs(from.version, from.sha), `Runtime ${from.version} is not the active bundle`],
			[declared(nodeB, from.sha), "Node B is not declared for the running bundle (20-declare-b)"],
			[RUNS_ON(nodeB), "Node B must serve runs"],
			live(nodeB),
			[NODE_READY(nodeB), "Node B is not observed ready"],
			[NO_LOGIN_HOME(nodeA), "Node A is the home of a node-disk login: empty the other node first"],
		]),
		...off(nodeA),
	]);
	const drain = (node) =>
		check("roll_drain", [`'status', public.qorpera_runtime_node_drain_status(${literal(node)}::uuid)`, `'rollStatus', public.qorpera_runtime_bundle_roll_status()`]);
	files["31-drain-a.sql"] = drain(nodeA);
	const undeclaredOnlyOn = (node) =>
		`not exists (select 1 from public.qorpera_runner_orchestrators o where o.status <> 'revoked' and o.runtime_bundle_sha256 is null
			and not exists (select 1 from public.qorpera_runtime_node_providers p where p.provider_kind = 'native' and p.provider_id = o.provider_adapter and p.node_id = ${literal(node)}::uuid))`;
	files["40-switch.sql"] = wrapPacket([
		SERVICE,
		gate("roll_gate", [
			[activeBundleIs(from.version, from.sha), `Runtime ${from.version} is not the active bundle`],
			...ordered.map((m) => recordedCheck(m.name)),
			notRecordedCheck(activation.name),
			[MARKERS, "A guard the roll relies on is missing"],
			[declared(nodeB, from.sha), "Node B is not declared for the running bundle"],
			[undeclaredOnlyOn(nodeA), "An undeclared orchestrator outside node A could take the new bundle on old code"],
			[`not ${RUNS_ON(nodeA)}`, "Node A must have runs off"],
			live(nodeA),
			[NODE_READY(nodeA), "Node A is not observed ready"],
			[NO_LOGIN_HOME(nodeA), "Node A became the home of a node-disk login: its N runs could not run anywhere"],
		]),
		activationBody,
		historyInsert(activation.name, activationBody),
		`select public.qorpera_declare_runtime_node_bundle(${literal(nodeA)}::uuid, ${literal(to.sha)}) as roll_declare;`,
		gate("roll_after", [
			[activeBundleIs(to.version, to.sha), `Runtime ${to.version} is not the active bundle after the activation`],
			[declared(nodeA, to.sha), "Node A is not declared for the new bundle"],
			[`not exists (select 1 from public.qorpera_runner_orchestrators where status <> 'revoked' and runtime_bundle_sha256 is null)`, "An orchestrator is undeclared"],
		]),
		...back(nodeA),
		`select jsonb_build_object('rollStatus', public.qorpera_runtime_bundle_roll_status(), 'nodeBServes', coalesce((${RUNS_ON(nodeB)}) and (${live(nodeB)[0]}), false)) as roll_switched;`,
	]);
	files["50-check-n.sql"] = check("roll_check_n", [
		`'rollStatus', public.qorpera_runtime_bundle_roll_status()`,
		`'pendingInputs', (${N_PENDING(from.sha)})`,
		`'nodes', ${nodes}`,
	]);
	files["60-runs-off-b.sql"] = wrapPacket([
		SERVICE,
		gate("roll_gate", [
			[activeBundleIs(to.version, to.sha), `Runtime ${to.version} is not the active bundle`],
			[RUNS_ON(nodeA), "Node A must serve runs first"],
			live(nodeA),
			[NODE_READY(nodeA), "Node A is not observed ready"],
		]),
		`do $roll_queued$
declare v_count bigint; v_jobs text;
begin
	select count(*), string_agg(queued.id::text, ', ' order by queued.id) filter (where queued.rank <= 20) into v_count, v_jobs from (
		select job.id, row_number() over (order by job.id) rank from public.qorpera_runner_jobs job join public.qorpera_execution_runs run on run.id = job.run_id
		where job.status = 'queued' and run.runtime_bundle_sha256 = ${literal(from.sha)}
			and not exists (select 1 from public.qorpera_runner_job_claims claim where claim.job_id = job.id and claim.status in ('claimed', 'assigned'))) queued;
	if v_count > 0 then raise exception 'Work of the old bundle is still queued: let node B take it first (waiting: %; first ids: %)', v_count, v_jobs; end if;
end $roll_queued$;`,
		...off(nodeB),
	]);
	files["61-drain-b.sql"] = drain(nodeB);
	files["70-return-b.sql"] = wrapPacket([
		SERVICE,
		gate("roll_gate", [
			[activeBundleIs(to.version, to.sha), `Runtime ${to.version} is not the active bundle`],
			[`(public.qorpera_runtime_node_drain_status(${literal(nodeB)}::uuid) ->> ${literal(ready)})::boolean`, "Node B is not emptied of runs"],
			live(nodeB),
			[NODE_READY(nodeB), "Node B is not observed ready"],
		]),
		`select public.qorpera_declare_runtime_node_bundle(${literal(nodeB)}::uuid, ${literal(to.sha)}) as roll_declare;`,
		gate("roll_after", [
			[declared(nodeB, to.sha), "Node B is not declared for the new bundle"],
			[`not exists (select 1 from public.qorpera_runner_orchestrators where status <> 'revoked' and runtime_bundle_sha256 = ${literal(from.sha)})`, "An orchestrator still declares the old bundle"],
		]),
		...back(nodeB),
	]);
	files["80-finish.sql"] = wrapPacket([
		SERVICE,
		gate("roll_gate", [
			[activeBundleIs(to.version, to.sha), `Runtime ${to.version} is not the active bundle`],
			[`${RUNS_ON(nodeA)} and ${RUNS_ON(nodeB)}`, "Both nodes must serve runs"],
		]),
		`select public.qorpera_declare_runtime_node_bundle(${literal(nodeA)}::uuid, null) as roll_clear_a;`,
		`select public.qorpera_declare_runtime_node_bundle(${literal(nodeB)}::uuid, null) as roll_clear_b;`,
		`select jsonb_build_object('rollStatus', public.qorpera_runtime_bundle_roll_status(), 'oldBundleWorkLeft', (select count(*) from public.qorpera_runner_jobs job join public.qorpera_execution_runs run on run.id = job.run_id where job.status in ('queued','leased') and run.runtime_bundle_sha256 = ${literal(from.sha)})) as roll_finished;`,
	]);
	const PAUSABLE = `public.qorpera_company_is_folder_v2(profile.id) and not public.qorpera_company_deleting(profile.id)
			and exists (select 1 from public.qorpera_profile_members member where member.profile_id = profile.id and member.role in ('owner','admin'))`;
	const companies = (paused) => `set local lock_timeout = '2s';
create temporary table roll_companies(profile_id uuid, outcome text) on commit drop;
do $roll_companies$
declare v_company record;
begin
	for v_company in
		select profile.id,
			(select member.user_id from public.qorpera_profile_members member
			where member.profile_id = profile.id and member.role in ('owner','admin') order by member.role = 'owner' desc, member.user_id limit 1) founder
		from public.qorpera_profiles profile
		where ${PAUSABLE}
			and ${paused ? "not exists (select 1 from public.qorpera_company_execution_pauses p where p.profile_id = profile.id)" : `exists (select 1 from public.qorpera_company_execution_pauses p where p.profile_id = profile.id and p.reason = ${literal(reason)})`}
		order by profile.id
	loop
		begin
			perform ${paused ? `public.qorpera_folder_pause(v_company.id, v_company.founder, ${literal(reason)})` : "public.qorpera_folder_resume(v_company.id)"};
			insert into roll_companies values (v_company.id, 'done');
		exception when others then
			insert into roll_companies values (v_company.id, left(sqlerrm, 200));
		end;
	end loop;
end $roll_companies$;`;
	const notDone = `(select coalesce(jsonb_object_agg(profile_id, outcome), '{}'::jsonb) from roll_companies where outcome <> 'done')`;
	files["90-pause-now.sql"] = wrapPacket([
		companies(true),
		`select jsonb_build_object('paused', (select count(*) from roll_companies where outcome = 'done'), 'failed', ${notDone},
	'notPausable', (select coalesce(jsonb_agg(profile.id order by profile.id), '[]'::jsonb) from public.qorpera_profiles profile where not (${PAUSABLE}))) as roll_paused;`,
	]);
	files["91-reverse.sql"] = wrapPacket([
		SERVICE,
		gate("roll_gate", [
			[activeBundleIs(to.version, to.sha), `Runtime ${to.version} is not the active bundle`],
			[
				`not exists (select 1 from public.qorpera_profiles profile where ${PAUSABLE} and not exists (select 1 from public.qorpera_company_execution_pauses p where p.profile_id = profile.id))`,
				"Every company that can be paused must be paused first (90-pause-now)",
			],
		]),
		`update public.qorpera_active_runtime_bundle set runtime_bundle_id = b.id, runtime_bundle_sha256 = b.sha256, activated_at = statement_timestamp()
from public.qorpera_runtime_bundles b where singleton and b.bundle_key = 'qorpera.cloud-runtime' and b.version = ${from.version} and b.sha256 = ${literal(from.sha)};`,
		gate("roll_after", [[activeBundleIs(from.version, from.sha), `Runtime ${from.version} is not active again`]]),
		`select public.qorpera_declare_runtime_node_bundle(${literal(nodeA)}::uuid, ${literal(to.sha)}) as roll_declare_a,
	public.qorpera_declare_runtime_node_bundle(${literal(nodeB)}::uuid, ${literal(to.sha)}) as roll_declare_b
where not exists (select 1 from public.qorpera_runner_orchestrators where status <> 'revoked' and runtime_bundle_sha256 is not null);`,
		`select jsonb_build_object('activeVersion', (select b.version from public.qorpera_active_runtime_bundle a join public.qorpera_runtime_bundles b on b.id = a.runtime_bundle_id where a.singleton),
	'declaredNext', (select count(*) from public.qorpera_runner_orchestrators where status <> 'revoked' and runtime_bundle_sha256 = ${literal(to.sha)}),
	'declaredOld', (select count(*) from public.qorpera_runner_orchestrators where status <> 'revoked' and runtime_bundle_sha256 = ${literal(from.sha)})) as roll_reversed;`,
	]);
	files["92-clear-declarations.sql"] = wrapPacket([
		SERVICE,
		gate("roll_gate", [[activeBundleIs(from.version, from.sha), `Runtime ${from.version} is not active (91-reverse first)`]]),
		`create temporary table roll_next on commit drop as
	select o.id, o.provider_adapter, o.last_heartbeat_at from public.qorpera_runner_orchestrators o
	where o.status <> 'revoked' and o.runtime_bundle_sha256 = ${literal(to.sha)};`,
		`select public.qorpera_declare_runtime_node_bundle(${literal(nodeA)}::uuid, null) as roll_clear_a;`,
		`select public.qorpera_declare_runtime_node_bundle(${literal(nodeB)}::uuid, null) as roll_clear_b;`,
		`select jsonb_build_object('declaredNext', (select coalesce(jsonb_agg(jsonb_build_object('orchestrator', id, 'adapter', provider_adapter, 'lastHeartbeatAt', last_heartbeat_at) order by id), '[]'::jsonb) from pg_temp.roll_next),
	'stillDeclared', (select count(*) from public.qorpera_runner_orchestrators where status <> 'revoked' and runtime_bundle_sha256 is not null)) as roll_clearing;`,
	]);
	files["93-resume.sql"] = wrapPacket([
		companies(false),
		`select jsonb_build_object('resumed', (select count(*) from roll_companies where outcome = 'done'), 'failed', ${notDone},
	'stillPaused', (select count(*) from public.qorpera_company_execution_pauses where reason = ${literal(reason)}),
	'runsOn', jsonb_build_object('a', ${RUNS_ON(nodeA)}, 'b', ${RUNS_ON(nodeB)})) as roll_resumed;`,
	]);
	for (const [name, text] of Object.entries(files)) assertOneTransaction(name, text);
	return files;
}

export const DRY_RUN_ONLY = ["00-check.sql", "05-rehearse-migrations.sql", "31-drain-a.sql", "50-check-n.sql", "61-drain-b.sql"];

export function writeRoll(out, options) {
	if (existsSync(out)) throw new Error(`${out} exists; packets are written once`);
	const files = rollPackets(options);
	return writePacketFiles(out, files, (digests) => ({
		schema: "qorpera.runtime-roll-packet/v1",
		from: options.from,
		to: options.to,
		nodes: { a: options.nodeA, b: options.nodeB },
		reason: options.reason,
		empty: options.empty ?? "runs",
		source: options.source ?? null,
		order: Object.keys(files),
		dryRunOnly: DRY_RUN_ONLY.filter((name) => name in files),
		emergencyOnly: ["90-pause-now.sql", "91-reverse.sql", "92-clear-declarations.sql", "93-resume.sql"],
		files: digests,
	}));
}

export function newPendingInputs(before, after) {
	const ids = new Set(before.map((input) => input.id));
	return after.filter((input) => !ids.has(input.id));
}
function rowsOf(file, key) {
	const value = JSON.parse(readFileSync(file, "utf8"));
	const rows = Array.isArray(value) ? value : value.result;
	const row = rows?.find((item) => item && typeof item === "object" && key in item)?.[key];
	if (!row) throw new Error(`${file} holds no ${key} row`);
	return typeof row === "string" ? JSON.parse(row) : row;
}

function parseArgs(argv) {
	const options = { migration: [] };
	for (let i = 0; i < argv.length; i++) {
		const key = argv[i];
		if (!key.startsWith("--")) throw new Error(`Unexpected ${key}`);
		const value = argv[++i];
		if (value === undefined) throw new Error(`${key} needs a value`);
		const name = key.slice(2);
		if (name === "migration") options.migration.push(value);
		else options[name] = value;
	}
	return options;
}

async function main(argv) {
	const [command, ...rest] = argv;
	if (command === "compare") {
		const [before, after] = rest;
		if (!before || !after || rest.length !== 2) throw new Error("Usage: compare <00-check result> <50-check-n result>");
		const fresh = newPendingInputs(rowsOf(before, "roll_check").pendingInputs, rowsOf(after, "roll_check_n").pendingInputs);
		process.stdout.write(`${JSON.stringify({ newPendingInputs: fresh }, null, 2)}\n`);
		return fresh.length ? 1 : 0;
	}
	if (command !== "packets") throw new Error("Usage: runtime-roll.mjs packets … | compare …");
	const o = parseArgs(rest);
	const repo = resolve(o.repo ?? ".");
	if (!o.ref || !o.activation || !o.out) throw new Error("--ref, --activation and --out are required");
	const show = (name) =>
		execFileSync("git", ["-C", repo, "show", `${o.ref}:supabase/migrations/${name}`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	const commit = execFileSync("git", ["-C", repo, "rev-parse", `${o.ref}^{commit}`], { encoding: "utf8" }).trim();
	const manifest = writeRoll(resolve(o.out), {
		activation: { name: basename(o.activation), text: show(basename(o.activation)) },
		migrations: o.migration.map((name) => ({ name: basename(name), text: show(basename(name)) })),
		from: { version: Number(o["from-version"]), sha: o["from-sha"] },
		to: { version: Number(o["to-version"]), sha: o["to-sha"] },
		nodeA: o["node-a"],
		nodeB: o["node-b"],
		reason: o.reason,
		empty: o.empty ?? "runs",
		source: { commit },
	});
	process.stdout.write(`${JSON.stringify({ out: resolve(o.out), order: manifest.order }, null, 2)}\n`);
	return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main(process.argv.slice(2)).then(
		(code) => {
			process.exitCode = code;
		},
		(error) => {
			process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
			process.exitCode = 2;
		},
	);
}
