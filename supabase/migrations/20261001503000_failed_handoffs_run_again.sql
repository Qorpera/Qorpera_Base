set local lock_timeout = '3s';

create table public.qorpera_lost_handoffs (
	run_id uuid primary key references public.qorpera_execution_runs(id) on delete cascade,
	profile_id uuid not null references public.qorpera_profiles(id) on delete cascade,
	kind text not null check (kind in ('first-run', 'coworker', 'worker-completion', 'machine-event', 'human-task')),
	attempt smallint not null check (attempt between 1 and 4),
	state text not null default 'waiting' check (state in ('waiting', 'started', 'closed')),
	due_at timestamptz not null,
	reason text check (reason ~ '^[a-z_]{1,40}$'),
	next_id uuid unique,
	created_at timestamptz not null default clock_timestamp(),
	settled_at timestamptz,
	check ((state = 'waiting') = (settled_at is null)),
	check ((state = 'started') = (next_id is not null)),
	check (state <> 'closed' or reason is not null)
);
create index qorpera_lost_handoffs_due on public.qorpera_lost_handoffs(due_at, run_id) where state = 'waiting';
create index qorpera_lost_handoffs_company on public.qorpera_lost_handoffs(profile_id, created_at desc);
alter table public.qorpera_lost_handoffs enable row level security;
revoke all on public.qorpera_lost_handoffs from public, anon, authenticated, service_role;
comment on table public.qorpera_lost_handoffs is
	'20261001503000: one-time work whose run failed for good, and what became of it: started again (next_id) or closed (reason). '
	'Only a run that never began to work starts again.';

create function public.qorpera_run_never_began(p_run_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	-- WHY: the runtime writes this event, and waits for the answer, before it sends the model anything; only this event
	-- has a schema. A run that is not there counts as begun.
	select exists (select 1 from public.qorpera_execution_runs as run where run.id = p_run_id)
		and not exists (select 1 from public.qorpera_execution_run_events as started where started.run_id = p_run_id
			and started.event_type = 'runner_started' and started.payload ? 'schema')
$$;

create function public.qorpera_note_lost_handoff()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
	v_run public.qorpera_execution_runs%rowtype;
	v_kind text;
	v_attempt integer;
	v_reason text;
	v_now timestamptz := clock_timestamp();
begin
	begin
		select * into v_run from public.qorpera_execution_runs where id = new.run_id;
		select case when wake.wake_kind = 'first-run' then 'first-run'
			when wake.source_kind in ('coworker', 'worker-completion', 'machine-event', 'human-task') then wake.source_kind end
		into v_kind from public.qorpera_wake_occurrences as wake where wake.run_id = v_run.id;
		if v_kind is null then return null; end if;
		select coalesce(max(before.attempt), 0) + 1 into v_attempt
		from public.qorpera_lost_handoffs as before where before.next_id = v_run.source_id;
		v_reason := case when public.qorpera_run_never_began(v_run.id) is not true then 'had_begun' when v_attempt > 3 then 'tries_used' end;
		insert into public.qorpera_lost_handoffs(run_id, profile_id, kind, attempt, state, due_at, reason, settled_at)
		values (v_run.id, v_run.profile_id, v_kind, v_attempt, case when v_reason is null then 'waiting' else 'closed' end,
			v_now + case v_attempt when 1 then interval '2 minutes' when 2 then interval '15 minutes' else interval '2 hours' end,
			v_reason, case when v_reason is not null then v_now end)
		on conflict (run_id) do nothing;
	exception when others then
		-- WHY: a run must always be able to end, even when what it leaves cannot be noted.
		raise warning '20261001503000: the lost handoff of run % was not noted: %', new.run_id, sqlerrm;
	end;
	return null;
end $$;

create trigger qorpera_runner_jobs_lost_handoff
	after update of status on public.qorpera_runner_jobs
	for each row when (new.status = 'failed' and old.status is distinct from 'failed' and new.run_id is not null)
	execute function public.qorpera_note_lost_handoff();

create function public.qorpera_lost_handoff_settled(p_run_id uuid)
returns text language sql stable security definer set search_path = '' as $$
	-- WHY: a first run and a human task start again in a chain of their own, so a Stop of an earlier try is looked for too.
	with recursive tries as (
		select run.id, run.source_id from public.qorpera_execution_runs as run where run.id = p_run_id
		union select run.id, run.source_id from tries join public.qorpera_lost_handoffs as before on before.next_id = tries.source_id
			join public.qorpera_execution_runs as run on run.id = before.run_id
	)
	select case when exists (select 1 from tries where public.qorpera_run_chain_stopped(tries.id)) then 'stopped_by_a_member'
		when exists (select 1 from public.qorpera_execution_run_events as resolved where resolved.run_id = p_run_id
			and resolved.event_type in ('recovery_released', 'recovery_discarded')) then 'resolved' end
$$;

create function public.qorpera_start_first_run_again(p_run_id uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
	v_run public.qorpera_execution_runs%rowtype;
	v_request public.qorpera_session_turn_requests%rowtype;
	v_retry uuid := extensions.gen_random_uuid();
	v_changed integer;
begin
	select run.* into v_run from public.qorpera_execution_runs as run
	join public.qorpera_runner_jobs as job on job.id = run.job_id and job.status = 'failed'
	where run.id = p_run_id and run.source_kind = 'session_turn'
	for update of run, job skip locked;
	if not found then return null; end if;
	select request.* into v_request from public.qorpera_session_turn_requests as request
	join public.qorpera_shared_sessions as session on session.id = request.session_id and session.status = 'open'
	where request.id = v_run.source_id and request.run_id = v_run.id and request.status = 'materialized'
		and request.session_id = v_run.session_id and array[request.input_id] = v_run.input_ids;
	if not found then raise exception 'The first run can no longer start' using errcode = '55000'; end if;
	update public.qorpera_session_inputs set execution_run_id = null, failed_at = null, failure_reason = null
	where id = any(v_run.input_ids) and execution_run_id = v_run.id and completed_at is null;
	get diagnostics v_changed = row_count;
	if v_changed <> cardinality(v_run.input_ids) then
		raise exception 'The first run can no longer start' using errcode = '55000'; end if;
	insert into public.qorpera_execution_run_events(run_id, event_type, payload)
	values (v_run.id, 'recovery_released', jsonb_build_object('action', 'retry', 'resolved_by_user_id', null,
		'retry_turn_request_id', v_retry, 'reason', 'lost_handoff'));
	insert into public.qorpera_session_turn_requests(id, profile_id, session_id, client_request_id, input_id,
		requested_by_user_id, sponsor_mode, sponsor_binding_id, sponsor_version, sponsored_by_user_id,
		requested_sponsor_user_id, compute_identity_id, logical_computer_id, worker_class, required_capability, job_type,
		publication_mode, review_policy_key, reviewer_staff_ids, status, sponsored_at, initial_execution_selection,
		retry_of_request_id)
	values (v_retry, v_request.profile_id, v_request.session_id, v_retry, v_request.input_id,
		v_request.requested_by_user_id, v_request.sponsor_mode, v_request.sponsor_binding_id, v_request.sponsor_version,
		v_request.sponsored_by_user_id, v_request.requested_sponsor_user_id, v_request.compute_identity_id,
		v_request.logical_computer_id, v_request.worker_class, v_request.required_capability, v_request.job_type,
		v_request.publication_mode, v_request.review_policy_key, v_request.reviewer_staff_ids, 'queued',
		v_request.sponsored_at, v_request.initial_execution_selection, v_request.id);
	return v_retry;
end $$;

create function public.qorpera_start_wake_again(p_run_id uuid, out started_id uuid, out refused text)
language plpgsql security definer set search_path = '' as $$
declare
	v_lost public.qorpera_wake_occurrences%rowtype;
	v_next public.qorpera_wake_occurrences%rowtype;
begin
	select * into strict v_lost from public.qorpera_wake_occurrences where run_id = p_run_id;
	insert into public.qorpera_wake_occurrences(id, profile_id, environment_id, wake_kind, source_kind, source_id, staff_agent_id,
		parent_run_id, sponsor_binding_id, sponsor_version, session_id, trigger_id, occurrence_key, scheduled_for, not_before, payload)
	values (extensions.gen_random_uuid(), v_lost.profile_id, v_lost.environment_id, v_lost.wake_kind, v_lost.source_kind,
		v_lost.source_id, v_lost.staff_agent_id, v_lost.parent_run_id, v_lost.sponsor_binding_id, v_lost.sponsor_version, v_lost.session_id,
		v_lost.trigger_id, v_lost.source_kind || ':again:' || p_run_id::text, clock_timestamp(), clock_timestamp(), v_lost.payload)
	returning * into v_next;
	if v_next.status <> 'queued' then
		refused := public.qorpera_self_building_word('not_started', v_next.blocked_reason); return; end if;
	started_id := v_next.id;
	update public.qorpera_runtime_workers set completion_occurrence_id = v_next.id
	where profile_id = v_lost.profile_id and completion_occurrence_id = v_lost.id;
	update public.qorpera_company_machine_events set occurrence_id = v_next.id where occurrence_id = v_lost.id;
end $$;

create function public.qorpera_human_task_mark_key(p_occurrence_key text)
returns text language sql immutable parallel safe set search_path = '' as $$
	select split_part(p_occurrence_key, ':again:', 1)
$$;
comment on function public.qorpera_human_task_mark_key(text) is
	'20261001503000: the key of the mark a human task''s wake was made from. A wake that starts again after a failed run has '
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
	if v_next.status = 'queued' then started_id := v_next.id; else refused := public.qorpera_self_building_word('not_started', v_next.blocked_reason); end if;
	update public.qorpera_folder_human_task_wakes set state = case when started_id is null then 'skipped' else 'woken' end,
		wake_id = started_id, problem = refused, attempts = attempts + 1,
		last_attempt_at = clock_timestamp(), updated_at = clock_timestamp() where id = v_mark.id;
end $$;
create function pg_temp.again_replace(p_function regprocedure, p_edits text[])
returns void language plpgsql as $$
declare v_definition text := pg_get_functiondef(p_function); v_at integer;
begin
	if position('qorpera_human_task_mark_key' in v_definition) > 0 then
		raise exception '20261001503000 is already in %', p_function; end if;
	for v_at in 1 .. array_length(p_edits, 1) loop
		if (length(v_definition) - length(replace(v_definition, p_edits[v_at][1], ''))) / length(p_edits[v_at][1]) <> 1 then
			raise exception '20261001503000 anchor differs in %: %', p_function, left(p_edits[v_at][1], 80); end if;
		v_definition := replace(v_definition, p_edits[v_at][1], p_edits[v_at][2]);
	end loop;
	execute v_definition;
end $$;

select pg_temp.again_replace('public.qorpera_folder_human_task_wake_marker(public.qorpera_wake_occurrences)'::regprocedure, array[
	array['m.occurrence_key = p_wake.occurrence_key', 'm.occurrence_key = public.qorpera_human_task_mark_key(p_wake.occurrence_key)']]);

select pg_temp.again_replace('public.qorpera_pin_wake_occurrence()'::regprocedure, array[
	array['and m.occurrence_key = new.occurrence_key and m.task_id = new.source_id',
		'and m.occurrence_key = public.qorpera_human_task_mark_key(new.occurrence_key) and m.task_id = new.source_id']]);

select pg_temp.again_replace('public.qorpera_folder_read_wake(jsonb)'::regprocedure, array[
	array['where m.environment_id = v_wake.environment_id and m.occurrence_key = v_wake.occurrence_key;',
		'where m.environment_id = v_wake.environment_id and m.occurrence_key = public.qorpera_human_task_mark_key(v_wake.occurrence_key);'],
	array[$$'occurrenceKey',v_wake.occurrence_key)$$, $$'occurrenceKey',case when v_wake.source_kind = 'human-task'
			then public.qorpera_human_task_mark_key(v_wake.occurrence_key) else v_wake.occurrence_key end)$$]]);

drop function pg_temp.again_replace(regprocedure, text[]);

create function public.qorpera_lost_handoffs_company(p_profile_id uuid, p_limit integer default 16)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '2s' as $$
declare
	v_env uuid;
	v_ids uuid[];
	v_targets jsonb;
	v_lost public.qorpera_lost_handoffs%rowtype;
	v_parent_state text;
	v_next_id uuid;
	v_reason text;
	v_later interval;
	v_started integer := 0;
	v_closed integer := 0;
	v_later_count integer := 0;
	v_admitted boolean := false;
	v_unproven integer;
	v_last_start timestamptz;
begin
	if p_limit is null or p_limit not between 1 and 16 then
		raise exception 'Lost handoff limit is invalid' using errcode = '22023'; end if;
	select environment_id into v_env from public.qorpera_company_files where profile_id = p_profile_id and core = 'folder-v2';
	if v_env is null or public.qorpera_company_deleting(p_profile_id) then return jsonb_build_object('state', 'unavailable'); end if;
	select coalesce(array_agg(due.run_id), '{}') into v_ids from (select lost.run_id from public.qorpera_lost_handoffs as lost
		where lost.profile_id = p_profile_id and lost.state = 'waiting' and lost.due_at <= clock_timestamp()
		order by lost.due_at, lost.run_id limit p_limit) as due;
	if cardinality(v_ids) = 0 then return jsonb_build_object('state', 'idle'); end if;

	select coalesce(jsonb_agg(distinct target), '[]'::jsonb) into v_targets
	from public.qorpera_execution_runs as run
	cross join lateral (values
		(jsonb_build_object('rank', 1, 'tbl', 'qorpera_profile_members',
			'key', p_profile_id::text || ':' || run.requested_by_user_id::text, 'mode', 'keyshare')),
		(jsonb_build_object('rank', 2, 'tbl', 'qorpera_profile_staff',
			'key', p_profile_id::text || ':' || run.staff_agent_id::text, 'mode', 'keyshare')),
		(jsonb_build_object('rank', 3, 'tbl', 'qorpera_staff_execution_authorities',
			'key', p_profile_id::text || ':' || run.staff_agent_id::text, 'mode', 'keyshare'))) as wanted(target)
	where run.id = any(v_ids) and run.requested_by_user_id is not null and run.staff_agent_id is not null;
	select v_targets || coalesce(jsonb_agg(jsonb_build_object('rank', 5, 'tbl', 'qorpera_runtime_workers',
		'key', worker.id::text, 'mode', 'update')), '[]'::jsonb) into v_targets
	from public.qorpera_wake_occurrences as wake
	join public.qorpera_runtime_workers as worker on worker.profile_id = wake.profile_id and worker.completion_occurrence_id = wake.id
	where wake.run_id = any(v_ids);
	select v_targets || coalesce(jsonb_agg(distinct jsonb_build_object('rank', 5, 'tbl', 'qorpera_folder_human_task_index',
		'key', v_env::text || ':' || wake.source_id::text, 'mode', 'share')), '[]'::jsonb) into v_targets
	from public.qorpera_wake_occurrences as wake where wake.run_id = any(v_ids) and wake.source_kind = 'human-task';
	begin
		perform public.qorpera_folder_company_enter(v_env, p_profile_id, v_targets, true);
	exception
		when object_not_in_prerequisite_state then return jsonb_build_object('state', 'paused');
		when lock_not_available or deadlock_detected then return jsonb_build_object('state', 'busy');
	end;
	perform 1 from public.qorpera_shared_sessions as session where session.id in (select run.session_id
		from public.qorpera_execution_runs as run where run.id = any(v_ids)) order by session.id for no key update;

	select count(*), max(tried.settled_at) into v_unproven, v_last_start from public.qorpera_lost_handoffs as tried
	where tried.profile_id = p_profile_id and tried.state = 'started' and tried.settled_at > coalesce((
		select max(worked.settled_at) from public.qorpera_lost_handoffs as worked
		join public.qorpera_execution_runs as run on run.profile_id = worked.profile_id and run.source_kind in ('wake', 'session_turn')
			and run.source_id = worked.next_id
		join public.qorpera_runner_jobs as job on job.id = run.job_id and job.status = 'completed'
		where worked.profile_id = p_profile_id and worked.state = 'started' and worked.settled_at > clock_timestamp() - interval '1 day'),
		clock_timestamp() - interval '1 day');

	for v_lost in select lost.* from public.qorpera_lost_handoffs as lost where lost.run_id = any(v_ids) and lost.state = 'waiting'
		order by (lost.kind <> 'first-run'), lost.due_at, lost.run_id for update skip locked
	loop
		v_next_id := null; v_later := null;
		v_reason := public.qorpera_lost_handoff_settled(v_lost.run_id);
		if v_reason is not null then null;
		elsif v_lost.created_at < clock_timestamp() - interval '7 days' then v_reason := 'too_old';
		elsif v_unproven >= 6 and v_last_start > clock_timestamp() - interval '1 hour' then
			-- WHY: when nothing started again has worked yet, the fault is the company's and more tries only burn its plan.
			v_later := interval '10 minutes';
			v_reason := 'nothing_works';
		else
			begin
				if v_lost.kind = 'first-run' then
					v_next_id := public.qorpera_start_first_run_again(v_lost.run_id);
					if v_next_id is null then v_later := interval '1 minute'; end if;
				else
					if v_lost.kind in ('worker-completion', 'machine-event') then
						select public.qorpera_folder_parent_continuation(wake.parent_run_id, wake.source_kind) into v_parent_state
						from public.qorpera_wake_occurrences as wake where wake.run_id = v_lost.run_id;
						if v_parent_state in ('pending', 'running') then v_later := interval '5 minutes';
						elsif v_parent_state = 'stopped' then v_reason := 'stopped_by_a_member';
						elsif v_parent_state <> 'ready' then v_reason := 'could_not_start'; end if;
					end if;
					if v_later is null and v_reason is null then
						if not v_admitted then
							perform public.qorpera_folder_admit_wakes(p_profile_id);
							v_admitted := true;
						end if;
						if v_lost.kind = 'human-task' then
							select again.started_id, again.refused into v_next_id, v_reason
							from public.qorpera_start_human_task_again(v_lost.run_id) as again;
						else
							select again.started_id, again.refused into v_next_id, v_reason
							from public.qorpera_start_wake_again(v_lost.run_id) as again;
						end if;
					end if;
				end if;
			exception
				when lock_not_available or deadlock_detected then v_later := interval '1 minute';
				-- WHY: a login or a person that is gone may come back within the seven days, so this waits and asks again.
				when insufficient_privilege then v_later := interval '1 hour'; v_reason := public.qorpera_self_building_word('not_started', sqlerrm);
				when others then
					raise warning '20261001503000: the lost handoff of run % cannot start: % %', v_lost.run_id, sqlstate, sqlerrm;
					v_reason := 'could_not_start';
			end;
		end if;
		if v_next_id is not null then
			update public.qorpera_lost_handoffs set state = 'started', next_id = v_next_id, reason = null, settled_at = clock_timestamp()
			where run_id = v_lost.run_id;
			v_started := v_started + 1;
			v_unproven := v_unproven + 1;
			v_last_start := clock_timestamp();
		elsif v_later is not null then
			update public.qorpera_lost_handoffs set due_at = clock_timestamp() + v_later, reason = v_reason where run_id = v_lost.run_id;
			v_later_count := v_later_count + 1;
		else
			update public.qorpera_lost_handoffs set state = 'closed', reason = v_reason, settled_at = clock_timestamp()
			where run_id = v_lost.run_id;
			v_closed := v_closed + 1;
		end if;
	end loop;
	return jsonb_build_object('state', 'done', 'started', v_started, 'closed', v_closed, 'later', v_later_count);
end $$;

create function public.qorpera_start_lost_handoffs(p_companies integer default 25)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
	v_company uuid;
	v_result jsonb;
	v_started integer := 0;
	v_failed integer := 0;
begin
	for v_company in select lost.profile_id from public.qorpera_lost_handoffs as lost
		where lost.state = 'waiting' and lost.due_at <= clock_timestamp()
			and not public.qorpera_company_execution_paused(lost.profile_id)
		group by lost.profile_id order by min(lost.due_at), lost.profile_id limit p_companies
	loop
		begin
			v_result := public.qorpera_lost_handoffs_company(v_company);
			v_started := v_started + coalesce((v_result ->> 'started')::integer, 0);
		exception when others then
			raise warning '20261001503000: the lost handoffs of company % wait: % %', v_company, sqlstate, sqlerrm;
			v_failed := v_failed + 1;
		end;
	end loop;
	return jsonb_build_object('schema', 'qorpera.lost-handoffs/v1', 'started', v_started, 'failedCompanies', v_failed);
end $$;

do $$
declare v_function regprocedure;
begin
	foreach v_function in array array['public.qorpera_run_never_began(uuid)', 'public.qorpera_note_lost_handoff()',
		'public.qorpera_lost_handoff_settled(uuid)', 'public.qorpera_start_first_run_again(uuid)', 'public.qorpera_start_wake_again(uuid)',
		'public.qorpera_human_task_mark_key(text)', 'public.qorpera_start_human_task_again(uuid)',
		'public.qorpera_lost_handoffs_company(uuid,integer)', 'public.qorpera_start_lost_handoffs(integer)']::regprocedure[] loop
		execute format('revoke all on function %s from public, anon, authenticated, service_role', v_function);
	end loop;
	if to_regnamespace('cron') is null or to_regprocedure('cron.schedule(text,text,text)') is null then
		raise notice 'Lost handoffs are not scheduled: pg_cron is not installed here';
		return;
	end if;
	begin
		perform cron.schedule('qorpera-lost-handoffs', '* * * * *', 'select public.qorpera_start_lost_handoffs()');
		perform cron.schedule('qorpera-lost-handoffs-log', '35 3 * * *',
			$q$delete from cron.job_run_details where jobid = (select jobid from cron.job where jobname = 'qorpera-lost-handoffs')
				and end_time < now() - interval '1 day'$q$);
	exception when others then
		raise warning 'Lost handoffs are not scheduled (%): % may not use pg_cron', sqlerrm, current_user;
	end;
end $$;
