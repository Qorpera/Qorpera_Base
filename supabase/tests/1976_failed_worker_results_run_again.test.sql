-- @fixture 832_runtime_member_stops_worker_run.test.sql until "-- 1. The owner may stop the leased worker run"

create function pg_temp.wr_row(p_run uuid) returns public.qorpera_lost_handoffs language sql as $$
	select * from public.qorpera_lost_handoffs where run_id = p_run
$$;
create function pg_temp.wr_fail(p_run uuid) returns void language sql as $$
	update public.qorpera_runner_jobs set status = 'failed', finished_at = clock_timestamp(), last_error = 'Runner lease expired',
		lease_token_sha256 = null, lease_expires_at = null where run_id = p_run
$$;
create function pg_temp.wr_again(p_run uuid) returns public.qorpera_wake_occurrences language plpgsql as $$
declare v_wake public.qorpera_wake_occurrences;
begin
	update public.qorpera_lost_handoffs set due_at = clock_timestamp() - interval '1 second' where run_id = p_run;
	perform set_config('request.jwt.claims', '', true);
	perform set_config('qorpera.folder_wake_admission', '', true);
	perform public.qorpera_start_lost_handoffs();
	perform pg_temp.base_materialize();
	select * into v_wake from public.qorpera_wake_occurrences where id = (pg_temp.wr_row(p_run)).next_id;
	perform pg_temp.base_assert(v_wake.run_id is not null, 'the work starts again: ' || to_jsonb(pg_temp.wr_row(p_run))::text);
	return v_wake;
end $$;
create function pg_temp.wr_receipt(p_binding jsonb, p_status text) returns void language sql as $$
	insert into public.qorpera_run_operation_receipts(id, run_id, job_id, assignment_id, logical_operation_key, operation_kind, input_sha256,
		downstream_idempotency_sha256, status, result, completed_at)
	values (extensions.gen_random_uuid(), (p_binding ->> 'runId')::uuid, (p_binding ->> 'jobId')::uuid, (p_binding ->> 'assignmentId')::uuid,
		'cloud_tool:wr-' || p_status, 'cloud_tool', repeat('a', 64), repeat('b', 64), p_status,
		case when p_status = 'completed' then '{"sent":"offer"}'::jsonb end, case when p_status <> 'executing' then clock_timestamp() end)
$$;

do $$
declare v_drain jsonb; v_wake public.qorpera_wake_occurrences;
begin
	perform pg_temp.wr_fail(pg_temp.ws_run());
	v_drain := public.qorpera_folder_workers_company('92400000-0000-4000-8000-000000000020', 32);
	v_drain := public.qorpera_folder_workers_company('92400000-0000-4000-8000-000000000020', 32);
	perform pg_temp.base_materialize();
	select * into v_wake from public.qorpera_wake_occurrences where id = (pg_temp.ws_worker()).completion_occurrence_id;
	perform pg_temp.base_assert(v_wake.run_id is not null, 'the worker''s end wakes Alice: ' || to_jsonb(pg_temp.ws_worker())::text);
	perform pg_temp.base_assert((pg_temp.wr_row(pg_temp.ws_run())).run_id is null, 'a worker''s own run is left to its drain');
	perform set_config('qorpera_test.wr_wake', to_jsonb(v_wake)::text, true);
	perform set_config('qorpera_test.wr_binding', pg_temp.base_start(v_wake.run_id)::text, true);
end $$;

savepoint nothing_done;
do $$
declare v_old public.qorpera_wake_occurrences := jsonb_populate_record(null::public.qorpera_wake_occurrences, current_setting('qorpera_test.wr_wake')::jsonb);
	v_new public.qorpera_wake_occurrences; v_run public.qorpera_execution_runs; v_told jsonb;
begin
	perform pg_temp.wr_fail(v_old.run_id);
	perform public.qorpera_folder_workers_company('92400000-0000-4000-8000-000000000020', 32);
	perform pg_temp.base_materialize();
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_wake_occurrences where source_kind = 'worker-completion'
		and id <> v_old.id), 'by itself nobody hears the worker''s result');
	v_new := pg_temp.wr_again(v_old.run_id);
	perform pg_temp.base_assert(v_new.parent_run_id = v_old.parent_run_id and v_new.payload = v_old.payload
		and v_new.session_id is not distinct from v_old.session_id, 'the same result for the same work');
	perform pg_temp.base_assert((pg_temp.ws_worker()).completion_occurrence_id = v_new.id, 'the worker''s result belongs to the new run');
	select * into v_run from public.qorpera_execution_runs where id = v_new.run_id;
	v_told := public.qorpera_worker_run_continuation(v_run);
	perform pg_temp.base_assert(jsonb_array_length(v_told -> 'completions') = 1 and jsonb_array_length(v_told -> 'parentInputs') >= 0
		and v_told ->> 'parentRunId' = v_old.parent_run_id::text, 'the agent sees the result and its own work: ' || v_told::text);
	perform public.qorpera_read_native_wake(pg_temp.base_start(v_new.run_id));
end $$;
rollback to savepoint nothing_done;

savepoint half_done;
do $$
declare v_old public.qorpera_wake_occurrences := jsonb_populate_record(null::public.qorpera_wake_occurrences, current_setting('qorpera_test.wr_wake')::jsonb);
	v_new public.qorpera_wake_occurrences; v_run public.qorpera_execution_runs; v_told jsonb; v_read jsonb; v_binding jsonb;
begin
	perform pg_temp.wr_receipt(current_setting('qorpera_test.wr_binding')::jsonb, 'completed');
	perform pg_temp.wr_fail(v_old.run_id);
	v_new := pg_temp.wr_again(v_old.run_id);
	select * into v_run from public.qorpera_execution_runs where id = v_new.run_id;
	v_told := public.qorpera_worker_run_continuation(v_run);
	perform pg_temp.base_assert(v_told ->> 'parentRunId' = v_old.run_id::text and v_told ->> 'parentOutcome' = 'failed'
		and v_told #>> '{receipts,0,result,sent}' = 'offer', 'the agent is shown what the failed run finished: ' || v_told::text);
	perform pg_temp.base_assert(v_told #>> '{earlier,parentRunId}' = v_old.parent_run_id::text
		and jsonb_array_length(v_told -> 'completions') = 1, 'and the worker''s result and the work before it');
	v_binding := pg_temp.base_start(v_new.run_id);
	v_read := public.qorpera_read_native_wake(v_binding);
	perform pg_temp.base_assert(v_read #>> '{payload,parentRunId}' = v_old.run_id::text and v_read ->> 'parentRunId' = v_old.run_id::text,
		'the wake names the run it follows, as the runtime requires: ' || v_read::text);
	perform pg_temp.wr_receipt(v_binding, 'completed');
	perform pg_temp.wr_fail(v_new.run_id);
	v_new := pg_temp.wr_again(v_new.run_id);
	perform pg_temp.wr_receipt(pg_temp.base_start(v_new.run_id), 'completed');
	perform pg_temp.wr_fail(v_new.run_id);
	update public.qorpera_lost_handoffs set due_at = clock_timestamp() where run_id = v_new.run_id;
	perform public.qorpera_start_lost_handoffs();
	perform pg_temp.base_assert((pg_temp.wr_row(v_new.run_id)).reason = 'work_saved', 'it stops before the first request drops out of what the agent is shown');
end $$;
rollback to savepoint half_done;

savepoint unknown_outcome;
do $$
declare v_run uuid := (current_setting('qorpera_test.wr_wake')::jsonb ->> 'run_id')::uuid;
begin
	perform pg_temp.wr_receipt(current_setting('qorpera_test.wr_binding')::jsonb, 'ambiguous');
	perform pg_temp.wr_fail(v_run);
	update public.qorpera_lost_handoffs set due_at = clock_timestamp() where run_id = v_run;
	perform public.qorpera_start_lost_handoffs();
	perform pg_temp.base_assert((pg_temp.wr_row(v_run)).state = 'closed' and (pg_temp.wr_row(v_run)).reason = 'outcome_unknown',
		'work whose outcome nobody knows is not done twice');
end $$;
rollback to savepoint unknown_outcome;

savepoint machine_report;
do $$
declare v_parent public.qorpera_execution_runs; v_event uuid := extensions.gen_random_uuid(); v_machine uuid := extensions.gen_random_uuid();
	v_old public.qorpera_wake_occurrences; v_new public.qorpera_wake_occurrences;
begin
	perform pg_temp.base_public_send(current_setting('qorpera_test.wr_binding')::jsonb, 'final', 'wr-final');
	perform pg_temp.wr_fail((current_setting('qorpera_test.wr_wake')::jsonb ->> 'run_id')::uuid);
	select * into v_parent from public.qorpera_execution_runs where id = (current_setting('qorpera_test.wr_wake')::jsonb ->> 'run_id')::uuid;
	set local session_replication_role = replica;
	insert into public.qorpera_company_machines(id, profile_id, environment_id, name, purpose, started_by_staff_agent_id, started_by_run_id,
		started_by_receipt_id, requested_by_user_id, cpus, memory_bytes, disk_bytes, image, lifetime)
	values (v_machine, v_parent.profile_id, v_parent.environment_id, 'm-1476', 'Compare prices', v_parent.staff_agent_id, v_parent.id,
		extensions.gen_random_uuid(), v_parent.requested_by_user_id, 2, 4294967296, 21474836480, 'standard', 'task');
	insert into public.qorpera_company_machine_events(id, machine_id, profile_id, environment_id, staff_agent_id, parent_run_id, kind)
	values (v_event, v_machine, v_parent.profile_id, v_parent.environment_id, v_parent.staff_agent_id, v_parent.id, 'running');
	set local session_replication_role = origin;
	perform public.qorpera_folder_admit_wakes(v_parent.profile_id);
	v_old := public.qorpera_folder_insert_continuation(v_parent, 'machine-event', v_event, jsonb_build_object('schema', 'qorpera.machine-event/v1',
		'parentRunId', v_parent.id, 'events', '[]'::jsonb, 'stillWaiting', 0));
	update public.qorpera_company_machine_events set delivery = 'delivered', occurrence_id = v_old.id where id = v_event;
	perform pg_temp.base_materialize();
	select * into v_old from public.qorpera_wake_occurrences where id = v_old.id;
	perform pg_temp.wr_fail(v_old.run_id);
	v_new := pg_temp.wr_again(v_old.run_id);
	perform pg_temp.base_assert(v_new.payload = v_old.payload and v_new.parent_run_id = v_old.parent_run_id
		and (select occurrence_id from public.qorpera_company_machine_events where id = v_event) = v_new.id, 'a machine''s report is heard again');
end $$;
rollback to savepoint machine_report;

rollback;
