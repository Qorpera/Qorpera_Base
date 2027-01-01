set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_letter_review(public.qorpera_company_mail_outbox)') is null then raise exception '20261001537000 needs 20261001533000'; end if;
end $$;

do $do$
declare v_patches constant text[][] := array[
	array[$patch$case when p_thread_id is not null then sent.run_id in (select run.run_id from run)$patch$,
		$patch$case when p_thread_id is not null then sent.run_id in (select run.run_id from run)
					or sent.run_id in (select used.consumed_run_id from public.qorpera_action_reviews as used where used.profile_id = p_profile_id and used.tool_name = 'send_mail' and used.run_id in (select run.run_id from run))
						and (public.qorpera_letter_review(sent)).run_id in (select run.run_id from run)$patch$],
	array[$patch$where wake.source_kind = 'worker-dispatch' and wake.run_id = coalesce(mail.run_id, (select review.run_id from public.qorpera_action_reviews as review where review.id = mail.review_id)) limit 1) as writer on true$patch$,
		$patch$where wake.source_kind = 'worker-dispatch' and wake.run_id in (mail.run_id, (select review.run_id from public.qorpera_action_reviews as review where review.id = mail.review_id), (public.qorpera_letter_review(whole.itself)).run_id)
			order by wake.run_id = mail.run_id desc nulls last limit 1) as writer on true$patch$]];
	v_target constant regprocedure := 'public.qorpera_read_letters(uuid,uuid,integer)'::regprocedure; v_definition text := pg_catalog.pg_get_functiondef(v_target); v_count integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_count := (length(v_definition) - length(replace(v_definition, v_patches[v_i][1], ''))) / length(v_patches[v_i][1]);
		if v_count <> 1 then raise exception '20261001537000: the letters have changed (% places): %', v_count, left(v_patches[v_i][1], 90); end if;
		v_definition := replace(v_definition, v_patches[v_i][1], v_patches[v_i][2]);
	end loop;
	execute v_definition;
end $do$;

do $do$
declare v_target constant regprocedure := 'public.qorpera_letter_received(uuid,text)'::regprocedure; v_definition constant text := pg_catalog.pg_get_functiondef(v_target); c_at constant text := $patch$received.from_address), 'subject', received.subject,$patch$;
begin
	if (length(v_definition) - length(replace(v_definition, c_at, ''))) / length(c_at) <> 1 then raise exception '20261001537000: what a letter answers has changed'; end if;
	execute replace(v_definition, c_at, $patch$received.from_address), 'address', received.from_address, 'subject', received.subject,$patch$);
end $do$;

create function public.qorpera_read_agents_use(p_profile_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_now constant timestamptz := clock_timestamp(); v_since constant timestamptz := v_now - interval '7 days';
begin
	perform public.qorpera_assert_surface_member(p_profile_id, false);
	return (with work as (
		select thread.id, thread.name, thread.state, sum(extract(epoch from least(coalesce(round.ended_at, v_now), v_now) - greatest(round.started_at, v_since)))::bigint as seconds
		from public.qorpera_threads as thread join public.qorpera_thread_rounds as round on round.thread_id = thread.id
		where thread.profile_id = p_profile_id and round.began and coalesce(round.ended_at, v_now) > v_since and round.started_at < v_now group by thread.id
	)
	select jsonb_build_object('schema', 'qorpera.agents-use/v1', 'since', public.qorpera_thread_time(v_since), 'seconds', coalesce((select sum(work.seconds) from work), 0), 'agents', (
		select coalesce(jsonb_agg(jsonb_build_object('threadId', most.id, 'name', most.name, 'ended', most.state = 'ended', 'seconds', most.seconds) order by most.seconds desc, most.id), '[]')
		from (select * from work where work.seconds > 0 order by work.seconds desc, work.id limit 5) as most)));
end $$;
revoke all on function public.qorpera_read_agents_use(uuid) from public, anon, authenticated, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_read_agents_use(uuid) to authenticated;
