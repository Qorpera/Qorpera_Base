-- @fixture 856_folder_company_creation.test.sql until "-- 4. No usable login"

create function pg_temp.sp2_asking_run(p_company uuid) returns uuid language sql stable security definer as $$
	select id from public.qorpera_execution_runs where profile_id = p_company order by created_at, id limit 1
$$;
select pg_temp.as_service() \g /dev/null
select set_config('qorpera.folder_wake_admission', '', true) \g /dev/null
select public.qorpera_folder_materialize_company((current_setting('qorpera_test.claim')::jsonb ->> 'profileId')::uuid, 16) \g /dev/null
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
			null, null, null, null, false, null, null, pg_temp.sp2_asking_run(v_company), 'none', array['../secret']
		);
	exception when others then
		v_errcode := sqlstate;
	end;
	perform pg_temp.sp2_assert(v_errcode = '22023', 'rejects invalid traversal claimedPaths');

	v_res_a := public.qorpera_native_surface_start_session(
		v_company, v_surface_id, 'Build auth module', 'Auth module', 'cofounder', 'Co-Founder',
		null, null, null, null, true, null, null, pg_temp.sp2_asking_run(v_company), 'checks_only', array['src/auth', 'src/shared/types.ts']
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
		null, null, null, null, false, null, null, pg_temp.sp2_asking_run(v_company), 'none', array['src/auth/login.tsx']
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
		null, null, null, null, false, null, null, pg_temp.sp2_asking_run(v_company), 'none', array['src/billing']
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

create or replace function public.qorpera_authorize_coding_turn(p_binding jsonb)
returns jsonb language sql as $$ select jsonb_build_object('coding', p_binding) $$;

create or replace function public.qorpera_begin_native_company_execution_v2(
	p_binding jsonb, p_binary_sha256 text, p_runtime_bundle_sha256 text, p_reasoning_policy_sha256 text,
	p_tool_catalog_text text, p_context_sha256 text, p_context_bytes integer
) returns jsonb language sql as $$ select p_tool_catalog_text::jsonb $$;

create function pg_temp.sp2_check_catalog(p_scope jsonb, p_names text[], p_allowed boolean)
returns void language plpgsql as $$
declare
	v_catalog jsonb;
	v_admitted jsonb;
begin
	select jsonb_build_object('tools', jsonb_agg(jsonb_build_object('name', name)))
	into v_catalog from unnest(p_names) as name;
	begin
		v_admitted := public.qorpera_begin_native_coding_execution(
			p_scope, repeat('a',64), repeat('b',64), repeat('c',64), v_catalog::text, repeat('d',64), 100
		);
	exception when insufficient_privilege then
		if p_allowed then raise; end if;
		return;
	end;
	perform pg_temp.sp2_assert(p_allowed and v_admitted = v_catalog, 'launch must preserve the admitted catalog: ' || v_catalog::text);
end $$;

do $$
declare
	v_agents text[] := array['subagent_spawn','subagent_wait','subagent_status','subagent_cancel'];
	v_trees text[] := array['coding_subworktree_create','coding_subworktree_diff','coding_subworktree_merge','coding_subworktree_cleanup'];
	v_commands text[] := array['coding_run_command','coding_read_command','coding_cancel_command'];
	v_base text[] := array['coding_finish','coding_ask','make_picture','company_search'];
	v_surface text[] := array['coding_record_change','coding_view_attachment','coding_publish_artifact','coding_report_progress','configure_surface_runtime'];
	v_studio text[] := array['coding_finish','coding_ask','stage_surface_patch','company_read','company_list'];
	v_ops text[] := array['coding_finish','coding_ask','stage_surface_ops_action','company_read','company_list'];
	v_scope jsonb := jsonb_build_object('surfaceSessionId', extensions.gen_random_uuid(), 'harness', 'gemini');
begin
	perform pg_temp.sp2_check_catalog('{"harness":"codex"}', v_commands || v_base || v_agents || v_trees, true);
	perform pg_temp.sp2_check_catalog('{"harness":"claude-code"}', v_base || v_trees, true);
	perform pg_temp.sp2_check_catalog(v_scope, v_commands || v_base || v_surface || v_agents || v_trees, true);
	perform pg_temp.sp2_check_catalog(v_scope, v_commands || v_base || v_agents || array['company_write'], false);
	perform pg_temp.sp2_check_catalog(v_scope, v_commands || v_base || array['swarm_read_board','swarm_post_note'], false);
	perform pg_temp.sp2_check_catalog(v_scope, v_commands || v_base || v_agents || array['coding_workspace'], false);
	perform pg_temp.sp2_check_catalog(v_scope, v_commands || v_base || v_trees || v_trees, false);
	perform pg_temp.sp2_check_catalog(v_scope, v_agents || v_trees, false);
	v_scope := v_scope || '{"workspaceKind":"surface_folder"}';
	perform pg_temp.sp2_check_catalog(v_scope, v_commands || v_studio || v_agents, true);
	perform pg_temp.sp2_check_catalog(v_scope, v_commands || v_studio || v_trees, false);
	v_scope := v_scope || '{"workspaceKind":"surface_ops"}';
	perform pg_temp.sp2_check_catalog(v_scope, v_commands || v_ops || v_agents, true);
	perform pg_temp.sp2_check_catalog(v_scope, v_commands || v_ops || v_trees, false);
end $$;

rollback;
