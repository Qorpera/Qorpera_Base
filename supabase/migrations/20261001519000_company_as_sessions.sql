set local lock_timeout = '3s';

do $$ begin
	if to_regclass('public.qorpera_to_prove') is null or to_regprocedure('public.qorpera_login_troubles(uuid)') is null then
		raise exception '20261001519000 needs 20261001005000 and 20261001506000'; end if;
end $$;

create function public.qorpera_one_line(p_text text, p_most integer)
returns text language sql immutable set search_path = '' as $$
	select nullif(case when char_length(line.says) > p_most then rtrim(left(line.says, p_most - 1)) || '…' else line.says end, '')
	from (select btrim(regexp_replace(coalesce(p_text, ''), '\s+', ' ', 'g')) as says) as line
$$;

create function public.qorpera_site_seen_outside(p_site_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select coalesce((select site.taken_down_at is null and settings.enabled and case site.kind
			when 'app' then settings.apps_enabled and site.app_auth_mode = 'public' and public.qorpera_site_app_live(site)
			else settings.public_enabled and site.is_public
				and (site.current_version_id is not null or site.live_deployment_id is not null) end
		from public.qorpera_company_sites as site cross join public.qorpera_site_settings as settings
		where site.id = p_site_id), false)
$$;

create function public.qorpera_change_has_a_yes(p_change public.qorpera_surface_changes)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_surface_explorations as choice where choice.chosen_session_id = p_change.session_id)
		or (p_change.approved_by_user_id is not null
			and not exists (select 1 from public.qorpera_surface_sessions as session
				join public.qorpera_surfaces as surface on surface.id = session.surface_id
				where session.id = p_change.session_id and session.applies_directly and surface.applies_directly)
			and not exists (select 1 from public.qorpera_surface_jobs as job
				where job.surface_id = p_change.surface_id and job.kind = 'land_change' and job.payload ->> 'directApply' = 'true'
					and job.payload -> 'changeIds' ? p_change.id::text))
$$;

create function public.qorpera_change_handed_in(p_worker_id uuid, p_head_sha text)
returns table (notice text, picture text, at timestamptz) language sql stable security definer set search_path = '' as $$
	select turn.submission ->> 'notice' as notice, turn.submission ->> 'picture' as picture, turn.submitted_at as at
	from public.qorpera_coding_session_turns as turn
	where turn.worker_id = p_worker_id and turn.submission ->> 'kind' = 'finish' and turn.submission ->> 'headSha' = p_head_sha
	order by turn.sequence desc limit 1
$$;

create function public.qorpera_surface_picture(p_surface public.qorpera_surfaces)
returns jsonb language sql stable security definer set search_path = '' as $$
	select jsonb_build_object('path', file.path, 'at', shot.at, 'behind', shot.behind)
	from (
		select newest.behind, handed.picture, handed.at, newest.worker_id
		from (select change.head_sha, session.worker_id, row_number() over (order by change.created_at desc, change.id) - 1 as behind
			from public.qorpera_surface_changes as change
			join public.qorpera_surface_sessions as session on session.id = change.session_id and not session.is_internal
			where change.surface_id = p_surface.id and change.status in ('staged', 'conflicted', 'merging', 'merged')
			order by change.created_at desc, change.id limit 12) as newest
		cross join lateral public.qorpera_change_handed_in(newest.worker_id, newest.head_sha) as handed
		where handed.picture is not null
	) as shot
	cross join lateral (
		select entry.path, entry.updated_at, place.rank
		from public.qorpera_company_files as file
		cross join lateral unnest(array['main/', 'worktrees/' || shot.worker_id || '/']) with ordinality as place(folder, rank)
		join public.qorpera_folder_entries as entry on entry.environment_id = file.environment_id and entry.kind = 'file'
			and entry.key_sha256 = extensions.digest(public.qorpera_folder_key('code/' || p_surface.repository_key || '/' || place.folder
				|| shot.picture), 'sha256')
		where file.profile_id = p_surface.profile_id and entry.bytes between 1 and 4194304
			and (place.rank = 1 or entry.updated_at <= shot.at + interval '10 minutes')
		order by place.rank limit 1
	) as file
	where p_surface.source_kind = 'code_repo'
	order by shot.behind limit 1
$$;

create function public.qorpera_company_work_now(p_profile_id uuid, p_user_id uuid, p_at timestamptz)
returns table (alive boolean, since timestamptz, line jsonb)
language sql stable security definer set search_path = '' as $$
	with job as materialized (
		select run.id as run_id, run.staff_agent_id, run.session_id, run.source_kind, job.status,
			job.status = 'leased' and job.lease_expires_at > p_at as alive, job.started_at, job.queued_at,
			wake.source_kind as woken_by, wake.wake_kind, wake.routine_id, wake.source_id,
			case when wake.source_kind in ('surface-session', 'worker-dispatch')
				then (public.qorpera_run_surface_session(run.id)).id end as surface_session_id
		from public.qorpera_runner_jobs as job
		join public.qorpera_execution_runs as run on run.id = job.run_id
		left join public.qorpera_wake_occurrences as wake on wake.run_id = run.id
		where job.profile_id = p_profile_id and job.status in ('queued', 'leased')
			and (run.audience_kind = 'company' or run.audience_user_id = p_user_id)
			and wake.source_kind is distinct from 'light-ask'
	), at_session as (
		select session.id, session as itself, surface.slug, surface.title as surface_title, work.run_id, work.started_at, work.queued_at,
			session.state in ('running', 'reconciling_running')
				and (coalesce(work.alive, false) or coalesce(session.lease_expires_at > p_at, false)) as alive
		from public.qorpera_surface_sessions as session
		join public.qorpera_surfaces as surface on surface.id = session.surface_id
		left join lateral (select job.* from job where job.surface_session_id = session.id
			order by job.alive desc, job.queued_at desc limit 1) as work on true
		where session.profile_id = p_profile_id and session.state in ('queued', 'running', 'reconciling', 'reconciling_running')
	), signs as (
		select item.*, case when item.alive and item.started_at is null then null else greatest(item.started_at,
			case when item.run_id is not null then public.qorpera_run_last_progress_at(item.run_id, item.started_at) end,
			(select step.created_at from public.qorpera_coding_session_events as step
				where step.worker_id = (item.itself).worker_id order by step.id desc limit 1)) end as sign_at
		from at_session as item
	), signed as (
		select signs.id, signs.itself, signs.slug, signs.surface_title, signs.started_at, signs.sign_at,
			signs.alive and coalesce(signs.sign_at > p_at - quiet.after, true) as alive
		from signs cross join (select make_interval(mins => public.qorpera_run_stall_minutes()) as after) as quiet
	), running as (
		select signs.*, signs.alive and coalesce(signs.sign_at > p_at - make_interval(mins => public.qorpera_run_stall_minutes()), true) as at_work
		from (select job.*, case when job.status = 'leased' then public.qorpera_run_last_progress_at(job.run_id, job.started_at) end as sign_at
			from job where job.surface_session_id is null) as signs
	)
	select item.alive, coalesce(item.started_at, (item.itself).created_at), jsonb_build_object(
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
			when (item.itself).state in ('running', 'reconciling_running') then jsonb_build_object('for', 'sign')
			else jsonb_build_object('for', 'start') end)
	from signed as item
	union all
	select job.at_work, coalesce(job.started_at, job.queued_at), jsonb_build_object(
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
		'waits', case when job.at_work then null when job.status = 'leased' then jsonb_build_object('for', 'sign')
			when pause.told ? 'paused_until' then jsonb_build_object('for', 'usage', 'until', pause.told -> 'paused_until',
				'userId', pause.told -> 'requested_by_user_id')
			else jsonb_build_object('for', 'start') end)
	from running as job
	cross join lateral (select case when job.status = 'queued' then public.qorpera_run_usage_pause_json(job.run_id)
		else '{}'::jsonb end as told) as pause
$$;

create function public.qorpera_company_work_spans(p_profile_id uuid, p_user_id uuid, p_from timestamptz, p_to timestamptz)
returns table (started_at timestamptz, ended_at timestamptz)
language sql stable security definer set search_path = '' as $$
	select attempt.accepted_at as started_at, least(p_to, coalesce(attempt.finished_at, case when job.status = 'leased' and attempt.status = 'accepted'
		then (select case when sign.at < p_to - make_interval(mins => public.qorpera_run_stall_minutes()) then sign.at else job.lease_expires_at end
			from (select public.qorpera_run_last_progress_at(run.id, job.started_at) as at) as sign)
		else job.finished_at end, attempt.accepted_at)) as ended_at
	from public.qorpera_execution_runs as run
	join public.qorpera_runner_jobs as job on job.id = run.job_id
	join public.qorpera_runner_assignments as attempt on attempt.run_id = run.id
	where run.profile_id = p_profile_id and run.created_at > p_from - interval '14 days'
		and (run.audience_kind = 'company' or run.audience_user_id = p_user_id)
		and attempt.accepted_at < p_to and coalesce(attempt.finished_at, p_to) > p_from
		and not exists (select 1 from public.qorpera_wake_occurrences as wake
			where wake.run_id = run.id and wake.source_kind = 'light-ask')
$$;

create function public.qorpera_company_needs(p_profile_id uuid, p_user_id uuid, p_at timestamptz)
returns jsonb language sql stable security definer set search_path = '' as $$
	with surface as materialized (
		select item.* from public.qorpera_surfaces as item where item.profile_id = p_profile_id and item.status = 'active'
	), held as (
		select session.id, session as itself, surface.slug, surface.title as surface_title, open.waiting, open.first
		from surface join public.qorpera_surface_sessions as session on session.surface_id = surface.id
			and not session.is_internal and session.state in ('needs_input', 'ready', 'failed')
		cross join lateral (select count(*)::integer as waiting, min(change.title) as first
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
		union all
		select 'changes', (held.itself).title, case when held.waiting = 1 then held.first end, held.waiting, held.slug, held.surface_title,
			held.id, null, null, (held.itself).updated_at
		from held where (held.itself).state = 'ready' and (held.itself).exploration_id is null and held.waiting > 0
			and not (held.itself).applies_directly and public.qorpera_surface_approval_block(held.itself, null) is null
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
			and surface.publish_status = 'idle' and not surface.auto_publish and not surface.applies_directly
		union all
		select 'publish_failed', surface.title, null, 1, surface.slug, surface.title, null, null, null, surface.updated_at
		from surface where surface.publish_status = 'failed'
			and not coalesce((public.qorpera_surface_summary_json(surface) ->> 'publishBeingFixed')::boolean, false)
		union all
		select 'failed', (held.itself).title, null, 1, held.slug, held.surface_title, held.id, null, null, (held.itself).updated_at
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
	select job.status, coalesce(job.finished_at, job.started_at) as at into v_last
	from public.qorpera_wake_occurrences as wake
	join public.qorpera_execution_runs as run on run.id = wake.run_id
	join public.qorpera_runner_jobs as job on job.id = run.job_id
	where wake.routine_id = v_pulse.routine_id and job.status in ('completed', 'failed')
	order by coalesce(job.finished_at, job.started_at) desc nulls last limit 1;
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

create function public.qorpera_company_made(p_profile_id uuid, p_at timestamptz)
returns jsonb language sql stable security definer set search_path = '' as $$
	with surface as (
		select item.id, item.slug, item.title, item.surface_kind, item.archetype, item.source_kind, item.icon, item.accent_hex,
			item.site_id, item.external_host_url, item.publish_target, item.published_head_sha, last.title as last_title,
			coalesce(last.notice, last.summary) as last_summary, public.qorpera_surface_picture(item) as picture, last.created_at as last_at, last.session_id as last_session_id,
			public.qorpera_site_seen_outside(item.site_id) as seen,
			(select max(change.published_at) from public.qorpera_surface_changes as change where change.surface_id = item.id) as published_at,
			(select count(distinct coalesce(session.exploration_id, session.id))::integer from public.qorpera_surface_sessions as session
				join public.qorpera_surface_changes as change on change.session_id = session.id and change.status in ('staged', 'conflicted')
				where session.surface_id = item.id and not session.is_internal and session.state = 'ready' and case
					when session.exploration_id is null then not session.applies_directly
						and public.qorpera_surface_approval_block(session, null) is null
					else exists (select 1 from public.qorpera_surface_explorations as choice
						where choice.id = session.exploration_id and choice.status = 'open') end) as waiting,
			exists (select 1 from public.qorpera_surface_sessions as session where session.surface_id = item.id
				and session.tries_session_id is not null and session.state = 'running' and session.lease_expires_at > p_at) as tried
		from public.qorpera_surfaces as item
		left join lateral (select change.title, change.summary, change.created_at, change.session_id, handed.notice
			from public.qorpera_surface_changes as change
			join public.qorpera_surface_sessions as session on session.id = change.session_id and not session.is_internal
			left join lateral public.qorpera_change_handed_in(session.worker_id, change.head_sha) as handed on true
			where change.surface_id = item.id and change.status not in ('discarded', 'reverted')
			order by change.created_at desc, change.id limit 1) as last on true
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
			'sessionId', surface.last_session_id, 'staffAgentId', null, 'address', surface.external_host_url, 'picture', surface.picture,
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
			'sessionId', null, 'staffAgentId', site.published_by_staff_agent_id, 'address', public.qorpera_site_url(site.slug), 'picture', null,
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
			'address', null, 'picture', null, 'site', null)
		from (select sent.* from public.qorpera_company_mail_outbox as sent
			where sent.profile_id = p_profile_id and sent.created_at > p_at - interval '30 days' and sent.status = 'sent'
				and sent.run_id is not null and sent.member_user_id is null
			order by sent.settled_at desc, sent.id limit 12) as mail
	)
	select coalesce(jsonb_agg(thing.told order by thing.at desc nulls last, thing.told ->> 'id'), '[]'::jsonb)
	from (select * from thing order by at desc nulls last, told ->> 'id' limit 60) as thing
$$;

create function public.qorpera_company_day(p_profile_id uuid, p_user_id uuid, p_from timestamptz, p_to timestamptz)
returns jsonb language sql stable security definer set search_path = '' as $$
	with out as materialized (
		select change.id, change.session_id, coalesce((select handed.notice from public.qorpera_surface_sessions as session
				cross join lateral public.qorpera_change_handed_in(session.worker_id, change.head_sha) as handed
				where session.id = change.session_id), change.title) as title, change.published_at, change.seq, surface.id as surface_id, surface.slug,
			surface.title as surface_title, change.approved_by_user_id, public.qorpera_change_has_a_yes(change) as said_yes
		from public.qorpera_surfaces as surface
		join public.qorpera_surface_changes as change on change.surface_id = surface.id
			and change.published_at > p_from and change.published_at <= p_to
		where surface.profile_id = p_profile_id and public.qorpera_site_seen_outside(surface.site_id)
	), live as (
		select max(out.published_at) as at, jsonb_build_object('title', out.surface_title, 'surfaceSlug', out.slug, 'siteSlug', null,
			'at', max(out.published_at), 'changes', count(*),
			'what', (array_agg(public.qorpera_one_line(out.title, 200) order by out.published_at desc, out.seq desc))[1:3],
			'yesBy', case when bool_and(out.said_yes) then (array_agg(out.approved_by_user_id order by out.published_at desc, out.seq desc))[1] end,
			'withoutYes', count(*) filter (where not out.said_yes)) as told
		from out group by out.surface_id, out.surface_title, out.slug
		union all
		select version.published_at, jsonb_build_object('title', coalesce(site.title, site.slug), 'surfaceSlug', null, 'siteSlug', site.slug,
			'at', version.published_at, 'changes', 1, 'what', '[]'::jsonb, 'yesBy', site.published_by_user_id,
			'withoutYes', case when site.published_by_user_id is null then 1 else 0 end)
		from public.qorpera_company_sites as site
		join lateral (select each.published_at from public.qorpera_company_site_versions as each
			where each.site_id = site.id and each.published_at > p_from and each.published_at <= p_to
			order by each.published_at desc limit 1) as version on true
		where site.profile_id = p_profile_id and public.qorpera_site_seen_outside(site.id)
			and not exists (select 1 from public.qorpera_surfaces as bound where bound.site_id = site.id and bound.status = 'active')
	), spans as materialized (
		select tstzrange(greatest(span.started_at, p_from), span.ended_at) as at
		from public.qorpera_company_work_spans(p_profile_id, p_user_id, p_from, p_to) as span
		where span.ended_at > greatest(span.started_at, p_from)
	)
	select jsonb_build_object('from', p_from, 'seconds', floor(extract(epoch from p_to - p_from))::integer,
		'atWorkSeconds', coalesce((select floor(sum(extract(epoch from upper(part.at) - lower(part.at))))::integer
			from (select unnest(range_agg(spans.at)) as at from spans) as part), 0),
		'live', coalesce((select jsonb_agg(live.told order by live.at desc, live.told ->> 'title') from live), '[]'::jsonb),
		'strangerCan', coalesce((select jsonb_agg(entry.says order by entry.at desc, entry.number) from (
			select item.says, item.number, max(out.published_at) as at from public.qorpera_to_prove as item
			join out on out.session_id = item.ended_by_session_id
			where item.profile_id = p_profile_id and item.ended_as = 'proven' group by item.id, item.says, item.number) as entry), '[]'::jsonb),
		'mailsSent', (select count(*)::integer from public.qorpera_company_mail_outbox as mail
			where mail.profile_id = p_profile_id and mail.status = 'sent' and mail.settled_at > p_from and mail.settled_at <= p_to
				and mail.created_at > p_from - interval '7 days'))
$$;

create function public.qorpera_read_company_sessions(p_profile_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
	v_user constant uuid := auth.uid();
	v_now constant timestamptz := statement_timestamp();
	v_role public.qorpera_profile_role;
	v_company public.qorpera_profiles%rowtype;
	v_working jsonb; v_waiting jsonb; v_alive integer; v_needs jsonb; v_check_in jsonb; v_aim jsonb; v_rooms record;
	v_ended timestamptz; v_silent boolean; v_why text; v_since timestamptz; v_paused timestamptz; v_login text; v_oldest timestamptz;
begin
	v_role := public.qorpera_member_role(p_profile_id);
	if auth.role() is distinct from 'authenticated' or v_user is null or v_role is null then
		raise exception 'Only the company''s members see its sessions' using errcode = '42501'; end if;
	select company.* into strict v_company from public.qorpera_profiles as company where company.id = p_profile_id;

	select coalesce(jsonb_agg(work.line order by work.since, work.line ->> 'id') filter (where work.alive), '[]'),
		coalesce(jsonb_agg(work.line order by work.since, work.line ->> 'id') filter (where not work.alive), '[]'),
		count(*) filter (where work.alive), min(work.since) filter (where not work.alive and work.line #>> '{waits,for}' <> 'usage'),
		coalesce(bool_or(work.line #>> '{waits,for}' = 'sign'), false)
	into v_working, v_waiting, v_alive, v_oldest, v_silent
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

	select sum(room.places)::integer as places, count(*)::integer as plans into v_rooms
	from public.qorpera_plan_shares as share
	cross join lateral (select last.places from public.qorpera_plan_rooms as last
		where last.share_id = share.id and last.hour > v_now - interval '6 hours' and last.hour <= v_now
		order by last.hour desc limit 1) as room
	where share.profile_id = p_profile_id and room.places is not null
		and exists (select 1 from public.qorpera_plan_shares_standing(share.login_id) as standing where standing.id = share.id);

	if v_alive = 0 then
		select max(span.ended_at) into v_ended
		from public.qorpera_company_work_spans(p_profile_id, v_user, v_now - interval '30 days', v_now) as span;
		v_since := coalesce(v_ended, v_company.created_at);
		v_login := v_check_in #>> '{login,state}';
		select pause.paused_at into v_paused from public.qorpera_company_execution_pauses as pause where pause.profile_id = p_profile_id;
		v_why := case
			when v_paused is not null then 'paused'
			when public.qorpera_company_at_zero(p_profile_id, v_now) then 'no_hours'
			when v_check_in ->> 'offBecause' = 'refused' or v_login = 'refused' then 'refused'
			when v_login in ('signed_out', 'none', 'nobody', 'off') and (v_check_in ->> 'on')::boolean then v_login
			when v_login = 'used_up' then 'used_up'
			when v_silent then 'no_sign'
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
		'working', v_working, 'waiting', v_waiting, 'needs', v_needs,
		'places', v_rooms.places, 'plans', v_rooms.plans, 'checkIn', v_check_in,
		'still', case when v_why is not null then jsonb_build_object('why', v_why, 'since', v_since, 'worked', v_ended is not null,
			'until', case v_why when 'used_up' then coalesce((v_check_in #>> '{login,until}')::timestamptz,
				(select min((item #>> '{waits,until}')::timestamptz) from jsonb_array_elements(v_waiting) as item)) end) end,
		'day', public.qorpera_company_day(p_profile_id, v_user, greatest(v_now - interval '24 hours', v_company.created_at), v_now),
		'made', public.qorpera_company_made(p_profile_id, v_now));
end $$;

revoke all on function public.qorpera_one_line(text, integer), public.qorpera_site_seen_outside(uuid),
	public.qorpera_change_has_a_yes(public.qorpera_surface_changes), public.qorpera_change_handed_in(uuid, text),
	public.qorpera_surface_picture(public.qorpera_surfaces), public.qorpera_company_work_now(uuid, uuid, timestamptz),
	public.qorpera_company_work_spans(uuid, uuid, timestamptz, timestamptz), public.qorpera_company_needs(uuid, uuid, timestamptz),
	public.qorpera_company_check_in(uuid), public.qorpera_company_made(uuid, timestamptz),
	public.qorpera_company_day(uuid, uuid, timestamptz, timestamptz), public.qorpera_read_company_sessions(uuid)
	from public, anon, authenticated, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_read_company_sessions(uuid) to authenticated;
comment on function public.qorpera_read_company_sessions(uuid) is
	'20261001519000: the company as its sessions, read for one moment: what it is after in its own words, the work that is '
	'alive and the work that waits to start, what waits for the calling member, why and since when it stands still, its last '
	'24 hours and what it has made. A member''s private conversations are in the answer for that member alone.';
