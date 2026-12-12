do $$ begin
	if to_regclass('public.qorpera_run_telemetry_summary') is not null then
		raise exception '20260930981000_swarm_phase1_closed_loop_and_telemetry is already applied';
	end if;
	if to_regprocedure('public.qorpera_get_my_claude_parallel_cap()') is null
		or to_regprocedure('public.qorpera_service_start_surface_session(uuid,uuid,text,text,text,text,integer,text,text[],text)') is null
		or to_regprocedure('public.qorpera_native_surface_start_session(uuid,uuid,text,text,text,text,integer,text,text[],text)') is null
		or to_regprocedure('public.qorpera_native_surface_steer_session(uuid,uuid,text,text,uuid)') is null
		or to_regprocedure('public.qorpera_reply_surface_session(uuid,text,boolean,uuid)') is null
		or not exists (select 1 from pg_attribute where attrelid = 'public.qorpera_surface_sessions'::regclass
			and attname = 'closed_for_repository_switch' and not attisdropped)
		or to_regprocedure('public.qorpera_review_surface_session(uuid,text,uuid,jsonb)') is null
		or to_regprocedure('public.qorpera_surface_complete_session_turn(uuid,text,text,jsonb,text[],text,uuid)') is null
		or to_regprocedure('public.qorpera_surface_emit_cofounder_escalation(uuid,text,text,jsonb)') is null
		or to_regprocedure('public.qorpera_pin_wake_occurrence()') is null
		or to_regprocedure('public.qorpera_surface_build_handbacks_deliver(timestamptz)') is null
		or to_regprocedure('public.qorpera_surface_build_fix_take(public.qorpera_surface_sessions,uuid,integer)') is null
		or to_regprocedure('public.qorpera_discard_surface_session(uuid)') is null
		or to_regprocedure('public.qorpera_discard_surface_change(uuid)') is null
		or to_regprocedure('public.qorpera_discard_exploration(uuid)') is null
		or to_regprocedure('public.qorpera_discard_surface_option_group(uuid,text)') is null
		or to_regprocedure('public.qorpera_record_runtime_observation(uuid,jsonb)') is null
		or to_regprocedure('public.qorpera_native_tool_locked_run(jsonb)') is null then
		raise exception '20260930981000 requires 20260930972000, 20260930980000 and prior surface/coding/observability migrations';
	end if;
end $$;

create temp table sp1_before as
select p.oid, (to_jsonb(p) - 'prosrc') as fields
from pg_proc as p
where p.oid = any(array[
	'public.qorpera_surface_emit_cofounder_escalation(uuid,text,text,jsonb)'::regprocedure,
	'public.qorpera_pin_wake_occurrence()'::regprocedure,
	'public.qorpera_surface_complete_session_turn(uuid,text,text,jsonb,text[],text,uuid)'::regprocedure,
	'public.qorpera_surface_session_json(public.qorpera_surface_sessions)'::regprocedure,
	'public.qorpera_native_surface_read_session_turn(uuid,uuid,uuid)'::regprocedure,
	'public.qorpera_surface_build_handbacks_deliver(timestamptz)'::regprocedure,
	'public.qorpera_surface_enqueue_session_run(uuid,uuid)'::regprocedure,
	'public.qorpera_surface_build_fix_take(public.qorpera_surface_sessions,uuid,integer)'::regprocedure,
	'public.qorpera_record_runtime_observation(uuid,jsonb)'::regprocedure
]);

create function pg_temp.sp1_apply(p_def text, p_label text, p_pairs text[])
returns text language plpgsql as $$
declare
	v_def text := p_def;
	v_found integer;
begin
	for i in 1..cardinality(p_pairs) / 2 loop
		v_found := (length(v_def) - length(replace(v_def, p_pairs[2 * i - 1], ''))) / length(p_pairs[2 * i - 1]);
		if v_found <> 1 then
			raise exception '20260930981000 anchor found % time(s) in %, expected 1: %',
				v_found, p_label, left(p_pairs[2 * i - 1], 120);
		end if;
		v_def := replace(v_def, p_pairs[2 * i - 1], p_pairs[2 * i]);
	end loop;
	return v_def;
end $$;

create function pg_temp.sp1_patch(p_target regprocedure, p_pairs text[])
returns void language plpgsql as $$
begin
	execute pg_temp.sp1_apply(pg_get_functiondef(p_target), p_target::text, p_pairs);
end $$;

alter table public.qorpera_surface_sessions
	add column callback_agent_id uuid,
	add column mission_id uuid,
	add column parent_run_id uuid references public.qorpera_execution_runs(id) on delete set null,
	add column notify_on_ready boolean not null default false,
	add column review_policy text not null default 'none'
		check (review_policy in ('none', 'checks_only', 'critic')),
	add column pending_steer boolean not null default false,
	add column verification_request_id uuid,
	add column verification_passed boolean not null default false,
	add column discard_category text
		check (discard_category is null or discard_category in ('wrong_direction', 'visual_quality', 'broken_build', 'conflict', 'superseded', 'other')),
	add column discard_reason text
		check (discard_reason is null or char_length(discard_reason) <= 1000),
	add constraint qorpera_surface_sessions_callback_agent_fkey
		foreign key (profile_id, callback_agent_id)
		references public.qorpera_profile_staff(profile_id, staff_agent_id)
		on delete set null (callback_agent_id);

create index qorpera_surface_sessions_mission_idx
	on public.qorpera_surface_sessions(mission_id, created_at desc)
	where mission_id is not null;

alter table public.qorpera_surface_changes
	add column discard_category text
		check (discard_category is null or discard_category in ('wrong_direction', 'visual_quality', 'broken_build', 'conflict', 'superseded', 'other')),
	add column discard_reason text
		check (discard_reason is null or char_length(discard_reason) <= 1000);

alter table public.qorpera_surface_explorations
	add column discard_category text
		check (discard_category is null or discard_category in ('wrong_direction', 'visual_quality', 'broken_build', 'conflict', 'superseded', 'other')),
	add column discard_reason text
		check (discard_reason is null or char_length(discard_reason) <= 1000);

alter table public.qorpera_surface_escalations
	add column target_agent_id uuid,
	add constraint qorpera_surface_escalations_target_agent_fkey
		foreign key (profile_id, target_agent_id)
		references public.qorpera_profile_staff(profile_id, staff_agent_id)
		on delete set null (target_agent_id),
	drop constraint qorpera_surface_escalations_reason_check,
	add constraint qorpera_surface_escalations_reason_check
		check (reason in ('needs_input', 'failed', 'conflict', 'verified_ready', 'verification_requested', 'verification_failed', 'exploration_complete'));

-- WHY: Gate new completion/verification wake reasons on active runtime bundle support so older runners never reject an unknown escalation reason.
create function public.qorpera_surface_completion_wake_ready()
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (
		select 1
		from public.qorpera_active_runtime_bundle active
		join public.qorpera_runtime_bundles bundle on bundle.id = active.runtime_bundle_id
		where active.singleton
			and bundle.manifest -> 'implementation' ? 'packages/runtime/src/cloud-surface-completion-wake.ts'
	)
$$;
revoke all on function public.qorpera_surface_completion_wake_ready()
	from public, anon, authenticated, service_role, qorpera_secret_broker;

select pg_temp.sp1_patch(
	'public.qorpera_surface_emit_cofounder_escalation(uuid,text,text,jsonb)'::regprocedure,
	array[
$old$	v_cofounder public.qorpera_company_cofounders%rowtype;
	v_esc public.qorpera_surface_escalations%rowtype;$old$,
$new$	v_cofounder public.qorpera_company_cofounders%rowtype;
	v_target_agent_id uuid;
	v_esc public.qorpera_surface_escalations%rowtype;$new$,
$old$	if p_reason not in ('needs_input', 'failed', 'conflict') then
		return null;
	end if;
	if not public.qorpera_surface_escalation_ready() then
		return null;
	end if;$old$,
$new$	if p_reason not in ('needs_input', 'failed', 'conflict', 'verified_ready', 'verification_requested', 'verification_failed', 'exploration_complete') then
		return null;
	end if;
	if p_reason in ('verified_ready', 'verification_requested', 'verification_failed', 'exploration_complete') then
		if not public.qorpera_surface_completion_wake_ready() then
			return null;
		end if;
	elsif not public.qorpera_surface_escalation_ready() then
		return null;
	end if;$new$,
$old$	insert into public.qorpera_surface_escalations(profile_id, surface_id, session_id, reason, summary, question)
	values (v_session.profile_id, v_surface.id, v_session.id, p_reason, v_text, p_question)
	returning * into v_esc;$old$,
$new$	v_target_agent_id := v_cofounder.staff_agent_id;
	if v_session.callback_agent_id is not null and exists (
		select 1 from public.qorpera_profile_staff sa
		where sa.staff_agent_id = v_session.callback_agent_id
			and sa.profile_id = v_session.profile_id
			and sa.employment_status = 'active'
	) then
		v_target_agent_id := v_session.callback_agent_id;
	end if;

	insert into public.qorpera_surface_escalations(profile_id, surface_id, session_id, target_agent_id, reason, summary, question)
	values (v_session.profile_id, v_surface.id, v_session.id, v_target_agent_id, p_reason, v_text, p_question)
	returning * into v_esc;$new$
	]
);

select pg_temp.sp1_patch(
	'public.qorpera_pin_wake_occurrence()'::regprocedure,
	array[
$old$			raise exception 'Wake surface escalation is unavailable' using errcode = '42501'; end if;
		new.staff_agent_id := v_surf_cofounder.staff_agent_id;$old$,
$new$			raise exception 'Wake surface escalation is unavailable' using errcode = '42501'; end if;
		new.staff_agent_id := coalesce(v_surf_esc.target_agent_id, v_surf_cofounder.staff_agent_id);$new$,
$old$			'memberInitiated', v_surf_member_initiated
		);
		v_surf_sponsor := public.qorpera_surface_resolve_sponsor(new.profile_id, new.requested_by_user_id);$old$,
$new$			'memberInitiated', v_surf_member_initiated
		) || case
			when v_surf_esc.reason in ('verified_ready', 'verification_requested', 'verification_failed', 'exploration_complete') then
				jsonb_strip_nulls(jsonb_build_object(
					'explorationId', v_surf_session.exploration_id,
					'missionId', v_surf_session.mission_id,
					'sessionIds', case
						when v_surf_esc.reason = 'exploration_complete' and v_surf_session.exploration_id is not null then
							coalesce((
								select jsonb_agg(s.id order by s.created_at asc, s.id asc)
								from public.qorpera_surface_sessions s
								where s.exploration_id = v_surf_session.exploration_id
							), '[]'::jsonb)
						else null
					end
				))
			else '{}'::jsonb
		end;
		v_surf_sponsor := public.qorpera_surface_resolve_sponsor(new.profile_id, new.requested_by_user_id);$new$
	]
);

create function public.qorpera_surface_checks_failure(p_session public.qorpera_surface_sessions)
returns text
language plpgsql stable security definer set search_path = '' as $$
declare
	v_preview public.qorpera_surface_previews%rowtype;
begin
	if p_session.review_policy = 'none' or p_session.is_internal then
		return null;
	end if;
	if p_session.checks_summary ->> 'status' in ('failed', 'pending', 'running')
		or exists (
			select 1 from jsonb_array_elements(case when jsonb_typeof(p_session.checks_summary -> 'commands') = 'array'
				then p_session.checks_summary -> 'commands' else '[]'::jsonb end) c
			where c ->> 'status' in ('failed', 'pending', 'running')
		) then
		return public.qorpera_surface_utf8_left(coalesce(
			nullif(btrim(p_session.checks_summary ->> 'summary'), ''),
			'Automated checks did not pass. Fix the failures and finish running the checks.'
		), 3800);
	end if;
	if exists (select 1 from public.qorpera_surface_changes where session_id = p_session.id and status = 'conflicted') then
		return 'Resolve conflicts in the staged changes before finishing.';
	end if;

	if exists (
		select 1 from public.qorpera_surface_changes
		where session_id = p_session.id and kind = 'git_range' and status = 'staged'
	) and (p_session.checks_summary ->> 'status' is distinct from 'passed'
		or (nullif(btrim(p_session.checks_summary ->> 'summary'), '') is null
			and not coalesce(p_session.checks_summary -> 'commands' @> '[{"status":"passed"}]'::jsonb, false))) then
		return 'Verify the staged code and use coding_report_progress to report checksSummary with the result and the commands or a summary of what you checked before finishing.';
	end if;

	select * into v_preview
	from public.qorpera_surface_previews p
	where p.surface_id = p_session.surface_id and p.updated_at >= (
		select coalesce(max(m.created_at), p_session.created_at) from public.qorpera_surface_session_messages m
		where m.session_id = p_session.id and m.author_kind in ('member', 'agent', 'system')
	) and (p.exploration_session_id = p_session.id or exists (
		select 1 from public.qorpera_surface_changes ch
		where ch.session_id = p_session.id and ch.status = 'staged' and ch.id = any(p.selected_change_ids)
			and ch.created_at <= p.updated_at
	))
	order by p.updated_at desc, p.id desc limit 1;
	if v_preview.status in ('failed', 'conflicted') then
		return public.qorpera_surface_utf8_left('Fix the preview before finishing. ' || coalesce(v_preview.error_detail, ''), 3800);
	end if;
	return null;
end $$;
revoke all on function public.qorpera_surface_checks_failure(public.qorpera_surface_sessions)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create function public.qorpera_surface_resolve_wake()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	update public.qorpera_wake_occurrences
	set status = 'cancelled', finished_at = clock_timestamp(), blocked_reason = 'Surface issue resolved'
	where id = new.wake_id and status = 'queued' and source_kind = 'surface-escalation' and source_id = new.id;
	return new;
end $$;
revoke all on function public.qorpera_surface_resolve_wake() from public, anon, authenticated, service_role, qorpera_secret_broker;
create trigger qorpera_surface_resolve_wake after update of resolved_at on public.qorpera_surface_escalations
	for each row when (old.resolved_at is null and new.resolved_at is not null and new.wake_id is not null)
	execute function public.qorpera_surface_resolve_wake();

create function public.qorpera_surface_review_ended()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
	v_session_id uuid;
begin
	update public.qorpera_surface_sessions s
	set state = 'failed', current_activity = null, updated_at = clock_timestamp()
	from public.qorpera_surface_escalations e
	where e.id = new.source_id and e.wake_id = new.id and e.resolved_at is null
		and s.id = e.session_id and s.verification_request_id = e.id and s.state = 'needs_input'
	returning s.id into v_session_id;
	if found then
		insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body)
		values (new.profile_id, v_session_id, 'system', 'Review ended without a verdict. Retry the turn before shipping.');
		perform public.qorpera_surface_emit_cofounder_escalation(
			v_session_id, 'verification_failed', 'Review ended without a verdict. Retry the turn before shipping.', null
		);
	end if;
	return new;
end $$;
revoke all on function public.qorpera_surface_review_ended() from public, anon, authenticated, service_role, qorpera_secret_broker;
create trigger qorpera_surface_review_ended after update of status on public.qorpera_wake_occurrences
	for each row when (new.source_kind = 'surface-escalation' and new.payload ->> 'reason' = 'verification_requested'
		and old.status <> new.status and new.status in ('completed','failed','cancelled','requires_review'))
	execute function public.qorpera_surface_review_ended();

create function public.qorpera_surface_reset_verification()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	if old.state = 'queued' and new.state = 'running' and old.wake_id is null then
		new.pending_steer := false;
	end if;
	if new.state = 'queued' and new.review_policy <> 'none' then
		new.checks_summary := null;
		new.verification_passed := false;
	end if;
	if old.verification_request_id is not null and new.state <> 'needs_input' then
		update public.qorpera_surface_escalations set resolved_at = clock_timestamp()
		where id = old.verification_request_id and resolved_at is null;
		new.verification_request_id := null;
		new.current_activity := null;
	end if;
	return new;
end $$;
revoke all on function public.qorpera_surface_reset_verification()
	from public, anon, authenticated, service_role, qorpera_secret_broker;
create trigger qorpera_surface_reset_verification before update of state on public.qorpera_surface_sessions
	for each row when (old.state is distinct from new.state and (old.verification_request_id is not null or new.state in ('queued','running')))
	execute function public.qorpera_surface_reset_verification();

create function public.qorpera_surface_finish_verified_session(v_session public.qorpera_surface_sessions, p_reply_text text)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
	p_session_id uuid := v_session.id;
	v_surface public.qorpera_surfaces%rowtype;
	v_da_change_ids uuid[] := '{}'::uuid[];
	v_da_needs_worker boolean := false;
	v_da_last_sha text;
	v_da_merged_count integer := 0;
	v_da_rev_title text;
	v_da_next_seq integer;
	v_da_now timestamptz;
begin
	if v_session.review_policy <> 'none' then
		update public.qorpera_surface_sessions set verification_passed = true where id = p_session_id returning * into v_session;
	end if;
	if v_session.state = 'ready' and v_session.mission_id is null then
		raise exception 'Direct apply block missing';
	end if;

	if v_session.notify_on_ready then
		if v_session.exploration_id is not null then
			perform 1 from public.qorpera_surface_explorations where id = v_session.exploration_id for update;
			if not exists (
				select 1 from public.qorpera_surface_sessions sib
				where sib.exploration_id = v_session.exploration_id
					and (sib.state in ('queued', 'running', 'reconciling', 'reconciling_running') or sib.verification_request_id is not null)
			) and not exists (
				select 1 from public.qorpera_surface_escalations e
				join public.qorpera_surface_sessions sib on sib.id = e.session_id
				where sib.exploration_id = v_session.exploration_id
					and e.reason = 'exploration_complete'
					and e.resolved_at is null
			) then
				perform public.qorpera_surface_emit_cofounder_escalation(
					v_session.id, 'exploration_complete',
					'All exploration variants finished for ' || v_session.title || '.', null
				);
			end if;
		else
			perform public.qorpera_surface_emit_cofounder_escalation(
				v_session.id, 'verified_ready',
				coalesce(nullif(btrim(p_reply_text), ''), 'Surface session "' || v_session.title || '" is ready for review.'), null
			);
		end if;
	end if;

	return public.qorpera_surface_session_json(v_session);
end $$;
revoke all on function public.qorpera_surface_finish_verified_session(public.qorpera_surface_sessions, text)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

do $$
declare
	v_target regprocedure := 'public.qorpera_surface_complete_session_turn(uuid,text,text,jsonb,text[],text,uuid)'::regprocedure;
	v_def text := pg_get_functiondef(v_target);
	v_start text := $anchor$	if v_next_state = 'ready' and not coalesce(v_session.is_internal, false) and p_question is null then$anchor$;
	v_end text := $anchor$	if v_next_state in ('needs_input', 'failed') and not coalesce(v_session.is_internal, false) then$anchor$;
	v_direct text := split_part(split_part(v_def, v_start, 2), v_end, 1);
begin
	if strpos(v_direct, 'public.qorpera_surface_is_direct_apply(') = 0 or right(rtrim(v_direct, E'\n\t '), 7) <> 'end if;' then
		raise exception '20260930981000 direct apply block changed';
	end if;
	perform pg_temp.sp1_patch(
		'public.qorpera_surface_finish_verified_session(public.qorpera_surface_sessions,text)'::regprocedure,
		array[$anchor$		raise exception 'Direct apply block missing';
	end if;$anchor$, btrim(v_direct, E'\n')]
	);
	perform pg_temp.sp1_patch(v_target, array[
		$old$	v_surface public.qorpera_surfaces%rowtype;
	v_da_change_ids uuid[] := '{}'::uuid[];
	v_da_needs_worker boolean := false;
	v_da_last_sha text;
	v_da_merged_count integer := 0;
	v_da_rev_title text;
	v_da_next_seq integer;
	v_da_now timestamptz;$old$,
		$new$	v_failure text;
	v_request_id uuid;$new$,
		v_start || v_direct || v_end,
$new$	if v_session.pending_steer and not v_session.is_internal then
		update public.qorpera_surface_sessions
		set state = 'queued', pending_steer = false, question = null, closed_at = null,
			wake_id = case when worker_id is not null then null else wake_id end,
			retry_count = 0, updated_at = clock_timestamp()
		where id = v_session.id returning * into v_session;
		return public.qorpera_surface_session_json(v_session);
	end if;

	if v_session.state in ('ready', 'completed') and not v_session.is_internal and p_question is null then
		v_failure := public.qorpera_surface_checks_failure(v_session);
		if v_failure is not null then
			perform public.qorpera_native_surface_request_verification_handback(
				v_session.profile_id, v_session.id, 'verify', v_failure, null
			);
			select * into strict v_session from public.qorpera_surface_sessions where id = p_session_id;
			return public.qorpera_surface_session_json(v_session);
		end if;

		if v_session.review_policy = 'critic' then
			v_request_id := public.qorpera_surface_emit_cofounder_escalation(
				v_session.id, 'verification_requested',
				coalesce(nullif(btrim(p_reply_text), ''), 'Review the work against the original request.'), null
			);
			if not exists (select 1 from public.qorpera_surface_escalations where id = v_request_id and wake_id is not null) then
				update public.qorpera_surface_sessions
				set state = 'failed', closed_at = null, updated_at = clock_timestamp()
				where id = v_session.id returning * into v_session;
				insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body)
				values (v_session.profile_id, v_session.id, 'system', 'Review could not start. Retry this turn before shipping.');
				perform public.qorpera_surface_emit_cofounder_escalation(
					v_session.id, 'failed', 'Review could not start. Retry this turn before shipping.', null
				);
			else
				update public.qorpera_surface_sessions
				set state = 'needs_input', verification_request_id = v_request_id, closed_at = null,
					current_activity = 'Awaiting independent review', updated_at = clock_timestamp()
				where id = v_session.id returning * into v_session;
			end if;
			return public.qorpera_surface_session_json(v_session);
		end if;

		return public.qorpera_surface_finish_verified_session(v_session, p_reply_text);
	end if;

$new$ || v_end
	]);
end $$;

select pg_temp.sp1_patch(
	'public.qorpera_native_surface_read_session_turn(uuid,uuid,uuid)'::regprocedure,
	array[
$old$		'defaultBranch', v_surface.default_branch,$old$,
$new$		'defaultBranch', v_surface.default_branch,
		'reviewPolicy', v_session.review_policy,
		'notifyOnReady', v_session.notify_on_ready,
		'missionId', v_session.mission_id,$new$,
		$old$					or (
						m.author_kind = 'system'
						and (m.change_id is not null or m.author_user_id is not null)$old$,
		$new$					or (v_session.worker_id is null and m.author_kind = 'system'
						and (m.body like 'Automated verify review (attempt %' or m.body like 'Automated critic review (attempt %'))
					or (
						m.author_kind = 'system'
						and (m.change_id is not null or m.author_user_id is not null)$new$
	]
);

select pg_temp.sp1_patch(
	'public.qorpera_surface_session_json(public.qorpera_surface_sessions)'::regprocedure,
	array[
$old$		'supersedeKey', p_session.supersede_key,$old$,
$new$		'supersedeKey', p_session.supersede_key,
		'notifyOnReady', p_session.notify_on_ready,
		'reviewPolicy', p_session.review_policy,
		'missionId', p_session.mission_id,
		'pendingSteer', p_session.pending_steer,
		'discardCategory', p_session.discard_category,
		'discardReason', p_session.discard_reason,$new$
	]
);

drop function public.qorpera_service_start_surface_session(uuid, uuid, text, text, text, text, integer, text, text[], text);
create function public.qorpera_service_start_surface_session(
	p_company_id uuid,
	p_surface_id uuid,
	p_prompt text,
	p_title text default null,
	p_origin_kind text default 'cofounder',
	p_origin_label text default 'Co-Founder',
	p_exploration_count integer default null,
	p_exploration_title text default null,
	p_variant_labels text[] default null,
	p_supersede_key text default null,
	p_notify_on_ready boolean default false,
	p_callback_agent_id uuid default null,
	p_mission_id uuid default null,
	p_parent_run_id uuid default null,
	p_review_policy text default 'none'
)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
	v_surface public.qorpera_surfaces%rowtype;
	v_prompt text := btrim(coalesce(p_prompt, ''));
	v_title text;
	v_exploration_id uuid;
	v_session public.qorpera_surface_sessions%rowtype;
	v_session_ids uuid[] := '{}'::uuid[];
	v_placement jsonb;
	v_machine_id uuid;
	v_idx integer;
	v_count integer;
	v_variant_label text;
	v_owner_label text := coalesce(nullif(btrim(coalesce(p_origin_label, '')), ''), 'Co-Founder');
	v_supersede_key text := nullif(lower(btrim(coalesce(p_supersede_key, ''))), '');
	v_review_policy text := coalesce(nullif(lower(btrim(coalesce(p_review_policy, ''))), ''), 'none');
	v_callback_agent_id uuid := null;
begin
	if v_supersede_key is not null and v_supersede_key !~ '^[a-z0-9][a-z0-9._:-]{0,79}$' then
		raise exception 'supersedeKey must be 1..80 lower-case letters, digits, dots, colons, underscores, or hyphens' using errcode = '22023';
	end if;
	if v_review_policy not in ('none', 'checks_only', 'critic') then
		raise exception 'reviewPolicy must be none, checks_only, or critic' using errcode = '22023';
	end if;
	if char_length(v_prompt) < 1 or char_length(v_prompt) > 16000 then
		raise exception 'Prompt must be 1..16000 characters' using errcode = '22023';
	end if;
	select * into v_surface from public.qorpera_surfaces where id = p_surface_id and profile_id = p_company_id;
	if v_surface.id is null then raise exception 'Surface not found' using errcode = 'P0002'; end if;

	if p_callback_agent_id is not null then
		if not exists (
			select 1 from public.qorpera_profile_staff sa
			where sa.staff_agent_id = p_callback_agent_id
				and sa.profile_id = p_company_id
				and sa.employment_status = 'active'
		) then
			raise exception 'callbackAgentId not found in company' using errcode = '22023';
		end if;
		v_callback_agent_id := p_callback_agent_id;
	end if;

	v_title := coalesce(nullif(btrim(coalesce(p_title, '')), ''), left(v_prompt, 80));
	v_placement := public.qorpera_surface_machine_placement_hint(p_company_id, 6);
	v_machine_id := case when v_placement ->> 'machineId' is not null then (v_placement ->> 'machineId')::uuid else null end;

	if p_exploration_count is not null and p_exploration_count between 2 and 3 then
		v_count := p_exploration_count;
		insert into public.qorpera_surface_explorations(profile_id, surface_id, title, owner_label, created_by_kind)
		values (
			p_company_id, p_surface_id,
			coalesce(nullif(btrim(coalesce(p_exploration_title, '')), ''), v_title),
			v_owner_label,
			case when coalesce(p_origin_kind, 'cofounder') = 'automation' then 'automation' else 'cofounder' end
		)
		returning id into v_exploration_id;

		for v_idx in 1..v_count loop
			v_variant_label := coalesce(
				nullif(btrim(coalesce(p_variant_labels[v_idx], '')), ''),
				'Direction ' || v_idx::text
			);
			insert into public.qorpera_surface_sessions(
				profile_id, surface_id, machine_id, exploration_id, exploration_variant_label,
				title, prompt, origin_kind, origin_label, state, base_sha, supersede_key,
				notify_on_ready, callback_agent_id, mission_id, parent_run_id, review_policy
			)
			values (
				p_company_id, p_surface_id, v_machine_id, v_exploration_id,
				left(v_variant_label, 80),
				left(v_variant_label, 160),
				v_prompt, coalesce(p_origin_kind, 'cofounder'), v_owner_label, 'queued', v_surface.live_head_sha, v_supersede_key,
				coalesce(p_notify_on_ready, false), v_callback_agent_id, p_mission_id, p_parent_run_id, v_review_policy
			)
			returning * into v_session;
			v_session_ids := array_append(v_session_ids, v_session.id);

			insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body)
			values (p_company_id, v_session.id, 'system', v_prompt);
		end loop;
	else
		insert into public.qorpera_surface_sessions(
			profile_id, surface_id, machine_id, title, prompt,
			origin_kind, origin_label, state, base_sha, supersede_key,
			notify_on_ready, callback_agent_id, mission_id, parent_run_id, review_policy
		)
		values (
			p_company_id, p_surface_id, v_machine_id, v_title, v_prompt,
			coalesce(p_origin_kind, 'cofounder'), v_owner_label, 'queued', v_surface.live_head_sha, v_supersede_key,
			coalesce(p_notify_on_ready, false), v_callback_agent_id, p_mission_id, p_parent_run_id, v_review_policy
		)
		returning * into v_session;
		v_session_ids := array_append(v_session_ids, v_session.id);

		insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body)
		values (p_company_id, v_session.id, 'system', v_prompt);
	end if;

	return jsonb_build_object(
		'sessionId', v_session.id,
		'sessionIds', to_jsonb(v_session_ids),
		'explorationId', v_exploration_id,
		'session', public.qorpera_surface_session_json(v_session)
	);
end $$;
revoke all on function public.qorpera_service_start_surface_session(uuid, uuid, text, text, text, text, integer, text, text[], text, boolean, uuid, uuid, uuid, text)
	from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_service_start_surface_session(uuid, uuid, text, text, text, text, integer, text, text[], text, boolean, uuid, uuid, uuid, text)
	to service_role;

drop function public.qorpera_native_surface_start_session(uuid, uuid, text, text, text, text, integer, text, text[], text);
create function public.qorpera_native_surface_start_session(
	p_profile_id uuid,
	p_surface_id uuid,
	p_prompt text,
	p_title text default null,
	p_origin_kind text default 'cofounder',
	p_origin_label text default 'Co-Founder',
	p_exploration_count integer default null,
	p_exploration_title text default null,
	p_variant_labels text[] default null,
	p_supersede_key text default null,
	p_notify_on_ready boolean default false,
	p_callback_agent_id uuid default null,
	p_mission_id uuid default null,
	p_parent_run_id uuid default null,
	p_review_policy text default 'none'
)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
	v_origin_kind text := coalesce(nullif(lower(btrim(p_origin_kind)), ''), 'cofounder');
begin
	if v_origin_kind not in ('cofounder', 'automation') then
		raise exception 'Native surface session start only accepts cofounder or automation origin' using errcode = '42501';
	end if;
	return public.qorpera_service_start_surface_session(
		p_profile_id, p_surface_id, p_prompt, p_title, v_origin_kind, p_origin_label,
		p_exploration_count, p_exploration_title, p_variant_labels, p_supersede_key,
		p_notify_on_ready, p_callback_agent_id, p_mission_id, p_parent_run_id, p_review_policy
	);
end $$;
revoke all on function public.qorpera_native_surface_start_session(uuid, uuid, text, text, text, text, integer, text, text[], text, boolean, uuid, uuid, uuid, text)
	from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_native_surface_start_session(uuid, uuid, text, text, text, text, integer, text, text[], text, boolean, uuid, uuid, uuid, text)
	to service_role;

drop function public.qorpera_native_surface_steer_session(uuid, uuid, text, text, uuid);
create function public.qorpera_native_surface_steer_session(
	p_profile_id uuid,
	p_session_id uuid,
	p_message text,
	p_origin_label text default 'Co-Founder',
	p_change_id uuid default null,
	p_mode text default 'interrupt'
)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
	v_peek public.qorpera_surface_sessions%rowtype;
	v_session public.qorpera_surface_sessions%rowtype;
	v_body text := btrim(coalesce(p_message, ''));
	v_origin_label text := left(coalesce(nullif(btrim(coalesce(p_origin_label, '')), ''), 'Co-Founder'), 120);
	v_mode text := coalesce(nullif(lower(btrim(coalesce(p_mode, ''))), ''), 'interrupt');
	v_now timestamptz := clock_timestamp();
	v_job_id uuid;
begin
	if p_profile_id is null or p_session_id is null or char_length(v_body) < 1 or char_length(v_body) > 16000 then
		raise exception 'Surface session steering requires sessionId and message (1..16000 chars)' using errcode = '22023';
	end if;
	if v_mode not in ('queue', 'interrupt') then
		raise exception 'Surface session steer mode must be queue or interrupt' using errcode = '22023';
	end if;

	select * into v_peek
	from public.qorpera_surface_sessions
	where id = p_session_id and profile_id = p_profile_id;
	if v_peek.id is null then
		raise exception 'Surface session not found' using errcode = 'P0002';
	end if;
	if v_peek.state = 'discarded' or coalesce(v_peek.is_internal, false) then
		raise exception 'Cannot steer a discarded or internal surface session' using errcode = '55000';
	end if;
	if v_peek.state in ('reconciling', 'reconciling_running') then
		raise exception 'Cannot steer a surface session while reconciling' using errcode = '55000';
	end if;

	if v_mode = 'interrupt' and v_peek.worker_id is not null then
		perform public.qorpera_surface_cancel_coding_workers(array[p_session_id], 'surface_superseded');
	end if;

	select * into v_session
	from public.qorpera_surface_sessions
	where id = p_session_id and profile_id = p_profile_id
	for update;
	if v_session.id is null then
		raise exception 'Surface session not found' using errcode = 'P0002';
	end if;
	if v_session.closed_for_repository_switch then
		raise exception 'This conversation belongs to the previous repository. Start a new change.' using errcode = '55000';
	end if;
	if v_session.state = 'discarded' or coalesce(v_session.is_internal, false) then
		raise exception 'Cannot steer a discarded or internal surface session' using errcode = '55000';
	end if;
	if v_session.state in ('reconciling', 'reconciling_running') then
		raise exception 'Cannot steer a surface session while reconciling' using errcode = '55000';
	end if;

	if (v_session.exploration_id is not null and v_session.state = 'discarded') or exists (
		select 1 from public.qorpera_surface_changes ch
		where ch.id = p_change_id and ch.session_id = p_session_id and ch.status = 'discarded'
		and (ch.discarded_by_exploration or ch.option_group_key is not null)
	) then
		raise exception 'This version is no longer open' using errcode = '55000';
	end if;
	if p_change_id is not null and not exists (
		select 1 from public.qorpera_surface_changes ch
		where ch.id = p_change_id
			and ch.session_id = p_session_id
			and ch.profile_id = v_session.profile_id
	) then
		raise exception 'Surface change not found in session' using errcode = '22023';
	end if;

	insert into public.qorpera_surface_session_messages(
		profile_id, session_id, author_kind, author_user_id, author_label, body, change_id
	)
	values (v_session.profile_id, p_session_id, 'agent', null, v_origin_label, v_body, p_change_id);

	update public.qorpera_surface_escalations
	set resolved_at = v_now
	where session_id = p_session_id and resolved_at is null;

	if v_mode = 'queue' and v_session.state in ('queued', 'running') then
		update public.qorpera_surface_sessions
		set
			pending_steer = true,
			turn_requested_by_user_id = null,
			turn_member_initiated = false,
			updated_at = v_now
		where id = p_session_id
		returning * into v_session;
		return public.qorpera_surface_session_json(v_session);
	end if;

	if v_mode = 'interrupt' and v_session.wake_id is not null and v_session.worker_id is null then
		update public.qorpera_wake_occurrences
		set status = 'cancelled', finished_at = v_now, blocked_reason = 'Superseded by agent steer'
		where id = v_session.wake_id and status = 'queued';
		for v_job_id in
			select job.id
			from public.qorpera_wake_occurrences wk
			join public.qorpera_execution_runs run on run.id = wk.run_id
			join public.qorpera_runner_jobs job on job.id = run.job_id and job.run_id = run.id
			where wk.id = v_session.wake_id
				and job.profile_id = v_session.profile_id
				and job.status in ('queued', 'leased')
			order by job.id asc
		loop
			perform public.qorpera_terminalize_runner_attempt(v_job_id, 'cancelled', 'Superseded by agent steer', false);
		end loop;
	end if;

	update public.qorpera_surface_sessions
	set
		state = 'queued',
		pending_steer = false,
		question = null,
		closed_at = null,
		lease_expires_at = null,
		lease_token = null,
		wake_id = null,
		turn_requested_by_user_id = null,
		turn_member_initiated = false,
		retry_count = 0,
		updated_at = v_now
	where id = p_session_id
	returning * into v_session;

	return public.qorpera_surface_session_json(v_session);
end $$;
revoke all on function public.qorpera_native_surface_steer_session(uuid, uuid, text, text, uuid, text)
	from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_native_surface_steer_session(uuid, uuid, text, text, uuid, text)
	to service_role;

drop function public.qorpera_reply_surface_session(uuid, text, boolean, uuid);
create function public.qorpera_reply_surface_session(
	p_session_id uuid,
	p_message text,
	p_keep_open boolean default true,
	p_change_id uuid default null,
	p_mode text default 'interrupt'
)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
	v_peek public.qorpera_surface_sessions%rowtype;
	v_session public.qorpera_surface_sessions%rowtype;
	v_user_id uuid;
	v_body text := btrim(coalesce(p_message, ''));
	v_mode text := coalesce(nullif(lower(btrim(coalesce(p_mode, ''))), ''), 'interrupt');
begin
	if char_length(v_body) < 1 then
		raise exception 'Message cannot be empty' using errcode = '22023';
	end if;
	if char_length(v_body) > 16000 then
		raise exception 'This message is too long. A message can be up to 16,000 characters.' using errcode = '22023';
	end if;
	if v_mode not in ('queue', 'interrupt') then
		raise exception 'Reply mode must be queue or interrupt' using errcode = '22023';
	end if;
	select * into v_peek from public.qorpera_surface_sessions where id = p_session_id;
	if v_peek.id is null then raise exception 'Surface session not found' using errcode = 'P0002'; end if;
	v_user_id := public.qorpera_assert_surface_member(v_peek.profile_id, true);

	-- WHY: 20260930860000 cancels active coding workers before locking surface_sessions so interrupt replies supersede running turns cleanly.
	if v_mode = 'interrupt' and v_peek.worker_id is not null then
		perform public.qorpera_surface_cancel_coding_workers(array[p_session_id], 'surface_superseded');
	end if;

	-- WHY: Lock cleanup jobs before surface_sessions to match qorpera_surface_complete_cleanup lock order and block reopen during cleanup.
	perform 1 from public.qorpera_surface_jobs j
	where j.session_id = p_session_id and j.kind = 'cleanup_session' and j.status in ('queued', 'running')
	order by j.id
	for update;
	if exists (
		select 1 from public.qorpera_surface_jobs j
		where j.session_id = p_session_id and j.kind = 'cleanup_session' and j.status = 'running'
	) then
		raise exception 'Session workspace is being cleaned up; try again in a moment' using errcode = '55000';
	end if;

	if v_mode = 'interrupt' and v_peek.worker_id is null and v_peek.wake_id is not null
		and v_peek.state in ('queued', 'running') then
		perform public.qorpera_native_surface_cancel_session_turn(v_peek.profile_id, p_session_id, 'Superseded by member reply');
	end if;
	select * into v_session from public.qorpera_surface_sessions where id = p_session_id for update;
	if v_session.id is null then raise exception 'Surface session not found' using errcode = 'P0002'; end if;
	if v_session.closed_for_repository_switch then
		raise exception 'This conversation belongs to the previous repository. Start a new change.' using errcode = '55000';
	end if;
	-- WHY: after the session lock, so the sponsor binding is locked in the same order as the enqueue takes it.
	if exists (
		select 1 from public.qorpera_surfaces surf
		where surf.id = v_session.surface_id
			and (surf.source_kind = 'code_repo'
				or (surf.source_kind in ('folder', 'native_ops') and public.qorpera_surface_studio_ops_coding_ready()))
	) then
		case coalesce(public.qorpera_surface_resolve_coding_sponsor(
			v_session.profile_id,
			(select c.environment_id from public.qorpera_company_cofounders c where c.profile_id = v_session.profile_id limit 1),
			v_user_id,
			true,
			(select cs.harness from public.qorpera_coding_sessions cs where cs.worker_id = v_session.worker_id),
			v_session.worker_id is not null
		) ->> 'status', '')
			when 'ok', 'no_coding_executor' then null;
			else
				raise exception 'Connect a model account in Settings → AI subscriptions to reply' using errcode = '42501';
		end case;
	elsif nullif(public.qorpera_surface_resolve_sponsor(v_session.profile_id, v_user_id) ->> 'sponsorBindingId', '') is null then
		raise exception 'Connect a model account in Settings → AI subscriptions to reply' using errcode = '42501';
	end if;

	if (v_session.exploration_id is not null and v_session.state = 'discarded') or exists (
		select 1 from public.qorpera_surface_changes ch
		where ch.id = p_change_id and ch.session_id = p_session_id and ch.status = 'discarded'
		and (ch.discarded_by_exploration or ch.option_group_key is not null)
	) then
		raise exception 'This version is no longer open' using errcode = '55000';
	end if;
	if p_change_id is not null and not exists (
		select 1 from public.qorpera_surface_changes ch
		where ch.id = p_change_id
			and ch.session_id = p_session_id
			and ch.profile_id = v_session.profile_id
	) then
		raise exception 'Surface change not found in session' using errcode = '22023';
	end if;

	insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, author_user_id, body, change_id)
	values (v_session.profile_id, p_session_id, 'member', v_user_id, v_body, p_change_id);

	if v_mode = 'queue' and v_session.state in ('queued', 'running') then
		update public.qorpera_surface_sessions
		set
			pending_steer = true,
			has_active_chat = coalesce(p_keep_open, true),
			turn_requested_by_user_id = v_user_id,
			turn_member_initiated = true,
			updated_at = clock_timestamp()
		where id = p_session_id
		returning * into v_session;

		update public.qorpera_surface_escalations
		set resolved_at = clock_timestamp()
		where session_id = p_session_id and resolved_at is null;

		return public.qorpera_surface_session_json(v_session);
	end if;

	update public.qorpera_surface_sessions
	set
		state = 'queued',
		pending_steer = false,
		question = null,
		has_active_chat = coalesce(p_keep_open, true),
		closed_at = null,
		lease_expires_at = null,
		lease_token = null,
		wake_id = case when worker_id is not null then null else wake_id end,
		turn_requested_by_user_id = v_user_id,
		turn_member_initiated = true,
		retry_count = 0,
		updated_at = clock_timestamp()
	where id = p_session_id
	returning * into v_session;

	delete from public.qorpera_surface_jobs
	where session_id = p_session_id and kind = 'cleanup_session' and status = 'queued';

	update public.qorpera_surface_escalations
	set resolved_at = clock_timestamp()
	where session_id = p_session_id and resolved_at is null;

	return public.qorpera_surface_session_json(v_session);
end $$;
revoke all on function public.qorpera_reply_surface_session(uuid, text, boolean, uuid, text)
	from public, anon, qorpera_secret_broker;
grant execute on function public.qorpera_reply_surface_session(uuid, text, boolean, uuid, text)
	to authenticated, service_role;

do $$
declare
	v_target regprocedure;
begin
	if exists (
		select 1 from pg_attribute
		where attrelid = 'public.qorpera_surface_sessions'::regclass
			and attname = 'waiting_on_usage_user_id' and not attisdropped
	) then
		foreach v_target in array array[
			'public.qorpera_reply_surface_session(uuid,text,boolean,uuid,text)'::regprocedure,
			'public.qorpera_native_surface_steer_session(uuid,uuid,text,text,uuid,text)'::regprocedure
		] loop
			perform pg_temp.sp1_patch(v_target, array[
				$old$if v_mode = 'queue' and v_session.state in ('queued', 'running') then$old$,
				$new$if v_mode = 'queue' and v_session.state in ('queued', 'running')
		and (v_session.state = 'running' or v_session.waiting_on_usage_user_id is null) then$new$,
				$old$		pending_steer = false,
		question = null,$old$,
				$new$		pending_steer = false,
		waiting_on_usage_user_id = null,
		waiting_on_usage_until = null,
		waiting_on_usage_grace = false,
		question = null,$new$
			]);
		end loop;
	end if;
end $$;

drop function public.qorpera_reply_surface_session_with_images(uuid,text,boolean,uuid,jsonb,uuid);
create function public.qorpera_reply_surface_session_with_images(
	p_session_id uuid, p_message text, p_keep_open boolean, p_client_input_id uuid,
	p_images jsonb, p_change_id uuid default null, p_mode text default 'interrupt'
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_images jsonb; v_session public.qorpera_surface_sessions%rowtype; v_surface public.qorpera_surfaces%rowtype;
	v_user uuid; v_result jsonb; v_message uuid;
begin
	if p_images is null or p_images = '[]'::jsonb then
		return public.qorpera_reply_surface_session(p_session_id, p_message, p_keep_open, p_change_id, p_mode);
	end if;
	v_images := public.qorpera_surface_images_normalized(p_images);
	if p_client_input_id is null or v_images is null then
		raise exception 'Member attachment is invalid' using errcode = '22023'; end if;
	select * into v_session from public.qorpera_surface_sessions where id = p_session_id;
	if v_session.id is null then raise exception 'Surface session not found' using errcode = 'P0002'; end if;
	v_user := public.qorpera_assert_surface_member(v_session.profile_id, true);
	select * into v_surface from public.qorpera_surfaces where id = v_session.surface_id;
	perform public.qorpera_surface_image_input_lock(v_surface.profile_id, v_surface.id, p_client_input_id, v_user);
	if exists (select 1 from public.qorpera_surface_message_images where session_id = p_session_id
		and client_input_id = p_client_input_id) then
		return public.qorpera_surface_session_json(v_session);
	end if;
	if exists (select 1 from public.qorpera_surface_message_images where surface_id = v_surface.id
		and client_input_id = p_client_input_id) then
		raise exception 'Submitted input attachments cannot change' using errcode = '42501'; end if;
	perform public.qorpera_surface_images_check(v_surface.id, p_client_input_id, v_user, v_images);
	v_result := public.qorpera_reply_surface_session(p_session_id, p_message, p_keep_open, p_change_id, p_mode);
	select m.id into v_message from public.qorpera_surface_session_messages m
	where m.session_id = p_session_id and m.author_kind = 'member' and m.author_user_id = v_user
		and not exists (select 1 from public.qorpera_surface_message_images r where r.message_id = m.id)
	order by m.created_at desc, m.id desc limit 1;
	if v_message is null then
		raise exception 'Surface session images could not be attached' using errcode = '55000'; end if;
	insert into public.qorpera_surface_message_images(message_id, session_id, surface_id, profile_id, client_input_id, images)
	values (v_message, p_session_id, v_surface.id, v_session.profile_id, p_client_input_id, v_images);
	return v_result;
end $$;
revoke all on function public.qorpera_reply_surface_session_with_images(uuid,text,boolean,uuid,jsonb,uuid,text)
	from public, anon, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_reply_surface_session_with_images(uuid,text,boolean,uuid,jsonb,uuid,text) to authenticated;

create function public.qorpera_native_surface_cancel_session_turn(
	p_profile_id uuid,
	p_session_id uuid,
	p_reason text default 'Stopped by agent'
)
returns jsonb
language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare
	v_peek public.qorpera_surface_sessions%rowtype;
	v_session public.qorpera_surface_sessions%rowtype;
	v_worker public.qorpera_runtime_workers%rowtype;
	v_coding public.qorpera_coding_sessions%rowtype;
	v_wake_ids uuid[] := '{}'::uuid[];
	v_turn_wake_id uuid;
	v_job_id uuid;
	v_now timestamptz := clock_timestamp();
	v_reason text := left(coalesce(nullif(btrim(coalesce(p_reason, '')), ''), 'Stopped by agent'), 240);
begin
	if p_profile_id is null or p_session_id is null then
		raise exception 'Surface session cancel requires profileId and sessionId' using errcode = '22023';
	end if;
	select * into v_peek from public.qorpera_surface_sessions where id = p_session_id and profile_id = p_profile_id;
	if v_peek.id is null then
		raise exception 'Surface session not found' using errcode = 'P0002';
	end if;

	if v_peek.worker_id is not null then
		perform public.qorpera_lock_coding_workers(array[v_peek.worker_id]);
		select * into v_coding from public.qorpera_coding_sessions where worker_id = v_peek.worker_id for update;
		select * into v_worker from public.qorpera_runtime_workers where id = v_peek.worker_id;
	end if;

	select * into v_session from public.qorpera_surface_sessions where id = p_session_id and profile_id = p_profile_id for update;
	if v_session.id is null then
		raise exception 'Surface session not found' using errcode = 'P0002';
	end if;
	if v_session.worker_id is distinct from v_peek.worker_id then
		raise exception 'Track worker changed concurrently; retry stopping the turn' using errcode = '55000';
	end if;
	if v_session.is_internal then
		raise exception 'Cannot cancel an internal reconciliation session' using errcode = '55000';
	end if;
	if v_session.state not in ('queued', 'running', 'reconciling', 'reconciling_running') then
		return public.qorpera_surface_session_json(v_session);
	end if;

	if v_worker.id is not null and v_worker.occurrence_id is not null then
		v_wake_ids := array_append(v_wake_ids, v_worker.occurrence_id);
	end if;
	if v_worker.id is not null then
		select t.occurrence_id into v_turn_wake_id
		from public.qorpera_coding_session_turns t
		where t.worker_id = v_worker.id and t.sequence = v_worker.sequence and t.occurrence_id is not null;
		if v_turn_wake_id is not null and not (v_turn_wake_id = any(v_wake_ids)) then
			v_wake_ids := array_append(v_wake_ids, v_turn_wake_id);
		end if;
	end if;
	if v_session.wake_id is not null and not (v_session.wake_id = any(v_wake_ids)) then
		v_wake_ids := array_append(v_wake_ids, v_session.wake_id);
	end if;

	if cardinality(v_wake_ids) > 0 then
		update public.qorpera_wake_occurrences
		set status = 'cancelled', finished_at = v_now, blocked_reason = v_reason
		where id = any(v_wake_ids) and status = 'queued';

		for v_job_id in
			select s.id
			from (
				select distinct job.id
				from public.qorpera_wake_occurrences wk
				join public.qorpera_execution_runs run on run.id = wk.run_id
				join public.qorpera_runner_jobs job on job.id = run.job_id and job.run_id = run.id
				where wk.id = any(v_wake_ids)
					and job.profile_id = v_session.profile_id
					and job.status in ('queued', 'leased')
				order by job.id asc
			) s
		loop
			perform public.qorpera_terminalize_runner_attempt(v_job_id, 'cancelled', v_reason, false);
		end loop;
	end if;

	if v_worker.id is not null and v_worker.state = 'active' then
		perform public.qorpera_cancel_worker(v_worker, null, 'surface_superseded');
		if v_coding.worker_id is not null then
			update public.qorpera_coding_sessions
			set last_step = v_reason, updated_at = v_now
			where worker_id = v_coding.worker_id;
		end if;
	end if;

	insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body)
	values (v_session.profile_id, p_session_id, 'system', v_reason);

	update public.qorpera_surface_sessions
	set
		state = 'ready',
		pending_steer = false,
		question = null,
		lease_token = null,
		lease_expires_at = null,
		wake_id = null,
		current_activity = null,
		updated_at = v_now
	where id = p_session_id
	returning * into v_session;

	return public.qorpera_surface_session_json(v_session);
end $$;
revoke all on function public.qorpera_native_surface_cancel_session_turn(uuid, uuid, text)
	from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_native_surface_cancel_session_turn(uuid, uuid, text)
	to service_role;

create function public.qorpera_native_surface_inspect_session(
	p_profile_id uuid,
	p_session_id uuid
)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
	v_session public.qorpera_surface_sessions%rowtype;
	v_surface public.qorpera_surfaces%rowtype;
	v_latest_reply text;
	v_preview jsonb;
	v_changes jsonb;
	v_artifacts jsonb;
	v_siblings jsonb;
	v_handbacks jsonb;
begin
	if p_profile_id is null or p_session_id is null then
		raise exception 'Surface session inspect requires profileId and sessionId' using errcode = '22023';
	end if;
	select * into v_session
	from public.qorpera_surface_sessions
	where id = p_session_id and profile_id = p_profile_id;
	if v_session.id is null then
		raise exception 'Surface session not found' using errcode = 'P0002';
	end if;
	select * into v_surface from public.qorpera_surfaces where id = v_session.surface_id;

	select left(btrim(m.body), 4000) into v_latest_reply
	from public.qorpera_surface_session_messages m
	where m.session_id = v_session.id and m.author_kind = 'session' and nullif(btrim(m.body), '') is not null
	order by m.created_at desc, m.id desc
	limit 1;

	select coalesce(jsonb_agg(jsonb_build_object(
		'id', ch.id,
		'seq', ch.seq,
		'title', ch.title,
		'summary', left(coalesce(ch.summary, ''), 600),
		'kind', ch.kind,
		'status', ch.status,
		'headSha', ch.head_sha,
		'affectedPaths', to_jsonb(coalesce(ch.affected_paths[1:64], '{}'::text[])),
		'diffStats', ch.diff_stats,
		'conflictPaths', case when ch.conflict_paths is null then null else to_jsonb(ch.conflict_paths) end,
		'discardCategory', ch.discard_category,
		'discardReason', ch.discard_reason
	) order by ch.seq asc, ch.id asc), '[]'::jsonb)
	into v_changes
	from public.qorpera_surface_changes ch
	where ch.session_id = v_session.id;

	select coalesce(jsonb_agg(jsonb_build_object(
		'id', a.id,
		'kind', a.kind,
		'artifactKey', a.artifact_key,
		'title', a.title,
		'summary', a.summary,
		'contentFormat', a.content_format,
		'revision', a.revision,
		'updatedAt', a.updated_at
	) order by a.updated_at desc, a.id asc), '[]'::jsonb)
	into v_artifacts
	from public.qorpera_surface_session_artifacts a
	where a.session_id = v_session.id;

	select jsonb_build_object(
		'id', p.id,
		'status', p.status,
		'errorDetail', left(coalesce(p.error_detail, ''), 600),
		'updatedAt', p.updated_at
	)
	into v_preview
	from public.qorpera_surface_previews p
	where p.surface_id = v_session.surface_id
		and (p.exploration_session_id = v_session.id
			or exists (
				select 1 from public.qorpera_surface_changes ch
				where ch.session_id = v_session.id and ch.id = any(p.selected_change_ids)
			))
	order by p.updated_at desc, p.id desc
	limit 1;

	select coalesce(jsonb_agg(jsonb_build_object(
		'id', h.id,
		'kind', h.kind,
		'state', h.state,
		'fixNumber', h.fix_number,
		'createdAt', h.created_at
	) order by h.created_at desc, h.id desc), '[]'::jsonb)
	into v_handbacks
	from (
		select id, kind, state, fix_number, created_at
		from public.qorpera_surface_build_handbacks
		where session_id = v_session.id
		order by created_at desc, id desc
		limit 8
	) h;

	if v_session.exploration_id is not null then
		select coalesce(jsonb_agg(jsonb_build_object(
			'sessionId', s.id,
			'title', s.title,
			'variantLabel', s.exploration_variant_label,
			'state', s.state,
			'checksSummary', s.checks_summary
		) order by s.created_at asc, s.id asc), '[]'::jsonb)
		into v_siblings
		from public.qorpera_surface_sessions s
		where s.exploration_id = v_session.exploration_id;
	else
		v_siblings := '[]'::jsonb;
	end if;

	return jsonb_build_object(
		'schema', 'qorpera.surface-session-inspection/v1',
		'sessionId', v_session.id,
		'surfaceId', v_session.surface_id,
		'surfaceSlug', v_surface.slug,
		'surfaceTitle', v_surface.title,
		'surfaceArchetype', v_surface.archetype,
		'surfaceSourceKind', v_surface.source_kind,
		'publishStatus', v_surface.publish_status,
		'title', v_session.title,
		'state', v_session.state,
		'pendingSteer', v_session.pending_steer,
		'prompt', v_session.prompt,
		'verificationPending', v_session.verification_request_id is not null,
		'notifyOnReady', v_session.notify_on_ready,
		'reviewPolicy', v_session.review_policy,
		'missionId', v_session.mission_id,
		'explorationId', v_session.exploration_id,
		'explorationVariantLabel', v_session.exploration_variant_label,
		'currentActivity', v_session.current_activity,
		'checksSummary', v_session.checks_summary,
		'progressSteps', coalesce(v_session.progress_steps, '[]'::jsonb),
		'question', v_session.question,
		'latestReply', v_latest_reply,
		'changes', v_changes,
		'artifacts', v_artifacts,
		'preview', v_preview,
		'handbacks', v_handbacks,
		'explorationSiblings', v_siblings,
		'discardCategory', v_session.discard_category,
		'discardReason', v_session.discard_reason,
		'updatedAt', v_session.updated_at
	);
end $$;
revoke all on function public.qorpera_native_surface_inspect_session(uuid, uuid)
	from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_native_surface_inspect_session(uuid, uuid)
	to service_role;

alter table public.qorpera_surface_build_handbacks
	alter column build_id drop not null,
	drop constraint qorpera_surface_build_handbacks_kind_check,
	add constraint qorpera_surface_build_handbacks_kind_check
		check (kind in ('preview', 'publish', 'verify', 'critic')),
	drop constraint qorpera_surface_build_handbacks_check1,
	add constraint qorpera_surface_build_handbacks_check1
		check ((state = 'delivered') = (delivered_at is not null));

select pg_temp.sp1_patch(
	'public.qorpera_surface_build_handbacks_deliver(timestamptz)'::regprocedure,
	array[
$old$			if v_session.state = 'discarded'
				or v_worker.id is null
				or v_worker.sequence >= 64$old$,
$new$			if v_session.state = 'discarded'
				or (v_handback.kind in ('preview', 'publish') and v_worker.id is null)
				or (v_worker.id is not null and v_worker.sequence >= 64)$new$,
$old$			if v_session.state not in ('ready', 'failed', 'completed') or v_worker.state = 'active' then$old$,
$new$			if v_session.state not in ('ready', 'failed', 'completed') or coalesce(v_worker.state = 'active', false) then$new$
	]
);

select pg_temp.sp1_patch(
	'public.qorpera_surface_build_fix_take(public.qorpera_surface_sessions,uuid,integer)'::regprocedure,
	array[
$old$	if v_handback.queued_at <= v_now - interval '1 day'
		or exists (
			select 1 from public.qorpera_surface_changes c
			where c.session_id = p_session.id and c.created_at > v_handback.queued_at
		)
		or (v_handback.kind = 'preview' and not exists (
			select 1 from public.qorpera_surface_changes c
			where c.id = v_handback.change_id and c.status in ('staged', 'conflicted')
		))
		or (v_handback.kind = 'publish' and not exists (
			select 1 from public.qorpera_surfaces s where s.id = v_handback.surface_id and s.publish_status = 'failed'
		)) then$old$,
$new$	if v_handback.queued_at <= v_now - interval '1 day'
		or exists (
			select 1 from public.qorpera_surface_changes c
			where c.session_id = p_session.id and c.created_at > v_handback.queued_at
		)
		or (v_handback.kind = 'preview' and not exists (
			select 1 from public.qorpera_surface_changes c
			where c.id = v_handback.change_id and c.status in ('staged', 'conflicted')
		))
		or (v_handback.kind = 'publish' and not exists (
			select 1 from public.qorpera_surfaces s where s.id = v_handback.surface_id and s.publish_status = 'failed'
		))
		or (v_handback.kind in ('verify', 'critic') and v_handback.change_id is not null and not exists (
			select 1 from public.qorpera_surface_changes c
			where c.id = v_handback.change_id and c.status in ('staged', 'conflicted', 'merged')
		)) then$new$
	]
);

select pg_temp.sp1_patch(
	'public.qorpera_surface_enqueue_session_run(uuid,uuid)'::regprocedure,
	array[
		$old$			if v_workspace_kind = 'git_repo' then
				v_build_fix := public.qorpera_surface_build_fix_take(v_session, v_worker.id, v_worker.sequence + 1);$old$,
		$new$			if v_workspace_kind = 'git_repo' or exists (
				select 1 from public.qorpera_surface_build_handbacks
				where session_id = v_session.id and kind in ('verify','critic') and state = 'queued'
			) then
				v_build_fix := public.qorpera_surface_build_fix_take(v_session, v_worker.id, v_worker.sequence + 1);$new$
	]
);

create function public.qorpera_native_surface_request_verification_handback(
	p_profile_id uuid,
	p_session_id uuid,
	p_kind text,
	p_feedback text,
	p_change_id uuid default null
)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
	v_session public.qorpera_surface_sessions%rowtype;
	v_kind text := lower(btrim(coalesce(p_kind, '')));
	v_feedback text := btrim(coalesce(p_feedback, ''));
	v_fix integer;
	v_state text;
	v_last_human_at timestamptz;
	v_now timestamptz := clock_timestamp();
	v_handback_id uuid;
begin
	if p_profile_id is null or p_session_id is null then
		raise exception 'Verification handback requires profileId and sessionId' using errcode = '22023';
	end if;
	if v_kind not in ('verify', 'critic') then
		raise exception 'Verification handback kind must be verify or critic' using errcode = '22023';
	end if;
	if char_length(v_feedback) < 1 or octet_length(v_feedback) > 3800 then
		raise exception 'Verification feedback must be 1..3800 bytes' using errcode = '22023';
	end if;

	select * into v_session
	from public.qorpera_surface_sessions
	where id = p_session_id and profile_id = p_profile_id
	for update;
	if v_session.id is null then
		raise exception 'Surface session not found' using errcode = 'P0002';
	end if;
	if (v_session.state not in ('ready', 'completed') and v_session.verification_request_id is null) or v_session.is_internal then
		raise exception 'Verification handback requires a finished turn' using errcode = '55000';
	end if;
	if p_change_id is not null and not exists (
		select 1 from public.qorpera_surface_changes ch
		where ch.id = p_change_id and ch.session_id = p_session_id and ch.profile_id = p_profile_id
	) then
		raise exception 'Surface change not found in session' using errcode = '22023';
	end if;

	select coalesce(max(m.created_at), '-infinity'::timestamptz) into v_last_human_at
	from public.qorpera_surface_session_messages m
	where m.session_id = p_session_id and m.author_kind in ('member', 'agent');

	select least(count(*) + 1, 4) into v_fix
	from public.qorpera_surface_build_handbacks h
	where h.session_id = p_session_id
		and h.kind in ('verify', 'critic')
		and h.state in ('queued', 'delivered')
		and h.created_at > v_last_human_at;

	if v_fix > 3 then
		v_state := 'capped';
		insert into public.qorpera_surface_build_handbacks(
			profile_id, surface_id, build_id, session_id, change_id, kind, state, fix_number, followup
		)
		values (
			v_session.profile_id, v_session.surface_id, null, v_session.id, p_change_id,
			v_kind, 'capped', 4,
			public.qorpera_surface_utf8_left(v_feedback, 3900)
		)
		returning id into v_handback_id;

		update public.qorpera_surface_sessions
		set state = 'failed', current_activity = null, closed_at = null, updated_at = v_now
		where id = p_session_id;
		insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body)
		values (v_session.profile_id, p_session_id, 'system', 'Verification failed after 3 attempts. ' || v_feedback);
		perform public.qorpera_surface_emit_cofounder_escalation(
			v_session.id,
			'verification_failed',
			'Automated verification reached 3 fix attempts and still found issues: ' || left(v_feedback, 1500),
			null
		);

		return jsonb_build_object(
			'schema', 'qorpera.surface-verification-handback/v1',
			'handbackId', v_handback_id,
			'state', 'capped',
			'fixNumber', 4,
			'maxAttempts', 3
		);
	end if;

	insert into public.qorpera_surface_build_handbacks(
		profile_id, surface_id, build_id, session_id, change_id, kind, state, fix_number, followup,
		queued_at, delivered_at, prior_state, prior_closed_at
	)
	values (
		v_session.profile_id, v_session.surface_id, null, v_session.id, p_change_id,
		v_kind, case when v_session.worker_id is null then 'delivered' else 'queued' end, v_fix,
		public.qorpera_surface_utf8_left(
			'Automated ' || v_kind || ' check found issues to fix before finishing (attempt ' || v_fix::text || ' of 3):'
			|| E'\n\n' || v_feedback,
			3900
		),
		v_now,
		case when v_session.worker_id is null then v_now end,
		'failed',
		null
	)
	returning id into v_handback_id;

	insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body, change_id)
	values (
		v_session.profile_id,
		p_session_id,
		'system',
		'Automated ' || v_kind || ' review (attempt ' || v_fix::text || ' of 3): ' || left(v_feedback, 3500),
		p_change_id
	);

	update public.qorpera_surface_sessions
	set
		state = 'queued',
		pending_steer = false,
		question = null,
		closed_at = null,
		lease_expires_at = null,
		lease_token = null,
		wake_id = case when worker_id is not null then null else wake_id end,
		retry_count = 0,
		updated_at = v_now
	where id = p_session_id;

	return jsonb_build_object(
		'schema', 'qorpera.surface-verification-handback/v1',
		'handbackId', v_handback_id,
		'state', 'queued',
		'fixNumber', v_fix,
		'maxAttempts', 3
	);
end $$;
revoke all on function public.qorpera_native_surface_request_verification_handback(uuid, uuid, text, text, uuid)
	from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_native_surface_request_verification_handback(uuid, uuid, text, text, uuid)
	to service_role;

create function public.qorpera_native_surface_review_turn(
	p_binding jsonb, p_session_id uuid, p_verdict text, p_feedback text
)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
	v_run public.qorpera_execution_runs%rowtype;
	v_session public.qorpera_surface_sessions%rowtype;
	v_summary text;
	v_failure text;
begin
	if p_verdict is null or p_verdict not in ('approve', 'revise')
		or nullif(btrim(p_feedback), '') is null or octet_length(p_feedback) > 3800 then
		raise exception 'Review requires a verdict and 1..3800 bytes of feedback' using errcode = '22023';
	end if;
	v_run := public.qorpera_native_tool_locked_run(p_binding);
	select * into v_session from public.qorpera_surface_sessions
	where profile_id = v_run.profile_id and id = p_session_id for update;
	select e.summary into v_summary
	from public.qorpera_surface_escalations e
	join public.qorpera_wake_occurrences w on w.id = e.wake_id and w.run_id = v_run.id
	where e.id = v_session.verification_request_id and e.reason = 'verification_requested'
		and e.profile_id = v_run.profile_id and e.session_id = p_session_id and e.resolved_at is null
		and w.source_kind = 'surface-escalation' and w.source_id = e.id and w.staff_agent_id = v_run.staff_agent_id
		and v_session.state = 'needs_input' and v_session.review_policy = 'critic'
		for update of e;
	if not found then
		raise exception 'This run has no pending review for the session' using errcode = '42501';
	end if;

	v_failure := public.qorpera_surface_checks_failure(v_session);
	if v_failure is not null or p_verdict = 'revise' then
		return public.qorpera_native_surface_request_verification_handback(
			v_run.profile_id, p_session_id, case when v_failure is null then 'critic' else 'verify' end,
			coalesce(v_failure, btrim(p_feedback)), null
		);
	end if;
	update public.qorpera_surface_sessions
	set state = 'ready', current_activity = null, updated_at = clock_timestamp()
	where id = p_session_id returning * into strict v_session;
	insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body)
	values (v_run.profile_id, p_session_id, 'system', 'Review passed. ' || btrim(p_feedback));
	return public.qorpera_surface_finish_verified_session(v_session, v_summary);
end $$;
revoke all on function public.qorpera_native_surface_review_turn(jsonb, uuid, text, text)
	from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_native_surface_review_turn(jsonb, uuid, text, text) to service_role;

drop function public.qorpera_discard_surface_session(uuid);
create function public.qorpera_discard_surface_session(
	p_session_id uuid,
	p_reason text default null,
	p_category text default null
)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
	v_session public.qorpera_surface_sessions%rowtype;
	v_now timestamptz := clock_timestamp();
	v_change_ids uuid[];
	v_discarded_ids uuid[] := '{}'::uuid[];
	v_locked_worker_ids uuid[] := '{}'::uuid[];
	v_category text := nullif(lower(btrim(coalesce(p_category, ''))), '');
	v_reason text := nullif(left(btrim(coalesce(p_reason, '')), 1000), '');
begin
	if v_category is not null and v_category not in ('wrong_direction', 'visual_quality', 'broken_build', 'conflict', 'superseded', 'other') then
		raise exception 'Discard category is invalid' using errcode = '22023';
	end if;
	select * into v_session from public.qorpera_surface_sessions where id = p_session_id;
	if v_session.id is null then raise exception 'Surface session not found' using errcode = 'P0002'; end if;
	perform public.qorpera_assert_surface_member(v_session.profile_id, true);
	if v_session.state in ('completed', 'discarded') then
		return public.qorpera_surface_session_json(v_session);
	end if;
	if exists (
		select 1 from public.qorpera_surface_explorations e
		where e.id = v_session.exploration_id and e.status = 'open'
	) then
		raise exception 'This session is one of several options; dismiss the options together' using errcode = '55000';
	end if;

	v_locked_worker_ids := public.qorpera_surface_lock_coding_workers_for_sessions(array[p_session_id]);
	perform public.qorpera_surface_cancel_coding_workers(array[p_session_id], 'surface_discarded');

	select * into v_session from public.qorpera_surface_sessions where id = p_session_id for update;
	if v_session.state in ('completed', 'discarded') then
		return public.qorpera_surface_session_json(v_session);
	end if;
	-- WHY: Acquire session -> surface -> change locks in canonical order before silent reconciliation to avoid 40P01 deadlocks.
	perform 1 from public.qorpera_surfaces where id = v_session.surface_id for key share;
	if exists (
		select 1 from public.qorpera_surface_changes ch
		where ch.session_id = p_session_id and ch.status = 'merging'
	) or exists (
		select 1 from public.qorpera_surface_jobs j
		where j.session_id = p_session_id and j.kind <> 'cleanup_session' and j.status in ('queued', 'running')
	) then
		raise exception 'A change from this session is being approved' using errcode = '55000';
	end if;

	with discarded as (
		update public.qorpera_surface_changes
		set status = 'discarded', discard_category = v_category, discard_reason = v_reason, resolved_at = v_now
		where session_id = p_session_id and status in ('staged', 'conflicted')
		returning id
	)
	select coalesce(array_agg(id), '{}'::uuid[]) into v_discarded_ids from discarded;

	select coalesce(array_agg(ch.id), '{}'::uuid[]) into v_change_ids
	from public.qorpera_surface_changes ch
	where ch.session_id = p_session_id;

	update public.qorpera_member_surface_state
	set
		toggled_change_ids = coalesce(
			(select array_agg(t.id order by t.ord) from unnest(toggled_change_ids) with ordinality t(id, ord)
			 where t.id <> all(v_change_ids)),
			'{}'::uuid[]
		),
		active_exploration_session_id = nullif(active_exploration_session_id, p_session_id),
		selected_session_id = nullif(selected_session_id, p_session_id),
		compare_session_ids = array_remove(compare_session_ids, p_session_id)
	where surface_id = v_session.surface_id;

	-- WHY: no wake_id and no lease is what ends a studio run (qorpera_folder_wake_authorized, qorpera_surface_renew_lease).
	update public.qorpera_surface_sessions
	set
		state = case
			when exists (
				select 1 from public.qorpera_surface_changes ch
				where ch.session_id = p_session_id and ch.status = 'merged'
			) then 'completed'
			else 'discarded'
		end,
		pending_steer = false,
		has_active_chat = false,
		question = null,
		lease_token = null,
		lease_expires_at = null,
		wake_id = null,
		current_activity = null,
		discard_category = coalesce(v_category, discard_category),
		discard_reason = coalesce(v_reason, discard_reason),
		closed_at = v_now,
		updated_at = v_now
	where id = p_session_id
	returning * into v_session;

	if v_session.state = 'discarded' then
		perform public.qorpera_surface_archive_locked_coding_workers(v_locked_worker_ids, 'surface_discarded');
		perform public.qorpera_surface_enqueue_session_cleanup(p_session_id, auth.uid());
	end if;

	if coalesce(cardinality(v_discarded_ids), 0) > 0 then
		perform public.qorpera_surface_enqueue_standalone_dependents(v_session.surface_id, v_discarded_ids);
	end if;

	return public.qorpera_surface_session_json(v_session);
end $$;
revoke all on function public.qorpera_discard_surface_session(uuid, text, text)
	from public, anon, qorpera_secret_broker;
grant execute on function public.qorpera_discard_surface_session(uuid, text, text)
	to authenticated, service_role;

drop function public.qorpera_discard_surface_change(uuid);
create function public.qorpera_discard_surface_change(
	p_change_id uuid,
	p_reason text default null,
	p_category text default null
)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
	v_lookup record;
	v_change public.qorpera_surface_changes%rowtype;
	v_surface public.qorpera_surfaces%rowtype;
	v_session public.qorpera_surface_sessions%rowtype;
	v_discarded_count integer := 0;
	v_survivor_ids uuid[];
	v_locked_worker_ids uuid[] := '{}'::uuid[];
	v_was_discarded boolean := false;
	v_user_id uuid;
	v_category text := nullif(lower(btrim(coalesce(p_category, ''))), '');
	v_reason text := nullif(left(btrim(coalesce(p_reason, '')), 1000), '');
	v_suffix text := '';
begin
	if v_category is not null and v_category not in ('wrong_direction', 'visual_quality', 'broken_build', 'conflict', 'superseded', 'other') then
		raise exception 'Discard category is invalid' using errcode = '22023';
	end if;
	select session_id, surface_id, profile_id into v_lookup
	from public.qorpera_surface_changes
	where id = p_change_id;
	if v_lookup.session_id is null then raise exception 'Change not found' using errcode = 'P0002'; end if;
	v_user_id := public.qorpera_assert_surface_member(v_lookup.profile_id, true);

	v_locked_worker_ids := public.qorpera_surface_lock_coding_workers_for_sessions(array[v_lookup.session_id]);

	-- WHY: Acquire session -> surface -> change locks in canonical order before silent reconciliation to avoid 40P01 deadlocks.
	select (state = 'discarded') into v_was_discarded
	from public.qorpera_surface_sessions where id = v_lookup.session_id for update;
	select * into v_surface from public.qorpera_surfaces where id = v_lookup.surface_id for key share;
	perform 1 from public.qorpera_surface_changes where session_id = v_lookup.session_id order by seq asc, id asc for update;
	select * into v_change from public.qorpera_surface_changes where id = p_change_id for update;
	if v_change.id is null then raise exception 'Change not found' using errcode = 'P0002'; end if;

	update public.qorpera_surface_changes
	set status = 'discarded', discard_category = v_category, discard_reason = v_reason, resolved_at = clock_timestamp()
	where id = p_change_id and status in ('staged', 'conflicted');
	get diagnostics v_discarded_count = row_count;

	if v_discarded_count > 0 and v_change.option_group_key is not null then
		select coalesce(array_agg(ch.id), '{}'::uuid[])
		into v_survivor_ids
		from public.qorpera_surface_changes ch
		where ch.session_id = v_change.session_id
			and ch.option_group_key = v_change.option_group_key
			and ch.status in ('staged', 'conflicted');

		if cardinality(v_survivor_ids) = 1 then
			update public.qorpera_surface_changes
			set option_group_key = null, option_group_title = null
			where id = v_survivor_ids[1];
		end if;
	end if;

	update public.qorpera_member_surface_state
	set toggled_change_ids = array_remove(toggled_change_ids, p_change_id)
	where surface_id = v_change.surface_id;

	if v_discarded_count > 0 then
		perform public.qorpera_surface_enqueue_standalone_dependents(v_change.surface_id, array[p_change_id]);

		if v_category is not null or v_reason is not null then
			v_suffix := ' (' || coalesce(v_category, 'reason')
				|| case when v_reason is not null then ': ' || left(v_reason, 240) else '' end || ')';
		end if;

		insert into public.qorpera_surface_session_messages(
			profile_id, session_id, author_kind, author_user_id, body, change_id
		)
		values (
			v_change.profile_id,
			v_change.session_id,
			'system',
			v_user_id,
			case when v_change.option_group_key is not null then 'Discarded option: ' else 'Discarded change: ' end
				|| v_change.title || v_suffix,
			v_change.id
		);

		update public.qorpera_surface_sessions
		set updated_at = clock_timestamp()
		where id = v_change.session_id;
	end if;

	v_session := public.qorpera_evaluate_surface_session_lifecycle(v_change.session_id);
	if not coalesce(v_was_discarded, false) and v_session.state = 'discarded' then
		perform public.qorpera_surface_archive_locked_coding_workers(v_locked_worker_ids, 'surface_discarded');
		perform public.qorpera_surface_enqueue_session_cleanup(v_session.id, auth.uid());
	end if;
	return public.qorpera_surface_session_json(v_session);
end $$;
revoke all on function public.qorpera_discard_surface_change(uuid, text, text)
	from public, anon, qorpera_secret_broker;
grant execute on function public.qorpera_discard_surface_change(uuid, text, text)
	to authenticated, service_role;

drop function public.qorpera_discard_exploration(uuid);
create function public.qorpera_discard_exploration(
	p_exploration_id uuid,
	p_reason text default null,
	p_category text default null
)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
	v_exploration public.qorpera_surface_explorations%rowtype;
	v_discarded_ids uuid[] := '{}'::uuid[];
	v_discarded_session_id uuid;
	v_category text := nullif(lower(btrim(coalesce(p_category, ''))), '');
	v_reason text := nullif(left(btrim(coalesce(p_reason, '')), 1000), '');
begin
	if v_category is not null and v_category not in ('wrong_direction', 'visual_quality', 'broken_build', 'conflict', 'superseded', 'other') then
		raise exception 'Discard category is invalid' using errcode = '22023';
	end if;
	select * into v_exploration from public.qorpera_surface_explorations where id = p_exploration_id for update;
	if v_exploration.id is null then raise exception 'Exploration not found' using errcode = 'P0002'; end if;
	perform public.qorpera_assert_surface_member(v_exploration.profile_id, true);
	if v_exploration.status <> 'open' then
		raise exception 'Exploration is no longer open' using errcode = '55000';
	end if;

	perform public.qorpera_surface_archive_coding_workers(
		(select coalesce(array_agg(s.id), '{}'::uuid[])
		 from public.qorpera_surface_sessions s
		 where s.exploration_id = p_exploration_id),
		'surface_discarded'
	);
	-- WHY: Acquire session -> surface -> change locks in canonical order before silent reconciliation to avoid 40P01 deadlocks.
	perform 1 from public.qorpera_surface_sessions where exploration_id = p_exploration_id order by id asc for update;
	perform 1 from public.qorpera_surfaces where id = v_exploration.surface_id for key share;
	with discarded as (
		update public.qorpera_surface_changes
		set status = 'discarded', discard_category = v_category, discard_reason = v_reason, resolved_at = clock_timestamp()
		where session_id in (
			select id from public.qorpera_surface_sessions where exploration_id = p_exploration_id
		) and status in ('staged', 'conflicted')
		returning id
	)
	select coalesce(array_agg(id), '{}'::uuid[]) into v_discarded_ids from discarded;

	update public.qorpera_surface_sessions
	set state = 'discarded', pending_steer = false, has_active_chat = false, lease_token = null, lease_expires_at = null, wake_id = null,
		discard_category = coalesce(v_category, discard_category),
		discard_reason = coalesce(v_reason, discard_reason),
		closed_at = clock_timestamp(), updated_at = clock_timestamp()
	where exploration_id = p_exploration_id;

	for v_discarded_session_id in
		select s.id from public.qorpera_surface_sessions s
		where s.exploration_id = p_exploration_id and s.state = 'discarded'
		order by s.id
	loop
		perform public.qorpera_surface_enqueue_session_cleanup(v_discarded_session_id, auth.uid());
	end loop;

	update public.qorpera_surface_explorations
	set status = 'discarded', discard_category = v_category, discard_reason = v_reason, resolved_at = clock_timestamp()
	where id = p_exploration_id
	returning * into v_exploration;

	update public.qorpera_member_surface_state
	set active_exploration_session_id = null, compare_session_ids = '{}'::uuid[]
	where surface_id = v_exploration.surface_id;

	if coalesce(cardinality(v_discarded_ids), 0) > 0 then
		perform public.qorpera_surface_enqueue_standalone_dependents(v_exploration.surface_id, v_discarded_ids);
	end if;

	return jsonb_build_object(
		'id', v_exploration.id,
		'surfaceId', v_exploration.surface_id,
		'status', v_exploration.status,
		'resolvedAt', v_exploration.resolved_at
	);
end $$;
revoke all on function public.qorpera_discard_exploration(uuid, text, text)
	from public, anon, qorpera_secret_broker;
grant execute on function public.qorpera_discard_exploration(uuid, text, text)
	to authenticated, service_role;

drop function public.qorpera_discard_surface_option_group(uuid, text);
create function public.qorpera_discard_surface_option_group(
	p_session_id uuid,
	p_option_group_key text,
	p_reason text default null,
	p_category text default null
)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
	v_profile_id uuid;
	v_session public.qorpera_surface_sessions%rowtype;
	v_key text := nullif(lower(btrim(coalesce(p_option_group_key, ''))), '');
	v_discarded_ids uuid[] := '{}'::uuid[];
	v_locked_worker_ids uuid[] := '{}'::uuid[];
	v_was_discarded boolean := false;
	v_user_id uuid;
	v_discarded_titles text;
	v_category text := nullif(lower(btrim(coalesce(p_category, ''))), '');
	v_reason text := nullif(left(btrim(coalesce(p_reason, '')), 1000), '');
	v_suffix text := '';
begin
	if v_key is null or char_length(v_key) > 80 or v_key !~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' then
		raise exception 'Invalid option group key' using errcode = '22023';
	end if;
	if v_category is not null and v_category not in ('wrong_direction', 'visual_quality', 'broken_build', 'conflict', 'superseded', 'other') then
		raise exception 'Discard category is invalid' using errcode = '22023';
	end if;

	select profile_id into v_profile_id from public.qorpera_surface_sessions where id = p_session_id;
	if v_profile_id is null then raise exception 'Surface session not found' using errcode = 'P0002'; end if;
	v_user_id := public.qorpera_assert_surface_member(v_profile_id, true);

	v_locked_worker_ids := public.qorpera_surface_lock_coding_workers_for_sessions(array[p_session_id]);

	-- WHY: Acquire session -> surface -> change locks in canonical order before silent reconciliation to avoid 40P01 deadlocks.
	select * into v_session from public.qorpera_surface_sessions where id = p_session_id for update;
	v_was_discarded := (v_session.state = 'discarded');
	if v_session.id is null then raise exception 'Surface session not found' using errcode = 'P0002'; end if;
	perform 1 from public.qorpera_surfaces where id = v_session.surface_id for key share;
	perform 1 from public.qorpera_surface_changes where session_id = v_session.id order by seq asc, id asc for update;

	with dropped as (
		update public.qorpera_surface_changes ch
		set status = 'discarded', discard_category = v_category, discard_reason = v_reason, resolved_at = clock_timestamp()
		where ch.session_id = p_session_id
			and ch.option_group_key = v_key
			and ch.status in ('staged', 'conflicted')
		returning ch.id, ch.seq, ch.title
	)
	select
		coalesce(array_agg(id order by seq asc, id asc), '{}'::uuid[]),
		string_agg(title, ', ' order by seq asc, id asc)
	into v_discarded_ids, v_discarded_titles
	from dropped;

	if cardinality(v_discarded_ids) > 0 then
		update public.qorpera_member_surface_state
		set toggled_change_ids = array(
			select cid from unnest(toggled_change_ids) as cid where not (cid = any(v_discarded_ids))
		)
		where surface_id = v_session.surface_id;

		perform public.qorpera_surface_enqueue_standalone_dependents(v_session.surface_id, v_discarded_ids);

		if v_category is not null or v_reason is not null then
			v_suffix := ' (' || coalesce(v_category, 'reason')
				|| case when v_reason is not null then ': ' || left(v_reason, 240) else '' end || ')';
		end if;

		insert into public.qorpera_surface_session_messages(
			profile_id, session_id, author_kind, author_user_id, body, change_id
		)
		values (
			v_session.profile_id,
			v_session.id,
			'system',
			v_user_id,
			case
				when cardinality(v_discarded_ids) = 1
					then 'Discarded option: ' || left(coalesce(v_discarded_titles, v_key), 400) || v_suffix
				else 'Discarded options: ' || left(coalesce(v_discarded_titles, v_key), 400) || v_suffix
			end,
			case when cardinality(v_discarded_ids) = 1 then v_discarded_ids[1] else null end
		);

		update public.qorpera_surface_sessions
		set updated_at = clock_timestamp()
		where id = p_session_id;
	end if;

	v_session := public.qorpera_evaluate_surface_session_lifecycle(v_session.id);
	if not coalesce(v_was_discarded, false) and v_session.state = 'discarded' then
		perform public.qorpera_surface_archive_locked_coding_workers(v_locked_worker_ids, 'surface_discarded');
		perform public.qorpera_surface_enqueue_session_cleanup(v_session.id, auth.uid());
	end if;
	return public.qorpera_surface_session_json(v_session);
end $$;
revoke all on function public.qorpera_discard_surface_option_group(uuid, text, text, text)
	from public, anon, qorpera_secret_broker;
grant execute on function public.qorpera_discard_surface_option_group(uuid, text, text, text)
	to authenticated, service_role;

select pg_temp.sp1_patch(
	'public.qorpera_record_runtime_observation(uuid,jsonb)'::regprocedure,
	array[
		$old$'place_phone_call','read_phone_call','more_tools',$old$,
		$new$'place_phone_call','read_phone_call','more_tools','claude_code_tool','home_command','web_search','turn_correction','recovery_attempt','subagent_run','inspect_surface_session','cancel_surface_session_turn','verify_surface_session',$new$
	]
);

create table public.qorpera_run_telemetry_summary (
	run_id uuid primary key references public.qorpera_execution_runs(id) on delete cascade,
	profile_id uuid not null references public.qorpera_profiles(id) on delete cascade,
	environment_id uuid not null references public.qorpera_company_environments(id) on delete cascade,
	causal_root_id uuid,
	parent_run_id uuid references public.qorpera_execution_runs(id) on delete set null,
	session_id uuid,
	surface_session_id uuid references public.qorpera_surface_sessions(id) on delete set null,
	harness text not null check (harness in ('codex', 'gemini', 'claude-code')),
	model text check (model is null or char_length(model) <= 120),
	run_kind text not null check (run_kind in ('company', 'surface', 'coding', 'claude-worker', 'light-ask')),
	input_tokens bigint not null default 0 check (input_tokens >= 0),
	output_tokens bigint not null default 0 check (output_tokens >= 0),
	cached_input_tokens bigint not null default 0 check (cached_input_tokens >= 0),
	cache_write_input_tokens bigint not null default 0 check (cache_write_input_tokens >= 0),
	reasoning_output_tokens bigint not null default 0 check (reasoning_output_tokens >= 0),
	total_tokens bigint not null default 0 check (total_tokens >= 0),
	total_cost_usd numeric(12, 6) check (total_cost_usd is null or total_cost_usd >= 0),
	duration_ms integer check (duration_ms is null or duration_ms >= 0),
	api_duration_ms integer check (api_duration_ms is null or api_duration_ms >= 0),
	ttft_ms integer check (ttft_ms is null or ttft_ms >= 0),
	turns integer not null default 0 check (turns >= 0),
	tool_calls integer not null default 0 check (tool_calls >= 0),
	subagent_calls integer not null default 0 check (subagent_calls >= 0),
	max_subagent_depth smallint not null default 0 check (max_subagent_depth between 0 and 16),
	permission_denials integer not null default 0 check (permission_denials >= 0),
	turn_corrections integer not null default 0 check (turn_corrections >= 0),
	recovery_attempts integer not null default 0 check (recovery_attempts >= 0),
	outcome text not null check (outcome in ('succeeded', 'failed', 'blocked', 'cancelled', 'needs_input')),
	error_code text check (error_code is null or error_code ~ '^[A-Za-z0-9_.:-]{1,100}$'),
	step_highlights jsonb not null default '[]'::jsonb
		check (jsonb_typeof(step_highlights) = 'array' and jsonb_array_length(step_highlights) <= 64 and pg_column_size(step_highlights) <= 16384),
	created_at timestamptz not null default clock_timestamp(),
	updated_at timestamptz not null default clock_timestamp()
);

create index qorpera_run_telemetry_summary_profile_idx
	on public.qorpera_run_telemetry_summary(profile_id, created_at desc);
create index qorpera_run_telemetry_summary_causal_idx
	on public.qorpera_run_telemetry_summary(causal_root_id, created_at asc)
	where causal_root_id is not null;
create index qorpera_run_telemetry_summary_surface_idx
	on public.qorpera_run_telemetry_summary(surface_session_id, created_at desc)
	where surface_session_id is not null;

alter table public.qorpera_run_telemetry_summary enable row level security;
revoke all on public.qorpera_run_telemetry_summary
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create function public.qorpera_record_run_telemetry_summary(
	p_binding jsonb,
	p_summary jsonb
)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
	v_run public.qorpera_execution_runs%rowtype;
	v_causal_root_id uuid := null;
	v_parent_run_id uuid := null;
	v_surface_session_id uuid := null;
	v_harness text;
	v_model text;
	v_run_kind text;
	v_outcome text;
	v_error_code text;
	v_cost numeric(12, 6);
	v_steps jsonb;
	v_now timestamptz := clock_timestamp();
begin
	if auth.role() is distinct from 'service_role' then
		raise exception 'Run telemetry summary is the runtime''s' using errcode = '42501';
	end if;
	v_run := public.qorpera_native_tool_locked_run(p_binding);

	if p_summary is null or jsonb_typeof(p_summary) <> 'object' then
		raise exception 'Telemetry summary must be a JSON object' using errcode = '22023';
	end if;

	v_harness := lower(btrim(coalesce(p_summary ->> 'harness', '')));
	v_run_kind := lower(btrim(coalesce(p_summary ->> 'runKind', '')));
	v_outcome := lower(btrim(coalesce(p_summary ->> 'outcome', '')));
	v_model := nullif(left(btrim(coalesce(p_summary ->> 'model', '')), 120), '');
	v_error_code := nullif(btrim(coalesce(p_summary ->> 'errorCode', '')), '');
	v_steps := coalesce(p_summary -> 'stepHighlights', '[]'::jsonb);

	if v_harness not in ('codex', 'gemini', 'claude-code')
		or v_run_kind not in ('company', 'surface', 'coding', 'claude-worker', 'light-ask')
		or v_outcome not in ('succeeded', 'failed', 'blocked', 'cancelled', 'needs_input')
		or (v_error_code is not null and v_error_code !~ '^[A-Za-z0-9_.:-]{1,100}$')
		or jsonb_typeof(v_steps) <> 'array'
		or jsonb_array_length(v_steps) > 64
		or pg_column_size(v_steps) > 16384 then
		raise exception 'Telemetry summary fields are invalid' using errcode = '22023';
	end if;

	if p_summary ? 'totalCostUsd' and p_summary -> 'totalCostUsd' <> 'null'::jsonb then
		if jsonb_typeof(p_summary -> 'totalCostUsd') <> 'number' then
			raise exception 'totalCostUsd must be numeric' using errcode = '22023';
		end if;
		v_cost := round((p_summary ->> 'totalCostUsd')::numeric, 6);
		if v_cost < 0 or v_cost > 999999 then
			raise exception 'totalCostUsd out of range' using errcode = '22023';
		end if;
	end if;

	if v_run.source_kind = 'wake' and v_run.source_id is not null then
		select wk.causal_root_id, wk.parent_run_id
		into v_causal_root_id, v_parent_run_id
		from public.qorpera_wake_occurrences wk
		where wk.id = v_run.source_id;
	end if;

	if p_summary ? 'surfaceSessionId' and p_summary -> 'surfaceSessionId' <> 'null'::jsonb then
		if coalesce(p_summary ->> 'surfaceSessionId', '') ~ '^[0-9a-fA-F-]{36}$' then
			select s.id into v_surface_session_id
			from public.qorpera_surface_sessions s
			where s.id = (p_summary ->> 'surfaceSessionId')::uuid and s.profile_id = v_run.profile_id;
		end if;
	end if;

	insert into public.qorpera_run_telemetry_summary(
		run_id, profile_id, environment_id, causal_root_id, parent_run_id, session_id, surface_session_id,
		harness, model, run_kind,
		input_tokens, output_tokens, cached_input_tokens, cache_write_input_tokens, reasoning_output_tokens, total_tokens,
		total_cost_usd, duration_ms, api_duration_ms, ttft_ms,
		turns, tool_calls, subagent_calls, max_subagent_depth, permission_denials, turn_corrections, recovery_attempts,
		outcome, error_code, step_highlights, created_at, updated_at
	)
	values (
		v_run.id, v_run.profile_id, v_run.environment_id, v_causal_root_id, v_parent_run_id, v_run.session_id, v_surface_session_id,
		v_harness, v_model, v_run_kind,
		greatest(0, coalesce((p_summary ->> 'inputTokens')::bigint, 0)),
		greatest(0, coalesce((p_summary ->> 'outputTokens')::bigint, 0)),
		greatest(0, coalesce((p_summary ->> 'cachedInputTokens')::bigint, 0)),
		greatest(0, coalesce((p_summary ->> 'cacheWriteInputTokens')::bigint, 0)),
		greatest(0, coalesce((p_summary ->> 'reasoningOutputTokens')::bigint, 0)),
		greatest(0, coalesce((p_summary ->> 'totalTokens')::bigint, 0)),
		v_cost,
		case when p_summary -> 'durationMs' is not null and p_summary -> 'durationMs' <> 'null'::jsonb
			then greatest(0, least(2147483647, (p_summary ->> 'durationMs')::bigint))::integer else null end,
		case when p_summary -> 'apiDurationMs' is not null and p_summary -> 'apiDurationMs' <> 'null'::jsonb
			then greatest(0, least(2147483647, (p_summary ->> 'apiDurationMs')::bigint))::integer else null end,
		case when p_summary -> 'ttftMs' is not null and p_summary -> 'ttftMs' <> 'null'::jsonb
			then greatest(0, least(2147483647, (p_summary ->> 'ttftMs')::bigint))::integer else null end,
		greatest(0, least(100000, coalesce((p_summary ->> 'turns')::integer, 0))),
		greatest(0, least(100000, coalesce((p_summary ->> 'toolCalls')::integer, 0))),
		greatest(0, least(100000, coalesce((p_summary ->> 'subagentCalls')::integer, 0))),
		greatest(0, least(16, coalesce((p_summary ->> 'maxSubagentDepth')::integer, 0)))::smallint,
		greatest(0, least(100000, coalesce((p_summary ->> 'permissionDenials')::integer, 0))),
		greatest(0, least(1000, coalesce((p_summary ->> 'turnCorrections')::integer, 0))),
		greatest(0, least(1000, coalesce((p_summary ->> 'recoveryAttempts')::integer, 0))),
		v_outcome, v_error_code, v_steps, v_now, v_now
	)
	on conflict (run_id) do update set
		surface_session_id = coalesce(excluded.surface_session_id, public.qorpera_run_telemetry_summary.surface_session_id),
		model = coalesce(excluded.model, public.qorpera_run_telemetry_summary.model),
		input_tokens = greatest(public.qorpera_run_telemetry_summary.input_tokens, excluded.input_tokens),
		output_tokens = greatest(public.qorpera_run_telemetry_summary.output_tokens, excluded.output_tokens),
		cached_input_tokens = greatest(public.qorpera_run_telemetry_summary.cached_input_tokens, excluded.cached_input_tokens),
		cache_write_input_tokens = greatest(public.qorpera_run_telemetry_summary.cache_write_input_tokens, excluded.cache_write_input_tokens),
		reasoning_output_tokens = greatest(public.qorpera_run_telemetry_summary.reasoning_output_tokens, excluded.reasoning_output_tokens),
		total_tokens = greatest(public.qorpera_run_telemetry_summary.total_tokens, excluded.total_tokens),
		total_cost_usd = coalesce(excluded.total_cost_usd, public.qorpera_run_telemetry_summary.total_cost_usd),
		duration_ms = coalesce(excluded.duration_ms, public.qorpera_run_telemetry_summary.duration_ms),
		api_duration_ms = coalesce(excluded.api_duration_ms, public.qorpera_run_telemetry_summary.api_duration_ms),
		ttft_ms = coalesce(excluded.ttft_ms, public.qorpera_run_telemetry_summary.ttft_ms),
		turns = greatest(public.qorpera_run_telemetry_summary.turns, excluded.turns),
		tool_calls = greatest(public.qorpera_run_telemetry_summary.tool_calls, excluded.tool_calls),
		subagent_calls = greatest(public.qorpera_run_telemetry_summary.subagent_calls, excluded.subagent_calls),
		max_subagent_depth = greatest(public.qorpera_run_telemetry_summary.max_subagent_depth, excluded.max_subagent_depth),
		permission_denials = greatest(public.qorpera_run_telemetry_summary.permission_denials, excluded.permission_denials),
		turn_corrections = greatest(public.qorpera_run_telemetry_summary.turn_corrections, excluded.turn_corrections),
		recovery_attempts = greatest(public.qorpera_run_telemetry_summary.recovery_attempts, excluded.recovery_attempts),
		outcome = excluded.outcome,
		error_code = excluded.error_code,
		step_highlights = case when jsonb_array_length(excluded.step_highlights) > 0 then excluded.step_highlights else public.qorpera_run_telemetry_summary.step_highlights end,
		updated_at = v_now;

	return jsonb_build_object('schema', 'qorpera.run-telemetry-summary/v1', 'runId', v_run.id, 'recorded', true);
end $$;
revoke all on function public.qorpera_record_run_telemetry_summary(jsonb, jsonb)
	from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_record_run_telemetry_summary(jsonb, jsonb)
	to service_role;

insert into public.qorpera_native_host_calls(name, scope) values
	('qorpera_native_surface_cancel_session_turn', 'profile'),
	('qorpera_native_surface_inspect_session', 'profile'),
	('qorpera_native_surface_request_verification_handback', 'profile'),
	('qorpera_native_surface_review_turn', 'binding'),
	('qorpera_record_run_telemetry_summary', 'binding')
on conflict (name) do nothing;

do $$
declare
	v_owner name;
	v_bad text;
begin
	for v_owner in
		select distinct pg_get_userbyid(proowner)
		from pg_proc
		where oid = any(array[
			'public.qorpera_surface_emit_cofounder_escalation(uuid,text,text,jsonb)'::regprocedure,
			'public.qorpera_pin_wake_occurrence()'::regprocedure,
			'public.qorpera_surface_complete_session_turn(uuid,text,text,jsonb,text[],text,uuid)'::regprocedure,
			'public.qorpera_surface_trigger_automation(uuid)'::regprocedure,
			'public.qorpera_native_surface_start_session(uuid,uuid,text,text,text,text,integer,text,text[],text,boolean,uuid,uuid,uuid,text)'::regprocedure,
			'public.qorpera_reply_surface_session_with_images(uuid,text,boolean,uuid,jsonb,uuid,text)'::regprocedure,
			'public.qorpera_native_surface_cancel_session_turn(uuid,uuid,text)'::regprocedure,
			'public.qorpera_native_surface_inspect_session(uuid,uuid)'::regprocedure,
			'public.qorpera_native_surface_request_verification_handback(uuid,uuid,text,text,uuid)'::regprocedure,
			'public.qorpera_record_run_telemetry_summary(jsonb,jsonb)'::regprocedure
		])
	loop
		if v_owner in ('anon', 'authenticated', 'service_role', 'qorpera_secret_broker') then
			raise exception '20260930981000 function has an API owner: %', v_owner;
		end if;
		execute format('grant select on public.qorpera_profile_staff, public.qorpera_surface_previews, public.qorpera_surface_session_artifacts, public.qorpera_surface_build_handbacks, public.qorpera_wake_occurrences, public.qorpera_surface_sessions, public.qorpera_surfaces, public.qorpera_surface_changes, public.qorpera_surface_session_messages to %I', v_owner);
		execute format('grant select, insert, update on public.qorpera_run_telemetry_summary, public.qorpera_surface_build_handbacks, public.qorpera_surface_escalations to %I', v_owner);
		execute format('grant execute on function public.qorpera_surface_checks_failure(public.qorpera_surface_sessions), public.qorpera_surface_finish_verified_session(public.qorpera_surface_sessions,text), public.qorpera_surface_completion_wake_ready(), public.qorpera_service_start_surface_session(uuid,uuid,text,text,text,text,integer,text,text[],text,boolean,uuid,uuid,uuid,text), public.qorpera_reply_surface_session(uuid,text,boolean,uuid,text), public.qorpera_surface_emit_cofounder_escalation(uuid,text,text,jsonb), public.qorpera_native_surface_request_verification_handback(uuid,uuid,text,text,uuid) to %I', v_owner);
	end loop;

	select string_agg(p.oid::regprocedure::text, ', ')
	into v_bad
	from pg_proc as p
	join sp1_before as b on b.oid = p.oid
	where p.pronamespace = 'public'::regnamespace
		and b.fields is distinct from (to_jsonb(p) - 'prosrc');
	if v_bad is not null then
		raise exception '20260930981000 changed function metadata on: %', v_bad;
	end if;
end $$;

drop function pg_temp.sp1_patch(regprocedure, text[]);
drop function pg_temp.sp1_apply(text, text, text[]);
drop table sp1_before;
