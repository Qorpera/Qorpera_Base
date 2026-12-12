alter table public.qorpera_coding_executors
	drop constraint qorpera_coding_executors_harnesses_check,
	add constraint qorpera_coding_executors_harnesses_check
		check (harnesses <@ array['codex', 'claude-code', 'gemini'] and cardinality(harnesses) >= 1);

alter table public.qorpera_coding_sessions
	drop constraint qorpera_coding_sessions_harness_check,
	add constraint qorpera_coding_sessions_harness_check
		check (harness in ('codex', 'claude-code', 'gemini'));

alter table public.qorpera_surface_sessions
	add column if not exists claimed_paths text[] not null default '{}';

alter table public.qorpera_surface_sessions
	drop constraint if exists qorpera_surface_sessions_claimed_paths_check,
	add constraint qorpera_surface_sessions_claimed_paths_check
		check (public.qorpera_code_claimed_paths_valid(claimed_paths));

create function pg_temp.sp2_patch(p_proc regprocedure, p_pairs text[])
returns void language plpgsql as $$
declare
	v_src text := pg_get_functiondef(p_proc);
	v_i integer;
	v_old text;
	v_new text;
	v_hits integer;
begin
	if coalesce(array_length(p_pairs, 1), 0) % 2 <> 0 then
		raise exception 'sp2_patch requires old/new pairs for %', p_proc;
	end if;
	for v_i in 1..coalesce(array_length(p_pairs, 1), 0) by 2 loop
		v_old := p_pairs[v_i];
		v_new := p_pairs[v_i + 1];
		v_hits := (length(v_src) - length(replace(v_src, v_old, ''))) / nullif(length(v_old), 0);
		if coalesce(v_hits, 0) <> 1 then
			raise exception 'sp2_patch anchor found % time(s) in %: %', coalesce(v_hits, 0), p_proc, left(v_old, 120);
		end if;
		v_src := replace(v_src, v_old, v_new);
	end loop;
	execute v_src;
end $$;

create or replace function public.qorpera_surface_active_siblings_json(
	p_surface_id uuid,
	p_exclude_session_id uuid,
	p_claimed_paths text[] default '{}'
)
returns jsonb
language sql stable security definer set search_path = '' as $$
	with active as (
		select
			s.id,
			s.title,
			s.state,
			coalesce(s.claimed_paths, '{}'::text[]) as claimed_paths,
			coalesce((
				select array_agg(distinct p order by p)
				from (
					select unnest(coalesce(ch.affected_paths, '{}'::text[])) as p
					from public.qorpera_surface_changes ch
					where ch.session_id = s.id
						and ch.status in ('staged', 'conflicted')
					limit 32
				) sub
			), '{}'::text[]) as affected_paths,
			s.updated_at
		from public.qorpera_surface_sessions s
		where s.surface_id = p_surface_id
			and s.state in ('queued', 'running', 'ready', 'needs_input')
			and coalesce(s.is_internal, false) = false
			and (p_exclude_session_id is null or s.id <> p_exclude_session_id)
		order by s.updated_at desc, s.id asc
		limit 12
	)
	select coalesce(jsonb_agg(jsonb_build_object(
		'sessionId', a.id,
		'title', a.title,
		'state', a.state,
		'claimedPaths', to_jsonb(a.claimed_paths),
		'affectedPaths', to_jsonb(a.affected_paths),
		'overlapsClaimedPaths', (
			cardinality(coalesce(p_claimed_paths, '{}'::text[])) > 0
			and (
				coalesce(cardinality(public.qorpera_code_paths_overlap(p_claimed_paths, a.claimed_paths)), 0) > 0
				or coalesce(cardinality(public.qorpera_code_paths_overlap(p_claimed_paths, a.affected_paths)), 0) > 0
			)
		)
	) order by a.updated_at desc, a.id asc), '[]'::jsonb)
	from active a
$$;
revoke all on function public.qorpera_surface_active_siblings_json(uuid, uuid, text[])
	from public, anon, authenticated, service_role, qorpera_secret_broker;

select pg_temp.sp2_patch(
	'public.qorpera_surface_session_json(public.qorpera_surface_sessions)'::regprocedure,
	array[
$old$		'discardReason', p_session.discard_reason,$old$,
$new$		'discardReason', p_session.discard_reason,
		'claimedPaths', to_jsonb(coalesce(p_session.claimed_paths, '{}'::text[])),$new$
	]
);

select pg_temp.sp2_patch(
	'public.qorpera_begin_native_coding_execution(jsonb,text,text,text,text,text,integer)'::regprocedure,
	array[
$old$	if v_workspace_kind = 'surface_folder' then$old$,
$new$	select jsonb_build_object('tools', coalesce(jsonb_agg(tool), '[]'::jsonb)) into v_catalog
	from jsonb_array_elements(v_catalog -> 'tools') tool
	where tool ->> 'name' not in ('subagent_spawn','subagent_wait','subagent_status','subagent_cancel')
		and not (v_workspace_kind = 'git_repo' and tool ->> 'name' in (
			'coding_subworktree_create','coding_subworktree_diff','coding_subworktree_merge','coding_subworktree_cleanup'
		));
	if v_workspace_kind = 'surface_folder' then$new$
	]
);

select pg_temp.sp2_patch(
	'public.qorpera_native_surface_read_session_turn(uuid,uuid,uuid)'::regprocedure,
	array[
$old$		'missionId', v_session.mission_id,$old$,
$new$		'missionId', v_session.mission_id,
		'claimedPaths', to_jsonb(coalesce(v_session.claimed_paths, '{}'::text[])),
		'siblingSessions', public.qorpera_surface_active_siblings_json(v_session.surface_id, v_session.id, v_session.claimed_paths),$new$
	]
);

select pg_temp.sp2_patch(
	'public.qorpera_native_surface_inspect_session(uuid,uuid)'::regprocedure,
	array[
$old$		'explorationSiblings', v_siblings,$old$,
$new$		'explorationSiblings', v_siblings,
		'claimedPaths', to_jsonb(coalesce(v_session.claimed_paths, '{}'::text[])),
		'activeSiblings', public.qorpera_surface_active_siblings_json(v_session.surface_id, v_session.id, v_session.claimed_paths),$new$
	]
);

select pg_temp.sp2_patch(
	'public.qorpera_surface_enqueue_session_run(uuid,uuid)'::regprocedure,
	array[
$old$			insert into public.qorpera_coding_sessions(
				worker_id, profile_id, environment_id, session_id, harness, model, workspace_kind, repository, branch, base_sha,
				phase, surface_session_id
			)
			values (
				v_worker.id, v_session.profile_id, v_cofounder.environment_id, null, v_harness,
				nullif(v_coding_sponsor ->> 'model', ''), v_workspace_kind, v_repo,
				'qorpera/coding/' || v_worker.id::text, null,
				'queued', v_session.id
			)$old$,
$new$			insert into public.qorpera_coding_sessions(
				worker_id, profile_id, environment_id, session_id, harness, model, workspace_kind, repository, branch, base_sha,
				phase, surface_session_id, claimed_paths
			)
			values (
				v_worker.id, v_session.profile_id, v_cofounder.environment_id, null, v_harness,
				nullif(v_coding_sponsor ->> 'model', ''), v_workspace_kind, v_repo,
				'qorpera/coding/' || v_worker.id::text, null,
				'queued', v_session.id, coalesce(v_session.claimed_paths, '{}'::text[])
			)$new$
	]
);

drop function public.qorpera_service_start_surface_session(uuid, uuid, text, text, text, text, integer, text, text[], text, boolean, uuid, uuid, uuid, text);
create function public.qorpera_service_start_surface_session(
	p_company_id uuid,
	p_surface_id uuid,
	p_prompt text,
	p_title text default null,
	p_origin_kind text default 'cofounder',
	p_origin_label text default 'Co-Founder',
	p_exploration_count integer default null,
	p_exploration_title text default null,
	p_variant_labels text[] default null,
	p_supersede_key text default null,
	p_notify_on_ready boolean default false,
	p_callback_agent_id uuid default null,
	p_mission_id uuid default null,
	p_parent_run_id uuid default null,
	p_review_policy text default 'none',
	p_claimed_paths text[] default '{}'
)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
	v_surface public.qorpera_surfaces%rowtype;
	v_prompt text := btrim(coalesce(p_prompt, ''));
	v_title text;
	v_exploration_id uuid;
	v_session public.qorpera_surface_sessions%rowtype;
	v_session_ids uuid[] := '{}'::uuid[];
	v_placement jsonb;
	v_machine_id uuid;
	v_idx integer;
	v_count integer;
	v_variant_label text;
	v_owner_label text := coalesce(nullif(btrim(coalesce(p_origin_label, '')), ''), 'Co-Founder');
	v_supersede_key text := nullif(lower(btrim(coalesce(p_supersede_key, ''))), '');
	v_review_policy text := coalesce(nullif(lower(btrim(coalesce(p_review_policy, ''))), ''), 'none');
	v_callback_agent_id uuid := null;
	v_claimed_paths text[] := coalesce(p_claimed_paths, '{}'::text[]);
	v_overlaps jsonb := '[]'::jsonb;
begin
	if v_supersede_key is not null and v_supersede_key !~ '^[a-z0-9][a-z0-9._:-]{0,79}$' then
		raise exception 'supersedeKey must be 1..80 lower-case letters, digits, dots, colons, underscores, or hyphens' using errcode = '22023';
	end if;
	if v_review_policy not in ('none', 'checks_only', 'critic') then
		raise exception 'reviewPolicy must be none, checks_only, or critic' using errcode = '22023';
	end if;
	if not public.qorpera_code_claimed_paths_valid(v_claimed_paths) then
		raise exception 'claimedPaths must be up to 32 distinct safe relative paths' using errcode = '22023';
	end if;
	if char_length(v_prompt) < 1 or char_length(v_prompt) > 16000 then
		raise exception 'Prompt must be 1..16000 characters' using errcode = '22023';
	end if;
	select * into v_surface from public.qorpera_surfaces where id = p_surface_id and profile_id = p_company_id;
	if v_surface.id is null then raise exception 'Surface not found' using errcode = 'P0002'; end if;

	if p_callback_agent_id is not null then
		if not exists (
			select 1 from public.qorpera_profile_staff sa
			where sa.staff_agent_id = p_callback_agent_id
				and sa.profile_id = p_company_id
				and sa.employment_status = 'active'
		) then
			raise exception 'callbackAgentId not found in company' using errcode = '22023';
		end if;
		v_callback_agent_id := p_callback_agent_id;
	end if;

	if cardinality(v_claimed_paths) > 0 then
		select coalesce(jsonb_agg(item), '[]'::jsonb)
		into v_overlaps
		from jsonb_array_elements(public.qorpera_surface_active_siblings_json(p_surface_id, null, v_claimed_paths)) item
		where (item ->> 'overlapsClaimedPaths')::boolean = true;
	end if;

	v_title := coalesce(nullif(btrim(coalesce(p_title, '')), ''), left(v_prompt, 80));
	v_placement := public.qorpera_surface_machine_placement_hint(p_company_id, 6);
	v_machine_id := case when v_placement ->> 'machineId' is not null then (v_placement ->> 'machineId')::uuid else null end;

	if p_exploration_count is not null and p_exploration_count between 2 and 3 then
		v_count := p_exploration_count;
		insert into public.qorpera_surface_explorations(profile_id, surface_id, title, owner_label, created_by_kind)
		values (
			p_company_id, p_surface_id,
			coalesce(nullif(btrim(coalesce(p_exploration_title, '')), ''), v_title),
			v_owner_label,
			case when coalesce(p_origin_kind, 'cofounder') = 'automation' then 'automation' else 'cofounder' end
		)
		returning id into v_exploration_id;

		for v_idx in 1..v_count loop
			v_variant_label := coalesce(
				nullif(btrim(coalesce(p_variant_labels[v_idx], '')), ''),
				'Direction ' || v_idx::text
			);
			insert into public.qorpera_surface_sessions(
				profile_id, surface_id, machine_id, exploration_id, exploration_variant_label,
				title, prompt, origin_kind, origin_label, state, base_sha, supersede_key,
				notify_on_ready, callback_agent_id, mission_id, parent_run_id, review_policy, claimed_paths
			)
			values (
				p_company_id, p_surface_id, v_machine_id, v_exploration_id,
				left(v_variant_label, 80),
				left(v_variant_label, 160),
				v_prompt, coalesce(p_origin_kind, 'cofounder'), v_owner_label, 'queued', v_surface.live_head_sha, v_supersede_key,
				coalesce(p_notify_on_ready, false), v_callback_agent_id, p_mission_id, p_parent_run_id, v_review_policy, v_claimed_paths
			)
			returning * into v_session;
			v_session_ids := array_append(v_session_ids, v_session.id);

			insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body)
			values (p_company_id, v_session.id, 'system', v_prompt);
		end loop;
	else
		insert into public.qorpera_surface_sessions(
			profile_id, surface_id, machine_id, title, prompt,
			origin_kind, origin_label, state, base_sha, supersede_key,
			notify_on_ready, callback_agent_id, mission_id, parent_run_id, review_policy, claimed_paths
		)
		values (
			p_company_id, p_surface_id, v_machine_id, v_title, v_prompt,
			coalesce(p_origin_kind, 'cofounder'), v_owner_label, 'queued', v_surface.live_head_sha, v_supersede_key,
			coalesce(p_notify_on_ready, false), v_callback_agent_id, p_mission_id, p_parent_run_id, v_review_policy, v_claimed_paths
		)
		returning * into v_session;
		v_session_ids := array_append(v_session_ids, v_session.id);

		insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body)
		values (p_company_id, v_session.id, 'system', v_prompt);
	end if;

	return jsonb_build_object(
		'sessionId', v_session.id,
		'sessionIds', to_jsonb(v_session_ids),
		'explorationId', v_exploration_id,
		'claimedPaths', to_jsonb(v_claimed_paths),
		'overlappingSiblings', v_overlaps,
		'session', public.qorpera_surface_session_json(v_session)
	);
end $$;
revoke all on function public.qorpera_service_start_surface_session(uuid, uuid, text, text, text, text, integer, text, text[], text, boolean, uuid, uuid, uuid, text, text[])
	from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_service_start_surface_session(uuid, uuid, text, text, text, text, integer, text, text[], text, boolean, uuid, uuid, uuid, text, text[])
	to service_role;

drop function public.qorpera_native_surface_start_session(uuid, uuid, text, text, text, text, integer, text, text[], text, boolean, uuid, uuid, uuid, text);
create function public.qorpera_native_surface_start_session(
	p_profile_id uuid,
	p_surface_id uuid,
	p_prompt text,
	p_title text default null,
	p_origin_kind text default 'cofounder',
	p_origin_label text default 'Co-Founder',
	p_exploration_count integer default null,
	p_exploration_title text default null,
	p_variant_labels text[] default null,
	p_supersede_key text default null,
	p_notify_on_ready boolean default false,
	p_callback_agent_id uuid default null,
	p_mission_id uuid default null,
	p_parent_run_id uuid default null,
	p_review_policy text default 'none',
	p_claimed_paths text[] default '{}'
)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
	v_origin_kind text := coalesce(nullif(lower(btrim(p_origin_kind)), ''), 'cofounder');
begin
	if v_origin_kind not in ('cofounder', 'automation') then
		raise exception 'Native surface session start only accepts cofounder or automation origin' using errcode = '42501';
	end if;
	return public.qorpera_service_start_surface_session(
		p_profile_id, p_surface_id, p_prompt, p_title, v_origin_kind, p_origin_label,
		p_exploration_count, p_exploration_title, p_variant_labels, p_supersede_key,
		p_notify_on_ready, p_callback_agent_id, p_mission_id, p_parent_run_id, p_review_policy, p_claimed_paths
	);
end $$;
revoke all on function public.qorpera_native_surface_start_session(uuid, uuid, text, text, text, text, integer, text, text[], text, boolean, uuid, uuid, uuid, text, text[])
	from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_native_surface_start_session(uuid, uuid, text, text, text, text, integer, text, text[], text, boolean, uuid, uuid, uuid, text, text[])
	to service_role;

select pg_temp.sp2_patch(
	'public.qorpera_record_runtime_observation(uuid,jsonb)'::regprocedure,
	array[
		$old$'verify_surface_session',$old$,
		$new$'verify_surface_session','subagent_spawn','subagent_wait','subagent_status','subagent_cancel','coding_workspace','coding_subworktree_create','coding_subworktree_diff','coding_subworktree_merge','coding_subworktree_cleanup',$new$
	]
);
