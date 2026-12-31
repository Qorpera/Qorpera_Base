set local lock_timeout = '3s';

create function public.qorpera_run_chosen_claude(p_run_id uuid, p_payer jsonb)
returns jsonb language sql stable security definer set search_path = '' as $$
	select jsonb_build_object('model', choice.model_id,
		'effort', case when choice.reasoning_effort = p_payer ->> 'effort' then choice.reasoning_effort end)
	from public.qorpera_execution_runs as run
	join public.qorpera_session_models as choice on choice.session_id = run.session_id and choice.model_id = p_payer ->> 'model'
	where run.id = p_run_id and run.source_kind in ('session_turn', 'room_delivery')
$$;
revoke all on function public.qorpera_run_chosen_claude(uuid, jsonb) from public, anon, authenticated, service_role, qorpera_secret_broker;

do $$
declare
	-- WHY: qorpera_surface_trigger_automation writes 'medium' into each routine version because the column needs a word; it is nobody's choice, so it counts only for an owner who chose no effort either.
	v_patches constant text[][] := array[
		array['public.qorpera_claude_run_choice(public.qorpera_execution_runs)',
			'coalesce(automation.claude_effort, version.effort)',
			'case when automation.id is null then version.effort else coalesce(automation.claude_effort, v_defaults.conversation_effort, version.effort) end'],
		array['public.qorpera_resolve_run_reasoning_effort(public.qorpera_execution_runs,jsonb)',
			E'\t\t\tselect version.effort into v_chosen from public.qorpera_cloud_routine_versions version\n'
			|| E'\t\t\twhere version.routine_id = v_wake.routine_id and version.version = v_wake.routine_version;\n',
			E'\t\t\tselect case when automation.id is null then version.effort\n'
			|| E'\t\t\t\twhen coalesce(automation.claude_effort, defaults.conversation_effort) in (''xhigh'', ''max'') then ''high''\n'
			|| E'\t\t\t\telse coalesce(automation.claude_effort, defaults.conversation_effort, version.effort) end into v_chosen\n'
			|| E'\t\t\tfrom public.qorpera_cloud_routine_versions version\n'
			|| E'\t\t\tjoin public.qorpera_cloud_routines routine on routine.id = version.routine_id\n'
			|| E'\t\t\tleft join public.qorpera_surface_automations automation on automation.id = routine.client_routine_id\n'
			|| E'\t\t\t\tand automation.profile_id = routine.profile_id and routine.folder_path is null\n'
			|| E'\t\t\tleft join public.qorpera_member_default_models defaults on defaults.user_id = v_user\n'
			|| E'\t\t\twhere version.routine_id = v_wake.routine_id and version.version = v_wake.routine_version;\n'],
		array['public.qorpera_native_surface_manage_automation(uuid,text,uuid,text,text,text,text,boolean,uuid)',
			'claude_model = v_payer ->> ''model'', claude_effort = v_payer ->> ''effort''',
			E'\n\t\t\tclaude_model = case when claude_model is null and claude_effort is null\n'
			|| E'\t\t\t\tthen public.qorpera_run_chosen_claude(p_run_id, v_payer) ->> ''model'' else claude_model end,\n'
			|| E'\t\t\tclaude_effort = case when claude_model is null and claude_effort is null\n'
			|| E'\t\t\t\tthen public.qorpera_run_chosen_claude(p_run_id, v_payer) ->> ''effort'' else claude_effort end']];
	v_definition text;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_definition := pg_get_functiondef(v_patches[v_i][1]::regprocedure);
		if (length(v_definition) - length(replace(v_definition, v_patches[v_i][2], ''))) / length(v_patches[v_i][2]) <> 1 then
			raise exception '20261001011000 anchor differs in %', v_patches[v_i][1]; end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
	end loop;
end $$;

do $$
declare v_cleared integer;
begin
	-- WHY: each write copied the pair of a run of its owner; a pair none of the owner's own turns ever ran on came from a routine run.
	update public.qorpera_surface_automations as automation set claude_model = null, claude_effort = null
	where (automation.claude_model is not null or automation.claude_effort is not null)
		and exists (select 1 from public.qorpera_execution_runs as run where run.profile_id = automation.profile_id
			and run.requested_by_user_id = automation.owner_user_id and run.source_kind = 'wake'
			and public.qorpera_claude_model_now(run.model_id) = automation.claude_model
			and run.claude_effort is not distinct from automation.claude_effort)
		and not exists (select 1 from public.qorpera_execution_runs as run where run.profile_id = automation.profile_id
			and run.requested_by_user_id = automation.owner_user_id and run.source_kind in ('session_turn', 'room_delivery')
			and public.qorpera_claude_model_now(run.model_id) = automation.claude_model
			and run.claude_effort is not distinct from automation.claude_effort);
	get diagnostics v_cleared = row_count;
	raise notice '20261001011000: % automation(s) follow their owner again, % keep a stored choice', v_cleared,
		(select count(*) from public.qorpera_surface_automations where claude_model is not null or claude_effort is not null);
end $$;
