set local lock_timeout = '3s';

do $$ begin
	if (select count(*) from pg_attribute where (attrelid, attname) in (('public.qorpera_surfaces'::regclass, 'applies_directly'),
		('public.qorpera_surface_sessions'::regclass, 'applies_directly'))) <> 2 then
		raise exception '20261001502000 needs 20261001007000'; end if;
end $$;

create type public.qorpera_set_off as (cause text, parent_run_id uuid, said_yes boolean);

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
returns table(commit_id uuid, hired_at timestamptz, run_id uuid, by_agent boolean, said_yes boolean)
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
	select made.id, made.created_at, coalesce(made.run_id, made.turn_run_id), made.actor_kind = 'staff_agent',
		made.approver_user_id is not null from made limit 1
$$;

create function public.qorpera_routine_set_off_by(p_wake public.qorpera_wake_occurrences)
returns text language sql stable security definer set search_path = '' as $$
	select case when p_wake.wake_kind is distinct from 'routine' then null
		when p_wake.source_kind in ('event', 'app-unhealthy') then 'event'
		when p_wake.source_kind = 'schedule' then (
			select case when strpos(version.prompt, 'members approved work you started') > 0 then 'answered'
				when exists (select 1 from jsonb_array_elements(version.triggers) as each(trigger) where trigger ->> 'kind' = 'schedule')
					or exists (select 1 from public.qorpera_surface_automations as automation where automation.routine_id = p_wake.routine_id)
					then 'self' end
			from public.qorpera_cloud_routine_versions as version
			where version.routine_id = p_wake.routine_id and version.version = p_wake.routine_version) end
$$;

create function public.qorpera_run_set_off_by(p_run_id uuid)
returns public.qorpera_set_off
language plpgsql stable security definer set search_path = ''
as $$
declare
	v_run public.qorpera_execution_runs%rowtype;
	v_wake public.qorpera_wake_occurrences%rowtype;
	v_message boolean; v_yes boolean; v_answer boolean; v_kickoff boolean;
	v_parent uuid; v_who text; v_session public.qorpera_surface_sessions; v_set_off public.qorpera_set_off;
	v_asked constant public.qorpera_set_off := row('asked', null, false)::public.qorpera_set_off;
begin
	select * into v_run from public.qorpera_execution_runs where id = p_run_id;
	if not found then return v_asked; end if;
	select * into v_wake from public.qorpera_wake_occurrences where run_id = p_run_id;
	select bool_or(input.kind = 'user_message' and input.body ->> 'schema' is distinct from 'qorpera.interaction-answer/v1'),
		bool_or(input.kind = 'user_message' and input.body ->> 'schema' = 'qorpera.interaction-answer/v1'
			and (input.body ->> 'surface' = 'approval' and input.body ->> 'outcome' = 'approved') is true),
		bool_or(input.kind = 'user_message' and input.body ->> 'schema' = 'qorpera.interaction-answer/v1'
			and (input.body ->> 'surface' = 'approval' and input.body ->> 'outcome' = 'approved') is not true),
		bool_or(input.kind = 'kickoff')
	into v_message, v_yes, v_answer, v_kickoff
	from (select id from unnest(v_run.input_ids) as given(id)
		union select v_wake.source_id where v_wake.source_kind in ('input', 'room')
		union select id from public.qorpera_session_inputs where execution_run_id = p_run_id) as own
	join public.qorpera_session_inputs as input on input.id = own.id;
	if v_message then return v_asked; end if;
	select coalesce(v_yes, false) or coalesce(bool_or(review.answer <> 'deny' and review.consumed_run_id = p_run_id), false),
		coalesce(v_answer, false) or coalesce(bool_or(review.answer = 'deny' and review.answered_at <= coalesce(job.finished_at, clock_timestamp())), false)
	into v_yes, v_answer
	from public.qorpera_runner_jobs as job left join public.qorpera_action_reviews as review on review.run_id = p_run_id and review.answer is not null
	where job.id = v_run.job_id;
	if v_answer then return row('answered', null, false)::public.qorpera_set_off; end if;
	if (v_wake.source_kind = 'worker-dispatch' and exists (select 1 from public.qorpera_coding_session_turns as turn
			where turn.worker_id = v_wake.source_id and turn.occurrence_id = v_wake.id and turn.input_from = 'member'))
		or (v_wake.source_kind = 'code-change' and exists (select 1 from public.qorpera_coding_session_turns as turn
			where turn.worker_id = case when v_wake.payload ->> 'workerId' ~ '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
				then (v_wake.payload ->> 'workerId')::uuid end and turn.input_from = 'member'))
		or (v_wake.source_kind = 'company-file' and exists (select 1 from public.qorpera_folder_commits as saved
			where saved.id = any (public.qorpera_folder_file_wake_commits(v_wake)) and saved.actor_kind is distinct from 'staff_agent')) then
		return v_asked;
	end if;
	v_session := public.qorpera_run_surface_session(p_run_id);
	if v_session.is_internal and v_wake.source_kind <> 'surface-escalation' then return row('internal', null, false)::public.qorpera_set_off; end if;
	if v_session.id is not null then
		v_set_off := public.qorpera_surface_session_set_off_by(v_session.id);
		return row(v_set_off.cause, v_set_off.parent_run_id, v_set_off.said_yes or v_yes)::public.qorpera_set_off;
	end if;
	if v_wake.source_kind = 'human-task' then
		select case when mark.reason = 'overdue' then 'event' when saved.actor_kind = 'member' then 'answered' end,
			case when saved.actor_kind = 'staff_agent' then coalesce(saved.run_id, saved.turn_run_id) end
		into v_who, v_parent
		from public.qorpera_folder_human_task_wakes as mark
		left join public.qorpera_folder_commits as saved on saved.id = mark.commit_id
		where mark.environment_id = v_wake.environment_id and mark.task_id = v_wake.source_id and mark.wake_id = v_wake.id;
		return case when v_who is not null then row(v_who, null, v_yes)::public.qorpera_set_off
			when v_parent <> p_run_id then row(null, v_parent, v_yes)::public.qorpera_set_off else v_asked end;
	end if;
	if v_wake.parent_run_id is not null and v_wake.parent_run_id <> p_run_id then
		return row(null, v_wake.parent_run_id, v_yes)::public.qorpera_set_off;
	end if;
	if v_wake.origin_run_id is not null and v_wake.origin_run_id <> p_run_id then
		return row(null, v_wake.origin_run_id, v_yes)::public.qorpera_set_off;
	end if;
	if v_kickoff then
		select hire.run_id, v_yes or hire.said_yes into v_parent, v_yes from public.qorpera_agent_hired_by_run(v_run.environment_id, v_run.staff_agent_id) as hire;
		return case when v_parent is not null and v_parent <> p_run_id
			then row(null, v_parent, v_yes)::public.qorpera_set_off else v_asked end;
	end if;
	v_who := public.qorpera_routine_set_off_by(v_wake);
	return case when v_who is null then v_asked else row(v_who, null, v_yes)::public.qorpera_set_off end;
end
$$;

create function public.qorpera_self_building_word(p_list text, p_text text)
returns text language sql immutable set search_path = '' as $$
	-- WHY: every word the report takes from a row passes here and comes back from a list below, never as it was given.
	select case p_list
		when 'tool' then coalesce((select known.word from unnest(array[
			'add_review_rule', 'apply_proposal', 'archive_surface', 'ask_member', 'cancel_surface_session_turn', 'coding_ask',
			'coding_cancel_command', 'coding_finish', 'coding_publish_artifact', 'coding_read_command', 'coding_record_change',
			'coding_report_progress', 'coding_run_command', 'coding_subworktree_cleanup', 'coding_subworktree_create',
			'coding_subworktree_diff', 'coding_subworktree_merge', 'coding_view_attachment', 'coding_workspace', 'company_account',
			'company_delete', 'company_edit', 'company_mkdir', 'company_move', 'company_write', 'compose_surface_layout', 'computer_browser',
			'computer_desktop', 'computer_screen', 'computer_screenshot', 'computer_shell', 'computer_start', 'configure_surface_runtime',
			'create_group_chat', 'create_surface', 'data_apply', 'data_change', 'data_describe', 'data_query', 'decide_routine',
			'discard_proposal', 'end_role', 'fill_company_account', 'good_will_list', 'good_will_mark', 'hire_agent', 'hire_team',
			'home_change', 'home_command', 'inspect_surface', 'inspect_surface_session', 'list_hooks', 'machine_cancel', 'machine_delete',
			'machine_list', 'machine_read', 'machine_run', 'machine_screen', 'machine_start', 'machine_stop', 'make_picture', 'manage_code',
			'manage_hook', 'manage_mail', 'manage_mission', 'manage_routine', 'manage_site', 'manage_surface_automation', 'manage_todo',
			'manage_worker', 'narrate_app', 'narrate_explainer', 'offer_agents_to_member', 'organize_apps', 'organize_sidebar',
			'place_phone_call', 'post_app', 'propose_surface', 'publish_site', 'record_reflection', 'report_work', 'save_app',
			'save_coding_value', 'send_coworker_message', 'send_mail', 'send_message', 'share_app', 'spawn_cross_surface_session',
			'stage_surface_artifact', 'stage_surface_ops_action', 'stage_surface_patch', 'start_surface_session', 'steer_surface_session',
			'subagent_cancel', 'subagent_spawn', 'subagent_status', 'subagent_wait', 'swarm_post_note', 'swarm_read_board', 'table_write',
			'unpublish_site', 'update_memory', 'update_reading', 'update_skill', 'update_wall', 'verify_surface_session', 'to_prove'
			]) as known(word) where known.word = p_text), 'own tool')
		when 'rule' then coalesce((select known.word from unnest(array['none', 'money', 'legal_terms', 'delete_outside', 'access_change',
			'not_requested', 'unavailable']) as known(word) where known.word = p_text), 'other')
		when 'error' then coalesce((
			select known.word
			from regexp_matches(left(p_text, 20000), '\[code=([A-Z0-9_:]{1,90})\]', 'g') with ordinality as given(code, place)
			join (select unnest(array[
				'AGENT_TURN_ENDED_WITHOUT_FINAL_SEND', 'RUN_COMPLETION_REFUSED', 'COMPUTER_HOURS_EXHAUSTED', 'ROUTINE_LOGIN_CHANGED',
				'CLAUDE_SIGN_IN_PASSED_BY', 'CLAUDE_KEY_NO_ACCESS', 'CLAUDE_MODEL_NOT_ALLOWED', 'CLAUDE_ORGANISATION_SETTINGS',
				'CLAUDE_PARALLEL_LIMIT_REACHED', 'GEMINI_API:BILLING_REQUIRED', 'GEMINI_API:CAP_REACHED', 'GEMINI_API:KEY_REJECTED',
				'GEMINI_API:MODEL_UNAVAILABLE', 'GEMINI_API:PROVIDER_OUTAGE', 'GEMINI_API:QUOTA_EXHAUSTED', 'GEMINI_API:REQUEST_REJECTED',
				'GEMINI_API:TRANSPORT_UNAVAILABLE', 'CODING_CHECKS_FAILED', 'CODING_CHECKS_REFUSED', 'CODING_CHECKS_DID_NOT_RUN',
				'CODING_CLAUDE_BUSY', 'CODING_CLAUDE_KEY_NO_ACCESS', 'CODING_CLAUDE_LOGIN_UNAVAILABLE', 'CODING_CLAUDE_MODEL_NOT_ALLOWED',
				'CODING_CLAUDE_ORGANISATION_SETTINGS', 'CODING_CLAUDE_OUTPUT_LIMIT', 'CODING_CLAUDE_RATE_LIMITED', 'CODING_CLAUDE_SIGNED_OUT',
				'CODING_CLAUDE_UNAVAILABLE', 'CODING_LAND_CONFLICT', 'CODING_PREPARE_UNFINISHED', 'CODING_PUBLICATION_UNFINISHED',
				'CODING_SETUP_DEPENDENCY_FAILED', 'CODING_TURN_ENDED_WITHOUT_SUBMISSION', 'CODING_TURN_START_UNFINISHED', 'CODING_TURN_TIMED_OUT',
				'NATIVE_HOST_BUSY', 'HARNESS_OUTPUT_LIMIT', 'UNCLASSIFIED', 'CLAUDE_SIGN_IN_EXPIRED', 'GEMINI_API', 'HARNESS_EXITED',
				'CODEX_TURN_INCOMPLETE', 'NATIVE_HOST_CREDENTIAL', 'CODING_CLAUDE_DECLINED', 'CODING_CLAUDE_NOT_OPEN',
				'CODING_CLAUDE_DRIVER_UNAVAILABLE', 'CODING_CLAUDE_BOX_FAILED', 'CODING_CLAUDE_TOOLS_WRONG', 'CODING_GEMINI_DRIVER_UNAVAILABLE',
				'CODING_LAND_NAMES_REFUSED', 'CODING_LAND_FILE_TOO_LARGE', 'CODING_CHECKS_SITE_REFUSED', 'CODING_CHECKS_MAIN_MOVED',
				'CODING_CODEX_NOT_PINNED', 'CODING_CODEX_UNREADABLE', 'CODING_CONTEXT_RESOURCES_REFUSED', 'CODING_EXECUTOR_LEASE_EXPIRED',
				'CODING_EXECUTOR_LEASE_LOST', 'CODING_FOLDER_BOUNDARY_HELD', 'CODING_FOLDER_SAVE_REFUSED', 'CODING_FOLDER_SAVE_SLOW',
				'CODING_FOLDER_VIEW_CLOSE_UNCONFIRMED', 'CODING_FOLDER_VIEW_UNSAVED', 'CODING_GIT_PUSH_CONFLICT', 'CODING_HOST_BOOT_UNCONFIRMED',
				'CODING_HOST_GUEST_NOT_READY', 'CODING_HOST_MACHINE_REFUSED', 'CODING_HOST_OBSERVATION_UNCONFIRMED', 'CODING_HOST_STORAGE_TIMEOUT',
				'CODING_HOST_VM_NOT_RUNNING', 'CODING_HOST_VM_RECOVERY_REQUIRED', 'CODING_MACHINE_START_UNCONFIRMED', 'CODING_PUSH_CARRIES_SECRET',
				'CODING_REPOSITORY_NOT_HERE', 'CODING_SETUP_REFUSED', 'CODING_SETUP_TERMINAL_FAILED', 'CODING_SUBMISSION_UNCONFIRMED',
				'CODING_TURN_CONTEXT_INVALID', 'CODING_TURN_CONTEXT_TOO_LARGE', 'CODING_TURN_SCOPE_DIFFERS', 'CODE_HOST_BUSY',
				'CODE_HOST_LAND_CONFLICT', 'CODE_HOST_FILE_TOO_LARGE', 'CODE_HOST_SPACE_EXCEEDED', 'CODE_HOST_NAMES_DIFFER_BY_CASE',
				'CODE_HOST_NAMES_FOLDER_REFUSES', 'CODE_HOST_NAMES_NOT_NFC', 'CODE_HOST_NAMES_NOT_UTF8', 'PREVIEW_BUILD_FAILED',
				'PREVIEW_BUILD_TOO_LARGE', 'PREVIEW_BUILD_NO_MACHINE', 'PREVIEW_BUILD_NO_HOURS', 'PREVIEW_SCAN_FAILED', 'PREVIEW_SCAN_INVALID',
				'PREVIEW_SCAN_EXIT', 'PREVIEW_EDGE_CHECK_FAILED', 'PREVIEW_EDGE_UPLOAD_FAILED', 'PREVIEW_BLOB_STREAM_EXIT',
				'PREVIEW_BLOB_STREAM_TRUNCATED', 'PREVIEW_BLOB_STREAM_MISMATCH', 'PREVIEW_BLOB_STREAM_HEADER_INVALID',
				'PREVIEW_BLOB_STREAM_TRAILING_BYTES'
				]) as word
				union all select 'NATIVE_' || stage || category from unnest(array[
				'COMPANY_CONTEXT', 'BUNDLE_COMPATIBILITY', 'WAKE_ENVELOPE', 'CONNECTOR_TOOLS', 'PROMPT_COMPOSITION', 'CODING_SESSION',
				'CLAUDE_WORKER', 'CREDENTIAL_DOWNLOAD', 'CREDENTIAL_OPENING', 'CREDENTIAL_SEALING', 'CREDENTIAL_UPLOAD', 'CLAUDE_ENGINE',
				'NATIVE_TOOLS', 'PUBLIC_COMPLETION', 'INTERNAL_COMPLETION', 'CODEX_ARTIFACT', 'CODEX_IDENTITY', 'CODEX_RESULT_FENCE', 'CODEX_HOME',
				'CODEX_PROCESS_START', 'CODEX_INITIALIZE', 'CODEX_CONFIGURATION', 'CODEX_SKILLS', 'EXECUTION_ADMISSION', 'CODEX_THREAD_START',
				'CODEX_TURN_START', 'CODEX_TURN_COMPLETION', 'INITIAL_AUTHORITY_VALIDATION', 'TEMPORARY_WORKSPACE', 'HARNESS_EXECUTION',
				'COMPLETION_AUTHORITY_VALIDATION', 'AUTHORITY_MONITOR', 'CLEANUP', 'BRIDGE_CONNECTION'
				]) as stage cross join (select '' as category union all select ':' || unnest(array[
				'INVALID_ARGUMENTS', 'UNAVAILABLE_TOOL', 'CALL_ID_REUSED', 'BUDGET_EXHAUSTED', 'AUTHORITY_UNAVAILABLE', 'STALE_VERSION',
				'PROTECTED_PATH', 'AMBIGUOUS_EFFECT', 'CANCELLED', 'TIMEOUT', 'PROVIDER_FAILED', 'TRANSPORT_UNAVAILABLE', 'INVALID_RESPONSE',
				'UNKNOWN', 'EXPORT_UNAVAILABLE', 'APPROVAL_PENDING', 'APPROVAL_DECLINED', 'REVIEW_DENIED', 'REVIEW_UNAVAILABLE', 'PARENT_MISSING',
				'STORAGE_BUDGET'
				])) as each) as known on known.word in (given.code[1], split_part(given.code[1], ':', 1),
				regexp_replace(given.code[1], '_EXIT_[0-9]{1,5}$', '_EXIT'))
			order by given.place desc, char_length(known.word) desc limit 1), 'other')
		when 'not_started' then case
			when p_text = 'Company execution is paused' then 'paused'
			when p_text in ('A member stopped this run; the routine paused', 'A member stopped this chain of agent work', 'Stopped by member')
				then 'stopped_by_a_member'
			when p_text in ('Superseded by a newer version', 'A newer check of this routine came first', 'Routine was concluded',
				'Scheduled agent was deleted', 'Brought forward: open todos of the agent changed and are still open') then 'replaced'
			when p_text in ('Routine expired while paused', 'Routine has expired', 'Routine occurrence limit reached') then 'routine_ran_out'
			when p_text in ('Execution sponsor authority or quota is unavailable', 'execution sponsor authority or quota is unavailable',
				'The selected sponsor quota or model authority is unavailable', 'The selected native provider connection is not enabled',
				'The selected execution sponsor or computer is no longer available', 'Claude login is unavailable to this run',
				'The Claude login that pays for this session cannot pay right now') then 'no_login_or_quota'
			when p_text in ('Nobody signed in to this Claude login again within 7 days, so the work waiting for it ended',
				'This Claude API key stopped working and was not replaced within 7 days, so the work waiting for it ended')
				then 'login_not_renewed'
			when p_text = 'Waiting for computer hours: the company has none left' then 'no_computer_hours'
			when p_text = 'Company wake ceiling tripped' then 'too_many_wakes'
			when p_text in ('Wake recipient or source authority is unavailable', 'Wake execution authority is unavailable',
				'Wake compute authority is unavailable', 'Wake recipient authority is unavailable', 'Admitted wake authority is unavailable',
				'Wake public audience is unavailable', 'Run requester is unavailable', 'Run session is unavailable',
				'The input author no longer has session write access') then 'no_right'
			when p_text in ('Run agent is unavailable', 'The agent is no longer available') then 'agent_gone'
			when p_text in ('Compute identity is unavailable or recovering', 'Pinned computer is unavailable') then 'no_computer'
			when p_text like 'The run could not start: %' then case public.qorpera_self_building_word('not_started', substr(p_text, 26))
				when 'other' then 'could_not_start' else public.qorpera_self_building_word('not_started', substr(p_text, 26)) end
			else 'other' end
		end
$$;

create function public.qorpera_company_self_building(p_profile_id uuid, p_from timestamptz, p_to timestamptz)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare v_environment uuid; v_first bigint; v_last bigint; v_word timestamptz; v jsonb;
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
		join public.qorpera_surface_sessions as session on session.surface_id = surface.id and not session.is_internal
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
	), applied(change_id) as materialized (
		select distinct change.id::uuid from public.qorpera_surfaces as surface
		join public.qorpera_surface_jobs as job on job.surface_id = surface.id and job.kind = 'land_change' and job.payload ->> 'directApply' = 'true'
		cross join lateral jsonb_array_elements_text(job.payload -> 'changeIds') as change(id)
		where surface.profile_id = p_profile_id
	), item(kind, id, at, cause, parent_run_id, said_yes) as materialized (
		select 'run', work.id, work.created_at, null::text, work.id, false from work
		union all
		select 'files', commit.id, commit.created_at, null, coalesce(commit.run_id, commit.turn_run_id), commit.approver_user_id is not null
		from public.qorpera_folder_commits as commit
		where commit.environment_id = v_environment and commit.seq > v_first and commit.seq <= v_last
			and commit.created_at >= p_from and commit.created_at < p_to
			and coalesce(commit.run_id, commit.turn_run_id) is not null
			and exists (select 1 from jsonb_array_elements(commit.units) as unit(u)
				where split_part(coalesce(unit.u ->> 'path', unit.u ->> 'to'), '/', 1) not in ('', 'QorperaOS'))
		union all
		select 'hired', staff.staff_agent_id, hire.hired_at, case when hire.run_id is null then 'asked' end, hire.run_id, hire.said_yes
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
			(origin.o).parent_run_id, (origin.o).said_yes or exists (select 1 from public.qorpera_surface_explorations as choice
				where choice.id = author.exploration_id and choice.chosen_session_id = author.id)
				or (change.approved_by_user_id is not null and not (author.applies_directly and surface.applies_directly)
					and not exists (select 1 from applied where applied.change_id = change.id))
		from public.qorpera_surfaces as surface
		join public.qorpera_surface_changes as change on change.surface_id = surface.id and change.status = 'merged'
		join public.qorpera_surface_sessions as author on author.id = change.session_id and not author.is_internal
		cross join lateral (select public.qorpera_surface_session_set_off_by(change.session_id) as o offset 0) as origin
		where surface.profile_id = p_profile_id
			and coalesce(change.published_at, change.resolved_at) >= p_from
			and coalesce(change.published_at, change.resolved_at) < p_to
		union all
		select 'email', mail.id, mail.settled_at, null, mail.run_id, false
		from public.qorpera_company_mail_outbox as mail
		where mail.profile_id = p_profile_id and mail.status = 'sent' and mail.run_id is not null
			and mail.member_user_id is null and mail.settled_at >= p_from and mail.settled_at < p_to
	), reached as (
		select first.run_id, (next.o).cause, (next.o).parent_run_id, (next.o).said_yes
		from (select distinct parent_run_id as run_id from item where cause is null and parent_run_id is not null) as first
		cross join lateral (select public.qorpera_run_set_off_by(first.run_id) as o offset 0) as next
		union
		select before.run_id, (next.o).cause, (next.o).parent_run_id, (next.o).said_yes
		from (select distinct parent_run_id as run_id from reached where cause is null and parent_run_id is not null) as before
		cross join lateral (select public.qorpera_run_set_off_by(before.run_id) as o offset 0) as next
	), begun as (
		select run_id, cause, said_yes from reached where cause is not null
		union all
		select reached.run_id, begun.cause, reached.said_yes or begun.said_yes
		from begun join reached on reached.parent_run_id = begun.run_id and reached.cause is null
	), traced as (
		select item.kind, item.id, item.at, case coalesce(item.cause, begun.cause, 'asked')
			when 'self' then case when item.said_yes or coalesce(begun.said_yes, false) then 'yes' else 'alone' end
			when 'internal' then 'asked' else coalesce(item.cause, begun.cause, 'asked') end as cause
		from item left join begun on item.cause is null and begun.run_id = item.parent_run_id
		where not exists (select 1 from reached where reached.cause = 'internal' and reached.run_id = item.parent_run_id)
	), ran as materialized (
		select work.status, work.last_error, traced.cause from traced join work on traced.kind = 'run' and work.id = traced.id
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
		join public.qorpera_surface_sessions as session on session.surface_id = surface.id and not session.is_internal
		join public.qorpera_surface_session_messages as message on message.session_id = session.id
		where surface.profile_id = p_profile_id and message.author_kind = 'member'
			and message.created_at >= p_from and message.created_at < p_to
	), quiet as (
		select began, max(at) as last_result, count(*) as results from (
			select at, spoken, max(at) filter (where spoken) over (order by at, spoken rows unbounded preceding) as began from (
				select coalesce(v_word, p_from - interval '14 days') as at, true as spoken
				union all select at, true from person union all select at, false from result) as moment) as each
		where not spoken group by began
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
			'nobodyInvolved', count(*) filter (where cause = 'alone'),
			'nobodyInvolvedShare', round(count(*) filter (where cause = 'alone')::numeric / nullif(count(*), 0), 3),
			'aPersonSaidYes', count(*) filter (where cause = 'yes'),
			'outside', count(*) filter (where cause = 'event'),
			'answered', count(*) filter (where cause = 'answered'),
			'asked', count(*) filter (where cause = 'asked')) from result),
		'kinds', coalesce((select jsonb_object_agg(kind, counts) from (select kind, jsonb_build_object(
			'nobodyInvolved', count(*) filter (where cause = 'alone'), 'aPersonSaidYes', count(*) filter (where cause = 'yes'),
			'outside', count(*) filter (where cause = 'event'), 'answered', count(*) filter (where cause = 'answered'),
			'asked', count(*) filter (where cause = 'asked')) as counts from result group by kind) as each), '{}'),
		'runs', coalesce((select jsonb_object_agg(case cause when 'alone' then 'nobodyInvolved' when 'yes' then 'aPersonSaidYes'
			when 'event' then 'outside' else cause end, counts) from (select ran.cause, jsonb_build_object(
			'completed', count(*) filter (where ran.status = 'completed'),
			'failed', count(*) filter (where ran.status = 'failed'),
			'other', count(*) filter (where ran.status not in ('completed', 'failed'))) as counts
			from ran group by ran.cause) as each), '{}'),
		'people', (select jsonb_build_object('messages', count(*) filter (where not answer),
			'answers', count(*) filter (where answer)) from person),
		'longestAlone', (select jsonb_build_object('from', began,
			'atLeast', v_word is null and began < p_from, 'lastResultAt', last_result, 'results', results,
			'hours', round(extract(epoch from last_result - began)::numeric / 3600, 1))
			from quiet order by last_result - began desc, began limit 1),
		'stops', jsonb_build_object(
			'refused', coalesce((select jsonb_agg(jsonb_build_object('tool', tool, 'rule', rule, 'count', count)
				order by count desc, tool, rule) from (select tool, rule, count(*) from (
					select public.qorpera_self_building_word('tool', tool_name) as tool, public.qorpera_self_building_word('rule', built_in) as rule
					from review where decision = 'deny' and cause in ('alone', 'yes')) as each group by tool, rule
				order by count(*) desc, tool, rule limit 5) as each), '[]'),
			'cards', (select jsonb_build_object('asked', count(*), 'unanswered', count(*) filter (where answer is null),
				'medianHoursToAnswer', round((percentile_cont(0.5) within group (order by
					extract(epoch from answered_at - created_at)) filter (where answer is not null))::numeric / 3600, 1))
				from review where decision = 'ask' and cause in ('alone', 'yes')),
			'failed', coalesce((select jsonb_agg(jsonb_build_object('reason', reason, 'count', count) order by count desc, reason)
				from (select public.qorpera_self_building_word('error', ran.last_error) as reason, count(*)
					from ran where ran.cause in ('alone', 'yes') and ran.status = 'failed'
					group by 1 order by count(*) desc, 1 limit 5) as each), '[]'),
			'neverRan', coalesce((select jsonb_agg(jsonb_build_object('reason', reason, 'count', count) order by count desc, reason)
				from (select public.qorpera_self_building_word('not_started', wake.blocked_reason) as reason, count(*)
					from public.qorpera_cloud_routines as routine join public.qorpera_wake_occurrences as wake on wake.routine_id = routine.id
					where routine.profile_id = p_profile_id and wake.wake_kind = 'routine' and wake.run_id is null
						and wake.status = 'cancelled' and wake.created_at >= p_from and wake.created_at < p_to
						and public.qorpera_routine_set_off_by(wake) = 'self'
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
		'public.qorpera_self_building_word(text,text)', 'public.qorpera_run_set_off_by(uuid)',
		'public.qorpera_routine_set_off_by(public.qorpera_wake_occurrences)',
		'public.qorpera_company_self_building(uuid,timestamptz,timestamptz)']::regprocedure[] loop
		execute format('revoke all on function %s from public, anon, authenticated, service_role', v_function);
	end loop;
end $$;
grant execute on function public.qorpera_company_self_building(uuid, timestamptz, timestamptz) to service_role;
