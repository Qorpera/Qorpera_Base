-- @fixture 1435_surface_reply_reaches_coding_turn_whole.test.sql until "create function pg_temp.srct_lose_lease"

create function pg_temp.svd_run(p_profile uuid)
returns uuid language plpgsql as $$
declare v_run uuid;
begin
	perform pg_temp.as_service();
	perform set_config('qorpera.folder_wake_admission', '', true);
	perform public.qorpera_folder_materialize_company(p_profile, 16);
	select id into strict v_run from public.qorpera_execution_runs where profile_id = p_profile order by created_at limit 1;
	return v_run;
end $$;

do $$
declare
	v_company uuid := (current_setting('qorpera_test.claim')::jsonb ->> 'profileId')::uuid;
	v_member constant uuid := '85600000-0000-4000-8000-000000000001';
	v_env uuid;
	v_surface uuid;
	v_mission jsonb;
	v_session uuid;
	v_worker uuid;
	v_run jsonb;
	v_feedback text;
	v_asking_run uuid := pg_temp.svd_run((current_setting('qorpera_test.claim')::jsonb ->> 'profileId')::uuid);
begin
	update public.qorpera_surface_settings set enabled = true where singleton;
	select environment_id into strict v_env from public.qorpera_company_cofounders where profile_id = v_company;
	perform pg_temp.as_service();
	perform public.qorpera_configure_coding_executor(v_env, 'exec-1435', true, array['codex']);
	set local session_replication_role = replica;
	insert into public.qorpera_coding_machines(id, kind, profile_id, environment_id, member_user_id, owner, machine_id_sha256, binding)
	values (extensions.gen_random_uuid(), 'member', v_company, v_env, v_member, 'exec-1435', repeat('8', 64), '{}');
	set local session_replication_role = origin;
	v_surface := (pg_temp.srct_member(v_member, format(
		'select public.qorpera_create_surface(%L, %L, %L, %L, %L, %L, %L, null, null, false)',
		v_company, 'Shop', 'shop', 'live_build', 'website', 'globe', '#0a84ff'
	)) ->> 'id')::uuid;
	update public.qorpera_surfaces set live_head_sha = repeat('1', 40) where id = v_surface;
	set local role service_role;
	v_mission := public.qorpera_native_mission_create(
		v_company, v_asking_run, 'Launch', 'Build the shop', null, jsonb_build_array(
			jsonb_build_object('taskKey','shop','title','Build','prompt','Build the shop','surfaceId',v_surface),
			jsonb_build_object('taskKey','docs','title','Explain','prompt','Explain shipping','surfaceId',v_surface,
				'dependsOn',jsonb_build_array('shop'))
		)
	);
	reset role;
	select surface_session_id into strict v_session from public.qorpera_swarm_tasks
	where mission_id = (v_mission ->> 'id')::uuid and task_key = 'shop';
	v_run := pg_temp.srct_turn(v_session);
	v_worker := (v_run ->> 'workerId')::uuid;
	perform pg_temp.srct_service(format(
		'select public.qorpera_native_surface_report_progress(%L,%L,%L,null,null,%L)',
		v_company, v_session, v_run ->> 'leaseToken',
		'{"status":"failed","summary":"Checkout loses the discount code"}'
	));
	perform pg_temp.srct_finish(v_worker, repeat('2', 40));
	perform pg_temp.srct_assert(
		(select state = 'queued' from public.qorpera_surface_build_handbacks where session_id = v_session)
		and (select state = 'queued' from public.qorpera_surface_sessions where id = v_session),
		'failed check waits for the next worker before marking feedback delivered'
	);
	v_run := pg_temp.srct_turn(v_session);
	select input_text into strict v_feedback from public.qorpera_coding_session_turns
	where worker_id = v_worker and sequence = 2 and input_from = 'agent';
	perform pg_temp.srct_assert(
		v_feedback like '%Checkout loses the discount code%'
		and (select dispatch ->> 'followUp' from public.qorpera_runtime_workers where id = v_worker) = v_feedback
		and (select state = 'delivered' and worker_sequence = 2 and delivered_at is not null
			from public.qorpera_surface_build_handbacks where session_id = v_session),
		'the retry carries feedback to the actual worker and coding turn'
	);
	perform pg_temp.srct_finish(v_worker, repeat('3', 40));
	perform pg_temp.srct_assert(
		(select state = 'queued' and not verification_passed from public.qorpera_surface_sessions where id = v_session)
		and (select surface_session_id is null from public.qorpera_swarm_tasks
			where mission_id = (v_mission ->> 'id')::uuid and task_key = 'docs'),
		'omitting checks on a new commit cannot unblock downstream work'
	);
	v_run := pg_temp.srct_turn(v_session);
	perform pg_temp.srct_assert(
		(select input_text like '%coding_report_progress%' from public.qorpera_coding_session_turns
			where worker_id = v_worker and sequence = 3),
		'feedback tells the worker how to report checks'
	);
	perform pg_temp.srct_service(format(
		'select public.qorpera_native_surface_report_progress(%L,%L,%L,null,null,%L)',
		v_company, v_session, v_run ->> 'leaseToken',
		'{"status":"passed","commands":[{"name":"checkout","status":"passed"}]}'
	));
	perform pg_temp.srct_finish(v_worker, repeat('3', 40));
	perform pg_temp.srct_assert(
		(select state = 'ready' and verification_passed from public.qorpera_surface_sessions where id = v_session)
		and (select surface_session_id is not null from public.qorpera_swarm_tasks
			where mission_id = (v_mission ->> 'id')::uuid and task_key = 'docs'),
		'passing checks release the dependent task'
	);
end $$;
