set local lock_timeout = '3s';

do $$ begin
	if to_regclass('public.qorpera_plan_rooms') is null
		or to_regprocedure('public.qorpera_company_unattended(uuid)') is null
		or to_regprocedure('public.qorpera_surface_approved_note(uuid,timestamptz)') is null
		or to_regprocedure('public.qorpera_run_asked_by(uuid)') is null then
		raise exception '20261001004000 needs 20261001001000, 20261001002000 and 20261001003000'; end if;
end $$;

create table public.qorpera_fill_places_companies (
	profile_id uuid primary key references public.qorpera_profiles(id) on delete cascade,
	finished_limit integer not null default 5 check (finished_limit between 1 and 100),
	enabled_at timestamptz not null default clock_timestamp()
);

create table public.qorpera_fill_places_log (
	id bigint generated always as identity primary key,
	profile_id uuid not null references public.qorpera_fill_places_companies(profile_id) on delete cascade,
	at timestamptz not null,
	kind text not null check (kind in ('look', 'started', 'done', 'failed'))
);
create index qorpera_fill_places_log_newest on public.qorpera_fill_places_log(profile_id, kind, at desc);

alter table public.qorpera_fill_places_companies enable row level security;
alter table public.qorpera_fill_places_log enable row level security;
revoke all on public.qorpera_fill_places_companies, public.qorpera_fill_places_log
	from public, anon, authenticated, service_role, qorpera_secret_broker;

alter table public.qorpera_swarm_tasks add column asked_by_run_id uuid references public.qorpera_execution_runs(id) on delete set null;
create index qorpera_swarm_tasks_asked_by_run on public.qorpera_swarm_tasks(asked_by_run_id) where asked_by_run_id is not null;

create function public.qorpera_binding_plan(p_binding_id uuid)
returns uuid language sql stable security definer set search_path = '' as $$
	select public.qorpera_claude_login_now(public.qorpera_binding_claude_login(p_binding_id))
$$;

create function public.qorpera_fill_places_lock(p_profile_id uuid)
returns boolean language sql volatile security definer set search_path = '' as $$
	select pg_try_advisory_xact_lock(hashtextextended('qorpera.fill_places:' || p_profile_id::text, 0))
$$;

create function public.qorpera_places_used(p_profile_id uuid, p_login_id uuid, p_at timestamptz)
returns integer language sql stable security definer set search_path = '' as $$
	select count(distinct work.id)::integer from (
		select session.id from public.qorpera_surface_sessions as session
		where session.profile_id = p_profile_id and session.state in ('running', 'reconciling_running')
			and public.qorpera_binding_plan(session.claude_binding_id) = p_login_id
		union all
		select coalesce(worker.surface_session_id, run.id)
		from public.qorpera_runner_jobs as job
		join public.qorpera_execution_runs as run on run.id = job.run_id
		left join public.qorpera_wake_occurrences as wake on wake.run_id = run.id and wake.source_kind = 'worker-dispatch'
		left join public.qorpera_runtime_workers as worker on worker.id = wake.source_id
		where job.profile_id = p_profile_id and job.status in ('queued', 'leased')
			and coalesce(public.qorpera_claude_login_now(worker.claude_login_id),
				public.qorpera_binding_plan(run.sponsor_binding_id)) = p_login_id
		union all
		select coalesce(worker.surface_session_id, wake.id)
		from public.qorpera_wake_occurrences as wake
		left join public.qorpera_runtime_workers as worker on worker.id = wake.source_id and wake.source_kind = 'worker-dispatch'
		where wake.profile_id = p_profile_id and wake.status = 'queued'
			and greatest(wake.created_at, wake.not_before) between p_at - interval '10 minutes' and p_at + interval '1 minute'
			and coalesce(public.qorpera_claude_login_now(worker.claude_login_id),
				public.qorpera_binding_plan(wake.sponsor_binding_id)) = p_login_id
	) as work
$$;

create function public.qorpera_filled_company(p_profile_id uuid, p_at timestamptz)
returns table (automation_id uuid, login_id uuid, places integer, used integer, looking integer, finished_limit integer,
	last_look_at timestamptz)
language sql stable security definer set search_path = '' as $$
	select pulse.id, share.login_id, room.places, public.qorpera_places_used(p_profile_id, share.login_id, p_at),
		(select count(*)::integer from public.qorpera_surface_automations as looking
			where looking.profile_id = p_profile_id and looking.target_surface_slug is null and looking.enabled
				and looking.last_run_at > p_at - interval '1 minute'
				and public.qorpera_binding_plan(looking.claude_binding_id) = share.login_id
				and not exists (select 1 from public.qorpera_wake_occurrences as wake
					where wake.routine_id = looking.routine_id and wake.scheduled_for >= looking.last_run_at)),
		company.finished_limit, pulse.last_run_at
	from public.qorpera_fill_places_companies as company
	join public.qorpera_surface_automations as pulse on pulse.profile_id = company.profile_id and pulse.key = 'cofounder-pulse'
		and pulse.target_surface_slug is null and pulse.enabled and pulse.claude_binding_id is not null
	cross join lateral public.qorpera_plan_shares_standing(public.qorpera_binding_plan(pulse.claude_binding_id)) as share
	cross join lateral (select last.places from public.qorpera_plan_rooms as last
		where last.share_id = share.id and last.hour > p_at - interval '6 hours' and last.hour <= p_at
		order by last.hour desc limit 1) as room
	where company.profile_id = p_profile_id and share.profile_id = p_profile_id
		and share.owner_user_id = pulse.owner_user_id and room.places is not null
$$;

create function public.qorpera_company_started_turn(p_session public.qorpera_surface_sessions)
returns boolean language sql stable security definer set search_path = '' as $$
	select not p_session.is_internal and p_session.turn_member_initiated is distinct from true
		and (public.qorpera_surface_turn_asked_by(p_session) is null
			or (p_session.turn_member_initiated is null and coalesce(p_session.origin_ref ? 'automationId', false)))
		and not exists (select 1 from public.qorpera_swarm_tasks as task where task.surface_session_id = p_session.id
			and public.qorpera_run_asked_by(task.asked_by_run_id) is not null)
$$;

create function public.qorpera_surface_finished_waiting(p_surface_id uuid)
returns integer language sql stable security definer set search_path = '' as $$
	select count(distinct coalesce(mission.id, session.exploration_id, session.id))::integer
	from public.qorpera_surface_sessions as session
	left join public.qorpera_swarm_tasks as task on task.surface_session_id = session.id
	left join public.qorpera_missions as mission on mission.id = task.mission_id and mission.status not in ('completed', 'cancelled')
	where session.surface_id = p_surface_id and session.state = 'ready' and not session.is_internal
		and (mission.id is null or mission.status in ('ready', 'failed'))
		and exists (select 1 from public.qorpera_surface_changes as change
			where change.session_id = session.id and change.status in ('staged', 'conflicted'))
$$;

create function public.qorpera_work_waiting_for_place(p_profile_id uuid, p_login_id uuid, p_finished_limit integer, p_at timestamptz)
returns table (session_id uuid, area_full boolean, place_in_line bigint)
language sql stable security definer set search_path = '' as $$
	select line.id, line.area_full, row_number() over (partition by line.area_full, line.may_start order by line.created_at, line.id)
	from (
		select session.id, session.created_at,
			session.worker_id is null
				and public.qorpera_surface_finished_waiting(session.surface_id) >= p_finished_limit as area_full,
			session.lease_expires_at is null or session.lease_expires_at <= p_at as may_start
		from public.qorpera_surface_sessions as session
		where session.profile_id = p_profile_id and session.state = 'queued'
			and public.qorpera_binding_plan(session.claude_binding_id) = p_login_id
			and public.qorpera_company_started_turn(session)
	) as line
$$;

create function public.qorpera_fill_places_pace(p_profile_id uuid)
returns table (empty_looks integer, failures integer, look_wait interval, retry_from timestamptz)
language sql stable security definer set search_path = '' as $$
	with counted as (
		select (select count(*) from public.qorpera_fill_places_log as look where look.profile_id = p_profile_id
				and look.kind = 'look' and look.at > coalesce((select max(log.at) from public.qorpera_fill_places_log as log
					where log.profile_id = p_profile_id and log.kind = 'started'), '-infinity'))::integer as empty_looks,
			count(*)::integer as failures, max(failed.at) as failed_at
		from public.qorpera_fill_places_log as failed
		where failed.profile_id = p_profile_id and failed.kind = 'failed'
			and failed.at > coalesce((select max(log.at) from public.qorpera_fill_places_log as log
				where log.profile_id = p_profile_id and log.kind = 'done'), '-infinity')
	), steps as (
		select array[interval '10 minutes', interval '30 minutes', interval '1 hour', interval '2 hours', interval '4 hours'] as wait
	)
	select counted.empty_looks, counted.failures, steps.wait[1 + least(4, greatest(counted.empty_looks, counted.failures - 1))],
		case when counted.failures > 1 then greatest(counted.failed_at + steps.wait[least(5, counted.failures)],
			(select max(log.at) from public.qorpera_fill_places_log as log
				where log.profile_id = p_profile_id and log.kind = 'started') + steps.wait[1]) else '-infinity' end
	from counted cross join steps
$$;

create function public.qorpera_fill_places(p_at timestamptz)
returns void language plpgsql security definer set search_path = '' as $$
declare
	v_profile uuid;
	v_company record;
	v_pace record;
begin
	for v_profile in select company.profile_id from public.qorpera_fill_places_companies as company order by company.profile_id loop
		continue when not public.qorpera_fill_places_lock(v_profile);
		select company.* into v_company from public.qorpera_filled_company(v_profile, p_at) as company;
		continue when v_company.automation_id is null
			or v_company.places - v_company.used - v_company.looking - (select count(*)
				from public.qorpera_work_waiting_for_place(v_profile, v_company.login_id, v_company.finished_limit, p_at) as waiting
				where not waiting.area_full) < 1;
		select pace.* into v_pace from public.qorpera_fill_places_pace(v_profile) as pace;
		continue when p_at < greatest(coalesce(v_company.last_look_at, '-infinity') + v_pace.look_wait, v_pace.retry_from)
			or public.qorpera_surface_company_paused(v_profile) or public.qorpera_company_at_zero(v_profile, p_at)
			or public.qorpera_surface_automation_waits(v_company.automation_id);
		perform 1 from public.qorpera_surface_automations as pulse
		where pulse.id = v_company.automation_id and pulse.enabled and pulse.status = 'idle'
			and (pulse.next_run_at is null or pulse.next_run_at > p_at)
			and public.qorpera_claude_binding_state(v_profile, pulse.claude_binding_id) ->> 'state' = 'ok'
		for update skip locked;
		continue when not found;
		update public.qorpera_surface_automations set next_run_at = p_at, updated_at = p_at where id = v_company.automation_id;
		insert into public.qorpera_fill_places_log(profile_id, at, kind) values (v_profile, p_at, 'look');
		delete from public.qorpera_fill_places_log where profile_id = v_profile and at < p_at - interval '60 days';
	end loop;
end $$;

create function public.qorpera_look_waits_for_place(p_automation public.qorpera_surface_automations, p_at timestamptz)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
	v_mine boolean;
	v_company record;
begin
	if p_automation.target_surface_slug is not null or p_automation.claude_binding_id is null or not exists (
		select 1 from public.qorpera_fill_places_companies as named where named.profile_id = p_automation.profile_id) then
		return false; end if;
	v_mine := public.qorpera_fill_places_lock(p_automation.profile_id);
	select company.* into v_company from public.qorpera_filled_company(p_automation.profile_id, p_at) as company;
	if v_company.login_id is distinct from public.qorpera_binding_plan(p_automation.claude_binding_id) then return false; end if;
	return not v_mine
		or v_company.places - v_company.used - v_company.looking <= (select count(*)
			from public.qorpera_surface_automations as earlier
			where earlier.profile_id = p_automation.profile_id and earlier.target_surface_slug is null and earlier.enabled
				and earlier.claude_binding_id is not null and earlier.next_run_at <= p_at
				and (earlier.next_run_at, earlier.id) < (p_automation.next_run_at, p_automation.id));
end $$;

create function public.qorpera_sessions_without_place(p_at timestamptz)
returns uuid[] language plpgsql security definer set search_path = '' as $$
declare
	v_profile uuid;
	v_mine boolean;
	v_company record;
	v_pace record;
	v_held uuid[] := '{}';
begin
	for v_profile in select company.profile_id from public.qorpera_fill_places_companies as company order by company.profile_id loop
		v_mine := public.qorpera_fill_places_lock(v_profile);
		select company.* into v_company from public.qorpera_filled_company(v_profile, p_at) as company;
		continue when v_company.automation_id is null;
		select pace.* into v_pace from public.qorpera_fill_places_pace(v_profile) as pace;
		v_held := v_held || array(
			select waiting.session_id
			from public.qorpera_work_waiting_for_place(v_profile, v_company.login_id, v_company.finished_limit, p_at) as waiting
			where not v_mine or waiting.area_full or p_at < v_pace.retry_from
				or waiting.place_in_line > least(v_company.places - v_company.used - v_company.looking,
					case when v_pace.failures > 1 then 1 end));
	end loop;
	return v_held;
end $$;

create function public.qorpera_run_waits_for_place(p_run_id uuid, p_at timestamptz)
returns boolean language plpgsql stable security definer set search_path = '' as $$
declare
	v_session public.qorpera_surface_sessions%rowtype;
	v_company record;
begin
	select session.* into v_session from public.qorpera_wake_occurrences as wake
	join public.qorpera_fill_places_companies as named on named.profile_id = wake.profile_id
	join public.qorpera_runtime_workers as worker on worker.id = wake.source_id
	join public.qorpera_surface_sessions as session on session.id = worker.surface_session_id
	where wake.run_id = p_run_id and wake.source_kind = 'worker-dispatch';
	if v_session.id is null or not public.qorpera_company_started_turn(v_session) then return false; end if;
	select company.* into v_company from public.qorpera_filled_company(v_session.profile_id, p_at) as company;
	if v_company.login_id is distinct from public.qorpera_binding_plan(v_session.claude_binding_id) then return false; end if;
	return p_at < (select pace.retry_from from public.qorpera_fill_places_pace(v_session.profile_id) as pace)
		or v_company.places - v_company.used - v_company.looking <= (select count(*)
			from public.qorpera_work_waiting_for_place(v_session.profile_id, v_company.login_id, v_company.finished_limit, p_at) as waiting
			where not waiting.area_full and waiting.session_id <> v_session.id);
end $$;

create function public.qorpera_fill_places_watch()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_kind text := case when new.state = 'failed' and old.state in ('queued', 'running', 'reconciling', 'reconciling_running') then 'failed'
	when new.state = 'running' and old.state = 'queued' then 'started'
	when old.state = 'running' and new.state in ('ready', 'needs_input', 'completed') then 'done' end;
begin
	if v_kind is null or not exists (select 1 from public.qorpera_fill_places_companies as named
		where named.profile_id = new.profile_id) then return null; end if;
	insert into public.qorpera_fill_places_log(profile_id, at, kind)
	select pulse.profile_id, clock_timestamp(), v_kind from public.qorpera_surface_automations as pulse
	where pulse.profile_id = new.profile_id and pulse.key = 'cofounder-pulse'
		and public.qorpera_binding_plan(pulse.claude_binding_id) = public.qorpera_binding_plan(new.claude_binding_id)
		and public.qorpera_company_started_turn(new);
	return null;
end $$;
create trigger qorpera_fill_places_watch after update of state on public.qorpera_surface_sessions
	for each row when (new.state is distinct from old.state and new.claude_binding_id is not null and not new.is_internal)
	execute function public.qorpera_fill_places_watch();

create function public.qorpera_places_note(p_profile_id uuid)
returns text language sql stable security definer set search_path = '' as $$
	with company as (
		select filled.*, greatest(0, filled.places - filled.used - (select count(*) from public.qorpera_work_waiting_for_place(
			p_profile_id, filled.login_id, filled.finished_limit, clock_timestamp()) as waiting where not waiting.area_full)) as free
		from public.qorpera_filled_company(p_profile_id, clock_timestamp()) as filled
	), areas as (
		select surface.slug, public.qorpera_surface_finished_waiting(surface.id) as finished
		from public.qorpera_surfaces as surface where surface.profile_id = p_profile_id and surface.status = 'active'
	), going as (
		select surface.slug || ' ' || session.id::text
			|| case when session.state in ('running', 'reconciling_running') then ' (at work)' else ' (queued)' end as line, session.created_at
		from public.qorpera_surface_sessions as session join public.qorpera_surfaces as surface on surface.id = session.surface_id
		where session.profile_id = p_profile_id and session.state in ('queued', 'running', 'reconciling', 'reconciling_running')
		order by session.created_at limit 24
	)
	select E'\n\n# Room on the plan\nThe plan that pays for this company has room for ' || company.places || ' agents at once. '
		|| company.used || ' at work now, this check-in not counted, and ' || company.free || case company.free when 1 then ' place is' else ' places are' end
		|| ' free. '
		|| coalesce('Already going on in the whole company, as interface and surfaceSessionId: '
			|| (select string_agg(going.line, ', ' order by going.created_at) from going)
			|| '. Their titles are in senses.surfaces; conversations, routines and workers use places too. ',
			'No session is at work or queued. ')
		|| coalesce('Finished work that waits for a member''s yes: ' || (select string_agg(areas.slug || ' ' || areas.finished, ', ' order by areas.slug)
			from areas where areas.finished > 0) || '. ', '')
		|| coalesce('Start no new session in ' || (select string_agg(areas.slug, ', ' order by areas.slug)
			from areas where areas.finished >= company.finished_limit) || ' until a member has answered: enough waits there. ', '')
		|| case when company.free = 0 then 'What you start now waits until a place is free, so start only what should come next.'
			else 'Fill the free places in this run, one piece of work for each, at most ' || company.free || '.' end
		|| E'\nChoose with one question: what must be true for this company to win, and is not proven yet? Take what matters most first. '
		|| 'Give each session one such thing to prove and say how one will see that it is proven or wrong. '
		|| 'Do not begin what already goes on or waits for a yes. That you noticed a problem is no reason to work on it now.'
		|| E'\nLeave a place empty when all that must be true is proven or being worked on, when the next step waits for a member or for '
		|| 'someone''s answer, or when the work would only repeat, polish or prepare. An empty place is better than work made only to '
		|| 'look busy, and you are asked again later.'
	from company
$$;

create function public.qorpera_places_in_use(p_profile_id uuid, p_from timestamptz default statement_timestamp() - interval '2 days',
	p_to timestamptz default statement_timestamp(), p_step interval default interval '1 hour')
returns table (from_at timestamptz, to_at timestamptz, places numeric, in_use numeric, left_empty numeric, percent numeric)
language sql stable security definer set search_path = '' as $$
	with plan as (
		select share.id, share.login_id from public.qorpera_surface_automations as pulse
		join public.qorpera_plan_shares as share on share.profile_id = pulse.profile_id and share.owner_user_id = pulse.owner_user_id
			and share.login_id = public.qorpera_binding_plan(pulse.claude_binding_id)
		where pulse.profile_id = p_profile_id and pulse.key = 'cofounder-pulse'
	), work as materialized (
		select item.started_at, item.ended_at from plan
		cross join lateral public.qorpera_plan_work(plan.login_id, p_from, p_to) as item where item.profile_id = p_profile_id
	), looks as (
		select look.at, least(lead(look.at) over (order by look.at), started.at) as until
		from public.qorpera_fill_places_log as look
		left join lateral (select min(log.at) as at from public.qorpera_fill_places_log as log
			where log.profile_id = p_profile_id and log.kind = 'started' and log.at > look.at) as started on true
		where look.profile_id = p_profile_id and look.kind = 'look'
	), minutes as (
		select minute.at, floor(extract(epoch from minute.at - p_from) / extract(epoch from p_step)) as step, room.places,
			(select count(*) from work where work.started_at <= minute.at and work.ended_at > minute.at) as at_work,
			exists (select 1 from looks where looks.at <= minute.at and coalesce(looks.until, 'infinity') > minute.at
				and coalesce(looks.until, 'infinity') > looks.at + interval '15 minutes') as nothing_to_do
		from plan cross join generate_series(p_from, p_to - interval '1 minute', interval '1 minute') as minute(at)
		cross join lateral (select last.places from public.qorpera_plan_rooms as last
			where last.share_id = plan.id and last.hour > minute.at - interval '6 hours' and last.hour <= minute.at
			order by last.hour desc limit 1) as room
		where room.places is not null
	)
	select p_from + minutes.step * p_step, least(p_to, p_from + (minutes.step + 1) * p_step), round(avg(minutes.places), 2),
		round(avg(least(minutes.at_work, minutes.places)), 2),
		round(avg(case when minutes.nothing_to_do then minutes.places - least(minutes.at_work, minutes.places) else 0 end), 2),
		round(100.0 * sum(least(minutes.at_work, minutes.places)) / nullif(sum(minutes.places), 0), 1)
	from minutes group by minutes.step order by minutes.step
$$;

revoke all on function public.qorpera_binding_plan(uuid), public.qorpera_fill_places_lock(uuid),
	public.qorpera_places_used(uuid, uuid, timestamptz), public.qorpera_filled_company(uuid, timestamptz),
	public.qorpera_company_started_turn(public.qorpera_surface_sessions), public.qorpera_surface_finished_waiting(uuid),
	public.qorpera_work_waiting_for_place(uuid, uuid, integer, timestamptz), public.qorpera_fill_places_pace(uuid),
	public.qorpera_fill_places(timestamptz),
	public.qorpera_look_waits_for_place(public.qorpera_surface_automations, timestamptz),
	public.qorpera_sessions_without_place(timestamptz), public.qorpera_run_waits_for_place(uuid, timestamptz),
	public.qorpera_fill_places_watch(), public.qorpera_places_note(uuid),
	public.qorpera_places_in_use(uuid, timestamptz, timestamptz, interval)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

do $$
declare
	v_patches constant text[][] := array[
		array['public.qorpera_native_mission_create(uuid,text,text,uuid,jsonb,uuid)',
			E'\tperform public.qorpera_mission_insert_tasks(p_profile_id, v_mission.id, p_tasks);\n',
			E'\tperform public.qorpera_mission_insert_tasks(p_profile_id, v_mission.id, p_tasks);\n'
			|| E'\tupdate public.qorpera_swarm_tasks set asked_by_run_id = p_run_id\n'
			|| E'\twhere mission_id = v_mission.id and asked_by_run_id is null and surface_session_id is null;\n'],
		array['public.qorpera_native_mission_add_tasks(uuid,uuid,jsonb,uuid)',
			E'\tperform public.qorpera_mission_insert_tasks(p_profile_id, v_mission.id, p_tasks);\n',
			E'\tperform public.qorpera_mission_insert_tasks(p_profile_id, v_mission.id, p_tasks);\n'
			|| E'\tupdate public.qorpera_swarm_tasks set asked_by_run_id = p_run_id\n'
			|| E'\twhere mission_id = v_mission.id and asked_by_run_id is null and surface_session_id is null;\n'],
		array['public.qorpera_surface_claim_due_automations(integer)',
			E'\tfor v_auto in\n\t\twith picked as (\n',
			E'\tperform public.qorpera_fill_places(v_now);\n\n\tfor v_auto in\n\t\twith picked as (\n'],
		array['public.qorpera_surface_claim_due_automations(integer)',
			E'\t\t\t\tand not public.qorpera_surface_company_paused(a.profile_id)\n',
			E'\t\t\t\tand not public.qorpera_surface_company_paused(a.profile_id)\n'
			|| E'\t\t\t\tand not public.qorpera_look_waits_for_place(a, v_now)\n'],
		array['public.qorpera_surface_claim_pending_jobs_for_lane(integer,text)',
			E'\tv_alive boolean;\nbegin\n', E'\tv_alive boolean;\n\tv_held uuid[];\nbegin\n'],
		array['public.qorpera_surface_claim_pending_jobs_for_lane(integer,text)',
			E'\t\tv_automations := public.qorpera_surface_claim_due_automations(v_cap);\n',
			E'\t\tv_automations := public.qorpera_surface_claim_due_automations(v_cap);\n'
			|| E'\t\tv_held := public.qorpera_sessions_without_place(v_now);\n'],
		array['public.qorpera_surface_claim_pending_jobs_for_lane(integer,text)',
			E'\t\t\t\tand not public.qorpera_surface_company_paused(s.profile_id)\n\t\t\t\tand (s.wake_id is null',
			E'\t\t\t\tand not public.qorpera_surface_company_paused(s.profile_id)\n\t\t\t\tand s.id <> all (v_held)\n\t\t\t\tand (s.wake_id is null'],
		array['public.qorpera_surface_trigger_automation(uuid)',
			E'\t\t\t\t\t\twhere wake.routine_id = v_routine_id and wake.status <> ''cancelled'')), '''');\n',
			E'\t\t\t\t\t\twhere wake.routine_id = v_routine_id and wake.status <> ''cancelled'')), '''')\n'
			|| E'\t\t\t\t\t|| coalesce(public.qorpera_places_note(v_auto.profile_id), '''');\n']];
	v_definition text;
	v_count integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_definition := pg_get_functiondef(v_patches[v_i][1]::regprocedure);
		v_count := (length(v_definition) - length(replace(v_definition, v_patches[v_i][2], ''))) / length(v_patches[v_i][2]);
		if v_count <> 1 then
			raise exception '20261001004000 anchor found % time(s) in %', v_count, v_patches[v_i][1]; end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
	end loop;
end $$;
