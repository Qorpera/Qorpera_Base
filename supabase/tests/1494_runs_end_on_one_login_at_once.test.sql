set session_replication_role = replica;
insert into auth.users(id, email) values ('14940000-0000-4000-8000-000000000001', 'at-once@example.test');
insert into public.qorpera_profiles(id, name, created_by_user_id)
values ('14940000-0000-4000-8000-000000000010', 'At once', '14940000-0000-4000-8000-000000000001');
insert into public.qorpera_provider_connections(id, profile_id, client_connection_id, owner_user_id, provider, created_by_user_id)
values ('14940000-0000-4000-8000-000000000020', '14940000-0000-4000-8000-000000000010', '14940000-0000-4000-8000-000000000020',
	'14940000-0000-4000-8000-000000000001', 'openai', '14940000-0000-4000-8000-000000000001');
insert into public.qorpera_execution_sponsor_bindings(id, profile_id, client_binding_id, created_by_user_id)
values ('14940000-0000-4000-8000-000000000030', '14940000-0000-4000-8000-000000000010', '14940000-0000-4000-8000-000000000030',
	'14940000-0000-4000-8000-000000000001');
insert into public.qorpera_execution_sponsor_versions(binding_id, version, sponsor_kind, provider_connection_id, provider_connection_version,
	allow_autonomous, created_by_user_id)
values ('14940000-0000-4000-8000-000000000030', 1, 'member_connection', '14940000-0000-4000-8000-000000000020', 1, true,
	'14940000-0000-4000-8000-000000000001');
insert into public.qorpera_cloud_routines(id, profile_id, environment_id, client_routine_id, current_version, status, created_by_user_id)
values ('14940000-0000-4000-8000-000000000040', '14940000-0000-4000-8000-000000000010', '14940000-0000-4000-8000-000000000011',
	'14940000-0000-4000-8000-000000000050', 1, 'active', '14940000-0000-4000-8000-000000000001');
insert into public.qorpera_surface_automations(id, profile_id, key, title, prompt, schedule_summary, output_mode, enabled, status, routine_id, owner_user_id)
values ('14940000-0000-4000-8000-000000000050', '14940000-0000-4000-8000-000000000010', 'at-once', 'At once', 'Look.', 'Every day · 09:00',
	'decision_card', true, 'idle', '14940000-0000-4000-8000-000000000040', '14940000-0000-4000-8000-000000000001');
insert into public.qorpera_runner_jobs(id, profile_id, environment_id, client_job_id, required_capability, job_type, payload, created_by_user_id, status,
	run_id, finished_at, last_error, result)
select ('14940000-0000-4000-8000-0000000001' || lpad(n::text, 2, '0'))::uuid, '14940000-0000-4000-8000-000000000010', '14940000-0000-4000-8000-000000000011',
	extensions.gen_random_uuid(), 'agent_turn', 'agent_turn', '{}', '14940000-0000-4000-8000-000000000001', case when n <= 2 then 'failed' else 'completed' end,
	('14940000-0000-4000-8000-0000000002' || lpad(n::text, 2, '0'))::uuid, '2026-12-31T12:00:00Z'::timestamptz + n * interval '1 minute',
	case when n <= 2 then 'It failed [code=NATIVE_CODEX_TURN_COMPLETION:PROVIDER_FAILED]' end, case when n > 2 then '{}'::jsonb end
from generate_series(1, 6) as n;
insert into public.qorpera_execution_runs(id, profile_id, environment_id, source_kind, source_id, job_id, substrate_version_id, company_snapshot_id,
	staff_agent_id, staff_version, sponsor_binding_id, sponsor_version, required_capability, job_type, payload_sha256, transcript_start_sequence,
	created_by_user_id, requested_by_user_id, model_provider, model_id, model_selection, audience_kind, runtime_bundle_id, runtime_bundle_sha256, input_ids)
select job.run_id, job.profile_id, job.environment_id, 'wake', ('14940000-0000-4000-8000-0000000003' || right(job.id::text, 2))::uuid, job.id,
	extensions.gen_random_uuid(), extensions.gen_random_uuid(), extensions.gen_random_uuid(), 1, '14940000-0000-4000-8000-000000000030', 1, 'agent_turn',
	'agent_turn', repeat('c', 64), 0, job.created_by_user_id, job.created_by_user_id, 'openai', 'gpt-test', 'provider_default', 'company',
	extensions.gen_random_uuid(), repeat('b', 64), '{}'::uuid[]
from public.qorpera_runner_jobs as job where job.profile_id = '14940000-0000-4000-8000-000000000010';
insert into public.qorpera_wake_occurrences(id, profile_id, environment_id, routine_id, routine_version, wake_kind, source_kind, source_id, trigger_id,
	occurrence_key, scheduled_for, not_before, payload, status, run_id, staff_agent_id, requested_by_user_id, sponsor_binding_id, sponsor_version)
select run.source_id, run.profile_id, run.environment_id, case when right(run.id::text, 1) = '1' then '14940000-0000-4000-8000-000000000040'::uuid end,
	case when right(run.id::text, 1) = '1' then 1 end, case when right(run.id::text, 1) = '1' then 'routine' else 'agent' end,
	case when right(run.id::text, 1) = '1' then 'schedule' else 'coworker' end, run.source_id, 'pulse', 'at-once:' || run.id, clock_timestamp(),
	clock_timestamp(), '{}', 'materialized', run.id, run.staff_agent_id, run.requested_by_user_id, run.sponsor_binding_id, 1
from public.qorpera_execution_runs as run where run.profile_id = '14940000-0000-4000-8000-000000000010';
set session_replication_role = origin;
commit;

select dblink_connect(name, 'dbname=' || current_database()) from unnest(array['ao_press', 'ao_refused', 'ao_well']) as name;
select set_config('qorpera_test.' || name, pid::text, false)
from unnest(array['ao_press', 'ao_refused', 'ao_well']) as name, lateral dblink(name, 'select pg_backend_pid()') as backend(pid integer);
create function pg_temp.ao_ends(p_session text, p_run integer, p_status text) returns void language sql as $$
	select dblink_send_query(p_session, format('update public.qorpera_wake_occurrences set status = %L, finished_at = clock_timestamp() where run_id = %L',
		p_status, '14940000-0000-4000-8000-0000000002' || lpad(p_run::text, 2, '0')))
$$;
create function pg_temp.ao_blocked_by(p_session text) returns integer[] language sql as $$
	select pg_blocking_pids(current_setting('qorpera_test.' || p_session)::integer)
$$;
create function pg_temp.ao_waits(p_waiter text, p_holder text) returns boolean language plpgsql as $$
begin
	for v_try in 1..500 loop
		if current_setting('qorpera_test.' || p_holder)::integer = any (pg_temp.ao_blocked_by(p_waiter)) then return true; end if;
		exit when dblink_is_busy(p_waiter) = 0;
		perform pg_sleep(0.02);
	end loop;
	return false;
end $$;
create function pg_temp.ao_done(p_session text) returns boolean language plpgsql as $$
declare v text;
begin
	for v_try in 1..500 loop
		if dblink_is_busy(p_session) = 0 then
			select r into v from dblink_get_result(p_session) as answered(r text);
			perform * from dblink_get_result(p_session) as answered(r text);
			if v is distinct from 'UPDATE 1' then raise exception '% ends one run: %', p_session, v; end if;
			return true;
		end if;
		if cardinality(pg_temp.ao_blocked_by(p_session)) > 0 then return false; end if;
		perform pg_sleep(0.02);
	end loop;
	return false;
end $$;
create function pg_temp.ao_is(p_ok boolean, p_what text) returns void language plpgsql as $$
begin
	if p_ok is not true then raise exception 'Runs that end at once: %', p_what; end if;
end $$;

do $$
begin
	perform dblink_exec('ao_press', 'begin');
	perform * from dblink('ao_press', 'select id from public.qorpera_surface_automations where id = ''14940000-0000-4000-8000-000000000050'' for update') as held(id uuid);
	perform pg_temp.ao_ends('ao_refused', 1, 'failed');
	perform pg_temp.ao_is(pg_temp.ao_waits('ao_refused', 'ao_press'), 'a refused check-in waits for the press that holds it');
	perform pg_temp.ao_ends('ao_well', 3, 'completed');
	perform pg_temp.ao_is(pg_temp.ao_done('ao_well'), 'a good run on the same login waits for neither');
	perform pg_sleep(1.2);
	perform dblink_exec('ao_press', 'commit');
	perform pg_temp.ao_is(pg_temp.ao_done('ao_refused'), 'then the refused one ends too');
end $$;
select pg_temp.ao_is(public.qorpera_login_last('14940000-0000-4000-8000-000000000020', false) = '2026-12-31T12:01:00Z'
	and public.qorpera_login_last('14940000-0000-4000-8000-000000000020', true) = '2026-12-31T12:03:00Z', 'and both are written down');
do $$
begin
	perform dblink_exec('ao_well', 'begin');
	perform dblink_exec('ao_well', 'update public.qorpera_wake_occurrences set status = ''completed'', finished_at = clock_timestamp()
		where run_id = ''14940000-0000-4000-8000-000000000204''');
	perform pg_temp.ao_ends('ao_refused', 2, 'failed');
	perform pg_temp.ao_is(pg_temp.ao_done('ao_refused'), 'a refusal does not wait for a good run that has yet to commit');
	perform dblink_exec('ao_well', 'commit');
end $$;
select pg_temp.ao_is(public.qorpera_login_last('14940000-0000-4000-8000-000000000020', false) = '2026-12-31T12:02:00Z'
	and public.qorpera_login_last('14940000-0000-4000-8000-000000000020', true) = '2026-12-31T12:04:00Z', 'and neither is lost');
do $$
begin
	perform dblink_exec('ao_well', 'begin');
	perform dblink_exec('ao_well', 'update public.qorpera_wake_occurrences set status = ''completed'', finished_at = clock_timestamp()
		where run_id = ''14940000-0000-4000-8000-000000000206''');
	perform pg_temp.ao_ends('ao_refused', 5, 'completed');
	perform pg_temp.ao_is(pg_temp.ao_done('ao_refused'), 'a good run does not wait for another good run that has yet to commit');
	perform dblink_exec('ao_well', 'commit');
end $$;
select pg_temp.ao_is(public.qorpera_login_last('14940000-0000-4000-8000-000000000020', true) = '2026-12-31T12:06:00Z',
	'and the later one counts, though it was written last');

select dblink_disconnect(name) from unnest(array['ao_press', 'ao_refused', 'ao_well']) as name;
set session_replication_role = replica;
delete from public.qorpera_login_outcomes where owner_user_id = '14940000-0000-4000-8000-000000000001';
delete from public.qorpera_wake_occurrences where profile_id = '14940000-0000-4000-8000-000000000010';
delete from public.qorpera_execution_run_events where run_id in (select id from public.qorpera_execution_runs where profile_id = '14940000-0000-4000-8000-000000000010');
delete from public.qorpera_execution_runs where profile_id = '14940000-0000-4000-8000-000000000010';
delete from public.qorpera_runner_jobs where profile_id = '14940000-0000-4000-8000-000000000010';
delete from public.qorpera_surface_automations where profile_id = '14940000-0000-4000-8000-000000000010';
delete from public.qorpera_cloud_routines where profile_id = '14940000-0000-4000-8000-000000000010';
delete from public.qorpera_execution_sponsor_versions where binding_id = '14940000-0000-4000-8000-000000000030';
delete from public.qorpera_execution_sponsor_bindings where profile_id = '14940000-0000-4000-8000-000000000010';
delete from public.qorpera_provider_connections where profile_id = '14940000-0000-4000-8000-000000000010';
delete from public.qorpera_member_notifications where profile_id = '14940000-0000-4000-8000-000000000010';
delete from public.qorpera_profiles where id = '14940000-0000-4000-8000-000000000010';
delete from auth.users where id = '14940000-0000-4000-8000-000000000001';
set session_replication_role = origin;
