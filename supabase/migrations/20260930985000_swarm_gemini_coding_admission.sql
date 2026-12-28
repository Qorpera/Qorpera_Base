alter table public.qorpera_member_default_models
	drop constraint qorpera_member_default_models_coding_model_check,
	add constraint qorpera_member_default_models_coding_model_check check (
		coding_model in ('gpt-6.3-astra', 'gpt-6.2-sol', 'claude-fable-5-2', 'claude-opus-5-5', 'gemini-4-neon')
	);

create function pg_temp.swarm_gemini_patch(p_proc regprocedure, p_pairs text[])
returns void language plpgsql as $$
declare
	v_src text := pg_get_functiondef(p_proc);
	v_i integer;
	v_old text;
begin
	for v_i in 1..array_length(p_pairs, 1) by 2 loop
		v_old := p_pairs[v_i];
		if length(v_src) - length(replace(v_src, v_old, '')) <> length(v_old) then
			raise exception 'Expected one anchor in %: %', p_proc, left(v_old, 120);
		end if;
		v_src := replace(v_src, v_old, p_pairs[v_i + 1]);
	end loop;
	execute v_src;
end $$;

create function public.qorpera_gemini_coding_available(p_profile_id uuid, p_user_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select public.qorpera_member_gemini_default_available(p_profile_id, p_user_id)
		and exists (
			select 1 from public.qorpera_active_runtime_bundle active
			join public.qorpera_runtime_bundles b on b.id = active.runtime_bundle_id
			where active.singleton and b.manifest -> 'implementation' ? 'packages/runtime/src/cloud-coding-subagent-tools.ts'
		)
		and exists (
			select 1 from public.qorpera_company_cofounders c
			join public.qorpera_profile_members m on m.profile_id = c.profile_id and m.user_id = p_user_id
			where (p_profile_id is null or c.profile_id = p_profile_id)
				and public.qorpera_member_may_pick_gemini(c.profile_id, p_user_id)
				and exists (
					select 1 from public.qorpera_coding_executors e
					where e.enabled and 'gemini' = any(e.harnesses)
						and (e.environment_id = c.environment_id or not exists (
							select 1 from public.qorpera_coding_executors own where own.environment_id = c.environment_id
						))
				)
		)
$$;
revoke all on function public.qorpera_gemini_coding_available(uuid,uuid)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create function public.qorpera_gemini_coding_selected(p_profile_id uuid, p_user_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (
		select 1 from public.qorpera_member_default_models d
		where d.user_id = p_user_id and d.coding_model = 'gemini-4-neon'
	) and public.qorpera_gemini_coding_available(p_profile_id, p_user_id)
$$;
revoke all on function public.qorpera_gemini_coding_selected(uuid,uuid)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create function public.qorpera_run_is_gemini_coding(p_run public.qorpera_execution_runs)
returns boolean language sql stable security definer set search_path = '' as $$
	select p_run.source_kind = 'wake' and exists (
		select 1 from public.qorpera_wake_occurrences wake
		join public.qorpera_runtime_workers w on w.id = wake.source_id and w.occurrence_id = wake.id
		join public.qorpera_coding_sessions s on s.worker_id = w.id
		where wake.id = p_run.source_id and wake.source_kind = 'worker-dispatch' and wake.wake_kind = 'agent'
			and wake.profile_id = p_run.profile_id and wake.environment_id = p_run.environment_id
			and wake.staff_agent_id = p_run.staff_agent_id and wake.sponsor_binding_id = p_run.sponsor_binding_id
			and (wake.run_id is null or wake.run_id = p_run.id)
			and wake.requested_by_user_id = coalesce(p_run.requested_by_user_id, p_run.created_by_user_id)
			and w.profile_id = wake.profile_id and w.environment_id = wake.environment_id
			and w.staff_agent_id = wake.staff_agent_id and w.species = 'coding' and w.state = 'active'
			and w.owner_user_id = wake.requested_by_user_id and w.requested_by_user_id = w.owner_user_id
			and s.profile_id = w.profile_id and s.environment_id = w.environment_id
			and s.harness = 'gemini' and s.model = 'gemini-4-neon' and s.phase = 'running'
			and wake.payload #>> '{coding,harness}' = 'gemini'
	)
$$;
revoke all on function public.qorpera_run_is_gemini_coding(public.qorpera_execution_runs)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

select pg_temp.swarm_gemini_patch(
	'public.qorpera_member_coding_default(uuid,uuid)'::regprocedure,
	array[
$old$	if v_row.coding_model in ('claude-fable-5-2', 'claude-opus-5-5') then$old$,
$new$	if v_row.coding_model = 'gemini-4-neon' then
		v_harness := 'gemini';
		v_model := v_row.coding_model;
		v_effort := coalesce(v_row.coding_effort, 'high');
		v_explicit := true;
	elsif v_row.coding_model in ('claude-fable-5-2', 'claude-opus-5-5') then$new$
	]
);

select pg_temp.swarm_gemini_patch(
	'public.qorpera_get_member_default_models(uuid)'::regprocedure,
	array[
$old$	v_gemini boolean;$old$,
$new$	v_gemini boolean;
	v_gemini_coding boolean;$new$,
$old$	v_gemini := public.qorpera_member_gemini_default_available(p_profile_id, v_user);$old$,
$new$	v_gemini := public.qorpera_member_gemini_default_available(p_profile_id, v_user);
	v_gemini_coding := v_gemini and public.qorpera_gemini_coding_available(p_profile_id, v_user);$new$,
$old$	v_coding_model := case$old$,
$new$	v_coding_model := case
		when v_row.coding_model = 'gemini-4-neon' and v_gemini_coding then v_row.coding_model$new$,
$old$		|| '["gpt-6.3-astra","gpt-6.2-sol"]'::jsonb;$old$,
$new$		|| '["gpt-6.3-astra","gpt-6.2-sol"]'::jsonb
		|| case when v_gemini_coding then '["gemini-4-neon"]'::jsonb else '[]'::jsonb end;$new$,
$old$	from jsonb_array_elements_text('["gpt-6.3-astra","gpt-6.2-sol","claude-opus-5-5","claude-fable-5-2"]'::jsonb) as model(id);$old$,
$new$	from jsonb_array_elements_text('["gpt-6.3-astra","gpt-6.2-sol","claude-opus-5-5","claude-fable-5-2","gemini-4-neon"]'::jsonb) as model(id);$new$
	]
);

select pg_temp.swarm_gemini_patch(
	'public.qorpera_set_member_default_models(uuid,text,text,text,text,bigint,text,text,text)'::regprocedure,
	array[
$old$			'gpt-6.2-sol', 'gpt-6.3-astra', 'claude-fable-5-2', 'claude-opus-5-5'))$old$,
$new$			'gpt-6.2-sol', 'gpt-6.3-astra', 'claude-fable-5-2', 'claude-opus-5-5', 'gemini-4-neon'))$new$,
$old$	if p_conversation_model is not null or p_voice_model is not null or p_voice_name is not null or p_image_model is not null then$old$,
$new$	if p_coding_model = 'gemini-4-neon' or p_conversation_model is not null or p_voice_model is not null or p_voice_name is not null or p_image_model is not null then$new$,
$old$	if (p_conversation_model = 'gemini-4-neon'$old$,
$new$	if p_coding_model = 'gemini-4-neon' and not public.qorpera_gemini_coding_available(p_profile_id, v_user) then
		raise sqlstate 'PGRST' using message = jsonb_build_object('code', 'QRC02',
			'message', 'Gemini coding requires an active Gemini key and a compatible coding executor',
			'details', null, 'hint', null)::text,
			detail = '{"status":403,"headers":{}}'; end if;
	if (p_conversation_model = 'gemini-4-neon'$new$
	]
);

select pg_temp.swarm_gemini_patch(
	'public.qorpera_revoke_gemini_key(uuid)'::regprocedure,
	array[
$old$	set conversation_model = case when conversation_model = 'gemini-4-neon' then null else conversation_model end,$old$,
$new$	set conversation_model = case when conversation_model = 'gemini-4-neon' then null else conversation_model end,
		coding_model = case when coding_model = 'gemini-4-neon' then null else coding_model end,$new$,
$old$			conversation_model = 'gemini-4-neon'$old$,
$new$			conversation_model = 'gemini-4-neon'
			or coding_model = 'gemini-4-neon'$new$
	]
);

select pg_temp.swarm_gemini_patch(
	'public.qorpera_surface_resolve_coding_sponsor(uuid,uuid,uuid,boolean,text,boolean)'::regprocedure,
	array[
$old$	foreach v_harness in array v_candidates loop
		if v_harness = 'claude-code' then$old$,
$new$	foreach v_harness in array v_candidates loop
		if v_harness = 'gemini' then
			if not public.qorpera_gemini_coding_selected(p_profile_id, p_owner_user_id) then
				return jsonb_build_object('status', 'no_sponsor');
			end if;
			v_binding := public.qorpera_surface_resolve_coding_provider_binding(
				p_profile_id, p_owner_user_id, p_member_initiated, 'codex'
			);
			if v_binding is not null then
				return v_binding || jsonb_build_object('status', 'ok', 'harness', 'gemini', 'model', 'gemini-4-neon');
			end if;
			return jsonb_build_object('status', 'no_sponsor');
		elsif v_harness = 'claude-code' then$new$
	]
);

select pg_temp.swarm_gemini_patch(
	'public.qorpera_coding_owner_problem(uuid,uuid,text,uuid)'::regprocedure,
	array[
$old$	if p_harness = 'claude-code' then$old$,
$new$	if p_harness = 'gemini' then
		if not public.qorpera_gemini_coding_selected(p_profile_id, p_owner_user_id) then
			return 'Gemini coding requires the member to choose Gemini for coding in Settings with an active key and compatible executor';
		end if;
		return public.qorpera_coding_owner_problem(p_profile_id, p_owner_user_id, 'codex', p_run_binding_id);
	end if;
	if p_harness = 'claude-code' then$new$
	]
);

select pg_temp.swarm_gemini_patch(
	'public.qorpera_coding_owner_payer(uuid,uuid,text,uuid)'::regprocedure,
	array[
$old$	if p_harness = 'claude-code' and public.qorpera_coding_claude_login(p_profile_id, p_owner_user_id) is not null then$old$,
$new$	if p_harness = 'gemini' then
		if not public.qorpera_gemini_coding_selected(p_profile_id, p_owner_user_id) then
			raise exception 'Gemini coding authorization unavailable' using errcode = '42501';
		end if;
		p_harness := 'codex';
	end if;
	if p_harness = 'claude-code' and public.qorpera_coding_claude_login(p_profile_id, p_owner_user_id) is not null then$new$
	]
);

select pg_temp.swarm_gemini_patch(
	'public.qorpera_coding_session_login_candidates(public.qorpera_runtime_workers,text)'::regprocedure,
	array[
$old$			and v.native_harness = case p_harness when 'codex' then 'codex-cli' when 'claude-code' then 'claude-code' end$old$,
$new$			and v.native_harness = case p_harness when 'gemini' then 'codex-cli' when 'codex' then 'codex-cli' when 'claude-code' then 'claude-code' end$new$,
$old$		and connection.provider = case p_harness when 'codex' then 'openai' when 'claude-code' then 'anthropic' end$old$,
$new$		and connection.provider = case p_harness when 'gemini' then 'openai' when 'codex' then 'openai' when 'claude-code' then 'anthropic' end$new$
	]
);

select pg_temp.swarm_gemini_patch(
	'public.qorpera_coding_session_login_state(public.qorpera_runtime_workers)'::regprocedure,
	array[
$old$		when p_worker.owner_sponsor_binding_id is null then null$old$,
$new$		when exists (
			select 1 from public.qorpera_coding_sessions cs
			where cs.worker_id = p_worker.id and cs.harness = 'gemini'
		) and not public.qorpera_gemini_coding_selected(p_worker.profile_id, p_worker.owner_user_id) then 'unavailable'
		when p_worker.owner_sponsor_binding_id is null then null$new$
	]
);

select pg_temp.swarm_gemini_patch(
	'public.qorpera_company_state_parse_problems(text,jsonb)'::regprocedure,
	array[
$old$		if p_parse ->> 'species' = 'coding' and (coalesce(p_parse ->> 'harness', '') not in ('codex','claude-code')$old$,
$new$		if p_parse ->> 'species' = 'coding' and (coalesce(p_parse ->> 'harness', '') not in ('codex','claude-code','gemini')$new$
	]
);

select pg_temp.swarm_gemini_patch(
	'public.qorpera_company_state_worker_rules(uuid,uuid,jsonb,uuid,text,jsonb,jsonb)'::regprocedure,
	array[
$old$			elsif v_species = 'coding' and (coalesce(v_request ->> 'harness', '') not in ('codex','claude-code')$old$,
$new$			elsif v_species = 'coding' and (coalesce(v_request ->> 'harness', '') not in ('codex','claude-code','gemini')$new$,
$old$			elsif v_species = 'coding' and v_request ->> 'harness' = 'codex'$old$,
$new$			elsif v_species = 'coding' and v_request ->> 'harness' <> 'gemini'
				and public.qorpera_member_coding_default(p_profile_id, (p_actor ->> 'requesterUserId')::uuid) ->> 'harness' = 'gemini' then
				v_problem := 'The member chose Gemini for coding. Dispatch with harness gemini';
			elsif v_species = 'coding' and v_request ->> 'harness' = 'codex'$new$,
$old$			elsif v_worker.species = 'coding' and v_worker.harness = 'claude-code' and v_worker.claude_login_id is not null$old$,
$new$			elsif v_worker.species = 'coding' and exists (
				select 1 from public.qorpera_coding_sessions cs where cs.worker_id = v_worker.id and cs.harness = 'gemini'
			) and (v_worker.owner_user_id is distinct from (p_actor ->> 'requesterUserId')::uuid
				or not public.qorpera_gemini_coding_selected(p_profile_id, v_worker.owner_user_id)) then
				v_problem := 'Gemini coding follow-ups need the session owner and their active Gemini coding selection';
			elsif v_worker.species = 'coding' and v_worker.harness = 'claude-code' and v_worker.claude_login_id is not null$new$
	]
);

select pg_temp.swarm_gemini_patch(
	'public.qorpera_company_state_index_worker(uuid,uuid,uuid,text,uuid,jsonb)'::regprocedure,
	array[
$old$			else
				v_coding_model := case when v_coding_default ->> 'harness' = 'codex'$old$,
$new$			elsif p_parse ->> 'harness' = 'gemini' then
				v_coding_model := 'gemini-4-neon';
			else
				v_coding_model := case when v_coding_default ->> 'harness' = 'codex'$new$
	]
);

select pg_temp.swarm_gemini_patch(
	'public.qorpera_resolve_run_gemini_choice(public.qorpera_execution_runs,jsonb)'::regprocedure,
	array[
$old$	if p_run.source_kind = 'wake' then$old$,
$new$	if p_run.source_kind = 'wake' then
		if public.qorpera_run_is_gemini_coding(p_run) then
			if not public.qorpera_gemini_coding_selected(p_run.profile_id, v_user) then return null; end if;
			v_key := public.qorpera_member_gemini_key_open(p_run.profile_id, v_user);
			if v_key.id is null then return null; end if;
			select * into v_defaults from public.qorpera_member_default_models where user_id = v_user;
			return jsonb_build_object('model', 'gemini-4-neon', 'effort', coalesce(v_defaults.coding_effort, 'high'), 'keyId', v_key.id);
		end if;$new$
	]
);

select pg_temp.swarm_gemini_patch(
	'public.qorpera_run_is_gemini_conversation(public.qorpera_execution_runs)'::regprocedure,
	array[
$old$			p_run.source_kind in ('session_turn', 'room_delivery')$old$,
$new$			p_run.source_kind in ('session_turn', 'room_delivery')
			or public.qorpera_run_is_gemini_coding(p_run)$new$
	]
);
