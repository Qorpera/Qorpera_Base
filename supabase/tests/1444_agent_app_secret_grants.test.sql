-- @fixture 856_folder_company_creation.test.sql until "-- 4. No usable login"

create or replace function pg_temp.aasg_assert(p_ok boolean, p_msg text)
returns void language plpgsql as $$
begin
	if not coalesce(p_ok, false) then
		raise exception '1444_agent_app_secret_grants failed: %', p_msg;
	end if;
end $$;

create or replace function pg_temp.aasg_as(p_user uuid)
returns void language sql as $$
	select set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', p_user)::text, true)::text::void
$$;

do $$
declare
	v_claim jsonb := current_setting('qorpera_test.claim')::jsonb;
	v_company uuid := (v_claim ->> 'profileId')::uuid;
	v_owner constant uuid := '85600000-0000-4000-8000-000000000001';
	v_other_owner constant uuid := '14440000-0000-4000-8000-000000000002';
	v_other_company constant uuid := '14440000-0000-4000-8000-000000000003';
	v_broker_id constant uuid := '14440000-0000-4000-8000-000000000004';
	v_secret_url constant uuid := '14440000-0000-4000-8000-000000000005';
	v_secret_token constant uuid := '14440000-0000-4000-8000-000000000006';
	v_secret_member constant uuid := '14440000-0000-4000-8000-000000000007';
	v_secret_revoked constant uuid := '14440000-0000-4000-8000-000000000008';
	v_broker_cap constant text := repeat('a', 64);
	v_machine_1 constant text := repeat('1', 64);
	v_machine_2 constant text := repeat('2', 64);
	v_machine_3 constant text := repeat('3', 64);
	v_img constant text := '127.0.0.1:5000/qorpera-apps/analytics@sha256:' || repeat('9', 64);
	v_env_id uuid;
	v_surface_app uuid;
	v_surface_other_app uuid;
	v_surface_studio uuid;
	v_site_id uuid;
	v_dep_id uuid;
	v_preview_id uuid;
	v_session_id uuid;
	v_lease_token uuid := '14440000-0000-4000-8000-0000000000aa';
	v_res jsonb;
	v_grants jsonb;
	v_claimed jsonb;
	v_pub jsonb;
	v_auth_1 jsonb;
	v_auth_2 jsonb;
	v_err text;
	v_audit_count integer;
	v_unpub_rows integer;
	v_pub_job_count integer;
begin
	perform pg_temp.aasg_assert(
		has_function_privilege(
			'service_role',
			'public.qorpera_native_surface_configure_runtime(uuid,uuid,text,uuid,uuid,text,text[],text[],jsonb,text,boolean,boolean)',
			'EXECUTE'
		)
		and not has_function_privilege(
			'authenticated',
			'public.qorpera_native_surface_configure_runtime(uuid,uuid,text,uuid,uuid,text,text[],text[],jsonb,text,boolean,boolean)',
			'EXECUTE'
		)
		and not has_function_privilege(
			'anon',
			'public.qorpera_native_surface_configure_runtime(uuid,uuid,text,uuid,uuid,text,text[],text[],jsonb,text,boolean,boolean)',
			'EXECUTE'
		)
		and not has_function_privilege(
			'qorpera_secret_broker',
			'public.qorpera_native_surface_configure_runtime(uuid,uuid,text,uuid,uuid,text,text[],text[],jsonb,text,boolean,boolean)',
			'EXECUTE'
		)
		and not has_function_privilege(
			'service_role',
			'public.qorpera_surface_trigger_runtime_refresh(uuid,uuid)',
			'EXECUTE'
		)
		and exists (
			select 1 from public.qorpera_native_host_calls
			where name = 'qorpera_native_surface_configure_runtime' and scope = 'profile'
		),
		'privileges and native host registration are configured cleanly'
	);

	update public.qorpera_site_settings
	set enabled = true, public_enabled = true, domains_enabled = true, hosts_domain = 'qorpera.site', hosts_enabled = true;
	update public.qorpera_surface_settings set enabled = true, updated_at = clock_timestamp() where singleton = true;

	select environment_id into strict v_env_id from public.qorpera_company_cofounders where profile_id = v_company;

	insert into auth.users(id, email) values (v_other_owner, 'other-1444@example.test');
	insert into public.qorpera_profiles(id, name, created_by_user_id) values (v_other_company, 'Other Co 1444', v_other_owner);
	insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role)
	values (v_other_company, v_other_owner, 'other-1444@example.test', 'Other Owner', 'owner');

	perform pg_temp.as_service();
	perform public.qorpera_configure_coding_executor(v_env_id, 'exec-1444-n1', true, array['codex']);
	perform public.qorpera_configure_coding_executor(v_env_id, 'exec-1444-n2', true, array['codex']);
	perform public.qorpera_configure_coding_executor(v_env_id, 'exec-1444-disabled', false, array['codex']);
	update public.qorpera_coding_executors
	set enabled = owner in ('exec-1444-n1', 'exec-1444-n2'),
		nas_machine_id_sha256 = case owner
			when 'exec-1444-n1' then v_machine_1
			when 'exec-1444-n2' then v_machine_2
			when 'exec-1444-disabled' then v_machine_3
			else nas_machine_id_sha256
		end
	where environment_id = v_env_id;

	insert into public.qorpera_cloud_secret_broker_authorities(
		id, profile_id, service_origin, key_id, capability_sha256
	) values (
		v_broker_id, v_company, 'https://broker-1444.example.test', 'company-kek-1444', v_broker_cap
	);

	insert into public.qorpera_cloud_secrets(
		id, profile_id, environment_id, broker_authority_id, owner_kind, owner_user_id,
		connector_id, secret_name, purpose, status, current_version, created_by_user_id,
		revoked_at, revoked_by_user_id
	) values
		(v_secret_url, v_company, v_env_id, v_broker_id, 'company', null, 'environment', 'ops_gateway_url', 'Operations gateway base URL', 'active', 1, v_owner, null, null),
		(v_secret_token, v_company, v_env_id, v_broker_id, 'company', null, 'environment', 'ops_gateway_token', 'Operations gateway bearer token', 'active', 1, v_owner, null, null),
		(v_secret_member, v_company, v_env_id, v_broker_id, 'member', v_owner, 'environment', 'personal_api_key', 'Personal key', 'active', 1, v_owner, null, null),
		(v_secret_revoked, v_company, v_env_id, v_broker_id, 'company', null, 'environment', 'old_token', 'Revoked key', 'revoked', 1, v_owner, clock_timestamp(), v_owner);

	insert into public.qorpera_cloud_secret_versions(
		secret_id, version, broker_authority_id, key_id, encrypted_envelope, envelope_sha256, created_by_user_id
	) values
		(v_secret_url, 1, v_broker_id, 'company-kek-1444', convert_to('https://ops.example.test', 'UTF8'),
			encode(extensions.digest(convert_to('https://ops.example.test', 'UTF8'), 'sha256'), 'hex'), v_owner),
		(v_secret_token, 1, v_broker_id, 'company-kek-1444', convert_to('qops_secret_1444_value', 'UTF8'),
			encode(extensions.digest(convert_to('qops_secret_1444_value', 'UTF8'), 'sha256'), 'hex'), v_owner);

	perform pg_temp.aasg_as(v_owner);
	set local role authenticated;
	v_surface_app := (public.qorpera_create_surface(
		v_company, 'Server Analytics', 'server-analytics-1444', 'live_build', 'dashboard', 'chart', '#0a84ff', null, null, false
	) ->> 'id')::uuid;
	v_surface_other_app := (public.qorpera_create_surface(
		v_company, 'Portal App', 'portal-1444', 'live_build', 'web_app', 'monitor', '#0a84ff', null, null, false
	) ->> 'id')::uuid;
	v_surface_studio := (public.qorpera_create_surface(
		v_company, 'Identity', 'identity-1444', 'studio', 'identity', 'spark', '#7c5cff', 'surfaces/identity-1444', null, false
	) ->> 'id')::uuid;
	reset role;

	update public.qorpera_surfaces set site_id = null, live_head_sha = repeat('a', 40) where id = v_surface_app;

	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;

	v_res := public.qorpera_native_surface_configure_runtime(
		v_company, null, 'server-analytics-1444', null, null, 'inspect'
	);
	perform pg_temp.aasg_assert(
		v_res ->> 'schema' = 'qorpera.surface-app-runtime-config/v1'
		and (v_res ->> 'surfaceId')::uuid = v_surface_app
		and jsonb_array_length(v_res -> 'availableSecrets') = 2
		and v_res -> 'availableSecrets' -> 0 ->> 'name' = 'OPS_GATEWAY_TOKEN'
		and v_res -> 'availableSecrets' -> 1 ->> 'name' = 'OPS_GATEWAY_URL'
		and jsonb_array_length(v_res -> 'grants') = 0
		and position('qops_secret_1444_value' in v_res::text) = 0
		and position('https://ops.example.test' in v_res::text) = 0,
		'inspect lists only active company environment secret metadata without secret values: ' || v_res::text
	);

	v_err := null;
	begin
		perform public.qorpera_native_surface_configure_runtime(v_other_company, v_surface_app, null, null, null, 'inspect');
	exception when others then v_err := sqlstate; end;
	perform pg_temp.aasg_assert(v_err = 'P0002', 'cross-tenant inspect refused');

	v_err := null;
	begin
		perform public.qorpera_native_surface_configure_runtime(v_company, v_surface_studio, null, null, null, 'inspect');
	exception when others then v_err := sqlstate; end;
	perform pg_temp.aasg_assert(v_err = '22023', 'non-code_repo surface refused');

	v_res := public.qorpera_native_surface_configure_runtime(
		v_company, v_surface_app, null, null, null, 'configure',
		array['OPS_GATEWAY_URL', 'ops_gateway_token'],
		null,
		'{"REFRESH_MS":"10000"}'::jsonb,
		'ops_metrics',
		false,
		true
	);
	v_site_id := (v_res ->> 'siteId')::uuid;
	perform pg_temp.aasg_assert(
		v_site_id is not null
		and (v_res ->> 'changed')::boolean = true
		and jsonb_array_length(v_res -> 'grants') = 4
		and v_res -> 'runtimeEnvConfig' ->> 'REFRESH_MS' = '10000'
		and v_res ->> 'linkedDatabaseName' = 'ops_metrics'
		and (v_res ->> 'redeployQueued')::boolean = false
		and position('qops_secret_1444_value' in v_res::text) = 0,
		'configure auto-provisions site, grants dev+prod, sets env/db, does not publish never-published surface: ' || v_res::text
	);

	reset role;
	select count(*)::integer into v_pub_job_count
	from public.qorpera_surface_jobs
	where surface_id = v_surface_app and kind = 'publish_surface';
	perform pg_temp.aasg_assert(v_pub_job_count = 0, 'never-published surface gets 0 publish_surface jobs, got ' || v_pub_job_count);

	select count(*)::integer into v_audit_count
	from public.qorpera_cloud_secret_audit_events
	where profile_id = v_company
		and event_type = 'app_secret_agent_grant_issued'
		and actor_user_id is null
		and operation_id = 'agent_grant';
	perform pg_temp.aasg_assert(v_audit_count = 4, 'all 4 dev+prod agent grants audited with null actor_user_id, got ' || v_audit_count);

	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	v_res := public.qorpera_native_surface_configure_runtime(
		v_company, v_surface_app, null, null, null, 'configure',
		array['OPS_GATEWAY_URL', 'OPS_GATEWAY_TOKEN'],
		null, null, null, false, true
	);
	perform pg_temp.aasg_assert(
		(v_res ->> 'changed')::boolean = false
		and (v_res ->> 'redeployQueued')::boolean = false
		and jsonb_array_length(v_res -> 'grants') = 4,
		'repeat grant is idempotent without redundant redeploy: ' || v_res::text
	);

	reset role;
	insert into public.qorpera_surface_previews(
		profile_id, surface_id, composition_key, short_host_id, base_sha, status, expires_at
	) values (
		v_company, v_surface_app, 'comp-1444', 'abcd1234', repeat('a', 40), 'ready', clock_timestamp() + interval '1 hour'
	) returning id into v_preview_id;

	insert into public.qorpera_surface_sessions(
		profile_id, surface_id, title, prompt, state, lease_token, lease_expires_at
	) values (
		v_company, v_surface_app, 'Wire gateway', 'Configure secrets', 'running', v_lease_token, clock_timestamp() + interval '5 minutes'
	) returning id into v_session_id;

	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;

	v_err := null;
	begin
		perform public.qorpera_native_surface_configure_runtime(
			v_company, v_surface_app, null, v_session_id, '14440000-0000-4000-8000-0000000000bb'::uuid, 'inspect'
		);
	exception when others then v_err := sqlstate; end;
	perform pg_temp.aasg_assert(v_err = '42501', 'wrong session lease token refused');

	v_err := null;
	begin
		perform public.qorpera_native_surface_configure_runtime(
			v_company, v_surface_other_app, null, v_session_id, v_lease_token, 'inspect'
		);
	exception when others then v_err := sqlstate; end;
	perform pg_temp.aasg_assert(v_err = '42501', 'session cross-surface access refused');

	v_err := null;
	begin
		perform public.qorpera_native_surface_configure_runtime(
			v_company, v_surface_app, null, v_session_id, v_lease_token, 'configure',
			array['OPS_GATEWAY_URL'], array['OPS_GATEWAY_URL']
		);
	exception when others then v_err := sqlstate; end;
	perform pg_temp.aasg_assert(v_err = '22023', 'overlapping grant and revoke refused');

	v_res := public.qorpera_native_surface_configure_runtime(
		v_company, null, null, v_session_id, v_lease_token, 'configure',
		null,
		array['OPS_GATEWAY_TOKEN'],
		'{"REFRESH_MS":null,"LOG_LEVEL":"info"}'::jsonb,
		null,
		true,
		true
	);
	perform pg_temp.aasg_assert(
		(v_res ->> 'changed')::boolean = true
		and jsonb_array_length(v_res -> 'grants') = 2
		and v_res -> 'runtimeEnvConfig' ->> 'LOG_LEVEL' = 'info'
		and not (v_res -> 'runtimeEnvConfig' ? 'REFRESH_MS')
		and (v_res ->> 'linkedDatabaseName') is null
		and (v_res ->> 'previewsRefreshed')::integer = 1,
		'session configure revokes token, merges/deletes env, clears db, refreshes preview: ' || v_res::text
	);

	reset role;
	perform pg_temp.aasg_assert(
		(select status from public.qorpera_surface_previews where id = v_preview_id) = 'composing',
		'ready preview reset to composing after runtime config update'
	);

	select count(*)::integer into v_audit_count
	from public.qorpera_cloud_secret_audit_events
	where profile_id = v_company
		and event_type = 'app_secret_agent_grant_revoked'
		and actor_user_id is null
		and operation_id = 'surface_session_revoke';
	perform pg_temp.aasg_assert(v_audit_count = 2, 'both agent revokes audited with null actor_user_id, got ' || v_audit_count);

	perform pg_temp.aasg_as(v_owner);
	set local role authenticated;
	perform public.qorpera_grant_app_secret(v_company, v_secret_token, v_site_id, 'runtime', 'prod');
	reset role;

	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	v_err := null;
	begin
		perform public.qorpera_native_surface_configure_runtime(
			v_company, v_surface_app, null, null, null, 'configure',
			null, array['OPS_GATEWAY_TOKEN']
		);
	exception when others then v_err := sqlstate; end;
	reset role;
	perform pg_temp.aasg_assert(v_err = '42501', 'agent refused from revoking human-issued app secret grant');

	perform pg_temp.aasg_assert(
		exists (
			select 1 from public.qorpera_app_secret_grants
			where site_id = v_site_id and secret_id = v_secret_token and status = 'active' and issued_by_agent = false
		),
		'human-issued app secret grant remains active after refused agent revoke'
	);

	update public.qorpera_surfaces
	set auto_publish = false,
		published_head_sha = repeat('a', 40),
		live_head_sha = repeat('b', 40),
		unpublished_change_count = 2
	where id = v_surface_app;

	insert into public.qorpera_surface_changes(
		profile_id, surface_id, session_id, seq, title, summary, kind, status,
		parent_sha, head_sha, landed_main_before, landed_main_after, resolved_at, published_at
	) values
		(v_company, v_surface_app, v_session_id, 1, 'Unpublished 1', 'Pending change 1', 'git_range', 'merged',
			repeat('a', 40), repeat('d', 40), repeat('a', 40), repeat('d', 40), clock_timestamp(), null),
		(v_company, v_surface_app, v_session_id, 2, 'Unpublished 2', 'Pending change 2', 'git_range', 'merged',
			repeat('d', 40), repeat('b', 40), repeat('d', 40), repeat('b', 40), clock_timestamp(), null);

	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	v_res := public.qorpera_native_surface_configure_runtime(
		v_company, v_surface_app, null, null, null, 'configure',
		null, null, '{"LOG_LEVEL":"warn"}'::jsonb, null, false, true
	);
	perform pg_temp.aasg_assert(
		(v_res ->> 'redeployQueued')::boolean = true,
		'published surface queues pinned redeploy on runtime config change: ' || v_res::text
	);

	v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(16, 'code_repo');
	select elem into v_pub
	from jsonb_array_elements(v_claimed -> 'publishes') as elem
	where (elem ->> 'surfaceId')::uuid = v_surface_app
	limit 1;
	perform pg_temp.aasg_assert(
		v_pub is not null
		and v_pub ->> 'liveHeadSha' = repeat('a', 40)
		and v_pub -> 'payload' ->> 'pinnedHeadSha' = repeat('a', 40)
		and v_pub -> 'payload' -> 'includedChangeIds' = '[]'::jsonb,
		'claimed runtime redeploy pins published_head_sha and includes zero unpublished changes: ' || coalesce(v_pub::text, 'null')
	);

	perform public.qorpera_surface_complete_publish(
		(v_pub ->> 'jobId')::uuid, 'published', repeat('a', 40), null, (v_pub ->> 'leaseToken')::uuid
	);
	reset role;

	select count(*)::integer into v_unpub_rows
	from public.qorpera_surface_changes
	where surface_id = v_surface_app and status = 'merged' and published_at is null;
	perform pg_temp.aasg_assert(
		(select published_head_sha from public.qorpera_surfaces where id = v_surface_app) = repeat('a', 40)
		and (select live_head_sha from public.qorpera_surfaces where id = v_surface_app) = repeat('b', 40)
		and (select unpublished_change_count from public.qorpera_surfaces where id = v_surface_app) = 2
		and (select publish_status from public.qorpera_surfaces where id = v_surface_app) = 'idle'
		and v_unpub_rows = 2,
		'pinned runtime redeploy preserves published_head_sha and unpublished changes'
	);

	perform pg_temp.aasg_as(v_owner);
	set local role authenticated;
	v_grants := public.qorpera_list_app_secrets(v_company, v_site_id);
	reset role;
	perform pg_temp.aasg_assert(
		jsonb_array_length(v_grants) = 3
		and exists (
			select 1 from jsonb_array_elements(v_grants) as g
			where g ->> 'name' = 'OPS_GATEWAY_URL' and (g ->> 'issuedByAgent')::boolean = true
		)
		and exists (
			select 1 from jsonb_array_elements(v_grants) as g
			where g ->> 'name' = 'OPS_GATEWAY_TOKEN' and (g ->> 'issuedByAgent')::boolean = false
		),
		'qorpera_list_app_secrets distinguishes agent-issued and member-issued grants: ' || v_grants::text
	);

	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	v_dep_id := (public.qorpera_surface_site_deployment_register(
		v_surface_app, repeat('c', 40), repeat('2', 64),
		'{"files":{},"redirects":[],"headers":[],"spa_fallback":false,"not_found_page":null}'::jsonb,
		0, 0, true, false, repeat('c', 40), null, 'server', v_img, 3000, '/healthz', 300, 512, 1.00, '127.0.0.1:41444', '{}'::jsonb, false
	) ->> 'deploymentId')::uuid;
	reset role;

	perform set_config('request.jwt.claims', '{}', true);
	execute 'set local session authorization qorpera_secret_broker';
	v_auth_1 := public.qorpera_authorize_app_secrets(
		v_broker_id, v_broker_cap, v_site_id, 'runtime', 'prod', 'exec-1444-n1', v_machine_1, v_dep_id
	);
	v_auth_2 := public.qorpera_authorize_app_secrets(
		v_broker_id, v_broker_cap, v_site_id, 'runtime', 'prod', 'exec-1444-n2', v_machine_2, v_dep_id
	);
	v_err := null;
	begin
		perform public.qorpera_authorize_app_secrets(
			v_broker_id, v_broker_cap, v_site_id, 'runtime', 'prod', 'exec-1444-disabled', v_machine_3, v_dep_id
		);
	exception when others then v_err := sqlstate; end;
	execute 'reset session authorization';

	perform pg_temp.aasg_assert(
		jsonb_array_length(v_auth_1 -> 'secrets') = 2
		and v_auth_1 -> 'secrets' -> 0 ->> 'name' = 'OPS_GATEWAY_TOKEN'
		and v_auth_1 -> 'secrets' -> 1 ->> 'name' = 'OPS_GATEWAY_URL'
		and jsonb_array_length(v_auth_2 -> 'secrets') = 2
		and v_auth_2 -> 'secrets' -> 0 ->> 'name' = 'OPS_GATEWAY_TOKEN'
		and v_auth_2 -> 'secrets' -> 1 ->> 'name' = 'OPS_GATEWAY_URL'
		and v_err = '42501',
		'multi-executor authorize_app_secrets succeeds on both enabled executors and refuses disabled executor'
	);

	perform pg_temp.aasg_assert(
		position('''configure_surface_runtime''' in pg_get_functiondef('public.qorpera_record_runtime_observation(uuid,jsonb)'::regprocedure)) > 0
		and position('''configure_surface_runtime''' in pg_get_functiondef('public.qorpera_begin_native_coding_execution(jsonb,text,text,text,text,text,integer)'::regprocedure)) > 0,
		'observation and coding execution admission include configure_surface_runtime'
	);
end $$;
