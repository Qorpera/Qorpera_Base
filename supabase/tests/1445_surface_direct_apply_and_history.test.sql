-- @fixture 856_folder_company_creation.test.sql until "-- 4. No usable login"

create function pg_temp.sdah_assert(p_ok boolean, p_msg text)
returns void language plpgsql as $$
begin
	if not coalesce(p_ok, false) then
		raise exception 'surface_direct_apply_and_history: %', p_msg;
	end if;
end $$;

create function pg_temp.sdah_as(p_user_id uuid)
returns void language sql as $$
	select set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', p_user_id)::text, true)::text::void
$$;

do $$
declare
	v_claim jsonb := current_setting('qorpera_test.claim')::jsonb;
	v_owner constant uuid := '85600000-0000-4000-8000-000000000001';
	v_viewer constant uuid := '14450000-0000-4000-8000-000000000002';
	v_outsider constant uuid := '14450000-0000-4000-8000-000000000003';
	v_company uuid := (v_claim ->> 'profileId')::uuid;
	v_folder_surface uuid;
	v_dash_surface uuid;
	v_website_surface uuid;
	v_webapp_surface uuid;
	v_ws jsonb;
	v_sess_f1 uuid;
	v_sess_f2 uuid;
	v_sess_f3 uuid;
	v_sess_qa uuid;
	v_sess_fail uuid;
	v_sess_d1 uuid;
	v_sess_web uuid;
	v_sess_app uuid;
	v_lease uuid;
	v_c1 uuid;
	v_c2 uuid;
	v_c3 uuid;
	v_cfail uuid;
	v_cd1 uuid;
	v_cweb uuid;
	v_capp uuid;
	v_claimed jsonb;
	v_job jsonb;
	v_job_id uuid;
	v_job_lease uuid;
	v_snap jsonb;
	v_step jsonb;
	v_rev_before integer;
	v_rev_after integer;
	v_sha0 constant text := repeat('0', 39) || '1';
	v_sha1 constant text := repeat('1', 40);
	v_sha2 constant text := repeat('2', 40);
	v_sha3 constant text := repeat('3', 40);
	v_errcode text;
begin
	perform pg_temp.sdah_assert(
		not has_table_privilege('anon', 'public.qorpera_surface_revisions', 'SELECT')
		and not has_table_privilege('authenticated', 'public.qorpera_surface_revisions', 'SELECT')
		and not has_table_privilege('service_role', 'public.qorpera_surface_revisions', 'SELECT'),
		'qorpera_surface_revisions must be private'
	);
	perform pg_temp.sdah_assert(
		has_function_privilege('authenticated', 'public.qorpera_step_surface_history(uuid,text)', 'EXECUTE')
		and not has_function_privilege('anon', 'public.qorpera_step_surface_history(uuid,text)', 'EXECUTE')
		and not has_function_privilege('service_role', 'public.qorpera_step_surface_history(uuid,text)', 'EXECUTE'),
		'qorpera_step_surface_history must be authenticated-only'
	);
	perform pg_temp.sdah_assert(
		has_function_privilege('service_role', 'public.qorpera_surface_save_folder_snapshot(uuid,uuid,text,text,uuid[],jsonb,jsonb,jsonb,jsonb)', 'EXECUTE')
		and not has_function_privilege('authenticated', 'public.qorpera_surface_save_folder_snapshot(uuid,uuid,text,text,uuid[],jsonb,jsonb,jsonb,jsonb)', 'EXECUTE')
		and not has_function_privilege('anon', 'public.qorpera_surface_save_folder_snapshot(uuid,uuid,text,text,uuid[],jsonb,jsonb,jsonb,jsonb)', 'EXECUTE'),
		'qorpera_surface_save_folder_snapshot must be service_role-only'
	);
	perform pg_temp.sdah_assert(
		not has_function_privilege('authenticated', 'public.qorpera_surface_is_direct_apply(text,text,text,text,text)', 'EXECUTE')
		and not has_function_privilege('authenticated', 'public.qorpera_surface_history_json(public.qorpera_surfaces)', 'EXECUTE'),
		'direct-apply and history helpers must be private'
	);

	perform pg_temp.sdah_assert(
		public.qorpera_surface_is_direct_apply('studio', 'folder', 'identity', 'identity', 'sparkle')
		and public.qorpera_surface_is_direct_apply('studio', 'folder', 'strategy', 'strategy', 'figure:lighthouse')
		and public.qorpera_surface_is_direct_apply('live_build', 'code_repo', 'dashboard', 'server-analytics', 'chart')
		and public.qorpera_surface_is_direct_apply('live_build', 'code_repo', 'custom', 'internal-tool', 'star')
		and not public.qorpera_surface_is_direct_apply('live_build', 'code_repo', 'custom', 'marketing-site', 'globe')
		and not public.qorpera_surface_is_direct_apply('live_build', 'code_repo', 'custom', 'uip-site', 'page')
		and not public.qorpera_surface_is_direct_apply('live_build', 'code_repo', 'website', 'website', 'globe')
		and not public.qorpera_surface_is_direct_apply('live_build', 'code_repo', 'web_app', 'web-app', 'spark')
		and not public.qorpera_surface_is_direct_apply('live_build', 'code_repo', 'mobile_app', 'mobile-app', 'phone')
		and not public.qorpera_surface_is_direct_apply('live_build', 'code_repo', 'desktop_app', 'desktop-app', 'window')
		and not public.qorpera_surface_is_direct_apply('ops', 'native_ops', 'inbox', 'inbox', 'mail'),
		'direct-apply predicate must match studio/folder and live_build/code_repo dashboard|custom effective look kinds only'
	);

	update public.qorpera_surface_settings set enabled = true, updated_at = clock_timestamp() where singleton = true;

	insert into auth.users(id, email) values
		(v_viewer, 'viewer-1445@example.test'),
		(v_outsider, 'outsider-1445@example.test');
	insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role)
	values (v_company, v_viewer, 'viewer-1445@example.test', 'Vera Viewer', 'viewer');

	perform pg_temp.sdah_as(v_owner);
	set local role authenticated;
	v_folder_surface := (public.qorpera_create_surface(
		v_company, 'Identity', 'identity', 'studio', 'identity', 'sparkle', '#d76f45', null, 'identity', false
	) ->> 'id')::uuid;
	v_dash_surface := (public.qorpera_create_surface(
		v_company, 'Server Analytics', 'server-analytics', 'live_build', 'dashboard', 'chart', '#2563eb', null, null, false
	) ->> 'id')::uuid;
	v_website_surface := (public.qorpera_create_surface(
		v_company, 'Website', 'website', 'live_build', 'website', 'globe', '#111111', null, null, false
	) ->> 'id')::uuid;
	v_webapp_surface := (public.qorpera_create_surface(
		v_company, 'Web App', 'web-app', 'live_build', 'web_app', 'grid', '#0ea5e9', null, null, false
	) ->> 'id')::uuid;
	reset role;

	update public.qorpera_surfaces
	set repository_key = 'surfaces/server-analytics', live_head_sha = v_sha0
	where id = v_dash_surface;
	update public.qorpera_surfaces
	set repository_key = 'surfaces/website', live_head_sha = v_sha0
	where id = v_website_surface;
	update public.qorpera_surfaces
	set repository_key = 'surfaces/web-app', live_head_sha = v_sha0
	where id = v_webapp_surface;

	perform pg_temp.sdah_as(v_owner);
	set local role authenticated;
	v_ws := public.qorpera_get_surface_workspace(v_folder_surface);
	perform pg_temp.sdah_assert(
		(v_ws #>> '{surface,directApply}')::boolean = true
		and (v_ws #>> '{surface,history,cursorSeq}')::integer = 0
		and (v_ws #>> '{surface,history,canBack}')::boolean = false
		and (v_ws #>> '{surface,history,canForward}')::boolean = false
		and (v_ws #>> '{surface,history,busy}')::boolean = false,
		'folder surface summary exposes directApply=true and initial empty history'
	);
	v_ws := public.qorpera_get_surface_workspace(v_dash_surface);
	perform pg_temp.sdah_assert(
		(v_ws #>> '{surface,directApply}')::boolean = true
		and (v_ws #>> '{surface,history,cursorSeq}')::integer = 0,
		'dashboard code_repo surface summary exposes directApply=true and history'
	);
	v_ws := public.qorpera_get_surface_workspace(v_website_surface);
	perform pg_temp.sdah_assert(
		(v_ws #>> '{surface,directApply}')::boolean = false
		and jsonb_typeof(v_ws #> '{surface,history}') = 'null',
		'website surface summary exposes directApply=false and null history'
	);
	v_ws := public.qorpera_get_surface_workspace(v_webapp_surface);
	perform pg_temp.sdah_assert(
		(v_ws #>> '{surface,directApply}')::boolean = false
		and jsonb_typeof(v_ws #> '{surface,history}') = 'null',
		'web_app surface summary exposes directApply=false and null history'
	);
	reset role;

	perform pg_temp.sdah_as(v_owner);
	set local role authenticated;
	v_sess_f1 := (public.qorpera_start_surface_session(v_folder_surface, 'Draft brand brief', 'Brand brief') ->> 'id')::uuid;
	reset role;

	v_lease := extensions.gen_random_uuid();
	update public.qorpera_surface_sessions
	set state = 'running', lease_token = v_lease, lease_expires_at = clock_timestamp() + interval '5 minutes'
	where id = v_sess_f1;

	set local role service_role;
	v_c1 := (public.qorpera_native_surface_record_change(
		v_company, v_sess_f1, 'Initial brand brief', 'Adds identity/brief.md.',
		'folder_patch', null, null, '{}'::uuid[], array['brief.md'], null,
		jsonb_build_array(jsonb_build_object('op', 'write_text', 'path', 'brief.md', 'content', '# Brand v1')),
		false, v_lease, null, null
	) ->> 'changeId')::uuid;
	perform public.qorpera_surface_complete_session_turn(v_sess_f1, 'ready', 'Applied brand brief.', null, null, null, v_lease);
	reset role;

	perform pg_temp.sdah_assert(
		(select status from public.qorpera_surface_changes where id = v_c1) = 'merging'
		and exists (
			select 1 from public.qorpera_surface_jobs j
			where j.surface_id = v_folder_surface
				and j.kind = 'land_change'
				and j.status = 'queued'
				and (j.payload ->> 'directApply')::boolean = true
				and (j.payload ->> 'autoPublish')::boolean = false
		),
		'folder direct-apply turn auto-enqueues land_change on ready without autoPublish'
	);

	set local role service_role;
	v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(8, 'folder');
	perform pg_temp.sdah_assert(jsonb_array_length(v_claimed -> 'merges') = 1, 'folder lane claims direct-apply land_change');
	v_job := v_claimed -> 'merges' -> 0;
	v_job_id := (v_job ->> 'jobId')::uuid;
	v_job_lease := (v_job ->> 'leaseToken')::uuid;

	perform public.qorpera_surface_save_folder_snapshot(
		v_company, v_folder_surface, 'merge:' || v_job_id::text, 'identity', array[v_c1],
		jsonb_build_object('identity/brief.md', null),
		jsonb_build_object('identity/brief.md', 'v1'),
		jsonb_build_object('identity/brief.md', repeat('a', 64)),
		jsonb_build_object('identity/brief.md', '# Brand v1')
	);
	v_snap := public.qorpera_surface_load_folder_snapshot(v_company, v_folder_surface, null, 'merge:' || v_job_id::text);
	perform pg_temp.sdah_assert(
		v_snap #>> '{filesAfter,identity/brief.md}' = '# Brand v1'
		and jsonb_typeof(v_snap #> '{filesBefore,identity/brief.md}') = 'null',
		'folder snapshot saves and loads filesAfter alongside filesBefore'
	);

	perform public.qorpera_surface_complete_merge(
		v_job_id, 'landed', null, null, null, null, null,
		jsonb_build_object('snapshotId', 'merge:' || v_job_id::text, 'folderRoot', 'identity', 'changeIds', jsonb_build_array(v_c1)),
		v_job_lease
	);
	reset role;

	perform pg_temp.sdah_assert(
		(select status from public.qorpera_surface_changes where id = v_c1) = 'merged'
		and (select published_at is not null from public.qorpera_surface_changes where id = v_c1)
		and (select unpublished_change_count from public.qorpera_surfaces where id = v_folder_surface) = 0
		and (select history_cursor_seq from public.qorpera_surfaces where id = v_folder_surface) = 1
		and (select state from public.qorpera_surface_sessions where id = v_sess_f1) = 'completed'
		and not exists (
			select 1 from public.qorpera_surface_jobs where surface_id = v_folder_surface and kind = 'publish_surface'
		),
		'folder direct-apply land marks published, records revision 1, skips publish_surface, and completes session'
	);

	perform pg_temp.sdah_as(v_owner);
	set local role authenticated;
	v_sess_f2 := (public.qorpera_start_surface_session(v_folder_surface, 'Refine brand brief', 'Refine brief') ->> 'id')::uuid;
	reset role;
	v_lease := extensions.gen_random_uuid();
	update public.qorpera_surface_sessions
	set state = 'running', lease_token = v_lease, lease_expires_at = clock_timestamp() + interval '5 minutes'
	where id = v_sess_f2;
	set local role service_role;
	v_c2 := (public.qorpera_native_surface_record_change(
		v_company, v_sess_f2, 'Sharper headline', 'Updates identity/brief.md to v2.',
		'folder_patch', null, null, '{}'::uuid[], array['brief.md'], null,
		jsonb_build_array(jsonb_build_object('op', 'write_text', 'path', 'brief.md', 'content', '# Brand v2')),
		false, v_lease, null, null
	) ->> 'changeId')::uuid;
	perform public.qorpera_surface_complete_session_turn(v_sess_f2, 'ready', 'Updated headline.', null, null, null, v_lease);
	v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(8, 'folder');
	v_job := v_claimed -> 'merges' -> 0;
	v_job_id := (v_job ->> 'jobId')::uuid;
	v_job_lease := (v_job ->> 'leaseToken')::uuid;
	perform public.qorpera_surface_save_folder_snapshot(
		v_company, v_folder_surface, 'merge:' || v_job_id::text, 'identity', array[v_c2],
		jsonb_build_object('identity/brief.md', '# Brand v1'),
		jsonb_build_object('identity/brief.md', 'v2'),
		jsonb_build_object('identity/brief.md', repeat('b', 64)),
		jsonb_build_object('identity/brief.md', '# Brand v2')
	);
	perform public.qorpera_surface_complete_merge(
		v_job_id, 'landed', null, null, null, null, null,
		jsonb_build_object('snapshotId', 'merge:' || v_job_id::text, 'folderRoot', 'identity', 'changeIds', jsonb_build_array(v_c2)),
		v_job_lease
	);
	reset role;

	perform pg_temp.sdah_as(v_viewer);
	set local role authenticated;
	begin
		perform public.qorpera_step_surface_history(v_folder_surface, 'back');
		perform pg_temp.sdah_assert(false, 'viewer must not step surface history');
	exception when others then
		get stacked diagnostics v_errcode = returned_sqlstate;
		perform pg_temp.sdah_assert(v_errcode = '42501', 'viewer step history must fail with 42501, got ' || coalesce(v_errcode, 'null'));
	end;
	reset role;

	perform pg_temp.sdah_as(v_outsider);
	set local role authenticated;
	begin
		perform public.qorpera_step_surface_history(v_folder_surface, 'back');
		perform pg_temp.sdah_assert(false, 'outsider must not step surface history');
	exception when others then
		get stacked diagnostics v_errcode = returned_sqlstate;
		perform pg_temp.sdah_assert(v_errcode = '42501', 'outsider step history must fail with 42501, got ' || coalesce(v_errcode, 'null'));
	end;
	reset role;

	perform pg_temp.sdah_as(v_owner);
	set local role authenticated;
	begin
		perform public.qorpera_step_surface_history(v_website_surface, 'back');
		perform pg_temp.sdah_assert(false, 'non-direct-apply surface must reject step history');
	exception when others then
		get stacked diagnostics v_errcode = returned_sqlstate;
		perform pg_temp.sdah_assert(v_errcode = '22023', 'non-direct-apply step history must fail with 22023, got ' || coalesce(v_errcode, 'null'));
	end;

	reset role;
	select folder_revision into v_rev_before from public.qorpera_surfaces where id = v_folder_surface;
	perform pg_temp.sdah_as(v_owner);
	set local role authenticated;
	v_step := public.qorpera_step_surface_history(v_folder_surface, 'back');
	perform pg_temp.sdah_assert(
		(v_step ->> 'direction') = 'back'
		and (v_step ->> 'fromSeq')::integer = 2
		and (v_step ->> 'toSeq')::integer = 1
		and (v_step #>> '{history,busy}')::boolean = true,
		'step back queues restore_history job and marks history busy: ' || v_step::text
	);

	begin
		perform public.qorpera_step_surface_history(v_folder_surface, 'back');
		perform pg_temp.sdah_assert(false, 'concurrent step history while busy must be rejected');
	exception when others then
		get stacked diagnostics v_errcode = returned_sqlstate;
		perform pg_temp.sdah_assert(v_errcode = '55000', 'busy step history must fail with 55000, got ' || coalesce(v_errcode, 'null'));
	end;
	reset role;

	set local role service_role;
	v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(8, 'folder');
	perform pg_temp.sdah_assert(
		jsonb_array_length(v_claimed -> 'merges') = 1
		and (v_claimed #>> '{merges,0,kind}') = 'restore_history'
		and (v_claimed #>> '{merges,0,payload,applySide}') = 'before',
		'folder lane claims restore_history back job with applySide=before'
	);
	perform public.qorpera_surface_complete_merge(
		(v_claimed #>> '{merges,0,jobId}')::uuid,
		'landed', null, null, null, null, null, null,
		(v_claimed #>> '{merges,0,leaseToken}')::uuid
	);
	reset role;

	select folder_revision into v_rev_after from public.qorpera_surfaces where id = v_folder_surface;
	perform pg_temp.sdah_as(v_owner);
	set local role authenticated;
	v_ws := public.qorpera_get_surface_workspace(v_folder_surface);
	perform pg_temp.sdah_assert(
		v_rev_after = v_rev_before + 1
		and (v_ws #>> '{surface,history,cursorSeq}')::integer = 1
		and (v_ws #>> '{surface,history,totalCount}')::integer = 2
		and (v_ws #>> '{surface,history,canBack}')::boolean = true
		and (v_ws #>> '{surface,history,canForward}')::boolean = true
		and (v_ws #>> '{surface,history,backTitle}') = 'Initial brand brief'
		and (v_ws #>> '{surface,history,forwardTitle}') = 'Sharper headline'
		and (v_ws #>> '{surface,history,busy}')::boolean = false,
		'after stepping back, history cursor moves to 1 with both back and forward available'
	);

	v_step := public.qorpera_step_surface_history(v_folder_surface, 'forward');
	perform pg_temp.sdah_assert(
		(v_step ->> 'direction') = 'forward'
		and (v_step ->> 'fromSeq')::integer = 1
		and (v_step ->> 'toSeq')::integer = 2,
		'step forward queues restore_history job to seq 2'
	);
	reset role;

	set local role service_role;
	v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(8, 'folder');
	perform pg_temp.sdah_assert(
		(v_claimed #>> '{merges,0,kind}') = 'restore_history'
		and (v_claimed #>> '{merges,0,payload,applySide}') = 'after',
		'folder lane claims restore_history forward job with applySide=after'
	);
	perform public.qorpera_surface_complete_merge(
		(v_claimed #>> '{merges,0,jobId}')::uuid,
		'landed', null, null, null, null, null, null,
		(v_claimed #>> '{merges,0,leaseToken}')::uuid
	);
	reset role;

	perform pg_temp.sdah_as(v_owner);
	set local role authenticated;
	v_step := public.qorpera_step_surface_history(v_folder_surface, 'back');
	reset role;
	set local role service_role;
	v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(8, 'folder');
	perform public.qorpera_surface_complete_merge(
		(v_claimed #>> '{merges,0,jobId}')::uuid,
		'landed', null, null, null, null, null, null,
		(v_claimed #>> '{merges,0,leaseToken}')::uuid
	);
	reset role;

	perform pg_temp.sdah_as(v_owner);
	set local role authenticated;
	v_sess_f3 := (public.qorpera_start_surface_session(v_folder_surface, 'Try calm tone', 'Calm tone') ->> 'id')::uuid;
	reset role;
	v_lease := extensions.gen_random_uuid();
	update public.qorpera_surface_sessions
	set state = 'running', lease_token = v_lease, lease_expires_at = clock_timestamp() + interval '5 minutes'
	where id = v_sess_f3;
	set local role service_role;
	v_c3 := (public.qorpera_native_surface_record_change(
		v_company, v_sess_f3, 'Calm brief v3', 'Replaces brief on branch from rev 1.',
		'folder_patch', null, null, '{}'::uuid[], array['brief.md'], null,
		jsonb_build_array(jsonb_build_object('op', 'write_text', 'path', 'brief.md', 'content', '# Calm v3')),
		false, v_lease, null, null
	) ->> 'changeId')::uuid;
	perform public.qorpera_surface_complete_session_turn(v_sess_f3, 'ready', 'Applied calm brief.', null, null, null, v_lease);
	v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(8, 'folder');
	v_job := v_claimed -> 'merges' -> 0;
	v_job_id := (v_job ->> 'jobId')::uuid;
	v_job_lease := (v_job ->> 'leaseToken')::uuid;
	perform public.qorpera_surface_complete_merge(
		v_job_id, 'landed', null, null, null, null, null,
		jsonb_build_object('snapshotId', 'merge:' || v_job_id::text, 'folderRoot', 'identity', 'changeIds', jsonb_build_array(v_c3)),
		v_job_lease
	);
	reset role;

	perform pg_temp.sdah_as(v_owner);
	set local role authenticated;
	v_ws := public.qorpera_get_surface_workspace(v_folder_surface);
	perform pg_temp.sdah_assert(
		(v_ws #>> '{surface,history,cursorSeq}')::integer = 2
		and (v_ws #>> '{surface,history,totalCount}')::integer = 2
		and (v_ws #>> '{surface,history,canForward}')::boolean = false
		and (v_ws #>> '{surface,history,backTitle}') = 'Calm brief v3',
		'editing after stepping back supersedes redo branch and writes new seq 2'
	);

	v_sess_qa := (public.qorpera_start_surface_session(v_folder_surface, 'Explain our colors', 'Color question') ->> 'id')::uuid;
	reset role;
	v_lease := extensions.gen_random_uuid();
	update public.qorpera_surface_sessions
	set state = 'running', lease_token = v_lease, lease_expires_at = clock_timestamp() + interval '5 minutes'
	where id = v_sess_qa;
	set local role service_role;
	perform public.qorpera_surface_complete_session_turn(v_sess_qa, 'ready', 'Primary accent is terracotta.', null, null, null, v_lease);
	reset role;
	perform pg_temp.sdah_assert(
		(select state from public.qorpera_surface_sessions where id = v_sess_qa) = 'ready',
		'text-only Q&A turn on direct-apply surface stays ready so member sees answer'
	);

	perform pg_temp.sdah_as(v_owner);
	set local role authenticated;
	v_sess_fail := (public.qorpera_start_surface_session(v_folder_surface, 'Failing update', 'Fail test') ->> 'id')::uuid;
	reset role;
	v_lease := extensions.gen_random_uuid();
	update public.qorpera_surface_sessions
	set state = 'running', lease_token = v_lease, lease_expires_at = clock_timestamp() + interval '5 minutes'
	where id = v_sess_fail;
	set local role service_role;
	v_cfail := (public.qorpera_native_surface_record_change(
		v_company, v_sess_fail, 'Broken patch', 'Will fail on land.',
		'folder_patch', null, null, '{}'::uuid[], array['brief.md'], null,
		jsonb_build_array(jsonb_build_object('op', 'write_text', 'path', 'brief.md', 'content', '# Broken')),
		false, v_lease, null, null
	) ->> 'changeId')::uuid;
	perform public.qorpera_surface_complete_session_turn(v_sess_fail, 'ready', 'Ready.', null, null, null, v_lease);
	v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(8, 'folder');
	perform public.qorpera_surface_complete_merge(
		(v_claimed #>> '{merges,0,jobId}')::uuid,
		'failed', null, null, null, null, 'Disk write refused', null,
		(v_claimed #>> '{merges,0,leaseToken}')::uuid
	);
	reset role;
	perform pg_temp.sdah_assert(
		(select state from public.qorpera_surface_sessions where id = v_sess_fail) = 'failed',
		'failed direct-apply merge marks non-internal session failed so Running Agents window surfaces it'
	);

	perform pg_temp.sdah_as(v_owner);
	set local role authenticated;
	v_sess_d1 := (public.qorpera_start_surface_session(v_dash_surface, 'Build Node Health tab', 'Node Health') ->> 'id')::uuid;
	reset role;
	v_lease := extensions.gen_random_uuid();
	update public.qorpera_surface_sessions
	set state = 'running', lease_token = v_lease, lease_expires_at = clock_timestamp() + interval '5 minutes'
	where id = v_sess_d1;
	set local role service_role;
	v_cd1 := (public.qorpera_native_surface_record_change(
		v_company, v_sess_d1, 'Node Health tab', 'Adds load, spread, and temperatures.',
		'git_range', v_sha0, v_sha1, '{}'::uuid[], array['server.js'], null, null,
		false, v_lease, null, null
	) ->> 'changeId')::uuid;
	perform public.qorpera_surface_complete_session_turn(v_sess_d1, 'ready', 'Built Node Health tab.', null, null, v_sha1, v_lease);
	reset role;

	perform pg_temp.sdah_assert(
		(select status from public.qorpera_surface_changes where id = v_cd1) = 'merging'
		and exists (
			select 1 from public.qorpera_surface_jobs j
			where j.surface_id = v_dash_surface
				and j.kind = 'land_change'
				and j.status = 'queued'
				and (j.payload ->> 'autoPublish')::boolean = true
				and (j.payload ->> 'directApply')::boolean = true
		),
		'dashboard code_repo direct-apply turn auto-enqueues land_change with autoPublish=true'
	);

	set local role service_role;
	v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(8, 'code_repo');
	perform pg_temp.sdah_assert(jsonb_array_length(v_claimed -> 'merges') = 1, 'code_repo lane claims dashboard land_change');
	perform public.qorpera_surface_complete_merge(
		(v_claimed #>> '{merges,0,jobId}')::uuid,
		'landed', v_sha0, v_sha1, null, null, null, null,
		(v_claimed #>> '{merges,0,leaseToken}')::uuid
	);
	reset role;

	perform pg_temp.sdah_assert(
		(select live_head_sha from public.qorpera_surfaces where id = v_dash_surface) = v_sha1
		and (select history_cursor_seq from public.qorpera_surfaces where id = v_dash_surface) = 1
		and (select publish_status from public.qorpera_surfaces where id = v_dash_surface) = 'publishing'
		and (select state from public.qorpera_surface_sessions where id = v_sess_d1) = 'completed'
		and exists (
			select 1 from public.qorpera_surface_jobs j
			where j.surface_id = v_dash_surface and j.kind = 'publish_surface' and j.status = 'queued'
		),
		'dashboard land_change records rev 1, sets publish_status=publishing, queues publish_surface, completes session'
	);

	perform pg_temp.sdah_as(v_owner);
	set local role authenticated;
	v_step := public.qorpera_step_surface_history(v_dash_surface, 'back');
	perform pg_temp.sdah_assert(
		(v_step ->> 'direction') = 'back'
		and (v_step ->> 'fromSeq')::integer = 1
		and (v_step ->> 'toSeq')::integer = 0,
		'dashboard step back queues restore_history job'
	);
	reset role;

	set local role service_role;
	v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(8, 'code_repo');
	perform pg_temp.sdah_assert(
		jsonb_array_length(v_claimed -> 'merges') = 1
		and (v_claimed #>> '{merges,0,kind}') = 'restore_history'
		and (v_claimed #>> '{merges,0,payload,fromSha}') = v_sha1
		and (v_claimed #>> '{merges,0,payload,targetSha}') = v_sha0
		and (v_claimed #>> '{merges,0,payload,expectMainSha}') = v_sha1
		and jsonb_array_length(v_claimed -> 'publishes') = 0,
		'restore_history blocks publish_surface until complete and carries revision range + expectMainSha'
	);
	perform public.qorpera_surface_complete_merge(
		(v_claimed #>> '{merges,0,jobId}')::uuid,
		'conflicted', null, null, null, array['server.js'], 'Conflict on server.js after out-of-band edit', null,
		(v_claimed #>> '{merges,0,leaseToken}')::uuid
	);
	reset role;

	perform pg_temp.sdah_as(v_owner);
	set local role authenticated;
	v_ws := public.qorpera_get_surface_workspace(v_dash_surface);
	perform pg_temp.sdah_assert(
		(v_ws #>> '{surface,history,cursorSeq}')::integer = 1
		and (v_ws #>> '{surface,history,lastError}') = 'Conflict on server.js after out-of-band edit'
		and (v_ws #>> '{surface,history,lastErrorDirection}') = 'back',
		'conflicted restore_history leaves cursor unchanged and surfaces lastError + direction'
	);
	v_step := public.qorpera_step_surface_history(v_dash_surface, 'back');
	reset role;

	set local role service_role;
	v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(8, 'code_repo');
	perform public.qorpera_surface_complete_merge(
		(v_claimed #>> '{merges,0,jobId}')::uuid,
		'landed', v_sha1, v_sha2, null, null, null, null,
		(v_claimed #>> '{merges,0,leaseToken}')::uuid
	);
	reset role;

	perform pg_temp.sdah_as(v_owner);
	set local role authenticated;
	v_ws := public.qorpera_get_surface_workspace(v_dash_surface);
	perform pg_temp.sdah_assert(
		(v_ws #>> '{surface,history,lastError}') is null
		and (v_ws #>> '{surface,history,lastErrorDirection}') is null,
		'successful restore_history clears prior history lastError'
	);
	reset role;

	perform pg_temp.sdah_assert(
		(select live_head_sha from public.qorpera_surfaces where id = v_dash_surface) = v_sha2
		and (select history_cursor_seq from public.qorpera_surfaces where id = v_dash_surface) = 0,
		'code_repo restore_history back moves cursor to 0 and updates live_head_sha'
	);

	perform pg_temp.sdah_as(v_owner);
	set local role authenticated;
	v_step := public.qorpera_step_surface_history(v_dash_surface, 'forward');
	reset role;
	set local role service_role;
	v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(8, 'code_repo');
	perform pg_temp.sdah_assert(
		(v_claimed #>> '{merges,0,kind}') = 'restore_history'
		and (v_claimed #>> '{merges,0,payload,fromSha}') = v_sha0
		and (v_claimed #>> '{merges,0,payload,targetSha}') = v_sha1
		and (v_claimed #>> '{merges,0,payload,expectMainSha}') = v_sha2,
		'dashboard step forward carries revision range + updated expectMainSha'
	);
	perform public.qorpera_surface_complete_merge(
		(v_claimed #>> '{merges,0,jobId}')::uuid,
		'landed', v_sha2, v_sha3, null, null, null, null,
		(v_claimed #>> '{merges,0,leaseToken}')::uuid
	);
	reset role;
	perform pg_temp.sdah_assert(
		(select live_head_sha from public.qorpera_surfaces where id = v_dash_surface) = v_sha3
		and (select history_cursor_seq from public.qorpera_surfaces where id = v_dash_surface) = 1,
		'code_repo restore_history forward moves cursor back to 1 and updates live_head_sha'
	);

	perform pg_temp.sdah_as(v_owner);
	set local role authenticated;
	v_sess_web := (public.qorpera_start_surface_session(v_website_surface, 'Edit hero', 'Hero') ->> 'id')::uuid;
	v_sess_app := (public.qorpera_start_surface_session(v_webapp_surface, 'Add billing page', 'Billing') ->> 'id')::uuid;
	reset role;

	v_lease := extensions.gen_random_uuid();
	update public.qorpera_surface_sessions
	set state = 'running', lease_token = v_lease, lease_expires_at = clock_timestamp() + interval '5 minutes'
	where id = v_sess_web;
	set local role service_role;
	v_cweb := (public.qorpera_native_surface_record_change(
		v_company, v_sess_web, 'Hero copy', 'Updates hero.', 'git_range', v_sha0, v_sha1,
		'{}'::uuid[], array['index.html'], null, null, false, v_lease, null, null
	) ->> 'changeId')::uuid;
	perform public.qorpera_surface_complete_session_turn(v_sess_web, 'ready', 'Staged hero.', null, null, v_sha1, v_lease);
	reset role;

	v_lease := extensions.gen_random_uuid();
	update public.qorpera_surface_sessions
	set state = 'running', lease_token = v_lease, lease_expires_at = clock_timestamp() + interval '5 minutes'
	where id = v_sess_app;
	set local role service_role;
	v_capp := (public.qorpera_native_surface_record_change(
		v_company, v_sess_app, 'Billing view', 'Adds billing.', 'git_range', v_sha0, v_sha1,
		'{}'::uuid[], array['billing.ts'], null, null, false, v_lease, null, null
	) ->> 'changeId')::uuid;
	perform public.qorpera_surface_complete_session_turn(v_sess_app, 'ready', 'Staged billing.', null, null, v_sha1, v_lease);
	reset role;

	perform pg_temp.sdah_assert(
		(select status from public.qorpera_surface_changes where id = v_cweb) = 'staged'
		and (select status from public.qorpera_surface_changes where id = v_capp) = 'staged'
		and not exists (
			select 1 from public.qorpera_surface_jobs where surface_id in (v_website_surface, v_webapp_surface) and kind = 'land_change'
		),
		'website and web_app remain staged on ready without direct-apply auto-landing'
	);
end $$;
