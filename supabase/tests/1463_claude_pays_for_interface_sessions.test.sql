-- @fixture 1461_claude_pays_for_what_follows.test.sql until "create function pg_temp.cwf_first_steps(p_name text) returns jsonb language plpgsql as $$"

create function pg_temp.cis_dana() returns uuid language sql immutable as $$
	select '14630000-0000-4000-8000-000000000001'::uuid
$$;
create function pg_temp.cis_agent() returns uuid language sql as $$
	select staff_agent_id from public.qorpera_company_cofounders where profile_id = pg_temp.clp_company()
$$;
create function pg_temp.cis_keep(p_name text, p_value text) returns void language sql as $$
	select set_config('qorpera_test.cis_' || p_name, p_value, true)::text::void
$$;
create function pg_temp.cis(p_name text) returns text language sql as $$
	select current_setting('qorpera_test.cis_' || p_name)
$$;
create function pg_temp.cis_member(p_user uuid, p_sql text) returns jsonb language plpgsql as $$
declare v jsonb;
begin
	perform pg_temp.base_claims('authenticated', p_user);
	set local role authenticated;
	execute p_sql into v;
	reset role;
	perform pg_temp.base_claims('service_role');
	return v;
end $$;
create function pg_temp.cis_service(p_sql text) returns jsonb language plpgsql as $$
declare v jsonb;
begin
	perform pg_temp.base_claims('service_role');
	set local role service_role;
	execute p_sql into v;
	reset role;
	return v;
end $$;
create function pg_temp.cis_error(p_call text) returns text language plpgsql as $$
declare v jsonb;
begin
	execute p_call into v;
	return 'ok';
exception when others then
	perform pg_temp.base_claims('service_role');
	return case when sqlstate = 'PGRST' then sqlerrm::jsonb ->> 'code' else sqlstate || ' ' || sqlerrm end;
end $$;
create function pg_temp.cis_member_error(p_user uuid, p_sql text) returns text language sql as $$
	select pg_temp.cis_error(format('select pg_temp.cis_member(%L, %L)', p_user, p_sql))
$$;
create function pg_temp.cis_service_error(p_sql text) returns text language sql as $$
	select pg_temp.cis_error(format('select pg_temp.cis_service(%L)', p_sql))
$$;
create function pg_temp.cis_broker(p_sql text) returns jsonb language plpgsql as $$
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
create function pg_temp.cis_sign_in(p_user uuid, p_email text) returns uuid language plpgsql as $$
declare v_id uuid := extensions.gen_random_uuid(); v_capability text := encode(extensions.gen_random_bytes(32), 'hex');
	v_identity uuid; v_login uuid; v jsonb;
begin
	select id into v_identity from public.qorpera_member_compute_identities where owner_user_id = p_user
		and profile_id = pg_temp.clp_company();
	if v_identity is null then
		v_identity := (pg_temp.cis_member(p_user, format('select public.qorpera_upsert_member_compute_identity(%L, %L, ''Another'',
			''qorpera-member-linux'', ''v1'', ''["agent_turn"]'', ''{"network":"provider-native-only","credentialExport":false}'')',
			pg_temp.clp_company(), extensions.gen_random_uuid())) ->> 'compute_identity_id')::uuid;
	end if;
	v_login := (pg_temp.cis_member(p_user, format('select public.qorpera_begin_native_provider_login(%L, %L, %L, %L, ''anthropic'',
		''claude-code'', %L, 900)', pg_temp.clp_company(), extensions.gen_random_uuid(), extensions.gen_random_uuid(), v_identity,
		v_capability)) ->> 'login_id')::uuid;
	v := pg_temp.cis_broker(format($q$select public.qorpera_complete_claude_login_sign_in('12680000-0000-4000-8000-000000000040',
		repeat('c', 64), %L, %L, %L, 'vault-root-1', encode(%L::bytea, 'base64'), encode(sha256(%L::bytea), 'hex'), null, %L)$q$,
		v_login, v_capability, v_id, 'files-' || v_id, 'files-' || v_id, p_email));
	perform pg_temp.base_assert(v ->> 'claudeLoginId' = v_id::text, 'the sign-in completes: ' || v::text);
	return v_id;
end $$;
create function pg_temp.cis_refuse(p_login uuid) returns text language plpgsql as $$
declare v jsonb; v_round integer;
begin
	for v_round in 1..2 loop
		update public.qorpera_claude_logins set checked_at = case when id = p_login then clock_timestamp() - interval '1 day'
				else clock_timestamp() end,
			refused_at = case when id = p_login and refused_at is not null then clock_timestamp() - interval '3 minutes' else refused_at end
		where status = 'active';
		v := pg_temp.cis_broker('select public.qorpera_take_idle_claude_login_renewal(''12680000-0000-4000-8000-000000000050'',
			repeat(''a'', 64))');
		perform pg_temp.base_assert(v ->> 'claudeLoginId' = p_login::text, 'the vault looks at the login: ' || v::text);
		v := pg_temp.cis_broker(format('select public.qorpera_release_claude_login_renewal(''12680000-0000-4000-8000-000000000050'',
			repeat(''a'', 64), %L, %L, ''refused'')', p_login, v #>> '{renewal,token}'));
	end loop;
	return v ->> 'state';
end $$;
create function pg_temp.cis_default(p_user uuid, p_conversation text, p_coding text default null, p_effort text default null)
returns void language sql as $$
	select pg_temp.cis_member(p_user, format('select to_jsonb(public.qorpera_set_member_default_models(%L, %L, null, %L, %L, %s))',
		pg_temp.clp_company(), p_conversation, p_coding, p_effort,
		coalesce((select version from public.qorpera_member_default_models where user_id = p_user), 0)))::text::void
$$;
create function pg_temp.cis_session(p_id uuid) returns public.qorpera_surface_sessions language sql as $$
	select * from public.qorpera_surface_sessions where id = p_id
$$;
create function pg_temp.cis_line(p_id uuid) returns text language sql as $$
	select body from public.qorpera_surface_session_messages where session_id = p_id and author_kind = 'system'
	order by created_at desc, id desc limit 1
$$;
create function pg_temp.cis_claim(p_lane text) returns jsonb language sql as $$
	select pg_temp.cis_service(format('select public.qorpera_surface_claim_pending_jobs_for_lane(16, %L)', p_lane))
$$;
create function pg_temp.cis_enqueue(p_session uuid) returns jsonb language plpgsql as $$
declare v_claimed jsonb := pg_temp.cis_claim('sessions'); v_row public.qorpera_surface_sessions := pg_temp.cis_session(p_session); v jsonb;
begin
	perform pg_temp.base_assert(not exists (select 1 from jsonb_array_elements(v_claimed -> 'sessions') as item
		where (pg_temp.cis_session((item ->> 'sessionId')::uuid)).claude_binding_id is not null and item -> 'sponsor' <> 'null'::jsonb),
		'nothing else is offered to pay: ' || v_claimed::text);
	perform pg_temp.base_assert(v_row.state in ('running', 'reconciling_running') and v_row.lease_token is not null,
		'the session is claimed: ' || to_jsonb(v_row)::text);
	v := pg_temp.cis_service(format('select public.qorpera_surface_enqueue_session_run(%L, %L)', p_session, v_row.lease_token));
	return v || jsonb_build_object('leaseToken', v_row.lease_token);
end $$;
create function pg_temp.cis_turn(p_session uuid) returns jsonb language plpgsql as $$
declare v jsonb := pg_temp.cis_enqueue(p_session); v_turn jsonb;
begin
	perform pg_temp.base_assert(v ->> 'status' = 'enqueued' and v ->> 'workerId' is not null, 'its turn is a coding turn: ' || v::text);
	v_turn := pg_temp.cwf_coding_turn((v ->> 'workerId')::uuid);
	return v_turn || jsonb_build_object('worker', v ->> 'workerId', 'surfaceLease', v ->> 'leaseToken');
end $$;
create function pg_temp.cis_done(p_turn jsonb, p_head text) returns void language plpgsql as $$
declare v_worker uuid := (p_turn ->> 'worker')::uuid; v_token uuid;
begin
	select lease_token into v_token from public.qorpera_coding_sessions where worker_id = v_worker;
	perform pg_temp.cis_service(format(
		'select to_jsonb(public.qorpera_complete_coding_turn(p_worker_id => %L, p_lease_token => %L, p_outcome => ''succeeded'',
			p_summary => ''Done.'', p_artifacts => %L))', v_worker, v_token, jsonb_build_array(jsonb_build_object('kind', 'staged',
			'branch', 'qorpera/coding/' || v_worker, 'baseSha', repeat('1', 40), 'headSha', repeat(p_head, 40)))));
	perform pg_temp.c4_end_job((p_turn ->> 'runId')::uuid, 'completed');
end $$;
create function pg_temp.cis_change(p_session uuid, p_title text, p_head text, p_path text, p_retain boolean default false)
returns uuid language sql as $$
	select (public.qorpera_record_surface_change(p_session, p_title, p_title, 'git_range', repeat('1', 40), repeat(p_head, 40),
		'{}'::uuid[], array[p_path], null, null, p_retain) ->> 'changeId')::uuid
$$;
create function pg_temp.cis_checks(p_session uuid, p_turn jsonb, p_status text) returns void language sql as $$
	select pg_temp.cis_service(format('select public.qorpera_native_surface_report_progress(%L, %L, %L, null, null, %L)',
		pg_temp.clp_company(), p_session, p_turn ->> 'surfaceLease', jsonb_build_object('status', p_status, 'summary', 'Checkout '
			|| p_status, 'commands', jsonb_build_array(jsonb_build_object('name', 'checkout', 'status', p_status)))))::text::void
$$;
create function pg_temp.cis_escalation(p_session uuid) returns public.qorpera_wake_occurrences language sql as $$
	select wake.* from public.qorpera_surface_escalations as escalation
	join public.qorpera_wake_occurrences as wake on wake.id = escalation.wake_id
	where escalation.session_id = p_session order by escalation.created_at desc, escalation.id desc limit 1
$$;
create function pg_temp.cis_approve(p_session uuid) returns void language plpgsql as $$
declare v_review jsonb := pg_temp.cwf_go(pg_temp.cis_escalation(p_session));
begin
	perform public.qorpera_native_surface_review_turn(v_review, p_session, 'approve', 'Good.');
	perform pg_temp.cwf_end(v_review);
	perform pg_temp.cwf_end(pg_temp.cwf_go(pg_temp.cis_escalation(p_session)));
end $$;
create function pg_temp.cis_flags(p_engine boolean, p_coding_folders boolean default true) returns void language plpgsql as $$
declare v_manifest jsonb; v_bundle public.qorpera_runtime_bundles; v_file text;
begin
	perform pg_temp.clp_activate(p_engine);
	select bundle.* into strict v_bundle from public.qorpera_active_runtime_bundle as active
	join public.qorpera_runtime_bundles as bundle on bundle.id = active.runtime_bundle_id where active.singleton;
	v_manifest := v_bundle.manifest;
	foreach v_file in array array['cloud-surface-escalation-wake.ts', 'cloud-surface-completion-wake.ts', 'cloud-surface-coding-tools.ts',
		'cloud-claude-mcp-bridge.ts'] loop
		v_manifest := jsonb_set(v_manifest, array['implementation', 'packages/runtime/src/' || v_file], to_jsonb(repeat('d', 64)));
	end loop;
	if not p_coding_folders then
		v_manifest := v_manifest #- '{implementation,packages/runtime/src/cloud-surface-coding-tools.ts}';
	end if;
	insert into public.qorpera_runtime_bundles(bundle_key, version, manifest, sha256)
	select v_bundle.bundle_key, max(version) + 1, v_manifest, encode(extensions.digest(convert_to(v_manifest::text, 'utf8'), 'sha256'), 'hex')
	from public.qorpera_runtime_bundles where bundle_key = v_bundle.bundle_key returning * into strict v_bundle;
	update public.qorpera_active_runtime_bundle set runtime_bundle_id = v_bundle.id, runtime_bundle_sha256 = v_bundle.sha256 where singleton;
end $$;
create function pg_temp.cis_host(p_binding jsonb, p_name text, p_args jsonb) returns jsonb language plpgsql as $$
begin
	set local session_replication_role = replica;
	update public.qorpera_runner_jobs set lease_token_sha256 = encode(extensions.digest(convert_to('cis-host-lease-token', 'utf8'), 'sha256'), 'hex')
	where id = (p_binding ->> 'jobId')::uuid;
	set local session_replication_role = origin;
	perform pg_temp.base_claims('service_role');
	return public.qorpera_native_host_call((p_binding ->> 'jobId')::uuid, 'cis-host-lease-token', p_name,
		p_args || jsonb_build_object('p_profile_id', pg_temp.clp_company()));
end $$;
create function pg_temp.cis_host_error(p_binding jsonb, p_name text, p_args jsonb) returns text language sql as $$
	select pg_temp.cis_error(format('select pg_temp.cis_host(%L, %L, %L)', p_binding, p_name, p_args))
$$;
create function pg_temp.cis_post(p_user uuid, p_staff uuid, p_text text) returns jsonb language plpgsql as $$
declare v_state text := pg_temp.clp_post(p_staff, p_text, p_user);
begin
	perform pg_temp.base_assert(v_state = 'ok', p_text || ': ' || v_state);
	return pg_temp.cwf_go(pg_temp.clp_newest(p_staff));
end $$;
create function pg_temp.cis_paid(p_binding uuid) returns boolean language sql as $$
	select public.qorpera_claude_binding_owner(p_binding) is not distinct from pg_temp.cis_dana()
$$;
create function pg_temp.cis_all_paid(p_step text) returns void language plpgsql as $$
declare v jsonb;
begin
	select jsonb_agg(to_jsonb(odd)) into v from (
		select 'run' as kind, run.id, run.requested_by_user_id as requester, run.sponsor_binding_id as binding
		from public.qorpera_execution_runs as run where run.id <> all(pg_temp.cis('before_runs')::uuid[])
		union all
		select 'wake', wake.id, wake.requested_by_user_id, wake.sponsor_binding_id
		from public.qorpera_wake_occurrences as wake where wake.id <> all(pg_temp.cis('before_wakes')::uuid[])
		union all
		select 'worker', worker.id, worker.owner_user_id, worker.owner_sponsor_binding_id
		from public.qorpera_runtime_workers as worker where worker.id <> all(pg_temp.cis('before_workers')::uuid[])
			and not public.qorpera_surface_is_preview_builder(worker.id)
		union all
		select 'session', session.id, coalesce(public.qorpera_claude_binding_owner(session.claude_binding_id)), session.claude_binding_id
		from public.qorpera_surface_sessions as session
	) as odd where not pg_temp.cis_paid(odd.binding) or odd.requester is distinct from pg_temp.cis_dana();
	perform pg_temp.base_assert(v is null, p_step || ': only the one login pays: ' || v::text);
end $$;

insert into auth.users(id, email, raw_user_meta_data) values (pg_temp.cis_dana(), 'dana@example.test', '{"full_name":"Dana","name":"Dana","display_name":"Dana"}');
insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role)
values (pg_temp.clp_company(), pg_temp.cis_dana(), 'dana@example.test', 'Dana', 'contributor');
insert into public.qorpera_claude_sign_in_members(user_id) values (pg_temp.cis_dana());
set local session_replication_role = replica;
insert into public.qorpera_coding_machines(id, kind, profile_id, environment_id, member_user_id, owner, machine_id_sha256, binding)
values ('14630000-0000-4000-8000-0000000000d1', 'member', pg_temp.clp_company(), pg_temp.cwf_environment(), pg_temp.cis_dana(),
	'exec-1461', repeat('6', 64), '{}');
set local session_replication_role = origin;
update public.qorpera_surface_settings set enabled = true, updated_at = clock_timestamp() where singleton;
select pg_temp.cis_flags(true) \g /dev/null
select pg_temp.cis_keep('login', pg_temp.cis_sign_in(pg_temp.cis_dana(), 'dana@example.test')::text) \g /dev/null
select pg_temp.cis_default(pg_temp.cis_dana(), 'claude-fable-5-2') \g /dev/null
select pg_temp.cis_keep('shop', pg_temp.cis_member(pg_temp.clp_owner(), format(
	'select public.qorpera_create_surface(%L, ''Shop'', ''shop'', ''live_build'', ''website'', ''globe'', ''#0a84ff'', null, null, false)',
	pg_temp.clp_company())) ->> 'id') \g /dev/null
select pg_temp.cis_keep('portal', pg_temp.cis_member(pg_temp.clp_owner(), format(
	'select public.qorpera_create_surface(%L, ''Portal'', ''portal'', ''live_build'', ''web_app'', ''globe'', ''#0a84ff'', null, null, false)',
	pg_temp.clp_company())) ->> 'id') \g /dev/null
update public.qorpera_surfaces set live_head_sha = repeat('1', 40) where id in (pg_temp.cis('shop')::uuid, pg_temp.cis('portal')::uuid);
select pg_temp.cis_keep('before_runs', array(select id from public.qorpera_execution_runs)::text),
	pg_temp.cis_keep('before_wakes', array(select id from public.qorpera_wake_occurrences)::text),
	pg_temp.cis_keep('before_workers', array(select id from public.qorpera_runtime_workers)::text) \g /dev/null

savepoint cis_walk;
do $$
declare v_talk jsonb; v jsonb; v_session uuid; v_turn jsonb; v_run public.qorpera_execution_runs; v_binding uuid; v_review jsonb;
	v_worker uuid; v_wake public.qorpera_wake_occurrences; v_card uuid := extensions.gen_random_uuid(); v_copy text;
begin
	perform pg_temp.base_assert(exists (select 1 from public.qorpera_company_account_sponsor(pg_temp.clp_company(), pg_temp.cwf_alice()))
		and public.qorpera_member_first_run_sponsor(pg_temp.clp_company(), pg_temp.clp_owner()) is not null
		and public.qorpera_surface_resolve_sponsor(pg_temp.clp_company()) is not null
		and public.qorpera_member_first_run_sponsor(pg_temp.clp_company(), pg_temp.cis_dana()) is null,
		'1: the company and another member have ChatGPT, this member has not');
	v_talk := pg_temp.cis_post(pg_temp.cis_dana(), pg_temp.cwf_alice(), 'Build a checkout');
	v_run := pg_temp.cwf_run(v_talk);
	v_binding := v_run.sponsor_binding_id;
	perform pg_temp.base_assert(v_run.model_id = 'claude-fable-5-2' and pg_temp.cis_paid(v_binding), '1: a run on Claude: '
		|| to_jsonb(v_run)::text);
	v := pg_temp.cis_host(v_talk, 'qorpera_native_surface_start_session', jsonb_build_object('p_surface_id', pg_temp.cis('shop'),
		'p_prompt', 'Build checkout', 'p_title', 'Checkout', 'p_notify_on_ready', true, 'p_review_policy', 'critic'));
	v_session := (v ->> 'sessionId')::uuid;
	perform pg_temp.base_assert((pg_temp.cis_session(v_session)).claude_binding_id = v_binding
		and (pg_temp.cis_session(v_session)).claude_model = 'claude-fable-5-2'
		and (pg_temp.cis_session(v_session)).parent_run_id = v_run.id, '1: its session is paid by the same login: ' || v::text);
	perform pg_temp.cis_keep('session', v_session::text);
	perform pg_temp.cis_keep('binding', v_binding::text);

	v_turn := pg_temp.cis_turn(v_session);
	v_run := pg_temp.cwf_run(v_turn);
	v_worker := (v_turn ->> 'worker')::uuid;
	perform pg_temp.base_assert(v_run.sponsor_binding_id = v_binding and v_run.requested_by_user_id = pg_temp.cis_dana()
		and v_run.model_id = 'claude-fable-5-2' and v_run.claude_model = 'claude-fable-5-2'
		and v_run.claude_effort = (pg_temp.cwf_run(v_talk)).claude_effort
		and (pg_temp.c4_worker(v_worker)).harness = 'claude-code'
		and (pg_temp.c4_worker(v_worker)).claude_login_id = pg_temp.cis('login')::uuid,
		'2: the turn runs on that login and model: ' || to_jsonb(v_run)::text);
	perform pg_temp.cis_change(v_session, 'Checkout', '2', 'src/checkout.tsx');
	perform pg_temp.cis_checks(v_session, v_turn, 'failed');
	perform pg_temp.cis_done(v_turn, '2');
	perform pg_temp.base_assert((pg_temp.cis_session(v_session)).state = 'queued', '2: failed checks send it back');
	v_turn := pg_temp.cis_turn(v_session);
	perform pg_temp.cis_checks(v_session, v_turn, 'passed');
	perform pg_temp.cis_done(v_turn, '2');
	perform pg_temp.cis_all_paid('2');

	v_wake := pg_temp.cis_escalation(v_session);
	perform pg_temp.base_assert((pg_temp.cis_session(v_session)).state = 'needs_input' and v_wake.sponsor_binding_id = v_binding
		and v_wake.requested_by_user_id = pg_temp.cis_dana() and v_wake.parent_run_id is null, '3: a critic is asked: ' || to_jsonb(v_wake)::text);
	perform pg_temp.cwf_end(v_talk);
	v_review := pg_temp.cwf_go(v_wake);
	perform pg_temp.base_assert((pg_temp.cwf_run(v_review)).model_id = 'claude-fable-5-2', '3: on Claude');
	foreach v_copy in array array['update public.qorpera_surface_sessions set claude_binding_id = null where id = %1$L',
		'update public.qorpera_surface_sessions set claude_binding_id = %2$L where id = %1$L',
		'update public.qorpera_wake_occurrences set sponsor_binding_id = %2$L where id = %3$L',
		'update public.qorpera_surface_escalations set session_id = %4$L where wake_id = %3$L'] loop
		begin
			v_run := pg_temp.cwf_run(v_review);
			set local session_replication_role = replica;
			execute format(v_copy, v_session, pg_temp.cwf_gpt(), v_wake.id, extensions.gen_random_uuid());
			set local session_replication_role = origin;
			perform pg_temp.base_assert(not public.qorpera_claude_run_admitted(v_run, public.qorpera_sponsor_binding_connection(v_binding)),
				'3: a report is admitted only for its session''s login: ' || v_copy);
			raise exception 'cis-undo';
		exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
		end;
	end loop;
	perform pg_temp.base_assert(public.qorpera_claude_run_admitted(pg_temp.cwf_run(v_review),
		public.qorpera_sponsor_binding_connection(v_binding)) and not public.qorpera_claude_run_admitted(jsonb_populate_record(
		pg_temp.cwf_run(v_review), jsonb_build_object('requested_by_user_id', pg_temp.clp_owner())),
		public.qorpera_sponsor_binding_connection(v_binding)), '3: and only for its owner');
	perform public.qorpera_native_surface_review_turn(v_review, v_session, 'revise', 'The total is wrong.');
	perform pg_temp.cwf_end(v_review);
	v_turn := pg_temp.cis_turn(v_session);
	perform pg_temp.base_assert((select input_text like '%The total is wrong.%' from public.qorpera_coding_session_turns
		where worker_id = v_worker and sequence = 3), '3: its fix is a turn of the session');
	perform pg_temp.cis_checks(v_session, v_turn, 'passed');
	perform pg_temp.cis_done(v_turn, '2');
	v_review := pg_temp.cwf_go(pg_temp.cis_escalation(v_session));
	perform public.qorpera_native_surface_review_turn(v_review, v_session, 'approve', 'Good.');
	perform pg_temp.cwf_end(v_review);
	v_wake := pg_temp.cis_escalation(v_session);
	perform pg_temp.base_assert((select reason = 'verified_ready' from public.qorpera_surface_escalations where wake_id = v_wake.id)
		and (pg_temp.cis_session(v_session)).state = 'ready', '3: the agent is told it is ready');
	v_review := pg_temp.cwf_go(v_wake);
	perform pg_temp.cis_all_paid('3');

	perform pg_temp.cis_host(v_review, 'qorpera_native_surface_steer_session',
		jsonb_build_object('p_session_id', v_session, 'p_message', 'Add a coupon field', 'p_mode', 'interrupt'));
	perform pg_temp.cwf_end(v_review);
	v_turn := pg_temp.cis_turn(v_session);
	perform pg_temp.cis_service(format('select to_jsonb(public.qorpera_complete_coding_turn(p_worker_id => %L, p_lease_token => %L,
		p_outcome => ''blocked'', p_summary => ''Which coupons?'', p_needs => ''Which coupons?'',
		p_options => ''["All"]''))', v_worker,
		(select lease_token from public.qorpera_coding_sessions where worker_id = v_worker)));
	perform pg_temp.c4_end_job((v_turn ->> 'runId')::uuid, 'completed');
	v_wake := pg_temp.cis_escalation(v_session);
	perform pg_temp.base_assert((pg_temp.cis_session(v_session)).state = 'needs_input'
		and (select reason = 'needs_input' from public.qorpera_surface_escalations where wake_id = v_wake.id), '4: a question reaches the agent');
	v_review := pg_temp.cwf_go(v_wake);
	perform public.qorpera_append_native_interaction_request((v_review ->> 'leaseId')::uuid, (v_review ->> 'runId')::uuid,
		(v_review ->> 'jobId')::uuid, (v_review ->> 'runnerId')::uuid, (v_review ->> 'assignmentId')::uuid,
		(v_review ->> 'credentialCapsuleId')::uuid, (v_review ->> 'computeIdentityId')::uuid, 'anthropic', 'claude-code', v_card,
		'{"schema":"qorpera.interaction/v1","surface":"question","title":"Which coupons?",
		"payload":{"options":[{"label":"All","value":"all"},{"label":"One","value":"one"}]}}');
	perform pg_temp.cwf_end(v_review);
	perform pg_temp.cis_keep('card', v_card::text);
	perform pg_temp.cis_keep('card_run', v_review ->> 'runId');
	perform pg_temp.cis_all_paid('4');
end $$;

do $$
declare v_session uuid := pg_temp.cis('session')::uuid; v_card_session uuid; v jsonb; v_answer jsonb; v_turn jsonb; v_other uuid;
	v_change uuid; v_second uuid; v_preview uuid; v_repair uuid; v_state text; v_job jsonb; v_worker uuid; v_mission uuid;
	v_automation uuid; v_wake public.qorpera_wake_occurrences;
begin
	select session_id into v_card_session from public.qorpera_execution_runs where id = pg_temp.cis('card_run')::uuid;
	perform pg_temp.cis_member(pg_temp.cis_dana(), format('select to_jsonb(public.qorpera_answer_interaction(%L, %L, %L, ''answered'',
		''{"values":["all"]}'', null, null))', v_card_session, extensions.gen_random_uuid(), pg_temp.cis('card')));
	v_answer := pg_temp.cwf_go(pg_temp.clp_newest(pg_temp.cis_agent()));
	perform pg_temp.base_assert(pg_temp.cis_paid((pg_temp.cwf_run(v_answer)).sponsor_binding_id), '4: the answer goes on with the login');
	perform pg_temp.cis_host(v_answer, 'qorpera_native_surface_steer_session',
		jsonb_build_object('p_session_id', v_session, 'p_message', 'All coupons', 'p_mode', 'interrupt'));
	v_other := (pg_temp.cis_host(v_answer, 'qorpera_native_spawn_cross_surface_session', jsonb_build_object(
		'p_source_surface_id', pg_temp.cis('portal'), 'p_target_surface_slug', 'shop', 'p_prompt', 'Show totals',
		'p_title', 'Totals')) ->> 'sessionId')::uuid;
	perform pg_temp.base_assert((pg_temp.cis_session(v_other)).claude_binding_id = pg_temp.cis('binding')::uuid,
		'5: a hand-off keeps the login');
	perform pg_temp.cwf_end(v_answer);
	v_turn := pg_temp.cis_turn(v_session);
	perform pg_temp.cis_checks(v_session, v_turn, 'passed');
	perform pg_temp.cis_done(v_turn, '3');
	perform pg_temp.cis_approve(v_session);
	v_turn := pg_temp.cis_turn(v_other);
	perform pg_temp.cis_checks(v_other, v_turn, 'passed');
	v_second := pg_temp.cis_change(v_other, 'Totals', '4', 'src/checkout.tsx', true);
	perform pg_temp.cis_done(v_turn, '4');
	select id into strict v_change from public.qorpera_surface_changes where session_id = v_session and status = 'staged'
	order by seq desc limit 1;

	v_preview := (pg_temp.cis_member(pg_temp.clp_owner(), format(
		'select public.qorpera_set_preview_selection(%L, %L::uuid[], null, ''{}''::uuid[], ''/'')', pg_temp.cis('shop'),
		array[v_change, v_second])) #>> '{primary,previewId}')::uuid;
	select item into strict v_job from jsonb_array_elements(pg_temp.cis_claim('code_repo') -> 'previews') as item
	where item ->> 'previewId' = v_preview::text;
	perform pg_temp.cis_service(format('select public.qorpera_surface_complete_preview(%L, ''conflicted'', null, null, %L, null, %L)',
		v_preview, jsonb_build_object('paths', '["src/checkout.tsx"]'::jsonb, 'changeIds', jsonb_build_array(v_change, v_second)),
		v_job ->> 'leaseToken'));
	perform pg_temp.base_assert((select status = 'failed' and session_id is null from public.qorpera_surface_reconciliations where surface_id = pg_temp.cis('shop')::uuid),
		'5: a teammate who opens a preview of two that clash has asked for nothing yet');
	begin
		perform pg_temp.cis_member(pg_temp.clp_owner(), format('select public.qorpera_ensure_surface_reconciliation(%L, %L::uuid[], array[''src/checkout.tsx''], true)',
			pg_temp.cis('shop'), array[v_change, v_second]));
		perform pg_temp.base_assert(not exists (select 1 from public.qorpera_surface_reconciliations as repair join public.qorpera_surface_sessions as session on session.id = repair.session_id
			where repair.surface_id = pg_temp.cis('shop')::uuid and session.claude_binding_id = pg_temp.cis('binding')::uuid), '5: and one who asks does not spend the login of who made them');
		raise exception 'cis-undo';
	exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
	end;
	perform pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_ensure_surface_reconciliation(%L, %L::uuid[], array[''src/checkout.tsx''], true)',
		pg_temp.cis('shop'), array[v_change, v_second]));
	select session_id into v_repair from public.qorpera_surface_reconciliations where surface_id = pg_temp.cis('shop')::uuid;
	perform pg_temp.base_assert((pg_temp.cis_session(v_repair)).claude_binding_id = pg_temp.cis('binding')::uuid
		and (pg_temp.cis_session(v_repair)).created_by_user_id = pg_temp.cis_dana()
		and (pg_temp.cis_session(v_repair)).claude_model = 'claude-fable-5-2',
		'5: who made them asks for the repair, and it stays on the login: '
			|| coalesce((select error_detail from public.qorpera_surface_previews where id = v_preview), 'no error'));
	v_turn := pg_temp.cis_turn(v_repair);
	perform public.qorpera_record_surface_change(v_repair, 'Combined', 'Combined', 'git_range', repeat('1', 40), repeat('9', 40),
		'{}'::uuid[], array['src/checkout.tsx'], null, null, true);
	perform pg_temp.cis_done(v_turn, '9');
	perform pg_temp.base_assert((select status from public.qorpera_surface_reconciliations where session_id = v_repair) = 'ready',
		'5: the conflict is repaired');
	perform pg_temp.cis_all_paid('5');

	perform pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_approve_surface_change(%L, false)', v_change));
	perform pg_temp.base_assert((select status from public.qorpera_surface_changes where id = v_change) = 'merging', '6: approved');
	select item into strict v_job from jsonb_array_elements(pg_temp.cis_claim('code_repo') -> 'merges') as item
	where item ->> 'surfaceId' = pg_temp.cis('shop');
	perform pg_temp.cis_service(format('select public.qorpera_surface_complete_merge(%L, ''conflicted'', %L, null, %L,
		array[''src/checkout.tsx''], ''Conflict'', null, %L)', v_job ->> 'jobId', repeat('1', 40), v_change, v_job ->> 'leaseToken'));
	select session_id into v_repair from public.qorpera_surface_reconciliations
	where selected_change_ids = array[v_change] and auto_approve_after;
	perform pg_temp.base_assert((pg_temp.cis_session(v_repair)).claude_binding_id = pg_temp.cis('binding')::uuid,
		'6: a conflict at landing is repaired on it too');
	v_turn := pg_temp.cis_turn(v_repair);
	perform public.qorpera_record_surface_change(v_repair, 'Lands', 'Lands', 'git_range', repeat('1', 40), repeat('8', 40),
		'{}'::uuid[], array['src/checkout.tsx'], null, null, true);
	perform pg_temp.cis_done(v_turn, '8');
	select item into strict v_job from jsonb_array_elements(pg_temp.cis_claim('code_repo') -> 'merges') as item
	where item ->> 'surfaceId' = pg_temp.cis('shop');
	perform pg_temp.cis_service(format('select public.qorpera_surface_complete_merge(%L, ''landed'', %L, %L, null, null, null, null, %L)',
		v_job ->> 'jobId', repeat('8', 40), repeat('8', 40), v_job ->> 'leaseToken'));
	perform pg_temp.base_assert((select status from public.qorpera_surface_changes where id = v_change) = 'merged', '6: and lands');

	perform pg_temp.cis_member(pg_temp.clp_owner(), format('select public.qorpera_publish_surface(%L)', pg_temp.cis('shop')));
	select item into strict v_job from jsonb_array_elements(pg_temp.cis_claim('code_repo') -> 'publishes') as item
	where item ->> 'surfaceId' = pg_temp.cis('shop');
	v := pg_temp.cis_service(format('select public.qorpera_surface_request_build(''publish'', %L, %L, %L, %L,
		''{"run":"npm run build","cwd":".","folder":"dist","timeoutSeconds":180}'')', v_job ->> 'jobId', v_job ->> 'leaseToken',
		repeat('c', 40), repeat('a', 40)));
	v := pg_temp.cis_service('select public.qorpera_claim_coding_session(''exec-1461'', 60)');
	v_answer := pg_temp.cis_service(format('select public.qorpera_begin_surface_preview_build(%L, %L)', v ->> 'workerId', v ->> 'leaseToken'));
	perform pg_temp.cis_service(format('select public.qorpera_complete_surface_preview_build(%L, %L, %L, ''failed'', null, %L)',
		v ->> 'workerId', v ->> 'leaseToken', v_answer #>> '{build,buildId}', E'PREVIEW_BUILD_FAILED\nMissing module'));
	perform pg_temp.cis_claim('code_repo');
	perform pg_temp.base_assert((pg_temp.cis_session(v_session)).state = 'queued', '7: a failed publish goes back to the session: '
		|| coalesce((select jsonb_agg(to_jsonb(back)) from public.qorpera_surface_build_handbacks as back)::text, v_answer::text));
	v_turn := pg_temp.cis_turn(v_session);
	perform pg_temp.base_assert((select input_text like '%Missing module%' from public.qorpera_coding_session_turns
		where worker_id = (v_turn ->> 'worker')::uuid order by sequence desc limit 1), '7: whose turn fixes it');
	perform pg_temp.cis_checks(v_session, v_turn, 'passed');
	perform pg_temp.cis_done(v_turn, 'b');
	perform pg_temp.cis_approve(v_session);
	perform pg_temp.cis_all_paid('7');
	perform pg_temp.clp_clear();

	v_answer := pg_temp.cis_post(pg_temp.cis_dana(), pg_temp.cwf_alice(), 'Now a mission');
	v := pg_temp.cis_host(v_answer, 'qorpera_native_mission_create', jsonb_build_object('p_title', 'Launch', 'p_goal', 'Launch it',
		'p_tasks', jsonb_build_array(
			jsonb_build_object('taskKey', 'api', 'title', 'API', 'prompt', 'Build it', 'surfaceId', pg_temp.cis('portal')),
			jsonb_build_object('taskKey', 'docs', 'title', 'Docs', 'prompt', 'Write it', 'surfaceId', pg_temp.cis('portal'),
				'dependsOnTaskKeys', '["api"]'::jsonb))));
	v_mission := (v ->> 'id')::uuid;
	perform pg_temp.cis_host(v_answer, 'qorpera_native_mission_add_tasks', jsonb_build_object('p_mission_id', v_mission, 'p_tasks',
		jsonb_build_array(jsonb_build_object('taskKey', 'later', 'title', 'Later', 'prompt', 'Then this', 'surfaceId', pg_temp.cis('portal'),
			'dependsOnTaskKeys', '["docs"]'::jsonb))));
	v := pg_temp.cis_host(v_answer, 'qorpera_native_surface_manage_automation', jsonb_build_object('p_action', 'create',
		'p_title', 'Nightly', 'p_prompt', 'Check the shop', 'p_schedule_summary', 'Every day · 09:00', 'p_target_surface_slug', 'shop'));
	v_automation := (v ->> 'id')::uuid;
	perform pg_temp.cis_keep('automation', v_automation::text);
	perform pg_temp.cwf_end(v_answer);
	foreach v_state in array array['api', 'docs', 'later'] loop
		select surface_session_id into v_other from public.qorpera_swarm_tasks where mission_id = v_mission and task_key = v_state;
		perform pg_temp.base_assert((pg_temp.cis_session(v_other)).claude_binding_id is not null
			and (pg_temp.cis_session(v_other)).claude_model = 'claude-fable-5-2', '8: the task ' || v_state || ' is paid as its mission: '
			|| coalesce(to_jsonb(pg_temp.cis_session(v_other))::text, 'no session'));
		v_turn := pg_temp.cis_turn(v_other);
		perform pg_temp.cis_checks(v_other, v_turn, 'passed');
		perform pg_temp.cis_done(v_turn, 'c');
		for v_wake in select wake.* from public.qorpera_wake_occurrences as wake where wake.status = 'queued'
			and wake.source_kind = 'surface-escalation' loop
			perform pg_temp.cwf_end(pg_temp.cwf_go(v_wake));
		end loop;
	end loop;
	perform pg_temp.cis_all_paid('8');

	update public.qorpera_surface_automations set next_run_at = clock_timestamp() - interval '1 minute' where id = v_automation;
	perform pg_temp.cis_service('select public.qorpera_surface_claim_due_automations(16)');
	select id into v_other from public.qorpera_surface_sessions where origin_ref ->> 'automationId' = v_automation::text;
	perform pg_temp.base_assert((pg_temp.cis_session(v_other)).claude_binding_id is not null, '9: the automation''s session is on Claude');
	perform pg_temp.cis_done(pg_temp.cis_turn(v_other), 'd');
	v := pg_temp.cis_service(format('select public.qorpera_surface_trigger_automation(%L)', v_automation));
	select id into v_other from public.qorpera_surface_sessions where origin_ref ->> 'automationId' = v_automation::text
		and state = 'queued';
	perform pg_temp.base_assert(v_other is not null, '9: and when it is started by hand: ' || v::text);
	perform pg_temp.cis_done(pg_temp.cis_turn(v_other), 'e');
	perform pg_temp.cis_all_paid('9');
end $$;
rollback to savepoint cis_walk;

create function pg_temp.cis_start(p_user uuid, p_title text, p_surface text default 'shop') returns uuid language sql as $$
	select (pg_temp.cis_member(p_user, format('select public.qorpera_start_surface_session(%L, %L, %L)', pg_temp.cis(p_surface),
		'Please ' || p_title, p_title)) ->> 'id')::uuid
$$;
create function pg_temp.cis_start_error(p_user uuid) returns text language sql as $$
	select pg_temp.cis_member_error(p_user, format('select public.qorpera_start_surface_session(%L, ''Refused'', ''Refused'')',
		pg_temp.cis('shop')))
$$;
create function pg_temp.cis_reply(p_user uuid, p_session uuid, p_text text) returns text language sql as $$
	select pg_temp.cis_member_error(p_user, format('select public.qorpera_reply_surface_session(%L, %L)', p_session, p_text))
$$;
create function pg_temp.cis_binding(p_session uuid) returns uuid language sql as $$
	select claude_binding_id from public.qorpera_surface_sessions where id = p_session
$$;
create function pg_temp.cis_owner(p_session uuid) returns uuid language sql as $$
	select public.qorpera_claude_binding_owner(claude_binding_id) from public.qorpera_surface_sessions where id = p_session
$$;
create function pg_temp.cis_automation(p_id uuid) returns public.qorpera_surface_automations language sql as $$
	select * from public.qorpera_surface_automations where id = p_id
$$;
create function pg_temp.cis_hear() returns void language plpgsql as $$
declare v_wake public.qorpera_wake_occurrences;
begin
	for v_wake in select wake.* from public.qorpera_wake_occurrences as wake where wake.status = 'queued'
		and wake.source_kind = 'surface-escalation' loop
		perform pg_temp.cwf_end(pg_temp.cwf_go(v_wake));
	end loop;
end $$;
create function pg_temp.cis_fail(p_turn jsonb, p_code text default null) returns void language plpgsql as $$
begin
	perform pg_temp.c4_end_job((p_turn ->> 'runId')::uuid, 'failed');
	perform pg_temp.cis_service(format('select to_jsonb(public.qorpera_complete_coding_turn(p_worker_id => %L, p_lease_token => %L,
		p_outcome => ''failed'', p_summary => %L))', p_turn ->> 'worker',
		(select lease_token from public.qorpera_coding_sessions where worker_id = (p_turn ->> 'worker')::uuid),
		'The coding turn did not finish' || coalesce(': refused [code=' || p_code || ']', '.')));
end $$;
create function pg_temp.cis_limit(p_turn jsonb) returns void language sql as $$
	select public.qorpera_record_provider_usage_signal(p_turn - array['worker', 'surfaceLease'], 'usage_limit',
		clock_timestamp() + interval '5 hours')::text::void
$$;
create function pg_temp.cis_resets() returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	-- WHY: a limit holds while its reset is after statement_timestamp(), which stands still in a do block; the clock runs on.
	update public.qorpera_provider_connection_usage_signals set resets_at = statement_timestamp() - interval '1 second'
	where signal_kind = 'usage_limit';
	set local session_replication_role = origin;
end $$;
create function pg_temp.cis_later(p_hours integer) returns void language plpgsql as $$
declare v_at timestamptz := clock_timestamp();
begin
	perform pg_temp.base_claims('service_role');
	while v_at < clock_timestamp() + make_interval(hours => p_hours) loop
		v_at := v_at + interval '25 minutes';
		perform public.qorpera_surface_expire_coding_sessions(v_at, 16);
		perform public.qorpera_surface_expire_coding_sessions(v_at, 16);
	end loop;
end $$;
create function pg_temp.cis_read(p_user uuid, p_session uuid) returns jsonb language plpgsql as $$
declare v jsonb;
begin
	perform pg_temp.base_claims('authenticated', p_user);
	select public.qorpera_surface_session_json(session) -> 'claude' into v from public.qorpera_surface_sessions as session
	where session.id = p_session;
	perform pg_temp.base_claims('service_role');
	return v;
end $$;

create function pg_temp.cis_waiting(p_step text, p_session uuid, p_state text) returns void language plpgsql as $$
declare v jsonb := pg_temp.cis_enqueue(p_session); v_read jsonb; v_queued timestamptz;
begin
	perform pg_temp.base_assert(v ->> 'status' = 'enqueued', p_step || ': the turn is accepted: ' || v::text);
	select updated_at into v_queued from public.qorpera_coding_sessions where worker_id = (v ->> 'workerId')::uuid;
	perform pg_temp.cis_later(3);
	perform pg_temp.base_assert((select updated_at = v_queued and waits_checked_at > v_queued + interval '2 hours'
		from public.qorpera_coding_sessions where worker_id = (v ->> 'workerId')::uuid), p_step || ': it keeps its place in the queue');
	perform pg_temp.base_assert(pg_temp.cis_service('select public.qorpera_claim_coding_session(''exec-1461'', 60)') is null
		and (pg_temp.cis_session(p_session)).state = 'running' and (pg_temp.cis_session(p_session)).retry_count = 0
		and (pg_temp.c4_worker((v ->> 'workerId')::uuid)).state = 'active'
		and pg_temp.cis_paid((pg_temp.c4_worker((v ->> 'workerId')::uuid)).owner_sponsor_binding_id),
		p_step || ': and waits for hours: ' || to_jsonb(pg_temp.cis_session(p_session))::text);
	v_read := pg_temp.cis_read(pg_temp.cis_dana(), p_session);
	perform pg_temp.base_assert(v_read ->> 'state' = p_state and (v_read -> 'resetsAt' <> 'null'::jsonb) = (p_state = 'used_up')
		and (v_read ->> 'own')::boolean, p_step || ': and says why: ' || v_read::text);
end $$;
create function pg_temp.cis_conflict(p_changes uuid[], p_user uuid) returns public.qorpera_surface_previews language plpgsql as $$
declare v_preview uuid; v_job jsonb; v_row public.qorpera_surface_previews;
begin
	v_preview := (pg_temp.cis_member(p_user, format('select public.qorpera_set_preview_selection(%L, %L::uuid[], null, ''{}''::uuid[], ''/'')',
		pg_temp.cis('shop'), p_changes)) #>> '{primary,previewId}')::uuid;
	select item into strict v_job from jsonb_array_elements(pg_temp.cis_claim('code_repo') -> 'previews') as item
	where item ->> 'previewId' = v_preview::text;
	perform pg_temp.cis_service(format('select public.qorpera_surface_complete_preview(%L, ''conflicted'', null, null, %L, null, %L)',
		v_preview, jsonb_build_object('paths', '["src/a.ts"]'::jsonb, 'changeIds', to_jsonb(p_changes)), v_job ->> 'leaseToken'));
	select * into v_row from public.qorpera_surface_previews where id = v_preview;
	return v_row;
end $$;
savepoint cis_people;
do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_owner uuid := pg_temp.clp_owner(); v_session uuid; v jsonb; v_text text; v_model text;
begin
	v_session := pg_temp.cis_start(v_dana, 'Hero');
	perform pg_temp.base_assert(pg_temp.cis_paid(pg_temp.cis_binding(v_session)), '10: a member with only Claude starts on Claude');
	perform pg_temp.base_assert((pg_temp.cwf_run(pg_temp.cis_turn(v_session))).model_id = 'claude-opus-5-6', '10: with its standard model');
	v := pg_temp.cis_member(v_dana, format('select public.qorpera_spawn_cross_surface_session(%L, ''shop'', ''Go on'')', pg_temp.cis('portal')));
	perform pg_temp.base_assert(pg_temp.cis_paid(pg_temp.cis_binding((v ->> 'id')::uuid)), '10: hands off on Claude: ' || v::text);
	v := pg_temp.cis_member(v_dana, format('select public.qorpera_start_surface_session(%L, ''Two ways'', ''Two ways'',
		p_exploration_count => 2)', pg_temp.cis('shop')));
	perform pg_temp.base_assert((select count(*) = 2 and bool_and(pg_temp.cis_paid(claude_binding_id)) from public.qorpera_surface_sessions
		where exploration_id is not null), '10: and tries two ways on Claude: ' || v::text);
	perform pg_temp.base_assert(pg_temp.cis_owner(pg_temp.cis_start(v_owner, 'Mine')) = v_owner,
		'10: a member with both and no choice codes on Claude, so their Claude login pays');
	foreach v_model in array array['gpt-6.2-sol', 'gemini-4-neon', 'claude-fable-5-2'] loop
		insert into public.qorpera_member_default_models(user_id, coding_model, coding_effort) values (v_owner, v_model, 'high')
		on conflict (user_id) do update set coding_model = excluded.coding_model;
		v_session := pg_temp.cis_start(v_owner, v_model);
		perform pg_temp.base_assert(case when v_model like 'claude%' then pg_temp.cis_owner(v_session) = v_owner
			else pg_temp.cis_binding(v_session) is null end, '10: a chosen ' || v_model || ' decides: '
			|| to_jsonb(pg_temp.cis_session(v_session))::text);
		if v_model = 'gpt-6.2-sol' then
			v := pg_temp.cis_enqueue(v_session);
			perform pg_temp.base_assert((select harness from public.qorpera_coding_sessions where worker_id = (v ->> 'workerId')::uuid) = 'codex'
				and pg_temp.clp_login_of((pg_temp.c4_worker((v ->> 'workerId')::uuid)).owner_sponsor_binding_id) is null
				and pg_temp.cis_read(v_owner, v_session) is null, '10: and ChatGPT pays as before');
		end if;
	end loop;
	v := pg_temp.cis_enqueue(v_session);
	perform pg_temp.base_assert((pg_temp.c4_worker((v ->> 'workerId')::uuid)).claude_model = 'claude-fable-5-2',
		'10: the chosen Claude model codes');
end $$;
rollback to savepoint cis_people;

do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_owner uuid := pg_temp.clp_owner(); v_login uuid := pg_temp.cwf_one(); v_text text;
begin
	perform pg_temp.cis_refuse(v_login);
	perform pg_temp.cis_refuse(pg_temp.cis('login')::uuid);
	perform pg_temp.base_assert((select count(*) from public.qorpera_claude_logins where status = 'needs_sign_in' and in_use
		and id in (v_login, pg_temp.cis('login')::uuid)) = 2, '10: both logins need a new sign-in');
	v_text := pg_temp.cis_start_error(v_owner) || ' ' || pg_temp.cis_start_error(v_dana) || ' ' || pg_temp.cis_member_error(v_dana,
		format('select public.qorpera_spawn_cross_surface_session(%L, ''shop'', ''Go on'')', pg_temp.cis('portal')));
	perform pg_temp.base_assert(v_text = 'QRC04 QRC04 QRC04', '10: Claude that needs a new sign-in is not swapped for ChatGPT: ' || v_text);
	insert into public.qorpera_member_default_models(user_id, coding_model, coding_effort) values (v_owner, 'gpt-6.2-sol', 'high');
	perform pg_temp.base_assert(pg_temp.cis_start_error(v_owner) = 'ok', '10: unless ChatGPT is chosen');
	update public.qorpera_member_default_models set coding_model = 'claude-opus-5-6' where user_id = v_owner;
	perform pg_temp.cis_member(v_owner, format('select to_jsonb(public.qorpera_sign_out_claude_login(%L))', pg_temp.cwf_two()));
	perform pg_temp.cis_member(v_owner, format('select to_jsonb(public.qorpera_sign_out_claude_login(%L))', v_login));
	perform pg_temp.base_assert(pg_temp.cis_start_error(v_owner) = 'QRC04', '10: a chosen Claude without a login is refused');
	delete from public.qorpera_member_default_models where user_id = v_owner;
	perform pg_temp.base_assert(pg_temp.cis_binding(pg_temp.cis_start(v_owner, 'Plain')) is null, '10: with no login and no choice as before');
end $$;
rollback to savepoint cis_people;

do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_owner uuid := pg_temp.clp_owner(); v_session uuid; v_theirs uuid; v_paid jsonb;
	v_gpt jsonb; v_mine jsonb; v_text text; v_before uuid; v_worker uuid; v jsonb; v_messages integer; v_steer jsonb;
begin
	insert into public.qorpera_member_default_models(user_id, coding_model, coding_effort) values (v_owner, 'gpt-6.2-sol', 'high');
	v_session := pg_temp.cis_start(v_dana, 'Hero');
	v_theirs := pg_temp.cis_start(v_owner, 'Footer');
	v_before := pg_temp.cis_binding(v_session);
	v := pg_temp.cis_enqueue(v_session);
	v_worker := (v ->> 'workerId')::uuid;
	select count(*) into v_messages from public.qorpera_surface_session_messages where session_id = v_session;
	v_text := pg_temp.cis_reply(v_owner, v_session, 'Make it blue');
	perform pg_temp.base_assert(v_text = '55000 This session runs on Dana''s Claude login. Start your own session to go on.'
		and (pg_temp.c4_worker(v_worker)).state = 'active' and (pg_temp.cis_session(v_session)).state = 'running'
		and (select count(*) from public.qorpera_surface_session_messages where session_id = v_session) = v_messages,
		'11: a teammate cannot reply, and nothing stops for it: ' || v_text);
	v_text := pg_temp.cis_reply(v_dana, v_session, 'Make it green');
	perform pg_temp.base_assert(v_text = 'ok' and pg_temp.cis_binding(v_session) = v_before
		and (pg_temp.c4_worker(v_worker)).state = 'cancelled' and (pg_temp.cis_session(v_session)).state = 'queued',
		'11: its owner can: ' || v_text);
	perform pg_temp.base_assert(pg_temp.cis_paid((pg_temp.cwf_run(pg_temp.cis_turn(v_session))).sponsor_binding_id), '11: on the same login');

	v_paid := pg_temp.cis_post(v_dana, pg_temp.cwf_alice(), 'Look at the shop');
	v_gpt := pg_temp.cis_post(v_owner, pg_temp.cwf_carol(), 'Look at it too');
	perform pg_temp.clp_pick(pg_temp.clp_bob(), 'claude-opus-5-6');
	v_mine := pg_temp.cis_post(v_owner, pg_temp.clp_bob(), 'And here');
	perform pg_temp.base_assert((pg_temp.cwf_run(v_gpt)).model_provider = 'openai' and (pg_temp.cwf_run(v_mine)).model_provider = 'anthropic',
		'11: runs of both kinds');
	v_steer := jsonb_build_object('p_session_id', v_session, 'p_message', 'Go on');
	v_text := pg_temp.cis_host_error(v_gpt, 'qorpera_native_surface_steer_session', v_steer);
	perform pg_temp.base_assert(v_text like '55000 This session runs on a Claude login and this conversation does not. Reply in the Interface%',
		'11: a ChatGPT run cannot steer it: ' || v_text);
	v_text := pg_temp.cis_host_error(v_mine, 'qorpera_native_surface_steer_session', v_steer);
	perform pg_temp.base_assert(v_text = '55000 This session runs on Dana''s Claude login. Start your own session to go on.',
		'11: nor can another member''s run on Claude: ' || v_text);
	v_text := pg_temp.cis_host_error(v_paid, 'qorpera_native_surface_steer_session', v_steer || jsonb_build_object('p_session_id', v_theirs));
	perform pg_temp.base_assert(v_text like '55000 This session is not paid by the Claude login%Reply in the Interface%',
		'11: nor a run on Claude what ChatGPT pays for: ' || v_text);
	perform pg_temp.base_assert(pg_temp.cis_host_error(v_paid, 'qorpera_native_surface_steer_session', v_steer) = 'ok'
		and pg_temp.cis_binding(v_session) = (pg_temp.cwf_run(v_paid)).sponsor_binding_id
		and (pg_temp.cis_session(v_session)).turn_requested_by_user_id is null, '11: a run on the same login can');
	perform pg_temp.base_assert(pg_temp.cis_paid((pg_temp.cwf_run(pg_temp.cis_turn(v_session))).sponsor_binding_id),
		'11: and the login pays for the turn it asks for');
	perform pg_temp.base_assert(pg_temp.cis_host_error(v_gpt, 'qorpera_native_surface_steer_session',
		v_steer || jsonb_build_object('p_session_id', v_theirs)) = 'ok' and pg_temp.cis_binding(v_theirs) is null, '11: ChatGPT steers its own');
	begin
		set local session_replication_role = replica;
		update public.qorpera_provider_connections set status = 'disabled'
		where id = (current_setting('qorpera_test.cwf_company_connection')::jsonb ->> 'connection_id')::uuid;
		set local session_replication_role = origin;
		v_text := pg_temp.cis_reply(v_dana, v_theirs, 'Mine now');
		perform pg_temp.base_assert(v_text like '42501 Connect a model account%' and pg_temp.cis_binding(v_theirs) is null,
			'11: and no reply moves a session onto Claude: ' || v_text);
		raise exception 'cis-undo';
	exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
	end;

	v := pg_temp.cis_host(v_gpt, 'qorpera_native_mission_create', '{"p_title":"Shop","p_goal":"Build it"}');
	v_text := pg_temp.cis_host_error(v_paid, 'qorpera_native_mission_add_tasks', jsonb_build_object('p_mission_id', v ->> 'id',
		'p_tasks', '[]'::jsonb));
	perform pg_temp.base_assert(v_text like '55000 This mission is not paid by%', '11: no task on Claude in a ChatGPT mission: ' || v_text);
	v_text := pg_temp.cis_host_error(v_paid, 'qorpera_native_surface_start_session', jsonb_build_object('p_surface_id', pg_temp.cis('shop'),
		'p_prompt', 'In it', 'p_title', 'In it', 'p_mission_id', v ->> 'id'));
	perform pg_temp.base_assert(v_text like '55000 This mission is not paid by%', '11: nor a session: ' || v_text);
	v := pg_temp.cis_host(v_paid, 'qorpera_native_mission_create', '{"p_title":"Portal","p_goal":"Build it"}');
	v_text := pg_temp.cis_host_error(v_gpt, 'qorpera_native_mission_add_tasks', jsonb_build_object('p_mission_id', v ->> 'id', 'p_tasks',
		'[]'::jsonb)) || pg_temp.cis_host_error(v_mine, 'qorpera_native_mission_add_tasks', jsonb_build_object('p_mission_id', v ->> 'id',
		'p_tasks', '[]'::jsonb));
	perform pg_temp.base_assert(v_text like '55000 This mission%55000 This mission%', '11: and the other way round, or by another login: '
		|| v_text);
	perform pg_temp.base_assert(pg_temp.cis_host_error(v_paid, 'qorpera_native_surface_start_session', jsonb_build_object('p_surface_id',
		pg_temp.cis('shop'), 'p_prompt', 'x', 'p_title', 'x', 'p_parent_run_id', v_gpt ->> 'runId')) like '42501%'
		and pg_temp.cis_host_error(v_paid, 'qorpera_native_surface_start_session', jsonb_build_object('p_surface_id',
		pg_temp.cis('shop'), 'p_prompt', 'x', 'p_title', 'x', 'p_parent_run_id', null)) = 'ok'
		and not exists (select 1 from public.qorpera_surface_sessions where parent_run_id = (v_paid ->> 'runId')::uuid
			and not pg_temp.cis_paid(claude_binding_id)), '11: a host cannot name another run, and one left out is filled in');
	perform pg_temp.cis_keep('people_session', v_session::text);
	perform pg_temp.cis_keep('paid_run', v_paid ->> 'runId');
	perform pg_temp.cis_keep('mine_run', v_mine ->> 'runId');
end $$;

do $$
declare v_session public.qorpera_surface_sessions; v_run public.qorpera_execution_runs; v_connection uuid; v_forged public.qorpera_execution_runs;
	v_other uuid; v_text text; v_copy text; v_mine uuid;
begin
	select sponsor_binding_id into v_mine from public.qorpera_execution_runs where id = pg_temp.cis('mine_run')::uuid;
	v_session := pg_temp.cis_session(pg_temp.cis('people_session')::uuid);
	select run.* into strict v_run from public.qorpera_execution_runs as run
	join public.qorpera_wake_occurrences as wake on wake.id = run.source_id
	where wake.source_id = v_session.worker_id order by run.company_seq desc limit 1;
	v_connection := public.qorpera_sponsor_binding_connection(v_run.sponsor_binding_id);
	perform pg_temp.base_assert(public.qorpera_claude_run_admitted(v_run, v_connection), '12: a turn of a session is admitted');
	v_forged := jsonb_populate_record(v_run, jsonb_build_object('sponsor_binding_id', v_mine, 'requested_by_user_id', pg_temp.clp_owner()));
	perform pg_temp.base_assert(not public.qorpera_claude_run_admitted(v_forged, public.qorpera_sponsor_binding_connection(v_mine))
		and not public.qorpera_claude_run_admitted(v_run, public.qorpera_sponsor_binding_connection(v_mine))
		and not public.qorpera_claude_run_admitted(jsonb_populate_record(v_run, jsonb_build_object('requested_by_user_id', pg_temp.clp_owner())),
			v_connection), '12: not on another member''s login, nor for another member');
	foreach v_copy in array array[
		'update public.qorpera_surface_sessions set claude_binding_id = %1$L where id = %2$L',
		'update public.qorpera_surface_sessions set claude_binding_id = null where id = %2$L',
		'update public.qorpera_runtime_workers set owner_sponsor_binding_id = %1$L where id = %3$L',
		'update public.qorpera_runtime_workers set harness = null, claude_login_id = null, claude_model = null,
			claude_effort = null where id = %3$L',
		'update public.qorpera_wake_occurrences set sponsor_binding_id = %1$L where id = %4$L'] loop
		begin
			set local session_replication_role = replica;
			execute format(v_copy, v_mine, v_session.id, v_session.worker_id, v_run.source_id);
			set local session_replication_role = origin;
			perform pg_temp.base_assert(not public.qorpera_claude_run_admitted(v_run, v_connection), '12: refused after ' || v_copy);
			raise exception 'cis-undo';
		exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
		end;
	end loop;
	foreach v_copy in array array[
		'update public.qorpera_surface_sessions set claude_binding_id = null where id = %L',
		'update public.qorpera_surface_sessions set claude_binding_id = ' || quote_literal(v_mine) || ' where id = %L',
		'update public.qorpera_surface_sessions set claude_binding_id = ' || quote_literal(pg_temp.cwf_gpt()) || ' where id = %L'] loop
		perform pg_temp.base_assert(pg_temp.clp_state(format(v_copy, v_session.id)) = '42501', '12: the payer never moves: ' || v_copy);
	end loop;
	select id into v_other from public.qorpera_surface_sessions where claude_binding_id is null and state <> 'discarded' limit 1;
	perform pg_temp.base_assert(v_other is not null and pg_temp.clp_state(format('update public.qorpera_surface_sessions
		set claude_binding_id = %L where id = %L', v_mine, v_other)) = '42501', '12: nor is one put on a session of ChatGPT''s');
	v_copy := 'select public.qorpera_service_start_surface_session(%L, %L, ''x'', ''x'', p_parent_run_id => %L, p_claude_binding_id => %L)';
	perform pg_temp.base_assert(pg_temp.clp_state(format(v_copy, pg_temp.clp_company(), pg_temp.cis('shop'), pg_temp.cis('paid_run'), null)) = '42501'
		and pg_temp.clp_state(format(v_copy, pg_temp.clp_company(), pg_temp.cis('shop'), pg_temp.cis('paid_run'), v_mine)) = '42501'
		and pg_temp.clp_state(format(v_copy, pg_temp.clp_company(), pg_temp.cis('shop'), pg_temp.c4_alice() ->> 'runId', v_mine)) = '42501'
		and pg_temp.clp_state(format(v_copy, pg_temp.clp_company(), pg_temp.cis('shop'), null, pg_temp.cwf_gpt())) = '42501',
		'12: no insert forgets the payer of the run that asks, or names another');
	perform pg_temp.base_assert(pg_temp.clp_state(format('insert into public.qorpera_wake_occurrences(id, profile_id, environment_id, wake_kind,
		source_kind, source_id, trigger_id, occurrence_key, scheduled_for, not_before) values (extensions.gen_random_uuid(), %L, %L, ''agent'',
		''surface-session'', %L, ''surface-session'', ''cis-forged'', now(), now())', pg_temp.clp_company(), pg_temp.cwf_environment(),
		v_session.id)) = '42501', '12: the older way of running a session is closed for it');
	v_session := pg_temp.cis_session(pg_temp.cis_start(pg_temp.cis_dana(), 'Forged'));
	perform pg_temp.cis_enqueue(v_session.id);
	v_session := pg_temp.cis_session(v_session.id);
	v_text := pg_temp.cis_service('select public.qorpera_claim_coding_session(''exec-1461'', 60)') ->> 'leaseToken';
	foreach v_copy in array array[pg_temp.cwf_gpt()::text, v_mine::text] loop
		begin
			set local session_replication_role = replica;
			update public.qorpera_runtime_workers set owner_sponsor_binding_id = v_copy::uuid, owner_user_id = pg_temp.clp_owner()
			where id = v_session.worker_id;
			set local session_replication_role = origin;
			v_copy := pg_temp.cis_service_error(format('select public.qorpera_begin_coding_turn(%L, %L, ''{}'')', v_session.worker_id, v_text));
			perform pg_temp.base_assert(v_copy = '42501 A session on a Claude login is paid by that login',
				'12: and a worker of it paid by anyone else starts no turn: ' || v_copy);
			raise exception 'cis-undo';
		exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
		end;
	end loop;
	perform pg_temp.base_assert(pg_temp.cis_service_error(format('select public.qorpera_begin_coding_turn(%L, %L, ''{}'')',
		v_session.worker_id, v_text)) = 'ok', '12: while its own does');
end $$;
rollback to savepoint cis_people;

do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_owner uuid := pg_temp.clp_owner(); v_talk jsonb; v_session uuid; v_other uuid;
	v_turn jsonb; v jsonb; v_before uuid; v_text text;
begin
	insert into public.qorpera_member_default_models(user_id, coding_model, coding_effort) values (v_owner, 'gpt-6.2-sol', 'high');
	begin
		v_talk := pg_temp.cis_post(v_dana, pg_temp.cwf_alice(), 'Until the limit');
		perform public.qorpera_record_provider_usage_signal(v_talk, 'usage_limit', clock_timestamp() + interval '5 hours');
		perform pg_temp.cwf_end(v_talk);
		v_session := pg_temp.cis_start(v_dana, 'At the limit');
		perform pg_temp.cis_waiting('13 limit', v_session, 'used_up');
		v_other := pg_temp.cis_start(v_owner, 'On ChatGPT');
		v := pg_temp.cis_enqueue(v_other);
		perform pg_temp.cis_later(2);
		perform pg_temp.base_assert((pg_temp.cis_session(v_other)).retry_count = 1 and (pg_temp.cis_session(v_other)).state = 'queued',
			'13: a session ChatGPT pays for is given half an hour, as before');
		raise exception 'cis-undo';
	exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
	end;
	begin
		v_session := pg_temp.cis_start(v_dana, 'Asks at the limit');
		v_turn := pg_temp.cis_turn(v_session);
		perform public.qorpera_record_provider_usage_signal(v_turn - array['worker', 'surfaceLease'], 'usage_limit', clock_timestamp() + interval '5 hours');
		perform pg_temp.cis_service(format('select to_jsonb(public.qorpera_complete_coding_turn(p_worker_id => %L, p_lease_token => %L,
			p_outcome => ''blocked'', p_summary => ''Which?'', p_needs => ''Which?''))', v_turn ->> 'worker',
			(select lease_token from public.qorpera_coding_sessions where worker_id = (v_turn ->> 'worker')::uuid)));
		perform pg_temp.c4_end_job((v_turn ->> 'runId')::uuid, 'completed');
		perform pg_temp.base_materialize();
		perform pg_temp.base_assert(pg_temp.cis_paid((pg_temp.cis_escalation(v_session)).sponsor_binding_id)
			and (pg_temp.cis_escalation(v_session)).status in ('queued', 'materialized')
			and public.qorpera_claim_runner_job_for_orchestrator('92400000-0000-4000-8000-000000000092', extensions.gen_random_uuid(), 120)
				#>> '{work,run_id}' is null, '13: a report waits for the login too: ' || to_jsonb(pg_temp.cis_escalation(v_session))::text);
		raise exception 'cis-undo';
	exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
	end;
	begin
		insert into public.qorpera_claude_member_parallel_caps(member_user_id, cap) values (v_dana, 1);
		v_other := pg_temp.cis_start(v_dana, 'Takes the slot');
		v_turn := pg_temp.cis_turn(v_other);
		update public.qorpera_coding_sessions set lease_until = clock_timestamp() + interval '6 hours'
		where worker_id = (v_turn ->> 'worker')::uuid;
		v_session := pg_temp.cis_start(v_dana, 'Waits for it');
		perform pg_temp.cis_waiting('13 slot', v_session, 'slots');
		perform pg_temp.cis_checks(v_other, v_turn, 'passed');
		perform pg_temp.cis_done(v_turn, '2');
		perform pg_temp.base_assert(pg_temp.cis_paid((pg_temp.cwf_run(pg_temp.cwf_coding_turn((pg_temp.cis_session(v_session)).worker_id)))
			.sponsor_binding_id) and pg_temp.cis_read(v_dana, v_session) ->> 'state' = 'ok', '13: and starts when it is free');
		raise exception 'cis-undo';
	exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
	end;
	begin
		v_session := pg_temp.cis_start(v_dana, 'Signed out by Claude');
		perform pg_temp.cis_refuse(pg_temp.cis('login')::uuid);
		perform pg_temp.cis_waiting('13 sign-in', v_session, 'sign_in');
		perform pg_temp.base_assert(pg_temp.cis_start_error(v_dana) = 'QRC04', '13: nothing new starts meanwhile');
		v := to_jsonb(pg_temp.cis_binding(v_session));
		perform pg_temp.cis_sign_in(v_dana, 'dana@example.test');
		perform pg_temp.base_assert(to_jsonb(pg_temp.cis_binding(v_session)) = v and pg_temp.cis_read(v_dana, v_session) ->> 'state' = 'ok',
			'13: the same account signs in again');
		v_turn := pg_temp.cwf_coding_turn((pg_temp.cis_session(v_session)).worker_id);
		perform pg_temp.base_assert(pg_temp.cis_paid((pg_temp.cwf_run(v_turn)).sponsor_binding_id), '13: and the turn goes on');
		raise exception 'cis-undo';
	exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
	end;

	begin
		create function pg_temp.cis_no_wake() returns trigger language plpgsql as $f$ begin raise exception 'no room'; end $f$;
		create trigger cis_no_wake before insert on public.qorpera_wake_occurrences for each row
			when (new.source_kind = 'surface-escalation') execute function pg_temp.cis_no_wake();
		v_session := pg_temp.cis_start(v_dana, 'Asks');
		v := pg_temp.cis_enqueue(v_session);
		perform pg_temp.cis_service(format('select public.qorpera_surface_complete_session_turn(%L, ''needs_input'', ''Which?'', null,
			null, null, %L)', v_session, v ->> 'leaseToken'));
		perform pg_temp.base_assert((pg_temp.cis_session(v_session)).state = 'needs_input'
			and exists (select 1 from public.qorpera_surface_escalations where session_id = v_session and wake_id is null)
			and not exists (select 1 from public.qorpera_surface_session_messages where session_id = v_session
				and body like 'The agent was not told%'), '14: a report that fails for another reason does not blame the login');
		raise exception 'cis-undo';
	exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
	end;
	v_session := pg_temp.cis_start(v_dana, 'Signed out');
	v_other := pg_temp.cis_start(v_dana, 'Signed out while waiting');
	v := pg_temp.cis_enqueue(v_other);
	perform pg_temp.cis_member(v_dana, format('select to_jsonb(public.qorpera_sign_out_claude_login(%L))', pg_temp.cis('login')));
	perform pg_temp.base_assert(pg_temp.cis_read(v_dana, v_session) ->> 'state' = 'ended', '14: signed out');
	v := pg_temp.cis_enqueue(v_session);
	perform pg_temp.base_assert(v ->> 'status' = 'unavailable' and v ->> 'reason' = 'claude_unavailable'
		and (pg_temp.cis_session(v_session)).retry_count = 1 and (pg_temp.cis_session(v_session)).worker_id is null,
		'14: its turn stops: ' || v::text);
	perform pg_temp.cis_service(format('select public.qorpera_surface_complete_session_turn(%L, ''failed'', ''Claude cannot pay'', null,
		null, null, %L)', v_session, v ->> 'leaseToken'));
	perform pg_temp.base_assert((pg_temp.cis_session(v_session)).state = 'failed'
		and pg_temp.cis_line(v_session) like 'The agent was not told about this, because the Claude login%Claude cannot pay'
		and not exists (select 1 from public.qorpera_surface_escalations where session_id = v_session and wake_id is not null),
		'14: at once, and the session says that no agent was told: ' || pg_temp.cis_line(v_session));
	perform pg_temp.cis_later(1);
	v := pg_temp.cis_enqueue(v_other);
	perform pg_temp.base_assert(v ->> 'reason' = 'claude_unavailable', '14: so does one that waited: ' || v::text);
	perform pg_temp.base_assert(pg_temp.cis_reply(v_dana, v_session, 'Go on') = 'QRC04' and pg_temp.cis_reply(v_owner, v_session, 'Go on')
		like '55000 This session runs on Dana%' and (pg_temp.cis_session(v_session)).state = 'failed',
		'14: a reply without a login is refused, and the session stays its owner''s');
	perform pg_temp.cis_keep('second', pg_temp.cis_sign_in(v_dana, 'other@example.test')::text);
	v_before := pg_temp.cis_binding(v_session);
	v_text := pg_temp.cis_reply(v_dana, v_session, 'On my other account');
	perform pg_temp.base_assert(v_text = 'ok' and pg_temp.cis_binding(v_session) <> v_before
		and pg_temp.cis_paid(pg_temp.cis_binding(v_session)), '14: with another account signed in the reply takes it: ' || v_text);
	v_turn := pg_temp.cis_turn(v_session);
	perform pg_temp.base_assert(pg_temp.clp_login_of((pg_temp.cwf_run(v_turn)).sponsor_binding_id) = pg_temp.cis('second')::uuid,
		'14: and the turn runs on it');
end $$;
rollback to savepoint cis_people;

do $$
declare v_session uuid; v jsonb;
begin
	perform pg_temp.cis_keep('identity', pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_create_surface(%L, ''Identity'',
		''identity'', ''studio'', ''identity'', ''spark'', ''#7c5cff'', ''identity'', null, true)', pg_temp.clp_company())) ->> 'id');
	v_session := pg_temp.cis_start(pg_temp.cis_dana(), 'Colours', 'identity');
	begin
		perform pg_temp.base_assert(pg_temp.cis_paid((pg_temp.cwf_run(pg_temp.cis_turn(v_session))).sponsor_binding_id),
			'14: a folder''s session runs on it too');
		raise exception 'cis-undo';
	exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
	end;
	perform pg_temp.cis_flags(true, false);
	perform pg_temp.base_assert(not public.qorpera_surface_studio_ops_coding_ready() and public.qorpera_active_bundle_claude_engine(),
		'14: a release that runs folders the older way');
	v := pg_temp.cis_enqueue(v_session);
	perform pg_temp.base_assert(v ->> 'reason' = 'claude_unavailable' and not exists (select 1 from public.qorpera_wake_occurrences
		where source_kind = 'surface-session'), '14: which no session on Claude takes: ' || v::text);
end $$;
rollback to savepoint cis_people;

do $$
declare v_owner uuid := pg_temp.clp_owner(); v_session uuid; v_turn jsonb; v_job jsonb; v_repair public.qorpera_surface_sessions; v_change uuid;
	v_round integer;
begin
	insert into public.qorpera_member_default_models(user_id, coding_model, coding_effort) values (v_owner, 'gpt-6.2-sol', 'high');
	perform pg_temp.cis_keep('dash', pg_temp.cis_member(v_owner, format('select public.qorpera_create_surface(%L, ''Numbers'', ''dashboard'',
		''live_build'', ''dashboard'', ''chart'', ''#0a84ff'', null, null, false)', pg_temp.clp_company())) ->> 'id');
	update public.qorpera_surfaces set live_head_sha = repeat('1', 40) where id = pg_temp.cis('dash')::uuid;
	v_session := pg_temp.cis_start(v_owner, 'Totals', 'dash');
	v_turn := pg_temp.cis_turn(v_session);
	v_change := pg_temp.cis_change(v_session, 'Totals', '2', 'src/total.ts');
	perform pg_temp.cis_done(v_turn, '2');
	perform pg_temp.base_assert((select payload ->> 'directApply' = 'true' and requested_by_user_id = v_owner
		from public.qorpera_surface_jobs where session_id = v_session and kind = 'land_change'), '20: a landing the system started');
	delete from public.qorpera_member_default_models where user_id = v_owner;
	for v_round in 1..2 loop
		begin
			if v_round = 2 then perform pg_temp.cis_refuse(pg_temp.cwf_one()); end if;
			select item into strict v_job from jsonb_array_elements(pg_temp.cis_claim('code_repo') -> 'merges') as item
			where item ->> 'surfaceId' = pg_temp.cis('dash');
			perform pg_temp.cis_service(format('select public.qorpera_surface_complete_merge(%L, ''conflicted'', %L, null, %L,
				array[''src/total.ts''], ''Conflict'', null, %L)', v_job ->> 'jobId', repeat('1', 40), v_change, v_job ->> 'leaseToken'));
			select * into v_repair from public.qorpera_surface_sessions where is_internal;
			perform pg_temp.base_assert(v_repair.id is not null and v_repair.claude_binding_id is null
				and v_repair.created_by_user_id = v_owner, '20: nobody pressed, so ChatGPT''s work is repaired as before, round '
				|| v_round || ': ' || coalesce(to_jsonb(v_repair)::text, 'no repair'));
			raise exception 'cis-undo';
		exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
		end;
	end loop;
end $$;
rollback to savepoint cis_people;

do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_owner uuid := pg_temp.clp_owner(); v_one uuid; v_two uuid; v_session uuid;
	v_repair public.qorpera_surface_sessions; v_turn jsonb; v_talk jsonb; v jsonb; v_mission uuid; v_job jsonb; v_task uuid; v_round integer;
	v_rec public.qorpera_surface_reconciliations; v_binding uuid;
begin
	begin
		insert into public.qorpera_member_default_models(user_id, coding_model, coding_effort) values (v_owner, 'gpt-6.2-sol', 'high');
		v_one := pg_temp.cis_change(pg_temp.cis_start(v_owner, 'One'), 'One', '2', 'src/a.ts', true);
		v_two := pg_temp.cis_change(pg_temp.cis_start(v_owner, 'Two'), 'Two', '3', 'src/a.ts', true);
		delete from public.qorpera_member_default_models where user_id = v_owner;
		perform public.qorpera_surface_enqueue_silent_reconciliation(pg_temp.cis('shop')::uuid, array[v_one, v_two], array['src/a.ts'], null, true);
		for v_round in 1..2 loop
			select session.* into strict v_repair from public.qorpera_surface_sessions as session
			join public.qorpera_surface_reconciliations as repair on repair.session_id = session.id and repair.status in ('queued', 'running');
			update public.qorpera_surfaces set live_head_sha = repeat(v_round::text || 'a', 20) where id = pg_temp.cis('shop')::uuid;
			perform public.qorpera_record_surface_change(v_repair.id, 'Both', 'Both', 'git_range', repeat('1', 40), repeat('9', 40),
				'{}'::uuid[], array['src/a.ts'], null, null, true);
		end loop;
		select session.* into strict v_repair from public.qorpera_surface_sessions as session
		join public.qorpera_surface_reconciliations as repair on repair.session_id = session.id and repair.status in ('queued', 'running');
		perform pg_temp.base_assert((select count(*) from public.qorpera_surface_sessions where is_internal) = 3
			and v_repair.claude_binding_id is null and not (v_repair.origin_ref ->> 'inPerson')::boolean,
			'21: a repair that starts over by itself stays on ChatGPT however often: ' || to_jsonb(v_repair)::text);
		raise exception 'cis-undo';
	exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
	end;

	v_talk := pg_temp.cis_post(v_dana, pg_temp.cwf_alice(), 'A mission');
	v_mission := (pg_temp.cis_host(v_talk, 'qorpera_native_mission_create', jsonb_build_object('p_title', 'Ship', 'p_goal', 'Ship it',
		'p_tasks', jsonb_build_array(jsonb_build_object('taskKey', 'api', 'title', 'API', 'prompt', 'Build it', 'surfaceId',
			pg_temp.cis('portal'))))) ->> 'id')::uuid;
	perform pg_temp.cwf_end(v_talk);
	select surface_session_id into v_session from public.qorpera_swarm_tasks where mission_id = v_mission;
	v_turn := pg_temp.cis_turn(v_session);
	v_one := pg_temp.cis_change(v_session, 'API', '2', 'src/api.ts');
	perform pg_temp.cis_checks(v_session, v_turn, 'passed');
	perform pg_temp.cis_done(v_turn, '2');
	perform pg_temp.cis_hear();
	perform pg_temp.cis_member(v_dana, format('select public.qorpera_ship_mission(%L, %L)', v_mission,
		public.qorpera_mission_review_token(v_mission)));
	perform pg_temp.base_assert((select status from public.qorpera_missions where id = v_mission) = 'shipping', '22: a mission ships');
	select item into strict v_job from jsonb_array_elements(pg_temp.cis_claim('code_repo') -> 'merges') as item
	where item ->> 'surfaceId' = pg_temp.cis('portal');
	perform pg_temp.cis_service(format('select public.qorpera_surface_complete_merge(%L, ''conflicted'', %L, null, %L,
		array[''src/api.ts''], ''Conflict'', null, %L)', v_job ->> 'jobId', repeat('1', 40), v_one, v_job ->> 'leaseToken'));
	select * into strict v_repair from public.qorpera_surface_sessions where is_internal;
	perform pg_temp.base_assert(pg_temp.cis_paid(v_repair.claude_binding_id), '22: its conflict is repaired on the login');
	begin
		for v_round in 1..2 loop
			v_turn := pg_temp.cis_turn(v_repair.id);
			perform pg_temp.cis_limit(v_turn);
			perform pg_temp.cis_fail(v_turn);
			perform pg_temp.base_assert((pg_temp.cis_session(v_repair.id)).state = 'reconciling'
				and (pg_temp.cis_session(v_repair.id)).retry_count = 0, '23: a repair at the limit waits, time and again: '
				|| to_jsonb(pg_temp.cis_session(v_repair.id))::text);
			perform pg_temp.cis_resets();
		end loop;
		raise exception 'cis-undo';
	exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
	end;
	begin
		v_turn := pg_temp.cis_turn(v_repair.id);
		perform pg_temp.cis_limit(v_turn);
		update public.qorpera_coding_sessions set lease_until = clock_timestamp() + interval '40 hours'
		where worker_id = (v_turn ->> 'worker')::uuid;
		perform pg_temp.cis_later(30);
		select * into strict v_rec from public.qorpera_surface_reconciliations where session_id = v_repair.id;
		perform pg_temp.base_assert(v_rec.expires_at > clock_timestamp() + interval '30 hours' and v_rec.auto_approve_after,
			'28: nor does one whose turn has begun: ' || to_jsonb(v_rec)::text);
		update public.qorpera_surface_reconciliations set expires_at = clock_timestamp() - interval '1 hour' where id = v_rec.id;
		v := pg_temp.cis_member(v_owner, format('select public.qorpera_ensure_surface_reconciliation(%L, %L::uuid[], array[''src/api.ts''], false)',
			pg_temp.cis('portal'), array[v_one]));
		select * into strict v_rec from public.qorpera_surface_reconciliations where id = v_rec.id;
		perform pg_temp.base_assert(v ->> 'id' = v_rec.id::text and v_rec.session_id = v_repair.id and v_rec.auto_approve_after
			and v_rec.expires_at > clock_timestamp(), '28: and a look does not start it over without its approval: ' || to_jsonb(v_rec)::text);
		raise exception 'cis-undo';
	exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
	end;
	perform pg_temp.cis_refuse(pg_temp.cis('login')::uuid);
	v := pg_temp.cis_enqueue(v_repair.id);
	perform pg_temp.cis_later(30);
	select * into strict v_rec from public.qorpera_surface_reconciliations where session_id = v_repair.id;
	perform pg_temp.base_assert((pg_temp.cis_session(v_repair.id)).state = 'reconciling_running' and v_rec.status in ('queued', 'running')
		and v_rec.expires_at > clock_timestamp() + interval '50 hours', '22: a repair that waits does not expire: ' || to_jsonb(v_rec)::text);
	update public.qorpera_surface_reconciliations set expires_at = clock_timestamp() - interval '1 hour' where id = v_rec.id;
	perform pg_temp.cis_member(v_dana, format('select to_jsonb(public.qorpera_sign_out_claude_login(%L))', pg_temp.cis('login')));
	perform pg_temp.cis_service(format('select public.qorpera_surface_complete_session_turn(%L, ''failed'', ''Claude cannot pay'', null,
		null, null, %L)', v_repair.id, v ->> 'leaseToken'));
	perform pg_temp.base_assert((pg_temp.cis_session(v_repair.id)).state = 'reconciling', '22: one that failed late is tried again: '
		|| (pg_temp.cis_session(v_repair.id)).state);
	v := pg_temp.cis_enqueue(v_repair.id);
	perform pg_temp.base_assert(v ->> 'reason' = 'claude_unavailable', '22: which its ended login cannot pay for');
	perform pg_temp.cis_service(format('select public.qorpera_surface_complete_session_turn(%L, ''failed'', ''Claude cannot pay'', null,
		null, null, %L)', v_repair.id, v ->> 'leaseToken'));
	set constraints all immediate;
	set constraints all deferred;
	perform pg_temp.base_assert((select status from public.qorpera_surface_reconciliations where id = v_rec.id) = 'failed'
		and exists (select 1 from public.qorpera_surface_session_messages where session_id = v_session
			and body like 'Could not apply this change automatically%')
		and (select status from public.qorpera_missions where id = v_mission) <> 'shipping',
		'22: the member is told, and the mission is not stuck: ' || (select status from public.qorpera_missions where id = v_mission));
end $$;
rollback to savepoint cis_people;

do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_session uuid; v_turn jsonb; v_round integer; v_talk jsonb; v_mission uuid;
	v_before uuid; v_other uuid; v jsonb; v_name text;
begin
	begin
		v_session := pg_temp.cis_start(v_dana, 'Long work');
		for v_round in 1..3 loop
			v_turn := pg_temp.cis_turn(v_session);
			perform pg_temp.cis_limit(v_turn);
			perform pg_temp.cis_fail(v_turn);
			perform pg_temp.base_assert((pg_temp.cis_session(v_session)).state = 'queued' and (pg_temp.cis_session(v_session)).retry_count = 0
				and pg_temp.cis_line(v_session) like '%goes on by itself when the limit resets.', '23: a turn that meets the limit waits, round '
				|| v_round || ': ' || to_jsonb(pg_temp.cis_session(v_session))::text);
			v := pg_temp.cis_enqueue(v_session);
			perform pg_temp.base_assert(v ->> 'status' = 'enqueued'
				and pg_temp.cis_service('select public.qorpera_claim_coding_session(''exec-1461'', 60)') is null, '23: it is not taken until then');
			perform pg_temp.cis_resets();
			if v_round < 3 then
				v_turn := pg_temp.cwf_coding_turn((v ->> 'workerId')::uuid) || jsonb_build_object('worker', v ->> 'workerId');
				perform pg_temp.cis_limit(v_turn);
				perform pg_temp.cis_fail(v_turn);
				perform pg_temp.cis_resets();
			end if;
		end loop;
		raise exception 'cis-undo';
	exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
	end;
	begin
		v_session := pg_temp.cis_start(v_dana, 'Refused at once');
		for v_round in 1..2 loop
			v_turn := pg_temp.cis_turn(v_session);
			perform pg_temp.cis_limit(v_turn);
			perform pg_temp.cis_resets();
			perform pg_temp.cis_fail(v_turn);
			perform pg_temp.base_assert((select result ->> 'reason' from public.qorpera_runtime_workers
				where id = (v_turn ->> 'worker')::uuid) = 'usage_limit' and (pg_temp.cis_session(v_session)).retry_count = 1
				and (pg_temp.cis_session(v_session)).state = case v_round when 1 then 'queued' else 'failed' end,
				'23: a limit that holds nothing back spends the one retry, so it ends, round ' || v_round || ': '
				|| to_jsonb(pg_temp.cis_session(v_session))::text);
		end loop;
		raise exception 'cis-undo';
	exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
	end;

	v_talk := pg_temp.cis_post(v_dana, pg_temp.cwf_alice(), 'A mission');
	v_mission := (pg_temp.cis_host(v_talk, 'qorpera_native_mission_create', '{"p_title":"Shop","p_goal":"Build it"}') ->> 'id')::uuid;
	select claude_binding_id into v_before from public.qorpera_missions where id = v_mission;
	perform pg_temp.cwf_end(v_talk);
	perform pg_temp.cis_member(v_dana, format('select to_jsonb(public.qorpera_sign_out_claude_login(%L))', pg_temp.cis('login')));
	perform pg_temp.cis_sign_in(v_dana, 'other@example.test');
	perform pg_temp.cis_default(v_dana, 'claude-opus-5-6');
	v_talk := pg_temp.cis_post(v_dana, pg_temp.cwf_alice(), 'More tasks');
	foreach v_name in array array['qorpera_native_mission_add_tasks', 'qorpera_native_surface_start_session',
		'qorpera_native_spawn_cross_surface_session'] loop
		begin
			perform pg_temp.cis_host(v_talk, v_name, jsonb_build_object('p_mission_id', v_mission) || case v_name
				when 'qorpera_native_mission_add_tasks' then jsonb_build_object('p_tasks', jsonb_build_array(jsonb_build_object('taskKey', 'more',
					'title', 'More', 'prompt', 'Go on', 'surfaceId', pg_temp.cis('portal'))))
				when 'qorpera_native_surface_start_session' then jsonb_build_object('p_surface_id', pg_temp.cis('portal'), 'p_prompt', 'Go on',
					'p_title', 'More')
				else jsonb_build_object('p_source_surface_id', pg_temp.cis('shop'), 'p_target_surface_slug', 'portal', 'p_prompt', 'Go on') end);
			select surface_session_id into strict v_session from public.qorpera_swarm_tasks where mission_id = v_mission;
			perform pg_temp.base_assert((select claude_binding_id = (pg_temp.cwf_run(v_talk)).sponsor_binding_id and claude_binding_id <> v_before
				and claude_model = 'claude-opus-5-6' and claude_effort is not distinct from (pg_temp.cwf_run(v_talk)).claude_effort
				from public.qorpera_missions where id = v_mission) and pg_temp.cis_binding(v_session) = (pg_temp.cwf_run(v_talk)).sponsor_binding_id
				and pg_temp.cis_read(v_dana, v_session) ->> 'state' = 'ok', '24: a mission goes on with the login that adds to it: ' || v_name);
			raise exception 'cis-undo';
		exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
		end;
	end loop;
end $$;
rollback to savepoint cis_people;

do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_owner uuid := pg_temp.clp_owner(); v_mine uuid; v_theirs uuid; v_talk jsonb; v_text text;
	v_before public.qorpera_surface_automations; v_session uuid; v_binding uuid; v jsonb;
begin
	insert into public.qorpera_member_default_models(user_id, coding_model, coding_effort) values (v_owner, 'gpt-6.2-sol', 'high');
	v_text := 'select public.qorpera_create_surface_automation(%L, %L, ''Check it'', ''Every hour'', ''shop'')';
	v_mine := (pg_temp.cis_member(v_dana, format(v_text, pg_temp.clp_company(), 'Mine')) ->> 'id')::uuid;
	v_theirs := (pg_temp.cis_member(v_owner, format(v_text, pg_temp.clp_company(), 'Theirs')) ->> 'id')::uuid;
	v_binding := (pg_temp.cis_automation(v_mine)).claude_binding_id;
	begin
		v_talk := pg_temp.cis_post(v_dana, pg_temp.cwf_alice(), 'Until the limit');
		perform pg_temp.cis_limit(v_talk);
		perform pg_temp.cwf_end(v_talk);
		for v_round in 1..3 loop
			update public.qorpera_surface_automations set next_run_at = clock_timestamp() - interval '1 minute';
			v_before := pg_temp.cis_automation(v_mine);
			perform pg_temp.cis_service('select public.qorpera_surface_claim_due_automations(16)');
			if v_round = 1 then
				select id into strict v_session from public.qorpera_surface_sessions where claude_binding_id is not null;
				v := pg_temp.cis_enqueue(v_session);
			else
				perform pg_temp.base_assert((pg_temp.cis_automation(v_mine)).last_run_at = v_before.last_run_at
					and (pg_temp.cis_automation(v_mine)).next_run_at > clock_timestamp() and (pg_temp.cis_automation(v_mine)).status = 'idle',
					'25: a run left out is no run: ' || to_jsonb(pg_temp.cis_automation(v_mine))::text);
			end if;
			perform pg_temp.base_assert((select count(*) from public.qorpera_surface_sessions where claude_binding_id is not null) = 1
				and (select count(*) from public.qorpera_surface_sessions where claude_binding_id is null) = v_round,
				'25: one run waits for the login, while ChatGPT''s come as before, round ' || v_round);
		end loop;
		v_text := pg_temp.cis_service_error(format('select public.qorpera_surface_trigger_automation(%L)', v_mine));
		perform pg_temp.base_assert(v_text = '55000 This automation is still working on its last run. It can start again when that is done.'
			and pg_temp.cis_service(format('select public.qorpera_surface_trigger_automation(%L)', v_theirs)) ->> 'status' = 'started',
			'25: nor is another started by hand: ' || v_text);
		begin
			update public.qorpera_member_default_models set coding_model = 'claude-opus-5-6' where user_id = v_owner;
			perform pg_temp.cis_member(v_dana, format('select public.qorpera_offer_surface_automation(%L, %L)', v_mine, v_owner));
			perform pg_temp.cis_member(v_owner, format('select public.qorpera_answer_surface_automation_offer(%L, true)',
				(select id from public.qorpera_surface_automation_offers where automation_id = v_mine and status = 'open')));
			update public.qorpera_surface_automations set next_run_at = clock_timestamp() - interval '1 minute' where id = v_mine;
			perform pg_temp.cis_service('select public.qorpera_surface_claim_due_automations(16)');
			perform pg_temp.base_assert(exists (select 1 from public.qorpera_surface_sessions where origin_ref ->> 'automationId' = v_mine::text
				and pg_temp.cis_owner(id) = v_owner), '29: the last owner''s waiting run does not stop the new owner''s');
			raise exception 'cis-undo';
		exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
		end;
		perform pg_temp.cis_member(v_dana, format('select public.qorpera_discard_surface_session(%L)', v_session));
		update public.qorpera_surface_automations set next_run_at = clock_timestamp() - interval '1 minute' where id = v_mine;
		perform pg_temp.cis_service('select public.qorpera_surface_claim_due_automations(16)');
		perform pg_temp.base_assert((select count(*) from public.qorpera_surface_sessions where claude_binding_id is not null) = 2,
			'25: the next one starts once it is gone');
		raise exception 'cis-undo';
	exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
	end;

	perform pg_temp.cis_member(v_dana, format('select to_jsonb(public.qorpera_sign_out_claude_login(%L))', pg_temp.cis('login')));
	update public.qorpera_surface_automations set next_run_at = clock_timestamp() - interval '1 minute' where id = v_mine;
	perform pg_temp.cis_service('select public.qorpera_surface_claim_due_automations(16)');
	perform pg_temp.base_assert((pg_temp.cis_automation(v_mine)).status = 'needs_attention'
		and (pg_temp.cis_automation(v_mine)).claude_binding_id = v_binding, '26: signed out, it stops, and takes no one else''s login');
	perform pg_temp.cis_sign_in(v_dana, 'other@example.test');
	begin
		perform pg_temp.cis_flags(false);
		update public.qorpera_surface_automations set next_run_at = clock_timestamp() - interval '1 minute' where id = v_mine;
		perform pg_temp.cis_service('select public.qorpera_surface_claim_due_automations(16)');
		perform pg_temp.base_assert((pg_temp.cis_automation(v_mine)).claude_binding_id = v_binding
			and (pg_temp.cis_automation(v_mine)).status = 'needs_attention', '26: nor any while the switch is off');
		raise exception 'cis-undo';
	exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
	end;
	begin
		perform pg_temp.base_assert(pg_temp.cis_service(format('select public.qorpera_surface_trigger_automation(%L)', v_mine)) ->> 'status'
			= 'started', '26: signed in again, it starts by hand');
		perform pg_temp.base_assert((pg_temp.cis_automation(v_mine)).claude_binding_id <> v_binding
			and pg_temp.cis_paid((pg_temp.cis_automation(v_mine)).claude_binding_id), '26: on the login in use');
		raise exception 'cis-undo';
	exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
	end;
	update public.qorpera_surface_automations set next_run_at = clock_timestamp() - interval '1 minute' where id = v_mine;
	perform pg_temp.cis_service('select public.qorpera_surface_claim_due_automations(16)');
	select id into strict v_session from public.qorpera_surface_sessions where claude_binding_id is not null;
	perform pg_temp.base_assert((pg_temp.cis_automation(v_mine)).status = 'idle' and pg_temp.cis_binding(v_session) <> v_binding
		and pg_temp.cis_binding(v_session) = (pg_temp.cis_automation(v_mine)).claude_binding_id and pg_temp.cis_paid(pg_temp.cis_binding(v_session)),
		'26: and by itself when it is next due');
end $$;
rollback to savepoint cis_people;

do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_session uuid; v_turn jsonb; v_round integer; v_row public.qorpera_surface_sessions;
	v jsonb; v_wait interval;
begin
	v_session := pg_temp.cis_start(v_dana, 'Refused');
	for v_round in 1..7 loop
		v_turn := pg_temp.cis_turn(v_session);
		perform public.qorpera_record_provider_usage_signal(v_turn - array['worker', 'surfaceLease'], 'sign_in_refused');
		perform pg_temp.cis_fail(v_turn, 'CODING_CLAUDE_SIGNED_OUT');
		v_row := pg_temp.cis_session(v_session);
		v_wait := v_row.lease_expires_at - clock_timestamp();
		if v_round <= 5 then
			perform pg_temp.base_assert(v_row.state = 'queued' and v_row.retry_count = 0
				and v_wait between (array[1, 2, 4, 8, 15])[v_round] * interval '45 seconds' and (array[1, 2, 4, 8, 15])[v_round] * interval '75 seconds'
				and pg_temp.cis_line(v_session) like '%tries again by itself in a few minutes.' and pg_temp.cis_read(v_dana, v_session) ->> 'state' = 'ok',
				'30: a refused sign-in waits a while and spends nothing, round ' || v_round || ': ' || to_jsonb(v_row)::text);
			v := pg_temp.cis_claim('sessions');
			perform pg_temp.base_assert((pg_temp.cis_session(v_session)).state = 'queued', '30: so it cannot loop at once');
			if v_round = 2 then
				begin
					perform pg_temp.cis_member(v_dana, format('select public.qorpera_reply_surface_session(%L, ''Go on'', true, null, ''queue'')', v_session));
					v := pg_temp.cis_claim('sessions');
					perform pg_temp.base_assert((pg_temp.cis_session(v_session)).state = 'running', '35: but its owner''s reply starts it at once');
					raise exception 'cis-undo';
				exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
				end;
				begin
					v := pg_temp.cis_post(v_dana, pg_temp.cwf_alice(), 'Go on with it');
					perform pg_temp.cis_host(v, 'qorpera_native_surface_steer_session',
						jsonb_build_object('p_session_id', v_session, 'p_message', 'Go on', 'p_mode', 'queue'));
					v := pg_temp.cis_claim('sessions');
					perform pg_temp.base_assert((pg_temp.cis_session(v_session)).state = 'running', '35: and so does a steer');
					raise exception 'cis-undo';
				exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
				end;
			end if;
			if v_round = 1 then
				begin
					update public.qorpera_surface_sessions set lease_expires_at = clock_timestamp() where id = v_session;
					v_turn := pg_temp.cis_turn(v_session);
					perform pg_temp.cis_checks(v_session, v_turn, 'passed');
					perform pg_temp.cis_done(v_turn, '2');
					perform pg_temp.base_assert((pg_temp.cis_session(v_session)).state = 'ready', '30: and goes on when the login works again');
					raise exception 'cis-undo';
				exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
				end;
			end if;
			update public.qorpera_surface_sessions set lease_expires_at = clock_timestamp() where id = v_session;
		else
			perform pg_temp.base_assert(v_row.retry_count = 1 and v_row.lease_expires_at is null
				and v_row.state = case v_round when 6 then 'queued' else 'failed' end, '30: after five it spends its retry and ends, round '
				|| v_round || ': ' || to_jsonb(v_row)::text);
		end if;
	end loop;
end $$;
rollback to savepoint cis_people;

create function pg_temp.cis_repair() returns public.qorpera_surface_sessions language sql as $$
	select session.* from public.qorpera_surface_sessions as session
	join public.qorpera_surface_reconciliations as repair on repair.session_id = session.id and repair.status = 'queued'
$$;
create function pg_temp.cis_rebase(p_change uuid) returns void language sql as $$
	select pg_temp.cis_service(format('select public.qorpera_surface_update_rebased_changes(%L, %L, null, ''[]'', %L, array[''src/a.ts''])',
		pg_temp.cis('shop'), (select session_id from public.qorpera_surface_changes where id = p_change), p_change))::text::void
$$;
create function pg_temp.cis_look(p_user uuid, p_changes uuid[], p_press boolean) returns public.qorpera_surface_sessions language plpgsql as $$
declare v jsonb; v_row public.qorpera_surface_sessions;
begin
	v := pg_temp.cis_member(p_user, format('select public.qorpera_ensure_surface_reconciliation(%L, %L::uuid[], array[''src/a.ts''], %L)',
		pg_temp.cis('shop'), p_changes, p_press));
	select session.* into v_row from public.qorpera_surface_reconciliations as repair
	join public.qorpera_surface_sessions as session on session.id = repair.session_id where repair.id = (v ->> 'id')::uuid;
	return v_row;
end $$;
create function pg_temp.cis_base(p_digit text) returns void language sql as $$
	update public.qorpera_surfaces set live_head_sha = repeat(p_digit, 40) where id = pg_temp.cis('shop')::uuid
$$;
do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_owner uuid := pg_temp.clp_owner(); v_mine uuid[]; v_theirs uuid[]; v_held public.qorpera_surface_sessions;
	v_new public.qorpera_surface_sessions; v_text text; v_turn jsonb; v jsonb; v_press text; v_talk jsonb; v_session uuid; v_job jsonb; v_change uuid;
begin
	insert into public.qorpera_member_default_models(user_id, coding_model, coding_effort) values (v_owner, 'gpt-6.2-sol', 'high');
	v_mine := array[pg_temp.cis_change(pg_temp.cis_start(v_dana, 'One'), 'One', '2', 'src/a.ts', true),
		pg_temp.cis_change(pg_temp.cis_start(v_dana, 'Two'), 'Two', '3', 'src/a.ts', true)];
	v_theirs := array[pg_temp.cis_change(pg_temp.cis_start(v_owner, 'Three'), 'Three', '4', 'src/a.ts', true),
		pg_temp.cis_change(pg_temp.cis_start(v_owner, 'Four'), 'Four', '5', 'src/a.ts', true)];
	begin
		perform public.qorpera_surface_enqueue_silent_reconciliation(pg_temp.cis('shop')::uuid, v_mine, array['src/a.ts'], null, true);
		select * into strict v_held from public.qorpera_surface_sessions where is_internal;
		perform pg_temp.base_assert((pg_temp.cis_look(v_owner, v_mine, true)).id = v_held.id, '31: a press leaves a repair alone while its login can pay');
		begin
			v_turn := pg_temp.cis_turn(v_held.id);
			perform pg_temp.cis_limit(v_turn);
			perform pg_temp.base_assert((pg_temp.cis_look(v_owner, v_mine, true)).id = v_held.id, '31: or its run is still at work');
			perform pg_temp.cis_fail(v_turn);
			v_new := pg_temp.cis_look(v_owner, v_mine, true);
			perform pg_temp.base_assert(v_new.id <> v_held.id and v_new.claude_binding_id is null, '31: but not once that stopped at the limit');
			raise exception 'cis-undo';
		exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
		end;
		perform pg_temp.cis_refuse(pg_temp.cis('login')::uuid);
		v := pg_temp.cis_enqueue(v_held.id);
		perform pg_temp.base_assert((pg_temp.cis_look(v_dana, v_mine, true)).id = v_held.id and (pg_temp.cis_look(v_owner, v_mine, false)).id = v_held.id,
			'31: its owner''s press, or a look, changes nothing while it waits');
		begin
			perform pg_temp.cis_member(v_dana, format('select to_jsonb(public.qorpera_sign_out_claude_login(%L))', pg_temp.cis('login')));
			perform pg_temp.cis_sign_in(v_dana, 'other@example.test');
			perform pg_temp.base_assert((pg_temp.cis_look(v_dana, v_mine, true)).id = v_held.id, '31: nor does it once the login ended');
			raise exception 'cis-undo';
		exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
		end;
		v_press := format('select public.qorpera_ensure_surface_reconciliation(%L, %L::uuid[], array[''src/a.ts''], true)', pg_temp.cis('shop'), v_mine);
		begin
			update public.qorpera_member_default_models set coding_model = 'claude-opus-5-6' where user_id = v_owner;
			begin
				perform pg_temp.cis_refuse(pg_temp.cwf_one());
				v_text := pg_temp.cis_member_error(v_owner, v_press);
				perform pg_temp.base_assert(v_text = 'QRC04' and (pg_temp.cis_session(v_held.id)).state = 'reconciling_running'
					and (select session_id from public.qorpera_surface_reconciliations) = v_held.id,
					'31: one who presses without a login that can pay is told so, and the repair waits on: ' || v_text);
				raise exception 'cis-undo';
			exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
			end;
			begin
				perform pg_temp.clp_pick(pg_temp.clp_bob(), 'claude-opus-5-6');
				v_talk := pg_temp.cis_post(v_owner, pg_temp.clp_bob(), 'Until the limit');
				perform pg_temp.cis_limit(v_talk);
				perform pg_temp.base_assert((pg_temp.cis_look(v_owner, v_mine, true)).id = v_held.id, '31: nor is one that waits swapped for another');
				raise exception 'cis-undo';
			exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
			end;
			perform pg_temp.base_assert(pg_temp.cis_owner((pg_temp.cis_look(v_owner, v_mine, true)).id) = v_owner, '31: a login that can pay takes over');
			raise exception 'cis-undo';
		exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
		end;
		v_new := pg_temp.cis_look(v_owner, v_mine, true);
		perform pg_temp.base_assert(v_new.id <> v_held.id and v_new.claude_binding_id is null and v_new.created_by_user_id = v_owner
			and (pg_temp.cis_session(v_held.id)).state = 'discarded'
			and (select auto_approve_after and status = 'queued' from public.qorpera_surface_reconciliations),
			'31: a teammate who presses does not wait for a login that is not theirs, and the approval stands: ' || to_jsonb(v_new)::text);
		perform pg_temp.base_assert((pg_temp.cis_look(v_dana, v_mine, true)).id = v_new.id, '31: and the next press does not undo it');
		perform pg_temp.cis_base('a');
		v_held := pg_temp.cis_look(v_dana, v_mine, false);
		perform pg_temp.base_assert(v_held.id <> v_new.id and v_held.claude_binding_id is null and v_held.created_by_user_id = v_owner,
			'32: when the base moves, what a teammate took on ChatGPT stays theirs: ' || to_jsonb(v_held)::text);
		perform pg_temp.cis_base('b');
		perform pg_temp.cis_conflict(v_mine, v_dana);
		v_new := pg_temp.cis_repair();
		perform pg_temp.base_assert(v_new.id <> v_held.id and v_new.claude_binding_id is null and v_new.created_by_user_id = v_owner,
			'32: also when a preview meets the conflict: ' || to_jsonb(v_new)::text);
		raise exception 'cis-undo';
	exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
	end;
	begin
		perform pg_temp.cis_rebase(v_mine[1]);
		v_held := pg_temp.cis_repair();
		perform pg_temp.base_assert(pg_temp.cis_paid(v_held.claude_binding_id), '32: a rebase that conflicts is repaired on the login');
		perform pg_temp.cis_refuse(pg_temp.cis('login')::uuid);
		v := pg_temp.cis_enqueue(v_held.id);
		begin
			set local session_replication_role = replica;
			insert into public.qorpera_provider_connection_usage_signals(profile_id, run_id, job_id, sponsor_binding_id, sponsor_version,
				provider_connection_id, provider_connection_version, provider, signal_kind, source, observed_at, resets_at)
			select binding.profile_id, extensions.gen_random_uuid(), extensions.gen_random_uuid(), sponsor.binding_id, sponsor.version,
				sponsor.provider_connection_id, sponsor.provider_connection_version, 'openai', 'usage_limit', 'native_adapter',
				clock_timestamp(), clock_timestamp() + interval '5 hours'
			from public.qorpera_execution_sponsor_versions as sponsor
			join public.qorpera_execution_sponsor_bindings as binding on binding.id = sponsor.binding_id
			join public.qorpera_provider_connections as connection on connection.id = sponsor.provider_connection_id
				and connection.provider = 'openai';
			set local session_replication_role = origin;
			perform pg_temp.base_assert(public.qorpera_member_interface_payer(pg_temp.clp_company(), v_owner) is null
				and (pg_temp.cis_look(v_owner, v_mine[1:1], true)).id = v_held.id
				and (pg_temp.cis_session(v_held.id)).state = 'reconciling_running',
				'34: one whose ChatGPT is used up takes nothing over');
			raise exception 'cis-undo';
		exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
		end;
		begin
			delete from public.qorpera_member_default_models where user_id = v_owner;
			set local session_replication_role = replica;
			update public.qorpera_provider_connections set status = 'disabled' where provider = 'openai';
			update public.qorpera_claude_logins set in_use = false where owner_user_id = v_owner;
			set local session_replication_role = origin;
			perform pg_temp.base_assert(public.qorpera_member_interface_payer(pg_temp.clp_company(), v_owner) is null
				and (pg_temp.cis_look(v_owner, v_mine[1:1], true)).id = v_held.id
				and (pg_temp.cis_session(v_held.id)).state = 'reconciling_running', '34: one who has nothing to pay with takes nothing over');
			perform pg_temp.cis_member(v_dana, format('select to_jsonb(public.qorpera_sign_out_claude_login(%L))', pg_temp.cis('login')));
			perform pg_temp.base_assert(pg_temp.cis_read(v_dana, v_held.id) ->> 'state' = 'ended'
				and (pg_temp.cis_look(v_owner, v_mine[1:1], true)).id = v_held.id, '34: not even from a login that ended');
			raise exception 'cis-undo';
		exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
		end;
		v_held := pg_temp.cis_look(v_owner, v_mine[1:1], true);
		perform pg_temp.base_assert(v_held.claude_binding_id is null, '32: which a teammate takes over');
		perform pg_temp.cis_base('a');
		perform pg_temp.cis_rebase(v_mine[1]);
		v_new := pg_temp.cis_repair();
		perform pg_temp.base_assert(v_new.id <> v_held.id and v_new.claude_binding_id is null and v_new.created_by_user_id = v_owner
			and (v_new.origin_ref ->> 'inPerson')::boolean, '32: and the next rebase does not take back: ' || to_jsonb(v_new)::text);
		raise exception 'cis-undo';
	exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
	end;
	begin
		v_held := pg_temp.cis_look(v_dana, v_theirs[1:1], true);
		perform pg_temp.cis_base('a');
		perform pg_temp.cis_rebase(v_theirs[1]);
		v_new := pg_temp.cis_repair();
		perform pg_temp.base_assert(v_new.id <> v_held.id and v_new.claude_binding_id = v_held.claude_binding_id
			and v_new.created_by_user_id = v_dana, '32: nor does a rebase move a repair pressed on Claude: ' || to_jsonb(v_new)::text);
		raise exception 'cis-undo';
	exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
	end;
	begin
		v_held := pg_temp.cis_look(v_dana, v_theirs, true);
		perform pg_temp.base_assert(pg_temp.cis_paid(v_held.claude_binding_id), '32: a repair pressed on Claude');
		foreach v_text in array array['look', 'preview'] loop
			perform pg_temp.cis_base(case v_text when 'look' then 'a' else 'b' end);
			if v_text = 'look' then
				v_new := pg_temp.cis_look(v_owner, v_theirs, false);
			else
				perform pg_temp.cis_conflict(v_theirs, v_owner);
				v_new := pg_temp.cis_repair();
			end if;
			perform pg_temp.base_assert(v_new.id <> v_held.id and v_new.claude_binding_id = v_held.claude_binding_id
				and v_new.created_by_user_id = v_dana and (v_new.origin_ref ->> 'inPerson')::boolean
				and v_new.claude_model is not distinct from v_held.claude_model, '32: stays on it when the base moves, by ' || v_text || ': '
				|| to_jsonb(v_new)::text);
		end loop;
		perform pg_temp.cis_base('c');
		update public.qorpera_member_default_models set coding_model = null where user_id = v_owner;
		v := pg_temp.cis_enqueue(v_new.id);
		perform public.qorpera_surface_enqueue_silent_reconciliation(pg_temp.cis('shop')::uuid, v_theirs, array['src/a.ts'], v_owner, true, false, true);
		select session.* into strict v_new from public.qorpera_surface_sessions as session
		join public.qorpera_surface_reconciliations as repair on repair.session_id = session.id and repair.status = 'queued';
		perform pg_temp.base_assert(pg_temp.cis_owner(v_new.id) = v_owner, '32: while a press decides by who presses');
		raise exception 'cis-undo';
	exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
	end;
	begin
		v_held := pg_temp.cis_look(v_owner, v_theirs, true);
		perform pg_temp.cis_base('a');
		v_new := pg_temp.cis_look(v_dana, v_theirs, false);
		perform pg_temp.base_assert(v_held.claude_binding_id is null and v_new.claude_binding_id is null and v_new.created_by_user_id = v_dana
			and not (v_new.origin_ref ->> 'inPerson')::boolean, '32: and what is all ChatGPT''s is done as before: ' || to_jsonb(v_new)::text);
		raise exception 'cis-undo';
	exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
	end;
	begin
		v_held := pg_temp.cis_look(v_dana, v_theirs, true);
		perform public.qorpera_surface_enqueue_silent_reconciliation(pg_temp.cis('shop')::uuid, v_theirs, array['src/a.ts'], v_dana, true);
		insert into public.qorpera_member_default_models(user_id, coding_model, coding_effort) values (v_dana, 'gpt-6.2-sol', 'high')
		on conflict (user_id) do update set coding_model = excluded.coding_model;
		perform pg_temp.cis_base('a');
		perform public.qorpera_record_surface_change(v_held.id, 'Both', 'Both', 'git_range', repeat('1', 40), repeat('9', 40),
			'{}'::uuid[], array['src/a.ts'], null, null, true);
		select session.* into strict v_new from public.qorpera_surface_sessions as session
		join public.qorpera_surface_reconciliations as repair on repair.session_id = session.id and repair.status = 'queued';
		perform pg_temp.base_assert(v_new.id <> v_held.id and v_new.claude_binding_id = v_held.claude_binding_id,
			'32: nor does one that starts over decide again: ' || to_jsonb(v_new)::text);
		raise exception 'cis-undo';
	exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
	end;

	v_session := pg_temp.cis_start(v_owner, 'Lands', 'portal');
	v_turn := pg_temp.cis_turn(v_session);
	v_change := pg_temp.cis_change(v_session, 'Lands', '6', 'src/b.ts');
	perform pg_temp.cis_done(v_turn, '6');
	perform pg_temp.cis_member(v_owner, format('select public.qorpera_approve_surface_change(%L, false)', v_change));
	delete from public.qorpera_member_default_models where user_id = v_owner;
	perform pg_temp.cis_refuse(pg_temp.cwf_one());
	select item into strict v_job from jsonb_array_elements(pg_temp.cis_claim('code_repo') -> 'merges') as item
	where item ->> 'surfaceId' = pg_temp.cis('portal');
	perform pg_temp.cis_service(format('select public.qorpera_surface_complete_merge(%L, ''conflicted'', %L, null, %L,
		array[''src/b.ts''], ''Conflict'', null, %L)', v_job ->> 'jobId', repeat('1', 40), v_change, v_job ->> 'leaseToken'));
	perform pg_temp.base_assert(pg_temp.cis_line(v_session) = 'These changes overlap, and the Claude login of the member who approved cannot pay '
		|| 'for combining them right now. They can sign in to Claude in Settings, then approve again.', '33: a landing that Claude cannot repair says why: '
		|| pg_temp.cis_line(v_session));
end $$;
rollback to savepoint cis_people;

do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_owner uuid := pg_temp.clp_owner(); v_mine uuid; v_theirs uuid; v_one uuid;
	v_two uuid; v_three uuid; v_row public.qorpera_surface_previews; v_repair uuid; v_text text; v jsonb;
begin
	insert into public.qorpera_member_default_models(user_id, coding_model, coding_effort) values (v_owner, 'gpt-6.2-sol', 'high');
	v_mine := pg_temp.cis_start(v_dana, 'Header');
	v_theirs := pg_temp.cis_start(v_owner, 'Footer');
	v_one := pg_temp.cis_change(v_mine, 'Header', '2', 'src/a.ts', true);
	v_two := pg_temp.cis_change(v_theirs, 'Footer', '3', 'src/a.ts', true);
	v_row := pg_temp.cis_conflict(array[v_one, v_two], v_dana);
	perform pg_temp.base_assert(v_row.status <> 'reconciling' and not exists (select 1 from public.qorpera_surface_sessions where is_internal),
		'15: nobody pays by itself for a repair of both: ' || to_jsonb(v_row)::text);
	perform pg_temp.base_assert((select status = 'failed' and session_id is null from public.qorpera_surface_reconciliations),
		'15: the app shows it as failed, with a way to press');
	delete from public.qorpera_surface_reconciliations;
	delete from public.qorpera_surface_session_messages where session_id = v_mine and author_kind = 'system';
	foreach v_repair in array array[v_owner, v_dana, v_owner] loop
		v := pg_temp.cis_member(v_repair, format('select public.qorpera_ensure_surface_reconciliation(%L, %L::uuid[], array[''src/a.ts''], false)',
			pg_temp.cis('shop'), array[v_one, v_two]));
		perform pg_temp.base_assert(v ->> 'status' = 'failed' and v ->> 'errorDetail' like 'These changes are paid for by different accounts%'
			and v ->> 'id' is not null and not exists (select 1 from public.qorpera_surface_sessions where is_internal)
			and (select count(*) from public.qorpera_surface_session_messages where session_id = v_mine
				and body like 'These changes overlap%') = 1, '15: looking starts no repair of both either: ' || v::text);
	end loop;
	v := pg_temp.cis_member(v_owner, format('select public.qorpera_get_surface_workspace(%L)', pg_temp.cis('shop')));
	perform pg_temp.base_assert(v #>> '{reconciliations,0,status}' = 'failed', '15: and everyone reads the same');
	begin
		v_three := pg_temp.cis_change(pg_temp.cis_start(v_dana, 'Menu'), 'Menu', '5', 'src/a.ts', true);
		v := pg_temp.cis_member(v_owner, format('select public.qorpera_ensure_surface_reconciliation(%L, %L::uuid[], array[''src/a.ts''], false)',
			pg_temp.cis('shop'), array[v_one, v_three]));
		select id into strict v_repair from public.qorpera_surface_sessions where is_internal;
		perform pg_temp.base_assert(v ->> 'status' = 'queued' and pg_temp.cis_owner(v_repair) = v_dana
			and (pg_temp.cis_session(v_repair)).created_by_user_id = v_dana and (pg_temp.cis_session(v_repair)).origin_kind = 'cofounder'
			and not ((pg_temp.cis_session(v_repair)).origin_ref ->> 'inPerson')::boolean,
			'15: a teammate who only looks counts as nobody, so the login repairs its own: ' || v::text);
		raise exception 'cis-undo';
	exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
	end;
	begin
		create function pg_temp.cis_breaks() returns trigger language plpgsql as $f$ begin raise exception 'no room'; end $f$;
		create trigger cis_breaks before insert on public.qorpera_surface_session_messages for each row
			when (new.body like 'These changes overlap%') execute function pg_temp.cis_breaks();
		delete from public.qorpera_surface_reconciliations;
		delete from public.qorpera_surface_session_messages where session_id = v_mine and author_kind = 'system';
		v := pg_temp.cis_member(v_owner, format('select public.qorpera_ensure_surface_reconciliation(%L, %L::uuid[], array[''src/a.ts''], false)',
			pg_temp.cis('shop'), array[v_one, v_two]));
		perform pg_temp.base_assert(v ->> 'status' = 'failed', '15: a line that cannot be written stops nothing');
		raise exception 'cis-undo';
	exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
	end;
	v := pg_temp.cis_member(v_dana, format('select public.qorpera_ensure_surface_reconciliation(%L, %L::uuid[], array[''src/a.ts''], true)',
		pg_temp.cis('shop'), array[v_one, v_two]));
	select id into strict v_repair from public.qorpera_surface_sessions where is_internal;
	perform pg_temp.base_assert(pg_temp.cis_owner(v_repair) = v_dana, '15: the member who presses pays by their own rule: ' || v::text);
	perform public.qorpera_surface_fail_reconciliation((v ->> 'id')::uuid, 'Failed');
	perform pg_temp.cis_member(v_owner, format('select public.qorpera_ensure_surface_reconciliation(%L, %L::uuid[], array[''src/a.ts''], true)',
		pg_temp.cis('shop'), array[v_one, v_two]));
	select id into strict v_repair from public.qorpera_surface_sessions where is_internal and id <> v_repair;
	perform pg_temp.base_assert(pg_temp.cis_binding(v_repair) is null
		and (pg_temp.cis_session(v_repair)).created_by_user_id = v_owner, '15: and so does one on ChatGPT');
	v := pg_temp.cis_member(v_owner, format('select public.qorpera_reconcile_surface_changes(%L, %L::uuid[])', pg_temp.cis('shop'),
		array[v_one]));
	perform pg_temp.base_assert(pg_temp.cis_binding((v ->> 'id')::uuid) is null, '15: a teammate never spends the login by pressing');
	v := pg_temp.cis_member(v_dana, format('select public.qorpera_reconcile_surface_changes(%L, %L::uuid[])', pg_temp.cis('shop'),
		array[v_one, v_two]));
	perform pg_temp.base_assert(pg_temp.cis_owner((v ->> 'id')::uuid) = v_dana, '15: nor is Claude lost when its owner presses');
	v_three := pg_temp.cis_change(v_theirs, 'Links', '4', 'src/b.ts', true);
	v_row := pg_temp.cis_conflict(array[v_two, v_three], v_owner);
	perform pg_temp.base_assert(v_row.status = 'reconciling' and exists (select 1 from public.qorpera_surface_sessions where is_internal
		and claude_binding_id is null and created_by_user_id = v_owner and origin_kind = 'cofounder'), '15: ChatGPT''s own repair is as before: '
		|| to_jsonb(v_row)::text);
end $$;
rollback to savepoint cis_people;

do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_owner uuid := pg_temp.clp_owner(); v_paid jsonb; v_gpt jsonb; v_mine uuid; v_plain uuid;
	v_text text; v jsonb; v_call text; v_wide uuid;
begin
	insert into public.qorpera_member_default_models(user_id, coding_model, coding_effort) values (v_owner, 'gpt-6.2-sol', 'high');
	v_call := 'select public.qorpera_create_surface_automation(%L, %L, ''Check it'', ''Every day · 09:00'', %L)';
	v_mine := (pg_temp.cis_member(v_dana, format(v_call, pg_temp.clp_company(), 'Mine', 'shop')) ->> 'id')::uuid;
	v_plain := (pg_temp.cis_member(v_owner, format(v_call, pg_temp.clp_company(), 'Theirs', 'shop')) ->> 'id')::uuid;
	v_wide := (pg_temp.cis_member(v_dana, format(v_call, pg_temp.clp_company(), 'Wide', null)) ->> 'id')::uuid;
	perform pg_temp.base_assert(pg_temp.cis_paid((pg_temp.cis_automation(v_mine)).claude_binding_id)
		and (pg_temp.cis_automation(v_mine)).owner_user_id = v_dana and (pg_temp.cis_automation(v_plain)).claude_binding_id is null
		and pg_temp.cis_paid((pg_temp.cis_automation(v_wide)).claude_binding_id), '16: saved in person by the same rule');
	foreach v_call in array array['select public.qorpera_update_surface_automation(%L, p_prompt => ''Spend more'')',
		'select public.qorpera_update_surface_automation(%L, p_schedule_summary => ''Every hour'')',
		'select public.qorpera_update_surface_automation(%L, p_target_surface_slug => ''portal'')',
		'select public.qorpera_update_surface_automation(%L, p_clear_target => true)', 'select public.qorpera_toggle_automation(%L, true)'] loop
		v_text := pg_temp.cis_member_error(v_owner, format(v_call, v_mine));
		perform pg_temp.base_assert(v_text = '55000 This automation runs on Dana''s Claude login. Only they can change it or switch it on.',
			'16: only its owner may ' || v_call || ': ' || v_text);
	end loop;
	perform pg_temp.base_assert(pg_temp.cis_member_error(v_owner, format('select public.qorpera_toggle_automation(%L, false)', v_mine)) = 'ok'
		and not (pg_temp.cis_automation(v_mine)).enabled, '16: others may pause it');
	perform pg_temp.base_assert(pg_temp.cis_member_error(v_dana, format('select public.qorpera_toggle_automation(%L, true)', v_mine)) = 'ok'
		and pg_temp.cis_member_error(v_dana, format('select public.qorpera_update_surface_automation(%L, p_prompt => ''Check twice'')', v_mine)) = 'ok'
		and pg_temp.cis_paid((pg_temp.cis_automation(v_mine)).claude_binding_id), '16: and its owner goes on');

	v_paid := pg_temp.cis_post(v_dana, pg_temp.cwf_alice(), 'Look at the automations');
	v_gpt := pg_temp.cis_post(v_owner, pg_temp.cwf_carol(), 'You too');
	v_text := pg_temp.cis_host_error(v_paid, 'qorpera_native_surface_manage_automation', '{"p_action":"create","p_title":"All","p_prompt":"All"}');
	perform pg_temp.base_assert(v_text = 'ok', '16: a company-wide automation too: ' || v_text);
	v := jsonb_build_object('p_action', 'update', 'p_automation_id', v_plain, 'p_prompt', 'More');
	perform pg_temp.base_assert(pg_temp.cis_host_error(v_paid, 'qorpera_native_surface_manage_automation', v) like '55000 This automation%'
		and pg_temp.cis_host_error(v_gpt, 'qorpera_native_surface_manage_automation', v) = 'ok'
		and pg_temp.cis_host_error(v_gpt, 'qorpera_native_surface_manage_automation', v || jsonb_build_object('p_automation_id', v_mine))
			like '55000 This automation%' and pg_temp.cis_host_error(v_paid, 'qorpera_native_surface_manage_automation',
				v || jsonb_build_object('p_automation_id', v_mine)) = 'ok', '16: a run changes only what its own login pays for');
	perform pg_temp.base_assert(pg_temp.cis_host_error(v_gpt, 'qorpera_native_surface_manage_automation', jsonb_build_object('p_action', 'update',
		'p_automation_id', v_mine, 'p_enabled', false)) = 'ok' and pg_temp.cis_host_error(v_gpt, 'qorpera_native_surface_manage_automation',
		jsonb_build_object('p_action', 'update', 'p_automation_id', v_mine, 'p_enabled', true)) like '55000 This automation%',
		'16: but any may pause, not switch on');
	perform pg_temp.cis_member(v_dana, format('select public.qorpera_toggle_automation(%L, true)', v_mine));

	begin
		perform pg_temp.cis_member(v_dana, format('select public.qorpera_offer_surface_automation(%L, %L)', v_mine, v_owner));
		perform pg_temp.base_assert(pg_temp.cis_paid((pg_temp.cis_automation(v_mine)).claude_binding_id), '16: an offer changes nothing');
		perform pg_temp.cis_member(v_owner, format('select public.qorpera_answer_surface_automation_offer(%L, true)',
			(select id from public.qorpera_surface_automation_offers where automation_id = v_mine and status = 'open')));
		perform pg_temp.base_assert((pg_temp.cis_automation(v_mine)).owner_user_id = v_owner
			and (pg_temp.cis_automation(v_mine)).claude_binding_id is null, '16: a hand-over decides anew');
		perform pg_temp.cis_member(v_owner, format('select public.qorpera_offer_surface_automation(%L, %L)', v_mine, v_dana));
		perform pg_temp.cis_member(v_dana, format('select public.qorpera_answer_surface_automation_offer(%L, true)',
			(select id from public.qorpera_surface_automation_offers where automation_id = v_mine and status = 'open')));
		perform pg_temp.base_assert(pg_temp.cis_paid((pg_temp.cis_automation(v_mine)).claude_binding_id)
			and (pg_temp.cis_automation(v_mine)).status = 'idle', '16: in both directions');
		raise exception 'cis-undo';
	exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
	end;
	begin
		perform pg_temp.cwf_end(v_paid);
		perform pg_temp.cis_member(v_dana, format('select to_jsonb(public.qorpera_sign_out_claude_login(%L))', pg_temp.cis('login')));
		update public.qorpera_surface_automations set next_run_at = clock_timestamp() - interval '1 minute' where id = v_mine;
		perform pg_temp.cis_service('select public.qorpera_surface_claim_due_automations(16)');
		perform pg_temp.base_assert((pg_temp.cis_automation(v_mine)).status = 'needs_attention'
			and pg_temp.cis_service(format('select public.qorpera_surface_trigger_automation(%L)', v_mine)) ->> 'status' = 'skipped'
			and not exists (select 1 from public.qorpera_surface_sessions), '16: without the login it does not run');
		perform pg_temp.base_assert(pg_temp.cis_member_error(v_dana, format('select public.qorpera_toggle_automation(%L, true)', v_mine)) = 'QRC04',
			'16: nor is it switched on');
		raise exception 'cis-undo';
	exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
	end;
	begin
		update public.qorpera_profile_members set role = 'viewer' where profile_id = pg_temp.clp_company() and user_id = v_dana;
		perform pg_temp.base_assert((pg_temp.cis_automation(v_mine)).claude_binding_id is null
			and (pg_temp.cis_automation(v_mine)).owner_user_id is null, '16: an owner who leaves takes the login along');
		update public.qorpera_surface_automations set next_run_at = clock_timestamp() - interval '1 minute' where id = v_mine;
		perform pg_temp.cis_service('select public.qorpera_surface_claim_due_automations(16)');
		perform pg_temp.base_assert((pg_temp.cis_automation(v_mine)).status = 'needs_attention'
			and not exists (select 1 from public.qorpera_surface_sessions), '16: and it does not run on anyone''s');
		raise exception 'cis-undo';
	exception when raise_exception then if sqlerrm <> 'cis-undo' then raise; end if;
	end;
	perform pg_temp.base_claims('authenticated', v_owner);
	select item into v from jsonb_array_elements(public.qorpera_list_automations(pg_temp.clp_company())) as item where item ->> 'id' = v_mine::text;
	perform pg_temp.base_claims('service_role');
	perform pg_temp.base_assert(v -> 'claude' = '{"own":false,"state":"ok","resetsAt":null,"ownerName":"Dana"}'::jsonb,
		'17: the app is told who pays for an automation: ' || v::text);
end $$;
rollback to savepoint cis_people;

do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_owner uuid := pg_temp.clp_owner(); v_session uuid; v_plain uuid; v jsonb; v_paid jsonb;
	v_gpt jsonb; v_text text; v_role text; v_function regprocedure;
begin
	insert into public.qorpera_member_default_models(user_id, coding_model, coding_effort) values (v_owner, 'gpt-6.2-sol', 'high');
	v_session := pg_temp.cis_start(v_dana, 'Hero');
	v_plain := pg_temp.cis_start(v_owner, 'Footer');
	v := pg_temp.cis_member(v_owner, format('select public.qorpera_get_surface_workspace(%L)', pg_temp.cis('shop')));
	select item into v from jsonb_path_query(v, '$.** ? (@.claude.state == "ok")') as item limit 1;
	perform pg_temp.base_assert(v ->> 'id' = v_session::text and v -> 'claude'
		= '{"own":false,"state":"ok","resetsAt":null,"ownerName":"Dana"}'::jsonb and v::text not like '%dana@example.test%',
		'17: a teammate sees whose login it is, and no address: ' || coalesce(v::text, 'nothing'));
	perform pg_temp.base_assert(pg_temp.cis_read(v_dana, v_session) = '{"own":true,"state":"ok","resetsAt":null,"ownerName":"Dana"}'::jsonb
		and pg_temp.cis_read(v_owner, v_plain) is null and pg_temp.cis_service(format('select public.qorpera_native_surface_inspect_session(%L, %L)',
			pg_temp.clp_company(), v_session)) #>> '{claude,state}' = 'ok' and not pg_temp.cis_service(format(
			'select public.qorpera_native_surface_inspect_session(%L, %L)', pg_temp.clp_company(), v_plain)) ? 'claude',
		'17: its owner sees that it is theirs, and other sessions say nothing');

	v_paid := pg_temp.cis_post(v_dana, pg_temp.cwf_alice(), 'Before the switch');
	v_gpt := pg_temp.cis_post(v_owner, pg_temp.cwf_carol(), 'On ChatGPT');
	perform pg_temp.cis_flags(false);
	perform pg_temp.base_assert(pg_temp.cis_read(v_dana, v_session) ->> 'state' = 'off', '18: switched off');
	v := pg_temp.cis_enqueue(v_session);
	perform pg_temp.base_assert(v ->> 'reason' = 'claude_unavailable' and (pg_temp.cis_session(v_session)).worker_id is null,
		'18: a session on Claude stops, and no one else pays: ' || v::text);
	perform pg_temp.base_assert(pg_temp.cis_reply(v_dana, v_session, 'Go on') = 'QRC04', '18: nor does a reply move it');
	perform pg_temp.base_assert(pg_temp.cis_binding(pg_temp.cis_start(v_dana, 'Off')) is null
		and pg_temp.cis_binding(pg_temp.cis_start(v_owner, 'Off')) is null, '18: a start is as today');
	foreach v_text in array array['qorpera_native_mission_create', 'qorpera_native_surface_manage_automation',
		'qorpera_native_surface_start_session'] loop
		v := case v_text when 'qorpera_native_mission_create' then '{"p_title":"Off","p_goal":"Off"}'::jsonb
			when 'qorpera_native_surface_manage_automation' then '{"p_action":"create","p_title":"Off","p_prompt":"Off","p_target_surface_slug":"shop"}'
			else jsonb_build_object('p_surface_id', pg_temp.cis('shop'), 'p_prompt', 'Off', 'p_title', 'Off') end;
		perform pg_temp.base_assert(pg_temp.cis_host_error(v_paid, v_text, v) like '55000%' and pg_temp.cis_host_error(v_gpt, v_text, v) = 'ok',
			'18: ' || v_text || ' is as today: ' || pg_temp.cis_host_error(v_paid, v_text, v));
	end loop;
	perform pg_temp.base_assert((select count(*) from public.qorpera_surface_sessions where claude_binding_id is not null) = 1
		and not exists (select 1 from public.qorpera_missions where claude_binding_id is not null)
		and not exists (select 1 from public.qorpera_surface_automations where claude_binding_id is not null), '18: and no login is stored');

	perform pg_temp.base_assert(to_regprocedure('public.qorpera_refuse_claude_interface_work(uuid,uuid,boolean)') is null, '19: the refusal is gone');
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		for v_function in select fn.oid::regprocedure from pg_proc as fn where fn.pronamespace = 'public'::regnamespace and fn.proname in (
			'qorpera_claude_binding_owner', 'qorpera_claude_binding_state', 'qorpera_claude_binding_json', 'qorpera_claude_owner_words',
			'qorpera_claude_binding_for_owner', 'qorpera_member_interface_payer', 'qorpera_interface_run_payer',
			'qorpera_interface_mission_payer_matches', 'qorpera_surface_steer_payer', 'qorpera_surface_claude_coding',
			'qorpera_surface_claude_unavailable', 'qorpera_surface_claude_turns_wait', 'qorpera_surface_repair_payer',
			'qorpera_surface_note_unpaid_repair', 'qorpera_surface_automation_claude_binding', 'qorpera_surface_automation_waits',
			'qorpera_surface_hold_unpaid_repair', 'qorpera_interface_mission_takes_payer',
			'qorpera_surface_repair_held_up', 'qorpera_claude_turn_refused_until', 'qorpera_surface_member_can_pay',
			'qorpera_surface_enqueue_silent_reconciliation') loop
			perform pg_temp.base_assert(not has_function_privilege(v_role, v_function, 'execute'), '19: ' || v_role || ' calls ' || v_function);
		end loop;
		perform pg_temp.base_assert(has_function_privilege(v_role, 'public.qorpera_service_start_surface_session(uuid,uuid,text,text,text,text,
			integer,text,text[],text,boolean,uuid,uuid,uuid,text,text[],uuid,text,text)', 'execute') = (v_role = 'service_role'),
			'19: only the platform starts sessions for others');
	end loop;
end $$;
rollback;

insert into auth.users(id, email) values ('14630000-0000-4000-8000-00000000000a', 'cis-lock@example.test');
insert into public.qorpera_profiles(id, name, created_by_user_id)
values ('14630000-0000-4000-8000-000000000101', 'Note shop', '14630000-0000-4000-8000-00000000000a');
begin;
set local session_replication_role = replica;
insert into public.qorpera_surface_sessions(id, profile_id, surface_id, title, prompt, claude_binding_id)
select id::uuid, '14630000-0000-4000-8000-000000000101', '14630000-0000-4000-8000-000000000301', 'Note', 'Note', extensions.gen_random_uuid()
from unnest(array['14630000-0000-4000-8000-000000000201', '14630000-0000-4000-8000-000000000202']) as listed(id);
insert into public.qorpera_surface_changes(id, profile_id, surface_id, session_id, seq, title)
select ('14630000-0000-4000-8000-00000000040' || place)::uuid, '14630000-0000-4000-8000-000000000101',
	'14630000-0000-4000-8000-000000000301', ('14630000-0000-4000-8000-00000000020' || place)::uuid, 1, 'Note'
from generate_series(1, 2) as listed(place);
commit;
select dblink_connect('cis_note', 'dbname=' || current_database()) \g /dev/null
do $$
declare v_noted uuid[];
begin
	perform dblink_exec('cis_note', 'begin');
	perform * from dblink('cis_note', $q$select id from public.qorpera_surface_sessions
		where id = '14630000-0000-4000-8000-000000000201' for update$q$) as held(id uuid);
	perform set_config('lock_timeout', '2s', true);
	perform public.qorpera_surface_note_unpaid_repair(array['14630000-0000-4000-8000-000000000401',
		'14630000-0000-4000-8000-000000000402']::uuid[]);
	select array_agg(session_id) into v_noted from public.qorpera_surface_session_messages
	where profile_id = '14630000-0000-4000-8000-000000000101';
	perform dblink_exec('cis_note', 'rollback');
	if v_noted is distinct from array['14630000-0000-4000-8000-000000000202'::uuid] then
		raise exception '27: a line passes over a session someone holds and reaches the others: %', v_noted;
	end if;
end $$;
select dblink_disconnect('cis_note') \g /dev/null
begin;
set local session_replication_role = replica;
delete from public.qorpera_surface_session_messages where profile_id = '14630000-0000-4000-8000-000000000101';
delete from public.qorpera_surface_changes where profile_id = '14630000-0000-4000-8000-000000000101';
delete from public.qorpera_surface_sessions where profile_id = '14630000-0000-4000-8000-000000000101';
commit;
delete from public.qorpera_profiles where id = '14630000-0000-4000-8000-000000000101';
delete from auth.users where id = '14630000-0000-4000-8000-00000000000a';
