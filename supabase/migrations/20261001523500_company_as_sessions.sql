set local lock_timeout = '3s';

do $$ begin
	if to_regclass('public.qorpera_to_prove') is null or to_regprocedure('public.qorpera_login_troubles(uuid)') is null
		or to_regprocedure('public.qorpera_filled_plans(uuid,timestamptz,uuid)') is null
		or to_regprocedure('public.qorpera_to_prove_nobody_tried(uuid)') is null then
		raise exception '20261001523500 needs 20261001005000, 20261001506000, 20261001515000 and 20261001523000'; end if;
end $$;

create function public.qorpera_one_line(p_text text, p_most integer)
returns text language sql immutable set search_path = '' as $$
	select nullif(case when char_length(line.says) > p_most then rtrim(left(line.says, p_most - 1)) || '…' else line.says end, '')
	from (select btrim(regexp_replace(coalesce(p_text, ''), '\s+', ' ', 'g')) as says) as line
$$;

create function public.qorpera_site_row_seen(p_site public.qorpera_company_sites)
returns boolean language sql stable security definer set search_path = '' as $$
	select coalesce((select p_site.taken_down_at is null and settings.enabled and case p_site.kind
			when 'app' then settings.apps_enabled and p_site.app_auth_mode = 'public' and public.qorpera_site_app_live(p_site)
			else settings.public_enabled and p_site.is_public
				and (p_site.current_version_id is not null or p_site.live_deployment_id is not null) end
		from public.qorpera_site_settings as settings), false)
$$;

create function public.qorpera_site_seen_outside(p_site_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select coalesce((select public.qorpera_site_row_seen(site) from public.qorpera_company_sites as site where site.id = p_site_id), false)
$$;

create function public.qorpera_change_has_a_yes(p_change public.qorpera_surface_changes)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_surface_explorations as choice where choice.chosen_session_id = p_change.session_id)
		or (p_change.approved_by_user_id is not null
			and not exists (select 1 from public.qorpera_surface_jobs as job
				where job.surface_id = p_change.surface_id and job.kind = 'land_change' and job.payload ->> 'directApply' = 'true'
					and job.payload -> 'changeIds' ? p_change.id::text)
			and (public.qorpera_to_prove_nobody_tried(p_change.session_id)
				or exists (select 1 from public.qorpera_surface_jobs as job
					where job.surface_id = p_change.surface_id and job.kind = 'land_change'
						and (job.payload -> 'changeIds' ? p_change.id::text or job.payload ->> 'changeId' = p_change.id::text))
				or not exists (select 1 from public.qorpera_surface_sessions as session
					join public.qorpera_surfaces as surface on surface.id = session.surface_id
					where session.id = p_change.session_id and session.applies_directly and surface.applies_directly)))
$$;

create function public.qorpera_change_handed_in(p_worker_id uuid, p_head_sha text)
returns table (notice text) language sql stable security definer set search_path = '' as $$
	select nullif(btrim(turn.submission ->> 'notice'), '') as notice
	from public.qorpera_coding_session_turns as turn
	where turn.worker_id = p_worker_id and turn.submission ->> 'kind' = 'finish' and turn.submission ->> 'headSha' = p_head_sha
	order by turn.sequence desc limit 1
$$;

create function public.qorpera_run_waits_for(p_run_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	select case when not pause.told ? 'paused_until' then jsonb_build_object('for', 'start')
		when pause.told ->> 'paused_for' = 'sign_in_refused'
			then jsonb_build_object('for', 'sign_in', 'userId', pause.told -> 'requested_by_user_id')
		else jsonb_build_object('for', 'usage', 'until', pause.told -> 'paused_until', 'userId', pause.told -> 'requested_by_user_id') end
	from (select public.qorpera_run_usage_pause_json(p_run_id) as told) as pause
$$;

create function public.qorpera_company_work_now(p_profile_id uuid, p_user_id uuid, p_at timestamptz)
returns table (alive boolean, hidden boolean, since timestamptz, line jsonb)
language sql stable security definer set search_path = '' as $$
	with job as materialized (
		select run.id as run_id, run.staff_agent_id, run.session_id, run.source_kind, job.status, job.started_at, job.queued_at,
			not (run.audience_kind = 'company' or run.audience_user_id is not distinct from p_user_id) as hidden,
			job.status = 'leased' and job.lease_expires_at > p_at and job.started_at is not null as held,
			case when job.status = 'leased' and job.started_at is not null
				then public.qorpera_run_last_progress_at(run.id, job.started_at) end as sign_at,
			wake.source_kind as woken_by, wake.wake_kind, wake.routine_id, wake.source_id,
			case when wake.source_kind in ('surface-session', 'worker-dispatch')
				then (public.qorpera_run_surface_session(run.id)).id end as surface_session_id
		from public.qorpera_runner_jobs as job
		join public.qorpera_execution_runs as run on run.id = job.run_id
		left join public.qorpera_wake_occurrences as wake on wake.run_id = run.id
		where job.profile_id = p_profile_id and job.status in ('queued', 'leased') and wake.source_kind is distinct from 'light-ask'
	), quiet as (
		select p_at - make_interval(mins => public.qorpera_run_stall_minutes()) as before
	), at_session as (
		select session.id, session as itself, surface.slug, surface.title as surface_title, work.run_id, work.started_at, work.status as job_status,
			greatest(work.sign_at, step.at) as sign_at,
			session.state in ('running', 'reconciling_running') and coalesce(work.held, false)
				and greatest(work.sign_at, step.at) > quiet.before as alive
		from public.qorpera_surface_sessions as session
		join public.qorpera_surfaces as surface on surface.id = session.surface_id
		cross join quiet
		left join lateral (select job.* from job where job.surface_session_id = session.id
			order by job.held desc, job.queued_at desc limit 1) as work on true
		left join lateral (select event.created_at as at from public.qorpera_coding_session_events as event
			where event.worker_id = session.worker_id and work.started_at is not null order by event.id desc limit 1) as step on true
		where session.profile_id = p_profile_id and session.state in ('queued', 'running', 'reconciling', 'reconciling_running')
	), running as (
		select job.*, job.held and job.sign_at > quiet.before as at_work from job cross join quiet where job.surface_session_id is null
	)
	select item.alive, false, coalesce(item.started_at, (item.itself).created_at), jsonb_build_object(
		'id', item.id,
		'kind', case when (item.itself).tries_session_id is not null then 'stranger' when (item.itself).is_internal then 'merge'
			else 'session' end,
		'title', case when (item.itself).is_internal then null else public.qorpera_website_session_title(item.itself, coalesce((
			select jsonb_agg(jsonb_build_object('title', change.title, 'optionGroupTitle', change.option_group_title,
				'status', change.status)) from public.qorpera_surface_changes as change where change.session_id = item.id), '[]')) end,
		'about', (select public.qorpera_one_line(tried.title, 120) from public.qorpera_surface_sessions as tried
			where tried.id = (item.itself).tries_session_id),
		'doing', case when item.alive then public.qorpera_one_line(coalesce(nullif(btrim((item.itself).current_activity), ''),
			(select step ->> 'label' from jsonb_array_elements((item.itself).progress_steps) as step
				where step ->> 'status' = 'in_progress' limit 1)), 160) end,
		'surfaceSlug', item.slug, 'surfaceTitle', item.surface_title,
		'sessionId', case when (item.itself).is_internal then (item.itself).tries_session_id else item.id end,
		'conversationId', null, 'staffAgentId', null, 'reason', null,
		'startedAt', case when item.alive then item.started_at end,
		'signAt', item.sign_at,
		'askedBy', public.qorpera_surface_turn_asked_by(item.itself),
		'waits', case when item.alive then null
			when (item.itself).waiting_on_usage_user_id is not null and not (item.itself).waiting_on_usage_grace
				and ((item.itself).waiting_on_usage_until is null or (item.itself).waiting_on_usage_until > p_at)
				then jsonb_build_object('for', 'usage', 'until', (item.itself).waiting_on_usage_until,
					'userId', (item.itself).waiting_on_usage_user_id)
			when item.job_status = 'queued' then public.qorpera_run_waits_for(item.run_id)
			when item.started_at is not null then jsonb_build_object('for', 'sign')
			when item.job_status = 'leased' or (item.itself).state in ('queued', 'reconciling') or (item.itself).lease_expires_at > p_at
				or exists (select 1 from public.qorpera_wake_occurrences as wake where wake.id = (item.itself).wake_id and wake.status = 'queued')
				then jsonb_build_object('for', 'start')
			else jsonb_build_object('for', 'sign') end)
	from at_session as item
	union all
	select job.at_work, job.hidden, coalesce(job.started_at, job.queued_at), case when not job.hidden then jsonb_build_object(
		'id', job.run_id, 'kind', 'agent', 'title', null,
		'about', public.qorpera_one_line(case when job.woken_by = 'worker-dispatch' then (select worker.title
				from public.qorpera_runtime_workers as worker where worker.id = job.source_id)
			when job.routine_id is not null then coalesce((select automation.title from public.qorpera_surface_automations as automation
					where automation.profile_id = p_profile_id and automation.routine_id = job.routine_id),
				(select version.title from public.qorpera_cloud_routines as routine
					join public.qorpera_cloud_routine_versions as version on version.routine_id = routine.id
						and version.version = routine.current_version where routine.id = job.routine_id)) end, 120),
		'doing', case when job.at_work then (select public.qorpera_one_line(event.body #>> '{entry,message,content,0,text}', 160)
			from public.qorpera_agent_sends as send join public.qorpera_session_events as event on event.event_id = send.event_id
			where send.run_id = job.run_id and send.phase = 'progress' order by send.created_at desc limit 1) end,
		'surfaceSlug', null, 'surfaceTitle', null, 'sessionId', null,
		'conversationId', case when job.session_id is not null and public.qorpera_can_read_session(job.session_id) then job.session_id end,
		'staffAgentId', job.staff_agent_id,
		'reason', case when job.source_kind = 'session_turn' then 'message' when job.routine_id is not null then 'routine'
			when job.woken_by = 'worker-dispatch' then 'worker' when job.woken_by = 'coworker' then 'colleague'
			when job.source_kind = 'room_delivery' or job.wake_kind = 'room' then 'message' else 'other' end,
		'startedAt', case when job.at_work then job.started_at end,
		'signAt', job.sign_at,
		'askedBy', public.qorpera_run_asked_by(job.run_id),
		'waits', case when job.at_work then null when job.status = 'queued' then public.qorpera_run_waits_for(job.run_id)
			when job.started_at is null then jsonb_build_object('for', 'start') else jsonb_build_object('for', 'sign') end) end
	from running as job
$$;

create function public.qorpera_company_work_spans(p_profile_id uuid, p_from timestamptz, p_to timestamptz)
returns table (started_at timestamptz, ended_at timestamptz)
language sql stable security definer set search_path = '' as $$
	select work.accepted_at as started_at, case when work.until - work.accepted_at <= quiet.after or work.until - sign.at <= quiet.after then work.until
		else sign.at end as ended_at
	from (
		select run.id as run_id, attempt.accepted_at, least(p_to, coalesce(attempt.finished_at, case
			when job.status = 'leased' and attempt.status = 'accepted' then job.lease_expires_at else job.finished_at end, attempt.accepted_at)) as until
		from public.qorpera_execution_runs as run
		join public.qorpera_runner_jobs as job on job.id = run.job_id
		join public.qorpera_runner_assignments as attempt on attempt.run_id = run.id
		where run.profile_id = p_profile_id and run.created_at > p_from - interval '14 days' and run.created_at < p_to
			and attempt.accepted_at < p_to and coalesce(attempt.finished_at, p_to) > p_from
			and not exists (select 1 from public.qorpera_wake_occurrences as wake
				where wake.run_id = run.id and wake.source_kind = 'light-ask')
	) as work
	cross join (select make_interval(mins => public.qorpera_run_stall_minutes()) as after) as quiet
	cross join lateral (select greatest(work.accepted_at, (select recent.ingested_at
		from (select observation.id, observation.operation, observation.ingested_at from public.qorpera_runtime_observations as observation
			where work.until - work.accepted_at > quiet.after and observation.run_id = work.run_id
				and observation.ingested_at < work.until - interval '1 minute' order by observation.id desc limit 400) as recent
		where recent.operation <> 'message_composition' order by recent.id desc limit 1)) as at) as sign
$$;

create function public.qorpera_company_needs(p_profile_id uuid, p_user_id uuid, p_at timestamptz)
returns jsonb language sql stable security definer set search_path = '' as $$
	with surface as materialized (
		select item.* from public.qorpera_surfaces as item where item.profile_id = p_profile_id and item.status = 'active'
	), held as (
		select session.id, session as itself, surface.slug, surface.title as surface_title, open.waiting, open.newest
		from surface join public.qorpera_surface_sessions as session on session.surface_id = surface.id
			and not session.is_internal and session.state in ('needs_input', 'ready', 'failed')
		cross join lateral (select count(*)::integer as waiting, (array_agg(change.title order by change.seq desc, change.id))[1] as newest
			from public.qorpera_surface_changes as change
			where change.session_id = session.id and change.status in ('staged', 'conflicted')) as open
	), need(kind, title, what, waiting, slug, surface_title, session_id, conversation_id, staff_agent_id, since) as (
		select case card.told ->> 'kind' when 'approval' then 'approval' else 'card' end, null, card.told ->> 'what',
			(card.told ->> 'count')::integer, null, null, null::uuid, (card.told ->> 'sessionId')::uuid,
			(card.told ->> 'staffAgentId')::uuid, (card.told ->> 'latestAt')::timestamptz
		from jsonb_array_elements(public.qorpera_list_member_waiting_work(p_profile_id) -> 'agents') as card(told)
		union all
		select 'question', (held.itself).title, (held.itself).question ->> 'text', 1, held.slug, held.surface_title, held.id,
			null, null, (held.itself).updated_at
		from held where (held.itself).state = 'needs_input' and (held.itself).question is not null
			and coalesce(public.qorpera_surface_turn_asked_by(held.itself), p_user_id) = p_user_id
		union all
		select 'changes', (held.itself).title, case when held.waiting = 1 then held.newest end, held.waiting, held.slug, held.surface_title,
			held.id, null, null, (held.itself).updated_at
		from held where (held.itself).state = 'ready' and (held.itself).exploration_id is null and held.waiting > 0
			and public.qorpera_surface_approval_block(held.itself, null) is null
		union all
		select 'choice', choice.title, null, count(*)::integer, held.slug, held.surface_title, min(held.id::text)::uuid, null, null,
			max((held.itself).updated_at)
		from held join public.qorpera_surface_explorations as choice on choice.id = (held.itself).exploration_id and choice.status = 'open'
		where (held.itself).state = 'ready' and held.waiting > 0
			and not exists (select 1 from public.qorpera_surface_sessions as other where other.exploration_id = choice.id
				and other.state in ('queued', 'running', 'reconciling', 'reconciling_running'))
		group by choice.id, choice.title, held.slug, held.surface_title
		union all
		select 'changes', mission.title, null, (select count(*)::integer from public.qorpera_swarm_tasks as task
				join public.qorpera_surface_changes as change on change.session_id = task.surface_session_id
					and change.status in ('staged', 'conflicted') where task.mission_id = mission.id),
			first.slug, first.title, first.surface_session_id, null, null, mission.updated_at
		from public.qorpera_missions as mission
		cross join lateral (select surface.slug, surface.title, task.surface_session_id from public.qorpera_swarm_tasks as task
			join surface on surface.id = task.surface_id where task.mission_id = mission.id and task.status = 'ready'
			order by task.created_at, task.id limit 1) as first
		where mission.profile_id = p_profile_id and mission.status = 'ready'
		union all
		select 'publish', surface.title, null, surface.unpublished_change_count, surface.slug, surface.title, null, null, null,
			coalesce(ask.asked_at, landed.at, surface.updated_at)
		from surface
		left join public.qorpera_surface_publish_asks as ask on ask.surface_id = surface.id and ask.status = 'open'
			and ask.asked_user_id = p_user_id
		cross join lateral (select max(change.resolved_at) as at from public.qorpera_surface_changes as change
			where change.surface_id = surface.id and change.status = 'merged' and change.published_at is null) as landed
		where surface.archetype = 'live_build' and surface.source_kind = 'code_repo' and surface.unpublished_change_count > 0
			and surface.publish_status = 'idle' and not surface.auto_publish
			and not (surface.applies_directly and surface.publish_target = 'qorpera_edge')
		union all
		select 'publish_failed', surface.title, null, 1, surface.slug, surface.title, null, null, null, surface.updated_at
		from surface where surface.publish_status = 'failed'
			and not coalesce((public.qorpera_surface_summary_json(surface) ->> 'publishBeingFixed')::boolean, false)
		union all
		select 'failed', (held.itself).title, held.newest, greatest(held.waiting, 1), held.slug, held.surface_title, held.id, null, null, (held.itself).updated_at
		from held where (held.itself).state = 'failed' and (held.itself).updated_at > p_at - interval '7 days'
			and public.qorpera_surface_turn_asked_by(held.itself) = p_user_id
	)
	select coalesce(jsonb_agg(jsonb_build_object('kind', need.kind, 'title', public.qorpera_one_line(need.title, 120),
			'what', public.qorpera_one_line(need.what, 200), 'count', need.waiting, 'surfaceSlug', need.slug,
			'surfaceTitle', need.surface_title, 'sessionId', need.session_id, 'conversationId', need.conversation_id,
			'staffAgentId', need.staff_agent_id, 'since', need.since)
		order by need.since desc, need.kind, need.session_id), '[]'::jsonb)
	from need
$$;

create function public.qorpera_company_check_in(p_profile_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
	v_pulse public.qorpera_surface_automations%rowtype;
	v_routine public.qorpera_cloud_routines%rowtype;
	v_login jsonb;
	v_state text;
	v_refusal record;
	v_last record;
begin
	select automation.* into v_pulse from public.qorpera_surface_automations as automation
	where automation.profile_id = p_profile_id and automation.key = 'cofounder-pulse';
	if not found then return null; end if;
	select routine.* into v_routine from public.qorpera_cloud_routines as routine where routine.id = v_pulse.routine_id;
	if v_pulse.claude_binding_id is not null then
		v_login := public.qorpera_claude_binding_state(p_profile_id, v_pulse.claude_binding_id);
		v_state := case v_login ->> 'state' when 'ok' then 'ready' when 'used_up' then 'used_up' when 'sign_in' then 'signed_out'
			when 'ended' then 'none' else 'off' end;
	elsif v_pulse.owner_user_id is null then
		v_state := 'nobody';
	else
		v_login := public.qorpera_works_for_login_state(p_profile_id, v_pulse.owner_user_id);
		v_state := case v_login ->> 'state' when 'full' then 'used_up' when 'sign_in' then 'signed_out' else v_login ->> 'state' end;
	end if;
	if v_state = 'ready' and coalesce(v_routine.provider_refusals, 0) > 0 then
		select * into v_refusal from public.qorpera_check_in_refusal(v_pulse, case when v_pulse.claude_binding_id is not null
			then public.qorpera_connection_login(public.qorpera_sponsor_binding_connection(v_pulse.claude_binding_id))
			else public.qorpera_connection_login(v_routine.provider_refused_connection_id) end);
		if v_refusal.stands then v_state := 'refused'; end if;
	end if;
	if v_state in ('used_up', 'signed_out', 'refused', 'none') and exists (
		select 1 from public.qorpera_filled_plans(p_profile_id, statement_timestamp()) as plan
		join public.qorpera_fill_places_companies as company on company.profile_id = p_profile_id and company.all_plans
		where plan.places > 0) then v_state := 'ready'; end if;
	select job.status, coalesce(job.finished_at, job.started_at) as at into v_last
	from public.qorpera_execution_runs as run
	join public.qorpera_wake_occurrences as wake on wake.run_id = run.id and wake.routine_id = v_pulse.routine_id
	join public.qorpera_runner_jobs as job on job.id = run.job_id and job.status in ('completed', 'failed')
	where run.profile_id = p_profile_id and run.staff_agent_id = (select version.staff_agent_id from public.qorpera_cloud_routine_versions as version
			where version.routine_id = v_routine.id and version.version = v_routine.current_version)
		and run.created_at > statement_timestamp() - interval '60 days'
	order by run.created_at desc, coalesce(job.finished_at, job.started_at) desc limit 1;
	return jsonb_build_object('id', v_pulse.id, 'title', v_pulse.title, 'on', v_pulse.enabled,
		'nextAt', case when v_pulse.enabled then v_pulse.next_run_at end,
		'offBecause', case when v_pulse.enabled then null
			when v_routine.status = 'paused' and v_routine.pause_reason = 'provider_refused' then 'refused' else 'member' end,
		'offBy', case when not v_pulse.enabled then v_pulse.turned_off_by end,
		'ownerUserId', v_pulse.owner_user_id,
		'login', jsonb_build_object('state', v_state, 'provider', case when v_pulse.claude_binding_id is null then 'chatgpt' else 'claude' end,
			'until', case when v_state = 'used_up' then coalesce(v_login ->> 'resetsAt', v_login ->> 'resets_at') end),
		'last', case when v_last.at is not null then jsonb_build_object('at', v_last.at, 'ended', v_last.status) end);
end $$;

create function public.qorpera_session_work_undone(p_surface_id uuid, p_session_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select coalesce((select revision.superseded_at is not null or revision.seq > surface.history_cursor_seq
		from public.qorpera_surface_revisions as revision join public.qorpera_surfaces as surface on surface.id = revision.surface_id
		where revision.surface_id = p_surface_id and revision.session_id = p_session_id order by revision.created_at desc, revision.seq desc limit 1), false)
$$;

create function public.qorpera_company_made(p_profile_id uuid, p_at timestamptz)
returns jsonb language sql stable security definer set search_path = '' as $$
	with surface as (
		select item.id, item.slug, item.title, item.surface_kind, item.archetype, item.source_kind, item.icon, item.accent_hex,
			item.site_id, item.external_host_url, item.publish_target, item.published_head_sha, last.title as last_title,
			coalesce(last.notice, last.summary) as last_summary, last.created_at as last_at, last.session_id as last_session_id,
			public.qorpera_site_seen_outside(item.site_id) as seen,
			(select max(change.published_at) from public.qorpera_surface_changes as change where change.surface_id = item.id) as published_at,
			(select count(distinct coalesce(session.exploration_id, session.id))::integer from public.qorpera_surface_sessions as session
				join public.qorpera_surface_changes as change on change.session_id = session.id and change.status in ('staged', 'conflicted')
				where session.surface_id = item.id and not session.is_internal and session.state = 'ready' and case
					when session.exploration_id is null then public.qorpera_surface_approval_block(session, null) is null
					else exists (select 1 from public.qorpera_surface_explorations as choice
						where choice.id = session.exploration_id and choice.status = 'open') end) as waiting,
			exists (select 1 from public.qorpera_surface_sessions as session where session.surface_id = item.id
				and session.tries_session_id is not null and session.state = 'running' and session.lease_expires_at > p_at) as tried
		from public.qorpera_surfaces as item
		left join lateral (select newest.*, (select handed.notice from public.qorpera_change_handed_in(newest.worker_id, newest.head_sha) as handed) as notice
			from (select change.title, change.summary, change.created_at, change.session_id, change.head_sha, session.worker_id
				from public.qorpera_surface_changes as change
				join public.qorpera_surface_sessions as session on session.id = change.session_id and not session.is_internal
				where change.surface_id = item.id and change.status not in ('discarded', 'reverted')
					and not public.qorpera_session_work_undone(item.id, change.session_id)
				order by change.created_at desc, change.id limit 1) as newest) as last on true
		where item.profile_id = p_profile_id and item.status = 'active' and item.source_kind <> 'native_ops'
	), thing as (
		select coalesce(case when surface.seen then surface.published_at end, surface.last_at, site.published_at) as at, jsonb_build_object(
			'kind', 'interface', 'id', surface.id, 'slug', surface.slug, 'title', surface.title, 'look', surface.surface_kind,
			'state', case when surface.seen then 'live'
				when surface.publish_target in ('github_pr', 'github_push') and surface.external_host_url is not null
					and surface.published_head_sha is not null then 'elsewhere'
				when surface.waiting > 0 then 'waits' when surface.tried then 'tried'
				when surface.archetype <> 'live_build' then 'inside'
				when site.current_version_id is not null or site.live_deployment_id is not null then 'closed'
				else 'draft' end,
			'at', coalesce(case when surface.seen then surface.published_at end, surface.last_at, site.published_at),
			'waiting', surface.waiting, 'tried', surface.tried,
			'lastTitle', public.qorpera_one_line(surface.last_title, 120), 'lastSummary', public.qorpera_one_line(surface.last_summary, 220),
			'sessionId', surface.last_session_id, 'staffAgentId', null, 'address', surface.external_host_url,
			'site', case when site.kind = 'files' and site.taken_down_at is null
				and (site.current_version_id is not null or site.live_deployment_id is not null)
				then jsonb_build_object('id', site.id, 'slug', site.slug) end) as told
		from surface left join public.qorpera_company_sites as site on site.id = surface.site_id
		where surface.last_at is not null or site.current_version_id is not null or site.live_deployment_id is not null
		union all
		select coalesce(site.published_at, site.created_at), jsonb_build_object(
			'kind', 'site', 'id', site.id, 'slug', site.slug, 'title', coalesce(site.title, site.slug), 'look', case site.kind when 'app'
				then 'web_app' else 'website' end,
			'state', case when public.qorpera_site_seen_outside(site.id) then 'live' else 'closed' end,
			'at', coalesce(site.published_at, site.created_at), 'waiting', 0, 'tried', false, 'lastTitle', null, 'lastSummary', null,
			'sessionId', null, 'staffAgentId', site.published_by_staff_agent_id, 'address', public.qorpera_site_url(site.slug),
			'site', case when site.kind = 'files' then jsonb_build_object('id', site.id, 'slug', site.slug) end)
		from public.qorpera_company_sites as site
		where site.profile_id = p_profile_id and site.taken_down_at is null
			and (site.current_version_id is not null or site.live_deployment_id is not null or public.qorpera_site_app_live(site))
			and not exists (select 1 from public.qorpera_surfaces as bound where bound.site_id = site.id and bound.status = 'active')
		union all
		select mail.settled_at, jsonb_build_object('kind', 'mail', 'id', mail.id, 'slug', mail.thread,
			'title', public.qorpera_one_line(mail.subject, 120), 'look', 'inbox', 'state', 'sent', 'at', mail.settled_at,
			'waiting', 0, 'tried', false, 'lastTitle', public.qorpera_one_line(array_to_string(mail.recipients_to, ', '), 120),
			'lastSummary', public.qorpera_one_line(left(mail.body, 2000), 280), 'sessionId', null, 'staffAgentId', mail.staff_agent_id,
			'address', null, 'site', null)
		from (select sent.* from public.qorpera_company_mail_outbox as sent
			where sent.profile_id = p_profile_id and sent.created_at > p_at - interval '30 days' and sent.status = 'sent'
				and sent.run_id is not null and sent.member_user_id is null
			order by sent.settled_at desc, sent.id limit 12) as mail
	)
	select coalesce(jsonb_agg(thing.told order by thing.at desc nulls last, thing.told ->> 'id'), '[]'::jsonb)
	from (select * from thing order by at desc nulls last, told ->> 'id' limit 60) as thing
$$;

create table public.qorpera_site_turns (
	id bigint generated always as identity primary key,
	profile_id uuid not null references public.qorpera_profiles(id) on delete cascade,
	site_id uuid not null,
	title text not null,
	opened boolean not null,
	by_user_id uuid,
	at timestamptz not null default clock_timestamp()
);
create index qorpera_site_turns_company on public.qorpera_site_turns(profile_id, at desc);
alter table public.qorpera_site_turns enable row level security;
revoke all on public.qorpera_site_turns from public, anon, authenticated, service_role, qorpera_secret_broker;
comment on table public.qorpera_site_turns is
	'20261001523500: when a website or an app link opened to everybody and when it closed, one row per turn. A closed or deleted '
	'site leaves no other trace of the day it was open.';

create function public.qorpera_site_turned()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_was boolean := tg_op <> 'INSERT' and public.qorpera_site_row_seen(old);
	v_is boolean := tg_op <> 'DELETE' and public.qorpera_site_row_seen(new);
	v_site public.qorpera_company_sites := case when tg_op = 'DELETE' then old else new end;
begin
	if v_was is distinct from v_is and not public.qorpera_company_purge_active() then
		insert into public.qorpera_site_turns(profile_id, site_id, title, opened, by_user_id)
		select company.id, v_site.id, coalesce(v_site.title, v_site.slug), v_is, auth.uid()
		from public.qorpera_profiles as company where company.id = v_site.profile_id;
	end if;
	return null;
end $$;
revoke all on function public.qorpera_site_turned() from public, anon, authenticated, service_role, qorpera_secret_broker;
create trigger qorpera_company_sites_turned after insert or delete or update of is_public, taken_down_at, current_version_id,
	live_deployment_id, app_auth_mode, published_at, machine_id, kind on public.qorpera_company_sites
	for each row execute function public.qorpera_site_turned();

create function public.qorpera_machine_sites_turned()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	insert into public.qorpera_site_turns(profile_id, site_id, title, opened, by_user_id)
	select site.profile_id, site.id, coalesce(site.title, site.slug), new.removed_at is null and new.desired_state <> 'deleted', auth.uid()
	from public.qorpera_company_sites as site cross join public.qorpera_site_settings as settings
	where site.machine_id = new.id and site.kind = 'app' and site.app_auth_mode = 'public' and site.published_at is not null
		and site.taken_down_at is null and settings.enabled and settings.apps_enabled;
	return null;
end $$;
revoke all on function public.qorpera_machine_sites_turned() from public, anon, authenticated, service_role, qorpera_secret_broker;
create trigger qorpera_company_machines_sites_turned after update of removed_at, desired_state on public.qorpera_company_machines
	for each row when ((old.removed_at is null and old.desired_state <> 'deleted') is distinct from (new.removed_at is null and new.desired_state <> 'deleted'))
	execute function public.qorpera_machine_sites_turned();

create index qorpera_member_email_drafts_sent on public.qorpera_member_email_drafts(updated_at, session_id) where status = 'sent';

create function public.qorpera_company_acts_outside(p_profile_id uuid, p_user_id uuid, p_from timestamptz, p_to timestamptz)
returns table (kind text, hidden boolean, act_id uuid)
language sql stable security definer set search_path = '' as $$
	with talk as (
		select item.id, not (item.audience_kind = 'company' or item.audience_user_id is not distinct from p_user_id) as hidden
		from public.qorpera_shared_sessions as item where item.profile_id = p_profile_id
	)
	select case when act.tool_name in ('computer_browser', 'computer_desktop', 'company_account', 'fill_company_account') then 'browser'
			else 'service' end as kind, not (run.audience_kind = 'company' or run.audience_user_id is not distinct from p_user_id) as hidden,
		case when act.tool_name in ('computer_browser', 'computer_desktop', 'company_account', 'fill_company_account') then run.id else act.id end as act_id
	from public.qorpera_execution_runs as run
	join public.qorpera_action_reviews as act on act.run_id = run.id
	where run.profile_id = p_profile_id and run.created_at > p_from - interval '14 days'
		and act.effect in ('external', 'destructive') and (act.decision = 'allow' or act.consumed_at is not null)
		and coalesce(act.consumed_at, act.created_at) > p_from and coalesce(act.consumed_at, act.created_at) <= p_to
		and act.tool_name not in ('send_mail', 'place_phone_call', 'publish_site', 'share_app', 'manage_site', 'unpublish_site',
			'save_coding_value', 'manage_hook', 'archive_surface', 'data_apply')
		and (act.tool_name not in ('machine_run', 'home_command', 'home_change', 'computer_shell', 'machine_screen')
			or act.consumed_at is not null
			or coalesce(act.action -> 'ownMachine' = 'false', act.tool_name = 'machine_screen'
				and act.reason not like 'Testing a product or driving an app on a company machine''s desktop is part of every agent''s job,%'))
	union all
	select 'call', talk.hidden, call.call_id from talk join public.qorpera_phone_calls as call on call.session_id = talk.id
		and call.created_at > p_from - interval '1 day' and call.created_at <= p_to
	where (call.connected_at is not null or call.provider_call_sid is not null)
		and coalesce(call.connected_at, call.started_at, call.created_at) > p_from and coalesce(call.connected_at, call.started_at, call.created_at) <= p_to
	union all
	select 'mail', talk.hidden, draft.interaction_id from talk join public.qorpera_member_email_drafts as draft on draft.session_id = talk.id
		and draft.status = 'sent' and draft.updated_at > p_from and draft.updated_at <= p_to
$$;

create function public.qorpera_company_day(p_profile_id uuid, p_user_id uuid, p_from timestamptz, p_to timestamptz)
returns jsonb language sql stable security definer set search_path = '' as $$
	with turn as materialized (
		select distinct on (item.site_id) item.site_id, item.title, item.opened, item.by_user_id, item.at
		from public.qorpera_site_turns as item
		where item.profile_id = p_profile_id and item.at > p_from and item.at <= p_to order by item.site_id, item.at desc, item.id desc
	), surface as materialized (
		select item.id, item.slug, item.title, item.site_id, item.publish_target in ('github_pr', 'github_push') as own_host
		from public.qorpera_surfaces as item
		where item.profile_id = p_profile_id and (item.publish_target in ('github_pr', 'github_push') and item.external_host_url is not null
			or public.qorpera_site_seen_outside(item.site_id) or exists (select 1 from turn where turn.site_id = item.site_id))
	), out as materialized (
		select change.session_id, coalesce((select handed.notice from public.qorpera_surface_sessions as session
				cross join lateral public.qorpera_change_handed_in(session.worker_id, change.head_sha) as handed
				where session.id = change.session_id), change.title) as title, change.published_at, change.seq, surface.id as surface_id, surface.slug,
			surface.title as surface_title, surface.own_host, change.approved_by_user_id, public.qorpera_change_has_a_yes(change) as said_yes
		from surface join public.qorpera_surface_changes as change on change.surface_id = surface.id and change.status in ('merged', 'reverted')
			and change.published_at > p_from and change.published_at <= p_to
	), step as materialized (
		select surface.id as surface_id, surface.site_id, surface.slug, surface.title, surface.own_host, job.completed_at as at, job.payload ->> 'direction' = 'back' as back,
			job.requested_by_user_id as by_user_id, case when surface.own_host
				then exists (select 1 from public.qorpera_surface_jobs as sent where sent.surface_id = surface.id and sent.kind = 'publish_surface'
					and sent.status = 'completed' and sent.completed_at >= job.completed_at and sent.completed_at <= p_to)
				else exists (select 1 from public.qorpera_company_site_versions as version where version.site_id = surface.site_id
						and version.published_at >= job.completed_at and version.published_at <= p_to)
					or exists (select 1 from public.qorpera_company_site_deployments as deployment where deployment.site_id = surface.site_id
						and deployment.live_at >= job.completed_at and deployment.live_at <= p_to)
					or exists (select 1 from public.qorpera_company_sites as app where app.id = surface.site_id and app.kind = 'app'
						and app.published_at >= job.completed_at and app.published_at <= p_to) end as reached,
			(select revision.title from public.qorpera_surface_revisions as revision where revision.id::text = job.payload ->> 'revisionId') as what
		from surface join public.qorpera_surface_jobs as job on job.surface_id = surface.id and job.kind = 'restore_history' and job.status = 'completed'
			and job.completed_at > p_from - interval '1 hour' and job.completed_at <= p_to
	), site as materialized (
		select site.id, site.slug, coalesce(site.title, site.slug) as title, site.published_by_user_id, bound.slug as surface_slug,
			bound.title as surface_title, greatest(
				(select max(version.published_at) from public.qorpera_company_site_versions as version
					where version.site_id = site.id and version.published_at > p_from and version.published_at <= p_to
						and not exists (select 1 from step where step.site_id = site.id and step.at <= version.published_at and not exists (
							select 1 from public.qorpera_company_site_versions as sooner where sooner.site_id = site.id and sooner.published_at >= step.at and sooner.published_at < version.published_at))),
				(select max(deployment.live_at) from public.qorpera_company_site_deployments as deployment
					where deployment.site_id = site.id and deployment.live_at > p_from and deployment.live_at <= p_to
						and not exists (select 1 from step where step.site_id = site.id and step.at <= deployment.live_at and not exists (
							select 1 from public.qorpera_company_site_deployments as sooner where sooner.site_id = site.id and sooner.live_at >= step.at and sooner.live_at < deployment.live_at))),
				case when site.kind = 'app' and site.published_at > p_from and site.published_at <= p_to then site.published_at end) as built_at,
			turn.at as turned_at, turn.opened, turn.by_user_id, public.qorpera_site_seen_outside(site.id) as seen
		from public.qorpera_company_sites as site
		left join turn on turn.site_id = site.id
		left join public.qorpera_surfaces as bound on bound.site_id = site.id and bound.status = 'active'
		where site.profile_id = p_profile_id
	), live as (
		select max(out.published_at) as at, jsonb_build_object('title', out.surface_title, 'surfaceSlug', out.slug, 'siteSlug', null,
			'ownHost', out.own_host, 'opened', false, 'at', max(out.published_at), 'changes', count(*),
			'what', coalesce((array_remove(array_agg(public.qorpera_one_line(out.title, 200) order by out.published_at desc, out.seq desc), null))[1:3], '{}'),
			'yesBy', case when bool_and(out.said_yes) then (array_agg(out.approved_by_user_id order by out.published_at desc, out.seq desc))[1] end,
			'withoutYes', count(*) filter (where not out.said_yes)) as told
		from out group by out.surface_id, out.surface_title, out.slug, out.own_host
		union all
		select coalesce(site.built_at, site.turned_at), jsonb_build_object('title', coalesce(site.surface_title, site.title),
			'surfaceSlug', site.surface_slug, 'siteSlug', case when site.surface_slug is null then site.slug end, 'ownHost', false,
			'opened', site.built_at is null, 'at', coalesce(site.built_at, site.turned_at), 'changes', case when site.built_at is null then 0 else 1 end,
			'what', '[]'::jsonb, 'yesBy', case when site.built_at is null then site.by_user_id else site.published_by_user_id end,
			'withoutYes', case when case when site.built_at is null then site.by_user_id else site.published_by_user_id end is null then 1 else 0 end)
		from site
		where (site.built_at is not null and (site.seen or site.turned_at is not null) or site.opened)
			and not exists (select 1 from out join surface on surface.id = out.surface_id where surface.site_id = site.id)
		union all
		select max(step.at), jsonb_build_object('title', step.title, 'surfaceSlug', step.slug, 'siteSlug', null, 'ownHost', true, 'opened', false,
			'at', max(step.at), 'changes', count(*), 'what', '[]'::jsonb, 'yesBy', (array_agg(step.by_user_id order by step.at desc))[1], 'withoutYes', 0)
		from step where step.own_host and step.reached and step.at > p_from and not exists (select 1 from out where out.surface_id = step.surface_id)
		group by step.surface_id, step.title, step.slug
	), spans as materialized (
		select tstzrange(greatest(span.started_at, p_from), span.ended_at) as at
		from public.qorpera_company_work_spans(p_profile_id, p_from, p_to) as span
		where span.ended_at > greatest(span.started_at, p_from)
	), act as materialized (
		select distinct acted.kind, acted.hidden, acted.act_id from public.qorpera_company_acts_outside(p_profile_id, p_user_id, p_from, p_to) as acted
	)
	select jsonb_build_object('from', p_from, 'seconds', floor(extract(epoch from p_to - p_from))::integer,
		'atWorkSeconds', coalesce((select floor(sum(extract(epoch from upper(part.at) - lower(part.at))))::integer
			from (select unnest(range_agg(spans.at)) as at from spans) as part), 0),
		'live', coalesce((select jsonb_agg(live.told order by live.at desc, live.told ->> 'title') from live), '[]'::jsonb),
		'closed', coalesce((select jsonb_agg(jsonb_build_object('title', turn.title, 'at', turn.at) order by turn.at desc, turn.site_id)
			from turn where not turn.opened), '[]'::jsonb),
		'undone', coalesce((select jsonb_agg(jsonb_build_object('title', step.title, 'surfaceSlug', step.slug, 'what', public.qorpera_one_line(step.what, 120), 'back', step.back,
			'byUserId', step.by_user_id, 'at', step.at) order by step.at desc, step.slug) from step where step.at > p_from and step.reached and not step.own_host), '[]'::jsonb),
		'strangerCan', coalesce((select jsonb_agg(entry.says order by entry.at desc, entry.number) from (
			select item.says, item.number, max(out.published_at) as at from public.qorpera_to_prove as item
			join out on out.session_id = item.ended_by_session_id and not public.qorpera_session_work_undone(out.surface_id, out.session_id)
			where item.profile_id = p_profile_id and item.ended_as = 'proven' and btrim(item.says) <> ''
				and coalesce(item.ended_note, '') <> public.qorpera_to_prove_untried(coalesce(item.ended_note, ''))
			group by item.id, item.says, item.number) as entry), '[]'::jsonb),
		'mailsSent', (select count(*)::integer from public.qorpera_company_mail_outbox as mail
			where mail.profile_id = p_profile_id and mail.status = 'sent' and mail.settled_at > p_from and mail.settled_at <= p_to
				and mail.created_at > p_from - interval '7 days')
			+ (select count(*)::integer from act where act.kind = 'mail' and not act.hidden),
		'callsMade', (select count(*)::integer from act where act.kind = 'call' and not act.hidden),
		'serviceActs', (select count(*)::integer from act where act.kind = 'service' and not act.hidden),
		'browserRuns', (select count(*)::integer from act where act.kind = 'browser' and not act.hidden),
		'privateActs', (select count(*)::integer from act where act.hidden))
$$;

create function public.qorpera_read_company_sessions(p_profile_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
	v_user constant uuid := auth.uid();
	v_now constant timestamptz := statement_timestamp();
	v_role public.qorpera_profile_role;
	v_company public.qorpera_profiles%rowtype;
	v_working jsonb; v_waiting jsonb; v_alive integer; v_elsewhere integer; v_sign_in boolean; v_needs jsonb; v_check_in jsonb; v_aim jsonb; v_rooms record;
	v_ended timestamptz; v_silent boolean; v_why text; v_since timestamptz; v_paused timestamptz; v_login text; v_oldest timestamptz;
begin
	v_role := public.qorpera_member_role(p_profile_id);
	if auth.role() is distinct from 'authenticated' or v_user is null or v_role is null then
		raise exception 'Only the company''s members see its sessions' using errcode = '42501'; end if;
	select company.* into strict v_company from public.qorpera_profiles as company where company.id = p_profile_id;

	select coalesce(jsonb_agg(work.line order by work.since, work.line ->> 'id') filter (where work.alive and not work.hidden), '[]'),
		coalesce(jsonb_agg(work.line order by work.since, work.line ->> 'id') filter (where not work.alive and not work.hidden), '[]'),
		count(*) filter (where work.alive), count(*) filter (where work.alive and work.hidden),
		min(work.since) filter (where not work.alive and work.line #>> '{waits,for}' = 'start'),
		coalesce(bool_or(work.line #>> '{waits,for}' = 'sign'), false), coalesce(bool_or(work.line #>> '{waits,for}' = 'sign_in'), false)
	into v_working, v_waiting, v_alive, v_elsewhere, v_oldest, v_silent, v_sign_in
	from public.qorpera_company_work_now(p_profile_id, v_user, v_now) as work;
	v_needs := case when v_role = 'viewer' then '[]'::jsonb else public.qorpera_company_needs(p_profile_id, v_user, v_now) end;
	v_check_in := public.qorpera_company_check_in(p_profile_id);

	select jsonb_build_object('says', item.says, 'line', null, 'at', item.updated_at, 'from', 'aim') into v_aim
	from public.qorpera_to_prove as item where item.profile_id = p_profile_id and item.place = 'aim';
	if v_aim is null then
		select jsonb_build_object('says', version.structured #> '{parse,sentence}', 'line', version.structured #> '{parse,line}',
			'at', version.created_at, 'from', 'reading') into v_aim
		from public.qorpera_company_files as file
		join public.qorpera_folder_entries as entry on entry.environment_id = file.environment_id and entry.kind = 'file'
			and entry.key_sha256 = extensions.digest('qorperaos/vision/reading.md', 'sha256')
		join public.qorpera_folder_path_versions as version on version.version = entry.version
		where file.profile_id = p_profile_id and version.structured #>> '{parse,sentence}' is not null;
	end if;

	select sum(coalesce(filled.places, room.places))::integer as places, count(*)::integer as plans,
		count(filled.login_id) as filled, sum(filled.places) = 0 as full, min(filled.again) as again into v_rooms
	from public.qorpera_plan_shares as share
	cross join lateral (select last.places from public.qorpera_plan_rooms as last
		where last.share_id = share.id and last.hour > v_now - interval '6 hours' and last.hour <= v_now
		order by last.hour desc limit 1) as room
	left join (select plan.login_id, case when paid.told ->> 'state' = 'used_up' then 0 else plan.places end as places,
				coalesce((paid.told ->> 'resetsAt')::timestamptz, plan.resets_at) as again
			from public.qorpera_filled_plans(p_profile_id, v_now) as plan
			join public.qorpera_fill_places_companies as company on company.profile_id = p_profile_id
			cross join lateral (select public.qorpera_claude_binding_state(p_profile_id, plan.binding_id) as told offset 0) as paid
			where paid.told ->> 'state' in ('ok', 'used_up') and not public.qorpera_login_refused(plan.login_id)) as filled on filled.login_id = share.login_id
	where share.profile_id = p_profile_id and room.places is not null
		and exists (select 1 from public.qorpera_plan_shares_standing(share.login_id) as standing where standing.id = share.id)
		and (filled.login_id is not null or share.claude_login_id is null or not exists (
			select 1 from public.qorpera_fill_places_companies as company
			join public.qorpera_surface_automations as pulse on pulse.profile_id = company.profile_id and pulse.key = 'cofounder-pulse' and pulse.enabled
			where company.profile_id = p_profile_id and pulse.owner_user_id = share.owner_user_id));

	if v_alive = 0 then
		select max(span.ended_at) into v_ended
		from public.qorpera_company_work_spans(p_profile_id, v_now - interval '24 hours', v_now) as span;
		if v_ended is null then
			select max(span.ended_at) into v_ended
			from (select run.created_at from public.qorpera_execution_runs as run join public.qorpera_runner_jobs as job on job.id = run.job_id
				where run.profile_id = p_profile_id and job.started_at is not null
					and exists (select 1 from public.qorpera_runner_assignments as attempt where attempt.run_id = run.id and attempt.accepted_at is not null)
					and not exists (select 1 from public.qorpera_wake_occurrences as wake where wake.run_id = run.id and wake.source_kind = 'light-ask')
				order by run.created_at desc limit 1) as newest
			cross join lateral public.qorpera_company_work_spans(p_profile_id, newest.created_at, v_now) as span;
		end if;
		v_since := coalesce(v_ended, v_company.created_at);
		v_login := v_check_in #>> '{login,state}';
		select pause.paused_at into v_paused from public.qorpera_company_execution_pauses as pause where pause.profile_id = p_profile_id;
		v_why := case
			when v_paused is not null then 'paused'
			when public.qorpera_company_at_zero(p_profile_id, v_now) then 'no_hours'
			when v_rooms.full and (v_rooms.filled > 1 or v_login is distinct from 'used_up') then 'plans_used_up'
			when v_check_in ->> 'offBecause' = 'refused' or v_login = 'refused' then 'refused'
			when v_login in ('signed_out', 'none', 'nobody', 'off') and (v_check_in ->> 'on')::boolean then v_login
			when v_login = 'used_up' then 'used_up'
			when v_silent then 'no_sign'
			when v_sign_in and v_oldest is null then 'needs_sign_in'
			when jsonb_array_length(v_waiting) > 0 and v_oldest is null then 'used_up'
			when v_oldest < v_now - interval '5 minutes' then 'not_started'
			when jsonb_array_length(v_waiting) > 0 then 'starting'
			when public.qorpera_company_unattended(p_profile_id) then 'unattended'
			when not (v_check_in ->> 'on')::boolean then 'check_in_off'
			when v_ended is null then 'new'
			when v_check_in #>> '{last,ended}' = 'failed' then 'look_failed'
			when jsonb_array_length(v_needs) > 0 then 'waits'
			when v_check_in #>> '{last,ended}' = 'completed' then 'nothing_found'
			else 'between' end;
	end if;

	return jsonb_build_object('schema', 'qorpera.company-sessions/v1', 'at', v_now, 'aim', v_aim,
		'working', v_working, 'workingElsewhere', v_elsewhere, 'waiting', v_waiting, 'needs', v_needs,
		'places', v_rooms.places, 'plans', v_rooms.plans, 'checkIn', v_check_in,
		'still', case when v_why is not null then jsonb_build_object('why', v_why, 'since', v_since, 'worked', v_ended is not null,
			'until', case v_why when 'plans_used_up' then v_rooms.again when 'used_up' then coalesce((v_check_in #>> '{login,until}')::timestamptz,
				(select min((item #>> '{waits,until}')::timestamptz) from jsonb_array_elements(v_waiting) as item)) end) end,
		'day', public.qorpera_company_day(p_profile_id, v_user, greatest(v_now - interval '24 hours', v_company.created_at), v_now),
		'made', public.qorpera_company_made(p_profile_id, v_now));
end $$;

revoke all on function public.qorpera_one_line(text, integer), public.qorpera_site_row_seen(public.qorpera_company_sites),
	public.qorpera_site_seen_outside(uuid), public.qorpera_change_has_a_yes(public.qorpera_surface_changes), public.qorpera_session_work_undone(uuid, uuid),
	public.qorpera_change_handed_in(uuid, text), public.qorpera_run_waits_for(uuid),
	public.qorpera_company_work_now(uuid, uuid, timestamptz), public.qorpera_company_work_spans(uuid, timestamptz, timestamptz),
	public.qorpera_company_needs(uuid, uuid, timestamptz), public.qorpera_company_check_in(uuid),
	public.qorpera_company_made(uuid, timestamptz), public.qorpera_company_acts_outside(uuid, uuid, timestamptz, timestamptz),
	public.qorpera_company_day(uuid, uuid, timestamptz, timestamptz), public.qorpera_read_company_sessions(uuid)
	from public, anon, authenticated, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_read_company_sessions(uuid) to authenticated;
comment on function public.qorpera_read_company_sessions(uuid) is
	'20261001523500: the company as its sessions, read for one moment: what it is after in its own words, the work that is '
	'alive and the work that waits to start, what waits for the calling member, why and since when it stands still, its last '
	'24 hours and what it has made. A member''s private conversations are in the answer for that member alone.';
