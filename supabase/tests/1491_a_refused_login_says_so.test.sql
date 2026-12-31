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
create function pg_temp.say_run(p_refused boolean) returns jsonb language plpgsql as $$
declare v_binding jsonb; v_answer text;
begin
	v_answer := pg_temp.crr_due((pg_temp.say_pulse()).id);
	perform pg_temp.base_assert(v_answer = 'started', 'the check-in starts: ' || v_answer);
	v_binding := pg_temp.cwf_go(pg_temp.crr_waiting((pg_temp.say_pulse()).id));
	if not p_refused then perform pg_temp.cwf_end(v_binding); return v_binding; end if;
	update public.qorpera_runner_jobs set status = 'failed', finished_at = clock_timestamp(), lease_token_sha256 = null, lease_expires_at = null,
		last_error = 'Native provider bridge request failed (422) [code=NATIVE_CODEX_TURN_COMPLETION:PROVIDER_FAILED]'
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
	update public.qorpera_claude_logins set usage_read_at = p_at where id = p_login
$$;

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
	perform pg_temp.say_read(pg_temp.cwf_one(), null);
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
	perform pg_temp.say_run(true); perform pg_temp.say_run(true);
	update public.qorpera_cloud_routines set provider_refused_since = clock_timestamp() - interval '25 hours' where id = (pg_temp.say_pulse()).routine_id;
	perform pg_temp.say_run(true);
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
	set local session_replication_role = replica;
	insert into public.qorpera_native_provider_account_metadata(connection_id, connection_version, provider_account_usage)
	values (v_two, 1, jsonb_build_object('observedAt', clock_timestamp(), 'windows', '[]'::jsonb));
	set local session_replication_role = origin;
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
declare v jsonb; v_connection uuid; v_login uuid := extensions.gen_random_uuid(); v_capsule uuid;
begin
	perform pg_temp.say_run(false);
	v_connection := public.qorpera_sponsor_binding_connection(pg_temp.cwf_gpt());
	select credential_capsule_id into v_capsule from public.qorpera_provider_connection_versions where connection_id = v_connection
	order by version desc limit 1;
	set local session_replication_role = replica;
	insert into public.qorpera_model_logins(id, owner_user_id, principal_id, provider, native_harness, status, current_version, access_issued_at,
		access_expires_at, login_kind, provider_account_reference, provider_account_email)
	select v_login, pg_temp.clp_owner(), public.qorpera_company_account_vault(pg_temp.clp_company()), 'openai', 'codex-cli', 'needs_sign_in', 3,
		clock_timestamp() - interval '2 hours', clock_timestamp() - interval '1 hour', 'codex', 'fixture', 'anna@example.test';
	insert into public.qorpera_model_login_links(credential_capsule_id, login_id, profile_id, compute_identity_id, owner_user_id)
	select v_capsule, v_login, pg_temp.clp_company(), capsule.compute_identity_id, pg_temp.clp_owner()
	from public.qorpera_native_credential_capsules as capsule where capsule.id = v_capsule;
	set local session_replication_role = origin;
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
