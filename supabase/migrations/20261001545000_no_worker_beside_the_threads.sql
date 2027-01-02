do $$
begin
	if to_regprocedure('public.qorpera_thread_repository(public.qorpera_surfaces)') is null or to_regprocedure('public.qorpera_thread_mails(public.qorpera_threads)') is null then
		raise exception '20261001545000 stands on 20261001538000_a_threads_letters' using errcode = '55000'; end if;
	if to_regprocedure('public.qorpera_threads_repository(uuid,jsonb)') is not null then
		raise exception '20261001545000_no_worker_beside_the_threads is already applied' using errcode = '55000'; end if;
end $$;

-- WHY: also where an app lies in a part of a repository, which the older refusal for Interfaces leaves out. A thread hands that repository in all the same.
create function public.qorpera_threads_repository(p_profile_id uuid, p_repository jsonb)
returns boolean language sql stable security definer set search_path = '' as $$
	select p_repository ->> 'host' = 'qorpera' and public.qorpera_threads_on(p_profile_id) and exists (select 1 from public.qorpera_surfaces as surface
		where surface.profile_id = p_profile_id and surface.source_kind = 'code_repo' and surface.status <> 'archived'
			and public.qorpera_thread_repository_name(surface) = lower(p_repository ->> 'owner') || '/' || lower(p_repository ->> 'name'))
$$;

do $do$
declare v_i integer; v_definition text; v_count integer;
	v_words constant text := $words$'This company works in threads, so nobody sends a worker into its code beside them. Tell the thread it belongs to, or ask the member to start a thread for it'$words$;
	v_patches constant text[][] := array[
	array[$patch$		elsif v_action = 'followup' and v_worker.species = 'coding'
			and ((public.qorpera_binding_claude_login(v_run.sponsor_binding_id) is null)$patch$,
		$patch$		elsif v_action = 'followup' and v_worker.species = 'coding' and public.qorpera_threads_repository(p_profile_id,
				(select session.repository from public.qorpera_coding_sessions as session where session.worker_id = v_worker.id)) then
			v_problem := $patch$ || v_words || $patch$;
		elsif v_action = 'followup' and v_worker.species = 'coding'
			and ((public.qorpera_binding_claude_login(v_run.sponsor_binding_id) is null)$patch$],
	array[$patch$			elsif v_species = 'coding' and v_request -> 'repository' ->> 'host' = 'qorpera'
				and (
					lower($patch$,
		$patch$			elsif v_species = 'coding' and public.qorpera_threads_repository(p_profile_id, v_request -> 'repository') then
				v_problem := $patch$ || v_words || $patch$;
			elsif v_species = 'coding' and v_request -> 'repository' ->> 'host' = 'qorpera'
				and (
					lower($patch$]];
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_definition := pg_catalog.pg_get_functiondef('public.qorpera_company_state_worker_rules(uuid,uuid,jsonb,uuid,text,jsonb,jsonb)'::regprocedure);
		v_count := (length(v_definition) - length(replace(v_definition, v_patches[v_i][1], ''))) / length(v_patches[v_i][1]);
		if v_count <> 1 then raise exception '20261001545000: qorpera_company_state_worker_rules has changed (% places for %)', v_count, v_i; end if;
		execute replace(v_definition, v_patches[v_i][1], v_patches[v_i][2]);
	end loop;
end $do$;

revoke all on function public.qorpera_threads_repository(uuid, jsonb) from public, anon, authenticated, service_role, qorpera_secret_broker;
