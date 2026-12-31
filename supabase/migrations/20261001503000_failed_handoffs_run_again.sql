set local lock_timeout = '3s';

do $$ begin
	if not exists (select 1 from pg_attribute where attrelid = 'public.qorpera_swarm_tasks'::regclass and attname = 'asked_by_run_id'
		and not attisdropped) then
		raise exception '20261001503000 needs 20261001004000_fill_places'; end if;
end $$;

create table public.qorpera_lost_handoffs (
	run_id uuid primary key references public.qorpera_execution_runs(id) on delete cascade,
	profile_id uuid not null references public.qorpera_profiles(id) on delete cascade,
	kind text not null check (kind in ('first-run', 'coworker', 'worker-completion', 'machine-event')),
	attempt smallint not null check (attempt between 1 and 4),
	state text not null default 'waiting' check (state in ('waiting', 'started', 'closed')),
	due_at timestamptz not null,
	reason text check (char_length(reason) between 1 and 300),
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
	'20261001503000: one-time work whose run failed for good, and what became of it: started again (next_id) or closed (reason).';

create function public.qorpera_note_lost_handoff()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
	v_run public.qorpera_execution_runs%rowtype;
	v_kind text;
	v_attempt integer;
	v_now timestamptz := clock_timestamp();
begin
	begin
		select * into v_run from public.qorpera_execution_runs where id = new.run_id;
		select case when wake.wake_kind = 'first-run' then 'first-run'
			when wake.source_kind in ('coworker', 'worker-completion', 'machine-event') then wake.source_kind end
		into v_kind from public.qorpera_wake_occurrences as wake where wake.run_id = v_run.id;
		if v_kind is null then return null; end if;
		select coalesce(max(before.attempt), 0) + 1 into v_attempt
		from public.qorpera_lost_handoffs as before where before.next_id = v_run.source_id;
		insert into public.qorpera_lost_handoffs(run_id, profile_id, kind, attempt, state, due_at, reason, settled_at)
		values (v_run.id, v_run.profile_id, v_kind, v_attempt, case when v_attempt > 3 then 'closed' else 'waiting' end,
			v_now + case v_attempt when 1 then interval '2 minutes' when 2 then interval '15 minutes' else interval '2 hours' end,
			case when v_attempt > 3 then 'tries_used' end, case when v_attempt > 3 then v_now end)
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

create index qorpera_surface_sessions_parent_run on public.qorpera_surface_sessions(parent_run_id) where parent_run_id is not null;

create function public.qorpera_run_started_interface_work(p_run_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	-- WHY: these tools leave no operation receipt. A task names the run that asked for it; a mission without tasks names
	-- only its agent, so one made for the agent while the run lived counts as the run's.
	select exists (select 1 from public.qorpera_surface_sessions as session where session.parent_run_id = p_run_id)
		or exists (select 1 from public.qorpera_swarm_tasks as task where task.asked_by_run_id = p_run_id)
		or exists (select 1 from public.qorpera_execution_runs as run
			join public.qorpera_runner_jobs as job on job.id = run.job_id
			join public.qorpera_missions as mission on mission.profile_id = run.profile_id and mission.owner_agent_id = run.staff_agent_id
			where run.id = p_run_id and mission.created_at between run.created_at and coalesce(job.finished_at, clock_timestamp()))
		or exists (select 1 from public.qorpera_execution_runs as run
			join public.qorpera_memory_run_steps as step on step.environment_id = run.environment_id and step.run_id = run.id
			where run.id = p_run_id and step.tool in ('start_surface_session', 'steer_surface_session', 'cancel_surface_session_turn',
				'propose_surface', 'create_surface', 'archive_surface', 'configure_surface_runtime', 'manage_surface_automation',
				'data_change', 'data_apply', 'manage_mail', 'to_prove'))
$$;

create function public.qorpera_lost_handoff_work(p_run_id uuid)
returns text language sql stable security definer set search_path = '' as $$
	select case
		when exists (select 1 from public.qorpera_execution_run_events as resolved where resolved.run_id = p_run_id
			and resolved.event_type in ('recovery_released', 'recovery_discarded')) then 'resolved'
		when exists (select 1 from public.qorpera_agent_sends as send where send.run_id = p_run_id and send.phase = 'final')
			then 'answered'
		when exists (select 1 from public.qorpera_action_reviews as review where review.run_id = p_run_id and review.decision = 'ask')
			or exists (select 1 from public.qorpera_company_proposals as proposal where proposal.execution_kind = 'run'
				and proposal.execution_id = p_run_id and proposal.status = 'open') then 'a_person_decides'
		when exists (select 1 from public.qorpera_run_operation_receipts as receipt where receipt.run_id = p_run_id
				and receipt.status <> 'completed')
			or exists (select 1 from public.qorpera_company_home_sessions as home where home.run_id = p_run_id)
			or exists (select 1 from public.qorpera_phone_calls as call where call.run_id = p_run_id)
			or public.qorpera_run_started_interface_work(p_run_id) then 'outcome_unknown'
		when exists (select 1 from public.qorpera_run_operation_receipts as receipt where receipt.run_id = p_run_id)
			or exists (select 1 from public.qorpera_folder_commits as saved where saved.run_id = p_run_id)
			or exists (select 1 from public.qorpera_company_mail_outbox as mail where mail.run_id = p_run_id)
			then 'work_saved'
		end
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

create function public.qorpera_start_wake_again(p_run_id uuid, p_continue boolean)
returns public.qorpera_wake_occurrences language plpgsql security definer set search_path = '' as $$
declare
	v_lost public.qorpera_wake_occurrences%rowtype;
	v_next public.qorpera_wake_occurrences%rowtype;
	v_parent uuid;
begin
	select * into strict v_lost from public.qorpera_wake_occurrences where run_id = p_run_id;
	-- WHY: a run that follows the failed run itself is shown what that run finished and told to do only the rest.
	v_parent := case when p_continue then p_run_id else v_lost.parent_run_id end;
	insert into public.qorpera_wake_occurrences(id, profile_id, environment_id, wake_kind, source_kind, source_id, staff_agent_id,
		parent_run_id, sponsor_binding_id, sponsor_version, session_id, trigger_id, occurrence_key, scheduled_for, not_before, payload)
	values (extensions.gen_random_uuid(), v_lost.profile_id, v_lost.environment_id, v_lost.wake_kind, v_lost.source_kind,
		v_lost.source_id, v_lost.staff_agent_id, v_parent, v_lost.sponsor_binding_id, v_lost.sponsor_version, v_lost.session_id,
		v_lost.trigger_id, v_lost.source_kind || ':again:' || p_run_id::text, clock_timestamp(), clock_timestamp(),
		case when p_continue then jsonb_set(v_lost.payload, '{parentRunId}', to_jsonb(p_run_id)) else v_lost.payload end)
	returning * into v_next;
	if v_next.status = 'queued' then
		update public.qorpera_runtime_workers set completion_occurrence_id = v_next.id
		where profile_id = v_lost.profile_id and completion_occurrence_id = v_lost.id;
		update public.qorpera_company_machine_events set occurrence_id = v_next.id where occurrence_id = v_lost.id;
	end if;
	return v_next;
end $$;

create function public.qorpera_lost_handoffs_company(p_profile_id uuid, p_limit integer default 16)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '2s' as $$
declare
	v_env uuid;
	v_ids uuid[];
	v_targets jsonb;
	v_lost public.qorpera_lost_handoffs%rowtype;
	v_work text;
	v_parent_state text;
	v_next public.qorpera_wake_occurrences%rowtype;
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
		v_next_id := null; v_reason := null; v_later := null;
		v_work := public.qorpera_lost_handoff_work(v_lost.run_id);
		if v_lost.created_at < clock_timestamp() - interval '7 days' then
			v_reason := 'too_old';
		elsif v_work is not null and not (v_work = 'work_saved' and v_lost.kind = 'worker-completion' and v_lost.attempt < 3) then
			v_reason := v_work;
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
					if v_lost.kind <> 'coworker' then
						select public.qorpera_folder_parent_continuation(case when v_work is null then wake.parent_run_id else wake.run_id end,
							wake.source_kind) into v_parent_state
						from public.qorpera_wake_occurrences as wake where wake.run_id = v_lost.run_id;
						if v_parent_state in ('pending', 'running') then v_later := interval '5 minutes';
						elsif v_parent_state <> 'ready' then v_reason := v_parent_state; end if;
					end if;
					if v_later is null and v_reason is null then
						if not v_admitted then
							perform public.qorpera_folder_admit_wakes(p_profile_id);
							v_admitted := true;
						end if;
						v_next := public.qorpera_start_wake_again(v_lost.run_id, v_work is not null);
						if v_next.status = 'queued' then v_next_id := v_next.id;
						else v_reason := coalesce(v_next.blocked_reason, 'refused'); end if;
					end if;
				end if;
			exception
				when lock_not_available or deadlock_detected then v_later := interval '1 minute';
				-- WHY: a login or a person that is gone may come back within the seven days, so this waits and asks again.
				when insufficient_privilege then v_later := interval '1 hour'; v_reason := left(sqlerrm, 300);
				when others then v_reason := left(sqlstate || ': ' || sqlerrm, 300);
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
	foreach v_function in array array['public.qorpera_note_lost_handoff()', 'public.qorpera_run_started_interface_work(uuid)',
		'public.qorpera_lost_handoff_work(uuid)',
		'public.qorpera_start_first_run_again(uuid)', 'public.qorpera_start_wake_again(uuid,boolean)',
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
