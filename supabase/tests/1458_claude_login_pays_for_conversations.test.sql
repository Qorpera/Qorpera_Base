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
	select * from public.qorpera_wake_occurrences where staff_agent_id = p_staff order by created_at desc, id desc limit 1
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
	perform pg_temp.clp_pick(pg_temp.clp_bob(), 'claude-opus-5-5');
	perform pg_temp.base_assert(pg_temp.clp_post(pg_temp.clp_bob(), 'Off') = 'ok', '1: a post while the engine is off');
	perform pg_temp.base_materialize();
	v_wake := pg_temp.clp_newest(pg_temp.clp_bob());
	v_run := pg_temp.clp_run(v_wake.id);
	perform pg_temp.base_assert(v_run.model_provider = 'openai' and v_run.claude_model = 'claude-opus-5-5'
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
	perform pg_temp.base_assert(v_run.model_provider = 'anthropic' and v_run.model_id = 'claude-opus-5-5'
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
		and v #>> '{identity,model}' = 'claude-opus-5-5', '3: a tool call is checked against the Claude login: ' || v::text);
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
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_company_state_routine_payer(pg_temp.clp_company(),
		pg_temp.clp_owner(), v_parent.sponsor_binding_id)), '4: a routine finds no payer rather than another account');
	perform pg_temp.base_assert(pg_temp.clp_state(format('select public.qorpera_coding_owner_payer(%L, %L, ''codex'', %L)',
		pg_temp.clp_company(), pg_temp.clp_owner(), v_parent.sponsor_binding_id)) = '55000', '4: coding is refused, not paid by ChatGPT');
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
	perform pg_temp.base_assert(pg_temp.clp_post(pg_temp.clp_bob(), 'Me too', '92400000-0000-4000-8000-000000000002')
		in ('QRC04', '42501'), '5: another member posting there does not spend the owner''s login');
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
declare v_wake public.qorpera_wake_occurrences; v_binding jsonb := current_setting('qorpera_test.clp_binding')::jsonb;
begin
	perform pg_temp.clp_activate(false);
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
