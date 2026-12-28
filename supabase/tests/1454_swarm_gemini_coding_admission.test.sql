-- @fixture 1391_coding_sessions_claude_and_defaults.test.sql until "create function pg_temp.ccd_open_claude"

create function pg_temp.sga_asking_run(p_company uuid) returns uuid language sql stable security definer as $$
	select id from public.qorpera_execution_runs where profile_id = p_company order by created_at, id limit 1
$$;
select pg_temp.as_service() \g /dev/null
select set_config('qorpera.folder_wake_admission', '', true) \g /dev/null
select public.qorpera_folder_materialize_company((current_setting('qorpera_test.claim')::jsonb ->> 'profileId')::uuid, 16) \g /dev/null
do $$
declare
	v_profile uuid := (current_setting('qorpera_test.claim')::jsonb ->> 'profileId')::uuid;
	v_owner constant uuid := '85600000-0000-4000-8000-000000000001';
	v_orch uuid := extensions.gen_random_uuid();
	v_authority uuid := extensions.gen_random_uuid();
	v_principal uuid := extensions.gen_random_uuid();
	v_key uuid := extensions.gen_random_uuid();
	v_env uuid;
	v_active public.qorpera_runtime_bundles;
	v_manifest jsonb;
	v_defaults jsonb;
	v_surface uuid;
	v_session uuid;
	v_lease uuid;
	v_result jsonb;
	v_worker public.qorpera_runtime_workers;
	v_claim jsonb;
	v_wake public.qorpera_wake_occurrences;
	v_run public.qorpera_execution_runs;
	v_binding jsonb;
	v_catalog jsonb;
	v_refused boolean := false;
begin
	update public.qorpera_surface_settings set enabled = true where singleton;
	select environment_id into strict v_env from public.qorpera_company_cofounders where profile_id = v_profile;
	perform pg_temp.as_service();
	perform public.qorpera_configure_coding_executor(v_env, 'swarm-gemini', true, array['codex', 'claude-code', 'gemini']);
	perform public.qorpera_register_runner_orchestrator(v_orch, 'Swarm coding', 'process', repeat('0',64), 3600);
	insert into public.qorpera_execution_host_principals(host_id, provider_adapter, orchestrator_id, credential_sha256)
	values ('swarm-gemini-host', 'process', v_orch, repeat('e',64));
	insert into public.qorpera_cloud_secret_broker_principals(
		id, service_origin, key_id, capability_sha256, registers_companies_created_after
	) values (v_principal, 'https://vault.qorpera.test', 'vault-root-1', repeat('a',64), '2099-01-01 00:00:00+00');
	insert into public.qorpera_cloud_secret_broker_authorities(
		id, profile_id, service_origin, key_id, capability_sha256, principal_id
	) values (v_authority, v_profile, 'https://vault.qorpera.test', 'vault-root-1', repeat('c',64), v_principal);
	insert into public.qorpera_model_login_sign_in_companies(profile_id) values (v_profile) on conflict do nothing;
	update public.qorpera_account_model_login_settings set enabled = true;

	perform pg_temp.ccd_as(v_owner);
	set local role authenticated;
	begin
		perform public.qorpera_set_member_default_models(v_profile, null, null, 'gemini-4-neon', 'medium', 0);
	exception when sqlstate 'PGRST' then
		v_refused := sqlerrm::jsonb ->> 'code' = 'QRC02';
	end;
	perform pg_temp.ccd_assert(v_refused, 'Gemini coding needs an active key');
	reset role;

	insert into public.qorpera_gemini_keys(
		id, owner_user_id, principal_id, key_id, encrypted_envelope, envelope_sha256, key_hint, monthly_cap_cents
	) values (v_key, v_owner, v_principal, 'vault-root-1', convert_to('test', 'utf8'),
		encode(extensions.digest('test', 'sha256'), 'hex'), 'test-key', 100);
	select b.* into strict v_active from public.qorpera_active_runtime_bundle a
	join public.qorpera_runtime_bundles b on b.id = a.runtime_bundle_id where a.singleton;
	v_manifest := jsonb_set(jsonb_set(v_active.manifest, '{modelPolicy,geminiChoice}', '"thread"'),
		'{implementation,packages/runtime/src/cloud-coding-subagent-tools.ts}', to_jsonb(repeat('b', 64)));
	insert into public.qorpera_runtime_bundles(bundle_key, version, manifest, sha256)
	select v_active.bundle_key, max(version) + 1, v_manifest,
		encode(extensions.digest(convert_to(v_manifest::text, 'utf8'), 'sha256'), 'hex')
	from public.qorpera_runtime_bundles where bundle_key = v_active.bundle_key returning * into strict v_active;
	update public.qorpera_active_runtime_bundle
	set runtime_bundle_id = v_active.id, runtime_bundle_sha256 = v_active.sha256 where singleton;

	perform pg_temp.as_service();
	perform public.qorpera_configure_coding_executor(v_env, 'swarm-gemini', true, array['codex']);
	perform pg_temp.ccd_assert(not public.qorpera_gemini_coding_available(v_profile, v_owner), 'executor must opt in');
	perform public.qorpera_configure_coding_executor(v_env, 'swarm-gemini', true, array['codex', 'gemini']);
	perform pg_temp.ccd_assert(public.qorpera_coding_owner_problem(v_profile, v_owner, 'gemini', null) is not null,
		'chat key alone never authorizes a coding worker');
	perform pg_temp.ccd_as(v_owner);
	set local role authenticated;
	v_defaults := public.qorpera_set_member_default_models(v_profile, null, null, 'gemini-4-neon', 'medium', 0);
	perform pg_temp.ccd_assert(v_defaults ->> 'codingModel' = 'gemini-4-neon'
		and v_defaults -> 'codingModels' ? 'gemini-4-neon'
		and v_defaults #> '{codingEfforts,gemini-4-neon}' ? 'medium'
		and v_defaults ->> 'storedConversationModel' is null, 'explicit coding default is independent from chat: ' || v_defaults::text);
	v_surface := (public.qorpera_create_surface(
		v_profile, 'Gemini site', 'gemini-site', 'live_build', 'website', 'globe', '#0a84ff', null, null, false
	) ->> 'id')::uuid;
	reset role;
	perform pg_temp.as_service();
	set local role service_role;
	v_result := public.qorpera_native_mission_create(
		v_profile, 'Launch', 'Build the site', null,
		jsonb_build_array(jsonb_build_object('taskKey','site','title','Build','prompt','Build the site','surfaceId',v_surface)), p_run_id => pg_temp.sga_asking_run(v_profile)
	);
	v_session := (v_result #>> '{tasks,0,surfaceSessionId}')::uuid;
	v_result := public.qorpera_surface_claim_pending_jobs_for_lane(16, 'sessions');
	select (elem ->> 'leaseToken')::uuid into strict v_lease from jsonb_array_elements(v_result -> 'sessions') elem
	where (elem ->> 'sessionId')::uuid = v_session;
	v_result := public.qorpera_surface_enqueue_session_run(v_session, v_lease);
	reset role;
	perform pg_temp.ccd_assert(v_result ->> 'status' = 'enqueued', 'start coding worker: ' || v_result::text);
	select * into strict v_worker from public.qorpera_runtime_workers where id = (v_result ->> 'workerId')::uuid;
	perform pg_temp.ccd_assert(public.qorpera_coding_session_login_state(v_worker) = 'ready', 'execution login is ready');

	set local session_replication_role = replica;
	insert into public.qorpera_coding_machines(id, kind, profile_id, environment_id, member_user_id, owner, machine_id_sha256, binding)
	values (extensions.gen_random_uuid(), 'member', v_profile, v_env, v_owner, 'swarm-gemini', repeat('8',64), '{}');
	set local session_replication_role = origin;
	set local role service_role;
	v_claim := public.qorpera_claim_coding_session('swarm-gemini', 60);
	perform pg_temp.ccd_assert(v_claim ->> 'harness' = 'gemini' and v_claim ->> 'model' = 'gemini-4-neon',
		'Gemini coding claim: ' || coalesce(v_claim::text, 'null'));
	perform public.qorpera_record_coding_progress(v_worker.id, (v_claim ->> 'leaseToken')::uuid,
		'preparing', 'Preparing repo', null, '[]', null, repeat('a',40), null, null, null);
	v_result := public.qorpera_begin_coding_turn(v_worker.id, (v_claim ->> 'leaseToken')::uuid, '{}');
	reset role;
	perform pg_temp.ccd_materialize(v_profile);
	select * into strict v_wake from public.qorpera_wake_occurrences where id = (v_result ->> 'occurrenceId')::uuid;
	perform pg_temp.ccd_assert(v_wake.payload #>> '{coding,harness}' = 'gemini' and v_wake.run_id is not null,
		'Gemini coding wake must materialize into a run');
	select * into strict v_run from public.qorpera_execution_runs where id = v_wake.run_id;
	perform pg_temp.ccd_assert(v_run.gemini_key_id = v_key and v_run.gemini_model = 'gemini-4-neon'
		and v_run.gemini_effort = 'medium' and public.qorpera_run_is_gemini_conversation(v_run),
		'worker owner, model and effort are pinned to this coding run');
	v_run.requested_by_user_id := extensions.gen_random_uuid();
	perform pg_temp.ccd_assert(not public.qorpera_run_is_gemini_conversation(v_run), 'no other member can use this key');
	select * into strict v_run from public.qorpera_execution_runs where id = v_wake.run_id;
	v_binding := pg_temp.ccd_start_run(v_orch, v_wake.run_id);
	update public.qorpera_coding_sessions set vm_allocation_id = extensions.gen_random_uuid() where worker_id = v_worker.id;
	perform pg_temp.as_service();
	set local role service_role;
	v_result := public.qorpera_describe_company_run_context(v_binding);
	perform pg_temp.ccd_assert(v_result -> 'gemini' = jsonb_build_object('model', 'gemini-4-neon', 'effort', 'medium', 'keyId', v_key),
		'Gemini driver receives the coding choice');
	perform pg_temp.ccd_assert(public.qorpera_authorize_coding_turn(v_binding) #>> '{coding,harness}' = 'gemini',
		'Gemini driver receives the coding scope');
	select jsonb_build_object('type','namespace','name','qorpera','description','Coding','tools',
		jsonb_agg(jsonb_build_object('type','function','name',tool,'description',tool,
			'inputSchema','{"type":"object","additionalProperties":false}'::jsonb))) into v_catalog
	from unnest(array['coding_run_command','coding_read_command','coding_cancel_command','coding_finish','coding_ask',
		'make_picture','company_search','coding_record_change','coding_view_attachment','coding_publish_artifact',
		'coding_report_progress','configure_surface_runtime','subagent_spawn','subagent_wait','subagent_status','subagent_cancel',
		'coding_subworktree_create','coding_subworktree_diff','coding_subworktree_merge','coding_subworktree_cleanup','swarm_read_board','swarm_post_note']) as tool;
	v_result := public.qorpera_begin_native_coding_execution(v_binding, v_manifest ->> 'nativeBinarySha256',
		v_run.runtime_bundle_sha256, v_run.reasoning_policy_sha256, v_catalog::text, repeat('d',64), 100);
	perform pg_temp.ccd_assert(v_result ->> 'toolCatalogSha256' =
		encode(extensions.digest(convert_to(v_catalog::text,'utf8'),'sha256'),'hex'), 'all tools are bound to the launch');
	reset role;

	set local session authorization qorpera_secret_broker;
	v_result := public.qorpera_open_gemini_key_for_run(v_authority, repeat('c',64),
		v_binding - array['provider','nativeHarness','model']);
	reset session authorization;
	perform pg_temp.ccd_assert(v_result ->> 'state' = 'open' and (v_result ->> 'geminiKeyId')::uuid = v_key,
		'the vault grants only the owner key');
	v_result := public.qorpera_record_gemini_run_usage(v_binding, '{"inputTokens":1000,"cachedTokens":0,"outputTokens":150}');
	perform pg_temp.ccd_assert((v_result ->> 'monthSpendMicrodollars')::bigint > 0, 'coding usage is charged');
	update public.qorpera_gemini_keys set month_spend_microdollars = 1000000 where id = v_key;
	set local session authorization qorpera_secret_broker;
	v_result := public.qorpera_open_gemini_key_for_run(v_authority, repeat('c',64),
		v_binding - array['provider','nativeHarness','model']);
	reset session authorization;
	perform pg_temp.ccd_assert(v_result ->> 'reason' = 'CAP_REACHED', 'coding obeys the monthly limit');
	perform pg_temp.ccd_as(v_owner);
	perform public.qorpera_revoke_gemini_key(v_profile);
	perform pg_temp.ccd_assert(public.qorpera_get_member_default_models(v_profile) ->> 'storedCodingModel' is null
		and public.qorpera_coding_session_login_state(v_worker) = 'unavailable'
		and public.qorpera_surface_resolve_coding_sponsor(v_profile, v_env, v_owner, true, 'gemini', true) ->> 'status' <> 'ok',
		'revocation clears the choice and existing Gemini sessions cannot switch providers');
end $$;

rollback;
