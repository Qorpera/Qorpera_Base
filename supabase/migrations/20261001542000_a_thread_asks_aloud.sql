do $$
begin
	if to_regprocedure('public.qorpera_thread_mails(public.qorpera_threads)') is null then
		raise exception '20261001542000 stands on 20261001538000_a_threads_letters' using errcode = '55000'; end if;
	if to_regprocedure('public.qorpera_thread_asks_now(public.qorpera_threads)') is not null then
		raise exception '20261001542000_a_thread_asks_aloud is already applied' using errcode = '55000'; end if;
end $$;

create function public.qorpera_thread_asks_now(p_thread public.qorpera_threads)
returns jsonb language sql stable security definer set search_path = '' as $$
	select jsonb_build_object('askId', question.ask_id, 'says', question.says, 'at', public.qorpera_thread_time(question.at))
	from public.qorpera_thread_entries as question
	where p_thread.state <> 'ended' and question.thread_id = p_thread.id and question.ask_id = public.qorpera_thread_open_question(p_thread.id)
$$;

create function public.qorpera_threads_wait_for_somebody(p_profile_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_thread_hand_ins as hand_in join public.qorpera_threads as thread on thread.id = hand_in.thread_id
			where thread.profile_id = p_profile_id and hand_in.state = 'waiting')
		or exists (select 1 from public.qorpera_threads as thread where thread.profile_id = p_profile_id and public.qorpera_thread_asks_now(thread) is not null)
$$;

do $do$
declare v_i integer; v_definition text; v_count integer; v_patches constant text[][] := array[
	array['public.qorpera_thread_summary(public.qorpera_threads,uuid)', $patch$'waits', public.qorpera_thread_waits(p_thread),$patch$,
		$patch$'waits', public.qorpera_thread_waits(p_thread), 'asks', public.qorpera_thread_asks_now(p_thread),$patch$],
	array['public.qorpera_read_company_sessions(uuid)', $patch$public.qorpera_threads_wait_for_a_yes(p_profile_id)$patch$,
		$patch$public.qorpera_threads_wait_for_somebody(p_profile_id)$patch$]];
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_definition := pg_catalog.pg_get_functiondef(v_patches[v_i][1]::regprocedure);
		v_count := (length(v_definition) - length(replace(v_definition, v_patches[v_i][2], ''))) / length(v_patches[v_i][2]);
		if v_count <> 1 then raise exception '20261001542000: % has changed (% places)', v_patches[v_i][1], v_count; end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
	end loop;
end $do$;

drop function public.qorpera_threads_wait_for_a_yes(uuid);

revoke all on function public.qorpera_thread_asks_now(public.qorpera_threads), public.qorpera_threads_wait_for_somebody(uuid) from public, anon, authenticated, service_role, qorpera_secret_broker;
