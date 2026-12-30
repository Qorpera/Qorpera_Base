-- @fixture 856_folder_company_creation.test.sql until "-- 4. No usable login"

create function pg_temp.sr_company() returns uuid language sql as $$
	select (current_setting('qorpera_test.claim')::jsonb ->> 'profileId')::uuid
$$;
create function pg_temp.sr_seen(p_user uuid, p_ago interval) returns void language sql as $$
	insert into public.qorpera_account_presence as presence (user_id, last_seen_at) values (p_user, clock_timestamp() - p_ago)
	on conflict (user_id) do update set last_seen_at = excluded.last_seen_at
$$;
create function pg_temp.sr_due() returns void language sql as $$
	update public.qorpera_surface_automations set enabled = true, status = 'idle', next_run_at = clock_timestamp() - interval '1 minute'
	where profile_id = pg_temp.sr_company() and key = 'cofounder-pulse'
$$;
create function pg_temp.sr_claims() returns boolean language sql as $$
	select coalesce(jsonb_path_exists(public.qorpera_surface_claim_due_automations(64), '$[*] ? (@.key == "cofounder-pulse")'), false)
$$;
create function pg_temp.sr_expect(p_got boolean, p_want boolean, p_message text) returns void language plpgsql as $$
begin
	if p_got is distinct from p_want then raise exception 'silent_company_rests: %', p_message; end if;
end $$;

do $$
declare
	v_owner constant uuid := '85600000-0000-4000-8000-000000000001';
	v_viewer constant uuid := '14740000-0000-4000-8000-000000000001';
	v_site uuid; v_session uuid; v_pulse uuid; v_due timestamptz; v_answer jsonb;
begin
	update public.qorpera_surface_settings set enabled = true where singleton;
	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	perform public.qorpera_service_bootstrap_company_surfaces(pg_temp.sr_company(), v_owner);
	select id into strict v_pulse from public.qorpera_surface_automations
	where profile_id = pg_temp.sr_company() and key = 'cofounder-pulse';
	perform set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_owner)::text, true);
	v_site := (public.qorpera_create_surface(pg_temp.sr_company(), 'Site', 'site', 'live_build', 'website', 'globe', '#0a84ff',
		null, null, false) ->> 'id')::uuid;
	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	update public.qorpera_surfaces set repository_key = coalesce(repository_key, 'surfaces/' || slug),
		live_head_sha = coalesce(live_head_sha, repeat('1', 40)), status = 'active' where id = v_site;

	perform pg_temp.sr_expect(public.qorpera_company_unattended(pg_temp.sr_company()), false, 'a new company nobody has opened yet rests');

	update public.qorpera_profile_members set joined_at = clock_timestamp() - interval '60 days' where profile_id = pg_temp.sr_company();
	update auth.users set last_sign_in_at = clock_timestamp() - interval '60 days' where id = v_owner;
	perform pg_temp.sr_seen(v_owner, '13 days');
	perform pg_temp.sr_due();
	perform pg_temp.sr_expect(pg_temp.sr_claims(), true, 'thirteen silent days stopped the check-in');

	perform pg_temp.sr_seen(v_owner, '15 days');
	v_session := (public.qorpera_service_start_surface_session(pg_temp.sr_company(), v_site, 'Prices', 'Prices',
		'cofounder', 'Co-Founder') ->> 'sessionId')::uuid;
	perform pg_temp.sr_due();
	select next_run_at into v_due from public.qorpera_surface_automations where id = v_pulse;
	perform pg_temp.sr_expect(pg_temp.sr_claims(), false, 'the check-in came though nobody had been there for fifteen days');
	perform pg_temp.sr_expect((select next_run_at = v_due from public.qorpera_surface_automations where id = v_pulse), true,
		'the check-in that waits lost its place');
	v_answer := public.qorpera_surface_trigger_automation(v_pulse);
	perform pg_temp.sr_expect(v_answer ->> 'reason' = 'paused', true, 'a check-in was started past the rest: ' || v_answer::text);
	perform public.qorpera_surface_claim_pending_jobs_for_lane(64, 'sessions');
	perform pg_temp.sr_expect((select state = 'queued' from public.qorpera_surface_sessions where id = v_session), true,
		'a session the company started itself began while it rested');

	insert into auth.users(id, email, email_confirmed_at, last_sign_in_at)
	values (v_viewer, 'sr-viewer@example.test', clock_timestamp(), clock_timestamp());
	insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role)
	values (pg_temp.sr_company(), v_viewer, 'sr-viewer@example.test', 'Viewer', 'viewer');
	perform pg_temp.sr_seen(v_viewer, '0');
	perform pg_temp.sr_expect(pg_temp.sr_claims(), false, 'a viewer, who can answer nothing, woke the company');

	update auth.users set last_sign_in_at = clock_timestamp() where id = v_owner;
	perform pg_temp.sr_expect(public.qorpera_company_unattended(pg_temp.sr_company()), false, 'a founder who just signed in counts as away');
	update auth.users set last_sign_in_at = clock_timestamp() - interval '60 days' where id = v_owner;

	perform set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_owner)::text, true);
	perform public.qorpera_mark_online();
	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	perform pg_temp.sr_expect(pg_temp.sr_claims(), true, 'the check-in did not come once a founder opened the app');
	perform public.qorpera_surface_claim_pending_jobs_for_lane(64, 'sessions');
	perform pg_temp.sr_expect((select state = 'running' from public.qorpera_surface_sessions where id = v_session), true,
		'the session that waited did not start once a founder opened the app');

	perform pg_temp.sr_expect(public.qorpera_surface_company_paused(pg_temp.sr_company()), false, 'a company with a founder there is paused');
	insert into public.qorpera_company_execution_pauses(profile_id, paused_by_user_id) values (pg_temp.sr_company(), v_owner);
	perform pg_temp.sr_expect(public.qorpera_surface_company_paused(pg_temp.sr_company()), true, 'a founder''s own pause no longer counts');
end $$;

rollback;
