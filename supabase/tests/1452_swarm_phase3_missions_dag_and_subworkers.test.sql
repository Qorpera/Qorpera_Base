-- @fixture 856_folder_company_creation.test.sql until "-- 4. No usable login"

create function pg_temp.sp3_asking_run(p_company uuid) returns uuid language sql stable security definer as $$
	select id from public.qorpera_execution_runs where profile_id = p_company order by created_at, id limit 1
$$;
select pg_temp.as_service() \g /dev/null
select set_config('qorpera.folder_wake_admission', '', true) \g /dev/null
select public.qorpera_folder_materialize_company((current_setting('qorpera_test.claim')::jsonb ->> 'profileId')::uuid, 16) \g /dev/null
create function pg_temp.sp3_assert(p_condition boolean, p_message text)
returns void language plpgsql as $$
begin
	if not coalesce(p_condition, false) then
		raise exception 'swarm_phase3: %', p_message;
	end if;
end $$;

create function pg_temp.sp3_as(p_user_id uuid)
returns void language sql as $$
	select set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', p_user_id)::text, true)::text::void
$$;

do $$
declare
	v_claim jsonb := current_setting('qorpera_test.claim')::jsonb;
	v_owner constant uuid := '85600000-0000-4000-8000-000000000001';
	v_company uuid := (v_claim ->> 'profileId')::uuid;
	v_api_surface uuid;
	v_web_surface uuid;
	v_mission jsonb;
	v_mission_id uuid;
	v_api_sess uuid;
	v_web_sess uuid;
	v_docs_sess uuid;
	v_claimed jsonb;
	v_lease uuid;
	v_board jsonb;
	v_cursor uuid;
	v_latest uuid;
	v_cross jsonb;
	v_cross_lease uuid;
	v_member_handoff jsonb;
	v_shipped jsonb;
	v_token text;
	v_cancel_m jsonb;
	v_errcode text;
	v_ordered jsonb;
	v_job jsonb;
	v_change_session uuid;
begin
	update public.qorpera_surface_settings set enabled = true, updated_at = clock_timestamp() where singleton = true;

	perform pg_temp.sp3_as(v_owner);
	set local role authenticated;
	v_api_surface := (public.qorpera_create_surface(
		v_company, 'Backend API', 'backend-api', 'live_build', 'web_app', 'pointer', '#0a84ff', null, null, false
	) ->> 'id')::uuid;
	v_web_surface := (public.qorpera_create_surface(
		v_company, 'Customer Web', 'customer-web', 'live_build', 'web_app', 'browser', '#10b981', null, null, false
	) ->> 'id')::uuid;
	reset role;
	update public.qorpera_surfaces set repository_key = 'test/' || slug, live_head_sha = repeat('a', 40)
	where id in (v_api_surface, v_web_surface);

	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;

	perform pg_temp.sp3_assert(
		public.qorpera_worker_validate_depth(null) = 0,
		'root worker depth is 0'
	);

	v_errcode := null;
	begin
		perform public.qorpera_native_mission_create(
			v_company,
			'Cyclic mission',
			'Should fail cycle check',
			null,
			jsonb_build_array(
				jsonb_build_object('taskKey', 'a', 'title', 'A', 'prompt', 'Do A', 'surfaceSlug', 'backend-api', 'dependsOn', jsonb_build_array('b')),
				jsonb_build_object('taskKey', 'b', 'title', 'B', 'prompt', 'Do B', 'surfaceSlug', 'customer-web', 'dependsOn', jsonb_build_array('a'))
			), p_run_id => pg_temp.sp3_asking_run(v_company)
		);
	exception when others then
		v_errcode := sqlstate;
	end;
	perform pg_temp.sp3_assert(v_errcode = '22023', 'rejects cyclic mission DAG');

	v_mission := public.qorpera_native_mission_create(
		v_company,
		'Launch checkout v2',
		'Coordinate API checkout endpoints and Customer Web UI together',
		null,
		jsonb_build_array(
			jsonb_build_object(
				'taskKey', 'api',
				'title', 'Build checkout API',
				'prompt', 'Implement /api/checkout endpoint',
				'surfaceSlug', 'backend-api',
				'claimedPaths', jsonb_build_array('src/api/checkout.ts'),
				'reviewPolicy', 'none'
			),
			jsonb_build_object(
				'taskKey', 'web',
				'title', 'Build checkout UI',
				'prompt', 'Wire checkout screen to /api/checkout',
				'surfaceSlug', 'customer-web',
				'claimedPaths', jsonb_build_array('src/pages/checkout.tsx'),
				'dependsOn', jsonb_build_array('api'),
				'reviewPolicy', 'none'
			),
			jsonb_build_object(
				'taskKey', 'docs',
				'title', 'Update checkout copy',
				'prompt', 'Update checkout FAQ',
				'surfaceSlug', 'customer-web',
				'claimedPaths', jsonb_build_array('src/pages/faq.tsx'),
				'dependsOn', jsonb_build_array('api'),
				'reviewPolicy', 'none'
			)
		), p_run_id => pg_temp.sp3_asking_run(v_company)
	);
	v_mission_id := (v_mission ->> 'id')::uuid;
	perform pg_temp.sp3_assert(
		v_mission ->> 'status' = 'active'
		and v_mission ->> 'contractsPath' = 'QorperaOS/missions/' || v_mission_id::text || '/contracts'
		and jsonb_array_length(v_mission -> 'tasks') = 3,
		'mission created with 3 tasks and contractsPath'
	);

	select (t ->> 'surfaceSessionId')::uuid into v_api_sess
	from jsonb_array_elements(v_mission -> 'tasks') t where t ->> 'taskKey' = 'api';
	select (t ->> 'surfaceSessionId')::uuid into v_web_sess
	from jsonb_array_elements(v_mission -> 'tasks') t where t ->> 'taskKey' = 'web';
	perform pg_temp.sp3_assert(
		v_api_sess is not null and v_web_sess is null,
		'only dependency-free api task is dispatched immediately while web remains pending'
	);

	perform public.qorpera_native_mission_post_note(
		v_company, v_mission_id, 'contracts', 'Checkout API returns { orderId, totalCents }.', 'API Agent', 'agent', null, 'api', 'backend-api'
	);
	perform public.qorpera_native_mission_post_note(
		v_company, v_mission_id, 'lesson', 'Keep money amounts in integer cents.', 'API Agent', 'agent', null, 'api', 'backend-api'
	);
	v_board := public.qorpera_native_mission_read_board(v_company, v_mission_id, 'contracts', 10);
	perform pg_temp.sp3_assert(
		jsonb_array_length(v_board -> 'notes') = 1
		and (v_board -> 'notes' -> 0 ->> 'topic') = 'contracts',
		'blackboard stores and filters notes by topic'
	);

	for i in 1..6 loop
		v_latest := (public.qorpera_native_mission_post_note(
			v_company, v_mission_id, 'schema', repeat('<', 3999) || i::text
		) #>> '{note,id}')::uuid;
	end loop;
	v_board := public.qorpera_native_mission_read_board(v_company, v_mission_id, 'schema', 200);
	v_cursor := (v_board ->> 'nextBeforeNoteId')::uuid;
	perform pg_temp.sp3_assert(v_cursor = v_latest and jsonb_array_length(v_board -> 'notes') = 1
		and v_board #>> '{notes,0,body}' = repeat('<', 3999) || '6',
		'board returns a complete latest note and a cursor within the escaped result budget');
	perform public.qorpera_native_mission_post_note(v_company, v_mission_id, 'schema', 'newer');
	v_board := public.qorpera_native_mission_read_board(v_company, v_mission_id, 'schema', 200, v_cursor);
	perform pg_temp.sp3_assert(v_board #>> '{notes,0,body}' = repeat('<', 3999) || '5'
		and jsonb_array_length(v_board -> 'notes') = 1,
		'cursor keeps paging past concurrent posts without duplication');
	v_board := public.qorpera_native_mission_read_board(v_company, v_mission_id, 'contracts', 1);
	perform pg_temp.sp3_assert(v_board ->> 'nextBeforeNoteId' is null, 'a topic with no older messages has no cursor');
	v_mission := public.qorpera_native_mission_inspect(v_company, v_mission_id) -> 'mission';
	perform pg_temp.sp3_assert((v_mission ->> 'boardNoteCount')::int = 9 and v_mission -> 'boardNotes' = '[]'::jsonb
		and (public.qorpera_native_mission_inspect(v_company) #>> '{missions,0,taskCount}')::int = 3
		and not (public.qorpera_native_mission_inspect(v_company) #> '{missions,0}' ? 'tasks'),
		'agent receipts omit large shared notes and mission lists do not inline entire DAGs');

	v_cross := public.qorpera_native_spawn_cross_surface_session(
		v_company, v_api_surface, 'customer-web', 'Sync brand theme', 'Brand sync', v_mission_id, null, array['src/theme.css'], 'none', p_run_id => pg_temp.sp3_asking_run(v_company)
	);
	perform pg_temp.sp3_assert(
		(v_cross ->> 'sessionId') is not null
		and v_cross ->> 'targetSurfaceSlug' = 'customer-web',
		'native cross-surface session spawn works'
	);

	v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(16, 'sessions');
	select (elem ->> 'leaseToken')::uuid into strict v_lease
	from jsonb_array_elements(v_claimed -> 'sessions') elem
	where (elem ->> 'sessionId')::uuid = v_api_sess;
	select (elem ->> 'leaseToken')::uuid into strict v_cross_lease
	from jsonb_array_elements(v_claimed -> 'sessions') elem
	where elem ->> 'sessionId' = v_cross ->> 'sessionId';
	perform public.qorpera_record_surface_change(
		v_api_sess, 'api checkout', 'Implement checkout', 'git_range', repeat('a', 40), repeat('b', 40),
		'{}'::uuid[], array['src/api/checkout.ts']
	);
	perform public.qorpera_surface_complete_session_turn(
		v_api_sess, 'ready', 'API ready for downstream web.', null, array['src/api/checkout.ts'], null, v_lease
	);

	v_mission := (public.qorpera_native_mission_inspect(v_company, v_mission_id) -> 'mission');
	select (t ->> 'surfaceSessionId')::uuid into v_web_sess
	from jsonb_array_elements(v_mission -> 'tasks') t where t ->> 'taskKey' = 'web';
	select (t ->> 'surfaceSessionId')::uuid into v_docs_sess
	from jsonb_array_elements(v_mission -> 'tasks') t where t ->> 'taskKey' = 'docs';
	perform pg_temp.sp3_assert(
		v_web_sess is not null and v_docs_sess is not null,
		'completing api auto-unblocked and dispatched both web and docs tasks'
	);
	reset role;

	perform pg_temp.sp3_as(v_owner);
	set local role authenticated;
	v_errcode := null;
	begin
		perform public.qorpera_ship_mission(v_mission_id, v_token);
	exception when others then
		v_errcode := sqlstate;
	end;
	perform pg_temp.sp3_assert(v_errcode = '22023', 'ship_mission refuses while tasks are not ready');
	perform public.qorpera_post_mission_note(v_mission_id, 'review', 'Looks good from founder review.');
	reset role;

	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(16, 'sessions');
	select (elem ->> 'leaseToken')::uuid into strict v_lease
	from jsonb_array_elements(v_claimed -> 'sessions') elem
	where (elem ->> 'sessionId')::uuid = v_web_sess;
	perform public.qorpera_record_surface_change(
		v_web_sess, 'web checkout', 'Implement checkout', 'git_range', repeat('a', 40), repeat('b', 40),
		'{}'::uuid[], array['src/pages/checkout.tsx']
	);
	perform public.qorpera_surface_complete_session_turn(
		v_web_sess, 'ready', 'Web UI ready.', null, array['src/pages/checkout.tsx'], null, v_lease
	);
	select (elem ->> 'leaseToken')::uuid into strict v_lease
	from jsonb_array_elements(v_claimed -> 'sessions') elem
	where (elem ->> 'sessionId')::uuid = v_docs_sess;
	perform public.qorpera_surface_complete_session_turn(
		v_docs_sess, 'ready', 'Docs ready.', null, array['src/pages/faq.tsx'], null, v_lease
	);
	v_mission := (public.qorpera_native_mission_inspect(v_company, v_mission_id) -> 'mission');
	perform pg_temp.sp3_assert(
		v_mission ->> 'status' = 'active' and jsonb_array_length(v_mission -> 'tasks') = 4
		and exists (select 1 from jsonb_array_elements(v_mission -> 'tasks') t
			where t ->> 'surfaceSessionId' = v_cross ->> 'sessionId' and t ->> 'status' = 'running'),
		'a linked handoff keeps the mission open even after the initial DAG is ready'
	);
	perform public.qorpera_surface_complete_session_turn(
		(v_cross ->> 'sessionId')::uuid, 'ready', 'Brand sync complete.', null, array['src/theme.css'], null, v_cross_lease
	);
	v_mission := public.qorpera_native_mission_inspect(v_company, v_mission_id) -> 'mission';
	perform pg_temp.sp3_assert(v_mission ->> 'status' = 'ready', 'mission transitions to ready once all tasks are ready');
	reset role;
	perform pg_temp.sp3_assert((select public.qorpera_surface_session_json(s) ->> 'approvalBlock' = 'mission'
		from public.qorpera_surface_sessions s where s.id = v_api_sess), 'the ready session routes its approval to Mission Control');

	perform pg_temp.sp3_as(v_owner);
	set local role authenticated;
	v_token := public.qorpera_get_mission(v_mission_id) ->> 'reviewToken';
	perform pg_temp.sp3_assert(v_token ~ '^[0-9a-f]{64}$'
		and v_token = public.qorpera_list_missions(v_company) #>> '{0,reviewToken}'
		and v_mission ->> 'reviewToken' is null, 'member list and detail bind the same review, agent has no approval token');
	begin
		reset role;
		update public.qorpera_surfaces set external_host_url = 'https://checkout.example.com', external_host_provider = 'custom'
		where id = v_web_surface;
		perform pg_temp.sp3_assert(public.qorpera_mission_review_token(v_mission_id) <> v_token,
			'a new website destination needs a new review');
		update public.qorpera_surface_sessions set state = 'completed', closed_for_repository_switch = true where id = v_docs_sess;
		perform pg_temp.sp3_assert(public.qorpera_mission_review_token(v_mission_id) is null,
			'a track retired by a website switch cannot be approved');
		raise sqlstate 'PT001' using message = 'Restore the current website';
	exception when sqlstate 'PT001' then null;
	end;
	begin
		perform public.qorpera_ship_mission(v_mission_id, null);
		raise exception 'A mission approval must include the reviewed tracks';
	exception when sqlstate '55000' then null;
	end;
	reset role;
	update public.qorpera_surface_changes set head_sha = repeat('d', 40)
	where session_id = v_web_sess and status = 'staged';
	set local role authenticated;
	begin
		perform public.qorpera_ship_mission(v_mission_id, v_token);
		raise exception 'A changed revision with the same task and change IDs must be reviewed again';
	exception when sqlstate '55000' then
		perform pg_temp.sp3_assert(sqlerrm like 'This mission changed.%', 'stale approval fails with an actionable error');
	end;
	perform pg_temp.sp3_assert(public.qorpera_get_mission(v_mission_id) ->> 'status' = 'ready'
		and public.qorpera_get_mission(v_mission_id) ->> 'reviewToken' <> v_token,
		'no upstream work is launched by a stale approval');
	reset role;
	update public.qorpera_surface_changes set head_sha = repeat('b', 40)
	where session_id = v_web_sess and status = 'staged';
	set local role authenticated;
	begin
		reset role;
		insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role)
		values (v_company, '85600000-0000-4000-8000-000000000003', 'cy@example.test', 'Cy', 'contributor');
		perform pg_temp.sp3_as('85600000-0000-4000-8000-000000000003');
		set local role authenticated;
		perform public.qorpera_ship_mission(v_mission_id, v_token);
		reset role;
		update public.qorpera_profile_members set role = 'viewer'
		where profile_id = v_company and user_id = '85600000-0000-4000-8000-000000000003';
		perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
		set local role service_role;
		v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(16, 'code_repo');
		v_mission := public.qorpera_native_mission_inspect(v_company, v_mission_id) -> 'mission';
		perform pg_temp.sp3_assert(jsonb_array_length(v_claimed -> 'merges') = 0
			and v_mission ->> 'status' = 'ready' and v_mission ->> 'shipError' is not null,
			'an approver who lost editor access cannot authorize the next merge');
		raise sqlstate 'PT001' using message = 'Restore the original membership';
	exception when sqlstate 'PT001' then null;
	end;
	v_shipped := public.qorpera_ship_mission(v_mission_id, v_token);
	perform pg_temp.sp3_assert(
		v_shipped ->> 'status' = 'shipping' and v_shipped ->> 'shipSummary' is null
		and v_shipped ->> 'completedAt' is null and public.qorpera_ship_mission(v_mission_id, v_token) = v_shipped,
		'approval waits for the worker and retrying a shipping request is idempotent'
	);
	v_errcode := null;
	begin
		perform public.qorpera_cancel_mission(v_mission_id);
	exception when others then
		v_errcode := sqlstate;
	end;
	perform pg_temp.sp3_assert(v_errcode = '55000', 'mission cannot be cancelled mid-merge');
	reset role;

	begin
		update public.qorpera_surfaces set auto_publish = true where id = v_api_surface;
		perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
		set local role service_role;
		v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(16, 'code_repo');
		v_mission := public.qorpera_native_mission_inspect(v_company, v_mission_id) -> 'mission';
		perform pg_temp.sp3_assert(jsonb_array_length(v_claimed -> 'merges') = 0
			and v_mission ->> 'status' = 'ready' and v_mission ->> 'shipError' is not null,
			'publishing settings changed between approval and claim keep the stale job out of the worker response');
		raise sqlstate 'PT001' using message = 'Restore the approved job';
	exception when sqlstate 'PT001' then null;
	end;

	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(16, 'code_repo');
	v_job := v_claimed -> 'merges' -> 0;
	perform pg_temp.sp3_assert(
		jsonb_array_length(v_claimed -> 'merges') = 1 and (v_job ->> 'sessionId')::uuid = v_api_sess,
		'only the upstream merge can start'
	);
	begin
		reset role;
		update public.qorpera_surface_jobs set attempts = 3, lease_expires_at = clock_timestamp() - interval '1 minute'
		where id = (v_job ->> 'jobId')::uuid;
		set local role service_role;
		v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(16, 'code_repo');
		v_mission := public.qorpera_native_mission_inspect(v_company, v_mission_id) -> 'mission';
		perform pg_temp.sp3_assert(v_mission ->> 'status' = 'ready' and v_mission ->> 'shipError' is not null
			and jsonb_array_length(v_claimed -> 'merges') = 0,
			'an exhausted lease returns to review even when the job fails before its staged changes are restored');
		reset role;
		perform pg_temp.sp3_as(v_owner);
		set local role authenticated;
		perform pg_temp.sp3_assert(public.qorpera_get_mission(v_mission_id) ->> 'reviewToken' <> v_token,
			'a timed out job can be retried with a fresh review');
		raise sqlstate 'PT001' using message = 'Restore the active lease';
	exception when sqlstate 'PT001' then null;
	end;

	begin
		perform public.qorpera_surface_complete_merge(
			(v_job ->> 'jobId')::uuid, 'conflicted', p_conflict_paths => array['src/api/checkout.ts'],
			p_lease_token => (v_job ->> 'leaseToken')::uuid
		);
		reset role;
		update public.qorpera_surfaces set auto_publish = true where id = v_api_surface;
		set local role service_role;
		v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(16, 'sessions');
		select (elem ->> 'sessionId')::uuid, (elem ->> 'leaseToken')::uuid into strict v_change_session, v_lease
		from jsonb_array_elements(v_claimed -> 'sessions') elem where elem ->> 'state' = 'reconciling';
		perform public.qorpera_record_surface_change(
			v_change_session, 'Resolved conflict', 'Resolved checkout conflict', 'git_range', repeat('a', 40), repeat('e', 40),
			'{}'::uuid[], array['src/api/checkout.ts']
		);
		perform public.qorpera_surface_complete_session_turn(
			v_change_session, 'ready', 'Reconciled.', null, array['src/api/checkout.ts'], null, v_lease
		);
		reset role;
		set constraints qorpera_mission_on_reconcile immediate;
		perform pg_temp.sp3_assert(not exists (
			select 1 from public.qorpera_surface_jobs where surface_id in (v_api_surface, v_web_surface)
			and kind in ('land_change','publish_surface') and status in ('queued','running')
		), 'a silent resolution cannot auto-merge or publish under the original approval');
		perform pg_temp.sp3_as(v_owner);
		set local role authenticated;
		v_mission := public.qorpera_get_mission(v_mission_id);
		perform pg_temp.sp3_assert(v_mission ->> 'status' = 'ready' and v_mission ->> 'shipError' like '%Review%'
			and v_mission ->> 'reviewToken' <> v_token, 'a resolved conflict returns to review');
		reset role;
		update public.qorpera_surface_reconciliations set reconciled_commit_sha = repeat('f', 40)
		where session_id = v_change_session;
		set local role authenticated;
		begin
			perform public.qorpera_ship_mission(v_mission_id, v_mission ->> 'reviewToken');
			raise exception 'An edited resolution cannot ship under the earlier review';
		exception when sqlstate '55000' then null;
		end;
		perform public.qorpera_ship_mission(v_mission_id, public.qorpera_get_mission(v_mission_id) ->> 'reviewToken');
		reset role;
		perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
		set local role service_role;
		v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(16, 'code_repo');
		perform pg_temp.sp3_assert(jsonb_array_length(v_claimed -> 'merges') = 1
			and v_claimed #>> '{merges,0,reconciledCommitSha}' = repeat('f', 40)
			and v_claimed #>> '{merges,0,payload,autoPublish}' = 'true',
			'only the newly approved resolution and publishing preference reach the worker');
		raise sqlstate 'PT001' using message = 'Restore the original merge';
	exception when sqlstate 'PT001' then null;
	end;

	perform public.qorpera_surface_complete_merge(
		(v_job ->> 'jobId')::uuid, 'failed', p_error_detail => 'Temporary failure', p_lease_token => (v_job ->> 'leaseToken')::uuid
	);
	v_mission := public.qorpera_native_mission_inspect(v_company, v_mission_id) -> 'mission';
	perform pg_temp.sp3_assert(
		v_mission ->> 'status' = 'ready' and v_mission ->> 'shipError' is not null
		and v_mission ->> 'shipSummary' is null
		and jsonb_array_length(public.qorpera_surface_claim_pending_jobs_for_lane(16, 'code_repo') -> 'merges') = 0,
		'failed merge leaves downstream changes staged and the mission retryable'
	);
	reset role;

	perform pg_temp.sp3_as(v_owner);
	set local role authenticated;
	perform pg_temp.sp3_assert(
		jsonb_array_length(public.qorpera_read_swarm_diagnostics(v_company, 7) -> 'lessons') = 0,
		'failed merge records no success lesson'
	);
	perform pg_temp.sp3_assert(v_token <> (public.qorpera_get_mission(v_mission_id) ->> 'reviewToken'),
		'a failed attempt needs a new review even when the changes are identical');
	v_token := public.qorpera_get_mission(v_mission_id) ->> 'reviewToken';
	perform public.qorpera_ship_mission(v_mission_id, v_token);
	reset role;
	begin
		update public.qorpera_surfaces set auto_publish = true where id = v_web_surface;
		perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
		set local role service_role;
		v_job := public.qorpera_surface_claim_pending_jobs_for_lane(16, 'code_repo') #> '{merges,0}';
		perform public.qorpera_surface_complete_merge(
			(v_job ->> 'jobId')::uuid, 'landed', repeat('a', 40), repeat('b', 40), p_lease_token => (v_job ->> 'leaseToken')::uuid
		);
		v_mission := public.qorpera_native_mission_inspect(v_company, v_mission_id) -> 'mission';
		perform pg_temp.sp3_assert(v_mission ->> 'status' = 'ready'
			and v_mission ->> 'shipError' like '%Track changed after approval%'
			and jsonb_array_length(public.qorpera_surface_claim_pending_jobs_for_lane(16, 'code_repo') -> 'merges') = 0,
			'changed downstream publishing settings cannot take effect under an earlier approval');
		raise sqlstate 'PT001' using message = 'Restore the original publishing setting and in-flight job';
	exception when sqlstate 'PT001' then null;
	end;
	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	foreach v_change_session in array array[v_api_sess, v_web_sess] loop
		v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(16, 'code_repo');
		v_job := v_claimed -> 'merges' -> 0;
		perform pg_temp.sp3_assert(
			jsonb_array_length(v_claimed -> 'merges') = 1 and (v_job ->> 'sessionId')::uuid = v_change_session,
			'approved tasks merge in dependency order'
		);
		perform public.qorpera_surface_complete_merge(
			(v_job ->> 'jobId')::uuid, 'landed', repeat('a', 40), repeat('b', 40), p_lease_token => (v_job ->> 'leaseToken')::uuid
		);
	end loop;
	reset role;
	perform pg_temp.sp3_as(v_owner);
	set local role authenticated;
	v_shipped := public.qorpera_get_mission(v_mission_id);
	perform pg_temp.sp3_assert(
		public.qorpera_ship_mission(v_mission_id, v_token) = v_shipped and public.qorpera_cancel_mission(v_mission_id) = v_shipped,
		'completed mission cannot be shipped twice or relabelled cancelled'
	);
	perform pg_temp.sp3_assert(
		jsonb_array_length(public.qorpera_read_swarm_diagnostics(v_company, 7) -> 'lessons') = 1
		and public.qorpera_read_swarm_diagnostics(v_company, 7) #> '{lessons,0}' @> jsonb_build_object(
			'sourceKind', 'mission_ship', 'surfaceSlug', 'backend-api', 'hits', 1, 'lesson', 'Keep money amounts in integer cents.'
		),
		'only explicit lesson notes are retained, once, on their own surface after successful shipping'
	);
	v_ordered := v_shipped -> 'shipSummary' -> 'orderedTasks';
	perform pg_temp.sp3_assert(
		v_shipped ->> 'status' = 'completed'
		and jsonb_array_length(v_ordered) = 4
		and (v_ordered -> 0 ->> 'taskKey') = 'api',
		'ship_mission ships tasks in topological order with api first and marks mission completed'
	);
	perform pg_temp.sp3_assert(
		jsonb_array_length(public.qorpera_list_missions(v_company, 10)) = 1
		and (public.qorpera_get_mission(v_mission_id) ->> 'id')::uuid = v_mission_id
		and jsonb_array_length(public.qorpera_list_missions(v_company) #> '{0,boardNotes}') = 4
		and public.qorpera_list_missions(v_company) #>> '{0,tasks,0,prompt}' is null
		and jsonb_array_length(public.qorpera_get_mission(v_mission_id) -> 'boardNotes') = 10
		and public.qorpera_get_mission(v_mission_id) #>> '{tasks,0,prompt}' = 'Implement /api/checkout endpoint',
		'member list_missions and get_mission return mission details'
	);
	reset role;

	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	v_cancel_m := public.qorpera_native_mission_create(
		v_company,
		'Cancel test',
		'Will be cancelled',
		null,
		jsonb_build_array(
			jsonb_build_object('taskKey', 't1', 'title', 'Task 1', 'prompt', 'Work', 'surfaceSlug', 'backend-api')
		), p_run_id => pg_temp.sp3_asking_run(v_company)
	);
	reset role;

	perform pg_temp.sp3_as(v_owner);
	set local role authenticated;
	v_errcode := null;
	begin
		perform public.qorpera_post_mission_note(v_mission_id, 'review', 'Late write.');
	exception when others then
		v_errcode := sqlstate;
	end;
	perform pg_temp.sp3_assert(v_errcode = '55000', 'shipped boards cannot be edited');
	v_member_handoff := public.qorpera_spawn_cross_surface_session(
		v_api_surface, 'customer-web', 'Member follow-up', 'Member handoff',
		jsonb_build_object('sessionId', v_cancel_m #>> '{tasks,0,surfaceSessionId}')
	);
	perform pg_temp.sp3_assert(
		v_member_handoff ->> 'missionId' = v_cancel_m ->> 'id'
		and v_member_handoff ->> 'reviewPolicy' = 'checks_only'
		and jsonb_array_length(public.qorpera_get_mission((v_cancel_m ->> 'id')::uuid) -> 'tasks') = 2,
		'a member handoff inherits the source session mission from its own surface'
	);
	v_cancel_m := public.qorpera_cancel_mission((v_cancel_m ->> 'id')::uuid);
	perform pg_temp.sp3_assert(
		v_cancel_m ->> 'status' = 'cancelled'
		and (v_cancel_m -> 'tasks' -> 0 ->> 'status') = 'cancelled'
		and (v_cancel_m -> 'tasks' -> 1 ->> 'status') = 'cancelled',
		'cancel_mission cancels mission and active tasks'
	);
	reset role;
end $$;
