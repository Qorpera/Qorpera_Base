set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_filled_company(uuid,timestamptz)') is null
		or to_regprocedure('public.qorpera_login_refused(uuid)') is null
		or to_regprocedure('public.qorpera_login_mail_news(uuid)') is null then
		raise exception '20261001515000 needs 20261001004000, 20261001506000 and 20261001507000'; end if;
end $$;

alter table public.qorpera_fill_places_companies add column all_plans boolean not null default false;

create function public.qorpera_plan_fills(p_profile_id uuid, p_user_id uuid, p_login_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_fill_places_companies as company
		join public.qorpera_surface_automations as pulse on pulse.profile_id = company.profile_id and pulse.key = 'cofounder-pulse'
			and pulse.target_surface_slug is null and pulse.enabled and pulse.claude_binding_id is not null
			and pulse.owner_user_id = p_user_id
		join public.qorpera_plan_shares_standing(p_login_id) as share on share.profile_id = company.profile_id
			and share.owner_user_id = p_user_id and share.claude_login_id is not null
			and (share.share_percent > 0 or not company.all_plans)
		where company.profile_id = p_profile_id
			and (company.all_plans or share.login_id = public.qorpera_binding_plan(pulse.claude_binding_id)))
$$;

create function public.qorpera_claude_plan_binding(p_profile_id uuid, p_user_id uuid, p_login_id uuid)
returns uuid language sql stable security definer set search_path = '' as $$
	select binding.id from public.qorpera_claude_login_links as link
	join public.qorpera_provider_connections as connection on connection.id = link.connection_id and connection.status = 'active'
	join public.qorpera_provider_connection_versions as login_version on login_version.connection_id = connection.id
		and login_version.authorization_state = 'active' and login_version.allow_autonomous
		and not exists (select 1 from public.qorpera_provider_connection_versions as newer
			where newer.connection_id = connection.id and newer.version > login_version.version)
	join public.qorpera_execution_sponsor_versions as sponsor on sponsor.provider_connection_id = connection.id
		and sponsor.provider_connection_version = login_version.version
		and sponsor.sponsor_kind = 'member_connection' and sponsor.allow_autonomous
	join public.qorpera_execution_sponsor_bindings as binding on binding.id = sponsor.binding_id
		and binding.profile_id = p_profile_id and binding.created_by_user_id = p_user_id and binding.status = 'active'
	where link.profile_id = p_profile_id and link.login_id = p_login_id
		and public.qorpera_claude_payer_stands(connection.id, p_profile_id, p_user_id)
		and not exists (select 1 from public.qorpera_execution_sponsor_versions as newer
			where newer.binding_id = binding.id and newer.version > sponsor.version)
	order by sponsor.created_at, binding.id limit 1
$$;

create function public.qorpera_filled_plans(p_profile_id uuid, p_at timestamptz, p_without_check_in uuid default null)
returns table (login_id uuid, binding_id uuid, resets_at timestamptz, places integer, used integer, looking integer, free integer)
language sql stable security definer set search_path = '' as $$
	select plan.login_id, plan.binding_id,
		case when room.resets_at > p_at then room.resets_at else room.resets_at + interval '7 days' end,
		counted.places, counted.used, counted.looking, greatest(0, counted.places - counted.used - counted.looking)
	from (
		select share.id as share_id, share.login_id, company.all_plans, case when company.all_plans
			then public.qorpera_claude_plan_binding(p_profile_id, share.owner_user_id, share.login_id) else pulse.claude_binding_id end as binding_id
		from public.qorpera_fill_places_companies as company
		join public.qorpera_surface_automations as pulse on pulse.profile_id = company.profile_id and pulse.key = 'cofounder-pulse'
		join public.qorpera_plan_shares as share on share.profile_id = company.profile_id
			and share.owner_user_id = pulse.owner_user_id
		where company.profile_id = p_profile_id and public.qorpera_plan_fills(p_profile_id, share.owner_user_id, share.login_id)
	) as plan
	cross join lateral (select last.places, last.resets_at from public.qorpera_plan_rooms as last
		where last.share_id = plan.share_id and last.hour > p_at - interval '6 hours' and last.hour <= p_at
		order by last.hour desc limit 1) as room
	cross join lateral (select case when plan.all_plans then public.qorpera_claude_binding_state(p_profile_id, plan.binding_id)
		->> 'state' end as state offset 0) as paid
	cross join lateral (select case when paid.state = 'used_up' then 0 else room.places end as places,
		public.qorpera_places_used(p_profile_id, plan.login_id, p_at) as used,
		(select count(*)::integer from public.qorpera_surface_automations as looking
			where looking.profile_id = p_profile_id and looking.target_surface_slug is null and looking.enabled
				and looking.id is distinct from p_without_check_in and looking.last_run_at > p_at - interval '1 minute'
				and public.qorpera_binding_plan(looking.claude_binding_id) = plan.login_id
				and not exists (select 1 from public.qorpera_wake_occurrences as wake
					where wake.routine_id = looking.routine_id and wake.scheduled_for >= looking.last_run_at)) as looking offset 0) as counted
	where room.places is not null and (not plan.all_plans
		or (paid.state in ('ok', 'used_up') and not public.qorpera_login_refused(plan.login_id)))
$$;

create function public.qorpera_background_room(p_owner_user_id uuid, p_at timestamptz)
returns integer language sql stable security definer set search_path = '' as $$
	select greatest(0, public.qorpera_claude_background_cap(p_owner_user_id) - greatest(
		public.qorpera_claude_worker_active_count(p_owner_user_id),
		(select coalesce(sum(public.qorpera_places_used(share.profile_id, share.login_id, p_at)), 0)::integer
			from public.qorpera_plan_shares as share
			join public.qorpera_fill_places_companies as company on company.profile_id = share.profile_id and company.all_plans
			where share.owner_user_id = p_owner_user_id and share.claude_login_id is not null)))
$$;

drop function public.qorpera_filled_company(uuid, timestamptz);
create function public.qorpera_filled_company(p_profile_id uuid, p_at timestamptz, p_without_check_in uuid default null)
returns table (automation_id uuid, owner_user_id uuid, all_plans boolean, places integer, used integer, free integer,
	finished_limit integer, last_look_at timestamptz, logins uuid[], bindings uuid[], open integer[])
language sql stable security definer set search_path = '' as $$
	select pulse.id, pulse.owner_user_id, company.all_plans, total.places, total.used,
		case when company.all_plans then least(total.free, greatest(0, public.qorpera_background_room(pulse.owner_user_id, p_at) - total.looking))
			else total.free end,
		company.finished_limit, pulse.last_run_at, total.logins, total.bindings, total.open
	from public.qorpera_fill_places_companies as company
	join public.qorpera_surface_automations as pulse on pulse.profile_id = company.profile_id and pulse.key = 'cofounder-pulse'
	cross join lateral (select sum(plan.places)::integer as places, sum(plan.used)::integer as used, sum(plan.looking)::integer as looking,
			sum(plan.free)::integer as free, array_agg(plan.login_id order by plan.resets_at, plan.login_id) as logins,
			array_agg(plan.binding_id order by plan.resets_at, plan.login_id) as bindings,
			array_agg(plan.free order by plan.resets_at, plan.login_id) as open
		from public.qorpera_filled_plans(p_profile_id, p_at, p_without_check_in) as plan) as total
	where company.profile_id = p_profile_id and total.logins is not null
$$;

create function public.qorpera_company_may_choose(p_profile_id uuid, p_binding_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_fill_places_companies as company
		join public.qorpera_surface_automations as pulse on pulse.profile_id = company.profile_id and pulse.key = 'cofounder-pulse'
		where company.profile_id = p_profile_id and case when company.all_plans
			then public.qorpera_claude_binding_owner(p_binding_id) = pulse.owner_user_id
				and not public.qorpera_claude_login_is_key(public.qorpera_binding_claude_login(p_binding_id))
			else public.qorpera_binding_plan(p_binding_id) = public.qorpera_binding_plan(pulse.claude_binding_id) end)
$$;

drop function public.qorpera_work_waiting_for_place(uuid, uuid, integer, timestamptz);
create function public.qorpera_work_waiting_for_place(p_profile_id uuid, p_finished_limit integer, p_at timestamptz, p_logins uuid[])
returns table (session_id uuid, area_full boolean, may_start boolean, stays_on uuid, place_in_line bigint)
language sql stable security definer set search_path = '' as $$
	select session.id, session.worker_id is null
			and public.qorpera_surface_finished_waiting(session.surface_id) >= p_finished_limit,
		session.lease_expires_at is null or session.lease_expires_at <= p_at,
		case when session.worker_id is not null then public.qorpera_binding_plan(session.claude_binding_id) end,
		row_number() over (order by session.created_at, session.id)
	from public.qorpera_surface_sessions as session
	where session.profile_id = p_profile_id and session.state = 'queued' and session.claude_binding_id is not null
		and public.qorpera_company_may_choose(p_profile_id, session.claude_binding_id)
		and public.qorpera_company_started_turn(session)
		and (session.worker_id is null or public.qorpera_binding_plan(session.claude_binding_id) = any (p_logins))
$$;

create function public.qorpera_work_that_can_start(p_profile_id uuid, p_finished_limit integer, p_at timestamptz, p_logins uuid[], p_open integer[])
returns integer language sql stable security definer set search_path = '' as $$
	with waiting as materialized (
		select work.stays_on from public.qorpera_work_waiting_for_place(p_profile_id, p_finished_limit, p_at, p_logins) as work where not work.area_full
	)
	select ((select count(*) from waiting where waiting.stays_on is null)
		+ coalesce((select sum(least(plan.open, (select count(*) from waiting where waiting.stays_on = plan.login_id)))
			from unnest(p_logins, p_open) as plan(login_id, open)), 0))::integer
$$;

create function public.qorpera_link_company_plans(p_profile_id uuid)
returns void language plpgsql security definer set search_path = '' set lock_timeout = '500ms' as $$
begin
	perform public.qorpera_link_member_claude_login(p_profile_id, share.owner_user_id, share.login_id)
	from public.qorpera_plan_shares as share
	where share.profile_id = p_profile_id and public.qorpera_plan_fills(p_profile_id, share.owner_user_id, share.login_id)
		and not exists (select 1 from public.qorpera_claude_login_links as link
			where link.profile_id = p_profile_id and link.login_id = share.login_id);
exception when others then
	raise warning 'The plans of company % were not linked: % (%)', p_profile_id, sqlerrm, sqlstate;
end $$;

create function public.qorpera_check_in_takes_plan(p_automation_id uuid, p_at timestamptz)
returns void language plpgsql security definer set search_path = '' set lock_timeout = '500ms' as $$
declare
	v_automation public.qorpera_surface_automations%rowtype;
	v_to uuid;
	v_waited boolean;
begin
	select * into v_automation from public.qorpera_surface_automations where id = p_automation_id;
	if v_automation.target_surface_slug is not null or v_automation.claude_binding_id is null
		or not exists (select 1 from public.qorpera_fill_places_companies as company
			where company.profile_id = v_automation.profile_id and company.all_plans)
		or not public.qorpera_company_may_choose(v_automation.profile_id, v_automation.claude_binding_id) then return; end if;
	with plans as (
		select plan.* from public.qorpera_filled_plans(v_automation.profile_id, p_at, v_automation.id) as plan
	)
	select plans.binding_id into v_to from plans
	where plans.free > 0 or not exists (select 1 from plans as own
		where own.login_id = public.qorpera_binding_plan(v_automation.claude_binding_id))
	order by plans.free > 0 desc, plans.resets_at, plans.login_id limit 1;
	if v_to is null or v_to = v_automation.claude_binding_id then return; end if;
	v_waited := public.qorpera_surface_automation_waits(v_automation.id);
	update public.qorpera_surface_automations set claude_binding_id = v_to, updated_at = p_at,
		status = case when status = 'needs_attention' then 'idle' else status end where id = v_automation.id;
	update public.qorpera_wake_occurrences set status = 'cancelled', finished_at = p_at,
		blocked_reason = 'Another plan of the same owner pays for this check-in now'
	where routine_id = v_automation.routine_id and wake_kind = 'routine' and status = 'queued'
		and sponsor_binding_id = v_automation.claude_binding_id;
	if v_waited and not public.qorpera_surface_automation_waits(v_automation.id) then
		update public.qorpera_surface_automations set next_run_at = p_at where id = v_automation.id; end if;
exception when others then
	raise warning 'Check-in % stays on its plan: % (%)', p_automation_id, sqlerrm, sqlstate;
end $$;

create or replace function public.qorpera_fill_places(p_at timestamptz)
returns void language plpgsql security definer set search_path = '' as $$
declare
	v_profile uuid;
	v_all_plans boolean;
	v_company record;
	v_pace record;
begin
	for v_profile, v_all_plans in select company.profile_id, company.all_plans
		from public.qorpera_fill_places_companies as company order by company.profile_id loop
		continue when not public.qorpera_fill_places_lock(v_profile);
		if v_all_plans then
			perform public.qorpera_link_company_plans(v_profile);
			perform public.qorpera_check_in_takes_plan(automation.id, p_at)
			from (select held.id from public.qorpera_surface_automations as held
				where held.profile_id = v_profile and held.target_surface_slug is null and held.enabled and held.claude_binding_id is not null
					and (public.qorpera_claude_binding_state(v_profile, held.claude_binding_id) ->> 'state' <> 'ok'
						or public.qorpera_login_refused(public.qorpera_binding_plan(held.claude_binding_id)))
				order by held.id for update skip locked) as automation;
		end if;
		select company.* into v_company from public.qorpera_filled_company(v_profile, p_at) as company;
		continue when v_company.automation_id is null
			or v_company.free - public.qorpera_work_that_can_start(v_profile, v_company.finished_limit, p_at, v_company.logins, v_company.open) < 1;
		select pace.* into v_pace from public.qorpera_fill_places_pace(v_profile) as pace;
		continue when p_at < greatest(coalesce(v_company.last_look_at, '-infinity') + v_pace.look_wait, v_pace.retry_from)
			or public.qorpera_surface_company_paused(v_profile) or public.qorpera_company_at_zero(v_profile, p_at)
			or public.qorpera_surface_automation_waits(v_company.automation_id);
		perform 1 from public.qorpera_surface_automations as pulse
		where pulse.id = v_company.automation_id and pulse.enabled and pulse.status = 'idle'
			and (pulse.next_run_at is null or pulse.next_run_at > p_at)
			and (v_all_plans or public.qorpera_claude_binding_state(v_profile, pulse.claude_binding_id) ->> 'state' = 'ok')
		for update skip locked;
		continue when not found;
		update public.qorpera_surface_automations set next_run_at = p_at, updated_at = p_at where id = v_company.automation_id;
		insert into public.qorpera_fill_places_log(profile_id, at, kind) values (v_profile, p_at, 'look');
		delete from public.qorpera_fill_places_log where profile_id = v_profile and at < p_at - interval '60 days';
	end loop;
end $$;

create or replace function public.qorpera_look_waits_for_place(p_automation public.qorpera_surface_automations, p_at timestamptz)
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
	if v_company.automation_id is null or not public.qorpera_company_may_choose(p_automation.profile_id, p_automation.claude_binding_id) then
		return false; end if;
	return not v_mine
		or v_company.free <= (select count(*)
			from public.qorpera_surface_automations as earlier
			where earlier.profile_id = p_automation.profile_id and earlier.target_surface_slug is null and earlier.enabled
				and earlier.claude_binding_id is not null and earlier.next_run_at <= p_at
				and (earlier.next_run_at, earlier.id) < (p_automation.next_run_at, p_automation.id));
end $$;

create or replace function public.qorpera_sessions_without_place(p_at timestamptz)
returns uuid[] language plpgsql security definer set search_path = '' as $$
declare
	v_profile uuid;
	v_mine boolean;
	v_company record;
	v_pace record;
	v_left integer;
	v_open integer[];
	v_plan integer;
	v_work record;
	v_owners uuid[] := '{}';
	v_held uuid[] := '{}';
begin
	for v_profile in select company.profile_id from public.qorpera_fill_places_companies as company order by company.profile_id loop
		v_mine := public.qorpera_fill_places_lock(v_profile);
		select company.* into v_company from public.qorpera_filled_company(v_profile, p_at) as company;
		continue when v_company.automation_id is null;
		select pace.* into v_pace from public.qorpera_fill_places_pace(v_profile) as pace;
		v_left := case when not v_mine or p_at < v_pace.retry_from then 0
			else least(v_company.free, case when v_pace.failures > 1 then 1 end) end;
		if v_company.all_plans and v_company.owner_user_id = any (v_owners) then
			v_left := least(v_left, public.qorpera_background_room(v_company.owner_user_id, p_at)
				- cardinality(array_positions(v_owners, v_company.owner_user_id))); end if;
		v_open := v_company.open;
		for v_work in select waiting.* from public.qorpera_work_waiting_for_place(v_profile, v_company.finished_limit, p_at, v_company.logins) as waiting
			order by waiting.place_in_line loop
			v_plan := null;
			if v_left > 0 and not v_work.area_full and v_work.may_start then
				select plan.place into v_plan from unnest(v_company.logins, v_open) with ordinality as plan(login_id, open, place)
				where plan.open > 0 and plan.login_id = coalesce(v_work.stays_on, plan.login_id) order by plan.place limit 1;
			end if;
			if v_plan is not null and v_company.all_plans and v_work.stays_on is null then
				begin
					perform 1 from public.qorpera_surface_sessions as session
					where session.id = v_work.session_id and session.state = 'queued' for update skip locked;
					if not found then v_plan := null; end if;
					update public.qorpera_surface_sessions set claude_binding_id = v_company.bindings[v_plan]
					where v_plan is not null and id = v_work.session_id and claude_binding_id <> v_company.bindings[v_plan];
				exception when others then
					raise warning 'Session % waits, its plan could not be chosen: % (%)', v_work.session_id, sqlerrm, sqlstate;
					v_plan := null;
				end;
			end if;
			if v_plan is null then
				v_held := v_held || v_work.session_id;
				continue;
			end if;
			v_open[v_plan] := v_open[v_plan] - 1;
			v_left := v_left - 1;
			v_owners := v_owners || v_company.owner_user_id;
		end loop;
	end loop;
	return v_held;
end $$;

create or replace function public.qorpera_fill_places_watch()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_kind text := case when new.state = 'failed' and old.state in ('queued', 'running', 'reconciling', 'reconciling_running') then 'failed'
	when new.state = 'running' and old.state = 'queued' then 'started'
	when old.state = 'running' and new.state in ('ready', 'needs_input', 'completed') then 'done' end;
begin
	if v_kind is null or not public.qorpera_company_may_choose(new.profile_id, new.claude_binding_id)
		or not public.qorpera_company_started_turn(new) then return null; end if;
	insert into public.qorpera_fill_places_log(profile_id, at, kind) values (new.profile_id, clock_timestamp(), v_kind);
	return null;
end $$;

create or replace function public.qorpera_surface_steer_payer(p_profile_id uuid, p_session_id uuid, p_run_id uuid)
returns uuid language plpgsql stable security definer set search_path = '' as $$
declare v_payer jsonb := public.qorpera_interface_run_payer(p_profile_id, p_run_id); v_binding uuid;
begin
	select session.claude_binding_id into v_binding from public.qorpera_surface_sessions as session
	where session.id = p_session_id and session.profile_id = p_profile_id;
	if not found then return null; end if;
	if v_binding is null and v_payer is null then return null; end if;
	if v_binding is null or public.qorpera_claude_kinds_differ(public.qorpera_binding_claude_login(v_binding),
		public.qorpera_binding_claude_login((v_payer ->> 'binding')::uuid)) then
		raise exception 'This session is not paid by the Claude login this conversation runs on. Reply in the Interface, or start a new session.'
			using errcode = '55000';
	elsif v_payer is null then
		raise exception 'This session runs on a Claude login and this conversation does not. Reply in the Interface, or start a new session.'
			using errcode = '55000';
	elsif public.qorpera_claude_binding_owner(v_binding) is distinct from (v_payer ->> 'owner')::uuid then
		raise exception 'This session runs on %. Start your own session to go on.',
			public.qorpera_claude_owner_words(p_profile_id, v_binding) using errcode = '55000';
	end if;
	if exists (select 1 from public.qorpera_fill_places_companies as company where company.profile_id = p_profile_id and company.all_plans)
		and public.qorpera_run_asked_by(p_run_id) is null
		and public.qorpera_claude_binding_state(p_profile_id, v_binding) ->> 'state' in ('ok', 'used_up') then return v_binding; end if;
	return (v_payer ->> 'binding')::uuid;
end $$;

create or replace function public.qorpera_places_note(p_profile_id uuid)
returns text language sql stable security definer set search_path = '' as $$
	with company as (
		select filled.*, cardinality(filled.logins) as plans,
			greatest(0, case when filled.all_plans then filled.free else filled.places - filled.used end
				- public.qorpera_work_that_can_start(p_profile_id, filled.finished_limit, clock_timestamp(), filled.logins,
					case when filled.all_plans then filled.open else array[greatest(0, filled.places - filled.used)] end)) as left_over
		from public.qorpera_filled_company(p_profile_id, clock_timestamp(), (select pulse.id from public.qorpera_surface_automations as pulse
			where pulse.profile_id = p_profile_id and pulse.key = 'cofounder-pulse')) as filled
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
	select E'\n\n# Room on the plan\n' || case when company.plans > 1
			then 'The ' || company.plans || ' plans that pay for this company together have room for ' || company.places || ' agents at once. '
			else 'The plan that pays for this company has room for ' || company.places || ' agents at once. ' end
		|| company.used || ' at work now, this check-in not counted, and ' || company.left_over
		|| case company.left_over when 1 then ' place is' else ' places are' end || ' free. '
		|| coalesce('Already going on in the whole company, as interface and surfaceSessionId: '
			|| (select string_agg(going.line, ', ' order by going.created_at) from going)
			|| '. Their titles are in senses.surfaces; conversations, routines and workers use places too. ',
			'No session is at work or queued. ')
		|| coalesce('Finished work that waits for a member''s yes: ' || (select string_agg(areas.slug || ' ' || areas.finished, ', ' order by areas.slug)
			from areas where areas.finished > 0) || '. ', '')
		|| coalesce('Start no new session in ' || (select string_agg(areas.slug, ', ' order by areas.slug)
			from areas where areas.finished >= company.finished_limit) || ' until a member has answered: enough waits there. ', '')
		|| case when company.left_over = 0 then 'What you start now waits until a place is free, so start only what should come next.'
			else 'Fill the free places in this run, one piece of work for each, at most ' || company.left_over || '.' end
		|| E'\nChoose with one question: what must be true for this company to win, and is not proven yet? Take what matters most first. '
		|| 'Give each session one such thing to prove and say how one will see that it is proven or wrong. '
		|| 'Do not begin what already goes on or waits for a yes. That you noticed a problem is no reason to work on it now.'
		|| E'\nLeave a place empty when all that must be true is proven or being worked on, when the next step waits for a member or for '
		|| 'someone''s answer, or when the work would only repeat, polish or prepare. An empty place is better than work made only to '
		|| 'look busy, and you are asked again later.'
	from company
$$;

create or replace function public.qorpera_places_in_use(p_profile_id uuid, p_from timestamptz default statement_timestamp() - interval '2 days',
	p_to timestamptz default statement_timestamp(), p_step interval default interval '1 hour')
returns table (from_at timestamptz, to_at timestamptz, places numeric, in_use numeric, left_empty numeric, percent numeric)
language sql stable security definer set search_path = '' as $$
	with plans as (
		select share.id, share.login_id from public.qorpera_surface_automations as pulse
		join public.qorpera_plan_shares as share on share.profile_id = pulse.profile_id and share.owner_user_id = pulse.owner_user_id
			and (share.login_id = public.qorpera_binding_plan(pulse.claude_binding_id) or (share.claude_login_id is not null and exists (
				select 1 from public.qorpera_fill_places_companies as company where company.profile_id = pulse.profile_id and company.all_plans)))
		where pulse.profile_id = p_profile_id and pulse.key = 'cofounder-pulse'
	), work as materialized (
		select plans.id, item.started_at, item.ended_at from plans
		cross join lateral public.qorpera_plan_work(plans.login_id, p_from, p_to) as item where item.profile_id = p_profile_id
	), looks as (
		select look.at, least(lead(look.at) over (order by look.at), started.at) as until
		from public.qorpera_fill_places_log as look
		left join lateral (select min(log.at) as at from public.qorpera_fill_places_log as log
			where log.profile_id = p_profile_id and log.kind = 'started' and log.at > look.at) as started on true
		where look.profile_id = p_profile_id and look.kind = 'look'
	), minutes as (
		select minute.at, floor(extract(epoch from minute.at - p_from) / extract(epoch from p_step)) as step,
			sum(room.places) as places, sum(least(room.places, (select count(*) from work where work.id = plans.id
				and work.started_at <= minute.at and work.ended_at > minute.at))) as at_work,
			exists (select 1 from looks where looks.at <= minute.at and coalesce(looks.until, 'infinity') > minute.at
				and coalesce(looks.until, 'infinity') > looks.at + interval '15 minutes') as nothing_to_do
		from plans cross join generate_series(p_from, p_to - interval '1 minute', interval '1 minute') as minute(at)
		cross join lateral (select last.places from public.qorpera_plan_rooms as last
			where last.share_id = plans.id and last.hour > minute.at - interval '6 hours' and last.hour <= minute.at
			order by last.hour desc limit 1) as room
		where room.places is not null group by minute.at
	)
	select p_from + minutes.step * p_step, least(p_to, p_from + (minutes.step + 1) * p_step), round(avg(minutes.places), 2),
		round(avg(minutes.at_work), 2),
		round(avg(case when minutes.nothing_to_do then minutes.places - minutes.at_work else 0 end), 2),
		round(100.0 * sum(minutes.at_work) / nullif(sum(minutes.places), 0), 1)
	from minutes group by minutes.step order by minutes.step
$$;

create function public.qorpera_goes_on_without(p_profile_id uuid, p_login_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_fill_places_companies as company
			join public.qorpera_surface_automations as pulse on pulse.profile_id = company.profile_id and pulse.key = 'cofounder-pulse'
			join public.qorpera_claude_logins as login on login.owner_user_id = pulse.owner_user_id and login.kind = 'plan'
			where company.profile_id = p_profile_id and company.all_plans and login.id = p_login_id)
		and coalesce((select bool_or(plan.places > 0 and plan.login_id <> p_login_id)
				and not coalesce(bool_or(plan.login_id = p_login_id and plan.places > 0), false)
			from public.qorpera_filled_plans(p_profile_id, clock_timestamp()) as plan), false)
$$;

create function public.qorpera_plans_out(p_user_id uuid)
returns table (automation_id uuid, profile_id uuid, company text, title text, login uuid, connection_id uuid, trouble text, refusal text, mark text)
language sql stable security definer set search_path = '' as $$
	select pulse.id, pulse.profile_id, company.name, pulse.title, login.id, link.connection_id,
		case login.status when 'needs_sign_in' then 'signed_out' else 'refused' end,
		case when login.status = 'active' then (select told.refusal from public.qorpera_login_outcomes as told
			where told.login = login.id and told.refusal is not null order by told.at desc limit 1) end,
		case login.status when 'needs_sign_in' then 'signed_out:' || extract(epoch from login.needs_sign_in_at)
			else 'refused:' || extract(epoch from public.qorpera_login_last(login.id, false)) end
	from public.qorpera_fill_places_companies as filled
	join public.qorpera_surface_automations as pulse on pulse.profile_id = filled.profile_id and pulse.key = 'cofounder-pulse'
		and pulse.owner_user_id = p_user_id
	join public.qorpera_profiles as company on company.id = filled.profile_id
	join public.qorpera_plan_shares as share on share.profile_id = filled.profile_id and share.owner_user_id = p_user_id
	join public.qorpera_claude_logins as login on login.id = share.claude_login_id
	left join public.qorpera_claude_login_links as link on link.profile_id = filled.profile_id and link.login_id = login.id
	where filled.all_plans and public.qorpera_plan_fills(filled.profile_id, p_user_id, login.id)
		and not public.qorpera_company_deleting(filled.profile_id) and not public.qorpera_company_execution_paused(filled.profile_id)
		and (login.status = 'needs_sign_in' or (login.status = 'active' and public.qorpera_login_refused(login.id)))
		and (login.id is distinct from public.qorpera_binding_plan(pulse.claude_binding_id)
			or public.qorpera_goes_on_without(filled.profile_id, login.id))
$$;

revoke all on function public.qorpera_plan_fills(uuid, uuid, uuid), public.qorpera_claude_plan_binding(uuid, uuid, uuid),
	public.qorpera_filled_plans(uuid, timestamptz, uuid), public.qorpera_filled_company(uuid, timestamptz, uuid),
	public.qorpera_background_room(uuid, timestamptz), public.qorpera_company_may_choose(uuid, uuid),
	public.qorpera_work_waiting_for_place(uuid, integer, timestamptz, uuid[]),
	public.qorpera_work_that_can_start(uuid, integer, timestamptz, uuid[], integer[]),
	public.qorpera_link_company_plans(uuid), public.qorpera_check_in_takes_plan(uuid, timestamptz), public.qorpera_goes_on_without(uuid, uuid), public.qorpera_plans_out(uuid)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

do $$
declare
	v_patches constant text[][] := array[
		array['public.qorpera_surface_claim_due_automations(integer)',
			E'\t\t\tif v_auto.claude_binding_id is not null then\n\t\t\t\tv_auto.claude_binding_id := public.qorpera_surface_automation_claude_binding(automation)',
			E'\t\t\tif v_auto.claude_binding_id is not null then\n\t\t\t\tperform public.qorpera_check_in_takes_plan(v_auto.id, v_now);\n'
			|| E'\t\t\t\tv_auto.claude_binding_id := public.qorpera_surface_automation_claude_binding(automation)'],
		array['public.qorpera_surface_claim_pending_jobs_for_lane(integer,text)',
			E'\t\t\torder by s.created_at asc\n\t\t\tlimit v_cap\n', E'\t\t\torder by s.created_at, s.id\n\t\t\tlimit v_cap\n'],
		array['public.qorpera_read_plan_rooms(uuid)',
			E'''early'', coalesce(share.early, false), ''byDay'', coalesce(share.by_day, false),\n',
			E'''early'', coalesce(share.early, false), ''byDay'', coalesce(share.by_day, false),\n'
			|| E'\t\t\t\t''fills'', public.qorpera_plan_fills(p_profile_id, v_user, login.login_id) and not (public.qorpera_login_refused(login.login_id)\n'
			|| E'\t\t\t\t\tand exists (select 1 from public.qorpera_fill_places_companies as company where company.profile_id = p_profile_id and company.all_plans)),\n'],
		array['public.qorpera_login_troubles(uuid)',
			E'\t\tcontinue when trouble is null;\n\t\tstopped := v_waits',
			E'\t\tcontinue when trouble is null or (v_row.target_surface_slug is null and v_row.claude_binding_id is not null\n'
			|| E'\t\t\tand public.qorpera_goes_on_without(v_row.profile_id, login));\n\t\tstopped := v_waits'],
		array['public.qorpera_login_troubles(uuid)',
			E'\t\treturn next;\n\tend loop;\nend',
			E'\t\treturn next;\n\tend loop;\n'
			|| E'\treturn query select told.automation_id, told.profile_id, told.company, told.title, told.login, told.connection_id, told.trouble,\n'
			|| E'\t\ttold.refusal, null::text, null::integer, null::timestamptz, told.mark, false from public.qorpera_plans_out(p_user_id) as told;\nend'],
		array['public.qorpera_list_login_troubles()',
			E'''stopped'', rows.stopped, ''offers'', coalesce((',
			E'''stopped'', rows.stopped, ''goesOn'', rows.goes_on, ''offers'', coalesce(('],
		array['public.qorpera_list_login_troubles()',
			E'return (with rows as materialized (select * from public.qorpera_login_troubles(v_user)), offers',
			E'return (with rows as materialized (select told.*, not told.stopped and told.login is not null\n'
			|| E'\t\tand public.qorpera_goes_on_without(told.profile_id, told.login) as goes_on from public.qorpera_login_troubles(v_user) as told), offers'],
		array['public.qorpera_list_login_troubles()',
			E'where offers.profile_id = rows.profile_id and automation.target_surface_slug is null\n',
			E'where offers.profile_id = rows.profile_id and automation.target_surface_slug is null and not rows.goes_on\n'],
		array['public.qorpera_login_mail_news(uuid)',
			E'''next'', coalesce(jsonb_agg(named.company order by named.company) filter (where not named.stopped), ''[]''::jsonb))\n'
			|| E'\t\t\t\tfrom (select distinct rows.profile_id, rows.company, rows.stopped from rows',
			E'''next'', coalesce(jsonb_agg(named.company order by named.company) filter (where not named.stopped and not named.goes_on), ''[]''::jsonb),\n'
			|| E'\t\t\t\t''fewer'', coalesce(jsonb_agg(named.company order by named.company) filter (where named.goes_on), ''[]''::jsonb))\n'
			|| E'\t\t\t\tfrom (select distinct rows.profile_id, rows.company, rows.stopped, not rows.stopped\n'
			|| E'\t\t\t\t\tand public.qorpera_goes_on_without(rows.profile_id, rows.login) as goes_on from rows']];
	v_definition text;
	v_count integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_definition := pg_get_functiondef(v_patches[v_i][1]::regprocedure);
		v_count := (length(v_definition) - length(replace(v_definition, v_patches[v_i][2], ''))) / length(v_patches[v_i][2]);
		if v_count <> 1 then
			raise exception '20261001515000 anchor found % time(s) in %: %', v_count, v_patches[v_i][1], v_patches[v_i][2]; end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
	end loop;
end $$;
