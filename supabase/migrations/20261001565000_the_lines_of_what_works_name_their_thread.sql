set local lock_timeout = '3s';

do $do$
declare
	v_patches constant text[][] := array[
		array[$patch$		'askedBy', public.qorpera_surface_turn_asked_by(item.itself),
$patch$, $patch$		'askedBy', public.qorpera_surface_turn_asked_by(item.itself),
		'threadId', (select tried.thread_id from public.qorpera_surface_sessions as tried where tried.id = (item.itself).tries_session_id),
$patch$],
		array[$patch$		'askedBy', public.qorpera_run_asked_by(job.run_id),
$patch$, $patch$		'askedBy', public.qorpera_run_asked_by(job.run_id),
		'threadId', case when job.woken_by = 'worker-dispatch' then (select thread.id from public.qorpera_threads as thread where thread.worker_id = job.source_id) end,
$patch$]];
	v_target constant regprocedure := 'public.qorpera_company_work_now(uuid,uuid,timestamp with time zone)'::regprocedure;
	v_definition text := pg_catalog.pg_get_functiondef(v_target);
	v_i integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		if (length(v_definition) - length(replace(v_definition, v_patches[v_i][1], ''))) / length(v_patches[v_i][1]) <> 1 then
			raise exception '20261001565000 does not know qorpera_company_work_now any more (%)', v_i; end if;
		v_definition := replace(v_definition, v_patches[v_i][1], v_patches[v_i][2]);
	end loop;
	execute v_definition;
end $do$;
