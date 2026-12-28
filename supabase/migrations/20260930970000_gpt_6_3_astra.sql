set local lock_timeout = '3s';

create function pg_temp.astra_replace(p_function regprocedure, p_old text, p_new text, p_count integer default 1)
returns void language plpgsql as $$
declare v_definition text := pg_get_functiondef(p_function);
begin
	if (length(v_definition) - length(replace(v_definition, p_old, ''))) / length(p_old) <> p_count then
		raise exception 'Unexpected model policy in % for %', p_function, p_old;
	end if;
	execute replace(v_definition, p_old, p_new);
end $$;

select pg_temp.astra_replace('public.qorpera_get_session_model(uuid)', 'gpt-6-astra', 'gpt-6.3-astra', 2);
select pg_temp.astra_replace('public.qorpera_get_session_model(uuid)',
	$$coalesce(v_model, 'gpt-6.2-sol')$$, $$coalesce(v_model, 'gpt-6.3-astra')$$);
select pg_temp.astra_replace('public.qorpera_set_session_model(uuid,text,bigint,text)', 'gpt-6-astra', 'gpt-6.3-astra', 2);

select pg_temp.astra_replace('public.qorpera_get_member_default_models(uuid)',
	'"gpt-6.2-sol","gpt-6-astra"', '"gpt-6.3-astra","gpt-6.2-sol"', 4);
select pg_temp.astra_replace('public.qorpera_get_member_default_models(uuid)', 'gpt-6-astra', 'gpt-6.3-astra', 3);
select pg_temp.astra_replace('public.qorpera_get_member_default_models(uuid)',
	$$else 'gpt-6.2-sol'$$, $$else 'gpt-6.3-astra'$$, 2);
select pg_temp.astra_replace('public.qorpera_set_member_default_models(uuid,text,text,text,text,bigint,text,text,text)',
	'gpt-6-astra', 'gpt-6.3-astra', 2);
select pg_temp.astra_replace('public.qorpera_execution_run_model_authority()', 'gpt-6-astra', 'gpt-6.3-astra', 2);
select pg_temp.astra_replace('public.qorpera_claude_worker_resolve(uuid,uuid,uuid)', 'gpt-6-astra', 'gpt-6.3-astra');

select pg_temp.astra_replace('public.qorpera_member_coding_default(uuid,uuid)', 'gpt-6-astra', 'gpt-6.3-astra');
select pg_temp.astra_replace('public.qorpera_member_coding_default(uuid,uuid)',
	$$v_model := 'gpt-6.2-sol'$$, $$v_model := 'gpt-6.3-astra'$$);
select pg_temp.astra_replace('public.qorpera_surface_resolve_coding_sponsor(uuid,uuid,uuid,boolean,text,boolean)',
	$$else 'gpt-6.2-sol' end$$, $$else 'gpt-6.3-astra' end$$);
select pg_temp.astra_replace('public.qorpera_company_state_index_worker(uuid,uuid,uuid,text,uuid,jsonb)',
	$$else 'gpt-6.2-sol' end$$, $$else 'gpt-6.3-astra' end$$);

select pg_temp.astra_replace('public.qorpera_company_state_parse_problems(text,jsonb)',
	$$('gpt-6-astra','gpt-6-sol','gpt-6-luna')$$,
	$$('gpt-6.3-astra','gpt-6.2-sol','gpt-6-sol','gpt-6-luna','gpt-6-astra')$$);
select pg_temp.astra_replace('public.qorpera_company_state_index_agent(uuid,uuid,uuid,uuid,text,uuid,jsonb,jsonb)',
	$$coalesce(p_parse ->> 'model', 'gpt-6.2-sol')$$,
	$$coalesce(nullif(p_parse ->> 'model', 'gpt-6-astra'), 'gpt-6.3-astra')$$);

drop function pg_temp.astra_replace(regprocedure,text,text,integer);

alter table public.qorpera_session_models drop constraint qorpera_session_models_model_id_check;
update public.qorpera_session_models
set model_id = 'gpt-6.3-astra', version = version + 1, updated_at = clock_timestamp()
where model_id = 'gpt-6-astra';
alter table public.qorpera_session_models
	add constraint qorpera_session_models_model_id_check check (model_id in (
		'gpt-6.3-astra','gpt-6.2-sol','gpt-6-sol','gpt-6-luna','claude-fable-5-2','claude-opus-5-5','gemini-4-neon'
	));

alter table public.qorpera_member_default_models
	drop constraint qorpera_member_default_models_conversation_model_check,
	drop constraint qorpera_member_default_models_coding_model_check;
update public.qorpera_member_default_models
set conversation_model = case when conversation_model = 'gpt-6-astra' then 'gpt-6.3-astra' else conversation_model end,
	coding_model = case when coding_model = 'gpt-6-astra' then 'gpt-6.3-astra' else coding_model end,
	version = version + 1, updated_at = clock_timestamp()
where conversation_model = 'gpt-6-astra' or coding_model = 'gpt-6-astra';
alter table public.qorpera_member_default_models
	add constraint qorpera_member_default_models_conversation_model_check check (
		conversation_model in ('gpt-6.3-astra', 'gpt-6.2-sol', 'gemini-4-neon')
	),
	add constraint qorpera_member_default_models_coding_model_check check (
		coding_model in ('gpt-6.3-astra', 'gpt-6.2-sol', 'claude-fable-5-2', 'claude-opus-5-5')
	);

update public.qorpera_coding_sessions set model = 'gpt-6.3-astra'
where harness = 'codex' and model = 'gpt-6-astra';

update public.qorpera_profile_staff s
set model_id = 'gpt-6.3-astra'
where s.model_provider = 'openai' and (
	s.model_id = 'gpt-6-astra' or (
		s.model_id = 'gpt-6.2-sol' and s.folder_retired_at is null and exists (
			select 1 from public.qorpera_folder_entries e
			join public.qorpera_folder_path_versions v on v.version = e.version
			where e.environment_id = s.folder_environment_id and e.kind = 'file'
				and e.key_sha256 = extensions.digest(public.qorpera_folder_key(s.folder_path), 'sha256')
				and v.structured -> 'parse' ->> 'model' is null
		)
	)
);

update public.qorpera_staff_provider_models
set model_id = 'gpt-6.3-astra', version = version + 1, configured_at = clock_timestamp()
where provider = 'openai' and model_id = 'gpt-6-astra';
