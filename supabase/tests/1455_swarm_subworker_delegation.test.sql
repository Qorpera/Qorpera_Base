-- @fixture 1268_claude_code_worker_dispatch.test.sql until "-- The checks start here"

create function pg_temp.start_swarm_worker(p_actor jsonb, p_name text, p_depth integer, p_parent uuid)
returns jsonb language plpgsql as $$
declare
	v_worker_id uuid := extensions.gen_random_uuid();
	v_root uuid := (pg_temp.c4_alice() ->> 'runId')::uuid;
	v_folder text := 'QorperaOS/agents/alice/todos/onboarding/' || p_name;
	v_result jsonb;
	v_worker public.qorpera_runtime_workers;
	v_wake public.qorpera_wake_occurrences;
	v_binding jsonb;
begin
	v_result := pg_temp.c4_dispatch(p_actor, 'dispatch-' || p_name, v_folder, pg_temp.c4_brief(v_worker_id, 'codex'),
		case when p_depth = 0 then '{"allowSubworkers":true}'::jsonb else '{}'::jsonb end);
	perform pg_temp.base_assert(v_result #>> '{units,0,outcome}' = 'saved', p_name || ' dispatch: ' || v_result::text);
	perform pg_temp.c4_drain();
	perform pg_temp.base_materialize();
	v_worker := pg_temp.c4_worker(v_worker_id);
	perform pg_temp.base_assert(v_worker.depth = p_depth and v_worker.parent_worker_id is not distinct from p_parent
		and v_worker.steering_run_id = v_root and v_worker.allow_subworkers = (p_depth < 2)
		and (p_depth = 0 or v_worker.delegated_by_run_id = (p_actor ->> 'runId')::uuid), 'worker ancestry at ' || p_name);
	select * into strict v_wake from public.qorpera_wake_occurrences where id = v_worker.occurrence_id;
	perform pg_temp.base_assert(v_wake.payload -> 'delegation' = jsonb_build_object(
		'allowed', p_depth < 2, 'parentWorkerId', p_parent, 'depth', p_depth
	) and v_wake.run_id is not null, p_name || ' admitted for execution');
	v_binding := pg_temp.base_start(v_wake.run_id);
	perform pg_temp.base_assert(public.qorpera_folder_worker_parent_run(v_binding) ->> 'parentRunId' = p_actor ->> 'runId',
		'parent step comes from the actual delegating run');
	return v_binding || jsonb_build_object('worker', v_worker_id, 'folder', v_folder);
end $$;

do $$
declare
	v_parent jsonb;
	v_child jsonb;
	v_leaf jsonb;
	v_result jsonb;
	v_brief jsonb;
	v_folder text := 'QorperaOS/agents/alice/todos/onboarding/';
begin
	v_parent := pg_temp.start_swarm_worker(pg_temp.c4_alice(), 'lead', 0, null);
	v_child := pg_temp.start_swarm_worker(v_parent - array['worker','folder'], 'section', 1, (v_parent ->> 'worker')::uuid);
	v_leaf := pg_temp.start_swarm_worker(v_child - array['worker','folder'], 'detail', 2, (v_child ->> 'worker')::uuid);
	v_brief := pg_temp.c4_brief(extensions.gen_random_uuid(), 'codex');
	v_result := pg_temp.c4_dispatch(v_leaf - array['worker','folder'], 'too-deep', v_folder || 'overflow', v_brief);
	perform pg_temp.c4_refused(v_result, v_brief, 'only the agent''s own run manages its workers');
	v_result := pg_temp.c4_dispatch(v_parent - array['worker','folder'], 'no-escalation', v_folder || 'override', v_brief,
		'{"allowSubworkers":true}');
	perform pg_temp.c4_refused(v_result, v_brief, 'only the agent''s own run manages its workers');
	v_result := pg_temp.c4_dispatch(v_parent - array['worker','folder'], 'other-todo',
		'QorperaOS/agents/alice/todos/elsewhere/escape', v_brief);
	perform pg_temp.base_assert(v_result #>> '{units,0,outcome}' = 'refused', 'cannot change another todo');
	v_brief := pg_temp.c4_brief(extensions.gen_random_uuid(), 'claude-code');
	v_result := pg_temp.c4_dispatch(v_child - array['worker','folder'], 'wrong-account', v_folder || 'other', v_brief);
	perform pg_temp.c4_refused(v_result, v_brief, 'only the agent''s own run manages its workers');
	perform set_config('qorpera_test.swarm_tree', jsonb_build_array(v_parent, v_child, v_leaf)::text, true);
end $$;

savepoint worker_tree;
do $$
declare
	v_tree jsonb := current_setting('qorpera_test.swarm_tree')::jsonb;
	v_i integer;
	v_result jsonb;
	v_brief jsonb;
begin
	for v_i in 2..7 loop
		v_brief := pg_temp.c4_brief(extensions.gen_random_uuid(), 'codex');
		v_result := pg_temp.c4_dispatch((v_tree -> 0) - array['worker','folder'], 'swarm-limit-' || v_i::text,
			'QorperaOS/agents/alice/todos/onboarding/branch-' || v_i::text, v_brief);
		if v_i = 7 then
			perform pg_temp.c4_refused(v_result, v_brief, 'A worker can dispatch at most six subworkers');
		else
			perform pg_temp.base_assert(v_result #>> '{units,0,outcome}' = 'saved', 'dispatch sibling');
		end if;
	end loop;
end $$;
rollback to worker_tree;

do $$
declare
	v_tree jsonb := current_setting('qorpera_test.swarm_tree')::jsonb;
	v_refused boolean := false;
begin
	perform pg_temp.c4_end_job((v_tree #>> '{0,runId}')::uuid, 'cancelled');
	begin
		perform public.qorpera_assert_wake_work_allowed((v_tree #>> '{2,runId}')::uuid);
	exception when sqlstate '55000' then v_refused := true;
	end;
	perform pg_temp.base_assert(v_refused, 'grandchild loses authority immediately');
	perform pg_temp.c4_drain();
	perform pg_temp.base_assert((pg_temp.c4_worker((v_tree #>> '{1,worker}')::uuid)).state = 'cancelled'
		and (pg_temp.c4_worker((v_tree #>> '{2,worker}')::uuid)).state = 'cancelled',
		'stopping one worker cancels its descendants');
end $$;
rollback to worker_tree;

do $$
declare
	v_tree jsonb := current_setting('qorpera_test.swarm_tree')::jsonb;
	v_entry jsonb;
	v_result jsonb;
	v_root uuid := (pg_temp.c4_alice() ->> 'runId')::uuid;
	v_completion public.qorpera_wake_occurrences;
begin
	for v_entry in select value from jsonb_array_elements(v_tree) loop
		v_result := pg_temp.c4_results(v_entry - array['worker','folder'], 'done-' || (v_entry ->> 'worker'), v_entry ->> 'folder');
		perform pg_temp.base_assert(v_result #>> '{units,0,outcome}' = 'saved', 'worker saves own report: ' || v_result::text);
		perform pg_temp.c4_end_job((v_entry ->> 'runId')::uuid, 'completed');
	end loop;
	perform pg_temp.base_public_send(pg_temp.c4_alice(), 'final', 'swarm-final');
	perform pg_temp.c4_end_job(v_root, 'completed');
	perform pg_temp.c4_drain();
	perform pg_temp.base_materialize();
	select * into strict v_completion from public.qorpera_wake_occurrences
	where source_kind = 'worker-completion' and parent_run_id = v_root;
	perform pg_temp.base_assert(v_completion.run_id is not null and jsonb_array_length(v_completion.payload -> 'completions') = 3
		and v_completion.payload ->> 'stillActive' = '0', 'all reports reach the original agent together');
end $$;

rollback;
