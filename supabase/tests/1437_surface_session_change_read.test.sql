-- @fixture 856_folder_company_creation.test.sql until "-- 4. No usable login"

create function pg_temp.sscr_assert(p_condition boolean, p_message text)
returns void language plpgsql as $$
begin
	if not coalesce(p_condition, false) then
		raise exception 'surface_session_change_read: %', p_message;
	end if;
end $$;

create function pg_temp.sscr_as(p_user_id uuid)
returns void language sql as $$
	select set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', p_user_id)::text, true)::text::void
$$;

create function pg_temp.sscr_whole(p_profile uuid, p_session uuid, p_lease uuid, p_change uuid, p_limit integer)
returns text language plpgsql as $$
declare
	v_page jsonb;
	v_text text := '';
	v_sha text;
	v_pages integer := 0;
begin
	loop
		v_page := public.qorpera_native_surface_read_session_change(
			p_profile, p_session, p_lease, p_change, char_length(v_text), p_limit
		);
		perform pg_temp.sscr_assert(
			v_page ->> 'schema' = 'qorpera.native-surface-session-change/v1'
			and (v_page ->> 'found')::boolean
			and (v_page ->> 'offset')::integer = char_length(v_text)
			and char_length(v_page ->> 'text') <= p_limit
			and (v_sha is null or v_sha = v_page ->> 'sha256'),
			'every piece names its change, its place and the same whole: ' || left(v_page::text, 300)
		);
		v_sha := v_page ->> 'sha256';
		v_text := v_text || (v_page ->> 'text');
		v_pages := v_pages + 1;
		exit when char_length(v_text) >= (v_page ->> 'totalChars')::integer;
		perform pg_temp.sscr_assert(v_pages < 2000 and char_length(v_page ->> 'text') > 0, 'the pieces come to an end');
	end loop;
	perform pg_temp.sscr_assert(
		char_length(v_text) = (v_page ->> 'totalChars')::integer
		and encode(sha256(convert_to(v_text, 'UTF8')), 'hex') = v_sha,
		'the joined pieces are the whole the pieces named'
	);
	return v_text;
end $$;

do $$
declare
	v_claim jsonb := current_setting('qorpera_test.claim')::jsonb;
	v_owner constant uuid := '85600000-0000-4000-8000-000000000001';
	v_profile uuid := (v_claim ->> 'profileId')::uuid;
	v_surface uuid;
	v_code_surface uuid;
	v_session uuid;
	v_other_session uuid;
	v_code_session uuid;
	v_lease uuid := extensions.gen_random_uuid();
	v_code_lease uuid := extensions.gen_random_uuid();
	v_page_text constant text := repeat('Fokus måles, ro mærkes 🧘 ', 466);
	v_change uuid;
	v_changes uuid[] := '{}'::uuid[];
	v_other_change uuid;
	v_code_change uuid;
	v_turn jsonb;
	v_whole integer;
	v_cut integer;
	v_item jsonb;
	v_row public.qorpera_surface_changes%rowtype;
	v_read jsonb;
	v_page jsonb;
	v_errcode text;
	v_i integer;
begin
	perform pg_temp.sscr_assert(
		not has_function_privilege('anon', 'public.qorpera_native_surface_read_session_change(uuid,uuid,uuid,uuid,integer,integer)', 'EXECUTE')
		and not has_function_privilege('authenticated', 'public.qorpera_native_surface_read_session_change(uuid,uuid,uuid,uuid,integer,integer)', 'EXECUTE')
		and has_function_privilege('service_role', 'public.qorpera_native_surface_read_session_change(uuid,uuid,uuid,uuid,integer,integer)', 'EXECUTE'),
		'only the service role may call the change read'
	);
	perform pg_temp.sscr_assert(
		exists (
			select 1 from public.qorpera_native_host_calls c
			where c.name = 'qorpera_native_surface_read_session_change' and c.scope = 'profile' and c.budget = 'standard'
		),
		'the native host may make the call for its own company, in the standard budget'
	);

	update public.qorpera_surface_settings set enabled = true, updated_at = clock_timestamp() where singleton = true;

	insert into public.qorpera_surfaces(profile_id, slug, title, surface_group, archetype, source_kind, folder_root, status)
	values (v_profile, 'sscr-plan', 'Plan', 'products', 'studio', 'folder', 'surfaces/sscr-plan', 'active')
	returning id into v_surface;
	insert into public.qorpera_surfaces(
		profile_id, slug, title, surface_group, archetype, source_kind, repository_key, live_head_sha, status
	)
	values (v_profile, 'sscr-site', 'Website', 'products', 'live_build', 'code_repo', 'sscr-site', repeat('a', 40), 'active')
	returning id into v_code_surface;

	perform pg_temp.sscr_as(v_owner);
	v_session := (public.qorpera_start_surface_session(v_surface, 'Write the thirteen pages', 'Pages') ->> 'id')::uuid;
	v_other_session := (public.qorpera_start_surface_session(v_surface, 'A separate change', 'Other') ->> 'id')::uuid;
	v_code_session := (public.qorpera_start_surface_session(v_code_surface, 'A code change', 'Code') ->> 'id')::uuid;
	update public.qorpera_surface_sessions
	set state = 'running', lease_token = v_lease, lease_expires_at = clock_timestamp() + interval '5 minutes'
	where id = v_session;

	for v_i in 1..13 loop
		v_change := (public.qorpera_native_surface_record_change(
			v_profile, v_session, 'Page ' || v_i, 'A made-up page.', 'folder_patch', null, null, '{}'::uuid[],
			array['pages/page-' || v_i || '.md'], null,
			jsonb_build_object(
				'ops', jsonb_build_array(jsonb_build_object(
					'op', 'write_text', 'path', 'pages/page-' || v_i || '.md',
					'content', 'Page ' || v_i || E'\n' || v_page_text
				)),
				'baseFiles', jsonb_build_object('pages/page-' || v_i || '.md', case when v_i = 13 then 'Saved page 13' end)
			),
			false, v_lease
		) ->> 'changeId')::uuid;
		v_changes := v_changes || v_change;
	end loop;

	v_turn := public.qorpera_native_surface_read_session_turn(v_profile, v_session, v_lease);
	select
		count(*) filter (where jsonb_typeof(item -> 'patchManifest') = 'array'),
		count(*) filter (where (item ->> 'truncated')::boolean and not item ? 'patchManifest')
	into v_whole, v_cut
	from jsonb_array_elements(v_turn -> 'sessionOpenChanges') as item;
	perform pg_temp.sscr_assert(
		jsonb_array_length(v_turn -> 'sessionOpenChanges') = 13 and v_whole = 2 and v_cut = 11,
		'the turn read carries two of the thirteen waiting changes whole and eleven as titles: whole ' || v_whole || ', cut ' || v_cut
	);

	for v_item in select item from jsonb_array_elements(v_turn -> 'sessionOpenChanges') as item
		where (item ->> 'truncated')::boolean
	loop
		select * into strict v_row from public.qorpera_surface_changes where id = (v_item ->> 'changeId')::uuid;
		v_read := pg_temp.sscr_whole(v_profile, v_session, v_lease, v_row.id, 48000)::jsonb;
		perform pg_temp.sscr_assert(
			v_read -> 'patchManifest' = v_row.patch_manifest and v_read -> 'baseFiles' = coalesce(v_row.base_files, 'null'::jsonb),
			'a cut change is handed over whole: ' || v_row.title
		);
	end loop;

	select * into strict v_row from public.qorpera_surface_changes where id = v_changes[13];
	v_read := pg_temp.sscr_whole(v_profile, v_session, v_lease, v_changes[13], 997)::jsonb;
	perform pg_temp.sscr_assert(
		v_read -> 'patchManifest' = v_row.patch_manifest
		and v_read #>> '{patchManifest,0,content}' = 'Page 13' || E'\n' || v_page_text
		and v_read #>> '{baseFiles,pages/page-13.md}' = 'Saved page 13',
		'small pieces that end inside runs of letters outside ASCII and emoji join to the same whole'
	);
	v_page := public.qorpera_native_surface_read_session_change(v_profile, v_session, v_lease, v_changes[13], 5000000, 48000);
	perform pg_temp.sscr_assert(
		(v_page ->> 'found')::boolean and v_page ->> 'text' = '' and (v_page ->> 'totalChars')::integer > 11000,
		'a place past the end gives an empty piece and the whole''s length'
	);

	for v_i in 14..34 loop
		v_change := (public.qorpera_native_surface_record_change(
			v_profile, v_session, 'Page ' || v_i, repeat('Resumé ', 80) || v_i, 'folder_patch', null, null, '{}'::uuid[],
			array['pages/page-' || v_i || '.md'], null,
			jsonb_build_object('ops', jsonb_build_array(jsonb_build_object(
				'op', 'write_text', 'path', 'pages/page-' || v_i || '.md', 'content', 'Page ' || v_i
			))),
			false, v_lease
		) ->> 'changeId')::uuid;
		v_changes := v_changes || v_change;
	end loop;
	v_turn := public.qorpera_native_surface_read_session_turn(v_profile, v_session, v_lease);
	perform pg_temp.sscr_assert(
		jsonb_array_length(v_turn -> 'sessionOpenChanges') = 32
		and v_turn #>> '{sessionOpenChanges,31,changeId}' = v_changes[32]::text
		and not exists (
			select 1 from jsonb_array_elements(v_turn -> 'sessionOpenChanges') as item
			where item ->> 'changeId' in (v_changes[33]::text, v_changes[34]::text)
		),
		'the turn read lists the first thirty-two of thirty-four waiting changes and nothing of the last two'
	);
	v_page := public.qorpera_native_surface_read_session_change(v_profile, v_session, v_lease, v_changes[32], 0, 1);
	perform pg_temp.sscr_assert(
		v_page ->> 'nextChangeId' = v_changes[33]::text and char_length(v_page ->> 'text') = 1
		and (v_page ->> 'seq')::integer = 32 and v_page ->> 'title' = 'Page 32' and v_page ->> 'status' = 'staged',
		'one character of the last listed change names the thirty-third: ' || (v_page - 'text')::text
	);
	v_page := public.qorpera_native_surface_read_session_change(v_profile, v_session, v_lease, v_changes[33]);
	perform pg_temp.sscr_assert(
		v_page ->> 'nextChangeId' = v_changes[34]::text
		and (v_page ->> 'seq')::integer = 33 and v_page ->> 'title' = 'Page 33'
		and octet_length(v_page ->> 'summary') between 300 and 320 and v_page ->> 'summary' like 'Resumé Resumé %'
		and v_page -> 'optionGroupKey' = 'null'::jsonb and v_page -> 'previewBaseChangeIds' = '[]'::jsonb
		and (v_page ->> 'text')::jsonb #>> '{patchManifest,0,content}' = 'Page 33',
		'the thirty-third change comes whole with its name, a summary cut to 320 bytes, and the next one: ' || (v_page - 'text')::text
	);
	v_page := public.qorpera_native_surface_read_session_change(v_profile, v_session, v_lease, v_changes[34]);
	perform pg_temp.sscr_assert(
		v_page ? 'nextChangeId' and v_page -> 'nextChangeId' = 'null'::jsonb
		and (v_page ->> 'text')::jsonb #>> '{patchManifest,0,content}' = 'Page 34',
		'the last waiting change names no next one'
	);

	update public.qorpera_surface_changes set status = 'conflicted' where id = v_changes[12];
	perform pg_temp.sscr_assert(
		(public.qorpera_native_surface_read_session_change(v_profile, v_session, v_lease, v_changes[12]) ->> 'found')::boolean,
		'a waiting change in conflict is still the session''s to read'
	);
	update public.qorpera_surface_changes set status = 'discarded' where id = v_changes[11];
	perform pg_temp.sscr_assert(
		public.qorpera_native_surface_read_session_change(v_profile, v_session, v_lease, v_changes[11])
			= jsonb_build_object('schema', 'qorpera.native-surface-session-change/v1', 'changeId', v_changes[11], 'found', false),
		'a change that no longer waits is not handed over'
	);
	perform pg_temp.sscr_assert(
		public.qorpera_native_surface_read_session_change(v_profile, v_session, v_lease, v_changes[10], 0, 1) ->> 'nextChangeId'
			= v_changes[12]::text,
		'the next waiting change is the one after a change that no longer waits'
	);

	v_other_change := (public.qorpera_record_surface_change(
		v_other_session, 'Other session page', 'Not this session''s.', 'folder_patch', null, null, '{}'::uuid[],
		array['pages/other.md'], null,
		jsonb_build_array(jsonb_build_object('op', 'write_text', 'path', 'pages/other.md', 'content', 'Other')), true
	) ->> 'changeId')::uuid;
	perform pg_temp.sscr_assert(
		not (public.qorpera_native_surface_read_session_change(v_profile, v_session, v_lease, v_other_change) ->> 'found')::boolean,
		'another session''s waiting change is not handed over, on the same interface either'
	);
	perform pg_temp.sscr_assert(
		not (public.qorpera_native_surface_read_session_change(v_profile, v_session, v_lease, extensions.gen_random_uuid()) ->> 'found')::boolean,
		'an unknown change is not found'
	);
	perform pg_temp.sscr_assert(
		public.qorpera_native_surface_read_session_change(v_profile, v_session, v_lease, v_changes[34], 0, 1) -> 'nextChangeId'
			= 'null'::jsonb,
		'another session''s waiting change is never named as the next one'
	);

	update public.qorpera_surface_sessions
	set state = 'running', lease_token = v_code_lease, lease_expires_at = clock_timestamp() + interval '5 minutes'
	where id = v_code_session;
	v_code_change := (public.qorpera_native_surface_record_change(
		v_profile, v_code_session, 'Code change', 'A commit.', 'git_range', repeat('a', 40), repeat('b', 40),
		'{}'::uuid[], array['index.html'], null, null, false, v_code_lease
	) ->> 'changeId')::uuid;
	perform pg_temp.sscr_assert(
		not (public.qorpera_native_surface_read_session_change(v_profile, v_code_session, v_code_lease, v_code_change) ->> 'found')::boolean,
		'a code change has no files to hand over'
	);

	begin
		perform public.qorpera_native_surface_read_session_change(v_profile, v_session, null, v_changes[13]);
		perform pg_temp.sscr_assert(false, 'a read without a lease token must be refused');
	exception when insufficient_privilege then null;
	end;
	begin
		perform public.qorpera_native_surface_read_session_change(v_profile, v_session, extensions.gen_random_uuid(), v_changes[13]);
		perform pg_temp.sscr_assert(false, 'a read with another lease token must be refused');
	exception when insufficient_privilege then null;
	end;
	begin
		perform public.qorpera_native_surface_read_session_change(v_profile, v_session, v_code_lease, v_changes[13]);
		perform pg_temp.sscr_assert(false, 'another session''s lease must not open this session''s changes');
	exception when insufficient_privilege then null;
	end;
	begin
		perform public.qorpera_native_surface_read_session_change(extensions.gen_random_uuid(), v_session, v_lease, v_changes[13]);
		perform pg_temp.sscr_assert(false, 'a read for another company must be refused');
	exception when insufficient_privilege then null;
	end;
	foreach v_i in array array[0, 48001] loop
		begin
			perform public.qorpera_native_surface_read_session_change(v_profile, v_session, v_lease, v_changes[13], 0, v_i);
			perform pg_temp.sscr_assert(false, 'a piece of ' || v_i || ' characters must be refused');
		exception when others then
			get stacked diagnostics v_errcode = returned_sqlstate;
			perform pg_temp.sscr_assert(v_errcode = '22023', 'a piece of ' || v_i || ' characters fails with 22023, got ' || v_errcode);
		end;
	end loop;
	foreach v_i in array array[-1, 1073741824, 2147483647] loop
		begin
			perform public.qorpera_native_surface_read_session_change(v_profile, v_session, v_lease, v_changes[13], v_i, 100);
			perform pg_temp.sscr_assert(false, 'the place ' || v_i || ' must be refused');
		exception when others then
			get stacked diagnostics v_errcode = returned_sqlstate;
			perform pg_temp.sscr_assert(v_errcode = '22023', 'the place ' || v_i || ' fails with 22023, got ' || v_errcode);
		end;
	end loop;
	perform pg_temp.sscr_assert(
		public.qorpera_native_surface_read_session_change(v_profile, v_session, v_lease, v_changes[13], 1073741823, 48000) ->> 'text' = '',
		'the farthest place allowed gives an empty piece'
	);

	update public.qorpera_surface_sessions set is_internal = true where id = v_session;
	perform pg_temp.sscr_assert(
		not (public.qorpera_native_surface_read_session_change(v_profile, v_session, v_lease, v_changes[13]) ->> 'found')::boolean,
		'the platform''s own merging session gets no waiting changes here, as in its turn read'
	);
	update public.qorpera_surface_sessions set is_internal = false where id = v_session;

	perform public.qorpera_surface_complete_session_turn(v_session, 'ready', 'Pages are waiting.', null, null, null, v_lease);
	begin
		perform public.qorpera_native_surface_read_session_change(v_profile, v_session, v_lease, v_changes[13]);
		perform pg_temp.sscr_assert(false, 'a turn that has ended must not read on');
	exception when insufficient_privilege then null;
	end;
end $$;
