set local lock_timeout = '3s';

alter table public.qorpera_lost_handoffs drop constraint qorpera_lost_handoffs_kind_check;
alter table public.qorpera_lost_handoffs add constraint qorpera_lost_handoffs_kind_check
	check (kind in ('first-run', 'coworker', 'worker-completion', 'machine-event', 'human-task'));

create function public.qorpera_human_task_mark_key(p_occurrence_key text)
returns text language sql immutable parallel safe set search_path = '' as $$
	select split_part(p_occurrence_key, ':again:', 1)
$$;
comment on function public.qorpera_human_task_mark_key(text) is
	'20261001505000: the key of the mark a human task''s wake was made from. A wake that starts again after a failed run has '
	'this key and :again:<the failed run>; its run is shown the mark''s own key.';

create function public.qorpera_start_human_task_again(p_run_id uuid, out started_id uuid, out refused text)
language plpgsql security definer set search_path = '' as $$
declare
	v_lost public.qorpera_wake_occurrences%rowtype;
	v_next public.qorpera_wake_occurrences%rowtype;
	v_mark public.qorpera_folder_human_task_wakes%rowtype;
	v_task public.qorpera_folder_human_task_index%rowtype;
begin
	select * into strict v_lost from public.qorpera_wake_occurrences where run_id = p_run_id;
	select * into v_mark from public.qorpera_folder_human_task_wakes
	where environment_id = v_lost.environment_id and wake_id = v_lost.id and state = 'woken' for update;
	select * into v_task from public.qorpera_folder_human_task_index
	where environment_id = v_lost.environment_id and id = v_lost.source_id and retired_at is null;
	if v_mark.id is null or v_task.id is null then refused := 'task_gone'; return; end if;
	if (v_mark.reason = 'overdue' and (v_task.status not in ('open', 'returned') or v_task.due_at <> v_mark.due_at))
		or exists (select 1 from jsonb_each(v_mark.expect) as expected
			where coalesce(to_jsonb(v_task) -> expected.key, 'null'::jsonb) is distinct from expected.value) then
		refused := 'task_changed'; return; end if;
	update public.qorpera_folder_human_task_wakes set state = 'pending', wake_id = null where id = v_mark.id;
	insert into public.qorpera_wake_occurrences(id, profile_id, environment_id, wake_kind, source_kind, source_id, staff_agent_id,
		requested_by_user_id, trigger_id, occurrence_key, scheduled_for, not_before)
	values (extensions.gen_random_uuid(), v_lost.profile_id, v_lost.environment_id, v_lost.wake_kind, v_lost.source_kind,
		v_lost.source_id, v_lost.staff_agent_id, v_lost.requested_by_user_id, v_lost.trigger_id,
		v_mark.occurrence_key || ':again:' || p_run_id::text, clock_timestamp(), clock_timestamp())
	returning * into v_next;
	if v_next.status = 'queued' then started_id := v_next.id; else refused := coalesce(v_next.blocked_reason, 'refused'); end if;
	update public.qorpera_folder_human_task_wakes set state = case when started_id is null then 'skipped' else 'woken' end,
		wake_id = started_id, problem = left(refused, 64), attempts = attempts + 1,
		last_attempt_at = clock_timestamp(), updated_at = clock_timestamp() where id = v_mark.id;
end $$;
revoke all on function public.qorpera_human_task_mark_key(text) from public, anon, authenticated, service_role;
revoke all on function public.qorpera_start_human_task_again(uuid) from public, anon, authenticated, service_role;

create function pg_temp.again5_replace(p_function regprocedure, p_edits text[])
returns void language plpgsql as $$
declare v_definition text := pg_get_functiondef(p_function); v_at integer;
begin
	if position('qorpera_human_task_mark_key' in v_definition) + position('qorpera_start_human_task_again' in v_definition) > 0 then
		raise exception '20261001505000 is already in %', p_function; end if;
	for v_at in 1 .. array_length(p_edits, 1) loop
		if (length(v_definition) - length(replace(v_definition, p_edits[v_at][1], ''))) / length(p_edits[v_at][1]) <> 1 then
			raise exception '20261001505000 anchor differs in %: %', p_function, left(p_edits[v_at][1], 80); end if;
		v_definition := replace(v_definition, p_edits[v_at][1], p_edits[v_at][2]);
	end loop;
	execute v_definition;
end $$;

select pg_temp.again5_replace('public.qorpera_folder_human_task_wake_marker(public.qorpera_wake_occurrences)'::regprocedure, array[
	array['m.occurrence_key = p_wake.occurrence_key', 'm.occurrence_key = public.qorpera_human_task_mark_key(p_wake.occurrence_key)']]);

select pg_temp.again5_replace('public.qorpera_pin_wake_occurrence()'::regprocedure, array[
	array['and m.occurrence_key = new.occurrence_key and m.task_id = new.source_id',
		'and m.occurrence_key = public.qorpera_human_task_mark_key(new.occurrence_key) and m.task_id = new.source_id']]);

select pg_temp.again5_replace('public.qorpera_folder_read_wake(jsonb)'::regprocedure, array[
	array['where m.environment_id = v_wake.environment_id and m.occurrence_key = v_wake.occurrence_key;',
		'where m.environment_id = v_wake.environment_id and m.occurrence_key = public.qorpera_human_task_mark_key(v_wake.occurrence_key);'],
	array[$$'occurrenceKey',v_wake.occurrence_key)$$, $$'occurrenceKey',case when v_wake.source_kind = 'human-task'
			then public.qorpera_human_task_mark_key(v_wake.occurrence_key) else v_wake.occurrence_key end)$$]]);

select pg_temp.again5_replace('public.qorpera_note_lost_handoff()'::regprocedure, array[
	array[$$wake.source_kind in ('coworker', 'worker-completion', 'machine-event')$$,
		$$wake.source_kind in ('coworker', 'worker-completion', 'machine-event', 'human-task')$$]]);

select pg_temp.again5_replace('public.qorpera_lost_handoffs_company(uuid,integer)'::regprocedure, array[
	array[$$	begin
		perform public.qorpera_folder_company_enter($$, $$	select v_targets || coalesce(jsonb_agg(distinct jsonb_build_object('rank', 5, 'tbl', 'qorpera_folder_human_task_index',
		'key', v_env::text || ':' || wake.source_id::text, 'mode', 'share')), '[]'::jsonb) into v_targets
	from public.qorpera_wake_occurrences as wake where wake.run_id = any(v_ids) and wake.source_kind = 'human-task';
	begin
		perform public.qorpera_folder_company_enter($$],
	array[$$if v_lost.kind <> 'coworker' then$$, $$if v_lost.kind not in ('coworker', 'human-task') then$$],
	array[$$						v_next := public.qorpera_start_wake_again(v_lost.run_id, v_work is not null);
						if v_next.status = 'queued' then$$, $$						if v_lost.kind = 'human-task' then
							select again.started_id, again.refused into v_next_id, v_reason
							from public.qorpera_start_human_task_again(v_lost.run_id) as again;
						else
							v_next := public.qorpera_start_wake_again(v_lost.run_id, v_work is not null);
						end if;
						if v_lost.kind = 'human-task' then null;
						elsif v_next.status = 'queued' then$$]]);

drop function pg_temp.again5_replace(regprocedure, text[]);
comment on table public.qorpera_lost_handoffs is
	'20261001503000: one-time work whose run failed for good, and what became of it: started again (next_id) or closed (reason). '
	'Since 20261001505000 a human task''s wake too.';
