set local lock_timeout = '3s';

create type public.qorpera_set_off as (cause text, parent_run_id uuid, helped boolean);

create function public.qorpera_self_building_seq(p_environment_id uuid, p_at timestamptz)
returns bigint language plpgsql stable security definer set search_path = '' as $$
declare
	v_low bigint := 0; v_high bigint; v_middle bigint; v_seq bigint; v_made timestamptz;
begin
	select coalesce(max(seq), 0) into v_high from public.qorpera_folder_commits where environment_id = p_environment_id;
	while v_low < v_high loop
		v_middle := (v_low + v_high) / 2;
		select seq, created_at into v_seq, v_made from public.qorpera_folder_commits
		where environment_id = p_environment_id and seq > v_middle order by seq limit 1;
		if v_seq is null or v_made >= p_at then v_high := v_middle; else v_low := v_seq; end if;
	end loop;
	return v_low;
end $$;

create function public.qorpera_surface_session_set_off_by(p_session_id uuid)
returns public.qorpera_set_off
language sql stable security definer set search_path = ''
as $$
	select case
		when session.id is null or session.origin_kind in ('member', 'point_to_change') or exists (
			select 1 from public.qorpera_surface_session_messages as message
			where message.session_id = session.id and message.author_kind = 'member')
			or session.steered_for_user_id is not null or session.turn_member_initiated
			then row('asked', null, false)::public.qorpera_set_off
		when session.parent_run_id is not null
			then row(null, session.parent_run_id, false)::public.qorpera_set_off
		when session.origin_kind = 'automation' and session.origin_ref ? 'automationId'
			then row('self', null, false)::public.qorpera_set_off
		else row('asked', null, false)::public.qorpera_set_off end
	from (select p_session_id as wanted) as asked_for
	left join public.qorpera_surface_sessions as session on session.id = asked_for.wanted
$$;

create function public.qorpera_agent_hired_by_run(p_environment_id uuid, p_staff_agent_id uuid)
returns table(commit_id uuid, hired_at timestamptz, run_id uuid, by_agent boolean)
language sql stable security definer set search_path = ''
as $$
	with hired as materialized (
		select staff.created_at, staff.folder_path, work.hired_commit_id
		from public.qorpera_profile_staff as staff
		left join public.qorpera_folder_follow_ups as work on work.environment_id = p_environment_id
			and work.subject_kind = 'agent' and work.subject_id = staff.staff_agent_id
		where staff.staff_agent_id = p_staff_agent_id and staff.folder_environment_id = p_environment_id
	), made as (
		select commit.* from hired join public.qorpera_folder_commits as commit on commit.id = hired.hired_commit_id
		where commit.environment_id = p_environment_id and commit.seq is not null
		union all
		(select commit.* from hired join public.qorpera_folder_commits as commit on commit.environment_id = p_environment_id
			and commit.seq > public.qorpera_self_building_seq(p_environment_id, hired.created_at - interval '1 day')
			and commit.seq <= public.qorpera_self_building_seq(p_environment_id, hired.created_at + interval '1 hour')
		where hired.hired_commit_id is null and exists (select 1 from jsonb_array_elements(commit.units) as unit(u)
			where unit.u ->> 'path' in (hired.folder_path, hired.folder_path || '/agent.md'))
		order by commit.seq limit 1)
	)
	select made.id, made.created_at, coalesce(made.run_id, made.turn_run_id), made.actor_kind = 'staff_agent' from made limit 1
$$;

create function public.qorpera_run_set_off_by(p_run_id uuid)
returns public.qorpera_set_off
language plpgsql stable security definer set search_path = ''
as $$
declare
	v_run public.qorpera_execution_runs%rowtype;
	v_wake public.qorpera_wake_occurrences%rowtype;
	v_message boolean; v_answer boolean; v_kickoff boolean;
	v_parent uuid; v_who text;
	v_asked constant public.qorpera_set_off := row('asked', null, false)::public.qorpera_set_off;
begin
	select * into v_run from public.qorpera_execution_runs where id = p_run_id;
	if not found then return v_asked; end if;
	select * into v_wake from public.qorpera_wake_occurrences where run_id = p_run_id;
	select bool_or(input.kind = 'user_message' and input.body ->> 'schema' is distinct from 'qorpera.interaction-answer/v1'),
		bool_or(input.kind = 'user_message' and input.body ->> 'schema' = 'qorpera.interaction-answer/v1'),
		bool_or(input.kind = 'kickoff')
	into v_message, v_answer, v_kickoff
	from (select id from unnest(v_run.input_ids) as given(id)
		union select v_wake.source_id where v_wake.source_kind in ('input', 'room')
		union select id from public.qorpera_session_inputs where execution_run_id = p_run_id) as own
	join public.qorpera_session_inputs as input on input.id = own.id;
	if v_message then return v_asked; end if;
	if v_wake.source_kind = 'surface-session' then
		return public.qorpera_surface_session_set_off_by(v_wake.source_id);
	end if;
	if (v_wake.source_kind = 'worker-dispatch' and exists (select 1 from public.qorpera_coding_session_turns as turn
			where turn.worker_id = v_wake.source_id and turn.occurrence_id = v_wake.id and turn.input_from = 'member'))
		or (v_wake.source_kind = 'code-change' and exists (select 1 from public.qorpera_coding_session_turns as turn
			where turn.worker_id::text = v_wake.payload ->> 'workerId' and turn.input_from = 'member'))
		or (v_wake.source_kind = 'company-file' and exists (select 1 from public.qorpera_folder_commits as saved
			where saved.id = any (public.qorpera_folder_file_wake_commits(v_wake)) and saved.actor_kind is distinct from 'staff_agent')) then
		return v_asked;
	end if;
	if v_wake.source_kind = 'human-task' then
		select case when mark.reason = 'overdue' then 'event' when saved.actor_kind = 'member' then 'answered' end,
			case when saved.actor_kind = 'staff_agent' then coalesce(saved.run_id, saved.turn_run_id) end
		into v_who, v_parent
		from public.qorpera_folder_human_task_wakes as mark
		left join public.qorpera_folder_commits as saved on saved.id = mark.commit_id
		where mark.environment_id = v_wake.environment_id and mark.task_id = v_wake.source_id and mark.wake_id = v_wake.id;
		return case when v_who is not null then row(v_who, null, v_who = 'answered')::public.qorpera_set_off
			when v_parent <> p_run_id then row(null, v_parent, false)::public.qorpera_set_off else v_asked end;
	end if;
	if v_wake.parent_run_id is not null and v_wake.parent_run_id <> p_run_id then
		return row(null, v_wake.parent_run_id, coalesce(v_answer, false))::public.qorpera_set_off;
	end if;
	if v_answer then
		return case when v_wake.origin_run_id is not null and v_wake.origin_run_id <> p_run_id
			then row(null, v_wake.origin_run_id, true)::public.qorpera_set_off
			else row('answered', null, true)::public.qorpera_set_off end;
	end if;
	if v_kickoff then
		select hire.run_id into v_parent from public.qorpera_agent_hired_by_run(v_run.environment_id, v_run.staff_agent_id) as hire;
		return case when v_parent is not null and v_parent <> p_run_id
			then row(null, v_parent, false)::public.qorpera_set_off else v_asked end;
	end if;
	if v_wake.source_kind in ('event', 'app-unhealthy') then return row('event', null, false)::public.qorpera_set_off; end if;
	if v_wake.wake_kind is distinct from 'routine' or v_wake.source_kind <> 'schedule' then return v_asked; end if;
	select case when strpos(version.prompt, 'members approved work you started') > 0 then 'answered'
		when exists (select 1 from jsonb_array_elements(version.triggers) as each(trigger) where trigger ->> 'kind' = 'schedule')
			or exists (select 1 from public.qorpera_surface_automations as automation where automation.routine_id = v_wake.routine_id)
			then 'self' end
	into v_who from public.qorpera_cloud_routine_versions as version
	where version.routine_id = v_wake.routine_id and version.version = v_wake.routine_version;
	return case when v_who is null then v_asked else row(v_who, null, v_who = 'answered')::public.qorpera_set_off end;
end
$$;

create function public.qorpera_self_building_category(p_text text)
returns text language sql immutable set search_path = '' as $$
	select case
		when p_text = 'Company execution is paused' then 'paused'
		when p_text like 'A member stopped%' or p_text = 'Stopped by member' then 'stopped_by_a_member'
		when p_text in ('Superseded by a newer version', 'A newer check of this routine came first', 'Routine was concluded',
			'Routine expired while paused', 'Scheduled agent was deleted')
			or p_text like 'Brought forward:%' then 'replaced'
		when p_text in ('Wake recipient or source authority is unavailable', 'Wake execution authority is unavailable',
			'Wake compute authority is unavailable') then 'no_right_or_login'
		when p_text in ('Compute identity is unavailable or recovering', 'Pinned computer is unavailable') then 'no_computer'
		when p_text like 'The run could not start:%' then 'could_not_start'
		else 'other' end
$$;

create function public.qorpera_company_self_building(p_profile_id uuid, p_from timestamptz, p_to timestamptz)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare v_environment uuid; v_first bigint; v_last bigint; v_word timestamptz; v jsonb;
	v_built_in constant text[] := array['add_review_rule', 'apply_proposal', 'archive_surface', 'ask_member',
		'cancel_surface_session_turn', 'coding_ask', 'coding_cancel_command', 'coding_finish', 'coding_publish_artifact',
		'coding_read_command', 'coding_record_change', 'coding_report_progress', 'coding_run_command', 'coding_subworktree_cleanup',
		'coding_subworktree_create', 'coding_subworktree_diff', 'coding_subworktree_merge', 'coding_view_attachment', 'coding_workspace',
		'company_account', 'company_delete', 'company_edit', 'company_mkdir', 'company_move', 'company_write', 'compose_surface_layout',
		'computer_browser', 'computer_desktop', 'computer_screen', 'computer_screenshot', 'computer_shell', 'computer_start',
		'configure_surface_runtime', 'create_group_chat', 'create_surface', 'data_apply', 'data_change', 'data_describe', 'data_query',
		'decide_routine', 'discard_proposal', 'end_role', 'fill_company_account', 'good_will_list', 'good_will_mark', 'hire_agent',
		'hire_team', 'home_change', 'home_command', 'inspect_surface', 'inspect_surface_session', 'list_hooks', 'machine_cancel',
		'machine_delete', 'machine_list', 'machine_read', 'machine_run', 'machine_screen', 'machine_start', 'machine_stop', 'make_picture',
		'manage_code', 'manage_hook', 'manage_mail', 'manage_mission', 'manage_routine', 'manage_site', 'manage_surface_automation',
		'manage_todo', 'manage_worker', 'narrate_app', 'narrate_explainer', 'offer_agents_to_member', 'organize_apps', 'organize_sidebar',
		'place_phone_call', 'post_app', 'propose_surface', 'publish_site', 'record_reflection', 'report_work', 'save_app',
		'save_coding_value', 'send_coworker_message', 'send_mail', 'send_message', 'share_app', 'spawn_cross_surface_session',
		'stage_surface_artifact', 'stage_surface_ops_action', 'stage_surface_patch', 'start_surface_session', 'steer_surface_session',
		'subagent_cancel', 'subagent_spawn', 'subagent_status', 'subagent_wait', 'swarm_post_note', 'swarm_read_board', 'table_write',
		'unpublish_site', 'update_memory', 'update_reading', 'update_skill', 'update_wall', 'verify_surface_session'];
begin
	if auth.role() is distinct from 'service_role' then
		raise exception 'Self-building is the control plane''s question' using errcode = '42501';
	end if;
	if p_from is null or p_to is null or p_from >= p_to or p_to - p_from > interval '92 days' then
		raise exception 'Self-building reads a period of at most 92 days' using errcode = '22023';
	end if;
	select environment_id into v_environment from public.qorpera_company_files
	where profile_id = p_profile_id and core = 'folder-v2';
	if v_environment is null then return null; end if;

	v_first := public.qorpera_self_building_seq(v_environment, p_from - interval '1 hour');
	v_last := public.qorpera_self_building_seq(v_environment, p_to + interval '1 hour');
	select max(spoken.at) into v_word from (
		select input.created_at as at from public.qorpera_shared_sessions as session
		join public.qorpera_session_inputs as input on input.session_id = session.id
		where session.profile_id = p_profile_id and input.kind = 'user_message' and input.actor_kind = 'human'
			and input.created_at >= p_from - interval '14 days' and input.created_at < p_from
		union all
		select message.created_at from public.qorpera_surfaces as surface
		join public.qorpera_surface_sessions as session on session.surface_id = surface.id
		join public.qorpera_surface_session_messages as message on message.session_id = session.id
		where surface.profile_id = p_profile_id and message.author_kind = 'member'
			and message.created_at >= p_from - interval '14 days' and message.created_at < p_from) as spoken;

	with recursive work as (
		select run.id, run.created_at, job.status, job.last_error
		from public.qorpera_execution_runs as run
		join public.qorpera_runner_jobs as job on job.id = run.job_id
		left join public.qorpera_wake_occurrences as wake on wake.run_id = run.id
		where run.profile_id = p_profile_id and run.created_at >= p_from and run.created_at < p_to
			and wake.source_kind is distinct from 'light-ask'
	), item(kind, id, at, cause, parent_run_id, helped) as materialized (
		select 'run', work.id, work.created_at, null::text, work.id, false from work
		union all
		select 'files', commit.id, commit.created_at, null, coalesce(commit.run_id, commit.turn_run_id), false
		from public.qorpera_folder_commits as commit
		where commit.environment_id = v_environment and commit.seq > v_first and commit.seq <= v_last
			and commit.created_at >= p_from and commit.created_at < p_to
			and coalesce(commit.run_id, commit.turn_run_id) is not null
			and exists (select 1 from jsonb_array_elements(commit.units) as unit(u)
				where split_part(coalesce(unit.u ->> 'path', unit.u ->> 'to'), '/', 1) not in ('', 'QorperaOS'))
		union all
		select 'hired', staff.staff_agent_id, hire.hired_at, case when hire.run_id is null then 'asked' end, hire.run_id, false
		from public.qorpera_profile_staff as staff
		cross join lateral public.qorpera_agent_hired_by_run(v_environment, staff.staff_agent_id) as hire
		where staff.profile_id = p_profile_id and staff.folder_environment_id = v_environment
			and staff.created_at >= p_from - interval '1 day' and hire.hired_at >= p_from and hire.hired_at < p_to and hire.by_agent
		union all
		select 'website', version.id, version.published_at, null, version.run_id, false
		from public.qorpera_company_site_versions as version
		join public.qorpera_company_sites as site on site.id = version.site_id
		where site.profile_id = p_profile_id and version.run_id is not null
			and version.published_at >= p_from and version.published_at < p_to
		union all
		select 'code', md5(code.owner || '/' || code.name || '/' || code.n)::uuid, code.created_at, case when worker.id is null or exists (
				select 1 from public.qorpera_coding_session_turns as turn where turn.worker_id = code.worker_id
					and turn.sequence <= code.sequence and turn.input_from = 'member') then 'asked' end,
			coalesce(parent.parent_run_id, worker.steering_run_id), false
		from public.qorpera_code_changes as code
		left join public.qorpera_runtime_workers as worker on worker.id = code.worker_id
		left join public.qorpera_runtime_worker_parents as parent on parent.worker_id = code.worker_id
			and parent.sequence = code.sequence
		where code.profile_id = p_profile_id and code.kind = 'landing' and code.state in ('landed', 'reverted')
			and code.created_at >= p_from and code.created_at < p_to and worker.surface_session_id is null
		union all
		select 'interface', change.id, coalesce(change.published_at, change.resolved_at), (origin.o).cause,
			(origin.o).parent_run_id, (origin.o).helped or change.approved_by_user_id is not null
		from public.qorpera_surfaces as surface
		join public.qorpera_surface_changes as change on change.surface_id = surface.id and change.status = 'merged'
		cross join lateral (select public.qorpera_surface_session_set_off_by(change.session_id) as o offset 0) as origin
		where surface.profile_id = p_profile_id
			and coalesce(change.published_at, change.resolved_at) >= p_from
			and coalesce(change.published_at, change.resolved_at) < p_to
		union all
		select 'email', mail.id, mail.settled_at, null, mail.run_id, false
		from public.qorpera_company_mail_outbox as mail
		where mail.profile_id = p_profile_id and mail.status = 'sent' and mail.run_id is not null
			and mail.member_user_id is null and mail.settled_at >= p_from and mail.settled_at < p_to
	), walk as (
		select item.*, 0 as step from item
		union all
		select walk.kind, walk.id, walk.at, (next.o).cause, (next.o).parent_run_id, walk.helped or (next.o).helped, walk.step + 1
		from walk
		cross join lateral (select public.qorpera_run_set_off_by(walk.parent_run_id) as o offset 0) as next
		where walk.cause is null and walk.parent_run_id is not null and walk.step < 200
	), traced as (
		select distinct on (walk.kind, walk.id) walk.kind, walk.id, walk.at, coalesce(walk.cause, 'asked') as cause, walk.helped
		from walk order by walk.kind, walk.id, walk.step desc
	), result as (
		select * from traced where kind <> 'run'
	), person as (
		select input.created_at as at, input.body ->> 'schema' is not distinct from 'qorpera.interaction-answer/v1' as answer
		from public.qorpera_shared_sessions as session
		join public.qorpera_session_inputs as input on input.session_id = session.id
		where session.profile_id = p_profile_id and input.kind = 'user_message' and input.actor_kind = 'human'
			and input.created_at >= p_from and input.created_at < p_to
		union all
		select message.created_at, false from public.qorpera_surfaces as surface
		join public.qorpera_surface_sessions as session on session.surface_id = surface.id
		join public.qorpera_surface_session_messages as message on message.session_id = session.id
		where surface.profile_id = p_profile_id and message.author_kind = 'member'
			and message.created_at >= p_from and message.created_at < p_to
	), quiet as (
		select spell.began, max(result.at) as last_result, count(*) as results
		from (select at as began, lead(at, 1, p_to) over (order by at) as ended
			from (select coalesce(v_word, p_from - interval '14 days') as at union select at from person) as word) as spell
		join result on result.at > spell.began and result.at <= spell.ended
		group by spell.began
	), review as (
		select review.*, traced.cause from public.qorpera_action_reviews as review
		join traced on traced.kind = 'run' and traced.id = review.run_id
		where review.profile_id = p_profile_id
	)
	select jsonb_build_object(
		'schema', 'qorpera.company-self-building/v1',
		'companyId', p_profile_id,
		'from', p_from, 'to', p_to,
		'results', (select jsonb_build_object(
			'self', count(*) filter (where cause = 'self'),
			'selfUnhelped', count(*) filter (where cause = 'self' and not helped),
			'event', count(*) filter (where cause = 'event'),
			'answered', count(*) filter (where cause = 'answered'),
			'asked', count(*) filter (where cause = 'asked'),
			'selfShare', round(count(*) filter (where cause = 'self')::numeric / nullif(count(*), 0), 3)) from result),
		'kinds', coalesce((select jsonb_object_agg(kind, counts) from (select kind, jsonb_build_object(
			'self', count(*) filter (where cause = 'self'), 'event', count(*) filter (where cause = 'event'), 'answered', count(*) filter (where cause = 'answered'),
			'asked', count(*) filter (where cause = 'asked')) as counts from result group by kind) as each), '{}'),
		'runs', coalesce((select jsonb_object_agg(cause, counts) from (select traced.cause, jsonb_build_object(
			'completed', count(*) filter (where work.status = 'completed'),
			'failed', count(*) filter (where work.status = 'failed'),
			'other', count(*) filter (where work.status not in ('completed', 'failed'))) as counts
			from traced join work on work.id = traced.id where traced.kind = 'run' group by traced.cause) as each), '{}'),
		'people', (select jsonb_build_object('messages', count(*) filter (where not answer),
			'answers', count(*) filter (where answer)) from person),
		'longestAlone', (select jsonb_build_object('from', began,
			'atLeast', v_word is null and began < p_from, 'lastResultAt', last_result, 'results', results,
			'hours', round(extract(epoch from last_result - began)::numeric / 3600, 1))
			from quiet order by last_result - began desc, began limit 1),
		'stops', jsonb_build_object(
			'refused', coalesce((select jsonb_agg(jsonb_build_object('tool', tool, 'rule', built_in, 'count', count)
				order by count desc, tool, built_in) from (select tool, built_in, count(*) from (
					select case when tool_name = any (v_built_in) then tool_name else 'own tool' end as tool, built_in
					from review where decision = 'deny' and cause = 'self') as each group by tool, built_in
				order by count(*) desc, tool, built_in limit 5) as each), '[]'),
			'cards', (select jsonb_build_object('asked', count(*), 'unanswered', count(*) filter (where answer is null),
				'medianHoursToAnswer', round((percentile_cont(0.5) within group (order by
					extract(epoch from answered_at - created_at)) filter (where answer is not null))::numeric / 3600, 1))
				from review where decision = 'ask' and cause = 'self'),
			'failed', coalesce((select jsonb_agg(jsonb_build_object('reason', reason, 'count', count) order by count desc, reason)
				from (select coalesce(substring(
						work.last_error from '\[code=([A-Z][A-Z0-9_]{0,63}(?::[A-Z][A-Z0-9_]{0,63}){0,2})\]'), 'other') as reason, count(*)
					from traced join work on work.id = traced.id
					where traced.kind = 'run' and traced.cause = 'self' and work.status = 'failed'
					group by 1 order by count(*) desc, 1 limit 5) as each), '[]'),
			'neverRan', coalesce((select jsonb_agg(jsonb_build_object('reason', reason, 'count', count) order by count desc, reason)
				from (select public.qorpera_self_building_category(wake.blocked_reason) as reason, count(*)
					from public.qorpera_cloud_routines as routine join public.qorpera_wake_occurrences as wake on wake.routine_id = routine.id
					where routine.profile_id = p_profile_id and wake.wake_kind = 'routine' and wake.run_id is null
						and wake.status = 'cancelled' and wake.created_at >= p_from and wake.created_at < p_to
					group by 1 order by count(*) desc, 1 limit 5) as each), '[]')),
		'liveOrders', (select count(*) from public.qorpera_orders as placed
			where placed.profile_id = p_profile_id and placed.environment_id = v_environment and placed.live and placed.state not in ('failed', 'cancelled')
				and placed.ordered_at >= p_from and placed.ordered_at < p_to))
	into v;
	return v;
end
$$;

do $$
declare v_function regprocedure;
begin
	foreach v_function in array array['public.qorpera_surface_session_set_off_by(uuid)',
		'public.qorpera_agent_hired_by_run(uuid,uuid)', 'public.qorpera_self_building_seq(uuid,timestamptz)',
		'public.qorpera_self_building_category(text)', 'public.qorpera_run_set_off_by(uuid)',
		'public.qorpera_company_self_building(uuid,timestamptz,timestamptz)']::regprocedure[] loop
		execute format('revoke all on function %s from public, anon, authenticated, service_role', v_function);
	end loop;
end $$;
grant execute on function public.qorpera_company_self_building(uuid, timestamptz, timestamptz) to service_role;
