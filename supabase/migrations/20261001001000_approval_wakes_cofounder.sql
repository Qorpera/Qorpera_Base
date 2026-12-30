set local lock_timeout = '3s';

do $$ begin
	if strpos(pg_get_functiondef('public.qorpera_surface_trigger_automation(uuid)'::regprocedure), '20260930918000') = 0
		or to_regprocedure('public.qorpera_surface_is_direct_apply(text,text,text,text,text)') is null then
		raise exception '20261001001000 needs 20260930918000_cofounder_pulse_and_reconcile_guard and 20260930960000'; end if;
end $$;

create function public.qorpera_surface_approved_sessions(p_profile_id uuid, p_since timestamptz)
returns table (session_id uuid, landed_at timestamptz)
language sql stable security definer set search_path = '' as $$
	select session.id, max(change.resolved_at)
	from public.qorpera_surfaces as surface
	join public.qorpera_surface_changes as change on change.surface_id = surface.id
		and change.status = 'merged' and change.approved_by_user_id is not null
		and change.resolved_at > coalesce(p_since, '-infinity')
	join public.qorpera_surface_sessions as session on session.id = change.session_id
		and not session.is_internal and session.origin_kind in ('cofounder', 'automation')
	where surface.profile_id = p_profile_id and surface.status = 'active'
		and not public.qorpera_surface_is_direct_apply(surface.archetype, surface.source_kind, surface.surface_kind,
			surface.slug, surface.icon)
	group by session.id
$$;
revoke all on function public.qorpera_surface_approved_sessions(uuid, timestamptz)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create function public.qorpera_surface_approval_wakes_cofounder() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_now timestamptz := clock_timestamp();
begin
	-- WHY: a claim holds this row while it waits for the surface the approval holds, so waiting for it could deadlock.
	with pulse as (
		select automation.id, greatest(v_now + interval '10 minutes', automation.last_run_at + interval '30 minutes') as run_at
		from public.qorpera_surface_automations as automation
		where automation.profile_id = new.profile_id and automation.key = 'cofounder-pulse'
			and automation.target_surface_slug is null and automation.enabled and automation.status = 'idle'
			and exists (
				select 1 from public.qorpera_surface_approved_sessions(new.profile_id, automation.last_run_at) as approved
				where approved.session_id = new.id
			)
		for update skip locked
	)
	update public.qorpera_surface_automations as automation
	set next_run_at = pulse.run_at, updated_at = v_now
	from pulse where automation.id = pulse.id and automation.next_run_at > pulse.run_at;
	return null;
exception when others then
	raise warning 'qorpera_surface_approval_wakes_cofounder: % (%)', sqlerrm, sqlstate;
	return null;
end $$;
revoke all on function public.qorpera_surface_approval_wakes_cofounder()
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create trigger qorpera_surface_approval_wakes_cofounder after update of state on public.qorpera_surface_sessions
	for each row when (new.state = 'completed' and old.state is distinct from 'completed' and not new.is_internal
		and new.origin_kind in ('cofounder', 'automation'))
	execute function public.qorpera_surface_approval_wakes_cofounder();

create function public.qorpera_surface_approved_note(p_profile_id uuid, p_since timestamptz) returns text
language sql stable security definer set search_path = '' as $$
	select E'\n\nSince the last check-in members approved work you started, and it has landed, in these sessions (surfaceSessionId, newest first): '
		|| string_agg(approved.session_id::text, ', ' order by approved.landed_at desc, approved.session_id)
		|| '. Call inspect_surface_session for those you have not seen. Their yes settles that work and nothing beyond it. '
		|| 'Take the step it opens now, if it is yours to take. If it needs their decision, such as publishing, bring them that one decision. '
		|| 'If nothing follows from it, say nothing about it.'
	from (
		select session_id, landed_at from public.qorpera_surface_approved_sessions(p_profile_id, p_since)
		order by landed_at desc, session_id limit 8
	) as approved
	having count(*) > 0
$$;
revoke all on function public.qorpera_surface_approved_note(uuid, timestamptz)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

do $$
declare
	v_target constant regprocedure := 'public.qorpera_surface_trigger_automation(uuid)'::regprocedure;
	v_definition text := pg_get_functiondef(v_target);
	v_old constant text := E'\t\t\tv_sha := public.qorpera_company_state_routine_sha(\n';
begin
	if (length(v_definition) - length(replace(v_definition, v_old, ''))) / length(v_old) <> 1 then
		raise exception '20261001001000: qorpera_surface_trigger_automation differs'; end if;
	execute replace(v_definition, v_old,
		E'\t\t\tif v_auto.key = ''cofounder-pulse'' then\n'
		|| E'\t\t\t\tv_auto.prompt := v_auto.prompt || coalesce(public.qorpera_surface_approved_note(v_auto.profile_id,\n'
		|| E'\t\t\t\t\t(select max(wake.scheduled_for) from public.qorpera_wake_occurrences as wake\n'
		|| E'\t\t\t\t\t\twhere wake.routine_id = v_routine_id and wake.status <> ''cancelled'')), '''');\n'
		|| E'\t\t\tend if;\n' || v_old);
end $$;
