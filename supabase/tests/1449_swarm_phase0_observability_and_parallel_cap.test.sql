-- @fixture 924_folder_runtime_base.test.sql until "-- The checks start here"

create function pg_temp.t1449_ok(p_ok boolean, p_message text) returns void language plpgsql as $$
begin
	if p_ok is distinct from true then
		raise exception 'Swarm phase 0 test 1449 failed: %', p_message;
	end if;
end $$;

create function pg_temp.t1449_err(p_sql text) returns text language plpgsql as $$
begin
	execute p_sql;
	return 'ok';
exception when others then
	return sqlstate || ' ' || sqlerrm;
end $$;

reset role;
do $$
declare
	v_run uuid := (current_setting('qorpera_test.base_binding')::jsonb ->> 'runId')::uuid;
	v_assignment uuid := (current_setting('qorpera_test.base_binding')::jsonb ->> 'assignmentId')::uuid;
	v_user_a uuid := '14490000-0000-4000-8000-000000000011';
	v_user_b uuid := '14490000-0000-4000-8000-000000000012';
	v_res jsonb;
	v_obs text := pg_get_functiondef('public.qorpera_record_runtime_observation(uuid,jsonb)'::regprocedure);
begin
	perform pg_temp.t1449_ok(strpos(v_obs, '''more_tools''') > 0, 'qorpera_record_runtime_observation allows more_tools');
	perform pg_temp.t1449_ok(public.qorpera_claude_worker_run_cap() = 16, 'global default Claude parallel cap is 16');

	perform pg_temp.t1449_ok(
		has_function_privilege('authenticated', 'public.qorpera_get_my_claude_parallel_cap()', 'execute')
		and has_function_privilege('authenticated', 'public.qorpera_set_my_claude_parallel_cap(smallint)', 'execute')
		and not has_function_privilege('anon', 'public.qorpera_get_my_claude_parallel_cap()', 'execute')
		and not has_function_privilege('anon', 'public.qorpera_set_my_claude_parallel_cap(smallint)', 'execute')
		and not has_function_privilege('service_role', 'public.qorpera_get_my_claude_parallel_cap()', 'execute')
		and not has_function_privilege('service_role', 'public.qorpera_set_my_claude_parallel_cap(smallint)', 'execute')
		and not has_function_privilege('qorpera_secret_broker', 'public.qorpera_get_my_claude_parallel_cap()', 'execute')
		and not has_function_privilege('qorpera_secret_broker', 'public.qorpera_set_my_claude_parallel_cap(smallint)', 'execute'),
		'member Claude parallel cap RPCs are authenticated-only'
	);

	insert into auth.users(id, email) values
		(v_user_a, 'swarm-p0-a@example.test'),
		(v_user_b, 'swarm-p0-b@example.test');

	perform pg_temp.base_claims('service_role');
	set local role service_role;
	v_res := public.qorpera_record_runtime_observation_batch(
		v_run,
		jsonb_build_array(
			jsonb_build_object(
				'schema', 'qorpera.runtime-observation/v1',
				'attemptId', extensions.gen_random_uuid(),
				'parentAttemptId', null,
				'assignmentId', v_assignment,
				'phase', 'start',
				'operation', 'more_tools',
				'logicalOperationSha256', repeat('7', 64),
				'observedAt', '2026-12-11T12:00:00.000Z',
				'durationMs', null,
				'status', 'started',
				'errorCategory', null,
				'receiptId', null,
				'readId', null,
				'inputBytes', null,
				'outputBytes', null,
				'inputTokens', null,
				'outputTokens', null,
				'cachedInputTokens', null,
				'cacheWriteInputTokens', null,
				'reasoningOutputTokens', null,
				'totalTokens', null
			)
		)
	);
	reset role;
	perform pg_temp.t1449_ok(
		v_res #>> '{receipts,0,schema}' = 'qorpera.runtime-observation-receipt/v1'
		and (select count(*) from public.qorpera_runtime_observations where run_id = v_run and operation = 'more_tools') = 1,
		'more_tools observation recorded: ' || v_res::text
	);

	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	perform pg_temp.t1449_ok(
		pg_temp.t1449_err('select public.qorpera_get_my_claude_parallel_cap()') like '42501 %'
		and pg_temp.t1449_err('select public.qorpera_set_my_claude_parallel_cap(24::smallint)') like '42501 %',
		'service_role rejected by member parallel cap RPCs'
	);

	perform set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_user_a)::text, true);
	set local role authenticated;
	v_res := public.qorpera_get_my_claude_parallel_cap();
	reset role;
	perform pg_temp.t1449_ok(
		v_res ->> 'schema' = 'qorpera.member-claude-parallel-cap/v1'
		and (v_res ->> 'effectiveCap')::integer = 16
		and (v_res ->> 'globalDefaultCap')::integer = 16
		and v_res -> 'overrideCap' = 'null'::jsonb
		and (v_res ->> 'activeCount')::integer = 0
		and (v_res ->> 'minCap')::integer = 1
		and (v_res ->> 'maxCap')::integer = 64,
		'initial member parallel cap matches default 16: ' || v_res::text
	);

	set local role authenticated;
	perform pg_temp.t1449_ok(
		pg_temp.t1449_err('select public.qorpera_set_my_claude_parallel_cap(0::smallint)') like '22023 %'
		and pg_temp.t1449_err('select public.qorpera_set_my_claude_parallel_cap(65::smallint)') like '22023 %',
		'invalid member parallel cap bounds rejected with 22023'
	);
	v_res := public.qorpera_set_my_claude_parallel_cap(24::smallint);
	reset role;
	perform pg_temp.t1449_ok(
		(v_res ->> 'effectiveCap')::integer = 24
		and (v_res ->> 'overrideCap')::integer = 24
		and (v_res ->> 'globalDefaultCap')::integer = 16,
		'member A override set to 24: ' || v_res::text
	);

	perform set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_user_b)::text, true);
	set local role authenticated;
	v_res := public.qorpera_get_my_claude_parallel_cap();
	reset role;
	perform pg_temp.t1449_ok(
		(v_res ->> 'effectiveCap')::integer = 16
		and v_res -> 'overrideCap' = 'null'::jsonb,
		'member B remains at default 16 when member A overrides: ' || v_res::text
	);

	perform set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_user_a)::text, true);
	set local role authenticated;
	v_res := public.qorpera_set_my_claude_parallel_cap(null::smallint);
	reset role;
	perform pg_temp.t1449_ok(
		(v_res ->> 'effectiveCap')::integer = 16
		and v_res -> 'overrideCap' = 'null'::jsonb,
		'member A reset to null reverts to default 16: ' || v_res::text
	);
end $$;

set constraints all immediate;
rollback;
