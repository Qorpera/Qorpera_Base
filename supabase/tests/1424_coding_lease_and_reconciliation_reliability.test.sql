-- @fixture 856_folder_company_creation.test.sql until "-- 4. No usable login"

create or replace function pg_temp.clrr_assert(p_ok boolean, p_msg text)
returns void language plpgsql as $$
begin
	if not coalesce(p_ok, false) then
		raise exception '1424_coding_lease_and_reconciliation_reliability failed: %', p_msg;
	end if;
end $$;

create or replace function pg_temp.clrr_as(p_user uuid)
returns void language sql as $$
	select set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', p_user)::text, true)::text::void
$$;

create or replace function pg_temp.clrr_service(p_sql text)
returns jsonb language plpgsql as $$
declare
	v_res jsonb;
begin
	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	execute p_sql into v_res;
	reset role;
	return v_res;
end $$;

do $$
declare
	v_claim jsonb := current_setting('qorpera_test.claim')::jsonb;
	v_company uuid := (v_claim ->> 'profileId')::uuid;
	v_owner constant uuid := '85600000-0000-4000-8000-000000000001';
	v_env uuid;
	v_surface uuid;
	v_sess_1 uuid;
	v_sess_2 uuid;
	v_claimed jsonb;
	v_lease uuid;
	v_worker_1 uuid;
	v_worker_2 uuid;
	v_wake_id uuid;
	v_run_id uuid;
	v_job_id uuid;
	v_c1 uuid;
	v_c2 uuid;
	v_sel jsonb;
	v_p1 uuid;
	v_p2 uuid;
	v_rec public.qorpera_surface_reconciliations%rowtype;
	v_rec_2 public.qorpera_surface_reconciliations%rowtype;
	v_req jsonb;
	v_build_id uuid;
	v_builder public.qorpera_surface_preview_builders%rowtype;
	v_builder_worker public.qorpera_runtime_workers%rowtype;
	v_coding_claim jsonb;
	v_b_lease uuid;
	v_manifest jsonb;
	v_recipe constant jsonb := '{"run":"npm run build","cwd":".","folder":"dist","timeoutSeconds":180}';
	v_now timestamptz;
begin
	update public.qorpera_site_settings set enabled = true, hosts_domain = 'qorpera.site', hosts_enabled = true;
	update public.qorpera_surface_settings set enabled = true, updated_at = clock_timestamp() where singleton = true;

	select environment_id into strict v_env from public.qorpera_company_cofounders where profile_id = v_company;
	perform pg_temp.as_service();
	perform public.qorpera_configure_coding_executor(v_env, 'exec-1424', true, array['codex']);
	set local session_replication_role = replica;
	insert into public.qorpera_coding_machines(id, kind, profile_id, environment_id, member_user_id, owner, machine_id_sha256, binding)
	values ('14240000-0000-4000-8000-0000000000d1', 'member', v_company, v_env, v_owner, 'exec-1424', repeat('9', 64), '{}');
	set local session_replication_role = origin;

	perform pg_temp.clrr_as(v_owner);
	set local role authenticated;
	v_surface := (public.qorpera_create_surface(
		v_company, 'Web App', 'web-app', 'live_build', 'web_app', 'monitor', '#0a84ff', null, null, false
	) ->> 'id')::uuid;
	reset role;

	update public.qorpera_surfaces
	set live_head_sha = repeat('1', 40), repository_key = 'surfaces/web-app'
	where id = v_surface;

	perform pg_temp.clrr_as(v_owner);
	set local role authenticated;
	v_sess_1 := (public.qorpera_start_surface_session(v_surface, 'Build dashboard', 'Dashboard') ->> 'id')::uuid;
	reset role;

	v_claimed := pg_temp.clrr_service($q$select public.qorpera_surface_claim_pending_jobs_for_lane(16, 'sessions')$q$);
	select (elem ->> 'leaseToken')::uuid into strict v_lease
	from jsonb_array_elements(v_claimed -> 'sessions') elem where (elem ->> 'sessionId')::uuid = v_sess_1;
	v_worker_1 := (pg_temp.clrr_service(format('select public.qorpera_surface_enqueue_session_run(%L, %L)', v_sess_1, v_lease)) ->> 'workerId')::uuid;

	update public.qorpera_surface_sessions
	set lease_expires_at = clock_timestamp() - interval '5 minutes'
	where id = v_sess_1;

	update public.qorpera_coding_sessions
	set phase = 'publishing', lease_owner = 'exec-1424', lease_token = extensions.gen_random_uuid(),
		lease_until = clock_timestamp() - interval '45 seconds'
	where worker_id = v_worker_1;

	perform public.qorpera_surface_expire_coding_sessions(clock_timestamp(), 16);
	perform pg_temp.clrr_assert(
		(select state = 'running' and retry_count = 0 from public.qorpera_surface_sessions where id = v_sess_1)
		and (select state = 'active' from public.qorpera_runtime_workers where id = v_worker_1),
		'publishing coding session within 2-minute lease grace window must not be cancelled'
	);

	select wake_id into v_wake_id from public.qorpera_surface_sessions where id = v_sess_1;
	if v_wake_id is null then
		v_wake_id := extensions.gen_random_uuid();
		v_run_id := extensions.gen_random_uuid();
		v_job_id := extensions.gen_random_uuid();
		set local session_replication_role = replica;
		insert into public.qorpera_runner_jobs(
			id, profile_id, environment_id, client_job_id, required_capability, job_type, payload,
			status, lease_token_sha256, lease_expires_at, created_by_user_id
		)
		values (
			v_job_id, v_company, v_env, extensions.gen_random_uuid(), 'agent_turn', 'agent_turn', '{}'::jsonb,
			'leased', repeat('f', 64), clock_timestamp() + interval '3 minutes', v_owner
		);
		insert into public.qorpera_execution_runs(
			id, profile_id, environment_id, source_kind, source_id, job_id,
			staff_agent_id, staff_version, sponsor_binding_id, sponsor_version,
			required_capability, job_type, payload_sha256, transcript_start_sequence,
			publication_mode, created_by_user_id, requested_by_user_id,
			model_provider, model_id, model_selection, audience_kind,
			runtime_bundle_id, runtime_bundle_sha256, company_seq, deadline_at
		)
		values (
			v_run_id, v_company, v_env, 'wake', v_worker_1, v_job_id,
			extensions.gen_random_uuid(), 1, extensions.gen_random_uuid(), 1,
			'agent_turn', 'agent_turn', repeat('a', 64), 0,
			'automatic', v_owner, v_owner,
			'openai', 'gpt-5', 'provider_default', 'company',
			extensions.gen_random_uuid(), repeat('b', 64), 0, clock_timestamp() + interval '30 minutes'
		);
		insert into public.qorpera_wake_occurrences(
			id, profile_id, environment_id, trigger_id, occurrence_key, scheduled_for, not_before,
			payload, status, run_id, wake_kind, source_kind, source_id
		)
		values (
			v_wake_id, v_company, v_env, 'test-1424-trigger', 'test-1424-wake', clock_timestamp(), clock_timestamp(),
			'{}'::jsonb, 'materialized', v_run_id, 'agent', 'worker-dispatch', v_worker_1
		);
		update public.qorpera_surface_sessions set wake_id = v_wake_id where id = v_sess_1;
		set local session_replication_role = origin;
	end if;

	update public.qorpera_coding_sessions
	set phase = 'running', lease_owner = 'exec-1424', lease_token = extensions.gen_random_uuid(),
		lease_until = clock_timestamp() - interval '5 minutes'
	where worker_id = v_worker_1;

	perform public.qorpera_surface_expire_coding_sessions(clock_timestamp(), 16);
	perform pg_temp.clrr_assert(
		(select state = 'running' and retry_count = 0 from public.qorpera_surface_sessions where id = v_sess_1)
		and (select state = 'active' from public.qorpera_runtime_workers where id = v_worker_1),
		'active leased runner job must protect surface session from expiry even past coding lease grace'
	);

	set local session_replication_role = replica;
	update public.qorpera_runner_jobs set lease_expires_at = clock_timestamp() - interval '1 minute' where id = v_job_id;
	set local session_replication_role = origin;

	perform public.qorpera_surface_expire_coding_sessions(clock_timestamp(), 16);
	perform pg_temp.clrr_assert(
		(select state = 'queued' and retry_count = 1 from public.qorpera_surface_sessions where id = v_sess_1)
		and (select state = 'cancelled' from public.qorpera_runtime_workers where id = v_worker_1),
		'first genuine expiry after grace and runner lease end retries cleanly to retry_count=1'
	);

	v_claimed := pg_temp.clrr_service($q$select public.qorpera_surface_claim_pending_jobs_for_lane(16, 'sessions')$q$);
	select (elem ->> 'leaseToken')::uuid into strict v_lease
	from jsonb_array_elements(v_claimed -> 'sessions') elem where (elem ->> 'sessionId')::uuid = v_sess_1;
	v_worker_2 := (pg_temp.clrr_service(format('select public.qorpera_surface_enqueue_session_run(%L, %L)', v_sess_1, v_lease)) ->> 'workerId')::uuid;

	update public.qorpera_surface_sessions
	set lease_expires_at = clock_timestamp() - interval '5 minutes'
	where id = v_sess_1;
	update public.qorpera_coding_sessions
	set phase = 'running', lease_owner = 'exec-1424', lease_token = extensions.gen_random_uuid(),
		lease_until = clock_timestamp() - interval '5 minutes'
	where worker_id = v_worker_2;

	perform public.qorpera_surface_expire_coding_sessions(clock_timestamp(), 16);
	perform pg_temp.clrr_assert(
		(select state = 'queued' and retry_count = 2 from public.qorpera_surface_sessions where id = v_sess_1),
		'second transient lease expiry automatically retries up to retry_count=2'
	);

	v_claimed := pg_temp.clrr_service($q$select public.qorpera_surface_claim_pending_jobs_for_lane(16, 'sessions')$q$);
	select (elem ->> 'leaseToken')::uuid into strict v_lease
	from jsonb_array_elements(v_claimed -> 'sessions') elem where (elem ->> 'sessionId')::uuid = v_sess_1;
	v_worker_2 := (pg_temp.clrr_service(format('select public.qorpera_surface_enqueue_session_run(%L, %L)', v_sess_1, v_lease)) ->> 'workerId')::uuid;

	update public.qorpera_surface_sessions
	set lease_expires_at = clock_timestamp() - interval '5 minutes'
	where id = v_sess_1;
	update public.qorpera_coding_sessions
	set phase = 'running', lease_owner = 'exec-1424', lease_token = extensions.gen_random_uuid(),
		lease_until = clock_timestamp() - interval '5 minutes'
	where worker_id = v_worker_2;

	perform public.qorpera_surface_expire_coding_sessions(clock_timestamp(), 16);
	perform pg_temp.clrr_assert(
		(select state = 'failed' and retry_count = 2 from public.qorpera_surface_sessions where id = v_sess_1),
		'third lease expiry past retry_count=2 marks session failed and stops retrying'
	);

	update public.qorpera_surface_sessions set state = 'discarded', lease_token = null, lease_expires_at = null where id = v_sess_1;

	perform pg_temp.clrr_as(v_owner);
	set local role authenticated;
	v_sess_1 := (public.qorpera_start_surface_session(v_surface, 'Unclaimed timeout ceiling', 'Unclaimed') ->> 'id')::uuid;
	reset role;

	v_claimed := pg_temp.clrr_service($q$select public.qorpera_surface_claim_pending_jobs_for_lane(16, 'sessions')$q$);
	select (elem ->> 'leaseToken')::uuid into strict v_lease
	from jsonb_array_elements(v_claimed -> 'sessions') elem where (elem ->> 'sessionId')::uuid = v_sess_1;
	v_worker_2 := (pg_temp.clrr_service(format('select public.qorpera_surface_enqueue_session_run(%L, %L)', v_sess_1, v_lease)) ->> 'workerId')::uuid;

	update public.qorpera_surface_sessions
	set retry_count = 1, lease_expires_at = clock_timestamp() - interval '5 minutes'
	where id = v_sess_1;
	update public.qorpera_coding_sessions
	set phase = 'queued', lease_owner = null, lease_token = null, lease_until = null,
		created_at = clock_timestamp() - interval '35 minutes',
		updated_at = clock_timestamp() - interval '35 minutes'
	where worker_id = v_worker_2;

	perform public.qorpera_surface_expire_coding_sessions(clock_timestamp(), 16);
	perform pg_temp.clrr_assert(
		(select state = 'failed' and retry_count = 1 from public.qorpera_surface_sessions where id = v_sess_1),
		'unclaimed queued timeout at retry_count=1 marks session failed without taking a second retry'
	);

	update public.qorpera_surface_sessions set state = 'discarded', lease_token = null, lease_expires_at = null where id = v_sess_1;

	perform pg_temp.clrr_as(v_owner);
	set local role authenticated;
	v_sess_2 := (public.qorpera_start_surface_session(v_surface, 'Reconcile test', 'Reconcile') ->> 'id')::uuid;
	reset role;
	v_c1 := (public.qorpera_record_surface_change(
		v_sess_2, 'Change 1', 'First', 'git_range', repeat('1', 40), repeat('2', 40), '{}'::uuid[], array['index.html']
	) ->> 'changeId')::uuid;
	v_c2 := (public.qorpera_record_surface_change(
		v_sess_2, 'Change 2', 'Second', 'git_range', repeat('1', 40), repeat('3', 40), '{}'::uuid[], array['app.js']
	) ->> 'changeId')::uuid;

	v_now := clock_timestamp();
	v_rec := public.qorpera_surface_enqueue_silent_reconciliation(v_surface, array[v_c1], array['index.html'], v_owner, false, false);
	perform public.qorpera_surface_fail_reconciliation(v_rec.id, 'Transient timeout', v_rec.session_id);

	perform pg_temp.clrr_assert(
		(select status = 'failed' and expires_at <= v_now + interval '3 minutes'
			from public.qorpera_surface_reconciliations where id = v_rec.id),
		'failed reconciliation expires within 2 minutes instead of poisoning previews for 24 hours'
	);

	update public.qorpera_surface_reconciliations
	set expires_at = clock_timestamp() - interval '1 second'
	where id = v_rec.id;

	v_rec_2 := public.qorpera_surface_enqueue_silent_reconciliation(v_surface, array[v_c1], array['index.html'], v_owner, false, false);
	perform pg_temp.clrr_assert(
		v_rec_2.id = v_rec.id and v_rec_2.status = 'queued',
		'expired failed reconciliation retries automatically on next preview request'
	);

	perform pg_temp.clrr_as(v_owner);
	set local role authenticated;
	v_sel := public.qorpera_set_preview_selection(v_surface, array[v_c1], null, '{}'::uuid[], '/');
	reset role;
	v_p1 := (v_sel #>> '{primary,previewId}')::uuid;

	v_claimed := pg_temp.clrr_service($q$select public.qorpera_surface_claim_pending_jobs_for_lane(16, 'code_repo')$q$);
	select (elem ->> 'leaseToken')::uuid into strict v_lease
	from jsonb_array_elements(v_claimed -> 'previews') elem where (elem ->> 'previewId')::uuid = v_p1;

	v_req := pg_temp.clrr_service(format(
		'select public.qorpera_surface_request_build(%L, %L, %L, %L, %L, %L, null, true)',
		'preview', v_p1, v_lease, repeat('4', 40), repeat('d', 40), v_recipe
	));
	v_build_id := (v_req ->> 'buildId')::uuid;

	perform pg_temp.clrr_as(v_owner);
	set local role authenticated;
	v_sel := public.qorpera_set_preview_selection(v_surface, array[v_c2], null, '{}'::uuid[], '/');
	reset role;
	v_p2 := (v_sel #>> '{primary,previewId}')::uuid;
	perform pg_temp.clrr_assert(v_p2 <> v_p1, 'second preview selection creates distinct preview');

	select * into strict v_builder from public.qorpera_surface_preview_builders where surface_id = v_surface and member_user_id = v_owner;
	select * into strict v_builder_worker from public.qorpera_runtime_workers where id = v_builder.worker_id;

	v_coding_claim := pg_temp.clrr_service($q$select public.qorpera_claim_coding_session('exec-1424', 60)$q$);
	v_b_lease := (v_coding_claim ->> 'leaseToken')::uuid;
	perform pg_temp.clrr_service(format('select public.qorpera_begin_surface_preview_build(%L, %L)', v_builder_worker.id, v_b_lease));

	v_manifest := jsonb_build_object(
		'files', jsonb_build_object(
			'index.html', jsonb_build_object('sha256', repeat('5', 64), 'bytes', 64, 'content_type', 'text/html; charset=utf-8', 'immutable', false)
		),
		'redirects', '[]'::jsonb,
		'headers', '[]'::jsonb,
		'spa_fallback', 'index.html',
		'not_found_page', null
	);
	perform pg_temp.clrr_service(format(
		'select public.qorpera_complete_surface_preview_build(%L, %L, %L, %L, null, null, %L, %L::jsonb, 1, 64, false)',
		v_builder_worker.id, v_b_lease, v_build_id, 'built', repeat('e', 64), v_manifest::text
	));

	perform pg_temp.clrr_assert(
		(select status = 'composing' and expires_at > clock_timestamp() + interval '10 minutes'
			from public.qorpera_surface_previews where id = v_p1),
		'defer_settle=true unselected hybrid preview stays unexpired in composing so Pass 2 completes'
	);

	update public.qorpera_surface_previews
	set status = 'building', lease_token = extensions.gen_random_uuid(), expires_at = clock_timestamp() - interval '1 minute'
	where id = v_p2
	returning lease_token into strict v_lease;

	perform pg_temp.clrr_service(format(
		'select public.qorpera_surface_complete_preview(%L, %L, null, null, %L::jsonb, null, %L)',
		v_p2, 'conflicted', '{"paths":["app.js"]}', v_lease
	));

	perform pg_temp.clrr_assert(
		(select status = 'reconciling' and expires_at > clock_timestamp() + interval '20 minutes'
			from public.qorpera_surface_previews where id = v_p2),
		'preview entering reconciling refreshes expires_at so it does not expire before completion'
	);

	update public.qorpera_surface_previews
	set status = 'reconciling', updated_at = clock_timestamp()
	where id = v_p1;
	update public.qorpera_surface_reconciliations
	set status = 'running', updated_at = clock_timestamp()
	where id = v_rec_2.id;
	update public.qorpera_surface_sessions
	set state = 'reconciling_running', updated_at = clock_timestamp()
	where id = v_rec_2.session_id;

	insert into public.qorpera_surface_jobs(
		profile_id, surface_id, session_id, kind, status, lease_token, lease_expires_at, payload, requested_by_user_id
	)
	values (
		v_company, v_surface, v_sess_2, 'land_change', 'running',
		extensions.gen_random_uuid(), clock_timestamp() + interval '5 minutes',
		jsonb_build_object('changeIds', jsonb_build_array(v_c1), 'autoPublish', false),
		v_owner
	)
	returning id, lease_token into strict v_job_id, v_lease;

	perform pg_temp.clrr_service(format(
		'select public.qorpera_surface_complete_merge(%L, %L, %L, %L, null, null, null, null, %L)',
		v_job_id, 'landed', repeat('1', 40), repeat('2', 40), v_lease
	));

	perform pg_temp.clrr_assert(
		(select status = 'failed' and expires_at <= clock_timestamp()
			from public.qorpera_surface_reconciliations where id = v_rec_2.id)
		and (select state = 'discarded' from public.qorpera_surface_sessions where id = v_rec_2.session_id)
		and (select status = 'failed' from public.qorpera_surface_previews where id = v_p1),
		'landing a change supersedes in-flight silent reconciliations and settles matching reconciling previews'
	);

	v_rec := public.qorpera_surface_enqueue_silent_reconciliation(v_surface, array[v_c2], array['app.js'], v_owner, false, false);
	update public.qorpera_surface_reconciliations set status = 'running' where id = v_rec.id;
	update public.qorpera_surface_sessions set state = 'reconciling_running', lease_token = null where id = v_rec.session_id;
	update public.qorpera_surface_previews set status = 'reconciling', updated_at = clock_timestamp() where id = v_p2;
	update public.qorpera_surface_changes set status = 'merging' where id = v_c2;

	perform pg_temp.clrr_service(format(
		'select public.qorpera_surface_complete_session_turn(%L, %L, %L, null, null, %L, null)',
		v_rec.session_id, 'ready', 'Turn ended while change is still merging.', repeat('2', 40)
	));

	perform pg_temp.clrr_assert(
		(select status = 'queued' from public.qorpera_surface_reconciliations where id = v_rec.id)
		and (select state = 'reconciling' and retry_count = 1 from public.qorpera_surface_sessions where id = v_rec.session_id),
		'reconciliation for a change still in merging status is not treated as already resolved'
	);

	update public.qorpera_surface_sessions set state = 'reconciling_running', retry_count = 0, lease_token = null where id = v_rec.session_id;
	update public.qorpera_surface_changes set status = 'discarded', resolved_at = clock_timestamp() where id = v_c2;

	perform pg_temp.clrr_service(format(
		'select public.qorpera_surface_complete_session_turn(%L, %L, %L, null, null, %L, null)',
		v_rec.session_id, 'ready', 'Nothing left to reconcile.', repeat('2', 40)
	));

	perform pg_temp.clrr_assert(
		(select state = 'completed' and retry_count = 0 from public.qorpera_surface_sessions where id = v_rec.session_id)
		and (select status = 'failed' and expires_at <= clock_timestamp()
			from public.qorpera_surface_reconciliations where id = v_rec.id)
		and (select status = 'failed' from public.qorpera_surface_previews where id = v_p2),
		'reconciliation turn whose selected changes are already resolved completes cleanly and settles matching reconciling previews'
	);
end $$;

rollback;
