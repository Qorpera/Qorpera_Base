-- @fixture 1463_claude_pays_for_interface_sessions.test.sql until "savepoint cis_walk;"

create function pg_temp.fp_pulse() returns public.qorpera_surface_automations language sql as $$
	select * from public.qorpera_surface_automations where profile_id = pg_temp.clp_company() and key = 'cofounder-pulse'
$$;
create function pg_temp.fp_places(p_places integer, p_why text default 'ready') returns void language sql as $$
	delete from public.qorpera_plan_rooms;
	insert into public.qorpera_plan_rooms(share_id, hour, places, target, why, resets_at, reckoned_at)
	select id, date_trunc('hour', clock_timestamp()), p_places, p_places, p_why, clock_timestamp() + interval '3 days', clock_timestamp()
	from public.qorpera_plan_shares where login_id = pg_temp.cis('login')::uuid
$$;
create function pg_temp.fp_last_look(p_ago interval) returns void language sql as $$
	update public.qorpera_surface_automations set last_run_at = clock_timestamp() - p_ago, next_run_at = clock_timestamp() + interval '20 hours',
		status = 'idle', enabled = true where id = (pg_temp.fp_pulse()).id
$$;
create function pg_temp.fp_pass() returns jsonb language sql as $$
	select pg_temp.cis_claim('sessions')
$$;
create function pg_temp.fp_looks() returns boolean language sql as $$
	select jsonb_path_exists(pg_temp.fp_pass(), '$.automations[*] ? (@.key == "cofounder-pulse")')
$$;
create function pg_temp.fp_check_in() returns public.qorpera_wake_occurrences language plpgsql as $$
declare v jsonb := pg_temp.cis_service(format('select public.qorpera_surface_trigger_automation(%L)', (pg_temp.fp_pulse()).id));
	v_wake public.qorpera_wake_occurrences;
begin
	perform pg_temp.base_assert(v ->> 'status' = 'started', 'the check-in starts: ' || v::text);
	select * into v_wake from public.qorpera_wake_occurrences where id = (v ->> 'wakeId')::uuid;
	return v_wake;
end $$;
create function pg_temp.fp_says(p_wake public.qorpera_wake_occurrences) returns text language sql as $$
	select prompt from public.qorpera_cloud_routine_versions where routine_id = p_wake.routine_id and version = p_wake.routine_version
$$;
create function pg_temp.fp_starts(p_run jsonb, p_surface text, p_title text) returns uuid language sql as $$
	select (pg_temp.cis_host(p_run, 'qorpera_native_surface_start_session', jsonb_build_object('p_surface_id', pg_temp.cis(p_surface),
		'p_prompt', p_title, 'p_title', p_title)) ->> 'sessionId')::uuid
$$;
create function pg_temp.fp_state(p_session uuid) returns text language sql as $$
	select state from public.qorpera_surface_sessions where id = p_session
$$;
create function pg_temp.fp_ends(p_session uuid, p_state text) returns void language plpgsql as $$
begin
	perform public.qorpera_surface_complete_session_turn(p_session, p_state, 'Done.', null, null, null,
		(pg_temp.cis_session(p_session)).lease_token);
	perform pg_temp.fp_settle();
end $$;
create function pg_temp.fp_settle() returns void language sql as $$
	update public.qorpera_wake_occurrences set status = 'cancelled', finished_at = clock_timestamp() where status = 'queued'
$$;

create function pg_temp.fp_expect(p_states text, p_step text, variadic p_sessions uuid[]) returns void language plpgsql as $$
declare v text := (select string_agg(pg_temp.fp_state(item.id), ' ' order by item.place) from unnest(p_sessions) with ordinality as item(id, place));
begin
	perform pg_temp.base_assert(v = p_states, p_step || ': ' || p_states || ', not ' || v);
end $$;
create function pg_temp.fp_own(p_surface text, p_title text) returns uuid language sql as $$
	select (pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_start_surface_session(%L, %L, %L)',
		pg_temp.cis(p_surface), p_title, p_title)) ->> 'id')::uuid
$$;
create function pg_temp.fp_company(p_surface text, p_title text) returns uuid language sql as $$
	select (public.qorpera_service_start_surface_session(pg_temp.clp_company(), pg_temp.cis(p_surface)::uuid, p_title, p_title,
		p_claude_binding_id => (pg_temp.fp_pulse()).claude_binding_id, p_claude_model => 'claude-opus-5-6', p_claude_effort => 'high')
		->> 'sessionId')::uuid
$$;
create function pg_temp.fp_finished(p_surface text, p_title text) returns uuid language plpgsql as $$
declare v_session uuid := pg_temp.fp_company(p_surface, p_title);
begin
	insert into public.qorpera_surface_changes(profile_id, surface_id, session_id, seq, title, kind, status, head_sha)
	values (pg_temp.clp_company(), pg_temp.cis(p_surface)::uuid, v_session, 1, p_title, 'git_range', 'staged',
		encode(extensions.digest(p_title, 'sha1'), 'hex'));
	update public.qorpera_surface_sessions set state = 'ready' where id = v_session;
	return v_session;
end $$;
create function pg_temp.fp_count(p_kind text) returns bigint language sql as $$
	select count(*) from public.qorpera_fill_places_log where profile_id = pg_temp.clp_company() and kind = p_kind
$$;

create function pg_temp.fp_mission(p_run jsonb, p_title text, p_tasks integer, p_extra jsonb default '[]') returns uuid language sql as $$
	select (pg_temp.cis_host(p_run, 'qorpera_native_mission_create', jsonb_build_object('p_title', p_title, 'p_goal', p_title,
		'p_tasks', (select jsonb_agg(jsonb_build_object('taskKey', 't' || n, 'surfaceId', pg_temp.cis('shop'), 'title', p_title || n,
			'prompt', p_title || n, 'reviewPolicy', 'none')) from generate_series(1, p_tasks) as n) || p_extra)) ->> 'id')::uuid
$$;
create function pg_temp.fp_mission_state(p_mission uuid) returns text language sql as $$
	select status from public.qorpera_missions where id = p_mission
$$;
create function pg_temp.fp_track_over(p_session uuid) returns void language plpgsql as $$
begin
	insert into public.qorpera_surface_changes(profile_id, surface_id, session_id, seq, title, kind, status, head_sha)
	select profile_id, surface_id, id, 1, title, 'git_range', 'staged', encode(extensions.digest(id::text, 'sha1'), 'hex')
	from public.qorpera_surface_sessions where id = p_session;
	perform pg_temp.fp_ends(p_session, 'ready');
end $$;
create function pg_temp.fp_tracks_run_out() returns void language plpgsql as $$
declare v_session uuid;
begin
	for v_round in 1 .. 20 loop
		perform pg_temp.fp_last_look('2 minutes');
		perform pg_temp.fp_pass();
		select id into v_session from public.qorpera_surface_sessions where mission_id is not null and state = 'running' order by created_at, id limit 1;
		exit when v_session is null;
		perform pg_temp.fp_track_over(v_session);
	end loop;
end $$;

do $$
declare v_role text; v_name text;
begin
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		for v_name in select p.oid::regprocedure::text from pg_catalog.pg_proc as p where p.pronamespace = 'public'::regnamespace
			and p.proname in ('qorpera_binding_plan', 'qorpera_fill_places_lock', 'qorpera_places_used', 'qorpera_filled_company',
				'qorpera_company_started_turn', 'qorpera_surface_finished_waiting', 'qorpera_work_waiting_for_place',
				'qorpera_fill_places_pace', 'qorpera_fill_places', 'qorpera_look_waits_for_place', 'qorpera_sessions_without_place',
				'qorpera_fill_places_watch', 'qorpera_run_waits_for_place', 'qorpera_places_note', 'qorpera_places_in_use') loop
			perform pg_temp.base_assert(not has_function_privilege(v_role, v_name, 'execute'), v_role || ' calls ' || v_name);
		end loop;
		perform pg_temp.base_assert(not has_table_privilege(v_role, 'public.qorpera_fill_places_companies', 'select')
			and not has_table_privilege(v_role, 'public.qorpera_fill_places_log', 'select'), v_role || ' reads who is named');
	end loop;
	perform pg_temp.base_assert((select count(*) from public.qorpera_fill_places_companies) = 0, 'created off');
end $$;

do $$
begin
	perform pg_temp.cis_service(format('select public.qorpera_service_bootstrap_company_surfaces(%L, %L)', pg_temp.clp_company(), pg_temp.cis_dana()));
	perform pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_set_automation_login(%L, true)', (pg_temp.fp_pulse()).id));
	insert into public.qorpera_plan_room_companies(profile_id) values (pg_temp.clp_company());
	perform pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_set_plan_share(%L, %L, 100)', pg_temp.clp_company(), pg_temp.cis('login')));
	perform pg_temp.clp_clear();
	perform pg_temp.fp_settle();
	perform pg_temp.fp_places(3);
	perform pg_temp.fp_last_look('3 hours');
	perform pg_temp.base_claims('service_role');
end $$;
savepoint fp_ready;

do $$
declare v_prompt text := (pg_temp.fp_pulse()).prompt; v uuid[];
begin
	perform pg_temp.base_assert(not pg_temp.fp_looks(), '1: a company nobody named looks at its own time');
	v := array[pg_temp.fp_company('shop', 'One'), pg_temp.fp_company('shop', 'Two'), pg_temp.fp_company('portal', 'Three'),
		pg_temp.fp_company('portal', 'Four')];
	perform pg_temp.fp_pass();
	perform pg_temp.fp_expect('running running running running', '1: and starts all its work at once, as before', variadic v);
	perform pg_temp.fp_ends(v[1], 'needs_input');
	perform pg_temp.fp_places(0, 'plan_used');
	update public.qorpera_surface_automations set next_run_at = clock_timestamp() - interval '1 minute' where id = (pg_temp.fp_pulse()).id;
	perform pg_temp.base_assert(pg_temp.fp_looks(), '1: its check-in comes though the plan has no room');
	perform pg_temp.base_assert(pg_temp.fp_says(pg_temp.fp_check_in()) = v_prompt, '1: and says what it said');
	perform pg_temp.base_assert((select count(*) from public.qorpera_fill_places_log) = 0, '1: nothing is written down');
end $$;
rollback to savepoint fp_ready;

insert into public.qorpera_fill_places_companies(profile_id) values (pg_temp.clp_company());
savepoint fp_named;

do $$
declare v_wake public.qorpera_wake_occurrences; v_run jsonb; v_said text; v uuid[]; v_mine uuid; v_talk jsonb; v_asked uuid;
begin
	perform pg_temp.fp_last_look('9 minutes');
	perform pg_temp.base_assert(not pg_temp.fp_looks(), '2: ten minutes lie between two looks');
	perform pg_temp.fp_last_look('11 minutes');
	perform pg_temp.base_assert(pg_temp.fp_looks(), '2: a free place brings the check-in');
	v_wake := pg_temp.fp_check_in();
	v_said := pg_temp.fp_says(v_wake);
	perform pg_temp.base_assert(starts_with(v_said, (pg_temp.fp_pulse()).prompt) and v_said like '%has room for 3 agents at once. 0 at work now%'
		and v_said like '%3 places are free%' and v_said like '%what must be true for this company to win, and is not proven yet?%'
		and v_said like '%Leave a place empty when%' and v_said like '%No session is at work or queued%', '2: it is told what is free: ' || v_said);
	perform pg_temp.base_assert(not pg_temp.fp_looks(), '2: and one looks at a time');

	v_run := pg_temp.cwf_go(v_wake);
	v := array[pg_temp.fp_starts(v_run, 'shop', 'One'), pg_temp.fp_starts(v_run, 'shop', 'Two'), pg_temp.fp_starts(v_run, 'portal', 'Three'),
		pg_temp.fp_starts(v_run, 'portal', 'Four')];
	perform pg_temp.base_assert((select bool_and(public.qorpera_binding_plan(claude_binding_id) = pg_temp.cis('login')::uuid)
		from public.qorpera_surface_sessions where id = any (v)), '2: what it starts is on the same plan');
	perform pg_temp.fp_pass();
	perform pg_temp.fp_expect('running running queued queued', '2: the check-in has the third place while it works', variadic v);
	perform pg_temp.cwf_end(v_run);
	perform pg_temp.fp_pass();
	perform pg_temp.fp_expect('running running running queued', '2: and leaves it to the next work', variadic v);
	v_said := public.qorpera_places_note(pg_temp.clp_company());
	perform pg_temp.base_assert(position('shop ' || v[1] || ' (at work)' in v_said) > 0 and position('portal ' || v[4] || ' (queued)' in v_said) > 0
		and v_said like '%3 at work now%0 places are free%waits until a place is free%', '2: the whole company is in the message: ' || v_said);

	v_mine := pg_temp.fp_own('shop', 'Mine');
	perform pg_temp.fp_pass();
	perform pg_temp.fp_expect('running queued', '3: a member''s own session is never held back', v_mine, v[4]);
	v_talk := pg_temp.cis_post(pg_temp.cis_dana(), pg_temp.cwf_alice(), 'Build a page');
	v_asked := pg_temp.fp_starts(v_talk, 'shop', 'Asked for');
	perform pg_temp.fp_pass();
	perform pg_temp.fp_expect('running queued', '3: nor what a member asks for in a chat', v_asked, v[4]);
	perform pg_temp.base_assert(public.qorpera_places_used(pg_temp.clp_company(), pg_temp.cis('login')::uuid, clock_timestamp()) = 6,
		'3: three sessions, the member''s two and the chat');
	perform pg_temp.cwf_end(v_talk);
	perform pg_temp.fp_ends(v[1], 'needs_input');
	perform pg_temp.fp_ends(v[2], 'needs_input');
	perform pg_temp.fp_pass();
	perform pg_temp.fp_expect('queued', '3: the company waits while members fill its places', v[4]);
	perform pg_temp.fp_ends(v_mine, 'needs_input');
	perform pg_temp.fp_pass();
	perform pg_temp.fp_expect('running', '3: and goes on when one is free', v[4]);
	perform pg_temp.fp_last_look('5 hours');
	perform pg_temp.base_assert(not pg_temp.fp_looks(), '3: nobody looks while all places are taken');
	perform pg_temp.fp_places(4);
	perform pg_temp.base_assert(pg_temp.fp_looks(), '3: one more place brings a look');
end $$;
rollback to savepoint fp_named;

do $$
declare v_wait interval; v uuid[];
begin
	foreach v_wait in array array[interval '10 minutes', interval '30 minutes', interval '1 hour', interval '2 hours', interval '4 hours',
		interval '4 hours'] loop
		perform pg_temp.fp_last_look(v_wait - interval '1 minute');
		perform pg_temp.base_assert(not pg_temp.fp_looks(), '4: too soon before ' || v_wait);
		perform pg_temp.fp_last_look(v_wait + interval '1 minute');
		perform pg_temp.base_assert(pg_temp.fp_looks(), '4: a look that starts nothing makes the next one wait ' || v_wait);
	end loop;
	v := array[pg_temp.fp_company('shop', 'At last')];
	perform pg_temp.fp_last_look('2 minutes');
	perform pg_temp.fp_pass();
	perform pg_temp.fp_expect('running', '4: work starts', variadic v);
	perform pg_temp.fp_last_look('11 minutes');
	perform pg_temp.base_assert(pg_temp.fp_looks(), '4: and the next look is ten minutes away again');
end $$;
rollback to savepoint fp_named;

do $$
declare v uuid[]; v_next uuid; v_round integer;
begin
	v := array[pg_temp.fp_company('shop', 'One'), pg_temp.fp_company('shop', 'Two')];
	for v_round in 1..2 loop
		perform pg_temp.fp_last_look('2 minutes');
		perform pg_temp.fp_pass();
		perform pg_temp.fp_ends(v[1], 'failed');
		perform pg_temp.fp_ends(v[2], 'failed');
	end loop;
	perform pg_temp.fp_expect('failed failed', '5: both fail, after one retry each', variadic v);
	perform pg_temp.base_assert(pg_temp.fp_count('failed') = 2, '5: a retry is no failure of its own');
	v_next := pg_temp.fp_company('portal', 'Next');
	update public.qorpera_surface_sessions set state = 'queued', turn_member_initiated = false, retry_count = 0 where id = v[1];
	perform pg_temp.fp_last_look('29 minutes');
	perform pg_temp.base_assert(not pg_temp.fp_looks(), '5: after two failures in a row nobody looks for half an hour');
	perform pg_temp.fp_expect('queued queued', '5: and no work starts, new or tried again', v_next, v[1]);
	update public.qorpera_fill_places_log set at = at - interval '31 minutes';
	perform pg_temp.fp_pass();
	perform pg_temp.fp_expect('queued running', '5: then one goes first', v_next, v[1]);
	perform pg_temp.fp_pass();
	perform pg_temp.fp_expect('queued', '5: and the rest waits to see how it goes', v_next);
	perform pg_temp.fp_ends(v[1], 'needs_input');
	perform pg_temp.base_assert((select failures = 0 and look_wait = interval '10 minutes' and retry_from = '-infinity'
		from public.qorpera_fill_places_pace(pg_temp.clp_company())), '5: work that ends well ends the wait');
	perform pg_temp.fp_pass();
	perform pg_temp.fp_expect('running', '5: and all goes on', v_next);
end $$;
rollback to savepoint fp_named;

create function pg_temp.fp_quiet(p_step text) returns void language plpgsql as $$
begin
	perform pg_temp.base_assert(not pg_temp.fp_looks() and pg_temp.fp_count('look') = 0, '6: ' || p_step);
end $$;
savepoint fp_quiet;
insert into public.qorpera_company_execution_pauses(profile_id, paused_by_user_id) values (pg_temp.clp_company(), pg_temp.cis_dana());
select pg_temp.fp_quiet('a paused company looked') \g /dev/null
rollback to savepoint fp_quiet;
create or replace function public.qorpera_company_unattended(p_company_id uuid) returns boolean language sql as 'select true';
select pg_temp.fp_quiet('a company at rest looked') \g /dev/null
rollback to savepoint fp_quiet;
create or replace function public.qorpera_company_at_zero(p_profile_id uuid, p_at timestamptz) returns boolean language sql as 'select true';
select pg_temp.fp_quiet('a company without computer hours looked') \g /dev/null
rollback to savepoint fp_quiet;
select pg_temp.cis_refuse(pg_temp.cis('login')::uuid) \g /dev/null
select pg_temp.fp_quiet('a login that needs a new sign-in was used') \g /dev/null
rollback to savepoint fp_quiet;
update public.qorpera_surface_automations set enabled = false, status = 'paused', next_run_at = null where key = 'cofounder-pulse';
select pg_temp.fp_quiet('a check-in that is switched off came') \g /dev/null
rollback to savepoint fp_quiet;
select pg_temp.base_assert(pg_temp.fp_looks(), '6: and all others look') \g /dev/null
rollback to savepoint fp_named;

do $$
declare v_new uuid; v_other uuid; v_old uuid; v_title text; v_mine uuid; v_said text; v_turn jsonb;
begin
	perform pg_temp.fp_last_look('2 minutes');
	v_old := pg_temp.fp_company('shop', 'A');
	v_turn := pg_temp.cis_turn(v_old);
	perform pg_temp.cis_change(v_old, 'A', '2', 'src/a.tsx');
	perform pg_temp.cis_done(v_turn, '2');
	perform pg_temp.fp_expect('ready', '7: a real turn ends', v_old);
	perform pg_temp.fp_settle();
	foreach v_title in array array['B', 'C', 'D', 'E'] loop perform pg_temp.fp_finished('shop', v_title); end loop;
	perform pg_temp.fp_last_look('2 minutes');
	v_new := pg_temp.fp_company('shop', 'Sixth');
	v_other := pg_temp.fp_company('portal', 'Elsewhere');
	perform pg_temp.fp_pass();
	perform pg_temp.fp_expect('queued running', '7: five finished things in an area keep new work out of it, and only there', v_new, v_other);
	v_said := public.qorpera_places_note(pg_temp.clp_company());
	perform pg_temp.base_assert(v_said like '%Finished work that waits for a member''s yes: shop 5.%'
		and v_said like '%Start no new session in shop until%', '7: the Co-Founder is told: ' || v_said);
	perform pg_temp.fp_last_look('11 minutes');
	perform pg_temp.base_assert(pg_temp.fp_looks(), '7: what waits there keeps nobody from looking elsewhere');
	update public.qorpera_surface_sessions set state = 'queued', turn_member_initiated = false where id = v_old;
	perform pg_temp.fp_finished('shop', 'F');
	v_mine := pg_temp.fp_own('shop', 'Mine');
	perform pg_temp.fp_last_look('2 minutes');
	perform pg_temp.fp_places(9);
	perform pg_temp.fp_pass();
	perform pg_temp.fp_expect('running running queued', '7: work already begun there may be revised, and a member starts what they like',
		v_old, v_mine, v_new);
	update public.qorpera_fill_places_companies set finished_limit = 6;
	perform pg_temp.fp_pass();
	perform pg_temp.fp_expect('running', '7: the number is one setting', v_new);
end $$;
rollback to savepoint fp_named;

do $$
declare v uuid; v_mine uuid;
begin
	perform pg_temp.fp_places(0, 'plan_used');
	v := pg_temp.fp_company('shop', 'Waits');
	v_mine := pg_temp.fp_own('shop', 'Mine');
	update public.qorpera_surface_automations set next_run_at = clock_timestamp() - interval '1 hour' where id = (pg_temp.fp_pulse()).id;
	perform pg_temp.base_assert(not pg_temp.fp_looks(), '8: without room the check-in waits, also the one at nine');
	perform pg_temp.fp_expect('queued running', '8: and so does the company''s work, but not a member''s', v, v_mine);
	perform pg_temp.fp_ends(v_mine, 'needs_input');
	perform pg_temp.fp_places(2);
	perform pg_temp.base_assert(pg_temp.fp_looks(), '8: with room it comes');
	perform pg_temp.fp_expect('running', '8: and the work starts', v);

	perform pg_temp.fp_places(null, 'no_reading');
	perform pg_temp.fp_last_look('5 hours');
	perform pg_temp.base_assert(not pg_temp.fp_looks(), '8: an unread plan is not filled');
end $$;
rollback to savepoint fp_named;

do $$
begin
	delete from public.qorpera_plan_shares;
	perform pg_temp.cis_member(pg_temp.clp_owner(), format('select public.qorpera_set_plan_share(%L, %L, 100)', pg_temp.clp_company(), pg_temp.cwf_one()));
	insert into public.qorpera_plan_rooms(share_id, hour, places, target, why, reckoned_at)
	select id, date_trunc('hour', clock_timestamp()), 5, 5, 'ready', clock_timestamp() from public.qorpera_plan_shares
	on conflict (share_id, hour) do update set places = 5;
	perform pg_temp.base_assert((select count(*) from public.qorpera_plan_rooms where places = 5) = 1, '9: a colleague''s plan has room');
	perform pg_temp.base_assert(not pg_temp.fp_looks() and pg_temp.fp_count('look') = 0, '9: and brings no work to it or to the owner''s own');
end $$;
rollback to savepoint fp_named;

create or replace function public.qorpera_fill_places_lock(p_profile_id uuid) returns boolean language sql volatile as 'select false';
do $$
declare v uuid := pg_temp.fp_company('shop', 'One'); v_mine uuid := pg_temp.fp_own('shop', 'Mine');
begin
	update public.qorpera_surface_automations set next_run_at = clock_timestamp() - interval '1 minute' where key = 'cofounder-pulse';
	perform pg_temp.base_assert(not pg_temp.fp_looks(), '11: a pass beside another one that decides leaves the look to it');
	perform pg_temp.fp_expect('queued running', '11: and the company''s work, but no member''s', v, v_mine);
end $$;
rollback to savepoint fp_named;

do $$
declare v_run jsonb; v_one uuid; v_two uuid; v_job public.qorpera_surface_jobs%rowtype; v_new uuid;
begin
	perform pg_temp.fp_last_look('11 minutes');
	perform pg_temp.fp_pass();
	v_run := pg_temp.cwf_go(pg_temp.fp_check_in());
	v_one := pg_temp.fp_mission(v_run, 'Six', 6);
	perform pg_temp.cwf_end(v_run);
	perform pg_temp.fp_tracks_run_out();
	perform pg_temp.base_assert(pg_temp.fp_mission_state(v_one) = 'ready', '12: a mission larger than the limit runs to its end: '
		|| pg_temp.fp_mission_state(v_one));
	perform pg_temp.base_assert(public.qorpera_surface_finished_waiting(pg_temp.cis('shop')::uuid) = 1, '12: and is one thing that waits');
	perform pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_ship_mission(%L, %L)', v_one,
		pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_get_mission(%L)', v_one)) ->> 'reviewToken'));
	perform pg_temp.base_assert(public.qorpera_surface_finished_waiting(pg_temp.cis('shop')::uuid) = 0, '12: approved, it waits no more');
	for v_i in 1 .. 6 loop
		update public.qorpera_surface_jobs set status = 'running' where kind = 'land_change' and status = 'queued' returning * into strict v_job;
		perform public.qorpera_surface_complete_merge(v_job.id, 'landed', repeat('1', 40),
			encode(extensions.digest(v_job.id::text, 'sha1'), 'hex'), null, null, null, null, v_job.lease_token);
	end loop;
	perform pg_temp.base_assert(pg_temp.fp_mission_state(v_one) = 'completed', '12: and it lands: ' || pg_temp.fp_mission_state(v_one));
	perform pg_temp.fp_settle();

	perform pg_temp.fp_places(5);
	perform pg_temp.fp_last_look('11 minutes');
	perform pg_temp.fp_pass();
	v_run := pg_temp.cwf_go(pg_temp.fp_check_in());
	v_one := pg_temp.fp_mission(v_run, 'Four', 4);
	v_two := pg_temp.fp_mission(v_run, 'Three', 3);
	perform pg_temp.cwf_end(v_run);
	perform pg_temp.fp_tracks_run_out();
	perform pg_temp.base_assert(pg_temp.fp_mission_state(v_one) = 'ready' and pg_temp.fp_mission_state(v_two) = 'ready',
		'12: two missions in one interface do not lock each other');
	update public.qorpera_fill_places_companies set finished_limit = 2;
	v_new := pg_temp.fp_company('shop', 'New');
	perform pg_temp.fp_last_look('2 minutes');
	perform pg_temp.fp_pass();
	perform pg_temp.fp_expect('queued', '12: missions that are ready to approve count towards the limit', v_new);
end $$;
rollback to savepoint fp_named;

do $$
declare v_talk jsonb; v_run jsonb; v_mission uuid; v_ids uuid[]; v_late uuid; v_own uuid;
begin
	perform pg_temp.fp_places(0, 'plan_used');
	v_talk := pg_temp.cis_post(pg_temp.cis_dana(), pg_temp.cwf_alice(), 'Do this as a mission');
	v_mission := pg_temp.fp_mission(v_talk, 'Asked', 2, jsonb_build_array(jsonb_build_object('taskKey', 'late', 'surfaceId', pg_temp.cis('shop'),
		'title', 'Late', 'prompt', 'Late', 'reviewPolicy', 'none', 'dependsOn', '["t1", "t2"]'::jsonb)));
	perform pg_temp.cwf_end(v_talk);
	perform pg_temp.fp_pass();
	select array_agg(id order by title) into v_ids from public.qorpera_surface_sessions where mission_id = v_mission;
	perform pg_temp.fp_expect('running running', '13: the tasks of a mission a member asks for in a chat are never held back', variadic v_ids);
	perform pg_temp.fp_track_over(v_ids[1]);
	perform pg_temp.fp_track_over(v_ids[2]);
	perform pg_temp.fp_pass();
	select id into strict v_late from public.qorpera_surface_sessions where mission_id = v_mission and title = 'Late';
	perform pg_temp.fp_expect('running', '13: nor one that begins later', v_late);

	v_run := pg_temp.cwf_go(pg_temp.fp_check_in());
	perform pg_temp.cis_host(v_run, 'qorpera_native_mission_add_tasks', jsonb_build_object('p_mission_id', v_mission, 'p_tasks', jsonb_build_array(
		jsonb_build_object('taskKey', 'own', 'surfaceId', pg_temp.cis('shop'), 'title', 'Own', 'prompt', 'Own', 'reviewPolicy', 'none'))));
	perform pg_temp.fp_pass();
	select id into strict v_own from public.qorpera_surface_sessions where mission_id = v_mission and title = 'Own';
	perform pg_temp.fp_expect('queued', '13: but what the Co-Founder adds to it by itself waits', v_own);

	perform pg_temp.cwf_end(v_run);
end $$;
rollback to savepoint fp_named;

create function pg_temp.fp_again(p_run jsonb, p_waits boolean, p_step text) returns void language plpgsql as $$
declare v_locks bigint := (select count(*) from pg_catalog.pg_locks where pid = pg_backend_pid() and locktype = 'advisory');
begin
	perform pg_temp.base_assert(public.qorpera_run_waits_for_place((p_run ->> 'runId')::uuid, clock_timestamp()) = p_waits, '14: ' || p_step);
	perform pg_temp.base_assert((select count(*) from pg_catalog.pg_locks where pid = pg_backend_pid() and locktype = 'advisory') = v_locks,
		'14: and no lock is taken');
end $$;
do $$
declare v_run jsonb := pg_temp.cwf_go(pg_temp.fp_check_in()); v_own uuid; v_turn jsonb; v_talk jsonb; v_mission uuid; v_asked jsonb; v_report jsonb;
begin
	v_own := pg_temp.fp_starts(v_run, 'shop', 'Own');
	perform pg_temp.cwf_end(v_run);
	perform pg_temp.fp_last_look('2 minutes');
	v_turn := pg_temp.cis_turn(v_own);
	perform pg_temp.fp_again(v_turn, false, 'with a free place the company''s work starts again');
	perform pg_temp.fp_places(2);
	perform pg_temp.fp_again(v_turn, false, 'also with one');
	perform pg_temp.fp_company('portal', 'In line');
	perform pg_temp.fp_again(v_turn, true, 'but not before what already waits in line');
	perform pg_temp.fp_places(0);
	perform pg_temp.fp_again(v_turn, true, 'and not without a place');
	perform pg_temp.fp_again(v_run, false, 'a routine run never waits');

	v_talk := pg_temp.cis_post(pg_temp.cis_dana(), pg_temp.cwf_alice(), 'Do this as a mission');
	v_mission := pg_temp.fp_mission(v_talk, 'Asked', 1);
	perform pg_temp.cwf_end(v_talk);
	v_asked := pg_temp.cis_turn((select id from public.qorpera_surface_sessions where mission_id = v_mission));
	perform pg_temp.fp_again(v_asked, false, 'a track of a mission a member asked for never waits');
	perform pg_temp.fp_again(v_talk, false, 'nor a chat');

	perform public.qorpera_surface_complete_session_turn(v_own, 'needs_input', 'Which one?', '{"text":"Which one?"}', null, null,
		(pg_temp.cis_session(v_own)).lease_token);
	perform pg_temp.c4_end_job((v_turn ->> 'runId')::uuid, 'completed');
	v_report := pg_temp.cwf_go(pg_temp.cis_escalation(v_own));
	perform pg_temp.fp_again(v_report, false, 'nor the run that answers a report');
	perform pg_temp.cwf_end(v_report);

	delete from public.qorpera_fill_places_companies;
	perform pg_temp.fp_again(v_turn, false, 'nor anything in a company nobody named');
end $$;
rollback to savepoint fp_named;

do $$
declare v_run jsonb; v_mission uuid; v_ids uuid[]; v_shop uuid := pg_temp.cis('shop')::uuid;
begin
	v_run := pg_temp.cwf_go(pg_temp.fp_check_in());
	v_mission := pg_temp.fp_mission(v_run, 'Critic', 2);
	perform pg_temp.cwf_end(v_run);
	perform pg_temp.fp_last_look('2 minutes');
	perform pg_temp.fp_pass();
	select array_agg(id order by title) into v_ids from public.qorpera_surface_sessions where mission_id = v_mission;
	update public.qorpera_surface_sessions set review_policy = 'critic', checks_summary = '{"status":"passed","summary":"Passed"}'
	where id = any (v_ids);
	perform public.qorpera_surface_complete_session_turn(track.id, 'ready', 'Done.', null, null, null, track.lease_token)
	from public.qorpera_surface_sessions as track where track.id = any (v_ids);
	perform pg_temp.fp_expect('needs_input needs_input', '15: both tracks wait for their critic', variadic v_ids);
	perform pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_cancel_mission(%L)', v_mission));
	perform pg_temp.fp_expect('failed failed', '15: a member cancels the mission', variadic v_ids);
	perform pg_temp.base_assert(pg_temp.fp_count('done') = 2 and pg_temp.fp_count('failed') = 0, '15: and that is no failure of the company''s work');
	perform pg_temp.fp_settle();

	v_run := pg_temp.cwf_go(pg_temp.fp_check_in());
	v_mission := pg_temp.fp_mission(v_run, 'Parts', 3);
	perform pg_temp.cwf_end(v_run);
	perform pg_temp.fp_last_look('2 minutes');
	perform pg_temp.fp_pass();
	select array_agg(id order by title) into v_ids from public.qorpera_surface_sessions where mission_id = v_mission;
	perform pg_temp.fp_track_over(v_ids[1]);
	perform pg_temp.fp_track_over(v_ids[2]);
	perform pg_temp.base_assert(public.qorpera_surface_finished_waiting(v_shop) = 0, '15: while it runs a mission is nothing that waits');
	perform pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_discard_surface_session(%L)', v_ids[3]));
	perform pg_temp.base_assert(pg_temp.fp_mission_state(v_mission) = 'failed' and public.qorpera_surface_finished_waiting(v_shop) = 1,
		'15: discarded in part it is one thing that waits for a member: ' || pg_temp.fp_mission_state(v_mission));
	perform pg_temp.base_assert(public.qorpera_places_note(pg_temp.clp_company()) like '%waits for a member''s yes: shop 1%', '15: and the Co-Founder is told');
end $$;
rollback to savepoint fp_named;

do $$
declare v_run jsonb; v_mission uuid; v_states text;
begin
	perform pg_temp.fp_last_look('11 minutes');
	perform pg_temp.fp_pass();
	v_run := pg_temp.cwf_go(pg_temp.fp_check_in());
	v_mission := (pg_temp.cis_host(v_run, 'qorpera_native_mission_create', jsonb_build_object('p_title', 'Prove it', 'p_goal', 'Prove it',
		'p_tasks', (select jsonb_agg(jsonb_build_object('taskKey', 't' || n, 'surfaceId', pg_temp.cis('shop'), 'title', 'Task ' || n,
			'prompt', 'Task ' || n)) from generate_series(1, 5) as n))) ->> 'id')::uuid;
	perform pg_temp.cwf_end(v_run);
	perform pg_temp.fp_pass();
	select string_agg(state, ' ' order by state desc) into v_states from public.qorpera_surface_sessions where mission_id = v_mission;
	perform pg_temp.base_assert(v_states = 'running running running queued queued', '10: a mission of five takes the three free places: ' || coalesce(v_states, 'none'));
end $$;

rollback;
