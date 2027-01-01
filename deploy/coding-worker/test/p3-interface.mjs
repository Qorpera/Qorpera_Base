import { randomUUID } from "node:crypto";
import * as database from "./p3-database.mjs";

const { quote } = database;

export const REPOSITORY = { host: "qorpera", owner: "example", name: "shop", baseBranch: "main" };
export const WATCHED = new Set(["qorpera_claim_coding_session", "qorpera_begin_coding_turn", "qorpera_describe_coding_turn", "qorpera_complete_coding_turn"]);

const asPlatform = (replica, text) => [
	"begin;",
	"select set_config('request.jwt.claims', '{\"role\":\"service_role\"}', true), set_config('request.jwt.claim.role', 'service_role', true) \\g /dev/null",
	...(replica ? ["set local session_replication_role = replica;"] : []),
	...text,
	"commit;",
].join("\n");

const session = (ids, { id, surfaceId, title, tries = null }) => `insert into public.qorpera_surface_sessions(id, profile_id, surface_id, title, prompt, origin_kind, origin_label,
	state, lease_token, lease_expires_at, created_by_user_id, turn_member_initiated, tries_session_id, is_internal)
	values (${quote(id)}, ${quote(ids.profileId)}, ${quote(surfaceId)}, ${quote(title)}, ${quote(title)}, 'member', 'The proof', 'running', extensions.gen_random_uuid(),
	clock_timestamp() + interval '1 hour', ${quote(ids.ownerUserId)}, true, ${tries ? quote(tries) : "null"}, ${tries !== null});`;
const ties = (workerId, sessionId) => `update public.qorpera_runtime_workers set surface_backed = true, todo_id = null, steering_run_id = null, folder_path = null,
	folder_environment_id = null, folder_key = null, folder_brief_version = null, folder_commit_id = null, folder_results_version = null, folder_retired_at = null,
	surface_session_id = ${quote(sessionId)} where id = ${quote(workerId)};
	update public.qorpera_coding_sessions set surface_session_id = ${quote(sessionId)} where worker_id = ${quote(workerId)};`;

// WHY: an Interface session is dispatched from a company's Co-Founder and its plan, which this company has not. Its rows are
// written here and tied to a coding session that was dispatched; claim, turn and completion are the platform's own.
export async function beginsInterface(db, ids, workerId) {
	const surfaceId = randomUUID();
	const sessionId = randomUUID();
	await db.psql(asPlatform(true, [
		`insert into public.qorpera_surfaces(id, profile_id, slug, title, surface_group, archetype, source_kind, repository_key, created_by_user_id)
			values (${quote(surfaceId)}, ${quote(ids.profileId)}, 'shop', 'The shop', 'products', 'live_build', 'code_repo', 'example/shop', ${quote(ids.ownerUserId)});`,
		session(ids, { id: sessionId, surfaceId, title: "The shop says something new" }),
		ties(workerId, sessionId),
	]));
	return { surfaceId, sessionId };
}

export async function beginsStranger(db, ids, { workerId, surfaceId, sessionId }) {
	const strangerId = randomUUID();
	await db.psql(asPlatform(true, [session(ids, { id: strangerId, surfaceId, title: "Somebody tries it", tries: sessionId }), ties(workerId, strangerId)]));
	return strangerId;
}

export async function queuesTurn(db, { workerId, sessionId, text }) {
	await db.psql(asPlatform(true, [`update public.qorpera_surface_sessions set state = 'running', lease_token = extensions.gen_random_uuid(),
		lease_expires_at = clock_timestamp() + interval '1 hour', question = null, closed_at = null where id = ${quote(sessionId)};`]));
	await db.psql(asPlatform(false, [`do $p3$
		declare v_worker public.qorpera_runtime_workers%rowtype;
		begin
			update public.qorpera_runtime_workers set state = 'active', sequence = sequence + 1, occurrence_id = null, result = null, reported_at = null, completion_state = 'none',
				completion_occurrence_id = null, dispatch = jsonb_set(dispatch, '{followUp}', to_jsonb(${quote(text)}::text)), updated_at = clock_timestamp()
			where id = ${quote(workerId)} and state <> 'active' returning * into strict v_worker;
			insert into public.qorpera_runtime_worker_events(worker_id, sequence, kind, run_id, body)
			values (v_worker.id, v_worker.sequence, 'followup', null, jsonb_build_object('text', ${quote(text)}::text));
			perform public.qorpera_coding_session_queue(v_worker, 'followup', null, ${quote(text)});
		end $p3$;`]));
}

export const standing = (db, { workerId, sessionId }) => database.one(db, `select jsonb_build_object(
	'worker', (select worker.state from public.qorpera_runtime_workers as worker where worker.id = ${quote(workerId)}),
	'phase', (select coding.phase from public.qorpera_coding_sessions as coding where coding.worker_id = ${quote(workerId)}),
	'summary', (select worker.result ->> 'summary' from public.qorpera_runtime_workers as worker where worker.id = ${quote(workerId)}),
	'session', (select own.state from public.qorpera_surface_sessions as own where own.id = ${quote(sessionId)}),
	'changes', (select coalesce(jsonb_agg(jsonb_build_object('status', change.status, 'parentSha', change.parent_sha, 'headSha', change.head_sha, 'paths', change.affected_paths)
		order by change.created_at), '[]') from public.qorpera_surface_changes as change where change.session_id = ${quote(sessionId)}))`);

// WHY: the run of a turn whose executor died ends as its runner leaves it; nobody else ends it here.
export const endsJob = (db, turn) => {
	turn.stop();
	return db.psql(asPlatform(true, [`update public.qorpera_runner_jobs set status = 'failed', finished_at = clock_timestamp(),
	lease_token_sha256 = null, lease_expires_at = null, last_error = 'The run was cut off.' where id = ${quote(turn.jobId)} and status in ('queued', 'leased');`]));
};
