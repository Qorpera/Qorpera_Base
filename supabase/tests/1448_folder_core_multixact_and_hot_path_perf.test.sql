begin;

create function pg_temp.ok(p_value boolean, p_message text) returns void language plpgsql as $$
begin
	if p_value is distinct from true then
		raise exception 'Assertion failed: %', p_message;
	end if;
end $$;

create function pg_temp.fails_code(p_statement text, p_code text) returns void language plpgsql as $$
declare v_code text; v_message text;
begin
	begin
		execute p_statement;
	exception when others then
		get stacked diagnostics v_code = returned_sqlstate, v_message = message_text;
		if v_code is distinct from p_code then
			raise exception 'Expected SQLSTATE %, got % (%) for: %', p_code, v_code, v_message, p_statement;
		end if;
		return;
	end;
	raise exception 'Expected SQLSTATE %, but succeeded: %', p_code, p_statement;
end $$;

do $$
declare
	v_clock_fks integer;
	v_root_fks integer;
	v_idx_count integer;
	v_non_plpgsql text;
	v_codepoint integer;
	v_ch text;
	v_sample text;
	v_expected text;
	v_u1 uuid := '14480000-0000-4000-8000-000000000001';
	v_u2 uuid := '14480000-0000-4000-8000-000000000002';
begin
	select count(*) into v_clock_fks
	from pg_constraint
	where contype = 'f' and confrelid = 'public.qorpera_folder_clocks'::regclass;
	perform pg_temp.ok(v_clock_fks = 0, 'qorpera_folder_clocks must have zero incoming FKs, got ' || v_clock_fks);

	select count(*) into v_root_fks
	from pg_constraint
	where contype = 'f' and confrelid = 'public.qorpera_folder_roots'::regclass;
	perform pg_temp.ok(v_root_fks >= 44, 'qorpera_folder_roots must own all repointed folder FKs + clocks FK, got ' || v_root_fks);

	perform pg_temp.ok(
		(select relrowsecurity from pg_class where oid = 'public.qorpera_folder_roots'::regclass),
		'qorpera_folder_roots must have RLS enabled'
	);
	perform pg_temp.ok(
		not has_table_privilege('anon', 'public.qorpera_folder_roots', 'SELECT')
			and not has_table_privilege('authenticated', 'public.qorpera_folder_roots', 'SELECT')
			and not has_table_privilege('service_role', 'public.qorpera_folder_roots', 'SELECT'),
		'qorpera_folder_roots must revoke table privileges from PostgREST roles'
	);
	perform pg_temp.ok(
		not has_function_privilege('service_role', 'public.qorpera_folder_clocks_ensure_root()', 'EXECUTE')
			and not has_function_privilege('service_role', 'public.qorpera_folder_clocks_delete_root()', 'EXECUTE'),
		'folder clock root trigger functions must not be executable by PostgREST roles'
	);

	select count(*) into v_idx_count
	from pg_indexes
	where schemaname = 'public'
		and indexname in (
			'qorpera_profile_staff_folder_commit',
			'qorpera_company_rooms_folder_commit',
			'qorpera_folder_connection_index_commit',
			'qorpera_review_rules_folder_commit',
			'qorpera_runtime_agent_todos_folder_commit',
			'qorpera_cloud_routines_folder_commit',
			'qorpera_folder_human_task_index_commit',
			'qorpera_folder_contact_index_commit',
			'qorpera_runtime_workers_folder_commit',
			'qorpera_folder_table_index_commit',
			'qorpera_folder_hook_index_commit',
			'qorpera_company_network_rules_commit',
			'qorpera_folder_company_index_commit'
		);
	perform pg_temp.ok(v_idx_count = 13, 'all 13 structured verify commit_id indexes must exist, got ' || v_idx_count);

	select string_agg(p.proname, ', ') into v_non_plpgsql
	from pg_proc p
	join pg_namespace n on n.oid = p.pronamespace
	join pg_language l on l.oid = p.prolang
	where n.nspname = 'public'
		and p.proname in (
			'qorpera_company_path_key','qorpera_os_relative','qorpera_structured_path_kind',
			'qorpera_folder_ancestors','qorpera_folder_under','qorpera_folder_key_under',
			'qorpera_folder_parent_path','qorpera_folder_path_reserved','qorpera_folder_upload_scope',
			'qorpera_folder_object_marked','qorpera_folder_lock_clause','qorpera_folder_change_set_sha256',
			'qorpera_folder_entry_json','qorpera_folder_hint_topic','qorpera_folder_spelled_contents',
			'qorpera_folder_unit_objects','qorpera_uuid_array_is_unique','qorpera_run_resumes_from_receipts',
			'qorpera_company_account_sponsor','qorpera_starter_sponsor','qorpera_folder_paths_resources',
			'qorpera_company_state_entries','qorpera_company_state_unit_files','qorpera_company_state_seeded',
			'qorpera_folder_memory_request','qorpera_folder_worker_request','qorpera_listener_source',
			'qorpera_memory_message_erase_context','qorpera_memory_message_erase_targets',
			'qorpera_folder_code_host_outside','qorpera_folder_coding_protected',
			'qorpera_sponsor_version_follows','qorpera_folder_actor_subtree_allowed',
			'qorpera_run_allows_reasoning_effort'
		)
		and l.lanname <> 'plpgsql';
	perform pg_temp.ok(v_non_plpgsql is null, 'converted helpers must all be plpgsql, still non-plpgsql: ' || coalesce(v_non_plpgsql, ''));

	perform pg_temp.ok(
		(select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
			where n.nspname = 'public' and p.proname in (
				'qorpera_company_path_principal_allowed',
				'qorpera_wake_ancestry',
				'qorpera_runtime_wake_policy_internal','qorpera_run_autonomous_authority',
				'qorpera_folder_native_lease_current'
			) and p.provolatile = 'v') = 5,
		'all 5 snapshot-sensitive hot functions must preserve provolatile = v'
	);

	for v_codepoint in 1 .. 127 loop
		v_ch := chr(v_codepoint);
		v_sample := 'AbZ/' || v_ch || '/09_-.' || v_ch;
		v_expected := normalize(lower(upper(normalize(v_sample, NFKC) collate "pg_c_utf8")), NFKC);
		perform pg_temp.ok(
			public.qorpera_folder_key(v_sample) = v_expected,
			'qorpera_folder_key ASCII mismatch at codepoint ' || v_codepoint
		);
		perform pg_temp.ok(
			public.qorpera_company_path_key(v_sample) = normalize(lower(upper(normalize(v_sample, NFKC))), NFKC),
			'qorpera_company_path_key ASCII mismatch at codepoint ' || v_codepoint
		);
	end loop;

	perform pg_temp.ok(public.qorpera_folder_key('Økonomi/År.md') = public.qorpera_folder_key('ØKONOMI/ÅR.MD'), 'Unicode case folding preserved');
	perform pg_temp.ok(
		public.qorpera_folder_key('Straße.md') = normalize(lower(upper(normalize('Straße.md', NFKC) collate "pg_c_utf8")), NFKC),
		'Unicode pg_c_utf8 folding matches canonical expression'
	);
	perform pg_temp.ok(public.qorpera_folder_key(U&'Cafe\0301.md') = public.qorpera_folder_key(U&'Caf\00e9.md'), 'NFKC equivalence preserved');

	perform pg_temp.ok(public.qorpera_company_path_valid('', true) is true, 'empty root valid when p_root=true');
	perform pg_temp.ok(public.qorpera_company_path_valid('', false) is false, 'empty path invalid when p_root=false');
	perform pg_temp.ok(public.qorpera_company_path_valid('load/work/file-1.md') is true, 'plain ASCII path valid');
	perform pg_temp.ok(public.qorpera_company_path_valid('plain/a:b.md') is false, 'colon forbidden outside code/');
	perform pg_temp.ok(public.qorpera_company_path_valid('Code/repo/a:b.md') is true, 'colon allowed under code/ case-insensitively');
	perform pg_temp.ok(public.qorpera_company_path_valid('plain/CON.txt') is false, 'Windows device name forbidden outside code/');
	perform pg_temp.ok(public.qorpera_company_path_valid('plain/a%b.md') is false, 'percent forbidden outside code/');
	perform pg_temp.ok(public.qorpera_company_path_valid('code/a%b.md') is true, 'percent allowed under code/');
	perform pg_temp.ok(public.qorpera_company_path_valid('a/b ') is false, 'trailing space invalid');
	perform pg_temp.ok(public.qorpera_company_path_valid('a/b.') is false, 'trailing dot invalid');
	perform pg_temp.ok(public.qorpera_company_path_valid('a/../b') is false, 'dotdot segment invalid');
	perform pg_temp.ok(public.qorpera_company_path_valid(U&'plain/com\00b9.txt') is false, 'Unicode superscript device name invalid');
	perform pg_temp.ok(public.qorpera_company_path_valid(U&'Cafe\0301.md') is false, 'NFD Unicode path invalid');
	perform pg_temp.ok(public.qorpera_company_path_valid(U&'Caf\00e9.md') is true, 'NFC Unicode path valid');

	perform pg_temp.ok(public.qorpera_os_relative('QorperaOS') = '', 'os_relative exact root');
	perform pg_temp.ok(public.qorpera_os_relative('QorperaOS/') = '', 'os_relative root trailing slash');
	perform pg_temp.ok(public.qorpera_os_relative('QorperaOS/vision/vision.md') = 'vision/vision.md', 'os_relative subpath');
	perform pg_temp.ok(public.qorpera_os_relative('QorperaOSx/a') is null, 'os_relative rejects prefix lookalike');
	perform pg_temp.ok(public.qorpera_os_relative('load/work/a.md') is null, 'os_relative rejects non-os path');
	perform pg_temp.ok(public.qorpera_os_relative('QorperaOS/ø') = 'ø', 'os_relative preserves Unicode');
	perform pg_temp.ok(public.qorpera_structured_path_kind('qorperaos/agents/ada/agent.md') = 'agent', 'structured_path_kind agent');
	perform pg_temp.ok(public.qorpera_structured_path_kind('load/work/a.md') is null, 'structured_path_kind non-os null');

	perform pg_temp.ok(public.qorpera_folder_ancestors('a/b/c/d') = array['a','a/b','a/b/c'], 'ancestors deep path');
	perform pg_temp.ok(public.qorpera_folder_ancestors('single') = '{}'::text[], 'ancestors single segment');
	perform pg_temp.ok(public.qorpera_folder_ancestors(null) = '{}'::text[], 'ancestors null');
	perform pg_temp.ok(public.qorpera_folder_key_under('a/b/c', 'a/b') is true, 'key_under descendant');
	perform pg_temp.ok(public.qorpera_folder_key_under('a/b', 'a/b') is true, 'key_under exact');
	perform pg_temp.ok(public.qorpera_folder_key_under('a/bc', 'a/b') is false, 'key_under sibling prefix');
	perform pg_temp.ok(public.qorpera_folder_key_under('x', '') is true, 'key_under empty root');
	perform pg_temp.ok(public.qorpera_folder_path_reserved('load/work/a.md') is false, 'ordinary path not reserved');
	perform pg_temp.ok(public.qorpera_folder_path_reserved('.qorpera/x') is true, '.qorpera reserved');
	perform pg_temp.ok(public.qorpera_folder_path_reserved('app/node_modules/pkg') is true, 'node_modules reserved outside code');
	perform pg_temp.ok(public.qorpera_folder_path_reserved('code/a/b/node_modules/pkg') is false, 'node_modules allowed under code');
	perform pg_temp.ok(public.qorpera_folder_path_reserved('code/a/.git/config') is true, '.git at depth <=3 reserved');
	perform pg_temp.ok(public.qorpera_folder_path_reserved('code/a/b/repo.git/HEAD') is false, 'repo.git at depth 4 allowed');
	perform pg_temp.ok(public.qorpera_uuid_array_is_unique(array[]::uuid[]) is true, 'empty uuid array unique');
	perform pg_temp.ok(public.qorpera_uuid_array_is_unique(array[v_u1]) is true, 'single uuid array unique');
	perform pg_temp.ok(public.qorpera_uuid_array_is_unique(array[v_u1, v_u2]) is true, 'two distinct uuids unique');
	perform pg_temp.ok(public.qorpera_uuid_array_is_unique(array[v_u1, v_u1]) is false, 'duplicate uuids rejected');
end $$;

do $$
declare
	v_user uuid := '14480000-0000-4000-8000-000000000001';
	v_profile uuid := '14480000-0000-4000-8000-000000000010';
	v_env uuid := '14480000-0000-4000-8000-000000000020';
	v_env_direct uuid := '14480000-0000-4000-8000-000000000021';
	v_actor jsonb := jsonb_build_object('kind', 'member', 'userId', v_user);
	v_chunk text := 'hello perf world' || E'\n';
	v_chunk_sha text := encode(extensions.digest(convert_to(v_chunk, 'utf8'), 'sha256'), 'hex');
	v_chunk_bytes bigint := octet_length(convert_to(v_chunk, 'utf8'));
	v_manifest text := format(
		'{"schema":"qorpera.cloud-file-manifest/v2","fileSha256":"%s","bytes":%s,"mediaType":"text/markdown","executable":false,"chunks":[{"sha256":"%s","bytes":%s}]}',
		v_chunk_sha, v_chunk_bytes, v_chunk_sha, v_chunk_bytes
	);
	v_manifest_sha text := encode(extensions.digest(convert_to(v_manifest, 'utf8'), 'sha256'), 'hex');
	v_manifest_bytes bigint := octet_length(convert_to(v_manifest, 'utf8'));
	v_open jsonb;
	v_open_incomplete jsonb;
	v_open_reuse jsonb;
	v_seal jsonb;
	v_seal_incomplete jsonb;
	v_seal_reuse jsonb;
	v_commit jsonb;
	v_list jsonb;
	v_del jsonb;
	v_seeded_del jsonb;
	v_seq1 bigint;
	v_seq2 bigint;
	v_expected_sha text;
	v_op_payload jsonb := jsonb_build_object('display_name', 'Ada');
begin
	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	insert into auth.users(id, email) values (v_user, 'perf-1448@example.test');
	insert into public.qorpera_profiles(id, name, created_by_user_id) values (v_profile, 'Perf 1448', v_user);
	insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role)
	values (v_profile, v_user, 'perf-1448@example.test', 'Owner', 'owner');
	insert into public.qorpera_company_environments(id, profile_id, name, contract_version, created_by_user_id)
	values (v_env, v_profile, 'Env', 1, v_user), (v_env_direct, v_profile, 'EnvDirect', 1, v_user);
	perform public.qorpera_folder_enable(v_env);
	perform public.qorpera_folder_enable(v_env_direct);

	perform pg_temp.ok(
		exists (select 1 from public.qorpera_folder_roots where environment_id = v_env),
		'enabling folder-v2 auto-populates qorpera_folder_roots'
	);

	perform public.qorpera_folder_structured_lock(v_env, jsonb_build_array(
		jsonb_build_object('rank', 0, 'tbl', 'qorpera_profiles', 'key', v_profile::text, 'mode', 'keyshare', 'required', true)
	), 0::smallint, 0::smallint);
	perform public.qorpera_folder_lock_commit_rank(v_env, jsonb_build_array(
		jsonb_build_object('rank', 1, 'tbl', 'qorpera_profile_members', 'key', v_profile::text || ':' || v_user::text, 'mode', 'keyshare', 'required', true)
	), 1::smallint);
	perform pg_temp.fails_code(
		format($sql$select public.qorpera_folder_lock_commit_rank(%L::uuid, %L::jsonb, 1::smallint)$sql$,
			v_env,
			jsonb_build_array(jsonb_build_object('rank', 1, 'tbl', 'qorpera_profile_members',
				'key', v_profile::text || ':14480000-0000-4000-8000-000000000099', 'mode', 'keyshare', 'required', true))::text),
		'42501'
	);
	perform pg_temp.fails_code(
		format($sql$select public.qorpera_folder_structured_lock(%L::uuid, %L::jsonb, 0::smallint, 0::smallint)$sql$,
			v_env,
			jsonb_build_array(jsonb_build_object('rank', 0, 'tbl', 'qorpera_profiles',
				'key', v_profile::text, 'mode', 'update', 'required', true))::text),
		'XX000'
	);
	perform pg_temp.fails_code(
		format($sql$select public.qorpera_folder_structured_lock(%L::uuid, %L::jsonb, 2::smallint, 2::smallint)$sql$,
			v_env,
			jsonb_build_array(jsonb_build_object('rank', 2, 'tbl', 'qorpera_profile_staff',
				'key', v_profile::text || ':' || v_user::text, 'mode', 'bogus', 'required', false))::text),
		'XX000'
	);

	v_open_incomplete := public.qorpera_folder_open_upload(v_env, v_actor, v_manifest);
	v_seal_incomplete := public.qorpera_folder_seal_upload(v_env, v_actor, (v_open_incomplete ->> 'intentId')::uuid);
	perform pg_temp.ok(v_seal_incomplete ->> 'state' = 'incomplete', 'seal_upload reports incomplete when objects missing');
	perform pg_temp.ok(jsonb_array_length(v_seal_incomplete -> 'missing') = 2, 'seal_upload lists both missing objects');

	v_open := public.qorpera_folder_open_upload(v_env, v_actor, v_manifest);
	perform pg_temp.ok(v_open -> 'present' = '[]'::jsonb, 'fresh upload short-circuits empty present list');
	perform public.qorpera_folder_confirm_object(v_env, v_actor, (v_open ->> 'intentId')::uuid, v_chunk_sha, v_chunk_bytes);
	perform public.qorpera_folder_confirm_object(v_env, v_actor, (v_open ->> 'intentId')::uuid, v_manifest_sha, v_manifest_bytes);
	v_seal := public.qorpera_folder_seal_upload(v_env, v_actor, (v_open ->> 'intentId')::uuid);
	perform pg_temp.ok(v_seal ->> 'state' = 'sealed', 'upload seals cleanly');

	v_open_reuse := public.qorpera_folder_open_upload(v_env, v_actor, v_manifest);
	perform pg_temp.ok(jsonb_array_length(v_open_reuse -> 'present') = 2, 'reused upload recognizes both present objects');
	v_seal_reuse := public.qorpera_folder_seal_upload(v_env, v_actor, (v_open_reuse ->> 'intentId')::uuid);
	perform pg_temp.ok(v_seal_reuse ->> 'state' = 'sealed', 'reused upload seals cleanly skipping duplicate verified inserts');
	perform pg_temp.ok(
		(select sum(objects) from public.qorpera_folder_storage_usage where profile_id = v_profile) >= 2,
		'storage usage buckets track confirmed objects'
	);

	v_commit := public.qorpera_folder_commit(v_env, v_actor, 'perf-1448-mkdir-write', jsonb_build_array(
		jsonb_build_object('op', 'mkdir', 'path', 'work'),
		jsonb_build_object('op', 'write', 'path', 'work/note.md', 'file', v_seal -> 'file')
	));
	perform pg_temp.ok((v_commit -> 'units' -> 0 ->> 'outcome') = 'saved', 'mkdir saved');
	perform pg_temp.ok((v_commit -> 'units' -> 1 ->> 'outcome') = 'saved', 'write saved');

	v_list := public.qorpera_folder_list(v_env, v_actor, 'work', null, 50, false);
	perform pg_temp.ok(jsonb_array_length(v_list -> 'entries') = 1, 'folder list returns written file');
	perform pg_temp.ok(v_list -> 'entries' -> 0 ->> 'path' = 'work/note.md', 'folder list inlined entry json matches path');
	perform pg_temp.ok(v_list -> 'entries' -> 0 ->> 'manifestSha256' = v_manifest_sha, 'folder list entry json matches manifest');

	v_del := public.qorpera_folder_commit(v_env, v_actor, 'perf-1448-del-note', jsonb_build_array(
		jsonb_build_object('op', 'delete', 'path', 'work/note.md', 'expectedVersion', v_commit -> 'units' -> 1 ->> 'version')
	));
	perform pg_temp.ok((v_del -> 'units' -> 0 ->> 'outcome') = 'saved', 'delete saved cleanly with non-os fast paths');

	v_seeded_del := public.qorpera_folder_commit(v_env, v_actor, 'perf-1448-seeded-del', jsonb_build_array(
		jsonb_build_object('op', 'delete', 'path', 'QorperaOS/vision/vision.md',
			'expectedVersion', (select version::text from public.qorpera_folder_entries where environment_id = v_env and key_text = 'qorperaos/vision/vision.md'))
	));
	perform pg_temp.ok(
		(v_seeded_del -> 'units' -> 0 ->> 'reason') in ('seeded', 'missing'),
		'QorperaOS structured decide still enforces seeded rule'
	);

	insert into public.qorpera_folder_company_index(environment_id, profile_id, name, vision_path_version, vision_seeded, commit_id)
	values (v_env, v_profile, 'Broken', extensions.gen_random_uuid(), false, (v_commit ->> 'commitId')::uuid)
	on conflict (environment_id) do update set vision_path_version = excluded.vision_path_version, commit_id = excluded.commit_id;
	perform pg_temp.fails_code(
		format($sql$select public.qorpera_folder_structured_verify(%L::uuid, %L::uuid)$sql$, v_env, (v_commit ->> 'commitId')::uuid),
		'XX000'
	);

	v_seq1 := public.qorpera_append_company_operation(v_profile, null, 'staff_state', v_user, 1, v_op_payload, v_user);
	v_seq2 := public.qorpera_append_company_operation(v_profile, null, 'staff_state', v_user, 2, v_op_payload, v_user);
	perform pg_temp.ok(v_seq2 = v_seq1 + 1, 'company operation sequence increments monotonically');
	v_expected_sha := encode(extensions.digest(convert_to(jsonb_build_object(
		'operation_type', 'staff_state', 'entity_id', v_user, 'entity_version', 1, 'payload', v_op_payload
	)::text, 'utf8'), 'sha256'), 'hex');
	perform pg_temp.ok(
		(select content_sha256 from public.qorpera_company_operations where profile_id = v_profile and sequence = v_seq1) = v_expected_sha,
		'company operation content_sha256 matches expected digest'
	);

	delete from public.qorpera_folder_clocks where environment_id = v_env_direct;
	perform pg_temp.ok(
		not exists (select 1 from public.qorpera_folder_roots where environment_id = v_env_direct),
		'direct clock delete cleans up qorpera_folder_roots via trigger'
	);

	delete from public.qorpera_company_files where environment_id = v_env;
	perform pg_temp.ok(
		not exists (select 1 from public.qorpera_folder_roots where environment_id = v_env)
			and not exists (select 1 from public.qorpera_folder_clocks where environment_id = v_env)
			and not exists (select 1 from public.qorpera_folder_commits where environment_id = v_env)
			and not exists (select 1 from public.qorpera_folder_entries where environment_id = v_env),
		'company_files delete cascades through qorpera_folder_roots to clocks and all folder tables'
	);
end $$;

rollback;
