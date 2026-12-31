-- @fixture 1468_claude_own_key.test.sql until "savepoint key_first;"

create function pg_temp.opm_defs(p_text text) returns table(kind text, name text) language sql as $$
	select 'function', proc.proname::text from pg_proc as proc join pg_namespace as space on space.oid = proc.pronamespace
	where space.nspname = 'public' and proc.prokind in ('f', 'p') and pg_get_functiondef(proc.oid) ilike '%' || p_text || '%'
	union all select 'constraint', conname::text from pg_constraint where pg_get_constraintdef(oid) ilike '%' || p_text || '%'
	union all select 'default', adrelid::regclass::text from pg_attrdef where pg_get_expr(adbin, adrelid) ilike '%' || p_text || '%'
	union all select 'view', view.oid::regclass::text from pg_class as view join pg_namespace as space on space.oid = view.relnamespace
	where view.relkind in ('v', 'm') and space.nspname = 'public' and pg_get_viewdef(view.oid) ilike '%' || p_text || '%'
	union all select 'policy', polname::text from pg_policy
	where concat(pg_get_expr(polqual, polrelid), pg_get_expr(polwithcheck, polrelid)) ilike '%' || p_text || '%'
	union all select 'index', indexname::text from pg_indexes where schemaname = 'public' and indexdef ilike '%' || p_text || '%'
	union all select 'trigger', tgname::text from pg_trigger where not tgisinternal and pg_get_triggerdef(oid) ilike '%' || p_text || '%'
$$;
create function pg_temp.opm_used(p_model text, p_extra jsonb) returns jsonb language sql as $$
	select jsonb_build_array('{"input":0,"cacheRead":0,"write5m":0,"write1h":0,"output":0,"searches":0,"longInput":0,"longCacheRead":0,
		"longWrite5m":0,"longWrite1h":0,"longOutput":0}'::jsonb || jsonb_build_object('model', p_model) || p_extra)
$$;
create function pg_temp.opm_report(p_run jsonb, p_models jsonb) returns jsonb language sql as $$
	select pg_temp.cis_service(format('select public.qorpera_report_claude_key_use(%L, %L)', p_run, jsonb_build_object(
		'schema', 'qorpera.claude-key-use-report/v1', 'claudeLoginId', pg_temp.cis('key'), 'processId', extensions.gen_random_uuid(),
		'part', 'turn', 'costMicrousd', null, 'models', p_models, 'problem', null, 'worked', true)))
$$;
create function pg_temp.opm_spend() returns bigint language sql as $$
	select public.qorpera_claude_key_month_spend(key) from public.qorpera_claude_keys as key where key.login_id = pg_temp.cis('key')::uuid
$$;
create function pg_temp.opm_worker(p_key text) returns public.qorpera_runtime_workers language sql as $$
	select * from public.qorpera_runtime_workers where worker_key = p_key
$$;
create function pg_temp.opm_models(p_key text) returns text language sql as $$
	select concat_ws(' ', worker.claude_model, session.model, wake.payload #>> '{claude,model}', run.model_id, run.claude_model)
	from public.qorpera_runtime_workers as worker left join public.qorpera_coding_sessions as session on session.worker_id = worker.id
	left join public.qorpera_wake_occurrences as wake on wake.id = worker.occurrence_id
	left join public.qorpera_execution_runs as run on run.id = wake.run_id where worker.worker_key = p_key
$$;
create function pg_temp.opm_session(p_run jsonb, p_title text) returns uuid language sql as $$
	select (pg_temp.cis_host(p_run, 'qorpera_native_surface_start_session', jsonb_build_object('p_surface_id', pg_temp.cis('shop'),
		'p_prompt', p_title, 'p_title', p_title)) ->> 'sessionId')::uuid
$$;
create function pg_temp.opm_automation(p_run jsonb, p_title text) returns uuid language plpgsql as $$
declare v_payer jsonb := public.qorpera_interface_run_payer(pg_temp.clp_company(), (p_run ->> 'runId')::uuid, false); v_id uuid;
	v_session uuid := (pg_temp.cwf_run(p_run)).session_id;
begin
	insert into public.qorpera_session_models(session_id, model_id, reasoning_effort, version, updated_by_user_id, updated_at)
	values (v_session, v_payer ->> 'model', v_payer ->> 'effort', 1, (v_payer ->> 'owner')::uuid, now() - interval '1 minute');
	v_id := (pg_temp.cis_host(p_run, 'qorpera_native_surface_manage_automation', jsonb_build_object('p_action', 'create', 'p_title', p_title,
		'p_prompt', 'Check it', 'p_schedule_summary', 'Every day · 09:00')) ->> 'id')::uuid;
	delete from public.qorpera_session_models where session_id = v_session;
	return v_id;
end $$;
create function pg_temp.opm_bundle(p_knows boolean) returns uuid language sql as $$
	insert into public.qorpera_runtime_bundles(bundle_key, version, manifest, sha256)
	select made.bundle_key, made.version, made.manifest, encode(extensions.digest(convert_to(made.manifest::text, 'utf8'), 'sha256'), 'hex')
	from (select bundle.bundle_key, (select max(version) + 1 from public.qorpera_runtime_bundles) as version,
			(bundle.manifest #- '{modelPolicy,claudeOpus}') || case when p_knows then jsonb_build_object('modelPolicy',
				bundle.manifest -> 'modelPolicy' || '{"claudeOpus":"claude-opus-5-6"}') else '{}' end as manifest
		from public.qorpera_active_runtime_bundle as active join public.qorpera_runtime_bundles as bundle on bundle.id = active.runtime_bundle_id
		where active.singleton) as made
	returning id
$$;
create function pg_temp.opm_activate(p_bundle uuid) returns void language sql as $$
	update public.qorpera_active_runtime_bundle set runtime_bundle_id = bundle.id, runtime_bundle_sha256 = bundle.sha256
	from public.qorpera_runtime_bundles as bundle where singleton and bundle.id = p_bundle
$$;
create function pg_temp.opm_refuse(p_run uuid, p_code text) returns void language sql as $$
	update public.qorpera_runner_jobs set status = 'failed', lease_token_sha256 = null, lease_expires_at = null, finished_at = clock_timestamp(),
		last_error = 'Native provider bridge request failed (422) [code=' || p_code || ']'
	where run_id = p_run and status in ('queued', 'leased')
$$;
create function pg_temp.opm_slot(p_routine uuid, p_code text) returns void language plpgsql as $$
declare v_cursor public.qorpera_cloud_routine_schedule_cursors; v_at timestamptz; v jsonb;
begin
	perform pg_temp.base_claims('service_role');
	select due.* into strict v_cursor from public.qorpera_cloud_routine_schedule_cursors as due
	where due.routine_id = p_routine and due.routine_version = (pg_temp.crt_row(p_routine)).current_version;
	v_at := coalesce(v_cursor.last_scheduled_for + interval '5 minutes', clock_timestamp() - interval '2 days');
	v := public.qorpera_enqueue_routine_wake(p_routine, v_cursor.routine_version, extensions.gen_random_uuid(),
		'slot-' || extract(epoch from v_at), v_cursor.trigger_id, v_at, v_cursor.last_scheduled_for, v_at + interval '5 minutes', '{}');
	perform pg_temp.base_materialize();
	perform pg_temp.base_assert((pg_temp.clp_run((v ->> 'occurrence_id')::uuid)).model_id = 'claude-opus-5-6', '9: a routine''s run: ' || v::text);
	perform pg_temp.opm_refuse((pg_temp.clp_run((v ->> 'occurrence_id')::uuid)).id, p_code);
end $$;
create function pg_temp.opm_hire(p_binding jsonb, p_handle text, p_id uuid) returns void language plpgsql as $$
declare v_text text := pg_temp.base_agent_text(p_id, initcap(p_handle)); v_units jsonb; v_review uuid; v_result jsonb;
begin
	v_units := pg_temp.base_hire(p_handle, p_id, initcap(p_handle));
	v_units := jsonb_build_array(jsonb_set(v_units, '{contents,0,file}', pg_temp.c4_stage(p_binding, v_text)));
	v_review := (public.qorpera_record_action_review(p_binding, jsonb_build_object('callId', 'hire-' || p_handle, 'tool', 'hire_agent',
		'effect', 'delegation', 'argumentSha256', md5(p_handle) || md5(p_handle), 'action', jsonb_build_object('title', 'Hire',
			'target', p_handle, 'details', '{}'::jsonb), 'decision', 'allow', 'ruleIds', '[]'::jsonb, 'builtIn', 'none',
		'reason', 'Fixture verdict.', 'proposedRule', null, 'reviewerModel', 'gpt-6-luna')) ->> 'reviewId')::uuid;
	v_review := (public.qorpera_folder_record_review(p_binding, jsonb_build_object('actionReviewId', v_review, 'tool', 'hire_agent',
		'argumentSha256', md5(p_handle) || md5(p_handle), 'units', v_units)) ->> 'reviewId')::uuid;
	v_result := public.qorpera_folder_commit(pg_temp.cwf_environment(), pg_temp.c4_actor(p_binding), 'hire-' || p_handle, v_units, v_review);
	perform pg_temp.cwf_saved(v_result, 'the hire');
	perform pg_temp.base_follow_ups();
end $$;

do $$
declare v_names text; v_case record; v_role text; v_text text;
begin
	select string_agg(kind || ' ' || name, ', ' order by kind, name) into v_names from pg_temp.opm_defs('opus-5-5');
	perform pg_temp.base_assert(v_names = 'constraint qorpera_execution_runs_claude_model_check, constraint qorpera_runtime_workers_claude_model_check, function qorpera_claude_key_prices, function qorpera_claude_model_for',
		'1: 5.5 is left in the price table and in what a run and a worker may have run on: ' || v_names);
	perform pg_temp.base_assert(not exists (select 1 from pg_temp.opm_defs('opus 5.5')), '1: and its name nowhere');
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		perform pg_temp.base_assert(not has_function_privilege(v_role, 'public.qorpera_claude_model_now(text)', 'execute')
			and not has_function_privilege(v_role, 'public.qorpera_claude_worker_model_now()', 'execute')
			and not has_function_privilege(v_role, 'public.qorpera_coding_session_model_now()', 'execute')
			and not has_function_privilege(v_role, 'public.qorpera_surface_session_model_now()', 'execute')
			and not has_function_privilege(v_role, 'public.qorpera_claude_model_for(text,uuid)', 'execute')
			and not has_function_privilege(v_role, 'public.qorpera_bundle_knows_opus_5_6(uuid)', 'execute')
			and not has_function_privilege(v_role, 'public.qorpera_run_provider_refusal(uuid)', 'execute')
			and not has_function_privilege(v_role, 'public.qorpera_routine_refusal(public.qorpera_cloud_routines)', 'execute'), '1: closed to ' || v_role);
	end loop;
	perform pg_temp.base_assert(public.qorpera_claude_model_for(null, null) is null
		and public.qorpera_claude_model_for('gpt-6.2-sol', null) = 'gpt-6.2-sol', '1: no model stays none, and another its own');
	for v_text, v_role in select * from (values ('"claude-opus-5-6"', 'ok'), ('"claude-opus-5-5"', '42501'), ('true', '42501'), ('null', '42501')) as listed loop
		insert into public.qorpera_runtime_bundles(bundle_key, version, manifest, sha256)
		select 'test-1470-' || md5(v_text), 1, made.manifest, encode(extensions.digest(convert_to(made.manifest::text, 'utf8'), 'sha256'), 'hex')
		from (select jsonb_set(bundle.manifest, '{modelPolicy,claudeOpus}', v_text::jsonb) as manifest from public.qorpera_active_runtime_bundle as active
			join public.qorpera_runtime_bundles as bundle on bundle.id = active.runtime_bundle_id where active.singleton) as made;
		for v_names in select unnest(array['qorpera_execution_runtime_manifest', 'qorpera_execution_runtime_manifest_head']) loop
			perform pg_temp.base_assert(left(pg_temp.cis_error(format('select %s(jsonb_populate_record(null::public.qorpera_execution_runs,
				jsonb_build_object(''runtime_bundle_id'', id, ''runtime_bundle_sha256'', sha256))) from public.qorpera_runtime_bundles where bundle_key = %L',
				'public.' || v_names, 'test-1470-' || md5(v_text))), 5) = v_role, '1: ' || v_names || ' and a bundle that names ' || v_text);
		end loop;
	end loop;
	for v_case in select * from (values
		('{"input":1000000}', 4000000), ('{"write5m":1000000}', 5000000), ('{"write1h":1000000}', 8000000), ('{"cacheRead":1000000}', 200000),
		('{"output":1000000}', 20000000), ('{"input":3,"cacheRead":100000,"write5m":1001,"write1h":11,"output":777}', 40645),
		('{"cacheRead":1}', 1), ('{"longInput":1000000}', 4000000), ('{"searches":1}', 10000)) as listed(used, cost) loop
		foreach v_text in array array['claude-opus-5-6', 'claude-opus-5-6[1m]', 'claude-opus-5-5'] loop
			perform pg_temp.base_assert(public.qorpera_claude_key_cost(public.qorpera_claude_key_totals('{}',
				pg_temp.opm_used(v_text, v_case.used::jsonb))) = v_case.cost, '2: ' || v_text || ' costs ' || v_case.cost || ' for ' || v_case.used);
		end loop;
	end loop;
end $$;

-- WHY: this puts back the definitions from before 20260930998000, so that the migration runs on rows its forerunner made.
do $$
declare v record;
begin
	for v in select proc.oid::regprocedure as target, pg_get_functiondef(proc.oid) as definition from pg_proc as proc
		join pg_namespace as space on space.oid = proc.pronamespace where space.nspname = 'public' and proc.prokind = 'f'
			and proc.proname not in ('qorpera_claude_key_prices', 'qorpera_claude_model_for', 'qorpera_claude_model_now', 'qorpera_claude_worker_model_now',
				'qorpera_coding_session_model_now', 'qorpera_surface_session_model_now', 'qorpera_bundle_knows_opus_5_6',
				'qorpera_execution_runtime_manifest', 'qorpera_execution_runtime_manifest_head')
			and (proc.prosrc like '%claude-opus-5-6%' or proc.prosrc like '%qorpera_claude_model_%') loop
		execute regexp_replace(regexp_replace(replace(v.definition, 'claude-opus-5-6', 'claude-opus-5-5'),
			'public\.qorpera_claude_model_now\(((?:[^()]|\([^()]*\))*)\)', '\1', 'g'),
			'public\.qorpera_claude_model_for\(((?:[^()]|\([^()]*\))+), [a-z_.]+\)', '\1', 'g');
	end loop;
	drop trigger qorpera_claude_worker_model_now on public.qorpera_runtime_workers;
	drop trigger qorpera_coding_session_model_now on public.qorpera_coding_sessions;
	drop trigger qorpera_surface_session_model_now on public.qorpera_surface_sessions;
	drop function public.qorpera_surface_session_model_now();
	drop function public.qorpera_claude_worker_model_now();
	drop function public.qorpera_coding_session_model_now();
	drop function public.qorpera_claude_model_now(text);
	drop function public.qorpera_claude_model_for(text, uuid);
	drop function public.qorpera_bundle_knows_opus_5_6(uuid);
	for v in select conrelid::regclass as target, conname as name, pg_get_constraintdef(oid) as definition from pg_constraint
		where pg_get_constraintdef(oid) like '%claude-opus-5-6%' loop
		execute format('alter table %s drop constraint %I, add constraint %I %s', v.target, v.name, v.name,
			replace(replace(v.definition, '''claude-opus-5-5''::text', '''claude-fable-5-2''::text'), 'claude-opus-5-6', 'claude-opus-5-5'));
	end loop;
	perform pg_temp.base_assert((select string_agg(name, ' ' order by name) from pg_temp.opm_defs('opus-5-6'))
		= 'qorpera_claude_key_prices qorpera_execution_runtime_manifest qorpera_execution_runtime_manifest_head', '3: only the price table knew 5.6 before');
end $$;

select pg_temp.key_switch(true, true) \g /dev/null
select pg_temp.cis_keep('new_bundle', pg_temp.opm_bundle(true)::text) \g /dev/null
select pg_temp.opm_activate(pg_temp.opm_bundle(false)) \g /dev/null
do $$
declare v_owner constant uuid := pg_temp.clp_owner(); v_talk jsonb; v jsonb; v_run jsonb;
begin
	insert into public.qorpera_claude_member_parallel_caps(member_user_id, cap) values (v_owner, 12)
	on conflict (member_user_id) do update set cap = excluded.cap;
	perform pg_temp.cis_default(v_owner, 'claude-opus-5-5', 'claude-opus-5-5', 'high');
	perform pg_temp.cis_keep('key', pg_temp.key_save(pg_temp.key_kim(), 5000, true)::text);
	perform pg_temp.cis_default(pg_temp.key_kim(), 'claude-opus-5-5');
	v_run := pg_temp.cis_post(pg_temp.key_kim(), pg_temp.cwf_carol(), 'Work on my key');
	perform pg_temp.key_open(v_run);
	perform pg_temp.cis_keep('kim', v_run::text);
	perform pg_temp.opm_report(v_run, pg_temp.opm_used('claude-opus-5-5', '{"input":100000}'));
	perform pg_temp.base_assert(pg_temp.opm_spend() = 400000, '3: a call on 5.5 is booked');

	v_talk := pg_temp.cwf_post(pg_temp.cwf_alice(), 'Start on 5.5');
	perform pg_temp.cis_keep('talk', v_talk::text);
	v := pg_temp.key_helper(v_talk, 'opus-works', 'in-house', 'claude-code');
	perform pg_temp.base_assert(v ->> 'claude_model' = 'claude-opus-5-5', '3: a worker starts: ' || v::text);
	perform pg_temp.c4_drain();
	perform pg_temp.cis_keep('works', pg_temp.cwf_go(pg_temp.cwf_worker_wake((pg_temp.opm_worker('opus-works')).id))::text);
	perform pg_temp.key_helper(v_talk, 'opus-was', 'in-house', 'claude-code');
	perform pg_temp.c4_drain();
	v_run := pg_temp.cwf_go(pg_temp.cwf_worker_wake((pg_temp.opm_worker('opus-was')).id));
	perform pg_temp.cwf_end(v_run);
	perform pg_temp.c4_drain();
	perform pg_temp.key_helper(v_talk, 'opus-coded', 'coding', 'claude-code');
	perform pg_temp.cwf_coding_done(pg_temp.cwf_coding_turn((pg_temp.opm_worker('opus-coded')).id), (pg_temp.opm_worker('opus-coded')).id);
	v := to_jsonb(pg_temp.opm_session(v_talk, 'Finished on 5.5'));
	perform pg_temp.cis_keep('finished', v #>> '{}');
	perform pg_temp.cis_done(pg_temp.cis_turn((v #>> '{}')::uuid), '7');
	perform pg_temp.base_assert((pg_temp.opm_worker('opus-was')).state = 'failed' and (pg_temp.opm_worker('opus-coded')).state <> 'active'
		and (pg_temp.cis_session((v #>> '{}')::uuid)).state not in ('queued', 'running'), '3: work that ended on 5.5: '
			|| concat_ws(' ', (pg_temp.opm_worker('opus-was')).state, (pg_temp.opm_worker('opus-coded')).state, (pg_temp.cis_session((v #>> '{}')::uuid)).state));

	perform pg_temp.key_helper(v_talk, 'opus-codes', 'coding', 'claude-code');
	perform pg_temp.cis_keep('codes', pg_temp.cwf_coding_turn((pg_temp.opm_worker('opus-codes')).id)::text);
	v := to_jsonb(pg_temp.opm_session(v_talk, 'Works on 5.5'));
	perform pg_temp.cis_keep('open', v #>> '{}');
	perform pg_temp.cis_turn((v #>> '{}')::uuid);
	perform pg_temp.base_assert((select worker.claude_model from public.qorpera_runtime_workers as worker
		where worker.id = (pg_temp.cis_session((v #>> '{}')::uuid)).worker_id) = 'claude-opus-5-5', '3: an Interface session at work');
	perform pg_temp.key_helper(v_talk, 'opus-code-waits', 'coding', 'claude-code');
	perform pg_temp.cis_keep('session', pg_temp.opm_session(v_talk, 'Made on 5.5')::text);
	perform pg_temp.cis_keep('auto', pg_temp.opm_automation(v_talk, 'Made on 5.5')::text);
	perform pg_temp.cis_host(v_talk, 'qorpera_native_mission_create', '{"p_title":"Made on 5.5","p_goal":"Build it"}');
	perform pg_temp.clp_pick(pg_temp.clp_bob(), 'claude-opus-5-5');
	perform pg_temp.base_assert(pg_temp.clp_post(pg_temp.clp_bob(), 'Waits on 5.5') = 'ok', '3: a message waits');
	perform pg_temp.cis_keep('message', (pg_temp.clp_newest(pg_temp.clp_bob())).id::text);
	perform pg_temp.key_helper(v_talk, 'opus-waits', 'in-house', 'claude-code');
	perform pg_temp.key_helper(v_talk, 'opus-plain');
	perform pg_temp.c4_drain();

	perform pg_temp.base_assert((pg_temp.cwf_run(v_talk)).model_id = 'claude-opus-5-5'
		and pg_temp.opm_models('opus-works') = 'claude-opus-5-5 claude-opus-5-5 claude-opus-5-5 claude-opus-5-5'
		and pg_temp.opm_models('opus-codes') = 'claude-opus-5-5 claude-opus-5-5 claude-opus-5-5 claude-opus-5-5 claude-opus-5-5'
		and pg_temp.opm_models('opus-code-waits') = 'claude-opus-5-5 claude-opus-5-5'
		and pg_temp.opm_models('opus-waits') = 'claude-opus-5-5 claude-opus-5-5', '3: work on 5.5 of each kind: ' || concat_ws(' | ',
			pg_temp.opm_models('opus-works'), pg_temp.opm_models('opus-codes'), pg_temp.opm_models('opus-code-waits'), pg_temp.opm_models('opus-waits')));
	perform pg_temp.base_assert((pg_temp.cis_session(pg_temp.cis('session')::uuid)).claude_model = 'claude-opus-5-5'
		and (pg_temp.cis_automation(pg_temp.cis('auto')::uuid)).claude_model = 'claude-opus-5-5'
		and (select claude_model from public.qorpera_missions where title = 'Made on 5.5') = 'claude-opus-5-5', '3: and choices');
	insert into public.qorpera_staff_provider_models(profile_id, staff_agent_id, provider, model_id, configured_by_user_id)
	values (pg_temp.clp_company(), pg_temp.cwf_carol(), 'anthropic', 'claude-opus-5-5', v_owner);
end $$;
create temporary table opm_before as select
	(select jsonb_object_agg(run.id, to_jsonb(run)) from public.qorpera_execution_runs as run) as runs,
	(select jsonb_object_agg(spend.model_key, spend.value) from (select row_number() over ()::text as model_key, to_jsonb(item) as value
		from public.qorpera_claude_key_spend as item) as spend) as spend,
	(select version from public.qorpera_member_default_models where user_id = pg_temp.clp_owner()) as defaults,
	(select version from public.qorpera_session_models where session_id = pg_temp.clp_session(pg_temp.clp_bob())) as conversation;

set constraints all immediate;
set constraints all deferred;
\set opus_models `sed '/^alter table public.qorpera_cloud_routines$/,$d' /qorpera/migrations/20260930998000_claude_opus_5_6.sql`
:opus_models

do $$
declare v_names text; v_left text;
begin
	select string_agg(kind || ' ' || name, ', ' order by kind, name) into v_names from pg_temp.opm_defs('opus-5-5');
	perform pg_temp.base_assert(v_names = 'constraint qorpera_execution_runs_claude_model_check, constraint qorpera_runtime_workers_claude_model_check, function qorpera_claude_key_prices, function qorpera_claude_model_for',
		'4: the migration changes each definition: ' || v_names);
	select string_agg(held.place, ', ') into v_left from (
		select 'defaults' as place from public.qorpera_member_default_models where 'claude-opus-5-5' in (conversation_model, coding_model)
		union all select 'conversation' from public.qorpera_session_models where model_id = 'claude-opus-5-5'
		union all select 'session' from public.qorpera_surface_sessions where claude_model = 'claude-opus-5-5' and state = 'queued'
		union all select 'automation' from public.qorpera_surface_automations where claude_model = 'claude-opus-5-5'
		union all select 'mission' from public.qorpera_missions where claude_model = 'claude-opus-5-5'
		union all select 'staff' from public.qorpera_staff_provider_models where model_id = 'claude-opus-5-5') as held;
	perform pg_temp.base_assert(v_left is null, '4: no choice stays on 5.5: ' || v_left);
	perform pg_temp.base_assert((select conversation_model = 'claude-opus-5-6' and coding_model = 'claude-opus-5-6' and coding_effort = 'high'
			and version = (select defaults + 1 from pg_temp.opm_before) from public.qorpera_member_default_models where user_id = pg_temp.clp_owner())
		and (select model_id = 'claude-opus-5-6' and claude_engine and version = (select conversation + 1 from pg_temp.opm_before)
			from public.qorpera_session_models where session_id = pg_temp.clp_session(pg_temp.clp_bob()))
		and (pg_temp.cis_session(pg_temp.cis('session')::uuid)).claude_model = 'claude-opus-5-6'
		and (pg_temp.cis_automation(pg_temp.cis('auto')::uuid)).claude_model = 'claude-opus-5-6'
		and (select claude_model from public.qorpera_missions where title = 'Made on 5.5') = 'claude-opus-5-6'
		and (select model_id = 'claude-opus-5-6' and version = 2 from public.qorpera_staff_provider_models
			where staff_agent_id = pg_temp.cwf_carol() and provider = 'anthropic'), '4: each is on 5.6');
	perform pg_temp.base_assert(pg_temp.opm_models('opus-works') = 'claude-opus-5-5 claude-opus-5-5 claude-opus-5-5 claude-opus-5-5'
		and pg_temp.opm_models('opus-codes') = 'claude-opus-5-5 claude-opus-5-5 claude-opus-5-5 claude-opus-5-5 claude-opus-5-5'
		and (pg_temp.cis_session(pg_temp.cis('open')::uuid)).claude_model = 'claude-opus-5-5'
		and (select runs from pg_temp.opm_before) = (select jsonb_object_agg(run.id, to_jsonb(run)) from public.qorpera_execution_runs as run)
		and (select spend from pg_temp.opm_before) = (select jsonb_object_agg(spend.model_key, spend.value) from (
			select row_number() over ()::text as model_key, to_jsonb(item) as value from public.qorpera_claude_key_spend as item) as spend),
		'5: work under way and what was spent stay as they are');
	perform pg_temp.base_assert(pg_temp.opm_models('opus-was') = 'claude-opus-5-5 claude-opus-5-5 claude-opus-5-5 claude-opus-5-5'
		and pg_temp.opm_models('opus-coded') = 'claude-opus-5-5 claude-opus-5-5 claude-opus-5-5 claude-opus-5-5 claude-opus-5-5'
		and (pg_temp.cis_session(pg_temp.cis('finished')::uuid)).claude_model = 'claude-opus-5-5', '5: and so does what ended: '
			|| concat_ws(' | ', pg_temp.opm_models('opus-was'), pg_temp.opm_models('opus-coded'), (pg_temp.cis_session(pg_temp.cis('finished')::uuid)).claude_model));
end $$;
select pg_temp.opm_activate(pg_temp.cis('new_bundle')::uuid) \g /dev/null
savepoint opm_moved;

do $$
declare v_wake uuid;
begin
	perform pg_temp.base_materialize();
	foreach v_wake in array array[pg_temp.cis('message')::uuid, (pg_temp.opm_worker('opus-waits')).occurrence_id,
		(pg_temp.opm_worker('opus-plain')).occurrence_id] loop
		perform pg_temp.base_assert(pg_temp.cwf_on_claude(jsonb_build_object('runId', (pg_temp.clp_run(v_wake)).id), 'claude-opus-5-6',
			case when v_wake = (pg_temp.opm_worker('opus-plain')).occurrence_id
				then (pg_temp.cwf_run(pg_temp.cis('talk')::jsonb)).claude_effort else 'high' end),
			'6: a message, a worker and a helper that waited run on 5.6: ' || coalesce(to_jsonb(pg_temp.clp_run(v_wake))::text, 'none'));
	end loop;
end $$;
rollback to savepoint opm_moved;
update public.qorpera_wake_occurrences set status = 'cancelled', finished_at = clock_timestamp() where status = 'queued';
savepoint opm_quiet;

do $$
declare v_talk jsonb := pg_temp.cis('talk')::jsonb; v_kim jsonb := pg_temp.cis('kim')::jsonb; v_codes jsonb := pg_temp.cis('codes')::jsonb;
	v_works jsonb := pg_temp.cis('works')::jsonb; v jsonb; v_id uuid; v_run jsonb;
begin
	perform pg_temp.opm_report(v_kim, pg_temp.opm_used('claude-opus-5-5', '{"output":10000}'));
	perform pg_temp.base_assert(pg_temp.opm_spend() = 600000, '5: a run on 5.5 keeps booking at its price: ' || pg_temp.opm_spend());
	perform pg_temp.cwf_end(v_kim);
	v_run := pg_temp.cis_post(pg_temp.key_kim(), pg_temp.cwf_carol(), 'And again');
	perform pg_temp.base_assert((pg_temp.cwf_run(v_run)).model_id = 'claude-opus-5-6', '6: the next answer is on 5.6');
	perform pg_temp.key_open(v_run);
	perform pg_temp.opm_report(v_run, pg_temp.opm_used('claude-opus-5-6', '{"input":3,"cacheRead":100000,"write5m":1001,"write1h":11,"output":777}'));
	perform pg_temp.base_assert(pg_temp.opm_spend() = 640645, '2: and booked to the microdollar: ' || pg_temp.opm_spend());

	perform pg_temp.base_assert(public.qorpera_describe_company_run_context(v_works) #>> '{claude,model}' = 'claude-opus-5-5'
		and public.qorpera_authorize_coding_turn(v_codes) #>> '{coding,claude,model}' = 'claude-opus-5-5'
		and pg_temp.key_open(v_codes) ->> 'claudeLoginId' = pg_temp.cwf_one()::text, '5: work under way is let go on');
	perform pg_temp.cwf_coding_done(v_codes, (pg_temp.opm_worker('opus-codes')).id);
	perform pg_temp.cwf_end(v_works);
	perform pg_temp.c4_drain();
	perform pg_temp.base_assert((pg_temp.opm_worker('opus-works')).state = 'failed'
		and pg_temp.opm_models('opus-works') = 'claude-opus-5-5 claude-opus-5-5 claude-opus-5-5 claude-opus-5-5'
		and pg_temp.opm_models('opus-codes') = 'claude-opus-5-5 claude-opus-5-5 claude-opus-5-5 claude-opus-5-5 claude-opus-5-5',
		'5: and ends as 5.5: ' || pg_temp.opm_models('opus-works') || ' | ' || pg_temp.opm_models('opus-codes'));

	v := pg_temp.key_helper(v_talk, 'opus-next', 'in-house', 'claude-code');
	perform pg_temp.base_assert(v ->> 'claude_model' = 'claude-opus-5-6', '6: what a run on 5.5 starts now is on 5.6: ' || v::text);
	v_id := pg_temp.opm_session(v_talk, 'Next session');
	perform pg_temp.base_assert((pg_temp.cis_session(v_id)).claude_model = 'claude-opus-5-6', '6: an Interface session');
	v_id := pg_temp.opm_automation(v_talk, 'Next automation');
	perform pg_temp.base_assert((pg_temp.cis_automation(v_id)).claude_model = 'claude-opus-5-6', '6: an automation');
	perform pg_temp.cis_host(v_talk, 'qorpera_native_mission_create', '{"p_title":"Next mission","p_goal":"Build it"}');
	perform pg_temp.base_assert((select claude_model from public.qorpera_missions where title = 'Next mission') = 'claude-opus-5-6', '6: a mission');
end $$;
rollback to savepoint opm_quiet;
do $$
declare v_talk jsonb := pg_temp.cis('talk')::jsonb; v_wake uuid := (pg_temp.opm_worker('opus-plain')).occurrence_id; v jsonb; v_changes uuid[];
	v_id uuid := extensions.gen_random_uuid();
begin
	set local session_replication_role = replica;
	update public.qorpera_wake_occurrences set source_kind = 'worker-completion', origin_run_id = (v_talk ->> 'runId')::uuid where id = v_wake;
	set local session_replication_role = origin;
	v := public.qorpera_resolve_run_claude_choice(jsonb_populate_record(null::public.qorpera_execution_runs, jsonb_build_object(
		'source_kind', 'wake', 'source_id', v_wake, 'profile_id', pg_temp.clp_company(), 'environment_id', pg_temp.cwf_environment(),
		'staff_agent_id', pg_temp.cwf_alice())), '{"modelPolicy":{"claudeChoice":"thread"}}');
	perform pg_temp.base_assert(v ->> 'model' = 'claude-opus-5-6', '6: a pick carried on from a run on 5.5: ' || coalesce(v::text, 'none'));

	v_changes := array[pg_temp.cis_change(pg_temp.cis('open')::uuid, 'One', '2', 'src/a.ts', true),
		pg_temp.cis_change(pg_temp.cis('session')::uuid, 'Two', '3', 'src/a.ts', true)];
	update public.qorpera_surface_changes set created_at = created_at + interval '1 second' where id = v_changes[1];
	perform public.qorpera_surface_enqueue_silent_reconciliation(pg_temp.cis('shop')::uuid, v_changes, array['src/a.ts'], null, true);
	perform pg_temp.base_assert((select session.claude_binding_id is not null and session.claude_model = 'claude-opus-5-6'
		from public.qorpera_surface_sessions as session join public.qorpera_surface_reconciliations as repair on repair.session_id = session.id),
		'6: a repair of what a session on 5.5 made');

	perform pg_temp.opm_hire(v_talk, 'opal', v_id);
	perform pg_temp.base_assert((select model.model_id from public.qorpera_session_models as model where model.session_id = pg_temp.clp_session(v_id))
		= 'claude-opus-5-6', '6: an agent hired from a run on 5.5');
end $$;
rollback to savepoint opm_quiet;
do $$
declare v_talk jsonb := pg_temp.cis('talk')::jsonb; v_codes jsonb := pg_temp.cis('codes')::jsonb; v_id uuid := (pg_temp.opm_worker('opus-codes')).id;
	v_run jsonb; v jsonb;
begin
	v_run := pg_temp.cwf_coding_turn((pg_temp.opm_worker('opus-code-waits')).id);
	perform pg_temp.base_assert(v_run ->> 'model' = 'claude-opus-5-6', '6: coding that waited runs on 5.6');
	perform pg_temp.cwf_coding_done(v_codes, v_id);
	v := pg_temp.c4_followup(v_talk, 'opus-codes-more', 'QorperaOS/agents/alice/todos/onboarding/opus-codes', 'One more thing.');
	perform pg_temp.base_assert(pg_temp.cwf_problem(v) is null, '6: a coding session begun on 5.5 goes on: ' || v::text);
	v_run := pg_temp.cwf_coding_turn(v_id);
	perform pg_temp.base_assert(v_run ->> 'model' = 'claude-opus-5-6'
		and pg_temp.opm_models('opus-codes') = 'claude-opus-5-6 claude-opus-5-6 claude-opus-5-6 claude-opus-5-6 claude-opus-5-6',
		'6: on 5.6: ' || pg_temp.opm_models('opus-codes'));
end $$;
rollback to savepoint opm_quiet;
do $$
declare v jsonb; v_turn jsonb; v_wake uuid; v_auto uuid := pg_temp.cis('auto')::uuid; v_routine uuid; v_owner constant uuid := pg_temp.clp_owner();
begin
	update public.qorpera_member_default_models set coding_model = null where user_id = v_owner;
	update public.qorpera_coding_sessions set phase = 'cancelled' where worker_id = (pg_temp.opm_worker('opus-code-waits')).id;
	v_turn := pg_temp.cis_turn(pg_temp.cis('session')::uuid);
	perform pg_temp.base_assert(v_turn ->> 'model' = 'claude-opus-5-6', '6: an Interface session made on 5.5 runs on 5.6');
	perform pg_temp.base_assert(pg_temp.cis_reply(v_owner, pg_temp.cis('finished')::uuid, 'One more thing') = 'ok'
		and (pg_temp.cis_session(pg_temp.cis('finished')::uuid)).claude_model = 'claude-opus-5-6', '6: a reply moves one that ended');
	v_turn := pg_temp.cis_turn(pg_temp.cis('finished')::uuid);
	perform pg_temp.base_assert(v_turn ->> 'model' = 'claude-opus-5-6', '6: whose next turn is on 5.6');
	if not (pg_temp.cis_automation(v_auto)).enabled then
		perform pg_temp.cis_member(v_owner, format('select public.qorpera_toggle_automation(%L, true)', v_auto));
	end if;
	v := pg_temp.cis_service(format('select public.qorpera_surface_trigger_automation(%L)', v_auto));
	perform pg_temp.base_assert(v ->> 'wakeId' is not null, '6: an automation starts: ' || v::text);
	v_wake := (v ->> 'wakeId')::uuid;
	perform pg_temp.base_materialize();
	perform pg_temp.base_assert((pg_temp.clp_run(v_wake)).model_id = 'claude-opus-5-6', '6: so does an automation');
	v_routine := pg_temp.crt_new(pg_temp.c4_actor(pg_temp.cis('talk')::jsonb), 'opus-routine', jsonb_build_object('timezone', 'UTC', 'trigger',
		jsonb_build_object('when', 'once', 'at', to_char((clock_timestamp() + interval '2 hours') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))));
	perform pg_temp.base_assert(pg_temp.crt_login(v_routine) = pg_temp.cwf_one(), '6: a new routine is on Claude');
	perform pg_temp.base_claims('service_role');
	v := public.qorpera_folder_restore_dynamic_routine_run(v_routine, (pg_temp.crt_row(v_routine)).current_version);
	set local session_replication_role = replica;
	update public.qorpera_wake_occurrences set not_before = clock_timestamp() - interval '1 minute' where routine_id = v_routine;
	set local session_replication_role = origin;
	perform pg_temp.base_materialize();
	select id into v_wake from public.qorpera_wake_occurrences where routine_id = v_routine;
	perform pg_temp.base_assert((pg_temp.clp_run(v_wake)).model_id = 'claude-opus-5-6', '6: and on 5.6: ' || v::text);
end $$;
rollback to savepoint opm_quiet;
do $$
declare v_owner constant uuid := pg_temp.clp_owner(); v jsonb; v_text text; v_talk jsonb := pg_temp.cis('talk')::jsonb;
begin
	v_text := pg_temp.cis_error(format('select pg_temp.clp_pick(%L, ''claude-opus-5-5'')', pg_temp.cwf_carol()));
	perform pg_temp.base_assert(v_text like '22023%', '7: a conversation refuses 5.5: ' || v_text);
	foreach v_text in array array['''claude-opus-5-5'', null, null, null', 'null, null, ''claude-opus-5-5'', null'] loop
		v_text := pg_temp.cis_member_error(v_owner, format('select public.qorpera_set_member_default_models(%L, %s, 9)', pg_temp.clp_company(), v_text));
		perform pg_temp.base_assert(v_text like '22023%', '7: a default refuses 5.5: ' || v_text);
	end loop;
	foreach v_text in array array[
		format('update public.qorpera_member_default_models set conversation_model = ''claude-opus-5-5'' where user_id = %L', v_owner),
		format('update public.qorpera_member_default_models set coding_model = ''claude-opus-5-5'' where user_id = %L', v_owner),
		format('update public.qorpera_session_models set model_id = ''claude-opus-5-5'' where session_id = %L', pg_temp.clp_session(pg_temp.clp_bob()))] loop
		perform pg_temp.base_assert(pg_temp.clp_state(v_text) = '23514', '7: so does the table: ' || v_text);
	end loop;
	v := pg_temp.cwf_menu(pg_temp.clp_bob());
	perform pg_temp.base_assert(v::text like '%claude-opus-5-6%' and v::text not like '%opus-5-5%' and v ->> 'model_id' = 'claude-opus-5-6',
		'7: the conversation menu: ' || v::text);
	v := pg_temp.cis_member(v_owner, format('select public.qorpera_get_member_default_models(%L)', pg_temp.clp_company()));
	perform pg_temp.base_assert(v -> 'conversationModels' ? 'claude-opus-5-6' and v -> 'codingModels' ? 'claude-opus-5-6' and v::text not like '%opus-5-5%',
		'7: and the defaults menu: ' || v::text);
	delete from public.qorpera_member_default_models where user_id = v_owner;
	perform pg_temp.base_assert(public.qorpera_member_coding_default(pg_temp.clp_company(), v_owner) ->> 'model' = 'claude-opus-5-6',
		'7: coding with no choice is on 5.6');
	v := pg_temp.key_helper(v_talk, 'opus-fresh', 'coding', 'claude-code');
	perform pg_temp.base_assert(pg_temp.opm_models('opus-fresh') = 'claude-opus-5-6 claude-opus-5-6', '7: a new coding session: ' || v::text);
end $$;
rollback to savepoint opm_quiet;
do $$
declare v_works jsonb := pg_temp.cis('works')::jsonb; v_worker public.qorpera_runtime_workers; v jsonb; v_code text; v_said text;
begin
	perform pg_temp.opm_refuse((v_works ->> 'runId')::uuid, 'CLAUDE_MODEL_NOT_ALLOWED');
	perform pg_temp.c4_drain();
	v_worker := pg_temp.opm_worker('opus-works');
	perform pg_temp.base_assert(v_worker.state = 'failed' and v_worker.result ->> 'reason' = 'model_not_allowed'
		and v_worker.result ->> 'summary' like '%Claude organisation does not allow this model%admin%', '8: a worker says why: ' || v_worker.result::text);

	v_worker := pg_temp.opm_worker('opus-codes');
	foreach v_code in array array['CODING_CLAUDE_MODEL_NOT_ALLOWED', 'CODING_CLAUDE_KEY_NO_ACCESS', 'CODING_CLAUDE_ORGANISATION_SETTINGS',
		'CODING_CLAUDE_DECLINED'] loop
		v := public.qorpera_coding_turn_failure(v_worker, 'The coding turn did not finish: refused [code=' || v_code || ']');
		v_said := case v_code when 'CODING_CLAUDE_MODEL_NOT_ALLOWED' then '%Claude organisation does not allow this model%admin%new sign-in does not help%'
			when 'CODING_CLAUDE_DECLINED' then '%safety rules stopped%word the task differently or choose another model%files the turn wrote stay%'
			when 'CODING_CLAUDE_KEY_NO_ACCESS' then '%API key has no access to this model%admin%' else '%settings%Anthropic organisation%admin%' end;
		perform pg_temp.base_assert(v ->> 'reason' = v_code and v ->> 'summary' like v_said and v ->> 'summary' not like '%Qorpera''s side%'
			and v ->> 'summary' not like '%follow-up%', '8: a coding session says why: ' || v::text);
	end loop;
end $$;
rollback to savepoint opm_quiet;
do $$
declare v_owner constant uuid := pg_temp.clp_owner(); v_routine uuid; v_row public.qorpera_cloud_routines; v jsonb; v_case record; v_subject jsonb;
begin
	for v_case in select * from (values ('CLAUDE_MODEL_NOT_ALLOWED', 'model_not_allowed', 'CLAUDE_KEY_NO_ACCESS'),
		('CLAUDE_KEY_NO_ACCESS', 'key_no_access', 'CLAUDE_MODEL_NOT_ALLOWED'),
		('CLAUDE_ORGANISATION_SETTINGS', 'organisation_settings', 'CLAUDE_MODEL_NOT_ALLOWED')) as listed(code, refusal, earlier) loop
		begin
			v_routine := pg_temp.crt_new(pg_temp.c4_actor(pg_temp.cis('talk')::jsonb), 'opus-refused');
			perform pg_temp.opm_slot(v_routine, v_case.earlier);
			perform pg_temp.opm_slot(v_routine, v_case.earlier);
			v_row := pg_temp.crt_row(v_routine);
			perform pg_temp.base_assert(v_row.status = 'active' and v_row.provider_refusals = 2
				and pg_temp.crt_read(v_owner, v_routine) -> 'refusal' = 'null', '9: two refusals count and pause nothing: ' || to_jsonb(v_row)::text);
			update public.qorpera_cloud_routines set provider_refused_since = clock_timestamp() - interval '25 hours' where id = v_routine;
			perform pg_temp.opm_slot(v_routine, v_case.code);
			v_row := pg_temp.crt_row(v_routine);
			select subject into v_subject from public.qorpera_member_notifications
			where user_id = v_owner and dedupe_key = 'routine:' || v_routine and acknowledged_at is null;
			v := pg_temp.cis_member(v_owner, format('select public.qorpera_list_cloud_routines(%L)', pg_temp.cwf_environment()));
			perform pg_temp.base_assert(v_row.status = 'paused' and v_row.pause_reason = 'provider_refused'
				and v_subject @> jsonb_build_object('refused', true, 'refusal', v_case.refusal)
				and pg_temp.crt_read(v_owner, v_routine) ->> 'refusal' = v_case.refusal
				and public.qorpera_agent_routine_view(v_row) ->> 'refusal' = v_case.refusal
				and (select item ->> 'refusal' from jsonb_array_elements(v) as item where item ->> 'routine_id' = v_routine::text) = v_case.refusal,
				'9: the third over a day pauses it, and all say why: ' || to_jsonb(v_row)::text || ' ' || coalesce(v_subject::text, 'no notice'));
			perform pg_temp.opm_activate(pg_temp.opm_bundle(false));
			perform pg_temp.base_assert(not public.qorpera_agent_routine_view(v_row) ? 'refusal'
				and pg_temp.crt_read(v_owner, v_routine) ->> 'refusal' = v_case.refusal, '9: after a rollback the agent''s view leaves it out');
			perform pg_temp.opm_activate(pg_temp.cis('new_bundle')::uuid);
			update public.qorpera_cloud_routines set status = 'active', pause_reason = null where id = v_routine;
			v_row := pg_temp.crt_row(v_routine);
			perform pg_temp.base_assert(v_row.provider_refusals = 0 and v_row.provider_refusal is null
				and not public.qorpera_agent_routine_view(v_row) ? 'refusal', '9: switched on, it starts from nothing');
			raise exception 'opm-undo';
		exception when raise_exception then if sqlerrm <> 'opm-undo' then raise; end if;
		end;
	end loop;
end $$;
rollback to savepoint opm_quiet;
do $$
declare v_run jsonb; v_worker jsonb; v_turn jsonb; v text; v_late uuid; v_new uuid; v_hotfix uuid;
begin
	perform pg_temp.cwf_end(pg_temp.cis('talk')::jsonb);
	perform pg_temp.key_switch(false, false);
	v_new := pg_temp.opm_bundle(true);
	v_hotfix := pg_temp.opm_bundle(false);
	perform pg_temp.opm_activate(v_hotfix);
	perform pg_temp.cis_default(pg_temp.clp_owner(), 'gpt-6.3-astra', 'claude-opus-5-6', 'high');
	perform pg_temp.clp_pick(pg_temp.cwf_alice(), 'claude-opus-5-6');
	v_run := pg_temp.cwf_post(pg_temp.cwf_alice(), 'On ChatGPT, before the new runtime');
	v := public.qorpera_describe_company_run_context(v_run) ->> 'claude';
	perform pg_temp.base_assert(v_run ->> 'provider' = 'openai' and v::jsonb ->> 'model' = 'claude-opus-5-5',
		'10: an agent on ChatGPT hears of the pick by the name its runtime knows: ' || coalesce(v, 'none'));
	v_worker := pg_temp.key_helper(v_run, 'old-helper', 'in-house', 'claude-code');
	perform pg_temp.c4_drain();
	v_turn := pg_temp.cwf_go(pg_temp.cwf_worker_wake((v_worker ->> 'id')::uuid));
	v := public.qorpera_folder_read_wake(v_turn) #>> '{payload,claude,model}';
	perform pg_temp.base_assert(v = 'claude-opus-5-5' and pg_temp.opm_models('old-helper') like 'claude-opus-5-5 claude-opus-5-5 %',
		'10: so does its helper: ' || coalesce(v, 'none') || ' ' || pg_temp.opm_models('old-helper'));
	update public.qorpera_coding_sessions set phase = 'cancelled' where worker_id = (pg_temp.opm_worker('opus-code-waits')).id;
	v_worker := pg_temp.key_helper(v_run, 'old-coding', 'coding', 'claude-code');
	v_turn := pg_temp.cwf_coding_turn((v_worker ->> 'id')::uuid);
	v := public.qorpera_authorize_coding_turn(v_turn) -> 'coding' ->> 'claude';
	perform pg_temp.base_assert(v::jsonb ->> 'model' = 'claude-opus-5-5'
		and public.qorpera_folder_read_wake(v_turn) #>> '{payload,claude,model}' = 'claude-opus-5-5'
		and (select model from public.qorpera_coding_sessions where worker_id = (v_worker ->> 'id')::uuid) = 'claude-opus-5-5',
		'10: and its coding session: ' || coalesce(v, 'none'));

	perform pg_temp.key_helper(v_run, 'late-helper', 'in-house', 'claude-code');
	perform pg_temp.c4_drain();
	v_late := (pg_temp.opm_worker('late-helper')).occurrence_id;
	perform pg_temp.opm_activate(v_new);
	v_turn := pg_temp.cwf_go(pg_temp.cwf_worker_wake((pg_temp.opm_worker('late-helper')).id));
	v := public.qorpera_folder_read_wake(v_turn) #>> '{payload,claude,model}';
	perform pg_temp.base_assert((select payload #>> '{claude,model}' from public.qorpera_wake_occurrences where id = v_late) = 'claude-opus-5-5'
		and v = 'claude-opus-5-6', '10: one queued before the new runtime runs on 5.6 in it: ' || coalesce(v, 'none'));
	perform pg_temp.key_helper(v_run, 'back-helper', 'in-house', 'claude-code');
	perform pg_temp.opm_activate(v_hotfix);
	perform pg_temp.c4_drain();
	v_turn := pg_temp.cwf_go(pg_temp.cwf_worker_wake((pg_temp.opm_worker('back-helper')).id));
	v := public.qorpera_folder_read_wake(v_turn) #>> '{payload,claude,model}';
	perform pg_temp.base_assert(v = 'claude-opus-5-5', '10: and after a rollback the older runtime hears its own name again: ' || coalesce(v, 'none'));
end $$;
rollback to savepoint opm_quiet;
do $$
declare v_routine uuid := pg_temp.crt_new(pg_temp.crt_member(pg_temp.clp_owner()), 'opus-plain-routine', '{}'); v_keys text;
begin
	select string_agg(key, ' ' order by key) into v_keys from jsonb_object_keys(public.qorpera_agent_routine_view(pg_temp.crt_row(v_routine))) as key;
	perform pg_temp.base_assert(v_keys = 'claude concludedAt conclusion effort expiresAt intent maxOccurrences nextRunAt occurrences pauseReason'
		|| ' quietHours routineId routineKey status title trigger version', '9: an ordinary routine reads as before: ' || v_keys);
end $$;
rollback;
