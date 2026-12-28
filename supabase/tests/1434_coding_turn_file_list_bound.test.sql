-- @fixture 856_folder_company_creation.test.sql until "-- 4. No usable login"

create function pg_temp.ctflb_assert(p_ok boolean, p_message text)
returns void language plpgsql as $$
begin
	if not coalesce(p_ok, false) then
		raise exception '1434_coding_turn_file_list_bound failed: %', p_message;
	end if;
end $$;

create function pg_temp.ctflb_service(p_sql text)
returns jsonb language plpgsql as $$
declare
	v_result jsonb;
begin
	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	execute p_sql into v_result;
	reset role;
	return v_result;
end $$;

create function pg_temp.ctflb_complete(p_turn jsonb, p_outcome text, p_summary text, p_artifacts jsonb, p_files_changed integer)
returns jsonb language sql as $$
	select pg_temp.ctflb_service(format(
		'select public.qorpera_complete_coding_turn(%L, %L, %L, %L, null, null, null, %L::jsonb, null, %L, null)',
		p_turn ->> 'worker', p_turn ->> 'lease', p_outcome, p_summary, p_artifacts::text, p_files_changed
	))
$$;

create function pg_temp.ctflb_staged(p_turn jsonb, p_paths jsonb, p_files integer)
returns jsonb language sql as $$
	select jsonb_build_array(jsonb_build_object(
		'kind', 'staged',
		'branch', 'qorpera/coding/' || (p_turn ->> 'worker'),
		'baseSha', repeat('1', 40),
		'headSha', repeat('4', 40),
		'affectedPaths', p_paths,
		'diffStats', jsonb_build_object('filesChanged', p_files, 'additions', 42, 'deletions', 7)
	))
$$;

create function pg_temp.ctflb_turn(p_company uuid, p_owner uuid, p_slug text)
returns jsonb language plpgsql as $$
declare
	v_surface uuid;
	v_session uuid;
	v_claimed jsonb;
	v_lease uuid;
	v_worker uuid;
	v_coding_lease uuid := extensions.gen_random_uuid();
begin
	perform set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', p_owner)::text, true);
	set local role authenticated;
	v_surface := (public.qorpera_create_surface(
		p_company, 'Track ' || p_slug, p_slug, 'live_build', 'web_app', 'monitor', '#0a84ff', null, null, false
	) ->> 'id')::uuid;
	reset role;
	update public.qorpera_surfaces
	set live_head_sha = repeat('1', 40), repository_key = 'surfaces/' || p_slug
	where id = v_surface;
	perform set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', p_owner)::text, true);
	set local role authenticated;
	v_session := (public.qorpera_start_surface_session(v_surface, 'Change many files', 'Many files') ->> 'id')::uuid;
	reset role;
	v_claimed := pg_temp.ctflb_service($q$select public.qorpera_surface_claim_pending_jobs_for_lane(16, 'sessions')$q$);
	select (elem ->> 'leaseToken')::uuid into strict v_lease
	from jsonb_array_elements(v_claimed -> 'sessions') elem
	where (elem ->> 'sessionId')::uuid = v_session;
	v_worker := (pg_temp.ctflb_service(format(
		'select public.qorpera_surface_enqueue_session_run(%L, %L)', v_session, v_lease
	)) ->> 'workerId')::uuid;
	update public.qorpera_coding_sessions
	set phase = 'publishing', lease_owner = 'exec-1434', lease_token = v_coding_lease,
		lease_until = clock_timestamp() + interval '10 minutes'
	where worker_id = v_worker;
	return jsonb_build_object('session', v_session, 'worker', v_worker, 'lease', v_coding_lease);
end $$;

do $$
declare
	v_claim jsonb := current_setting('qorpera_test.claim')::jsonb;
	v_company uuid := (v_claim ->> 'profileId')::uuid;
	v_owner constant uuid := '85600000-0000-4000-8000-000000000001';
	v_env uuid;
	v_turn jsonb;
	v_view jsonb;
	v_paths jsonb;
	v_stored jsonb;
	v_worker public.qorpera_runtime_workers%rowtype;
	v_change public.qorpera_surface_changes%rowtype;
	v_errcode text;
	v_refused constant text := 'The work this turn did is kept, but Qorpera could not save the turn''s result, so it does not show as finished. The fault is on Qorpera''s side, not in the work. Sending the same message again will fail the same way until it is fixed.';
	v_unfinished constant text := 'Handing in the work did not finish, so it may not have reached the repository yet. The work is kept on the session''s branch; finishing again hands it in. [code=CODING_PUBLICATION_UNFINISHED]';
begin
	update public.qorpera_site_settings set enabled = true, hosts_domain = 'qorpera.site', hosts_enabled = true;
	update public.qorpera_surface_settings set enabled = true, updated_at = clock_timestamp() where singleton = true;
	select environment_id into strict v_env from public.qorpera_company_cofounders where profile_id = v_company;
	perform pg_temp.as_service();
	perform public.qorpera_configure_coding_executor(v_env, 'exec-1434', true, array['codex']);
	set local session_replication_role = replica;
	insert into public.qorpera_coding_machines(id, kind, profile_id, environment_id, member_user_id, owner, machine_id_sha256, binding)
	values ('14340000-0000-4000-8000-0000000000d1', 'member', v_company, v_env, v_owner, 'exec-1434', repeat('9', 64), '{}');
	set local session_replication_role = origin;

	perform pg_temp.ctflb_assert(
		(select pg_get_constraintdef(oid) like '%pg_column_size(artifacts) <= 8192%'
			from pg_constraint
			where conrelid = 'public.qorpera_coding_sessions'::regclass and conname = 'qorpera_coding_sessions_artifacts_check'),
		'the session''s artifacts stay bounded at 8192 bytes'
	);

	v_turn := pg_temp.ctflb_turn(v_company, v_owner, 'bound-full');
	select jsonb_agg(lpad(i::text, 3, '0') || repeat('€', 509) order by i) into v_paths from generate_series(1, 500) i;
	perform pg_temp.ctflb_assert(octet_length(v_paths::text) > 700000, 'the longest list is far larger than the column takes');
	v_view := pg_temp.ctflb_complete(v_turn, 'succeeded', 'Changed 900 files.', pg_temp.ctflb_staged(v_turn, v_paths, 900), 900);
	v_stored := jsonb_build_array(jsonb_build_object(
		'kind', 'staged',
		'branch', 'qorpera/coding/' || (v_turn ->> 'worker'),
		'baseSha', repeat('1', 40),
		'headSha', repeat('4', 40),
		'diffStats', jsonb_build_object('filesChanged', 900, 'additions', 42, 'deletions', 7)
	));
	perform pg_temp.ctflb_assert(
		v_view ->> 'phase' = 'completed' and v_view -> 'artifacts' = v_stored and v_view ->> 'filesChanged' = '900',
		'a hand-in with 500 paths of 512 characters completes, and its record keeps the counts: ' || left(v_view::text, 600)
	);
	perform pg_temp.ctflb_assert(
		(select artifacts = v_stored and pg_column_size(artifacts) < 1024
			from public.qorpera_coding_sessions where worker_id = (v_turn ->> 'worker')::uuid),
		'the session row holds no path list'
	);
	select * into strict v_worker from public.qorpera_runtime_workers where id = (v_turn ->> 'worker')::uuid;
	perform pg_temp.ctflb_assert(
		v_worker.state = 'succeeded' and v_worker.result -> 'staged' = v_stored -> 0,
		'the worker''s report holds no path list: ' || left(v_worker.result::text, 600)
	);
	perform pg_temp.ctflb_assert(
		(select body -> 'staged' = v_stored -> 0 from public.qorpera_runtime_worker_events
			where worker_id = v_worker.id and kind = 'reported' order by id desc limit 1),
		'the worker''s reported event holds no path list'
	);
	select * into strict v_change from public.qorpera_surface_changes
	where session_id = (v_turn ->> 'session')::uuid order by seq desc limit 1;
	perform pg_temp.ctflb_assert(
		cardinality(v_change.affected_paths) = 500
		and (select bool_and(char_length(p) = 512) from unnest(v_change.affected_paths) p)
		and v_change.affected_paths[1] = '001' || repeat('€', 509)
		and v_change.affected_paths[500] = '500' || repeat('€', 509)
		and v_change.diff_stats = jsonb_build_object('filesChanged', 900, 'additions', 42, 'deletions', 7),
		'the change record keeps the whole list: ' || cardinality(v_change.affected_paths)
	);
	perform pg_temp.ctflb_assert(
		(select s.state = 'ready' and s.branch_head_sha = repeat('4', 40)
			and jsonb_array_length(public.qorpera_surface_session_json(s) #> '{changes,0,affectedPaths}') = 500
			from public.qorpera_surface_sessions s where s.id = (v_turn ->> 'session')::uuid),
		'the track is ready and its page reads the whole list from the change'
	);

	v_turn := pg_temp.ctflb_turn(v_company, v_owner, 'bound-over');
	select jsonb_agg(case i when 1 then repeat('a', 700) when 2 then '   ' else 'src/file-' || i || '.ts' end order by i)
	into v_paths from generate_series(1, 600) i;
	v_view := pg_temp.ctflb_complete(v_turn, 'succeeded', 'Changed 600 files.', pg_temp.ctflb_staged(v_turn, v_paths, 600), 600);
	select * into strict v_change from public.qorpera_surface_changes
	where session_id = (v_turn ->> 'session')::uuid order by seq desc limit 1;
	perform pg_temp.ctflb_assert(
		v_view ->> 'phase' = 'completed'
		and cardinality(v_change.affected_paths) = 499
		and v_change.affected_paths[1] = repeat('a', 512)
		and v_change.affected_paths[499] = 'src/file-500.ts'
		and not (v_view #> '{artifacts,0}' ? 'affectedPaths'),
		'a list longer than the kernel keeps is cut, never refused: ' || cardinality(v_change.affected_paths)
	);

	v_turn := pg_temp.ctflb_turn(v_company, v_owner, 'bound-refused');
	begin
		perform pg_temp.ctflb_complete(v_turn, 'succeeded', 'A number for a path.', pg_temp.ctflb_staged(v_turn, '[1]', 1), 1);
		perform pg_temp.ctflb_assert(false, 'a path that is not text must be refused');
	exception when others then
		get stacked diagnostics v_errcode = returned_sqlstate;
		reset role;
		perform pg_temp.ctflb_assert(v_errcode = '22023', 'a path that is not text raises 22023, got ' || coalesce(v_errcode, 'null'));
	end;
	begin
		perform pg_temp.ctflb_complete(v_turn, 'succeeded', 'Text for the list.', pg_temp.ctflb_staged(v_turn, '"src"', 1), 1);
		perform pg_temp.ctflb_assert(false, 'a path list that is not a list must be refused');
	exception when others then
		get stacked diagnostics v_errcode = returned_sqlstate;
		reset role;
		perform pg_temp.ctflb_assert(v_errcode = '22023', 'a list that is not a list raises 22023, got ' || coalesce(v_errcode, 'null'));
	end;

	v_view := pg_temp.ctflb_complete(v_turn, 'failed', v_refused || ' [code=CODING_COMPLETION_REFUSED]', null, null);
	select * into strict v_worker from public.qorpera_runtime_workers where id = (v_turn ->> 'worker')::uuid;
	perform pg_temp.ctflb_assert(
		v_worker.state = 'failed' and v_worker.result ->> 'reason' = 'CODING_COMPLETION_REFUSED'
		and v_worker.result ->> 'summary' = v_refused,
		'a refused completion is the turn''s reason, in plain words without the code: ' || v_worker.result::text
	);
	perform pg_temp.ctflb_assert(
		(select outcome ->> 'reason' = 'CODING_COMPLETION_REFUSED' and outcome ->> 'summary' = v_refused
			from public.qorpera_coding_session_turns where worker_id = v_worker.id and sequence = v_worker.sequence),
		'the turn''s outcome says the same'
	);
	perform pg_temp.ctflb_assert(
		(select state = 'failed' and retry_count = 1 from public.qorpera_surface_sessions where id = (v_turn ->> 'session')::uuid),
		'a refused completion fails the track and is not sent again: '
			|| (select state || ' ' || retry_count from public.qorpera_surface_sessions where id = (v_turn ->> 'session')::uuid)
	);
	perform pg_temp.ctflb_assert(
		(select count(*) filter (where author_kind = 'session' and body = v_refused) = 1
			and count(*) filter (where author_kind = 'system') = 0
			and count(*) filter (where body like '%[code=%') = 0
			from public.qorpera_surface_session_messages where session_id = (v_turn ->> 'session')::uuid),
		'the track shows the plain words once, with no code and no automatic retry line'
	);

	v_turn := pg_temp.ctflb_turn(v_company, v_owner, 'bound-retried');
	perform pg_temp.ctflb_complete(v_turn, 'failed', v_unfinished, null, null);
	perform pg_temp.ctflb_assert(
		(select state = 'queued' and retry_count = 1 from public.qorpera_surface_sessions where id = (v_turn ->> 'session')::uuid),
		'any other failed turn is still tried again once: '
			|| (select state || ' ' || retry_count from public.qorpera_surface_sessions where id = (v_turn ->> 'session')::uuid)
	);

	perform pg_temp.ctflb_assert(
		not has_function_privilege('authenticated', 'public.qorpera_complete_coding_turn(uuid,uuid,text,text,text,jsonb,jsonb,jsonb,text,integer,jsonb)', 'execute')
		and not has_function_privilege('anon', 'public.qorpera_complete_coding_turn(uuid,uuid,text,text,text,jsonb,jsonb,jsonb,text,integer,jsonb)', 'execute')
		and has_function_privilege('service_role', 'public.qorpera_complete_coding_turn(uuid,uuid,text,text,text,jsonb,jsonb,jsonb,text,integer,jsonb)', 'execute'),
		'only the executor''s role completes a turn'
	);
end $$;

rollback;
