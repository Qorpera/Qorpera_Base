create or replace function public.qorpera_resolve_run_claude_choice(p_run public.qorpera_execution_runs, p_manifest jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
	v_choice public.qorpera_session_models%rowtype;
	v_defaults public.qorpera_member_default_models%rowtype;
	v_origin public.qorpera_execution_runs%rowtype;
	v_user uuid := coalesce(p_run.requested_by_user_id, p_run.created_by_user_id);
	v_effort text;
begin
	if public.qorpera_binding_claude_login(p_run.sponsor_binding_id) is not null then
		if p_run.source_kind = 'wake' then
			select parent.claude_effort into v_effort from public.qorpera_wake_occurrences as wake
			join public.qorpera_execution_runs as parent on parent.id = wake.parent_run_id
			where wake.id = p_run.source_id and parent.model_provider = 'anthropic';
		else
			select choice.reasoning_effort into v_effort from public.qorpera_session_models as choice
			where choice.session_id = p_run.session_id and choice.model_id in ('claude-fable-5-2', 'claude-opus-5-5');
		end if;
		select * into v_defaults from public.qorpera_member_default_models where user_id = v_user;
		return jsonb_build_object('model', public.qorpera_claude_run_model(p_run),
			'effort', coalesce(v_effort, v_defaults.conversation_effort, p_manifest #>> '{modelPolicy,effort}', 'low'));
	end if;
	if p_manifest #>> '{modelPolicy,claudeChoice}' is distinct from 'thread' then return null; end if;
	if p_run.source_kind in ('session_turn', 'room_delivery') and p_run.session_id is not null then
		select * into v_choice from public.qorpera_session_models choice where choice.session_id = p_run.session_id;
		if v_choice.model_id in ('claude-fable-5-2', 'claude-opus-5-5')
			and public.qorpera_member_may_pick_claude(p_run.profile_id, v_user) then
			select * into v_defaults from public.qorpera_member_default_models where user_id = v_user;
			return jsonb_build_object('model', v_choice.model_id,
				'effort', coalesce(v_choice.reasoning_effort, v_defaults.conversation_effort,
					p_manifest #>> '{modelPolicy,effort}', 'low'));
		end if;
		return null;
	end if;
	if p_run.source_kind = 'wake' then
		select origin.* into v_origin
		from public.qorpera_wake_occurrences wake
		join public.qorpera_execution_runs origin on origin.id = wake.origin_run_id
		where wake.id = p_run.source_id and wake.source_kind is distinct from 'worker-dispatch'
			and origin.profile_id = p_run.profile_id and origin.environment_id = p_run.environment_id
			and origin.staff_agent_id = p_run.staff_agent_id and origin.claude_model is not null;
		if v_origin.id is not null
			and public.qorpera_member_may_pick_claude(p_run.profile_id, v_origin.requested_by_user_id) then
			return jsonb_build_object('model', v_origin.claude_model, 'effort', v_origin.claude_effort);
		end if;
	end if;
	return null;
end $$;

create or replace function public.qorpera_record_claude_run_usage(p_binding jsonb, p_usage jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
	v_run public.qorpera_execution_runs%rowtype;
	v_worker public.qorpera_runtime_workers%rowtype;
	v_login uuid;
	v_owner uuid;
	v_recorded boolean;
begin
	if auth.role() is distinct from 'service_role' then
		raise exception 'Claude run usage is the runtime''s' using errcode = '42501';
	end if;
	perform 1 from public.qorpera_claude_logins as login where login.id in (
		select worker.claude_login_id from public.qorpera_wake_occurrences as wake
		join public.qorpera_runtime_workers as worker on worker.id = wake.source_id
		where wake.run_id = public.qorpera_run_binding_id(p_binding, 'runId') and wake.source_kind = 'worker-dispatch'
		union all
		select link.login_id from public.qorpera_claude_login_links as link
		where link.credential_capsule_id = public.qorpera_run_binding_id(p_binding, 'credentialCapsuleId'))
	order by login.id for update;
	v_run := public.qorpera_native_tool_locked_run(p_binding);
	v_worker := public.qorpera_run_worker(v_run.id);
	if v_worker.harness = 'claude-code' then
		v_login := v_worker.claude_login_id;
		v_owner := coalesce(v_worker.requested_by_user_id, v_worker.owner_user_id);
	else
		v_login := public.qorpera_binding_claude_login(v_run.sponsor_binding_id);
		v_owner := v_run.requested_by_user_id;
	end if;
	if v_login is null then
		raise exception 'No Claude login does the run''s work' using errcode = '42501';
	end if;
	if not public.qorpera_claude_usage_valid(p_usage)
		or (p_usage ->> 'observedAt')::timestamptz > statement_timestamp() + interval '60 seconds'
		or exists (select 1 from jsonb_array_elements(p_usage -> 'windows') as item(window_row)
			where item.window_row ->> 'id' = 'seven_day_model') then
		raise exception 'Claude run usage is invalid' using errcode = '22023';
	end if;
	update public.qorpera_claude_logins as claude
	set usage = jsonb_set(p_usage, '{windows}',
		(p_usage -> 'windows') || coalesce((select jsonb_agg(item.window_row)
			from jsonb_array_elements(claude.usage -> 'windows') as item(window_row)
			where item.window_row ->> 'id' = 'seven_day_model'
				and claude.usage_read_at > statement_timestamp() - interval '10 minutes'), '[]'::jsonb))
	where claude.id = v_login
		and claude.status = 'active'
		and claude.owner_user_id = v_owner
		and (claude.usage is null or (claude.usage ->> 'observedAt')::timestamptz < (p_usage ->> 'observedAt')::timestamptz);
	v_recorded := found;
	return jsonb_build_object('schema', 'qorpera.claude-run-usage/v1', 'recorded', v_recorded);
end $$;
