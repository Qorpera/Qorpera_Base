-- @fixture 856_folder_company_creation.test.sql until "-- 4. No usable login"

create function pg_temp.sss_assert(p_condition boolean, p_message text)
returns void language plpgsql as $$
begin
	if not coalesce(p_condition, false) then
		raise exception 'surface_sessions_stay: %', p_message;
	end if;
end $$;

create function pg_temp.sss_as(p_user_id uuid)
returns void language sql as $$
	select set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', p_user_id)::text, true)::text::void
$$;

create function pg_temp.sss_remove(p_user uuid, p_session uuid)
returns jsonb language plpgsql as $$
declare v_result jsonb;
begin
	perform pg_temp.sss_as(p_user);
	set local role authenticated;
	v_result := public.qorpera_remove_surface_session(p_session);
	reset role;
	return v_result;
end $$;

create function pg_temp.sss_refused(p_user uuid, p_session uuid, p_state text)
returns void language plpgsql as $$
begin
	perform pg_temp.sss_as(p_user);
	set local role authenticated;
	begin
		perform public.qorpera_remove_surface_session(p_session);
	exception when others then
		reset role;
		if sqlstate is distinct from p_state then
			raise exception 'surface_sessions_stay: expected %, got % (%)', p_state, sqlstate, sqlerrm;
		end if;
		return;
	end;
	reset role;
	raise exception 'surface_sessions_stay: expected % for %', p_state, p_session;
end $$;

create function pg_temp.sss_read(p_user uuid, p_surface uuid)
returns jsonb language plpgsql as $$
declare v_result jsonb;
begin
	perform pg_temp.sss_as(p_user);
	set local role authenticated;
	v_result := public.qorpera_get_surface_workspace(p_surface);
	reset role;
	return v_result;
end $$;

create function pg_temp.sss_listed(p_read jsonb, p_list text, p_session uuid)
returns jsonb language sql as $$
	select e from jsonb_array_elements(p_read -> p_list) e where e ->> 'id' = p_session::text
$$;

do $$
declare
	v_claim jsonb := current_setting('qorpera_test.claim')::jsonb;
	v_anna constant uuid := '85600000-0000-4000-8000-000000000001';
	v_vic constant uuid := '14400000-0000-4000-8000-000000000003';
	v_out constant uuid := '14400000-0000-4000-8000-000000000004';
	v_company uuid := (v_claim ->> 'profileId')::uuid;
	v_note uuid;
	v_site uuid;
	v_approved uuid;
	v_tossed uuid;
	v_working uuid;
	v_landing uuid;
	v_hidden uuid;
	v_early uuid;
	v_variant uuid;
	v_removed_at timestamptz;
	v_read jsonb;
	v_result jsonb;
begin
	update public.qorpera_surface_settings set enabled = true, updated_at = clock_timestamp() where singleton = true;
	insert into auth.users(id, email) values (v_vic, 'vic-sss@example.test'), (v_out, 'out-sss@example.test');
	insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role)
	values (v_company, v_vic, 'vic-sss@example.test', 'Vic', 'viewer');

	perform pg_temp.sss_assert(
		has_function_privilege('authenticated', 'public.qorpera_remove_surface_session(uuid)', 'EXECUTE')
			and not has_function_privilege('anon', 'public.qorpera_remove_surface_session(uuid)', 'EXECUTE'),
		'only a signed-in member reaches the call'
	);

	perform pg_temp.sss_as(v_anna);
	set local role authenticated;
	v_note := (public.qorpera_create_surface(
		v_company, 'Launch Note', 'launch-note', 'studio', 'report', 'figure:book', null, 'surfaces/launch-note', null, false
	) ->> 'id')::uuid;
	v_site := (public.qorpera_create_surface(
		v_company, 'Website', 'website', 'live_build', 'website', 'globe', '#0a84ff', null, null, false
	) ->> 'id')::uuid;
	v_approved := (public.qorpera_start_surface_session(v_note, 'Fix a typo', 'Typo') ->> 'id')::uuid;
	v_tossed := (public.qorpera_start_surface_session(v_note, 'Add the wordmark', 'Wordmark') ->> 'id')::uuid;
	v_working := (public.qorpera_start_surface_session(v_note, 'Bigger title', 'Title') ->> 'id')::uuid;
	v_landing := (public.qorpera_start_surface_session(v_note, 'New footer', 'Footer') ->> 'id')::uuid;
	v_hidden := (public.qorpera_start_surface_session(v_note, 'Keep in step', 'Sync') ->> 'id')::uuid;
	v_early := (public.qorpera_start_surface_session(v_note, 'Shorter intro', 'Intro') ->> 'id')::uuid;
	v_variant := (public.qorpera_start_surface_session(
		v_site, 'Try two looks', 'Looks', 'member', null, null, 2, 'Two looks'
	) ->> 'id')::uuid;
	reset role;
	update public.qorpera_surface_sessions
	set state = 'ready', has_active_chat = true, lease_token = null, lease_expires_at = null
	where id in (v_approved, v_tossed, v_working, v_landing, v_hidden);
	update public.qorpera_surface_sessions set is_internal = true where id = v_hidden;
	update public.qorpera_surface_sessions
	set state = 'completed', has_active_chat = false, lease_token = null, lease_expires_at = null,
		closed_at = clock_timestamp() - interval '1 hour'
	where id = v_early;
	insert into public.qorpera_surface_changes(profile_id, surface_id, session_id, seq, title, status)
	values
		(v_company, v_note, v_approved, 1, 'Typo fixed', 'merged'),
		(v_company, v_note, v_tossed, 1, 'Wordmark in the header', 'staged'),
		(v_company, v_note, v_working, 1, 'Bigger title', 'staged'),
		(v_company, v_note, v_landing, 1, 'New footer', 'merging'),
		(v_company, v_note, v_early, 1, 'Shorter intro', 'merged');

	v_read := pg_temp.sss_read(v_anna, v_note);
	perform pg_temp.sss_assert(
		pg_temp.sss_listed(v_read, 'activeSessions', v_working) ? 'removedAt'
			and pg_temp.sss_listed(v_read, 'activeSessions', v_working) ->> 'removedAt' is null,
		'a session says that it is not removed: ' || coalesce(pg_temp.sss_listed(v_read, 'activeSessions', v_working)::text, 'missing')
	);

	perform pg_temp.sss_as(v_anna);
	set local role authenticated;
	v_result := public.qorpera_set_session_chat_open(v_approved, false);
	perform public.qorpera_discard_surface_session(v_tossed);
	reset role;
	v_read := pg_temp.sss_read(v_anna, v_note);
	perform pg_temp.sss_assert(
		v_result ->> 'state' = 'completed'
			and pg_temp.sss_listed(v_read, 'recentHistory', v_approved) ->> 'removedAt' is null
			and pg_temp.sss_listed(v_read, 'recentHistory', v_approved) ->> 'state' = 'completed',
		'an approved session that was left stays in the read, not removed'
	);
	perform pg_temp.sss_assert(
		pg_temp.sss_listed(v_read, 'recentHistory', v_tossed) ->> 'state' = 'discarded'
			and pg_temp.sss_listed(v_read, 'recentHistory', v_tossed) ->> 'removedAt' is null,
		'a session whose work was thrown away stays in the read, not removed'
	);

	perform pg_temp.sss_refused(v_vic, v_tossed, '42501');
	perform pg_temp.sss_refused(v_out, v_tossed, '42501');
	perform pg_temp.sss_refused(v_anna, '14400000-0000-4000-8000-0000000000ff', 'P0002');
	perform pg_temp.sss_refused(v_anna, v_hidden, 'P0002');
	perform pg_temp.sss_refused(v_anna, v_variant, '55000');
	perform pg_temp.sss_refused(v_anna, v_landing, '55000');
	perform pg_temp.sss_assert(
		(select count(*) from public.qorpera_surface_sessions where removed_at is not null) = 0
			and (select state from public.qorpera_surface_sessions where id = v_landing) = 'ready'
			and (select status from public.qorpera_surface_changes where session_id = v_landing) = 'merging',
		'a refused call removes nothing and stops nothing'
	);

	v_result := pg_temp.sss_remove(v_anna, v_tossed);
	v_read := pg_temp.sss_read(v_anna, v_note);
	perform pg_temp.sss_assert(
		v_result ->> 'removedAt' is not null
			and pg_temp.sss_listed(v_read, 'recentHistory', v_tossed) is null
			and pg_temp.sss_listed(v_read, 'activeSessions', v_tossed) is null,
		'a removed session that landed nothing leaves the read: ' || v_result::text
	);

	v_result := pg_temp.sss_remove(v_anna, v_approved);
	select removed_at into strict v_removed_at from public.qorpera_surface_sessions where id = v_approved;
	v_read := pg_temp.sss_read(v_anna, v_note);
	perform pg_temp.sss_assert(
		v_result ->> 'state' = 'completed'
			and pg_temp.sss_listed(v_read, 'recentHistory', v_approved) ->> 'removedAt' is not null
			and (select status from public.qorpera_surface_changes where session_id = v_approved) = 'merged',
		'a removed session that landed work stays in the read, marked removed, and its work stays landed'
	);
	perform pg_temp.sss_assert(
		pg_temp.sss_remove(v_anna, v_approved) ->> 'state' = 'completed'
			and (select removed_at from public.qorpera_surface_sessions where id = v_approved) = v_removed_at,
		'a second call answers the same and keeps the first time'
	);

	perform pg_temp.sss_assert(
		(select array_agg(e ->> 'id' order by ord)
			from jsonb_array_elements(v_read -> 'recentHistory') with ordinality as h(e, ord))
			= array[v_early::text, v_approved::text],
		'a listed session comes before a removed one that closed after it: ' || (v_read -> 'recentHistory')::text
	);

	insert into public.qorpera_surface_sessions
	select (jsonb_populate_record(
		null::public.qorpera_surface_sessions,
		to_jsonb(s) || jsonb_build_object(
			'id', gen_random_uuid(), 'title', 'Older ' || n, 'closed_at', clock_timestamp() - interval '2 hours'
		)
	)).*
	from public.qorpera_surface_sessions s, generate_series(1, 60) n
	where s.id = v_early;
	v_read := pg_temp.sss_read(v_anna, v_note);
	perform pg_temp.sss_assert(
		jsonb_array_length(v_read -> 'recentHistory') = 60
			and pg_temp.sss_listed(v_read, 'recentHistory', v_early) is not null
			and pg_temp.sss_listed(v_read, 'recentHistory', v_approved) is null
			and not exists (
				select 1 from jsonb_array_elements(v_read -> 'recentHistory') e where e ->> 'removedAt' is not null
			),
		'the read holds 60 finished sessions, and a removed one never takes a listed one''s place'
	);
	delete from public.qorpera_surface_sessions where title like 'Older %' and surface_id = v_note;

	v_result := pg_temp.sss_remove(v_anna, v_working);
	v_read := pg_temp.sss_read(v_anna, v_note);
	perform pg_temp.sss_assert(
		v_result ->> 'state' = 'discarded'
			and v_result ->> 'removedAt' is not null
			and (select status from public.qorpera_surface_changes where session_id = v_working) = 'discarded'
			and pg_temp.sss_listed(v_read, 'activeSessions', v_working) is null
			and pg_temp.sss_listed(v_read, 'recentHistory', v_working) is null,
		'removing a session with waiting work throws that work away and takes the session out of the read'
	);

	perform pg_temp.sss_as(v_anna);
	set local role authenticated;
	v_result := public.qorpera_reply_surface_session(v_approved, 'One more thing', true, null);
	reset role;
	v_read := pg_temp.sss_read(v_anna, v_note);
	perform pg_temp.sss_assert(
		v_result ->> 'state' = 'queued'
			and (select removed_at is null and closed_at is null from public.qorpera_surface_sessions where id = v_approved)
			and pg_temp.sss_listed(v_read, 'activeSessions', v_approved) ->> 'removedAt' is null
			and pg_temp.sss_listed(v_read, 'recentHistory', v_approved) is null,
		'a reply brings a removed session back as a listed, working one: ' || v_result::text
	);
end $$;
