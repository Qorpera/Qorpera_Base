-- @fixture 924_folder_runtime_base.test.sql until "-- 5. Wake policies"

create function pg_temp.lh_company() returns uuid language sql as $$ select '92400000-0000-4000-8000-000000000010'::uuid $$;
create function pg_temp.lh_row(p_run uuid) returns public.qorpera_lost_handoffs language sql as $$
	select * from public.qorpera_lost_handoffs where run_id = p_run
$$;
create function pg_temp.lh_fail(p_run uuid, p_error text default 'Native provider bridge request failed (422) [code=NATIVE_CODEX_TURN_COMPLETION:PROVIDER_FAILED]')
returns void language sql as $$
	update public.qorpera_runner_jobs set status = 'failed', finished_at = clock_timestamp(), last_error = p_error,
		lease_token_sha256 = null, lease_expires_at = null where run_id = p_run
$$;
create function pg_temp.lh_tick(p_due uuid default null) returns jsonb language plpgsql as $$
declare v jsonb;
begin
	update public.qorpera_lost_handoffs set due_at = clock_timestamp() - interval '1 second' where run_id = p_due;
	perform set_config('request.jwt.claims', '', true);
	perform set_config('qorpera.folder_wake_admission', '', true);
	v := public.qorpera_start_lost_handoffs();
	perform pg_temp.base_claims('service_role');
	perform pg_temp.base_assert((v ->> 'failedCompanies')::integer = 0, 'no company fails: ' || v::text);
	return v;
end $$;
create function pg_temp.lh_next(p_run uuid) returns uuid language plpgsql as $$
begin
	perform pg_temp.base_materialize();
	return pg_temp.wb_wake_run((pg_temp.lh_row(p_run)).next_id);
end $$;
create function pg_temp.lh_message(p_key text) returns uuid language plpgsql as $$
declare v_from jsonb; v_sent jsonb;
begin
	perform pg_temp.wb_end_runs('92400000-0000-4000-8000-000000000031');
	v_from := pg_temp.wb_posted('92400000-0000-4000-8000-000000000031', 'Ask Carol.');
	perform pg_temp.base_public_send(v_from, 'progress', p_key || '-ack');
	v_sent := public.qorpera_send_coworker_message(v_from, '92400000-0000-4000-8000-000000000032', p_key, 'Which supplier is cheapest?');
	perform pg_temp.base_materialize();
	return pg_temp.wb_wake_run((v_sent ->> 'occurrenceId')::uuid);
end $$;

select pg_temp.wb_end_runs(staff) from unnest(array['92400000-0000-4000-8000-000000000030', '92400000-0000-4000-8000-000000000031',
	'92400000-0000-4000-8000-000000000032']::uuid[]) as staff \g /dev/null
delete from public.qorpera_lost_handoffs;

do $$
begin
	perform pg_temp.base_assert(not has_table_privilege('service_role', 'public.qorpera_lost_handoffs', 'select')
		and not has_table_privilege('authenticated', 'public.qorpera_lost_handoffs', 'select')
		and not has_function_privilege('service_role', 'public.qorpera_start_lost_handoffs(integer)', 'execute')
		and not has_function_privilege('authenticated', 'public.qorpera_start_wake_again(uuid,boolean)', 'execute'),
		'only the schedule starts lost work again');
end $$;

savepoint message_again;
do $$
declare v_first uuid := pg_temp.lh_message('lost-handoff-price'); v_second uuid; v_third uuid; v_fourth uuid; v_row public.qorpera_lost_handoffs;
	v_old public.qorpera_wake_occurrences; v_new public.qorpera_wake_occurrences; v_read jsonb; v_binding jsonb;
begin
	perform pg_temp.base_start(v_first);
	perform pg_temp.lh_fail(v_first);
	v_row := pg_temp.lh_row(v_first);
	perform pg_temp.base_assert(v_row.kind = 'coworker' and v_row.state = 'waiting' and v_row.attempt = 1
		and v_row.due_at between clock_timestamp() + interval '1 minute' and clock_timestamp() + interval '2 minutes',
		'the failed run is noted: ' || to_jsonb(v_row)::text);
	perform pg_temp.base_assert(pg_temp.lh_tick() ->> 'started' = '0' and (pg_temp.lh_row(v_first)).state = 'waiting', 'nothing starts before its time');
	perform pg_temp.base_assert(pg_temp.lh_tick(v_first) ->> 'started' = '1', 'the message starts again');
	v_second := pg_temp.lh_next(v_first);
	select * into v_old from public.qorpera_wake_occurrences where run_id = v_first;
	select * into v_new from public.qorpera_wake_occurrences where run_id = v_second;
	perform pg_temp.base_assert(v_new.payload = v_old.payload and v_new.parent_run_id = v_old.parent_run_id
		and v_new.session_id = v_old.session_id and v_new.causal_root_id = v_old.causal_root_id
		and v_new.requested_by_user_id = v_old.requested_by_user_id and v_new.causal_hop_count = v_old.causal_hop_count
		and v_new.sponsor_binding_id = v_old.sponsor_binding_id, 'the same message, chain and payer: ' || to_jsonb(v_new)::text);
	perform pg_temp.base_assert(public.qorpera_run_set_off_by(v_second) = public.qorpera_run_set_off_by(v_first)
		and public.qorpera_run_asked_by(v_second) is not distinct from public.qorpera_run_asked_by(v_first),
		'who set the work off is the same: ' || public.qorpera_run_set_off_by(v_second)::text);
	v_binding := pg_temp.base_start(v_second);
	v_read := public.qorpera_read_native_wake(v_binding);
	perform pg_temp.base_assert(v_read #>> '{payload,text}' = 'Which supplier is cheapest?' and v_read #>> '{source,kind}' = 'coworker'
		and v_read #>> '{source,id}' = v_read ->> 'id' and (v_read #>> '{payload,senderStaffId}') = v_read ->> 'actorStaffId',
		'the agent reads the message as before: ' || v_read::text);
	perform pg_temp.lh_fail(v_second);
	perform pg_temp.base_assert((pg_temp.lh_row(v_second)).attempt = 2
		and (pg_temp.lh_row(v_second)).due_at > clock_timestamp() + interval '14 minutes', 'the second wait is longer');
	perform pg_temp.lh_tick(v_second);
	v_third := pg_temp.lh_next(v_second);
	perform pg_temp.lh_fail(v_third);
	perform pg_temp.lh_tick(v_third);
	v_fourth := pg_temp.lh_next(v_third);
	perform pg_temp.lh_fail(v_fourth);
	v_row := pg_temp.lh_row(v_fourth);
	perform pg_temp.base_assert(v_row.attempt = 4 and v_row.state = 'closed' and v_row.reason = 'tries_used', 'three more tries, then it stops: ' || to_jsonb(v_row)::text);
	perform pg_temp.base_assert(pg_temp.lh_tick() ->> 'started' = '0', 'nothing is left to start');
end $$;
rollback to savepoint message_again;

savepoint message_answered;
do $$
declare v_run uuid := pg_temp.lh_message('lost-handoff-answered'); v_binding jsonb := pg_temp.base_start(v_run);
begin
	perform pg_temp.base_public_send(v_binding, 'final', 'lost-handoff-final');
	perform pg_temp.lh_fail(v_run);
	perform pg_temp.lh_tick(v_run);
	perform pg_temp.base_assert((pg_temp.lh_row(v_run)).state = 'closed' and (pg_temp.lh_row(v_run)).reason = 'answered', 'an answered message is not answered again');
end $$;
rollback to savepoint message_answered;

savepoint message_worked;
do $$
declare v_run uuid := pg_temp.lh_message('lost-handoff-worked'); v_binding jsonb := pg_temp.base_start(v_run);
begin
	perform pg_temp.base_commit(pg_temp.wb_actor(v_binding), 'lost-handoff-file', jsonb_build_array(jsonb_build_object('op', 'mkdir', 'path', 'Suppliers')));
	perform pg_temp.lh_fail(v_run);
	perform pg_temp.lh_tick(v_run);
	perform pg_temp.base_assert((pg_temp.lh_row(v_run)).state = 'closed' and (pg_temp.lh_row(v_run)).reason = 'work_saved', 'a message whose run saved work is left to a person');
end $$;
rollback to savepoint message_worked;

insert into public.qorpera_surfaces(id, profile_id, slug, title, surface_group, archetype, source_kind) values
	('19750000-0000-4000-8000-000000000040', pg_temp.lh_company(), 'lh-shop', 'Shop', 'products', 'live_build', 'folder');
savepoint message_interface;
do $$
declare v_run uuid := pg_temp.lh_message('lost-handoff-interface'); v_binding jsonb := pg_temp.base_start(v_run);
begin
	perform public.qorpera_native_surface_start_session(pg_temp.lh_company(), '19750000-0000-4000-8000-000000000040',
		'Build the shop.', p_parent_run_id => v_run);
	perform pg_temp.lh_fail(v_run);
	perform pg_temp.lh_tick(v_run);
	perform pg_temp.base_assert((pg_temp.lh_row(v_run)).state = 'closed' and (pg_temp.lh_row(v_run)).reason = 'outcome_unknown',
		'an Interface session is not started a second time: ' || to_jsonb(pg_temp.lh_row(v_run))::text);
end $$;
rollback to savepoint message_interface;

savepoint message_mission;
do $$
declare v_run uuid := pg_temp.lh_message('lost-handoff-mission'); v_binding jsonb := pg_temp.base_start(v_run);
begin
	perform public.qorpera_native_mission_create(pg_temp.lh_company(), 'Open the shop', 'A shop that sells.',
		'92400000-0000-4000-8000-000000000032', '[]'::jsonb, v_run);
	perform pg_temp.lh_fail(v_run);
	perform pg_temp.lh_tick(v_run);
	perform pg_temp.base_assert((pg_temp.lh_row(v_run)).reason = 'outcome_unknown', 'a mission is not made a second time: '
		|| to_jsonb(pg_temp.lh_row(v_run))::text);
end $$;
rollback to savepoint message_mission;

savepoint message_mission_tasks;
do $$
declare v_run uuid := pg_temp.lh_message('lost-handoff-tasks'); v_mission uuid;
	v_other uuid := (pg_temp.wb_posted('92400000-0000-4000-8000-000000000030', 'Open a shop.') ->> 'runId')::uuid;
begin
	v_mission := (public.qorpera_native_mission_create(pg_temp.lh_company(), 'Open the shop', 'A shop that sells.',
		'92400000-0000-4000-8000-000000000030', '[]'::jsonb, v_other) ->> 'id')::uuid;
	perform pg_temp.base_assert(not public.qorpera_run_started_interface_work(v_run), 'another agent''s mission is not this run''s');
	perform public.qorpera_native_mission_add_tasks(pg_temp.lh_company(), v_mission, jsonb_build_array(jsonb_build_object(
		'taskKey', 'shop', 'title', 'Build the shop', 'prompt', 'Build the shop.', 'surfaceId', '19750000-0000-4000-8000-000000000040')), v_run);
	perform pg_temp.lh_fail(v_run);
	perform pg_temp.lh_tick(v_run);
	perform pg_temp.base_assert((pg_temp.lh_row(v_run)).reason = 'outcome_unknown', 'a task given to another''s mission is not given a second time: '
		|| to_jsonb(pg_temp.lh_row(v_run))::text);
end $$;
rollback to savepoint message_mission_tasks;

savepoint message_list;
do $$
declare v_run uuid := pg_temp.lh_message('lost-handoff-list');
begin
	set local session_replication_role = replica;
	insert into public.qorpera_memory_run_steps(environment_id, run_id, j, tool, call_id, narrow, erased, finished, line_sha256, fixed_sha256,
		block_path, block_key, block_path_version, commit_id)
	select environment_id, id, 0, 'to_prove', 'lh-call', false, false, true, repeat('a', 64), repeat('b', 64), 'QorperaOS/lh.jsonl', 'qorperaos/lh.jsonl',
		extensions.gen_random_uuid(), extensions.gen_random_uuid() from public.qorpera_execution_runs where id = v_run;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(public.qorpera_run_started_interface_work(v_run), 'a change of the list of what must be true is not made twice');
end $$;
rollback to savepoint message_list;

savepoint nothing_works;
do $$
declare v_run uuid; v_next uuid; v_n integer;
begin
	for v_n in 1..6 loop
		v_run := pg_temp.lh_message('lost-handoff-night-' || v_n);
		perform pg_temp.lh_fail(v_run);
		perform pg_temp.base_assert(pg_temp.lh_tick(v_run) ->> 'started' = '1', 'try ' || v_n || ' starts');
		v_next := pg_temp.lh_next(v_run);
		perform pg_temp.lh_fail(v_next);
	end loop;
	perform pg_temp.base_assert(pg_temp.lh_tick(v_next) ->> 'started' = '0' and (pg_temp.lh_row(v_next)).state = 'waiting'
		and (pg_temp.lh_row(v_next)).reason = 'nothing_works', 'after six that did not work the company waits: ' || to_jsonb(pg_temp.lh_row(v_next))::text);
	v_run := pg_temp.lh_message('lost-handoff-morning');
	perform pg_temp.lh_fail(v_run);
	update public.qorpera_lost_handoffs set settled_at = settled_at - interval '61 minutes' where state = 'started';
	perform pg_temp.base_assert(pg_temp.lh_tick(v_next) ->> 'started' = '1', 'an hour later one more is tried');
	perform pg_temp.base_assert(pg_temp.lh_tick(v_run) ->> 'started' = '0', 'and only one');
	v_next := pg_temp.lh_next(v_next);
	set local session_replication_role = replica;
	update public.qorpera_runner_jobs set status = 'completed', result = '{}', finished_at = clock_timestamp(), lease_token_sha256 = null,
		lease_expires_at = null where run_id = v_next;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(pg_temp.lh_tick(v_run) ->> 'started' = '1', 'when one works, the rest go on: ' || to_jsonb(pg_temp.lh_row(v_run))::text);
end $$;
rollback to savepoint nothing_works;

savepoint message_stopped;
do $$
declare v_run uuid := pg_temp.lh_message('lost-handoff-stopped'); v_root uuid;
begin
	select causal_root_id into v_root from public.qorpera_wake_occurrences where run_id = v_run;
	perform pg_temp.lh_fail(v_run);
	insert into public.qorpera_stopped_chains(profile_id, causal_root_id, stopped_run_id, stopped_by_user_id)
	values (pg_temp.lh_company(), v_root, v_run, '92400000-0000-4000-8000-000000000001');
	perform pg_temp.lh_tick(v_run);
	perform pg_temp.base_assert((pg_temp.lh_row(v_run)).state = 'closed'
		and (pg_temp.lh_row(v_run)).reason = 'A member stopped this chain of agent work', 'work a member stopped stays stopped: ' || to_jsonb(pg_temp.lh_row(v_run))::text);
end $$;
rollback to savepoint message_stopped;

savepoint message_cancelled;
do $$
declare v_run uuid := pg_temp.lh_message('lost-handoff-cancelled');
begin
	update public.qorpera_runner_jobs set status = 'cancelled', cancelled_at = clock_timestamp(),
		cancelled_by_user_id = '92400000-0000-4000-8000-000000000001', lease_token_sha256 = null, lease_expires_at = null where run_id = v_run;
	perform pg_temp.base_assert((pg_temp.lh_row(v_run)).run_id is null, 'a stopped run is no lost handoff');
end $$;
rollback to savepoint message_cancelled;

savepoint payer_gone;
do $$
declare v_run uuid := pg_temp.lh_message('lost-handoff-payer');
begin
	perform pg_temp.lh_fail(v_run);
	update public.qorpera_provider_connections set status = 'revoked' where profile_id = pg_temp.lh_company();
	perform pg_temp.lh_tick(v_run);
	perform pg_temp.base_assert((pg_temp.lh_row(v_run)).state = 'waiting' and (pg_temp.lh_row(v_run)).reason is not null
		and (pg_temp.lh_row(v_run)).due_at > clock_timestamp() + interval '50 minutes', 'without a payer it waits: ' || to_jsonb(pg_temp.lh_row(v_run))::text);
	update public.qorpera_lost_handoffs set created_at = clock_timestamp() - interval '8 days' where run_id = v_run;
	perform pg_temp.lh_tick(v_run);
	perform pg_temp.base_assert((pg_temp.lh_row(v_run)).state = 'closed' and (pg_temp.lh_row(v_run)).reason = 'too_old', 'and not for ever');
end $$;
rollback to savepoint payer_gone;

savepoint first_run;
select pg_temp.base_commit(pg_temp.base_owner(), 'lost-handoff-hire-dana', jsonb_build_array(
	pg_temp.base_hire('dana', '92400000-0000-4000-8000-000000000034', 'Dana'))) \g /dev/null
do $$
declare v_input uuid; v_pass jsonb := pg_temp.base_materialize(); v_first uuid; v_second uuid; v_read jsonb;
begin
	select input_id into v_input from public.qorpera_agent_first_runs where staff_agent_id = '92400000-0000-4000-8000-000000000034';
	select execution_run_id into v_first from public.qorpera_session_inputs where id = v_input;
	perform pg_temp.base_assert(v_first is not null, 'the hired agent has its first run: ' || v_pass::text);
	perform pg_temp.base_start(v_first);
	perform pg_temp.lh_fail(v_first);
	perform pg_temp.base_materialize();
	perform pg_temp.base_assert((select execution_run_id = v_first and failed_at is not null from public.qorpera_session_inputs where id = v_input),
		'by itself nothing starts it again');
	perform pg_temp.base_assert((pg_temp.lh_row(v_first)).kind = 'first-run', 'the lost first run is noted');
	perform pg_temp.base_assert(pg_temp.lh_tick(v_first) ->> 'started' = '1', 'it starts again: ' || to_jsonb(pg_temp.lh_row(v_first))::text);
	perform pg_temp.base_materialize();
	select execution_run_id into v_second from public.qorpera_session_inputs where id = v_input;
	perform pg_temp.base_assert(v_second is not null and v_second <> v_first, 'the agent has a new first run');
	perform pg_temp.base_assert(public.qorpera_run_set_off_by(v_second) = public.qorpera_run_set_off_by(v_first)
		and public.qorpera_run_asked_by(v_second) is not distinct from public.qorpera_run_asked_by(v_first),
		'who set the work off is the same: ' || public.qorpera_run_set_off_by(v_second)::text);
	v_read := public.qorpera_read_native_wake(pg_temp.base_start(v_second));
	perform pg_temp.base_assert(v_read ->> 'kind' = 'first-run', 'it is still a first run: ' || v_read::text);
	perform pg_temp.lh_fail(v_second);
	perform pg_temp.base_assert((pg_temp.lh_row(v_second)).attempt = 2, 'its tries are counted');
end $$;
rollback to savepoint first_run;

rollback;
