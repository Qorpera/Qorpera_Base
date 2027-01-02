-- @fixture 1561_what_cannot_be_opened_and_what_is_on_its_way.test.sql until "savepoint lo_ready;"
create function pg_temp.wo_says(p_user uuid default pg_temp.cis_dana()) returns text language sql as $$
	select coalesce(list ->> 'wordOf', 'nobody''s') || ', needs ' || (list ->> 'needsYou') from pg_temp.lo_list(p_user) as list
$$;
savepoint wo_ready;

do $$
declare v_kim constant uuid := '15700000-0000-4000-8000-000000000001'; v_rita constant uuid := '15700000-0000-4000-8000-000000000002'; v_id uuid := (pg_temp.tr_thread()).id; v_ask uuid := extensions.gen_random_uuid(); v jsonb;
	c_yours constant text := '{"you": true, "name": "Dana"}'; c_danas constant text := '{"you": false, "name": "Dana"}';
begin
	insert into auth.users(id, email) values (v_kim, 'kim@example.test'), (v_rita, 'rita@example.test');
	insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role) values (pg_temp.clp_company(), v_kim, 'kim@example.test', 'Kim', 'admin'), (pg_temp.clp_company(), v_rita, 'rita@example.test', 'Rita', 'viewer');
	perform pg_temp.po_is('1: a thread that has asked nothing waits for nobody''s word', pg_temp.wo_says(), 'nobody''s, needs 0');
	perform pg_temp.po_waits('2');
	perform pg_temp.po_is('1: nor does one whose work waits for a yes, which any member may give', pg_temp.wo_says() || '; ' || pg_temp.wo_says(v_kim), 'nobody''s, needs 1; nobody''s, needs 1');
	perform public.qorpera_thread_adds(v_id, jsonb_build_object('kind', 'asked', 'from_kind', 'thread', 'from_name', 'Booking', 'says', 'Which hours are right?', 'ask_id', v_ask, 'options', '[]'::jsonb));
	perform pg_temp.po_is('2: what it asks is asked of the one whose plan pays', pg_temp.wo_says(), c_yours || ', needs 2');
	perform pg_temp.po_is('2: and the others read whose word it is', pg_temp.wo_says(v_kim) || '; ' || pg_temp.wo_says(v_rita), c_danas || ', needs 1; ' || c_danas || ', needs 0');
	v := pg_temp.cis_member(v_kim, format('select public.qorpera_read_thread(%L)', v_id));
	perform pg_temp.po_is('2: on its page as in the list', v #>> '{thread,wordOf}', c_danas);
	perform pg_temp.tr_dana(format('select public.qorpera_write_in_thread(p_thread_id => %L, p_client_id => %L, p_says => ''From ten to six.'', p_answers => %L)', v_id, extensions.gen_random_uuid(), v_ask));
	perform pg_temp.po_is('3: once it has its answer it waits for no word', pg_temp.wo_says(), 'nobody''s, needs 1');
	perform public.qorpera_thread_goes_back(v_id, 'Three rounds moved nothing.', false, clock_timestamp());
	perform pg_temp.po_is('4: a goal given back waits for the word of the same person', pg_temp.wo_says() || '; ' || pg_temp.wo_says(v_kim), c_yours || ', needs 2; ' || c_danas || ', needs 1');
	perform public.qorpera_thread_adds(v_id, jsonb_build_object('kind', 'asked', 'from_kind', 'thread', 'from_name', 'Booking', 'says', 'And on Sundays?', 'ask_id', extensions.gen_random_uuid(), 'options', '[]'::jsonb));
	update public.qorpera_threads set state = 'ended' where id = v_id;
	perform pg_temp.po_is('5: one that has ended waits for nothing, whatever it still asks', coalesce(public.qorpera_thread_word_of(pg_temp.tr_thread(), pg_temp.cis_dana())::text, 'nobody''s'), 'nobody''s');
end $$;
rollback to savepoint wo_ready;

do $$
declare v_role text;
begin
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		perform pg_temp.base_assert(not has_function_privilege(v_role, 'public.qorpera_thread_word_of(public.qorpera_threads,uuid)', 'execute'), '6: ' || v_role || ' may call it'); end loop;
end $$;
rollback;
