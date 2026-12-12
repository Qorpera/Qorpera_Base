do $$
begin
	if to_regclass('public.qorpera_missions') is not null then
		raise exception '20260930968000 is already applied';
	end if;
	if to_regprocedure('public.qorpera_service_start_surface_session(uuid,uuid,text,text,text,text,integer,text,text[],text,boolean,uuid,uuid,uuid,text,text[])') is null
		or to_regprocedure('public.qorpera_surface_complete_session_turn(uuid,text,text,jsonb,text[],text,uuid)') is null
		or to_regprocedure('public.qorpera_approve_session_all(uuid)') is null
		or to_regprocedure('public.qorpera_record_runtime_observation(uuid,jsonb)') is null then
		raise exception '20260930968000 requires Phase 2 migration 20260930967000';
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
			raise exception '20260930968000: anchor matched % time(s) in %: %', coalesce(v_hits, 0), p_fn, left(v_old, 120);
		end if;
		v_def := replace(v_def, v_old, v_new);
		v_idx := v_idx + 2;
	end loop;
	execute v_def;
end $$;

alter table public.qorpera_runtime_workers
	add column if not exists parent_worker_id uuid references public.qorpera_runtime_workers(id) on delete set null,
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
	completed_at timestamptz
);
alter table public.qorpera_missions enable row level security;
revoke all on public.qorpera_missions from public, anon, authenticated, service_role, qorpera_secret_broker;

create index qorpera_missions_profile_status_idx
	on public.qorpera_missions(profile_id, status, updated_at desc);

create table public.qorpera_swarm_tasks (
	id uuid primary key default gen_random_uuid(),
	mission_id uuid not null references public.qorpera_missions(id) on delete cascade,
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
		check (review_policy in ('none', 'checks_only', 'critic', 'visual_qa')),
	status text not null default 'pending'
		check (status in ('pending', 'queued', 'running', 'ready', 'blocked', 'completed', 'failed', 'cancelled')),
	output_summary text,
	created_at timestamptz not null default clock_timestamp(),
	updated_at timestamptz not null default clock_timestamp(),
	unique (mission_id, task_key)
);
alter table public.qorpera_swarm_tasks enable row level security;
revoke all on public.qorpera_swarm_tasks from public, anon, authenticated, service_role, qorpera_secret_broker;

create index qorpera_swarm_tasks_mission_idx
	on public.qorpera_swarm_tasks(mission_id, created_at asc);

create index qorpera_swarm_tasks_session_idx
	on public.qorpera_swarm_tasks(surface_session_id)
	where surface_session_id is not null;

create function public.qorpera_mission_has_cycle(p_mission_id uuid)
returns boolean
language sql stable security definer set search_path = '' as $$
	with recursive walk(task_key, path, is_cycle) as (
		select t.task_key, array[t.task_key], false
		from public.qorpera_swarm_tasks t
		where t.mission_id = p_mission_id
		union all
		select dep.dep_key, w.path || dep.dep_key, dep.dep_key = any(w.path)
		from walk w
		join public.qorpera_swarm_tasks t
			on t.mission_id = p_mission_id and t.task_key = w.task_key
		cross join lateral unnest(t.depends_on) as dep(dep_key)
		where not w.is_cycle
			and array_length(w.path, 1) < 65
	)
	select exists (select 1 from walk where is_cycle)
$$;
revoke all on function public.qorpera_mission_has_cycle(uuid)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create function public.qorpera_mission_json(p_mission public.qorpera_missions)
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
		'boardNotes', coalesce(p_mission.board_notes, '[]'::jsonb),
		'shipSummary', p_mission.ship_summary,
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
					'surfaceSessionId', t.surface_session_id,
					'title', t.title,
					'prompt', t.prompt,
					'claimedPaths', to_jsonb(t.claimed_paths),
					'dependsOn', to_jsonb(t.depends_on),
					'reviewPolicy', t.review_policy,
					'status', t.status,
					'outputSummary', t.output_summary,
					'sessionState', ss.state,
					'checksSummary', ss.checks_summary,
					'question', ss.question,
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
revoke all on function public.qorpera_mission_json(public.qorpera_missions)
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
	v_completed integer := 0;
	v_failed integer := 0;
	v_active integer := 0;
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
			v_mission.owner_agent_id,
			v_mission.id,
			null,
			v_task.review_policy,
			v_task.claimed_paths
		);
		v_session_id := (v_started ->> 'sessionId')::uuid;
		update public.qorpera_swarm_tasks
		set
			surface_session_id = v_session_id,
			status = 'queued',
			updated_at = clock_timestamp()
		where id = v_task.id;
		v_dispatched := v_dispatched + 1;
	end loop;

	select
		count(*) filter (where status <> 'cancelled'),
		count(*) filter (where status in ('ready', 'completed')),
		count(*) filter (where status = 'completed'),
		count(*) filter (where status = 'failed'),
		count(*) filter (where status in ('pending', 'queued', 'running', 'blocked'))
	into v_total, v_ready_or_done, v_completed, v_failed, v_active
	from public.qorpera_swarm_tasks
	where mission_id = p_mission_id;

	if v_total > 0 then
		if v_completed = v_total then
			v_next_status := 'completed';
		elsif v_ready_or_done = v_total then
			v_next_status := 'ready';
		elsif v_failed > 0 and v_active = 0 then
			v_next_status := 'failed';
		else
			v_next_status := 'active';
		end if;
		if v_mission.status is distinct from v_next_status then
			update public.qorpera_missions
			set
				status = v_next_status,
				completed_at = case when v_next_status = 'completed' then coalesce(completed_at, clock_timestamp()) else completed_at end,
				updated_at = clock_timestamp()
			where id = p_mission_id;
		end if;
	end if;

	return v_dispatched;
end $$;
revoke all on function public.qorpera_mission_dispatch_ready_tasks(uuid)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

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
	if p_session.id is null then
		return;
	end if;
	select * into v_task
	from public.qorpera_swarm_tasks
	where surface_session_id = p_session.id
	for update;
	if v_task.id is null or v_task.status = 'cancelled' then
		return;
	end if;

	v_task_status := case p_session.state
		when 'ready' then 'ready'
		when 'completed' then 'completed'
		when 'needs_input' then 'blocked'
		when 'failed' then 'failed'
		when 'discarded' then 'cancelled'
		when 'running' then 'running'
		when 'queued' then 'queued'
		else v_task.status
	end;

	update public.qorpera_swarm_tasks
	set
		status = v_task_status,
		output_summary = coalesce(nullif(left(btrim(coalesce(p_summary, '')), 4000), ''), output_summary),
		updated_at = clock_timestamp()
	where id = v_task.id;

	perform public.qorpera_mission_dispatch_ready_tasks(v_task.mission_id);
end $$;
revoke all on function public.qorpera_mission_sync_session_turn(public.qorpera_surface_sessions, text)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

select pg_temp.sp3_patch(
	'public.qorpera_surface_complete_session_turn(uuid,text,text,jsonb,text[],text,uuid)'::regprocedure,
	array[
$old$				),
				null
			);
		end if;
	end if;

	return public.qorpera_surface_session_json(v_session);$old$,
$new$				),
				null
			);
		end if;
	end if;

	perform public.qorpera_mission_sync_session_turn(v_session, p_reply_text);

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
	if jsonb_array_length(p_tasks) > 32 then
		raise exception 'A mission accepts at most 32 tasks per call' using errcode = '22023';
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

		if v_item ? 'claimedPaths' and jsonb_typeof(v_item -> 'claimedPaths') = 'array' then
			select coalesce(array_agg(value), '{}'::text[]) into v_claimed
			from jsonb_array_elements_text(v_item -> 'claimedPaths');
		else
			v_claimed := '{}'::text[];
		end if;
		if not public.qorpera_code_claimed_paths_valid(v_claimed) then
			raise exception 'Invalid claimedPaths on task %', v_key using errcode = '22023';
		end if;

		if v_item ? 'dependsOn' and jsonb_typeof(v_item -> 'dependsOn') = 'array' then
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
		if v_policy not in ('none', 'checks_only', 'critic', 'visual_qa') then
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
	return public.qorpera_mission_json(v_mission);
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
	return public.qorpera_mission_json(v_mission);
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
		return jsonb_build_object('mission', public.qorpera_mission_json(v_mission));
	end if;

	return jsonb_build_object(
		'missions', coalesce((
			select jsonb_agg(public.qorpera_mission_json(m) order by m.updated_at desc)
			from (
				select *
				from public.qorpera_missions
				where profile_id = p_profile_id
					and (p_status is null or status = p_status)
				order by updated_at desc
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
	p_limit integer default 50
)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
	v_mission public.qorpera_missions%rowtype;
	v_topic text := nullif(lower(btrim(coalesce(p_topic, ''))), '');
	v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 200);
	v_notes jsonb;
begin
	select * into v_mission
	from public.qorpera_missions
	where id = p_mission_id and profile_id = p_profile_id;
	if v_mission.id is null then
		raise exception 'Mission not found' using errcode = 'P0002';
	end if;

	select coalesce(jsonb_agg(item order by ord), '[]'::jsonb) into v_notes
	from (
		select item, ord
		from jsonb_array_elements(coalesce(v_mission.board_notes, '[]'::jsonb)) with ordinality as elems(item, ord)
		where v_topic is null or item ->> 'topic' = v_topic
		order by ord desc
		limit v_limit
	) filtered;

	return jsonb_build_object(
		'missionId', v_mission.id,
		'title', v_mission.title,
		'status', v_mission.status,
		'contractsPath', v_mission.contracts_path,
		'notes', v_notes
	);
end $$;
revoke all on function public.qorpera_native_mission_read_board(uuid, uuid, text, integer)
	from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_native_mission_read_board(uuid, uuid, text, integer) to service_role;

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
	select * into v_mission
	from public.qorpera_missions
	where id = p_mission_id and profile_id = p_profile_id
	for update;
	if v_mission.id is null then
		raise exception 'Mission not found' using errcode = 'P0002';
	end if;

	for v_session_id in
		select t.surface_session_id
		from public.qorpera_swarm_tasks t
		join public.qorpera_surface_sessions ss on ss.id = t.surface_session_id
		where t.mission_id = p_mission_id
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

	return public.qorpera_mission_json(v_mission);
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

	v_title := coalesce(nullif(btrim(coalesce(p_title, '')), ''), 'From ' || v_source.title || ': ' || left(btrim(coalesce(p_prompt, '')), 64));

	v_result := public.qorpera_service_start_surface_session(
		p_profile_id,
		v_target.id,
		p_prompt,
		v_title,
		'cross_surface',
		'From ' || v_source.title,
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
		select jsonb_agg(public.qorpera_mission_json(m) order by m.updated_at desc)
		from (
			select *
			from public.qorpera_missions
			where profile_id = p_company_id
			order by updated_at desc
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
	return public.qorpera_native_mission_cancel(v_mission.profile_id, v_mission.id);
end $$;
revoke all on function public.qorpera_cancel_mission(uuid)
	from public, anon, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_cancel_mission(uuid) to authenticated;

create function public.qorpera_ship_mission(p_mission_id uuid)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
	v_mission public.qorpera_missions%rowtype;
	v_user_id uuid;
	v_unready_count integer;
	v_shipped jsonb := '[]'::jsonb;
	v_task record;
	v_shipped_keys text[] := '{}'::text[];
	v_progress boolean := true;
begin
	select * into v_mission from public.qorpera_missions where id = p_mission_id for update;
	if v_mission.id is null then
		raise exception 'Mission not found' using errcode = 'P0002';
	end if;
	v_user_id := public.qorpera_assert_surface_member(v_mission.profile_id, true);
	if v_mission.status in ('cancelled', 'completed') then
		return public.qorpera_mission_json(v_mission);
	end if;

	select count(*) into v_unready_count
	from public.qorpera_swarm_tasks
	where mission_id = p_mission_id
		and status not in ('ready', 'completed', 'cancelled');
	if v_unready_count > 0 then
		raise exception 'Cannot ship mission while % task(s) are not ready', v_unready_count using errcode = '22023';
	end if;

	update public.qorpera_missions
	set status = 'shipping', updated_at = clock_timestamp()
	where id = p_mission_id;

	while v_progress loop
		v_progress := false;
		for v_task in
			select t.*, sf.slug as surface_slug
			from public.qorpera_swarm_tasks t
			join public.qorpera_surfaces sf on sf.id = t.surface_id
			where t.mission_id = p_mission_id
				and t.status in ('ready', 'completed')
				and not (t.task_key = any(v_shipped_keys))
				and not exists (
					select 1 from unnest(t.depends_on) as dep_key
					where not (dep_key = any(v_shipped_keys))
						and exists (
							select 1 from public.qorpera_swarm_tasks up
							where up.mission_id = p_mission_id
								and up.task_key = dep_key
								and up.status <> 'cancelled'
						)
				)
			order by t.created_at asc, t.task_key asc
		loop
			if v_task.status = 'ready' and v_task.surface_session_id is not null then
				if exists (
					select 1 from public.qorpera_surface_changes
					where session_id = v_task.surface_session_id
						and status in ('staged', 'conflicted')
				) then
					perform public.qorpera_approve_session_all(v_task.surface_session_id);
				end if;
				update public.qorpera_swarm_tasks
				set status = 'completed', updated_at = clock_timestamp()
				where id = v_task.id;
			end if;
			v_shipped_keys := array_append(v_shipped_keys, v_task.task_key);
			v_shipped := v_shipped || jsonb_build_array(
				jsonb_build_object(
					'taskKey', v_task.task_key,
					'surfaceSlug', v_task.surface_slug,
					'sessionId', v_task.surface_session_id
				)
			);
			v_progress := true;
		end loop;
	end loop;

	update public.qorpera_missions
	set
		status = 'completed',
		ship_summary = jsonb_build_object(
			'shippedByUserId', v_user_id,
			'shippedAt', clock_timestamp(),
			'orderedTasks', v_shipped
		),
		completed_at = clock_timestamp(),
		updated_at = clock_timestamp()
	where id = p_mission_id
	returning * into v_mission;

	return public.qorpera_mission_json(v_mission);
end $$;
revoke all on function public.qorpera_ship_mission(uuid)
	from public, anon, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_ship_mission(uuid) to authenticated;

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
