-- @fixture 924_folder_runtime_base.test.sql until "-- 5. Wake policies"

create function pg_temp.st_company() returns uuid language sql as $$ select '92400000-0000-4000-8000-000000000010'::uuid $$;
create function pg_temp.st_stops() returns jsonb language sql as $$
	select public.qorpera_company_stops(pg_temp.st_company(), '92400000-0000-4000-8000-000000000030')
$$;
create function pg_temp.st_is(p_path text[], p_wanted jsonb, p_what text) returns void language plpgsql as $$
declare v jsonb := pg_temp.st_stops();
begin
	perform pg_temp.base_assert(v #> p_path is not distinct from p_wanted, format('%s: %s is %s, not %s in %s', p_what, p_path,
		v #> p_path, p_wanted, v));
end $$;
create function pg_temp.st_review(p_run jsonb, p_call text, p_decision text, p_rule text, p_reason text) returns jsonb language sql as $$
	select public.qorpera_record_action_review(p_run, jsonb_build_object('tool', 'send_email', 'effect', 'external',
		'action', '{"title":"Send an email","target":"a@b.test"}'::jsonb, 'ruleIds', '[]'::jsonb, 'proposedRule', null,
		'reviewerModel', 'gpt-6-luna', 'callId', p_call, 'argumentSha256', encode(extensions.digest(p_call, 'sha256'), 'hex'),
		'decision', p_decision, 'builtIn', p_rule, 'reason', p_reason))
$$;
create function pg_temp.st_end(p_run uuid, p_error text default null) returns void language sql as $$
	update public.qorpera_runner_jobs set status = case when p_error is null then 'completed' else 'failed' end,
		result = case when p_error is null then '{}'::jsonb end, last_error = p_error, finished_at = clock_timestamp(),
		terminal_lease_token_sha256 = case when p_error is null then lease_token_sha256 end,
		lease_token_sha256 = null, lease_expires_at = null
	where run_id = p_run
$$;
create function pg_temp.st_age(p_run uuid, p_age interval) returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	update public.qorpera_execution_runs set created_at = clock_timestamp() - p_age where id = p_run;
	set local session_replication_role = origin;
end $$;

select pg_temp.wb_end_runs(staff) from unnest(array['92400000-0000-4000-8000-000000000030', '92400000-0000-4000-8000-000000000031',
	'92400000-0000-4000-8000-000000000032']::uuid[]) as staff \g /dev/null
set local session_replication_role = replica;
update public.qorpera_execution_runs set created_at = created_at - interval '30 days' where profile_id = pg_temp.st_company();
set local session_replication_role = origin;

select pg_temp.base_assert(pg_temp.st_stops() = '{"days":7,"refused":[],"failed":[],"dropped":[],"approvals":{"count":0,"oldest":[]},"truncated":false}', 'nothing stopped the company: ' || pg_temp.st_stops()::text);
select pg_temp.base_assert(not has_function_privilege('service_role', 'public.qorpera_company_stops(uuid,uuid)', 'execute')
	and not has_function_privilege('authenticated', 'public.qorpera_company_stops(uuid,uuid)', 'execute'), 'only the senses read the stops');

do $$
declare v_old jsonb; v_new jsonb;
begin
	v_old := pg_temp.wb_posted('92400000-0000-4000-8000-000000000031', 'Write to the supplier.');
	perform pg_temp.st_review(v_old, 'st-old-1', 'deny', 'not_requested', 'The old words.');
	perform pg_temp.st_review(v_old, 'st-old-2', 'deny', 'not_requested', 'The old words.');
	perform pg_temp.st_end((v_old ->> 'runId')::uuid, 'Native provider bridge request failed (422) [code=NATIVE_CODEX_TURN_COMPLETION:PROVIDER_FAILED]');
	perform pg_temp.st_age((v_old ->> 'runId')::uuid, interval '9 days');
	v_new := pg_temp.wb_posted('92400000-0000-4000-8000-000000000031', 'Write to the supplier again.');
	perform pg_temp.st_review(v_new, 'st-new-1', 'deny', 'not_requested', 'The routine is about prices, not about writing to people.');
	perform pg_temp.st_review(v_new, 'st-new-2', 'ask', 'money', 'This may cost money.');
	perform pg_temp.st_review(v_new, 'st-new-3', 'allow', 'none', 'A member asked for it.');
	perform set_config('qorpera_test.st_new', v_new::text, true);
end $$;
do $$
declare v jsonb := pg_temp.st_stops();
begin
	perform pg_temp.base_assert(jsonb_array_length(v -> 'refused') = 1 and (v #> '{refused,0}') - 'lastAt' = '{"agent":"bob","tool":"own tool",
		"rule":"not_requested","count":1,"before":2}'
		and (v #>> '{refused,0,lastAt}')::timestamptz > now() - interval '1 hour', 'one refusal this week, two the week before: ' || v::text);
	perform pg_temp.base_assert(jsonb_array_length(v -> 'failed') = 1 and (v #> '{failed,0}') - 'lastAt' = '{"agent":"bob",
		"why":"NATIVE_CODEX_TURN_COMPLETION:PROVIDER_FAILED","count":0,"before":1}', 'a failure that did not come back: ' || v::text);
	perform pg_temp.base_assert(v #> '{approvals,count}' = '1' and (v #> '{approvals,oldest,0}') - 'askedAt'
		= '{"agent":"bob","tool":"own tool"}', 'a card waits: ' || v::text);
end $$;

savepoint a_stranger;
insert into public.qorpera_surfaces(id, profile_id, slug, title, surface_group, archetype, source_kind) values
	('19770000-0000-4000-8000-000000000040', pg_temp.st_company(), 'st-shop', 'Shop', 'products', 'live_build', 'folder');
set local session_replication_role = replica;
insert into public.qorpera_surface_sessions(id, profile_id, surface_id, title, prompt, origin_kind, origin_ref, state)
values ('19770000-0000-4000-8000-0000000000a1', pg_temp.st_company(), '19770000-0000-4000-8000-000000000040', 'Build it', 'Build it.', 'cofounder', '{}', 'needs_input');
insert into public.qorpera_surface_sessions(id, profile_id, surface_id, title, prompt, origin_kind, origin_ref, state, is_internal, tries_session_id)
values ('19770000-0000-4000-8000-0000000000a2', pg_temp.st_company(), '19770000-0000-4000-8000-000000000040', 'Try it', 'Try it.', 'automation', '{}',
	'running', true, '19770000-0000-4000-8000-0000000000a1');
update public.qorpera_wake_occurrences set source_kind = 'surface-session', source_id = '19770000-0000-4000-8000-0000000000a1'
where run_id = (current_setting('qorpera_test.st_new')::jsonb ->> 'runId')::uuid;
set local session_replication_role = origin;
select pg_temp.st_end((current_setting('qorpera_test.st_new')::jsonb ->> 'runId')::uuid, 'It broke. [code=HARNESS_OUTPUT_LIMIT]');
select pg_temp.st_is('{refused,0,count}', '1', 'what an Interface session was refused counts');
select pg_temp.st_is('{failed,0,why}', '"HARNESS_OUTPUT_LIMIT"', 'and its failure');
set local session_replication_role = replica;
update public.qorpera_wake_occurrences set source_id = '19770000-0000-4000-8000-0000000000a2'
where run_id = (current_setting('qorpera_test.st_new')::jsonb ->> 'runId')::uuid;
set local session_replication_role = origin;
select pg_temp.st_is('{refused,0,count}', '0', 'what a stranger was refused does not');
select pg_temp.st_is('{failed,0,count}', '0', 'nor its failure');
rollback to savepoint a_stranger;

savepoint private_words;
update public.qorpera_shared_sessions set audience_kind = 'member_private', audience_user_id = '92400000-0000-4000-8000-000000000001'
where id = pg_temp.wb_session('92400000-0000-4000-8000-000000000031');
set local session_replication_role = replica;
update public.qorpera_execution_runs set audience_kind = 'member_private', audience_user_id = '92400000-0000-4000-8000-000000000001'
where id = (current_setting('qorpera_test.st_new')::jsonb ->> 'runId')::uuid;
set local session_replication_role = origin;
select pg_temp.st_is('{refused,0,count}', '0', 'a member''s private conversation is not the company''s');
select pg_temp.base_assert(position('prices' in pg_temp.st_stops()::text) = 0, 'no word of a private conversation is shown');
select pg_temp.st_is('{approvals,count}', '0', 'nor its card');
rollback to savepoint private_words;

savepoint own_words;
select pg_temp.st_end((current_setting('qorpera_test.st_new')::jsonb ->> 'runId')::uuid, 'Words of the run about prices [code=PRICES_OF_ANNA]');
select pg_temp.st_is('{failed,0,why}', '"other"', 'an error is told by a known code only');
select pg_temp.base_assert(pg_temp.st_stops()::text !~* 'prices|anna|send_email', 'no word of a run, a review or an error is shown: ' || pg_temp.st_stops()::text);
rollback to savepoint own_words;

do $$
declare v_from jsonb := current_setting('qorpera_test.st_new')::jsonb; v_sent jsonb; v_run uuid; v jsonb;
begin
	perform pg_temp.base_public_send(v_from, 'progress', 'st-ack');
	v_sent := public.qorpera_send_coworker_message(v_from, '92400000-0000-4000-8000-000000000032', 'st-price', 'Which supplier is cheapest?');
	perform pg_temp.base_materialize();
	v_run := pg_temp.wb_wake_run((v_sent ->> 'occurrenceId')::uuid);
	perform pg_temp.base_start(v_run);
	perform pg_temp.st_is('{dropped}', '[]', 'work under way is not dropped');
	perform pg_temp.st_end(v_run, 'Runner session expired after the final lease attempt');
	perform pg_temp.st_is('{failed,0,why}', '"other"', 'a reason without a code has no words');
	v := pg_temp.st_stops();
	perform pg_temp.base_assert(jsonb_array_length(v -> 'dropped') = 1 and (v #> '{dropped,0}') - 'at'
		= '{"agent":"carol","kind":"coworker","from":"bob","why":"other"}', 'the message nobody goes on with: ' || v::text);
	perform set_config('qorpera_test.st_lost', v_run::text, true);
	perform pg_temp.base_public_send(v_from, 'final', 'st-final');
	perform pg_temp.st_end((v_from ->> 'runId')::uuid);
end $$;

savepoint settled;
insert into public.qorpera_stopped_chains(profile_id, causal_root_id, stopped_run_id, stopped_by_user_id)
select profile_id, causal_root_id, run_id, '92400000-0000-4000-8000-000000000001' from public.qorpera_wake_occurrences
where run_id = current_setting('qorpera_test.st_lost')::uuid;
select pg_temp.st_is('{dropped}', '[]', 'work a member stopped is not dropped');
rollback to savepoint settled;
insert into public.qorpera_execution_run_events(run_id, event_type, payload)
values (current_setting('qorpera_test.st_lost')::uuid, 'recovery_discarded', '{}');
select pg_temp.st_is('{dropped}', '[]', 'nor what a member discarded');
rollback to savepoint settled;
do $$
declare v_kind text;
begin
	set local session_replication_role = replica;
	foreach v_kind in array array['worker-completion', 'machine-event', 'human-task', 'worker-dispatch', 'light-ask'] loop
		update public.qorpera_wake_occurrences set source_kind = v_kind where run_id = current_setting('qorpera_test.st_lost')::uuid;
		perform pg_temp.st_is('{dropped,0,kind}', case when v_kind not in ('worker-dispatch', 'light-ask') then to_jsonb(v_kind) end,
			'only what wakes an agent once is dropped');
	end loop;
	update public.qorpera_wake_occurrences set source_kind = 'coworker', wake_kind = 'first-run'
	where run_id = current_setting('qorpera_test.st_lost')::uuid;
	perform pg_temp.st_is('{dropped}', '[]', 'a first run is not dropped: a member can start it again');
	perform pg_temp.st_is('{failed,0,count}', '1', 'but its failure counts');
	set local session_replication_role = origin;
end $$;
rollback to savepoint settled;
do $$
declare v_wake uuid; v_ended uuid[];
begin
	select id into v_wake from public.qorpera_wake_occurrences where run_id = current_setting('qorpera_test.st_lost')::uuid;
	select array_agg(id) into v_ended from (select wake.id from public.qorpera_wake_occurrences as wake
		join public.qorpera_runner_jobs as job on job.run_id = wake.run_id where wake.id <> v_wake and wake.profile_id = pg_temp.st_company()
		order by wake.id limit 2) as each;
	perform pg_temp.base_assert(cardinality(v_ended) = 2, 'two other runs stand for two workers');
	set local session_replication_role = replica;
	update public.qorpera_wake_occurrences set source_kind = 'worker-completion' where id = v_wake;
	insert into public.qorpera_runtime_workers(id, profile_id, environment_id, staff_agent_id, todo_id, worker_key, species, title, access,
		revival, dispatch, requested_by_user_id, steering_run_id, occurrence_id, completion_occurrence_id,
		completion_state, state, result)
	select extensions.gen_random_uuid(), pg_temp.st_company(), '92400000-0000-4000-8000-000000000020', '92400000-0000-4000-8000-000000000032',
		extensions.gen_random_uuid(), 'st-worker-' || n, 'in-house', 'Scan', 'read', 'each', '{}', '92400000-0000-4000-8000-000000000001',
		extensions.gen_random_uuid(), v_ended[n], v_wake, 'delivered', 'cancelled', '{}' from generate_series(1, 2) as n;
	perform pg_temp.st_is('{dropped,0,kind}', '"worker-completion"', 'a worker''s result nobody goes on with');
	for v_n in 1 .. 2 loop
		update public.qorpera_runner_jobs set status = 'cancelled', cancelled_by_user_id = '92400000-0000-4000-8000-000000000001',
			cancelled_at = clock_timestamp(), lease_token_sha256 = null, lease_expires_at = null, finished_at = null, result = null,
			terminal_lease_token_sha256 = null
		where run_id = (select run_id from public.qorpera_wake_occurrences where id = v_ended[v_n]);
		perform pg_temp.st_is('{dropped,0,kind}', case when v_n = 1 then '"worker-completion"'::jsonb end,
			'dropped as long as one of its workers was not stopped by a member');
	end loop;
	set local session_replication_role = origin;
end $$;
rollback to savepoint settled;

select pg_temp.base_commit(pg_temp.base_owner(), 'st-routine', jsonb_build_array(pg_temp.wb_routine('QorperaOS/agents/alice/routines/plan.md',
	pg_temp.wb_rparse('14770000-0000-4000-8000-0000000000e1', 'Plan', pg_temp.wb_every())))) \g /dev/null
do $$
declare v_wake uuid; v_plan uuid; v_second jsonb;
begin
	v_wake := pg_temp.wb_slot('14770000-0000-4000-8000-0000000000e1', 'one', statement_timestamp() - interval '10 minutes');
	perform pg_temp.base_materialize();
	v_plan := pg_temp.wb_wake_run(v_wake);
	perform pg_temp.base_start(v_plan);
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.st_stops() -> 'dropped') = 1, 'the planning run is told');
	perform pg_temp.st_end(v_plan, 'Runner session expired after the final lease attempt');
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.st_stops() -> 'dropped') = 1, 'a planning run that failed told nobody');
	begin
		update public.qorpera_shared_sessions set audience_kind = 'member_private', audience_user_id = '92400000-0000-4000-8000-000000000001'
		where id = pg_temp.wb_session('92400000-0000-4000-8000-000000000030');
		v_wake := pg_temp.wb_slot('14770000-0000-4000-8000-0000000000e1', 'private');
		perform pg_temp.base_materialize();
		v_plan := pg_temp.wb_wake_run(v_wake);
		perform pg_temp.base_start(v_plan);
		perform pg_temp.st_end(v_plan);
		perform pg_temp.base_assert((select audience_kind from public.qorpera_execution_runs where id = v_plan) = 'member_private',
			'a routine runs in the private thread its agent has');
		perform pg_temp.base_assert(jsonb_array_length(pg_temp.st_stops() -> 'dropped') = 1, 'where it is not shown the stops, so it was told nothing');
		raise exception 'st-undo';
	exception when raise_exception then if sqlerrm <> 'st-undo' then raise; end if;
	end;
	v_wake := pg_temp.wb_slot('14770000-0000-4000-8000-0000000000e1', 'two');
	perform pg_temp.base_materialize();
	v_plan := pg_temp.wb_wake_run(v_wake);
	v_second := pg_temp.base_start(v_plan);
	perform pg_temp.base_public_send(v_second, 'final', 'st-final-2');
	perform pg_temp.st_end(v_plan);
	perform pg_temp.st_is('{dropped}', '[]', 'dropped work is told to one finished planning run');
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.st_stops() -> 'refused') = 1, 'what is counted stays');
end $$;

set local session_replication_role = replica;
insert into public.qorpera_action_reviews(profile_id, run_id, call_id, staff_agent_id, tool_name, effect, argument_sha256, action, decision,
	built_in, reason, reviewer_model)
select pg_temp.st_company(), (current_setting('qorpera_test.st_new')::jsonb ->> 'runId')::uuid, 'st-many-' || n,
	'92400000-0000-4000-8000-000000000031', tool, 'external', repeat('1a', 32), '{}', 'deny', 'none', repeat('ø', 500), 'gpt-6-luna'
from unnest(array['send_mail', 'machine_run', 'data_apply', 'publish_site', 'hire_agent', 'manage_code', 'place_phone_call'])
	with ordinality as given(tool, n);
update public.qorpera_profile_staff set folder_path = 'QorperaOS/agents/' || repeat('b', 500) where staff_agent_id = '92400000-0000-4000-8000-000000000031';
set local session_replication_role = origin;
do $$
declare v jsonb := pg_temp.st_stops();
begin
	perform pg_temp.base_assert(octet_length(v::text) <= 3072 and v -> 'truncated' = 'true' and jsonb_array_length(v -> 'refused') between 1 and 5
		and jsonb_array_length(v -> 'failed') >= 1, 'the stops keep to their room: ' || octet_length(v::text) || ' ' || v::text);
end $$;

set local session_replication_role = replica;
delete from public.qorpera_company_cofounders where profile_id = pg_temp.st_company();
insert into public.qorpera_company_cofounders(profile_id, environment_id, staff_agent_id, created_by_user_id, created_at)
values (pg_temp.st_company(), '92400000-0000-4000-8000-000000000020', '92400000-0000-4000-8000-000000000030',
	'92400000-0000-4000-8000-000000000001', statement_timestamp());
set local session_replication_role = origin;
do $$
declare v_run jsonb := pg_temp.wb_posted('92400000-0000-4000-8000-000000000030', 'How are we doing?'); v jsonb;
begin
	v := public.qorpera_describe_company_senses(v_run);
	perform pg_temp.base_assert(v ->> 'schema' = 'qorpera.company-senses/v1' and v -> 'stops' = pg_temp.st_stops()
		and jsonb_array_length(v -> 'agents') >= 3, 'the Co-Founder''s senses hold the stops: ' || v::text);
	alter function public.qorpera_run_is_internal(uuid) rename to qorpera_run_is_internal_away;
	v := public.qorpera_describe_company_senses(v_run);
	perform pg_temp.base_assert(v -> 'stops' = 'null' and jsonb_array_length(v -> 'agents') >= 3,
		'stops that cannot be read leave the other facts: ' || v::text);
end $$;
rollback;
