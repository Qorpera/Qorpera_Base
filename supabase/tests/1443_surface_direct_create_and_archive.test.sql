-- @fixture 924_folder_runtime_base.test.sql until "-- The checks start here"

create function pg_temp.sdca_assert(p_ok boolean, p_msg text)
returns void language plpgsql as $$
begin
	if not coalesce(p_ok, false) then
		raise exception 'surface_direct_create_and_archive: %', p_msg;
	end if;
end $$;

create function pg_temp.sdca_as(p_user_id uuid)
returns void language sql as $$
	select set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', p_user_id)::text, true)::text::void
$$;

set local session_replication_role = replica;
delete from public.qorpera_company_cofounders where profile_id = '92400000-0000-4000-8000-000000000010';
insert into public.qorpera_company_cofounders(profile_id, environment_id, staff_agent_id, created_by_user_id, created_at)
values (
	'92400000-0000-4000-8000-000000000010',
	'92400000-0000-4000-8000-000000000020',
	'92400000-0000-4000-8000-000000000030',
	'92400000-0000-4000-8000-000000000001',
	statement_timestamp()
);
set local session_replication_role = origin;

do $$
declare
	v_owner constant uuid := '92400000-0000-4000-8000-000000000001';
	v_other_owner constant uuid := '14430000-0000-4000-8000-000000000002';
	v_company_a constant uuid := '92400000-0000-4000-8000-000000000010';
	v_company_b constant uuid := '14430000-0000-4000-8000-000000000010';
	v_alice constant uuid := '92400000-0000-4000-8000-000000000030';
	v_bob constant uuid := '92400000-0000-4000-8000-000000000031';
	v_binding jsonb := current_setting('qorpera_test.base_binding')::jsonb;
	v_run_id uuid := (v_binding ->> 'runId')::uuid;
	v_studio jsonb;
	v_webapp jsonb;
	v_code_studio jsonb;
	v_both jsonb;
	v_archived jsonb;
	v_replacement jsonb;
	v_studio_id uuid;
	v_webapp_id uuid;
	v_code_studio_id uuid;
	v_both_id uuid;
	v_other_surface_id uuid;
	v_ops_id uuid;
	v_site_id uuid;
	v_studio_session uuid;
	v_webapp_session uuid;
	v_auto_studio uuid;
	v_auto_ops uuid;
	v_obs jsonb;
	v_op text;
	v_errcode text;
	v_errmsg text;
begin
	update public.qorpera_surface_settings set enabled = true, updated_at = clock_timestamp() where singleton = true;

	perform pg_temp.sdca_assert(
		to_regprocedure('public.qorpera_approve_proposed_surface(uuid)') is null,
		'qorpera_approve_proposed_surface must be dropped'
	);

	perform pg_temp.sdca_assert(
		has_function_privilege('service_role', 'public.qorpera_native_surface_archive(jsonb,uuid,text)', 'EXECUTE')
		and not has_function_privilege('authenticated', 'public.qorpera_native_surface_archive(jsonb,uuid,text)', 'EXECUTE')
		and not has_function_privilege('anon', 'public.qorpera_native_surface_archive(jsonb,uuid,text)', 'EXECUTE')
		and not has_function_privilege('public', 'public.qorpera_native_surface_archive(jsonb,uuid,text)', 'EXECUTE')
		and not has_function_privilege('qorpera_secret_broker', 'public.qorpera_native_surface_archive(jsonb,uuid,text)', 'EXECUTE'),
		'qorpera_native_surface_archive is service_role only'
	);

	perform pg_temp.sdca_assert(
		exists (
			select 1 from public.qorpera_native_host_calls
			where name = 'qorpera_native_surface_archive' and scope = 'binding'
		),
		'qorpera_native_surface_archive is registered in qorpera_native_host_calls with binding scope'
	);

	perform pg_temp.sdca_assert(
		position('''proposed''' in pg_get_functiondef('public.qorpera_ensure_data_surface_on_database_toml()'::regprocedure)) = 0
		and position('''proposed''' in pg_get_functiondef('public.qorpera_apply_surface_migration(uuid,text[],jsonb,text[])'::regprocedure)) = 0,
		'dead proposed checks are removed from data surface trigger and surface migration'
	);

	begin
		insert into public.qorpera_surfaces(
			profile_id, slug, title, surface_group, archetype, status, icon, source_kind, preview_mode
		)
		values (
			v_company_a, 'rejected-proposed', 'Rejected Proposed', 'products', 'studio', 'proposed', 'page', 'folder', 'studio_overlay'
		);
		perform pg_temp.sdca_assert(false, 'status check constraint must reject proposed');
	exception when check_violation then
		null;
	end;

	begin
		insert into public.qorpera_surfaces(
			profile_id, slug, title, surface_group, archetype, status, publish_status, icon, source_kind, preview_mode
		)
		values (
			v_company_a, 'rejected-pub', 'Rejected Pub', 'products', 'studio', 'active', 'bogus', 'page', 'folder', 'studio_overlay'
		);
		perform pg_temp.sdca_assert(false, 'publish_status check constraint must remain intact');
	exception when check_violation then
		null;
	end;

	insert into auth.users(id, email) values (v_other_owner, 'other-1443@example.test');
	insert into public.qorpera_profiles(id, name, created_by_user_id) values (v_company_b, 'Other Co 1443', v_other_owner);
	insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role)
	values (v_company_b, v_other_owner, 'other-1443@example.test', 'Other Owner', 'owner');

	perform pg_temp.sdca_as(v_owner);
	set local role authenticated;
	perform public.qorpera_bootstrap_company_surfaces(v_company_a);
	reset role;

	select id into strict v_ops_id
	from public.qorpera_surfaces
	where profile_id = v_company_a and slug = 'money';

	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;

	v_studio := public.qorpera_native_surface_propose(
		v_company_a, 'server-analytics', 'Server Analytics', 'products', 'studio', 'folder',
		'figure:bars', null, null, 'studio_overlay', 'Folder analytics', 'dashboard', null, false, false
	);
	v_webapp := public.qorpera_native_surface_propose(
		v_company_a, 'server-analytics-app', 'Server Analytics', 'products', 'live_build', 'code_repo',
		'figure:bars', null, null, 'static_site', 'Live analytics app', 'web_app', null, false, false
	);
	v_code_studio := public.qorpera_native_surface_propose(
		v_company_a, 'code-studio-site', 'Code Studio', 'products', 'studio', 'code_repo',
		'figure:page', 'surfaces/code-studio-site', null, 'static_site', 'Code-backed studio', 'custom', null, false, false
	);
	v_both := public.qorpera_propose_surface(
		v_company_a, 'temp-board', 'Temp Board', 'products', 'studio', 'folder',
		'figure:board', null, null, 'studio_overlay', 'Temporary board', 'custom', null, false, false
	);
	v_other_surface_id := (public.qorpera_native_surface_propose(
		v_company_b, 'other-app', 'Other App', 'products', 'studio', 'folder',
		'figure:page', null, null, 'studio_overlay', null, 'custom', null, false, false
	) ->> 'id')::uuid;
	reset role;

	v_studio_id := (v_studio ->> 'id')::uuid;
	v_webapp_id := (v_webapp ->> 'id')::uuid;
	v_code_studio_id := (v_code_studio ->> 'id')::uuid;
	v_both_id := (v_both ->> 'id')::uuid;

	perform pg_temp.sdca_assert(
		v_studio ->> 'status' = 'active'
		and v_webapp ->> 'status' = 'active'
		and v_code_studio ->> 'status' = 'active'
		and v_both ->> 'status' = 'active'
		and nullif(v_webapp ->> 'siteSlug', '') is not null
		and nullif(v_webapp ->> 'liveUrl', '') is not null
		and (select site_id from public.qorpera_surfaces where id = v_webapp_id) is not null
		and (select site_id from public.qorpera_surfaces where id = v_code_studio_id) is not null,
		'native_surface_propose and propose_surface always create active surfaces and provision live_build/code_repo sites immediately'
	);

	select site_id into strict v_site_id from public.qorpera_surfaces where id = v_webapp_id;
	update public.qorpera_company_sites set is_public = true where id = v_site_id;

	perform pg_temp.sdca_as(v_owner);
	set local role authenticated;
	v_studio_session := (public.qorpera_start_surface_session(v_studio_id, 'Draft chart', 'Chart') ->> 'id')::uuid;
	v_webapp_session := (public.qorpera_start_surface_session(v_webapp_id, 'Build live view', 'Live view') ->> 'id')::uuid;
	v_auto_studio := (public.qorpera_create_surface_automation(
		v_company_a, 'Hourly check', 'Refresh stats', 'Every hour', 'server-analytics'
	) ->> 'id')::uuid;
	v_auto_ops := (public.qorpera_create_surface_automation(
		v_company_a, 'Daily money check', 'Check cash', 'Every day', 'money'
	) ->> 'id')::uuid;
	reset role;

	set local session_replication_role = replica;
	update public.qorpera_company_cofounders set staff_agent_id = v_bob where profile_id = v_company_a;
	set local session_replication_role = origin;

	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	begin
		perform public.qorpera_native_surface_archive(v_binding, v_studio_id, null);
		perform pg_temp.sdca_assert(false, 'employee run must not archive surfaces');
	exception when others then
		get stacked diagnostics v_errcode = returned_sqlstate, v_errmsg = message_text;
		perform pg_temp.sdca_assert(
			v_errcode = '42501' and v_errmsg = 'Only the Co-Founder can archive interfaces',
			'expected 42501 for employee run, got ' || v_errcode || ': ' || v_errmsg
		);
	end;
	reset role;

	perform pg_temp.sdca_assert(
		(select status from public.qorpera_surfaces where id = v_studio_id) = 'active',
		'refused employee archive leaves surface active'
	);

	set local session_replication_role = replica;
	update public.qorpera_company_cofounders set staff_agent_id = v_alice where profile_id = v_company_a;
	insert into public.qorpera_agent_sends(
		event_id, run_id, session_id, assignment_id, idempotency_key, phase, text_sha256, body_sha256
	)
	values (
		'14430000-0000-4000-8000-0000000000f1',
		v_run_id,
		(select session_id from public.qorpera_execution_runs where id = v_run_id),
		(v_binding ->> 'assignmentId')::uuid,
		'sdca-final-check',
		'final',
		repeat('a', 64),
		repeat('b', 64)
	);
	set local session_replication_role = origin;

	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	begin
		perform public.qorpera_native_surface_archive(v_binding, v_studio_id, null);
		perform pg_temp.sdca_assert(false, 'run after final send must refuse surface archive');
	exception when others then
		get stacked diagnostics v_errcode = returned_sqlstate, v_errmsg = message_text;
		perform pg_temp.sdca_assert(
			v_errcode = '55000' and v_errmsg = 'Wake public output is already final',
			'expected 55000 from qorpera_assert_wake_work_allowed, got ' || v_errcode || ': ' || v_errmsg
		);
	end;
	reset role;
	delete from public.qorpera_agent_sends where event_id = '14430000-0000-4000-8000-0000000000f1';

	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	v_archived := public.qorpera_native_surface_archive(v_binding, null, '  Server-Analytics  ');
	reset role;
	perform pg_temp.sdca_assert(
		v_archived ->> 'id' = v_studio_id::text
		and v_archived ->> 'slug' = 'server-analytics'
		and v_archived ->> 'status' = 'archived',
		'archives surface by slug'
	);
	perform pg_temp.sdca_assert(
		(select status from public.qorpera_surfaces where id = v_studio_id) = 'archived'
		and (select state from public.qorpera_surface_sessions where id = v_studio_session) = 'discarded'
		and not exists (select 1 from public.qorpera_surface_automations where id = v_auto_studio),
		'archiving by slug stops open sessions and removes scheduled automations'
	);

	set local role service_role;
	v_archived := public.qorpera_native_surface_archive(v_binding, v_webapp_id, null);
	reset role;
	perform pg_temp.sdca_assert(
		v_archived ->> 'id' = v_webapp_id::text
		and v_archived ->> 'status' = 'archived'
		and (select state from public.qorpera_surface_sessions where id = v_webapp_session) = 'discarded'
		and not (select is_public from public.qorpera_company_sites where id = v_site_id),
		'archiving live_build surface by id closes its public site and discards sessions'
	);

	set local role service_role;
	v_archived := public.qorpera_native_surface_archive(v_binding, v_webapp_id, null);
	perform pg_temp.sdca_assert(
		v_archived ->> 'status' = 'archived',
		'archiving an already-archived surface is idempotent'
	);

	v_archived := public.qorpera_native_surface_archive(v_binding, v_both_id, 'temp-board');
	perform pg_temp.sdca_assert(
		v_archived ->> 'id' = v_both_id::text and v_archived ->> 'status' = 'archived',
		'archiving with matching id and slug succeeds'
	);

	begin
		perform public.qorpera_native_surface_archive(v_binding, v_both_id, 'wrong-slug');
		perform pg_temp.sdca_assert(false, 'mismatched id and slug must fail');
	exception when others then
		get stacked diagnostics v_errcode = returned_sqlstate;
		perform pg_temp.sdca_assert(v_errcode = 'P0002', 'expected P0002 for mismatched id/slug, got ' || v_errcode);
	end;

	begin
		perform public.qorpera_native_surface_archive(v_binding, v_other_surface_id, null);
		perform pg_temp.sdca_assert(false, 'cross-company archive must fail');
	exception when others then
		get stacked diagnostics v_errcode = returned_sqlstate;
		perform pg_temp.sdca_assert(v_errcode = 'P0002', 'expected P0002 for cross-company archive, got ' || v_errcode);
	end;

	begin
		perform public.qorpera_native_surface_archive(v_binding, null, null);
		perform pg_temp.sdca_assert(false, 'missing id and slug must fail');
	exception when others then
		get stacked diagnostics v_errcode = returned_sqlstate;
		perform pg_temp.sdca_assert(v_errcode = '22023', 'expected 22023 when both id and slug are null, got ' || v_errcode);
	end;

	begin
		perform public.qorpera_native_surface_archive(v_binding, v_both_id, '   ');
		perform pg_temp.sdca_assert(false, 'blank slug must fail');
	exception when others then
		get stacked diagnostics v_errcode = returned_sqlstate;
		perform pg_temp.sdca_assert(v_errcode = '22023', 'expected 22023 for blank slug, got ' || v_errcode);
	end;

	begin
		perform public.qorpera_native_surface_archive(v_binding, v_ops_id, null);
		perform pg_temp.sdca_assert(false, 'built-in ops surface must not be archived');
	exception when others then
		get stacked diagnostics v_errcode = returned_sqlstate, v_errmsg = message_text;
		perform pg_temp.sdca_assert(
			v_errcode = '55000' and v_errmsg = 'A built-in interface cannot be deleted',
			'expected 55000 for built-in ops archive, got ' || v_errcode || ': ' || v_errmsg
		);
	end;
	reset role;
	perform pg_temp.sdca_assert(
		(select status from public.qorpera_surfaces where id = v_ops_id) = 'active'
		and exists (select 1 from public.qorpera_surface_automations where id = v_auto_ops),
		'refused built-in archive leaves surface and automation untouched'
	);

	set local role service_role;
	begin
		perform public.qorpera_native_surface_propose(
			v_company_a, 'server-analytics', 'Server Analytics Again', 'products', 'live_build', 'code_repo'
		);
		perform pg_temp.sdca_assert(false, 'recreating deleted slug must fail');
	exception when others then
		get stacked diagnostics v_errcode = returned_sqlstate, v_errmsg = message_text;
		perform pg_temp.sdca_assert(
			v_errcode = '55000' and v_errmsg = 'An interface with this slug was deleted; create it under another slug',
			'expected 55000 for deleted slug recreate, got ' || v_errcode || ': ' || v_errmsg
		);
	end;

	v_replacement := public.qorpera_native_surface_propose(
		v_company_a, 'server-analytics-v2', 'Server Analytics', 'products', 'live_build', 'code_repo'
	);
	perform pg_temp.sdca_assert(
		v_replacement ->> 'status' = 'active' and v_replacement ->> 'slug' = 'server-analytics-v2',
		'creating replacement surface under new slug activates immediately'
	);

	foreach v_op in array array['create_surface', 'archive_surface', 'propose_surface'] loop
		v_obs := public.qorpera_record_runtime_observation(v_run_id, jsonb_build_object(
			'schema', 'qorpera.runtime-observation/v1',
			'attemptId', extensions.gen_random_uuid(),
			'parentAttemptId', null,
			'assignmentId', null,
			'phase', 'finish',
			'operation', v_op,
			'logicalOperationSha256', repeat('a', 64),
			'observedAt', '2026-12-03T10:00:00.000Z',
			'durationMs', 10,
			'status', 'succeeded',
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
		perform pg_temp.sdca_assert(
			v_obs ->> 'schema' = 'qorpera.runtime-observation-receipt/v1',
			'observation vocabulary must admit ' || v_op || ': ' || v_obs::text
		);
	end loop;

	begin
		perform public.qorpera_record_runtime_observation(v_run_id, jsonb_build_object(
			'schema', 'qorpera.runtime-observation/v1',
			'attemptId', extensions.gen_random_uuid(),
			'parentAttemptId', null,
			'assignmentId', null,
			'phase', 'finish',
			'operation', 'bogus_surface_op',
			'logicalOperationSha256', repeat('d', 64),
			'observedAt', '2026-12-03T10:00:03.000Z',
			'durationMs', 10,
			'status', 'succeeded',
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
		perform pg_temp.sdca_assert(false, 'unknown observation operation must be rejected');
	exception when others then
		get stacked diagnostics v_errcode = returned_sqlstate, v_errmsg = message_text;
		perform pg_temp.sdca_assert(
			v_errcode = '22023' and v_errmsg = 'Runtime observation is invalid',
			'unknown operation must raise 22023, got ' || v_errcode || ': ' || v_errmsg
		);
	end;

	reset role;
end $$;

rollback;
