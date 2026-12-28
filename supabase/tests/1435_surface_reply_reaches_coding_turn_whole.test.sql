-- @fixture 856_folder_company_creation.test.sql until "-- 4. No usable login"

create function pg_temp.srct_assert(p_condition boolean, p_message text)
returns void language plpgsql as $$
begin
	if not coalesce(p_condition, false) then
		raise exception 'surface_reply_reaches_coding_turn_whole: %', p_message;
	end if;
end $$;

create function pg_temp.srct_member(p_user uuid, p_sql text)
returns jsonb language plpgsql as $$
declare v_result jsonb;
begin
	perform set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', p_user)::text, true);
	set local role authenticated;
	execute p_sql into v_result;
	reset role;
	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	return v_result;
end $$;

create function pg_temp.srct_service(p_sql text)
returns jsonb language plpgsql as $$
declare v_result jsonb;
begin
	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	execute p_sql into v_result;
	reset role;
	return v_result;
end $$;

create function pg_temp.srct_turn(p_session uuid)
returns jsonb language plpgsql as $$
declare
	v_claimed jsonb;
	v_lease uuid;
	v_enqueued jsonb;
begin
	v_claimed := pg_temp.srct_service($q$select public.qorpera_surface_claim_pending_jobs_for_lane(16, 'sessions')$q$);
	select (elem ->> 'leaseToken')::uuid into strict v_lease
	from jsonb_array_elements(v_claimed -> 'sessions') elem
	where (elem ->> 'sessionId')::uuid = p_session;
	v_enqueued := pg_temp.srct_service(format('select public.qorpera_surface_enqueue_session_run(%L, %L)', p_session, v_lease));
	if v_enqueued ->> 'status' <> 'enqueued' then
		raise exception 'surface_reply_reaches_coding_turn_whole: enqueue failed: %', v_enqueued;
	end if;
	return v_enqueued || jsonb_build_object('leaseToken', v_lease);
end $$;

create function pg_temp.srct_read(p_company uuid, p_session uuid, p_lease uuid)
returns jsonb language sql as $$
	select pg_temp.srct_service(format(
		'select public.qorpera_native_surface_read_session_turn(%L, %L, %L)', p_company, p_session, p_lease
	))
$$;

create function pg_temp.srct_finish(p_worker uuid, p_head text)
returns void language plpgsql as $$
declare v_claim jsonb;
begin
	v_claim := pg_temp.srct_service($q$select public.qorpera_claim_coding_session('exec-1435', 60)$q$);
	if v_claim ->> 'workerId' is distinct from p_worker::text then
		raise exception 'surface_reply_reaches_coding_turn_whole: expected to claim %, got %', p_worker, v_claim;
	end if;
	perform pg_temp.srct_service(format(
		'select to_jsonb(public.qorpera_complete_coding_turn(p_worker_id => %L, p_lease_token => %L, p_outcome => %L, p_summary => %L, p_artifacts => %L))',
		p_worker, v_claim ->> 'leaseToken', 'succeeded', 'Done.',
		jsonb_build_array(jsonb_build_object(
			'kind', 'staged', 'branch', 'qorpera/coding/' || p_worker::text, 'baseSha', repeat('1', 40), 'headSha', p_head
		))
	));
end $$;

create function pg_temp.srct_lose_lease(p_session uuid, p_worker uuid)
returns void language plpgsql as $$
begin
	update public.qorpera_surface_sessions
	set lease_expires_at = clock_timestamp() - interval '5 minutes'
	where id = p_session;
	update public.qorpera_coding_sessions
	set phase = 'running', lease_owner = 'exec-1435', lease_token = extensions.gen_random_uuid(),
		lease_until = clock_timestamp() - interval '5 minutes'
	where worker_id = p_worker;
	perform public.qorpera_surface_expire_coding_sessions(clock_timestamp(), 16);
end $$;

do $$
declare
	v_claim jsonb := current_setting('qorpera_test.claim')::jsonb;
	v_anna constant uuid := '85600000-0000-4000-8000-000000000001';
	v_other_owner constant uuid := '14350000-0000-4000-8000-000000000098';
	v_company_b constant uuid := '14350000-0000-4000-8000-000000000011';
	v_env_b constant uuid := '14350000-0000-4000-8000-000000000021';
	v_company uuid := (v_claim ->> 'profileId')::uuid;
	v_env uuid;
	v_function text;
	v_surface uuid;
	v_session uuid;
	v_second uuid;
	v_worker uuid;
	v_second_worker uuid;
	v_run jsonb;
	v_read jsonb;
	v_turn public.qorpera_coding_session_turns%rowtype;
	v_first constant text := left(repeat('Byg en forside til butikken med æøå og priser. ', 300), 8999) || '!';
	v_long constant text := left(repeat('Ret prisen på forsiden — linje æøå 0123456789. ', 300), 9999) || '!';
	v_longer constant text := left(repeat('Tilføj en kurv og en kasse, og vis momsen på hver linje. ', 300), 11999) || '?';
	v_short constant text := 'Make the button blue.';
	v_head text;
	v_messages integer;
	v_state text;
	v_text text;
begin
	foreach v_function in array array[
		'public.qorpera_surface_turn_input_head(text)',
		'public.qorpera_surface_turn_whole_input(public.qorpera_surface_sessions)'
	] loop
		perform pg_temp.srct_assert(
			not has_function_privilege('service_role', v_function, 'EXECUTE')
			and not has_function_privilege('authenticated', v_function, 'EXECUTE')
			and not has_function_privilege('anon', v_function, 'EXECUTE'),
			v_function || ' is no API role''s'
		);
	end loop;
	perform pg_temp.srct_assert(
		char_length(v_first) = 9000 and char_length(v_long) = 10000 and char_length(v_longer) = 12000
		and octet_length(v_long) > 10000,
		'the test messages have the lengths the checks below name'
	);
	perform pg_temp.srct_assert(
		public.qorpera_surface_turn_input_head(v_short) = v_short
		and public.qorpera_surface_turn_input_head(repeat('a', 2000)) = repeat('a', 2000)
		and public.qorpera_surface_turn_input_head(repeat('a', 2001))
			= repeat('a', 1900) || E'\n[Cut here: this is the start of a message of 2001 characters.]'
		and octet_length(public.qorpera_surface_turn_input_head(repeat('å', 16000))) <= 2000,
		'a message of at most 2,000 bytes is its own record; a longer one is recorded as a marked start within 2,000 bytes'
	);

	update public.qorpera_surface_settings set enabled = true, updated_at = clock_timestamp() where singleton = true;
	select environment_id into strict v_env from public.qorpera_company_cofounders where profile_id = v_company;
	insert into auth.users(id, email) values (v_other_owner, 'owner-srct-b@example.test');
	insert into public.qorpera_profiles(id, name, created_by_user_id) values (v_company_b, 'SRCT Executor Co', v_other_owner);
	insert into public.qorpera_company_environments(id, profile_id, name, contract_version, created_by_user_id)
	values (v_env_b, v_company_b, 'SRCT Executor Env', 1, v_other_owner);
	perform pg_temp.as_service();
	perform public.qorpera_configure_coding_executor(v_env_b, 'exec-1435', true, array['codex', 'claude-code']);
	set local session_replication_role = replica;
	insert into public.qorpera_coding_machines(id, kind, profile_id, environment_id, member_user_id, owner, machine_id_sha256, binding)
	values ('14350000-0000-4000-8000-0000000000d1', 'member', v_company, v_env, v_anna, 'exec-1435', repeat('8', 64), '{}');
	set local session_replication_role = origin;

	v_surface := (pg_temp.srct_member(v_anna, format(
		'select public.qorpera_create_surface(%L, %L, %L, %L, %L, %L, %L, null, null, false)',
		v_company, 'Shop', 'shop', 'live_build', 'website', 'globe', '#0a84ff'
	)) ->> 'id')::uuid;
	update public.qorpera_surfaces set live_head_sha = repeat('1', 40) where id = v_surface;

	v_session := (pg_temp.srct_member(v_anna, format(
		'select public.qorpera_start_surface_session(%L, %L, %L)', v_surface, 'Make a hero', 'Hero'
	)) ->> 'id')::uuid;
	v_run := pg_temp.srct_turn(v_session);
	v_worker := (v_run ->> 'workerId')::uuid;
	v_read := pg_temp.srct_read(v_company, v_session, (v_run ->> 'leaseToken')::uuid);
	perform pg_temp.srct_assert(
		v_read ? 'turnInput' and v_read -> 'turnInput' = 'null'::jsonb,
		'a track''s first turn has no member reply to hand over: ' || coalesce(v_read -> 'turnInput', 'null'::jsonb)::text
	);
	perform pg_temp.srct_finish(v_worker, repeat('2', 40));

	perform pg_temp.srct_member(v_anna, format(
		'select public.qorpera_reply_surface_session(%L, %L)', v_session, v_long
	));
	perform pg_temp.srct_assert(
		(select m.body from public.qorpera_surface_session_messages m
			where m.session_id = v_session and m.author_kind = 'member'
			order by m.created_at desc, m.id desc limit 1) = v_long,
		'the 10,000-character reply is stored whole'
	);
	v_run := pg_temp.srct_turn(v_session);
	select * into strict v_turn from public.qorpera_coding_session_turns where worker_id = v_worker and sequence = 2;
	v_head := public.qorpera_surface_turn_input_head(v_long);
	perform pg_temp.srct_assert(
		v_turn.input_from = 'member' and v_turn.input_text = v_head and octet_length(v_turn.input_text) <= 2000
		and v_turn.input_text like E'%\n[Cut here: this is the start of a message of 10000 characters.]'
		and position(split_part(v_turn.input_text, E'\n[Cut here: ', 1) in v_long) = 1
		and (select dispatch ->> 'followUp' from public.qorpera_runtime_workers where id = v_worker) = v_head,
		'the turn''s record keeps the start of the reply and says it is cut: ' || right(v_turn.input_text, 120)
	);
	v_read := pg_temp.srct_read(v_company, v_session, (v_run ->> 'leaseToken')::uuid);
	perform pg_temp.srct_assert(
		v_read #>> '{turnInput,whole}' = v_long and char_length(v_read #>> '{turnInput,whole}') = 10000
		and v_read #>> '{turnInput,recorded}' = v_turn.input_text,
		'the session''s turn read hands the 10,000-character reply over whole, with the record it stands for: '
			|| char_length(coalesce(v_read #>> '{turnInput,whole}', ''))
	);
	perform pg_temp.srct_finish(v_worker, repeat('3', 40));

	perform pg_temp.srct_member(v_anna, format(
		'select public.qorpera_reply_surface_session(%L, %L)', v_session, v_short
	));
	v_run := pg_temp.srct_turn(v_session);
	select * into strict v_turn from public.qorpera_coding_session_turns where worker_id = v_worker and sequence = 3;
	v_read := pg_temp.srct_read(v_company, v_session, (v_run ->> 'leaseToken')::uuid);
	perform pg_temp.srct_assert(
		v_turn.input_from = 'member' and v_turn.input_text = v_short and v_read -> 'turnInput' = 'null'::jsonb,
		'a short reply is the turn''s record itself and nothing more is handed over: ' || v_turn.input_text
	);
	perform pg_temp.srct_finish(v_worker, repeat('4', 40));

	perform pg_temp.srct_member(v_anna, format(
		'select public.qorpera_reply_surface_session(%L, %L)', v_session, v_longer
	));
	v_run := pg_temp.srct_turn(v_session);
	perform pg_temp.srct_lose_lease(v_session, v_worker);
	perform pg_temp.srct_assert(
		(select state = 'queued' and retry_count = 1 from public.qorpera_surface_sessions where id = v_session)
		and (select outcome ->> 'state' from public.qorpera_coding_session_turns where worker_id = v_worker and sequence = 4)
			in ('failed', 'cancelled'),
		'a turn whose machine stopped answering is queued again by the platform'
	);
	v_run := pg_temp.srct_turn(v_session);
	select * into strict v_turn from public.qorpera_coding_session_turns where worker_id = v_worker and sequence = 5;
	v_read := pg_temp.srct_read(v_company, v_session, (v_run ->> 'leaseToken')::uuid);
	perform pg_temp.srct_assert(
		v_turn.input_from = 'member' and v_turn.input_text = public.qorpera_surface_turn_input_head(v_longer)
		and v_read #>> '{turnInput,whole}' = v_longer and char_length(v_read #>> '{turnInput,whole}') = 12000
		and v_read #>> '{turnInput,recorded}' = v_turn.input_text,
		'the platform''s own resend after a failed turn carries the whole 12,000-character reply: '
			|| char_length(coalesce(v_read #>> '{turnInput,whole}', ''))
	);

	v_second := (pg_temp.srct_member(v_anna, format(
		'select public.qorpera_start_surface_session(%L, %L, %L)', v_surface, v_first, 'Front page'
	)) ->> 'id')::uuid;
	v_run := pg_temp.srct_turn(v_second);
	v_second_worker := (v_run ->> 'workerId')::uuid;
	v_read := pg_temp.srct_read(v_company, v_second, (v_run ->> 'leaseToken')::uuid);
	perform pg_temp.srct_assert(
		v_read ->> 'prompt' = v_first and v_read -> 'turnInput' = 'null'::jsonb,
		'a track''s first message of 9,000 characters reaches its first turn whole, as before'
	);
	perform pg_temp.srct_lose_lease(v_second, v_second_worker);
	v_run := pg_temp.srct_turn(v_second);
	select * into strict v_turn from public.qorpera_coding_session_turns where worker_id = v_second_worker and sequence = 2;
	v_read := pg_temp.srct_read(v_company, v_second, (v_run ->> 'leaseToken')::uuid);
	perform pg_temp.srct_assert(
		v_turn.input_from = 'member' and v_turn.input_text = public.qorpera_surface_turn_input_head(v_first)
		and v_read #>> '{turnInput,whole}' = v_first and v_read #>> '{turnInput,recorded}' = v_turn.input_text,
		'the resend of a track''s first message carries it whole too: '
			|| char_length(coalesce(v_read #>> '{turnInput,whole}', ''))
	);

	select count(*) into v_messages from public.qorpera_surface_session_messages where session_id = v_session;
	begin
		perform pg_temp.srct_member(v_anna, format(
			'select public.qorpera_reply_surface_session(%L, %L)', v_session, repeat('a', 16001)
		));
		perform pg_temp.srct_assert(false, 'a reply of 16,001 characters must be refused');
	exception when others then
		get stacked diagnostics v_state = returned_sqlstate, v_text = message_text;
		reset role;
		perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
		perform pg_temp.srct_assert(
			v_state = '22023' and v_text = 'This message is too long. A message can be up to 16,000 characters.',
			'a reply of 16,001 characters is refused in plain words: ' || v_state || ' ' || v_text
		);
	end;
	perform pg_temp.srct_assert(
		(select count(*) from public.qorpera_surface_session_messages where session_id = v_session) = v_messages,
		'a refused reply stores nothing'
	);
	perform pg_temp.srct_member(v_anna, format(
		'select public.qorpera_reply_surface_session(%L, %L)', v_session, repeat('å', 16000)
	));
	v_run := pg_temp.srct_turn(v_session);
	v_read := pg_temp.srct_read(v_company, v_session, (v_run ->> 'leaseToken')::uuid);
	perform pg_temp.srct_assert(
		v_read #>> '{turnInput,whole}' = repeat('å', 16000),
		'a reply of exactly 16,000 characters is taken and handed over whole, also when each takes two bytes'
	);
end $$;
