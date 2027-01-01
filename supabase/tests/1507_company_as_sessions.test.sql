-- @fixture 924_folder_runtime_base.test.sql until "-- The checks start here"

create function pg_temp.cs_company() returns uuid language sql as $$ select '92400000-0000-4000-8000-000000000010'::uuid $$;
create function pg_temp.cs_user(p_number integer) returns uuid language sql as $$
	select ('92400000-0000-4000-8000-00000000000' || p_number)::uuid
$$;
create function pg_temp.cs(p_user integer default 1) returns jsonb language plpgsql as $$
declare v jsonb;
begin
	perform pg_temp.base_claims('authenticated', pg_temp.cs_user(p_user));
	set local role authenticated;
	v := public.qorpera_read_company_sessions(pg_temp.cs_company());
	reset role;
	perform pg_temp.base_claims('service_role');
	return v;
end $$;
create function pg_temp.cs_is(p_got jsonb, p_wanted jsonb, p_what text) returns void language plpgsql as $$
begin
	if p_got is distinct from p_wanted then raise exception '%: got %, wanted %', p_what, p_got, p_wanted; end if;
end $$;
create function pg_temp.cs_has(p_got jsonb, p_wanted jsonb, p_what text) returns void language plpgsql as $$
begin
	if (p_got @> p_wanted) is not true then raise exception '%: got %, wanted %', p_what, p_got, p_wanted; end if;
end $$;
create function pg_temp.cs_surface(p_slug text, p_archetype text, p_source text, p_kind text default 'custom') returns uuid language sql as $$
	insert into public.qorpera_surfaces(profile_id, slug, title, surface_group, archetype, source_kind, surface_kind)
	values (pg_temp.cs_company(), p_slug, initcap(p_slug), 'products', p_archetype, p_source, p_kind) returning id
$$;
create function pg_temp.cs_session(p_surface uuid, p_title text, p_state text, p_more jsonb default '{}') returns uuid language plpgsql as $$
declare v_id uuid := extensions.gen_random_uuid();
begin
	set local session_replication_role = replica;
	insert into public.qorpera_surface_sessions select (jsonb_populate_record(null::public.qorpera_surface_sessions, jsonb_build_object(
		'id', v_id, 'profile_id', pg_temp.cs_company(), 'surface_id', p_surface, 'title', p_title, 'prompt', p_title || '.',
		'origin_kind', 'cofounder', 'state', p_state, 'has_active_chat', false, 'created_at', clock_timestamp(), 'updated_at', clock_timestamp(),
		'note_paths', '[]'::jsonb, 'retry_count', 0, 'waiting_on_usage_grace', false, 'is_internal', false, 'preview_base_change_ids', '[]'::jsonb,
		'progress_steps', '[]'::jsonb, 'closed_for_repository_switch', false, 'notify_on_ready', false, 'review_policy', 'none',
		'pending_steer', false, 'verification_passed', false, 'claimed_paths', '[]'::jsonb, 'applies_directly', false,
		'turn_member_initiated', false) || p_more)).*;
	set local session_replication_role = origin;
	return v_id;
end $$;
create function pg_temp.cs_change(p_session uuid, p_seq integer, p_title text, p_status text, p_published timestamptz default null,
	p_approved integer default null) returns uuid language plpgsql as $$
declare v_id uuid := extensions.gen_random_uuid();
begin
	set local session_replication_role = replica;
	insert into public.qorpera_surface_changes(id, profile_id, surface_id, session_id, seq, title, summary, kind, status, published_at,
		resolved_at, approved_by_user_id, depends_on_change_ids, affected_paths, discarded_by_exploration, preview_base_change_ids)
	select v_id, session.profile_id, session.surface_id, session.id, p_seq, p_title, 'What ' || p_title || ' does.', 'folder_patch', p_status,
		p_published, p_published, case when p_approved is not null then pg_temp.cs_user(p_approved) end, '{}', '{}', false, '{}'
	from public.qorpera_surface_sessions as session where session.id = p_session;
	set local session_replication_role = origin;
	return v_id;
end $$;
create function pg_temp.cs_site(p_slug text, p_public boolean, p_published timestamptz) returns uuid language plpgsql as $$
declare v_site uuid := extensions.gen_random_uuid(); v_version uuid := extensions.gen_random_uuid();
begin
	set local session_replication_role = replica;
	insert into public.qorpera_company_sites(id, profile_id, environment_id, slug, title, source_path, current_version_id, is_public,
		created_by_staff_agent_id, published_at, published_by_staff_agent_id, created_at)
	values (v_site, pg_temp.cs_company(), '92400000-0000-4000-8000-000000000020', p_slug, initcap(p_slug), 'sites/' || p_slug, v_version, p_public,
		'92400000-0000-4000-8000-000000000030', p_published, '92400000-0000-4000-8000-000000000030', p_published);
	insert into public.qorpera_company_site_versions(id, site_id, state, run_id, call_id, staff_agent_id, first_publish, source_path,
		manifest_sha256, file_count, total_bytes, published_at)
	values (v_version, v_site, 'live', extensions.gen_random_uuid(), 'cs-' || p_slug, '92400000-0000-4000-8000-000000000030', true,
		'sites/' || p_slug, repeat('a', 64), 1, 10, p_published);
	set local session_replication_role = origin;
	return v_site;
end $$;
create function pg_temp.cs_end(p_run uuid) returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	update public.qorpera_runner_jobs set status = 'completed', result = '{}', finished_at = clock_timestamp(),
		terminal_lease_token_sha256 = lease_token_sha256, lease_token_sha256 = null, lease_expires_at = null where run_id = p_run;
	update public.qorpera_runner_assignments set status = 'completed', finished_at = clock_timestamp() where run_id = p_run;
	set local session_replication_role = origin;
end $$;
create function pg_temp.cs_worked(p_run uuid, p_from interval, p_to interval) returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	update public.qorpera_runner_assignments set accepted_at = statement_timestamp() - p_from, finished_at = statement_timestamp() - p_to,
		created_at = statement_timestamp() - p_from where run_id = p_run;
	update public.qorpera_runner_jobs set finished_at = statement_timestamp() - p_to, started_at = statement_timestamp() - p_from where run_id = p_run;
	update public.qorpera_execution_runs set created_at = statement_timestamp() - p_from where id = p_run;
	set local session_replication_role = origin;
	perform pg_temp.cs_sign(p_run, statement_timestamp() - p_to - interval '5 minutes');
end $$;
create function pg_temp.cs_sign(p_run uuid, p_at timestamptz) returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	insert into public.qorpera_runtime_observations(run_id, attempt_id, phase, operation, observed_at, ingested_at, observation)
	values (p_run, extensions.gen_random_uuid(), 'start', 'company_read', p_at, p_at, '{}');
	set local session_replication_role = origin;
end $$;
create function pg_temp.cs_job(p_session uuid, p_job jsonb, p_sign interval default interval '1 minute') returns uuid language plpgsql as $$
declare v_run uuid := extensions.gen_random_uuid(); v_job uuid := extensions.gen_random_uuid(); v_base uuid := (current_setting('qorpera_test.base_binding')::jsonb ->> 'runId')::uuid;
begin
	set local session_replication_role = replica;
	insert into public.qorpera_execution_runs select (jsonb_populate_record(run, jsonb_build_object('id', v_run, 'job_id', v_job, 'source_kind', 'wake',
		'source_id', extensions.gen_random_uuid(), 'session_id', null, 'audience_kind', 'company', 'audience_user_id', null, 'created_at', statement_timestamp() - interval '5 minutes'))).*
	from public.qorpera_execution_runs as run where run.id = v_base;
	insert into public.qorpera_runner_jobs select (jsonb_populate_record(job, jsonb_build_object('id', v_job, 'run_id', v_run, 'client_job_id', extensions.gen_random_uuid(),
		'client_lease_id', extensions.gen_random_uuid(), 'started_at', statement_timestamp() - interval '5 minutes', 'lease_expires_at', clock_timestamp() + interval '2 minutes') || p_job)).*
	from public.qorpera_runner_jobs as job where job.run_id = v_base;
	insert into public.qorpera_wake_occurrences select (jsonb_populate_record(null::public.qorpera_wake_occurrences, jsonb_build_object('id', extensions.gen_random_uuid(),
		'profile_id', pg_temp.cs_company(), 'environment_id', '92400000-0000-4000-8000-000000000020', 'trigger_id', 'cs-' || v_run, 'occurrence_key', 'cs-' || v_run,
		'scheduled_for', now(), 'not_before', now(), 'payload', '{}'::jsonb, 'status', 'materialized', 'run_id', v_run, 'created_at', now(), 'wake_schema', 'qorpera.wake/v1',
		'wake_kind', 'agent', 'source_kind', 'surface-session', 'source_id', p_session, 'causal_agent_ids', '[]'::jsonb, 'time_zone', 'UTC', 'admission_scan_at', now(),
		'causal_hop_count', 0))).*;
	set local session_replication_role = origin;
	if p_sign is not null then perform pg_temp.cs_sign(v_run, statement_timestamp() - p_sign); end if;
	return v_run;
end $$;
create function pg_temp.cs_run() returns uuid language sql as $$
	select (current_setting('qorpera_test.base_binding')::jsonb ->> 'runId')::uuid
$$;

insert into public.qorpera_site_settings(id, enabled, public_enabled, hosts_domain, hosts_enabled) values (true, true, true, 'qorpera.com', true)
on conflict (id) do update set enabled = true, public_enabled = true, hosts_domain = 'qorpera.com', hosts_enabled = true;

savepoint the_checks;

do $$
declare v_role text; v_function text;
begin
	foreach v_role in array array['anon', 'service_role', 'qorpera_secret_broker'] loop
		perform pg_temp.base_assert(not has_function_privilege(v_role, 'public.qorpera_read_company_sessions(uuid)', 'execute'), v_role || ' reads no company');
	end loop;
	foreach v_function in array array['qorpera_company_work_now(uuid,uuid,timestamptz)', 'qorpera_company_needs(uuid,uuid,timestamptz)',
		'qorpera_company_work_spans(uuid,timestamptz,timestamptz)', 'qorpera_company_check_in(uuid)', 'qorpera_company_made(uuid,timestamptz)',
		'qorpera_change_undone(public.qorpera_surface_changes)', 'qorpera_company_day(uuid,uuid,timestamptz,timestamptz)', 'qorpera_company_acts_outside(uuid,uuid,timestamptz,timestamptz)',
		'qorpera_site_row_seen(public.qorpera_company_sites)', 'qorpera_run_waits_for(uuid)', 'qorpera_site_seen_outside(uuid)'] loop
		perform pg_temp.base_assert(not has_function_privilege('authenticated', 'public.' || v_function, 'execute'), 'no member calls a part: ' || v_function);
	end loop;
	perform pg_temp.base_assert(not has_table_privilege('authenticated', 'public.qorpera_site_turns', 'select'), 'nor reads when a site turned');
	perform pg_temp.base_claims('authenticated', pg_temp.cs_user(5));
	perform pg_temp.base_error(format('select public.qorpera_read_company_sessions(%L)', pg_temp.cs_company()), '42501');
	perform pg_temp.base_claims('service_role');
	perform pg_temp.base_error(format('select public.qorpera_read_company_sessions(%L)', pg_temp.cs_company()), '42501');
end $$;

do $$
declare v jsonb := pg_temp.cs(); v_run uuid := pg_temp.cs_run();
begin
	perform pg_temp.cs_has(v, '{"schema":"qorpera.company-sessions/v1","aim":null,"waiting":[],"still":null,"places":null,"plans":0,"made":[]}', 'a company with one run');
	perform pg_temp.cs_is(to_jsonb(jsonb_array_length(v -> 'working')), '1', 'one is at work');
	perform pg_temp.cs_has(v #> '{working,0}', jsonb_build_object('id', v_run, 'kind', 'agent', 'staffAgentId', '92400000-0000-4000-8000-000000000030',
		'reason', 'message', 'askedBy', pg_temp.cs_user(1), 'doing', null, 'waits', null), 'it answers the owner');
	perform pg_temp.base_assert((v #>> '{working,0,signAt}')::timestamptz > now() - interval '1 minute'
		and v #>> '{working,0,conversationId}' is not null, 'with its last sign and its conversation: ' || v::text);
	perform pg_temp.cs_has(pg_temp.cs(3) -> 'working', jsonb_build_array(jsonb_build_object('id', v_run)), 'a viewer sees the same');
	perform pg_temp.base_public_send(current_setting('qorpera_test.base_binding')::jsonb, 'progress', 'cs-ack');
	perform pg_temp.cs_is(pg_temp.cs() #> '{working,0,doing}', '"A material result or acknowledgement."', 'it says what it does in its own words');
end $$;

savepoint private_talk;
set local session_replication_role = replica;
update public.qorpera_execution_runs set audience_kind = 'member_private', audience_user_id = pg_temp.cs_user(1) where id = pg_temp.cs_run();
set local session_replication_role = origin;
select pg_temp.cs_is(to_jsonb(jsonb_array_length(pg_temp.cs(1) -> 'working')), '1', 'a private talk is shown to its member');
select pg_temp.cs_has(pg_temp.cs(1), '{"workingElsewhere":0}', 'to whom it is no secret');
do $$
declare v jsonb := pg_temp.cs(2);
begin
	perform pg_temp.cs_is(v -> 'working', '[]', 'nobody else sees it');
	perform pg_temp.cs_has(v, '{"workingElsewhere":1,"waiting":[],"still":null}', 'but is told that one is at work, so the company does not stand still');
	perform pg_temp.base_assert(position(pg_temp.cs_run()::text in v::text) = 0 and not v::text like '%null, null, null%', 'without a word of whose or what: ' || v::text);
	perform pg_temp.cs_is(v #> '{day,atWorkSeconds}', pg_temp.cs(1) #> '{day,atWorkSeconds}', 'and its hours count for both');
end $$;
rollback to savepoint private_talk;

savepoint lost_lease;
set local session_replication_role = replica;
update public.qorpera_runner_jobs set lease_expires_at = clock_timestamp() - interval '9 minutes' where run_id = pg_temp.cs_run();
set local session_replication_role = origin;
do $$
declare v jsonb := pg_temp.cs();
begin
	perform pg_temp.cs_is(v -> 'working', '[]', 'nobody is at work');
	perform pg_temp.cs_has(v #> '{waiting,0}', '{"waits":{"for":"sign"},"doing":null,"startedAt":null}', 'the one without a sign is told apart');
	perform pg_temp.base_assert(v #>> '{waiting,0,signAt}' is not null, 'with its last sign: ' || v::text);
	perform pg_temp.base_assert(v -> 'still' <> 'null', 'and the company stands still: ' || v::text);
end $$;
rollback to savepoint lost_lease;

savepoint quiet;
create function pg_temp.cs_silent(p_age interval) returns void language plpgsql as $$
begin
	delete from public.qorpera_runtime_observations where run_id = pg_temp.cs_run();
	set local session_replication_role = replica;
	update public.qorpera_runner_jobs set started_at = statement_timestamp() - p_age, lease_expires_at = clock_timestamp() + interval '2 minutes'
	where run_id = pg_temp.cs_run();
	update public.qorpera_runner_assignments set created_at = statement_timestamp() - p_age, accepted_at = statement_timestamp() - p_age
	where run_id = pg_temp.cs_run();
	update public.qorpera_execution_runs set created_at = statement_timestamp() - p_age where id = pg_temp.cs_run();
	update public.qorpera_profiles set created_at = statement_timestamp() - interval '9 days' where id = pg_temp.cs_company();
	set local session_replication_role = origin;
end $$;
do $$
declare v jsonb; v_since timestamptz; v_ask uuid;
begin
	perform pg_temp.cs_silent('8 minutes');
	v := pg_temp.cs();
	perform pg_temp.cs_is(to_jsonb(jsonb_array_length(v -> 'working')), '1', 'eight minutes without a sign is still work');
	perform pg_temp.base_assert((v #>> '{working,0,signAt}')::timestamptz < now() - interval '7 minutes', 'and the sign''s age is told: ' || v::text);
	perform pg_temp.cs_silent('40 minutes');
	v := pg_temp.cs();
	perform pg_temp.cs_is(v -> 'working', '[]', 'after forty it is not at work, whatever its lease says');
	perform pg_temp.cs_is(v #> '{waiting,0,waits}', '{"for":"sign"}', 'it gives no sign');
	perform pg_temp.cs_has(v -> 'still', '{"why":"no_sign","worked":true}', 'and the company stands still for that');
	perform pg_temp.base_assert((v #>> '{still,since}')::timestamptz between now() - interval '41 minutes' and now() - interval '39 minutes',
		'since its last sign: ' || v::text);
	perform pg_temp.base_assert((v #>> '{day,atWorkSeconds}')::integer < 60, 'its silence is no work: ' || v::text);

	perform pg_temp.cs_silent('6 hours');
	perform pg_temp.cs_sign(pg_temp.cs_run(), statement_timestamp() - interval '5 hours 50 minutes');
	v := pg_temp.cs();
	v_since := (v #>> '{still,since}')::timestamptz;
	perform pg_temp.cs_is(v #> '{day,atWorkSeconds}', '600', 'ten minutes of work, then it hung');
	perform pg_temp.cs_end(pg_temp.cs_run());
	perform pg_temp.cs_sign(pg_temp.cs_run(), clock_timestamp());
	v := pg_temp.cs();
	perform pg_temp.cs_is(v #> '{day,atWorkSeconds}', '600', 'somebody stopping it does not turn its silence into work');
	perform pg_temp.base_assert(abs(extract(epoch from (v #>> '{still,since}')::timestamptz - v_since)) < 2, 'nor does the standstill begin anew: ' || v::text);

	set local session_replication_role = replica;
	update public.qorpera_profiles set created_at = now() - interval '200 days' where id = pg_temp.cs_company();
	set local session_replication_role = origin;
	perform pg_temp.cs_worked(pg_temp.cs_run(), interval '41 days', interval '40 days 23 hours');
	v := pg_temp.cs();
	perform pg_temp.cs_has(v -> 'still', '{"worked":true}', 'a company that stopped long ago has worked');
	perform pg_temp.base_assert((v #>> '{still,since}')::timestamptz between now() - interval '40 days 23 hours 1 minute' and now() - interval '40 days 22 hours 59 minutes'
		and v #>> '{still,why}' <> 'new', 'and has stood still since then: ' || v::text);
	v_ask := pg_temp.cs_job(extensions.gen_random_uuid(), jsonb_build_object('lease_expires_at', null, 'finished_at', now() - interval '1 minute'));
	set local session_replication_role = replica;
	insert into public.qorpera_runner_assignments select (jsonb_populate_record(attempt, jsonb_build_object('id', extensions.gen_random_uuid(), 'claim_id', extensions.gen_random_uuid(),
		'run_id', v_ask, 'job_id', job.id, 'created_at', now() - interval '5 minutes', 'accepted_at', now() - interval '5 minutes', 'finished_at', now() - interval '1 minute'))).*
	from public.qorpera_runner_assignments as attempt, public.qorpera_runner_jobs as job where attempt.run_id = pg_temp.cs_run() and job.run_id = v_ask;
	update public.qorpera_wake_occurrences set source_kind = 'light-ask' where run_id = v_ask;
	set local session_replication_role = origin;
	perform pg_temp.cs_is(pg_temp.cs() -> 'still', v -> 'still', 'a small question to an agent in between is no work of the company, and hides none');
end $$;
rollback to savepoint quiet;

savepoint sessions;
do $$
declare v_page uuid := pg_temp.cs_surface('booking', 'live_build', 'code_repo'); v_mine uuid; v_build uuid; v_dead uuid; v_wake uuid := extensions.gen_random_uuid(); v jsonb; v_row jsonb;
begin
	v_build := pg_temp.cs_session(v_page, 'Booking page', 'running', jsonb_build_object('lease_expires_at', clock_timestamp() + interval '5 minutes',
		'progress_steps', '[{"id":"a","label":"Read the page","status":"done"},{"id":"b","label":"Fix the button","status":"in_progress"}]'::jsonb));
	perform pg_temp.cs_session(v_page, 'A stranger tries it', 'running', jsonb_build_object('lease_expires_at', clock_timestamp() + interval '5 minutes',
		'is_internal', true, 'tries_session_id', v_build, 'current_activity', 'Step 3: picks a time'));
	perform pg_temp.cs_session(v_page, 'Silent reconcile: x', 'reconciling_running', jsonb_build_object('lease_expires_at', clock_timestamp() + interval '5 minutes',
		'is_internal', true));
	v_mine := pg_temp.cs_session(v_page, 'Flyer', 'queued', jsonb_build_object('origin_kind', 'member', 'turn_member_initiated', true,
		'created_by_user_id', pg_temp.cs_user(2), 'turn_requested_by_user_id', pg_temp.cs_user(2)));
	perform pg_temp.cs_session(v_page, 'Prices', 'queued', jsonb_build_object('waiting_on_usage_user_id', pg_temp.cs_user(1),
		'waiting_on_usage_until', '2999-01-01T00:00:00Z'));
	v_dead := pg_temp.cs_session(v_page, 'Map', 'running', jsonb_build_object('lease_expires_at', clock_timestamp() - interval '20 minutes'));
	v := pg_temp.cs();
	perform pg_temp.cs_is(to_jsonb(jsonb_array_length(v -> 'working')), '1', 'a session that was only sent off is not at work: ' || (v -> 'working')::text);
	select item into v_row from jsonb_array_elements(v -> 'waiting') as item where item ->> 'id' = v_build::text;
	perform pg_temp.cs_has(v_row, '{"waits":{"for":"start"},"startedAt":null,"doing":null}', 'it waits to start');
	perform pg_temp.cs_job(v_build, '{"status":"queued","started_at":null,"lease_expires_at":null,"runner_id":null,"client_lease_id":null,"lease_token_sha256":null,"queued_at":"2026-12-31T00:00:00Z"}', null);
	select item into v_row from jsonb_array_elements(pg_temp.cs() -> 'waiting') as item where item ->> 'id' = v_build::text;
	perform pg_temp.cs_has(v_row, '{"waits":{"for":"start"}}', 'also while its run stands in line');
	set local session_replication_role = replica;
	update public.qorpera_surface_sessions set lease_expires_at = clock_timestamp() - interval '1 minute' where id = v_build;
	set local session_replication_role = origin;
	select item into v_row from jsonb_array_elements(pg_temp.cs() -> 'waiting') as item where item ->> 'id' = v_build::text;
	perform pg_temp.cs_has(v_row, '{"waits":{"for":"start"}}', 'however long that takes: it never said it was at work');
	perform pg_temp.cs_job(session.id, '{}') from public.qorpera_surface_sessions as session where session.surface_id = v_page and session.state in ('running', 'reconciling_running')
		and session.title <> 'Map';
	v := pg_temp.cs();
	perform pg_temp.cs_is(to_jsonb(jsonb_array_length(v -> 'working')), '4', 'the agent, the builder, the stranger and the one who puts it together: ' || (v -> 'working')::text);
	select item into v_row from jsonb_array_elements(v -> 'working') as item where item ->> 'id' = v_build::text;
	perform pg_temp.cs_has(v_row, jsonb_build_object('kind', 'session', 'title', 'Booking page', 'doing', 'Fix the button', 'surfaceSlug', 'booking',
		'sessionId', v_build, 'askedBy', null), 'the step in progress is what it does');
	select item into v_row from jsonb_array_elements(v -> 'working') as item where item ->> 'kind' = 'stranger';
	perform pg_temp.cs_has(v_row, jsonb_build_object('title', null, 'about', 'Booking page', 'doing', 'Step 3: picks a time', 'sessionId', v_build),
		'a stranger leads to what it tries');
	select item into v_row from jsonb_array_elements(v -> 'working') as item where item ->> 'kind' = 'merge';
	perform pg_temp.cs_has(v_row, '{"title":null,"surfaceTitle":"Booking","sessionId":null}', 'the platform''s own words are not shown');
	perform pg_temp.cs_is(to_jsonb(jsonb_array_length(v -> 'waiting')), '3', 'three do not work: ' || (v -> 'waiting')::text);
	select item into v_row from jsonb_array_elements(v -> 'waiting') as item where item ->> 'id' = v_mine::text;
	perform pg_temp.cs_has(v_row, jsonb_build_object('askedBy', pg_temp.cs_user(2), 'waits', '{"for":"start"}'::jsonb), 'the member''s own waits to start');
	select item into v_row from jsonb_array_elements(v -> 'waiting') as item where item ->> 'title' = 'Prices';
	perform pg_temp.cs_has(v_row -> 'waits', jsonb_build_object('for', 'usage', 'userId', pg_temp.cs_user(1)), 'one waits for a login');
	select item into v_row from jsonb_array_elements(v -> 'waiting') as item where item ->> 'id' = v_dead::text;
	perform pg_temp.cs_is(v_row -> 'waits', '{"for":"sign"}', 'one that lost its lease is not at work');
	set local session_replication_role = replica;
	insert into public.qorpera_wake_occurrences select (jsonb_populate_record(wake, jsonb_build_object('id', v_wake, 'run_id', null, 'status', 'queued',
		'occurrence_key', 'cs-queued', 'trigger_id', 'cs-queued', 'source_id', v_dead))).* from public.qorpera_wake_occurrences as wake where wake.source_kind = 'surface-session' limit 1;
	update public.qorpera_surface_sessions set wake_id = v_wake where id = v_dead;
	set local session_replication_role = origin;
	select item into v_row from jsonb_array_elements(pg_temp.cs() -> 'waiting') as item where item ->> 'id' = v_dead::text;
	perform pg_temp.cs_is(v_row -> 'waits', '{"for":"start"}', 'unless its next run is on its way');
	perform pg_temp.cs_has(v #> '{made}', '[]', 'nothing is made yet');
	perform pg_temp.cs_is(v -> 'made', '[]', 'an empty interface is not something it has made');
end $$;
rollback to savepoint sessions;

savepoint needs;
do $$
declare v_page uuid := pg_temp.cs_surface('booking', 'live_build', 'code_repo'); v_note uuid := pg_temp.cs_surface('notes', 'studio', 'folder');
	v_ask uuid; v_done uuid; v_two uuid; v_held uuid; v_broke uuid; v jsonb; v_kinds jsonb;
begin
	v_ask := pg_temp.cs_session(v_page, 'First ad', 'needs_input', '{"question":{"text":"May I show the prices?","options":["Yes","No"]}}');
	v_done := pg_temp.cs_session(v_page, 'Booking page', 'ready');
	perform pg_temp.cs_change(v_done, 1, 'A calendar', 'staged');
	v_two := pg_temp.cs_session(v_note, 'Price list', 'ready');
	perform pg_temp.cs_change(v_two, 1, 'Prices', 'staged');
	perform pg_temp.cs_change(v_two, 2, 'Weekends', 'staged');
	perform pg_temp.cs_change(pg_temp.cs_session(v_note, 'Told apart', 'ready', '{"review_policy":"critic"}'), 1, 'Not checked', 'staged');
	v_held := pg_temp.cs_session(v_note, 'Held back', 'ready', '{"applies_directly":true}');
	perform pg_temp.cs_change(v_held, 1, 'Direct', 'staged');
	perform pg_temp.cs_change(pg_temp.cs_session(v_note, 'Approved', 'ready'), 1, 'Merged', 'merged');
	v_broke := pg_temp.cs_session(v_page, 'Map', 'failed', jsonb_build_object('origin_kind', 'member', 'turn_member_initiated', true,
		'created_by_user_id', pg_temp.cs_user(2), 'turn_requested_by_user_id', pg_temp.cs_user(2)));
	update public.qorpera_surfaces set unpublished_change_count = 2 where id = v_page;
	v := pg_temp.cs() -> 'needs';
	select jsonb_object_agg(item ->> 'kind' || ' ' || (item ->> 'title'), jsonb_build_array(item -> 'what', item -> 'count', item -> 'sessionId'))
	into v_kinds from jsonb_array_elements(v) as item;
	perform pg_temp.cs_is(v_kinds, jsonb_build_object(
		'question First ad', jsonb_build_array('May I show the prices?', 1, v_ask),
		'changes Booking page', jsonb_build_array('A calendar', 1, v_done),
		'changes Price list', jsonb_build_array(null, 2, v_two),
		'changes Held back', jsonb_build_array('Direct', 1, v_held),
		'publish Booking', jsonb_build_array(null, 2, null)), 'a question, two finished pieces, one that the platform holds although work lands directly there, and a page to publish');
	perform pg_temp.cs_has(pg_temp.cs(2) -> 'needs', jsonb_build_array(jsonb_build_object('kind', 'failed', 'sessionId', v_broke)),
		'the member who asked is told that it broke');
	perform pg_temp.cs_change(v_broke, 1, 'A first page', 'staged');
	perform pg_temp.cs_change(v_broke, 2, 'Shorter page', 'staged');
	perform pg_temp.cs_has(pg_temp.cs(2) -> 'needs', jsonb_build_array(jsonb_build_object('kind', 'failed', 'sessionId', v_broke, 'what', 'Shorter page', 'count', 2)),
		'and is told with the newest of what it made, and how many');
	perform pg_temp.cs_is(pg_temp.cs(3) -> 'needs', '[]', 'nothing waits for a viewer');
	update public.qorpera_surfaces set applies_directly = true where id = v_page;
	perform pg_temp.base_assert(not pg_temp.cs() -> 'needs' @> '[{"kind":"publish"}]', 'what is applied directly goes live by itself');
	update public.qorpera_surfaces set publish_target = 'github_push' where id = v_page;
	perform pg_temp.cs_has(pg_temp.cs() -> 'needs', '[{"kind":"publish","surfaceSlug":"booking","count":2}]', 'but not on a host of its own, where somebody has to publish it');
	update public.qorpera_surfaces set applies_directly = false, publish_target = 'qorpera_edge' where id = v_page;
	set local session_replication_role = replica;
	update public.qorpera_surface_sessions set origin_kind = 'member', turn_member_initiated = true, created_by_user_id = pg_temp.cs_user(2),
		turn_requested_by_user_id = pg_temp.cs_user(2) where id = v_ask;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(pg_temp.cs(2) -> 'needs' @> '[{"kind":"question"}]' and not pg_temp.cs(1) -> 'needs' @> '[{"kind":"question"}]',
		'a question to the member who asked is no question to another');
	set local session_replication_role = replica;
	update public.qorpera_surface_sessions set origin_kind = 'cofounder', turn_member_initiated = false, turn_requested_by_user_id = null where id = v_ask;
	set local session_replication_role = origin;
	perform pg_temp.cs_has(pg_temp.cs() -> 'made', '[{"slug":"booking","waiting":1},{"slug":"notes","waiting":2}]', 'each thing says how much of it waits, as the list does');
	declare v_choice uuid; v_one uuid; begin
		insert into public.qorpera_surface_explorations(profile_id, surface_id, title) values (pg_temp.cs_company(), v_note, 'Three looks') returning id into v_choice;
		foreach v_one in array array[pg_temp.cs_session(v_note, 'Look A', 'ready', jsonb_build_object('exploration_id', v_choice, 'applies_directly', true)),
			pg_temp.cs_session(v_note, 'Look B', 'ready', jsonb_build_object('exploration_id', v_choice, 'applies_directly', true)),
			pg_temp.cs_session(v_note, 'Look C', 'ready', jsonb_build_object('exploration_id', v_choice, 'applies_directly', true))] loop
			perform pg_temp.cs_change(v_one, 1, 'A look', 'staged');
		end loop;
		perform pg_temp.cs_has(pg_temp.cs() -> 'needs', '[{"kind":"choice","title":"Three looks","count":3,"surfaceSlug":"notes"}]', 'three versions are one choice');
		perform pg_temp.cs_has(pg_temp.cs() -> 'made', '[{"slug":"notes","waiting":3}]', 'and one thing that waits');
		update public.qorpera_surface_explorations set status = 'chosen', resolved_at = now() where id = v_choice;
		perform pg_temp.base_assert(not pg_temp.cs() -> 'needs' @> '[{"kind":"choice"}]', 'until one is chosen');
	end;
	update public.qorpera_surfaces set auto_publish = true where id = v_page;
	perform pg_temp.base_assert(not pg_temp.cs() -> 'needs' @> '[{"kind":"publish"}]', 'a page that publishes by itself asks nobody');
	update public.qorpera_surfaces set status = 'archived' where id = v_page;
	perform pg_temp.cs_is(to_jsonb(jsonb_array_length(pg_temp.cs() -> 'needs')), '2', 'nor does a deleted one');
end $$;
rollback to savepoint needs;

savepoint made;
do $$
declare v_site uuid := pg_temp.cs_site('wheelhouse', true, now() - interval '3 hours'); v_shut uuid := pg_temp.cs_site('quiet', false, now() - interval '2 days');
	v_loose uuid := pg_temp.cs_site('loose', true, now() - interval '5 days');
	v_web uuid := pg_temp.cs_surface('website', 'live_build', 'code_repo', 'website'); v_closed uuid := pg_temp.cs_surface('closed', 'live_build', 'code_repo');
	v_draft uuid := pg_temp.cs_surface('draft', 'live_build', 'code_repo'); v_doc uuid := pg_temp.cs_surface('plan', 'studio', 'folder', 'report');
	v_wait uuid := pg_temp.cs_surface('waits', 'live_build', 'code_repo'); v_ops uuid := pg_temp.cs_surface('inbox', 'ops', 'native_ops', 'inbox');
	v_session uuid; v jsonb; v_states jsonb;
begin
	update public.qorpera_surfaces set site_id = v_site where id = v_web;
	update public.qorpera_surfaces set site_id = v_shut where id = v_closed;
	v_session := pg_temp.cs_session(v_web, 'Front page', 'ready');
	perform pg_temp.cs_change(v_session, 1, 'Fixed prices', 'merged', now() - interval '20 minutes', 1);
	perform pg_temp.cs_change(pg_temp.cs_session(v_web, 'Footer', 'ready'), 1, 'A new footer', 'staged');
	perform pg_temp.cs_change(pg_temp.cs_session(v_draft, 'First try', 'completed'), 1, 'A draft', 'merged', now() - interval '1 hour');
	perform pg_temp.cs_change(pg_temp.cs_session(v_doc, 'The plan', 'completed'), 1, 'Three bets', 'merged', now() - interval '1 hour');
	perform pg_temp.cs_change(pg_temp.cs_session(v_wait, 'The shop', 'ready'), 1, 'A shop', 'staged');
	perform pg_temp.cs_change(pg_temp.cs_session(v_ops, 'Mail', 'ready'), 1, 'An answer', 'staged');
	perform pg_temp.cs_change(pg_temp.cs_session(pg_temp.cs_surface('thrown', 'studio', 'folder'), 'Thrown away', 'discarded'), 1, 'Nothing', 'discarded');
	v := pg_temp.cs() -> 'made';
	select jsonb_object_agg(item ->> 'slug', item -> 'state') into v_states from jsonb_array_elements(v) as item;
	perform pg_temp.cs_is(v_states, '{"website":"live","closed":"closed","draft":"draft","plan":"inside","waits":"waits","loose":"live"}', 'each thing''s state');
	select item into v from jsonb_array_elements(v) as item where item ->> 'slug' = 'website';
	perform pg_temp.cs_has(v, jsonb_build_object('waiting', 1, 'lastTitle', 'A new footer', 'site', jsonb_build_object('id', v_site, 'slug', 'wheelhouse')),
		'a live page says what waits beside it');
	perform pg_temp.base_assert((v ->> 'at')::timestamptz between now() - interval '21 minutes' and now() - interval '19 minutes',
		'and when a stranger last saw a change: ' || v::text);
	update public.qorpera_site_settings set public_enabled = false;
	perform pg_temp.base_assert(not pg_temp.cs() -> 'made' @> '[{"state":"live"}]', 'nothing is live while websites are closed to everybody');
	update public.qorpera_site_settings set public_enabled = true;
	set local session_replication_role = replica;
	update public.qorpera_company_sites set taken_down_at = now(), taken_down_reason = 'Reported' where id in (v_site, v_loose);
	set local session_replication_role = origin;
	perform pg_temp.base_assert(not pg_temp.cs() -> 'made' @> '[{"state":"live"}]', 'nor what was taken down');
end $$;
rollback to savepoint made;

savepoint day;
do $$
declare v_site uuid := pg_temp.cs_site('wheelhouse', true, now() - interval '30 days'); v_shut uuid := pg_temp.cs_site('quiet', false, now() - interval '30 days');
	v_web uuid := pg_temp.cs_surface('website', 'live_build', 'code_repo', 'website'); v_closed uuid := pg_temp.cs_surface('closed', 'live_build', 'code_repo');
	v_session uuid; v_direct uuid; v jsonb; v_second jsonb; v_proof uuid;
begin
	set local session_replication_role = replica;
	update public.qorpera_profiles set created_at = now() - interval '60 days' where id = pg_temp.cs_company();
	set local session_replication_role = origin;
	perform pg_temp.cs_end(pg_temp.cs_run());
	perform pg_temp.cs_worked(pg_temp.cs_run(), interval '26 hours', interval '22 hours');
	v_second := pg_temp.base_post(pg_temp.cs_user(1), '92400000-0000-4000-8000-000000000031', 'Look at the numbers.');
	perform pg_temp.base_materialize();
	v_second := pg_temp.base_start(null);
	perform pg_temp.cs_end((v_second ->> 'runId')::uuid);
	perform pg_temp.cs_worked((v_second ->> 'runId')::uuid, interval '23 hours', interval '21 hours');
	v := pg_temp.cs() -> 'day';
	perform pg_temp.cs_is(v -> 'seconds', '86400', 'a whole day');
	perform pg_temp.cs_is(v -> 'atWorkSeconds', '10800', 'two at once count once, and what was before the day does not');
	perform pg_temp.cs_has(v, '{"live":[],"strangerCan":[],"mailsSent":0}', 'nothing changed for anybody outside');
	perform pg_temp.base_assert((pg_temp.cs() #>> '{still,since}')::timestamptz between now() - interval '21 hours 1 minute' and now() - interval '20 hours 59 minutes',
		'it has stood still since the last one ended');

	update public.qorpera_surfaces set site_id = v_site where id = v_web;
	update public.qorpera_surfaces set site_id = v_shut where id = v_closed;
	v_session := pg_temp.cs_session(v_web, 'Front page', 'completed');
	perform pg_temp.cs_change(v_session, 1, 'Fixed prices', 'merged', now() - interval '3 hours', 1);
	perform pg_temp.cs_change(v_session, 2, 'Weekends', 'merged', now() - interval '2 hours', 1);
	perform pg_temp.cs_change(pg_temp.cs_session(v_web, 'Long ago', 'completed'), 1, 'Old', 'merged', now() - interval '30 hours', 1);
	perform pg_temp.cs_change(pg_temp.cs_session(v_closed, 'Behind the door', 'completed'), 1, 'Unseen', 'merged', now() - interval '1 hour', 1);
	v := pg_temp.cs() -> 'day';
	perform pg_temp.cs_is(to_jsonb(jsonb_array_length(v -> 'live')), '1', 'only what a stranger can see went live: ' || v::text);
	perform pg_temp.cs_has(v #> '{live,0}', jsonb_build_object('title', 'Website', 'surfaceSlug', 'website', 'changes', 2, 'what', '["Weekends","Fixed prices"]'::jsonb,
		'yesBy', pg_temp.cs_user(1), 'withoutYes', 0), 'with what it was and who said yes');

	insert into public.qorpera_to_prove(profile_id, number, place, says, shown_when, ended_as, ended_note, ended_at, ended_by_session_id)
	values (pg_temp.cs_company(), 1, 'ended', 'A stranger can see a price', 'A price is read', 'proven', 'Seen.', now() - interval '3 hours', v_session),
		(pg_temp.cs_company(), 2, 'ended', 'A stranger can pay', 'Paid', 'false', 'No.', now() - interval '3 hours', v_session),
		(pg_temp.cs_company(), 3, 'ended', 'A stranger can write', 'Written', 'proven', public.qorpera_to_prove_untried('Written.'), now() - interval '3 hours', v_session);
	perform pg_temp.cs_is(pg_temp.cs() #> '{day,strangerCan}', '["A stranger can see a price"]', 'what a stranger could do and did, in the version that is live');

	v_direct := pg_temp.cs_session(v_web, 'By itself', 'completed', '{"applies_directly":true}');
	update public.qorpera_surfaces set applies_directly = true where id = v_web;
	perform pg_temp.cs_change(v_direct, 1, 'A word', 'merged', now() - interval '1 hour', 1);
	perform pg_temp.cs_has(pg_temp.cs() #> '{day,live,0}', '{"changes":3,"withoutYes":1,"yesBy":null}', 'what went out without a yes says so');
end $$;
rollback to savepoint day;
do $$
declare v_site uuid := pg_temp.cs_site('wheelhouse', true, now() - interval '30 days'); v_web uuid := pg_temp.cs_surface('website', 'live_build', 'code_repo', 'website');
	v_session uuid; v_revision uuid := extensions.gen_random_uuid(); v jsonb;
begin
	set local session_replication_role = replica;
	update public.qorpera_profiles set created_at = now() - interval '60 days' where id = pg_temp.cs_company();
	update public.qorpera_surfaces set site_id = v_site, applies_directly = true, history_cursor_seq = 1 where id = v_web;
	v_session := pg_temp.cs_session(v_web, 'Prices', 'completed', '{"applies_directly":true}');
	perform pg_temp.cs_change(v_session, 1, 'New prices', 'merged', now() - interval '2 days', 1);
	insert into public.qorpera_surface_revisions(id, profile_id, surface_id, seq, title, source_kind, session_id, change_ids, main_before, main_after, created_at)
	values (v_revision, pg_temp.cs_company(), v_web, 1, 'New prices', 'code_repo', v_session, array(select change.id from public.qorpera_surface_changes as change where change.session_id = v_session), repeat('a', 40), repeat('b', 40), now() - interval '2 days');
	set local session_replication_role = replica;
	insert into public.qorpera_surface_jobs(profile_id, surface_id, kind, status, payload, requested_by_user_id, completed_at)
	values (pg_temp.cs_company(), v_web, 'restore_history', 'completed', jsonb_build_object('direction', 'back', 'fromSeq', 1, 'toSeq', 0, 'revisionId', v_revision), pg_temp.cs_user(2), now() - interval '3 hours');
	update public.qorpera_surfaces set history_cursor_seq = 0 where id = v_web;
	insert into public.qorpera_company_site_versions(site_id, state, run_id, call_id, staff_agent_id, first_publish, source_path, manifest_sha256, file_count, total_bytes, published_at)
	values (v_site, 'kept', extensions.gen_random_uuid(), 'undo', '92400000-0000-4000-8000-000000000030', false, 'sites/x', repeat('a', 64), 1, 10, now() - interval '179 minutes');
	set local session_replication_role = origin;
	v := pg_temp.cs() -> 'day';
	perform pg_temp.cs_has(v -> 'undone', jsonb_build_array(jsonb_build_object('title', 'Website', 'surfaceSlug', 'website', 'what', 'New prices', 'back', true, 'byUserId', pg_temp.cs_user(2))),
		'what was undone today is told, and who did it');
	perform pg_temp.cs_is(v -> 'live', '[]', 'the page it goes back to is nothing that went live');
	perform pg_temp.base_assert(not pg_temp.cs() -> 'made' @> '[{"slug":"website","lastTitle":"New prices"}]', 'and the thing does not show what was undone: ' || (pg_temp.cs() -> 'made')::text);
	set local session_replication_role = replica;
	update public.qorpera_surface_changes set published_at = now() - interval '5 hours' where session_id = v_session;
	insert into public.qorpera_to_prove(profile_id, number, place, says, shown_when, ended_as, ended_note, ended_at, ended_by_session_id)
	values (pg_temp.cs_company(), 1, 'ended', 'A stranger can see a price', 'A price is read', 'proven', 'Seen.', now() - interval '5 hours', v_session);
	set local session_replication_role = origin;
	v := pg_temp.cs() -> 'day';
	perform pg_temp.cs_has(v, '{"live":[{"title":"Website","changes":1}],"undone":[{"title":"Website","back":true}]}', 'it went live today and was undone today: both');
	perform pg_temp.cs_is(v -> 'strangerCan', '[]', 'and no stranger can do it any more');
	set local session_replication_role = replica;
	insert into public.qorpera_surface_jobs(profile_id, surface_id, kind, status, payload, requested_by_user_id, completed_at)
	values (pg_temp.cs_company(), v_web, 'restore_history', 'completed', jsonb_build_object('direction', 'forward', 'fromSeq', 0, 'toSeq', 1, 'revisionId', v_revision), pg_temp.cs_user(1), now() - interval '1 hour'),
		(pg_temp.cs_company(), v_web, 'restore_history', 'completed', jsonb_build_object('direction', 'forward', 'revisionId', v_revision), pg_temp.cs_user(1), now() - interval '170 minutes'),
		(pg_temp.cs_company(), v_web, 'restore_history', 'completed', jsonb_build_object('direction', 'back', 'revisionId', v_revision), pg_temp.cs_user(1), now() - interval '160 minutes'),
		(pg_temp.cs_company(), v_web, 'restore_history', 'completed', jsonb_build_object('direction', 'back', 'revisionId', v_revision), pg_temp.cs_user(1), now() - interval '50 minutes'),
		(pg_temp.cs_company(), v_web, 'restore_history', 'completed', jsonb_build_object('direction', 'forward', 'revisionId', v_revision), pg_temp.cs_user(1), now() - interval '45 minutes'),
		(pg_temp.cs_company(), v_web, 'restore_history', 'failed', jsonb_build_object('direction', 'back', 'revisionId', v_revision), pg_temp.cs_user(1), now() - interval '30 minutes');
	update public.qorpera_surfaces set history_cursor_seq = 1 where id = v_web;
	set local session_replication_role = origin;
	v := pg_temp.cs() -> 'day';
	perform pg_temp.cs_has(v, '{"strangerCan":["A stranger can see a price"]}', 'brought back, a stranger can again');
	perform pg_temp.cs_is((select jsonb_agg(item.value -> 'back') from jsonb_array_elements(v -> 'undone') as item(value)), '[true]', 'a step that has not reached the page yet is none, nor one that failed');
	set local session_replication_role = replica;
	insert into public.qorpera_company_site_versions(site_id, state, run_id, call_id, staff_agent_id, first_publish, source_path, manifest_sha256, file_count, total_bytes, published_at)
	values (v_site, 'kept', extensions.gen_random_uuid(), 'redo', '92400000-0000-4000-8000-000000000030', false, 'sites/x', repeat('a', 64), 1, 10, now() - interval '59 minutes'),
		(v_site, 'kept', extensions.gen_random_uuid(), 'pair', '92400000-0000-4000-8000-000000000030', false, 'sites/x', repeat('a', 64), 1, 10, now() - interval '40 minutes'),
		(v_site, 'kept', extensions.gen_random_uuid(), 'own', '92400000-0000-4000-8000-000000000030', false, 'sites/x', repeat('a', 64), 1, 10, now() - interval '10 minutes');
	update public.qorpera_surface_changes set published_at = now() - interval '2 days' where session_id = v_session;
	set local session_replication_role = origin;
	perform pg_temp.cs_has(pg_temp.cs() #> '{day,live}', '[{"title":"Website","changes":1}]', 'a version that came later by itself still counts');
	perform pg_temp.cs_is((select jsonb_agg(item.value -> 'back') from jsonb_array_elements(pg_temp.cs() #> '{day,undone}') as item(value)), '[false,true]', 'the newest first, once the page has it, and a step back and forward that nobody outside ever saw is none');
	set local session_replication_role = replica;
	update public.qorpera_surfaces set publish_target = 'github_pr', external_host_url = 'https://wheelhouse.example' where id = v_web;
	insert into public.qorpera_surface_jobs(profile_id, surface_id, kind, status, payload, requested_by_user_id, completed_at)
	values (pg_temp.cs_company(), v_web, 'restore_history', 'completed', jsonb_build_object('direction', 'back', 'revisionId', v_revision), pg_temp.cs_user(1), now() - interval '25 minutes');
	set local session_replication_role = origin;
	v := pg_temp.cs() -> 'day';
	perform pg_temp.cs_is(v -> 'undone', '[]', 'on a host of its own nothing is said before it was sent there');
	set local session_replication_role = replica;
	insert into public.qorpera_surface_jobs(profile_id, surface_id, kind, status, payload, requested_by_user_id, completed_at)
	values (pg_temp.cs_company(), v_web, 'publish_surface', 'completed', '{}', pg_temp.cs_user(1), now() - interval '20 minutes');
	update public.qorpera_surface_changes set published_at = now() - interval '2 hours' where session_id = v_session;
	set local session_replication_role = origin;
	v := pg_temp.cs() -> 'day';
	perform pg_temp.cs_has(v, '{"undone":[{"title":"Website","ownHost":true,"back":true}],"live":[{"title":"Website","ownHost":true}]}',
		'then it is told as sent there, beside a change that was sent there the same day');
end $$;
rollback to savepoint day;
do $$
declare v_site uuid := pg_temp.cs_site('wheelhouse', true, now() - interval '30 days'); v_web uuid := pg_temp.cs_surface('website', 'live_build', 'code_repo', 'website'); v_session uuid; v_first uuid; v_second uuid; v jsonb;
begin
	set local session_replication_role = replica;
	update public.qorpera_profiles set created_at = now() - interval '60 days' where id = pg_temp.cs_company();
	update public.qorpera_surfaces set site_id = v_site, applies_directly = true, history_cursor_seq = 1 where id = v_web;
	v_session := pg_temp.cs_session(v_web, 'Prices', 'completed', '{"applies_directly":true}');
	v_first := pg_temp.cs_change(v_session, 1, 'New prices', 'merged', now() - interval '5 hours', 1);
	v_second := pg_temp.cs_change(v_session, 2, 'A photo', 'merged', now() - interval '4 hours', 1);
	set local session_replication_role = replica;
	update public.qorpera_surface_changes set created_at = published_at where session_id = v_session;
	insert into public.qorpera_surface_revisions(id, profile_id, surface_id, seq, title, source_kind, session_id, change_ids, main_before, main_after, created_at) values
		(extensions.gen_random_uuid(), pg_temp.cs_company(), v_web, 1, 'New prices', 'code_repo', v_session, array[v_first], repeat('a', 40), repeat('b', 40), now() - interval '5 hours'),
		(extensions.gen_random_uuid(), pg_temp.cs_company(), v_web, 2, 'A photo', 'code_repo', v_session, array[v_second], repeat('b', 40), repeat('c', 40), now() - interval '4 hours');
	set local session_replication_role = origin;
	perform pg_temp.cs_has(pg_temp.cs() -> 'made', '[{"slug":"website","lastTitle":"New prices"}]', 'of two landings of one session the one that was not taken back is still what the thing holds');
	update public.qorpera_surfaces set history_cursor_seq = 2 where id = v_web;
	perform pg_temp.cs_has(pg_temp.cs() -> 'made', '[{"slug":"website","lastTitle":"A photo"}]', 'and with both there, the last');
	set local session_replication_role = replica;
	insert into public.qorpera_surface_jobs(profile_id, surface_id, kind, status, payload, requested_by_user_id, completed_at) values
		(pg_temp.cs_company(), v_web, 'undo_change', 'completed', jsonb_build_object('takeBack', true, 'changeId', v_second, 'undoneMain', repeat('d', 40)), pg_temp.cs_user(2), now() - interval '2 hours');
	insert into public.qorpera_company_site_versions(site_id, state, run_id, call_id, staff_agent_id, first_publish, source_path, manifest_sha256, file_count, total_bytes, published_at)
	values (v_site, 'kept', extensions.gen_random_uuid(), 'refresh', '92400000-0000-4000-8000-000000000030', false, 'sites/x', repeat('a', 64), 1, 10, now() - interval '7190 seconds');
	set local session_replication_role = origin;
	perform pg_temp.cs_is(pg_temp.cs() #> '{day,undone}', '[]', 'what was taken back is not told before the page outside has it');
	set local session_replication_role = replica;
	update public.qorpera_surface_changes set status = 'reverted' where id = v_second;
	update public.qorpera_surface_jobs set payload = payload || jsonb_build_object('takenOutAt', now() - interval '119 minutes') where surface_id = v_web and kind = 'undo_change';
	insert into public.qorpera_company_site_versions(site_id, state, run_id, call_id, staff_agent_id, first_publish, source_path, manifest_sha256, file_count, total_bytes, published_at)
	values (v_site, 'kept', extensions.gen_random_uuid(), 'out', '92400000-0000-4000-8000-000000000030', false, 'sites/x', repeat('a', 64), 1, 10, now() - interval '119 minutes');
	set local session_replication_role = origin;
	v := pg_temp.cs() -> 'day';
	perform pg_temp.cs_has(v -> 'undone', jsonb_build_array(jsonb_build_object('title', 'Website', 'what', 'A photo', 'back', true, 'byUserId', pg_temp.cs_user(2))), 'then it is, with who did it');
	perform pg_temp.cs_has(v -> 'live', '[{"title":"Website","changes":2}]', 'beside what went live the same day');
	perform pg_temp.cs_has(pg_temp.cs() -> 'made', '[{"slug":"website","lastTitle":"New prices"}]', 'and the thing holds the other');
end $$;
rollback to savepoint day;

savepoint outside;
create function pg_temp.cs_outside(p_user integer default 1) returns jsonb language sql as $$
	update public.qorpera_site_turns set at = now() where at > now();
	select jsonb_strip_nulls(jsonb_build_object('live', nullif(day.told -> 'live', '[]'), 'closed', nullif(day.told -> 'closed', '[]'), 'mails', nullif(day.told -> 'mailsSent', '0'),
		'calls', nullif(day.told -> 'callsMade', '0'), 'service', nullif(day.told -> 'serviceActs', '0'), 'browser', nullif(day.told -> 'browserRuns', '0'), 'private', nullif(day.told -> 'privateActs', '0')))
	from (select pg_temp.cs(p_user) -> 'day' as told) as day
$$;
create function pg_temp.cs_act(p_tool text, p_decision text, p_action jsonb default '{}', p_consumed boolean default false, p_reason text default 'Reviewed.') returns void language sql as $$
	insert into public.qorpera_action_reviews(profile_id, run_id, call_id, staff_agent_id, tool_name, effect, argument_sha256, action, decision, built_in, reason,
		reviewer_model, approver_scope, answer, answered_at, consumed_at, consumed_run_id, created_at)
	values (pg_temp.cs_company(), pg_temp.cs_run(), 'cs-' || md5(random()::text), '92400000-0000-4000-8000-000000000030', p_tool, 'external', repeat('c', 64), p_action, p_decision,
		'none', p_reason, 'reviewer', case when p_decision = 'ask' then 'owners_admins' end, case when p_consumed then 'allow_once' end,
		case when p_consumed then now() end, case when p_consumed then now() end, case when p_consumed then pg_temp.cs_run() end, now())
$$;
do $$
declare v_old uuid := pg_temp.cs_site('wheelhouse', true, now() - interval '30 days'); v_app uuid := pg_temp.cs_site('numbers', true, now() - interval '30 days');
	v_web uuid := pg_temp.cs_surface('website', 'live_build', 'code_repo', 'website'); v_host uuid := pg_temp.cs_surface('elsewhere', 'live_build', 'code_repo', 'website');
	v_shut uuid := pg_temp.cs_site('quiet', false, now() - interval '30 days'); v_session uuid; v_machine uuid := extensions.gen_random_uuid(); v_shop uuid := extensions.gen_random_uuid(); v jsonb;
begin
	set local session_replication_role = replica;
	update public.qorpera_profiles set created_at = now() - interval '60 days' where id = pg_temp.cs_company();
	set local session_replication_role = origin;
	update public.qorpera_surfaces set site_id = v_old where id = v_web;
	perform pg_temp.cs_is(pg_temp.cs_outside(), '{}', 'nothing changed for anybody outside');

	perform pg_temp.cs_act('machine_run', 'allow');
	perform pg_temp.cs_act('send_mail', 'deny');
	perform pg_temp.cs_act('gmail_create_draft', 'ask');
	perform pg_temp.cs_act('machine_screen', 'allow', '{"ownMachine":true}');
	perform pg_temp.cs_act('machine_screen', 'allow', '{}', false, 'Testing a product or driving an app on a company machine''s desktop is part of every agent''s job, and so on.');
	perform pg_temp.cs_is(pg_temp.cs_outside(), '{}', 'work on its own machine, and what was refused or still waits, changes nothing outside');
	perform pg_temp.cs_act('calendar_create_event', 'allow');
	perform pg_temp.cs_act('machine_run', 'ask', '{}', true);
	perform pg_temp.cs_act('machine_screen', 'allow', '{"ownMachine":false}');
	perform pg_temp.cs_act('computer_browser', 'allow');
	perform pg_temp.cs_act('computer_browser', 'allow');
	perform pg_temp.cs_is(pg_temp.cs_outside(), '{"service":3,"browser":1}', 'acts in other services are counted, and the work that used a browser');
	perform pg_temp.cs_act('machine_screen', 'allow');
	perform pg_temp.cs_is(pg_temp.cs_outside(), '{"service":4,"browser":1}', 'an act on a screen whose review left no finding counts, unless it was the testing rule');
	delete from public.qorpera_action_reviews where run_id = pg_temp.cs_run();

	set local session_replication_role = replica;
	insert into public.qorpera_phone_calls(profile_id, session_id, call_idempotency_key, agent_name, to_e164, to_display, purpose, instructions, status,
		provider_call_sid, connected_at, created_at) select pg_temp.cs_company(), run.session_id, 'cs-call', 'Co-Founder', '+4512345678', '12 34 56 78', 'A price',
		'Ask what it costs.', 'ended', 'CA' || repeat('1', 32), now() - interval '2 hours', now() - interval '2 hours' from public.qorpera_execution_runs as run where run.id = pg_temp.cs_run();
	set local session_replication_role = origin;
	perform pg_temp.cs_is(pg_temp.cs_outside(), '{"calls":1}', 'a phone call reaches somebody');
	delete from public.qorpera_phone_calls where call_idempotency_key = 'cs-call';

	set local session_replication_role = replica;
	insert into public.qorpera_member_email_drafts(interaction_id, session_id, user_id, secret_id, from_address, content, status, updated_at)
	select extensions.gen_random_uuid(), run.session_id, pg_temp.cs_user(1), extensions.gen_random_uuid(), 'owner@example.test', '{}', 'sent', now() - interval '1 hour'
	from public.qorpera_execution_runs as run where run.id = pg_temp.cs_run();
	set local session_replication_role = origin;
	perform pg_temp.cs_is(pg_temp.cs_outside(), '{"mails":1}', 'and an email a member sent from a talk');
	set local session_replication_role = replica;
	delete from public.qorpera_member_email_drafts where from_address = 'owner@example.test';
	set local session_replication_role = origin;

	set local session_replication_role = replica;
	update public.qorpera_execution_runs set audience_kind = 'member_private', audience_user_id = pg_temp.cs_user(1) where id = pg_temp.cs_run();
	update public.qorpera_shared_sessions set audience_kind = 'member_private', audience_user_id = pg_temp.cs_user(1)
	where id = (select run.session_id from public.qorpera_execution_runs as run where run.id = pg_temp.cs_run());
	insert into public.qorpera_member_email_drafts(interaction_id, session_id, user_id, secret_id, from_address, content, status, updated_at)
	select extensions.gen_random_uuid(), run.session_id, pg_temp.cs_user(1), extensions.gen_random_uuid(), 'owner@example.test', '{}', 'sent', now() - interval '1 hour'
	from public.qorpera_execution_runs as run where run.id = pg_temp.cs_run();
	insert into public.qorpera_phone_calls(profile_id, session_id, call_idempotency_key, agent_name, to_e164, to_display, purpose, instructions, status,
		provider_call_sid, connected_at, created_at) select pg_temp.cs_company(), run.session_id, 'cs-private', 'Co-Founder', '+4512345678', '12 34 56 78', 'A price', 'Ask.',
		'ended', 'CA' || repeat('2', 32), now() - interval '2 hours', now() - interval '2 hours' from public.qorpera_execution_runs as run where run.id = pg_temp.cs_run();
	set local session_replication_role = origin;
	perform pg_temp.cs_act('calendar_create_event', 'allow');
	perform pg_temp.cs_act('computer_browser', 'allow');
	perform pg_temp.cs_act('computer_browser', 'allow');
	perform pg_temp.cs_is(pg_temp.cs_outside(1), '{"mails":1,"calls":1,"service":1,"browser":1}', 'the member whose talk it is sees what was done in it');
	perform pg_temp.cs_is(pg_temp.cs_outside(2), '{"private":4}', 'the other one a number, and not of what kind');
	set local session_replication_role = replica;
	delete from public.qorpera_member_email_drafts; delete from public.qorpera_phone_calls where call_idempotency_key = 'cs-private';
	delete from public.qorpera_action_reviews where run_id = pg_temp.cs_run();
	set local session_replication_role = origin;
	perform pg_temp.cs_is(pg_temp.cs_outside(2), '{}', 'and nothing once there is none');

	update public.qorpera_site_settings set apps_enabled = true;
	set local session_replication_role = replica;
	insert into public.qorpera_company_machines(id, profile_id, environment_id, name, purpose, started_by_staff_agent_id, started_by_run_id, started_by_receipt_id,
		requested_by_user_id, cpus, memory_bytes, disk_bytes, image, lifetime, desired_state)
	values (v_machine, pg_temp.cs_company(), '92400000-0000-4000-8000-000000000020', 'shop', 'The shop', '92400000-0000-4000-8000-000000000030', pg_temp.cs_run(),
		extensions.gen_random_uuid(), pg_temp.cs_user(1), 1, 1073741824, 10737418240, 'standard', 'always-on', 'running');
	insert into public.qorpera_company_sites(id, profile_id, environment_id, slug, title, source_path, kind, machine_id, app_port, app_key_sha256, app_auth_mode, created_by_staff_agent_id,
		published_at, published_by_staff_agent_id, created_at)
	values (v_shop, pg_temp.cs_company(), '92400000-0000-4000-8000-000000000020', 'shop', 'The shop', 'apps/shop', 'app', v_machine, 3000, repeat('d', 64), 'public',
		'92400000-0000-4000-8000-000000000030', now() - interval '4 hours', '92400000-0000-4000-8000-000000000030', now() - interval '9 days');
	set local session_replication_role = origin;
	perform pg_temp.cs_has(pg_temp.cs_outside() -> 'live', '[{"title":"The shop"}]', 'an app on a machine of its own is live');
	update public.qorpera_company_machines set desired_state = 'stopped' where id = v_machine;
	perform pg_temp.cs_is(pg_temp.cs_outside() -> 'closed', null, 'a machine that sleeps closes nothing: it wakes for a visitor');
	update public.qorpera_company_machines set desired_state = 'deleted' where id = v_machine;
	update public.qorpera_company_machines set removed_at = now() where id = v_machine;
	v := pg_temp.cs_outside();
	perform pg_temp.cs_has(v, '{"live":[{"title":"The shop"}],"closed":[{"title":"The shop"}]}', 'and goes with its machine: it was live, and is closed');
	perform pg_temp.cs_is(to_jsonb((select count(*) from public.qorpera_site_turns)), '1', 'once');
	set local session_replication_role = replica;
	delete from public.qorpera_site_turns;
	delete from public.qorpera_company_sites where id = v_shop;
	set local session_replication_role = origin;
	perform pg_temp.cs_is(pg_temp.cs_outside(), '{}', 'all is as before');

	update public.qorpera_surfaces set publish_target = 'github_push', external_host_url = 'https://example.com/' where id = v_host;
	v_session := pg_temp.cs_session(v_host, 'Front page', 'completed');
	perform pg_temp.cs_change(v_session, 1, 'Opening hours', 'merged', now() - interval '1 hour', 1);
	perform pg_temp.cs_has(pg_temp.cs_outside() -> 'live', '[{"title":"Elsewhere","ownHost":true,"changes":1}]', 'so does what went to a host of its own');
	set local session_replication_role = replica;
	update public.qorpera_surface_sessions set worker_id = id where id = v_session;
	update public.qorpera_surface_changes set head_sha = repeat('7', 40) where session_id = v_session;
	insert into public.qorpera_coding_session_turns select (jsonb_populate_record(null::public.qorpera_coding_session_turns, jsonb_build_object('worker_id', v_session,
		'sequence', 1, 'input_from', 'dispatch', 'created_at', now(), 'submitted_at', now(), 'submission_receipt_id', extensions.gen_random_uuid(), 'narrow', false,
		'submission', jsonb_build_object('kind', 'finish', 'headSha', repeat('7', 40), 'notice', ' ')))).*;
	set local session_replication_role = origin;
	perform pg_temp.cs_is(pg_temp.cs_outside() #> '{live,0,what}', '["Opening hours"]', 'a notice that says nothing gives way to the change''s own title');
	set local session_replication_role = replica;
	update public.qorpera_coding_session_turns set submission = submission || '{"notice":"People see when we are open."}' where worker_id = v_session;
	set local session_replication_role = origin;
	perform pg_temp.cs_is(pg_temp.cs_outside() #> '{live,0,what}', '["People see when we are open."]', 'and one that does goes before it');
	delete from public.qorpera_surface_changes where session_id = v_session;

	set local session_replication_role = replica;
	insert into public.qorpera_company_site_deployments select (jsonb_populate_record(null::public.qorpera_company_site_deployments, jsonb_build_object('id', extensions.gen_random_uuid(),
		'site_id', v_app, 'profile_id', pg_temp.cs_company(), 'version_number', 1, 'kind', 'server', 'state', 'live', 'oci_image_ref', 'registry/app@sha256:' || repeat('a', 64),
		'file_count', 1, 'total_bytes', 1, 'app_port', 3000, 'health_path', '/', 'idle_timeout_sec', 300, 'memory_mb', 512, 'vcpu_limit', 1, 'has_credential_inputs', false,
		'env_spec', '{}'::jsonb, 'manifest_json', '{}'::jsonb, 'created_at', now(), 'updated_at', now(), 'live_at', now() - interval '3 hours'))).*;
	set local session_replication_role = origin;
	perform pg_temp.cs_has(pg_temp.cs_outside() -> 'live', '[{"title":"Numbers","opened":false,"changes":1}]', 'and an app that was put up');
	delete from public.qorpera_company_site_deployments where site_id = v_app;

	update public.qorpera_company_sites set is_public = true where id = v_shut;
	perform pg_temp.cs_has(pg_temp.cs_outside() -> 'live', '[{"title":"Quiet","opened":true,"changes":0}]', 'an old page that was opened to everybody');
	update public.qorpera_company_sites set is_public = false where id = v_shut;
	perform pg_temp.cs_is(pg_temp.cs_outside() -> 'live', null, 'is not live once it is closed again');
	perform pg_temp.cs_has(pg_temp.cs_outside() -> 'closed', '[{"title":"Quiet"}]', 'and that it closed is said');
	delete from public.qorpera_site_turns;
	perform pg_temp.cs_change(pg_temp.cs_session(v_web, 'Prices', 'completed'), 1, 'Fixed prices', 'merged', now() - interval '3 hours', 1);
	update public.qorpera_company_sites set taken_down_at = now(), taken_down_reason = 'Reported' where id = v_old;
	v := pg_temp.cs_outside();
	perform pg_temp.cs_has(v, '{"live":[{"title":"Website","changes":1}],"closed":[{"title":"Wheelhouse"}]}', 'what was live this morning and is taken down now was live, and is closed');
	delete from public.qorpera_company_sites where id = v_app;
	perform pg_temp.cs_has(pg_temp.cs_outside() -> 'closed', '[{"title":"Numbers"}]', 'a deleted page leaves its trace');
	set local session_replication_role = replica;
	update public.qorpera_site_turns set at = now() - interval '25 hours';
	set local session_replication_role = origin;
	perform pg_temp.cs_is(pg_temp.cs_outside() -> 'closed', null, 'for a day');
end $$;
rollback to savepoint outside;

do $$
begin
	insert into public.qorpera_to_prove(profile_id, number, place, says) values (pg_temp.cs_company(), 0, 'aim', 'Ten customers who pay');
	perform pg_temp.cs_has(pg_temp.cs() -> 'aim', '{"says":"Ten customers who pay","from":"aim","line":null}', 'the aim is the company''s own sentence');
end $$;
rollback;
