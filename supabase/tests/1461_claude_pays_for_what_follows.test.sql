-- @fixture 1458_claude_login_pays_for_conversations.test.sql until "insert into public.qorpera_claude_sign_in_members(user_id) values (pg_temp.clp_owner());"

create function pg_temp.cwf_environment() returns uuid language sql immutable as $$
	select '92400000-0000-4000-8000-000000000020'::uuid
$$;
create function pg_temp.cwf_alice() returns uuid language sql immutable as $$
	select '92400000-0000-4000-8000-000000000030'::uuid
$$;
create function pg_temp.cwf_carol() returns uuid language sql immutable as $$
	select '92400000-0000-4000-8000-000000000032'::uuid
$$;
create function pg_temp.cwf_member() returns uuid language sql immutable as $$
	select '92400000-0000-4000-8000-000000000002'::uuid
$$;
create function pg_temp.cwf_one() returns uuid language sql immutable as $$
	select '14580000-0000-4000-8000-0000000000c1'::uuid
$$;
create function pg_temp.cwf_two() returns uuid language sql immutable as $$
	select '14580000-0000-4000-8000-0000000000c2'::uuid
$$;
create function pg_temp.cwf_gpt() returns uuid language sql as $$
	select (current_setting('qorpera_test.base_sponsor')::jsonb ->> 'binding_id')::uuid
$$;
create function pg_temp.cwf_use(p_login uuid) returns void language plpgsql as $$
begin
	perform pg_temp.base_claims('authenticated', pg_temp.clp_owner());
	perform public.qorpera_use_claude_login(p_login);
	perform pg_temp.base_claims('service_role');
end $$;
create function pg_temp.cwf_go(p_wake public.qorpera_wake_occurrences) returns jsonb language plpgsql as $$
declare v_run public.qorpera_execution_runs; v_binding jsonb;
begin
	perform pg_temp.base_materialize();
	v_run := pg_temp.clp_run(p_wake.id);
	perform pg_temp.base_assert(v_run.id is not null, 'the wake is a run: '
		|| (select to_jsonb(wake)::text from public.qorpera_wake_occurrences wake where wake.id = p_wake.id));
	v_binding := pg_temp.base_start(v_run.id);
	return v_binding || jsonb_build_object('nativeHarness', public.qorpera_native_harness_for(v_run.model_provider));
end $$;
create function pg_temp.cwf_post(p_staff uuid, p_text text) returns jsonb language plpgsql as $$
declare v_state text := pg_temp.clp_post(p_staff, p_text);
begin
	perform pg_temp.base_assert(v_state = 'ok', p_text || ': ' || v_state);
	return pg_temp.cwf_go(pg_temp.clp_newest(p_staff));
end $$;
create function pg_temp.cwf_run(p_binding jsonb) returns public.qorpera_execution_runs language sql as $$
	select * from public.qorpera_execution_runs where id = (p_binding ->> 'runId')::uuid
$$;
create function pg_temp.cwf_end(p_binding jsonb) returns void language plpgsql as $$
begin
	if (pg_temp.cwf_run(p_binding)).session_id is not null then
		perform public.qorpera_send_native_agent_message((p_binding ->> 'leaseId')::uuid, (p_binding ->> 'runId')::uuid,
			(p_binding ->> 'jobId')::uuid, (p_binding ->> 'runnerId')::uuid, (p_binding ->> 'assignmentId')::uuid,
			(p_binding ->> 'credentialCapsuleId')::uuid, (p_binding ->> 'computeIdentityId')::uuid, p_binding ->> 'provider',
			p_binding ->> 'nativeHarness', 'cwf-final', 'Done.', 'final');
	end if;
	perform pg_temp.c4_end_job((p_binding ->> 'runId')::uuid, 'completed');
end $$;
create function pg_temp.cwf_on_claude(p_binding jsonb, p_model text, p_effort text, p_login uuid default pg_temp.cwf_one())
returns boolean language sql as $$
	select run.model_provider = 'anthropic' and run.model_id = p_model and run.claude_model = p_model
		and run.claude_effort = p_effort and pg_temp.clp_login_of(run.sponsor_binding_id) = p_login
	from pg_temp.cwf_run(p_binding) as run
$$;
create function pg_temp.cwf_brief(p_id uuid, p_species text default 'in-house', p_harness text default null) returns jsonb
language sql as $$
	select pg_temp.c4_brief(p_id, p_harness) || case when p_species = 'coding' then jsonb_build_object('species', 'coding',
		'access', 'read', 'repository', '{"host":"github.com","owner":"Qorpera","name":"Qorpera_Base","baseBranch":"master"}'::jsonb)
		|| public.qorpera_company_state_worker_standing('coding', 'read', 'each') else '{}'::jsonb end
$$;
create function pg_temp.cwf_dispatch(p_binding jsonb, p_key text, p_brief jsonb, p_extra jsonb default '{}') returns jsonb language sql as $$
	select pg_temp.c4_dispatch(p_binding, p_key, 'QorperaOS/agents/alice/todos/onboarding/' || p_key, p_brief,
		case when p_brief ->> 'species' = 'coding' then jsonb_build_object('species', 'coding', 'repository', p_brief -> 'repository')
			else '{}'::jsonb end || p_extra)
$$;
create function pg_temp.cwf_saved(p_result jsonb, p_message text) returns void language sql as $$
	select pg_temp.base_assert(p_result #>> '{units,0,outcome}' = 'saved', p_message || ': ' || p_result::text)
$$;
create function pg_temp.cwf_problem(p_result jsonb) returns text language sql as $$
	select p_result #>> '{units,0,problems,0,message}'
$$;
create function pg_temp.cwf_worker_wake(p_worker uuid) returns public.qorpera_wake_occurrences language sql as $$
	select wake.* from public.qorpera_wake_occurrences wake join public.qorpera_runtime_workers worker on worker.occurrence_id = wake.id
	where worker.id = p_worker
$$;
create function pg_temp.cwf_revived(p_worker uuid) returns public.qorpera_wake_occurrences language sql as $$
	select wake.* from public.qorpera_wake_occurrences wake join public.qorpera_runtime_workers worker
		on worker.completion_occurrence_id = wake.id where worker.id = p_worker
$$;
create function pg_temp.cwf_machines() returns jsonb language sql as $$
	select jsonb_build_object('machines', (select jsonb_agg(jsonb_build_array(machine.id, machine.desired_state, machine.wanted_at)
			order by machine.id) from public.qorpera_company_machines machine),
		'woken', (select count(*) from public.qorpera_runtime_worker_events event where event.kind = 'machine_woken'))
$$;
create function pg_temp.cwf_coding_turn(p_worker uuid) returns jsonb language plpgsql as $$
declare v_claim jsonb; v_begin jsonb; v_token uuid; v_turn jsonb;
begin
	perform pg_temp.base_claims('service_role');
	v_claim := public.qorpera_claim_coding_session('exec-1461', 60);
	perform pg_temp.base_assert(v_claim ->> 'workerId' = p_worker::text, 'the executor claims it: ' || coalesce(v_claim::text, 'none'));
	select lease_token into v_token from public.qorpera_coding_sessions where worker_id = p_worker;
	v_begin := public.qorpera_begin_coding_turn(p_worker, v_token, '{}');
	perform pg_temp.base_assert(v_begin ->> 'occurrenceId' is not null, 'its turn begins: ' || v_begin::text);
	v_turn := pg_temp.cwf_go(pg_temp.cwf_worker_wake(p_worker));
	update public.qorpera_coding_sessions set vm_allocation_id = extensions.gen_random_uuid() where worker_id = p_worker;
	if v_turn ->> 'provider' = 'anthropic' then
		perform pg_temp.base_assert((select worker.claude_model = v_turn ->> 'model' and session.model = v_turn ->> 'model'
				and worker.claude_login_id = pg_temp.clp_login_of((pg_temp.cwf_run(v_turn)).sponsor_binding_id)
				and public.qorpera_claude_run_model(pg_temp.cwf_run(v_turn)) = v_turn ->> 'model'
				and public.qorpera_describe_company_run_context(v_turn) -> 'claude'
					= jsonb_build_object('model', worker.claude_model, 'effort', worker.claude_effort)
			from public.qorpera_runtime_workers worker join public.qorpera_coding_sessions session on session.worker_id = worker.id
			where worker.id = p_worker), 'the session, its run and the login name one model: ' || v_turn::text);
	end if;
	return v_turn;
end $$;
create function pg_temp.cwf_coding_done(p_turn jsonb, p_worker uuid, p_results boolean default true) returns void language plpgsql as $$
declare v_token uuid; v_written jsonb; v_parse jsonb;
begin
	perform public.qorpera_submit_coding_turn(p_turn, jsonb_build_object('kind', 'finish', 'operationKey', 'finish-' || (p_turn ->> 'runId'),
		'summary', 'Done.', 'headSha', repeat('a', 40)));
	select lease_token into v_token from public.qorpera_coding_sessions where worker_id = p_worker;
	perform public.qorpera_complete_coding_turn(p_worker, v_token, 'succeeded', 'Done.', null,
		jsonb_build_object('url', 'https://github.com/Qorpera/Qorpera_Base/pull/7', 'number', 7, 'headSha', repeat('a', 40)));
	perform pg_temp.cwf_end(p_turn);
	if not p_results then return; end if;
	v_written := public.qorpera_claim_coding_results_file('14610000-0000-4000-8000-0000000000f1', 60);
	v_parse := jsonb_build_object('kind', 'worker-results', 'outcome', 'succeeded', 'reportedAt', v_written ->> 'reportedAt',
		'decision', null, 'note', null, 'summary', v_written ->> 'summary', 'needs', null, 'files', '[]'::jsonb);
	perform pg_temp.base_commit('{"kind":"platform"}', v_written ->> 'operationKey', jsonb_build_array(
		pg_temp.base_write(v_written ->> 'path', 'worker-results', v_parse::text, v_parse)));
	perform public.qorpera_finish_coding_results_file('14610000-0000-4000-8000-0000000000f1', p_worker,
		(v_written ->> 'generation')::bigint);
end $$;
create function pg_temp.cwf_defaults(p_model text, p_effort text default null, p_coding text default null) returns text
language plpgsql as $$
declare v_version bigint := coalesce((select version from public.qorpera_member_default_models where user_id = pg_temp.clp_owner()), 0);
	v_state text;
begin
	perform pg_temp.base_claims('authenticated', pg_temp.clp_owner());
	v_state := pg_temp.clp_state(format('select public.qorpera_set_member_default_models(%L, %L, %L, %L, null, %s)',
		pg_temp.clp_company(), p_model, p_effort, p_coding, v_version));
	perform pg_temp.base_claims('service_role');
	return v_state;
end $$;
create function pg_temp.cwf_menu(p_staff uuid, p_user uuid default pg_temp.clp_owner()) returns jsonb language plpgsql as $$
declare v jsonb;
begin
	perform pg_temp.base_claims('authenticated', p_user);
	v := public.qorpera_get_session_model(pg_temp.clp_session(p_staff));
	perform pg_temp.base_claims('service_role');
	return v;
end $$;

insert into public.qorpera_claude_sign_in_members(user_id) values (pg_temp.clp_owner());
select pg_temp.c4_login(pg_temp.cwf_one(), pg_temp.clp_owner(), 'canary-1461') \g /dev/null
insert into public.qorpera_claude_logins(id, owner_user_id, principal_id, client_connection_id, key_id, encrypted_envelope,
	envelope_sha256, provider_account_email)
values (pg_temp.cwf_two(), pg_temp.clp_owner(), '12680000-0000-4000-8000-000000000050',
	extensions.gen_random_uuid(), 'vault-root-1', convert_to('canary-1461-b', 'UTF8'),
	encode(extensions.digest(convert_to('canary-1461-b', 'UTF8'), 'sha256'), 'hex'), 'second@example.test');
select pg_temp.clp_activate(true) \g /dev/null

select pg_temp.base_claims('authenticated', pg_temp.clp_owner());
set local role authenticated;
select set_config('qorpera_test.cwf_company_connection', public.qorpera_register_provider_connection(
	'92400000-0000-4000-8000-000000000010', '14610000-0000-4000-8000-0000000000e4', null, 'openai', 'api_key', 'codex-cli',
	'vault://company/openai', 'org-fixture', 'company-api-billing', 'qorpera-provider-consent/v1', null,
	'{"monthly_microusd":1000000000,"reservation_microusd":1000,"max_calls_per_run":32,"max_input_tokens_per_run":2000000,"max_output_tokens_per_run":500000,"max_concurrent_runs":32}',
	true)::text, true) \g /dev/null
select set_config('qorpera_test.cwf_company_sponsor', public.qorpera_create_execution_sponsor_binding(
	'92400000-0000-4000-8000-000000000010', '14610000-0000-4000-8000-0000000000e5', 'company_api_billing',
	(current_setting('qorpera_test.cwf_company_connection')::jsonb ->> 'connection_id')::uuid, 1, true)::text, true) \g /dev/null
reset role;
select pg_temp.base_claims('service_role');
set local role service_role;
select public.qorpera_set_provider_execution_policy('openai', 'api_key', 'codex-cli', 'supported', 'enabled', 64, null, null)
\g /dev/null
reset role;
select public.qorpera_configure_coding_executor(pg_temp.cwf_environment(), 'exec-1461', true, array['codex', 'claude-code', 'gemini'])
\g /dev/null
select public.qorpera_set_coding_repository_grant(pg_temp.cwf_environment(), pg_temp.cwf_alice(),
	'{"host":"github.com","owner":"Qorpera","name":"Qorpera_Base","baseBranch":"master"}', true) \g /dev/null
set local session_replication_role = replica;
insert into public.qorpera_coding_machines(id, kind, profile_id, environment_id, member_user_id, owner, machine_id_sha256, binding)
values ('14610000-0000-4000-8000-0000000000d1', 'member', pg_temp.clp_company(), pg_temp.cwf_environment(), pg_temp.clp_owner(),
	'exec-1461', repeat('7', 64), '{}');
set local session_replication_role = origin;

do $$
begin
	perform pg_temp.base_assert(exists (select 1 from public.qorpera_company_account_sponsor(pg_temp.clp_company(), pg_temp.cwf_alice()))
		and public.qorpera_member_first_run_sponsor(pg_temp.clp_company(), pg_temp.clp_owner()) is not null,
		'0: the company has a ChatGPT account and the member a ChatGPT login');
	perform pg_temp.base_assert(public.qorpera_claude_worker_home(pg_temp.clp_company(), pg_temp.cwf_alice(), pg_temp.clp_owner(),
		(pg_temp.c4_alice() ->> 'runId')::uuid)
		and public.qorpera_claude_worker_machine_wakeable(pg_temp.clp_company(), pg_temp.cwf_alice(),
			(pg_temp.c4_alice() ->> 'runId')::uuid), '0: a company machine runs, and one can be woken');
	perform pg_temp.base_assert(public.qorpera_coding_claude_driver_ready(), '0: coding on Claude Code is ready');
end $$;

do $$
declare v_binding jsonb; v_worker constant uuid := '14610000-0000-4000-8000-0000000000b0';
begin
	begin
		v_binding := pg_temp.c4_alice();
		perform pg_temp.cwf_saved(pg_temp.cwf_dispatch(v_binding, 'gpt-helper', pg_temp.cwf_brief(v_worker)), '1: a GPT conversation''s helper');
		perform pg_temp.base_assert((pg_temp.c4_worker(v_worker)).harness = 'claude-code'
			and (pg_temp.c4_worker(v_worker)).claude_login_id = pg_temp.cwf_one(), '1: it runs on Claude Code as before');
		perform pg_temp.cwf_saved(pg_temp.cwf_dispatch(v_binding, 'gpt-coding', pg_temp.cwf_brief(extensions.gen_random_uuid(),
			'coding', 'codex')), '1: a GPT conversation''s coding on Codex');
		perform pg_temp.base_assert((select payer.binding_id from public.qorpera_coding_owner_payer(pg_temp.clp_company(),
			pg_temp.clp_owner(), 'claude-code', pg_temp.cwf_gpt()) payer) = pg_temp.cwf_gpt(),
			'1: ChatGPT still pays for Claude Code coding from a GPT conversation');
		raise exception 'cwf-undo';
	exception when raise_exception then if sqlerrm <> 'cwf-undo' then raise; end if;
	end;
	perform pg_temp.clp_clear();
	perform pg_temp.cwf_end(pg_temp.c4_alice());
end $$;

create function pg_temp.cwf_first_steps(p_name text) returns jsonb language plpgsql as $$
declare v_talk jsonb; v_helper jsonb; v_worker uuid := extensions.gen_random_uuid(); v_row public.qorpera_runtime_workers;
	v_before jsonb := pg_temp.cwf_machines();
begin
	perform pg_temp.clp_pick(pg_temp.cwf_alice(), 'claude-fable-5-2');
	v_talk := pg_temp.cwf_post(pg_temp.cwf_alice(), 'Please have this done');
	perform pg_temp.base_assert(pg_temp.cwf_on_claude(v_talk, 'claude-fable-5-2', 'high'), p_name || ': the post runs on Claude: '
		|| to_jsonb(pg_temp.cwf_run(v_talk))::text);
	perform pg_temp.cwf_saved(pg_temp.cwf_dispatch(v_talk, p_name || '-helper', pg_temp.cwf_brief(v_worker)), p_name || ': the helper');
	v_row := pg_temp.c4_worker(v_worker);
	perform pg_temp.base_assert(v_row.harness is null and v_row.harness_default and v_row.claude_login_id is null
		and v_row.claude_model is null, p_name || ': a helper gets no harness: ' || to_jsonb(v_row)::text);
	perform pg_temp.base_assert((pg_temp.c4_drain() ->> 'started')::integer = 1, p_name || ': the helper starts at once');
	perform pg_temp.base_assert(not (pg_temp.cwf_worker_wake(v_worker)).payload ? 'harness', p_name || ': in the closed box');
	v_helper := pg_temp.cwf_go(pg_temp.cwf_worker_wake(v_worker));
	perform pg_temp.base_assert(pg_temp.cwf_on_claude(v_helper, 'claude-fable-5-2', 'high'), p_name || ': on the same login and model: '
		|| to_jsonb(pg_temp.cwf_run(v_helper))::text);
	perform pg_temp.cwf_saved(pg_temp.c4_results(v_helper, p_name || '-report', 'QorperaOS/agents/alice/todos/onboarding/'
		|| p_name || '-helper'), p_name || ': the report');
	perform pg_temp.cwf_end(v_helper);
	perform pg_temp.cwf_end(v_talk);
	perform pg_temp.base_assert((pg_temp.c4_drain() ->> 'revivals')::integer = 1, p_name || ': the report wakes the agent');
	v_talk := pg_temp.cwf_go(pg_temp.cwf_revived(v_worker));
	perform pg_temp.base_assert(pg_temp.cwf_on_claude(v_talk, 'claude-fable-5-2', 'high'), p_name || ': the report is read on Claude');
	perform pg_temp.base_assert(pg_temp.cwf_machines() = v_before, p_name || ': no machine was woken');
	return v_talk;
end $$;

do $$
declare v_talk jsonb;
begin
	set local session_replication_role = replica;
	update public.qorpera_provider_connections set status = 'disabled' where provider = 'openai';
	set local session_replication_role = origin;
	perform pg_temp.base_assert(public.qorpera_member_first_run_sponsor(pg_temp.clp_company(), pg_temp.clp_owner()) is null
		and not exists (select 1 from public.qorpera_company_account_sponsor(pg_temp.clp_company(), pg_temp.cwf_alice())),
		'2: a member with only a Claude login');
	v_talk := pg_temp.cwf_first_steps('only');
	raise exception 'cwf-undo';
exception when raise_exception then if sqlerrm <> 'cwf-undo' then raise; end if;
end $$;

do $$
declare v_talk jsonb; v_note jsonb; v_answered jsonb; v_turn jsonb; v_worker constant uuid := '14610000-0000-4000-8000-0000000000b1';
	v_card uuid := extensions.gen_random_uuid(); v_wake public.qorpera_wake_occurrences; v_row public.qorpera_runtime_workers;
	v_before jsonb := pg_temp.cwf_machines(); v_earlier uuid[] := array(select id from public.qorpera_execution_runs); v_review uuid;
begin
	v_talk := pg_temp.cwf_first_steps('chain');
	perform public.qorpera_folder_send_coworker_message(v_talk, pg_temp.cwf_carol(), 'cwf-note', 'Please ask the member.', true);
	v_note := pg_temp.cwf_go(pg_temp.clp_newest(pg_temp.cwf_carol()));
	perform pg_temp.base_assert(pg_temp.cwf_on_claude(v_note, 'claude-fable-5-2', 'high'), '3: the coworker is on Claude');
	perform public.qorpera_append_native_interaction_request((v_note ->> 'leaseId')::uuid, (v_note ->> 'runId')::uuid,
		(v_note ->> 'jobId')::uuid, (v_note ->> 'runnerId')::uuid, (v_note ->> 'assignmentId')::uuid,
		(v_note ->> 'credentialCapsuleId')::uuid, (v_note ->> 'computeIdentityId')::uuid, 'anthropic', 'claude-code', v_card,
		'{"schema":"qorpera.interaction/v1","surface":"question","title":"Which?",
		"payload":{"options":[{"label":"A","value":"a"},{"label":"B","value":"b"}]}}');
	perform public.qorpera_record_action_review(v_note, jsonb_build_object('callId', 'cwf-review', 'tool', 'send_email',
		'effect', 'external', 'argumentSha256', repeat('d', 64), 'action', jsonb_build_object('title', 'Send an email',
			'target', 'bob@acme.test', 'details', jsonb_build_object('subject', 'Moved')), 'decision', 'ask', 'ruleIds', '[]'::jsonb,
		'builtIn', 'none', 'reason', 'Unsure.', 'proposedRule', null, 'reviewerModel', 'gpt-6-luna'));
	select id into strict v_review from public.qorpera_action_reviews where run_id = (v_note ->> 'runId')::uuid;
	perform pg_temp.cwf_end(v_note);
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_session_models
		where session_id = pg_temp.clp_session(pg_temp.cwf_carol())), '3: the card stands in a thread with no model');
	perform pg_temp.base_assert(public.qorpera_card_run(pg_temp.clp_session(pg_temp.cwf_carol()), v_card) = (v_note ->> 'runId')::uuid
		and public.qorpera_card_run(pg_temp.clp_session(pg_temp.cwf_carol()), v_review) = (v_note ->> 'runId')::uuid
		and public.qorpera_card_run(pg_temp.clp_session(pg_temp.cwf_alice()), v_card) is null
		and public.qorpera_card_run(pg_temp.clp_session(pg_temp.cwf_alice()), v_review) is null,
		'3: a card names the run that raised it, in its own conversation only');
	perform pg_temp.base_assert(public.qorpera_session_wants_claude(pg_temp.clp_session(pg_temp.cwf_carol()), pg_temp.clp_owner(),
			(v_note ->> 'runId')::uuid)
		and not public.qorpera_session_wants_claude(pg_temp.clp_session(pg_temp.cwf_carol()), pg_temp.cwf_member(),
			(v_note ->> 'runId')::uuid)
		and not public.qorpera_session_wants_claude(pg_temp.clp_session(pg_temp.cwf_carol()), pg_temp.clp_owner()),
		'3: only the owner of the login goes on with it, and only for the card');

	begin
		perform pg_temp.clp_activate(false);
		perform pg_temp.base_claims('authenticated', pg_temp.clp_owner());
		perform pg_temp.base_assert(pg_temp.clp_state(format('select public.qorpera_answer_interaction(%L, %L, %L, ''answered'',
			''{"values":["a"]}'', %L, 1)', pg_temp.clp_session(pg_temp.cwf_carol()), extensions.gen_random_uuid(), v_card,
			pg_temp.cwf_gpt())) = 'QRC04', '3: with the switch off the answer is refused, not sent to ChatGPT');
		perform pg_temp.base_claims('service_role');
		raise exception 'cwf-undo';
	exception when raise_exception then if sqlerrm <> 'cwf-undo' then raise; end if;
	end;
	perform pg_temp.base_claims('authenticated', pg_temp.clp_owner());
	perform public.qorpera_answer_interaction(pg_temp.clp_session(pg_temp.cwf_carol()), extensions.gen_random_uuid(), v_card,
		'answered', '{"values":["a"]}', pg_temp.cwf_gpt(), 1);
	perform pg_temp.base_claims('service_role');
	v_wake := pg_temp.clp_newest(pg_temp.cwf_carol());
	begin
		perform public.qorpera_folder_admit_wakes(pg_temp.clp_company());
		perform pg_temp.base_assert(pg_temp.clp_state(format('insert into public.qorpera_wake_occurrences(id, profile_id,
			environment_id, wake_kind, source_kind, source_id, staff_agent_id, requested_by_user_id, sponsor_binding_id,
			sponsor_version, session_id, trigger_id, occurrence_key, scheduled_for, not_before, payload)
			select %L, profile_id, environment_id, wake_kind, source_kind, source_id, staff_agent_id, requested_by_user_id, %L, 1,
				session_id, trigger_id, occurrence_key || '':forged'', scheduled_for, not_before, payload
			from public.qorpera_wake_occurrences where id = %L', extensions.gen_random_uuid(), pg_temp.cwf_gpt(), v_wake.id)) = '42501',
			'3: no path wakes the agent for that answer on ChatGPT');
		raise exception 'cwf-undo';
	exception when raise_exception then if sqlerrm <> 'cwf-undo' then raise; end if;
	end;
	v_answered := pg_temp.cwf_go(v_wake);
	perform pg_temp.base_assert(v_wake.wake_kind = 'room' and pg_temp.cwf_on_claude(v_answered, 'claude-fable-5-2', 'high'),
		'3: the answer goes on with the login and model of the run that asked: ' || to_jsonb(pg_temp.cwf_run(v_answered))::text);
	perform pg_temp.cwf_end(v_answered);
	set local session_replication_role = replica;
	update public.qorpera_action_reviews set held_until = clock_timestamp() - interval '1 minute' where id = v_review;
	set local session_replication_role = origin;
	perform pg_temp.base_claims('authenticated', pg_temp.clp_owner());
	perform public.qorpera_answer_action_review(v_review, extensions.gen_random_uuid(), 'allow_once', null, pg_temp.cwf_gpt(), 1);
	perform pg_temp.base_claims('service_role');
	v_answered := pg_temp.cwf_go(pg_temp.clp_newest(pg_temp.cwf_carol()));
	perform pg_temp.base_assert(pg_temp.cwf_on_claude(v_answered, 'claude-fable-5-2', 'high'), '3: so does an approval');
	perform pg_temp.c4_end_job((v_answered ->> 'runId')::uuid, 'failed');
	perform pg_temp.base_claims('authenticated', pg_temp.clp_owner());
	perform public.qorpera_retry_room_delivery((v_answered ->> 'runId')::uuid, pg_temp.cwf_gpt(), 1);
	perform pg_temp.base_claims('service_role');
	v_answered := pg_temp.cwf_go(pg_temp.clp_newest(pg_temp.cwf_carol()));
	perform pg_temp.base_assert(pg_temp.cwf_on_claude(v_answered, 'claude-fable-5-2', 'high'), '3: and its retry');
	perform pg_temp.cwf_end(v_answered);

	perform pg_temp.cwf_saved(pg_temp.cwf_dispatch(v_talk, 'chain-coding', pg_temp.cwf_brief(v_worker, 'coding', 'claude-code')),
		'3: coding on Claude Code');
	v_row := pg_temp.c4_worker(v_worker);
	perform pg_temp.base_assert(v_row.owner_sponsor_binding_id = (pg_temp.cwf_run(v_talk)).sponsor_binding_id
		and v_row.claude_login_id = pg_temp.cwf_one() and v_row.claude_model = 'claude-fable-5-2' and v_row.claude_effort = 'high'
		and (select model from public.qorpera_coding_sessions where worker_id = v_worker) = 'claude-fable-5-2',
		'3: the conversation''s login and model code: ' || to_jsonb(v_row)::text);
	perform pg_temp.base_assert(public.qorpera_coding_session_login_state(v_row) = 'ready'
		and not exists (select 1 from public.qorpera_coding_session_login_candidates(v_row, 'claude-code'))
		and not exists (select 1 from public.qorpera_coding_session_login_candidates(v_row, 'codex')),
		'3: and no other login is offered for it');
	v_turn := pg_temp.cwf_coding_turn(v_worker);
	perform pg_temp.base_assert(pg_temp.cwf_on_claude(v_turn, 'claude-fable-5-2', 'high'), '3: the coding turn is on Claude: '
		|| to_jsonb(pg_temp.cwf_run(v_turn))::text);
	perform pg_temp.base_assert(public.qorpera_authorize_coding_turn(v_turn) #>> '{coding,workerId}' = v_worker::text,
		'3: and may do its work');
	perform pg_temp.cwf_coding_done(v_turn, v_worker);
	perform pg_temp.cwf_end(v_talk);
	perform pg_temp.base_assert((pg_temp.c4_drain() ->> 'revivals')::integer = 1, '3: its completion wakes the agent');
	v_talk := pg_temp.cwf_go(pg_temp.cwf_revived(v_worker));
	perform pg_temp.base_assert(pg_temp.cwf_on_claude(v_talk, 'claude-fable-5-2', 'high'), '3: on Claude');
	perform pg_temp.base_assert((select count(*) from public.qorpera_execution_runs where id <> all(v_earlier)) = 9
		and not exists (select 1 from public.qorpera_execution_runs where id <> all(v_earlier) and model_provider <> 'anthropic'),
		'3: no run of the chain is ChatGPT''s: ' || (select jsonb_agg(jsonb_build_array(source_kind, model_provider))::text from public.qorpera_execution_runs where id <> all(v_earlier)));
	perform pg_temp.base_assert(pg_temp.cwf_machines() = v_before, '3: and no machine was woken');
	perform set_config('qorpera_test.cwf_talk', v_talk::text, false);
end $$;

do $$
declare v_talk jsonb := current_setting('qorpera_test.cwf_talk')::jsonb; v_run uuid := (v_talk ->> 'runId')::uuid;
	v_gpt uuid := (pg_temp.c4_alice() ->> 'runId')::uuid; v_company uuid := pg_temp.clp_company(); v_call text; v_automation uuid;
	v_missions integer; v_sessions integer; v_automations integer; v_state text;
begin
	select count(*) into v_missions from public.qorpera_missions;
	select count(*) into v_sessions from public.qorpera_surface_sessions;
	v_automation := (public.qorpera_native_surface_manage_automation(v_company, 'create', null, 'Pulse', 'Check things',
		'Every day · 09:00', p_run_id => v_gpt) ->> 'id')::uuid;
	select count(*) into v_automations from public.qorpera_surface_automations;
	foreach v_call in array array[
		'qorpera_native_mission_create(%1$L, ''Shop'', ''Build it'', p_run_id => %2$L)',
		'qorpera_native_mission_add_tasks(%1$L, extensions.gen_random_uuid(), ''[]'', p_run_id => %2$L)',
		'qorpera_native_surface_manage_automation(%1$L, ''create'', null, ''Second'', ''Check more'', p_run_id => %2$L)',
		'qorpera_native_surface_manage_automation(%1$L, ''update'', %3$L, null, ''Check more'', p_run_id => %2$L)',
		'qorpera_native_surface_manage_automation(%1$L, ''update'', %3$L, null, null, null, null, true, %2$L)',
		'qorpera_native_spawn_cross_surface_session(%1$L, extensions.gen_random_uuid(), ''shop'', ''Build it'', p_run_id => %2$L)',
		'qorpera_native_surface_steer_session(%1$L, extensions.gen_random_uuid(), ''Go on'', p_run_id => %2$L)'] loop
		v_state := pg_temp.clp_state('select public.' || format(v_call, v_company, v_run, v_automation));
		perform pg_temp.base_assert(v_state = case when v_call like '%mission_create%' or v_call like '%''create'', null%' then 'ok'
			when v_call like '%manage_automation%' then '55000' else 'P0002' end, '4: from a Claude conversation all but another payer''s automation is open: '
			|| v_call || ' ' || v_state);
		perform pg_temp.base_assert(pg_temp.clp_state('select public.' || format(v_call, v_company, null, v_automation)) = '42501'
			and pg_temp.clp_state('select public.' || format(v_call, v_company, extensions.gen_random_uuid(), v_automation)) = '42501'
			and pg_temp.clp_state('select public.' || format(v_call, extensions.gen_random_uuid(), v_gpt, v_automation)) = '42501',
			'4: and without the run that asks, or with another company''s: ' || v_call);
		perform pg_temp.base_assert(pg_temp.clp_state('select public.' || format(v_call, v_company, v_gpt, v_automation))
			not in ('55000', '42501'), '4: a GPT conversation is answered as before: ' || v_call);
		begin
			perform pg_temp.clp_activate(false);
			perform pg_temp.base_assert(pg_temp.clp_state('select public.' || format(v_call, v_company, null, v_automation))
				not in ('55000', '42501', '42883'), '4: while no release runs Claude a host may leave the run out: ' || v_call);
			perform pg_temp.base_assert(pg_temp.clp_state('select public.' || format(v_call, v_company, extensions.gen_random_uuid(),
				v_automation)) = '42501' and pg_temp.clp_state('select public.' || format(v_call, v_company, v_run, v_automation)) = '55000',
				'4: but never name another: ' || v_call);
			raise exception 'cwf-undo';
		exception when raise_exception then if sqlerrm <> 'cwf-undo' then raise; end if;
		end;
	end loop;
	perform pg_temp.base_assert(pg_temp.clp_state(format('select public.qorpera_native_surface_manage_automation(%L, ''delete'', %L)',
		v_company, v_automation)) = '42501', '4: stopping one names the run too');
	perform pg_temp.base_assert(exists (select 1 from public.qorpera_native_host_calls where name = 'qorpera_native_mission_create')
		and (select count(*) from pg_proc where proname in ('qorpera_native_mission_create', 'qorpera_native_mission_add_tasks',
			'qorpera_native_surface_manage_automation', 'qorpera_native_spawn_cross_surface_session',
			'qorpera_native_surface_steer_session')
			and has_function_privilege('service_role', oid, 'execute') and not has_function_privilege('authenticated', oid, 'execute')) = 5,
		'4: the host still calls them, once each');
	perform public.qorpera_native_surface_manage_automation(v_company, 'update', v_automation, p_enabled => false, p_run_id => v_run);
	perform pg_temp.base_assert((select not enabled and next_run_at is null from public.qorpera_surface_automations
		where id = v_automation), '4: a Claude conversation may stop an automation');
	perform public.qorpera_native_surface_manage_automation(v_company, 'delete', v_automation, p_run_id => v_run);
	perform pg_temp.base_assert((select count(*) from public.qorpera_missions) = v_missions + 2
		and (select count(*) from public.qorpera_missions where claude_binding_id is not null) = 1
		and (select count(*) from public.qorpera_surface_sessions) = v_sessions
		and (select count(*) from public.qorpera_surface_automations) = v_automations + 1
		and (select count(*) from public.qorpera_surface_automations where claude_binding_id is not null) = 1,
		'4: only what each conversation may ask for is there');
end $$;

do $$
declare v_talk jsonb := current_setting('qorpera_test.cwf_talk')::jsonb; v_lead constant uuid := '14610000-0000-4000-8000-0000000000b6';
	v_sub constant uuid := '14610000-0000-4000-8000-0000000000b7'; v_run jsonb; v_machines jsonb := pg_temp.cwf_machines();
begin
	perform pg_temp.cwf_saved(pg_temp.cwf_dispatch(v_talk, 'may-delegate', pg_temp.cwf_brief(v_lead, 'in-house', 'codex'),
		'{"allowSubworkers":true}'), '4: a helper that may delegate');
	perform pg_temp.base_assert((pg_temp.c4_worker(v_lead)).harness is null and (pg_temp.c4_worker(v_lead)).allow_subworkers
		and (pg_temp.c4_drain() ->> 'started')::integer = 1, '4: it has no harness of its own');
	v_run := pg_temp.cwf_go(pg_temp.cwf_worker_wake(v_lead));
	perform pg_temp.base_assert(pg_temp.cwf_on_claude(v_run, 'claude-fable-5-2', 'high'), '4: and runs on Claude');
	perform pg_temp.cwf_saved(pg_temp.cwf_dispatch(v_run, 'delegated-to', pg_temp.cwf_brief(v_sub, 'in-house', 'codex')), '4: its own helper');
	perform pg_temp.base_assert((pg_temp.c4_worker(v_sub)).harness is null and (pg_temp.c4_worker(v_sub)).depth = 1
		and (pg_temp.c4_drain() ->> 'started')::integer = 1, '4: has none either');
	v_run := pg_temp.cwf_go(pg_temp.cwf_worker_wake(v_sub));
	perform pg_temp.base_assert(pg_temp.cwf_on_claude(v_run, 'claude-fable-5-2', 'high') and pg_temp.cwf_machines() = v_machines,
		'4: and runs on Claude too, with no machine');
	raise exception 'cwf-undo';
exception when raise_exception then if sqlerrm <> 'cwf-undo' then raise; end if;
end $$;

do $$
declare v_talk jsonb := current_setting('qorpera_test.cwf_talk')::jsonb; v_harness text; v_result jsonb; v_brief jsonb;
	v_binding uuid := (pg_temp.cwf_run(v_talk)).sponsor_binding_id; v_worker uuid; v_words constant text :=
		'This conversation is on Claude, so its coding runs on Claude Code. Dispatch with harness claude-code.';
begin
	foreach v_harness in array array['codex', 'gemini'] loop
		v_brief := pg_temp.cwf_brief(extensions.gen_random_uuid(), 'coding', v_harness);
		v_result := pg_temp.cwf_dispatch(v_talk, 'refused-' || v_harness, v_brief);
		perform pg_temp.c4_refused(v_result, v_brief, v_words);
		perform pg_temp.base_assert(pg_temp.clp_state(format('select public.qorpera_coding_owner_payer(%L, %L, %L, %L)',
			pg_temp.clp_company(), pg_temp.clp_owner(), v_harness, v_binding)) = '55000'
			and public.qorpera_coding_owner_problem(pg_temp.clp_company(), pg_temp.clp_owner(), v_harness, v_binding) = v_words,
			'5: nobody pays for it on ' || v_harness);
	end loop;
	perform pg_temp.base_assert(pg_temp.clp_state(format('select public.qorpera_coding_owner_payer(%L, %L, ''claude-code'', %L)',
		pg_temp.clp_company(), pg_temp.cwf_member(), v_binding)) = '42501', '5: nor does the login pay for another member');
	begin
		insert into public.qorpera_member_default_models(user_id, coding_model, coding_effort)
		values (pg_temp.clp_owner(), 'gemini-4-neon', 'medium');
		v_worker := extensions.gen_random_uuid();
		perform pg_temp.cwf_saved(pg_temp.cwf_dispatch(v_talk, 'with-gemini', pg_temp.cwf_brief(v_worker, 'coding', 'claude-code')),
			'5: a member who chose Gemini for coding codes on Claude from there');
		perform pg_temp.base_assert((pg_temp.c4_worker(v_worker)).claude_model = 'claude-fable-5-2'
			and (pg_temp.c4_worker(v_worker)).claude_effort = 'high', '5: on the conversation''s model');
		raise exception 'cwf-undo';
	exception when raise_exception then if sqlerrm <> 'cwf-undo' then raise; end if;
	end;
	begin
		insert into public.qorpera_member_default_models(user_id, coding_model, coding_effort)
		values (pg_temp.clp_owner(), 'claude-opus-5-5', 'max');
		v_worker := extensions.gen_random_uuid();
		perform pg_temp.cwf_saved(pg_temp.cwf_dispatch(v_talk, 'with-opus', pg_temp.cwf_brief(v_worker, 'coding', 'claude-code')),
			'5: a member with a Claude coding model');
		perform pg_temp.base_assert(pg_temp.cwf_on_claude(pg_temp.cwf_coding_turn(v_worker), 'claude-opus-5-5', 'max'),
			'5: the run names the model that codes');
		raise exception 'cwf-undo';
	exception when raise_exception then if sqlerrm <> 'cwf-undo' then raise; end if;
	end;
end $$;

create function pg_temp.cwf_open(p_binding jsonb) returns text language plpgsql security definer set search_path = pg_catalog, public as $$
declare v jsonb;
begin
	v := public.qorpera_open_claude_login_for_run('12680000-0000-4000-8000-000000000040', repeat('c', 64),
		p_binding - array['provider', 'nativeHarness', 'model']);
	return coalesce(v ->> 'claudeLoginId', v ->> 'reason');
exception when others then return sqlstate;
end $$;
grant execute on function pg_temp.cwf_open(jsonb) to qorpera_secret_broker;
savepoint cwf_logins;
do $$
declare v_talk jsonb := current_setting('qorpera_test.cwf_talk')::jsonb; v_worker constant uuid := '14610000-0000-4000-8000-0000000000b2';
	v_home constant uuid := '14610000-0000-4000-8000-0000000000b3'; v_turn jsonb; v_words text;
begin
	perform pg_temp.cwf_use(pg_temp.cwf_two());
	perform pg_temp.cwf_saved(pg_temp.cwf_dispatch(v_talk, 'two-logins', pg_temp.cwf_brief(v_worker, 'coding', 'claude-code')),
		'6: coding after the member switched login');
	perform pg_temp.cwf_saved(pg_temp.cwf_dispatch(v_talk, 'two-home', pg_temp.cwf_brief(v_home, 'in-house', 'claude-code')),
		'6: and a helper on the agent''s machine');
	perform pg_temp.base_assert((pg_temp.c4_worker(v_worker)).claude_login_id = pg_temp.cwf_one()
		and pg_temp.clp_login_of((pg_temp.c4_worker(v_worker)).owner_sponsor_binding_id) = pg_temp.cwf_one()
		and (pg_temp.c4_worker(v_home)).claude_login_id = pg_temp.cwf_one(), '6: both open the login that pays for the conversation');
	v_turn := pg_temp.cwf_coding_turn(v_worker);
	perform pg_temp.base_assert(pg_temp.cwf_on_claude(v_turn, 'claude-fable-5-2', 'high'), '6: so does the turn');
	perform set_config('qorpera_test.cwf_turn', v_turn::text, false);
end $$;
set local session authorization qorpera_secret_broker;
select set_config('qorpera_test.cwf_opened', pg_temp.cwf_open(current_setting('qorpera_test.cwf_turn')::jsonb), false) \g /dev/null
reset session authorization;
savepoint cwf_mixed;
set local session_replication_role = replica;
update public.qorpera_claude_worker_leases set claude_login_id = pg_temp.cwf_two()
where worker_id = '14610000-0000-4000-8000-0000000000b2';
set local session_replication_role = origin;
set local session authorization qorpera_secret_broker;
select pg_temp.cwf_open(current_setting('qorpera_test.cwf_turn')::jsonb) as mixed \gset cwf_
reset session authorization;
rollback to savepoint cwf_mixed;
select pg_temp.base_assert(current_setting('qorpera_test.cwf_opened') = pg_temp.cwf_one()::text,
	'6: the vault opens it: ' || current_setting('qorpera_test.cwf_opened')) \g /dev/null
select pg_temp.base_assert(:'cwf_mixed' = '42501', '6: and never a login other than the one that pays') \g /dev/null
do $$
declare v_talk jsonb := current_setting('qorpera_test.cwf_talk')::jsonb; v_worker constant uuid := '14610000-0000-4000-8000-0000000000b2';
	v_turn jsonb := current_setting('qorpera_test.cwf_turn')::jsonb; v_folder constant text := 'QorperaOS/agents/alice/todos/onboarding/two-logins';
	v_gpt jsonb; v_result jsonb; v_codex constant uuid := '14610000-0000-4000-8000-0000000000b4'; v_state text;
	v_row public.qorpera_runtime_workers;
begin
	perform pg_temp.cwf_coding_done(v_turn, v_worker);
	perform pg_temp.cwf_end(v_talk);
	perform pg_temp.clp_clear();
	v_talk := pg_temp.cwf_post(pg_temp.cwf_alice(), 'Go on');
	perform pg_temp.base_assert(pg_temp.cwf_on_claude(v_talk, 'claude-fable-5-2', 'high', pg_temp.cwf_two()),
		'6: the next post is on the login now in use');
	perform pg_temp.cwf_saved(pg_temp.c4_followup(v_talk, 'two-followup', v_folder, 'One more thing.'), '6: its follow-up of the session');
	v_row := pg_temp.c4_worker(v_worker);
	perform pg_temp.base_assert(v_row.claude_login_id = pg_temp.cwf_two()
		and v_row.owner_sponsor_binding_id = (pg_temp.cwf_run(v_talk)).sponsor_binding_id, '6: is paid as that post is');
	v_turn := pg_temp.cwf_coding_turn(v_worker);
	perform pg_temp.base_assert(pg_temp.cwf_on_claude(v_turn, 'claude-fable-5-2', 'high', pg_temp.cwf_two()), '6: turn and all');
	perform pg_temp.cwf_coding_done(v_turn, v_worker);
	perform pg_temp.cwf_end(v_talk);
	perform pg_temp.clp_clear();

	perform pg_temp.clp_pick(pg_temp.cwf_alice(), 'gpt-6.2-sol');
	v_gpt := pg_temp.cwf_post(pg_temp.cwf_alice(), 'On GPT now');
	perform pg_temp.base_assert((pg_temp.cwf_run(v_gpt)).model_provider = 'openai', '7: the conversation is on GPT');
	v_state := pg_temp.cwf_problem(pg_temp.c4_followup(v_gpt, 'gpt-followup', v_folder, 'Go on.'));
	perform pg_temp.base_assert(v_state like '%runs on a Claude login and this conversation does not. Start a new coding session%',
		'7: it cannot follow up what a Claude login pays for: ' || coalesce(v_state, 'saved'));
	perform pg_temp.cwf_saved(pg_temp.cwf_dispatch(v_gpt, 'on-codex', pg_temp.cwf_brief(v_codex, 'coding', 'codex')), '7: a session on Codex');
	perform pg_temp.base_assert(pg_temp.clp_login_of((pg_temp.c4_worker(v_codex)).owner_sponsor_binding_id) is null,
		'7: which ChatGPT pays for');
	v_turn := pg_temp.cwf_coding_turn(v_codex);
	perform pg_temp.base_assert((pg_temp.cwf_run(v_turn)).model_provider = 'openai', '7: as before');
	perform pg_temp.cwf_coding_done(v_turn, v_codex);
	perform pg_temp.cwf_end(v_gpt);
	perform pg_temp.clp_clear();
	perform pg_temp.clp_pick(pg_temp.cwf_alice(), 'claude-opus-5-5');
	v_talk := pg_temp.cwf_post(pg_temp.cwf_alice(), 'And on Claude again');
	v_state := pg_temp.cwf_problem(pg_temp.c4_followup(v_talk, 'claude-followup', 'QorperaOS/agents/alice/todos/onboarding/on-codex', 'Go on.'));
	perform pg_temp.base_assert(v_state like '%is not paid by that login. Start a new coding session with harness claude-code%',
		'7: nor the other way round: ' || coalesce(v_state, 'saved'));
	perform pg_temp.base_assert((pg_temp.c4_worker(v_codex)).sequence = 1 and (pg_temp.c4_worker(v_codex)).state = 'succeeded'
		and (pg_temp.c4_worker(v_worker)).sequence = 2 and (pg_temp.c4_worker(v_worker)).state = 'succeeded'
		and public.qorpera_claim_coding_session('exec-1461', 60) is null, '7: and no turn was prepared');
end $$;
rollback to savepoint cwf_logins;

do $$
declare v_talk jsonb := current_setting('qorpera_test.cwf_talk')::jsonb; v_worker constant uuid := '14610000-0000-4000-8000-0000000000b5';
	v_row public.qorpera_runtime_workers; v jsonb; v_turn jsonb;
begin
	perform pg_temp.cwf_saved(pg_temp.cwf_dispatch(v_talk, 'fails-later', pg_temp.cwf_brief(v_worker, 'coding', 'claude-code')), '8: a session');
	v_row := pg_temp.c4_worker(v_worker);
	begin
		v_turn := pg_temp.cwf_coding_turn(v_worker);
		perform pg_temp.c4_end_job((v_turn ->> 'runId')::uuid, 'failed');
		v := public.qorpera_coding_turn_failure(v_row, 'The coding turn did not finish: refused [code=CODING_CLAUDE_SIGNED_OUT]');
		perform pg_temp.base_assert(v ->> 'summary' like 'Claude did not accept the login%sign in to Claude again%'
			and v ->> 'summary' not like '%ChatGPT%', '8: a refused sign-in names Claude: ' || v::text);
		v := public.qorpera_coding_turn_failure(v_row, 'The coding turn did not finish: refused [code=CODING_CLAUDE_BUSY]');
		perform pg_temp.base_assert(v ->> 'reason' = 'CODING_CLAUDE_BUSY' and v ->> 'summary' = 'Claude was too busy to take this coding '
			|| 'session''s work, so the coding turn stopped. The login is fine. The files the turn wrote stay in the session''s workspace as '
			|| 'it left them; a follow-up turn continues from them.', '8: a busy Claude is not a full plan: ' || v::text);
		v := public.qorpera_coding_turn_failure(v_row, 'The coding turn did not finish: refused [code=CODING_CLAUDE_RATE_LIMITED]');
		perform pg_temp.base_assert(v ->> 'summary' like 'The Claude plan that pays for this session reached its limit%', '8: which is said apart');
		raise exception 'cwf-undo';
	exception when raise_exception then if sqlerrm <> 'cwf-undo' then raise; end if;
	end;
	begin
		v_turn := pg_temp.cwf_coding_turn(v_worker);
		perform public.qorpera_record_provider_usage_signal(v_turn, 'usage_limit', clock_timestamp() + interval '2 hours');
		perform pg_temp.c4_end_job((v_turn ->> 'runId')::uuid, 'failed');
		v := public.qorpera_coding_turn_failure(v_row, 'The coding turn did not finish.');
		perform pg_temp.base_assert(v ->> 'reason' = 'usage_limit' and v ->> 'summary' like 'The Claude login paying for this work%resets on%'
			and v ->> 'summary' not like '%another of their logins%', '8: so does a used-up plan: ' || v::text);
		raise exception 'cwf-undo';
	exception when raise_exception then if sqlerrm <> 'cwf-undo' then raise; end if;
	end;
	begin
		update public.qorpera_claude_logins set status = 'revoked', revoked_at = statement_timestamp(), key_id = null,
			encrypted_envelope = null, envelope_sha256 = null, in_use = false where id = pg_temp.cwf_one();
		v := public.qorpera_coding_turn_failure(v_row, 'The coding turn did not finish.');
		perform pg_temp.base_assert(v ->> 'reason' = 'login_removed' and v ->> 'summary' like 'The Claude login%'
			and v ->> 'summary' like '%sign in to Claude again%' and v ->> 'summary' not like '%another of their logins%'
			and v ->> 'summary' not like '%ChatGPT%', '8: a session whose Claude login ended says so: ' || v::text);
		raise exception 'cwf-undo';
	exception when raise_exception then if sqlerrm <> 'cwf-undo' then raise; end if;
	end;
	perform pg_temp.clp_clear();
	perform pg_temp.cwf_end(v_talk);
end $$;

do $$
declare v_bob uuid := pg_temp.clp_bob(); v_session uuid := pg_temp.clp_session(pg_temp.clp_bob()); v jsonb; v_talk jsonb;
	v_state text; v_replay text; v_wakes integer; v_member_payer jsonb; v_login jsonb; v_wake public.qorpera_wake_occurrences;
begin
	v := pg_temp.cwf_menu(v_bob);
	perform pg_temp.base_assert(v -> 'claude' = '{"runs":false,"state":"ready","email":"owner@example.test","resetsAt":null}'::jsonb
		and v ->> 'model_id' = 'gpt-6.3-astra', '9: a conversation on GPT, for a member who could use Claude: ' || v::text);
	perform pg_temp.base_assert(pg_temp.cwf_menu(v_bob, pg_temp.cwf_member()) -> 'claude'
		= '{"runs":false,"state":"none","email":null,"resetsAt":null}'::jsonb, '9: and for one who could not');
	perform pg_temp.base_assert((select provolatile from pg_proc where proname = 'qorpera_get_session_model') = 's',
		'9: reading it writes nothing');
	v := pg_temp.cwf_menu(v_bob);

	perform pg_temp.base_assert(pg_temp.cwf_defaults('claude-opus-5-5', 'xhigh') = 'ok', '10: Claude is a conversation default');
	perform pg_temp.base_claims('authenticated', pg_temp.clp_owner());
	v := public.qorpera_get_member_default_models(pg_temp.clp_company());
	perform pg_temp.base_assert(v ->> 'conversationModel' = 'claude-opus-5-5' and v ->> 'conversationEffort' = 'xhigh'
		and v -> 'conversationModels' @> '["claude-opus-5-5","claude-fable-5-2"]'
		and v #> '{conversationEfforts,claude-opus-5-5}' = '["low","medium","high","xhigh"]'::jsonb
		and public.qorpera_get_member_default_models(null) -> 'conversationModels' @> '["claude-opus-5-5"]',
		'10: and listed as one: ' || v::text);
	perform pg_temp.base_claims('authenticated', pg_temp.cwf_member());
	perform pg_temp.base_assert(not public.qorpera_get_member_default_models(pg_temp.clp_company()) -> 'conversationModels' ? 'claude-opus-5-5'
		and pg_temp.clp_state(format('select public.qorpera_set_member_default_models(%L, ''claude-opus-5-5'', null, null, null, 0)',
			pg_temp.clp_company())) = 'QRC02'
		and pg_temp.clp_state('select public.qorpera_set_member_default_models(null, ''claude-opus-5-5'', null, null, null, 0)') = 'QRC02',
		'10: not for a member without Claude');
	perform pg_temp.base_claims('service_role');
	v := pg_temp.cwf_menu(v_bob);
	perform pg_temp.base_assert(v ->> 'model_id' = 'claude-opus-5-5' and v ->> 'reasoning_effort' = 'xhigh'
		and (v #>> '{claude,runs}')::boolean and (pg_temp.cwf_menu(v_bob, pg_temp.cwf_member()) #>> '{claude,runs}')::boolean = false,
		'10: a conversation with no model is then on Claude for that member alone: ' || v::text);

	v_talk := pg_temp.cwf_post(v_bob, 'On my default');
	perform pg_temp.base_assert(pg_temp.cwf_on_claude(v_talk, 'claude-opus-5-5', 'xhigh')
		and not exists (select 1 from public.qorpera_session_models where session_id = v_session),
		'10: a Claude login pays, and the conversation keeps no model: ' || to_jsonb(pg_temp.cwf_run(v_talk))::text);
	perform pg_temp.cwf_end(v_talk);
	perform pg_temp.base_claims('authenticated', pg_temp.clp_owner());
	perform public.qorpera_set_session_service_tier(v_session, 'standard', 0);
	perform pg_temp.base_claims('service_role');
	v_talk := pg_temp.cwf_post(v_bob, 'With a speed but no model');
	perform pg_temp.base_assert(pg_temp.cwf_on_claude(v_talk, 'claude-opus-5-5', 'xhigh') and (select model_id is null and not claude_engine
		from public.qorpera_session_models where session_id = v_session), '10: a row without a model changes nothing');
	perform pg_temp.cwf_end(v_talk);
	perform pg_temp.clp_pick(v_bob, null);
	perform pg_temp.base_claims('authenticated', pg_temp.clp_owner());
	perform public.qorpera_set_session_model(v_session, null, 2, 'max');
	perform pg_temp.base_claims('service_role');
	perform pg_temp.base_assert((select model_id is null and reasoning_effort = 'max' from public.qorpera_session_models
		where session_id = v_session), '10: saving an effort does not put everyone''s conversation on Claude');
	v_talk := pg_temp.cwf_post(v_bob, 'With more thought');
	perform pg_temp.base_assert(pg_temp.cwf_on_claude(v_talk, 'claude-opus-5-5', 'max'), '10: and it holds for the member''s own messages: '
		|| to_jsonb(pg_temp.cwf_run(v_talk))::text);
	perform pg_temp.cwf_end(v_talk);

	v := pg_temp.cwf_menu(v_bob, pg_temp.cwf_member());
	perform pg_temp.base_assert(v ->> 'model_id' = 'gpt-6.3-astra' and v ->> 'reasoning_effort' <> 'max',
		'10: the other member is on GPT there: ' || v::text);
	perform pg_temp.base_claims('authenticated', pg_temp.cwf_member());
	v := public.qorpera_upsert_member_compute_identity(pg_temp.clp_company(), extensions.gen_random_uuid(), 'Member identity',
		'qorpera-member-linux', 'v1', '["agent_turn"]', '{"network":"provider-native-only","credentialExport":false}');
	v_login := public.qorpera_begin_native_provider_login(pg_temp.clp_company(), extensions.gen_random_uuid(), extensions.gen_random_uuid(),
		(v ->> 'compute_identity_id')::uuid, 'openai', 'codex-cli', repeat('b', 64), 900);
	perform pg_temp.base_claims('service_role');
	v := public.qorpera_complete_native_provider_login((v_login ->> 'login_id')::uuid, repeat('b', 64),
		'14610000-0000-4000-8000-0000000000e1', 'object://native-capsules/14610000-0000-4000-8000-0000000000e1', repeat('c', 64),
		'member-openai-account', 'personal-subscription', 'qorpera-native-provider-consent/v1',
		'{"monthly_microusd":1000000000,"reservation_microusd":1000,"max_calls_per_run":32,"max_input_tokens_per_run":2000000,"max_output_tokens_per_run":500000,"max_concurrent_runs":32}');
	insert into public.qorpera_provider_connection_versions
	select (jsonb_populate_record(null::public.qorpera_provider_connection_versions,
		to_jsonb(consented) || '{"version":2,"allow_autonomous":true}'::jsonb)).*
	from public.qorpera_provider_connection_versions consented where consented.connection_id = (v ->> 'connection_id')::uuid;
	perform pg_temp.base_claims('authenticated', pg_temp.cwf_member());
	v_member_payer := public.qorpera_create_member_execution_sponsor(pg_temp.clp_company(), extensions.gen_random_uuid(),
		(v ->> 'connection_id')::uuid, 2, true);
	perform pg_temp.base_claims('service_role');
	v_state := pg_temp.clp_post(v_bob, 'From another member', pg_temp.cwf_member(), (v_member_payer ->> 'binding_id')::uuid);
	perform pg_temp.base_assert(v_state = 'ok', '10: another member writes in the same conversation: ' || v_state);
	v_talk := pg_temp.cwf_go(pg_temp.clp_newest(v_bob));
	perform pg_temp.base_assert((pg_temp.cwf_run(v_talk)).model_provider = 'openai' and (pg_temp.cwf_run(v_talk)).claude_model is null
		and (pg_temp.cwf_run(v_talk)).sponsored_by_user_id = pg_temp.cwf_member(), '10: on their own ChatGPT login');
	perform pg_temp.cwf_end(v_talk);
	perform set_config('qorpera_test.cwf_member_payer', v_member_payer::text, false);

	begin
		perform pg_temp.clp_activate(false);
		select count(*) into v_wakes from public.qorpera_wake_occurrences;
		perform pg_temp.base_assert(pg_temp.clp_post(v_bob, 'Switch off') = 'QRC04'
			and pg_temp.clp_post(v_bob, 'Switch off', pg_temp.clp_owner(), pg_temp.cwf_gpt()) = 'QRC04'
			and (select count(*) from public.qorpera_wake_occurrences) = v_wakes,
			'10: with the switch off a stored Claude default is refused, never ChatGPT''s');
		v := pg_temp.cwf_menu(v_bob);
		perform pg_temp.base_assert(not v ? 'claude' and v ->> 'model_id' = 'claude-opus-5-5', '10: and still shown as the choice');
		perform pg_temp.base_assert(pg_temp.cwf_defaults('claude-fable-5-2') = 'QRC02', '10: nor chosen anew');
		perform pg_temp.base_assert(pg_temp.cwf_defaults('gpt-6.2-sol') = 'ok' and pg_temp.clp_post(v_bob, 'Another default') = 'ok'
			and pg_temp.clp_login_of((pg_temp.clp_newest(v_bob)).sponsor_binding_id) is null, '10: until the member chooses another');
		raise exception 'cwf-undo';
	exception when raise_exception then if sqlerrm <> 'cwf-undo' then raise; end if;
	end;
	begin
		v_replay := format('select public.qorpera_post_company_room_message(%L, %L, %%L, null, null)', pg_temp.base_thread(v_bob),
			extensions.gen_random_uuid());
		perform pg_temp.base_claims('authenticated', pg_temp.clp_owner());
		execute format(v_replay, '{"schema":"qorpera.session-prompt/v1","text":"Once"}') into v;
		select count(*) into v_wakes from public.qorpera_wake_occurrences;
		update public.qorpera_claude_logins set status = 'revoked', revoked_at = statement_timestamp(), key_id = null,
			encrypted_envelope = null, envelope_sha256 = null, in_use = false where owner_user_id = pg_temp.clp_owner();
		execute format(v_replay, '{"schema":"qorpera.session-prompt/v1","text":"Once"}') into v_login;
		perform pg_temp.base_assert(v_login = v and jsonb_array_length(v -> 'occurrenceIds') = 1
			and (select count(*) from public.qorpera_wake_occurrences) = v_wakes, '10: a post sent again is answered with its receipt: '
			|| v_login::text);
		perform pg_temp.base_assert(pg_temp.clp_state(format(v_replay, '{"schema":"qorpera.session-prompt/v1","text":"Twice"}')) = 'QRC04',
			'10: other words under its id are not');
		perform pg_temp.base_claims('service_role');
		perform pg_temp.base_assert(pg_temp.clp_post(v_bob, 'Signed out') = 'QRC04'
			and pg_temp.cwf_menu(v_bob) -> 'claude' = '{"runs":true,"state":"none","email":null,"resetsAt":null}'::jsonb,
			'10: signed out, too: ' || (pg_temp.cwf_menu(v_bob) -> 'claude')::text);
		raise exception 'cwf-undo';
	exception when raise_exception then if sqlerrm <> 'cwf-undo' then raise; end if;
	end;
end $$;

do $$
declare v_dave constant uuid := '92400000-0000-4000-8000-000000000033'; v_talk jsonb; v jsonb; v_reset timestamptz; v_signal jsonb;
	v_links integer;
begin
	begin
		update public.qorpera_home_settings set enabled = false where singleton;
		perform pg_temp.base_assert(not public.qorpera_member_may_pick_claude(pg_temp.clp_company(), pg_temp.clp_owner())
			and public.qorpera_member_may_talk_on_claude(pg_temp.clp_company(), pg_temp.clp_owner()),
			'11: talking on Claude needs no agent machines');
		v := pg_temp.clp_pick(v_dave, 'claude-opus-5-5');
		perform pg_temp.base_assert(v ->> 'model_id' = 'claude-opus-5-5' and v -> 'models' ? 'claude-opus-5-5', '11: so it is picked without');
		perform pg_temp.base_claims('authenticated', pg_temp.cwf_member());
		perform pg_temp.base_assert(pg_temp.clp_state(format('select public.qorpera_set_session_model(%L, ''claude-opus-5-5'', 0, null)',
			pg_temp.clp_session(pg_temp.cwf_carol()))) = 'QRC02', '11: but not by a member without Claude');
		perform pg_temp.base_claims('service_role');
		update public.qorpera_profile_members set role = 'viewer' where profile_id = pg_temp.clp_company() and user_id = pg_temp.cwf_member();
		insert into public.qorpera_claude_sign_in_members(user_id) values (pg_temp.cwf_member());
		perform pg_temp.base_assert(not public.qorpera_member_may_talk_on_claude(pg_temp.clp_company(), pg_temp.cwf_member()),
			'11: nor by a viewer');
		perform pg_temp.clp_activate(false);
		perform pg_temp.base_assert(not pg_temp.cwf_menu(pg_temp.cwf_carol()) -> 'models' ? 'claude-opus-5-5',
			'11: with the switch off the machines count again');
		raise exception 'cwf-undo';
	exception when raise_exception then if sqlerrm <> 'cwf-undo' then raise; end if;
	end;

	v_talk := pg_temp.cwf_post(pg_temp.clp_bob(), 'Until the limit');
	v_reset := date_trunc('second', clock_timestamp() + interval '3 hours');
	v_signal := public.qorpera_record_provider_usage_signal(v_talk, 'usage_limit', v_reset);
	select count(*) into v_links from public.qorpera_claude_login_links;
	v := pg_temp.cwf_menu(pg_temp.clp_bob()) -> 'claude';
	perform pg_temp.base_assert((v ->> 'runs')::boolean and v ->> 'state' = 'used_up' and v ->> 'email' = 'owner@example.test'
		and (v ->> 'resetsAt')::timestamptz = v_reset, '11: a used-up login says until when: ' || v::text);
	perform pg_temp.cwf_use(pg_temp.cwf_two());
	v := pg_temp.cwf_menu(pg_temp.clp_bob()) -> 'claude';
	perform pg_temp.base_assert(v ->> 'state' = 'ready' and v ->> 'email' = 'second@example.test'
		and (select count(*) from public.qorpera_claude_login_links) = v_links,
		'11: another login is ready, and looking at it links nothing: ' || v::text);
	perform pg_temp.cwf_end(v_talk);
end $$;

create function pg_temp.cwf_hire(p_binding jsonb, p_handle text, p_id uuid) returns void language plpgsql as $$
declare v_text text := pg_temp.base_agent_text(p_id, initcap(p_handle)); v_units jsonb; v_review uuid; v_result jsonb;
begin
	v_units := pg_temp.base_hire(p_handle, p_id, initcap(p_handle));
	v_units := jsonb_build_array(jsonb_set(v_units, '{contents,0,file}', pg_temp.c4_stage(p_binding, v_text)));
	v_review := (public.qorpera_record_action_review(p_binding, jsonb_build_object('callId', 'hire-' || p_handle, 'tool', 'hire_agent',
		'effect', 'delegation', 'argumentSha256', md5(p_handle) || md5(p_handle), 'action', jsonb_build_object('title', 'Hire',
			'target', p_handle, 'details', '{}'::jsonb), 'decision', 'allow', 'ruleIds', '[]'::jsonb, 'builtIn', 'none',
		'reason', 'Fixture verdict.', 'proposedRule', null, 'reviewerModel', 'gpt-6-luna')) ->> 'reviewId')::uuid;
	v_review := (public.qorpera_folder_record_review(p_binding, jsonb_build_object('actionReviewId', v_review, 'tool', 'hire_agent',
		'argumentSha256', md5(p_handle) || md5(p_handle), 'units', v_units)) ->> 'reviewId')::uuid;
	v_result := public.qorpera_folder_commit(pg_temp.cwf_environment(), pg_temp.c4_actor(p_binding), 'hire-' || p_handle, v_units, v_review);
	perform pg_temp.cwf_saved(v_result, 'the hire');
	perform pg_temp.base_follow_ups();
end $$;
create function pg_temp.cwf_first_request(p_staff uuid) returns public.qorpera_session_turn_requests language sql as $$
	select request.* from public.qorpera_session_turn_requests request
	join public.qorpera_agent_first_runs first_run on first_run.input_id = request.input_id where first_run.staff_agent_id = p_staff
$$;
create function pg_temp.cwf_cap(p_cap integer) returns void language sql as $$
	insert into public.qorpera_claude_member_parallel_caps(member_user_id, cap) values (pg_temp.clp_owner(), p_cap)
	on conflict (member_user_id) do update set cap = excluded.cap
$$;
create function pg_temp.cwf_due() returns boolean language sql as $$
	select public.qorpera_folder_materialize_due(null, 500) -> 'items' @> jsonb_build_array(jsonb_build_object('profile_id',
		pg_temp.clp_company()))
$$;
create function pg_temp.cwf_half_a_minute(p_request uuid) returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	update public.qorpera_session_turn_requests set admission_scan_at = clock_timestamp() - interval '31 seconds' where id = p_request;
	set local session_replication_role = origin;
end $$;
create function pg_temp.cwf_waiting(p_staff uuid[]) returns integer language sql as $$
	select count(*)::integer from unnest(p_staff) as hired(id), lateral pg_temp.cwf_first_request(hired.id) as request
	join public.qorpera_session_inputs input on input.id = request.input_id
	where request.status = 'queued' and request.failure_reason is null and input.failed_at is null
$$;
create function pg_temp.cwf_started(p_staff uuid[]) returns uuid[] language sql as $$
	select array_agg(run.id order by run.id) from unnest(p_staff) as hired(id), lateral pg_temp.cwf_first_request(hired.id) as request
	join public.qorpera_execution_runs run on run.source_id = request.id where run.model_provider = 'anthropic'
$$;
create function pg_temp.cwf_stays_on_gpt(p_staff uuid, p_name text) returns void language plpgsql as $$
declare v_request public.qorpera_session_turn_requests := pg_temp.cwf_first_request(p_staff); v_run public.qorpera_execution_runs;
begin
	perform pg_temp.base_assert(v_request.sponsor_binding_id = pg_temp.cwf_gpt(), '12: ' || p_name || ' is queued on ChatGPT: '
		|| coalesce(to_jsonb(v_request)::text, 'no request'));
	perform pg_temp.base_materialize();
	select run.* into v_run from public.qorpera_execution_runs run where run.source_id = v_request.id;
	perform pg_temp.base_assert(v_run.model_provider = 'openai' and v_run.claude_model is null, '12: ' || p_name || ' starts there: '
		|| coalesce(to_jsonb(v_run)::text, 'no run'));
	perform pg_temp.c4_end_job(v_run.id, 'cancelled');
end $$;
create function pg_temp.cwf_new_login(p_id uuid) returns uuid language sql as $$
	insert into public.qorpera_claude_logins(id, owner_user_id, principal_id, client_connection_id, key_id, encrypted_envelope,
		envelope_sha256, provider_account_email)
	values (p_id, pg_temp.clp_owner(), '12680000-0000-4000-8000-000000000050', extensions.gen_random_uuid(), 'vault-root-1',
		convert_to(p_id::text, 'UTF8'), encode(extensions.digest(convert_to(p_id::text, 'UTF8'), 'sha256'), 'hex'),
		left(p_id::text, 8) || right(p_id::text, 2) || '@example.test') returning id
$$;
do $$
declare v_talk jsonb; v_dora constant uuid := '14610000-0000-4000-8000-0000000000a1'; v_emil constant uuid := '14610000-0000-4000-8000-0000000000a2';
	v_finn constant uuid := '14610000-0000-4000-8000-0000000000a3'; v_run public.qorpera_execution_runs; v_before integer;
	v_gina constant uuid := '14610000-0000-4000-8000-0000000000a4'; v_hugo constant uuid := '14610000-0000-4000-8000-0000000000a5';
	v_routine constant uuid := '14610000-0000-4000-8000-0000000000a6'; v_wake public.qorpera_wake_occurrences;
	v_request public.qorpera_session_turn_requests; v_third uuid; v_fresh uuid;
begin
	perform pg_temp.cwf_use(pg_temp.cwf_two());
	perform pg_temp.base_assert(pg_temp.cwf_defaults('gpt-6.2-sol') = 'ok', '12: the member''s default is GPT');
	perform pg_temp.clp_pick(pg_temp.cwf_alice(), 'claude-fable-5-2');
	v_talk := pg_temp.cwf_post(pg_temp.cwf_alice(), 'Hire someone');
	perform pg_temp.cwf_hire(v_talk, 'dora', v_dora);
	perform pg_temp.base_assert((select model_id = 'claude-fable-5-2' and reasoning_effort = 'high' and claude_engine
		from public.qorpera_session_models where session_id = pg_temp.clp_session(v_dora)), '12: who a Claude conversation hires is on its model');
	perform pg_temp.base_assert(pg_temp.clp_login_of((pg_temp.cwf_first_request(v_dora)).sponsor_binding_id) = pg_temp.cwf_two(),
		'12: and starts on the Claude login: ' || coalesce(to_jsonb(pg_temp.cwf_first_request(v_dora))::text, 'no request'));
	perform pg_temp.cwf_end(v_talk);
	perform pg_temp.base_materialize();
	select run.* into v_run from public.qorpera_execution_runs run where run.source_id = (pg_temp.cwf_first_request(v_dora)).id;
	perform pg_temp.base_assert(v_run.model_provider = 'anthropic' and v_run.model_id = 'claude-fable-5-2'
		and v_run.claude_effort = 'high', '12: its first run is Claude''s: ' || coalesce(to_jsonb(v_run)::text, 'none'));
	perform pg_temp.clp_clear();

	begin
		perform pg_temp.clp_pick(pg_temp.cwf_alice(), 'gpt-6.2-sol');
		v_talk := pg_temp.cwf_post(pg_temp.cwf_alice(), 'Hire on GPT');
		perform pg_temp.cwf_hire(v_talk, 'finn', v_finn);
		perform pg_temp.base_assert(not exists (select 1 from public.qorpera_session_models where session_id = pg_temp.clp_session(v_finn))
			and pg_temp.clp_login_of((pg_temp.cwf_first_request(v_finn)).sponsor_binding_id) is null
			and (pg_temp.cwf_first_request(v_finn)).sponsor_binding_id is not null, '12: a GPT conversation hires as before');
		raise exception 'cwf-undo';
	exception when raise_exception then if sqlerrm <> 'cwf-undo' then raise; end if;
	end;

	perform pg_temp.base_assert(pg_temp.cwf_defaults('claude-opus-5-5') = 'ok', '12: the member''s default is Claude');
	select count(*) into v_before from public.qorpera_session_models;
	perform pg_temp.base_commit(pg_temp.base_owner(), 'cwf-hire-emil', jsonb_build_array(pg_temp.base_hire('emil', v_emil, 'Emil')));
	perform pg_temp.base_assert(pg_temp.clp_login_of((pg_temp.cwf_first_request(v_emil)).sponsor_binding_id) = pg_temp.cwf_two()
		and (select count(*) from public.qorpera_session_models) = v_before, '12: an agent the member hires starts on it too');
	perform pg_temp.base_materialize();
	perform pg_temp.base_assert((select run.model_id from public.qorpera_execution_runs run
		where run.source_id = (pg_temp.cwf_first_request(v_emil)).id) = 'claude-opus-5-5', '12: on the default''s model');
	perform pg_temp.clp_clear();
	perform pg_temp.base_assert((select hired_by_member from public.qorpera_agent_first_runs where staff_agent_id = v_emil)
		and not (select hired_by_member from public.qorpera_agent_first_runs where staff_agent_id = v_dora), '12: who hired is kept');

	perform pg_temp.base_claims('authenticated', pg_temp.clp_owner());
	perform public.qorpera_choose_routine_payer(pg_temp.clp_company(), v_routine, false);
	perform pg_temp.base_claims('service_role');
	perform pg_temp.base_commit(pg_temp.base_owner(), 'cwf-routine', jsonb_build_array(pg_temp.base_write('QorperaOS/agents/bob/routines/hiring.md', 'routine',
		E'---\ntitle: Hiring\n---\n', jsonb_build_object('kind', 'routine', 'id', v_routine, 'title', 'Hiring', 'status', 'active',
			'trigger', '{"when":"every","minutes":5,"starts":null}'::jsonb, 'timezone', null, 'ends', null, 'runs', null, 'quiet', null,
			'effort', 'medium', 'reply', 'optional', 'conclusion', null, 'instructions', 'Hire who is needed.'))));
	v_wake.id := extensions.gen_random_uuid();
	perform public.qorpera_enqueue_routine_wake(cursor_row.routine_id, cursor_row.routine_version, v_wake.id, 'cwf-slot',
		cursor_row.trigger_id, statement_timestamp() - interval '5 minutes', cursor_row.last_scheduled_for, statement_timestamp(), '{}')
	from public.qorpera_cloud_routine_schedule_cursors cursor_row where cursor_row.routine_id = v_routine;
	v_talk := pg_temp.cwf_go(v_wake);
	perform pg_temp.base_assert((pg_temp.cwf_run(v_talk)).model_provider = 'openai'
		and (pg_temp.cwf_run(v_talk)).requested_by_user_id = pg_temp.clp_owner(), '12: a routine of the member, on ChatGPT');
	perform pg_temp.cwf_hire(v_talk, 'gina', v_gina);
	perform pg_temp.cwf_stays_on_gpt(v_gina, 'a routine''s hire');
	perform pg_temp.c4_end_job((v_talk ->> 'runId')::uuid, 'cancelled');

	perform pg_temp.clp_clear();
	perform pg_temp.base_assert(pg_temp.clp_post(pg_temp.clp_bob(), 'Pass it on', pg_temp.cwf_member(),
		(current_setting('qorpera_test.cwf_member_payer')::jsonb ->> 'binding_id')::uuid) = 'ok', '12: another member asks Bob');
	v_talk := pg_temp.cwf_go(pg_temp.clp_newest(pg_temp.clp_bob()));
	perform public.qorpera_folder_send_coworker_message(v_talk, pg_temp.cwf_carol(), 'cwf-hand-off', 'Please hire someone.', true);
	perform pg_temp.cwf_end(v_talk);
	v_talk := pg_temp.cwf_go(pg_temp.clp_newest(pg_temp.cwf_carol()));
	perform pg_temp.base_assert((pg_temp.cwf_run(v_talk)).requested_by_user_id = pg_temp.clp_owner()
		and (pg_temp.cwf_run(v_talk)).model_provider = 'openai', '12: who hands it to an agent that works for the member');
	perform pg_temp.cwf_hire(v_talk, 'hugo', v_hugo);
	perform pg_temp.cwf_stays_on_gpt(v_hugo, 'a handed-off hire');
	perform pg_temp.cwf_end(v_talk);
	perform pg_temp.clp_clear();

	begin
		v_fresh := pg_temp.cwf_new_login('14610000-0000-4000-8000-0000000000c4');
		perform pg_temp.cwf_use(v_fresh);
		perform pg_temp.base_commit(pg_temp.base_owner(), 'cwf-hire-ivan', jsonb_build_array(pg_temp.base_hire('ivan', v_finn, 'Ivan')));
		v_request := pg_temp.cwf_first_request(v_finn);
		perform pg_temp.base_assert(pg_temp.clp_login_of(v_request.sponsor_binding_id) = v_fresh,
			'13: a first run is started by a login that never paid here before');
		perform pg_temp.base_claims('authenticated', pg_temp.clp_owner());
		perform pg_temp.base_assert(public.qorpera_start_agent_first_run(pg_temp.cwf_environment(), v_finn) ->> 'turnRequestId'
			= v_request.id::text, '13: starting it again answers with what is queued');
		perform pg_temp.base_materialize();
		select run.* into v_run from public.qorpera_execution_runs run where run.source_id = v_request.id;
		perform pg_temp.base_start(v_run.id);
		v_third := pg_temp.cwf_new_login('14610000-0000-4000-8000-0000000000c3');
		perform pg_temp.base_claims('authenticated', pg_temp.clp_owner());
		perform public.qorpera_sign_out_claude_login(v_fresh, v_third);
		perform pg_temp.base_assert((select status from public.qorpera_runner_jobs where run_id = v_run.id) = 'failed'
			and (select in_use from public.qorpera_claude_logins where id = v_third), '13: a first run whose login is signed out fails');
		begin
			perform public.qorpera_sign_out_claude_login(v_third, pg_temp.cwf_two());
			perform public.qorpera_sign_out_claude_login(pg_temp.cwf_two(), pg_temp.cwf_one());
			perform public.qorpera_sign_out_claude_login(pg_temp.cwf_one(), null);
			perform pg_temp.base_assert(pg_temp.clp_state(format('select public.qorpera_resolve_failed_execution_run(%L, ''retry'')',
				v_run.id)) = 'QRC04' and not exists (select 1 from public.qorpera_execution_run_events
				where run_id = v_run.id and event_type = 'recovery_released'), '13: with no Claude login its retry is refused, and it stays');
			raise exception 'cwf-undo';
		exception when raise_exception then if sqlerrm <> 'cwf-undo' then raise; end if;
		end;
		perform pg_temp.cwf_defaults('gpt-6.2-sol');
		perform pg_temp.base_claims('authenticated', pg_temp.clp_owner());
		perform public.qorpera_resolve_failed_execution_run(v_run.id, 'retry');
		perform pg_temp.base_claims('service_role');
		select request.* into strict v_request from public.qorpera_session_turn_requests request where request.retry_of_request_id = v_request.id;
		perform pg_temp.base_materialize();
		select run.* into v_run from public.qorpera_execution_runs run where run.source_id = v_request.id;
		perform pg_temp.base_assert(v_run.model_provider = 'anthropic'
			and pg_temp.clp_login_of(v_run.sponsor_binding_id) = v_third,
			'13: with another it goes on there, never on ChatGPT: ' || to_jsonb(v_request)::text);
		perform pg_temp.base_start(v_run.id);
		perform pg_temp.c4_end_job(v_run.id, 'failed');
		perform pg_temp.cwf_use(pg_temp.cwf_one());
		perform pg_temp.base_claims('authenticated', pg_temp.clp_owner());
		perform public.qorpera_resolve_failed_execution_run(v_run.id, 'retry');
		perform pg_temp.base_claims('service_role');
		perform pg_temp.base_assert((select request.sponsor_binding_id from public.qorpera_session_turn_requests request
			where request.retry_of_request_id = v_request.id) = v_run.sponsor_binding_id,
			'13: while its login stands a retry stays on it, whichever is in use');
		raise exception 'cwf-undo';
	exception when raise_exception then if sqlerrm <> 'cwf-undo' then raise; end if;
	end;
	begin
		perform pg_temp.clp_activate(false);
		perform pg_temp.base_commit(pg_temp.base_owner(), 'cwf-hire-finn', jsonb_build_array(pg_temp.base_hire('finn', v_finn, 'Finn')));
		perform pg_temp.base_assert((pg_temp.cwf_first_request(v_finn)).id is null
			and exists (select 1 from public.qorpera_agent_first_runs where staff_agent_id = v_finn),
			'12: with the switch off it waits, and ChatGPT does not start it');
		perform pg_temp.base_claims('authenticated', pg_temp.clp_owner());
		perform pg_temp.base_assert(public.qorpera_start_agent_first_run(pg_temp.cwf_environment(), v_finn) ->> 'state' = 'sponsor_required',
			'12: not when the member starts it either');
		perform pg_temp.base_claims('service_role');
		raise exception 'cwf-undo';
	exception when raise_exception then if sqlerrm <> 'cwf-undo' then raise; end if;
	end;
end $$;

do $$
declare v_talk jsonb; v_one constant uuid[] := array['14610000-0000-4000-8000-0000000000a7']::uuid[]; v_run uuid;
	v_team constant uuid[] := array['14610000-0000-4000-8000-0000000000a8', '14610000-0000-4000-8000-0000000000a9',
		'14610000-0000-4000-8000-0000000000aa']::uuid[]; v_request public.qorpera_session_turn_requests; v_state text;
begin
	perform pg_temp.clp_clear();
	perform pg_temp.cwf_cap(1);
	perform pg_temp.base_assert(public.qorpera_claude_run_holds(pg_temp.clp_owner()) = 0, '14: no slot is held');
	v_talk := pg_temp.cwf_post(pg_temp.cwf_alice(), 'Hire one with one slot');
	perform pg_temp.clp_pick(pg_temp.clp_bob(), 'gpt-6.2-sol');
	perform pg_temp.base_materialize();
	perform pg_temp.clp_clear();
	perform pg_temp.base_assert(not pg_temp.cwf_due(), '14: nothing is due');
	perform pg_temp.cwf_hire(v_talk, 'solo-hire', v_one[1]);
	perform pg_temp.base_assert(pg_temp.cwf_due(), '14: a hire is');
	perform pg_temp.base_materialize();
	perform pg_temp.base_assert(not pg_temp.cwf_due(), '14: but is not tried on every pass while the slots are full');
	v_state := pg_temp.clp_post(pg_temp.clp_bob(), 'On GPT meanwhile');
	perform pg_temp.base_assert(v_state = 'ok' and pg_temp.cwf_due(), '14: other work of the company is due all the same: ' || v_state
		|| to_jsonb(pg_temp.clp_newest(pg_temp.clp_bob()))::text);
	perform pg_temp.base_materialize();
	perform pg_temp.base_assert((pg_temp.clp_run((pg_temp.clp_newest(pg_temp.clp_bob())).id)).model_provider = 'openai',
		'14: and starts beside it');
	perform pg_temp.c4_end_job((pg_temp.clp_run((pg_temp.clp_newest(pg_temp.clp_bob())).id)).id, 'cancelled');
	perform pg_temp.base_assert(not pg_temp.cwf_due(), '14: the hire still waits its half minute');
	perform pg_temp.cwf_half_a_minute((pg_temp.cwf_first_request(v_one[1])).id);
	perform pg_temp.base_assert(pg_temp.cwf_due(), '14: then it is tried again');
	perform pg_temp.base_materialize();
	perform pg_temp.base_assert(not pg_temp.cwf_due(), '14: and waits again');
	perform pg_temp.base_assert(pg_temp.cwf_waiting(v_one) = 1 and pg_temp.cwf_started(v_one) is null,
		'14: a hire waits while the run that made it holds the only slot: ' || to_jsonb(pg_temp.cwf_first_request(v_one[1]))::text);
	perform pg_temp.cwf_end(v_talk);
	perform pg_temp.cwf_half_a_minute((pg_temp.cwf_first_request(v_one[1])).id);
	perform pg_temp.base_assert(pg_temp.cwf_due(), '14: with a slot free it is due within that time');
	perform pg_temp.base_materialize();
	perform pg_temp.base_assert(pg_temp.cwf_waiting(v_one) = 0 and cardinality(pg_temp.cwf_started(v_one)) = 1,
		'14: and starts when it is free: ' || to_jsonb(pg_temp.cwf_first_request(v_one[1]))::text);
	v_run := (pg_temp.cwf_started(v_one))[1];
	perform pg_temp.base_start(v_run);
	perform pg_temp.c4_end_job(v_run, 'failed');

	v_talk := pg_temp.cwf_post(pg_temp.cwf_alice(), 'Hold the slot');
	v_request := pg_temp.cwf_first_request(v_one[1]);
	perform pg_temp.base_claims('authenticated', pg_temp.clp_owner());
	perform public.qorpera_resolve_failed_execution_run(v_run, 'retry');
	perform pg_temp.base_claims('service_role');
	perform pg_temp.base_materialize();
	select request.* into strict v_request from public.qorpera_session_turn_requests request where request.retry_of_request_id = v_request.id;
	perform pg_temp.base_assert(v_request.status = 'queued', '14: a retry waits too: ' || to_jsonb(v_request)::text);
	perform pg_temp.cwf_end(v_talk);
	perform pg_temp.base_materialize();
	select run.id into v_run from public.qorpera_execution_runs run where run.source_id = v_request.id;
	perform pg_temp.base_assert(v_run is not null, '14: and goes on');
	perform pg_temp.c4_end_job(v_run, 'cancelled');

	perform pg_temp.cwf_cap(2);
	v_talk := pg_temp.cwf_post(pg_temp.cwf_alice(), 'Hire three with two slots');
	perform pg_temp.cwf_hire(v_talk, 'team-one', v_team[1]);
	perform pg_temp.cwf_hire(v_talk, 'team-two', v_team[2]);
	perform pg_temp.cwf_hire(v_talk, 'team-three', v_team[3]);
	perform pg_temp.base_materialize();
	perform pg_temp.base_assert(cardinality(pg_temp.cwf_started(v_team)) = 1 and pg_temp.cwf_waiting(v_team) = 2, '14: one beside the run');
	perform pg_temp.cwf_end(v_talk);
	perform pg_temp.base_materialize();
	perform pg_temp.base_assert(cardinality(pg_temp.cwf_started(v_team)) = 2 and pg_temp.cwf_waiting(v_team) = 1, '14: two after it');
	perform pg_temp.clp_clear();
	perform pg_temp.base_materialize();
	perform pg_temp.base_assert(cardinality(pg_temp.cwf_started(v_team)) = 3 and pg_temp.cwf_waiting(v_team) = 0, '14: and none is lost');
	perform pg_temp.clp_clear();
	delete from public.qorpera_claude_member_parallel_caps where member_user_id = pg_temp.clp_owner();
end $$;

create function pg_temp.cwf_host(p_binding jsonb, p_name text, p_args jsonb) returns text language plpgsql as $$
begin
	set local session_replication_role = replica;
	update public.qorpera_runner_jobs set lease_token_sha256 = encode(extensions.digest(convert_to('cwf-host-lease-token', 'utf8'), 'sha256'), 'hex')
	where id = (p_binding ->> 'jobId')::uuid;
	set local session_replication_role = origin;
	return pg_temp.clp_state(format('select public.qorpera_native_host_call(%L, ''cwf-host-lease-token'', %L, %L)',
		p_binding ->> 'jobId', p_name, p_args || jsonb_build_object('p_profile_id', pg_temp.clp_company())));
end $$;
do $$
declare v_talk jsonb; v_session uuid := pg_temp.clp_session(pg_temp.cwf_carol()); v_paid jsonb; v_calls jsonb; v_name text;
	v_arguments jsonb; v_state text; v_missing constant uuid := extensions.gen_random_uuid();
begin
	perform pg_temp.base_assert(pg_temp.cwf_defaults('gpt-6.2-sol', 'medium') = 'ok', '15: a member on GPT');
	v_talk := pg_temp.cwf_post(pg_temp.cwf_carol(), 'On GPT');
	v_calls := jsonb_build_object('qorpera_native_mission_create', '{"p_title":"Shop","p_goal":"Build it"}'::jsonb,
		'qorpera_native_mission_add_tasks', jsonb_build_object('p_mission_id', v_missing, 'p_tasks', '[]'::jsonb),
		'qorpera_native_surface_manage_automation', '{"p_action":"create","p_title":"Second","p_prompt":"Check more"}'::jsonb,
		'qorpera_native_spawn_cross_surface_session', jsonb_build_object('p_source_surface_id', v_missing,
			'p_target_surface_slug', 'shop', 'p_prompt', 'Build it'),
		'qorpera_native_surface_steer_session', jsonb_build_object('p_session_id', v_missing, 'p_message', 'Go on'));
	perform pg_temp.clp_pick(pg_temp.cwf_alice(), 'claude-opus-5-5');
	v_paid := pg_temp.cwf_post(pg_temp.cwf_alice(), 'On Claude beside it');
	for v_name, v_arguments in select key, value from jsonb_each(v_calls) loop
		v_state := pg_temp.cwf_host(v_talk, v_name, v_arguments);
		perform pg_temp.base_assert(v_state in ('ok', 'P0002'), '15: a host that names no run is served for a GPT run: ' || v_name || ' ' || v_state);
		v_state := pg_temp.cwf_host(v_paid, v_name, v_arguments);
		perform pg_temp.base_assert(v_state = case when v_name in ('qorpera_native_mission_create', 'qorpera_native_surface_manage_automation')
			then 'ok' else 'P0002' end, '15: and for one on Claude: ' || v_name || ' ' || v_state);
		v_state := pg_temp.cwf_host(v_paid, v_name, v_arguments || jsonb_build_object('p_run_id', v_talk ->> 'runId'));
		perform pg_temp.base_assert(v_state = '42501' and pg_temp.cwf_host(v_paid, v_name, v_arguments || '{"p_run_id":null}') = '42501',
			'15: which cannot name another: ' || v_name || ' ' || v_state);
	end loop;
	perform pg_temp.cwf_end(v_paid);
	perform pg_temp.base_assert((pg_temp.cwf_run(v_talk)).model_provider = 'openai' and (pg_temp.cwf_run(v_talk)).model_id = 'gpt-6.2-sol'
		and (pg_temp.cwf_run(v_talk)).model_selection = 'member_default' and (pg_temp.cwf_run(v_talk)).reasoning_effort = 'medium'
		and (pg_temp.cwf_run(v_talk)).claude_model is null
		and (pg_temp.cwf_run(v_talk)).sponsor_binding_id = pg_temp.cwf_gpt(), '15: keeps its model and login');
	perform pg_temp.cwf_end(v_talk);
	perform pg_temp.base_claims('authenticated', pg_temp.clp_owner());
	perform public.qorpera_set_session_model(v_session, null, 0, 'high');
	perform pg_temp.base_claims('service_role');
	perform pg_temp.base_assert((select model_id from public.qorpera_session_models where session_id = v_session) = 'gpt-6.2-sol',
		'15: and an effort is saved with the default''s model');
end $$;

select pg_temp.base_assert(not has_function_privilege('authenticated', fn.oid, 'execute')
	and not has_function_privilege('service_role', fn.oid, 'execute')
	and not has_function_privilege('qorpera_secret_broker', fn.oid, 'execute'), '16: no role calls ' || fn.proname)
from pg_proc fn where fn.pronamespace = 'public'::regnamespace and fn.proname in (
	'qorpera_card_run', 'qorpera_input_card_run', 'qorpera_member_claude_run', 'qorpera_session_wants_claude',
	'qorpera_conversation_payer', 'qorpera_assert_conversation_payer', 'qorpera_claude_run_choice',
	'qorpera_member_may_talk_on_claude', 'qorpera_member_claude_conversation_default_open', 'qorpera_member_claude_state',
	'qorpera_claude_coding_payer', 'qorpera_input_follows_default', 'qorpera_member_claude_selection', 'qorpera_claude_payer_full', 'qorpera_refuse_claude_unavailable') \g /dev/null

rollback;
