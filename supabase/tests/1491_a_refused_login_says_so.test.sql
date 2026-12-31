-- @fixture 1467_claude_routines_run.test.sql until "savepoint crr_pulse;"

create function pg_temp.say(p_user uuid default pg_temp.clp_owner()) returns jsonb language sql as $$
	select pg_temp.cis_member(p_user, 'select public.qorpera_list_login_troubles()') -> 'logins'
$$;
create function pg_temp.say_pulse() returns public.qorpera_surface_automations language sql as $$
	select pg_temp.crr_automation(pg_temp.cis('pulse')::uuid)
$$;
create function pg_temp.say_off(p_user uuid default pg_temp.clp_owner()) returns jsonb language sql as $$
	select item -> 'off' from jsonb_array_elements(pg_temp.cis_member(p_user, format('select public.qorpera_list_automations(%L)',
		pg_temp.clp_company()))) as item where item ->> 'id' = pg_temp.cis('pulse')
$$;
create function pg_temp.say_run(p_refused boolean, p_code text default 'NATIVE_CODEX_TURN_COMPLETION:PROVIDER_FAILED') returns jsonb language plpgsql as $$
declare v_binding jsonb; v_answer text;
begin
	v_answer := pg_temp.crr_due((pg_temp.say_pulse()).id);
	perform pg_temp.base_assert(v_answer = 'started', 'the check-in starts: ' || v_answer);
	v_binding := pg_temp.cwf_go(pg_temp.crr_waiting((pg_temp.say_pulse()).id));
	if not p_refused then perform pg_temp.cwf_end(v_binding); return v_binding; end if;
	update public.qorpera_runner_jobs set status = 'failed', finished_at = clock_timestamp(), lease_token_sha256 = null, lease_expires_at = null,
		last_error = format('Native provider bridge request failed (422) [code=%s]', p_code)
	where run_id = (v_binding ->> 'runId')::uuid;
	return v_binding;
end $$;
create function pg_temp.say_continue(p_login uuid, p_paid boolean default false, p_user uuid default pg_temp.clp_owner()) returns text language sql as $$
	select pg_temp.cis_member_error(p_user, format('select public.qorpera_continue_check_ins(array[%L]::uuid[], %L, %L)',
		pg_temp.cis('pulse'), p_login, p_paid))
$$;
create function pg_temp.say_leave(p_login uuid, p_user uuid default pg_temp.clp_owner()) returns text language sql as $$
	select pg_temp.cis_member_error(p_user, format('select public.qorpera_leave_check_ins_off(array[%L]::uuid[], %L)', pg_temp.cis('pulse'), p_login))
$$;
create function pg_temp.say_read(p_login uuid, p_at timestamptz) returns void language sql as $$
	update public.qorpera_claude_logins set usage_read_at = p_at, created_at = clock_timestamp() - interval '30 days' where id = p_login;
	delete from public.qorpera_login_outcomes where login = p_login;
$$;
create function pg_temp.say_later(p_age interval) returns void language sql as $$
	set local session_replication_role = replica;
	update public.qorpera_runner_jobs set finished_at = finished_at - p_age where finished_at is not null;
	set local session_replication_role = origin;
	update public.qorpera_login_outcomes set at = at - p_age;
	update public.qorpera_cloud_routines set provider_refused_since = provider_refused_since - p_age where provider_refused_since is not null;
	update public.qorpera_native_provider_connection_leases set created_at = created_at - p_age where status <> 'active';
$$;
create function pg_temp.say_answers(p_connection uuid) returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	insert into public.qorpera_native_provider_account_metadata(connection_id, connection_version, provider_account_usage)
	select p_connection, max(version), jsonb_build_object('observedAt', clock_timestamp(), 'windows', '[]'::jsonb)
	from public.qorpera_provider_connection_versions where connection_id = p_connection
	on conflict (connection_id, connection_version) do update set provider_account_usage = excluded.provider_account_usage;
	set local session_replication_role = origin;
end $$;
create function pg_temp.say_account(p_status text) returns uuid language plpgsql as $$
declare v_login uuid := extensions.gen_random_uuid(); v_capsule uuid;
begin
	select credential_capsule_id into v_capsule from public.qorpera_provider_connection_versions
	where connection_id = public.qorpera_sponsor_binding_connection(pg_temp.cwf_gpt()) order by version desc limit 1;
	set local session_replication_role = replica;
	insert into public.qorpera_model_logins(id, owner_user_id, principal_id, provider, native_harness, status, current_version, access_issued_at,
		access_expires_at, login_kind, provider_account_reference, provider_account_email)
	select v_login, pg_temp.clp_owner(), public.qorpera_company_account_vault(pg_temp.clp_company()), 'openai', 'codex-cli', p_status, 3,
		clock_timestamp() - interval '2 hours', clock_timestamp() - interval '1 hour', 'codex', 'fixture', 'anna@example.test';
	insert into public.qorpera_model_login_links(credential_capsule_id, login_id, profile_id, compute_identity_id, owner_user_id)
	select v_capsule, v_login, pg_temp.clp_company(), capsule.compute_identity_id, pg_temp.clp_owner()
	from public.qorpera_native_credential_capsules as capsule where capsule.id = v_capsule;
	set local session_replication_role = origin;
	return v_login;
end $$;
create function pg_temp.say_three(p_code text default 'NATIVE_CODEX_TURN_COMPLETION:PROVIDER_FAILED') returns uuid language plpgsql as $$
begin
	perform pg_temp.say_run(true, p_code); perform pg_temp.say_run(true, p_code);
	update public.qorpera_cloud_routines set provider_refused_since = clock_timestamp() - interval '25 hours' where id = (pg_temp.say_pulse()).routine_id;
	perform pg_temp.say_run(true, p_code);
	return (pg_temp.say() #>> '{0,login}')::uuid;
end $$;

do $$
declare v_function text; v_role text;
begin
	foreach v_function in array array['qorpera_list_login_troubles()', 'qorpera_continue_check_ins(uuid[],uuid,boolean)',
		'qorpera_leave_check_ins_off(uuid[],uuid)'] loop
		foreach v_role in array array['anon', 'service_role', 'qorpera_secret_broker'] loop
			perform pg_temp.base_assert(not has_function_privilege(v_role, 'public.' || v_function, 'execute'), v_role || ' has no logins: ' || v_function);
		end loop;
	end loop;
	perform pg_temp.base_assert(not has_function_privilege('authenticated', 'public.qorpera_login_troubles(uuid)', 'execute'),
		'nobody asks for another member''s logins');
	perform pg_temp.clp_clear();
	perform pg_temp.base_assert(pg_temp.crr_set((pg_temp.say_pulse()).id, false) = 'ok', 'the check-in runs on ChatGPT');
	perform pg_temp.say_read(id, null) from public.qorpera_claude_logins;
	perform pg_temp.base_assert(pg_temp.say() = '[]' and pg_temp.say_off() is null, 'nothing is wrong: ' || pg_temp.say()::text);
end $$;

savepoint the_story;
do $$
declare v jsonb; v_chatgpt uuid; v_binding jsonb; v_owner uuid := pg_temp.clp_owner(); v_wake public.qorpera_wake_occurrences;
begin
	perform pg_temp.say_run(false);
	perform pg_temp.say_run(true);
	v := pg_temp.say();
	perform pg_temp.base_assert(jsonb_array_length(v) = 1 and v @> '[{"provider":"chatgpt","kind":"plan","trouble":"refused","refusal":"chatgpt","times":1}]'
		and v #> '{0,checkIns,0}' @> jsonb_build_object('automationId', pg_temp.cis('pulse'), 'companyId', pg_temp.clp_company(), 'stopped', false,
			'offers', '[]'::jsonb) and v #>> '{0,checkIns,0,company}' <> '', 'the first refusal is told, and nothing is offered that is not known to work: ' || v::text);
	v_chatgpt := (v #>> '{0,login}')::uuid;
	perform pg_temp.base_assert(pg_temp.say(pg_temp.cis_dana()) = '[]', 'and to nobody but the login''s owner');
	perform pg_temp.say_run(true);
	perform pg_temp.base_assert(pg_temp.say() #>> '{0,times}' = '2', 'the second too');
	update public.qorpera_cloud_routines set provider_refused_since = clock_timestamp() - interval '25 hours' where id = (pg_temp.say_pulse()).routine_id;
	perform pg_temp.say_run(true);
	perform pg_temp.base_assert(not (pg_temp.say_pulse()).enabled, 'the third switches it off, as before');
	v := pg_temp.say();
	perform pg_temp.base_assert(v @> '[{"trouble":"refused","times":3}]' and v #> '{0,checkIns,0,stopped}' = 'true', 'and that is told: ' || v::text);
	perform pg_temp.base_assert(pg_temp.say_off() = '{"by":"refusal","refusal":"chatgpt","times":3}'
		and pg_temp.say_off(pg_temp.cis_dana()) = pg_temp.say_off(), 'the list says why it is off: ' || coalesce(pg_temp.say_off()::text, 'null'));

	perform pg_temp.say_continue(pg_temp.cwf_one());
	perform pg_temp.base_assert(not (pg_temp.say_pulse()).enabled, 'a login nobody has heard from takes nothing over');
	perform pg_temp.say_read(pg_temp.cwf_one(), clock_timestamp());
	v := pg_temp.say() #> '{0,checkIns,0,offers}';
	perform pg_temp.base_assert(jsonb_array_length(v) = 1 and v #>> '{0,login}' = pg_temp.cwf_one()::text and v @> '[{"provider":"claude","kind":"plan"}]',
		'the login that answered today is offered: ' || v::text);
	perform pg_temp.say_continue(pg_temp.cwf_one(), false, pg_temp.cis_dana());
	perform pg_temp.say_continue(v_chatgpt);
	perform pg_temp.base_assert(not (pg_temp.say_pulse()).enabled, 'nobody else''s press counts, nor one for the login that refuses');
	perform pg_temp.base_assert(pg_temp.say_continue(pg_temp.cwf_one()) = 'ok', 'the owner presses');
	perform pg_temp.base_assert((pg_temp.say_pulse()).enabled and pg_temp.clp_login_of((pg_temp.say_pulse()).claude_binding_id) = pg_temp.cwf_one()
		and (pg_temp.say_pulse()).next_run_at <= clock_timestamp() and (pg_temp.crt_row((pg_temp.say_pulse()).routine_id)).provider_refusals = 0,
		'it is on, on that login, and due now: ' || to_jsonb(pg_temp.say_pulse())::text);
	perform pg_temp.base_assert(pg_temp.say() = '[]' and pg_temp.say_off() is null, 'and nothing is wrong any more');
	v_binding := pg_temp.say_run(false);
	perform pg_temp.base_assert((pg_temp.cwf_run(v_binding)).model_provider = 'anthropic' and (pg_temp.say_pulse()).enabled, 'it runs');
end $$;
rollback to savepoint the_story;

savepoint works_again;
do $$
declare v jsonb; v_chatgpt uuid; v_binding jsonb;
begin
	perform pg_temp.say_run(true);
	v_chatgpt := (pg_temp.say() #>> '{0,login}')::uuid;
	perform pg_temp.say_run(false);
	perform pg_temp.base_assert(pg_temp.say() = '[]', 'a run that ends well takes it back');
	perform pg_temp.say_three();
	delete from public.qorpera_member_default_models;
	v_binding := pg_temp.crt_post_gpt(pg_temp.clp_owner(), pg_temp.clp_bob(), 'Does it work?');
	perform pg_temp.base_assert((pg_temp.cwf_run(v_binding)).model_provider = 'openai', 'a conversation on ChatGPT');
	perform pg_temp.cwf_end(v_binding);
	v := pg_temp.say();
	perform pg_temp.base_assert(v @> '[{"trouble":"works_again"}]' and v #> '{0,checkIns,0,stopped}' = 'true'
		and v #>> '{0,checkIns,0,offers,0,login}' = v_chatgpt::text, 'a login that works again is offered for what it stopped: ' || v::text);
	perform pg_temp.base_assert(pg_temp.say_continue(v_chatgpt) = 'ok' and (pg_temp.say_pulse()).enabled
		and (pg_temp.say_pulse()).claude_binding_id is null and (pg_temp.say_pulse()).chatgpt_connection_id is not null, 'and takes it on');
	v_binding := pg_temp.say_run(false);
	perform pg_temp.base_assert((pg_temp.cwf_run(v_binding)).model_provider = 'openai', 'on that login');
end $$;
rollback to savepoint works_again;

savepoint two_chatgpt;
do $$
declare v_one uuid := public.qorpera_sponsor_binding_connection(pg_temp.cwf_gpt()); v_two constant uuid := '14910000-0000-4000-8000-000000000002';
	v_capsule constant uuid := '14910000-0000-4000-8000-000000000003'; v_binding constant uuid := '14910000-0000-4000-8000-000000000004'; v jsonb;
begin
	set local session_replication_role = replica;
	insert into public.qorpera_native_credential_capsules select (jsonb_populate_record(capsule, jsonb_build_object('id', v_capsule,
			'encrypted_capsule_reference', 'fixture/two'))).*
	from public.qorpera_native_credential_capsules as capsule join public.qorpera_provider_connection_versions as version
		on version.credential_capsule_id = capsule.id where version.connection_id = v_one order by version.version desc limit 1;
	insert into public.qorpera_provider_connections select (jsonb_populate_record(connection, jsonb_build_object('id', v_two,
		'client_connection_id', v_two))).* from public.qorpera_provider_connections as connection where connection.id = v_one;
	insert into public.qorpera_provider_connection_versions select (jsonb_populate_record(paid, jsonb_build_object('connection_id', v_two,
		'credential_capsule_id', v_capsule, 'provider_account_email', 'two@example.test', 'version', 1))).*
	from public.qorpera_provider_connection_versions as paid where paid.connection_id = v_one order by paid.version desc limit 1;
	insert into public.qorpera_execution_sponsor_bindings select (jsonb_populate_record(binding, jsonb_build_object('id', v_binding,
		'client_binding_id', v_binding))).* from public.qorpera_execution_sponsor_bindings as binding where binding.id = pg_temp.cwf_gpt();
	insert into public.qorpera_execution_sponsor_versions select (jsonb_populate_record(sponsor, jsonb_build_object('binding_id', v_binding,
		'version', 1, 'provider_connection_id', v_two, 'provider_connection_version', 1))).*
	from public.qorpera_execution_sponsor_versions as sponsor where sponsor.binding_id = pg_temp.cwf_gpt() order by sponsor.version desc limit 1;
	set local session_replication_role = origin;
	update public.qorpera_surface_automations set chatgpt_connection_id = v_one where id = (pg_temp.say_pulse()).id;
	perform pg_temp.say_run(true);
	perform pg_temp.base_assert(pg_temp.say() #> '{0,checkIns,0,offers}' = '[]', 'another ChatGPT login is not known to work either');
	perform pg_temp.say_answers(v_two);
	v := pg_temp.say() #> '{0,checkIns,0,offers}';
	perform pg_temp.base_assert(v @> jsonb_build_array(jsonb_build_object('login', v_two, 'provider', 'chatgpt', 'account', 'two@example.test')),
		'one that answered today is offered by its own name: ' || v::text);
	perform pg_temp.base_assert(pg_temp.say_continue(v_two) = 'ok' and pg_temp.crr_due((pg_temp.say_pulse()).id) = 'started'
		and (pg_temp.crr_waiting((pg_temp.say_pulse()).id)).sponsor_binding_id = v_binding, 'and it is the one that pays: '
		|| to_jsonb(pg_temp.crr_waiting((pg_temp.say_pulse()).id))::text);
	update public.qorpera_surface_automations set chatgpt_connection_id = v_one where id = (pg_temp.say_pulse()).id;
	perform pg_temp.clp_clear();
	update public.qorpera_wake_occurrences set status = 'cancelled', finished_at = clock_timestamp() where routine_id = (pg_temp.say_pulse()).routine_id
		and status = 'queued';
	perform pg_temp.base_assert(pg_temp.crr_due((pg_temp.say_pulse()).id) = 'started'
		and (pg_temp.crr_waiting((pg_temp.say_pulse()).id)).sponsor_binding_id = pg_temp.cwf_gpt(), 'as the first does when it is the one chosen');
end $$;
rollback to savepoint two_chatgpt;

savepoint a_week;
do $$
declare v jsonb; v_account uuid := pg_temp.say_account('active'); v_chatgpt uuid := pg_temp.say_three(); v_connection uuid := public.qorpera_sponsor_binding_connection(pg_temp.cwf_gpt());
begin
	perform pg_temp.say_later('8 days');
	perform pg_temp.say_answers(v_connection);
	v := pg_temp.say();
	perform pg_temp.base_assert(v @> '[{"trouble":"refused","times":3}]' and not v #> '{0,checkIns,0,offers}' @> jsonb_build_array(jsonb_build_object('login', v_chatgpt)),
		'after a week of silence it is still refused, whatever a reading of its use answers: ' || v::text);
	perform pg_temp.base_assert(v_chatgpt = v_account, 'it is the account''s login');
	set local session_replication_role = replica;
	insert into public.qorpera_model_login_versions(login_id, version, principal_id, key_id, encrypted_envelope, envelope_sha256, origin, access_issued_at,
		access_expires_at) select login.id, 4, login.principal_id, 'k', '\x00', repeat('a', 64), 'renewal', clock_timestamp(),
		clock_timestamp() + interval '1 hour' from public.qorpera_model_logins as login where login.id = v_account;
	perform pg_temp.base_assert(pg_temp.say() @> '[{"trouble":"refused"}]', 'nor does its renewal by itself');
	update public.qorpera_model_login_versions set origin = 'sign_in' where login_id = v_account;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(pg_temp.say() @> '[{"trouble":"works_again"}]', 'a new sign-in of it is another matter');
end $$;
rollback to savepoint a_week;
do $$
declare v_auto uuid := (pg_temp.say_pulse()).id;
begin
	perform pg_temp.say_run(true);
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.say()) = 1, 'refused once');
	insert into public.qorpera_login_outcomes(login, owner_user_id, at) select login, owner_user_id, clock_timestamp() from public.qorpera_login_outcomes
	where refusal is not null;
	perform pg_temp.say_later('29 days');
	perform pg_temp.base_assert(pg_temp.say() = '[]' and (pg_temp.crt_row((pg_temp.say_pulse()).routine_id)).provider_refusals = 1,
		'one that healed elsewhere stays healed for a check-in that runs once a month: ' || pg_temp.say()::text);
end $$;
rollback to savepoint a_week;

savepoint a_model;
do $$
declare v jsonb; v_code text; v_one uuid := pg_temp.cwf_one(); v_owner uuid := pg_temp.clp_owner(); v_binding jsonb;
begin
	perform pg_temp.crr_set((pg_temp.say_pulse()).id, true);
	update public.qorpera_wake_occurrences set status = 'cancelled', finished_at = clock_timestamp() where status = 'queued';
	update public.qorpera_surface_automations set claude_model = 'claude-opus-5-6' where id = (pg_temp.say_pulse()).id;
	perform pg_temp.say_run(true, 'CLAUDE_MODEL_NOT_ALLOWED');
	perform pg_temp.base_assert(public.qorpera_login_last(v_one, false) is null,
		'a refusal of a model says nothing about the login');
	v_binding := pg_temp.cis_post(v_owner, pg_temp.clp_bob(), 'Does it work?');
	perform pg_temp.cwf_end(v_binding);
	perform pg_temp.base_assert(public.qorpera_login_last(v_one, true) is not null, 'the login works');
	v := pg_temp.say();
	perform pg_temp.base_assert(v @> jsonb_build_array(jsonb_build_object('login', v_one, 'trouble', 'refused', 'refusal', 'model_not_allowed',
		'model', 'claude-opus-5-6', 'times', 1)), 'and its check-in goes on towards its stop: ' || v::text);
	perform pg_temp.say_three('CLAUDE_MODEL_NOT_ALLOWED');
	perform pg_temp.cwf_end(pg_temp.cis_post(v_owner, pg_temp.clp_bob(), 'And now?'));
	v := pg_temp.say();
	perform pg_temp.base_assert(v @> '[{"trouble":"refused","refusal":"model_not_allowed","model":"claude-opus-5-6"}]'
		and not v #> '{0,checkIns,0,offers}' @> jsonb_build_array(jsonb_build_object('login', v_one)),
		'a good run on another model does not heal it, and its own login is not offered: ' || v::text);
	perform pg_temp.say_continue(v_one);
	perform pg_temp.base_assert(not (pg_temp.say_pulse()).enabled, 'nor taken');
	update public.qorpera_surface_automations set claude_model = 'claude-fable-5-2' where id = (pg_temp.say_pulse()).id;
	v := pg_temp.say();
	perform pg_temp.base_assert(v @> '[{"trouble":"works_again","refusal":"model_not_allowed","model":"claude-opus-5-6"}]'
		and v #> '{0,checkIns,0,offers}' @> jsonb_build_array(jsonb_build_object('login', v_one)), 'with another model it may go on where it was: ' || v::text);
	update public.qorpera_surface_automations set claude_model = 'claude-opus-5-6' where id = (pg_temp.say_pulse()).id;
	perform pg_temp.base_assert(pg_temp.say() @> '[{"trouble":"refused"}]', 'and with the old one not');
	update public.qorpera_claude_logins set created_at = clock_timestamp() where id = v_one;
	v := pg_temp.say();
	perform pg_temp.base_assert(v @> '[{"trouble":"works_again","refusal":null,"model":null}]', 'a login signed in afresh may be of another organisation: ' || v::text);
	perform pg_temp.base_assert(pg_temp.say_continue(v_one) = 'ok' and (pg_temp.say_pulse()).enabled, 'and takes it on');
end $$;
rollback to savepoint a_model;

do $$
declare v jsonb; v_owner uuid := pg_temp.clp_owner(); v_one uuid := pg_temp.cwf_one(); v_other uuid := extensions.gen_random_uuid();
begin
	perform pg_temp.crr_set((pg_temp.say_pulse()).id, true);
	update public.qorpera_wake_occurrences set status = 'cancelled', finished_at = clock_timestamp() where status = 'queued';
	perform pg_temp.cis_default(v_owner, 'claude-opus-5-6');
	perform pg_temp.say_three('CLAUDE_MODEL_NOT_ALLOWED');
	perform pg_temp.base_assert(pg_temp.say() @> '[{"trouble":"refused","model":"claude-opus-5-6"}]', 'one that follows its owner''s choice is refused');
	perform pg_temp.cis_default(v_owner, 'claude-fable-5-2');
	perform pg_temp.base_assert(pg_temp.say() @> '[{"trouble":"works_again","model":"claude-opus-5-6"}]', 'it follows to another model');
	perform pg_temp.cis_default(v_owner, 'claude-opus-5-6');
	perform pg_temp.base_assert(pg_temp.say() @> '[{"trouble":"refused","model":"claude-opus-5-6"}]', 'and back');

	insert into public.qorpera_surface_automations(id, profile_id, key, title, prompt, schedule_summary, output_mode, enabled, status, next_run_at, owner_user_id,
		claude_binding_id) select v_other, profile_id, 'say-other', 'Other', 'Look.', schedule_summary, output_mode, true, 'needs_attention',
		clock_timestamp() + interval '1 hour', owner_user_id, claude_binding_id from public.qorpera_surface_automations where id = (pg_temp.say_pulse()).id;
	perform pg_temp.crr_full(v_owner);
	v := pg_temp.say();
	perform pg_temp.base_assert(jsonb_array_length(v) = 2 and (select jsonb_object_agg(item ->> 'trouble', item #> '{checkIns,0,title}') from jsonb_array_elements(v) as item)
		= '{"refused":"Co-Founder Pulse","used_up":"Other"}', 'what a refusal stopped and what waits for a plan are two entries: ' || v::text);
	perform pg_temp.base_assert(pg_temp.say_leave(v_one) = 'ok' and not (pg_temp.say_pulse()).enabled and pg_temp.say_off() = '{"by":"you"}'
		and (pg_temp.crr_automation(v_other)).enabled, 'one is left off');
	perform pg_temp.base_assert(pg_temp.say() @> '[{"trouble":"used_up"}]' and jsonb_array_length(pg_temp.say()) = 1, 'and the other stands: ' || pg_temp.say()::text);
end $$;
rollback to savepoint a_model;
do $$
declare v jsonb; v_owner uuid := pg_temp.clp_owner(); v_one uuid := pg_temp.cwf_one(); v_other uuid := extensions.gen_random_uuid(); v_routine uuid;
begin
	perform pg_temp.crr_set((pg_temp.say_pulse()).id, true);
	update public.qorpera_wake_occurrences set status = 'cancelled', finished_at = clock_timestamp() where status = 'queued';
	perform pg_temp.cis_default(v_owner, 'claude-opus-5-6');
	perform pg_temp.say_run(true, 'CLAUDE_MODEL_NOT_ALLOWED');
	insert into public.qorpera_surface_automations(id, profile_id, key, title, prompt, schedule_summary, output_mode, enabled, status, next_run_at, owner_user_id,
		claude_binding_id) select v_other, profile_id, 'say-other', 'Other', 'Look.', schedule_summary, output_mode, true, 'idle',
		clock_timestamp() + interval '1 hour', owner_user_id, claude_binding_id from public.qorpera_surface_automations where id = (pg_temp.say_pulse()).id;
	perform pg_temp.crr_full(v_owner);
	v := pg_temp.say();
	perform pg_temp.base_assert(jsonb_array_length(v) = 1, 'before anything has stopped, a used-up plan is all there is to say: ' || v::text);
end $$;
rollback to savepoint a_model;


do $$
declare v jsonb; v_one uuid := pg_temp.cwf_one();
begin
	perform pg_temp.crr_set((pg_temp.say_pulse()).id, true);
	update public.qorpera_wake_occurrences set status = 'cancelled', finished_at = clock_timestamp() where status = 'queued';
	update public.qorpera_surface_automations set claude_model = 'claude-opus-5-6' where id = (pg_temp.say_pulse()).id;
	perform pg_temp.say_run(true, 'CLAUDE_ORGANISATION_SETTINGS');
	perform pg_temp.say_leave(v_one);
	perform pg_temp.base_assert(pg_temp.say() = '[]', 'the refusal of the login is hidden: ' || pg_temp.say()::text);
	perform pg_temp.say_run(true, 'CLAUDE_MODEL_NOT_ALLOWED');
	v := pg_temp.say();
	perform pg_temp.base_assert(v @> '[{"trouble":"refused","model":"claude-opus-5-6"}]', 'which hides no refusal of a model: ' || v::text);
end $$;
rollback to savepoint a_model;

savepoint any_order;
do $$
declare v_good uuid; v_bad uuid; v_login uuid; v jsonb;
begin
	v_good := (pg_temp.say_run(false) ->> 'runId')::uuid;
	v_bad := (pg_temp.say_run(true) ->> 'runId')::uuid;
	v_login := (pg_temp.say() #>> '{0,login}')::uuid;
	set local session_replication_role = replica;
	update public.qorpera_runner_jobs set finished_at = clock_timestamp() + interval '1 second' where run_id = v_good;
	set local session_replication_role = origin;
	delete from public.qorpera_login_outcomes;
	insert into public.qorpera_login_outcomes(login, owner_user_id, at) values (v_login, pg_temp.clp_owner(), clock_timestamp() - interval '10 minutes');
	perform public.qorpera_note_login_outcome(v_good, 'completed');
	perform public.qorpera_note_login_outcome(v_bad, 'failed');
	perform pg_temp.base_assert(pg_temp.say() = '[]', 'a good run that ended later counts, though it was written first: ' || pg_temp.say()::text);
	create temp table as_written as select login, refusal, at from public.qorpera_login_outcomes;
	delete from public.qorpera_login_outcomes;
	perform public.qorpera_note_login_outcome(v_bad, 'failed');
	perform public.qorpera_note_login_outcome(v_good, 'completed');
	perform pg_temp.base_assert(not exists (select * from as_written except select login, refusal, at from public.qorpera_login_outcomes), 'and the other way round it is the same');
end $$;
rollback to savepoint any_order;
do $$
declare v_login uuid := pg_temp.say_three();
begin
	update public.qorpera_login_outcomes set at = at - interval '30 days' where login = v_login and refusal is not null;
	insert into public.qorpera_login_outcomes(login, owner_user_id, at) values (v_login, pg_temp.clp_owner(), clock_timestamp() - interval '1 day');
	perform pg_temp.base_assert(pg_temp.say() @> '[{"trouble":"refused"}]', 'a refusal that was not written down never reads as works again: ' || pg_temp.say()::text);
end $$;
rollback to savepoint any_order;

savepoint the_filling;
do $$
declare v text;
begin
	perform pg_temp.say_run(false); perform pg_temp.say_run(true); perform pg_temp.say_run(false); perform pg_temp.say_run(true);
	create temp table as_told as select login, refusal, at from public.qorpera_login_outcomes;
	perform pg_temp.base_assert((select count(*) from as_told) = 2, 'only the last of each is kept: ' || (select jsonb_agg(to_jsonb(as_told))::text from as_told));
	delete from public.qorpera_login_outcomes;
	perform public.qorpera_fill_login_outcomes('-infinity');
	select string_agg(to_jsonb(odd)::text, ' ') into v from ((select * from as_told except select login, refusal, at from public.qorpera_login_outcomes)
		union all (select login, refusal, at from public.qorpera_login_outcomes except select * from as_told)) as odd;
	perform pg_temp.base_assert(v is null, 'the filling says what the runs said as they ended: ' || coalesce(v, ''));
	perform public.qorpera_fill_login_outcomes(clock_timestamp() - interval '1 hour');
	perform pg_temp.base_assert(not exists (select login, refusal, at from public.qorpera_login_outcomes except select * from as_told),
		'and filling the last hour again changes nothing');
end $$;
rollback to savepoint the_filling;

savepoint handed_over;
do $$
declare v jsonb; v_offer uuid; v_dana constant uuid := pg_temp.cis_dana();
begin
	perform pg_temp.say_three();
	insert into public.qorpera_surface_automation_offers(profile_id, automation_id, from_user_id, to_user_id, offered_by_user_id)
	values (pg_temp.clp_company(), (pg_temp.say_pulse()).id, pg_temp.clp_owner(), v_dana, pg_temp.clp_owner()) returning id into v_offer;
	perform pg_temp.cis_member(v_dana, format('select public.qorpera_answer_surface_automation_offer(%L, true)', v_offer));
	perform pg_temp.base_assert((pg_temp.say_pulse()).owner_user_id = v_dana, 'it is handed over');
	v := pg_temp.say(v_dana);
	perform pg_temp.base_assert(jsonb_array_length(v) = 1 and v @> '[{"trouble":"no_login","login":null,"provider":null,"account":null,"refusal":null,"times":null}]'
		and v #> '{0,checkIns,0,stopped}' = 'true', 'the new owner is told of no login but their own: ' || v::text);
	perform pg_temp.base_assert(pg_temp.say() = '[]', 'and the old one, whose check-in it is no more, of nothing');
	perform pg_temp.base_assert(pg_temp.cis_member_error(v_dana, format('select public.qorpera_leave_check_ins_off(array[%L]::uuid[], null)',
		pg_temp.cis('pulse'))) = 'ok' and pg_temp.say(v_dana) = '[]' and pg_temp.say_off(v_dana) = '{"by":"you"}', 'who may leave it off');
end $$;
rollback to savepoint handed_over;

savepoint left_off;
do $$
declare v_chatgpt uuid; v jsonb;
begin
	perform pg_temp.say_run(true);
	v_chatgpt := (pg_temp.say() #>> '{0,login}')::uuid;
	perform pg_temp.base_assert(pg_temp.say_leave(v_chatgpt) = 'ok' and (pg_temp.say_pulse()).enabled and pg_temp.say() = '[]',
		'answered before one stops: nothing is switched off, and the line goes');
	perform pg_temp.say_run(true);
	perform pg_temp.base_assert(pg_temp.say() = '[]', 'the same trouble is not told again');
	update public.qorpera_cloud_routines set provider_refused_since = provider_refused_since - interval '25 hours' where id = (pg_temp.say_pulse()).routine_id;
	perform pg_temp.say_run(true);
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.say()) = 1, 'until one stops');
	perform pg_temp.say_leave(v_chatgpt, pg_temp.cis_dana());
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.say()) = 1, 'only the owner answers');
	perform pg_temp.base_assert(pg_temp.say_leave(v_chatgpt) = 'ok' and pg_temp.say() = '[]' and pg_temp.say_off() = '{"by":"you"}'
		and pg_temp.say_off(pg_temp.cis_dana()) is null, 'then it is off by the owner: ' || coalesce(pg_temp.say_off()::text, 'null'));
	perform pg_temp.base_assert((pg_temp.crt_row((pg_temp.say_pulse()).routine_id)).pause_reason = 'member'
		and not exists (select 1 from public.qorpera_member_notifications where kind = 'routine_needs_model_account' and acknowledged_at is null
			and subject ->> 'routineId' = (pg_temp.say_pulse()).routine_id::text), 'and the older notice is closed');
	perform pg_temp.say_read(pg_temp.cwf_one(), clock_timestamp());
	perform pg_temp.say_continue(pg_temp.cwf_one());
	perform pg_temp.base_assert(not (pg_temp.say_pulse()).enabled, 'a press from an older page does not undo it');
	perform pg_temp.cis_member(pg_temp.clp_owner(), format('select public.qorpera_toggle_automation(%L, true)', pg_temp.cis('pulse')));
	perform pg_temp.base_assert((pg_temp.say_pulse()).enabled and pg_temp.say_off() is null and pg_temp.say() = '[]', 'the owner turns it on again');
	perform pg_temp.say_run(true);
	perform pg_temp.base_assert(pg_temp.say() @> '[{"times":1}]', 'and a new trouble is told');
end $$;
rollback to savepoint left_off;

savepoint signed_out;
do $$
declare v jsonb; v_owner uuid := pg_temp.clp_owner();
begin
	perform pg_temp.crr_set((pg_temp.say_pulse()).id, true);
	perform pg_temp.cis_refuse(pg_temp.cwf_one());
	v := pg_temp.say();
	perform pg_temp.base_assert(v @> jsonb_build_array(jsonb_build_object('login', pg_temp.cwf_one(), 'provider', 'claude', 'trouble', 'signed_out')),
		'a Claude sign-out is told: ' || v::text);
	perform pg_temp.base_assert(pg_temp.crr_due((pg_temp.say_pulse()).id) in ('started', 'held') and pg_temp.say() #> '{0,checkIns,0,stopped}' = 'true',
		'and its check-in stands once it is due: ' || pg_temp.say()::text);
end $$;
rollback to savepoint signed_out;
do $$
declare v jsonb; v_login uuid;
begin
	perform pg_temp.say_run(false);
	v_login := pg_temp.say_account('needs_sign_in');
	v := pg_temp.say();
	perform pg_temp.base_assert(v @> jsonb_build_array(jsonb_build_object('login', v_login, 'provider', 'chatgpt', 'trouble', 'signed_out', 'account',
		'anna@example.test')), 'a ChatGPT sign-out is told: ' || v::text);
	perform pg_temp.say_read(pg_temp.cwf_one(), clock_timestamp());
	perform pg_temp.base_assert(pg_temp.say_continue(pg_temp.cwf_one()) = 'ok' and pg_temp.say() = '[]', 'and one press moves it');
end $$;
rollback to savepoint signed_out;

savepoint used_up;
do $$
declare v jsonb;
begin
	perform pg_temp.crr_set((pg_temp.say_pulse()).id, true);
	perform pg_temp.crr_full(pg_temp.clp_owner());
	update public.qorpera_surface_automations set next_run_at = clock_timestamp() + interval '8 hours' where id = (pg_temp.say_pulse()).id;
	perform pg_temp.clp_clear();
	delete from public.qorpera_wake_occurrences where status = 'queued' and routine_id = (pg_temp.say_pulse()).routine_id;
	perform pg_temp.base_assert(pg_temp.say() = '[]', 'a plan that is back before the next check-in holds nothing up: ' || pg_temp.say()::text);
	update public.qorpera_surface_automations set next_run_at = clock_timestamp() + interval '1 hour' where id = (pg_temp.say_pulse()).id;
	v := pg_temp.say();
	perform pg_temp.base_assert(v @> '[{"provider":"claude","trouble":"used_up"}]' and (v #>> '{0,until}')::timestamptz > clock_timestamp() + interval '4 hours'
		and v #> '{0,checkIns,0,stopped}' = 'false', 'one that is not is told, until when: ' || v::text);
end $$;
rollback to savepoint used_up;

savepoint no_member;
do $$
begin
	perform pg_temp.say_run(true);
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.say()) = 1, 'a member is told');
	set local session_replication_role = replica;
	delete from public.qorpera_profile_members where profile_id = pg_temp.clp_company() and user_id = pg_temp.clp_owner();
	set local session_replication_role = origin;
	perform pg_temp.base_assert(pg_temp.say() = '[]', 'nobody is told the name of a company they are not in');
end $$;
rollback to savepoint no_member;
rollback;
