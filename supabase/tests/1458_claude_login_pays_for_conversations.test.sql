-- @fixture 1268_claude_code_worker_dispatch.test.sql until "-- The checks start here"
select pg_temp.base_claims('service_role');

create function pg_temp.clp_owner() returns uuid language sql immutable as $$
	select '92400000-0000-4000-8000-000000000001'::uuid
$$;
create function pg_temp.clp_company() returns uuid language sql immutable as $$
	select '92400000-0000-4000-8000-000000000010'::uuid
$$;
create function pg_temp.clp_bob() returns uuid language sql immutable as $$
	select '92400000-0000-4000-8000-000000000031'::uuid
$$;
create function pg_temp.clp_activate(p_engine boolean) returns void language plpgsql as $$
declare v_active public.qorpera_runtime_bundles; v_manifest jsonb; v_bundle public.qorpera_runtime_bundles;
begin
	select b.* into strict v_active from public.qorpera_active_runtime_bundle a
	join public.qorpera_runtime_bundles b on b.id = a.runtime_bundle_id where a.singleton;
	v_manifest := jsonb_set(v_active.manifest, '{modelPolicy,claudeChoice}', '"thread"') #- '{modelPolicy,claudeEngine}';
	if p_engine then v_manifest := jsonb_set(v_manifest, '{modelPolicy,claudeEngine}', '"conversation"'); end if;
	insert into public.qorpera_runtime_bundles(bundle_key, version, manifest, sha256)
	select v_active.bundle_key, max(version) + 1, v_manifest,
		encode(extensions.digest(convert_to(v_manifest::text, 'utf8'), 'sha256'), 'hex')
	from public.qorpera_runtime_bundles where bundle_key = v_active.bundle_key
	returning * into strict v_bundle;
	update public.qorpera_active_runtime_bundle set runtime_bundle_id = v_bundle.id, runtime_bundle_sha256 = v_bundle.sha256
	where singleton;
end $$;
create function pg_temp.clp_session(p_staff uuid) returns uuid language sql as $$
	select session_id from public.qorpera_company_rooms where id = pg_temp.base_thread(p_staff)
$$;
create function pg_temp.clp_pick(p_staff uuid, p_model text) returns jsonb language plpgsql as $$
declare v_result jsonb;
begin
	perform pg_temp.base_claims('authenticated', pg_temp.clp_owner());
	v_result := public.qorpera_set_session_model(pg_temp.clp_session(p_staff), p_model,
		coalesce((select version from public.qorpera_session_models where session_id = pg_temp.clp_session(p_staff)), 0), 'high');
	perform pg_temp.base_claims('service_role');
	return v_result;
end $$;
create function pg_temp.clp_state(p_sql text) returns text language plpgsql as $$
begin
	execute p_sql;
	return 'ok';
exception when others then
	return case when sqlstate = 'PGRST' then sqlerrm::jsonb ->> 'code' else sqlstate end;
end $$;
create function pg_temp.clp_post(p_staff uuid, p_text text, p_user uuid default pg_temp.clp_owner(), p_binding uuid default null)
returns text language sql as $$
	select pg_temp.clp_state(format('select pg_temp.base_post(%L, %L, %L, %L)', p_user, p_staff, p_text, p_binding))
$$;
create function pg_temp.clp_newest(p_staff uuid) returns public.qorpera_wake_occurrences language sql as $$
	select * from public.qorpera_wake_occurrences where staff_agent_id = p_staff order by scheduled_for desc, id desc limit 1
$$;
create function pg_temp.clp_run(p_wake uuid) returns public.qorpera_execution_runs language sql as $$
	select run.* from public.qorpera_execution_runs run join public.qorpera_wake_occurrences wake on wake.run_id = run.id
	where wake.id = p_wake
$$;
create function pg_temp.clp_login_of(p_binding uuid) returns uuid language sql as $$
	select public.qorpera_binding_claude_login(p_binding)
$$;
create function pg_temp.clp_clear() returns void language plpgsql as $$
declare v_other uuid;
begin
	for v_other in select job.run_id from public.qorpera_runner_jobs job where job.status = 'queued' loop
		perform pg_temp.c4_end_job(v_other, 'cancelled');
	end loop;
end $$;
create function pg_temp.clp_start(p_run uuid) returns jsonb language sql as $$
	select pg_temp.base_start(p_run) || jsonb_build_object('nativeHarness', 'claude-code')
$$;

insert into public.qorpera_claude_sign_in_members(user_id) values (pg_temp.clp_owner());
select pg_temp.c4_login('14580000-0000-4000-8000-0000000000c1', pg_temp.clp_owner(), 'canary-1458') \g /dev/null
insert into public.qorpera_claude_logins(id, owner_user_id, principal_id, client_connection_id, key_id, encrypted_envelope,
	envelope_sha256, provider_account_email)
values ('14580000-0000-4000-8000-0000000000c2', pg_temp.clp_owner(), '12680000-0000-4000-8000-000000000050',
	extensions.gen_random_uuid(), 'vault-root-1', convert_to('canary-1458-b', 'UTF8'),
	encode(extensions.digest(convert_to('canary-1458-b', 'UTF8'), 'sha256'), 'hex'), 'second@example.test');

do $$
declare v_run public.qorpera_execution_runs; v_wake public.qorpera_wake_occurrences;
begin
	perform pg_temp.clp_activate(false);
	perform pg_temp.clp_pick(pg_temp.clp_bob(), 'claude-opus-5-6');
	perform pg_temp.base_assert(pg_temp.clp_post(pg_temp.clp_bob(), 'Off') = 'ok', '1: a post while the engine is off');
	perform pg_temp.base_materialize();
	v_wake := pg_temp.clp_newest(pg_temp.clp_bob());
	v_run := pg_temp.clp_run(v_wake.id);
	perform pg_temp.base_assert(v_run.model_provider = 'openai' and v_run.claude_model = 'claude-opus-5-6'
		and not exists (select 1 from public.qorpera_claude_login_links),
		'1: off by default: the run is paid as before and no Claude login is linked');
	perform pg_temp.base_assert(public.qorpera_claude_background_cap(pg_temp.clp_owner())
		= public.qorpera_claude_worker_run_cap(pg_temp.clp_owner()), '1: and no slot is set aside');
	perform pg_temp.clp_clear();
end $$;

do $$
declare v_run public.qorpera_execution_runs; v_wake public.qorpera_wake_occurrences; v_binding jsonb; v jsonb;
	v_connection uuid;
begin
	perform pg_temp.clp_activate(true);
	perform pg_temp.base_assert(pg_temp.clp_post(pg_temp.clp_bob(), 'On') = 'ok', '2: a post on Claude');
	perform pg_temp.base_materialize();
	v_wake := pg_temp.clp_newest(pg_temp.clp_bob());
	v_run := pg_temp.clp_run(v_wake.id);
	perform pg_temp.base_assert(v_run.id is not null, '2: the post is a run: ' || coalesce(v_wake.blocked_reason, v_wake.status));
	perform pg_temp.base_assert(v_run.model_provider = 'anthropic' and v_run.model_id = 'claude-opus-5-6'
		and v_run.sponsored_by_user_id = pg_temp.clp_owner()
		and pg_temp.clp_login_of(v_run.sponsor_binding_id) = '14580000-0000-4000-8000-0000000000c1',
		'2: the login in use pays, whatever payer the client sent: ' || to_jsonb(v_run)::text);
	perform pg_temp.base_assert((select count(*) from public.qorpera_claude_login_links) = 1,
		'2: only the login in use is linked, once');
	perform pg_temp.base_assert(public.qorpera_claude_run_holds(pg_temp.clp_owner()) = 1
		and public.qorpera_claude_run_holds(pg_temp.clp_owner(), '14580000-0000-4000-8000-0000000000c1') = 1
		and public.qorpera_claude_run_holds(pg_temp.clp_owner(), '14580000-0000-4000-8000-0000000000c2') = 0,
		'2: the run holds one slot of its own login');

	v_binding := pg_temp.clp_start(v_run.id);
	perform set_config('qorpera_test.clp_binding', v_binding::text, false);
	v := public.qorpera_describe_native_tool_authority(v_binding);
	perform pg_temp.base_assert(v #>> '{identity,provider}' = 'anthropic' and v #>> '{identity,nativeHarness}' = 'claude-code'
		and v #>> '{identity,model}' = 'claude-opus-5-6', '3: a tool call is checked against the Claude login: ' || v::text);
	perform pg_temp.base_assert(pg_temp.clp_state(format('select public.qorpera_describe_native_tool_authority(%L)',
		v_binding || '{"provider":"openai","nativeHarness":"codex-cli"}')) = '42501', '3: never as a ChatGPT run');
	perform pg_temp.base_assert(pg_temp.clp_state(format('select public.qorpera_folder_native_actor(%L)',
		v_binding || '{"nativeHarness":"codex-cli"}')) = '22023', '3: nor as a mixed pair');
	perform public.qorpera_send_native_agent_message((v_binding ->> 'leaseId')::uuid, (v_binding ->> 'runId')::uuid,
		(v_binding ->> 'jobId')::uuid, (v_binding ->> 'runnerId')::uuid, (v_binding ->> 'assignmentId')::uuid,
		(v_binding ->> 'credentialCapsuleId')::uuid, (v_binding ->> 'computeIdentityId')::uuid, 'anthropic', 'claude-code',
		'clp-ack', 'On it.', 'progress');
	v_connection := public.qorpera_sponsor_binding_connection(v_run.sponsor_binding_id);
	perform pg_temp.base_assert(public.qorpera_execution_sponsor_available(v_run), '3: the payer stands');
	begin
		delete from public.qorpera_claude_sign_in_members where user_id = pg_temp.clp_owner();
		perform pg_temp.base_assert(pg_temp.clp_state(format('select public.qorpera_describe_native_tool_authority(%L)',
			v_binding)) = '42501', '3: a member taken off the Claude list loses the next tool call');
		raise exception 'clp-undo';
	exception when raise_exception then if sqlerrm <> 'clp-undo' then raise; end if;
	end;
	perform pg_temp.base_assert(not public.qorpera_claude_payer_stands(v_connection, extensions.gen_random_uuid(), pg_temp.clp_owner())
		and not public.qorpera_claude_payer_stands(v_connection, pg_temp.clp_company(), '92400000-0000-4000-8000-000000000002'),
		'3: not in another company, not for another member');
end $$;

do $$
declare v_binding jsonb := current_setting('qorpera_test.clp_binding')::jsonb; v_wake public.qorpera_wake_occurrences;
	v_run public.qorpera_execution_runs; v_parent public.qorpera_execution_runs; v_carol uuid := '92400000-0000-4000-8000-000000000032';
begin
	select * into v_parent from public.qorpera_execution_runs where id = (v_binding ->> 'runId')::uuid;
	perform public.qorpera_folder_send_coworker_message(v_binding, v_carol, 'clp-note', 'Please read the note.', true);
	v_wake := pg_temp.clp_newest(v_carol);
	perform pg_temp.base_assert(v_wake.source_kind = 'coworker' and v_wake.sponsor_binding_id = v_parent.sponsor_binding_id,
		'4: a message to another agent stays on the same Claude login: ' || to_jsonb(v_wake)::text);
	perform pg_temp.base_materialize();
	v_run := pg_temp.clp_run(v_wake.id);
	perform pg_temp.base_assert(v_run.model_provider = 'anthropic' and v_run.model_id = v_parent.model_id,
		'4: and its run is on Claude too: ' || coalesce(to_jsonb(v_run)::text, (pg_temp.clp_newest(v_carol)).blocked_reason, 'no run'));
	perform pg_temp.base_assert(pg_temp.clp_state(format(
		'update public.qorpera_wake_occurrences set sponsor_binding_id = %L where id = %L',
		current_setting('qorpera_test.base_sponsor')::jsonb ->> 'binding_id', v_wake.id)) = '42501',
		'4: waiting work never moves off its Claude login');
	perform pg_temp.base_assert(pg_temp.clp_state(format(
		'update public.qorpera_execution_runs set sponsor_binding_id = %L where id = %L',
		current_setting('qorpera_test.base_sponsor')::jsonb ->> 'binding_id', v_run.id)) = '42501',
		'4: nor does a run');
	perform pg_temp.base_assert((select array_agg(payer.binding_id) = array[v_parent.sponsor_binding_id]
		from public.qorpera_company_state_routine_payer(pg_temp.clp_company(), pg_temp.clp_owner(), v_parent.sponsor_binding_id) as payer),
		'4: a routine follows that login, never another account');
	perform pg_temp.base_assert(pg_temp.clp_state(format('select public.qorpera_coding_owner_payer(%L, %L, ''codex'', %L)',
		pg_temp.clp_company(), pg_temp.clp_owner(), v_parent.sponsor_binding_id)) = '55000', '4: coding on Codex is refused, not paid by ChatGPT');
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_starter_sponsor(pg_temp.clp_company(), pg_temp.clp_owner(),
		pg_temp.clp_bob(), null) payer where pg_temp.clp_login_of(payer.binding_id) is not null),
		'4: work with no Claude conversation behind it never picks a Claude login');
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_starter_sponsor(pg_temp.clp_company(),
		'92400000-0000-4000-8000-000000000002', pg_temp.clp_bob(), v_parent.sponsor_binding_id)),
		'4: another member''s work never uses it, nor falls to another account');
	perform pg_temp.base_assert(not public.qorpera_claude_run_admitted(jsonb_populate_record(v_run, '{"source_kind":"manual"}'),
			public.qorpera_sponsor_binding_connection(v_run.sponsor_binding_id))
		and not public.qorpera_claude_run_admitted(jsonb_populate_record(v_run, '{"source_kind":"proposal_review"}'),
			public.qorpera_sponsor_binding_connection(v_run.sponsor_binding_id)), '4: only conversation work is admitted');
end $$;

do $$
declare v_binding uuid := (select sponsor_binding_id from public.qorpera_execution_runs
	where id = (current_setting('qorpera_test.clp_binding')::jsonb ->> 'runId')::uuid);
	v_dave uuid := '92400000-0000-4000-8000-000000000033'; v_before integer;
begin
	perform pg_temp.base_assert(pg_temp.clp_post(v_dave, 'Pay with Claude', pg_temp.clp_owner(), v_binding) = '42501',
		'5: a conversation on GPT refuses a Claude login');
	select count(*) into v_before from public.qorpera_wake_occurrences;
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_member_claude_payer(pg_temp.clp_company(),
		'92400000-0000-4000-8000-000000000002')), '5: another member has no Claude login to pay with there');
	perform pg_temp.base_assert(pg_temp.clp_post(pg_temp.clp_bob(), 'Me too', '92400000-0000-4000-8000-000000000002')
		in ('QRC04', '42501'), '5: and does not spend the owner''s');
	begin
		update public.qorpera_claude_logins set status = 'revoked', revoked_at = statement_timestamp(), key_id = null,
			encrypted_envelope = null, envelope_sha256 = null, in_use = false where owner_user_id = pg_temp.clp_owner();
		perform pg_temp.base_assert(pg_temp.clp_post(pg_temp.clp_bob(), 'Signed out') = 'QRC04',
			'5: signed out: the message is refused, not sent to ChatGPT');
		perform pg_temp.base_assert((select job.status from public.qorpera_runner_jobs job
			where job.run_id = (current_setting('qorpera_test.clp_binding')::jsonb ->> 'runId')::uuid) = 'failed',
			'5: signing out ends the run it pays for');
		perform pg_temp.base_assert(not exists (select 1 from public.qorpera_claude_login_links link
			join public.qorpera_provider_connections connection on connection.id = link.connection_id
			join public.qorpera_native_credential_capsules capsule on capsule.id = link.credential_capsule_id
			where connection.status = 'active' or capsule.status = 'active'), '5: and every link of it');
		perform pg_temp.base_assert(not exists (select 1 from public.qorpera_starter_sponsor(pg_temp.clp_company(),
			pg_temp.clp_owner(), pg_temp.clp_bob(), v_binding)), '5: follow-up work finds no other payer');
		raise exception 'clp-undo';
	exception when raise_exception then if sqlerrm <> 'clp-undo' then raise; end if;
	end;
	perform pg_temp.base_assert((select count(*) from public.qorpera_wake_occurrences) = v_before, '5: nothing refused was queued');
end $$;

do $$
declare v_cap integer := public.qorpera_claude_worker_run_cap(pg_temp.clp_owner()); v_run public.qorpera_execution_runs;
begin
	perform pg_temp.base_assert(v_cap = 16 and public.qorpera_claude_background_cap(pg_temp.clp_owner()) = 12,
		'6: four of sixteen slots are kept for conversations');
	select * into v_run from public.qorpera_execution_runs where id = (current_setting('qorpera_test.clp_binding')::jsonb ->> 'runId')::uuid;
	insert into public.qorpera_claude_member_parallel_caps(member_user_id, cap) values (pg_temp.clp_owner(), 4)
	on conflict (member_user_id) do update set cap = excluded.cap;
	perform pg_temp.base_assert(public.qorpera_claude_background_cap(pg_temp.clp_owner()) = 3, '6: one of four');
	update public.qorpera_claude_member_parallel_caps set cap = 2 where member_user_id = pg_temp.clp_owner();
	perform pg_temp.base_assert(public.qorpera_claude_worker_active_count(pg_temp.clp_owner()) >= 2
		and not public.qorpera_claude_run_slot_free(v_run, public.qorpera_sponsor_binding_connection(v_run.sponsor_binding_id)),
		'6: at the cap a run waits');
	delete from public.qorpera_claude_member_parallel_caps where member_user_id = pg_temp.clp_owner();
	perform pg_temp.base_assert(public.qorpera_claude_run_slot_free(v_run,
		public.qorpera_sponsor_binding_connection(v_run.sponsor_binding_id)), '6: under it, it runs');
end $$;

do $$
declare v_binding jsonb := current_setting('qorpera_test.clp_binding')::jsonb; v_run public.qorpera_execution_runs;
	v_wake public.qorpera_wake_occurrences; v_gpt uuid := (current_setting('qorpera_test.base_sponsor')::jsonb ->> 'binding_id')::uuid;
	v_worker uuid := extensions.gen_random_uuid(); v_commit uuid := extensions.gen_random_uuid(); v_task uuid := extensions.gen_random_uuid();
	v_environment constant uuid := '92400000-0000-4000-8000-000000000020'; v jsonb; v_id uuid;
	v_routine jsonb;
begin
	select * into v_run from public.qorpera_execution_runs where id = (v_binding ->> 'runId')::uuid;
	perform pg_temp.base_assert(pg_temp.clp_state(format('insert into public.qorpera_execution_sponsor_versions(binding_id, version,
		sponsor_kind, provider_connection_id, provider_connection_version, allow_autonomous, created_by_user_id)
		values (%L, 2, ''member_connection'', %L, 1, true, %L)', v_run.sponsor_binding_id,
		public.qorpera_sponsor_binding_connection(v_gpt), pg_temp.clp_owner())) = '42501'
		and pg_temp.clp_state(format('insert into public.qorpera_execution_sponsor_versions(binding_id, version,
		sponsor_kind, provider_connection_id, provider_connection_version, allow_autonomous, created_by_user_id)
		values (%L, 99, ''member_connection'', %L, 1, true, %L)', v_gpt,
		public.qorpera_sponsor_binding_connection(v_run.sponsor_binding_id), pg_temp.clp_owner())) = '42501',
		'9: one payer never mixes a Claude login with another account');

	perform pg_temp.base_assert(pg_temp.clp_state(format(
		'select public.qorpera_native_surface_start_session(%L, %L, ''Build it'', p_parent_run_id => %L)', pg_temp.clp_company(),
		extensions.gen_random_uuid(), v_run.id)) = 'P0002', '9: a Claude conversation starts Interface sessions too, in an Interface that exists');
	perform pg_temp.base_assert(pg_temp.clp_state(format(
		'select public.qorpera_native_surface_start_session(%L, %L, ''Build it'', p_parent_run_id => %L)', pg_temp.clp_company(),
		extensions.gen_random_uuid(), pg_temp.c4_alice() ->> 'runId')) = 'P0002', '9: a GPT conversation is answered as before');

	begin
		set local session_replication_role = replica;
		insert into public.qorpera_runtime_workers(id, profile_id, environment_id, staff_agent_id, worker_key, species, title,
			access, revival, dispatch, state, sequence, requested_by_user_id, owner_user_id, owner_sponsor_binding_id, owner_sponsor_version,
			todo_id, steering_run_id)
		values (v_worker, pg_temp.clp_company(), v_environment, pg_temp.clp_bob(), 'clp-coding', 'coding', 'Code', 'write', 'each',
			'{}', 'active', 1, pg_temp.clp_owner(), pg_temp.clp_owner(), v_gpt, 1,
			extensions.gen_random_uuid(), v_run.id);
		set local session_replication_role = origin;
		perform public.qorpera_folder_admit_wakes(pg_temp.clp_company());
		perform pg_temp.base_assert(pg_temp.clp_state(format('insert into public.qorpera_wake_occurrences(id, profile_id, environment_id,
			wake_kind, source_kind, source_id, staff_agent_id, parent_run_id, trigger_id, occurrence_key, scheduled_for, not_before, payload)
			values (%L, %L, %L, ''agent'', ''worker-dispatch'', %L, %L, %L, ''worker-dispatch'', ''clp-coding'', now(), now(), ''{}'')',
			extensions.gen_random_uuid(), pg_temp.clp_company(), v_environment, v_worker, pg_temp.clp_bob(), v_run.id)) = '55000',
			'9: a follow-up to a coding session ChatGPT pays for is refused');

		v_wake := pg_temp.clp_newest('92400000-0000-4000-8000-000000000032');
		set local session_replication_role = replica;
		update public.qorpera_wake_occurrences set source_kind = 'worker-dispatch', source_id = v_worker where id = v_wake.id;
		insert into public.qorpera_claude_worker_leases(owner_user_id, slot, worker_id, wake_id, claude_login_id)
		values (pg_temp.clp_owner(), 9, v_worker, v_wake.id, '14580000-0000-4000-8000-0000000000c1');
		insert into public.qorpera_claude_member_parallel_caps(member_user_id, cap) values (pg_temp.clp_owner(), 1);
		set local session_replication_role = origin;
		perform pg_temp.base_assert(public.qorpera_claude_run_slot_free(jsonb_populate_record(v_run,
			jsonb_build_object('source_kind', 'wake', 'source_id', v_wake.id)),
			public.qorpera_sponsor_binding_connection(v_run.sponsor_binding_id)),
			'9: a worker that holds its slot starts even when the cap was lowered since');
		set local session_replication_role = replica;
		update public.qorpera_wake_occurrences set status = 'failed', finished_at = clock_timestamp() where id = v_wake.id;
		set local session_replication_role = origin;
		perform pg_temp.base_assert(not public.qorpera_claude_run_slot_free(jsonb_populate_record(v_run,
			jsonb_build_object('source_kind', 'wake', 'source_id', v_wake.id)),
			public.qorpera_sponsor_binding_connection(v_run.sponsor_binding_id)), '9: but not on a slot whose work has ended');
		raise exception 'clp-undo';
	exception when raise_exception then if sqlerrm <> 'clp-undo' then raise; end if;
	end;

	begin
		set local session_replication_role = replica;
		insert into public.qorpera_folder_commits select (jsonb_populate_record(made, jsonb_build_object('id', v_commit,
			'run_id', v_run.id, 'actor_kind', 'staff_agent', 'actor_id', pg_temp.clp_bob(), 'session_kind', 'in_house',
			'requester_kind', 'member', 'requester_id', pg_temp.clp_owner(), 'seq', null))).* from public.qorpera_folder_commits made
		where made.environment_id = v_environment limit 1;
		set local session_replication_role = origin;
		insert into public.qorpera_folder_human_task_index(environment_id, id, profile_id, folder_path, folder_key,
			folder_path_version, commit_id, status, title, member_user_id, from_staff_agent_id, due_at, started_by_user_id)
		values (v_environment, v_task, pg_temp.clp_company(), 'clp/task', 'clp/task', extensions.gen_random_uuid(), v_commit, 'open',
			'Call them', pg_temp.clp_owner(), pg_temp.clp_bob(), clock_timestamp() - interval '1 day', pg_temp.clp_owner());
		perform pg_temp.base_assert((select started_on_claude from public.qorpera_folder_human_task_index where id = v_task),
			'9: a task keeps that a Claude conversation made it');
		perform pg_temp.base_claims('service_role');
		v := public.qorpera_folder_human_tasks_company(v_environment, 32);
		perform pg_temp.base_assert(exists (select 1 from public.qorpera_folder_human_task_wakes mark where mark.task_id = v_task
			and mark.state = 'unpaid' and mark.problem = 'no_payer') and not exists (select 1 from public.qorpera_wake_occurrences
			where source_kind = 'human-task' and source_id = v_task), '9: and no other account pays when it is due: ' || v::text);
		set local session_replication_role = replica;
		update public.qorpera_folder_human_task_wakes set state = 'pending', problem = null where task_id = v_task;
		set local session_replication_role = origin;
		perform public.qorpera_folder_admit_wakes(pg_temp.clp_company());
		perform pg_temp.base_assert(pg_temp.clp_state(format('insert into public.qorpera_wake_occurrences(id, profile_id, environment_id,
			wake_kind, source_kind, source_id, trigger_id, occurrence_key, scheduled_for, not_before) select %L, %L, %L, ''agent'',
			''human-task'', %L, ''human-task'', occurrence_key, now(), now() from public.qorpera_folder_human_task_wakes where task_id = %L',
			extensions.gen_random_uuid(), pg_temp.clp_company(), v_environment, v_task, v_task)) = '42501',
			'9: nor when its wake is made by any other path');
		raise exception 'clp-undo';
	exception when raise_exception then if sqlerrm <> 'clp-undo' then raise; end if;
	end;

	begin
		set local session_replication_role = replica;
		insert into public.qorpera_provider_connection_usage_signals(id, profile_id, run_id, job_id, sponsor_binding_id, sponsor_version,
			provider_connection_id, provider_connection_version, provider, signal_kind, source, observed_at, assignment_id)
		values (extensions.gen_random_uuid(), pg_temp.clp_company(), v_run.id, v_run.job_id, v_run.sponsor_binding_id, 1,
			public.qorpera_sponsor_binding_connection(v_run.sponsor_binding_id), 1, 'anthropic', 'usage_limit', 'native_adapter',
			clock_timestamp(), (v_binding ->> 'assignmentId')::uuid);
		set local session_replication_role = origin;
		perform pg_temp.base_assert(pg_temp.clp_post(pg_temp.clp_bob(), 'Waits') = 'ok', '9: a post at the limit');
		v_wake := pg_temp.clp_newest(pg_temp.clp_bob());
		perform pg_temp.base_assert(exists (select 1 from public.qorpera_member_session_waiting_posts(pg_temp.clp_company(),
			pg_temp.clp_session(pg_temp.clp_bob()), pg_temp.clp_owner()) waiting where waiting.wake_id = v_wake.id), '9: waits for it');
		perform public.qorpera_take_member_session_account(pg_temp.clp_company(), pg_temp.clp_session(pg_temp.clp_bob()),
			pg_temp.clp_owner(), public.qorpera_sponsor_binding_connection(v_gpt), v_gpt, 1, v_run.compute_identity_id);
		perform pg_temp.base_assert((select sponsor_binding_id from public.qorpera_wake_occurrences where id = v_wake.id)
			= v_run.sponsor_binding_id, '9: and stays on Claude when the member chooses another account');
		raise exception 'clp-undo';
	exception when raise_exception then if sqlerrm <> 'clp-undo' then raise; end if;
	end;

	begin
		perform pg_temp.clp_clear();
		perform pg_temp.clp_pick('92400000-0000-4000-8000-000000000032', 'claude-fable-5-2');
		perform pg_temp.base_claims('authenticated', pg_temp.clp_owner());
		v := public.qorpera_start_agent_first_run(v_environment, '92400000-0000-4000-8000-000000000032');
		perform pg_temp.base_claims('service_role');
		perform pg_temp.base_assert(v ->> 'state' = 'started' and exists (select 1 from public.qorpera_session_turn_requests request
			where request.id = (v ->> 'turnRequestId')::uuid and request.sponsor_binding_id = v_run.sponsor_binding_id),
			'9: a first run in a thread on Claude is paid by the Claude login: ' || v::text);
		perform pg_temp.base_materialize();
		select run.id into v_id from public.qorpera_execution_runs run where run.source_id = (v ->> 'turnRequestId')::uuid;
		perform pg_temp.base_assert((select model_id from public.qorpera_execution_runs where id = v_id) = 'claude-fable-5-2',
			'9: on the model picked there');
		perform pg_temp.c4_end_job(v_id, 'failed');
		perform pg_temp.base_claims('authenticated', '92400000-0000-4000-8000-000000000002');
		perform pg_temp.base_assert(pg_temp.clp_state(format('select public.qorpera_resolve_failed_execution_run(%L, ''retry'')', v_id))
			in ('55000', '42501'), '9: another member cannot spend it with a retry');
		perform pg_temp.base_claims('authenticated', pg_temp.clp_owner());
		perform pg_temp.base_assert(pg_temp.clp_state(format('select public.qorpera_resolve_failed_execution_run(%L, ''retry'')', v_id))
			= 'ok', '9: its owner can');
		perform pg_temp.base_claims('service_role');
		raise exception 'clp-undo';
	exception when raise_exception then if sqlerrm <> 'clp-undo' then raise; end if;
	end;
	perform pg_temp.base_claims('service_role');

	v := jsonb_build_object('kind', 'staff_agent', 'staffAgentId', pg_temp.clp_bob(), 'requesterUserId', pg_temp.clp_owner(),
		'audience', jsonb_build_object('kind', 'company'), 'sessionKind', 'in_house', 'runId', v_run.id);
	v_routine := '{"kind":"routine","id":"14580000-0000-4000-8000-0000000000f1","title":"Daily","status":"active","timezone":null,
		"trigger":{"when":"every","minutes":60,"starts":null},"ends":null,"runs":null,"quiet":null,"effort":"medium","reply":"optional",
		"conclusion":null,"instructions":"Look."}';
	perform pg_temp.base_assert(public.qorpera_company_state_routine_rules(v_environment, pg_temp.clp_company(), v,
		'qorperaos/agents/bob/routines/daily.md', v_routine, true) is null, '9: a new routine on a clock is saved from there');
	perform pg_temp.base_assert(position('a Claude login pays only for work its member starts' in public.qorpera_company_state_routine_rules(
		v_environment, pg_temp.clp_company(), v, 'qorperaos/agents/bob/routines/daily.md', v_routine
			|| '{"trigger":{"when":"file-change","watch":"docs","match":"subtree"}}', true) #>> '{problems,0,message}') > 0, '9: a listener is not');
	perform pg_temp.base_assert(public.qorpera_company_state_routine_rules(v_environment, pg_temp.clp_company(),
		v || jsonb_build_object('runId', pg_temp.c4_alice() ->> 'runId'), 'qorperaos/agents/bob/routines/daily.md', v_routine, true) is null,
		'9: nor is anything in the way from a conversation on GPT');

	begin
		set local session_replication_role = replica;
		insert into public.qorpera_cloud_routines(profile_id, environment_id, client_routine_id, created_by_user_id, origin,
			owner_staff_agent_id, routine_key, folder_environment_id, folder_path, folder_path_version, folder_commit_id)
		values (pg_temp.clp_company(), v_environment, extensions.gen_random_uuid(), pg_temp.clp_owner(), 'agent', pg_temp.clp_bob(), 'daily',
			v_environment, 'QorperaOS/agents/bob/routines/daily.md', extensions.gen_random_uuid(), extensions.gen_random_uuid())
		returning id into v_id;
		update public.qorpera_cloud_routines set current_version = 1 where id = v_id;
		insert into public.qorpera_cloud_routine_versions(routine_id, version, client_version_id, profile_id, environment_id, staff_agent_id,
			title, prompt, triggers, effort, sponsor_binding_id, sponsor_version, content_sha256, created_by_user_id)
		values (v_id, 1, extensions.gen_random_uuid(), pg_temp.clp_company(), v_environment, pg_temp.clp_bob(), 'Daily', 'Look.',
			'[{"id":"file","kind":"schedule"}]', 'medium', v_gpt, 1, repeat('a', 64), pg_temp.clp_owner());
		set local session_replication_role = origin;
		perform pg_temp.base_assert(position('not paid by the Claude login this conversation runs on' in public.qorpera_folder_structured_decide(v_environment,
			v, extensions.gen_random_uuid(), 1, '{"op":"move","from":"QorperaOS/agents/bob/routines/daily.md",
				"to":"QorperaOS/agents/carol/routines/daily.md"}', 'QorperaOS/agents/bob/routines/daily.md',
			'QorperaOS/agents/carol/routines/daily.md') #>> '{problems,0,message}') > 0, '9: nor is one another account pays for handed to another agent');
		raise exception 'clp-undo';
	exception when raise_exception then if sqlerrm <> 'clp-undo' then raise; end if;
	end;

	begin
		set local session_replication_role = replica;
		update public.qorpera_execution_runs set sponsor_binding_id = v_run.sponsor_binding_id
		where id = (pg_temp.c4_alice() ->> 'runId')::uuid;
		set local session_replication_role = origin;
		perform set_config('qorpera.folder_worker', '{"action":"dispatch","species":"coding","harness":"codex","access":"read"}', true);
		perform pg_temp.base_assert(public.qorpera_company_state_worker_rules(v_environment, pg_temp.clp_company(),
			v || jsonb_build_object('staffAgentId', '92400000-0000-4000-8000-000000000030', 'runId', pg_temp.c4_alice() ->> 'runId'),
			null, public.qorpera_folder_key('QorperaOS/agents/alice/todos/onboarding/pdf/brief.md'),
			pg_temp.c4_brief(extensions.gen_random_uuid()), '{}') #>> '{problems,0,message}'
			= 'This conversation is on Claude, so its coding runs on Claude Code. Dispatch with harness claude-code.',
			'9: the agent is told how to code from there');
		raise exception 'clp-undo';
	exception when raise_exception then if sqlerrm <> 'clp-undo' then raise; end if;
	end;

	begin
		v_id := (pg_temp.c4_alice() ->> 'runId')::uuid;
		update public.qorpera_claude_logins set in_use = false where id = '14580000-0000-4000-8000-0000000000c1';
		update public.qorpera_claude_logins set in_use = true where id = '14580000-0000-4000-8000-0000000000c2';
		perform pg_temp.base_assert(public.qorpera_claude_worker_default_login(pg_temp.clp_company(),
			'92400000-0000-4000-8000-000000000030', v_id, pg_temp.clp_owner()) = '14580000-0000-4000-8000-0000000000c2',
			'9: a worker of a GPT conversation takes the login in use');
		set local session_replication_role = replica;
		update public.qorpera_execution_runs set sponsor_binding_id = v_run.sponsor_binding_id, model_provider = 'anthropic',
			model_id = 'claude-opus-5-6' where id = v_id;
		update public.qorpera_execution_sponsor_reservations set binding_id = v_run.sponsor_binding_id, sponsor_version = 1,
			provider_connection_id = public.qorpera_sponsor_binding_connection(v_run.sponsor_binding_id),
			provider_connection_version = 1 where run_id = v_id;
		update public.qorpera_native_provider_connection_leases set provider_connection_version = 1,
			provider_connection_id = public.qorpera_sponsor_binding_connection(v_run.sponsor_binding_id),
			credential_capsule_id = (v_binding ->> 'credentialCapsuleId')::uuid where run_id = v_id;
		update public.qorpera_wake_occurrences set sponsor_binding_id = v_run.sponsor_binding_id, sponsor_version = 1 where run_id = v_id;
		set local session_replication_role = origin;
		perform pg_temp.base_assert(public.qorpera_claude_worker_default_login(pg_temp.clp_company(),
			'92400000-0000-4000-8000-000000000030', v_id, pg_temp.clp_owner()) = '14580000-0000-4000-8000-0000000000c1',
			'9: a worker of a Claude conversation takes the login that pays for it');
		v := pg_temp.c4_dispatch(pg_temp.c4_alice() || jsonb_build_object('provider', 'anthropic', 'nativeHarness', 'claude-code',
			'model', 'claude-opus-5-6', 'credentialCapsuleId', v_binding ->> 'credentialCapsuleId'), 'clp-dispatch',
			'QorperaOS/agents/alice/todos/onboarding/clp', pg_temp.c4_brief('14580000-0000-4000-8000-0000000000d1'));
		perform pg_temp.base_assert(v -> 'units' -> 0 ->> 'outcome' = 'saved'
			and (pg_temp.c4_worker('14580000-0000-4000-8000-0000000000d1')).claude_login_id = '14580000-0000-4000-8000-0000000000c1',
			'9: so does one its brief sends to Claude Code: ' || v::text);
		raise exception 'clp-undo';
	exception when raise_exception then if sqlerrm <> 'clp-undo' then raise; end if;
	end;

	begin
		perform pg_temp.clp_clear();
		set local session_replication_role = replica;
		update public.qorpera_provider_connections set status = 'disabled' where owner_user_id = pg_temp.clp_owner() and provider = 'openai';
		set local session_replication_role = origin;
		perform pg_temp.base_assert(public.qorpera_member_first_run_sponsor(pg_temp.clp_company(), pg_temp.clp_owner()) is null,
			'9: a member with no ChatGPT login');
		perform pg_temp.clp_pick('92400000-0000-4000-8000-000000000032', 'claude-opus-5-6');
		perform pg_temp.base_claims('authenticated', pg_temp.clp_owner());
		v := public.qorpera_start_agent_first_run(v_environment, '92400000-0000-4000-8000-000000000032');
		perform pg_temp.base_claims('service_role');
		perform pg_temp.base_assert(v ->> 'state' = 'started', '9: starts an agent on Claude alone: ' || v::text);
		perform pg_temp.clp_activate(false);
		perform pg_temp.base_assert(pg_temp.clp_post('92400000-0000-4000-8000-000000000032', 'Engine off') = 'QRC04',
			'9: and that conversation is remembered as one Claude ran in');
		raise exception 'clp-undo';
	exception when raise_exception then if sqlerrm <> 'clp-undo' then raise; end if;
	end;
	perform pg_temp.base_claims('service_role');
end $$;

do $$
declare v_binding jsonb := current_setting('qorpera_test.clp_binding')::jsonb; v_run public.qorpera_execution_runs;
	v_gpt uuid := (current_setting('qorpera_test.base_sponsor')::jsonb ->> 'binding_id')::uuid; v_wake public.qorpera_wake_occurrences;
	v_card uuid := extensions.gen_random_uuid(); v_review uuid;
begin
	select * into v_run from public.qorpera_execution_runs where id = (v_binding ->> 'runId')::uuid;
	perform pg_temp.base_assert((select payer.binding_id from public.qorpera_starter_sponsor(pg_temp.clp_company(), pg_temp.clp_owner(),
		pg_temp.clp_bob(), v_run.sponsor_binding_id) payer) = v_run.sponsor_binding_id,
		'10: whatever follows a run on Claude is offered that login');

	perform public.qorpera_append_native_interaction_request((v_binding ->> 'leaseId')::uuid, v_run.id, v_run.job_id,
		(v_binding ->> 'runnerId')::uuid, (v_binding ->> 'assignmentId')::uuid, (v_binding ->> 'credentialCapsuleId')::uuid,
		(v_binding ->> 'computeIdentityId')::uuid, 'anthropic', 'claude-code', v_card, '{"schema":"qorpera.interaction/v1",
		"surface":"question","title":"Which?","payload":{"options":[{"label":"A","value":"a"},{"label":"B","value":"b"}]}}');
	perform public.qorpera_record_action_review(v_binding, jsonb_build_object('callId', 'clp-review', 'tool', 'send_email',
		'effect', 'external', 'argumentSha256', repeat('d', 64), 'action', jsonb_build_object('title', 'Send an email',
			'target', 'bob@acme.test', 'details', jsonb_build_object('subject', 'Moved')), 'decision', 'ask', 'ruleIds', '[]'::jsonb,
		'builtIn', 'none', 'reason', 'Unsure.', 'proposedRule', null, 'reviewerModel', 'gpt-6-luna'));
	select id into strict v_review from public.qorpera_action_reviews where run_id = v_run.id and call_id = 'clp-review';
	set local session_replication_role = replica;
	update public.qorpera_action_reviews set held_until = clock_timestamp() - interval '1 minute' where id = v_review;
	set local session_replication_role = origin;

	perform pg_temp.base_claims('authenticated', pg_temp.clp_owner());
	perform public.qorpera_answer_interaction(v_run.session_id, extensions.gen_random_uuid(), v_card, 'answered', '{"values":["a"]}', v_gpt, 1);
	perform pg_temp.base_claims('service_role');
	v_wake := pg_temp.clp_newest(pg_temp.clp_bob());
	perform pg_temp.base_assert(v_wake.wake_kind = 'room' and v_wake.sponsor_binding_id = v_run.sponsor_binding_id,
		'10: an answered question goes on with the Claude login');
	perform pg_temp.base_claims('authenticated', pg_temp.clp_owner());
	perform public.qorpera_answer_action_review(v_review, extensions.gen_random_uuid(), 'allow_once', null, null, null);
	perform pg_temp.base_claims('service_role');
	perform pg_temp.base_assert((pg_temp.clp_newest(pg_temp.clp_bob())).id <> v_wake.id
		and (pg_temp.clp_newest(pg_temp.clp_bob())).sponsor_binding_id = v_run.sponsor_binding_id,
		'10: an approval too, for a member with no other account');

	begin
		perform pg_temp.c4_end_job(v_run.id, 'failed');
		perform pg_temp.base_assert(pg_temp.clp_post(pg_temp.clp_bob(), 'Fails') = 'ok', '10: a post that fails');
		v_wake := pg_temp.clp_newest(pg_temp.clp_bob());
		set local session_replication_role = replica;
		update public.qorpera_wake_occurrences set status = 'cancelled', finished_at = clock_timestamp()
		where status = 'queued' and id <> v_wake.id;
		set local session_replication_role = origin;
		perform pg_temp.base_materialize();
		perform pg_temp.c4_end_job((pg_temp.clp_run(v_wake.id)).id, 'failed');
		perform pg_temp.base_claims('authenticated', pg_temp.clp_owner());
		perform public.qorpera_retry_room_delivery((pg_temp.clp_run(v_wake.id)).id, v_gpt, 1);
		perform pg_temp.base_claims('service_role');
		perform pg_temp.base_assert((pg_temp.clp_newest(pg_temp.clp_bob())).id <> v_wake.id
			and (pg_temp.clp_newest(pg_temp.clp_bob())).sponsor_binding_id = v_run.sponsor_binding_id,
			'10: and a retry');
		raise exception 'clp-undo';
	exception when raise_exception then if sqlerrm <> 'clp-undo' then raise; end if;
	end;
	perform pg_temp.base_claims('service_role');
end $$;

do $$
declare v_wake public.qorpera_wake_occurrences; v_binding jsonb := current_setting('qorpera_test.clp_binding')::jsonb;
begin
	insert into public.qorpera_session_models(session_id, model_id, reasoning_effort, version, updated_by_user_id)
	values (pg_temp.clp_session('92400000-0000-4000-8000-000000000033'), 'claude-opus-5-6', 'high', 1, pg_temp.clp_owner());
	perform pg_temp.clp_activate(false);
	perform pg_temp.base_assert(not public.qorpera_session_wants_claude(pg_temp.clp_session('92400000-0000-4000-8000-000000000033'),
		pg_temp.clp_owner()),
		'7: a conversation Claude never ran in is as before');
	perform pg_temp.base_assert(pg_temp.clp_post(pg_temp.clp_bob(), 'Engine off again') = 'QRC04',
		'7: with the engine off again a Claude conversation is refused, never sent to ChatGPT');
	perform pg_temp.base_assert(public.qorpera_describe_native_tool_authority(v_binding) #>> '{identity,provider}' = 'anthropic',
		'7: a run already at work finishes');
	perform pg_temp.clp_pick(pg_temp.clp_bob(), 'gpt-6.2-sol');
	perform pg_temp.base_assert(pg_temp.clp_post(pg_temp.clp_bob(), 'On GPT then') = 'ok', '7: until the member picks another model');
	v_wake := pg_temp.clp_newest(pg_temp.clp_bob());
	perform pg_temp.base_assert(pg_temp.clp_login_of(v_wake.sponsor_binding_id) is null, '7: which its own account pays for');
end $$;

select pg_temp.base_assert(not has_function_privilege('authenticated', fn.oid, 'execute')
	and not has_function_privilege('service_role', fn.oid, 'execute')
	and not has_function_privilege('qorpera_secret_broker', fn.oid, 'execute'), '8: no role calls ' || fn.proname)
from pg_proc fn where fn.pronamespace = 'public'::regnamespace and fn.proname in ('qorpera_member_claude_payer',
	'qorpera_link_member_claude_login', 'qorpera_conversation_payer', 'qorpera_native_login_run_binding',
	'qorpera_claude_run_admitted') \g /dev/null

rollback;
