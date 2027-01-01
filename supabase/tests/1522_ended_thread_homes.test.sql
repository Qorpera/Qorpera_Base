-- @fixture 1516_agent_threads.test.sql until "savepoint tr_ready;"
create function pg_temp.eh_session(p_number integer) returns public.qorpera_coding_sessions language sql as $$
	select * from public.qorpera_coding_sessions where worker_id = (pg_temp.tr_thread(p_number)).worker_id
$$;
create function pg_temp.eh_sets(p_number integer, p_change text) returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	execute format('update public.qorpera_coding_sessions set %s where worker_id = %L', p_change, (pg_temp.tr_thread(p_number)).worker_id);
	set local session_replication_role = origin;
end $$;
create function pg_temp.eh_stands(p_number integer, p_there boolean) returns void language sql as $$
	select pg_temp.eh_sets(p_number, case when p_there then 'attached_machine_id = extensions.gen_random_uuid(), attachment_token = extensions.gen_random_uuid(), attachment_until = clock_timestamp() + interval ''1 minute'', attachment_turn = 1, attached_at = clock_timestamp()'
		else 'attached_machine_id = null, attachment_token = null, attachment_until = null, attachment_turn = null, attached_at = null' end)
$$;
create function pg_temp.eh_ended(p_uids integer[] default '{200001,200002,200003}') returns text language sql as $$
	select pg_temp.cis_service(format('select public.qorpera_code_care_thread_homes(%L, %L, %L)', (pg_temp.eh_session(2)).worker_id, (pg_temp.eh_session(2)).attachment_token, p_uids)) ->> 'ended'
$$;
create function pg_temp.eh_refused(p_worker uuid, p_token uuid, p_uids integer[], p_role text default 'service_role') returns text language plpgsql as $$
begin
	perform pg_temp.base_claims(p_role);
	perform public.qorpera_code_care_thread_homes(p_worker, p_token, p_uids);
	return 'answered';
exception when others then return sqlstate;
end $$;

do $$
begin
	perform public.qorpera_thread_begins(pg_temp.clp_company(), pg_temp.cis_dana(), 'Dana', 'Somebody finds the shop from a search for a flat tyre.', 'Search', null);
	perform pg_temp.tr_two_wait(1);
	perform pg_temp.tr_pass();
	perform pg_temp.tr_over(pg_temp.tr_starts(2), 'Looked.', '{}', 2);
	perform pg_temp.tr_pass();
	insert into public.qorpera_coding_session_uids(worker_id, environment_id, member_user_id, guest_uid)
	select worker.id, worker.environment_id, worker.owner_user_id, 200000 + thread.number from public.qorpera_threads as thread
	join public.qorpera_runtime_workers as worker on worker.id = thread.worker_id where thread.profile_id = pg_temp.clp_company();
	perform pg_temp.eh_stands(1, false);
	perform pg_temp.eh_stands(2, true);
	perform pg_temp.base_assert((select count(*) = 2 from public.qorpera_coding_session_uids) and (select bool_and(state <> 'active') from public.qorpera_runtime_workers where id in
		((pg_temp.tr_thread(1)).worker_id, (pg_temp.tr_thread(2)).worker_id)), 'two threads have been at work, each with a home of its own');
end $$;
savepoint eh_ready;

do $$
begin
	perform pg_temp.base_assert(pg_temp.eh_ended() = '[]', '1: of a living thread nothing goes: ' || pg_temp.eh_ended());
	perform pg_temp.eh_sets(1, 'archived_at = clock_timestamp(), archived_by = ''member''');
	update public.qorpera_thread_hand_ins set state = 'dropped';
	perform pg_temp.base_assert(pg_temp.eh_ended() = '[]', '1: not even while its session is archived, for its next round opens that again: ' || pg_temp.eh_ended());
	perform pg_temp.tr_dana(format('select public.qorpera_change_thread(%L, ''{"state":"paused"}'')', (pg_temp.tr_thread(1)).id));
	perform pg_temp.base_assert(pg_temp.eh_ended() = '[]', '1: nor while it is paused: ' || pg_temp.eh_ended());
end $$;
rollback to savepoint eh_ready;

do $$
begin
	perform pg_temp.tr_dana(format('select public.qorpera_change_thread(%L, ''{"state":"ended"}'')', (pg_temp.tr_thread(1)).id));
	perform pg_temp.base_assert((pg_temp.tr_thread(1)).state = 'ended' and (pg_temp.tr_hand_in('shop')).state = 'waiting' and pg_temp.eh_ended() = '[]',
		'2: nor of one that has ended while its work still waits for a yes: ' || pg_temp.eh_ended());
	update public.qorpera_thread_hand_ins set state = 'dropped';
	perform pg_temp.base_assert((pg_temp.eh_session(1)).archived_at is null and pg_temp.eh_ended() = '[200001]', '3: then it goes at once, and the other one stays: ' || pg_temp.eh_ended());
	perform pg_temp.base_assert(pg_temp.eh_ended('{200002,200003}') = '[]', '3: only homes that were asked for are named: ' || pg_temp.eh_ended('{200002,200003}'));
	perform pg_temp.eh_stands(1, true);
	perform pg_temp.base_assert(pg_temp.eh_ended() = '[200001]', '3: also while its session still stands on the machine: ' || pg_temp.eh_ended());
	set local session_replication_role = replica;
	update public.qorpera_coding_session_turns set outcome = null, settled_at = null where worker_id = (pg_temp.tr_thread(1)).worker_id;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(pg_temp.eh_ended() = '[]', '3: a turn that nobody settled holds it: ' || pg_temp.eh_ended());
end $$;
rollback to savepoint eh_ready;

do $$
declare v_binding jsonb;
begin
	update public.qorpera_thread_hand_ins set state = 'dropped';
	v_binding := pg_temp.tr_starts(1);
	perform pg_temp.tr_dana(format('select public.qorpera_change_thread(%L, ''{"state":"ended"}'')', (pg_temp.tr_thread(1)).id));
	perform pg_temp.base_assert((pg_temp.tr_thread(1)).state = 'ended' and (pg_temp.tr_round(1)).ended_at is null and pg_temp.eh_ended() = '[]',
		'4: a thread that was ended in the middle of a round keeps its memory while that round runs: ' || pg_temp.eh_ended());
	perform pg_temp.tr_over(v_binding, 'Stopped.', '{"stopped":true}', 1);
	perform pg_temp.base_assert((pg_temp.tr_round(1)).ended_at is null and pg_temp.eh_ended() = '[]', '4: and until it has closed: ' || pg_temp.eh_ended());
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_round(1)).ended_at is not null and pg_temp.eh_ended() = '[200001]', '4: then it goes: ' || pg_temp.eh_ended());
	perform set_config('qorpera_test.eh_result', (select result::text from public.qorpera_runtime_workers where id = (pg_temp.tr_thread(1)).worker_id), true);
	update public.qorpera_runtime_workers set state = 'active', result = null where id = (pg_temp.tr_thread(1)).worker_id;
	perform pg_temp.base_assert(pg_temp.eh_ended() = '[]', '4: but never while its worker is at work: ' || pg_temp.eh_ended());
	update public.qorpera_runtime_workers set state = 'succeeded', result = current_setting('qorpera_test.eh_result')::jsonb where id = (pg_temp.tr_thread(1)).worker_id;
	update public.qorpera_coding_session_uids set environment_id = extensions.gen_random_uuid() where guest_uid = 200001;
	perform pg_temp.base_assert(pg_temp.eh_ended() = '[]', '5: the same number in another environment is another home: ' || pg_temp.eh_ended());
	update public.qorpera_coding_session_uids set environment_id = (pg_temp.eh_session(2)).environment_id, member_user_id = extensions.gen_random_uuid() where guest_uid = 200001;
	perform pg_temp.base_assert(pg_temp.eh_ended() = '[]', '5: and so it is with another member''s: ' || pg_temp.eh_ended());
	update public.qorpera_coding_session_uids set member_user_id = (select owner_user_id from public.qorpera_runtime_workers where id = (pg_temp.tr_thread(2)).worker_id) where guest_uid = 200001;
	perform pg_temp.base_assert(pg_temp.eh_ended() = '[200001]', '5: with both its own it goes: ' || pg_temp.eh_ended());
end $$;
rollback to savepoint eh_ready;

do $$
declare v_here constant public.qorpera_coding_sessions := pg_temp.eh_session(2);
begin
	perform pg_temp.base_assert(pg_temp.cis_service(format('select public.qorpera_code_care_thread_homes(%L, %L, ''{200001}'')', v_here.worker_id, v_here.attachment_token)) = '{"schema":"qorpera.code-care-thread-homes/v1","ended":[]}',
		'7: the session on the machine is answered');
	perform pg_temp.base_assert(pg_temp.eh_refused(v_here.worker_id, extensions.gen_random_uuid(), '{200001}') = '42501' and pg_temp.eh_refused(v_here.worker_id, null, '{200001}') = '42501'
		and pg_temp.eh_refused((pg_temp.eh_session(1)).worker_id, v_here.attachment_token, '{200001}') = '42501', '7: one that is not there is not');
	perform pg_temp.base_assert(pg_temp.eh_refused(v_here.worker_id, v_here.attachment_token, '{200001}', 'authenticated') = '42501', '7: nor a member');
	perform pg_temp.base_assert(pg_temp.eh_refused(v_here.worker_id, v_here.attachment_token, '{}') = '22023' and pg_temp.eh_refused(v_here.worker_id, v_here.attachment_token, null) = '22023'
		and pg_temp.eh_refused(v_here.worker_id, v_here.attachment_token, array[200001, null]) = '22023'
		and pg_temp.eh_refused(v_here.worker_id, v_here.attachment_token, array(select generate_series(200000, 204096))) = '22023'
		and pg_temp.eh_refused(v_here.worker_id, v_here.attachment_token, array(select generate_series(200000, 204095))) = 'answered', '7: between 1 and 4096 homes');
	perform pg_temp.eh_stands(2, false);
	perform pg_temp.base_assert(pg_temp.eh_refused(v_here.worker_id, v_here.attachment_token, '{200001}') = '42501', '7: nor one that has left its machine');
	perform pg_temp.base_assert(not has_function_privilege('authenticated', 'public.qorpera_code_care_thread_homes(uuid,uuid,integer[])', 'execute')
		and not has_function_privilege('anon', 'public.qorpera_code_care_thread_homes(uuid,uuid,integer[])', 'execute')
		and has_function_privilege('service_role', 'public.qorpera_code_care_thread_homes(uuid,uuid,integer[])', 'execute'), '7: and only the executor may ask');
end $$;
rollback;
