do $$
begin
	if to_regclass('public.qorpera_missions') is not null then
		raise exception '20260930983000 is already applied';
	end if;
	if to_regprocedure('public.qorpera_service_start_surface_session(uuid,uuid,text,text,text,text,integer,text,text[],text,boolean,uuid,uuid,uuid,text,text[])') is null
		or to_regprocedure('public.qorpera_surface_complete_session_turn(uuid,text,text,jsonb,text[],text,uuid)') is null
		or to_regprocedure('public.qorpera_approve_session_all(uuid)') is null
		or to_regprocedure('public.qorpera_record_runtime_observation(uuid,jsonb)') is null then
		raise exception '20260930983000 requires Phase 2 migration 20260930982000';
	end if;
end $$;

set local lock_timeout = '3s';

create function pg_temp.sp3_patch(p_fn regprocedure, p_pairs text[])
returns void
language plpgsql as $$
declare
	v_def text := pg_get_functiondef(p_fn);
	v_idx integer := 1;
	v_old text;
	v_new text;
	v_hits integer;
begin
	while v_idx < coalesce(array_length(p_pairs, 1), 0) loop
		v_old := p_pairs[v_idx];
		v_new := p_pairs[v_idx + 1];
		v_hits := (length(v_def) - length(replace(v_def, v_old, ''))) / nullif(length(v_old), 0);
		if coalesce(v_hits, 0) <> 1 then
			raise exception '20260930983000: anchor matched % time(s) in %: %', coalesce(v_hits, 0), p_fn, left(v_old, 120);
		end if;
		v_def := replace(v_def, v_old, v_new);
		v_idx := v_idx + 2;
	end loop;
	execute v_def;
end $$;

alter table public.qorpera_runtime_workers
	add column if not exists parent_worker_id uuid references public.qorpera_runtime_workers(id) on delete set null,
	add column if not exists delegated_by_run_id uuid references public.qorpera_execution_runs(id) on delete restrict,
	add column if not exists allow_subworkers boolean not null default false,
	add column if not exists depth integer not null default 0 check (depth between 0 and 2);

create index if not exists qorpera_runtime_workers_parent_idx
	on public.qorpera_runtime_workers(parent_worker_id)
	where parent_worker_id is not null;

create function public.qorpera_worker_validate_depth(p_parent_worker_id uuid)
returns integer
language plpgsql stable security definer set search_path = '' as $$
declare
	v_parent_depth integer;
begin
	if p_parent_worker_id is null then
		return 0;
	end if;
	select depth into v_parent_depth
	from public.qorpera_runtime_workers
	where id = p_parent_worker_id;
	if v_parent_depth is null then
		raise exception 'Parent worker not found' using errcode = 'P0002';
	end if;
	if v_parent_depth >= 2 then
		raise exception 'Maximum worker nesting depth (2) exceeded' using errcode = '22023';
	end if;
	return v_parent_depth + 1;
end $$;
revoke all on function public.qorpera_worker_validate_depth(uuid)
	from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_worker_validate_depth(uuid) to service_role;

create function public.qorpera_subworker_stopped(p_worker public.qorpera_runtime_workers)
returns boolean language sql stable security definer set search_path = '' as $$
	select case when p_worker.parent_worker_id is null then false else exists (
		select 1 from public.qorpera_runtime_workers parent
		left join public.qorpera_runtime_workers ancestor on ancestor.id = parent.parent_worker_id
		where parent.id = p_worker.parent_worker_id and (
			parent.state = 'cancelled' or ancestor.state = 'cancelled'
			or exists (
				select 1 from public.qorpera_runner_jobs job
				where job.run_id in (p_worker.delegated_by_run_id, parent.delegated_by_run_id)
					and job.status = 'cancelled'
			)
		)
	) end
$$;
revoke all on function public.qorpera_subworker_stopped(public.qorpera_runtime_workers)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

select pg_temp.sp3_patch(
	'public.qorpera_folder_worker_commit(uuid,jsonb,text,jsonb,jsonb,uuid,uuid)'::regprocedure,
	array[
$old$				where (v_action <> 'dispatch' or k not in ('claimedPaths','harness','owner','repository','species'))$old$,
$new$				where (v_action <> 'dispatch' or k not in ('allowSubworkers','claimedPaths','harness','owner','repository','species'))$new$,
$old$			or jsonb_typeof(coalesce(p_request -> 'claimedPaths', '[]')) <> 'array'))$old$,
$new$			or jsonb_typeof(coalesce(p_request -> 'claimedPaths', '[]')) <> 'array'
			or jsonb_typeof(coalesce(p_request -> 'allowSubworkers', 'false')) <> 'boolean'))$new$
	]
);

select pg_temp.sp3_patch(
	'public.qorpera_company_state_worker_targets(uuid,jsonb)'::regprocedure,
	array[
$old$		v_folder := public.qorpera_folder_key(v_request ->> 'folder');$old$,
$new$		v_folder := public.qorpera_folder_key(v_request ->> 'folder');
		if v_request ->> 'action' = 'dispatch' and v_request ->> 'runId' ~ c_uuid then
			for v_row in select w.id from public.qorpera_runtime_workers w
				join public.qorpera_wake_occurrences wake on wake.source_id = w.id and wake.id = w.occurrence_id
				where wake.source_kind = 'worker-dispatch' and wake.run_id = (v_request ->> 'runId')::uuid
					and w.folder_environment_id = p_environment_id loop
				rank := 5; tbl := 'qorpera_runtime_workers'; key := v_row.id::text; mode := 'nokeyupdate'; return next;
			end loop;
		end if;$new$
	]
);

select pg_temp.sp3_patch(
	'public.qorpera_company_state_worker_rules(uuid,uuid,jsonb,uuid,text,jsonb,jsonb)'::regprocedure,
	array[
$old$	v_folder text := public.qorpera_company_state_worker_folder(p_key); v_worker public.qorpera_runtime_workers%rowtype;$old$,
$new$	v_folder text := public.qorpera_company_state_worker_folder(p_key); v_worker public.qorpera_runtime_workers%rowtype;
	v_parent public.qorpera_runtime_workers%rowtype;$new$,
$old$		select * into v_run from public.qorpera_execution_runs where id = (p_actor ->> 'runId')::uuid;$old$,
$new$		select * into v_run from public.qorpera_execution_runs where id = (p_actor ->> 'runId')::uuid;
		v_parent := public.qorpera_run_worker(v_run.id);$new$,
$old$			or (public.qorpera_run_worker(v_run.id)).id is not null) then$old$,
$new$			or (v_parent.id is not null and (
				v_action <> 'dispatch' or not v_parent.allow_subworkers or v_parent.depth >= 2
				or v_parent.access <> 'write' or v_parent.species <> 'in-house' or v_parent.state <> 'active'
				or v_parent.folder_retired_at is not null or v_parent.todo_id is distinct from v_todo.id
				or v_parent.staff_agent_id is distinct from v_staff or v_parent.profile_id is distinct from p_profile_id
				or v_parent.environment_id is distinct from p_environment_id
				or v_parent.requested_by_user_id is distinct from (p_actor ->> 'requesterUserId')::uuid
				or v_species <> 'in-house' or v_request ->> 'harness' is distinct from 'codex'
				or v_request ? 'allowSubworkers' or public.qorpera_subworker_stopped(v_parent)
				or not exists (select 1 from public.qorpera_wake_occurrences w
					where w.id = v_parent.occurrence_id and w.run_id = v_run.id and w.source_id = v_parent.id)
			))) then$new$,
$old$			v_problem := 'only the agent''s own run manages its workers';$old$,
$new$			v_problem := 'only the agent''s own run manages its workers';
		elsif v_action = 'dispatch' and v_request -> 'allowSubworkers' = 'true'::jsonb
			and (v_species <> 'in-house' or v_request ->> 'access' is distinct from 'write'
				or v_request ->> 'harness' is distinct from 'codex') then
			v_problem := 'Only a write-enabled in-house Codex worker can delegate';
		elsif v_action = 'dispatch' and v_parent.id is not null and exists (
			select 1 from public.qorpera_runtime_workers w where w.parent_worker_id = v_parent.id offset 5
		) then
			v_problem := 'A worker can dispatch at most six subworkers';$new$
	]
);

select pg_temp.sp3_patch(
	'public.qorpera_company_state_index_worker(uuid,uuid,uuid,text,uuid,jsonb)'::regprocedure,
	array[
$old$	v_todo uuid; v_count bigint; v_report jsonb;$old$,
$new$	v_todo uuid; v_count bigint; v_report jsonb;
	v_parent public.qorpera_runtime_workers%rowtype;
	v_depth integer;$new$,
$old$		insert into public.qorpera_runtime_workers(id, profile_id, environment_id, staff_agent_id, todo_id, worker_key, species, title,$old$,
$new$		v_parent := public.qorpera_run_worker(v_commit.run_id);
		v_depth := public.qorpera_worker_validate_depth(v_parent.id);
		insert into public.qorpera_runtime_workers(id, profile_id, environment_id, staff_agent_id, todo_id, worker_key, species, title,$new$,
$old$			folder_brief_version, folder_commit_id, owner_user_id, owner_sponsor_binding_id, owner_sponsor_version)$old$,
$new$			folder_brief_version, folder_commit_id, owner_user_id, owner_sponsor_binding_id, owner_sponsor_version,
			parent_worker_id, delegated_by_run_id, depth, allow_subworkers)$new$,
$old$			v_commit.run_id, p_environment_id, v_folder_path, v_folder, p_version, p_commit_id,$old$,
$new$			coalesce(v_parent.steering_run_id, v_commit.run_id), p_environment_id, v_folder_path, v_folder, p_version, p_commit_id,$new$,
$old$			case when p_parse ->> 'species' = 'coding' then v_commit.requester_id end, v_binding, v_version)$old$,
$new$			case when p_parse ->> 'species' = 'coding' then v_commit.requester_id end, v_binding, v_version,
			v_parent.id, case when v_parent.id is not null then v_commit.run_id end, v_depth,
			case when v_parent.id is null then coalesce((v_request ->> 'allowSubworkers')::boolean, false)
				else v_parent.allow_subworkers and v_depth < 2 and p_parse ->> 'access' = 'write' end)$new$,
$old$			completion_occurrence_id = null, occurrence_id = null, dispatch = v_dispatch, steering_run_id = v_commit.run_id,$old$,
$new$			completion_occurrence_id = null, occurrence_id = null, dispatch = v_dispatch, steering_run_id = v_commit.run_id,
			allow_subworkers = false,$new$
	]
);

select pg_temp.sp3_patch(
	'public.qorpera_folder_worker_dispatch_payload(public.qorpera_runtime_workers,public.qorpera_runtime_agent_todos)'::regprocedure,
	array[
$old$		'dispatch',p_worker.dispatch)$old$,
$new$		'dispatch',p_worker.dispatch)
		|| case when p_worker.allow_subworkers or p_worker.depth > 0 then jsonb_build_object(
			'delegation', jsonb_build_object('depth',p_worker.depth,'parentWorkerId',p_worker.parent_worker_id,
				'allowed',p_worker.allow_subworkers)
		) else '{}'::jsonb end$new$
	]
);

select pg_temp.sp3_patch(
	'public.qorpera_folder_worker_parent(uuid,jsonb)'::regprocedure,
	array[
$old$	select * into v_parent from public.qorpera_runtime_worker_parents$old$,
$new$	if v_sequence = 1 and v_worker.delegated_by_run_id is not null then
		v_wake.parent_run_id := v_worker.delegated_by_run_id;
	end if;
	select * into v_parent from public.qorpera_runtime_worker_parents$new$
	]
);

select pg_temp.sp3_patch(
	'public.qorpera_assert_wake_work_allowed(uuid)'::regprocedure,
	array[
$old$			and (worker.state = 'cancelled' or worker.occurrence_id is distinct from wake.id)) then$old$,
$new$			and (worker.state = 'cancelled' or (worker.depth > 0 and public.qorpera_subworker_stopped(worker)) or worker.occurrence_id is distinct from wake.id)) then$new$
	]
);

select pg_temp.sp3_patch(
	'public.qorpera_folder_worker_due(public.qorpera_runtime_workers)'::regprocedure,
	array[
$old$	select case$old$,
$new$	select case
		when p_worker.depth > 0 and public.qorpera_subworker_stopped(p_worker) then p_worker.state = 'active' or p_worker.completion_state = 'waiting'$new$
	]
);

select pg_temp.sp3_patch(
	'public.qorpera_folder_workers_company(uuid,integer)'::regprocedure,
	array[
$old$					if v_status = 'cancelled' or public.qorpera_worker_revival_stopped(v_worker.steering_run_id)$old$,
$new$					if v_status = 'cancelled' or public.qorpera_worker_revival_stopped(v_worker.steering_run_id)
						or (v_worker.depth > 0 and public.qorpera_subworker_stopped(v_worker))$new$,
$old$							or public.qorpera_worker_revival_stopped(v_worker.steering_run_id) then 'parent_stopped' else 'todo_cancelled' end);$old$,
$new$							or (v_worker.depth > 0 and public.qorpera_subworker_stopped(v_worker)) or public.qorpera_worker_revival_stopped(v_worker.steering_run_id) then 'parent_stopped' else 'todo_cancelled' end);$new$,
$old$				elsif v_worker.folder_erased_at is not null then$old$,
$new$				elsif v_worker.folder_erased_at is not null or (v_worker.depth > 0 and public.qorpera_subworker_stopped(v_worker)) then$new$,
$old$							and s.folder_erased_at is null$old$,
$new$							and s.folder_erased_at is null
							and (s.depth = 0 or not public.qorpera_subworker_stopped(s))$new$
	]
);

select pg_temp.sp3_patch(
	'public.qorpera_begin_native_coding_execution(jsonb,text,text,text,text,text,integer)'::regprocedure,
	array[
		$old$and not (v_workspace_kind = 'git_repo' and tool ->> 'name' in ($old$,
		$new$and not (v_is_surface and tool ->> 'name' in ('swarm_post_note','swarm_read_board') and exists (
			select 1 from public.qorpera_surface_sessions s
			where s.id = (v_authority #>> '{coding,surfaceSessionId}')::uuid
				and s.profile_id = (v_authority #>> '{identity,companyId}')::uuid and s.mission_id is not null
		))
		and not (v_workspace_kind = 'git_repo' and tool ->> 'name' in ($new$
	]
);

create table public.qorpera_missions (
	id uuid primary key default gen_random_uuid(),
	profile_id uuid not null references public.qorpera_profiles(id) on delete cascade,
	title text not null check (char_length(btrim(title)) between 1 and 160),
	goal text not null check (char_length(btrim(goal)) between 1 and 8000),
	status text not null default 'active'
		check (status in ('planning', 'active', 'verifying', 'ready', 'shipping', 'completed', 'cancelled', 'failed')),
	owner_agent_id uuid,
	created_by_user_id uuid,
	contracts_path text not null check (char_length(contracts_path) between 1 and 256),
	board_notes jsonb not null default '[]'::jsonb check (jsonb_typeof(board_notes) = 'array'),
	ship_summary jsonb,
	created_at timestamptz not null default clock_timestamp(),
	updated_at timestamptz not null default clock_timestamp(),
	completed_at timestamptz,
	ship_requested_by uuid,
	ship_error text,
	unique (profile_id, id),
	foreign key (profile_id, owner_agent_id) references public.qorpera_profile_staff(profile_id, staff_agent_id)
		on delete set null (owner_agent_id)
);
alter table public.qorpera_surface_sessions
	add constraint qorpera_surface_session_mission_fk foreign key (profile_id, mission_id)
		references public.qorpera_missions(profile_id, id) on delete set null (mission_id);

create constraint trigger qorpera_live_hint after insert or update or delete on public.qorpera_missions
	deferrable initially deferred for each row execute function public.qorpera_live_hint_internal('surfaces');
alter table public.qorpera_missions enable row level security;
revoke all on public.qorpera_missions from public, anon, authenticated, service_role, qorpera_secret_broker;

create index qorpera_missions_profile_status_idx
	on public.qorpera_missions(profile_id, status, updated_at desc);

create table public.qorpera_swarm_tasks (
	id uuid primary key default gen_random_uuid(),
	mission_id uuid not null,
	foreign key (profile_id, mission_id) references public.qorpera_missions(profile_id, id) on delete cascade,
	profile_id uuid not null references public.qorpera_profiles(id) on delete cascade,
	task_key text not null check (task_key ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
	surface_id uuid not null references public.qorpera_surfaces(id) on delete cascade,
	surface_session_id uuid references public.qorpera_surface_sessions(id) on delete set null,
	title text not null check (char_length(btrim(title)) between 1 and 160),
	prompt text not null check (char_length(btrim(prompt)) between 1 and 16000),
	claimed_paths text[] not null default '{}'::text[]
		check (public.qorpera_code_claimed_paths_valid(claimed_paths)),
	depends_on text[] not null default '{}'::text[],
	review_policy text not null default 'checks_only'
		check (review_policy in ('none', 'checks_only', 'critic')),
	status text not null default 'pending'
		check (status in ('pending', 'queued', 'running', 'ready', 'blocked', 'completed', 'failed', 'cancelled')),
	output_summary text,
	ship_order integer,
	approved_change_ids uuid[],
	approval_fingerprint text,
	created_at timestamptz not null default clock_timestamp(),
	updated_at timestamptz not null default clock_timestamp(),
	unique (mission_id, task_key)
);
alter table public.qorpera_swarm_tasks enable row level security;
revoke all on public.qorpera_swarm_tasks from public, anon, authenticated, service_role, qorpera_secret_broker;

create index qorpera_swarm_tasks_mission_idx
	on public.qorpera_swarm_tasks(mission_id, created_at asc);

create unique index qorpera_swarm_tasks_session_idx
	on public.qorpera_swarm_tasks(surface_session_id)
	where surface_session_id is not null;

create function public.qorpera_mission_has_cycle(p_mission_id uuid)
returns boolean
language sql stable security definer set search_path = '' as $$
	with recursive edges as (
		select task_key, unnest(depends_on) as dep_key
		from public.qorpera_swarm_tasks where mission_id = p_mission_id
	), reachable(src, dst) as (
		select * from edges
		union
		select r.src, e.dep_key from reachable r join edges e on e.task_key = r.dst
	)
	select exists (select 1 from reachable where src = dst)
$$;
revoke all on function public.qorpera_mission_has_cycle(uuid)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create function public.qorpera_mission_track_fingerprint(p_session_id uuid)
returns text language sql stable security definer set search_path = '' as $$
	select encode(extensions.digest(convert_to(jsonb_build_array(
		s.id, s.branch_head_sha, s.review_policy, s.verification_passed, s.checks_summary, s.closed_for_repository_switch,
		sf.id, sf.repository_key, sf.repository_subpath, sf.default_branch, sf.folder_root,
		sf.site_id, sf.auto_publish, sf.publish_target, sf.external_host_url, sf.external_host_provider,
		(select jsonb_agg(jsonb_build_array(
			c.id, c.seq, c.kind, c.parent_sha, c.head_sha, c.patch_manifest, c.base_files, c.depends_on_change_ids,
			c.preview_base_change_ids, c.option_group_key, c.title, c.summary, c.affected_paths,
			case when c.status = 'merging' then 'staged' else c.status end
		) order by c.seq, c.id)
		from public.qorpera_surface_changes c
		where c.session_id = s.id and c.status in ('staged','merging','conflicted')),
		(select jsonb_agg(jsonb_build_array(
			r.id, r.composition_key, r.conflict_paths, r.reconciled_commit_sha, r.reconciled_tree_sha,
			encode(extensions.digest(coalesce(r.reconciled_patch_manifest::text, ''), 'sha256'), 'hex')
		) order by r.updated_at desc, r.id)
		from public.qorpera_surface_reconciliations r
		where r.surface_id = s.surface_id and r.status = 'ready' and r.expires_at > statement_timestamp()
			and r.base_fingerprint = public.qorpera_surface_base_fingerprint(sf)
			and r.selected_change_ids && array(
				select c.id from public.qorpera_surface_changes c
				where c.session_id = s.id and c.status in ('staged','merging','conflicted')
			))
	)::text, 'utf8'), 'sha256'), 'hex')
	from public.qorpera_surface_sessions s join public.qorpera_surfaces sf on sf.id = s.surface_id
	where s.id = p_session_id
$$;
revoke all on function public.qorpera_mission_track_fingerprint(uuid)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create function public.qorpera_mission_review_token(p_mission_id uuid)
returns text language plpgsql stable security definer set search_path = '' as $$
begin
	if exists (
		select 1 from public.qorpera_swarm_tasks t
		left join public.qorpera_surface_sessions s on s.id = t.surface_session_id
		left join public.qorpera_surfaces sf on sf.id = t.surface_id
		where t.mission_id = p_mission_id and (
			t.status not in ('ready', 'completed') or s.id is null or s.mission_id is distinct from p_mission_id
			or s.closed_for_repository_switch or s.surface_id <> t.surface_id or sf.status is distinct from 'active'
			or s.state not in ('ready', 'completed') or s.question is not null or s.pending_steer
			or s.verification_request_id is not null or (s.review_policy <> 'none' and not s.verification_passed)
			or public.qorpera_surface_checks_failure(s) is not null
			or exists (select 1 from public.qorpera_surface_changes c where c.session_id = s.id and c.status in ('merging', 'conflicted'))
			or exists (select 1 from public.qorpera_surface_changes c where c.session_id = s.id
				and c.status = 'staged' and c.option_group_key is not null group by c.option_group_key having count(*) > 1)
			or (exists (select 1 from public.qorpera_surface_changes c where c.session_id = s.id)
				and not exists (select 1 from public.qorpera_surface_changes c where c.session_id = s.id and c.status in ('merged','staged')))
		)
	) then
		return null;
	end if;
	return (
		select encode(extensions.digest(convert_to(jsonb_agg(jsonb_build_array(
			t.mission_id, t.id, t.status, t.task_key, t.depends_on, t.title, t.output_summary, extract(epoch from t.updated_at),
			sf.live_head_sha, sf.folder_revision, public.qorpera_mission_track_fingerprint(t.surface_session_id)
		) order by t.id)::text, 'utf8'), 'sha256'), 'hex')
		from public.qorpera_swarm_tasks t join public.qorpera_surfaces sf on sf.id = t.surface_id
		where t.mission_id = p_mission_id
	);
end $$;
revoke all on function public.qorpera_mission_review_token(uuid)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create function public.qorpera_mission_json(p_mission public.qorpera_missions, p_view text default 'detail')
returns jsonb
language sql stable security definer set search_path = '' as $$
	select jsonb_build_object(
		'id', p_mission.id,
		'profileId', p_mission.profile_id,
		'title', p_mission.title,
		'goal', p_mission.goal,
		'status', p_mission.status,
		'ownerAgentId', p_mission.owner_agent_id,
		'createdByUserId', p_mission.created_by_user_id,
		'contractsPath', p_mission.contracts_path,
		'summaryOnly', p_view <> 'detail',
		'boardNoteCount', jsonb_array_length(p_mission.board_notes),
		'boardNotes', case p_view
			when 'agent' then '[]'::jsonb
			when 'list' then coalesce((
				select jsonb_agg(item order by ord)
				from jsonb_array_elements(p_mission.board_notes) with ordinality as n(item, ord)
				where ord > jsonb_array_length(p_mission.board_notes) - 4
			), '[]'::jsonb)
			else p_mission.board_notes
		end,
		'shipSummary', p_mission.ship_summary,
		'shipError', p_mission.ship_error,
		'reviewToken', case when p_view <> 'agent' and p_mission.status = 'ready'
			then public.qorpera_mission_review_token(p_mission.id) end,
		'createdAt', p_mission.created_at,
		'updatedAt', p_mission.updated_at,
		'completedAt', p_mission.completed_at,
		'tasks', coalesce((
			select jsonb_agg(
				jsonb_build_object(
					'id', t.id,
					'missionId', t.mission_id,
					'taskKey', t.task_key,
					'surfaceId', t.surface_id,
					'surfaceSlug', sf.slug,
					'surfaceTitle', sf.title,
					'autoPublish', sf.auto_publish,
					'surfaceSessionId', t.surface_session_id,
					'title', t.title,
					'prompt', case when p_view = 'detail' then t.prompt end,
					'claimedPaths', case p_view
						when 'agent' then '[]'::jsonb
						when 'list' then to_jsonb(t.claimed_paths[1:3])
						else to_jsonb(t.claimed_paths)
					end,
					'dependsOn', to_jsonb(t.depends_on),
					'reviewPolicy', t.review_policy,
					'status', t.status,
					'outputSummary', case when p_view = 'detail' then t.output_summary else left(t.output_summary, 240) end,
					'sessionState', ss.state,
					'checksSummary', case when p_view = 'detail' or ss.checks_summary is null then ss.checks_summary
						else jsonb_build_object('status', ss.checks_summary -> 'status') end,
					'question', case when p_view = 'detail' or ss.question is null then ss.question
						else jsonb_build_object('text', left(ss.question ->> 'text', 240)) end,
					'openChangeCount', case
						when ss.id is null then 0
						else (
							select count(*)::integer
							from public.qorpera_surface_changes ch
							where ch.session_id = ss.id and ch.status in ('staged', 'conflicted', 'merging')
						)
					end,
					'createdAt', t.created_at,
					'updatedAt', t.updated_at
				)
				order by t.created_at asc, t.task_key asc
			)
			from public.qorpera_swarm_tasks t
			join public.qorpera_surfaces sf on sf.id = t.surface_id
			left join public.qorpera_surface_sessions ss on ss.id = t.surface_session_id
			where t.mission_id = p_mission.id
		), '[]'::jsonb)
	)
$$;
revoke all on function public.qorpera_mission_json(public.qorpera_missions, text)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create function public.qorpera_mission_dispatch_ready_tasks(p_mission_id uuid)
returns integer
language plpgsql security definer set search_path = '' as $$
declare
	v_mission public.qorpera_missions%rowtype;
	v_task record;
	v_started jsonb;
	v_session_id uuid;
	v_dispatched integer := 0;
	v_total integer := 0;
	v_ready_or_done integer := 0;
	v_reviewing boolean;
	v_failed integer := 0;

	v_next_status text;
begin
	select * into v_mission from public.qorpera_missions where id = p_mission_id for update;
	if v_mission.id is null or v_mission.status in ('cancelled', 'completed', 'shipping') then
		return 0;
	end if;

	for v_task in
		select t.*
		from public.qorpera_swarm_tasks t
		where t.mission_id = p_mission_id
			and t.status = 'pending'
			and t.surface_session_id is null
			and not exists (
				select 1
				from unnest(t.depends_on) as dep_key
				left join public.qorpera_swarm_tasks up
					on up.mission_id = p_mission_id and up.task_key = dep_key
				where up.id is null or up.status not in ('ready', 'completed')
			)
		order by t.created_at asc, t.task_key asc
		for update of t
	loop
		perform 1 from public.qorpera_surfaces where id = v_task.surface_id and status = 'active' for key share;
		if not found then
			update public.qorpera_swarm_tasks
			set status = 'failed', output_summary = 'Target surface is no longer active.', updated_at = clock_timestamp()
			where id = v_task.id;
			continue;
		end if;
		v_started := public.qorpera_service_start_surface_session(
			v_mission.profile_id,
			v_task.surface_id,
			v_task.prompt,
			v_task.title,
			'cofounder',
			'Mission: ' || left(v_mission.title, 120),
			null,
			null,
			null,
			null,
			true,
			(select staff_agent_id from public.qorpera_profile_staff where profile_id = v_mission.profile_id
				and staff_agent_id = v_mission.owner_agent_id and employment_status = 'active'),
			null,
			null,
			v_task.review_policy,
			v_task.claimed_paths
		);
		v_session_id := (v_started ->> 'sessionId')::uuid;
		update public.qorpera_surface_sessions set mission_id = p_mission_id where id = v_session_id;
		update public.qorpera_swarm_tasks
		set
			surface_session_id = v_session_id,
			status = 'queued',
			updated_at = clock_timestamp()
		where id = v_task.id;
		v_dispatched := v_dispatched + 1;
	end loop;

	select count(*),
		count(*) filter (where t.status in ('ready', 'completed')),
		count(*) filter (where t.status in ('failed', 'cancelled')),
		bool_or(s.verification_request_id is not null)
	into v_total, v_ready_or_done, v_failed, v_reviewing
	from public.qorpera_swarm_tasks t
	left join public.qorpera_surface_sessions s on s.id = t.surface_session_id
	where t.mission_id = p_mission_id;

	v_next_status := case
		when v_total = 0 then 'planning'
		when v_failed > 0 then 'failed'
		when v_ready_or_done = v_total then 'ready'
		when v_reviewing then 'verifying'
		else 'active'
	end;
	update public.qorpera_missions
	set status = v_next_status, ship_error = null, updated_at = clock_timestamp()
	where id = p_mission_id;

	return v_dispatched;
end $$;
revoke all on function public.qorpera_mission_dispatch_ready_tasks(uuid)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create function public.qorpera_mission_attach_session()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	perform 1 from public.qorpera_missions
	where id = new.mission_id and profile_id = new.profile_id and status not in ('completed', 'shipping', 'cancelled')
	for no key update;
	if not found then
		raise exception 'Open mission not found' using errcode = 'P0002';
	end if;
	if new.exploration_id is not null then return new; end if;
	if (select count(*) from public.qorpera_swarm_tasks where mission_id = new.mission_id) >= 32 then
		raise exception 'A mission accepts at most 32 tasks' using errcode = '22023';
	end if;
	insert into public.qorpera_swarm_tasks(
		mission_id, profile_id, task_key, surface_id, surface_session_id, title, prompt, claimed_paths, review_policy, status
	)
	values (
		new.mission_id, new.profile_id, 'session-' || new.id::text, new.surface_id, new.id, left(new.title, 160),
		new.prompt, new.claimed_paths, new.review_policy, 'queued'
	);
	perform public.qorpera_mission_dispatch_ready_tasks(new.mission_id);
	return new;
end $$;
revoke all on function public.qorpera_mission_attach_session()
	from public, anon, authenticated, service_role, qorpera_secret_broker;
create trigger qorpera_mission_attach_session after insert on public.qorpera_surface_sessions
	for each row when (new.mission_id is not null and not new.is_internal)
	execute function public.qorpera_mission_attach_session();

select pg_temp.sp3_patch(
	'public.qorpera_spawn_cross_surface_session(uuid,text,text,text,jsonb)'::regprocedure,
	array[
$old$	v_session public.qorpera_surface_sessions%rowtype;$old$,
$new$	v_session public.qorpera_surface_sessions%rowtype;
	v_mission_id uuid;$new$,
$old$	v_title := coalesce(nullif(btrim(coalesce(p_title, '')), ''), 'From ' || v_source.title || ': ' || left(v_prompt, 64));$old$,
$new$	select m.id into v_mission_id
	from public.qorpera_surface_sessions origin
	join public.qorpera_missions m on m.id = origin.mission_id and m.profile_id = origin.profile_id
	where origin.surface_id = v_source.id and origin.profile_id = v_source.profile_id
		and origin.id::text = p_source_ref ->> 'sessionId'
		and m.status not in ('completed','cancelled');
	v_title := coalesce(nullif(btrim(coalesce(p_title, '')), ''), 'From ' || v_source.title || ': ' || left(v_prompt, 64));$new$,
$old$		origin_kind, origin_label, origin_ref, created_by_user_id, state, base_sha$old$,
$new$		origin_kind, origin_label, origin_ref, created_by_user_id, state, base_sha, mission_id, review_policy$new$,
$old$		v_user_id, 'queued', v_target.live_head_sha$old$,
$new$		v_user_id, 'queued', v_target.live_head_sha, v_mission_id, case when v_mission_id is null then 'none' else 'checks_only' end$new$
	]
);

create function public.qorpera_mission_sync_session_turn(
	p_session public.qorpera_surface_sessions,
	p_summary text default null
)
returns void
language plpgsql security definer set search_path = '' as $$
declare
	v_task public.qorpera_swarm_tasks%rowtype;
	v_task_status text;
begin
	if p_session.mission_id is null or not exists (
		select 1 from public.qorpera_swarm_tasks where surface_session_id = p_session.id
	) then
		return;
	end if;
	perform 1 from public.qorpera_missions
	where id = p_session.mission_id and status not in ('shipping', 'cancelled', 'completed') for update;
	if not found then return; end if;
	select * into strict v_task from public.qorpera_swarm_tasks
	where surface_session_id = p_session.id for update;
	v_task_status := case p_session.state
		when 'ready' then 'ready'
		when 'completed' then 'ready'
		when 'needs_input' then 'blocked'
		when 'failed' then 'failed'
		when 'discarded' then 'cancelled'
		when 'running' then 'running'
		when 'queued' then 'queued'
		else 'blocked'
	end;
	update public.qorpera_swarm_tasks
	set status = v_task_status,
		output_summary = case when v_task_status = 'ready' then nullif(left(btrim(p_summary), 4000), '') end,
		updated_at = clock_timestamp()
	where id = v_task.id;
	perform public.qorpera_mission_dispatch_ready_tasks(v_task.mission_id);
end $$;
revoke all on function public.qorpera_mission_sync_session_turn(public.qorpera_surface_sessions, text)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create function public.qorpera_mission_track_session()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	if new.state in ('queued','running','discarded') and exists (
		select 1 from public.qorpera_missions m join public.qorpera_swarm_tasks t on t.mission_id = m.id
		where m.id = new.mission_id and t.surface_session_id = new.id and m.status = 'shipping'
	) then
		raise exception 'Wait for mission shipping before changing this track' using errcode = '55000';
	end if;
	if new.state not in ('ready', 'completed') then
		perform public.qorpera_mission_sync_session_turn(new);
	elsif old.state in ('queued', 'running') and new.state = 'ready' and new.lease_token is null then
		perform 1 from public.qorpera_missions where id = new.mission_id
			and status not in ('shipping', 'cancelled', 'completed') for update;
		if found then
			update public.qorpera_swarm_tasks set status = 'blocked', updated_at = clock_timestamp()
			where surface_session_id = new.id and status in ('queued', 'running');
		end if;
	end if;
	return new;
end $$;
revoke all on function public.qorpera_mission_track_session()
	from public, anon, authenticated, service_role, qorpera_secret_broker;
create trigger qorpera_mission_track_session after update of state on public.qorpera_surface_sessions
	for each row when (new.mission_id is not null and old.state is distinct from new.state)
	execute function public.qorpera_mission_track_session();

select pg_temp.sp3_patch(
	'public.qorpera_surface_finish_verified_session(public.qorpera_surface_sessions,text)'::regprocedure,
	array[
$old$	return public.qorpera_surface_session_json(v_session);$old$,
$new$	perform public.qorpera_mission_sync_session_turn(v_session, p_reply_text);
	return public.qorpera_surface_session_json(v_session);$new$
	]
);

create function public.qorpera_mission_insert_tasks(
	p_profile_id uuid,
	p_mission_id uuid,
	p_tasks jsonb
)
returns void
language plpgsql security definer set search_path = '' as $$
declare
	v_item jsonb;
	v_key text;
	v_title text;
	v_prompt text;
	v_surface_id uuid;
	v_surface_slug text;
	v_claimed text[];
	v_deps text[];
	v_policy text;
	v_missing_dep text;
begin
	if p_tasks is null or p_tasks = '[]'::jsonb then
		return;
	end if;
	if jsonb_typeof(p_tasks) <> 'array' then
		raise exception 'Mission tasks must be a JSON array' using errcode = '22023';
	end if;
	if jsonb_array_length(p_tasks) + (select count(*) from public.qorpera_swarm_tasks where mission_id = p_mission_id) > 32 then
		raise exception 'A mission accepts at most 32 tasks' using errcode = '22023';
	end if;

	for v_item in select value from jsonb_array_elements(p_tasks)
	loop
		if jsonb_typeof(v_item) <> 'object' then
			raise exception 'Each mission task must be an object' using errcode = '22023';
		end if;
		v_key := lower(btrim(coalesce(v_item ->> 'taskKey', '')));
		if v_key !~ '^[a-z0-9][a-z0-9._-]{0,63}$' then
			raise exception 'Invalid taskKey: %', v_key using errcode = '22023';
		end if;
		v_title := btrim(coalesce(v_item ->> 'title', ''));
		if char_length(v_title) < 1 or char_length(v_title) > 160 then
			raise exception 'Task title must be 1..160 characters' using errcode = '22023';
		end if;
		v_prompt := btrim(coalesce(v_item ->> 'prompt', ''));
		if char_length(v_prompt) < 1 or char_length(v_prompt) > 16000 then
			raise exception 'Task prompt must be 1..16000 characters' using errcode = '22023';
		end if;

		v_surface_id := null;
		if nullif(btrim(coalesce(v_item ->> 'surfaceId', '')), '') is not null then
			select id into v_surface_id
			from public.qorpera_surfaces
			where id = (v_item ->> 'surfaceId')::uuid
				and profile_id = p_profile_id
				and status = 'active';
		else
			v_surface_slug := lower(btrim(coalesce(v_item ->> 'surfaceSlug', '')));
			select id into v_surface_id
			from public.qorpera_surfaces
			where profile_id = p_profile_id
				and slug = v_surface_slug
				and status = 'active';
		end if;
		if v_surface_id is null then
			raise exception 'Active target surface not found for task %', v_key using errcode = 'P0002';
		end if;

		if jsonb_typeof(v_item -> 'claimedPaths') <> 'array' or jsonb_typeof(v_item -> 'dependsOn') <> 'array' then
			raise exception 'claimedPaths and dependsOn must be arrays' using errcode = '22023';
		end if;
		if exists (
			select 1 from jsonb_array_elements(coalesce(v_item -> 'claimedPaths', '[]') || coalesce(v_item -> 'dependsOn', '[]')) value
			where jsonb_typeof(value) <> 'string' or btrim(value #>> '{}') = ''
		) then
			raise exception 'Paths and dependencies must be nonempty strings' using errcode = '22023';
		end if;
		if v_item ? 'claimedPaths' then
			select coalesce(array_agg(value), '{}'::text[]) into v_claimed
			from jsonb_array_elements_text(v_item -> 'claimedPaths');
		else
			v_claimed := '{}'::text[];
		end if;
		if not public.qorpera_code_claimed_paths_valid(v_claimed) then
			raise exception 'Invalid claimedPaths on task %', v_key using errcode = '22023';
		end if;

		if v_item ? 'dependsOn' then
			select coalesce(array_agg(distinct lower(btrim(value))), '{}'::text[]) into v_deps
			from jsonb_array_elements_text(v_item -> 'dependsOn')
			where btrim(value) <> '';
		else
			v_deps := '{}'::text[];
		end if;
		if v_key = any(v_deps) then
			raise exception 'Task % cannot depend on itself', v_key using errcode = '22023';
		end if;

		v_policy := coalesce(nullif(lower(btrim(coalesce(v_item ->> 'reviewPolicy', ''))), ''), 'checks_only');
		if v_policy not in ('none', 'checks_only', 'critic') then
			raise exception 'Invalid reviewPolicy on task %', v_key using errcode = '22023';
		end if;

		insert into public.qorpera_swarm_tasks(
			mission_id, profile_id, task_key, surface_id, title, prompt, claimed_paths, depends_on, review_policy
		)
		values (
			p_mission_id, p_profile_id, v_key, v_surface_id, v_title, v_prompt, v_claimed, v_deps, v_policy
		);
	end loop;

	select dep.dep_key into v_missing_dep
	from public.qorpera_swarm_tasks t
	cross join lateral unnest(t.depends_on) as dep(dep_key)
	where t.mission_id = p_mission_id
		and not exists (
			select 1 from public.qorpera_swarm_tasks up
			where up.mission_id = p_mission_id and up.task_key = dep.dep_key
		)
	limit 1;
	if v_missing_dep is not null then
		raise exception 'Unknown task dependency: %', v_missing_dep using errcode = '22023';
	end if;

	if public.qorpera_mission_has_cycle(p_mission_id) then
		raise exception 'Mission task dependencies contain a cycle' using errcode = '22023';
	end if;
end $$;
revoke all on function public.qorpera_mission_insert_tasks(uuid, uuid, jsonb)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create function public.qorpera_native_mission_create(
	p_profile_id uuid,
	p_title text,
	p_goal text,
	p_owner_agent_id uuid default null,
	p_tasks jsonb default '[]'::jsonb
)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
	v_title text := btrim(coalesce(p_title, ''));
	v_goal text := btrim(coalesce(p_goal, ''));
	v_owner_agent_id uuid := p_owner_agent_id;
	v_mission_id uuid := gen_random_uuid();
	v_mission public.qorpera_missions%rowtype;
begin
	if char_length(v_title) < 1 or char_length(v_title) > 160 then
		raise exception 'Mission title must be 1..160 characters' using errcode = '22023';
	end if;
	if char_length(v_goal) < 1 or char_length(v_goal) > 8000 then
		raise exception 'Mission goal must be 1..8000 characters' using errcode = '22023';
	end if;
	if v_owner_agent_id is null then
		select staff_agent_id into v_owner_agent_id
		from public.qorpera_company_cofounders
		where profile_id = p_profile_id;
	end if;

	insert into public.qorpera_missions(
		id, profile_id, title, goal, status, owner_agent_id, contracts_path
	)
	values (
		v_mission_id, p_profile_id, v_title, v_goal,
		case when p_tasks is null or p_tasks = '[]'::jsonb then 'planning' else 'active' end,
		v_owner_agent_id,
		'QorperaOS/missions/' || v_mission_id::text || '/contracts'
	)
	returning * into v_mission;

	perform public.qorpera_mission_insert_tasks(p_profile_id, v_mission.id, p_tasks);
	perform public.qorpera_mission_dispatch_ready_tasks(v_mission.id);

	select * into strict v_mission from public.qorpera_missions where id = v_mission.id;
	return public.qorpera_mission_json(v_mission, 'agent');
end $$;
revoke all on function public.qorpera_native_mission_create(uuid, text, text, uuid, jsonb)
	from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_native_mission_create(uuid, text, text, uuid, jsonb) to service_role;

create function public.qorpera_native_mission_add_tasks(
	p_profile_id uuid,
	p_mission_id uuid,
	p_tasks jsonb
)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
	v_mission public.qorpera_missions%rowtype;
begin
	select * into v_mission
	from public.qorpera_missions
	where id = p_mission_id and profile_id = p_profile_id
	for update;
	if v_mission.id is null then
		raise exception 'Mission not found' using errcode = 'P0002';
	end if;
	if v_mission.status in ('cancelled', 'completed', 'shipping') then
		raise exception 'Cannot add tasks to a % mission', v_mission.status using errcode = '22023';
	end if;

	perform public.qorpera_mission_insert_tasks(p_profile_id, v_mission.id, p_tasks);
	perform public.qorpera_mission_dispatch_ready_tasks(v_mission.id);

	select * into strict v_mission from public.qorpera_missions where id = v_mission.id;
	return public.qorpera_mission_json(v_mission, 'agent');
end $$;
revoke all on function public.qorpera_native_mission_add_tasks(uuid, uuid, jsonb)
	from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_native_mission_add_tasks(uuid, uuid, jsonb) to service_role;

create function public.qorpera_native_mission_inspect(
	p_profile_id uuid,
	p_mission_id uuid default null,
	p_status text default null,
	p_limit integer default 20
)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
	v_mission public.qorpera_missions%rowtype;
	v_limit integer := least(greatest(coalesce(p_limit, 20), 1), 50);
begin
	if p_mission_id is not null then
		select * into v_mission
		from public.qorpera_missions
		where id = p_mission_id and profile_id = p_profile_id;
		if v_mission.id is null then
			raise exception 'Mission not found' using errcode = 'P0002';
		end if;
		return jsonb_build_object('mission', public.qorpera_mission_json(v_mission, 'agent'));
	end if;

	return jsonb_build_object(
		'missions', coalesce((
			select jsonb_agg(jsonb_build_object(
				'id', m.id, 'title', case when length(m.title) > 56 then left(m.title, 55) || '…' else m.title end,
				'status', m.status, 'updatedAt', m.updated_at,
				'taskCount', (select count(*) from public.qorpera_swarm_tasks t where t.mission_id = m.id),
				'boardNoteCount', jsonb_array_length(m.board_notes)
			) order by m.updated_at desc, m.id)
			from (
				select *
				from public.qorpera_missions
				where profile_id = p_profile_id
					and (p_status is null or status = p_status)
				order by updated_at desc, id
				limit v_limit
			) m
		), '[]'::jsonb)
	);
end $$;
revoke all on function public.qorpera_native_mission_inspect(uuid, uuid, text, integer)
	from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_native_mission_inspect(uuid, uuid, text, integer) to service_role;

create function public.qorpera_native_mission_post_note(
	p_profile_id uuid,
	p_mission_id uuid,
	p_topic text,
	p_body text,
	p_author_label text default 'Agent',
	p_author_kind text default 'agent',
	p_author_id uuid default null,
	p_task_key text default null,
	p_surface_slug text default null
)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
	v_mission public.qorpera_missions%rowtype;
	v_topic text := lower(btrim(coalesce(p_topic, 'general')));
	v_body text := btrim(coalesce(p_body, ''));
	v_author_label text := left(coalesce(nullif(btrim(coalesce(p_author_label, '')), ''), 'Agent'), 120);
	v_author_kind text := case when p_author_kind in ('agent', 'member', 'system') then p_author_kind else 'agent' end;
	v_note jsonb;
	v_notes jsonb;
begin
	if v_topic !~ '^[a-z0-9][a-z0-9._:-]{0,63}$' then
		raise exception 'Board topic must be 1..64 slug characters' using errcode = '22023';
	end if;
	if char_length(v_body) < 1 or char_length(v_body) > 4000 then
		raise exception 'Board note body must be 1..4000 characters' using errcode = '22023';
	end if;

	select * into v_mission
	from public.qorpera_missions
	where id = p_mission_id and profile_id = p_profile_id
	for update;
	if v_mission.id is null then
		raise exception 'Mission not found' using errcode = 'P0002';
	end if;

	if v_mission.status in ('completed','shipping','cancelled') then
		raise exception 'The mission board is closed' using errcode = '55000';
	end if;
	if p_task_key is not null and not exists (
		select 1 from public.qorpera_swarm_tasks t
		where t.mission_id = p_mission_id and t.task_key = p_task_key
	) then
		raise exception 'Mission task not found' using errcode = 'P0002';
	end if;
	if p_surface_slug is not null and not exists (
		select 1 from public.qorpera_surfaces sf
		where sf.profile_id = p_profile_id and sf.slug = lower(btrim(p_surface_slug))
	) then
		raise exception 'Mission surface not found' using errcode = 'P0002';
	end if;
	v_note := jsonb_build_object(
		'id', gen_random_uuid(),
		'topic', v_topic,
		'body', v_body,
		'authorKind', v_author_kind,
		'authorId', p_author_id,
		'authorLabel', v_author_label,
		'taskKey', nullif(btrim(coalesce(p_task_key, '')), ''),
		'surfaceSlug', nullif(lower(btrim(coalesce(p_surface_slug, ''))), ''),
		'createdAt', clock_timestamp()
	);

	select coalesce(jsonb_agg(item order by ord), '[]'::jsonb) into v_notes
	from (
		select item, ord
		from jsonb_array_elements(coalesce(v_mission.board_notes, '[]'::jsonb) || jsonb_build_array(v_note))
			with ordinality as elems(item, ord)
		order by ord desc
		limit 200
	) capped;

	update public.qorpera_missions
	set board_notes = v_notes, updated_at = clock_timestamp()
	where id = v_mission.id;

	return jsonb_build_object(
		'missionId', v_mission.id,
		'note', v_note,
		'totalNotes', jsonb_array_length(v_notes)
	);
end $$;
revoke all on function public.qorpera_native_mission_post_note(uuid, uuid, text, text, text, text, uuid, text, text)
	from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_native_mission_post_note(uuid, uuid, text, text, text, text, uuid, text, text) to service_role;

create function public.qorpera_native_mission_read_board(
	p_profile_id uuid,
	p_mission_id uuid,
	p_topic text default null,
	p_limit integer default 50,
	p_before_note_id uuid default null
)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
	v_mission public.qorpera_missions%rowtype;
	v_topic text := nullif(lower(btrim(coalesce(p_topic, ''))), '');
	v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 200);
	v_notes jsonb := '[]'::jsonb;
	v_before bigint;
	v_item jsonb;
	v_bytes integer := 0;
	v_next uuid;
begin
	select * into v_mission
	from public.qorpera_missions
	where id = p_mission_id and profile_id = p_profile_id;
	if v_mission.id is null then
		raise exception 'Mission not found' using errcode = 'P0002';
	end if;

	if p_before_note_id is not null then
		select ord into v_before from jsonb_array_elements(v_mission.board_notes) with ordinality as n(item, ord)
		where item ->> 'id' = p_before_note_id::text and (v_topic is null or item ->> 'topic' = v_topic);
		if not found then
			raise exception 'Board cursor expired. Read the latest notes again.' using errcode = '22023';
		end if;
	end if;
	for v_item in
		select item from jsonb_array_elements(v_mission.board_notes) with ordinality as n(item, ord)
		where (v_topic is null or item ->> 'topic' = v_topic) and (v_before is null or ord < v_before)
		order by ord desc limit v_limit + 1
	loop
		v_bytes := v_bytes + octet_length(regexp_replace(to_jsonb(v_item::text)::text, U&'[<>&\2028\2029]', '000000', 'g')) + 1;
		if jsonb_array_length(v_notes) = v_limit or (v_notes <> '[]'::jsonb and v_bytes > 26000) then
			v_next := (v_notes #>> '{0,id}')::uuid;
			exit;
		end if;
		v_notes := jsonb_build_array(v_item) || v_notes;
	end loop;

	return jsonb_build_object(
		'missionId', v_mission.id,
		'title', v_mission.title,
		'status', v_mission.status,
		'contractsPath', v_mission.contracts_path,
		'nextBeforeNoteId', v_next,
		'notes', v_notes
	);
end $$;
revoke all on function public.qorpera_native_mission_read_board(uuid, uuid, text, integer, uuid)
	from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_native_mission_read_board(uuid, uuid, text, integer, uuid) to service_role;

create function public.qorpera_native_mission_cancel(
	p_profile_id uuid,
	p_mission_id uuid
)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
	v_mission public.qorpera_missions%rowtype;
	v_session_id uuid;
begin
	perform public.qorpera_lock_coding_workers(array(
		select s.worker_id from public.qorpera_surface_sessions s
		where s.mission_id = p_mission_id and s.profile_id = p_profile_id and s.worker_id is not null
			and s.state in ('queued','running','reconciling','reconciling_running')
	));
	select * into v_mission
	from public.qorpera_missions
	where id = p_mission_id and profile_id = p_profile_id
	for update;
	if v_mission.id is null then
		raise exception 'Mission not found' using errcode = 'P0002';
	end if;

	if v_mission.status in ('cancelled', 'completed') then
		return public.qorpera_mission_json(v_mission, 'agent');
	end if;
	if v_mission.status = 'shipping' then
		raise exception 'Cannot cancel a mission while shipping' using errcode = '55000';
	end if;
	perform 1 from public.qorpera_surface_sessions where mission_id = p_mission_id order by id for update nowait;
	update public.qorpera_missions set status = 'cancelled' where id = p_mission_id;
	update public.qorpera_surface_sessions set state = 'failed', current_activity = null, updated_at = clock_timestamp()
	where mission_id = p_mission_id and verification_request_id is not null;
	for v_session_id in
		select ss.id from public.qorpera_surface_sessions ss
		where ss.mission_id = p_mission_id and not ss.is_internal
			and ss.state in ('queued', 'running', 'reconciling', 'reconciling_running')
	loop
		perform public.qorpera_native_surface_cancel_session_turn(p_profile_id, v_session_id, 'Mission cancelled.');
	end loop;

	update public.qorpera_swarm_tasks
	set status = 'cancelled', updated_at = clock_timestamp()
	where mission_id = p_mission_id
		and status not in ('completed', 'cancelled');

	update public.qorpera_missions
	set status = 'cancelled', completed_at = coalesce(completed_at, clock_timestamp()), updated_at = clock_timestamp()
	where id = p_mission_id
	returning * into v_mission;

	return public.qorpera_mission_json(v_mission, 'agent');
end $$;
revoke all on function public.qorpera_native_mission_cancel(uuid, uuid)
	from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_native_mission_cancel(uuid, uuid) to service_role;

create function public.qorpera_native_spawn_cross_surface_session(
	p_profile_id uuid,
	p_source_surface_id uuid,
	p_target_surface_slug text,
	p_prompt text,
	p_title text default null,
	p_mission_id uuid default null,
	p_callback_agent_id uuid default null,
	p_claimed_paths text[] default '{}',
	p_review_policy text default 'checks_only'
)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
	v_source public.qorpera_surfaces%rowtype;
	v_target public.qorpera_surfaces%rowtype;
	v_title text;
	v_result jsonb;
begin
	select * into v_source
	from public.qorpera_surfaces
	where id = p_source_surface_id and profile_id = p_profile_id;
	if v_source.id is null then
		raise exception 'Source surface not found' using errcode = 'P0002';
	end if;

	select * into v_target
	from public.qorpera_surfaces
	where profile_id = p_profile_id
		and slug = lower(btrim(coalesce(p_target_surface_slug, '')))
		and status = 'active';
	if v_target.id is null then
		raise exception 'Target surface not found' using errcode = 'P0002';
	end if;

	v_title := left(coalesce(nullif(btrim(p_title), ''), 'From ' || v_source.title || ': ' || left(btrim(p_prompt), 64)), 160);

	v_result := public.qorpera_service_start_surface_session(
		p_profile_id,
		v_target.id,
		p_prompt,
		v_title,
		'cross_surface',
		left('From ' || v_source.title, 160),
		null,
		null,
		null,
		null,
		true,
		p_callback_agent_id,
		p_mission_id,
		null,
		coalesce(nullif(lower(btrim(coalesce(p_review_policy, ''))), ''), 'checks_only'),
		coalesce(p_claimed_paths, '{}'::text[])
	);

	update public.qorpera_surface_sessions
	set origin_ref = jsonb_build_object(
		'sourceSurfaceId', v_source.id,
		'sourceSurfaceSlug', v_source.slug,
		'missionId', p_mission_id
	)
	where id = (v_result ->> 'sessionId')::uuid;

	return v_result || jsonb_build_object(
		'sourceSurfaceId', v_source.id,
		'sourceSurfaceSlug', v_source.slug,
		'targetSurfaceId', v_target.id,
		'targetSurfaceSlug', v_target.slug
	);
end $$;
revoke all on function public.qorpera_native_spawn_cross_surface_session(uuid, uuid, text, text, text, uuid, uuid, text[], text)
	from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_native_spawn_cross_surface_session(uuid, uuid, text, text, text, uuid, uuid, text[], text) to service_role;

create function public.qorpera_list_missions(
	p_company_id uuid,
	p_limit integer default 30
)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
	v_limit integer := least(greatest(coalesce(p_limit, 30), 1), 60);
begin
	perform public.qorpera_assert_surface_member(p_company_id, false);
	return coalesce((
		select jsonb_agg(public.qorpera_mission_json(m, 'list') order by m.updated_at desc, m.id)
		from (
			select *
			from public.qorpera_missions
			where profile_id = p_company_id
			order by (status in ('completed','cancelled')), updated_at desc, id
			limit v_limit
		) m
	), '[]'::jsonb);
end $$;
revoke all on function public.qorpera_list_missions(uuid, integer)
	from public, anon, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_list_missions(uuid, integer) to authenticated;

create function public.qorpera_get_mission(p_mission_id uuid)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
	v_mission public.qorpera_missions%rowtype;
begin
	select * into v_mission from public.qorpera_missions where id = p_mission_id;
	if v_mission.id is null then
		raise exception 'Mission not found' using errcode = 'P0002';
	end if;
	perform public.qorpera_assert_surface_member(v_mission.profile_id, false);
	return public.qorpera_mission_json(v_mission);
end $$;
revoke all on function public.qorpera_get_mission(uuid)
	from public, anon, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_get_mission(uuid) to authenticated;

create function public.qorpera_post_mission_note(
	p_mission_id uuid,
	p_topic text,
	p_body text
)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
	v_mission public.qorpera_missions%rowtype;
	v_user_id uuid;
	v_name text;
begin
	select * into v_mission from public.qorpera_missions where id = p_mission_id;
	if v_mission.id is null then
		raise exception 'Mission not found' using errcode = 'P0002';
	end if;
	v_user_id := public.qorpera_assert_surface_member(v_mission.profile_id, true);
	select coalesce(
		nullif(btrim(left(public.qorpera_account_display_name(u.raw_user_meta_data), 120)), ''),
		nullif(btrim(u.email), ''),
		'Member'
	) into v_name
	from auth.users u
	where u.id = v_user_id;

	return public.qorpera_native_mission_post_note(
		v_mission.profile_id,
		v_mission.id,
		coalesce(nullif(btrim(p_topic), ''), 'review'),
		p_body,
		coalesce(v_name, 'Member'),
		'member',
		v_user_id,
		null,
		null
	);
end $$;
revoke all on function public.qorpera_post_mission_note(uuid, text, text)
	from public, anon, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_post_mission_note(uuid, text, text) to authenticated;

create function public.qorpera_cancel_mission(p_mission_id uuid)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
	v_mission public.qorpera_missions%rowtype;
begin
	select * into v_mission from public.qorpera_missions where id = p_mission_id;
	if v_mission.id is null then
		raise exception 'Mission not found' using errcode = 'P0002';
	end if;
	perform public.qorpera_assert_surface_member(v_mission.profile_id, true);
	perform public.qorpera_native_mission_cancel(v_mission.profile_id, v_mission.id);
	return public.qorpera_get_mission(p_mission_id);
end $$;
revoke all on function public.qorpera_cancel_mission(uuid)
	from public, anon, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_cancel_mission(uuid) to authenticated;

do $$
declare
	v_body text;
begin
	select prosrc into strict v_body from pg_proc where oid = 'public.qorpera_ship_surface_track(uuid,boolean)'::regprocedure;
	if strpos(v_body, 'v_user_id := public.qorpera_assert_surface_member(v_session.profile_id, true);') = 0 then
		raise exception '20260930983000 track ship authorization changed';
	end if;
	v_body := replace(v_body, 'v_user_id := public.qorpera_assert_surface_member(v_session.profile_id, true);',
		$guard$if p_approved_by is null then
		v_user_id := public.qorpera_assert_surface_member(v_session.profile_id, true);
	else
		perform public.qorpera_assert_surfaces_enabled();
		select user_id into v_user_id from public.qorpera_profile_members
		where user_id = p_approved_by and profile_id = v_session.profile_id and role <> 'viewer';
		if v_user_id is null then
			raise exception 'Approver is no longer an editor' using errcode = '42501';
		end if;
	end if;$guard$);
	execute format('create function public.qorpera_apply_surface_track(p_session_id uuid, p_publish boolean, p_approved_by uuid)
		returns jsonb language plpgsql security definer set search_path = '''' as %L', v_body);
end $$;
revoke all on function public.qorpera_apply_surface_track(uuid, boolean, uuid)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create or replace function public.qorpera_ship_surface_track(p_session_id uuid, p_publish boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
	return public.qorpera_apply_surface_track(p_session_id, p_publish, null);
end $$;

create function public.qorpera_surface_approval_block(p_session public.qorpera_surface_sessions, p_change_id uuid)
returns text language plpgsql stable security definer set search_path = '' as $$
begin
	if p_session.review_policy <> 'none' and not p_session.is_internal
		and (not p_session.verification_passed or p_session.state not in ('ready','completed')
			or public.qorpera_surface_checks_failure(p_session) is not null) then
		return 'verification';
	end if;
	if p_session.mission_id is not null and exists (
		select 1 from public.qorpera_swarm_tasks t join public.qorpera_missions m on m.id = t.mission_id
		where t.surface_session_id = p_session.id and m.status not in ('completed', 'cancelled')
			and (m.status <> 'shipping' or t.status <> 'running' or not coalesce(p_change_id = any(t.approved_change_ids), false))
	) then
		return 'mission';
	end if;
	return null;
end $$;
revoke all on function public.qorpera_surface_approval_block(public.qorpera_surface_sessions,uuid)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

do $$
declare
	v_owner name := (select pg_get_userbyid(proowner) from pg_proc
		where oid = 'public.qorpera_surface_session_json(public.qorpera_surface_sessions)'::regprocedure);
begin
	if v_owner in ('anon','authenticated','service_role','qorpera_secret_broker') then
		raise exception 'Session projection has an API owner';
	end if;
	execute format('grant execute on function public.qorpera_surface_approval_block(public.qorpera_surface_sessions,uuid) to %I', v_owner);
end $$;

select pg_temp.sp3_patch(
	'public.qorpera_surface_session_json(public.qorpera_surface_sessions)'::regprocedure,
	array[
		$old$		'missionId', p_session.mission_id,$old$,
		$new$		'missionId', p_session.mission_id,
		'approvalBlock', public.qorpera_surface_approval_block(p_session, null),$new$
	]
);

create function public.qorpera_surface_guard_track_approval()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
	v_block text;
begin
	select public.qorpera_surface_approval_block(s, new.id) into v_block
	from public.qorpera_surface_sessions s where s.id = new.session_id;
	if v_block = 'verification' then
		raise exception 'Finish verification before shipping this track' using errcode = '55000';
	elsif v_block = 'mission' then
		raise exception 'Ship this track with its mission' using errcode = '55000';
	end if;
	return new;
end $$;
revoke all on function public.qorpera_surface_guard_track_approval()
	from public, anon, authenticated, service_role, qorpera_secret_broker;
create trigger qorpera_surface_guard_track_approval before update of status on public.qorpera_surface_changes
	for each row when (old.status in ('staged','conflicted') and new.status in ('merging','merged'))
	execute function public.qorpera_surface_guard_track_approval();

create function public.qorpera_mission_review_resolution()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	if exists (
		select 1 from public.qorpera_surface_changes c
		join public.qorpera_swarm_tasks t on t.surface_session_id = c.session_id
		join public.qorpera_missions m on m.id = t.mission_id
		where c.id = any(new.selected_change_ids) and m.status not in ('completed','cancelled')
	) then
		new.auto_approve_after := false;
		new.auto_publish_after := false;
	end if;
	return new;
end $$;
revoke all on function public.qorpera_mission_review_resolution()
	from public, anon, authenticated, service_role, qorpera_secret_broker;
create trigger qorpera_mission_review_resolution before update of status on public.qorpera_surface_reconciliations
	for each row when (new.status = 'ready' and new.auto_approve_after)
	execute function public.qorpera_mission_review_resolution();

create function public.qorpera_mission_check_claim()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
	v_task record;
begin
	select t.*, m.ship_requested_by into v_task
	from public.qorpera_swarm_tasks t join public.qorpera_missions m on m.id = t.mission_id
	where t.surface_session_id = new.session_id and m.status = 'shipping';
	if not found then return new; end if;
	if v_task.status = 'running' and v_task.surface_id = new.surface_id
		and v_task.ship_requested_by = new.requested_by_user_id
		and new.payload ->> 'trackSessionId' = new.session_id::text
		and new.payload -> 'changeIds' = to_jsonb(v_task.approved_change_ids)
		and exists (
			select 1 from public.qorpera_profile_members pm join public.qorpera_surfaces sf on sf.profile_id = pm.profile_id
			where pm.profile_id = new.profile_id and pm.user_id = v_task.ship_requested_by and pm.role <> 'viewer'
				and sf.id = new.surface_id and sf.status = 'active' and to_jsonb(sf.auto_publish) = new.payload -> 'autoPublish'
		)
		and v_task.approved_change_ids = array(
			select c.id from public.qorpera_surface_changes c where c.session_id = new.session_id and c.status = 'merging'
			order by c.seq, c.id
		)
		and v_task.approval_fingerprint = public.qorpera_mission_track_fingerprint(new.session_id) then
		return new;
	end if;

	update public.qorpera_surface_changes set status = 'staged'
	where session_id = new.session_id and id = any(v_task.approved_change_ids) and status = 'merging';
	new.status := 'failed';
	new.error_detail := 'Mission approval changed before the merge. Review the track again.';
	new.lease_token := null;
	new.lease_expires_at := null;
	new.completed_at := clock_timestamp();
	return new;
end $$;
revoke all on function public.qorpera_mission_check_claim()
	from public, anon, authenticated, service_role, qorpera_secret_broker;
create trigger qorpera_mission_check_claim before update of status on public.qorpera_surface_jobs
	for each row when (new.kind = 'land_change' and old.status = 'queued' and new.status = 'running' and new.session_id is not null)
	execute function public.qorpera_mission_check_claim();

select pg_temp.sp3_patch(
	'public.qorpera_surface_claim_pending_jobs_for_lane(integer,text)'::regprocedure,
	array[
		$old$	left join public.qorpera_surface_sessions sess on sess.id = j.session_id;$old$,
		$new$	left join public.qorpera_surface_sessions sess on sess.id = j.session_id
	where j.status = 'running';$new$
	]
);

create function public.qorpera_mission_advance_shipping(p_mission_id uuid, p_initial boolean)
returns void language plpgsql security definer set search_path = '' as $$
declare
	v_mission public.qorpera_missions%rowtype;
	v_task public.qorpera_swarm_tasks%rowtype;
	v_session public.qorpera_surface_sessions%rowtype;
	v_error text;
	v_shipped jsonb;
begin
	select * into v_mission from public.qorpera_missions where id = p_mission_id and status = 'shipping' for update;
	if not found then return; end if;
	for v_task in
		select * from public.qorpera_swarm_tasks where mission_id = p_mission_id
			and status <> 'completed' order by ship_order for update
	loop
		begin
			select * into strict v_session from public.qorpera_surface_sessions where id = v_task.surface_session_id for update nowait;
			if v_task.status = 'ready' then
				perform 1 from public.qorpera_surfaces where id = v_task.surface_id and status = 'active' for update nowait;
				if not found then raise exception 'Mission surface is no longer active' using errcode = '55000'; end if;
				perform 1 from public.qorpera_surface_changes where session_id = v_session.id order by seq, id for update nowait;
				if v_session.state not in ('ready','completed') or v_session.pending_steer
					or v_session.verification_request_id is not null or v_session.question is not null
					or public.qorpera_surface_checks_failure(v_session) is not null
					or public.qorpera_mission_track_fingerprint(v_session.id) is distinct from v_task.approval_fingerprint then
					raise exception 'Track changed after approval. Review it again.' using errcode = '55000';
				end if;
				if cardinality(v_task.approved_change_ids) > 0 then
					update public.qorpera_swarm_tasks set status = 'running', updated_at = clock_timestamp() where id = v_task.id;
					perform public.qorpera_apply_surface_track(v_session.id, false, v_mission.ship_requested_by);
				end if;
			end if;

			if exists (
				select 1 from public.qorpera_surface_jobs j
				where j.session_id = v_task.surface_session_id and j.kind = 'land_change'
					and j.status in ('queued','running') and j.payload -> 'changeIds' = to_jsonb(v_task.approved_change_ids)
			) or exists (
				select 1 from public.qorpera_surface_reconciliations r
				where r.surface_id = v_task.surface_id and r.selected_change_ids && v_task.approved_change_ids
					and r.status in ('queued', 'running') and r.auto_approve_after
			) then
				return;
			end if;

			if exists (
				select 1 from unnest(v_task.approved_change_ids) id
				where not exists (
					select 1 from public.qorpera_surface_changes c
					where c.session_id = v_task.surface_session_id and c.id = id.id and c.status = 'merged'
				)
			) then
				if public.qorpera_mission_track_fingerprint(v_session.id) is distinct from v_task.approval_fingerprint then
					raise exception 'Track changed during shipping. Review the latest revision and settings.' using errcode = '55000';
				end if;
				raise exception 'The merge did not land. Review the track and retry.' using errcode = '55000';
			end if;
			update public.qorpera_swarm_tasks set status = 'completed', updated_at = clock_timestamp() where id = v_task.id;
		exception when others then
			if p_initial then raise; end if;
			v_error := case when sqlstate in ('55000', '42501') then sqlerrm
				else 'Could not continue shipping. Review the track and retry.' end;
			update public.qorpera_swarm_tasks
			set status = case when v_session.state in ('ready', 'completed') then 'ready' else 'failed' end,
				updated_at = clock_timestamp()
			where id = v_task.id;
			update public.qorpera_missions set
				status = case when v_session.state in ('ready', 'completed') then 'ready' else 'failed' end,
				ship_error = v_task.title || ' — ' || v_error, updated_at = clock_timestamp()
			where id = p_mission_id;
			return;
		end;
	end loop;
	select jsonb_agg(jsonb_build_object(
		'taskKey', t.task_key, 'sessionId', t.surface_session_id, 'surfaceSlug', sf.slug
	) order by t.ship_order) into v_shipped
	from public.qorpera_swarm_tasks t join public.qorpera_surfaces sf on sf.id = t.surface_id
	where t.mission_id = p_mission_id;
	update public.qorpera_missions set
		status = 'completed', completed_at = clock_timestamp(), updated_at = clock_timestamp(),
		ship_summary = jsonb_build_object(
			'shippedByUserId', v_mission.ship_requested_by, 'shippedAt', clock_timestamp(), 'orderedTasks', v_shipped
		)
	where id = p_mission_id;
end $$;
revoke all on function public.qorpera_mission_advance_shipping(uuid, boolean)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create function public.qorpera_mission_on_land()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
	v_ids uuid[];
	v_mission_id uuid;
begin
	if tg_table_name = 'qorpera_surface_jobs' then
		select array_agg(value::uuid) into v_ids from jsonb_array_elements_text(new.payload -> 'changeIds');
	else
		v_ids := new.selected_change_ids;
	end if;
	for v_mission_id in
		select distinct t.mission_id
		from public.qorpera_surface_changes c
		join public.qorpera_swarm_tasks t on t.surface_session_id = c.session_id
		where c.id = any(v_ids) and t.status = 'running' and t.approved_change_ids && v_ids
	loop
		perform public.qorpera_mission_advance_shipping(v_mission_id, false);
	end loop;
	return new;
end $$;
revoke all on function public.qorpera_mission_on_land()
	from public, anon, authenticated, service_role, qorpera_secret_broker;
create trigger qorpera_mission_on_land after update of status on public.qorpera_surface_jobs
	for each row when (new.kind = 'land_change' and old.status <> new.status and new.status in ('completed', 'failed'))
	execute function public.qorpera_mission_on_land();
create constraint trigger qorpera_mission_on_reconcile after update of status on public.qorpera_surface_reconciliations
	deferrable initially deferred for each row when (old.auto_approve_after and old.status <> new.status and new.status in ('failed','ready'))
	execute function public.qorpera_mission_on_land();

create function public.qorpera_ship_mission(p_mission_id uuid, p_review_token text)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
	v_mission public.qorpera_missions%rowtype;
	v_user_id uuid;
	v_task record;
	v_ordered text[] := '{}';
	v_current_token text;
	v_count integer;
begin
	select * into v_mission from public.qorpera_missions where id = p_mission_id;
	if v_mission.id is null then
		raise exception 'Mission not found' using errcode = 'P0002';
	end if;
	v_user_id := public.qorpera_assert_surface_member(v_mission.profile_id, true);
	select * into strict v_mission from public.qorpera_missions where id = p_mission_id for update;
	if v_mission.status in ('shipping', 'completed') then
		return public.qorpera_mission_json(v_mission);
	end if;
	select count(*) into v_count from public.qorpera_swarm_tasks where mission_id = p_mission_id;
	if v_mission.status <> 'ready' or v_count = 0 then
		raise exception 'Mission is not ready to ship' using errcode = '22023';
	end if;
	perform 1 from public.qorpera_surface_sessions s join public.qorpera_swarm_tasks t on t.surface_session_id = s.id
	where t.mission_id = p_mission_id order by s.id for update of s nowait;
	perform 1 from public.qorpera_surfaces sf join public.qorpera_swarm_tasks t on t.surface_id = sf.id
	where t.mission_id = p_mission_id order by sf.id for update of sf nowait;
	perform 1 from public.qorpera_surface_changes c join public.qorpera_swarm_tasks t on t.surface_session_id = c.session_id
	where t.mission_id = p_mission_id order by c.session_id, c.seq, c.id for update of c nowait;

	v_current_token := public.qorpera_mission_review_token(v_mission.id);
	if v_current_token is null or p_review_token is distinct from v_current_token then
		raise exception 'This mission changed. Review the latest tracks before shipping.' using errcode = '55000';
	end if;
	while cardinality(v_ordered) < v_count loop
		select * into v_task from public.qorpera_swarm_tasks t
		where t.mission_id = p_mission_id and not t.task_key = any(v_ordered) and t.depends_on <@ v_ordered
		order by t.created_at, t.task_key limit 1;
		if not found then raise exception 'Unresolved mission dependencies' using errcode = '22023'; end if;
		v_ordered := array_append(v_ordered, v_task.task_key);
		update public.qorpera_swarm_tasks
		set ship_order = cardinality(v_ordered), approved_change_ids = array(
				select id from public.qorpera_surface_changes where session_id = v_task.surface_session_id and status = 'staged' order by seq, id
			),
			approval_fingerprint = public.qorpera_mission_track_fingerprint(v_task.surface_session_id)
		where id = v_task.id;
	end loop;
	update public.qorpera_missions set
		status = 'shipping', ship_requested_by = v_user_id, ship_error = null, updated_at = clock_timestamp()
	where id = p_mission_id;
	perform public.qorpera_mission_advance_shipping(p_mission_id, true);
	select * into strict v_mission from public.qorpera_missions where id = p_mission_id;
	return public.qorpera_mission_json(v_mission);
end $$;
revoke all on function public.qorpera_ship_mission(uuid, text)
	from public, anon, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_ship_mission(uuid, text) to authenticated;

select pg_temp.sp3_patch(
	'public.qorpera_record_runtime_observation(uuid,jsonb)'::regprocedure,
	array[
		$old$'coding_subworktree_cleanup',$old$,
		$new$'coding_subworktree_cleanup','manage_mission','swarm_post_note','swarm_read_board','spawn_cross_surface_session',$new$
	]
);

insert into public.qorpera_native_host_calls(name, scope) values
	('qorpera_native_mission_create', 'profile'),
	('qorpera_native_mission_add_tasks', 'profile'),
	('qorpera_native_mission_inspect', 'profile'),
	('qorpera_native_mission_post_note', 'profile'),
	('qorpera_native_mission_read_board', 'profile'),
	('qorpera_native_mission_cancel', 'profile'),
	('qorpera_native_spawn_cross_surface_session', 'profile')
on conflict (name) do nothing;
