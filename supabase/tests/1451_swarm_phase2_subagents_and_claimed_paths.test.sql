-- @fixture 856_folder_company_creation.test.sql until "-- 4. No usable login"

create function pg_temp.sp2_assert(p_condition boolean, p_message text)
returns void language plpgsql as $$
begin
	if not coalesce(p_condition, false) then
		raise exception 'swarm_phase2: %', p_message;
	end if;
end $$;

create function pg_temp.sp2_as(p_user_id uuid)
returns void language sql as $$
	select set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', p_user_id)::text, true)::text::void
$$;

do $$
declare
	v_claim jsonb := current_setting('qorpera_test.claim')::jsonb;
	v_owner constant uuid := '85600000-0000-4000-8000-000000000001';
	v_company uuid := (v_claim ->> 'profileId')::uuid;
	v_env uuid;
	v_surface_id uuid;
	v_res_a jsonb;
	v_res_b jsonb;
	v_res_c jsonb;
	v_sess_a uuid;
	v_sess_b uuid;
	v_sess_c uuid;
	v_claimed jsonb;
	v_lease_a uuid;
	v_lease_b uuid;
	v_turn_b jsonb;
	v_inspect_b jsonb;
	v_errcode text;
	v_exec_ok boolean := false;
begin
	update public.qorpera_surface_settings set enabled = true, updated_at = clock_timestamp() where singleton = true;
	select environment_id into strict v_env from public.qorpera_company_cofounders where profile_id = v_company;

	insert into public.qorpera_coding_executors(environment_id, owner, enabled, harnesses)
	values (v_env, 'phase2-node', true, array['codex', 'claude-code', 'gemini'])
	on conflict (environment_id, owner) do update
		set harnesses = excluded.harnesses, enabled = true;
	select 'gemini' = any(harnesses) into v_exec_ok
	from public.qorpera_coding_executors where environment_id = v_env and owner = 'phase2-node';
	perform pg_temp.sp2_assert(v_exec_ok, 'coding executors accept gemini harness');

	perform pg_temp.sp2_as(v_owner);
	set local role authenticated;
	v_surface_id := (public.qorpera_create_surface(
		v_company, 'Portal App', 'portal-app', 'live_build', 'web_app', 'pointer', '#0a84ff', null, null, false
	) ->> 'id')::uuid;
	reset role;

	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;

	v_errcode := null;
	begin
		perform public.qorpera_native_surface_start_session(
			v_company, v_surface_id, 'Escape path', 'Bad', 'cofounder', 'Co-Founder',
			null, null, null, null, false, null, null, null, 'none', array['../secret']
		);
	exception when others then
		v_errcode := sqlstate;
	end;
	perform pg_temp.sp2_assert(v_errcode = '22023', 'rejects invalid traversal claimedPaths');

	v_res_a := public.qorpera_native_surface_start_session(
		v_company, v_surface_id, 'Build auth module', 'Auth module', 'cofounder', 'Co-Founder',
		null, null, null, null, true, null, null, null, 'checks_only', array['src/auth', 'src/shared/types.ts']
	);
	v_sess_a := (v_res_a ->> 'sessionId')::uuid;
	perform pg_temp.sp2_assert(
		jsonb_array_length(v_res_a -> 'claimedPaths') = 2
		and jsonb_array_length(v_res_a -> 'overlappingSiblings') = 0
		and jsonb_array_length(v_res_a -> 'session' -> 'claimedPaths') = 2,
		'first session stores claimedPaths with zero overlaps'
	);

	v_res_b := public.qorpera_native_surface_start_session(
		v_company, v_surface_id, 'Build login page', 'Login page', 'cofounder', 'Co-Founder',
		null, null, null, null, false, null, null, null, 'none', array['src/auth/login.tsx']
	);
	v_sess_b := (v_res_b ->> 'sessionId')::uuid;
	perform pg_temp.sp2_assert(
		jsonb_array_length(v_res_b -> 'overlappingSiblings') = 1
		and (v_res_b -> 'overlappingSiblings' -> 0 ->> 'sessionId')::uuid = v_sess_a
		and (v_res_b -> 'overlappingSiblings' -> 0 ->> 'overlapsClaimedPaths')::boolean = true,
		'overlapping sibling is reported immediately when starting parallel session'
	);

	v_res_c := public.qorpera_native_surface_start_session(
		v_company, v_surface_id, 'Build billing page', 'Billing page', 'cofounder', 'Co-Founder',
		null, null, null, null, false, null, null, null, 'none', array['src/billing']
	);
	v_sess_c := (v_res_c ->> 'sessionId')::uuid;
	perform pg_temp.sp2_assert(
		jsonb_array_length(v_res_c -> 'overlappingSiblings') = 0,
		'disjoint sibling reports zero overlaps'
	);

	v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(16, 'sessions');
	select (elem ->> 'leaseToken')::uuid into strict v_lease_a
	from jsonb_array_elements(v_claimed -> 'sessions') elem
	where (elem ->> 'sessionId')::uuid = v_sess_a;
	select (elem ->> 'leaseToken')::uuid into strict v_lease_b
	from jsonb_array_elements(v_claimed -> 'sessions') elem
	where (elem ->> 'sessionId')::uuid = v_sess_b;

	v_turn_b := public.qorpera_native_surface_read_session_turn(v_company, v_sess_b, v_lease_b);
	perform pg_temp.sp2_assert(
		jsonb_array_length(v_turn_b -> 'claimedPaths') = 1
		and jsonb_array_length(v_turn_b -> 'siblingSessions') = 2
		and exists (
			select 1 from jsonb_array_elements(v_turn_b -> 'siblingSessions') sib
			where (sib ->> 'sessionId')::uuid = v_sess_a
				and (sib ->> 'overlapsClaimedPaths')::boolean = true
		)
		and exists (
			select 1 from jsonb_array_elements(v_turn_b -> 'siblingSessions') sib
			where (sib ->> 'sessionId')::uuid = v_sess_c
				and (sib ->> 'overlapsClaimedPaths')::boolean = false
		),
		'read_session_turn exposes claimedPaths and siblingSessions with overlap flags'
	);

	v_inspect_b := public.qorpera_native_surface_inspect_session(v_company, v_sess_b);
	perform pg_temp.sp2_assert(
		jsonb_array_length(v_inspect_b -> 'claimedPaths') = 1
		and jsonb_array_length(v_inspect_b -> 'activeSiblings') = 2,
		'inspect_session exposes claimedPaths and activeSiblings'
	);

	reset role;
end $$;
