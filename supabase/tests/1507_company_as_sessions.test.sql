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
	update public.qorpera_runner_jobs set finished_at = statement_timestamp() - p_to where run_id = p_run;
	set local session_replication_role = origin;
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
		'qorpera_company_work_spans(uuid,uuid,timestamptz,timestamptz)', 'qorpera_company_check_in(uuid)', 'qorpera_company_made(uuid,timestamptz)',
		'qorpera_company_day(uuid,uuid,timestamptz,timestamptz)', 'qorpera_site_seen_outside(uuid)'] loop
		perform pg_temp.base_assert(not has_function_privilege('authenticated', 'public.' || v_function, 'execute'), 'no member calls a part: ' || v_function);
	end loop;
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
select pg_temp.cs_is(pg_temp.cs(2) -> 'working', '[]', 'and to nobody else');
select pg_temp.cs_is(pg_temp.cs(2) #> '{day,atWorkSeconds}', '0', 'nor is its time');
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
	update public.qorpera_profiles set created_at = statement_timestamp() - interval '9 days' where id = pg_temp.cs_company();
	set local session_replication_role = origin;
end $$;
do $$
declare v jsonb;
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
end $$;
rollback to savepoint quiet;

savepoint sessions;
do $$
declare v_page uuid := pg_temp.cs_surface('booking', 'live_build', 'code_repo'); v_mine uuid; v_build uuid; v_dead uuid; v jsonb; v_row jsonb;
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
	perform pg_temp.cs_has(v #> '{made}', '[]', 'nothing is made yet');
	perform pg_temp.cs_is(v -> 'made', '[]', 'an empty interface is not something it has made');
end $$;
rollback to savepoint sessions;

savepoint needs;
do $$
declare v_page uuid := pg_temp.cs_surface('booking', 'live_build', 'code_repo'); v_note uuid := pg_temp.cs_surface('notes', 'studio', 'folder');
	v_ask uuid; v_done uuid; v_two uuid; v_broke uuid; v jsonb; v_kinds jsonb;
begin
	v_ask := pg_temp.cs_session(v_page, 'First ad', 'needs_input', '{"question":{"text":"May I show the prices?","options":["Yes","No"]}}');
	v_done := pg_temp.cs_session(v_page, 'Booking page', 'ready');
	perform pg_temp.cs_change(v_done, 1, 'A calendar', 'staged');
	v_two := pg_temp.cs_session(v_note, 'Price list', 'ready');
	perform pg_temp.cs_change(v_two, 1, 'Prices', 'staged');
	perform pg_temp.cs_change(v_two, 2, 'Weekends', 'staged');
	perform pg_temp.cs_change(pg_temp.cs_session(v_note, 'Told apart', 'ready', '{"review_policy":"critic"}'), 1, 'Not checked', 'staged');
	perform pg_temp.cs_change(pg_temp.cs_session(v_note, 'Goes in by itself', 'ready', '{"applies_directly":true}'), 1, 'Direct', 'staged');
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
		'publish Booking', jsonb_build_array(null, 2, null)), 'a question, two finished pieces and a page to publish');
	perform pg_temp.cs_has(pg_temp.cs(2) -> 'needs', jsonb_build_array(jsonb_build_object('kind', 'failed', 'sessionId', v_broke)),
		'the member who asked is told that it broke');
	perform pg_temp.cs_is(pg_temp.cs(3) -> 'needs', '[]', 'nothing waits for a viewer');
	perform pg_temp.cs_has(pg_temp.cs() -> 'made', '[{"slug":"booking","waiting":1},{"slug":"notes","waiting":1}]', 'each thing says how much of it waits, as the list does');
	declare v_choice uuid; v_one uuid; begin
		insert into public.qorpera_surface_explorations(profile_id, surface_id, title) values (pg_temp.cs_company(), v_note, 'Three looks') returning id into v_choice;
		foreach v_one in array array[pg_temp.cs_session(v_note, 'Look A', 'ready', jsonb_build_object('exploration_id', v_choice, 'applies_directly', true)),
			pg_temp.cs_session(v_note, 'Look B', 'ready', jsonb_build_object('exploration_id', v_choice, 'applies_directly', true)),
			pg_temp.cs_session(v_note, 'Look C', 'ready', jsonb_build_object('exploration_id', v_choice, 'applies_directly', true))] loop
			perform pg_temp.cs_change(v_one, 1, 'A look', 'staged');
		end loop;
		perform pg_temp.cs_has(pg_temp.cs() -> 'needs', '[{"kind":"choice","title":"Three looks","count":3,"surfaceSlug":"notes"}]', 'three versions are one choice');
		perform pg_temp.cs_has(pg_temp.cs() -> 'made', '[{"slug":"notes","waiting":2}]', 'and one thing that waits');
		update public.qorpera_surface_explorations set status = 'chosen', resolved_at = now() where id = v_choice;
		perform pg_temp.base_assert(not pg_temp.cs() -> 'needs' @> '[{"kind":"choice"}]', 'until one is chosen');
	end;
	update public.qorpera_surfaces set auto_publish = true where id = v_page;
	perform pg_temp.base_assert(not pg_temp.cs() -> 'needs' @> '[{"kind":"publish"}]', 'a page that publishes by itself asks nobody');
	update public.qorpera_surfaces set status = 'archived' where id = v_page;
	perform pg_temp.cs_is(to_jsonb(jsonb_array_length(pg_temp.cs() -> 'needs')), '1', 'nor does a deleted one');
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

savepoint pictures;
create function pg_temp.cs_turn(p_session uuid, p_sequence integer, p_head text, p_more jsonb, p_age interval) returns uuid language plpgsql as $$
declare v_worker uuid;
begin
	set local session_replication_role = replica;
	select worker_id into v_worker from public.qorpera_surface_sessions where id = p_session;
	if v_worker is null then
		v_worker := extensions.gen_random_uuid();
		update public.qorpera_surface_sessions set worker_id = v_worker where id = p_session;
	end if;
	insert into public.qorpera_coding_session_turns select (jsonb_populate_record(null::public.qorpera_coding_session_turns, jsonb_build_object(
		'worker_id', v_worker, 'sequence', p_sequence, 'input_from', 'dispatch', 'created_at', now() - p_age,
		'submitted_at', now() - p_age, 'submission_receipt_id', extensions.gen_random_uuid(), 'narrow', false, 'submission', jsonb_build_object('kind', 'finish', 'headSha', p_head) || p_more))).*;
	set local session_replication_role = origin;
	return v_worker;
end $$;
create function pg_temp.cs_file(p_path text, p_age interval) returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	insert into public.qorpera_folder_entries(environment_id, path, kind, version, commit_id, manifest_sha256, file_sha256, bytes,
		media_type, executable, updated_at)
	select entry.environment_id, p_path, 'file', extensions.gen_random_uuid(), entry.commit_id, repeat('a', 64), repeat('b', 64), 2000,
		'image/png', false, now() - p_age
	from public.qorpera_folder_entries as entry where entry.environment_id = '92400000-0000-4000-8000-000000000020' and entry.kind = 'file' limit 1;
	set local session_replication_role = origin;
end $$;
create function pg_temp.cs_thing(p_slug text) returns jsonb language sql as $$
	select item from jsonb_array_elements(pg_temp.cs() -> 'made') as item where item ->> 'slug' = p_slug
$$;
do $$
declare v_shop uuid := pg_temp.cs_surface('shop', 'live_build', 'code_repo'); v_session uuid; v_worker uuid; v_first uuid; v_next uuid;
	v_one constant text := repeat('1', 40); v_two constant text := repeat('2', 40); v jsonb;
begin
	update public.qorpera_surfaces set repository_key = 'surfaces/shop' where id = v_shop;
	v_session := pg_temp.cs_session(v_shop, 'The shop', 'ready');
	v_first := pg_temp.cs_change(v_session, 1, 'Parts with prices', 'staged');
	update public.qorpera_surface_changes set head_sha = v_one, created_at = now() - interval '3 hours' where id = v_first;
	perform pg_temp.cs_is(pg_temp.cs_thing('shop') -> 'picture', 'null', 'no picture was handed in');
	v_worker := pg_temp.cs_turn(v_session, 1, v_one, '{"notice":"Nine parts have a price each.","picture":".qorpera/pictures/Shop.png"}', '3 hours');
	perform pg_temp.cs_has(pg_temp.cs_thing('shop'), '{"picture":null,"lastSummary":"Nine parts have a price each."}', 'the words are there, the file is not');
	perform pg_temp.cs_file('code/surfaces/shop/worktrees/' || v_worker || '/.qorpera/pictures/Shop.png', '3 hours');
	v := pg_temp.cs_thing('shop') -> 'picture';
	perform pg_temp.cs_has(v, jsonb_build_object('path', 'code/surfaces/shop/worktrees/' || v_worker || '/.qorpera/pictures/Shop.png', 'behind', 0), 'the picture of this change');
	perform pg_temp.base_assert((v ->> 'at')::timestamptz = now() - interval '3 hours', 'with its time: ' || v::text);

	v_next := pg_temp.cs_change(v_session, 2, 'A cart', 'staged');
	update public.qorpera_surface_changes set head_sha = v_two where id = v_next;
	perform pg_temp.cs_is(pg_temp.cs_thing('shop') #> '{picture,behind}', '1', 'a newer change without one: the picture says it is one change old');
	update public.qorpera_surface_changes set head_sha = repeat('3', 40) where id = v_first;
	perform pg_temp.cs_is(pg_temp.cs_thing('shop') -> 'picture', 'null', 'work that was moved onto newer work is not what the picture shows');
	update public.qorpera_surface_changes set head_sha = v_one where id = v_first;
	set local session_replication_role = replica;
	update public.qorpera_folder_entries set updated_at = now() where path like 'code/surfaces/shop/worktrees/%';
	set local session_replication_role = origin;
	perform pg_temp.cs_is(pg_temp.cs_thing('shop') -> 'picture', 'null', 'nor is a file the session changed afterwards');
	perform pg_temp.cs_file('code/surfaces/shop/main/.qorpera/pictures/Shop.png', '1 hour');
	perform pg_temp.cs_is(pg_temp.cs_thing('shop') #> '{picture,path}', '"code/surfaces/shop/main/.qorpera/pictures/Shop.png"', 'once it has landed, main holds it');
	update public.qorpera_surface_changes set status = 'discarded' where id in (v_first, v_next);
	perform pg_temp.cs_is(pg_temp.cs_thing('shop'), null, 'what was thrown away shows nothing');
end $$;
rollback to savepoint pictures;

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
		(pg_temp.cs_company(), 2, 'ended', 'A stranger can pay', 'Paid', 'false', 'No.', now() - interval '3 hours', v_session);
	perform pg_temp.cs_is(pg_temp.cs() #> '{day,strangerCan}', '["A stranger can see a price"]', 'what a stranger could do and did');

	v_direct := pg_temp.cs_session(v_web, 'By itself', 'completed', '{"applies_directly":true}');
	update public.qorpera_surfaces set applies_directly = true where id = v_web;
	perform pg_temp.cs_change(v_direct, 1, 'A word', 'merged', now() - interval '1 hour', 1);
	perform pg_temp.cs_has(pg_temp.cs() #> '{day,live,0}', '{"changes":3,"withoutYes":1,"yesBy":null}', 'what went out without a yes says so');
end $$;
rollback to savepoint day;

do $$
begin
	insert into public.qorpera_to_prove(profile_id, number, place, says) values (pg_temp.cs_company(), 0, 'aim', 'Ten customers who pay');
	perform pg_temp.cs_has(pg_temp.cs() -> 'aim', '{"says":"Ten customers who pay","from":"aim","line":null}', 'the aim is the company''s own sentence');
end $$;
rollback;
