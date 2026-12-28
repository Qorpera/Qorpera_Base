-- @fixture 856_folder_company_creation.test.sql until "-- 4. No usable login"

create function pg_temp.rprr_assert(p_condition boolean, p_message text)
returns void language plpgsql as $$
begin
	if not coalesce(p_condition, false) then
		raise exception 'routine_pauses_on_refused_runs: %', p_message;
	end if;
end $$;

create function pg_temp.rprr_run(p_auto uuid, p_status text, p_error text, p_signal text default null)
returns uuid language plpgsql as $$
declare
	v_trigger jsonb;
	v_wake public.qorpera_wake_occurrences%rowtype;
	v_run_id uuid := extensions.gen_random_uuid();
	v_job_id uuid := extensions.gen_random_uuid();
	v_connection record;
begin
	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	v_trigger := public.qorpera_surface_trigger_automation(p_auto);
	reset role;
	perform pg_temp.rprr_assert(v_trigger ->> 'status' = 'started', 'the scheduled agent starts: ' || v_trigger::text);
	select * into strict v_wake from public.qorpera_wake_occurrences where id = (v_trigger ->> 'wakeId')::uuid;
	set local session_replication_role = replica;
	insert into public.qorpera_runner_jobs(
		id, profile_id, environment_id, substrate_version_id, client_job_id, required_capability,
		job_type, payload, created_by_user_id, status, runner_id, client_lease_id,
		lease_token_sha256, lease_expires_at, run_id
	)
	values (
		v_job_id, v_wake.profile_id, v_wake.environment_id, null, extensions.gen_random_uuid(),
		'agent_turn', 'agent_turn', '{}'::jsonb, v_wake.requested_by_user_id, 'leased', extensions.gen_random_uuid(),
		extensions.gen_random_uuid(), repeat('a', 64), clock_timestamp() + interval '5 minutes', v_run_id
	);
	insert into public.qorpera_execution_runs(
		id, profile_id, environment_id, source_kind, source_id, job_id, substrate_version_id,
		company_snapshot_id, staff_agent_id, staff_version, sponsor_binding_id, sponsor_version,
		required_capability, job_type, payload_sha256, transcript_start_sequence,
		created_by_user_id, requested_by_user_id, model_provider, model_id, model_selection,
		audience_kind, runtime_bundle_id, runtime_bundle_sha256, session_id, input_ids
	)
	values (
		v_run_id, v_wake.profile_id, v_wake.environment_id, 'wake', v_wake.id, v_job_id, extensions.gen_random_uuid(),
		extensions.gen_random_uuid(), v_wake.staff_agent_id, 1, v_wake.sponsor_binding_id, v_wake.sponsor_version,
		'agent_turn', 'agent_turn', repeat('c', 64), 0, v_wake.requested_by_user_id, v_wake.requested_by_user_id,
		'openai', 'gpt-test', 'provider_default', 'company', extensions.gen_random_uuid(), repeat('b', 64),
		v_wake.session_id, '{}'::uuid[]
	);
	if p_signal is not null then
		select sponsor.provider_connection_id, sponsor.provider_connection_version into strict v_connection
		from public.qorpera_execution_sponsor_versions sponsor
		where sponsor.binding_id = v_wake.sponsor_binding_id and sponsor.version = v_wake.sponsor_version;
		insert into public.qorpera_provider_connection_usage_signals(
			id, profile_id, run_id, job_id, sponsor_binding_id, sponsor_version, provider_connection_id,
			provider_connection_version, provider, signal_kind, source, observed_at, assignment_id
		)
		values (
			extensions.gen_random_uuid(), v_wake.profile_id, v_run_id, v_job_id, v_wake.sponsor_binding_id,
			v_wake.sponsor_version, v_connection.provider_connection_id, v_connection.provider_connection_version,
			'openai', p_signal, 'native_adapter', clock_timestamp(), extensions.gen_random_uuid()
		);
	end if;
	update public.qorpera_wake_occurrences set status = 'materialized', run_id = v_run_id where id = v_wake.id;
	set local session_replication_role = origin;
	update public.qorpera_runner_jobs
	set status = case when p_status = 'requires_review' then 'failed' else p_status end, last_error = p_error,
		result = case when p_status = 'completed' then '{}'::jsonb end,
		finished_at = case when p_status <> 'cancelled' then clock_timestamp() end,
		cancelled_at = case when p_status = 'cancelled' then clock_timestamp() end,
		cancelled_by_user_id = case when p_status = 'cancelled' then created_by_user_id end,
		runner_id = null, client_lease_id = null, lease_token_sha256 = null, lease_expires_at = null
	where id = v_job_id;
	perform pg_temp.rprr_assert((select status = case when p_status = 'requires_review' then 'failed' else p_status end
		from public.qorpera_wake_occurrences where id = v_wake.id), 'the end of the job ends its wake');
	if p_status = 'requires_review' then
		update public.qorpera_wake_occurrences
		set status = p_status, blocked_reason = 'Native execution outcome requires review', finished_at = clock_timestamp()
		where run_id = v_run_id and status = 'failed';
	end if;
	return v_wake.routine_id;
end $$;

do $$
declare
	v_claim jsonb := current_setting('qorpera_test.claim')::jsonb;
	v_anna constant uuid := '85600000-0000-4000-8000-000000000001';
	v_company uuid := (v_claim ->> 'profileId')::uuid;
	c_refused constant text := 'Native provider bridge request failed (422) [code=NATIVE_CODEX_TURN_COMPLETION:PROVIDER_FAILED]';
	v_auto uuid;
	v_routine uuid;
	v_row public.qorpera_cloud_routines%rowtype;
	v_agent public.qorpera_surface_automations%rowtype;
	v_notice public.qorpera_member_notifications%rowtype;
begin
	update public.qorpera_surface_settings set enabled = true, updated_at = clock_timestamp() where singleton = true;
	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	perform public.qorpera_service_bootstrap_company_surfaces(v_company, v_anna);
	reset role;
	select id into strict v_auto from public.qorpera_surface_automations
	where profile_id = v_company and key = 'cofounder-pulse';

	for i in 1..4 loop
		v_routine := pg_temp.rprr_run(v_auto, 'requires_review', c_refused);
	end loop;
	select * into strict v_row from public.qorpera_cloud_routines where id = v_routine;
	perform pg_temp.rprr_assert(v_row.status = 'active' and v_row.provider_refusals = 4
		and v_row.provider_refused_since is not null, 'a burst within a day leaves the routine active');

	perform pg_temp.rprr_run(v_auto, 'completed', null);
	select * into strict v_row from public.qorpera_cloud_routines where id = v_routine;
	perform pg_temp.rprr_assert(v_row.provider_refusals = 0 and v_row.provider_refused_since is null,
		'a completed run forgets the refusals');

	perform pg_temp.rprr_run(v_auto, 'requires_review', c_refused, 'provider_outage');
	perform pg_temp.rprr_run(v_auto, 'requires_review', c_refused, 'rate_limited');
	perform pg_temp.rprr_run(v_auto, 'requires_review', c_refused, 'usage_limit');
	perform pg_temp.rprr_run(v_auto, 'requires_review', 'Runner lease expired');
	select * into strict v_row from public.qorpera_cloud_routines where id = v_routine;
	perform pg_temp.rprr_assert(v_row.provider_refusals = 0, 'limits, outages and other failures do not count');

	perform pg_temp.rprr_run(v_auto, 'requires_review', c_refused);
	perform pg_temp.rprr_run(v_auto, 'cancelled', c_refused);
	select * into strict v_row from public.qorpera_cloud_routines where id = v_routine;
	perform pg_temp.rprr_assert(v_row.provider_refusals = 1, 'a cancelled run neither counts nor forgets');
	update public.qorpera_cloud_routines set provider_refusals = 2,
		provider_refused_since = clock_timestamp() - interval '2 days',
		provider_refused_connection_id = extensions.gen_random_uuid()
	where id = v_routine;
	perform pg_temp.rprr_run(v_auto, 'requires_review', c_refused);
	select * into strict v_row from public.qorpera_cloud_routines where id = v_routine;
	perform pg_temp.rprr_assert(v_row.status = 'active' and v_row.provider_refusals = 1
		and v_row.provider_refused_since > clock_timestamp() - interval '1 hour', 'another login starts its own count');
	perform pg_temp.rprr_run(v_auto, 'completed', null);

	perform pg_temp.rprr_run(v_auto, 'requires_review', c_refused);
	perform pg_temp.rprr_run(v_auto, 'requires_review', c_refused);
	update public.qorpera_cloud_routines set provider_refused_since = clock_timestamp() - interval '25 hours'
	where id = v_routine;
	perform pg_temp.rprr_run(v_auto, 'requires_review', c_refused, 'sign_in_refused');
	select * into strict v_row from public.qorpera_cloud_routines where id = v_routine;
	select * into strict v_agent from public.qorpera_surface_automations where id = v_auto;
	perform pg_temp.rprr_assert(v_row.status = 'paused' and v_row.pause_reason = 'provider_refused',
		'three refused runs over a day pause the routine');
	perform pg_temp.rprr_assert(not v_agent.enabled and v_agent.status = 'needs_attention' and v_agent.next_run_at is null,
		'the scheduled agent is switched off with it');
	select * into strict v_notice from public.qorpera_member_notifications
	where profile_id = v_company and kind = 'routine_needs_model_account' and dedupe_key = 'routine:' || v_routine::text;
	perform pg_temp.rprr_assert(v_notice.user_id = v_anna and (v_notice.subject ->> 'refused')::boolean and v_notice.subject ->> 'refusal' = 'chatgpt'
		and v_notice.subject ->> 'title' <> '' and v_notice.subject ? 'staffAgentId', 'the member who pays is told');

	perform set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_anna)::text, true);
	set local role authenticated;
	perform public.qorpera_toggle_automation(v_auto, false);
	reset role;
	perform pg_temp.rprr_assert((select acknowledged_at is not null from public.qorpera_member_notifications
		where id = v_notice.id), 'a member who switches the agent off closes the notice');
	set local role authenticated;
	perform public.qorpera_toggle_automation(v_auto, true);
	reset role;
	select * into strict v_row from public.qorpera_cloud_routines where id = v_routine;
	perform pg_temp.rprr_assert(v_row.status = 'active' and v_row.provider_refusals = 0
		and v_row.provider_refused_since is null, 'a resumed routine starts from zero');

	perform pg_temp.rprr_run(v_auto, 'requires_review', c_refused);
	perform pg_temp.rprr_run(v_auto, 'requires_review', c_refused);
	set local session_replication_role = replica;
	update public.qorpera_cloud_routines set status = 'expired',
		provider_refused_since = clock_timestamp() - interval '2 days'
	where id = v_routine;
	set local session_replication_role = origin;
	update public.qorpera_cloud_routines set status = 'active' where id = v_routine;
	select * into strict v_row from public.qorpera_cloud_routines where id = v_routine;
	perform pg_temp.rprr_assert(v_row.provider_refusals = 0 and v_row.provider_refused_since is null
		and v_row.provider_refused_connection_id is null, 'a revived routine starts from zero');
	perform pg_temp.rprr_run(v_auto, 'requires_review', c_refused);
	select * into strict v_row from public.qorpera_cloud_routines where id = v_routine;
	perform pg_temp.rprr_assert(v_row.status = 'active' and v_row.provider_refusals = 1,
		'one refusal does not pause a revived routine');
end $$;

rollback;
