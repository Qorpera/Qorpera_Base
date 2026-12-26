-- @fixture 1459_claude_login_opens_for_the_run_it_pays.test.sql until "create function pg_temp.clv_open("

create function pg_temp.lim_one() returns uuid language sql immutable as $$
	select '14580000-0000-4000-8000-0000000000c1'::uuid
$$;
create function pg_temp.lim_other() returns uuid language sql immutable as $$
	select '92400000-0000-4000-8000-000000000002'::uuid
$$;
create function pg_temp.lim_carol() returns uuid language sql immutable as $$
	select '92400000-0000-4000-8000-000000000032'::uuid
$$;
create function pg_temp.lim_dave() returns uuid language sql immutable as $$
	select '92400000-0000-4000-8000-000000000033'::uuid
$$;
create function pg_temp.lim_keep(p_name text, p_value text) returns void language sql as $$
	select set_config('qorpera_test.lim_' || p_name, p_value, true)::text::void
$$;
create function pg_temp.lim(p_name text) returns text language sql as $$
	select current_setting('qorpera_test.lim_' || p_name)
$$;
create function pg_temp.lim_full(p_binding jsonb) returns jsonb language sql as $$
	select p_binding || jsonb_build_object('provider', run.model_provider, 'model', run.model_id,
		'nativeHarness', public.qorpera_native_harness_for(run.model_provider))
	from public.qorpera_execution_runs as run where run.id = (p_binding ->> 'runId')::uuid
$$;
create function pg_temp.lim_run(p_binding jsonb) returns uuid language sql as $$ select (p_binding ->> 'runId')::uuid $$;
create function pg_temp.lim_job(p_run uuid) returns public.qorpera_runner_jobs language sql as $$
	select * from public.qorpera_runner_jobs where run_id = p_run
$$;
create function pg_temp.lim_login(p_id uuid) returns public.qorpera_claude_logins language sql as $$
	select * from public.qorpera_claude_logins where id = p_id
$$;
create function pg_temp.lim_pays(p_run uuid) returns uuid language sql as $$
	select public.qorpera_binding_claude_login(sponsor_binding_id) from public.qorpera_execution_runs where id = p_run
$$;
create function pg_temp.lim_pause(p_run uuid) returns jsonb language sql as $$
	select payload from public.qorpera_execution_run_events where run_id = p_run and event_type = 'run_paused' order by id desc limit 1
$$;
create function pg_temp.lim_begin(p_binding jsonb) returns jsonb language plpgsql as $$
declare v_identity jsonb;
begin
	perform pg_temp.base_claims('service_role');
	v_identity := public.qorpera_describe_native_tool_authority(p_binding) -> 'identity';
	return public.qorpera_begin_native_company_execution_v2(p_binding,
		(select bundle.manifest ->> 'nativeBinarySha256' from public.qorpera_active_runtime_bundle active
			join public.qorpera_runtime_bundles bundle on bundle.id = active.runtime_bundle_id),
		v_identity ->> 'runtimeBundleSha256', v_identity ->> 'reasoningPolicySha256',
		'{"type":"namespace","name":"qorpera","description":"Synthetic native fixture","tools":[{"type":"function","name":"read_document","description":"Read synthetic data","inputSchema":{"type":"object","additionalProperties":false}}]}',
		repeat('c', 64), 10);
end $$;
create function pg_temp.lim_start(p_run uuid) returns jsonb language plpgsql as $$
declare v_binding jsonb;
begin
	update public.qorpera_runner_jobs set dispatch_deferred_until = null where run_id = p_run and status = 'queued'
		and dispatch_deferred_until <= clock_timestamp();
	v_binding := pg_temp.lim_full(pg_temp.base_start(p_run));
	perform pg_temp.lim_begin(v_binding);
	return v_binding;
end $$;
create function pg_temp.lim_ready(p_run uuid) returns void language sql as $$
	update public.qorpera_runner_jobs set dispatch_deferred_until = clock_timestamp() - interval '1 second',
		queued_at = clock_timestamp() - interval '1 second' where run_id = p_run and status = 'queued'
$$;
create function pg_temp.lim_fail(p_binding jsonb, p_signal text default null, p_resets timestamptz default null)
returns text language plpgsql as $$
begin
	perform pg_temp.base_claims('service_role');
	if p_signal is not null then perform public.qorpera_record_provider_usage_signal(p_binding, p_signal, p_resets); end if;
	perform public.qorpera_fail_runner_job((p_binding ->> 'runnerId')::uuid, repeat('2', 64), (p_binding ->> 'jobId')::uuid,
		repeat('3', 64), 'Native provider bridge request failed (422) [code=NATIVE_CLAUDE_ENGINE:PROVIDER_FAILED]', false);
	return (pg_temp.lim_job(pg_temp.lim_run(p_binding))).status;
end $$;
create function pg_temp.lim_sweep() returns void language plpgsql as $$
begin
	perform pg_temp.base_claims('service_role');
	perform public.qorpera_reconcile_runner_orchestrator('92400000-0000-4000-8000-000000000092');
	perform pg_temp.base_materialize();
	perform public.qorpera_reconcile_runner_orchestrator('92400000-0000-4000-8000-000000000092');
end $$;
create function pg_temp.lim_as(p_user uuid, p_sql text) returns jsonb language plpgsql as $$
declare v jsonb;
begin
	perform pg_temp.base_claims('authenticated', p_user);
	set local role authenticated;
	execute p_sql into v;
	reset role;
	perform pg_temp.base_claims('service_role');
	return v;
end $$;
create function pg_temp.lim_activity(p_user uuid, p_run uuid) returns jsonb language sql as $$
	select item from jsonb_array_elements(pg_temp.lim_as(p_user,
		'select public.qorpera_list_staff_execution_activity(''92400000-0000-4000-8000-000000000020'')')) as item
	where item ->> 'run_id' = p_run::text
$$;
create function pg_temp.lim_recovery(p_user uuid, p_run uuid) returns jsonb language sql as $$
	select pg_temp.lim_as(p_user, format('select public.qorpera_get_execution_run_recovery(%L)', p_run))
$$;
create function pg_temp.lim_broker(p_sql text) returns jsonb language plpgsql as $$
declare v jsonb; v_self text := session_user;
begin
	perform set_config('session_authorization', 'qorpera_secret_broker', true);
	begin
		execute p_sql into v;
	exception when others then
		perform set_config('session_authorization', v_self, true);
		return jsonb_build_object('error', sqlstate, 'message', sqlerrm);
	end;
	perform set_config('session_authorization', v_self, true);
	return v;
end $$;
create function pg_temp.lim_open(p_binding jsonb, p_known bigint default null) returns jsonb language sql as $$
	select pg_temp.lim_broker(format('select public.qorpera_open_claude_login_for_run(''12680000-0000-4000-8000-000000000040'',
		repeat(''c'', 64), %L::jsonb, %L::bigint)', p_binding - array['provider', 'nativeHarness', 'model'], p_known))
$$;
create function pg_temp.lim_sign_in(p_email text, p_user uuid default pg_temp.clp_owner()) returns uuid language plpgsql as $$
declare v_id uuid := extensions.gen_random_uuid(); v_capability text := encode(extensions.gen_random_bytes(32), 'hex');
	v_identity uuid; v_login uuid; v jsonb;
begin
	select id into v_identity from public.qorpera_member_compute_identities where owner_user_id = p_user
		and profile_id = pg_temp.clp_company();
	if v_identity is null then
		v_identity := (pg_temp.lim_as(p_user, format('select public.qorpera_upsert_member_compute_identity(%L, %L, ''Another'',
			''qorpera-member-linux'', ''v1'', ''["agent_turn"]'', ''{"network":"provider-native-only","credentialExport":false}'')',
			pg_temp.clp_company(), extensions.gen_random_uuid())) ->> 'compute_identity_id')::uuid;
	end if;
	v_login := (pg_temp.lim_as(p_user, format('select public.qorpera_begin_native_provider_login(%L, %L, %L, %L, ''anthropic'',
		''claude-code'', %L, 900)', pg_temp.clp_company(), extensions.gen_random_uuid(), extensions.gen_random_uuid(), v_identity,
		v_capability)) ->> 'login_id')::uuid;
	v := pg_temp.lim_broker(format($q$select public.qorpera_complete_claude_login_sign_in('12680000-0000-4000-8000-000000000040',
		repeat('c', 64), %L, %L, %L, 'vault-root-1', encode(%L::bytea, 'base64'), encode(sha256(%L::bytea), 'hex'), null, %L)$q$,
		v_login, v_capability, v_id, 'files-' || v_id, 'files-' || v_id, p_email));
	perform pg_temp.base_assert(v ->> 'claudeLoginId' = v_id::text, 'the sign-in completes: ' || v::text);
	return v_id;
end $$;
create function pg_temp.lim_refuse(p_login uuid) returns text language plpgsql as $$
declare v jsonb; v_round integer;
begin
	for v_round in 1..2 loop
		update public.qorpera_claude_logins set checked_at = case when id = p_login then clock_timestamp() - interval '1 day'
				else clock_timestamp() end,
			refused_at = case when id = p_login and refused_at is not null then clock_timestamp() - interval '3 minutes' else refused_at end
		where status = 'active';
		v := pg_temp.lim_broker('select public.qorpera_take_idle_claude_login_renewal(''12680000-0000-4000-8000-000000000050'',
			repeat(''a'', 64))');
		perform pg_temp.base_assert(v ->> 'claudeLoginId' = p_login::text, 'the vault looks at the login: ' || v::text);
		v := pg_temp.lim_broker(format('select public.qorpera_release_claude_login_renewal(''12680000-0000-4000-8000-000000000050'',
			repeat(''a'', 64), %L, %L, ''refused'')', p_login, v #>> '{renewal,token}'));
	end loop;
	return v ->> 'state';
end $$;
create function pg_temp.lim_usage(p_used numeric, p_changes jsonb default '{}', p_model numeric default null,
	p_at timestamptz default clock_timestamp()) returns jsonb language sql as $$
	select jsonb_build_object('observedAt', to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
		'windows', jsonb_build_array(jsonb_build_object('id', 'seven_day', 'label', 'Weekly', 'usedPercent', p_used))
			|| case when p_model is null then '[]'::jsonb else jsonb_build_array(jsonb_build_object('id', 'seven_day_model',
				'label', 'Weekly · Fable', 'usedPercent', p_model, 'resetAt',
				to_char((clock_timestamp() + interval '2 days') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))) end) || p_changes
$$;
create function pg_temp.lim_read(p_login uuid, p_usage jsonb) returns void language plpgsql as $$
declare v_capability text := encode(extensions.gen_random_bytes(32), 'hex'); v_request uuid; v jsonb;
begin
	perform pg_temp.lim_as(pg_temp.clp_owner(), format('select public.qorpera_begin_claude_login_read(%L, %L, %L, %L, true, null)',
		pg_temp.clp_company(), p_login, extensions.gen_random_uuid(), v_capability));
	select id into strict v_request from public.qorpera_native_account_refresh_requests where capability_sha256 = v_capability;
	v := pg_temp.lim_broker(format('select public.qorpera_record_claude_login_read(''12680000-0000-4000-8000-000000000040'',
		repeat(''c'', 64), %L, %L, %L, null, null)', v_request, v_capability, p_usage));
	perform pg_temp.base_assert(v ? 'requestId', 'the reading is recorded: ' || v::text);
	perform pg_temp.lim_broker(format('select to_jsonb(public.qorpera_complete_model_login_account_refresh(
		''12680000-0000-4000-8000-000000000040'', repeat(''c'', 64), %L, %L))', v_request, v_capability));
end $$;

select pg_temp.lim_as(pg_temp.clp_owner(),
	'select public.qorpera_sign_out_claude_login(''14580000-0000-4000-8000-0000000000c2'')') \g /dev/null
select pg_temp.lim_keep('bob', pg_temp.lim_full(pg_temp.clv_binding())::text) \g /dev/null
select pg_temp.lim_keep('plain', pg_temp.lim_full(pg_temp.clv_binding('clp_plain'))::text) \g /dev/null
select pg_temp.lim_begin(pg_temp.lim('bob')::jsonb) \g /dev/null
select pg_temp.lim_begin(pg_temp.lim('plain')::jsonb) \g /dev/null

do $$
declare v_role text; v_function regprocedure;
begin
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		foreach v_function in array array['public.qorpera_move_claude_login_work(uuid,uuid)',
			'public.qorpera_end_unrenewed_claude_logins()', 'public.qorpera_release_claude_paused_runs(uuid,boolean)',
			'public.qorpera_run_claude_login(public.qorpera_execution_runs)',
			'public.qorpera_run_waits_for_sign_in(public.qorpera_execution_runs)',
			'public.qorpera_run_sign_in_interrupted(public.qorpera_execution_runs)',
			'public.qorpera_run_provider_json(public.qorpera_execution_runs)']::regprocedure[] loop
			perform pg_temp.base_assert(not has_function_privilege(v_role, v_function, 'execute'), v_role || ' calls ' || v_function);
		end loop;
	end loop;
end $$;

create function pg_temp.lim_live(p_staff uuid) returns uuid[] language sql as $$
	select coalesce(array_agg(run.id), '{}') from public.qorpera_execution_runs as run
	join public.qorpera_runner_jobs as job on job.id = run.job_id and job.status in ('queued', 'leased')
	where run.session_id = pg_temp.clp_session(p_staff)
$$;
create function pg_temp.lim_passed(p_step text, p_staff uuid, p_run uuid) returns uuid language plpgsql as $$
declare v_wake public.qorpera_wake_occurrences := pg_temp.clp_newest(p_staff); v_job public.qorpera_runner_jobs := pg_temp.lim_job(p_run);
begin
	perform pg_temp.base_assert(v_wake.wake_kind = 'room' and v_wake.run_id is not null
		and pg_temp.lim_live(p_staff) = array[v_wake.run_id], p_step || ' starts, alone in its conversation: ' || to_jsonb(v_wake)::text);
	perform pg_temp.base_assert(v_job.status = 'failed'
		and v_job.last_error = 'A newer message went on without it [code=CLAUDE_SIGN_IN_PASSED_BY]',
		p_step || ' ends the run that waited: ' || to_jsonb(v_job)::text);
	return v_wake.run_id;
end $$;
create function pg_temp.lim_inline(p_on boolean) returns void language sql as $$
	update public.qorpera_orchestrator_wake_settings set enabled = p_on
$$;
create function pg_temp.lim_behind(p_step text, p_wake uuid, p_staff uuid, p_run uuid) returns void language plpgsql as $$
declare v_wake public.qorpera_wake_occurrences;
begin
	perform pg_temp.base_materialize();
	select * into strict v_wake from public.qorpera_wake_occurrences where id = p_wake;
	perform pg_temp.base_assert(v_wake.session_id = pg_temp.clp_session(p_staff) and v_wake.status = 'queued'
		and pg_temp.clp_login_of(v_wake.sponsor_binding_id) is null and pg_temp.lim_live(p_staff) = array[p_run]
		and (pg_temp.lim_job(p_run)).status = 'queued', p_step || ' on GPT waits behind it: ' || to_jsonb(v_wake)::text);
	perform pg_temp.lim_as(pg_temp.clp_owner(), format('select public.qorpera_sign_out_claude_login(%L)', pg_temp.lim_one()));
	perform pg_temp.base_materialize();
	perform pg_temp.base_assert((select model_provider from public.qorpera_execution_runs where id = any(pg_temp.lim_live(p_staff)))
		= 'openai' and pg_temp.lim_live(p_staff) = array[(select run_id from public.qorpera_wake_occurrences where id = p_wake)],
		p_step || ' starts once it ended');
end $$;
create function pg_temp.lim_moved(p_step text) returns void language plpgsql as $$
declare v_new uuid := pg_temp.lim('new')::uuid; v_paused public.qorpera_execution_runs; v jsonb; v_id uuid;
	v_worker uuid := '14620000-0000-4000-8000-0000000000d1'; v_link public.qorpera_claude_login_links;
begin
	select * into v_paused from public.qorpera_execution_runs where id = pg_temp.lim('paused')::uuid;
	select * into strict v_link from public.qorpera_claude_login_links where login_id = v_new;
	perform pg_temp.base_assert((pg_temp.lim_login(pg_temp.lim_one())).status = 'revoked'
		and (pg_temp.lim_login(v_new)).status = 'active' and (pg_temp.lim_login(v_new)).in_use
		and not exists (select 1 from public.qorpera_claude_login_links where login_id = pg_temp.lim_one()),
		p_step || ': the new sign-in takes the old one''s place');
	perform pg_temp.base_assert((select encrypted_capsule_reference = 'claude-login/' || v_new and status = 'active'
		from public.qorpera_native_credential_capsules where id = v_link.credential_capsule_id), p_step || ': and its capsule''s name');
	perform pg_temp.base_assert(pg_temp.lim_pays(v_paused.id) = v_new
		and public.qorpera_claude_payer_stands(v_link.connection_id, pg_temp.clp_company(), pg_temp.clp_owner()),
		p_step || ': the same payer stands on the new login');
	perform pg_temp.base_assert((pg_temp.c4_worker(v_worker)).claude_login_id = v_new
		and (pg_temp.c4_lease()).claude_login_id = v_new and public.qorpera_claude_worker_lease_live(pg_temp.c4_lease()),
		p_step || ': the worker and its lease');
	perform pg_temp.base_assert(pg_temp.clp_state(format('update public.qorpera_wake_occurrences set sponsor_binding_id = %L where id = %L',
		current_setting('qorpera_test.base_sponsor')::jsonb ->> 'binding_id', pg_temp.lim('post'))) = '42501'
		and pg_temp.clp_state(format('update public.qorpera_execution_runs set sponsor_binding_id = %L where id = %L',
		current_setting('qorpera_test.base_sponsor')::jsonb ->> 'binding_id', v_paused.id)) = '42501',
		p_step || ': the payer itself still never moves');
end $$;

savepoint lim_limit;
do $$
declare v_binding jsonb := pg_temp.lim('bob')::jsonb; v_run uuid := pg_temp.lim_run(v_binding); v jsonb;
	v_reset timestamptz := date_trunc('second', clock_timestamp() + interval '3 hours'); v_job public.qorpera_runner_jobs;
	v_connection uuid := (select public.qorpera_sponsor_binding_connection(sponsor_binding_id)
		from public.qorpera_execution_runs where id = v_run);
begin
	perform pg_temp.base_assert(pg_temp.lim_fail(v_binding, 'usage_limit', v_reset) = 'queued', '1: a used-up plan pauses the run');
	v_job := pg_temp.lim_job(v_run);
	v := pg_temp.lim_pause(v_run);
	perform pg_temp.base_assert(v_job.dispatch_deferred_until = v_reset and v ->> 'providerConnectionId' = v_connection::text
		and not v ? 'pausedFor', '1: until the reset, on its login: ' || v::text);
	v := pg_temp.lim_activity(pg_temp.clp_owner(), v_run);
	perform pg_temp.base_assert(v ->> 'provider' = 'anthropic' and v -> 'own' = 'true' and v -> 'movable' = 'false'
		and v ->> 'paused_for' = 'usage_limit' and not v ? 'needs_sign_in', '1: the owner is told: ' || v::text);
	v := pg_temp.lim_activity(pg_temp.lim_other(), v_run);
	perform pg_temp.base_assert(v ->> 'provider' = 'anthropic' and v -> 'own' = 'false' and v -> 'movable' = 'false'
		and position(pg_temp.lim_one()::text in v::text) = 0 and position('example.test' in v::text) = 0,
		'1: another member learns neither login nor email: ' || v::text);
	perform pg_temp.base_assert(pg_temp.clp_state(format('select pg_temp.lim_as(%L, %L)', pg_temp.clp_owner(),
		format('select public.qorpera_move_paused_run(%L, %L)', v_run, (current_setting('qorpera_test.base_connection')::jsonb
			->> 'connection_id')))) not in ('ok', 'P0001') and pg_temp.lim_pays(v_run) = pg_temp.lim_one(),
		'1: it is not moved to a ChatGPT login');
	perform pg_temp.base_claims('service_role');
	perform pg_temp.base_assert(pg_temp.clp_post(pg_temp.clp_bob(), 'Waits') = 'ok', '1: a post at the limit');
	perform pg_temp.lim_sweep();
	perform pg_temp.base_assert((pg_temp.clp_newest(pg_temp.clp_bob())).status = 'queued', '1: waits too');
end $$;
select pg_temp.lim_read(pg_temp.lim_one(), pg_temp.lim_usage(12, p_at => clock_timestamp() - interval '1 hour')) \g /dev/null
select pg_temp.base_assert((pg_temp.lim_job(pg_temp.lim_run(pg_temp.lim('bob')::jsonb))).dispatch_deferred_until > clock_timestamp(),
	'1: a reading from before the limit ends nothing') \g /dev/null
select pg_temp.lim_read(pg_temp.lim_one(), pg_temp.lim_usage(12, jsonb_build_object('limitResetAt',
	to_char((clock_timestamp() + interval '3 hours') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')))) \g /dev/null
select pg_temp.lim_read(pg_temp.lim_one(), pg_temp.lim_usage(100)) \g /dev/null
select pg_temp.lim_read(pg_temp.lim_one(), pg_temp.lim_usage(12, p_model => 100)) \g /dev/null
select pg_temp.base_assert((pg_temp.lim_job(pg_temp.lim_run(pg_temp.lim('bob')::jsonb))).dispatch_deferred_until > clock_timestamp(),
	'1: nor one that names a limit, a full week or a full model') \g /dev/null
savepoint lim_waited;
select pg_temp.lim_ready(pg_temp.lim_run(pg_temp.lim('bob')::jsonb)) \g /dev/null
do $$
declare v_next jsonb := pg_temp.lim_start(pg_temp.lim_run(pg_temp.lim('bob')::jsonb));
begin
	perform pg_temp.base_assert(pg_temp.lim_open(v_next) ->> 'claudeLoginId' = pg_temp.lim_one()::text,
		'1: at the reset it goes on with the same login');
end $$;
rollback to savepoint lim_waited;
do $$
declare v_run uuid := pg_temp.lim_run(pg_temp.lim('bob')::jsonb);
begin
	perform pg_temp.clp_pick(pg_temp.clp_bob(), 'gpt-6.2-sol');
	perform pg_temp.base_assert(pg_temp.clp_post(pg_temp.clp_bob(), 'On GPT') = 'ok', '1: a post on GPT');
	perform pg_temp.base_materialize();
	perform pg_temp.base_assert((pg_temp.clp_newest(pg_temp.clp_bob())).status = 'queued'
		and pg_temp.lim_live(pg_temp.clp_bob()) = array[v_run], '1: waits behind a run at its usage limit, as before');
end $$;
rollback to savepoint lim_waited;
select pg_temp.lim_read(pg_temp.lim_one(), pg_temp.lim_usage(12, p_model => 9)) \g /dev/null
do $$
declare v_run uuid := pg_temp.lim_run(pg_temp.lim('bob')::jsonb); v_next jsonb;
begin
	perform pg_temp.base_assert((pg_temp.lim_job(v_run)).dispatch_deferred_until <= clock_timestamp(),
		'1: a newer reading with room releases it');
	perform pg_temp.base_assert(not public.qorpera_sponsor_waits_for_usage_limit(run.sponsor_binding_id, run.sponsor_version),
		'1: and the posts') from public.qorpera_execution_runs as run where run.id = v_run;
	v_next := pg_temp.lim_start(v_run);
	perform pg_temp.base_assert(pg_temp.lim_open(v_next) ->> 'claudeLoginId' = pg_temp.lim_one()::text,
		'1: on the same login');
end $$;
rollback to savepoint lim_limit;

select pg_temp.base_assert(pg_temp.lim_as(pg_temp.clp_owner(), format('select public.qorpera_list_claude_logins(%L)',
	pg_temp.clp_company())) #>> '{logins,0,status}' = 'active', '2: the list names the status') \g /dev/null
do $$
declare v_binding jsonb := pg_temp.lim('bob')::jsonb; v_child uuid;
begin
	perform pg_temp.c4_end_job(pg_temp.lim_run(pg_temp.lim('plain')::jsonb), 'cancelled');
	perform public.qorpera_folder_send_coworker_message(v_binding, pg_temp.lim_carol(), 'lim-note', 'Please read the note.', true);
	perform pg_temp.base_materialize();
	v_child := (pg_temp.clp_run((pg_temp.clp_newest(pg_temp.lim_carol())).id)).id;
	perform pg_temp.base_assert(pg_temp.lim_pays(v_child) = pg_temp.lim_one(), '2: a coworker message is on the Claude login');
	perform pg_temp.lim_keep('child', pg_temp.lim_start(v_child)::text);
end $$;
savepoint lim_child;
select pg_temp.base_assert(pg_temp.lim_fail(pg_temp.lim('child')::jsonb, 'usage_limit', clock_timestamp() + interval '3 hours')
	= 'queued', '2: a coworker message pauses at the limit') \g /dev/null
do $$
declare v_child uuid := pg_temp.lim_run(pg_temp.lim('child')::jsonb); v_parent jsonb := pg_temp.lim('bob')::jsonb;
begin
	perform public.qorpera_record_claude_run_usage(v_parent - array['provider', 'nativeHarness', 'model']
		|| jsonb_build_object('provider', 'anthropic', 'nativeHarness', 'claude-code', 'model', v_parent ->> 'model'),
		pg_temp.lim_usage(40, jsonb_build_object('limitType', 'seven_day_opus', 'limitResetAt',
			to_char((clock_timestamp() + interval '3 hours') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))));
	perform public.qorpera_record_claude_run_usage(v_parent, pg_temp.lim_usage(41));
	perform pg_temp.base_assert((pg_temp.lim_job(v_child)).dispatch_deferred_until > clock_timestamp(),
		'2: a run on another model does not end a model''s own limit');
end $$;
select pg_temp.lim_read(pg_temp.lim_one(), pg_temp.lim_usage(42, p_model => 9)) \g /dev/null
select pg_temp.base_assert((pg_temp.lim_job(pg_temp.lim_run(pg_temp.lim('child')::jsonb))).dispatch_deferred_until <= clock_timestamp(),
	'2: the login''s own reading does') \g /dev/null
rollback to savepoint lim_child;
select pg_temp.lim_fail(pg_temp.lim('child')::jsonb, 'usage_limit', clock_timestamp() + interval '3 hours') \g /dev/null
do $$
declare v_child uuid := pg_temp.lim_run(pg_temp.lim('child')::jsonb);
begin
	perform public.qorpera_record_claude_run_usage(pg_temp.lim('bob')::jsonb, pg_temp.lim_usage(41));
	perform pg_temp.base_assert((pg_temp.lim_job(v_child)).dispatch_deferred_until <= clock_timestamp(),
		'2: a run''s reading with room ends the login''s limit');
	perform pg_temp.base_assert(pg_temp.lim_open(pg_temp.lim_start(v_child)) ->> 'claudeLoginId' = pg_temp.lim_one()::text,
		'2: and the message goes on there');
end $$;
rollback to savepoint lim_child;

do $$
declare v_binding jsonb := pg_temp.lim('child')::jsonb; v_run uuid := pg_temp.lim_run(v_binding); v_round integer; v jsonb;
begin
	perform pg_temp.base_assert(pg_temp.lim_fail(v_binding, 'rate_limited') = 'queued'
		and pg_temp.lim_pause(v_run) ->> 'pausedFor' = 'rate_limited', '3: follow-up work waits when Claude is busy');
	for v_round in 2..5 loop
		perform pg_temp.lim_ready(v_run);
		v_binding := pg_temp.lim_start(v_run);
		perform pg_temp.base_assert(pg_temp.lim_fail(v_binding, 'sign_in_refused') = 'queued'
			and pg_temp.lim_pause(v_run) ->> 'pausedFor' = 'sign_in_refused', '3: and at a refused sign-in, wait ' || v_round);
	end loop;
	perform pg_temp.lim_ready(v_run);
	v_binding := pg_temp.lim_start(v_run);
	perform pg_temp.base_assert(pg_temp.lim_fail(v_binding, 'sign_in_refused') = 'failed', '3: after five waits it fails');
	v := pg_temp.lim_recovery(pg_temp.clp_owner(), v_run);
	perform pg_temp.base_assert(v -> 'sign_in_refused' = 'true' and v ->> 'provider' = 'anthropic' and v -> 'own' = 'true'
		and v -> 'provider_outage' = 'false' and v -> 'claude_login_ended' = 'false', '3: and says why: ' || v::text);
	v := pg_temp.lim_recovery(pg_temp.lim_other(), v_run);
	perform pg_temp.base_assert(v -> 'sign_in_refused' = 'true' and v -> 'own' = 'false'
		and position(pg_temp.lim_one()::text in v::text) = 0 and position('owner@example.test' in v::text) = 0,
		'3: to another member without the login or its email: ' || v::text);
end $$;
rollback to savepoint lim_child;
do $$
declare v_binding jsonb := pg_temp.lim('child')::jsonb; v jsonb;
begin
	perform public.qorpera_folder_send_coworker_message(v_binding, pg_temp.lim_dave(), 'lim-effect', 'One effect.', true);
	perform pg_temp.base_assert(pg_temp.lim_fail(v_binding, 'sign_in_refused') = 'failed', '3: never after an effect');
end $$;
rollback to savepoint lim_child;
do $$
declare v_binding jsonb := pg_temp.lim('child')::jsonb; v jsonb;
begin
	perform pg_temp.base_assert(pg_temp.lim_fail(v_binding, 'provider_outage') = 'failed', '3: an outage fails as on any login');
	v := pg_temp.lim_recovery(pg_temp.clp_owner(), pg_temp.lim_run(v_binding));
	perform pg_temp.base_assert(v -> 'provider_outage' = 'true' and v -> 'sign_in_refused' = 'false', '3: and is named: ' || v::text);
end $$;
rollback to savepoint lim_limit;

do $$
declare v_plain jsonb := pg_temp.lim('plain')::jsonb; v_child uuid; v_binding jsonb; v jsonb;
begin
	perform public.qorpera_folder_send_coworker_message(v_plain, pg_temp.lim_dave(), 'lim-gpt', 'Please read the note.', true);
	perform pg_temp.base_materialize();
	v_child := (pg_temp.clp_run((pg_temp.clp_newest(pg_temp.lim_dave())).id)).id;
	v_binding := pg_temp.lim_start(v_child);
	perform pg_temp.base_assert(v_binding ->> 'provider' = 'openai' and pg_temp.lim_fail(v_binding, 'rate_limited') = 'failed',
		'4: follow-up work on ChatGPT fails as before');
	v := pg_temp.lim_recovery(pg_temp.clp_owner(), v_child);
	perform pg_temp.base_assert(v ->> 'provider' = 'openai' and v -> 'own' = 'true' and v -> 'rate_limited' = 'true'
		and v -> 'claude_login_ended' = 'false', '4: a ChatGPT run names its provider: ' || v::text);
	perform pg_temp.base_assert(pg_temp.lim_recovery(pg_temp.lim_other(), v_child) -> 'own' = 'false', '4: another member''s is not own');
	set local session_replication_role = replica;
	update public.qorpera_execution_runs set gemini_model = 'gemini-4-neon', gemini_effort = 'high',
		gemini_key_id = extensions.gen_random_uuid() where id = v_child;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(pg_temp.lim_recovery(pg_temp.clp_owner(), v_child) ->> 'provider' = 'google', '4: a Gemini run too');
end $$;
rollback to savepoint lim_limit;
do $$
declare v_plain jsonb := pg_temp.lim('plain')::jsonb; v jsonb;
begin
	perform pg_temp.base_assert(pg_temp.lim_fail(v_plain, 'usage_limit', clock_timestamp() + interval '3 hours') = 'queued',
		'4: a ChatGPT run pauses as before');
	perform public.qorpera_record_claude_run_usage(pg_temp.lim('bob')::jsonb, pg_temp.lim_usage(3));
	v := pg_temp.lim_activity(pg_temp.clp_owner(), pg_temp.lim_run(v_plain));
	perform pg_temp.base_assert(v ->> 'provider' = 'openai' and v -> 'own' = 'true' and v -> 'movable' = 'true'
		and (v ->> 'paused_until')::timestamptz > clock_timestamp(), '4: movable, and no Claude reading ends it: ' || v::text);
end $$;
rollback to savepoint lim_limit;

select pg_temp.lim_sign_in('owner@example.test') \g /dev/null
select pg_temp.base_assert(pg_temp.lim_fail(pg_temp.lim('bob')::jsonb) = 'queued'
	and pg_temp.lim_pause(pg_temp.lim_run(pg_temp.lim('bob')::jsonb)) ->> 'pausedFor' = 'sign_in_refused',
	'8: a run with no effect waits when its old files stop working') \g /dev/null
select pg_temp.lim_ready(pg_temp.lim_run(pg_temp.lim('bob')::jsonb)) \g /dev/null
do $$
declare v_next jsonb := pg_temp.lim_start(pg_temp.lim_run(pg_temp.lim('bob')::jsonb));
begin
	perform pg_temp.base_assert(pg_temp.lim_open(v_next, 7) ->> 'state' = 'open', '8: its next attempt gets the new login''s files');
	perform pg_temp.base_assert(pg_temp.lim_fail(v_next) = 'failed', '8: and only one more try');
end $$;
rollback to savepoint lim_limit;
do $$
declare v_binding jsonb := pg_temp.lim('bob')::jsonb;
begin
	perform pg_temp.lim_refuse(pg_temp.lim_one());
	perform pg_temp.base_assert(pg_temp.lim_fail(v_binding) = 'queued'
		and pg_temp.lim_pause(pg_temp.lim_run(v_binding)) ->> 'pausedFor' = 'sign_in_refused',
		'8: so does a run whose login stops while it works');
end $$;
rollback to savepoint lim_limit;
do $$
declare v_run uuid; v_binding jsonb;
begin
	perform pg_temp.c4_end_job(pg_temp.lim_run(pg_temp.lim('bob')::jsonb), 'cancelled');
	perform pg_temp.clp_post(pg_temp.clp_bob(), 'Again');
	perform pg_temp.base_materialize();
	v_run := (pg_temp.clp_run((pg_temp.clp_newest(pg_temp.clp_bob())).id)).id;
	v_binding := pg_temp.lim_full(pg_temp.base_start(v_run));
	perform pg_temp.lim_refuse(pg_temp.lim_one());
	perform pg_temp.base_assert(pg_temp.lim_fail(v_binding) = 'queued', '8: or before the turn began');
	perform pg_temp.lim_sweep();
	perform pg_temp.base_assert((pg_temp.lim_job(v_run)).status = 'queued', '8: and is kept');
end $$;
rollback to savepoint lim_limit;

do $$
declare v_binding jsonb := pg_temp.lim('bob')::jsonb; v_alice jsonb; v_child uuid; v jsonb;
begin
	perform pg_temp.c4_end_job(pg_temp.lim_run(pg_temp.lim('plain')::jsonb), 'cancelled');
	perform pg_temp.c4_end_job((pg_temp.c4_alice() ->> 'runId')::uuid, 'cancelled');
	perform pg_temp.clp_pick('92400000-0000-4000-8000-000000000030', 'claude-opus-5-5');
	perform pg_temp.base_assert(pg_temp.clp_post('92400000-0000-4000-8000-000000000030', 'Make the PDF') = 'ok', '5: a post to Alice');
	perform public.qorpera_folder_send_coworker_message(v_binding, pg_temp.lim_carol(), 'lim-paused', 'Please read the note.', true);
	perform pg_temp.base_materialize();
	v_alice := pg_temp.lim_start((pg_temp.clp_run((pg_temp.clp_newest('92400000-0000-4000-8000-000000000030')).id)).id);
	perform pg_temp.lim_keep('alice', v_alice::text);
	v_child := (pg_temp.clp_run((pg_temp.clp_newest(pg_temp.lim_carol())).id)).id;
	perform pg_temp.lim_fail(pg_temp.lim_start(v_child), 'rate_limited');
	perform pg_temp.lim_keep('paused', v_child::text);

	v := pg_temp.c4_dispatch(v_alice, 'lim-dispatch', 'QorperaOS/agents/alice/todos/onboarding/lim',
		pg_temp.c4_brief('14620000-0000-4000-8000-0000000000d1'));
	perform pg_temp.base_assert(v -> 'units' -> 0 ->> 'outcome' = 'saved', '5: a worker: ' || v::text);
	perform pg_temp.c4_drain();
	perform pg_temp.base_assert((pg_temp.c4_worker('14620000-0000-4000-8000-0000000000d1')).claude_login_id = pg_temp.lim_one()
		and (pg_temp.c4_lease()).claude_login_id = pg_temp.lim_one()
		and (pg_temp.c4_worker('14620000-0000-4000-8000-0000000000d1')).occurrence_id is not null, '5: on the login, with its lease');

	perform pg_temp.clp_pick(pg_temp.lim_carol(), 'claude-fable-5-2');
	v := pg_temp.lim_as(pg_temp.clp_owner(), format('select public.qorpera_start_agent_first_run(
		''92400000-0000-4000-8000-000000000020'', %L)', pg_temp.lim_carol()));
	perform pg_temp.lim_keep('request', v ->> 'turnRequestId');
	perform public.qorpera_folder_send_coworker_message(v_binding, pg_temp.lim_dave(), 'lim-queued', 'And this one.', true);
	perform pg_temp.lim_keep('wake', (pg_temp.clp_newest(pg_temp.lim_dave())).id::text);
	perform pg_temp.base_assert(pg_temp.clp_post(pg_temp.clp_bob(), 'Next') = 'ok', '5: a post behind the run at work');
	perform pg_temp.lim_keep('post', (pg_temp.clp_newest(pg_temp.clp_bob())).id::text);
end $$;

savepoint lim_work;
select pg_temp.lim_keep('second', pg_temp.lim_sign_in('second@example.test')::text) \g /dev/null
savepoint lim_two;
do $$
begin
	perform pg_temp.lim_refuse(pg_temp.lim_one());
	perform pg_temp.base_assert((pg_temp.lim_login(pg_temp.lim_one())).in_use
		and not (pg_temp.lim_login(pg_temp.lim('second')::uuid)).in_use
		and pg_temp.clp_post(pg_temp.clp_bob(), 'New') = 'QRC04', '5: a member''s other login does not step in by itself');
	perform pg_temp.base_assert(not public.qorpera_member_may_pick_claude(pg_temp.clp_company(), pg_temp.clp_owner())
		and public.qorpera_claude_worker_member_problem(pg_temp.clp_company(), pg_temp.lim_run(pg_temp.lim('bob')::jsonb))
			like '%own Claude sign-in%', '5: nor for new Claude Code work');
	perform pg_temp.base_assert(pg_temp.clp_state(format('select pg_temp.lim_as(%L, %L)', pg_temp.clp_owner(),
		format('select public.qorpera_sign_out_claude_login(%L, null)', pg_temp.lim_one()))) = '55000',
		'5: signing out of the one In use names the next');
	perform pg_temp.base_claims('service_role');
	perform pg_temp.lim_as(pg_temp.clp_owner(), format('select public.qorpera_use_claude_login(%L)', pg_temp.lim('second')));
	perform pg_temp.base_assert((pg_temp.lim_login(pg_temp.lim('second')::uuid)).in_use
		and pg_temp.clp_post(pg_temp.clp_bob(), 'New') = 'ok', '5: the member can choose it');
end $$;
set constraints all immediate;
set constraints all deferred;
rollback to savepoint lim_two;
do $$
declare v_binding jsonb := pg_temp.lim('bob')::jsonb; v_review uuid; v jsonb;
begin
	perform public.qorpera_record_action_review(v_binding, jsonb_build_object('callId', 'lim-review', 'tool', 'send_email',
		'effect', 'external', 'argumentSha256', repeat('d', 64), 'action', jsonb_build_object('title', 'Send an email',
			'target', 'bob@acme.test', 'details', jsonb_build_object('subject', 'Moved')), 'decision', 'ask', 'ruleIds', '[]'::jsonb,
		'builtIn', 'none', 'reason', 'Unsure.', 'proposedRule', null, 'reviewerModel', 'gpt-6-luna'));
	select id into strict v_review from public.qorpera_action_reviews where call_id = 'lim-review';
	perform pg_temp.lim_refuse(pg_temp.lim_one());
	update public.qorpera_runner_jobs set lease_expires_at = statement_timestamp() - interval '1 second'
	where run_id = pg_temp.lim_run(v_binding);
	perform pg_temp.lim_sweep();
	perform pg_temp.base_assert(pg_temp.clp_state(format('select pg_temp.lim_as(%L, %L)', pg_temp.clp_owner(),
		format('select public.qorpera_answer_action_review(%L, %L, ''allow_once'', null, null, null)', v_review,
		extensions.gen_random_uuid()))) = 'QRC04', '5: an approval the waiting login would pay for is refused');
	perform pg_temp.base_claims('service_role');
	perform pg_temp.lim_as(pg_temp.clp_owner(), format('select public.qorpera_use_claude_login(%L)', pg_temp.lim('second')));
	v := pg_temp.lim_as(pg_temp.clp_owner(), format('select public.qorpera_answer_action_review(%L, %L, ''allow_once'', null, null, null)',
		v_review, extensions.gen_random_uuid()));
	perform pg_temp.base_materialize();
	perform pg_temp.base_assert((v ->> 'woke')::boolean and pg_temp.lim_pays(pg_temp.lim_passed('5: an approval on another login',
		pg_temp.clp_bob(), pg_temp.lim_run(v_binding))) = pg_temp.lim('second')::uuid, '5: which pays for it: ' || v::text);
end $$;
rollback to savepoint lim_two;
do $$
begin
	perform pg_temp.clp_activate(false);
	perform pg_temp.lim_refuse(pg_temp.lim_one());
	perform pg_temp.base_assert((pg_temp.lim_login(pg_temp.lim_one())).status = 'needs_sign_in'
		and not (pg_temp.lim_login(pg_temp.lim_one())).in_use and (pg_temp.lim_login(pg_temp.lim('second')::uuid)).in_use,
		'5: while no release runs conversations on Claude, it takes over as before');
end $$;
set constraints all immediate;
set constraints all deferred;
rollback to savepoint lim_work;
do $$
declare v_binding jsonb := pg_temp.lim('bob')::jsonb; v_login public.qorpera_claude_logins; v jsonb; v_id uuid;
begin
	perform pg_temp.base_assert(pg_temp.lim_refuse(pg_temp.lim_one()) = 'signed_out', '5: the vault''s second refusal');
	v_login := pg_temp.lim_login(pg_temp.lim_one());
	perform pg_temp.base_assert(v_login.status = 'needs_sign_in' and v_login.encrypted_envelope is null and v_login.key_id is null
		and v_login.envelope_sha256 is null and v_login.in_use, '5: keeps no secret: ' || to_jsonb(v_login)::text);
	perform pg_temp.base_assert(pg_temp.clp_state(format('select public.qorpera_describe_native_tool_authority(%L)', v_binding))
		= '42501', '5: a tool call is refused');
	perform pg_temp.base_assert(pg_temp.lim_open(v_binding) ->> 'error' = '42501', '5: the login opens for no run');
	perform pg_temp.base_assert(pg_temp.clp_post(pg_temp.clp_bob(), 'New') = 'QRC04'
		and not exists (select 1 from public.qorpera_member_claude_payer(pg_temp.clp_company(), pg_temp.clp_owner())),
		'5: a new post is refused');
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_starter_sponsor(pg_temp.clp_company(), pg_temp.clp_owner(),
		pg_temp.clp_bob(), (select sponsor_binding_id from public.qorpera_execution_runs where id = pg_temp.lim_run(v_binding)))),
		'5: and no other account pays');
	v := pg_temp.lim_as(pg_temp.clp_owner(), format('select public.qorpera_list_claude_logins(%L)', pg_temp.clp_company()));
	perform pg_temp.base_assert(v #>> '{logins,0,status}' = 'needs_sign_in' and v #>> '{logins,0,inUse}' = 'true',
		'5: Settings is told: ' || v::text);
	v := pg_temp.lim_as(pg_temp.clp_owner(), format('select public.qorpera_get_session_model(%L)',
		pg_temp.clp_session(pg_temp.clp_bob()))) -> 'claude';
	perform pg_temp.base_assert(v ->> 'state' = 'sign_in' and v -> 'runs' = 'true' and v ->> 'email' = 'owner@example.test',
		'5: and so is the conversation: ' || v::text);

	update public.qorpera_runner_jobs set lease_expires_at = statement_timestamp() - interval '1 second'
	where run_id = pg_temp.lim_run(v_binding);
	update public.qorpera_runner_jobs set queued_at = clock_timestamp() - interval '6 days',
		dispatch_deferred_until = clock_timestamp() - interval '6 days' where run_id = pg_temp.lim('paused')::uuid;
	perform pg_temp.lim_sweep();
	perform pg_temp.base_assert((pg_temp.lim_job(pg_temp.lim_run(v_binding))).status = 'queued'
		and (pg_temp.lim_job(pg_temp.lim('paused')::uuid)).status = 'queued', '5: the runs outlive the sweeps and their day');
	foreach v_id in array array[pg_temp.lim('wake'), pg_temp.lim('post')]::uuid[] loop
		perform pg_temp.base_assert((select status = 'queued' and run_id is null from public.qorpera_wake_occurrences where id = v_id),
			'5: so does waiting work: ' || (select to_jsonb(wake)::text from public.qorpera_wake_occurrences wake where id = v_id));
	end loop;
	perform pg_temp.base_assert((select status from public.qorpera_session_turn_requests
		where id = pg_temp.lim('request')::uuid) = 'queued', '5: and a queued turn');
	perform pg_temp.base_assert(public.qorpera_claim_runner_job_for_orchestrator('92400000-0000-4000-8000-000000000092',
		extensions.gen_random_uuid(), 120) = 'null'::jsonb, '5: but none of it starts');
	v := pg_temp.lim_activity(pg_temp.clp_owner(), pg_temp.lim('paused')::uuid);
	perform pg_temp.base_assert(v -> 'needs_sign_in' = 'true' and v ->> 'paused_for' = 'sign_in_refused' and v -> 'own' = 'true'
		and v -> 'movable' = 'false' and (v ->> 'paused_until')::timestamptz = v_login.needs_sign_in_at + interval '7 days',
		'5: the thread is told what it waits for: ' || v::text);
	perform pg_temp.base_assert(pg_temp.clp_state(format('select public.qorpera_move_claude_login_work(%L, %L)',
		pg_temp.lim_one(), '14580000-0000-4000-8000-0000000000c2')) = '42501', '5: nothing moves to a login of another account');
end $$;
savepoint lim_waiting;
do $$
declare v_run uuid := pg_temp.lim_run(pg_temp.lim('bob')::jsonb); v_new uuid; v_inline boolean;
	v_receipts bigint := (select count(*) from public.qorpera_run_operation_receipts where run_id = v_run and status = 'completed');
	v_events bigint := (select count(*) from public.qorpera_session_events where session_id = pg_temp.clp_session(pg_temp.clp_bob()));
begin
	foreach v_inline in array array[false, true] loop
		begin
			perform pg_temp.lim_inline(v_inline);
			perform pg_temp.clp_pick(pg_temp.clp_bob(), 'gpt-6.2-sol');
			perform pg_temp.base_assert(pg_temp.clp_post(pg_temp.clp_bob(), 'On GPT') = 'ok', '6: a post on GPT');
			if not v_inline then
				perform pg_temp.base_assert(pg_temp.lim_live(pg_temp.clp_bob()) = array[v_run], '6: until it starts nothing ends');
				perform pg_temp.base_assert(public.qorpera_folder_materialize_due() -> 'items' <> '[]'::jsonb, '6: and it is due');
				perform pg_temp.base_materialize();
			end if;
			v_new := pg_temp.lim_passed('6: a post on GPT', pg_temp.clp_bob(), v_run);
			perform pg_temp.base_assert((select model_provider from public.qorpera_execution_runs where id = v_new) = 'openai',
				'6: on GPT');
			perform pg_temp.base_assert(v_receipts > 0 and (select count(*) from public.qorpera_run_operation_receipts
					where run_id = v_run and status = 'completed') = v_receipts
				and (select count(*) from public.qorpera_session_events
					where session_id = pg_temp.clp_session(pg_temp.clp_bob())) > v_events, '6: its receipts and its message stay');
			perform pg_temp.base_assert((select status from public.qorpera_wake_occurrences where id = pg_temp.lim('post')::uuid) = 'queued',
				'6: a post waiting for the same sign-in goes on waiting');
			perform pg_temp.base_assert(pg_temp.lim_recovery(pg_temp.clp_owner(), v_run) @>
				'{"sign_in_refused": false, "claude_login_ended": false}', '6: and the app is told no other reason');
			raise exception 'lim-undo';
		exception when raise_exception then if sqlerrm <> 'lim-undo' then raise; end if;
		end;
	end loop;
end $$;
select pg_temp.lim_inline(false) \g /dev/null
do $$
declare v_run uuid := pg_temp.lim_run(pg_temp.lim('bob')::jsonb);
begin
	perform pg_temp.base_assert(pg_temp.clp_post(pg_temp.clp_bob(), 'On Claude') = 'QRC04', '6: a post on the same login is refused');
	perform pg_temp.base_materialize();
	perform pg_temp.base_assert(pg_temp.lim_live(pg_temp.clp_bob()) = array[v_run], '6: and ends nothing');
end $$;
select pg_temp.clp_pick(pg_temp.clp_bob(), 'gpt-6.2-sol') \g /dev/null
select pg_temp.base_assert(pg_temp.clp_post(pg_temp.clp_bob(), 'On GPT') = 'ok', '6: a post on GPT') \g /dev/null
select pg_temp.lim_sign_in('owner@example.test') \g /dev/null
do $$
declare v_run uuid := pg_temp.lim_run(pg_temp.lim('bob')::jsonb); v_wake public.qorpera_wake_occurrences := pg_temp.clp_newest(pg_temp.clp_bob());
begin
	perform pg_temp.base_assert(pg_temp.clp_state(format('select public.qorpera_end_passed_by_runs(%L, %L, true, %L)', v_wake.session_id,
		v_wake.staff_agent_id, v_wake.sponsor_binding_id)) = '55000', '6: a run its sign-in reached first is not ended');
	perform pg_temp.base_materialize();
	perform pg_temp.base_assert(pg_temp.lim_live(pg_temp.clp_bob()) = array[v_run]
		and (pg_temp.clp_newest(pg_temp.clp_bob())).status = 'queued', '6: it goes on, and the new post waits for it');
end $$;
rollback to savepoint lim_waiting;
select pg_temp.lim_inline(false) \g /dev/null
select pg_temp.lim_keep('second', pg_temp.lim_sign_in('second@example.test')::text) \g /dev/null
do $$
declare v_run uuid := pg_temp.lim_run(pg_temp.lim('bob')::jsonb);
begin
	insert into public.qorpera_claude_member_parallel_caps(member_user_id, cap) values (pg_temp.clp_owner(), 1);
	perform pg_temp.clp_pick(pg_temp.lim_dave(), 'claude-opus-5-5');
	perform pg_temp.clp_post(pg_temp.lim_dave(), 'Takes the slot');
	perform pg_temp.base_materialize();
	perform pg_temp.base_assert(pg_temp.clp_post(pg_temp.clp_bob(), 'On the other account') = 'ok', '6: a post on another Claude login');
	perform pg_temp.base_materialize();
	perform pg_temp.base_assert((pg_temp.clp_newest(pg_temp.clp_bob())).status = 'queued'
		and pg_temp.lim_live(pg_temp.clp_bob()) = array[v_run], '6: that cannot start ends nothing');
	delete from public.qorpera_claude_member_parallel_caps where member_user_id = pg_temp.clp_owner();
	perform pg_temp.base_materialize();
	perform pg_temp.base_assert(pg_temp.lim_pays(pg_temp.lim_passed('6: a post on another Claude login', pg_temp.clp_bob(), v_run))
		= pg_temp.lim('second')::uuid, '6: on that login');
end $$;
rollback to savepoint lim_waiting;
insert into public.qorpera_claude_sign_in_members(user_id) values (pg_temp.lim_other());
select pg_temp.lim_keep('other', pg_temp.lim_sign_in('other@example.test', pg_temp.lim_other())::text) \g /dev/null
do $$
declare v text := pg_temp.clp_post(pg_temp.clp_bob(), 'From another member', pg_temp.lim_other());
begin
	perform pg_temp.base_assert(v = 'ok', '6: another member posts: ' || v);
	perform pg_temp.base_materialize();
	perform pg_temp.base_assert(pg_temp.lim_pays(pg_temp.lim_passed('6: another member''s post', pg_temp.clp_bob(),
		pg_temp.lim_run(pg_temp.lim('bob')::jsonb))) = pg_temp.lim('other')::uuid, '6: on their own login');
end $$;
rollback to savepoint lim_waiting;
do $$
declare v_second uuid := pg_temp.lim_sign_in('second@example.test');
begin
	perform pg_temp.base_assert((pg_temp.lim_login(v_second)).in_use and not (pg_temp.lim_login(pg_temp.lim_one())).in_use
		and (pg_temp.lim_login(pg_temp.lim_one())).status = 'needs_sign_in', '6: signing in to another account puts that one In use');
	perform pg_temp.base_assert(pg_temp.clp_post(pg_temp.clp_bob(), 'New') = 'ok'
		and pg_temp.lim_pays(pg_temp.lim('paused')::uuid) = pg_temp.lim_one(),
		'6: it pays for new messages, and the waiting work stays');
end $$;
set constraints all immediate;
set constraints all deferred;
rollback to savepoint lim_waiting;
select pg_temp.lim_keep('second', pg_temp.lim_sign_in('second@example.test')::text) \g /dev/null
do $$
declare v_wake public.qorpera_wake_occurrences; v_other uuid := extensions.gen_random_uuid();
begin
	perform pg_temp.base_assert(public.qorpera_claude_worker_active_count(pg_temp.clp_owner()) = 0
		and public.qorpera_claude_run_holds(pg_temp.clp_owner(), pg_temp.lim_one()) >= 2,
		'6: work that waits for a sign-in takes none of the member''s slots');
	insert into public.qorpera_claude_member_parallel_caps(member_user_id, cap) values (pg_temp.clp_owner(), 1);
	perform pg_temp.clp_pick(pg_temp.lim_dave(), 'claude-opus-5-5');
	perform pg_temp.base_assert(pg_temp.clp_post(pg_temp.lim_dave(), 'On the other account') = 'ok', '6: a post on it');
	perform pg_temp.base_materialize();
	v_wake := pg_temp.clp_newest(pg_temp.lim_dave());
	perform pg_temp.base_assert(pg_temp.lim_pays((pg_temp.clp_run(v_wake.id)).id) = pg_temp.lim('second')::uuid,
		'6: starts within a cap of one: ' || to_jsonb(v_wake)::text);
	perform pg_temp.c4_end_job((pg_temp.clp_run(v_wake.id)).id, 'cancelled');
	perform pg_temp.base_assert(public.qorpera_claude_worker_lease_take(pg_temp.c4_worker('14620000-0000-4000-8000-0000000000d1'),
		v_other), '6: so does a worker');
	perform pg_temp.base_assert(exists (select 1 from public.qorpera_claude_worker_leases where wake_id = v_other and slot = 2)
		and public.qorpera_claude_worker_lease_live(pg_temp.c4_lease()), '6: beside the lease that waits');
	delete from public.qorpera_claude_worker_leases where wake_id = v_other;
end $$;
select pg_temp.lim_sign_in('owner@example.test') \g /dev/null
do $$
declare v_wake public.qorpera_wake_occurrences;
begin
	perform pg_temp.base_assert(public.qorpera_claude_worker_active_count(pg_temp.clp_owner()) > 1,
		'6: back after the sign-in, the waiting work counts again, past the cap');
	perform pg_temp.base_assert(pg_temp.clp_post(pg_temp.lim_dave(), 'One more') = 'ok', '6: a new post');
	v_wake := pg_temp.clp_newest(pg_temp.lim_dave());
	perform pg_temp.base_materialize();
	select * into v_wake from public.qorpera_wake_occurrences where id = v_wake.id;
	perform pg_temp.base_assert(v_wake.status = 'queued' and v_wake.run_id is null, '6: waits for a slot: ' || to_jsonb(v_wake)::text);
	perform pg_temp.lim_ready(pg_temp.lim('paused')::uuid);
	perform pg_temp.base_assert(pg_temp.lim_pays(pg_temp.lim_run(pg_temp.base_start(null)))
		= public.qorpera_claude_login_now(pg_temp.lim_one())
		and pg_temp.lim_pays(pg_temp.lim_run(pg_temp.base_start(null))) = public.qorpera_claude_login_now(pg_temp.lim_one()),
		'6: while the work that waited goes on');
end $$;
rollback to savepoint lim_waiting;
select pg_temp.lim_keep('second', pg_temp.lim_sign_in('second@example.test')::text) \g /dev/null
do $$
begin
	update public.qorpera_claude_logins set needs_sign_in_at = clock_timestamp() - interval '7 days 1 minute' where id = pg_temp.lim_one();
	perform pg_temp.lim_sweep();
	perform pg_temp.base_assert((pg_temp.lim_login(pg_temp.lim_one())).status = 'revoked'
		and (pg_temp.lim_login(pg_temp.lim('second')::uuid)).in_use, '6: after its 7 days the other one takes over');
end $$;
set constraints all immediate;
set constraints all deferred;
rollback to savepoint lim_waiting;

do $$
declare v_run uuid := pg_temp.lim('paused')::uuid; v jsonb;
begin
	update public.qorpera_claude_logins set needs_sign_in_at = clock_timestamp() - interval '6 days 23 hours' where id = pg_temp.lim_one();
	perform pg_temp.lim_sweep();
	perform pg_temp.base_assert((pg_temp.lim_job(v_run)).status = 'queued', '6: it waits nearly 7 days');
	update public.qorpera_claude_logins set needs_sign_in_at = clock_timestamp() - interval '7 days 1 minute' where id = pg_temp.lim_one();
	perform pg_temp.lim_sweep();
	perform pg_temp.base_assert((pg_temp.lim_login(pg_temp.lim_one())).status = 'revoked'
		and (pg_temp.lim_job(v_run)).status = 'failed'
		and (pg_temp.lim_job(v_run)).last_error like '%within 7 days%[code=CLAUDE_SIGN_IN_EXPIRED]%',
		'6: and then ends, saying why: ' || to_jsonb(pg_temp.lim_job(v_run))::text);
	perform pg_temp.base_assert((select bool_and(status = 'cancelled' and blocked_reason like '%within 7 days%')
			from public.qorpera_wake_occurrences where id in (pg_temp.lim('wake')::uuid, pg_temp.lim('post')::uuid))
		and (select status = 'failed' and failure_reason like '%within 7 days%' from public.qorpera_session_turn_requests
			where id = pg_temp.lim('request')::uuid)
		and exists (select 1 from public.qorpera_session_inputs input join public.qorpera_session_turn_requests request
			on request.input_id = input.id where request.id = pg_temp.lim('request')::uuid
				and input.failure_reason like '%within 7 days%'), '6: with everything that waited');
	v := pg_temp.lim_recovery(pg_temp.clp_owner(), v_run);
	perform pg_temp.base_assert(v -> 'claude_login_ended' = 'true' and v ->> 'provider' = 'anthropic', '6: its login ended: ' || v::text);
end $$;
rollback to savepoint lim_waiting;
do $$
declare v_run uuid := pg_temp.lim('paused')::uuid;
begin
	perform pg_temp.lim_as(pg_temp.clp_owner(), format('select public.qorpera_sign_out_claude_login(%L)', pg_temp.lim_one()));
	perform pg_temp.base_assert((pg_temp.lim_login(pg_temp.lim_one())).status = 'revoked' and (pg_temp.lim_job(v_run)).status = 'failed'
		and pg_temp.lim_recovery(pg_temp.clp_owner(), v_run) -> 'claude_login_ended' = 'true',
		'6: the member''s own sign-out ends it at once');
end $$;
select pg_temp.lim_sign_in('owner@example.test') \g /dev/null
select pg_temp.base_assert(public.qorpera_claude_worker_login_now(pg_temp.c4_worker('14620000-0000-4000-8000-0000000000d1'))
	= pg_temp.lim_one(), '6: for good: a later sign-in takes nothing over from it') \g /dev/null
rollback to savepoint lim_waiting;

select pg_temp.lim_keep('new', pg_temp.lim_sign_in('  Owner@Example.TEST ')::text) \g /dev/null
do $$
declare v_paused uuid := pg_temp.lim('paused')::uuid; v_id uuid; v_next jsonb; v_pass jsonb;
begin
	perform pg_temp.lim_moved('7');
	perform pg_temp.lim_sweep();
	perform pg_temp.base_assert((pg_temp.lim_job(v_paused)).status = 'queued', '7: a run that waited longer than a day is kept');
	perform pg_temp.base_assert((select run_id is not null from public.qorpera_wake_occurrences where id = pg_temp.lim('wake')::uuid),
		'7: waiting work starts');
	perform pg_temp.c4_end_job(job.run_id, 'cancelled') from public.qorpera_runner_jobs as job
	where job.status = 'queued' and job.run_id <> v_paused;
	v_next := pg_temp.lim_start(v_paused);
	perform pg_temp.base_assert(pg_temp.lim_open(v_next) ->> 'claudeLoginId' = pg_temp.lim('new'), '7: the paused run opens the new login');
	perform pg_temp.c4_end_job(v_paused, 'cancelled');
	v_pass := pg_temp.base_materialize();
	perform pg_temp.base_assert((select status from public.qorpera_session_turn_requests where id = pg_temp.lim('request')::uuid)
		= 'materialized' and (select run_id is not null from public.qorpera_wake_occurrences where id = pg_temp.lim('post')::uuid),
		'7: the queued turn and the post start: ' || v_pass::text);
	perform pg_temp.base_assert(pg_temp.lim_pays((select run_id from public.qorpera_wake_occurrences
		where id = pg_temp.lim('post')::uuid)) = pg_temp.lim('new')::uuid, '7: on the new login');
end $$;
rollback to savepoint lim_work;

select pg_temp.lim_fail(pg_temp.lim('alice')::jsonb, 'usage_limit', clock_timestamp() + interval '3 hours') \g /dev/null
select pg_temp.lim_keep('new', pg_temp.lim_sign_in('owner@example.test')::text) \g /dev/null
do $$
declare v_binding jsonb := pg_temp.lim('bob')::jsonb; v jsonb; v_alice jsonb := pg_temp.lim('alice')::jsonb;
begin
	perform pg_temp.lim_moved('8');
	perform pg_temp.base_assert(pg_temp.clp_state(format('select public.qorpera_describe_native_tool_authority(%L)', v_binding)) = 'ok',
		'8: a run at work goes on');
	v := pg_temp.lim_open(v_binding, 7);
	perform pg_temp.base_assert(v ->> 'state' = 'current' and (v ->> 'version')::bigint = 7 and not v ? 'encryptedEnvelopeBase64',
		'8: and is never handed the new login''s files: ' || v::text);
	perform pg_temp.base_assert(public.qorpera_sponsor_waits_for_usage_limit(run.sponsor_binding_id, run.sponsor_version),
		'8: the plan''s limit stays') from public.qorpera_execution_runs as run where run.id = pg_temp.lim_run(v_binding);
	perform pg_temp.base_assert(pg_temp.lim_fail(v_binding, 'sign_in_refused') = 'failed', '8: one with an effect ends as before');
end $$;
rollback to savepoint lim_work;

create function pg_temp.lim_stays(p_step text) returns void language plpgsql as $$
begin
	perform pg_temp.base_assert(pg_temp.lim_pays(pg_temp.lim('paused')::uuid) = pg_temp.lim_one()
		and (pg_temp.c4_worker('14620000-0000-4000-8000-0000000000d1')).claude_login_id = pg_temp.lim_one()
		and (pg_temp.c4_lease()).claude_login_id = pg_temp.lim_one()
		and (select count(*) from public.qorpera_claude_login_links) = 1, '9: nothing moves to ' || p_step);
end $$;
savepoint lim_still;
select pg_temp.lim_sign_in('second@example.test') \g /dev/null
do $$
begin
	perform pg_temp.lim_stays('another email');
	perform pg_temp.base_assert((pg_temp.lim_login(pg_temp.lim_one())).status = 'active', '9: and the first login stays');
end $$;
rollback to savepoint lim_still;
select pg_temp.lim_sign_in(null) \g /dev/null
select pg_temp.lim_stays('a login without an email') \g /dev/null
rollback to savepoint lim_still;
insert into public.qorpera_claude_sign_in_members(user_id) values (pg_temp.lim_other());
select pg_temp.lim_sign_in('owner@example.test', pg_temp.lim_other()) \g /dev/null
do $$
begin
	perform pg_temp.lim_stays('another member with the same email');
	perform pg_temp.base_assert((pg_temp.lim_login(pg_temp.lim_one())).status = 'active', '9: whose sign-in ends nothing of it');
end $$;
rollback to savepoint lim_still;
select pg_temp.lim_refuse(pg_temp.lim_one()) \g /dev/null
select pg_temp.lim_sign_in(null) \g /dev/null
do $$
begin
	perform pg_temp.lim_stays('a login without an email');
	perform pg_temp.base_assert((pg_temp.lim_login(pg_temp.lim_one())).status = 'needs_sign_in', '9: which keeps waiting');
end $$;
rollback to savepoint lim_still;
insert into public.qorpera_cloud_secret_broker_principals(id, service_origin, key_id, capability_sha256,
	registers_companies_created_after)
values ('14620000-0000-4000-8000-000000000050', 'https://vault2.qorpera.test', 'vault-root-2', repeat('9', 64), '2099-01-01 00:00:00+00');
update public.qorpera_claude_logins set principal_id = '14620000-0000-4000-8000-000000000050' where id = pg_temp.lim_one();
select pg_temp.lim_sign_in('owner@example.test') \g /dev/null
select pg_temp.lim_stays('a login another vault keeps') \g /dev/null
rollback to savepoint lim_still;

do $$
declare v_worker public.qorpera_runtime_workers; v_run uuid; v_binding jsonb;
	v_folder text := 'QorperaOS/agents/alice/todos/onboarding/lim'; v jsonb;
begin
	perform pg_temp.base_materialize();
	v_worker := pg_temp.c4_worker('14620000-0000-4000-8000-0000000000d1');
	select run_id into v_run from public.qorpera_wake_occurrences where id = v_worker.occurrence_id;
	perform pg_temp.c4_end_job(job.run_id, 'cancelled') from public.qorpera_runner_jobs as job
	where job.status = 'queued' and job.run_id <> v_run;
	v_binding := pg_temp.lim_start(v_run);
	v := pg_temp.c4_results(v_binding, 'lim-report', v_folder);
	perform pg_temp.base_assert(v -> 'units' -> 0 ->> 'outcome' = 'saved', '10: the worker reports: ' || v::text);
	perform pg_temp.c4_end_job(v_run, 'completed');
	v := pg_temp.c4_dispatch(pg_temp.lim('alice')::jsonb, 'lim-dispatch-2', v_folder || '-2',
		pg_temp.c4_brief('14620000-0000-4000-8000-0000000000d2'));
	perform pg_temp.base_assert(v -> 'units' -> 0 ->> 'outcome' = 'saved', '10: another worker: ' || v::text);
	perform pg_temp.c4_end_job(pg_temp.lim_run(pg_temp.lim('alice')::jsonb), 'failed');
end $$;
savepoint lim_reports;
do $$
declare v jsonb; v_parent public.qorpera_execution_runs;
begin
	perform pg_temp.lim_refuse(pg_temp.lim_one());
	v := pg_temp.c4_drain();
	perform pg_temp.base_assert((pg_temp.c4_worker('14620000-0000-4000-8000-0000000000d1')).completion_state = 'waiting'
		and (pg_temp.c4_worker('14620000-0000-4000-8000-0000000000d2')).state = 'active'
		and (pg_temp.c4_worker('14620000-0000-4000-8000-0000000000d2')).occurrence_id is null,
		'10: a report, and a worker not yet started, wait for a new sign-in: ' || v::text);
	select * into v_parent from public.qorpera_execution_runs where id = pg_temp.lim_run(pg_temp.lim('alice')::jsonb);
	perform pg_temp.base_assert(public.qorpera_folder_parent_continuation(v_parent.id, 'machine-event') = 'pending',
		'10: so does what its machine reports');
end $$;
select pg_temp.lim_keep('new', pg_temp.lim_sign_in('owner@example.test')::text) \g /dev/null
do $$
declare v_late public.qorpera_runtime_workers; v_coding public.qorpera_runtime_workers;
begin
	update public.qorpera_runtime_workers set claude_login_id = pg_temp.lim_one() where id = '14620000-0000-4000-8000-0000000000d2'
	returning * into v_late;
	perform pg_temp.base_assert(public.qorpera_claude_worker_login_now(v_late) = pg_temp.lim('new')::uuid
		and public.qorpera_coding_session_login_state(v_late) is distinct from 'removed',
		'10: a worker saved with the old login after the sign-in follows the login that pays');
	v_coding := jsonb_populate_record(v_late, jsonb_build_object('species', 'coding', 'owner_sponsor_binding_id',
		current_setting('qorpera_test.base_sponsor')::jsonb ->> 'binding_id'));
	perform pg_temp.base_assert(public.qorpera_claude_worker_login_now(v_coding) = pg_temp.lim('new')::uuid
		and public.qorpera_claude_worker_login_now(jsonb_populate_record(v_late, jsonb_build_object('steering_run_id',
			pg_temp.lim_run(pg_temp.lim('plain')::jsonb)))) = pg_temp.lim('new')::uuid,
		'10: one that ChatGPT pays for follows its account');
end $$;
select pg_temp.lim_sign_in('owner@example.test') \g /dev/null
select pg_temp.base_assert(public.qorpera_claude_login_now(pg_temp.lim_one()) not in (pg_temp.lim_one(), pg_temp.lim('new')::uuid)
	and (pg_temp.lim_login(public.qorpera_claude_login_now(pg_temp.lim_one()))).status = 'active',
	'10: through every sign-in since') \g /dev/null
select pg_temp.lim_keep('new', public.qorpera_claude_login_now(pg_temp.lim_one())::text) \g /dev/null
do $$
declare v jsonb := pg_temp.c4_drain();
begin
	perform pg_temp.base_assert(exists (select 1 from public.qorpera_claude_worker_leases as lease
		where lease.worker_id = '14620000-0000-4000-8000-0000000000d2' and lease.claude_login_id = pg_temp.lim('new')::uuid),
		'10: and its lease names it when it starts: ' || v::text);
	perform pg_temp.base_assert((pg_temp.c4_worker('14620000-0000-4000-8000-0000000000d1')).completion_state = 'delivered'
		and (pg_temp.c4_worker('14620000-0000-4000-8000-0000000000d2')).occurrence_id is not null
		and (pg_temp.c4_worker('14620000-0000-4000-8000-0000000000d2')).claude_login_id = pg_temp.lim('new')::uuid,
		'10: and go on after it, on the new login: ' || v::text);
end $$;
rollback to savepoint lim_reports;
do $$
declare v_worker public.qorpera_runtime_workers := pg_temp.c4_worker('14620000-0000-4000-8000-0000000000d1');
	v_wake public.qorpera_wake_occurrences; v jsonb;
begin
	v := pg_temp.c4_drain();
	select * into v_wake from public.qorpera_wake_occurrences where source_kind = 'worker-completion' and source_id = v_worker.id;
	perform pg_temp.base_assert(v_wake.status = 'queued', '10: its report wakes the agent: ' || v::text || to_jsonb(pg_temp.c4_worker(v_worker.id))::text);
	perform pg_temp.base_materialize();
	perform pg_temp.lim_keep('report', (pg_temp.clp_run(v_wake.id)).id::text);
	perform pg_temp.c4_end_job(job.run_id, 'cancelled') from public.qorpera_runner_jobs as job
	where job.status = 'queued' and job.run_id <> pg_temp.lim('report')::uuid;
end $$;
do $$
declare v_run uuid := pg_temp.lim('report')::uuid; v_binding jsonb := pg_temp.lim_start(v_run);
begin
	perform pg_temp.base_assert(pg_temp.lim_pays(v_run) = pg_temp.lim_one()
		and pg_temp.lim_fail(v_binding, 'usage_limit', clock_timestamp() + interval '3 hours') = 'queued',
		'10: the report pauses at the limit');
end $$;
select pg_temp.lim_read(pg_temp.lim_one(), pg_temp.lim_usage(12)) \g /dev/null
do $$
declare v_run uuid := pg_temp.lim('report')::uuid; v_binding jsonb := pg_temp.lim_start(v_run);
begin
	perform pg_temp.base_assert(pg_temp.lim_open(v_binding) ->> 'claudeLoginId' = pg_temp.lim_one()::text
		and pg_temp.lim_fail(v_binding, 'sign_in_refused') = 'queued', '10: goes on with the same login, and waits at a refused sign-in');
end $$;

rollback to savepoint lim_limit;

do $$
declare v_binding jsonb := pg_temp.lim('bob')::jsonb; v_wake uuid := extensions.gen_random_uuid(); v jsonb;
	v_at timestamptz := statement_timestamp() - interval '5 minutes'; v_cursor public.qorpera_cloud_routine_schedule_cursors;
	v_parse jsonb := jsonb_build_object('kind', 'routine', 'id', '14620000-0000-4000-8000-0000000000e1', 'title', 'Tick',
		'status', 'active', 'trigger', jsonb_build_object('when', 'every', 'minutes', 60, 'starts', null), 'timezone', null,
		'ends', null, 'runs', null, 'quiet', null, 'effort', 'medium', 'reply', 'optional', 'conclusion', null,
		'instructions', 'Look at the numbers.');
begin
	perform pg_temp.base_commit(pg_temp.base_owner(), 'lim-routine', jsonb_build_array(pg_temp.base_write(
		'QorperaOS/agents/bob/routines/tick.md', 'routine', E'---\n' || v_parse::text || E'\n---\n', v_parse)));
	perform pg_temp.lim_refuse(pg_temp.lim_one());
	perform pg_temp.base_assert(pg_temp.lim_fail(v_binding) = 'queued', '11: a run waits for a sign-in');
	select due.* into strict v_cursor from public.qorpera_cloud_routine_schedule_cursors as due
	where due.routine_id = '14620000-0000-4000-8000-0000000000e1';
	v := public.qorpera_enqueue_routine_wake(v_cursor.routine_id, v_cursor.routine_version, v_wake, 'lim-tick', v_cursor.trigger_id,
		v_at, v_cursor.last_scheduled_for, v_at + interval '1 hour', '{}');
	perform pg_temp.base_assert(v ->> 'status' = 'queued', '11: a routine is due: ' || v::text);
	perform pg_temp.lim_behind('11: a routine', v_wake, pg_temp.clp_bob(), pg_temp.lim_run(v_binding));
end $$;
rollback to savepoint lim_limit;
do $$
declare v_alice constant uuid := '92400000-0000-4000-8000-000000000030'; v_gpt jsonb := pg_temp.c4_alice(); v_binding jsonb;
	v_folder constant text := 'QorperaOS/agents/alice/todos/onboarding/lim-gpt'; v_worker public.qorpera_runtime_workers; v jsonb;
begin
	v := pg_temp.c4_dispatch(v_gpt, 'lim-gpt-dispatch', v_folder, pg_temp.c4_brief('14620000-0000-4000-8000-0000000000d3', 'codex'));
	perform pg_temp.base_assert(v -> 'units' -> 0 ->> 'outcome' = 'saved', '11: a worker of a GPT conversation: ' || v::text);
	perform pg_temp.c4_drain();
	perform pg_temp.base_materialize();
	v_binding := pg_temp.lim_full(pg_temp.base_start((select run_id from public.qorpera_wake_occurrences
		where id = (pg_temp.c4_worker('14620000-0000-4000-8000-0000000000d3')).occurrence_id)));
	perform pg_temp.c4_results(v_binding, 'lim-gpt-report', v_folder);
	perform pg_temp.c4_end_job(pg_temp.lim_run(v_binding), 'completed');
	perform pg_temp.c4_end_job(pg_temp.lim_run(v_gpt), 'failed');
	perform pg_temp.clp_pick(v_alice, 'claude-opus-5-5');
	perform pg_temp.base_assert(pg_temp.clp_post(v_alice, 'On Claude') = 'ok', '11: then a post on Claude');
	perform pg_temp.base_materialize();
	v_binding := pg_temp.lim_start((pg_temp.clp_run((pg_temp.clp_newest(v_alice)).id)).id);
	perform pg_temp.lim_refuse(pg_temp.lim_one());
	perform pg_temp.base_assert(pg_temp.lim_fail(v_binding) = 'queued', '11: waits for a sign-in');
	perform pg_temp.c4_drain();
	v_worker := pg_temp.c4_worker('14620000-0000-4000-8000-0000000000d3');
	perform pg_temp.base_assert(v_worker.completion_state = 'delivered', '11: and the worker reports: ' || to_jsonb(v_worker)::text);
	perform pg_temp.lim_behind('11: a worker''s report', v_worker.completion_occurrence_id, v_alice, pg_temp.lim_run(v_binding));
end $$;
rollback to savepoint lim_limit;
do $$
declare v_plain uuid := pg_temp.lim_run(pg_temp.lim('plain')::jsonb); v_binding jsonb;
	v_gpt uuid := (current_setting('qorpera_test.base_sponsor')::jsonb ->> 'binding_id')::uuid;
begin
	perform pg_temp.c4_end_job(v_plain, 'failed');
	perform pg_temp.clp_pick(pg_temp.lim_carol(), 'claude-opus-5-5');
	perform pg_temp.clp_post(pg_temp.lim_carol(), 'On Claude');
	perform pg_temp.base_materialize();
	v_binding := pg_temp.lim_start((pg_temp.clp_run((pg_temp.clp_newest(pg_temp.lim_carol())).id)).id);
	perform pg_temp.lim_refuse(pg_temp.lim_one());
	perform pg_temp.base_assert(pg_temp.lim_fail(v_binding) = 'queued', '11: a run waits');
	perform pg_temp.clp_pick(pg_temp.lim_carol(), 'gpt-6.2-sol');
	perform pg_temp.lim_as(pg_temp.clp_owner(), format('select public.qorpera_retry_room_delivery(%L, %L, 1)', v_plain, v_gpt));
	perform pg_temp.base_materialize();
	perform pg_temp.lim_passed('11: a retry the member pressed', pg_temp.lim_carol(), pg_temp.lim_run(v_binding));
end $$;
rollback to savepoint lim_limit;
do $$
declare v_request public.qorpera_session_turn_requests; v_run uuid; v jsonb;
begin
	perform pg_temp.c4_end_job(pg_temp.lim_run(pg_temp.lim('plain')::jsonb), 'cancelled');
	perform pg_temp.clp_pick(pg_temp.lim_carol(), 'claude-opus-5-5');
	v := pg_temp.lim_as(pg_temp.clp_owner(), format('select public.qorpera_start_agent_first_run(
		''92400000-0000-4000-8000-000000000020'', %L)', pg_temp.lim_carol()));
	select * into strict v_request from public.qorpera_session_turn_requests where id = (v ->> 'turnRequestId')::uuid;
	perform pg_temp.base_assert(not public.qorpera_work_in_person(v_request), '11: a first run is no message of a member');
	perform pg_temp.base_materialize();
	select run_id into strict v_run from public.qorpera_session_turn_requests where id = v_request.id;
	perform pg_temp.c4_end_job(v_run, 'failed');
	perform pg_temp.lim_as(pg_temp.clp_owner(), format('select public.qorpera_resolve_failed_execution_run(%L, ''retry'')', v_run));
	select * into strict v_request from public.qorpera_session_turn_requests where retry_of_request_id = v_request.id;
	perform pg_temp.base_assert(public.qorpera_work_in_person(v_request)
		and not public.qorpera_work_in_person(jsonb_populate_record(v_request, jsonb_build_object('id', extensions.gen_random_uuid()))),
		'11: a retry is one only when a member pressed it');
end $$;

set constraints all immediate;
rollback;
