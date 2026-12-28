do $$
begin
	if to_regclass('public.qorpera_swarm_lessons') is not null then
		raise exception '20260930984000 is already applied';
	end if;
	if to_regclass('public.qorpera_run_telemetry_summary') is null
		or to_regclass('public.qorpera_missions') is null
		or to_regprocedure('public.qorpera_discard_surface_session(uuid,text,text)') is null
		or to_regprocedure('public.qorpera_discard_surface_change(uuid,text,text)') is null
		or to_regprocedure('public.qorpera_native_surface_request_verification_handback(uuid,uuid,text,text,uuid)') is null
		or to_regprocedure('public.qorpera_native_surface_read_session_turn(uuid,uuid,uuid)') is null then
		raise exception '20260930984000 requires Phase 1-3 swarm migrations';
	end if;
end $$;

set local lock_timeout = '3s';

create function pg_temp.sp4_patch(p_fn regprocedure, p_pairs text[])
returns void
language plpgsql as $$
declare
	v_def text := pg_get_functiondef(p_fn);
	v_idx integer := 1;
	v_old text;
	v_new text;
	v_hits integer;
begin
	while v_idx < coalesce(array_length(p_pairs, 1), 0) loop
		v_old := p_pairs[v_idx];
		v_new := p_pairs[v_idx + 1];
		v_hits := (length(v_def) - length(replace(v_def, v_old, ''))) / nullif(length(v_old), 0);
		if coalesce(v_hits, 0) <> 1 then
			raise exception '20260930984000: anchor matched % time(s) in %: %', coalesce(v_hits, 0), p_fn, left(v_old, 120);
		end if;
		v_def := replace(v_def, v_old, v_new);
		v_idx := v_idx + 2;
	end loop;
	execute v_def;
end $$;

create table public.qorpera_swarm_lessons (
	id uuid primary key default gen_random_uuid(),
	profile_id uuid not null references public.qorpera_profiles(id) on delete cascade,
	surface_id uuid references public.qorpera_surfaces(id) on delete cascade,
	source_kind text not null
		check (source_kind in ('discard', 'verification_failure', 'mission_ship', 'escalation', 'manual')),
	category text check (category is null or char_length(category) <= 64),
	lesson text not null check (char_length(btrim(lesson)) between 1 and 600),
	fingerprint text not null check (char_length(fingerprint) between 1 and 64),
	hits integer not null default 1 check (hits >= 1),
	active boolean not null default true,
	created_at timestamptz not null default clock_timestamp(),
	updated_at timestamptz not null default clock_timestamp(),
	unique nulls not distinct (profile_id, surface_id, fingerprint)
);
alter table public.qorpera_swarm_lessons enable row level security;
revoke all on public.qorpera_swarm_lessons from public, anon, authenticated, service_role, qorpera_secret_broker;

create index qorpera_swarm_lessons_surface_idx
	on public.qorpera_swarm_lessons(profile_id, surface_id, active, hits desc, updated_at desc);

create function public.qorpera_record_swarm_lesson(
	p_profile_id uuid,
	p_surface_id uuid,
	p_source_kind text,
	p_category text,
	p_lesson text
)
returns uuid
language plpgsql security definer set search_path = '' as $$
declare
	v_clean text := left(btrim(regexp_replace(coalesce(p_lesson, ''), '\s+', ' ', 'g')), 600);
	v_category text := nullif(left(lower(btrim(coalesce(p_category, ''))), 64), '');
	v_fp text;
	v_id uuid;
begin
	if p_profile_id is null or char_length(v_clean) < 1 then
		return null;
	end if;
	v_fp := md5(lower(v_clean));
	insert into public.qorpera_swarm_lessons(
		profile_id, surface_id, source_kind, category, lesson, fingerprint
	)
	values (
		p_profile_id, p_surface_id, p_source_kind, v_category, v_clean, v_fp
	)
	on conflict (profile_id, surface_id, fingerprint) do update
		set
			hits = public.qorpera_swarm_lessons.hits + 1,
			category = coalesce(excluded.category, public.qorpera_swarm_lessons.category),
			updated_at = clock_timestamp()
	where public.qorpera_swarm_lessons.active
	returning id into v_id;
	return v_id;
end $$;
revoke all on function public.qorpera_record_swarm_lesson(uuid, uuid, text, text, text)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create function public.qorpera_surface_active_lessons_json(
	p_profile_id uuid,
	p_surface_id uuid
)
returns jsonb
language sql stable security definer set search_path = '' as $$
	select coalesce(jsonb_agg(l.lesson order by l.hits desc, l.updated_at desc), '[]'::jsonb)
	from (
		select lesson, hits, updated_at
		from public.qorpera_swarm_lessons
		where profile_id = p_profile_id
			and active = true
			and (surface_id = p_surface_id or surface_id is null)
		order by hits desc, updated_at desc
		limit 12
	) l
$$;
revoke all on function public.qorpera_surface_active_lessons_json(uuid, uuid)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

select pg_temp.sp4_patch(
	'public.qorpera_discard_surface_session(uuid,text,text)'::regprocedure,
	array[
$old$	if coalesce(cardinality(v_discarded_ids), 0) > 0 then
		perform public.qorpera_surface_enqueue_standalone_dependents(v_session.surface_id, v_discarded_ids);
	end if;

	return public.qorpera_surface_session_json(v_session);$old$,
$new$	if coalesce(cardinality(v_discarded_ids), 0) > 0 then
		perform public.qorpera_surface_enqueue_standalone_dependents(v_session.surface_id, v_discarded_ids);
	end if;

	if v_reason is not null or v_category is not null then
		perform public.qorpera_record_swarm_lesson(
			v_session.profile_id,
			v_session.surface_id,
			'discard',
			v_category,
			coalesce(v_reason, 'Avoid repeating discarded track pattern (' || v_category || ')')
		);
	end if;

	return public.qorpera_surface_session_json(v_session);$new$
	]
);

select pg_temp.sp4_patch(
	'public.qorpera_discard_surface_change(uuid,text,text)'::regprocedure,
	array[
$old$	v_session := public.qorpera_evaluate_surface_session_lifecycle(v_change.session_id);
	if not coalesce(v_was_discarded, false) and v_session.state = 'discarded' then
		perform public.qorpera_surface_archive_locked_coding_workers(v_locked_worker_ids, 'surface_discarded');
		perform public.qorpera_surface_enqueue_session_cleanup(v_session.id, auth.uid());
	end if;
	return public.qorpera_surface_session_json(v_session);$old$,
$new$	if v_discarded_count > 0 and (v_reason is not null or v_category is not null) then
		perform public.qorpera_record_swarm_lesson(
			v_change.profile_id,
			v_change.surface_id,
			'discard',
			v_category,
			coalesce(v_reason, 'Avoid repeating discarded change (' || v_category || ')')
		);
	end if;

	v_session := public.qorpera_evaluate_surface_session_lifecycle(v_change.session_id);
	if not coalesce(v_was_discarded, false) and v_session.state = 'discarded' then
		perform public.qorpera_surface_archive_locked_coding_workers(v_locked_worker_ids, 'surface_discarded');
		perform public.qorpera_surface_enqueue_session_cleanup(v_session.id, auth.uid());
	end if;
	return public.qorpera_surface_session_json(v_session);$new$
	]
);

select pg_temp.sp4_patch(
	'public.qorpera_native_surface_request_verification_handback(uuid,uuid,text,text,uuid)'::regprocedure,
	array[
$old$	return jsonb_build_object(
		'schema', 'qorpera.surface-verification-handback/v1',
		'handbackId', v_handback_id,
		'state', 'queued',
		'fixNumber', v_fix,
		'maxAttempts', 3
	);$old$,
$new$	if v_fix >= 2 then
		perform public.qorpera_record_swarm_lesson(
			v_session.profile_id,
			v_session.surface_id,
			'verification_failure',
			v_kind,
			left(v_feedback, 500)
		);
	end if;

	return jsonb_build_object(
		'schema', 'qorpera.surface-verification-handback/v1',
		'handbackId', v_handback_id,
		'state', 'queued',
		'fixNumber', v_fix,
		'maxAttempts', 3
	);$new$
	]
);

select pg_temp.sp4_patch(
	'public.qorpera_native_surface_read_session_turn(uuid,uuid,uuid)'::regprocedure,
	array[
$old$		'siblingSessions', public.qorpera_surface_active_siblings_json(v_session.surface_id, v_session.id, v_session.claimed_paths),$old$,
$new$		'siblingSessions', public.qorpera_surface_active_siblings_json(v_session.surface_id, v_session.id, v_session.claimed_paths),
		'surfaceLessons', public.qorpera_surface_active_lessons_json(v_session.profile_id, v_session.surface_id),$new$
	]
);

select pg_temp.sp4_patch(
	'public.qorpera_discard_surface_option_group(uuid,text,text,text)'::regprocedure,
	array[
$old$		if v_category is not null or v_reason is not null then$old$,
$new$		if v_category is not null or v_reason is not null then
			perform public.qorpera_record_swarm_lesson(v_session.profile_id, v_session.surface_id, 'discard', v_category,
				coalesce(v_reason, 'Options discarded for ' || replace(v_category, '_', ' ') || '.'));$new$
	]
);

select pg_temp.sp4_patch(
	'public.qorpera_discard_exploration(uuid,text,text)'::regprocedure,
	array[
$old$	if coalesce(cardinality(v_discarded_ids), 0) > 0 then
		perform public.qorpera_surface_enqueue_standalone_dependents(v_exploration.surface_id, v_discarded_ids);
	end if;$old$,
$new$	if coalesce(cardinality(v_discarded_ids), 0) > 0 then
		perform public.qorpera_surface_enqueue_standalone_dependents(v_exploration.surface_id, v_discarded_ids);
	end if;
	if v_category is not null or v_reason is not null then
		perform public.qorpera_record_swarm_lesson(v_exploration.profile_id, v_exploration.surface_id, 'discard', v_category,
			coalesce(v_reason, 'Exploration discarded for ' || replace(v_category, '_', ' ') || '.'));
	end if;$new$
	]
);

create function public.qorpera_mission_record_lessons()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
	v_item record;
begin
	for v_item in
		with candidates as (
			select distinct t.surface_id, n.ord, n.note ->> 'body' as body
			from jsonb_array_elements(new.board_notes) with ordinality as n(note, ord)
			join public.qorpera_swarm_tasks t on t.mission_id = new.id and t.status = 'completed'
			join public.qorpera_surfaces s on s.id = t.surface_id and s.profile_id = new.profile_id
			where n.note ->> 'topic' = 'lesson'
				and (n.note ->> 'surfaceSlug' = s.slug
					or (n.note ->> 'authorKind' = 'member' and n.note ->> 'surfaceSlug' is null))
				and (n.note ->> 'taskKey' is null or n.note ->> 'taskKey' = t.task_key)
		), ranked as (
			select surface_id, body, row_number() over (partition by surface_id order by ord desc) as position
			from candidates
		)
		select distinct surface_id, body from ranked where position <= 3 order by surface_id, body
	loop
		perform public.qorpera_record_swarm_lesson(new.profile_id, v_item.surface_id, 'mission_ship', 'lesson', v_item.body);
	end loop;
	return new;
end $$;
revoke all on function public.qorpera_mission_record_lessons()
	from public, anon, authenticated, service_role, qorpera_secret_broker;
create trigger qorpera_mission_record_lessons
	after update of status on public.qorpera_missions
	for each row when (new.status = 'completed' and old.status = 'shipping')
	execute function public.qorpera_mission_record_lessons();

create function public.qorpera_dismiss_swarm_lesson(p_lesson_id uuid)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
	v_lesson public.qorpera_swarm_lessons%rowtype;
begin
	select * into v_lesson from public.qorpera_swarm_lessons where id = p_lesson_id for update;
	if v_lesson.id is null then
		raise exception 'Swarm lesson not found' using errcode = 'P0002';
	end if;
	perform public.qorpera_assert_surface_member(v_lesson.profile_id, true);
	update public.qorpera_swarm_lessons
	set active = false, updated_at = clock_timestamp()
	where id = p_lesson_id;
	return jsonb_build_object('lessonId', p_lesson_id, 'active', false);
end $$;
revoke all on function public.qorpera_dismiss_swarm_lesson(uuid)
	from public, anon, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_dismiss_swarm_lesson(uuid) to authenticated;

create function public.qorpera_read_swarm_diagnostics(
	p_company_id uuid,
	p_days integer default 7
)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
	v_days integer := least(greatest(coalesce(p_days, 7), 1), 90);
	v_since timestamptz := clock_timestamp() - make_interval(days => v_days);
	v_total_runs integer := 0;
	v_succeeded_runs integer := 0;
	v_failed_runs integer := 0;
	v_subagent_runs integer := 0;
	v_max_depth integer := 0;
	v_total_cost numeric := 0;
	v_input_tokens bigint := 0;
	v_output_tokens bigint := 0;
	v_cached_tokens bigint := 0;
	v_resolved_changes integer := 0;
	v_discarded_changes integer := 0;
	v_active_coding integer := 0;
	v_active_missions integer := 0;
	v_ready_missions integer := 0;
	v_by_harness jsonb;
	v_by_surface jsonb;
	v_discard_categories jsonb;
	v_lessons jsonb;
	v_recent_runs jsonb;
begin
	perform public.qorpera_assert_surface_member(p_company_id, false);

	select
		count(*)::integer,
		count(*) filter (where outcome = 'succeeded')::integer,
		count(*) filter (where outcome = 'failed')::integer,
		count(*) filter (where subagent_calls > 0)::integer,
		coalesce(max(max_subagent_depth), 0)::integer,
		coalesce(sum(total_cost_usd), 0),
		coalesce(sum(input_tokens), 0)::bigint,
		coalesce(sum(output_tokens), 0)::bigint,
		coalesce(sum(cached_input_tokens), 0)::bigint
	into
		v_total_runs, v_succeeded_runs, v_failed_runs, v_subagent_runs, v_max_depth,
		v_total_cost, v_input_tokens, v_output_tokens, v_cached_tokens
	from public.qorpera_run_telemetry_summary
	where profile_id = p_company_id
		and created_at >= v_since;

	select
		count(*) filter (where status in ('merged', 'discarded', 'applied'))::integer,
		count(*) filter (where status = 'discarded')::integer
	into v_resolved_changes, v_discarded_changes
	from public.qorpera_surface_changes
	where profile_id = p_company_id
		and created_at >= v_since;

	select count(*)::integer into v_active_coding
	from public.qorpera_coding_sessions
	where profile_id = p_company_id
		and phase in ('queued', 'running');

	select
		count(*) filter (where status in ('planning', 'active', 'verifying', 'shipping'))::integer,
		count(*) filter (where status = 'ready')::integer
	into v_active_missions, v_ready_missions
	from public.qorpera_missions
	where profile_id = p_company_id;

	select coalesce(jsonb_agg(
		jsonb_build_object(
			'harness', h.harness,
			'runs', h.runs,
			'failedRuns', h.failed_runs,
			'costUsd', round(h.cost_usd::numeric, 4),
			'avgDurationMs', h.avg_duration_ms,
			'subagentCalls', h.subagent_calls
		) order by h.runs desc, h.harness asc
	), '[]'::jsonb) into v_by_harness
	from (
		select
			harness,
			count(*)::integer as runs,
			count(*) filter (where outcome = 'failed')::integer as failed_runs,
			coalesce(sum(total_cost_usd), 0) as cost_usd,
			coalesce(round(avg(duration_ms))::integer, 0) as avg_duration_ms,
			coalesce(sum(subagent_calls), 0)::integer as subagent_calls
		from public.qorpera_run_telemetry_summary
		where profile_id = p_company_id
			and created_at >= v_since
		group by harness
	) h;

	select coalesce(jsonb_agg(
		jsonb_build_object(
			'surfaceId', s.id,
			'surfaceSlug', s.slug,
			'surfaceTitle', s.title,
			'sessions', s.sessions,
			'failedSessions', s.failed_sessions,
			'resolvedChanges', s.resolved_changes,
			'discardedChanges', s.discarded_changes,
			'discardRatePct', case
				when s.resolved_changes > 0 then round((s.discarded_changes::numeric * 100.0) / s.resolved_changes::numeric, 1)
				else 0
			end
		) order by s.sessions desc, s.slug asc
	), '[]'::jsonb) into v_by_surface
	from (
		select
			sf.id,
			sf.slug,
			sf.title,
			(select count(*)::integer from public.qorpera_surface_sessions ss
				where ss.surface_id = sf.id and ss.created_at >= v_since) as sessions,
			(select count(*)::integer from public.qorpera_surface_sessions ss
				where ss.surface_id = sf.id and ss.created_at >= v_since and ss.state = 'failed') as failed_sessions,
			(select count(*)::integer from public.qorpera_surface_changes ch
				where ch.surface_id = sf.id and ch.created_at >= v_since and ch.status in ('merged', 'discarded', 'applied')) as resolved_changes,
			(select count(*)::integer from public.qorpera_surface_changes ch
				where ch.surface_id = sf.id and ch.created_at >= v_since and ch.status = 'discarded') as discarded_changes
		from public.qorpera_surfaces sf
		where sf.profile_id = p_company_id
			and sf.status = 'active'
	) s
	where s.sessions > 0 or s.resolved_changes > 0;

	select coalesce(jsonb_agg(
		jsonb_build_object('category', c.category, 'count', c.cnt)
		order by c.cnt desc, c.category asc
	), '[]'::jsonb) into v_discard_categories
	from (
		select coalesce(discard_category, 'unspecified') as category, count(*)::integer as cnt
		from public.qorpera_surface_changes
		where profile_id = p_company_id
			and status = 'discarded'
			and created_at >= v_since
		group by coalesce(discard_category, 'unspecified')
	) c;

	select coalesce(jsonb_agg(
		jsonb_build_object(
			'id', l.id,
			'surfaceSlug', sf.slug,
			'surfaceTitle', sf.title,
			'sourceKind', l.source_kind,
			'category', l.category,
			'lesson', l.lesson,
			'hits', l.hits,
			'updatedAt', l.updated_at
		) order by l.hits desc, l.updated_at desc
	), '[]'::jsonb) into v_lessons
	from (
		select *
		from public.qorpera_swarm_lessons
		where profile_id = p_company_id
			and active = true
		order by hits desc, updated_at desc
		limit 20
	) l
	left join public.qorpera_surfaces sf on sf.id = l.surface_id;

	select coalesce(jsonb_agg(
		jsonb_build_object(
			'runId', r.run_id,
			'harness', r.harness,
			'model', r.model,
			'runKind', r.run_kind,
			'outcome', r.outcome,
			'durationMs', r.duration_ms,
			'inputTokens', r.input_tokens,
			'outputTokens', r.output_tokens,
			'cachedInputTokens', r.cached_input_tokens,
			'reasoningTokens', r.reasoning_output_tokens,
			'costUsd', round(coalesce(r.total_cost_usd, 0)::numeric, 6),
			'toolCalls', r.tool_calls,
			'subagentCalls', r.subagent_calls,
			'maxSubagentDepth', r.max_subagent_depth,
			'errorCode', r.error_code,
			'stepHighlights', r.step_highlights,
			'createdAt', r.created_at
		) order by r.created_at desc
	), '[]'::jsonb) into v_recent_runs
	from (
		select *
		from public.qorpera_run_telemetry_summary
		where profile_id = p_company_id
			and created_at >= v_since
		order by created_at desc
		limit 25
	) r;

	return jsonb_build_object(
		'schema', 'qorpera.swarm-diagnostics/v1',
		'companyId', p_company_id,
		'windowDays', v_days,
		'generatedAt', clock_timestamp(),
		'summary', jsonb_build_object(
			'totalRuns', v_total_runs,
			'succeededRuns', v_succeeded_runs,
			'failedRuns', v_failed_runs,
			'failureRatePct', case
				when v_total_runs > 0 then round((v_failed_runs::numeric * 100.0) / v_total_runs::numeric, 1)
				else 0
			end,
			'totalCostUsd', round(v_total_cost::numeric, 4),
			'totalInputTokens', v_input_tokens,
			'totalOutputTokens', v_output_tokens,
			'totalCachedInputTokens', v_cached_tokens,
			'subagentRuns', v_subagent_runs,
			'subagentAdoptionPct', case
				when v_total_runs > 0 then round((v_subagent_runs::numeric * 100.0) / v_total_runs::numeric, 1)
				else 0
			end,
			'maxSubagentDepth', v_max_depth,
			'totalResolvedChanges', v_resolved_changes,
			'discardedChanges', v_discarded_changes,
			'discardRatePct', case
				when v_resolved_changes > 0 then round((v_discarded_changes::numeric * 100.0) / v_resolved_changes::numeric, 1)
				else 0
			end,
			'activeCodingSessions', v_active_coding,
			'activeMissions', v_active_missions,
			'readyMissions', v_ready_missions
		),
		'byHarness', v_by_harness,
		'bySurface', v_by_surface,
		'discardCategories', v_discard_categories,
		'lessons', v_lessons,
		'recentRuns', v_recent_runs
	);
end $$;
revoke all on function public.qorpera_read_swarm_diagnostics(uuid, integer)
	from public, anon, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_read_swarm_diagnostics(uuid, integer) to authenticated;
