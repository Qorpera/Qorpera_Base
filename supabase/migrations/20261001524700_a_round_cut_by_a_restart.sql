set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_thread_cut_by_us(uuid)') is not null then
		raise exception '20261001524700_a_round_cut_by_a_restart is already applied'; end if;
	if to_regprocedure('public.qorpera_thread_not_started(uuid,text,uuid,timestamptz)') is null then
		raise exception '20261001524700 needs 20261001524000'; end if;
end $$;

alter table public.qorpera_thread_rounds add column cut_by_us boolean not null default false;

-- WHY: read from what the run itself recorded and not from the turn, whose words an agent can shape. Only its last code counts, for names an agent chose may stand before it,
-- and after it stands at most the one sentence that qorpera_terminalize_runner_attempt_before_native_start adds to a run that had begun.
create function public.qorpera_thread_cut_by_us(p_occurrence_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_wake_occurrences as wake join public.qorpera_runner_jobs as job on job.run_id = wake.run_id
		where wake.id = p_occurrence_id and job.status = 'failed' and job.last_error ~ '\[code=([A-Z0-9_]+:)?THREAD_CUT_OFF\](; durable attempt output requires review)?\s*$')
$$;

create function public.qorpera_thread_cut_in_a_row(p_thread_id uuid)
returns integer language sql stable security definer set search_path = '' as $$
	select count(*)::integer from public.qorpera_thread_rounds as round where round.thread_id = p_thread_id and round.cut_by_us
		and round.number > coalesce((select max(other.number) from public.qorpera_thread_rounds as other where other.thread_id = p_thread_id and other.began and not other.cut_by_us and other.ended_at is not null), 0)
$$;

do $$
declare v_name regprocedure;
begin
	for v_name in select procedure.oid::regprocedure from pg_catalog.pg_proc as procedure where procedure.pronamespace = 'public'::regnamespace and procedure.proname ~ '^qorpera_thread_cut_' loop
		execute format('revoke all on function %s from public, anon, authenticated, service_role, qorpera_secret_broker', v_name);
	end loop;
end $$;

do $$
declare
	v_patches constant text[][] := array[
		array['public.qorpera_thread_since(public.qorpera_threads)', E'where round.thread_id = p_thread.id and round.began)', E'where round.thread_id = p_thread.id and round.began and not round.cut_by_us)'],
		array['public.qorpera_thread_round_ends(bigint,timestamptz)',
			E'\tv_tried := public.qorpera_thread_is_tried(v_thread.id, p_at);\n',
			-- WHY: a restart of the platform says nothing about the thread: what moved meanwhile and the words are left to the next round, which goes on from the saved memory.
			E'\tif v_round.leaves is null and v_thread.state not in (''paused'', ''ended'') and v_turn.outcome ->> ''state'' = ''failed'' and public.qorpera_thread_cut_by_us(v_turn.occurrence_id) then\n'
			|| E'\t\tperform public.qorpera_thread_platform_notes(v_thread.id, ''round_ended'', ''Qorpera was restarted in the middle of it. It goes on from there.'', null, false, false);\n'
			|| E'\t\tupdate public.qorpera_thread_rounds set ended_at = p_at, ended_as = ''failed'', counted = false, cut_by_us = true where id = v_round.id;\n'
			|| E'\t\tv_empty := public.qorpera_thread_cut_in_a_row(v_thread.id);\n'
			|| E'\t\tupdate public.qorpera_threads set doing = null, not_begun = 0, rests_until = case when v_empty >= 3 then p_at + public.qorpera_thread_rest(v_empty - 2) end,\n'
			|| E'\t\t\ttrouble = case when v_empty >= 3 then ''Qorpera was restarted in the middle of its last '' || v_empty || '' rounds.'' end, trouble_at = case when v_empty >= 3 then p_at end where id = v_thread.id;\n'
			|| E'\t\treturn true;\n\tend if;\n\tv_tried := public.qorpera_thread_is_tried(v_thread.id, p_at);\n'],
		array['public.qorpera_thread_reason(public.qorpera_threads,timestamptz)',
			E'\tv_offered := coalesce(v_last.started_at, ''-infinity'');\n',
			-- WHY: words whose round was cut off start it again, and after three in a row only when the rest is over.
			E'\tv_offered := case when v_last.cut_by_us and p_thread.rests_until > p_at then v_last.started_at else coalesce((select max(round.started_at) from public.qorpera_thread_rounds as round\n'
			|| E'\t\twhere round.thread_id = p_thread.id and round.began and not round.cut_by_us), ''-infinity'') end;\n']];
	v_target regprocedure;
	v_definition text;
	v_i integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_target := to_regprocedure(v_patches[v_i][1]);
		if v_target is null then raise exception '20261001524700 has no %', v_patches[v_i][1]; end if;
		v_definition := pg_get_functiondef(v_target);
		if (char_length(v_definition) - char_length(replace(v_definition, v_patches[v_i][2], ''))) / char_length(v_patches[v_i][2]) <> 1 then
			raise exception '20261001524700 does not know % any more', v_patches[v_i][1]; end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
	end loop;
end $$;
