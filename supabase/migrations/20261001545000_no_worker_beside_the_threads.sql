do $$
begin
	if to_regprocedure('public.qorpera_thread_repository(public.qorpera_surfaces)') is null or to_regprocedure('public.qorpera_thread_mails(public.qorpera_threads)') is null then
		raise exception '20261001545000 stands on 20261001538000_a_threads_letters' using errcode = '55000'; end if;
	if to_regprocedure('public.qorpera_threads_repository(uuid,jsonb)') is not null then
		raise exception '20261001545000_no_worker_beside_the_threads is already applied' using errcode = '55000'; end if;
end $$;

-- WHY: also where an app lies in a part of a repository, which the older refusal for Interfaces leaves out. A thread hands that repository in all the same.
create function public.qorpera_threads_would_hand_in(p_profile_id uuid, p_repository jsonb)
returns boolean language sql stable security definer set search_path = '' as $$
	select p_repository ->> 'host' = 'qorpera' and exists (select 1 from public.qorpera_surfaces as surface
		where surface.profile_id = p_profile_id and surface.source_kind = 'code_repo' and surface.status <> 'archived'
			and public.qorpera_thread_repository_name(surface) = lower(p_repository ->> 'owner') || '/' || lower(p_repository ->> 'name'))
$$;
create function public.qorpera_threads_repository(p_profile_id uuid, p_repository jsonb)
returns boolean language sql stable security definer set search_path = '' as $$
	select public.qorpera_threads_on(p_profile_id) and public.qorpera_threads_would_hand_in(p_profile_id, p_repository)
$$;
create function public.qorpera_threads_no_worker()
returns text language sql immutable set search_path = '' as $$
	select 'This company works in threads, so nobody sends a worker into its code beside them. Tell the thread it belongs to, or ask the member to start a thread for it'
$$;

-- WHY: a session of an app and the builder of its preview work in the same repository and put nothing on main by themselves.
create function public.qorpera_coding_lands_beside_threads(p_session public.qorpera_coding_sessions)
returns boolean language sql stable security definer set search_path = '' as $$
	select p_session.surface_session_id is null and not public.qorpera_surface_is_preview_builder(p_session.worker_id) and public.qorpera_threads_would_hand_in(p_session.profile_id, p_session.repository)
$$;

-- WHY: the switch and the claim wait for each other, so that no turn is claimed unseen while threads are switched on. A turn whose lease has run out puts nothing on main any more, and the next claim ends it.
create function public.qorpera_threads_wait_for_workers()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_turns text;
begin
	perform pg_advisory_xact_lock(hashtextextended('qorpera.threads_and_workers:' || new.profile_id::text, 0));
	select string_agg(format('"%s" (%s, in %s/%s)', worker.title, staff.display_name, session.repository ->> 'owner', session.repository ->> 'name'), ' and ' order by session.started_at, worker.id) into v_turns
	from public.qorpera_coding_sessions as session join public.qorpera_runtime_workers as worker on worker.id = session.worker_id
	join public.qorpera_profile_staff as staff on staff.profile_id = worker.profile_id and staff.staff_agent_id = worker.staff_agent_id
	where session.profile_id = new.profile_id and session.phase in ('preparing', 'running', 'publishing') and session.lease_until > clock_timestamp() and public.qorpera_coding_lands_beside_threads(session);
	if v_turns is not null then raise exception 'Threads stay off. Wait until % has finished: what it makes goes past the hand-in', v_turns using errcode = '55000'; end if;
	return new;
end $$;
create trigger qorpera_threads_wait_for_workers_new before insert on public.qorpera_fill_places_companies
	for each row when (new.threads_from is not null) execute function public.qorpera_threads_wait_for_workers();
create trigger qorpera_threads_wait_for_workers before update of threads_from on public.qorpera_fill_places_companies
	for each row when (new.threads_from is not null and old.threads_from is null) execute function public.qorpera_threads_wait_for_workers();

create function public.qorpera_coding_turn_refused_by_threads(p_session public.qorpera_coding_sessions, p_worker public.qorpera_runtime_workers)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
	if not public.qorpera_coding_lands_beside_threads(p_session) then return false; end if;
	perform pg_advisory_xact_lock_shared(hashtextextended('qorpera.threads_and_workers:' || p_session.profile_id::text, 0));
	if not public.qorpera_threads_on(p_session.profile_id) then return false; end if;
	update public.qorpera_coding_sessions set phase = 'failed', finished_at = clock_timestamp(), lease_owner = null, lease_token = null, lease_until = null, claim_after = null, updated_at = clock_timestamp() where worker_id = p_worker.id;
	update public.qorpera_runtime_workers set state = 'failed', reported_at = clock_timestamp(), completion_state = 'waiting', updated_at = clock_timestamp(),
		result = jsonb_build_object('outcome', 'failed', 'outputs', '[]'::jsonb, 'sequence', p_worker.sequence, 'reason', 'company-works-in-threads',
			'summary', public.qorpera_threads_no_worker() || '. This turn did not begin' || case when p_worker.sequence > 1 then ', and what was made before is on the branch ' || p_session.branch else '' end || '.')
	where id = p_worker.id;
	perform public.qorpera_coding_event(p_worker.id, p_worker.sequence, 'failed', 'kernel', jsonb_build_object('reason', 'company-works-in-threads'));
	perform public.qorpera_coding_results_due(p_worker.id, p_worker.sequence);
	if p_worker.todo_id is not null then perform public.qorpera_touch_agent_todo(p_worker.todo_id, null); end if;
	return true;
end $$;

do $do$
declare v_i integer; v_definition text; v_count integer;
	v_patches constant text[][] := array[
	array['public.qorpera_company_state_worker_rules(uuid,uuid,jsonb,uuid,text,jsonb,jsonb)', $patch$		elsif v_action = 'followup' and v_worker.species = 'coding'
			and ((public.qorpera_binding_claude_login(v_run.sponsor_binding_id) is null)$patch$,
		$patch$		elsif v_action = 'followup' and v_worker.species = 'coding' and public.qorpera_threads_repository(p_profile_id,
				(select session.repository from public.qorpera_coding_sessions as session where session.worker_id = v_worker.id)) then
			v_problem := public.qorpera_threads_no_worker();
		elsif v_action = 'followup' and v_worker.species = 'coding'
			and ((public.qorpera_binding_claude_login(v_run.sponsor_binding_id) is null)$patch$],
	array['public.qorpera_company_state_worker_rules(uuid,uuid,jsonb,uuid,text,jsonb,jsonb)', $patch$			elsif v_species = 'coding' and v_request -> 'repository' ->> 'host' = 'qorpera'
				and (
					lower($patch$,
		$patch$			elsif v_species = 'coding' and public.qorpera_threads_repository(p_profile_id, v_request -> 'repository') then
				v_problem := public.qorpera_threads_no_worker();
			elsif v_species = 'coding' and v_request -> 'repository' ->> 'host' = 'qorpera'
				and (
					lower($patch$],
	array['public.qorpera_claim_coding_session(text,integer)', $patch$			if exists (select 1 from public.qorpera_coding_executors executor
				join public.qorpera_runtime_nodes node on node.machine_id_sha256 = executor.nas_machine_id_sha256
				where executor.environment_id = v_session.environment_id$patch$,
		$patch$			if public.qorpera_coding_turn_refused_by_threads(v_session, v_worker) then return null; end if;
			if exists (select 1 from public.qorpera_coding_executors executor
				join public.qorpera_runtime_nodes node on node.machine_id_sha256 = executor.nas_machine_id_sha256
				where executor.environment_id = v_session.environment_id$patch$]];
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_definition := pg_catalog.pg_get_functiondef(v_patches[v_i][1]::regprocedure);
		v_count := (length(v_definition) - length(replace(v_definition, v_patches[v_i][2], ''))) / length(v_patches[v_i][2]);
		if v_count <> 1 then raise exception '20261001545000: % has changed (% places for %)', v_patches[v_i][1], v_count, v_i; end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
	end loop;
end $do$;

revoke all on function public.qorpera_threads_would_hand_in(uuid, jsonb), public.qorpera_threads_repository(uuid, jsonb), public.qorpera_threads_no_worker(), public.qorpera_coding_lands_beside_threads(public.qorpera_coding_sessions),
	public.qorpera_threads_wait_for_workers(), public.qorpera_coding_turn_refused_by_threads(public.qorpera_coding_sessions, public.qorpera_runtime_workers) from public, anon, authenticated, service_role, qorpera_secret_broker;
