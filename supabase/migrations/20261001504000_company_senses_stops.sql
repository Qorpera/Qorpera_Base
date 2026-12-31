set local lock_timeout = '3s';

create function public.qorpera_run_is_internal(p_run_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_wake_occurrences as wake where wake.run_id = p_run_id
		and wake.source_kind in ('surface-session', 'worker-dispatch') and (public.qorpera_run_surface_session(p_run_id)).is_internal)
$$;
revoke all on function public.qorpera_run_is_internal(uuid) from public, anon, authenticated, service_role;

create function public.qorpera_company_stops(p_profile_id uuid, p_cofounder_staff_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
	v_now constant timestamptz := statement_timestamp();
	v_week constant timestamptz := v_now - interval '7 days';
	v_seen timestamptz;
	v_answer jsonb;
	v_list text;
begin
	select run.created_at into v_seen
	from public.qorpera_execution_runs as run
	join public.qorpera_runner_jobs as job on job.id = run.job_id and job.status = 'completed'
	join public.qorpera_wake_occurrences as wake on wake.run_id = run.id and wake.wake_kind = 'routine'
	where run.profile_id = p_profile_id and run.staff_agent_id = p_cofounder_staff_id and run.created_at > v_week
		and not exists (select 1 from public.qorpera_wake_occurrences as work where work.run_id = run.id
			and work.source_kind = 'worker-dispatch')
	order by run.created_at desc limit 1;

	with work as materialized (
		select run.id, run.created_at, run.created_at > v_week as recent, job.status, job.last_error,
			coalesce(nullif(split_part(staff.folder_path, '/', 3), ''), left(staff.display_name, 60)) as agent
		from public.qorpera_execution_runs as run
		join public.qorpera_runner_jobs as job on job.id = run.job_id
		join public.qorpera_profile_staff as staff on staff.profile_id = run.profile_id and staff.staff_agent_id = run.staff_agent_id
		where run.profile_id = p_profile_id and run.audience_kind = 'company' and run.created_at > v_now - interval '14 days'
	), refused as (
		select work.agent, review.tool_name as tool, review.built_in as rule,
			count(*) filter (where work.recent) as count, count(*) filter (where not work.recent) as before,
			max(review.created_at) as last_at,
			(array_agg(review.id order by review.created_at desc, review.id))[1] as last_review
		from work
		join public.qorpera_action_reviews as review on review.run_id = work.id and review.decision = 'deny'
		where not public.qorpera_run_is_internal(work.id)
		group by work.agent, review.tool_name, review.built_in
	), failure as (
		select work.agent, work.recent, work.created_at, coalesce(
			substring(work.last_error from '\[code=([A-Z0-9_:]{1,120})\]'),
			case when not public.qorpera_run_log_narrow(work.id) then left(nullif(btrim(work.last_error), ''), 120) end,
			'no reason given') as why
		from work where work.status = 'failed' and not public.qorpera_run_is_internal(work.id)
	), failed as (
		select failure.agent, failure.why, count(*) filter (where failure.recent) as count,
			count(*) filter (where not failure.recent) as before, max(failure.created_at) as last_at
		from failure group by failure.agent, failure.why
	), dropped as (
		select work.agent, lost.kind, lost.settled_at as at, lost.run_id,
			case when lost.kind = 'coworker' then (
				select coalesce(nullif(split_part(sender.folder_path, '/', 3), ''), left(sender.display_name, 60))
				from public.qorpera_wake_occurrences as wake
				join public.qorpera_execution_runs as asked on asked.id = wake.parent_run_id
				join public.qorpera_profile_staff as sender on sender.profile_id = asked.profile_id
					and sender.staff_agent_id = asked.staff_agent_id
				where wake.run_id = lost.run_id) end as sender,
			case when lost.reason in ('tries_used', 'work_saved', 'outcome_unknown', 'too_old') then lost.reason
				else 'could_not_start' end as why
		from public.qorpera_lost_handoffs as lost
		join work on work.id = lost.run_id
		where lost.profile_id = p_profile_id and lost.state = 'closed'
			and lost.reason not in ('answered', 'resolved', 'a_person_decides', 'task_changed', 'task_gone')
			and lost.settled_at > coalesce(v_seen, v_week)
	), approval as (
		select review.id, review.created_at, review.tool_name,
			coalesce(nullif(split_part(staff.folder_path, '/', 3), ''), left(staff.display_name, 60)) as agent
		from public.qorpera_action_reviews as review
		join public.qorpera_shared_sessions as session on session.id = review.card_session_id and session.status = 'open'
			and session.audience_kind = 'company'
		join public.qorpera_company_rooms as room on room.session_id = review.card_session_id
			and room.bound_staff_agent_id = review.staff_agent_id and room.profile_id = review.profile_id
		join public.qorpera_profile_staff as staff on staff.profile_id = review.profile_id
			and staff.staff_agent_id = review.staff_agent_id
		where review.profile_id = p_profile_id and review.decision = 'ask' and review.answer is null
			and review.card_session_id is not null
	)
	select jsonb_build_object('days', 7,
		'refused', coalesce((select jsonb_agg(jsonb_build_object('agent', each.agent, 'tool', each.tool, 'rule', each.rule,
				'count', each.count, 'before', each.before, 'lastAt', each.last_at,
				'why', case when not public.qorpera_run_log_narrow(review.run_id) then left(review.reason, 240) end)
				order by each.count desc, each.before desc, each.agent, each.tool, each.rule)
			from (select * from refused order by count desc, before desc, agent, tool, rule limit 5) as each
			join public.qorpera_action_reviews as review on review.id = each.last_review), '[]'::jsonb),
		'failed', coalesce((select jsonb_agg(jsonb_build_object('agent', each.agent, 'why', each.why, 'count', each.count,
				'before', each.before, 'lastAt', each.last_at) order by each.count desc, each.before desc, each.agent, each.why)
			from (select * from failed order by count desc, before desc, agent, why limit 5) as each), '[]'::jsonb),
		'dropped', coalesce((select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('agent', each.agent, 'kind', each.kind,
				'from', each.sender, 'why', each.why, 'at', each.at)) order by each.at desc, each.run_id)
			from (select * from dropped order by at desc, run_id limit 8) as each), '[]'::jsonb),
		'approvals', jsonb_build_object('count', (select count(*) from approval),
			'oldest', coalesce((select jsonb_agg(jsonb_build_object('agent', each.agent, 'tool', each.tool_name,
					'askedAt', each.created_at) order by each.created_at, each.id)
				from (select * from approval order by created_at, id limit 3) as each), '[]'::jsonb)),
		'truncated', (select count(*) > 5 from refused) or (select count(*) > 5 from failed) or (select count(*) > 8 from dropped))
	into v_answer;

	while octet_length(v_answer::text) > 3072 loop
		select list into v_list from unnest(array['refused', 'failed', 'dropped']) with ordinality as each(list, at)
		where jsonb_array_length(v_answer -> list) > 0
		order by octet_length((v_answer -> list)::text) desc, at limit 1;
		exit when not found;
		v_answer := jsonb_set(v_answer, array[v_list], (v_answer -> v_list) - -1) || jsonb_build_object('truncated', true);
	end loop;
	return v_answer;
end $$;
revoke all on function public.qorpera_company_stops(uuid, uuid) from public, anon, authenticated, service_role;
comment on function public.qorpera_company_stops(uuid, uuid) is
	'20261001504000: what stopped a company''s work in the last 7 days, each with its count in the 7 days before: refused '
	'actions, failed runs, dropped work (closed in qorpera_lost_handoffs since the Co-Founder''s last completed routine run) '
	'and approval cards nobody answered. Company conversations only, never the platform''s own sessions, such as a stranger''s; a run that read files only some agents may read shows '
	'no words of its own. At most 3,072 bytes.';

do $patch$
declare
	v_function constant regprocedure := 'public.qorpera_describe_company_senses(jsonb)'::regprocedure;
	v_definition text := pg_get_functiondef(v_function);
	v_edit record;
begin
	if position('20261001504000' in v_definition) > 0 then
		raise exception '20261001504000 is already in %', v_function; end if;
	for v_edit in select * from (values
		('v_active integer; v_answer jsonb;', 'v_active integer; v_answer jsonb; v_stops jsonb;'),
		(E'\tend loop;\n\treturn v_answer;\nend', $new$	end loop;
	begin
		v_stops := public.qorpera_company_stops(v_run.profile_id, v_run.staff_agent_id);
	exception when others then
		-- WHY: the Co-Founder must still get its other facts when these cannot be read.
		raise warning '20261001504000: the stops of company % were not read: %', v_run.profile_id, sqlerrm;
	end;
	return v_answer || jsonb_build_object('stops', v_stops);
end$new$)) as edit(old, new) loop
		if (length(v_definition) - length(replace(v_definition, v_edit.old, ''))) / length(v_edit.old) <> 1 then
			raise exception '20261001504000 anchor differs in %: %', v_function, left(v_edit.old, 80); end if;
		v_definition := replace(v_definition, v_edit.old, v_edit.new);
	end loop;
	execute v_definition;
end $patch$;

comment on function public.qorpera_describe_company_senses(jsonb) is
	'The plain facts the Co-Founder''s company run writes the company''s reading from (QorperaOS/vision/reading.md): '
	'agents with their work, routines and waiting wakes, the team''s changes, unanswered cards, members'' logins '
	'(20260930765000), the views the company is owed now (apps/products, apps/money) with whether each app is made '
	'(20260930773000), at most 8,192 bytes, the agents cut last; and beside them stops, what stopped the company''s work '
	'(qorpera_company_stops, 20261001504000), at most 3,072 bytes or null. The Co-Founder''s run only.';
