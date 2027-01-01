-- @fixture 1516_agent_threads.test.sql until "savepoint tr_ready;"
do $$
declare v_role text; v jsonb; v_hand_in public.qorpera_thread_hand_ins%rowtype; v_read text := format('select public.qorpera_read_thing_threads(%L)', pg_temp.cis('shop'));
begin
	foreach v_role in array array['anon', 'service_role', 'qorpera_secret_broker'] loop
		perform pg_temp.base_assert(not has_function_privilege(v_role, 'public.qorpera_read_thing_threads(uuid)', 'execute'), v_role || ' reads no threads of a thing'); end loop;
	perform pg_temp.base_assert(pg_temp.tr_dana(v_read) -> 'threads' = '[]', 'nobody has worked on it yet');
	perform public.qorpera_thread_begins(pg_temp.clp_company(), pg_temp.cis_dana(), 'Dana', 'People nearby find us by themselves.', 'Being found', null);
	perform pg_temp.tr_two_wait();
	v_hand_in := pg_temp.tr_hand_in('shop');
	v := pg_temp.tr_dana(v_read);
	perform pg_temp.base_assert(v = jsonb_build_object('schema', 'qorpera.thing-threads/v1', 'threads', jsonb_build_array(jsonb_build_object('threadId', v_hand_in.thread_id, 'sessionIds', jsonb_build_array(v_hand_in.session_id)))),
		'the thread that made something for it, with its session, and no other: ' || v::text);
	perform pg_temp.base_assert(pg_temp.cis_error(format('select pg_temp.cis_member(%L, %L)', extensions.gen_random_uuid(), v_read)) is not null, 'nobody outside the company reads it');
	perform pg_temp.base_assert(pg_temp.cis_error(format('select pg_temp.cis_member(%L, %L)', pg_temp.cis_dana(), format('select public.qorpera_read_thing_threads(%L)', extensions.gen_random_uuid()))) is not null, 'nor a thing that is not there');
end $$;
do $$
declare v_hand_in public.qorpera_thread_hand_ins%rowtype := pg_temp.tr_hand_in('shop'); v_head text; v text; v_case record;
begin
	select change.head_sha into v_head from public.qorpera_surface_changes as change where change.id = v_hand_in.change_id;
	update public.qorpera_surfaces set auto_publish = true where id = v_hand_in.surface_id;
	for v_case in select * from (values ('{}'::jsonb, 'nothing'), (jsonb_build_object(v_hand_in.change_id, repeat('9', 40)), 'another version'), (jsonb_build_object(extensions.gen_random_uuid(), v_head), 'another change'),
		(jsonb_build_object(v_hand_in.change_id, v_head, extensions.gen_random_uuid(), v_head), 'more than there is')) as item(shown, says) loop
		foreach v in array array['true', 'false'] loop
			perform pg_temp.base_assert(pg_temp.cis_error(format('select pg_temp.cis_member(%L, %L)', pg_temp.cis_dana(), format('select public.qorpera_answer_shown_work(%L, %L, %s)', v_hand_in.session_id, v_case.shown, v)))
				like '%changed since it was shown%', 'a card that showed ' || v_case.says || ' answers nothing'); end loop; end loop;
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'waiting', 'and it still waits');
	perform pg_temp.tr_dana(format('select public.qorpera_answer_shown_work(%L, %L, true)', v_hand_in.session_id, jsonb_build_object(v_hand_in.change_id, v_head)));
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'landing', 'a yes to what was shown lands it, also where a yes publishes by itself: ' || (pg_temp.tr_hand_in('shop')).state);
	perform pg_temp.base_assert(pg_temp.cis_error(format('select pg_temp.cis_member(%L, %L)', pg_temp.cis_dana(), format('select public.qorpera_answer_shown_work(%L, %L, false)', v_hand_in.session_id, jsonb_build_object(v_hand_in.change_id, v_head))))
		like '%changed since it was shown%', 'and a no that comes too late changes nothing');
	v_hand_in := pg_temp.tr_hand_in('portal');
	select change.head_sha into v_head from public.qorpera_surface_changes as change where change.id = v_hand_in.change_id;
	perform pg_temp.tr_dana(format('select public.qorpera_answer_shown_work(%L, %L, false)', v_hand_in.session_id, jsonb_build_object(v_hand_in.change_id, v_head)));
	perform pg_temp.base_assert((pg_temp.tr_hand_in('portal')).state = 'dropped', 'a no to what was shown drops it');
end $$;
rollback;
