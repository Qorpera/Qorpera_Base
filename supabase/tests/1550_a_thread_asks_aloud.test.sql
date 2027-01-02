-- @fixture 1516_agent_threads.test.sql until "savepoint tr_ready;"
create function pg_temp.ta_list(p_user uuid default pg_temp.cis_dana()) returns jsonb language sql as $$
	select pg_temp.cis_member(p_user, format('select public.qorpera_read_threads(%L)', pg_temp.clp_company())) #> '{threads,0}'
$$;
create function pg_temp.ta_still(p_user uuid default pg_temp.cis_dana()) returns text language sql as $$
	select pg_temp.cis_member(p_user, format('select public.qorpera_read_company_sessions(%L)', pg_temp.clp_company())) #>> '{still,why}'
$$;
create function pg_temp.ta_somebody() returns uuid language sql as $$
	select member.user_id from public.qorpera_profile_members as member where member.profile_id = pg_temp.clp_company() and member.user_id <> pg_temp.cis_dana() and member.role <> 'viewer' order by member.user_id limit 1
$$;
savepoint ta_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts(); v_ask uuid; v jsonb; v_before text;
begin
	v := pg_temp.ta_list();
	perform pg_temp.base_assert(v ? 'asks' and v -> 'asks' = 'null' and v ->> 'now' = 'working', '1: a thread that asks nothing says so: ' || v::text);
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_asks', jsonb_build_object('p_key', 'a1', 'p_question', jsonb_build_object('text', 'Which hours are right?', 'options', jsonb_build_array('9 to 17', '10 to 18'))));
	v_ask := (v ->> 'askId')::uuid;
	v := pg_temp.ta_list();
	perform pg_temp.base_assert(v ->> 'now' = 'working' and v ->> 'needsYou' = '1' and v #>> '{asks,askId}' = v_ask::text and v #>> '{asks,says}' = 'Which hours are right?'
		and (v #>> '{asks,at}')::timestamptz > clock_timestamp() - interval '1 minute' and (v -> 'asks') - array['askId', 'says', 'at'] = '{}', '1: at work, it says what it asks: ' || v::text);
	v := pg_temp.ta_list(pg_temp.ta_somebody());
	perform pg_temp.base_assert(v ->> 'needsYou' = '0' and v #>> '{asks,askId}' = v_ask::text, '1: others read it, and it waits for the one who pays: ' || v::text);

	perform pg_temp.tr_over(v_binding);
	v := pg_temp.ta_list();
	perform pg_temp.base_assert(v #>> '{asks,says}' = 'Which hours are right?' and v -> 'waits' = '[]', '2: after the round it still asks: ' || v::text);
	perform pg_temp.base_assert(pg_temp.ta_still() = 'waits' and pg_temp.ta_still(pg_temp.ta_somebody()) = 'waits', '2: with nobody at work, the company waits for an answer: ' || coalesce(pg_temp.ta_still(), 'nothing'));

	perform pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, %L, %L)', (pg_temp.tr_thread()).id, extensions.gen_random_uuid(), '10 to 18', v_ask));
	v := pg_temp.ta_list();
	perform pg_temp.base_assert(v -> 'asks' = 'null' and v ->> 'needsYou' = '0', '3: once it is answered, it asks no more: ' || v::text);
	perform pg_temp.base_assert(pg_temp.ta_still() is distinct from 'waits', '3: and nothing waits for anybody');
end $$;
rollback to savepoint ta_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts(); v jsonb;
begin
	perform pg_temp.tr_calls(v_binding, 'qorpera_thread_asks', jsonb_build_object('p_key', 'a1', 'p_question', jsonb_build_object('text', 'Which hours are right?')));
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.tr_dana(format('select public.qorpera_change_thread(%L, %L)', (pg_temp.tr_thread()).id, '{"state":"ended"}'));
	v := pg_temp.ta_list();
	perform pg_temp.base_assert(v ->> 'state' = 'ended' and v -> 'asks' = 'null', '4: a thread that has ended waits for no answer: ' || v::text);
	perform pg_temp.base_assert(pg_temp.ta_still() is distinct from 'waits', '4: and the company does not either: ' || coalesce(pg_temp.ta_still(), 'nothing'));
end $$;
rollback to savepoint ta_ready;

do $$
declare v_why text;
begin
	delete from public.qorpera_threads where profile_id = pg_temp.clp_company();
	update public.qorpera_fill_places_companies set threads_from = null where profile_id = pg_temp.clp_company();
	perform pg_temp.base_assert(not public.qorpera_threads_on(pg_temp.clp_company()) and not public.qorpera_threads_wait_for_somebody(pg_temp.clp_company()), '5: a company without threads waits for none');
	v_why := pg_temp.ta_still();
	perform pg_temp.base_assert(v_why is not null and v_why <> 'waits', '5: and its front page says what it said: ' || coalesce(v_why, 'nothing'));
end $$;
