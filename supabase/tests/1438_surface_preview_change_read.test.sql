-- @fixture 856_folder_company_creation.test.sql until "-- 4. No usable login"

create function pg_temp.spcr_assert(p_condition boolean, p_message text)
returns void language plpgsql as $$
begin
	if not coalesce(p_condition, false) then
		raise exception 'surface_preview_change_read: %', p_message;
	end if;
end $$;

create function pg_temp.spcr_as(p_user_id uuid)
returns void language sql as $$
	select set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', p_user_id)::text, true)::text::void
$$;

create function pg_temp.spcr_whole(p_profile uuid, p_session uuid, p_lease uuid, p_change uuid, p_limit integer)
returns text language plpgsql as $$
declare
	v_page jsonb;
	v_text text := '';
	v_sha text;
	v_pages integer := 0;
begin
	loop
		v_page := public.qorpera_native_surface_read_preview_change(
			p_profile, p_session, p_lease, p_change, char_length(v_text), p_limit
		);
		perform pg_temp.spcr_assert(
			v_page ->> 'schema' = 'qorpera.native-surface-preview-change/v1'
			and v_page ->> 'changeId' = p_change::text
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
		perform pg_temp.spcr_assert(v_pages < 2000 and char_length(v_page ->> 'text') > 0, 'the pieces come to an end');
	end loop;
	perform pg_temp.spcr_assert(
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
	v_read_fn constant text := 'public.qorpera_native_surface_read_preview_change(uuid,uuid,uuid,uuid,integer,integer)';
	v_absent constant jsonb := jsonb_build_object('schema', 'qorpera.native-surface-preview-change/v1', 'found', false);
	v_surface uuid;
	v_other_surface uuid;
	v_code_surface uuid;
	v_writer uuid;
	v_builder uuid;
	v_bystander uuid;
	v_elsewhere uuid;
	v_code_writer uuid;
	v_session uuid;
	v_code_session uuid;
	v_writer_lease uuid := extensions.gen_random_uuid();
	v_builder_lease uuid := extensions.gen_random_uuid();
	v_code_writer_lease uuid := extensions.gen_random_uuid();
	v_lease uuid := extensions.gen_random_uuid();
	v_code_lease uuid := extensions.gen_random_uuid();
	v_page_text constant text := repeat('Fokus måles, ro mærkes 🧘 ', 466);
	v_long_new constant text := repeat('Den lange side, ny udgave. ', 760);
	v_long_saved constant text := repeat('Den lange side, gemt udgave. ', 2100);
	v_change uuid;
	v_long uuid;
	v_pages uuid[] := '{}'::uuid[];
	v_built uuid;
	v_unlisted uuid;
	v_own uuid;
	v_elsewhere_change uuid;
	v_code_change uuid;
	v_turn jsonb;
	v_listed jsonb;
	v_whole integer;
	v_without_base integer;
	v_cut integer;
	v_item jsonb;
	v_row public.qorpera_surface_changes%rowtype;
	v_read jsonb;
	v_page jsonb;
	v_errcode text;
	v_i integer;
begin
	perform pg_temp.spcr_assert(
		not has_function_privilege('anon', v_read_fn, 'EXECUTE')
		and not has_function_privilege('authenticated', v_read_fn, 'EXECUTE')
		and has_function_privilege('service_role', v_read_fn, 'EXECUTE'),
		'only the service role may call the Preview change read'
	);
	perform pg_temp.spcr_assert(
		exists (
			select 1 from public.qorpera_native_host_calls c
			where c.name = 'qorpera_native_surface_read_preview_change' and c.scope = 'profile' and c.budget = 'standard'
		),
		'the native host may make the call for its own company, in the standard budget'
	);

	update public.qorpera_surface_settings set enabled = true, updated_at = clock_timestamp() where singleton = true;

	insert into public.qorpera_surfaces(profile_id, slug, title, surface_group, archetype, source_kind, folder_root, status)
	values (v_profile, 'spcr-plan', 'Plan', 'products', 'studio', 'folder', 'surfaces/spcr-plan', 'active')
	returning id into v_surface;
	insert into public.qorpera_surfaces(profile_id, slug, title, surface_group, archetype, source_kind, folder_root, status)
	values (v_profile, 'spcr-notes', 'Notes', 'products', 'studio', 'folder', 'surfaces/spcr-notes', 'active')
	returning id into v_other_surface;
	insert into public.qorpera_surfaces(
		profile_id, slug, title, surface_group, archetype, source_kind, repository_key, live_head_sha, status
	)
	values (v_profile, 'spcr-site', 'Website', 'products', 'live_build', 'code_repo', 'spcr-site', repeat('a', 40), 'active')
	returning id into v_code_surface;

	perform pg_temp.spcr_as(v_owner);
	v_writer := (public.qorpera_start_surface_session(v_surface, 'Write the pages', 'Pages') ->> 'id')::uuid;
	update public.qorpera_surface_sessions
	set state = 'running', lease_token = v_writer_lease, lease_expires_at = clock_timestamp() + interval '5 minutes'
	where id = v_writer;

	v_long := (public.qorpera_native_surface_record_change(
		v_profile, v_writer, 'The long page, rewritten', repeat('Resumé ', 80) || 'slut', 'folder_patch', null, null,
		'{}'::uuid[], array['pages/long.md'], null,
		jsonb_build_object(
			'ops', jsonb_build_array(jsonb_build_object('op', 'write_text', 'path', 'pages/long.md', 'content', v_long_new)),
			'baseFiles', jsonb_build_object('pages/long.md', v_long_saved)
		),
		false, v_writer_lease
	) ->> 'changeId')::uuid;
	for v_i in 1..8 loop
		v_change := (public.qorpera_native_surface_record_change(
			v_profile, v_writer, 'Page ' || v_i, 'A made-up page.', 'folder_patch', null, null, '{}'::uuid[],
			array['pages/page-' || v_i || '.md'], null,
			jsonb_build_object(
				'ops', jsonb_build_array(jsonb_build_object(
					'op', 'write_text', 'path', 'pages/page-' || v_i || '.md',
					'content', 'Page ' || v_i || E'\n' || v_page_text
				)),
				'baseFiles', jsonb_build_object('pages/page-' || v_i || '.md', case when v_i = 8 then 'Saved page 8' end)
			),
			false, v_writer_lease
		) ->> 'changeId')::uuid;
		v_pages := v_pages || v_change;
	end loop;

	v_builder := (public.qorpera_start_surface_session(
		v_surface, 'Build on page 8', 'Builder', 'member', null,
		jsonb_build_object('previewBaseChangeIds', jsonb_build_array(v_pages[8]))
	) ->> 'id')::uuid;
	update public.qorpera_surface_sessions
	set state = 'running', lease_token = v_builder_lease, lease_expires_at = clock_timestamp() + interval '5 minutes'
	where id = v_builder;
	v_built := (public.qorpera_native_surface_record_change(
		v_profile, v_builder, 'A note on page 8', 'Builds on page 8.', 'folder_patch', null, null, '{}'::uuid[],
		array['pages/note.md'], null,
		jsonb_build_object('ops', jsonb_build_array(jsonb_build_object(
			'op', 'write_text', 'path', 'pages/note.md', 'content', 'A note'
		))),
		false, v_builder_lease
	) ->> 'changeId')::uuid;

	v_bystander := (public.qorpera_start_surface_session(v_surface, 'A change left switched off', 'Off') ->> 'id')::uuid;
	v_unlisted := (public.qorpera_record_surface_change(
		v_bystander, 'Not switched on', 'Waits, but is not in this Preview.', 'folder_patch', null, null, '{}'::uuid[],
		array['pages/off.md'], null,
		jsonb_build_array(jsonb_build_object('op', 'write_text', 'path', 'pages/off.md', 'content', 'Off')), true
	) ->> 'changeId')::uuid;
	v_elsewhere := (public.qorpera_start_surface_session(v_other_surface, 'Another interface', 'Elsewhere') ->> 'id')::uuid;
	v_elsewhere_change := (public.qorpera_record_surface_change(
		v_elsewhere, 'On another interface', 'Waits elsewhere.', 'folder_patch', null, null, '{}'::uuid[],
		array['pages/elsewhere.md'], null,
		jsonb_build_array(jsonb_build_object('op', 'write_text', 'path', 'pages/elsewhere.md', 'content', 'Elsewhere')), true
	) ->> 'changeId')::uuid;

	v_session := (public.qorpera_start_surface_session(
		v_surface, 'Add to what Preview shows', 'Reader', 'member', null,
		jsonb_build_object('previewBaseChangeIds', to_jsonb(array[v_long] || v_pages || v_built))
	) ->> 'id')::uuid;
	update public.qorpera_surface_sessions
	set state = 'running', lease_token = v_lease, lease_expires_at = clock_timestamp() + interval '5 minutes'
	where id = v_session;
	perform pg_temp.spcr_assert(
		(select preview_base_change_ids = array[v_long] || v_pages || v_built from public.qorpera_surface_sessions where id = v_session),
		'the session keeps the ten waiting changes its founder had switched on in Preview'
	);

	v_turn := public.qorpera_native_surface_read_session_turn(v_profile, v_session, v_lease);
	v_listed := v_turn -> 'previewContext' -> 'previewBaseChanges';
	select
		count(*) filter (where jsonb_typeof(item -> 'patchManifest') = 'array' and item ? 'baseFiles'),
		count(*) filter (where jsonb_typeof(item -> 'patchManifest') = 'array' and not item ? 'baseFiles'),
		count(*) filter (where (item ->> 'truncated')::boolean and not item ? 'patchManifest')
	into v_whole, v_without_base, v_cut
	from jsonb_array_elements(v_listed) as item;
	perform pg_temp.spcr_assert(
		jsonb_array_length(v_listed) = 10 and v_whole = 4 and v_without_base = 1 and v_cut = 5,
		'the turn read carries four of the ten Preview changes whole, one without its saved files and five as titles: whole '
			|| v_whole || ', without saved files ' || v_without_base || ', cut ' || v_cut
	);
	perform pg_temp.spcr_assert(
		exists (
			select 1 from jsonb_array_elements(v_listed) as item
			where item ->> 'changeId' = v_long::text and jsonb_typeof(item -> 'patchManifest') = 'array'
				and not item ? 'baseFiles' and not item ? 'truncated'
		),
		'the rewritten long page arrives without its saved file, and nothing in the answer says so'
	);

	for v_item in select item from jsonb_array_elements(v_listed) as item
		where (item ->> 'truncated')::boolean
	loop
		select * into strict v_row from public.qorpera_surface_changes where id = (v_item ->> 'changeId')::uuid;
		perform pg_temp.spcr_assert(v_row.session_id = v_writer, 'a cut Preview change is another session''s: ' || v_row.title);
		v_read := pg_temp.spcr_whole(v_profile, v_session, v_lease, v_row.id, 48000)::jsonb;
		perform pg_temp.spcr_assert(
			v_read -> 'patchManifest' = v_row.patch_manifest and v_read -> 'baseFiles' = coalesce(v_row.base_files, 'null'::jsonb),
			'a cut Preview change is handed over whole: ' || v_row.title
		);
	end loop;

	v_read := pg_temp.spcr_whole(v_profile, v_session, v_lease, v_long, 48000)::jsonb;
	perform pg_temp.spcr_assert(
		v_read #>> '{patchManifest,0,content}' = v_long_new and v_read #>> '{baseFiles,pages/long.md}' = v_long_saved,
		'the long page comes with the saved file its change was written against'
	);
	v_page := public.qorpera_native_surface_read_preview_change(v_profile, v_session, v_lease, v_long);
	perform pg_temp.spcr_assert(
		v_page ->> 'title' = 'The long page, rewritten' and v_page ->> 'status' = 'staged'
		and octet_length(v_page ->> 'summary') between 300 and 320 and v_page ->> 'summary' like 'Resumé Resumé %'
		and v_page -> 'previewBaseChangeIds' = '[]'::jsonb
		and char_length(v_page ->> 'text') = 48000 and (v_page ->> 'totalChars')::integer > 80000,
		'a piece carries the change''s name, a summary cut to 320 bytes and the whole''s length: ' || (v_page - 'text')::text
	);
	perform pg_temp.spcr_assert(
		public.qorpera_native_surface_read_preview_change(v_profile, v_session, v_lease, v_built) -> 'previewBaseChangeIds'
			= jsonb_build_array(v_pages[8]),
		'a piece names the waiting changes its own change was built on'
	);

	select * into strict v_row from public.qorpera_surface_changes where id = v_pages[8];
	v_read := pg_temp.spcr_whole(v_profile, v_session, v_lease, v_pages[8], 997)::jsonb;
	perform pg_temp.spcr_assert(
		v_read -> 'patchManifest' = v_row.patch_manifest
		and v_read #>> '{patchManifest,0,content}' = 'Page 8' || E'\n' || v_page_text
		and v_read #>> '{baseFiles,pages/page-8.md}' = 'Saved page 8',
		'small pieces that end inside runs of letters outside ASCII and emoji join to the same whole'
	);
	v_page := public.qorpera_native_surface_read_preview_change(v_profile, v_session, v_lease, v_pages[8], 5000000, 48000);
	perform pg_temp.spcr_assert(
		(v_page ->> 'found')::boolean and v_page ->> 'text' = '' and (v_page ->> 'totalChars')::integer > 11000,
		'a place past the end gives an empty piece and the whole''s length'
	);

	perform pg_temp.spcr_assert(
		public.qorpera_native_surface_read_preview_change(v_profile, v_session, v_lease, v_unlisted)
			= v_absent || jsonb_build_object('changeId', v_unlisted),
		'a waiting change the founder had not switched on is not handed over, on the same interface either'
	);
	v_own := (public.qorpera_native_surface_record_change(
		v_profile, v_session, 'This session''s own page', 'Waits.', 'folder_patch', null, null, '{}'::uuid[],
		array['pages/own.md'], null,
		jsonb_build_object('ops', jsonb_build_array(jsonb_build_object(
			'op', 'write_text', 'path', 'pages/own.md', 'content', 'Own'
		))),
		false, v_lease
	) ->> 'changeId')::uuid;
	perform pg_temp.spcr_assert(
		not (public.qorpera_native_surface_read_preview_change(v_profile, v_session, v_lease, v_own) ->> 'found')::boolean
		and (public.qorpera_native_surface_read_session_change(v_profile, v_session, v_lease, v_own) ->> 'found')::boolean,
		'the session''s own waiting change is the other read''s to hand over, not this one''s'
	);
	perform pg_temp.spcr_assert(
		not (public.qorpera_native_surface_read_session_change(v_profile, v_session, v_lease, v_pages[8]) ->> 'found')::boolean,
		'the read of a session''s own changes still hands over no Preview change'
	);
	perform pg_temp.spcr_assert(
		not (public.qorpera_native_surface_read_preview_change(v_profile, v_builder, v_builder_lease, v_long) ->> 'found')::boolean
		and (public.qorpera_native_surface_read_preview_change(v_profile, v_builder, v_builder_lease, v_pages[8]) ->> 'found')::boolean,
		'each session reads the changes of its own Preview only: the builder gets page 8 and not the long page'
	);
	perform pg_temp.spcr_assert(
		not (public.qorpera_native_surface_read_preview_change(v_profile, v_session, v_lease, extensions.gen_random_uuid()) ->> 'found')::boolean,
		'an unknown change is not found'
	);

	update public.qorpera_surface_sessions
	set preview_base_change_ids = preview_base_change_ids || v_elsewhere_change
	where id = v_session;
	perform pg_temp.spcr_assert(
		not (public.qorpera_native_surface_read_preview_change(v_profile, v_session, v_lease, v_elsewhere_change) ->> 'found')::boolean,
		'a change on another interface is not handed over, even with its id in the session''s Preview list'
	);

	update public.qorpera_surface_changes set status = 'conflicted' where id = v_pages[7];
	perform pg_temp.spcr_assert(
		(public.qorpera_native_surface_read_preview_change(v_profile, v_session, v_lease, v_pages[7]) ->> 'found')::boolean,
		'a waiting change in conflict is still in Preview and still read'
	);
	update public.qorpera_surface_changes set status = 'discarded' where id = v_pages[6];
	update public.qorpera_surface_changes set status = 'merged' where id = v_pages[5];
	perform pg_temp.spcr_assert(
		public.qorpera_native_surface_read_preview_change(v_profile, v_session, v_lease, v_pages[6])
			= v_absent || jsonb_build_object('changeId', v_pages[6])
		and not (public.qorpera_native_surface_read_preview_change(v_profile, v_session, v_lease, v_pages[5]) ->> 'found')::boolean,
		'a change that no longer waits, discarded or approved, is not handed over'
	);
	v_turn := public.qorpera_native_surface_read_session_turn(v_profile, v_session, v_lease);
	perform pg_temp.spcr_assert(
		not exists (
			select 1 from jsonb_array_elements(v_turn -> 'previewContext' -> 'previewBaseChanges') as item
			where not (public.qorpera_native_surface_read_preview_change(
				v_profile, v_session, v_lease, (item ->> 'changeId')::uuid, 0, 1
			) ->> 'found')::boolean
		)
		and jsonb_array_length(v_turn -> 'previewContext' -> 'previewBaseChanges') = 8,
		'the read hands over exactly the changes the turn read lists: all eight that still wait'
	);

	v_code_writer := (public.qorpera_start_surface_session(v_code_surface, 'A code change', 'Code') ->> 'id')::uuid;
	update public.qorpera_surface_sessions
	set state = 'running', lease_token = v_code_writer_lease, lease_expires_at = clock_timestamp() + interval '5 minutes'
	where id = v_code_writer;
	v_code_change := (public.qorpera_native_surface_record_change(
		v_profile, v_code_writer, 'Code change', 'A commit.', 'git_range', repeat('a', 40), repeat('b', 40),
		'{}'::uuid[], array['index.html'], null, null, false, v_code_writer_lease
	) ->> 'changeId')::uuid;
	v_code_session := (public.qorpera_start_surface_session(
		v_code_surface, 'Build on the commit', 'Code reader', 'member', null,
		jsonb_build_object('previewBaseChangeIds', jsonb_build_array(v_code_change))
	) ->> 'id')::uuid;
	update public.qorpera_surface_sessions
	set state = 'running', lease_token = v_code_lease, lease_expires_at = clock_timestamp() + interval '5 minutes'
	where id = v_code_session;
	perform pg_temp.spcr_assert(
		(select preview_base_change_ids = array[v_code_change] from public.qorpera_surface_sessions where id = v_code_session)
		and not (public.qorpera_native_surface_read_preview_change(v_profile, v_code_session, v_code_lease, v_code_change) ->> 'found')::boolean,
		'a code change in Preview has no files to hand over'
	);

	begin
		perform public.qorpera_native_surface_read_preview_change(v_profile, v_session, null, v_pages[8]);
		perform pg_temp.spcr_assert(false, 'a read without a lease token must be refused');
	exception when insufficient_privilege then null;
	end;
	begin
		perform public.qorpera_native_surface_read_preview_change(v_profile, v_session, extensions.gen_random_uuid(), v_pages[8]);
		perform pg_temp.spcr_assert(false, 'a read with another lease token must be refused');
	exception when insufficient_privilege then null;
	end;
	begin
		perform public.qorpera_native_surface_read_preview_change(v_profile, v_session, v_writer_lease, v_pages[8]);
		perform pg_temp.spcr_assert(false, 'the lease of the session that wrote a change must not open another session''s Preview');
	exception when insufficient_privilege then null;
	end;
	begin
		perform public.qorpera_native_surface_read_preview_change(extensions.gen_random_uuid(), v_session, v_lease, v_pages[8]);
		perform pg_temp.spcr_assert(false, 'a read for another company must be refused');
	exception when insufficient_privilege then null;
	end;
	foreach v_i in array array[0, 48001] loop
		begin
			perform public.qorpera_native_surface_read_preview_change(v_profile, v_session, v_lease, v_pages[8], 0, v_i);
			perform pg_temp.spcr_assert(false, 'a piece of ' || v_i || ' characters must be refused');
		exception when others then
			get stacked diagnostics v_errcode = returned_sqlstate;
			perform pg_temp.spcr_assert(v_errcode = '22023', 'a piece of ' || v_i || ' characters fails with 22023, got ' || v_errcode);
		end;
	end loop;
	foreach v_i in array array[-1, 1073741824, 2147483647] loop
		begin
			perform public.qorpera_native_surface_read_preview_change(v_profile, v_session, v_lease, v_pages[8], v_i, 100);
			perform pg_temp.spcr_assert(false, 'the place ' || v_i || ' must be refused');
		exception when others then
			get stacked diagnostics v_errcode = returned_sqlstate;
			perform pg_temp.spcr_assert(v_errcode = '22023', 'the place ' || v_i || ' fails with 22023, got ' || v_errcode);
		end;
	end loop;
	perform pg_temp.spcr_assert(
		public.qorpera_native_surface_read_preview_change(v_profile, v_session, v_lease, v_pages[8], 1073741823, 48000) ->> 'text' = '',
		'the farthest place allowed gives an empty piece'
	);

	update public.qorpera_surface_sessions set is_internal = true where id = v_session;
	perform pg_temp.spcr_assert(
		not (public.qorpera_native_surface_read_preview_change(v_profile, v_session, v_lease, v_pages[8]) ->> 'found')::boolean,
		'the platform''s own merging session gets no Preview changes here, as in its turn read'
	);
	update public.qorpera_surface_sessions set is_internal = false where id = v_session;

	perform public.qorpera_surface_complete_session_turn(v_session, 'ready', 'Built on what Preview shows.', null, null, null, v_lease);
	begin
		perform public.qorpera_native_surface_read_preview_change(v_profile, v_session, v_lease, v_pages[8]);
		perform pg_temp.spcr_assert(false, 'a turn that has ended must not read on');
	exception when insufficient_privilege then null;
	end;
end $$;
