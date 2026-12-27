set local lock_timeout = '3s';

create function public.qorpera_claude_model_now(p_model text)
returns text language sql immutable set search_path = '' as $$
	select case when p_model like 'claude-opus-%' then 'claude-opus-5-6' else p_model end
$$;
revoke all on function public.qorpera_claude_model_now(text)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

-- WHY: a runtime refuses a Claude model it does not know, so a bundle that knows Opus 5.6 says so in its manifest.
create function public.qorpera_bundle_knows_opus_5_6(p_bundle_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select coalesce((select bundle.manifest_head #>> '{modelPolicy,claudeOpus}' = 'claude-opus-5-6'
		from public.qorpera_runtime_bundles as bundle where bundle.id = coalesce(p_bundle_id,
			(select active.runtime_bundle_id from public.qorpera_active_runtime_bundle as active where active.singleton))), false)
$$;
create function public.qorpera_claude_model_for(p_model text, p_bundle_id uuid)
returns text language sql stable security definer set search_path = '' as $$
	select case when p_model is null or p_model not like 'claude-opus-%' then p_model
		when public.qorpera_bundle_knows_opus_5_6(p_bundle_id) then 'claude-opus-5-6' else 'claude-opus-5-5' end
$$;
revoke all on function public.qorpera_bundle_knows_opus_5_6(uuid), public.qorpera_claude_model_for(text, uuid)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create function pg_temp.opus_replace(p_function regprocedure, p_old text, p_new text, p_count integer default 1)
returns void language plpgsql as $$
declare v_definition text := pg_get_functiondef(p_function); v_found integer;
begin
	v_found := (length(v_definition) - length(replace(v_definition, p_old, ''))) / length(p_old);
	if v_found <> p_count then
		raise exception '20260930998000 found % of % in %: %', v_found, p_count, p_function, left(p_old, 120); end if;
	execute replace(v_definition, p_old, p_new);
end $$;

select pg_temp.opus_replace(named.target::regprocedure, 'claude-opus-5-5', 'claude-opus-5-6', named.places) from (values
	('public.qorpera_claude_run_choice(public.qorpera_execution_runs)', 5),
	('public.qorpera_claude_worker_resolve(uuid,uuid,uuid)', 1),
	('public.qorpera_company_state_index_worker(uuid,uuid,uuid,text,uuid,jsonb)', 3),
	('public.qorpera_conversation_payer(uuid,uuid,uuid,bigint,uuid)', 1),
	('public.qorpera_execution_run_model_authority()', 2),
	('public.qorpera_get_member_default_models(uuid)', 11),
	('public.qorpera_get_session_model(uuid)', 5),
	('public.qorpera_member_codes_on_claude(uuid)', 1),
	('public.qorpera_member_coding_default(uuid,uuid)', 2),
	('public.qorpera_member_routine_first_payer(uuid,uuid,uuid)', 1),
	('public.qorpera_resolve_run_claude_choice(public.qorpera_execution_runs,jsonb)', 1),
	('public.qorpera_resolve_run_reasoning_effort(public.qorpera_execution_runs,jsonb)', 1),
	('public.qorpera_session_model_claude_engine()', 1),
	('public.qorpera_session_wants_claude(uuid,uuid,uuid,boolean)', 2),
	('public.qorpera_set_member_default_models(uuid,text,text,text,text,bigint,text,text,text)', 6),
	('public.qorpera_set_session_model(uuid,text,bigint,text)', 4),
	('public.qorpera_surface_claude_coding(public.qorpera_surface_sessions,jsonb,public.qorpera_runtime_workers)', 2),
	('public.qorpera_surface_resolve_coding_sponsor(uuid,uuid,uuid,boolean,text,boolean,boolean)', 1),
	('public.qorpera_turn_request_payer_follows_model()', 1)
) as named(target, places);

select pg_temp.opus_replace(carried.target::regprocedure, carried.old, carried.new) from (values
	('public.qorpera_claude_run_choice(public.qorpera_execution_runs)', 'parent.model_id in (',
		'public.qorpera_claude_model_now(parent.model_id) in ('),
	('public.qorpera_resolve_run_claude_choice(public.qorpera_execution_runs,jsonb)', $old$'model', v_origin.claude_model,$old$,
		$new$'model', public.qorpera_claude_model_for(v_origin.claude_model, p_run.runtime_bundle_id),$new$),
	('public.qorpera_resolve_run_claude_choice(public.qorpera_execution_runs,jsonb)', $old$'model', v_choice.model_id,$old$,
		$new$'model', public.qorpera_claude_model_for(v_choice.model_id, p_run.runtime_bundle_id),$new$),
	('public.qorpera_claude_run_choice(public.qorpera_execution_runs)', 'and worker.claude_model in (',
		'and public.qorpera_claude_model_now(worker.claude_model) in ('),
	('public.qorpera_claude_run_choice(public.qorpera_execution_runs)',
		$old$'model', case when v_model in ('claude-fable-5-2', 'claude-opus-5-6') then v_model else 'claude-opus-5-6' end,$old$,
		$new$'model', public.qorpera_claude_model_for(case when v_model in ('claude-fable-5-2', 'claude-opus-5-6') then v_model else 'claude-opus-5-6' end, p_run.runtime_bundle_id),$new$),
	('public.qorpera_folder_read_wake(jsonb)', $old$	v_payload := jsonb_build_object('schema','qorpera.wake-envelope/v1',$old$,
		$new$	if v_wake.payload #>> '{claude,model}' is not null then
		v_wake.payload := jsonb_set(v_wake.payload, '{claude,model}', to_jsonb(public.qorpera_claude_model_for(
			v_wake.payload #>> '{claude,model}', v_run.runtime_bundle_id)));
	end if;
	v_payload := jsonb_build_object('schema','qorpera.wake-envelope/v1',$new$),
	('public.qorpera_authorize_coding_turn(jsonb)', $old$'model', v_session.model,$old$,
		$new$'model', public.qorpera_claude_model_for(v_session.model, v_run.runtime_bundle_id),$new$),
	('public.qorpera_authorize_coding_turn(jsonb)', $old$'model', v_worker.claude_model,$old$,
		$new$'model', public.qorpera_claude_model_for(v_worker.claude_model, v_run.runtime_bundle_id),$new$),
	('public.qorpera_folder_converge_agent(uuid,uuid,uuid,boolean)', 'v_hire.model_id,', 'public.qorpera_claude_model_now(v_hire.model_id),'),
	('public.qorpera_interface_run_payer(uuid,uuid,boolean)', $old$'model', v_run.model_id,$old$,
		$new$'model', public.qorpera_claude_model_now(v_run.model_id),$new$)
) as carried(target, old, new);

alter table public.qorpera_execution_runs
	drop constraint qorpera_execution_runs_claude_model_check,
	add constraint qorpera_execution_runs_claude_model_check
		check (claude_model in ('claude-fable-5-2', 'claude-opus-5-6', 'claude-opus-5-5'));
alter table public.qorpera_runtime_workers
	drop constraint qorpera_runtime_workers_claude_model_check,
	add constraint qorpera_runtime_workers_claude_model_check
		check (claude_model in ('claude-fable-5-2', 'claude-opus-5-6', 'claude-opus-5-5'));

alter table public.qorpera_member_default_models
	drop constraint qorpera_member_default_models_coding_effort,
	drop constraint qorpera_member_default_models_coding_model_check,
	drop constraint qorpera_member_default_models_conversation_model_check;
update public.qorpera_member_default_models set
	conversation_model = case conversation_model when 'claude-opus-5-5' then 'claude-opus-5-6' else conversation_model end,
	coding_model = case coding_model when 'claude-opus-5-5' then 'claude-opus-5-6' else coding_model end,
	version = version + 1, updated_at = clock_timestamp()
where conversation_model = 'claude-opus-5-5' or coding_model = 'claude-opus-5-5';
alter table public.qorpera_member_default_models
	add constraint qorpera_member_default_models_coding_effort check (coding_effort is null
		or coding_effort in ('low', 'medium', 'high') or coding_model in ('claude-fable-5-2', 'claude-opus-5-6')),
	add constraint qorpera_member_default_models_coding_model_check check (coding_model in (
		'gpt-6.3-astra', 'gpt-6.2-sol', 'claude-fable-5-2', 'claude-opus-5-6', 'gemini-4-neon')),
	add constraint qorpera_member_default_models_conversation_model_check check (conversation_model in (
		'gpt-6.3-astra', 'gpt-6.2-sol', 'gemini-4-neon', 'claude-opus-5-6', 'claude-fable-5-2'));

alter table public.qorpera_session_models
	drop constraint qorpera_session_models_model_effort,
	drop constraint qorpera_session_models_model_id_check;
update public.qorpera_session_models set model_id = 'claude-opus-5-6', version = version + 1, updated_at = clock_timestamp()
where model_id = 'claude-opus-5-5';
alter table public.qorpera_session_models
	add constraint qorpera_session_models_model_effort check (model_id is null
		or coalesce(reasoning_effort in ('low', 'medium', 'high', 'xhigh'), true)
		or model_id in ('claude-fable-5-2', 'claude-opus-5-6')),
	add constraint qorpera_session_models_model_id_check check (model_id in ('gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6-sol',
		'gpt-6-luna', 'claude-fable-5-2', 'claude-opus-5-6', 'gemini-4-neon'));

create function public.qorpera_claude_worker_model_now()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	new.claude_model := public.qorpera_claude_model_for(new.claude_model, null);
	return new;
end $$;
create function public.qorpera_coding_session_model_now()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	new.model := public.qorpera_claude_model_for(new.model, null);
	return new;
end $$;
create function public.qorpera_surface_session_model_now()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	new.claude_model := public.qorpera_claude_model_now(new.claude_model);
	return new;
end $$;
revoke all on function public.qorpera_claude_worker_model_now(), public.qorpera_coding_session_model_now(),
	public.qorpera_surface_session_model_now() from public, anon, authenticated, service_role, qorpera_secret_broker;
create trigger qorpera_claude_worker_model_now
	before insert or update of claude_model, sequence, occurrence_id on public.qorpera_runtime_workers
	for each row when (new.claude_model is not null and new.state = 'active') execute function public.qorpera_claude_worker_model_now();
create trigger qorpera_coding_session_model_now before insert or update of model, phase on public.qorpera_coding_sessions
	for each row when (new.harness = 'claude-code' and new.phase in ('queued', 'preparing', 'input_ready'))
	execute function public.qorpera_coding_session_model_now();
create trigger qorpera_surface_session_model_now before insert or update of claude_model, state on public.qorpera_surface_sessions
	for each row when (new.claude_model is not null and new.state in ('queued', 'reconciling'))
	execute function public.qorpera_surface_session_model_now();

update public.qorpera_surface_sessions set claude_model = 'claude-opus-5-6'
where claude_model = 'claude-opus-5-5' and state in ('queued', 'reconciling');
update public.qorpera_surface_automations set claude_model = 'claude-opus-5-6' where claude_model = 'claude-opus-5-5';
update public.qorpera_missions set claude_model = 'claude-opus-5-6'
where claude_model = 'claude-opus-5-5' and status not in ('completed', 'cancelled', 'failed');
update public.qorpera_profile_staff set model_id = 'claude-opus-5-6' where model_id = 'claude-opus-5-5' and deleted_at is null;
update public.qorpera_staff_provider_models set model_id = 'claude-opus-5-6', version = version + 1, configured_at = clock_timestamp()
where model_id = 'claude-opus-5-5';

alter table public.qorpera_cloud_routines
	add column provider_refusal text
		check (provider_refusal in ('chatgpt', 'model_not_allowed', 'key_no_access', 'organisation_settings'));

create function public.qorpera_run_provider_refusal(p_run_id uuid)
returns text language sql stable security definer set search_path = '' as $$
	select refused.name from public.qorpera_execution_runs as run
	join public.qorpera_runner_jobs as job on job.id = run.job_id
	join (values ('NATIVE_CODEX_TURN_COMPLETION:PROVIDER_FAILED', 'chatgpt'), ('CLAUDE_MODEL_NOT_ALLOWED', 'model_not_allowed'),
		('CLAUDE_KEY_NO_ACCESS', 'key_no_access'), ('CLAUDE_ORGANISATION_SETTINGS', 'organisation_settings')) as refused(code, name)
		on strpos(job.last_error, '[code=' || refused.code || ']') > 0
	where run.id = p_run_id and job.status = 'failed' and not exists (
		select 1 from public.qorpera_provider_connection_usage_signals as signal
		where signal.run_id = run.id and signal.signal_kind in ('usage_limit', 'rate_limited', 'provider_outage'))
	limit 1
$$;
create function public.qorpera_routine_refusal(p_routine public.qorpera_cloud_routines)
returns text language sql immutable set search_path = '' as $$
	select case when p_routine.status = 'paused' and p_routine.pause_reason = 'provider_refused'
		then coalesce(p_routine.provider_refusal, 'chatgpt') end
$$;
revoke all on function public.qorpera_run_provider_refusal(uuid), public.qorpera_routine_refusal(public.qorpera_cloud_routines)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

select pg_temp.opus_replace(told.target::regprocedure, told.old, told.new) from (values
	('public.qorpera_routine_provider_refusal()', $old$	v_now timestamptz := clock_timestamp();
begin$old$, $new$	v_now timestamptz := clock_timestamp();
	v_refusal text;
begin$new$),
	('public.qorpera_routine_provider_refusal()', $old$			provider_refused_connection_id = null
		where$old$, $new$			provider_refused_connection_id = null, provider_refusal = null
		where$new$),
	('public.qorpera_routine_provider_refusal()', $old$	if old.status <> 'materialized' or new.status not in ('failed', 'requires_review')
		or not public.qorpera_run_refused_by_provider(new.run_id) then
		return null;
	end if;$old$, $new$	if old.status <> 'materialized' or new.status not in ('failed', 'requires_review') then return null; end if;
	v_refusal := public.qorpera_run_provider_refusal(new.run_id);
	if v_refusal is null then return null; end if;$new$),
	('public.qorpera_routine_provider_refusal()', 'provider_refused_connection_id = v_connection
	where', 'provider_refused_connection_id = v_connection, provider_refusal = v_refusal
	where'),
	('public.qorpera_routine_provider_refusal()', $old$'refused', true), 'routine:'$old$,
		$new$'refused', true, 'refusal', v_refusal), 'routine:'$new$),
	('public.qorpera_routine_provider_refusal()', 'on conflict do nothing;', 'on conflict (profile_id, user_id, kind, dedupe_key) where acknowledged_at is null
		do update set subject = excluded.subject, created_at = clock_timestamp();'),
	('public.qorpera_routine_refusal_pause_ended()', 'new.provider_refused_connection_id := null;',
		'new.provider_refused_connection_id := null;
		new.provider_refusal := null;'),
	-- WHY: the runtime before this release refuses a routine with a key it does not know.
	('public.qorpera_agent_routine_view(public.qorpera_cloud_routines,uuid)', $old$'concludedAt', p_routine.concluded_at)$old$,
		$new$'concludedAt', p_routine.concluded_at)
		|| case when public.qorpera_routine_refusal(p_routine) is null or not public.qorpera_bundle_knows_opus_5_6(null) then '{}'::jsonb
			else jsonb_build_object('refusal', public.qorpera_routine_refusal(p_routine)) end$new$),
	('public.qorpera_get_routine_payer(uuid)', $old$'pauseReason', v_routine.pause_reason,$old$,
		$new$'pauseReason', v_routine.pause_reason, 'refusal', public.qorpera_routine_refusal(v_routine),$new$),
	('public.qorpera_list_cloud_routines(uuid)', $old$'pause_reason', routine.pause_reason,$old$,
		$new$'pause_reason', routine.pause_reason, 'refusal', public.qorpera_routine_refusal(routine),$new$),
	('public.qorpera_folder_worker_ended(public.qorpera_runtime_workers,uuid,text)', $old$		else 'ended_without_report' end;$old$,
		$new$		when public.qorpera_run_provider_refusal((select run_id from public.qorpera_wake_occurrences where id = p_occurrence_id))
			= 'model_not_allowed' then 'model_not_allowed'
		else 'ended_without_report' end;$new$),
	('public.qorpera_folder_worker_ended(public.qorpera_runtime_workers,uuid,text)',
		$old$				else 'The background work ended without reporting a result.' end$old$,
		$new$				when 'model_not_allowed' then 'The background work stopped: the member''s Claude organisation does not allow this '
					|| 'model. An admin of that organisation must allow it first; trying again or signing in again does not help.'
				else 'The background work ended without reporting a result.' end$new$),
	('public.qorpera_coding_turn_failure(public.qorpera_runtime_workers,text)',
		$old$	elsif v_job.id is not null and v_code ~ '^[A-Z0-9_]{1,42}(:[A-Z0-9_]{1,42})?$'$old$,
		$new$	elsif v_code in ('CODING_CLAUDE_MODEL_NOT_ALLOWED', 'CODING_CLAUDE_KEY_NO_ACCESS', 'CODING_CLAUDE_ORGANISATION_SETTINGS',
		'CODING_CLAUDE_DECLINED') then
		v_report := case v_code
			when 'CODING_CLAUDE_DECLINED' then 'Claude''s safety rules stopped this request, so the coding turn stopped. The same '
				|| 'request is likely to be stopped again: word the task differently or choose another model.'
			when 'CODING_CLAUDE_MODEL_NOT_ALLOWED' then 'The member''s Claude organisation does not allow this model, so the coding '
				|| 'turn stopped. An admin of that organisation must allow it first; another try or a new sign-in does not help.'
			when 'CODING_CLAUDE_KEY_NO_ACCESS' then 'The member''s Anthropic API key has no access to this model, so the coding turn '
				|| 'stopped. An admin of its Anthropic organisation must give it access first; another try does not help.'
			else 'The settings of the member''s Anthropic organisation do not allow this work, so the coding turn stopped. An admin '
				|| 'of that organisation must change them first; another try or a new sign-in does not help.' end
			|| ' The files the turn wrote stay in the session''s workspace as it left them.';
	elsif v_job.id is not null and v_code ~ '^[A-Z0-9_]{1,42}(:[A-Z0-9_]{1,42})?$'$new$)
) as told(target, old, new);
select pg_temp.opus_replace(checked.target::regprocedure, $old$'geminiChoice','claudeEngine','claudeKeys'] <> '{}'::jsonb$old$,
	$new$'geminiChoice','claudeEngine','claudeKeys','claudeOpus'] <> '{}'::jsonb
		or ((v_manifest -> 'modelPolicy') ? 'claudeOpus'
			and v_manifest -> 'modelPolicy' -> 'claudeOpus' is distinct from '"claude-opus-5-6"'::jsonb)$new$)
from (values ('public.qorpera_execution_runtime_manifest(public.qorpera_execution_runs)'),
	('public.qorpera_execution_runtime_manifest_head(public.qorpera_execution_runs)')) as checked(target);
drop function pg_temp.opus_replace(regprocedure, text, text, integer);
drop function public.qorpera_run_refused_by_provider(uuid);
