-- @fixture 856_folder_company_creation.test.sql until "-- 4. No usable login"

create function pg_temp.cpay_assert(p_condition boolean, p_message text)
returns void language plpgsql as $$
begin
	if not coalesce(p_condition, false) then
		raise exception 'coding_company_payer: %', p_message;
	end if;
end $$;

create function pg_temp.cpay_enqueue(p_user uuid, p_surface uuid, p_title text)
returns jsonb language plpgsql as $$
declare
	v_session uuid;
	v_lease uuid;
	v_claimed jsonb;
	v_enqueued jsonb;
begin
	perform pg_temp.as_user(p_user);
	set local role authenticated;
	v_session := (public.qorpera_start_surface_session(p_surface, p_title, p_title) ->> 'id')::uuid;
	reset role;
	perform pg_temp.as_service();
	set local role service_role;
	v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(16, 'sessions');
	select (elem ->> 'leaseToken')::uuid into strict v_lease
	from jsonb_array_elements(v_claimed -> 'sessions') elem
	where (elem ->> 'sessionId')::uuid = v_session;
	v_enqueued := public.qorpera_surface_enqueue_session_run(v_session, v_lease);
	reset role;
	perform pg_temp.cpay_assert(v_enqueued ->> 'status' = 'enqueued', p_title || ' enqueues: ' || v_enqueued::text);
	return v_enqueued;
end $$;

create function pg_temp.cpay_sponsor(p_enqueued jsonb)
returns public.qorpera_execution_sponsor_versions language sql stable as $$
	select sponsor
	from public.qorpera_runtime_workers worker
	join public.qorpera_execution_sponsor_versions sponsor
		on sponsor.binding_id = worker.owner_sponsor_binding_id and sponsor.version = worker.owner_sponsor_version
	where worker.id = (p_enqueued ->> 'workerId')::uuid
$$;

create function pg_temp.cpay_hold_client_id(p_user uuid, p_company uuid, p_connection uuid, p_version bigint)
returns uuid language plpgsql as $$
declare
	v_hex text := encode(extensions.digest(convert_to(
		'qorpera-surface-coding-company:' || p_connection::text || ':' || p_version::text, 'utf8'), 'sha256'), 'hex');
	v_login uuid;
	v_held jsonb;
begin
	select id into strict v_login from public.qorpera_provider_connections
	where profile_id = p_company and owner_user_id = p_user and status = 'active';
	perform pg_temp.as_user(p_user);
	set local role authenticated;
	v_held := public.qorpera_create_member_execution_sponsor(
		p_company,
		(left(v_hex, 8) || '-' || substr(v_hex, 9, 4) || '-4' || substr(v_hex, 14, 3)
			|| '-8' || substr(v_hex, 18, 3) || '-' || substr(v_hex, 21, 12))::uuid,
		v_login, 1, false
	);
	reset role;
	return (v_held ->> 'binding_id')::uuid;
end $$;

do $$
declare
	v_owner constant uuid := '85600000-0000-4000-8000-000000000001';
	v_member constant uuid := '14650000-0000-4000-8000-000000000002';
	v_other_owner constant uuid := '14650000-0000-4000-8000-000000000003';
	v_other_company constant uuid := '14650000-0000-4000-8000-000000000011';
	v_other_environment constant uuid := '14650000-0000-4000-8000-000000000021';
	v_orchestrator constant uuid := '14650000-0000-4000-8000-000000000092';
	v_company uuid := (current_setting('qorpera_test.claim')::jsonb ->> 'profileId')::uuid;
	v_environment uuid;
	v_surface uuid;
	v_api uuid;
	v_api_admin uuid;
	v_held uuid;
	v_held_next uuid;
	v_identity uuid;
	v_login jsonb;
	v_plan uuid;
	v_first jsonb;
	v_second jsonb;
	v_sponsor public.qorpera_execution_sponsor_versions%rowtype;
	v_admin jsonb;
	v_resolved jsonb;
	v_lease uuid;
	v_begin jsonb;
	v_run uuid;
	v_work jsonb;
begin
	update public.qorpera_surface_settings set enabled = true, updated_at = clock_timestamp() where singleton;
	select environment_id into strict v_environment
	from public.qorpera_company_cofounders where profile_id = v_company;

	insert into auth.users(id, email) values
		(v_member, 'member-cpay@example.test'), (v_other_owner, 'owner-cpay@example.test');
	insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role)
	values (v_company, v_member, 'member-cpay@example.test', 'Member', 'contributor');
	insert into public.qorpera_profiles(id, name, created_by_user_id)
	values (v_other_company, 'Executor Template Co', v_other_owner);
	insert into public.qorpera_company_environments(id, profile_id, name, contract_version, created_by_user_id)
	values (v_other_environment, v_other_company, 'Executor Template Env', 1, v_other_owner);
	perform pg_temp.as_service();
	perform public.qorpera_configure_coding_executor(v_other_environment, 'exec-1465', true, array['codex']);
	perform public.qorpera_register_runner_orchestrator(v_orchestrator, 'Company payer fixture', 'process', repeat('0', 64), 3600);
	perform public.qorpera_set_provider_execution_policy('openai', 'api_key', 'codex-cli', 'supported', 'enabled', 64, null, null);

	perform pg_temp.as_user(v_owner);
	set local role authenticated;
	v_surface := (public.qorpera_create_surface(
		v_company, 'Website', 'website', 'live_build', 'website', 'globe', '#0a84ff', null, null, false
	) ->> 'id')::uuid;
	v_api := (public.qorpera_register_provider_connection(
		v_company, '14650000-0000-4000-8000-0000000000a1', null, 'openai', 'api_key', 'codex-cli',
		'vault://company/openai', 'org-1465', 'company-api-billing', 'qorpera-provider-consent/v1', null,
		'{"monthly_microusd":1000000000,"reservation_microusd":1000,"max_calls_per_run":32,"max_input_tokens_per_run":2000000,"max_output_tokens_per_run":500000,"max_concurrent_runs":32}',
		true
	) ->> 'connection_id')::uuid;
	reset role;

	perform pg_temp.cpay_assert(
		not exists (select 1 from public.qorpera_provider_connections where profile_id = v_company and owner_user_id = v_member)
		and not exists (
			select 1 from public.qorpera_execution_sponsor_versions where provider_connection_id = v_api
		),
		'the member has no account and the company API account has no payer yet'
	);

	v_first := pg_temp.cpay_enqueue(v_member, v_surface, 'First page');
	v_sponsor := pg_temp.cpay_sponsor(v_first);
	perform pg_temp.cpay_assert(
		v_sponsor.sponsor_kind = 'company_api_billing' and v_sponsor.provider_connection_id = v_api
		and v_sponsor.provider_connection_version = 1 and v_sponsor.allow_autonomous,
		'an API account of the company pays as company_api_billing: ' || to_jsonb(v_sponsor)::text
	);
	v_second := pg_temp.cpay_enqueue(v_member, v_surface, 'Second page');
	perform pg_temp.cpay_assert(
		pg_temp.cpay_sponsor(v_second) = v_sponsor
		and (select count(*) from public.qorpera_execution_sponsor_versions where provider_connection_id = v_api) = 1,
		'the next coding turn finds the payer the first one created'
	);

	perform pg_temp.as_user(v_owner);
	set local role authenticated;
	perform public.qorpera_set_provider_connection_status(v_company, v_api, 'disabled');
	v_api_admin := (public.qorpera_register_provider_connection(
		v_company, '14650000-0000-4000-8000-0000000000a2', null, 'openai', 'api_key', 'codex-cli',
		'vault://company/openai-2', 'org-1465-2', 'company-api-billing', 'qorpera-provider-consent/v1', null,
		'{"monthly_microusd":1000000000,"reservation_microusd":1000,"max_calls_per_run":32,"max_input_tokens_per_run":2000000,"max_output_tokens_per_run":500000,"max_concurrent_runs":32}',
		true
	) ->> 'connection_id')::uuid;
	reset role;
	v_held := pg_temp.cpay_hold_client_id(v_owner, v_company, v_api_admin, 1);
	perform pg_temp.cpay_assert(
		public.qorpera_surface_resolve_coding_provider_binding(v_company, v_member, true, 'codex') is null,
		'a member login held under the payer''s client id never pays for another member'
	);
	perform pg_temp.as_user(v_owner);
	set local role authenticated;
	perform public.qorpera_register_provider_connection(
		v_company, '14650000-0000-4000-8000-0000000000a2', null, 'openai', 'api_key', 'codex-cli',
		'vault://company/openai-2', 'org-1465-2', 'company-api-billing', 'qorpera-provider-consent/v1', null,
		'{"monthly_microusd":1000000000,"reservation_microusd":1000,"max_calls_per_run":32,"max_input_tokens_per_run":2000000,"max_output_tokens_per_run":500000,"max_concurrent_runs":32}',
		true
	);
	reset role;
	v_held_next := pg_temp.cpay_hold_client_id(v_owner, v_company, v_api_admin, 2);
	perform pg_temp.cpay_assert(
		public.qorpera_surface_resolve_coding_provider_binding(v_company, v_member, true, 'codex') is null
		and v_held <> v_held_next
		and (select count(*) = 2 and bool_and(sponsor_kind = 'member_connection')
			from public.qorpera_execution_sponsor_versions where binding_id in (v_held, v_held_next)),
		'a member''s binding never becomes a company payer'
	);

	perform pg_temp.as_user(v_owner);
	set local role authenticated;
	v_admin := public.qorpera_create_execution_sponsor_binding(
		v_company, '14650000-0000-4000-8000-0000000000b2', 'company_service_account', v_api_admin, 2, true
	);
	reset role;
	v_resolved := public.qorpera_surface_resolve_coding_provider_binding(v_company, v_member, true, 'codex');
	perform pg_temp.cpay_assert(
		v_resolved = jsonb_build_object('bindingId', v_admin ->> 'binding_id', 'version', (v_admin ->> 'version')::bigint),
		'a payer an admin made for the company account is used, whichever company kind it has: ' || coalesce(v_resolved::text, 'null')
	);

	perform pg_temp.as_user(v_owner);
	set local role authenticated;
	perform public.qorpera_set_provider_connection_status(v_company, v_api_admin, 'disabled');
	v_identity := (public.qorpera_upsert_scoped_compute_identity(
		v_company, '14650000-0000-4000-8000-0000000000c1', 'company', null, 'Company model account',
		'qorpera-company-linux', 'v1', '["agent_turn","company_substrate"]',
		'{"network":"provider-native-only","credentialExport":false}'
	) ->> 'compute_identity_id')::uuid;
	v_login := public.qorpera_begin_native_provider_login(
		v_company, '14650000-0000-4000-8000-0000000000c2', '14650000-0000-4000-8000-0000000000a3', v_identity,
		'openai', 'codex-cli', repeat('7', 64), 900
	);
	reset role;
	perform pg_temp.as_service();
	set local role service_role;
	v_plan := (public.qorpera_complete_native_provider_login(
		(v_login ->> 'login_id')::uuid, repeat('7', 64), '14650000-0000-4000-8000-0000000000c3',
		'object://native-capsules/14650000-0000-4000-8000-0000000000c3', repeat('d', 64), 'openai-company',
		'company-subscription', 'qorpera-native-provider-consent/v1',
		'{"monthly_microusd":1000000000,"reservation_microusd":1000,"max_calls_per_run":32,"max_input_tokens_per_run":2000000,"max_output_tokens_per_run":500000,"max_concurrent_runs":32}'
	) ->> 'connection_id')::uuid;
	reset role;
	insert into public.qorpera_provider_connection_versions
	select (jsonb_populate_record(
		null::public.qorpera_provider_connection_versions, to_jsonb(v) || '{"version":2,"allow_autonomous":true}'::jsonb
	)).*
	from public.qorpera_provider_connection_versions v where v.connection_id = v_plan and v.version = 1;

	perform pg_temp.as_service();
	perform public.qorpera_surface_cancel_coding_workers(
		array[(select surface_session_id from public.qorpera_runtime_workers where id = (v_first ->> 'workerId')::uuid),
			(select surface_session_id from public.qorpera_runtime_workers where id = (v_second ->> 'workerId')::uuid)]
	);

	v_first := pg_temp.cpay_enqueue(v_member, v_surface, 'Third page');
	v_sponsor := pg_temp.cpay_sponsor(v_first);
	perform pg_temp.cpay_assert(
		v_sponsor.sponsor_kind = 'company_service_account' and v_sponsor.provider_connection_id = v_plan
		and v_sponsor.provider_connection_version = 2,
		'a subscription of the company pays as company_service_account: ' || to_jsonb(v_sponsor)::text
	);
	perform pg_temp.cpay_assert(
		(select public.qorpera_coding_session_login_state(worker) = 'ready'
			from public.qorpera_runtime_workers worker where worker.id = (v_first ->> 'workerId')::uuid),
		'the coding session''s login is ready'
	);

	set local session_replication_role = replica;
	insert into public.qorpera_coding_machines(id, kind, profile_id, environment_id, member_user_id, owner, machine_id_sha256, binding)
	values ('14650000-0000-4000-8000-0000000000d1', 'member', v_company, v_environment, v_member, 'exec-1465', repeat('8', 64), '{}');
	set local session_replication_role = origin;
	perform pg_temp.as_service();
	set local role service_role;
	v_work := public.qorpera_claim_coding_session('exec-1465', 60);
	perform pg_temp.cpay_assert(v_work ->> 'workerId' = v_first ->> 'workerId', 'the executor claims the session: ' || coalesce(v_work::text, 'null'));
	v_lease := (v_work ->> 'leaseToken')::uuid;
	perform public.qorpera_record_coding_progress(
		(v_first ->> 'workerId')::uuid, v_lease, 'preparing', 'Preparing', null, '[]'::jsonb, null, repeat('a', 40), null, null, null
	);
	v_begin := public.qorpera_begin_coding_turn((v_first ->> 'workerId')::uuid, v_lease, '{}');
	reset role;

	perform pg_temp.as_service();
	perform set_config('qorpera.folder_wake_admission', '', true);
	perform public.qorpera_folder_materialize_company(v_company, 16);
	select run_id into v_run from public.qorpera_wake_occurrences where id = (v_begin ->> 'occurrenceId')::uuid;
	perform pg_temp.cpay_assert(v_run is not null, 'the coding turn becomes a run: ' || (
		select to_jsonb(wake)::text from public.qorpera_wake_occurrences wake where wake.id = (v_begin ->> 'occurrenceId')::uuid
	));
	for v_try in 1..8 loop
		v_work := public.qorpera_claim_runner_job_for_orchestrator(v_orchestrator, extensions.gen_random_uuid(), 120);
		exit when v_work is null or v_work #>> '{work,run_id}' = v_run::text;
	end loop;
	perform pg_temp.cpay_assert(
		v_work #>> '{work,run_id}' = v_run::text
		and v_work #>> '{work,sponsor,kind}' = 'company_service_account'
		and v_work #>> '{work,sponsor,authentication_mode}' = 'native_subscription'
		and v_work #>> '{work,compute_identity_ownership_kind}' = 'company'
		and v_work #>> '{work,sponsored_by_user_id}' is null,
		'the orchestrator receives a company payer with a company identity: ' || coalesce(v_work::text, 'null')
	);
end $$;
