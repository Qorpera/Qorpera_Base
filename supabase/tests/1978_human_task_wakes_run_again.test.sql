-- @fixture 915_folder_state_human_task_wakes.test.sql until "declare w public.qorpera_wake_occurrences; a jsonb; b jsonb; e jsonb; v_state text; v_id uuid;"
begin end $$;

create function pg_temp.ht_row(p_run uuid) returns public.qorpera_lost_handoffs language sql as $$
	select * from public.qorpera_lost_handoffs where run_id = p_run
$$;
create function pg_temp.ht_fail(p_run uuid) returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	update public.qorpera_runner_jobs set substrate_version_id = null, runner_id = null, client_lease_id = null where run_id = p_run;
	set local session_replication_role = origin;
	update public.qorpera_runner_jobs set status = 'failed', finished_at = clock_timestamp(),
		last_error = 'Runner session expired after the final lease attempt', lease_token_sha256 = null, lease_expires_at = null
	where run_id = p_run;
end $$;
create function pg_temp.ht_tick(p_due uuid) returns jsonb language plpgsql as $$
declare v jsonb;
begin
	update public.qorpera_lost_handoffs set due_at = clock_timestamp() - interval '1 second' where run_id = p_due;
	perform set_config('request.jwt.claims', '', true);
	perform set_config('qorpera.folder_wake_admission', '', true);
	v := public.qorpera_start_lost_handoffs();
	perform pg_temp.as_service();
	if v ->> 'failedCompanies' <> '0' then raise exception 'No company fails: %', v; end if;
	return v;
end $$;
create function pg_temp.ht_shown(p_actor jsonb) returns jsonb language plpgsql as $$
begin
	raise exception using errcode = 'TSHOW', message = public.qorpera_read_native_wake(pg_temp.native(p_actor))::text;
exception when sqlstate 'TSHOW' then return sqlerrm::jsonb;
end $$;
create function pg_temp.ht_ok(p_ok boolean, p_what text) returns void language plpgsql as $$
begin
	if p_ok is not true then raise exception '%', p_what; end if;
end $$;

savepoint run_again;
do $$
declare
	e1 constant uuid := '91500000-0000-4000-8000-0000000000e1';
	v_first public.qorpera_wake_occurrences := pg_temp.woken(e1, 'declined', '70700000-0000-4000-8000-0000000000a1', 'declined');
	v_next public.qorpera_wake_occurrences; v_run uuid; v_a jsonb; v_shown jsonb; v_again jsonb; v_n integer;
begin
	v_a := pg_temp.task_run(v_first.id);
	v_shown := pg_temp.ht_shown(v_a);
	v_run := (v_a ->> 'runId')::uuid;
	perform pg_temp.ht_fail(v_run);
	perform pg_temp.ht_ok((pg_temp.ht_row(v_run)).kind = 'human-task' and (pg_temp.ht_row(v_run)).state = 'waiting',
		'the lost answer of a person is noted');
	perform pg_temp.ht_ok(pg_temp.ht_tick(v_run) ->> 'started' = '1', 'it starts again: ' || to_jsonb(pg_temp.ht_row(v_run))::text);
	select * into v_next from public.qorpera_wake_occurrences where id = (pg_temp.ht_row(v_run)).next_id;
	perform pg_temp.ht_ok(v_next.status = 'queued' and v_next.id = (pg_temp.mark(e1, 'declined')).wake_id
		and (pg_temp.mark(e1, 'declined')).state = 'woken' and v_next.payload = v_first.payload
		and v_next.requested_by_user_id = v_first.requested_by_user_id and v_next.staff_agent_id = v_first.staff_agent_id
		and v_next.session_id is not distinct from v_first.session_id and public.qorpera_wake_authorized(v_next),
		'the same change, agent and payer: ' || to_jsonb(v_next)::text);
	perform pg_temp.is(pg_temp.counts(pg_temp.wake_up()), 'idle', 'the drain wakes nobody a second time');
	v_a := pg_temp.task_run(v_next.id);
	v_again := pg_temp.ht_shown(v_a);
	perform pg_temp.ht_ok(v_again #- '{id}' #- '{runId}' #- '{time}' #- '{causal,rootId}' #- '{pins,companySeq}'
		= v_shown #- '{id}' #- '{runId}' #- '{time}' #- '{causal,rootId}' #- '{pins,companySeq}'
		and v_again #>> '{source,occurrenceKey}' = v_first.occurrence_key and v_again ->> 'actorUserId' = '70700000-0000-4000-8000-000000000002',
		'the run is shown what the first was shown: ' || v_again::text || ' not ' || v_shown::text);
	for v_n in 2..4 loop
		v_run := (v_a ->> 'runId')::uuid;
		perform pg_temp.ht_fail(v_run);
		perform pg_temp.ht_ok((pg_temp.ht_row(v_run)).attempt = v_n, 'its tries are counted: ' || to_jsonb(pg_temp.ht_row(v_run))::text);
		exit when v_n = 4;
		perform pg_temp.ht_ok(pg_temp.ht_tick(v_run) ->> 'started' = '1', 'another try');
		v_a := pg_temp.task_run((pg_temp.ht_row(v_run)).next_id);
	end loop;
	perform pg_temp.ht_ok((pg_temp.ht_row(v_run)).reason = 'tries_used' and pg_temp.ht_tick(v_run) ->> 'started' = '0', 'three more tries, then it stops');
	perform pg_temp.ht_ok(public.qorpera_company_stops('70700000-0000-4000-8000-000000000010', '70700000-0000-4000-8000-0000000000c0')
		#>> '{dropped,0,kind}' = 'human-task', 'and the Co-Founder is told');
end $$;
rollback to savepoint run_again;

savepoint moved_on;
do $$
declare
	e1 constant uuid := '91500000-0000-4000-8000-0000000000e1';
	v_a jsonb := pg_temp.task_run((pg_temp.mark(e1, 'assigned')).wake_id); v_run uuid := (v_a ->> 'runId')::uuid;
	v_wakes integer := pg_temp.tw_count(e1);
begin
	perform pg_temp.ht_fail(v_run);
	perform pg_temp.ht_ok(pg_temp.ht_tick(v_run) ->> 'started' = '0' and (pg_temp.ht_row(v_run)).reason = 'task_changed'
		and pg_temp.tw_count(e1) = v_wakes, 'a change the task moved on from is not told again: ' || to_jsonb(pg_temp.ht_row(v_run))::text);
	perform pg_temp.ht_ok(public.qorpera_company_stops('70700000-0000-4000-8000-000000000010', '70700000-0000-4000-8000-0000000000c0')
		-> 'dropped' = '[]', 'and nobody has to see to it');
end $$;
rollback to savepoint moved_on;

savepoint stopped;
do $$
declare
	v_a jsonb := pg_temp.task_run((pg_temp.mark('91500000-0000-4000-8000-0000000000e1', 'declined')).wake_id); v_run uuid := (v_a ->> 'runId')::uuid;
begin
	perform pg_temp.ht_fail(v_run);
	insert into public.qorpera_stopped_chains(profile_id, causal_root_id, stopped_run_id, stopped_by_user_id)
	select profile_id, causal_root_id, run_id, '70700000-0000-4000-8000-000000000001' from public.qorpera_wake_occurrences where run_id = v_run;
	perform pg_temp.ht_ok(pg_temp.ht_tick(v_run) ->> 'started' = '0' and (pg_temp.ht_row(v_run)).reason = 'stopped_by_a_member',
		'a member''s Stop holds: ' || to_jsonb(pg_temp.ht_row(v_run))::text);
end $$;
rollback to savepoint stopped;

savepoint payer_left;
do $$
declare
	v_a jsonb := pg_temp.task_run((pg_temp.mark('91500000-0000-4000-8000-0000000000e1', 'declined')).wake_id); v_run uuid := (v_a ->> 'runId')::uuid;
begin
	perform pg_temp.ht_fail(v_run);
	set local session_replication_role = replica;
	update public.qorpera_execution_sponsor_bindings set status = 'revoked'
	where id = '70800000-0000-4000-8000-0000000000b1';
	set local session_replication_role = origin;
	perform pg_temp.ht_tick(v_run);
	perform pg_temp.ht_ok((pg_temp.ht_row(v_run)).state = 'waiting' and (pg_temp.ht_row(v_run)).reason is not null
		and (pg_temp.mark('91500000-0000-4000-8000-0000000000e1', 'declined')).state = 'woken',
		'without a login that pays it waits and asks again: ' || to_jsonb(pg_temp.ht_row(v_run))::text);
end $$;
rollback to savepoint payer_left;

do $$
begin
	perform pg_temp.ht_ok(not has_function_privilege('service_role', 'public.qorpera_start_human_task_again(uuid)', 'execute')
		and not has_function_privilege('authenticated', 'public.qorpera_start_human_task_again(uuid)', 'execute'), 'only the schedule starts it');
end $$;
rollback;
