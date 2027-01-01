do $$ declare v record; begin
	for v in select conrelid::regclass as t, conname from pg_constraint where contype = 'c' and conrelid::regclass::text in ('qorpera_cloud_routines', 'qorpera_cloud_routine_versions',
		'qorpera_surface_automations', 'qorpera_company_mail_outbox', 'qorpera_coding_session_turns', 'qorpera_wake_occurrences', 'qorpera_company_site_versions', 'qorpera_surface_changes',
		'qorpera_surface_sessions', 'qorpera_runner_jobs', 'qorpera_action_reviews', 'qorpera_surfaces') loop
		execute format('alter table %s drop constraint %I', v.t, v.conname); end loop; end $$;
\echo fixture
set session_replication_role = replica;
update public.qorpera_profiles set created_at = now() - interval '365 days' where id = '92400000-0000-4000-8000-000000000010';
create temp table base_run as select * from public.qorpera_execution_runs where id = pg_temp.cs_run();
create temp table base_job as select * from public.qorpera_runner_jobs where run_id = pg_temp.cs_run();
create temp table base_attempt as select * from public.qorpera_runner_assignments where run_id = pg_temp.cs_run();
create temp table routine as select gen_random_uuid() as id;
insert into public.qorpera_cloud_routines select (jsonb_populate_record(null::public.qorpera_cloud_routines, jsonb_build_object('id', routine.id, 'profile_id', '92400000-0000-4000-8000-000000000010',
	'environment_id', '92400000-0000-4000-8000-000000000020', 'current_version', 1, 'status', 'active', 'created_at', now(), 'updated_at', now(), 'provider_refusals', 0, 'client_routine_id', gen_random_uuid(),
	'created_by_user_id', '92400000-0000-4000-8000-000000000001', 'origin', 'member', 'authorization_failures', 0, 'expired_while_active', false))).* from routine;
insert into public.qorpera_cloud_routine_versions select (jsonb_populate_record(null::public.qorpera_cloud_routine_versions, jsonb_build_object('routine_id', routine.id, 'version', 1, 'client_version_id', gen_random_uuid(),
	'profile_id', '92400000-0000-4000-8000-000000000010', 'environment_id', '92400000-0000-4000-8000-000000000020', 'staff_agent_id', '92400000-0000-4000-8000-000000000030', 'title', 'Pulse', 'prompt', 'Look.',
	'triggers', '[]'::jsonb, 'effort', 'high', 'sponsor_binding_id', base_run.sponsor_binding_id, 'sponsor_version', 1, 'required_capability', 'agent_turn', 'job_type', 'agent_turn', 'publication_mode', 'automatic',
	'reviewer_staff_ids', '[]'::jsonb, 'content_sha256', repeat('a', 64), 'created_by_user_id', '92400000-0000-4000-8000-000000000001', 'created_at', now()))).* from routine, base_run;
insert into public.qorpera_surface_automations select (jsonb_populate_record(null::public.qorpera_surface_automations, jsonb_build_object('id', gen_random_uuid(), 'profile_id', '92400000-0000-4000-8000-000000000010',
	'key', 'cofounder-pulse', 'title', 'Co-Founder Pulse', 'enabled', true, 'routine_id', routine.id, 'owner_user_id', '92400000-0000-4000-8000-000000000001', 'created_at', now(), 'updated_at', now(),
	'next_run_at', now() + interval '1 hour', 'schedule_summary', 'Every hour', 'prompt', 'Look.', 'output_mode', 'silent_note', 'status', 'idle'))).* from routine;
create temp table many as select gen_random_uuid() as run_id, gen_random_uuid() as job_id, n, n % 5 = 0 as pulse,
	now() - (n * interval '12 minutes') as at, case when n <= 8 then now() else now() - (n * interval '12 minutes') + (3 + n % 20) * interval '1 minute' end as done,
	n <= 8 as works, n % 10 = 3 as private from generate_series(1, 43800) as n;
create temp table talks as select gen_random_uuid() as id, n, n % 5 = 0 as private from generate_series(1, 400) as n;
insert into public.qorpera_execution_runs select (jsonb_populate_record(null::public.qorpera_execution_runs, to_jsonb(base_run) || jsonb_build_object('id', many.run_id, 'job_id', many.job_id, 'source_kind', 'wake',
	'source_id', gen_random_uuid(), 'session_id', null, 'audience_kind', case when many.private then 'member_private' else 'company' end, 'audience_user_id', case when many.private then pg_temp.cs_user(2) end, 'created_at', many.at))).* from base_run, many;
insert into public.qorpera_shared_sessions select (jsonb_populate_record(null::public.qorpera_shared_sessions, to_jsonb(talk) || jsonb_build_object('id', talks.id, 'client_session_id', gen_random_uuid(), 'status', 'closed',
	'audience_kind', case when talks.private then 'member_private' else 'company' end, 'audience_user_id', case when talks.private then pg_temp.cs_user(2) end))).*
from public.qorpera_shared_sessions as talk join base_run on base_run.session_id = talk.id, talks;
insert into public.qorpera_runner_jobs select (jsonb_populate_record(null::public.qorpera_runner_jobs, to_jsonb(base_job) || jsonb_build_object('id', many.job_id, 'run_id', many.run_id, 'client_job_id', gen_random_uuid(),
	'client_lease_id', gen_random_uuid(), 'status', case when many.works then 'leased' else 'completed' end, 'result', case when not many.works then '{}'::jsonb end, 'started_at', many.at,
	'finished_at', case when not many.works then many.done end, 'created_at', many.at, 'queued_at', many.at, 'lease_expires_at', case when many.works then now() + interval '1 hour' end,
	'lease_token_sha256', case when many.works then repeat('3', 64) end, 'terminal_lease_token_sha256', case when not many.works then repeat('3', 64) end))).* from base_job, many;
insert into public.qorpera_runner_assignments select (jsonb_populate_record(null::public.qorpera_runner_assignments, to_jsonb(base_attempt) || jsonb_build_object('id', gen_random_uuid(), 'claim_id', gen_random_uuid(), 'run_id', many.run_id,
	'job_id', many.job_id, 'status', case when many.works then 'accepted' else 'completed' end, 'created_at', many.at, 'accepted_at', many.at, 'finished_at', case when not many.works then many.done end))).* from base_attempt, many;
create temp table seats as select gen_random_uuid() as id, 1 + n % 30 as surface, n, now() - (n * interval '90 minutes') as at, gen_random_uuid() as worker_id from generate_series(1, 5840) as n;
create index on seats(n); create index on many(run_id); analyze seats; analyze many;
insert into public.qorpera_wake_occurrences select (jsonb_populate_record(null::public.qorpera_wake_occurrences, jsonb_build_object('id', gen_random_uuid(), 'profile_id', '92400000-0000-4000-8000-000000000010',
	'environment_id', '92400000-0000-4000-8000-000000000020', 'routine_id', case when many.pulse then routine.id end, 'routine_version', case when many.pulse then 1 end, 'trigger_id', 't' || many.n, 'occurrence_key', 'k' || many.n,
	'scheduled_for', many.at, 'not_before', many.at, 'payload', '{}'::jsonb, 'status', 'completed', 'finished_at', many.done, 'run_id', many.run_id, 'created_at', many.at, 'wake_schema', 'qorpera.wake/v1',
	'wake_kind', case when many.pulse then 'routine' else 'agent' end, 'source_kind', case when many.pulse then 'schedule' else 'surface-session' end, 'source_id', (select id from seats where seats.n = 1 + many.n % 5840),
	'causal_agent_ids', '[]'::jsonb, 'time_zone', 'UTC', 'admission_scan_at', many.at, 'causal_hop_count', 0))).* from many, routine;
insert into public.qorpera_runtime_observations(run_id, attempt_id, phase, operation, observed_at, ingested_at, observation)
select many.run_id, gen_random_uuid(), 'start', case when step % 3 = 0 then 'message_composition' else 'company_read' end, many.at + step * (many.done - many.at) / 30, many.at + step * (many.done - many.at) / 30, '{}'
from many cross join generate_series(1, 30) as step where many.n <= 12000;
insert into public.qorpera_action_reviews(profile_id, run_id, call_id, staff_agent_id, tool_name, effect, argument_sha256, action, decision, built_in, reason, reviewer_model, created_at)
select '92400000-0000-4000-8000-000000000010', many.run_id, 'call-' || step, '92400000-0000-4000-8000-000000000030', case step when 1 then 'machine_run' when 2 then 'computer_browser' else 'calendar_create_event' end,
	'external', repeat('c', 64), '{}', 'allow', 'none', 'Reviewed.', 'reviewer', many.at from many cross join generate_series(1, 3) as step;
create temp table things as select gen_random_uuid() as id, gen_random_uuid() as site_id, gen_random_uuid() as version_id, n from generate_series(1, 30) as n;
insert into public.qorpera_company_sites(id, profile_id, environment_id, slug, title, source_path, current_version_id, is_public, created_by_staff_agent_id, published_at, published_by_staff_agent_id, created_at)
select site_id, '92400000-0000-4000-8000-000000000010', '92400000-0000-4000-8000-000000000020', 'site-' || n, 'Site ' || n, 'sites/' || n, version_id, true, '92400000-0000-4000-8000-000000000030', now() - interval '2 hours',
	'92400000-0000-4000-8000-000000000030', now() - interval '300 days' from things where n <= 12;
insert into public.qorpera_company_site_versions(id, site_id, state, run_id, call_id, staff_agent_id, first_publish, source_path, manifest_sha256, file_count, total_bytes, published_at)
select case when v = 1 then things.version_id else gen_random_uuid() end, things.site_id, case when v = 1 then 'live' else 'replaced' end, gen_random_uuid(), 'c' || v, '92400000-0000-4000-8000-000000000030', false, 'sites/x', repeat('a', 64), 1, 10,
	now() - v * interval '40 hours' from things cross join generate_series(1, 200) as v where things.n <= 12;
insert into public.qorpera_surfaces(id, profile_id, slug, title, surface_group, archetype, source_kind, surface_kind, site_id, repository_key)
select id, '92400000-0000-4000-8000-000000000010', 'thing-' || n, 'Thing ' || n, 'products', case when n <= 20 then 'live_build' else 'studio' end, case when n <= 20 then 'code_repo' else 'folder' end, 'custom', case when n <= 12 then site_id end,
	case when n <= 20 then 'surfaces/thing-' || n end from things;
insert into public.qorpera_surface_sessions select (jsonb_populate_record(null::public.qorpera_surface_sessions, jsonb_build_object('id', seats.id, 'profile_id', '92400000-0000-4000-8000-000000000010', 'surface_id', things.id,
	'title', 'Session ' || seats.n, 'prompt', 'Do it.', 'origin_kind', 'cofounder', 'state', case when seats.n between 2 and 9 then 'running' when seats.n <= 30 then 'ready' else 'completed' end, 'has_active_chat', false, 'created_at', seats.at, 'updated_at', seats.at, 'worker_id', seats.worker_id,
	'note_paths', '[]'::jsonb, 'retry_count', 0, 'waiting_on_usage_grace', false, 'is_internal', false, 'preview_base_change_ids', '[]'::jsonb, 'progress_steps', '[]'::jsonb, 'closed_for_repository_switch', false,
	'notify_on_ready', false, 'review_policy', 'none', 'pending_steer', false, 'verification_passed', false, 'claimed_paths', '[]'::jsonb, 'applies_directly', false, 'turn_member_initiated', false))).*
from seats join things on things.n = seats.surface;
insert into public.qorpera_surface_changes(id, profile_id, surface_id, session_id, seq, title, summary, kind, status, head_sha, published_at, resolved_at, approved_by_user_id, depends_on_change_ids, affected_paths,
	discarded_by_exploration, preview_base_change_ids, created_at)
select gen_random_uuid(), '92400000-0000-4000-8000-000000000010', things.id, seats.id, c, 'Change ' || c, 'What it does.', 'folder_patch', case when seats.n <= 30 then 'staged' else 'merged' end, md5(seats.id::text || c) || repeat('0', 8),
	case when seats.n > 30 then seats.at end, case when seats.n > 30 then seats.at end, '92400000-0000-4000-8000-000000000001', '{}', '{}', false, '{}', seats.at from seats join things on things.n = seats.surface cross join generate_series(1, 3) as c;
insert into public.qorpera_coding_session_turns select (jsonb_populate_record(null::public.qorpera_coding_session_turns, jsonb_build_object('worker_id', seats.worker_id, 'sequence', c, 'input_from', case when c = 1 then 'dispatch' else 'agent' end,
	'input_text', case when c > 1 then 'More.' end, 'created_at', seats.at, 'submitted_at', seats.at, 'submission_receipt_id', gen_random_uuid(), 'narrow', false, 'submission', jsonb_build_object('kind', 'finish', 'headSha',
	md5(seats.id::text || c) || repeat('0', 8), 'notice', 'Something better.')))).* from seats cross join generate_series(1, 3) as c;
insert into public.qorpera_company_mail_outbox select (jsonb_populate_record(null::public.qorpera_company_mail_outbox, jsonb_build_object('id', gen_random_uuid(), 'profile_id', '92400000-0000-4000-8000-000000000010',
	'environment_id', '92400000-0000-4000-8000-000000000020', 'mailbox_id', gen_random_uuid(), 'run_id', gen_random_uuid(), 'call_id', 'm' || n, 'staff_agent_id', '92400000-0000-4000-8000-000000000030', 'from_name', 'A',
	'from_address', 'a@example.test', 'recipients_to', '["b@example.test"]'::jsonb, 'recipients_cc', '[]'::jsonb, 'subject', 'Hello', 'body', 'Hello there.', 'status', 'sent', 'attempt_count', 1, 'created_at', now() - n * interval '1 hour',
	'settled_at', now() - n * interval '1 hour', 'attachments', '[]'::jsonb, 'attachment_bytes', 0, 'thread', 't' || n, 'route', 'qorpera', 'next_attempt_at', now()))).* from generate_series(1, 8000) as n;
insert into public.qorpera_phone_calls(profile_id, session_id, call_idempotency_key, agent_name, to_e164, to_display, purpose, instructions, status, provider_call_sid, connected_at, created_at)
select '92400000-0000-4000-8000-000000000010', talks.id, 'call-' || calls.n, 'Co-Founder', '+4512345678', '12 34 56 78', 'A price', 'Ask.', 'ended', 'CA' || md5(calls.n::text), now() - calls.n * interval '9 hours', now() - calls.n * interval '9 hours'
from generate_series(1, 900) as calls(n) join talks on talks.n = 1 + calls.n % 400;
insert into public.qorpera_member_email_drafts(interaction_id, session_id, user_id, secret_id, from_address, content, status, updated_at)
select gen_random_uuid(), talks.id, '92400000-0000-4000-8000-000000000001', gen_random_uuid(), 'owner@example.test', '{}', 'sent', now() - drafts.n * interval '9 hours'
from generate_series(1, 900) as drafts(n) join talks on talks.n = 1 + drafts.n % 400;

create temp table firms as select gen_random_uuid() as id, n from generate_series(1, :firms) as n;
create function pg_temp.others(p_table regclass, p_where text, p_ids text[], p_more jsonb default '{}') returns void language plpgsql as $$
declare v_names text; v_values text;
begin
	select string_agg(quote_ident(attname), ', ' order by attnum), string_agg(case
			when p_more ? attname then p_more ->> attname
			when attname = 'profile_id' then 'firms.id'
			when attname = any (p_ids) then format('md5(firms.id::text || item.%I::text)::uuid', attname)
			else format('item.%I', attname) end, ', ' order by attnum)
	into v_names, v_values from pg_attribute where attrelid = p_table and attnum > 0 and not attisdropped and attgenerated = '' and attidentity = '';
	execute format('insert into %s(%s) select %s from %s as item cross join firms where %s', p_table, v_names, v_values, p_table, p_where);
end $$;
create temp table newest as select many.run_id from many order by many.n limit :runs;
create index on newest(run_id);
analyze newest;
select pg_temp.others('public.qorpera_execution_runs', 'item.id in (select run_id from newest)', '{id,job_id}');
select pg_temp.others('public.qorpera_runner_jobs', 'item.run_id in (select run_id from newest)', '{id,run_id,client_job_id,client_lease_id}');
select pg_temp.others('public.qorpera_runner_assignments', 'item.run_id in (select run_id from newest)', '{id,run_id,job_id,claim_id}');
select pg_temp.others('public.qorpera_wake_occurrences', 'item.run_id in (select run_id from newest)', '{id,run_id,routine_id,source_id}');
select pg_temp.others('public.qorpera_runtime_observations', 'item.run_id in (select run_id from newest)', '{run_id,attempt_id}');
select pg_temp.others('public.qorpera_action_reviews', 'item.run_id in (select run_id from newest)', '{id,run_id}');
select pg_temp.others('public.qorpera_surfaces', 'item.sort_order is not null', '{id,site_id}');
select pg_temp.others('public.qorpera_company_sites', 'item.slug like ''site-%''', '{id,current_version_id}', '{"slug":"item.slug || ''-'' || firms.n"}');
select pg_temp.others('public.qorpera_company_site_versions', 'item.published_at > now() - interval ''60 days''', '{id,site_id}');
select pg_temp.others('public.qorpera_surface_sessions', 'item.created_at > now() - interval ''90 days''', '{id,surface_id,worker_id}');
select pg_temp.others('public.qorpera_surface_changes', 'item.created_at > now() - interval ''90 days''', '{id,surface_id,session_id}');
select pg_temp.others('public.qorpera_coding_session_turns', 'item.created_at > now() - interval ''90 days''', '{worker_id,submission_receipt_id}');
select pg_temp.others('public.qorpera_company_mail_outbox', 'item.created_at > now() - interval ''60 days''', '{id,run_id,mailbox_id}', '{"thread":"item.thread || ''-'' || firms.n"}');
select pg_temp.others('public.qorpera_shared_sessions', 'item.id is not null', '{id,client_session_id}');
select pg_temp.others('public.qorpera_phone_calls', 'item.call_idempotency_key like ''call-%''', '{call_id,session_id}', '{"provider_call_sid":"''CA'' || md5(firms.n || item.provider_call_sid)"}');
select pg_temp.others('public.qorpera_member_email_drafts', 'item.status = ''sent''', '{interaction_id,session_id}');
commit;
analyze;
