-- @fixture 856_folder_company_creation.test.sql until "-- 4. No usable login"

create function pg_temp.aw_as(p_claims text) returns void language sql as $$
	select set_config('request.jwt.claims', p_claims, true)::text::void
$$;
create function pg_temp.aw_company() returns uuid language sql as $$
	select (current_setting('qorpera_test.claim')::jsonb ->> 'profileId')::uuid
$$;
create function pg_temp.aw_owner_claims() returns text language sql as $$
	select '{"role":"authenticated","sub":"85600000-0000-4000-8000-000000000001"}'
$$;
create function pg_temp.aw_minutes() returns numeric language sql as $$
	select round(extract(epoch from next_run_at - clock_timestamp()) / 60)
	from public.qorpera_surface_automations where profile_id = pg_temp.aw_company() and key = 'cofounder-pulse'
$$;
create function pg_temp.aw_reset(p_next interval, p_last interval) returns void language sql as $$
	update public.qorpera_surface_automations set enabled = true, status = 'idle',
		next_run_at = clock_timestamp() + p_next, last_run_at = clock_timestamp() - p_last
	where profile_id = pg_temp.aw_company() and key = 'cofounder-pulse'
$$;
create function pg_temp.aw_expect(p_minutes numeric, p_message text) returns void language plpgsql as $$
begin
	if pg_temp.aw_minutes() is distinct from p_minutes then
		raise exception 'approval_wakes_cofounder: %, but the check-in is % minutes away', p_message, pg_temp.aw_minutes(); end if;
end $$;
create function pg_temp.aw_offers(p_surface uuid, p_title text, p_member boolean) returns uuid language plpgsql as $$
declare
	v_session uuid; v_lease uuid := extensions.gen_random_uuid();
begin
	if p_member then
		perform pg_temp.aw_as(pg_temp.aw_owner_claims());
		v_session := (public.qorpera_start_surface_session(p_surface, p_title, p_title) ->> 'id')::uuid;
		perform pg_temp.aw_as('{"role":"service_role"}');
	else
		perform pg_temp.aw_as('{"role":"service_role"}');
		v_session := (public.qorpera_service_start_surface_session(pg_temp.aw_company(), p_surface, p_title, p_title,
			'cofounder', 'Co-Founder') ->> 'sessionId')::uuid;
	end if;
	update public.qorpera_surface_sessions set state = 'running', lease_token = v_lease,
		lease_expires_at = clock_timestamp() + interval '5 minutes' where id = v_session;
	perform public.qorpera_native_surface_record_change(pg_temp.aw_company(), v_session, p_title, p_title, 'git_range', null,
		encode(extensions.digest(p_title, 'sha1'), 'hex'), '{}'::uuid[], array['index.html'], null, null, false, v_lease, null, null);
	perform public.qorpera_surface_complete_session_turn(v_session, 'ready', 'Done.', null, null, null, v_lease);
	return v_session;
end $$;
create function pg_temp.aw_approves(p_session uuid) returns void language plpgsql as $$
begin
	perform pg_temp.aw_as(pg_temp.aw_owner_claims());
	perform public.qorpera_approve_session_all(p_session);
	perform pg_temp.aw_as('{"role":"service_role"}');
end $$;
create function pg_temp.aw_lands(p_session uuid) returns void language plpgsql as $$
declare v_job public.qorpera_surface_jobs%rowtype;
begin
	update public.qorpera_surface_jobs set status = 'running'
	where session_id = p_session and kind = 'land_change' and status = 'queued' returning * into strict v_job;
	perform public.qorpera_surface_complete_merge(v_job.id, 'landed', repeat('1', 40),
		encode(extensions.digest(v_job.id::text, 'sha1'), 'hex'), null, null, null, null, v_job.lease_token);
end $$;
create function pg_temp.aw_lands_approved(p_surface uuid, p_title text) returns void language plpgsql as $$
declare v_session uuid := pg_temp.aw_offers(p_surface, p_title, false);
begin
	perform pg_temp.aw_approves(v_session);
	perform pg_temp.aw_lands(v_session);
end $$;
create function pg_temp.aw_checks_in() returns text language plpgsql as $$
declare v_id uuid; v_answer jsonb;
begin
	select id into strict v_id from public.qorpera_surface_automations
	where profile_id = pg_temp.aw_company() and key = 'cofounder-pulse';
	v_answer := public.qorpera_surface_trigger_automation(v_id);
	if v_answer ->> 'status' <> 'started' then raise exception 'approval_wakes_cofounder: no check-in: %', v_answer; end if;
	return (select version.prompt from public.qorpera_wake_occurrences as wake
		join public.qorpera_cloud_routine_versions as version
			on version.routine_id = wake.routine_id and version.version = wake.routine_version
		where wake.id = (v_answer ->> 'wakeId')::uuid);
end $$;

do $$
declare
	v_owner constant uuid := '85600000-0000-4000-8000-000000000001';
	v_site uuid; v_board uuid; v_first uuid; v_second uuid; v_own uuid; v_direct uuid; v_dropped uuid;
	v_prompt text; v_said text;
begin
	update public.qorpera_surface_settings set enabled = true where singleton;
	perform pg_temp.aw_as('{"role":"service_role"}');
	perform public.qorpera_service_bootstrap_company_surfaces(pg_temp.aw_company(), v_owner);
	select prompt into strict v_prompt from public.qorpera_surface_automations
	where profile_id = pg_temp.aw_company() and key = 'cofounder-pulse';
	perform pg_temp.aw_as(pg_temp.aw_owner_claims());
	v_site := (public.qorpera_create_surface(pg_temp.aw_company(), 'Site', 'site', 'live_build', 'website', 'globe', '#0a84ff',
		null, null, false) ->> 'id')::uuid;
	v_board := (public.qorpera_create_surface(pg_temp.aw_company(), 'Numbers', 'numbers', 'live_build', 'dashboard', 'chart', '#0a84ff',
		null, null, false) ->> 'id')::uuid;
	update public.qorpera_surfaces set repository_key = coalesce(repository_key, 'surfaces/' || slug),
		live_head_sha = coalesce(live_head_sha, repeat('1', 40)), status = 'active' where id in (v_site, v_board);

	perform pg_temp.aw_reset('20 hours', '3 hours');
	v_first := pg_temp.aw_offers(v_site, 'Booking page', false);
	perform pg_temp.aw_expect(1200, 'work that waits for a yes moves nothing');
	perform pg_temp.aw_approves(v_first);
	perform pg_temp.aw_expect(1200, 'a yes that has not landed moves nothing');
	perform pg_temp.aw_lands(v_first);
	perform pg_temp.aw_expect(10, 'work the company started and a founder approved brings the check-in forward');

	perform pg_temp.aw_reset('20 hours', '5 minutes');
	v_second := pg_temp.aw_offers(v_site, 'Prices', false);
	perform pg_temp.aw_approves(v_second);
	perform pg_temp.aw_lands(v_second);
	perform pg_temp.aw_expect(25, 'two check-ins keep half an hour between them');

	perform pg_temp.aw_reset('20 hours', '3 hours');
	perform pg_temp.aw_lands_approved(v_site, 'Opening hours');
	perform pg_temp.aw_lands_approved(v_site, 'Map');
	perform pg_temp.aw_lands_approved(v_site, 'Phone number');
	perform pg_temp.aw_expect(10, 'several approvals in one sitting become one check-in');

	perform pg_temp.aw_reset('20 hours', '-1 minute');
	perform pg_temp.aw_as(pg_temp.aw_owner_claims());
	perform public.qorpera_set_session_chat_open(v_first, true);
	perform public.qorpera_set_session_chat_open(v_first, false);
	perform pg_temp.aw_as('{"role":"service_role"}');
	if (select state from public.qorpera_surface_sessions where id = v_first) <> 'completed' then
		raise exception 'approval_wakes_cofounder: the closed chat left its session open'; end if;
	perform pg_temp.aw_expect(1200, 'closing the chat on work approved before the last check-in moves nothing');

	perform pg_temp.aw_reset('20 hours', '3 hours');
	v_second := (public.qorpera_service_start_surface_session(pg_temp.aw_company(), v_site, 'Empty', 'Empty',
		'cofounder', 'Co-Founder') ->> 'sessionId')::uuid;
	update public.qorpera_surface_sessions set state = 'ready' where id = v_second;
	update public.qorpera_surface_sessions set state = 'completed' where id = v_second;
	perform pg_temp.aw_expect(1200, 'a session that ends with nothing approved moves nothing');

	perform pg_temp.aw_reset('4 minutes', '3 hours');
	v_second := pg_temp.aw_offers(v_site, 'Contact', false);
	perform pg_temp.aw_approves(v_second);
	perform pg_temp.aw_lands(v_second);
	perform pg_temp.aw_expect(4, 'a check-in that comes sooner stays');

	perform pg_temp.aw_reset('20 hours', '3 hours');
	v_own := pg_temp.aw_offers(v_site, 'The founder''s own', true);
	perform pg_temp.aw_approves(v_own);
	perform pg_temp.aw_lands(v_own);
	perform pg_temp.aw_expect(1200, 'work a founder started leaves the check-in where it is');

	v_direct := pg_temp.aw_offers(v_board, 'Sales chart', false);
	perform pg_temp.aw_lands(v_direct);
	if (select state from public.qorpera_surface_sessions where id = v_direct) <> 'completed' then
		raise exception 'approval_wakes_cofounder: the dashboard change did not land'; end if;
	perform pg_temp.aw_expect(1200, 'work that needed no yes brings nothing forward');

	v_dropped := pg_temp.aw_offers(v_site, 'Popup', false);
	perform pg_temp.aw_as(pg_temp.aw_owner_claims());
	perform public.qorpera_discard_surface_session(v_dropped);
	perform pg_temp.aw_as('{"role":"service_role"}');
	perform pg_temp.aw_expect(1200, 'a no brings nothing forward');

	perform pg_temp.aw_reset('20 hours', '3 hours');
	update public.qorpera_surface_automations set status = 'needs_attention'
	where profile_id = pg_temp.aw_company() and key = 'cofounder-pulse';
	perform pg_temp.aw_lands_approved(v_site, 'Newsletter');
	perform pg_temp.aw_expect(1200, 'a check-in that needs attention keeps its time');

	update public.qorpera_surface_automations set enabled = false, status = 'paused', next_run_at = null
	where profile_id = pg_temp.aw_company() and key = 'cofounder-pulse';
	v_dropped := pg_temp.aw_offers(v_site, 'Footer', false);
	perform pg_temp.aw_approves(v_dropped);
	perform pg_temp.aw_lands(v_dropped);
	perform pg_temp.aw_expect(null, 'a check-in a founder switched off stays off');

	perform pg_temp.aw_reset('20 hours', '3 hours');
	v_said := pg_temp.aw_checks_in();
	if not starts_with(v_said, v_prompt) or position(v_second::text in v_said) = 0
		or position(v_dropped::text in v_said) not between 1 and position(v_second::text in v_said)
		or position(v_own::text in v_said) > 0
		or position(v_direct::text in v_said) > 0 then
		raise exception 'approval_wakes_cofounder: the check-in names the approved work the company started, newest first, and nothing else: %', v_said; end if;
	if (select prompt from public.qorpera_surface_automations
		where profile_id = pg_temp.aw_company() and key = 'cofounder-pulse') <> v_prompt then
		raise exception 'approval_wakes_cofounder: the founders'' own words for the check-in changed'; end if;

	set local session_replication_role = replica;
	update public.qorpera_wake_occurrences set status = 'materialized', run_id = extensions.gen_random_uuid()
	where profile_id = pg_temp.aw_company() and occurrence_key like 'surface-automation:%';
	set local session_replication_role = origin;
	v_said := pg_temp.aw_checks_in();
	if v_said <> v_prompt then
		raise exception 'approval_wakes_cofounder: the next check-in names it again: %', v_said; end if;
end $$;

rollback;
