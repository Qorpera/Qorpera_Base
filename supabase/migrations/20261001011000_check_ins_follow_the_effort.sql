set local lock_timeout = '3s';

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
			|| E'\t\t\t\twhen defaults.conversation_effort in (''xhigh'', ''max'') then ''high'' else coalesce(defaults.conversation_effort, version.effort) end into v_chosen\n'
			|| E'\t\t\tfrom public.qorpera_cloud_routine_versions version\n'
			|| E'\t\t\tjoin public.qorpera_cloud_routines routine on routine.id = version.routine_id\n'
			|| E'\t\t\tleft join public.qorpera_surface_automations automation on automation.id = routine.client_routine_id\n'
			|| E'\t\t\t\tand automation.profile_id = routine.profile_id and routine.folder_path is null\n'
			|| E'\t\t\tleft join public.qorpera_member_default_models defaults on defaults.user_id = v_user\n'
			|| E'\t\t\twhere version.routine_id = v_wake.routine_id and version.version = v_wake.routine_version;\n']];
	v_definition text;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_definition := pg_get_functiondef(v_patches[v_i][1]::regprocedure);
		if (length(v_definition) - length(replace(v_definition, v_patches[v_i][2], ''))) / length(v_patches[v_i][2]) <> 1 then
			raise exception '20261001011000 anchor differs in %', v_patches[v_i][1]; end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
	end loop;
end $$;
