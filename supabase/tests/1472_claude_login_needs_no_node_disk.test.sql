-- @fixture 1463_claude_pays_for_interface_sessions.test.sql until "savepoint cis_walk;"

create function pg_temp.cus_dana() returns uuid language sql as $$
	select id from public.qorpera_member_compute_identities where profile_id = pg_temp.clp_company() and owner_user_id = pg_temp.cis_dana()
$$;
create function pg_temp.cus_vault() returns boolean language sql as $$
	select public.qorpera_compute_identity_login_in_vault(pg_temp.cus_dana())
$$;
create function pg_temp.cus_host(p_name text, p_args jsonb, p_entry text default 'qorpera_execution_host_call') returns jsonb
language plpgsql as $$
declare v jsonb;
begin
	perform pg_temp.base_claims('anon');
	set local role anon;
	execute format('select public.%I(''qorpera-exec-1472'', repeat(''H'', 43), $1, $2)', p_entry) into v using p_name, p_args;
	reset role;
	perform pg_temp.base_claims('service_role');
	return v;
end $$;
create function pg_temp.cus_lease() returns text language sql immutable as $$
	select encode(sha256('cus-job-lease-token'::bytea), 'hex')
$$;
create function pg_temp.cus_native(p_binding jsonb, p_name text, p_args jsonb, p_entry text default 'qorpera_native_host_call') returns jsonb
language plpgsql as $$
declare v jsonb;
begin
	perform pg_temp.base_claims('anon');
	set local role anon;
	execute format('select public.%I($1, ''cus-job-lease-token'', $2, $3)', p_entry) into v
	using (p_binding ->> 'jobId')::uuid, p_name, p_args;
	reset role;
	perform pg_temp.base_claims('service_role');
	return v;
end $$;
create function pg_temp.cus_claim(p_run uuid) returns jsonb language plpgsql as $$
declare v jsonb;
begin
	perform pg_temp.base_claims('service_role');
	v := public.qorpera_claim_runner_job_for_orchestrator('92400000-0000-4000-8000-000000000092', extensions.gen_random_uuid(), 120);
	perform pg_temp.base_assert(v #>> '{work,run_id}' is not distinct from p_run::text, 'the execution host claims '
		|| coalesce(p_run::text, 'nothing') || ': ' || coalesce(v::text, 'none') || ' '
		|| (select coalesce(jsonb_agg(to_jsonb(job))::text, '') from public.qorpera_runner_jobs job where job.run_id = p_run));
	return v;
end $$;
create function pg_temp.cus_named(p_binding jsonb) returns jsonb language sql as $$
	select jsonb_build_object('p_lease_id', p_binding ->> 'leaseId', 'p_run_id', p_binding ->> 'runId', 'p_job_id', p_binding ->> 'jobId',
		'p_runner_id', p_binding ->> 'runnerId', 'p_assignment_id', p_binding ->> 'assignmentId',
		'p_credential_capsule_id', p_binding ->> 'credentialCapsuleId', 'p_compute_identity_id', p_binding ->> 'computeIdentityId',
		'p_provider', p_binding ->> 'provider', 'p_native_harness', p_binding ->> 'nativeHarness')
$$;
create function pg_temp.cus_begin(p_binding jsonb) returns void language plpgsql as $$
declare v jsonb := pg_temp.cus_native(p_binding, 'qorpera_describe_native_tool_authority', jsonb_build_object('p_binding', p_binding));
begin
	perform pg_temp.cus_native(p_binding, 'qorpera_begin_native_company_execution_v2', jsonb_build_object('p_binding', p_binding,
		'p_binary_sha256', (select bundle.manifest ->> 'nativeBinarySha256' from public.qorpera_execution_runs run
			join public.qorpera_runtime_bundles bundle on bundle.id = run.runtime_bundle_id where run.id = (p_binding ->> 'runId')::uuid),
		'p_runtime_bundle_sha256', v #>> '{identity,runtimeBundleSha256}',
		'p_reasoning_policy_sha256', v #>> '{identity,reasoningPolicySha256}',
		'p_tool_catalog_text', '{"type":"namespace","name":"qorpera","description":"Fixture","tools":[{"type":"function","name":"read_document","description":"Read","inputSchema":{"type":"object","additionalProperties":false}}]}',
		'p_context_sha256', repeat('c', 64), 'p_context_bytes', 10));
end $$;
create function pg_temp.cus_slot(p_run uuid) returns jsonb language plpgsql as $$
declare v_claim jsonb := pg_temp.cus_claim(p_run); v_allocation uuid := extensions.gen_random_uuid(); v_runner jsonb;
	v_identity jsonb; v_assignment jsonb; v_started jsonb; v_binding jsonb; v_run public.qorpera_execution_runs;
begin
	select * into strict v_run from public.qorpera_execution_runs where id = p_run;
	v_identity := jsonb_build_object('p_compute_identity_id', v_run.compute_identity_id, 'p_run_id', p_run);
	perform pg_temp.base_assert(public.qorpera_runtime_run_adapter_allowed(v_run, 'process')
		and public.qorpera_runtime_run_adapter_allowed(v_run, 'another-node'), 'any node may take the run');
	perform pg_temp.base_assert(pg_temp.cus_host('qorpera_compute_identity_login_in_vault', v_identity) = 'true'::jsonb,
		'the host asks and needs no node disk');
	perform pg_temp.base_assert(pg_temp.cus_host('qorpera_identity_recovery_runtime_state', v_identity) -> 'blocked' = 'false'::jsonb,
		'the identity is not fenced');
	v_runner := pg_temp.cus_host('qorpera_provision_execution_runner', jsonb_build_object('p_run_id', p_run,
		'p_client_runner_id', v_allocation, 'p_provider_adapter', 'process', 'p_activation_token_sha256', repeat('1', 64)));
	perform pg_temp.base_assert(pg_temp.cus_host('qorpera_reserve_runtime_machine', jsonb_build_object('p_allocation_id', v_allocation,
		'p_provider_adapter', 'process', 'p_instance_sha256', encode(sha256(convert_to(v_allocation::text, 'UTF8')), 'hex'),
		'p_run_id', p_run, 'p_runner_id', v_runner ->> 'runner_id')) ->> 'state' = 'reserved', 'the host reserves its slot');
	perform pg_temp.base_assert((select placement.decision = 'placed'
			and (placement.reason = 'LEAST_LOADED' or placement.reason like 'CLAIM_TURN%')
		from public.qorpera_runtime_node_placements placement where placement.allocation_id = v_allocation), 'the node is chosen by load: '
		|| (select to_jsonb(placement)::text from public.qorpera_runtime_node_placements placement where placement.allocation_id = v_allocation));
	perform public.qorpera_activate_runner((v_runner ->> 'runner_id')::uuid, repeat('1', 64), repeat('2', 64), 'linux', 'cus');
	v_assignment := public.qorpera_assign_runner_job('92400000-0000-4000-8000-000000000092', (v_claim ->> 'claim_id')::uuid,
		(v_runner ->> 'runner_id')::uuid, extensions.gen_random_uuid(), pg_temp.cus_lease(), 120);
	v_started := public.qorpera_start_runner_assignment((v_runner ->> 'runner_id')::uuid, repeat('2', 64),
		(v_assignment ->> 'assignment_id')::uuid, (v_claim #>> '{work,job_id}')::uuid, pg_temp.cus_lease(), 120);
	perform pg_temp.base_assert(v_started #>> '{native_authority,encrypted_capsule_reference}'
			= case v_run.model_provider when 'anthropic' then 'claude-login/' else 'model-login/' end
				|| split_part(v_started #>> '{native_authority,encrypted_capsule_reference}', '/', 2)
		and v_started #>> '{native_authority,model,provider}' = v_run.model_provider
		and v_started #>> '{native_authority,model,model}' = v_run.model_id
		and v_started #>> '{native_authority,native_harness}' = public.qorpera_native_harness_for(v_run.model_provider)
		and v_started #>> '{description,sponsor,native_harness}' = public.qorpera_native_harness_for(v_run.model_provider),
		'the start hands out the payer''s capsule: ' || v_started::text);
	v_binding := jsonb_build_object('leaseId', v_started #>> '{native_authority,lease_id}', 'runId', p_run, 'jobId', v_run.job_id,
		'runnerId', v_runner ->> 'runner_id', 'assignmentId', v_assignment ->> 'assignment_id',
		'credentialCapsuleId', v_started #>> '{native_authority,credential_capsule_id}', 'computeIdentityId', v_run.compute_identity_id,
		'provider', v_run.model_provider, 'nativeHarness', public.qorpera_native_harness_for(v_run.model_provider),
		'model', v_run.model_id);
	perform set_config('qorpera_test.cus_allocation', v_allocation::text, true);
	return v_binding;
end $$;
create function pg_temp.cus_open(p_binding jsonb) returns jsonb language plpgsql as $$
declare v_run public.qorpera_execution_runs;
begin
	select * into strict v_run from public.qorpera_execution_runs where id = (p_binding ->> 'runId')::uuid;
	return pg_temp.cis_broker(format('select public.%s(''12680000-0000-4000-8000-000000000040'', repeat(''c'', 64), %L%s)',
		case when v_run.gemini_model is not null then 'qorpera_open_gemini_key_for_run'
			when v_run.model_provider = 'anthropic' then 'qorpera_open_claude_login_for_run' else 'qorpera_issue_model_login' end,
		p_binding - array['provider', 'nativeHarness', 'model'],
		case when v_run.gemini_model is null and v_run.model_provider = 'openai' then ', null, false' else '' end));
end $$;
create function pg_temp.cus_start(p_run uuid) returns jsonb language plpgsql as $$
declare v_binding jsonb := pg_temp.cus_slot(p_run); v_opened jsonb := pg_temp.cus_open(v_binding);
begin
	perform pg_temp.base_assert(v_opened ->> 'error' is null and coalesce(v_opened ->> 'state', 'open') <> 'refused',
		'the vault opens the payer''s login for the run: ' || v_opened::text);
	perform pg_temp.cus_begin(v_binding);
	return v_binding;
end $$;
create function pg_temp.cus_release() returns void language plpgsql as $$
declare v_allocation uuid := current_setting('qorpera_test.cus_allocation')::uuid;
begin
	perform pg_temp.base_assert(pg_temp.cus_host('qorpera_release_runtime_machine', jsonb_build_object('p_allocation_id', v_allocation,
		'p_provider_adapter', 'process', 'p_instance_sha256', encode(sha256(convert_to(v_allocation::text, 'UTF8')), 'hex')),
		'qorpera_execution_host_call_long') ->> 'state' = 'released', 'the slot is released');
	perform pg_temp.base_assert((select released_at is not null from public.qorpera_runtime_machine_allocations where id = v_allocation),
		'the slot is free again');
end $$;
create function pg_temp.cus_finish(p_binding jsonb) returns void language plpgsql as $$
declare v_runner uuid := (p_binding ->> 'runnerId')::uuid; v_job uuid := (p_binding ->> 'jobId')::uuid; v jsonb; v_sends integer;
	v_final text;
begin
	perform public.qorpera_renew_runner_job(v_runner, repeat('2', 64), v_job, pg_temp.cus_lease());
	perform public.qorpera_renew_native_provider_connection_lease((p_binding ->> 'leaseId')::uuid, v_runner, repeat('2', 64), v_job,
		pg_temp.cus_lease(), 120);
	perform pg_temp.cus_native(p_binding, 'qorpera_validate_native_provider_execution_lease', pg_temp.cus_named(p_binding),
		'qorpera_native_host_call_long');
	v := pg_temp.cus_native(p_binding, 'qorpera_describe_company_run_context', jsonb_build_object('p_binding', p_binding));
	perform pg_temp.base_assert((v -> 'claude' ->> 'model') is not distinct from
		(case p_binding ->> 'provider' when 'anthropic' then p_binding ->> 'model' end), 'the run reads its context: ' || (v -> 'claude')::text);
	if p_binding ->> 'provider' = 'anthropic' then
		perform pg_temp.cus_native(p_binding, 'qorpera_record_claude_run_usage', jsonb_build_object('p_binding', p_binding,
			'p_usage', jsonb_build_object('observedAt', to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
				'windows', jsonb_build_array(jsonb_build_object('id', 'seven_day', 'label', 'Weekly', 'usedPercent', 5)))));
	end if;
	v := pg_temp.base_commit(pg_temp.c4_actor(p_binding), 'cus-note', jsonb_build_array(jsonb_build_object('op', 'write',
		'path', 'note-' || (p_binding ->> 'runId') || '.md', 'file', pg_temp.base_stage('A note'))));
	perform pg_temp.cus_native(p_binding, 'qorpera_send_native_agent_message', pg_temp.cus_named(p_binding)
		|| '{"p_idempotency_key":"cus-final","p_text":"Done.","p_phase":"final"}');
	select count(*), max(send.event_id::text) filter (where send.phase = 'final') into v_sends, v_final
	from public.qorpera_agent_sends as send where send.run_id = (p_binding ->> 'runId')::uuid;
	v := public.qorpera_complete_runner_job_v6(v_runner, repeat('2', 64), v_job, pg_temp.cus_lease(), extensions.gen_random_uuid(),
		extensions.gen_random_uuid(), null, jsonb_build_object('schema', 'qorpera.runner-result/v1', 'runtime', 'company-path-v1',
			'backend', 'native-company-runtime', 'native_lease_id', p_binding ->> 'leaseId',
			'substrate_version_id', (select substrate_version_id from public.qorpera_runner_jobs where id = v_job),
			'output_count', 0, 'output_bytes', 0, 'publication', null,
			'backend_result', jsonb_build_object('schema', 'qorpera.native-harness-result/v2', 'run_id', p_binding ->> 'runId',
				'message_count', v_sends, 'final_message_id', v_final, 'provider_session_id', 'cus-' || (p_binding ->> 'runId')),
			'usage', '{"schema":"qorpera.runner-usage/v1","execution_ms":50,"input_bytes":0,"output_bytes":0,"result_bytes":300,
				"limits":{"wall_time_ms":1000,"memory_bytes":67108864,"cpu_millis":1000,"max_pids":16,
					"max_input_bytes":1048576,"max_output_bytes":0,"max_result_bytes":4096}}'::jsonb));
	perform pg_temp.base_assert(v ->> 'status' = 'completed' and v #>> '{result,company_file,disposition}' = 'published',
		'the run completes: ' || v::text);
	perform pg_temp.base_assert((select status <> 'active' from public.qorpera_native_provider_connection_leases
		where id = (p_binding ->> 'leaseId')::uuid), 'its login lease ends');
	perform pg_temp.cus_release();
end $$;
create function pg_temp.cus_pick(p_staff uuid, p_model text) returns void language plpgsql as $$
begin
	perform pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_set_session_model(%L, %L, %s, ''high'')',
		pg_temp.clp_session(p_staff), p_model,
		coalesce((select version from public.qorpera_session_models where session_id = pg_temp.clp_session(p_staff)), 0)));
end $$;
create function pg_temp.cus_post(p_model text, p_text text) returns uuid language plpgsql as $$
declare v_state text; v_binding uuid;
begin
	perform pg_temp.cus_pick(pg_temp.clp_bob(), p_model);
	select sponsor.binding_id into v_binding from public.qorpera_member_live_account_bindings(pg_temp.clp_company(), pg_temp.cis_dana()) sponsor;
	v_state := pg_temp.clp_post(pg_temp.clp_bob(), p_text, pg_temp.cis_dana(), case when p_model like 'claude-%' then null else v_binding end);
	perform pg_temp.base_assert(v_state = 'ok', p_text || ': ' || v_state);
	perform pg_temp.base_materialize();
	return (pg_temp.clp_newest(pg_temp.clp_bob())).run_id;
end $$;
create function pg_temp.cus_walk(p_model text, p_text text) returns void language plpgsql as $$
declare v_run uuid := pg_temp.cus_post(p_model, p_text); v public.qorpera_execution_runs;
begin
	select * into v from public.qorpera_execution_runs where id = v_run;
	perform pg_temp.base_assert(v.id is not null and coalesce(v.claude_model, v.gemini_model, v.model_id) = p_model
		and v.compute_identity_id = pg_temp.cus_dana(), p_text || ' is a run on ' || p_model || ': ' || to_jsonb(v)::text);
	perform pg_temp.cus_finish(pg_temp.cus_start(v_run));
end $$;
create function pg_temp.cus_chatgpt(p_email text) returns uuid language plpgsql as $$
declare v_id uuid := extensions.gen_random_uuid(); v_login uuid; v jsonb;
begin
	v_login := (pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_begin_native_provider_login(%L, %L, %L, %L, ''openai'',
		''codex-cli'', repeat(''8'', 64), 900)', pg_temp.clp_company(), extensions.gen_random_uuid(), extensions.gen_random_uuid(),
		pg_temp.cus_dana())) ->> 'login_id')::uuid;
	v := pg_temp.cis_broker(format($q$select public.qorpera_complete_account_model_login_sign_in('12680000-0000-4000-8000-000000000040',
		repeat('c', 64), %L, repeat('8', 64), %L, 'vault-root-1', encode('signed-in'::bytea, 'base64'),
		encode(sha256('signed-in'::bytea), 'hex'), clock_timestamp(), clock_timestamp() + interval '10 days', null, %L)$q$,
		v_login, v_id, p_email));
	perform pg_temp.base_assert(v ->> 'connectionId' is not null, 'the ChatGPT sign-in completes: ' || v::text);
	return v_id;
end $$;

create function pg_temp.cus_gemini() returns void language plpgsql as $$
declare v_ticket jsonb; v_hash text; v jsonb; v_bundle public.qorpera_runtime_bundles; v_manifest jsonb;
begin
	select bundle.* into strict v_bundle from public.qorpera_active_runtime_bundle as active
	join public.qorpera_runtime_bundles as bundle on bundle.id = active.runtime_bundle_id where active.singleton;
	v_manifest := jsonb_set(v_bundle.manifest, '{modelPolicy,geminiChoice}', '"thread"');
	insert into public.qorpera_runtime_bundles(bundle_key, version, manifest, sha256)
	select v_bundle.bundle_key, max(version) + 1, v_manifest, encode(sha256(convert_to(v_manifest::text, 'utf8')), 'hex')
	from public.qorpera_runtime_bundles where bundle_key = v_bundle.bundle_key returning * into strict v_bundle;
	update public.qorpera_active_runtime_bundle set runtime_bundle_id = v_bundle.id, runtime_bundle_sha256 = v_bundle.sha256 where singleton;
	v_ticket := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_begin_gemini_key_save(%L, false, 10000)',
		pg_temp.clp_company()));
	v_hash := encode(sha256(convert_to(v_ticket ->> 'capability', 'UTF8')), 'hex');
	v := pg_temp.cis_broker(format($q$select public.qorpera_describe_gemini_key_ticket('12680000-0000-4000-8000-000000000040',
		repeat('c', 64), %L, %L)$q$, v_ticket ->> 'ticketId', v_hash));
	v := pg_temp.cis_broker(format($q$select public.qorpera_complete_gemini_key_save('12680000-0000-4000-8000-000000000040',
		repeat('c', 64), %L, %L, %L, encode('sealed'::bytea, 'base64'), encode(sha256('sealed'::bytea), 'hex'), 'AQ...1472')$q$,
		v_ticket ->> 'ticketId', v_hash, v ->> 'keyId'));
	perform pg_temp.base_assert(v ->> 'id' is not null, 'Dana saves a Gemini key: ' || v::text);
end $$;
create function pg_temp.cus_initializes() returns boolean language sql as $$
	select (public.qorpera_identity_recovery_runtime_state(pg_temp.cus_dana()) ->> 'canInitialize')::boolean
$$;
create function pg_temp.cus_queue() returns uuid language plpgsql as $$
declare v_state text := pg_temp.clp_post(pg_temp.cwf_carol(), 'Queued', pg_temp.cis_dana()); v_run public.qorpera_execution_runs;
begin
	perform pg_temp.base_materialize();
	v_run := pg_temp.clp_run((pg_temp.clp_newest(pg_temp.cwf_carol())).id);
	perform pg_temp.base_assert(v_state = 'ok' and v_run.model_provider = 'anthropic', 'a Claude run is queued: ' || to_jsonb(v_run)::text);
	return v_run.id;
end $$;
create function pg_temp.cus_change(p_step text) returns void language plpgsql as $$
declare v_login uuid := pg_temp.cis('login')::uuid;
begin
	case p_step when 'needs sign-in' then perform pg_temp.cis_refuse(v_login);
		when 'off the list' then delete from public.qorpera_claude_sign_in_members where user_id = pg_temp.cis_dana();
		when 'engine off' then perform pg_temp.cis_flags(false);
		else perform pg_temp.cis_member(pg_temp.cis_dana(), format('select to_jsonb(public.qorpera_sign_out_claude_login(%L))', v_login));
	end case;
end $$;
create function pg_temp.cus_waits(p_step text, p_run uuid) returns void language plpgsql as $$
begin
	if p_step = 'engine off' then
		perform pg_temp.cus_finish(pg_temp.cus_start(p_run));
		return;
	end if;
	perform pg_temp.cus_claim(null);
	perform pg_temp.base_assert((select job.status = case p_step when 'signed out' then 'failed' else 'queued' end
		from public.qorpera_runner_jobs job where job.run_id = p_run), p_step || ': the Claude run waits: '
		|| (select to_jsonb(job)::text from public.qorpera_runner_jobs job where job.run_id = p_run));
end $$;
create function pg_temp.cus_others(p_step text) returns void language plpgsql as $$
begin
	perform pg_temp.base_assert(pg_temp.cus_vault() and pg_temp.cus_initializes(), p_step || ': no node disk');
	perform pg_temp.cus_walk('gpt-6.2-sol', p_step || ': a ChatGPT run');
	perform pg_temp.cus_walk('gemini-4-neon', p_step || ': a Gemini run');
end $$;

select pg_temp.base_claims('service_role');
select public.qorpera_set_model_login_sign_in(pg_temp.clp_company(), true) \g /dev/null
update public.qorpera_account_model_login_settings set enabled = true;
select public.qorpera_revoke_execution_host_credential('base-shared-host') \g /dev/null
select public.qorpera_bind_execution_host_credential('qorpera-exec-1472', 'process', '92400000-0000-4000-8000-000000000092',
	encode(sha256(convert_to(repeat('H', 43), 'UTF8')), 'hex')) \g /dev/null
select public.qorpera_configure_runtime_node(jsonb_build_object('schema', 'qorpera.runtime-node-policy/v1',
	'nodeId', '14720000-0000-4000-8000-00000000000a', 'machineIdSha256', repeat('a', 64), 'label', 'node-a', 'cpuMillis', 32000,
	'memoryBytes', 68719476736, 'headroomCpuMillis', 8000, 'headroomMemoryBytes', 17179869184, 'standardCpuMillis', 4000,
	'standardMemoryBytes', 8589934592, 'enabled', true), 0) \g /dev/null
select public.qorpera_enroll_runtime_node_provider('14720000-0000-4000-8000-00000000000a', repeat('a', 64), 'native', 'process',
	repeat('1', 64), 4000, 8589934592) \g /dev/null
select public.qorpera_enroll_runtime_node_inventory(jsonb_build_object('schema', 'qorpera.runtime-node-inventory-policy/v1',
	'nodeId', '14720000-0000-4000-8000-00000000000a', 'host', jsonb_build_object('machineIdSha256', repeat('a', 64),
	'socketPath', '/var/snap/lxd/common/lxd/unix.socket', 'socketGid', 0, 'certificateSha256', repeat('e', 64), 'serverName', 'lxd',
	'serverVersion', '5.21', 'architecture', 'x86_64'), 'operatingCpuMillis', 2000, 'operatingMemoryBytes', 4294967296,
	'infrastructure', '[]'::jsonb)) \g /dev/null
select public.qorpera_observe_runtime_node_inventory(jsonb_build_object('schema', 'qorpera.runtime-node-observation/v1',
	'nodeId', '14720000-0000-4000-8000-00000000000a', 'machineIdSha256', repeat('a', 64), 'observationId', extensions.gen_random_uuid(),
	'observedAt', to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), 'cpuMillis', 32000,
	'memoryBytes', 68719476736, 'state', 'ready'),
	public.qorpera_runtime_node_inventory_context('14720000-0000-4000-8000-00000000000a') ->> 'contextSha256',
	jsonb_build_object('schema', 'qorpera.runtime-node-inventory/v1', 'bootId', extensions.gen_random_uuid(), 'entries', '[]'::jsonb))
	\g /dev/null

savepoint cus_first;

do $$
declare v_step text; v_run uuid; v_next uuid;
begin
	perform pg_temp.base_assert(not pg_temp.cus_vault() and pg_temp.cus_initializes(), '1: nothing is linked yet');
	perform pg_temp.cus_walk('claude-fable-5-2', '1: a run on the Claude login');
	perform pg_temp.base_assert((select array_agg(split_part(encrypted_capsule_reference, '/', 1)) = array['claude-login']
		from public.qorpera_native_credential_capsules where compute_identity_id = pg_temp.cus_dana())
		and pg_temp.cus_vault() and pg_temp.cus_initializes(), '1: Dana has a Claude login only, and no node disk');
	foreach v_step in array array['needs sign-in', 'off the list', 'engine off', 'signed out'] loop
		begin
			v_run := pg_temp.cus_queue();
			perform pg_temp.cus_change(v_step);
			perform pg_temp.cus_waits(v_step, v_run);
			perform pg_temp.base_assert(pg_temp.cus_vault() = (v_step in ('off the list', 'engine off')) and pg_temp.cus_initializes(),
				'1: ' || v_step);
			if v_step = 'needs sign-in' then
				v_next := pg_temp.cis_sign_in(pg_temp.cis_dana(), 'dana@example.test');
				perform pg_temp.base_assert(pg_temp.cus_vault(), '1: signed in again');
				perform pg_temp.cus_finish(pg_temp.cus_start(v_run));
			end if;
			raise exception 'cus-undo';
		exception when raise_exception then if sqlerrm <> 'cus-undo' then raise; end if;
		end;
	end loop;

	perform pg_temp.cus_chatgpt('dana@example.test');
	perform pg_temp.cus_gemini();
	perform pg_temp.cus_others('2');
	perform pg_temp.cus_walk('claude-fable-5-2', '2: a Claude run');
	foreach v_step in array array['needs sign-in', 'off the list', 'engine off', 'signed out'] loop
		begin
			v_run := pg_temp.cus_queue();
			perform pg_temp.cus_change(v_step);
			if v_step = 'engine off' then perform pg_temp.cus_waits(v_step, v_run); end if;
			perform pg_temp.cus_others('2: ' || v_step);
			if v_step <> 'engine off' then perform pg_temp.cus_waits(v_step, v_run); end if;
			raise exception 'cus-undo';
		exception when raise_exception then if sqlerrm <> 'cus-undo' then raise; end if;
		end;
	end loop;
end $$;

do $$
declare v_run uuid; v_binding jsonb; v_login uuid; v jsonb; v_before jsonb;
begin
	select id into strict v_login from public.qorpera_model_logins where owner_user_id = pg_temp.cis_dana() and status = 'active';
	begin
		v_run := pg_temp.cus_post('gpt-6.2-sol', 'a ChatGPT run whose login needs a new sign-in');
		update public.qorpera_model_logins set access_issued_at = clock_timestamp() - interval '9 days',
			access_expires_at = clock_timestamp() + interval '1 day' where id = v_login;
		v := pg_temp.cis_broker('select public.qorpera_take_idle_account_model_login_renewal(''12680000-0000-4000-8000-000000000050'',
			repeat(''a'', 64))');
		v := pg_temp.cis_broker(format('select public.qorpera_release_account_model_login_renewal(''12680000-0000-4000-8000-000000000050'',
			repeat(''a'', 64), %L, %L, 1, true, ''refused'')', v_login, v #>> '{renewal,token}'));
		perform pg_temp.base_assert(v ->> 'status' = 'needs_sign_in' and pg_temp.cus_vault(),
			'the ChatGPT login needs a new sign-in, the Claude login works: ' || v::text);
		v_binding := pg_temp.cus_slot(v_run);
		select to_jsonb(login) into v_before from public.qorpera_model_logins as login where login.id = v_login;
		v := pg_temp.cus_open(v_binding);
		perform pg_temp.base_assert(v ->> 'error' = '55000' and v ->> 'message' = 'model login needs a new sign-in',
			'the vault refuses the run: ' || v::text);
		perform public.qorpera_fail_runner_job((v_binding ->> 'runnerId')::uuid, repeat('2', 64), (v_binding ->> 'jobId')::uuid,
			pg_temp.cus_lease(), 'model login needs a new sign-in', false);
		perform pg_temp.cus_release();
		perform pg_temp.base_assert((select to_jsonb(login) = v_before from public.qorpera_model_logins as login where login.id = v_login)
			and (select job.status = 'failed' from public.qorpera_runner_jobs job where job.run_id = v_run)
			and (select lease.status <> 'active' from public.qorpera_native_provider_connection_leases lease where lease.run_id = v_run)
			and not exists (select 1 from public.qorpera_execution_run_events event where event.run_id = v_run
				and event.payload ->> 'schema' = 'qorpera.native-company-execution-start/v1')
			and not exists (select 1 from public.qorpera_agent_sends send where send.run_id = v_run)
			and not exists (select 1 from public.qorpera_folder_commits saved where saved.run_id = v_run),
			'nothing is written for it');
		raise exception 'cus-undo';
	exception when raise_exception then if sqlerrm <> 'cus-undo' then raise; end if;
	end;

	update public.qorpera_model_logins set status = 'needs_sign_in' where id = v_login;
	perform pg_temp.base_assert(pg_temp.cus_vault(), 'the linked Claude login is enough by itself');
	begin
		update public.qorpera_claude_login_links set login_id = pg_temp.cwf_one() where owner_user_id = pg_temp.cis_dana();
		update public.qorpera_native_credential_capsules set encrypted_capsule_reference = 'claude-login/' || pg_temp.cwf_one()
		where compute_identity_id = pg_temp.cus_dana() and native_harness = 'claude-code' and status = 'active';
		perform pg_temp.base_assert(found and not pg_temp.cus_vault(), 'another member''s Claude login is not');
		raise exception 'cus-undo';
	exception when raise_exception then if sqlerrm <> 'cus-undo' then raise; end if;
	end;
	begin
		set local session_replication_role = replica;
		update public.qorpera_native_credential_capsules set compute_identity_id = (select id from public.qorpera_member_compute_identities
			where profile_id = pg_temp.clp_company() and owner_user_id = pg_temp.clp_owner())
		where compute_identity_id = pg_temp.cus_dana() and native_harness = 'claude-code' and status = 'active';
		set local session_replication_role = origin;
		perform pg_temp.base_assert(not pg_temp.cus_vault(), 'nor a link whose capsule is another identity''s');
		raise exception 'cus-undo';
	exception when raise_exception then if sqlerrm <> 'cus-undo' then raise; end if;
	end;
	begin
		v_run := pg_temp.cus_queue();
		perform pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_revoke_native_provider_connection(%L, %L)',
			pg_temp.clp_company(), (select connection_id from public.qorpera_claude_login_links where owner_user_id = pg_temp.cis_dana())));
		perform pg_temp.cus_claim(null);
		perform pg_temp.base_assert(not pg_temp.cus_vault()
			and (select status = 'active' from public.qorpera_claude_logins where id = pg_temp.cis('login')::uuid)
			and (select job.status = 'failed' from public.qorpera_runner_jobs job where job.run_id = v_run),
			'nor a link whose connection is revoked');
		raise exception 'cus-undo';
	exception when raise_exception then if sqlerrm <> 'cus-undo' then raise; end if;
	end;
	update public.qorpera_model_logins set status = 'active' where id = v_login;
end $$;

do $$
declare v_reference text;
begin
	foreach v_reference in array array['native-capsule/', 'claude-login/not-an-id', 'claude-key/', 'object://'] loop
		begin
			insert into public.qorpera_native_credential_capsules(id, profile_id, compute_identity_id, ownership_kind, owner_user_id,
				provider, native_harness, encrypted_capsule_reference, attestation_policy_sha256, created_by_user_id)
			values ('14720000-0000-4000-8000-0000000000c1', pg_temp.clp_company(), pg_temp.cus_dana(), 'member', pg_temp.cis_dana(),
				'anthropic', 'claude-code', v_reference || case when v_reference like '%/' then '14720000-0000-4000-8000-0000000000c1' else '' end,
				repeat('0', 64), pg_temp.cis_dana());
			perform pg_temp.base_assert(not pg_temp.cus_vault() and not pg_temp.cus_initializes(), '3: ' || v_reference);
			update public.qorpera_native_credential_capsules set status = 'revoked', revoked_at = clock_timestamp()
			where id = '14720000-0000-4000-8000-0000000000c1';
			perform pg_temp.base_assert(pg_temp.cus_vault() and not pg_temp.cus_initializes(), '3: revoked ' || v_reference);
			raise exception 'cus-undo';
		exception when raise_exception then if sqlerrm <> 'cus-undo' then raise; end if;
		end;
	end loop;
	perform pg_temp.base_assert(not public.qorpera_compute_identity_login_in_vault(null)
		and not public.qorpera_compute_identity_login_in_vault(extensions.gen_random_uuid()), '3: no identity');
	perform public.qorpera_member_claude_payer(pg_temp.clp_company(), pg_temp.clp_owner());
	perform pg_temp.base_assert((select not public.qorpera_compute_identity_login_in_vault(id)
			and exists (select 1 from public.qorpera_native_credential_capsules capsule where capsule.compute_identity_id = identity.id
				and capsule.status = 'active' and capsule.encrypted_capsule_reference like 'claude-login/%')
		from public.qorpera_member_compute_identities identity where profile_id = pg_temp.clp_company() and owner_user_id = pg_temp.clp_owner()),
		'3: the owner''s node login keeps its node disk beside a linked Claude login');
end $$;

select public.qorpera_register_runner_orchestrator('14720000-0000-4000-8000-0000000000a2', 'Fresh machines', 'process', repeat('5', 64), 3600)
\g /dev/null
select public.qorpera_set_runner_orchestrator_dispatch_role('92400000-0000-4000-8000-000000000092', 'fast') \g /dev/null
select public.qorpera_set_runner_orchestrator_dispatch_role('14720000-0000-4000-8000-0000000000a2', 'overflow') \g /dev/null
do $$
declare v_run uuid := pg_temp.cus_queue();
begin
	update public.qorpera_runner_jobs set queued_at = clock_timestamp() - interval '1 minute' where run_id = v_run;
	perform pg_temp.base_assert(public.qorpera_claim_runner_job_for_orchestrator('14720000-0000-4000-8000-0000000000a2',
		extensions.gen_random_uuid(), 120) = 'null'::jsonb, '4: not on a fresh machine');
	perform pg_temp.cus_finish(pg_temp.cus_start(v_run));
	perform pg_temp.cus_others('4');
end $$;

do $$
declare v_run uuid := pg_temp.cus_queue(); v jsonb; v_member uuid;
begin
	perform pg_temp.cis_member(pg_temp.cis_dana(), format('select to_jsonb(public.qorpera_leave_hosted_profile(%L))', pg_temp.clp_company()));
	perform pg_temp.base_assert((select job.status = 'failed' from public.qorpera_runner_jobs job where job.run_id = v_run)
		and not exists (select 1 from public.qorpera_claude_login_links link join public.qorpera_provider_connections connection
			on connection.id = link.connection_id where link.owner_user_id = pg_temp.cis_dana() and connection.status = 'active'),
		'5: her queued run ends with her');
	for v_member in select user_id from public.qorpera_profile_members where profile_id = pg_temp.clp_company()
			and user_id <> pg_temp.clp_owner() loop
		perform pg_temp.cis_member(v_member, format('select to_jsonb(public.qorpera_leave_hosted_profile(%L))', pg_temp.clp_company()));
	end loop;
	perform pg_temp.cis_member(pg_temp.clp_owner(), format('select to_jsonb(public.qorpera_delete_hosted_profile(%L))', pg_temp.clp_company()));
	perform public.qorpera_release_runtime_machine(id, provider_adapter, instance_sha256)
	from public.qorpera_runtime_machine_allocations where profile_id = pg_temp.clp_company() and released_at is null;
	v := public.qorpera_purge_company(pg_temp.clp_company());
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_profiles where id = pg_temp.clp_company())
		and not exists (select 1 from public.qorpera_claude_login_links where profile_id = pg_temp.clp_company())
		and exists (select 1 from public.qorpera_claude_logins where id = pg_temp.cis('login')::uuid and status = 'active'),
		'5: the company is deleted: ' || v::text);
end $$;
rollback;
