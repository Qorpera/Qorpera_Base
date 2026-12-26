set local lock_timeout = '3s';

alter table public.qorpera_claude_logins
	drop constraint qorpera_claude_logins_status_check,
	add constraint qorpera_claude_logins_status_check check (status in ('active', 'needs_sign_in', 'revoked')),
	drop constraint qorpera_claude_logins_in_use_active,
	add constraint qorpera_claude_logins_in_use_active check (not in_use or status <> 'revoked'),
	add column needs_sign_in_at timestamptz,
	add column model_limit_until timestamptz,
	add column replaced_by uuid references public.qorpera_claude_logins(id) on delete set null,
	add constraint qorpera_claude_logins_needs_sign_in check (status <> 'needs_sign_in' or (needs_sign_in_at is not null
		and key_id is null and encrypted_envelope is null and envelope_sha256 is null and revoked_at is null));
create index qorpera_claude_logins_needs_sign_in on public.qorpera_claude_logins(needs_sign_in_at)
	where status = 'needs_sign_in';
create index qorpera_runtime_workers_claude_login on public.qorpera_runtime_workers(claude_login_id)
	where claude_login_id is not null;

create function pg_temp.cls_replace(p_target regprocedure, p_old text, p_new text)
returns void language plpgsql as $$
declare v_definition text := pg_get_functiondef(p_target); v_found integer;
begin
	v_found := (length(v_definition) - length(replace(v_definition, p_old, ''))) / length(p_old);
	if v_found <> 1 then raise exception '20260930991000 anchor found % time(s) in %', v_found, p_target; end if;
	execute replace(v_definition, p_old, p_new);
end $$;

create function public.qorpera_claude_login_now(p_login_id uuid)
returns uuid language sql stable security definer set search_path = '' as $$
	with recursive chain as (
		select login.id, login.replaced_by from public.qorpera_claude_logins as login where login.id = p_login_id
		union
		select next.id, next.replaced_by from chain join public.qorpera_claude_logins as next on next.id = chain.replaced_by
	)
	select chain.id from chain where chain.replaced_by is null
$$;
create function public.qorpera_claude_worker_login_now(p_worker public.qorpera_runtime_workers)
returns uuid language sql stable security definer set search_path = '' as $$
	select case when p_worker.claude_login_id is not null then coalesce(
		case when p_worker.species = 'coding' then public.qorpera_binding_claude_login(p_worker.owner_sponsor_binding_id)
			else (select public.qorpera_binding_claude_login(run.sponsor_binding_id) from public.qorpera_execution_runs as run
				where run.id = p_worker.steering_run_id) end,
		public.qorpera_claude_login_now(p_worker.claude_login_id)) end
$$;

create function public.qorpera_run_claude_login(p_run public.qorpera_execution_runs)
returns public.qorpera_claude_logins language sql stable security definer set search_path = '' as $$
	select login.* from public.qorpera_execution_sponsor_versions as sponsor
	join public.qorpera_claude_login_links as link on link.connection_id = sponsor.provider_connection_id
	join public.qorpera_claude_logins as login on login.id = link.login_id
	where sponsor.binding_id = p_run.sponsor_binding_id and sponsor.version = p_run.sponsor_version
$$;

create function public.qorpera_run_waits_for_sign_in(p_run public.qorpera_execution_runs)
returns boolean language plpgsql stable security definer set search_path = '' as $$
begin
	return exists (select 1 from public.qorpera_execution_sponsor_versions as sponsor
		join public.qorpera_execution_sponsor_bindings as binding on binding.id = sponsor.binding_id
			and binding.profile_id = p_run.profile_id and binding.status = 'active'
		join public.qorpera_claude_login_links as link on link.connection_id = sponsor.provider_connection_id
			and link.profile_id = p_run.profile_id and link.owner_user_id = p_run.requested_by_user_id
		join public.qorpera_provider_connections as connection on connection.id = link.connection_id
			and connection.status = 'active'
		join public.qorpera_claude_logins as login on login.id = link.login_id
			and login.owner_user_id = link.owner_user_id and login.status = 'needs_sign_in'
		join public.qorpera_profile_members as member on member.profile_id = p_run.profile_id
			and member.user_id = link.owner_user_id and member.role in ('owner', 'admin', 'contributor')
		where sponsor.binding_id = p_run.sponsor_binding_id and sponsor.version = p_run.sponsor_version
			and login.principal_id = public.qorpera_company_account_vault(p_run.profile_id)
			and public.qorpera_claude_sign_in_open(p_run.profile_id, link.owner_user_id))
		and public.qorpera_run_autonomous_authority(p_run);
end $$;

create function public.qorpera_parent_waits_for_sign_in(p_run_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select coalesce((select public.qorpera_run_waits_for_sign_in(run) from public.qorpera_execution_runs as run
		where run.id = p_run_id), false)
$$;

create function public.qorpera_run_keeps_queue_day(p_run public.qorpera_execution_runs)
returns boolean language sql stable security definer set search_path = '' as $$
	select public.qorpera_run_waits_for_sign_in(p_run)
		or coalesce((public.qorpera_run_claude_login(p_run)).created_at > statement_timestamp() - interval '24 hours', false)
$$;

create function public.qorpera_run_sign_in_interrupted(p_run public.qorpera_execution_runs)
returns boolean language sql stable security definer set search_path = '' as $$
	select login.id is not null and not public.qorpera_run_had_effect(p_run.id)
		and (public.qorpera_run_waits_for_sign_in(p_run) or (login.status = 'active' and exists (
			select 1 from public.qorpera_native_provider_connection_leases as lease
			where lease.run_id = p_run.id and lease.created_at < login.created_at)))
	from public.qorpera_run_claude_login(p_run) as login
$$;

create or replace function public.qorpera_connection_login_pass_refused(p_connection_id uuid, p_connection_version bigint)
returns boolean language sql stable security definer set search_path = '' as $$
	select coalesce((select login.status = 'active' and login.refused_version is not distinct from login.current_version
			and login.refused_at > clock_timestamp() - interval '30 minutes'
		from public.qorpera_provider_connection_versions as version
		cross join lateral public.qorpera_capsule_model_login(version.credential_capsule_id) as login
		where version.connection_id = p_connection_id and version.version = p_connection_version), false)
		or exists (select 1 from public.qorpera_claude_login_links as link
			join public.qorpera_claude_logins as login on login.id = link.login_id
			join public.qorpera_provider_connections as connection on connection.id = link.connection_id
				and connection.status = 'active'
			where link.connection_id = p_connection_id and (login.status = 'needs_sign_in'
				or (login.status = 'active' and login.refused_version = login.version
					and login.refused_at > clock_timestamp() - interval '30 minutes')))
$$;

create or replace function public.qorpera_rate_limit_wait_until(p_job_id uuid)
returns timestamptz language plpgsql security definer set search_path = '' as $$
declare
	v_job public.qorpera_runner_jobs%rowtype;
	v_run public.qorpera_execution_runs%rowtype;
	v_signal public.qorpera_provider_connection_usage_signals%rowtype;
	v_claude public.qorpera_claude_logins%rowtype;
	v_waits integer;
begin
	select job.* into v_job from public.qorpera_runner_jobs as job where job.id = p_job_id;
	if not found or v_job.run_id is null or v_job.client_lease_id is null then return null; end if;
	select run.* into v_run from public.qorpera_execution_runs as run where run.id = v_job.run_id;
	if not found then return null; end if;
	v_claude := public.qorpera_run_claude_login(v_run);
	if v_claude.id is null and v_run.source_kind not in ('session_turn', 'room_delivery') then return null; end if;
	if public.qorpera_run_sign_in_interrupted(v_run) then return statement_timestamp() + interval '1 minute'; end if;
	select signal.* into v_signal from public.qorpera_provider_connection_usage_signals as signal
	where signal.run_id = v_run.id and signal.sponsor_version = v_run.sponsor_version
		and signal.signal_kind in ('rate_limited', 'sign_in_refused') and signal.assignment_id = v_job.client_lease_id
	order by signal.observed_at desc, signal.id
	limit 1;
	if not found or public.qorpera_run_had_effect(v_run.id) then return null; end if;
	if v_signal.signal_kind = 'sign_in_refused' and coalesce(v_claude.status, (select login.status
			from public.qorpera_provider_connection_versions as version
			cross join lateral public.qorpera_capsule_model_login(version.credential_capsule_id) as login
			where version.connection_id = v_signal.provider_connection_id
				and version.version = v_signal.provider_connection_version)) is distinct from 'active' then
		return null; end if;
	select count(*)::integer into v_waits from public.qorpera_execution_run_events as paused
	where paused.run_id = v_run.id and paused.event_type = 'run_paused'
		and paused.payload ->> 'pausedFor' in ('rate_limited', 'sign_in_refused');
	if v_waits >= coalesce((select settings.rate_limit_waits from public.qorpera_member_rate_limit_settings as settings), 0) then
		return null; end if;
	return greatest(
		statement_timestamp() + (array[1, 2, 4, 8, 15])[least(v_waits + 1, 5)] * interval '1 minute'
			* (0.8 + 0.4 * random()),
		case when v_signal.resets_at > statement_timestamp()
			then least(v_signal.resets_at, statement_timestamp() + interval '6 hours') end);
end $$;

create or replace function public.qorpera_rate_limit_wait_kind(p_job_id uuid)
returns text language sql stable security definer set search_path = '' as $$
	select coalesce((select 'sign_in_refused' from public.qorpera_runner_jobs as job
			join public.qorpera_execution_runs as run on run.id = job.run_id
			where job.id = p_job_id and public.qorpera_run_sign_in_interrupted(run)),
		(select signal.signal_kind
		from public.qorpera_runner_jobs as job
		join public.qorpera_execution_runs as run on run.id = job.run_id
		join public.qorpera_provider_connection_usage_signals as signal on signal.run_id = run.id
			and signal.sponsor_version = run.sponsor_version and signal.assignment_id = job.client_lease_id
			and signal.signal_kind in ('rate_limited', 'sign_in_refused')
		where job.id = p_job_id
		order by signal.observed_at desc, signal.id
		limit 1))
$$;

select pg_temp.cls_replace('public.qorpera_fail_runner_job(uuid,text,uuid,text,text,boolean)'::regprocedure,
	$old$		v_job.id, 'failed', v_error, p_retryable
$old$,
	$new$		v_job.id, 'failed', v_error, p_retryable or exists (select 1 from public.qorpera_execution_runs as run
			where run.id = v_job.run_id and public.qorpera_run_sign_in_interrupted(run))
$new$);

create function public.qorpera_claude_login_needs_sign_in()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	update public.qorpera_native_provider_connection_leases set status = 'revoked', released_at = statement_timestamp()
	where provider_connection_id in (select link.connection_id from public.qorpera_claude_login_links as link
		where link.login_id = new.id) and status = 'active';
	return null;
end $$;
create trigger qorpera_claude_login_needs_sign_in after update of status on public.qorpera_claude_logins
	for each row when (old.status = 'active' and new.status = 'needs_sign_in')
	execute function public.qorpera_claude_login_needs_sign_in();
drop trigger qorpera_claude_login_ended on public.qorpera_claude_logins;
create trigger qorpera_claude_login_ended after update of status on public.qorpera_claude_logins
	for each row when (old.status <> 'revoked' and new.status = 'revoked')
	execute function public.qorpera_claude_login_ended();

select pg_temp.cls_replace(
	'public.qorpera_release_claude_login_renewal(uuid,text,uuid,uuid,text)'::regprocedure,
	$old$set status = 'revoked', revoked_at = coalesce(revoked_at, v_now), key_id = null,$old$,
	$new$set status = 'needs_sign_in', needs_sign_in_at = v_now, key_id = null,$new$);

select pg_temp.cls_replace(
	'public.qorpera_release_claude_login_renewal(uuid,text,uuid,uuid,text)'::regprocedure,
	$old$		if v_login.in_use then
$old$, $new$		if v_login.in_use and not public.qorpera_active_bundle_claude_engine() then
			update public.qorpera_claude_logins set in_use = false
			where id = v_login.id and exists (select 1 from public.qorpera_claude_logins as other
				where other.owner_user_id = v_login.owner_user_id and other.status = 'active');
$new$);

create or replace function public.qorpera_claude_login_in_use_default()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	if new.status = 'revoked' then
		new.in_use := false;
	elsif new.status = 'active' and (tg_op = 'INSERT' or old.status <> 'active') and not new.in_use then
		perform pg_advisory_xact_lock(hashtextextended('qorpera.claude_logins:' || new.owner_user_id::text, 0));
		new.in_use := not exists (select 1 from public.qorpera_claude_logins as claude
			where claude.owner_user_id = new.owner_user_id and claude.in_use);
	end if;
	return new;
end $$;
create or replace function public.qorpera_claude_login_in_use_held()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	if exists (select 1 from public.qorpera_claude_logins as claude
			where claude.owner_user_id = new.owner_user_id and claude.status = 'active')
		and not exists (select 1 from public.qorpera_claude_logins as claude
			where claude.owner_user_id = new.owner_user_id and claude.in_use) then
		raise exception 'A member''s active Claude logins have one In use' using errcode = '23514'; end if;
	return null;
end $$;
select pg_temp.cls_replace(target.fn, target.old, target.new)
from (values ('public.qorpera_member_may_pick_claude(uuid,uuid)'::regprocedure,
		$old$login.owner_user_id = p_user_id and login.status = 'active')$old$,
		$new$login.owner_user_id = p_user_id and login.status = 'active' and login.in_use)$new$),
	('public.qorpera_member_claude_default_available(uuid,uuid)'::regprocedure,
		$old$login.owner_user_id = p_user_id and login.status = 'active')$old$,
		$new$login.owner_user_id = p_user_id and login.status = 'active' and login.in_use)$new$),
	('public.qorpera_claude_worker_member_problem(uuid,uuid)'::regprocedure,
		$old$		and login.status = 'active') then$old$,
		$new$		and login.status = 'active' and (login.in_use
			or login.id = public.qorpera_binding_claude_login(v_run.sponsor_binding_id))) then$new$)) as target(fn, old, new);

select pg_temp.cls_replace('public.qorpera_sign_out_claude_login(uuid,uuid)'::regprocedure, sides.old, sides.new)
from (values ($old$	if v_login.status = 'active' and v_login.in_use and$old$, $new$	if v_login.in_use and$new$),
	($old$	elsif v_login.status = 'active' and p_next$old$, $new$	elsif v_login.status <> 'revoked' and p_next$new$),
	($old$held.owner_user_id = v_user and held.status = 'active'$old$,
		$new$held.owner_user_id = v_user and held.status <> 'revoked'$new$),
	($old$	where id = v_login.id and status = 'active';$old$,
		$new$	where id = v_login.id and status <> 'revoked';$new$)) as sides(old, new);

select pg_temp.cls_replace('public.qorpera_claude_login_listed(public.qorpera_claude_logins)'::regprocedure,
	$old$		'inUse', p_login.in_use,
$old$,
	$new$		'inUse', p_login.in_use,
		'status', p_login.status,
$new$);
select pg_temp.cls_replace('public.qorpera_claude_logins_listed(uuid)'::regprocedure,
	$old$claude.status = 'active'$old$, $new$claude.status in ('active', 'needs_sign_in')$new$);

select pg_temp.cls_replace('public.qorpera_folder_worker_due(public.qorpera_runtime_workers)'::regprocedure,
	sides.old, sides.new)
from (values ($old$				and not public.qorpera_claude_worker_waits(p_worker)
$old$, $new$				and not public.qorpera_parent_waits_for_sign_in(p_worker.steering_run_id)
				and not public.qorpera_claude_worker_waits(p_worker)
$new$),
	($old$				and not public.qorpera_folder_worker_revival_pending(p_worker.steering_run_id)
$old$, $new$				and not public.qorpera_folder_worker_revival_pending(p_worker.steering_run_id)
				and not public.qorpera_parent_waits_for_sign_in(p_worker.steering_run_id)
$new$)) as sides(old, new);
select pg_temp.cls_replace('public.qorpera_folder_parent_continuation(uuid,text)'::regprocedure,
	$old$	return 'ready';
$old$, $new$	if public.qorpera_run_waits_for_sign_in(v_run) then return 'pending'; end if;
	return 'ready';
$new$);

create or replace function public.qorpera_claude_run_holds(p_owner_user_id uuid, p_login_id uuid default null,
	p_exclude_worker_id uuid default null)
returns integer language sql stable security definer set search_path = '' as $$
	select count(*)::integer
	from public.qorpera_claude_login_links as link
	join public.qorpera_claude_logins as login on login.id = link.login_id
	join public.qorpera_execution_sponsor_reservations as reservation
		on reservation.provider_connection_id = link.connection_id and reservation.status = 'reserved'
	where link.owner_user_id = p_owner_user_id and (link.login_id = p_login_id
			or (p_login_id is null and login.status <> 'needs_sign_in'))
		and not exists (select 1 from public.qorpera_wake_occurrences as wake
			join public.qorpera_runtime_workers as worker on worker.id = wake.source_id
			where wake.run_id = reservation.run_id and wake.source_kind = 'worker-dispatch'
				and (worker.id = p_exclude_worker_id or exists (select 1 from public.qorpera_claude_worker_leases as lease
					where lease.owner_user_id = p_owner_user_id and lease.worker_id = worker.id
						and public.qorpera_claude_worker_lease_live(lease))))
$$;
select pg_temp.cls_replace('public.qorpera_claude_worker_active_count(uuid,uuid)'::regprocedure,
	$old$			and public.qorpera_claude_worker_lease_live(lease))
		+$old$,
	$new$			and public.qorpera_claude_worker_lease_live(lease)
			and not exists (select 1 from public.qorpera_claude_logins as login
				where login.id = lease.claude_login_id and login.status = 'needs_sign_in'))
		+$new$);

create or replace function public.qorpera_claude_worker_lease_take(p_worker public.qorpera_runtime_workers, p_wake_id uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
	v_owner uuid := coalesce(p_worker.requested_by_user_id, p_worker.owner_user_id);
	v_login uuid;
	v_taken uuid;
	v_slot integer;
begin
	if p_worker.harness is distinct from 'claude-code' or v_owner is null or p_wake_id is null then
		raise exception 'Only a Claude Code worker takes a Claude Code lease' using errcode = '22023';
	end if;
	perform pg_advisory_xact_lock(hashtextextended('qorpera_claude_worker_lease:' || v_owner::text, 0));
	if public.qorpera_claude_worker_active_count(v_owner, p_worker.id)
		>= public.qorpera_claude_background_cap(v_owner) then
		return false;
	end if;
	v_login := public.qorpera_claude_worker_login_now(p_worker);
	-- WHY: the count above keeps the cap; slots past it are for work beside leases that wait for a new sign-in.
	for v_slot in 1..64 loop
		insert into public.qorpera_claude_worker_leases as lease (owner_user_id, slot, worker_id, wake_id, claude_login_id)
		values (v_owner, v_slot, p_worker.id, p_wake_id, v_login)
		on conflict (owner_user_id, slot) do update set
			worker_id = excluded.worker_id,
			wake_id = excluded.wake_id,
			claude_login_id = excluded.claude_login_id,
			taken_at = clock_timestamp()
		where not public.qorpera_claude_worker_lease_live(lease)
		returning lease.wake_id into v_taken;
		if v_taken is not distinct from p_wake_id then
			update public.qorpera_runtime_workers set claude_login_id = v_login
			where id = p_worker.id and claude_login_id is distinct from v_login;
			return true;
		end if;
		v_taken := null;
	end loop;
	return false;
end $$;

create function public.qorpera_work_in_person(p_wake public.qorpera_wake_occurrences)
returns boolean language sql immutable security definer set search_path = '' as $$
	select p_wake.wake_kind = 'room' and p_wake.source_kind = 'room'
$$;
create function public.qorpera_work_in_person(p_request public.qorpera_session_turn_requests)
returns boolean language sql stable security definer set search_path = '' as $$
	select case when p_request.retry_of_request_id is null then exists (select 1 from public.qorpera_session_inputs as input
			where input.id = p_request.input_id and input.kind = 'user_message'
				and input.author_user_id = p_request.requested_by_user_id)
		else exists (select 1 from public.qorpera_session_turn_requests as retried
			join public.qorpera_execution_run_events as released on released.run_id = retried.run_id
				and released.event_type = 'recovery_released'
			where retried.id = p_request.retry_of_request_id
				and released.payload ->> 'retry_turn_request_id' = p_request.id::text
				and released.payload ->> 'resolved_by_user_id' = p_request.requested_by_user_id::text) end
$$;
create function public.qorpera_run_gives_way(p_run public.qorpera_execution_runs, p_in_person boolean, p_binding_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select p_in_person and public.qorpera_sponsor_binding_connection(p_run.sponsor_binding_id)
			<> public.qorpera_sponsor_binding_connection(p_binding_id)
		and public.qorpera_run_waits_for_sign_in(p_run)
$$;

-- WHY: the caller holds the conversation, and every other path takes a job before its conversation, so this never waits
-- for a job. A busy one, or one its new sign-in reached first, leaves the new work queued for the next pass.
create function public.qorpera_end_passed_by_runs(p_session_id uuid, p_staff_agent_id uuid, p_in_person boolean,
	p_binding_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare v_job uuid; v_run public.qorpera_execution_runs%rowtype;
begin
	for v_job in select job.id from public.qorpera_execution_runs as run
		join public.qorpera_runner_jobs as job on job.id = run.job_id
		join public.qorpera_shared_sessions as session on session.id = run.session_id
		where run.session_id = p_session_id and run.source_kind in ('session_turn', 'wake', 'room_delivery')
			and job.status in ('queued', 'leased') and (p_staff_agent_id is null or session.staff_agent_id is not null
				or run.staff_agent_id = p_staff_agent_id)
		order by job.id for update of job nowait
	loop
		select run.* into v_run from public.qorpera_execution_runs as run where run.job_id = v_job;
		if not exists (select 1 from public.qorpera_runner_jobs as job where job.id = v_job and job.status = 'queued')
			or not public.qorpera_run_gives_way(v_run, p_in_person, p_binding_id) then
			raise exception 'The conversation has a run at work' using errcode = '55000'; end if;
		perform public.qorpera_terminalize_runner_attempt(v_job, 'failed',
			'A newer message went on without it [code=CLAUDE_SIGN_IN_PASSED_BY]', false);
	end loop;
end $$;

select pg_temp.cls_replace(target.fn, target.old, target.new)
from (values
	('public.qorpera_folder_materialize_company(uuid,integer)'::regprocedure, $old$where run.session_id = request.session_id and run.source_kind in ('session_turn', 'wake', 'room_delivery')
					and job.status in ('queued', 'leased')$old$,
		$new$where run.session_id = request.session_id and run.source_kind in ('session_turn', 'wake', 'room_delivery')
					and job.status in ('queued', 'leased') and not (job.status = 'queued'
						and public.qorpera_run_gives_way(run, public.qorpera_work_in_person(request), request.sponsor_binding_id))$new$),
	('public.qorpera_folder_materialize_company(uuid,integer)'::regprocedure, $old$where run.session_id = wake.session_id and run.source_kind in ('session_turn', 'wake', 'room_delivery')
					and job.status in ('queued', 'leased')$old$,
		$new$where run.session_id = wake.session_id and run.source_kind in ('session_turn', 'wake', 'room_delivery')
					and job.status in ('queued', 'leased') and not (job.status = 'queued'
						and public.qorpera_run_gives_way(run, public.qorpera_work_in_person(wake), wake.sponsor_binding_id))$new$),
	('public.qorpera_folder_materialize_company(uuid,integer)'::regprocedure, $old$where run.session_id = v_session.id and run.source_kind in ('session_turn', 'wake', 'room_delivery')
						and job.status in ('queued', 'leased')$old$,
		$new$where run.session_id = v_session.id and run.source_kind in ('session_turn', 'wake', 'room_delivery')
						and job.status in ('queued', 'leased') and not (job.status = 'queued'
						and public.qorpera_run_gives_way(run, public.qorpera_work_in_person(v_request), v_request.sponsor_binding_id))$new$),
	('public.qorpera_folder_materialize_company(uuid,integer)'::regprocedure, $old$where run.session_id = v_wake.session_id and run.source_kind in ('session_turn', 'wake', 'room_delivery')
					and job.status in ('queued', 'leased')$old$,
		$new$where run.session_id = v_wake.session_id and run.source_kind in ('session_turn', 'wake', 'room_delivery')
					and job.status in ('queued', 'leased') and not (job.status = 'queued'
						and public.qorpera_run_gives_way(run, public.qorpera_work_in_person(v_wake), v_wake.sponsor_binding_id))$new$),
	('public.qorpera_folder_materialize_company(uuid,integer)'::regprocedure, $old$			v_payload := jsonb_build_object('schema', 'qorpera.sponsored-session-turn/v1'$old$,
		$new$			perform public.qorpera_end_passed_by_runs(v_session.id, null, public.qorpera_work_in_person(v_request),
				v_request.sponsor_binding_id);
			v_payload := jsonb_build_object('schema', 'qorpera.sponsored-session-turn/v1'$new$),
	('public.qorpera_folder_materialize_company(uuid,integer)'::regprocedure, $old$			v_payload := jsonb_build_object('schema', 'qorpera.wake-run/v1'$old$,
		$new$			perform public.qorpera_end_passed_by_runs(v_wake.session_id, v_wake.staff_agent_id,
				public.qorpera_work_in_person(v_wake), v_wake.sponsor_binding_id);
			v_payload := jsonb_build_object('schema', 'qorpera.wake-run/v1'$new$),
	('public.qorpera_folder_materialize_room_wakes_inline(uuid,uuid,uuid,uuid[])'::regprocedure, $old$			v_payload := jsonb_build_object('schema', 'qorpera.wake-run/v1'$old$,
		$new$			perform public.qorpera_end_passed_by_runs(v_wake.session_id, v_wake.staff_agent_id,
				public.qorpera_work_in_person(v_wake), v_wake.sponsor_binding_id);
			v_payload := jsonb_build_object('schema', 'qorpera.wake-run/v1'$new$),
	('public.qorpera_folder_materialize_due(uuid,integer)'::regprocedure, $old$where run.session_id = request.session_id and run.source_kind in ('session_turn', 'wake', 'room_delivery')
					and job.status in ('queued', 'leased')$old$,
		$new$where run.session_id = request.session_id and run.source_kind in ('session_turn', 'wake', 'room_delivery')
					and job.status in ('queued', 'leased') and not (job.status = 'queued'
						and public.qorpera_run_gives_way(run, public.qorpera_work_in_person(request), request.sponsor_binding_id))$new$),
	('public.qorpera_folder_materialize_due(uuid,integer)'::regprocedure, $old$where run.session_id = wake.session_id and run.source_kind in ('session_turn', 'wake', 'room_delivery')
					and job.status in ('queued', 'leased')$old$,
		$new$where run.session_id = wake.session_id and run.source_kind in ('session_turn', 'wake', 'room_delivery')
					and job.status in ('queued', 'leased') and not (job.status = 'queued'
						and public.qorpera_run_gives_way(run, public.qorpera_work_in_person(wake), wake.sponsor_binding_id))$new$),
	('public.qorpera_folder_materialize_room_wakes_inline(uuid,uuid,uuid,uuid[])'::regprocedure, $old$where run.session_id = v_wake.session_id
					and run.source_kind in ('session_turn', 'wake', 'room_delivery')
					and job.status in ('queued', 'leased')$old$,
		$new$where run.session_id = v_wake.session_id
					and run.source_kind in ('session_turn', 'wake', 'room_delivery')
					and job.status in ('queued', 'leased') and not (job.status = 'queued'
						and public.qorpera_run_gives_way(run, public.qorpera_work_in_person(v_wake), v_wake.sponsor_binding_id))$new$),
	('public.qorpera_answer_action_review(uuid,uuid,text,text,uuid,bigint)'::regprocedure, $old$		where run.id = v_review.run_id and job.status in ('queued', 'leased')$old$,
		$new$		where run.id = v_review.run_id and job.status in ('queued', 'leased')
			and not (job.status = 'queued' and public.qorpera_run_waits_for_sign_in(run))$new$)) as target(fn, old, new);

create function public.qorpera_end_unrenewed_claude_logins()
returns integer language plpgsql security definer set search_path = '' set lock_timeout = '2s' as $$
declare
	v_due record;
	v_connections uuid[];
	v_ended integer := 0;
	v_words constant text := 'Nobody signed in to this Claude login again within 7 days, so the work waiting for it ended';
begin
	for v_due in select login.id, login.owner_user_id, login.in_use from public.qorpera_claude_logins as login
		where login.status = 'needs_sign_in' and login.needs_sign_in_at <= statement_timestamp() - interval '7 days'
		order by login.needs_sign_in_at, login.id limit 8
	loop
		begin
			continue when not pg_try_advisory_xact_lock(hashtextextended('qorpera.claude_logins:' || v_due.owner_user_id::text, 0));
			perform 1 from public.qorpera_claude_logins as login where login.id = v_due.id and login.status = 'needs_sign_in'
			for update skip locked;
			continue when not found;
			v_connections := array(select link.connection_id from public.qorpera_claude_login_links as link
				where link.login_id = v_due.id order by link.connection_id);
			perform 1 from public.qorpera_provider_connections as connection
			where connection.id = any(v_connections) order by connection.id for update;
			perform public.qorpera_terminalize_runner_attempt(waiting.job_id, 'failed',
				v_words || ' [code=CLAUDE_SIGN_IN_EXPIRED]', false)
			from (select job.id as job_id from public.qorpera_execution_sponsor_versions as sponsor
				join public.qorpera_execution_runs as run on run.sponsor_binding_id = sponsor.binding_id
					and run.sponsor_version = sponsor.version
				join public.qorpera_runner_jobs as job on job.id = run.job_id and job.status in ('queued', 'leased')
				where sponsor.provider_connection_id = any(v_connections) order by job.id) as waiting;
			with ended as (
				update public.qorpera_session_turn_requests as request set status = 'failed', failure_reason = v_words
				from public.qorpera_execution_sponsor_versions as sponsor
				where sponsor.provider_connection_id = any(v_connections) and request.status = 'queued'
					and request.sponsor_binding_id = sponsor.binding_id and request.sponsor_version = sponsor.version
				returning request.input_id
			)
			update public.qorpera_session_inputs as input set failed_at = statement_timestamp(), failure_reason = v_words
			from ended where input.id = ended.input_id and input.completed_at is null and input.failed_at is null
				and input.execution_run_id is null and input.turn_id is null;
			update public.qorpera_wake_occurrences as wake
			set status = 'cancelled', finished_at = clock_timestamp(), blocked_reason = v_words
			from public.qorpera_execution_sponsor_versions as sponsor
			where sponsor.provider_connection_id = any(v_connections) and wake.status = 'queued'
				and wake.sponsor_binding_id = sponsor.binding_id and wake.sponsor_version = sponsor.version;
			update public.qorpera_claude_logins set status = 'revoked', revoked_at = statement_timestamp()
			where id = v_due.id;
			if v_due.in_use then
				update public.qorpera_claude_logins set in_use = true
				where id = (select claude.id from public.qorpera_claude_logins as claude
					where claude.owner_user_id = v_due.owner_user_id and claude.status = 'active'
						and not exists (select 1 from public.qorpera_claude_logins as held
							where held.owner_user_id = v_due.owner_user_id and held.in_use)
					order by public.qorpera_claude_login_used_up_until(claude) is not null, claude.created_at, claude.id limit 1);
			end if;
			v_ended := v_ended + 1;
		exception when others then
			raise warning 'Claude login % did not end after its 7 days: %', v_due.id, sqlerrm;
		end;
	end loop;
	return v_ended;
end $$;

select pg_temp.cls_replace(
	'public.qorpera_reconcile_runner_orchestrator_without_sponsored_turns(uuid)'::regprocedure, sides.old, sides.new)
from (values ($old$	set last_heartbeat_at = statement_timestamp() where id = p_orchestrator_id;
$old$, $new$	set last_heartbeat_at = statement_timestamp() where id = p_orchestrator_id;
	perform public.qorpera_end_unrenewed_claude_logins();
$new$),
	($old$		where candidate.status = 'queued' and not public.qorpera_execution_sponsor_available(candidate_run)
$old$, $new$		where candidate.status = 'queued' and not public.qorpera_execution_sponsor_available(candidate_run)
			and not public.qorpera_run_waits_for_sign_in(candidate_run)
$new$),
	($old$			or candidate.queued_at <= statement_timestamp() - interval '24 hours')
$old$, $new$			or (candidate.queued_at <= statement_timestamp() - interval '24 hours'
				and not public.qorpera_run_keeps_queue_day(candidate_run)))
$new$),
	($old$			or not public.qorpera_execution_sponsor_available(run)
$old$, $new$			or (not public.qorpera_execution_sponsor_available(run) and not public.qorpera_run_waits_for_sign_in(run))
$new$),
	($old$		elsif not public.qorpera_execution_sponsor_available(v_run) then
$old$, $new$		elsif not public.qorpera_execution_sponsor_available(v_run) and not public.qorpera_run_waits_for_sign_in(v_run) then
$new$)) as sides(old, new);

create function public.qorpera_claude_reading_shows_room(p_connection_id uuid, p_since timestamptz)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_claude_login_links as link
		join public.qorpera_claude_logins as login on login.id = link.login_id
		where link.connection_id = p_connection_id and (login.usage ->> 'observedAt')::timestamptz > p_since
			and not login.usage ? 'limitResetAt'
			and (login.model_limit_until is null or login.model_limit_until <= statement_timestamp())
			and jsonb_array_length(login.usage -> 'windows') > 0
			and not exists (select 1 from jsonb_array_elements(login.usage -> 'windows') as item(window_row)
				where (item.window_row ->> 'usedPercent')::numeric >= 100
					or (item.window_row ->> 'resetAt')::timestamptz <= (login.usage ->> 'observedAt')::timestamptz))
$$;

-- WHY: a run's own reading never names a model's weekly limit, so only the login's full reading may end one. Else a
-- run on another model would release the paused one again and again.
create function public.qorpera_claude_model_limit(p_usage jsonb, p_known timestamptz, p_full_reading boolean)
returns timestamptz language sql stable security definer set search_path = '' as $$
	select case
		when p_usage ? 'limitResetAt' and coalesce(p_usage ->> 'limitType', 'seven_day') not in ('five_hour', 'seven_day')
			then greatest(p_known, (p_usage ->> 'limitResetAt')::timestamptz)
		when p_full_reading then (select max((item.window_row ->> 'resetAt')::timestamptz)
			from jsonb_array_elements(p_usage -> 'windows') as item(window_row)
			where item.window_row ->> 'id' = 'seven_day_model' and (item.window_row ->> 'usedPercent')::numeric >= 100)
		else p_known end
$$;

select pg_temp.cls_replace('public.qorpera_native_account_usage_limit_reset_company(uuid)'::regprocedure,
	$old$		and (room.observed_at is null or room.observed_at <= signal.observed_at);
$old$,
	$new$		and (room.observed_at is null or room.observed_at <= signal.observed_at)
		and not public.qorpera_claude_reading_shows_room(signal.provider_connection_id, signal.observed_at);
$new$);

create function public.qorpera_release_claude_paused_runs(p_login_id uuid, p_signed_in boolean)
returns integer language plpgsql security definer set search_path = '' as $$
declare v_count integer;
begin
	with paused as (
		select job.id from public.qorpera_claude_login_links as link
		join public.qorpera_execution_sponsor_versions as sponsor on sponsor.provider_connection_id = link.connection_id
		join public.qorpera_execution_runs as run on run.sponsor_binding_id = sponsor.binding_id
			and run.sponsor_version = sponsor.version
		join public.qorpera_runner_jobs as job on job.id = run.job_id and job.run_id = run.id
		cross join lateral (select event.payload from public.qorpera_execution_run_events as event
			where event.run_id = run.id and event.event_type = 'run_paused' order by event.id desc limit 1) as last_event
		where link.login_id = p_login_id and job.status = 'queued' and job.dispatch_deferred_until > clock_timestamp()
			and last_event.payload ->> 'schema' = 'qorpera.run-resume/v1'
			and (last_event.payload ->> 'resetsAt')::timestamptz = job.dispatch_deferred_until
			and case when last_event.payload ->> 'pausedFor' is null
				then public.qorpera_native_account_usage_limit_reset(link.connection_id) is null
				else p_signed_in and last_event.payload ->> 'pausedFor' = 'sign_in_refused' end
		order by job.id for update of job skip locked
	)
	update public.qorpera_runner_jobs as job
	set dispatch_deferred_until = clock_timestamp(), queued_at = clock_timestamp()
	from paused where job.id = paused.id;
	get diagnostics v_count = row_count;
	return v_count;
end $$;

select pg_temp.cls_replace(
	'public.qorpera_record_claude_login_read(uuid,text,uuid,text,jsonb,jsonb,jsonb)'::regprocedure, sides.old, sides.new)
from (values ($old$		usage_read_at = case when p_usage is not null then statement_timestamp() else claude.usage_read_at end,
$old$, $new$		usage_read_at = case when p_usage is not null then statement_timestamp() else claude.usage_read_at end,
		model_limit_until = case when p_usage is not null and (claude.usage is null
			or (claude.usage ->> 'observedAt')::timestamptz < (p_usage ->> 'observedAt')::timestamptz)
			then public.qorpera_claude_model_limit(p_usage, claude.model_limit_until, true) else claude.model_limit_until end,
$new$),
	($old$	where claude.id = v_login.id;
$old$, $new$	where claude.id = v_login.id;
	if p_usage is not null then perform public.qorpera_release_claude_paused_runs(v_login.id, false); end if;
$new$)) as sides(old, new);
select pg_temp.cls_replace('public.qorpera_record_claude_run_usage(jsonb,jsonb)'::regprocedure, sides.old, sides.new)
from (values ($old$		v_login := v_worker.claude_login_id;
$old$, $new$		v_login := public.qorpera_claude_worker_login_now(v_worker);
$new$),
	($old$ '[]'::jsonb))
	where claude.id = v_login
$old$, $new$ '[]'::jsonb)),
		model_limit_until = public.qorpera_claude_model_limit(p_usage, claude.model_limit_until, false)
	where claude.id = v_login
$new$),
	($old$	v_recorded := found;
$old$, $new$	v_recorded := found;
	if v_recorded and not p_usage ? 'limitResetAt' then
		perform public.qorpera_release_claude_paused_runs(v_login, false); end if;
$new$)) as sides(old, new);

create function public.qorpera_move_claude_login_work(p_from uuid, p_to uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare v_from public.qorpera_claude_logins%rowtype;
begin
	select old.* into v_from from public.qorpera_claude_logins as old
	join public.qorpera_claude_logins as next on next.id = p_to and next.id <> old.id and next.status = 'active'
		and next.owner_user_id = old.owner_user_id and next.principal_id = old.principal_id
		and lower(btrim(next.provider_account_email)) = lower(btrim(old.provider_account_email))
	where old.id = p_from and old.status <> 'revoked' and btrim(old.provider_account_email) <> '';
	if v_from.id is null then
		raise exception 'Work on a Claude login stays on it' using errcode = '42501'; end if;
	update public.qorpera_claude_logins set usage = v_from.usage, usage_read_at = v_from.usage_read_at,
		resets = v_from.resets, last_reset = v_from.last_reset, model_limit_until = v_from.model_limit_until
	where id = p_to;
	update public.qorpera_claude_logins set replaced_by = p_to where id = p_from;
	with moved as (
		update public.qorpera_claude_login_links as link set login_id = p_to
		from public.qorpera_provider_connections as connection
		where link.login_id = p_from and link.owner_user_id = v_from.owner_user_id
			and connection.id = link.connection_id and connection.status <> 'revoked'
		returning link.credential_capsule_id
	)
	update public.qorpera_native_credential_capsules set encrypted_capsule_reference = 'claude-login/' || p_to::text
	where id in (select moved.credential_capsule_id from moved);
	perform 1 from public.qorpera_runtime_workers as worker where worker.claude_login_id = p_from
	order by worker.id for no key update;
	perform pg_advisory_xact_lock(hashtextextended('qorpera_claude_worker_lease:' || v_from.owner_user_id::text, 0));
	update public.qorpera_runtime_workers set claude_login_id = p_to
	where claude_login_id = p_from and folder_retired_at is null
		and coalesce(requested_by_user_id, owner_user_id) = v_from.owner_user_id;
	update public.qorpera_claude_worker_leases set claude_login_id = p_to
	where claude_login_id = p_from and owner_user_id = v_from.owner_user_id;
end $$;

-- WHY: the login rows are locked for no key update, not for update: a worker's write holds its own row and then takes
-- a key share on the login it names, and this function takes that worker's row last.
select pg_temp.cls_replace(
	'public.qorpera_complete_claude_login_sign_in(uuid,text,uuid,text,uuid,text,text,text,text,text)'::regprocedure,
	sides.old, sides.new)
from (values ($old$	v_envelope bytea;
begin$old$, $new$	v_envelope bytea;
	v_same uuid;
begin$new$),
	($old$		update public.qorpera_claude_logins
		set status = 'revoked', revoked_at = statement_timestamp(), key_id = null, encrypted_envelope = null,
			envelope_sha256 = null
		where owner_user_id = v_identity.owner_user_id and status = 'active'
			and lower(provider_account_email) is not distinct from lower(nullif(btrim(p_provider_account_email), ''));
$old$, $new$		perform 1 from public.qorpera_claude_logins as held
		where held.owner_user_id = v_identity.owner_user_id and held.status <> 'revoked' order by held.id for no key update;
		select held.id into v_same from public.qorpera_claude_logins as held
		where held.owner_user_id = v_identity.owner_user_id and held.status <> 'revoked'
			and held.principal_id = v_principal.id
			and lower(btrim(held.provider_account_email)) = lower(nullif(btrim(p_provider_account_email), ''))
		order by held.status = 'active' desc, held.created_at desc, held.id limit 1;
$new$),
	($old$		update public.qorpera_native_provider_login_sessions
		set status = 'completed'$old$, $new$		if v_same is not null then perform public.qorpera_move_claude_login_work(v_same, p_claude_login_id); end if;
		update public.qorpera_claude_logins
		set status = 'revoked', revoked_at = statement_timestamp(), key_id = null, encrypted_envelope = null,
			envelope_sha256 = null
		where owner_user_id = v_identity.owner_user_id and id <> p_claude_login_id
			and case status when 'active' then lower(provider_account_email)
					is not distinct from lower(nullif(btrim(p_provider_account_email), ''))
				when 'needs_sign_in' then lower(provider_account_email) = lower(btrim(p_provider_account_email))
				else false end;
		update public.qorpera_claude_logins set in_use = false
		where owner_user_id = v_identity.owner_user_id and in_use and status = 'needs_sign_in' and id <> p_claude_login_id;
		update public.qorpera_claude_logins set in_use = true
		where id = p_claude_login_id and not in_use and not exists (select 1 from public.qorpera_claude_logins as held
			where held.owner_user_id = v_identity.owner_user_id and held.in_use);
		if v_same is not null then perform public.qorpera_release_claude_paused_runs(p_claude_login_id, true); end if;
		update public.qorpera_native_provider_login_sessions
		set status = 'completed'$new$)) as sides(old, new);

create or replace function public.qorpera_open_claude_login_for_run(p_broker_authority_id uuid,
	p_broker_capability_sha256 text, p_binding jsonb, p_known_version bigint)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v jsonb;
begin
	if p_known_version is not null and p_known_version < 1 then
		raise exception 'Claude login version is invalid' using errcode = '22023'; end if;
	v := public.qorpera_claude_login_opened(p_broker_authority_id, p_broker_capability_sha256, p_binding, true);
	-- WHY: a run at work keeps the files it opened when its member signs in again; they are another login's from then on.
	if v ->> 'state' = 'open' and p_known_version is not null and ((v ->> 'version')::bigint = p_known_version
		or exists (select 1 from public.qorpera_claude_logins as login
			join public.qorpera_native_provider_connection_leases as lease on lease.created_at < login.created_at
			where login.id = (v ->> 'claudeLoginId')::uuid and lease.id = (p_binding ->> 'leaseId')::uuid)) then
		return jsonb_build_object('schema', 'qorpera.claude-login-for-run/v1', 'state', 'current',
			'claudeLoginId', v ->> 'claudeLoginId', 'version', p_known_version);
	end if;
	return v;
end $$;

select pg_temp.cls_replace('public.qorpera_coding_session_login_state(public.qorpera_runtime_workers)'::regprocedure,
	$old$	select case
		when p_worker.harness = 'claude-code' and p_worker.claude_login_id is not null and not exists (
			select 1 from public.qorpera_claude_logins claude
			where claude.id = p_worker.claude_login_id and$old$,
	$new$	select case
		when p_worker.harness = 'claude-code' and exists (
			select 1 from public.qorpera_claude_logins claude
			where claude.id = public.qorpera_claude_worker_login_now(p_worker) and claude.status = 'needs_sign_in'
		) then 'needs_sign_in'
		when p_worker.harness = 'claude-code' and p_worker.claude_login_id is not null and not exists (
			select 1 from public.qorpera_claude_logins claude
			where claude.id = public.qorpera_claude_worker_login_now(p_worker) and$new$);

create function public.qorpera_run_last_signal(p_run_id uuid, p_signal_kind text)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_execution_runs as run
		join public.qorpera_runner_jobs as job on job.id = run.job_id
		join public.qorpera_provider_connection_usage_signals as signal on signal.run_id = run.id
			and signal.sponsor_version = run.sponsor_version and signal.signal_kind = p_signal_kind
			and signal.assignment_id = job.client_lease_id
		where run.id = p_run_id and not exists (select 1 from public.qorpera_execution_run_events as resumed
			where resumed.run_id = run.id and resumed.event_type in ('run_paused', 'run_cut_off')
				and resumed.payload ->> 'assignmentId' = signal.assignment_id::text))
$$;

create or replace function public.qorpera_run_sign_in_refused(p_run_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_execution_runs as run
		join public.qorpera_provider_connection_usage_signals as signal on signal.run_id = run.id
			and signal.sponsor_version = run.sponsor_version and signal.signal_kind = 'sign_in_refused'
		join public.qorpera_provider_connection_versions as version on version.connection_id = signal.provider_connection_id
			and version.version = signal.provider_connection_version
		cross join lateral public.qorpera_capsule_model_login(version.credential_capsule_id) as login
		where run.id = p_run_id and login.status = 'needs_sign_in')
		or exists (select 1 from public.qorpera_execution_runs as run
			join public.qorpera_runner_jobs as job on job.id = run.job_id
			cross join lateral public.qorpera_run_claude_login(run) as login
			where run.id = p_run_id and login.id is not null and (public.qorpera_run_last_signal(run.id, 'sign_in_refused')
				or (login.status = 'needs_sign_in' and job.status = 'failed' and job.finished_at >= login.needs_sign_in_at
					and position('[code=CLAUDE_SIGN_IN_PASSED_BY]' in coalesce(job.last_error, '')) = 0)))
$$;

create function public.qorpera_run_provider_json(p_run public.qorpera_execution_runs)
returns jsonb language sql stable security definer set search_path = '' as $$
	select jsonb_build_object(
		'provider', case when p_run.gemini_model is not null then 'google'
			when p_run.model_provider = 'anthropic' then 'anthropic' else 'openai' end,
		'own', coalesce((select connection.owner_user_id = auth.uid()
			from public.qorpera_execution_sponsor_versions as sponsor
			join public.qorpera_provider_connections as connection on connection.id = sponsor.provider_connection_id
			where sponsor.binding_id = p_run.sponsor_binding_id and sponsor.version = p_run.sponsor_version
				and sponsor.sponsor_kind = 'member_connection'), false))
$$;

select pg_temp.cls_replace('public.qorpera_get_execution_run_recovery(uuid)'::regprocedure, sides.old, sides.new)
from (values ($old$		'sign_in_refused', public.qorpera_run_sign_in_refused(v_run.id),
$old$, $new$		'sign_in_refused', public.qorpera_run_sign_in_refused(v_run.id),
		'provider_outage', public.qorpera_run_last_signal(v_run.id, 'provider_outage'),
		'claude_login_ended', public.qorpera_binding_claude_login(v_run.sponsor_binding_id) is not null
			and (starts_with(coalesce(v_job.last_error, ''), 'Execution provider connection was ')
				or position('[code=CLAUDE_SIGN_IN_EXPIRED]' in coalesce(v_job.last_error, '')) > 0),
$new$),
	($old$	return jsonb_build_object(
		'run', public.qorpera_execution_run_json(v_run),
$old$, $new$	return public.qorpera_run_provider_json(v_run) || jsonb_build_object(
		'run', public.qorpera_execution_run_json(v_run),
$new$)) as sides(old, new);

create or replace function public.qorpera_run_usage_pause_json(p_run_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	select coalesce((select jsonb_build_object('paused_until', pause.until,
			'paused_for', case when claude.status = 'needs_sign_in' then 'sign_in_refused'
				when public.qorpera_run_rate_limit_pause(run.id) then public.qorpera_run_wait_paused_for(run.id)
				else 'usage_limit' end, 'sponsor_binding_id', run.sponsor_binding_id,
			'requested_by_user_id', run.requested_by_user_id, 'paid_by_chatgpt_plan', plan.paid,
			'paid_while_away', sponsor.allow_autonomous,
			'movable', claude.id is null and not public.qorpera_run_rate_limit_pause(run.id)
				and sponsor.sponsor_kind = 'member_connection' and not plan.paid
				and exists (select 1 from public.qorpera_wake_occurrences as wake where wake.run_id = run.id
					and wake.wake_kind <> 'routine' and wake.sponsor_binding_id = run.sponsor_binding_id
					and wake.sponsor_version = run.sponsor_version)
				and public.qorpera_run_resumes_from_log(run.id))
			|| public.qorpera_run_provider_json(run)
			|| case when claude.status = 'needs_sign_in' then '{"needs_sign_in": true}'::jsonb else '{}'::jsonb end
		from public.qorpera_execution_runs as run
		join public.qorpera_runner_jobs as job on job.id = run.job_id
		join public.qorpera_execution_sponsor_versions as sponsor on sponsor.binding_id = run.sponsor_binding_id
			and sponsor.version = run.sponsor_version
		left join lateral public.qorpera_run_claude_login(run) as claude on true
		cross join lateral (select case when claude.status = 'needs_sign_in' and job.status = 'queued'
			then claude.needs_sign_in_at + interval '7 days' else public.qorpera_run_usage_pause(run.id) end as until) as pause
		cross join lateral (select public.qorpera_sponsor_version_is_chatgpt_plan(run.sponsor_binding_id, run.sponsor_version)
			as paid) as plan
		where run.id = p_run_id and pause.until is not null), '{}'::jsonb)
$$;

drop function pg_temp.cls_replace(regprocedure, text, text);

do $$
declare v_function regprocedure;
begin
	foreach v_function in array array[
		'public.qorpera_claude_login_now(uuid)',
		'public.qorpera_claude_worker_login_now(public.qorpera_runtime_workers)',
		'public.qorpera_run_claude_login(public.qorpera_execution_runs)',
		'public.qorpera_run_waits_for_sign_in(public.qorpera_execution_runs)',
		'public.qorpera_parent_waits_for_sign_in(uuid)',
		'public.qorpera_run_keeps_queue_day(public.qorpera_execution_runs)',
		'public.qorpera_run_sign_in_interrupted(public.qorpera_execution_runs)',
		'public.qorpera_claude_login_needs_sign_in()',
		'public.qorpera_work_in_person(public.qorpera_wake_occurrences)',
		'public.qorpera_work_in_person(public.qorpera_session_turn_requests)',
		'public.qorpera_run_gives_way(public.qorpera_execution_runs,boolean,uuid)',
		'public.qorpera_end_passed_by_runs(uuid,uuid,boolean,uuid)',
		'public.qorpera_end_unrenewed_claude_logins()',
		'public.qorpera_claude_reading_shows_room(uuid,timestamptz)',
		'public.qorpera_claude_model_limit(jsonb,timestamptz,boolean)',
		'public.qorpera_release_claude_paused_runs(uuid,boolean)',
		'public.qorpera_move_claude_login_work(uuid,uuid)',
		'public.qorpera_run_last_signal(uuid,text)',
		'public.qorpera_run_provider_json(public.qorpera_execution_runs)']::regprocedure[] loop
		execute format('revoke all on function %s from public, anon, authenticated, service_role, qorpera_secret_broker',
			v_function);
	end loop;
end $$;
