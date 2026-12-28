-- @fixture 924_folder_runtime_base.test.sql until "-- The checks start here"

create function pg_temp.sp1_asking_run(p_company uuid) returns uuid language sql stable security definer as $$
	select id from public.qorpera_execution_runs where profile_id = p_company order by created_at, id limit 1
$$;
create function pg_temp.sp1_assert(p_ok boolean, p_message text) returns void language plpgsql as $$
begin
	if not coalesce(p_ok, false) then
		raise exception '1450 assertion failed: %', p_message;
	end if;
end $$;

create function pg_temp.sp1_as(p_user_id uuid) returns void language plpgsql as $$
begin
	perform set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', p_user_id::text)::text, true);
end $$;

create function pg_temp.sp1_set_bundle(p_with_completion boolean) returns void language plpgsql as $$
declare
	v_active public.qorpera_runtime_bundles%rowtype;
	v_manifest jsonb;
	v_bundle public.qorpera_runtime_bundles%rowtype;
begin
	select b.* into strict v_active
	from public.qorpera_active_runtime_bundle a
	join public.qorpera_runtime_bundles b on b.id = a.runtime_bundle_id
	where a.singleton;
	v_manifest := jsonb_set(
		v_active.manifest,
		'{implementation,packages/runtime/src/cloud-surface-escalation-wake.ts}',
		to_jsonb(repeat('d', 64))
	);
	if p_with_completion then
		v_manifest := jsonb_set(
			v_manifest,
			'{implementation,packages/runtime/src/cloud-surface-completion-wake.ts}',
			to_jsonb(repeat('e', 64))
		);
	else
		v_manifest := v_manifest #- '{implementation,packages/runtime/src/cloud-surface-completion-wake.ts}';
	end if;
	insert into public.qorpera_runtime_bundles(bundle_key, version, manifest, sha256)
	select v_active.bundle_key, max(version) + 1, v_manifest,
		encode(extensions.digest(convert_to(v_manifest::text, 'utf8'), 'sha256'), 'hex')
	from public.qorpera_runtime_bundles where bundle_key = v_active.bundle_key
	returning * into strict v_bundle;
	update public.qorpera_active_runtime_bundle
	set runtime_bundle_id = v_bundle.id, runtime_bundle_sha256 = v_bundle.sha256
	where singleton;
end $$;

do $$
declare
	v_company uuid := '92400000-0000-4000-8000-000000000010';
	v_owner uuid := '92400000-0000-4000-8000-000000000001';
	v_binding jsonb := current_setting('qorpera_test.base_binding')::jsonb;
	v_run_id uuid := (v_binding ->> 'runId')::uuid;
	v_mission uuid;
	v_review_run uuid;
	v_review_binding jsonb;
	v_surface uuid;
	v_started jsonb;
	v_exp jsonb;
	v_sess uuid;
	v_exp_id uuid;
	v_exp_s1 uuid;
	v_exp_s2 uuid;
	v_claimed jsonb;
	v_lease uuid;
	v_steered jsonb;
	v_completed jsonb;
	v_inspected jsonb;
	v_cancelled jsonb;
	v_hb jsonb;
	v_obs jsonb;
	v_sum jsonb;
	v_change_id uuid;
	v_errcode text;
	v_op text;
begin
	perform pg_temp.sp1_assert(
		has_function_privilege('service_role', 'public.qorpera_native_surface_cancel_session_turn(uuid,uuid,text)', 'EXECUTE')
		and not has_function_privilege('authenticated', 'public.qorpera_native_surface_cancel_session_turn(uuid,uuid,text)', 'EXECUTE')
		and has_function_privilege('service_role', 'public.qorpera_native_surface_inspect_session(uuid,uuid)', 'EXECUTE')
		and not has_function_privilege('authenticated', 'public.qorpera_native_surface_inspect_session(uuid,uuid)', 'EXECUTE')
		and has_function_privilege('service_role', 'public.qorpera_native_surface_request_verification_handback(uuid,uuid,text,text,uuid)', 'EXECUTE')
		and not has_function_privilege('authenticated', 'public.qorpera_native_surface_request_verification_handback(uuid,uuid,text,text,uuid)', 'EXECUTE')
		and has_function_privilege('service_role', 'public.qorpera_record_run_telemetry_summary(jsonb,jsonb)', 'EXECUTE')
		and not has_function_privilege('authenticated', 'public.qorpera_record_run_telemetry_summary(jsonb,jsonb)', 'EXECUTE')
		and not has_table_privilege('authenticated', 'public.qorpera_run_telemetry_summary', 'SELECT')
		and not has_table_privilege('service_role', 'public.qorpera_run_telemetry_summary', 'SELECT'),
		'phase 1 RPC and table privileges are locked down'
	);

	perform pg_temp.sp1_assert(
		exists (select 1 from public.qorpera_native_host_calls where name = 'qorpera_native_surface_cancel_session_turn' and scope = 'profile')
		and exists (select 1 from public.qorpera_native_host_calls where name = 'qorpera_native_surface_inspect_session' and scope = 'profile')
		and exists (select 1 from public.qorpera_native_host_calls where name = 'qorpera_native_surface_request_verification_handback' and scope = 'profile')
		and exists (select 1 from public.qorpera_native_host_calls where name = 'qorpera_record_run_telemetry_summary' and scope = 'binding'),
		'phase 1 native host calls are registered'
	);

	update public.qorpera_surface_settings set enabled = true, updated_at = clock_timestamp() where singleton = true;

	perform pg_temp.sp1_as(v_owner);
	set local role authenticated;
	v_surface := (public.qorpera_create_surface(
		v_company, 'Portal', 'portal', 'live_build', 'web_app', 'globe', '#2563eb', null, null, false
	) ->> 'id')::uuid;
	reset role;

	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	v_mission := (public.qorpera_native_mission_create(v_company, 'Checkout mission', 'Launch checkout', p_run_id => pg_temp.sp1_asking_run(v_company)) ->> 'id')::uuid;
	v_started := public.qorpera_native_surface_start_session(
		v_company, v_surface, 'Build checkout flow', 'Checkout', 'cofounder', 'Co-Founder',
		null, null, null, null, true, null, v_mission, v_run_id, 'critic'
	);
	v_sess := (v_started ->> 'sessionId')::uuid;
	perform pg_temp.sp1_assert(
		jsonb_array_length(v_started -> 'sessionIds') = 1
		and (v_started -> 'sessionIds' ->> 0)::uuid = v_sess
		and (v_started -> 'session' ->> 'notifyOnReady')::boolean
		and v_started -> 'session' ->> 'reviewPolicy' = 'critic'
		and (v_started -> 'session' ->> 'missionId')::uuid = v_mission,
		'single session start returns sessionIds and persists phase 1 metadata: ' || v_started::text
	);

	v_exp := public.qorpera_native_surface_start_session(
		v_company, v_surface, 'Explore hero layouts', 'Hero', 'cofounder', 'Co-Founder',
		2, 'Hero variants', array['Editorial', 'Minimal'], null, true, null, v_mission, v_run_id, 'checks_only'
	);
	v_exp_id := (v_exp ->> 'explorationId')::uuid;
	v_exp_s1 := (v_exp -> 'sessionIds' ->> 0)::uuid;
	v_exp_s2 := (v_exp -> 'sessionIds' ->> 1)::uuid;
	perform pg_temp.sp1_assert(
		v_exp_id is not null
		and jsonb_array_length(v_exp -> 'sessionIds') = 2
		and v_exp_s1 is distinct from v_exp_s2,
		'exploration start returns all variant sessionIds: ' || v_exp::text
	);

	begin
		reset role;
		update public.qorpera_surface_sessions set state = 'completed', closed_for_repository_switch = true where id = v_sess;
		set local role service_role;
		begin
			perform public.qorpera_native_surface_steer_session(v_company, v_sess, 'Wrong repository', 'Co-Founder', null, 'queue', p_run_id => pg_temp.sp1_asking_run(v_company));
			raise exception 'Agent steering reopened a previous repository';
		exception when sqlstate '55000' then
			if sqlerrm <> 'This conversation belongs to the previous repository. Start a new change.' then raise; end if;
		end;
		reset role;
		perform pg_temp.sp1_as(v_owner);
		set local role authenticated;
		begin
			perform public.qorpera_reply_surface_session(v_sess, 'Wrong repository', true, null, 'queue');
			raise exception 'A queued reply reopened a previous repository';
		exception when sqlstate '55000' then
			if sqlerrm <> 'This conversation belongs to the previous repository. Start a new change.' then raise; end if;
		end;
		raise sqlstate 'PT001' using message = 'Restore the current repository';
	exception when sqlstate 'PT001' then null;
	end;

	if to_regprocedure('public.qorpera_surface_hold_for_usage(uuid,jsonb,boolean)') is not null then
		reset role;
		perform public.qorpera_surface_hold_for_usage(v_sess, jsonb_build_object('userId', v_owner), true);
		perform pg_temp.sp1_as(v_owner);
		set local role authenticated;
		v_steered := public.qorpera_reply_surface_session(v_sess, 'Check the new total', true, null, 'queue');
		perform pg_temp.sp1_assert(
			v_steered ->> 'state' = 'queued' and v_steered -> 'waitingOnUsage' = 'null'::jsonb
				and not (v_steered ->> 'pendingSteer')::boolean,
			'a new member turn rechecks the sponsor without inheriting a usage wait'
		);
		reset role;
		perform public.qorpera_surface_hold_for_usage(v_sess, jsonb_build_object('userId', v_owner), true);
		perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
		set local role service_role;
		v_steered := public.qorpera_native_surface_steer_session(v_company, v_sess, 'Check the tax', 'Co-Founder', null, 'interrupt', p_run_id => pg_temp.sp1_asking_run(v_company));
		perform pg_temp.sp1_assert(
			v_steered -> 'waitingOnUsage' = 'null'::jsonb,
			'a replacement turn clears the old usage wait'
		);
	end if;

	v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(16, 'sessions');
	select (elem ->> 'leaseToken')::uuid into strict v_lease
	from jsonb_array_elements(v_claimed -> 'sessions') elem
	where (elem ->> 'sessionId')::uuid = v_sess;

	v_steered := public.qorpera_native_surface_steer_session(
		v_company, v_sess, 'Also add invoice export button', 'Co-Founder', null, 'queue', p_run_id => pg_temp.sp1_asking_run(v_company)
	);
	perform pg_temp.sp1_assert(
		v_steered ->> 'state' = 'running' and (v_steered ->> 'pendingSteer')::boolean,
		'queue mode steer keeps running turn alive and sets pendingSteer'
	);

	v_completed := public.qorpera_surface_complete_session_turn(
		v_sess, 'ready', 'First pass built', null, '{}'::text[], null, v_lease
	);
	perform pg_temp.sp1_assert(
		v_completed ->> 'state' = 'queued' and not (v_completed ->> 'pendingSteer')::boolean,
		'completing a turn with pendingSteer immediately re-queues the session'
	);

	v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(16, 'sessions');
	select (elem ->> 'leaseToken')::uuid into strict v_lease
	from jsonb_array_elements(v_claimed -> 'sessions') elem
	where (elem ->> 'sessionId')::uuid = v_sess;

	v_cancelled := public.qorpera_native_surface_cancel_session_turn(v_company, v_sess, 'Paused by Co-Founder');
	perform pg_temp.sp1_assert(
		v_cancelled ->> 'state' = 'ready',
		'native cancel transitions running session back to ready without discarding'
	);

	v_steered := public.qorpera_native_surface_steer_session(
		v_company, v_sess, 'Resume with invoice export', 'Co-Founder', null, 'interrupt', p_run_id => pg_temp.sp1_asking_run(v_company)
	);
	perform pg_temp.sp1_assert(v_steered ->> 'state' = 'queued', 'steering ready session re-queues it');
	reset role;

	perform pg_temp.sp1_set_bundle(false);
	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(16, 'sessions');
	select (elem ->> 'leaseToken')::uuid into strict v_lease
	from jsonb_array_elements(v_claimed -> 'sessions') elem
	where (elem ->> 'sessionId')::uuid = v_sess;
	v_completed := public.qorpera_surface_complete_session_turn(
		v_sess, 'ready', 'Checkout and invoice export done', null, '{}'::text[], null, v_lease
	);
	reset role;
	perform pg_temp.sp1_assert(
		v_completed ->> 'state' = 'failed'
		and not exists (select 1 from public.qorpera_surface_escalations where session_id = v_sess and reason = 'verified_ready'),
		'verified_ready wake is gated off before completion-wake bundle activation'
	);

	perform pg_temp.sp1_set_bundle(true);
	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	perform public.qorpera_native_surface_steer_session(v_company, v_sess, 'Final polish', 'Co-Founder', null, 'interrupt', p_run_id => pg_temp.sp1_asking_run(v_company));
	v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(16, 'sessions');
	select (elem ->> 'leaseToken')::uuid into strict v_lease
	from jsonb_array_elements(v_claimed -> 'sessions') elem
	where (elem ->> 'sessionId')::uuid = v_sess;
	v_completed := public.qorpera_surface_complete_session_turn(
		v_sess, 'ready', 'Final polish complete', null, '{}'::text[], null, v_lease
	);
	perform pg_temp.sp1_assert(v_completed ->> 'state' = 'needs_input' and v_completed ->> 'approvalBlock' = 'verification', 'critic holds work before release');
	v_errcode := null;
	begin
		perform public.qorpera_native_surface_review_turn(v_binding, v_sess, 'approve', 'Wrong reviewer');
	exception when others then
		v_errcode := sqlstate;
	end;
	perform pg_temp.sp1_assert(v_errcode = '42501', 'unrelated run cannot approve a pending critique');
	reset role;
	perform pg_temp.sp1_assert(
		not exists (select 1 from public.qorpera_surface_escalations where session_id = v_sess and reason = 'verified_ready'),
		'verified_ready is held until the critic approves'
	);
	perform pg_temp.base_materialize();
	select w.run_id into strict v_review_run from public.qorpera_surface_escalations e
	join public.qorpera_wake_occurrences w on e.wake_id = w.id
	where e.session_id = v_sess and e.reason = 'verification_requested' and e.resolved_at is null;
	perform pg_temp.sp1_assert(v_review_run is not null, 'review wake materializes as a company run');
	v_review_binding := pg_temp.base_start(v_review_run);
	set local role service_role;
	v_completed := public.qorpera_native_surface_review_turn(v_review_binding, v_sess, 'approve', 'Checked the invoice export and checkout.');
	perform pg_temp.sp1_assert(v_completed ->> 'state' = 'ready' and v_completed ->> 'approvalBlock' = 'mission', 'bound review releases work for mission approval');
	v_errcode := null;
	begin
		perform public.qorpera_native_surface_review_turn(v_review_binding, v_sess, 'revise', 'Late review');
	exception when others then
		v_errcode := sqlstate;
	end;
	perform pg_temp.sp1_assert(v_errcode = '42501', 'stale review cannot reopen the track');
	reset role;
	perform pg_temp.sp1_assert(
		exists (
			select 1 from public.qorpera_surface_escalations e
			join public.qorpera_wake_occurrences w on w.id = e.wake_id
			where e.session_id = v_sess
				and e.reason = 'verified_ready'
				and w.payload ->> 'reason' = 'verified_ready'
				and (w.payload ->> 'missionId')::uuid = v_mission
		),
		'verified_ready wake emits once bundle supports completion wakes'
	);

	select lease_token into strict v_lease from public.qorpera_surface_sessions where id = v_exp_s1;
	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	perform public.qorpera_surface_complete_session_turn(v_exp_s1, 'ready', 'Editorial done', null, '{}'::text[], null, v_lease);
	reset role;
	perform pg_temp.sp1_assert(
		not exists (
			select 1 from public.qorpera_surface_escalations e
			where e.session_id in (v_exp_s1, v_exp_s2) and e.reason = 'exploration_complete'
		),
		'exploration_complete waits until all variants finish'
	);
	select lease_token into strict v_lease from public.qorpera_surface_sessions where id = v_exp_s2;
	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	perform public.qorpera_surface_complete_session_turn(v_exp_s2, 'ready', 'Minimal done', null, '{}'::text[], null, v_lease);
	reset role;
	perform pg_temp.sp1_assert(
		exists (
			select 1 from public.qorpera_surface_escalations e
			join public.qorpera_wake_occurrences w on w.id = e.wake_id
			where e.session_id = v_exp_s2
				and e.reason = 'exploration_complete'
				and (w.payload ->> 'explorationId')::uuid = v_exp_id
				and jsonb_array_length(w.payload -> 'sessionIds') = 2
		),
		'exploration_complete emits with all variant sessionIds when last variant finishes'
	);

	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	for i in 1..3 loop
		v_hb := public.qorpera_native_surface_request_verification_handback(
			v_company, v_sess, 'critic', 'Fix spacing issue #' || i::text, null
		);
		perform pg_temp.sp1_assert(
			v_hb ->> 'state' = 'queued' and (v_hb ->> 'fixNumber')::integer = i,
			'verification handback attempt ' || i::text || ' queued: ' || v_hb::text
		);
		v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(16, 'sessions');
		select (elem ->> 'leaseToken')::uuid into strict v_lease
		from jsonb_array_elements(v_claimed -> 'sessions') elem
		where (elem ->> 'sessionId')::uuid = v_sess;
		v_completed := public.qorpera_surface_complete_session_turn(v_sess, 'ready', 'Spacing retry', null, null, null, v_lease);
		perform pg_temp.sp1_assert(v_completed ->> 'state' = 'needs_input', 'every retry has its own review');
	end loop;
	v_hb := public.qorpera_native_surface_request_verification_handback(
		v_company, v_sess, 'critic', 'Still failing spacing check', null
	);
	perform pg_temp.sp1_assert(
		v_hb ->> 'state' = 'capped' and (v_hb ->> 'fixNumber')::integer = 4,
		'4th verification handback caps cleanly: ' || v_hb::text
	);
	reset role;
	perform pg_temp.sp1_assert(
		exists (
			select 1 from public.qorpera_surface_escalations e
			where e.session_id = v_sess and e.reason = 'verification_failed'
		) and (select state = 'failed' from public.qorpera_surface_sessions where id = v_sess),
		'capped verification handback escalates verification_failed'
	);

	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	v_inspected := public.qorpera_native_surface_inspect_session(v_company, v_exp_s1);
	perform pg_temp.sp1_assert(
		v_inspected ->> 'schema' = 'qorpera.surface-session-inspection/v1'
		and v_inspected ->> 'latestReply' = 'Editorial done'
		and jsonb_array_length(v_inspected -> 'explorationSiblings') = 2,
		'inspect_session returns reply and exploration siblings: ' || v_inspected::text
	);
	reset role;

	perform pg_temp.sp1_as(v_owner);
	set local role authenticated;
	v_errcode := null;
	begin
		perform public.qorpera_discard_exploration(v_exp_id, 'Bad layout', 'not_a_category');
	exception when others then
		v_errcode := sqlstate;
	end;
	perform pg_temp.sp1_assert(v_errcode = '22023', 'discard rejects unknown category');
	perform public.qorpera_discard_exploration(v_exp_id, 'Layout off-brand', 'visual_quality');
	reset role;
	perform pg_temp.sp1_assert(
		exists (
			select 1 from public.qorpera_surface_explorations e
			where e.id = v_exp_id and e.discard_category = 'visual_quality' and e.discard_reason = 'Layout off-brand'
		),
		'discard_exploration stores structured reason and category'
	);

	perform pg_temp.sp1_as(v_owner);
	set local role authenticated;
	perform public.qorpera_discard_surface_session(v_sess, 'Superseded by redesign', 'wrong_direction');
	reset role;
	perform pg_temp.sp1_assert(
		exists (
			select 1 from public.qorpera_surface_sessions s
			where s.id = v_sess and s.discard_category = 'wrong_direction' and s.discard_reason = 'Superseded by redesign'
		),
		'discard_surface_session stores structured reason and category'
	);

	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	foreach v_op in array array[
		'claude_code_tool', 'home_command', 'web_search', 'turn_correction', 'recovery_attempt',
		'subagent_run', 'inspect_surface_session', 'cancel_surface_session_turn', 'verify_surface_session'
	] loop
		v_obs := public.qorpera_record_runtime_observation(v_run_id, jsonb_build_object(
			'schema', 'qorpera.runtime-observation/v1',
			'attemptId', extensions.gen_random_uuid(),
			'parentAttemptId', null,
			'assignmentId', null,
			'phase', 'start',
			'operation', v_op,
			'logicalOperationSha256', null,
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
		));
		perform pg_temp.sp1_assert(
			v_obs ->> 'schema' = 'qorpera.runtime-observation-receipt/v1',
			'observation accepts ' || v_op || ': ' || v_obs::text
		);
	end loop;

	v_sum := public.qorpera_record_run_telemetry_summary(v_binding, jsonb_build_object(
		'harness', 'claude-code',
		'model', 'claude-opus-4-6',
		'runKind', 'coding',
		'surfaceSessionId', v_sess,
		'inputTokens', 12000,
		'outputTokens', 3400,
		'cachedInputTokens', 8000,
		'cacheWriteInputTokens', 1500,
		'reasoningOutputTokens', 0,
		'totalTokens', 24900,
		'totalCostUsd', 0.1425,
		'durationMs', 42000,
		'apiDurationMs', 19500,
		'ttftMs', 820,
		'turns', 6,
		'toolCalls', 14,
		'subagentCalls', 3,
		'maxSubagentDepth', 2,
		'permissionDenials', 0,
		'turnCorrections', 1,
		'recoveryAttempts', 0,
		'outcome', 'succeeded',
		'stepHighlights', jsonb_build_array(jsonb_build_object('tool', 'Task', 'ok', true, 'ms', 4200, 'depth', 1))
	));
	perform pg_temp.sp1_assert(
		v_sum ->> 'schema' = 'qorpera.run-telemetry-summary/v1' and (v_sum ->> 'recorded')::boolean,
		'telemetry summary records cleanly: ' || v_sum::text
	);
	reset role;
	perform pg_temp.sp1_assert(
		exists (
			select 1 from public.qorpera_run_telemetry_summary t
			where t.run_id = v_run_id
				and t.harness = 'claude-code'
				and t.surface_session_id = v_sess
				and t.input_tokens = 12000
				and t.subagent_calls = 3
				and t.max_subagent_depth = 2
				and t.total_cost_usd = 0.142500
		),
		'qorpera_run_telemetry_summary row persisted with expected metrics'
	);
end $$;

set constraints all immediate;
rollback;
