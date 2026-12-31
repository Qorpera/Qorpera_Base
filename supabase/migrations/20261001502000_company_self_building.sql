set local lock_timeout = '3s';

create type public.qorpera_set_off as (cause text, parent_run_id uuid, helped boolean);

create function public.qorpera_surface_session_set_off_by(p_session_id uuid)
returns public.qorpera_set_off
language sql stable security definer set search_path = ''
as $$
	select case
		when session.id is null then row('asked', null, false)::public.qorpera_set_off
		when session.origin_kind in ('member', 'point_to_change') or exists (
			select 1 from public.qorpera_surface_session_messages as message
			where message.session_id = session.id and message.author_kind = 'member')
			then row('asked', null, false)::public.qorpera_set_off
		when session.parent_run_id is not null
			then row(null, session.parent_run_id, false)::public.qorpera_set_off
		when session.origin_kind = 'automation' then row('self', null, false)::public.qorpera_set_off
		else row('asked', null, false)::public.qorpera_set_off end
	from (select p_session_id as wanted) as asked_for
	left join public.qorpera_surface_sessions as session on session.id = asked_for.wanted
$$;

create function public.qorpera_agent_hired_by_run(p_environment_id uuid, p_staff_agent_id uuid)
returns table(commit_id uuid, hired_at timestamptz, run_id uuid, by_agent boolean)
language sql stable security definer set search_path = ''
as $$
	select made.id, made.created_at, coalesce(made.run_id, made.turn_run_id), made.actor_kind = 'staff_agent'
	from public.qorpera_profile_staff as staff
	left join public.qorpera_folder_follow_ups as work on work.environment_id = p_environment_id
		and work.subject_kind = 'agent' and work.subject_id = staff.staff_agent_id
	join lateral (
		select commit.* from public.qorpera_folder_commits as commit
		where commit.environment_id = p_environment_id and commit.seq is not null
			and (commit.id = work.hired_commit_id or (work.hired_commit_id is null and exists (
				select 1 from jsonb_array_elements(commit.units) as unit(u)
				where unit.u ->> 'path' in (staff.folder_path, staff.folder_path || '/agent.md'))))
		order by commit.seq limit 1
	) as made on true
	where staff.staff_agent_id = p_staff_agent_id and staff.folder_environment_id = p_environment_id
$$;

create function public.qorpera_run_set_off_by(p_run_id uuid)
returns public.qorpera_set_off
language plpgsql stable security definer set search_path = ''
as $$
declare
	v_run public.qorpera_execution_runs%rowtype;
	v_wake public.qorpera_wake_occurrences%rowtype;
	v_message boolean; v_answer boolean; v_kickoff boolean;
	v_parent uuid;
begin
	select * into v_run from public.qorpera_execution_runs where id = p_run_id;
	if not found then return row('asked', null, false)::public.qorpera_set_off; end if;
	select * into v_wake from public.qorpera_wake_occurrences where run_id = p_run_id;
	if v_wake.source_kind = 'surface-session' then
		return public.qorpera_surface_session_set_off_by(v_wake.source_id);
	end if;
	if v_wake.source_kind = 'worker-dispatch' and exists (
		select 1 from public.qorpera_coding_session_turns as turn
		where turn.worker_id = v_wake.source_id and turn.occurrence_id = v_wake.id and turn.input_from = 'member') then
		return row('asked', null, false)::public.qorpera_set_off;
	end if;
	if v_wake.parent_run_id is not null and v_wake.parent_run_id <> p_run_id then
		return row(null, v_wake.parent_run_id, false)::public.qorpera_set_off;
	end if;
	select bool_or(input.kind = 'user_message' and input.body ->> 'schema' is distinct from 'qorpera.interaction-answer/v1'),
		bool_or(input.kind = 'user_message' and input.body ->> 'schema' = 'qorpera.interaction-answer/v1'),
		bool_or(input.kind = 'kickoff')
	into v_message, v_answer, v_kickoff
	from public.qorpera_session_inputs as input
	where input.id = any (v_run.input_ids)
		or (v_wake.source_kind in ('input', 'room') and input.id = v_wake.source_id);
	if v_message then return row('asked', null, false)::public.qorpera_set_off; end if;
	if v_answer then
		return case when v_wake.origin_run_id is not null and v_wake.origin_run_id <> p_run_id
			then row(null, v_wake.origin_run_id, true)::public.qorpera_set_off
			else row('answered', null, true)::public.qorpera_set_off end;
	end if;
	if v_kickoff then
		select hire.run_id into v_parent from public.qorpera_agent_hired_by_run(v_run.environment_id, v_run.staff_agent_id) as hire;
		return case when v_parent is not null and v_parent <> p_run_id
			then row(null, v_parent, false)::public.qorpera_set_off
			else row('asked', null, false)::public.qorpera_set_off end;
	end if;
	return case when v_wake.source_kind = 'human-task' then row('answered', null, true)::public.qorpera_set_off
		when v_wake.wake_kind = 'routine' then row('self', null, exists (select 1 from public.qorpera_cloud_routine_versions as version
			where version.routine_id = v_wake.routine_id and version.version = v_wake.routine_version
				and strpos(version.prompt, 'members approved work you started') > 0))::public.qorpera_set_off
		else row('asked', null, false)::public.qorpera_set_off end;
end
$$;

create function public.qorpera_company_self_building(p_profile_id uuid, p_from timestamptz, p_to timestamptz)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare v_environment uuid; v jsonb;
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
		where commit.environment_id = v_environment and commit.seq is not null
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
		select 'code', md5(code.owner || '/' || code.name || '/' || code.n)::uuid, code.created_at, case when worker.id is null then 'asked' end,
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
		from public.qorpera_surface_changes as change
		cross join lateral (select public.qorpera_surface_session_set_off_by(change.session_id) as o) as origin
		where change.profile_id = p_profile_id and change.status = 'merged'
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
		from public.qorpera_session_inputs as input
		join public.qorpera_shared_sessions as session on session.id = input.session_id
		where session.profile_id = p_profile_id and input.kind = 'user_message' and input.actor_kind = 'human'
			and input.created_at >= p_from and input.created_at < p_to
		union all
		select message.created_at, false from public.qorpera_surface_session_messages as message
		where message.profile_id = p_profile_id and message.author_kind = 'member'
			and message.created_at >= p_from and message.created_at < p_to
	), quiet as (
		select spell.began, max(result.at) as last_result, count(*) as results
		from (select at as began, lead(at, 1, p_to) over (order by at) as ended
			from (select p_from as at union select at from person) as word) as spell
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
		'company', (select name from public.qorpera_profiles where id = p_profile_id),
		'from', p_from, 'to', p_to,
		'results', (select jsonb_build_object(
			'self', count(*) filter (where cause = 'self'),
			'selfUnhelped', count(*) filter (where cause = 'self' and not helped),
			'answered', count(*) filter (where cause = 'answered'),
			'asked', count(*) filter (where cause = 'asked'),
			'selfShare', round(count(*) filter (where cause = 'self')::numeric / nullif(count(*), 0), 3)) from result),
		'kinds', coalesce((select jsonb_object_agg(kind, counts) from (select kind, jsonb_build_object(
			'self', count(*) filter (where cause = 'self'), 'answered', count(*) filter (where cause = 'answered'),
			'asked', count(*) filter (where cause = 'asked')) as counts from result group by kind) as each), '{}'),
		'runs', coalesce((select jsonb_object_agg(cause, counts) from (select traced.cause, jsonb_build_object(
			'completed', count(*) filter (where work.status = 'completed'),
			'failed', count(*) filter (where work.status = 'failed'),
			'other', count(*) filter (where work.status not in ('completed', 'failed'))) as counts
			from traced join work on work.id = traced.id where traced.kind = 'run' group by traced.cause) as each), '{}'),
		'people', (select jsonb_build_object('messages', count(*) filter (where not answer),
			'answers', count(*) filter (where answer)) from person),
		'longestAlone', (select jsonb_build_object('from', began, 'lastResultAt', last_result, 'results', results,
			'hours', round(extract(epoch from last_result - began)::numeric / 3600, 1))
			from quiet order by last_result - began desc, began limit 1),
		'stops', jsonb_build_object(
			'refused', coalesce((select jsonb_agg(jsonb_build_object('tool', tool_name, 'rule', built_in, 'count', count,
				'example', example) order by count desc, tool_name, built_in) from (select tool_name, built_in, count(*),
				(array_agg(reason order by created_at desc))[1] as example from review
				where decision = 'deny' and cause = 'self' group by tool_name, built_in
				order by count(*) desc, tool_name, built_in limit 5) as each), '[]'),
			'cards', (select jsonb_build_object('asked', count(*), 'unanswered', count(*) filter (where answer is null),
				'medianHoursToAnswer', round((percentile_cont(0.5) within group (order by
					extract(epoch from answered_at - created_at)) filter (where answer is not null))::numeric / 3600, 1))
				from review where decision = 'ask' and cause = 'self'),
			'failed', coalesce((select jsonb_agg(jsonb_build_object('reason', reason, 'count', count) order by count desc, reason)
				from (select left(coalesce(work.last_error, 'no reason'), 160) as reason, count(*)
					from traced join work on work.id = traced.id
					where traced.kind = 'run' and traced.cause = 'self' and work.status = 'failed'
					group by 1 order by count(*) desc, 1 limit 5) as each), '[]'),
			'neverRan', coalesce((select jsonb_agg(jsonb_build_object('reason', reason, 'count', count) order by count desc, reason)
				from (select left(coalesce(wake.blocked_reason, 'no reason'), 160) as reason, count(*)
					from public.qorpera_wake_occurrences as wake
					where wake.profile_id = p_profile_id and wake.wake_kind = 'routine' and wake.run_id is null
						and wake.status = 'cancelled' and wake.created_at >= p_from and wake.created_at < p_to
					group by 1 order by count(*) desc, 1 limit 5) as each), '[]')),
		'liveOrders', (select count(*) from public.qorpera_orders as placed
			where placed.profile_id = p_profile_id and placed.live and placed.state not in ('failed', 'cancelled')
				and placed.ordered_at >= p_from and placed.ordered_at < p_to))
	into v;
	return v;
end
$$;

do $$
declare v_function regprocedure;
begin
	foreach v_function in array array['public.qorpera_surface_session_set_off_by(uuid)',
		'public.qorpera_agent_hired_by_run(uuid,uuid)', 'public.qorpera_run_set_off_by(uuid)',
		'public.qorpera_company_self_building(uuid,timestamptz,timestamptz)']::regprocedure[] loop
		execute format('revoke all on function %s from public, anon, authenticated, service_role', v_function);
	end loop;
end $$;
grant execute on function public.qorpera_company_self_building(uuid, timestamptz, timestamptz) to service_role;
