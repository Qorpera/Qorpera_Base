set local lock_timeout = '3s';

create function public.qorpera_claude_model_now(p_model text)
returns text language sql immutable set search_path = '' as $$
	select case when p_model like 'claude-opus-%' then 'claude-opus-5-6' else p_model end
$$;
revoke all on function public.qorpera_claude_model_now(text)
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
		$new$'model', public.qorpera_claude_model_now(v_origin.claude_model),$new$),
	('public.qorpera_folder_converge_agent(uuid,uuid,uuid,boolean)', 'v_hire.model_id,', 'public.qorpera_claude_model_now(v_hire.model_id),'),
	('public.qorpera_interface_run_payer(uuid,uuid,boolean)', $old$'model', v_run.model_id,$old$,
		$new$'model', public.qorpera_claude_model_now(v_run.model_id),$new$),
	('public.qorpera_surface_enqueue_silent_reconciliation(uuid,uuid[],text[],uuid,boolean,boolean,boolean,uuid)',
		'select coalesce(worker.claude_model, session.claude_model),',
		'select public.qorpera_claude_model_now(coalesce(worker.claude_model, session.claude_model)),')
) as carried(target, old, new);
drop function pg_temp.opus_replace(regprocedure, text, text, integer);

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
	new.claude_model := public.qorpera_claude_model_now(new.claude_model);
	return new;
end $$;
create function public.qorpera_coding_session_model_now()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	new.model := public.qorpera_claude_model_now(new.model);
	return new;
end $$;
revoke all on function public.qorpera_claude_worker_model_now(), public.qorpera_coding_session_model_now()
	from public, anon, authenticated, service_role, qorpera_secret_broker;
create trigger qorpera_claude_worker_model_now
	before insert or update of claude_model, sequence, occurrence_id on public.qorpera_runtime_workers
	for each row when (new.claude_model is not null) execute function public.qorpera_claude_worker_model_now();
create trigger qorpera_coding_session_model_now before insert or update of model, phase on public.qorpera_coding_sessions
	for each row when (new.harness = 'claude-code' and new.phase in ('queued', 'input_ready'))
	execute function public.qorpera_coding_session_model_now();

create function pg_temp.opus_at_work(p_occurrence_id uuid) returns boolean language sql stable as $$
	select exists (select 1 from public.qorpera_wake_occurrences as wake join public.qorpera_runner_jobs as job
		on job.run_id = wake.run_id and job.status in ('queued', 'leased') where wake.id = p_occurrence_id)
$$;
update public.qorpera_coding_sessions as session set model = 'claude-opus-5-6'
from public.qorpera_runtime_workers as worker
where worker.id = session.worker_id and session.model = 'claude-opus-5-5' and not pg_temp.opus_at_work(worker.occurrence_id);
update public.qorpera_runtime_workers set claude_model = 'claude-opus-5-6'
where claude_model = 'claude-opus-5-5' and not pg_temp.opus_at_work(occurrence_id);
drop function pg_temp.opus_at_work(uuid);

-- WHY: qorpera_guard_wake_identity keeps a queued wake's payload; its run starts after this and takes the model from it.
alter table public.qorpera_wake_occurrences disable trigger qorpera_wake_occurrence_identity;
update public.qorpera_wake_occurrences set payload = jsonb_set(payload, '{claude,model}', '"claude-opus-5-6"')
where run_id is null and status = 'queued' and payload #>> '{claude,model}' = 'claude-opus-5-5';
alter table public.qorpera_wake_occurrences enable trigger qorpera_wake_occurrence_identity;
update public.qorpera_surface_sessions set claude_model = 'claude-opus-5-6' where claude_model = 'claude-opus-5-5';
update public.qorpera_surface_automations set claude_model = 'claude-opus-5-6' where claude_model = 'claude-opus-5-5';
update public.qorpera_missions set claude_model = 'claude-opus-5-6'
where claude_model = 'claude-opus-5-5' and status not in ('completed', 'cancelled');
update public.qorpera_profile_staff set model_id = 'claude-opus-5-6' where model_id = 'claude-opus-5-5' and deleted_at is null;
update public.qorpera_staff_provider_models set model_id = 'claude-opus-5-6', version = version + 1, configured_at = clock_timestamp()
where model_id = 'claude-opus-5-5';
