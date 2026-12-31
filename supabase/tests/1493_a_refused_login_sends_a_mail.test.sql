-- @fixture 1491_a_refused_login_says_so.test.sql until "savepoint the_story;"

create function pg_temp.mail_claim() returns jsonb language sql as $$
	select pg_temp.cis_service(format('select public.qorpera_claim_login_mails(10, %L)', extensions.gen_random_uuid()))
$$;
create function pg_temp.mail_finish(p_job jsonb, p_error text default null, p_retryable boolean default false, p_refused boolean default false)
returns text language sql as $$
	select pg_temp.cis_service(format('select to_jsonb(public.qorpera_finish_login_mail(%L, %L, %L, %L, %L, %L))', p_job ->> 'mail_id', p_job ->> 'lease_id',
		case when p_error is null then 'made-up-id' end, p_error, p_retryable, p_refused)) #>> '{}'
$$;
create function pg_temp.mail_later(p_age interval) returns void language plpgsql as $$
begin
	perform pg_temp.say_later(p_age);
	set local session_replication_role = replica;
	update public.qorpera_claude_logins set created_at = created_at - p_age, needs_sign_in_at = needs_sign_in_at - p_age;
	update public.qorpera_model_login_versions set created_at = created_at - p_age;
	set local session_replication_role = origin;
	update public.qorpera_login_mails set handed_at = handed_at - p_age, tried_at = tried_at - p_age, next_try_at = next_try_at - p_age, sent_at = sent_at - p_age;
end $$;
create function pg_temp.mail_round() returns jsonb language plpgsql as $$
declare v jsonb; v_called boolean := public.qorpera_login_mail_tick();
begin
	v := pg_temp.mail_claim();
	perform pg_temp.base_assert(v_called = (v <> '[]'), 'the function is called when there is something to send, and only then: ' || v::text);
	if v <> '[]' then perform pg_temp.mail_finish(v -> 0); end if;
	return v;
end $$;
create function pg_temp.mail_none(p_age interval, p_what text) returns void language plpgsql as $$
begin
	perform pg_temp.mail_later(p_age);
	perform pg_temp.base_assert(pg_temp.mail_round() = '[]', p_what);
end $$;
create function pg_temp.mail_one(p_age interval, p_what text) returns jsonb language plpgsql as $$
declare v jsonb;
begin
	perform pg_temp.mail_later(p_age);
	v := pg_temp.mail_round();
	perform pg_temp.base_assert(jsonb_array_length(v) = 1, p_what || ': ' || v::text);
	return v -> 0;
end $$;
create function pg_temp.mail_rows() returns bigint language sql as $$ select count(*) from public.qorpera_login_mails $$;
create function pg_temp.mail_other(p_claude boolean) returns uuid language plpgsql as $$
declare v_id uuid := extensions.gen_random_uuid(); v_routine uuid;
begin
	set local session_replication_role = replica;
	if not p_claude then
		v_routine := extensions.gen_random_uuid();
		insert into public.qorpera_cloud_routines select (jsonb_populate_record(routine, jsonb_build_object('id', v_routine, 'client_routine_id', v_routine, 'provider_refused_since', clock_timestamp()))).*
		from public.qorpera_cloud_routines as routine where routine.id = (pg_temp.say_pulse()).routine_id;
	end if;
	insert into public.qorpera_surface_automations(id, profile_id, key, title, prompt, schedule_summary, output_mode, enabled, status, next_run_at, owner_user_id,
		claude_binding_id, routine_id) select v_id, profile_id, 'say-other', 'Other', 'Look.', schedule_summary, output_mode, true, 'idle',
		clock_timestamp() + interval '1 hour', owner_user_id, claude_binding_id, v_routine from public.qorpera_surface_automations where id = (pg_temp.say_pulse()).id;
	set local session_replication_role = origin;
	return v_id;
end $$;
create function pg_temp.mail_run(p_automation uuid, p_code text default null) returns void language plpgsql as $$
declare v_binding jsonb; v_answer text;
begin
	v_answer := pg_temp.crr_due(p_automation);
	perform pg_temp.base_assert(v_answer = 'started', 'the other check-in starts: ' || v_answer);
	v_binding := pg_temp.cwf_go(pg_temp.crr_waiting(p_automation));
	if p_code is null then perform pg_temp.cwf_end(v_binding); return; end if;
	update public.qorpera_runner_jobs set status = 'failed', finished_at = clock_timestamp(), lease_token_sha256 = null, lease_expires_at = null,
		last_error = format('Native provider bridge request failed (422) [code=%s]', p_code) where run_id = (v_binding ->> 'runId')::uuid;
end $$;
create function pg_temp.mail_talk(p_model text, p_kind text) returns void language plpgsql as $$
declare v_before timestamptz := public.qorpera_login_last(pg_temp.cwf_one(), true); v_run public.qorpera_execution_runs; v_binding jsonb;
	v_staff uuid := extensions.gen_random_uuid();
begin
	perform pg_temp.clp_pick(pg_temp.clp_bob(), p_model);
	if p_kind = 'room_delivery' then
		v_binding := pg_temp.cwf_post(pg_temp.clp_bob(), 'Hello');
	else
		perform pg_temp.base_assert(pg_temp.cwf_defaults(p_model) = 'ok', 'the default');
		perform pg_temp.base_commit(pg_temp.base_owner(), 'mail-hire', jsonb_build_array(pg_temp.base_hire('emil', v_staff, 'Emil')));
		perform pg_temp.base_materialize();
		select run.* into v_run from public.qorpera_execution_runs as run where run.staff_agent_id = v_staff;
		v_binding := pg_temp.clp_start(v_run.id);
		perform public.qorpera_send_native_agent_message((v_binding ->> 'leaseId')::uuid, (v_binding ->> 'runId')::uuid,
			(v_binding ->> 'jobId')::uuid, (v_binding ->> 'runnerId')::uuid, (v_binding ->> 'assignmentId')::uuid,
			(v_binding ->> 'credentialCapsuleId')::uuid, (v_binding ->> 'computeIdentityId')::uuid, v_binding ->> 'provider',
			v_binding ->> 'nativeHarness', 'mail-first', 'On it.', 'progress');
	end if;
	v_run := pg_temp.cwf_run(v_binding);
	perform pg_temp.base_assert(v_run.source_kind = p_kind and v_run.model_id = p_model
		and pg_temp.clp_login_of(v_run.sponsor_binding_id) = pg_temp.cwf_one(), 'a conversation on the login: ' || to_jsonb(v_run)::text);
	perform pg_temp.base_assert(exists (select 1 from public.qorpera_wake_occurrences where run_id = v_run.id and wake_kind <> 'routine'), 'it has a wake of its own');
	perform pg_temp.cwf_end(v_binding);
	perform pg_temp.base_assert(public.qorpera_login_last(pg_temp.cwf_one(), true) > coalesce(v_before, '-infinity'),
		'and when it ends well the login has worked: ' || p_kind);
end $$;
create function pg_temp.mail_talk_gpt() returns void language plpgsql as $$
declare v_login uuid := public.qorpera_connection_login(public.qorpera_sponsor_binding_connection(pg_temp.cwf_gpt()));
	v_before timestamptz := public.qorpera_login_last(v_login, true);
begin
	perform pg_temp.clp_pick(pg_temp.clp_bob(), 'gpt-6.2-sol');
	perform pg_temp.cwf_end(pg_temp.cwf_post(pg_temp.clp_bob(), 'Hello'));
	perform pg_temp.base_assert(public.qorpera_login_last(v_login, true) > coalesce(v_before, '-infinity'), 'a good conversation on the ChatGPT login');
end $$;
create function pg_temp.mail_ended(p_ended boolean) returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	update public.qorpera_claude_logins set in_use = not p_ended where id = pg_temp.cwf_one();
	update public.qorpera_provider_connections set status = case when p_ended then 'revoked' else 'active' end
	where id = public.qorpera_sponsor_binding_connection((pg_temp.say_pulse()).claude_binding_id);
	set local session_replication_role = origin;
end $$;

do $$
declare v_name text; v_role text;
begin
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		foreach v_name in array array['qorpera_login_mail_news(uuid)', 'qorpera_login_mail_owners()', 'qorpera_login_mails_due(uuid)',
			'qorpera_login_mail_job(uuid,jsonb)', 'qorpera_login_worked_since(uuid,uuid,text,uuid[],timestamptz)', 'qorpera_login_mail_tick()'] loop
			perform pg_temp.base_assert(not has_function_privilege(v_role, 'public.' || v_name, 'execute'), v_role || ' runs no ' || v_name);
		end loop;
		perform pg_temp.base_assert(not has_table_privilege(v_role, 'public.qorpera_login_mails', 'select')
			and not has_table_privilege(v_role, 'public.qorpera_login_mail_settings', 'update'), v_role || ' reads no mail and turns nothing on');
	end loop;
	perform pg_temp.base_assert(not has_function_privilege('authenticated', 'public.qorpera_claim_login_mails(integer,uuid,interval)', 'execute')
		and not has_function_privilege('authenticated', 'public.qorpera_finish_login_mail(uuid,uuid,text,text,boolean,boolean)', 'execute'), 'no member claims a mail');
	update auth.users set email = 'owner@example.test', email_confirmed_at = clock_timestamp() where id = pg_temp.clp_owner();
	perform pg_temp.say_run(true); perform pg_temp.say_run(true);
end $$;

savepoint switched_off;
do $$
begin
	perform pg_temp.mail_none('0', 'nothing is sent until the platform is told to');
	perform pg_temp.mail_none('21 days', 'however long that is');
	perform pg_temp.base_assert(pg_temp.mail_rows() = 0, 'and nothing waits for it');
	update public.qorpera_login_mail_settings set enabled = true;
	perform pg_temp.mail_one('0', 'then one mail');
	perform pg_temp.mail_none('10 minutes', 'and not another for what stood before');
	perform pg_temp.mail_none('71 hours', 'for three days');
end $$;
rollback to savepoint switched_off;
update public.qorpera_login_mail_settings set enabled = true;

savepoint the_mail;
do $$
declare v jsonb; v_login uuid := (pg_temp.say() #>> '{0,login}')::uuid;
begin
	v := pg_temp.mail_one('0', 'the second refusal in a row is mailed');
	perform pg_temp.base_assert(v @> '{"recipient_email":"owner@example.test","language":"en","provider":"chatgpt","trouble":"refused",
		"times":2,"stopped":[],"next":["Folder runtime base"]}', 'to the login''s owner: ' || v::text);
	perform pg_temp.base_assert(position(v_login::text in v::text) = 0 and not v ?| array['user_id', 'automationId', 'offers', 'login'],
		'it carries nothing that could be pressed or that names an account of the platform: ' || v::text);
	perform pg_temp.mail_none('0', 'once');
	perform pg_temp.mail_none('71 hours', 'not again before three days');
	perform pg_temp.cis_member(pg_temp.clp_owner(), 'select to_jsonb(public.qorpera_tell_app_language(''da'')::text)');
	v := pg_temp.mail_one('2 hours', 'then once more');
	perform pg_temp.base_assert(v @> '{"language":"da"}', 'in the language of the app: ' || v::text);
	perform pg_temp.mail_none('30 days', 'and then no more');
	perform pg_temp.say_run(false); perform pg_temp.say_run(true);
	perform pg_temp.mail_none('0', 'after it has worked, a new trouble begins with one refusal, which is not mailed');
	perform pg_temp.say_run(true);
	perform pg_temp.mail_one('0', 'and its second is');
end $$;
rollback to savepoint the_mail;

savepoint comes_and_goes;
do $$
declare v_day integer; v_mailed integer[] := '{}';
begin
	for v_day in 0..8 loop
		perform pg_temp.say_run(false); perform pg_temp.say_run(true); perform pg_temp.say_run(true);
		if pg_temp.mail_round() <> '[]' then v_mailed := v_mailed || v_day; end if;
		perform pg_temp.mail_later('24 hours 1 minute');
	end loop;
	perform pg_temp.base_assert(v_mailed = '{0,3,6}', 'a login that works and is refused every day is not mailed every day: ' || v_mailed::text);
end $$;
rollback to savepoint comes_and_goes;

savepoint earliest_moved;
do $$
begin
	perform pg_temp.mail_other(false);
	perform pg_temp.mail_one('0', 'two check-ins, one mail');
	perform pg_temp.mail_one('73 hours', 'and the second');
	update public.qorpera_surface_automations set enabled = false where id = (pg_temp.say_pulse()).id;
	perform pg_temp.base_assert(pg_temp.say() @> '[{"trouble":"refused","checkIns":[{"title":"Other"}]}]' and jsonb_array_length(pg_temp.say()) = 1,
		'the other is still refused: ' || pg_temp.say()::text);
	perform pg_temp.mail_none('30 days', 'the same login is not told afresh when the check-in that was refused first is gone');
end $$;
rollback to savepoint earliest_moved;

savepoint function_down;
do $$
declare v_day integer;
begin
	for v_day in 1..4 loop
		perform pg_temp.base_assert(public.qorpera_login_mail_tick(), 'the function is called');
		perform pg_temp.mail_later('1 day');
	end loop;
	perform pg_temp.base_assert(pg_temp.mail_rows() = 0, 'a function that does not answer leaves nothing behind');
	perform pg_temp.mail_one('0', 'when it is back there is one mail');
	perform pg_temp.mail_none('10 minutes', 'and not a second at once');
	perform pg_temp.mail_none('71 hours', 'nor before three days');
	perform pg_temp.mail_one('1 hour', 'then the second');
	perform pg_temp.mail_none('30 days', 'and the last');
end $$;
rollback to savepoint function_down;

savepoint sender_says_no;
do $$
declare v_first jsonb; v jsonb; v_day integer;
begin
	for v_day in 1..4 loop
		v_first := pg_temp.mail_claim() -> 0;
		perform pg_temp.base_assert(v_first is not null, 'day ' || v_day || ' has its mail');
		perform pg_temp.base_assert(pg_temp.mail_claim() = '[]', 'a mail being sent is not sent by another');
		perform pg_temp.base_assert(pg_temp.mail_finish(v_first, 'Resend returned HTTP 503', true, true) = 'again', 'the sender says no');
		perform pg_temp.base_assert(pg_temp.mail_claim() = '[]', 'it waits before the next try');
		for v_try in 1..5 loop
			perform pg_temp.mail_later('10 minutes 1 second');
			v := pg_temp.mail_claim() -> 0;
			perform pg_temp.base_assert(v ->> 'mail_id' = v_first ->> 'mail_id', 'the same mail is tried again: ' || coalesce(v::text, 'none'));
			perform pg_temp.mail_finish(v, 'Resend returned HTTP 503', true, true);
		end loop;
		perform pg_temp.mail_none('10 minutes', 'for an hour at most');
		perform pg_temp.mail_none('22 hours', 'and no other mail that day');
		perform pg_temp.mail_later('2 hours');
	end loop;
	perform pg_temp.base_assert(pg_temp.mail_rows() = 4, 'one a day');
	perform pg_temp.mail_one('0', 'what the sender refused for days is not one of the two');
	perform pg_temp.mail_none('71 hours', 'once it takes one the three days begin');
	perform pg_temp.mail_one('2 hours', 'the second');
	perform pg_temp.mail_none('30 days', 'and the last');
end $$;
rollback to savepoint sender_says_no;

savepoint unclear;
do $$
declare v jsonb; v_again jsonb;
begin
	v := pg_temp.mail_claim() -> 0;
	perform pg_temp.mail_later('6 minutes');
	v_again := pg_temp.mail_claim() -> 0;
	perform pg_temp.base_assert(v_again ->> 'mail_id' = v ->> 'mail_id' and v_again ->> 'lease_id' <> v ->> 'lease_id', 'a mail nobody told the end of is asked for again under its own key');
	begin
		perform pg_temp.mail_finish(v);
		perform pg_temp.base_assert(false, 'the first sender no longer holds it');
	exception when object_not_in_prerequisite_state then null; end;
	perform pg_temp.base_assert(pg_temp.mail_finish(v_again, 'No', false, true) = 'failed', 'the second try is refused');
	perform pg_temp.mail_none('71 hours', 'the first may have gone out, so it counts');
	v := pg_temp.mail_claim();
	perform pg_temp.base_assert(v = '[]', 'nothing is due yet');
	perform pg_temp.mail_later('2 hours');
	v := pg_temp.mail_claim() -> 0;
	perform pg_temp.base_assert(pg_temp.mail_finish(v, 'timed out', false, false) = 'failed', 'the second mail has no clear answer');
	perform pg_temp.mail_none('30 days', 'and is the last');
	perform pg_temp.base_assert(pg_temp.mail_rows() = 2, 'two rows');
end $$;
rollback to savepoint unclear;
do $$
begin
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.mail_claim()) = 1, 'the function stops after sending');
	perform pg_temp.mail_later('61 minutes');
	perform pg_temp.mail_none('0', 'an hour later it is not tried again');
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_login_mails where next_try_at is not null), 'nor looked at');
	perform pg_temp.mail_none('70 hours', 'and it counts as sent');
	perform pg_temp.mail_one('2 hours', 'so that the next is the second');
	perform pg_temp.mail_none('30 days', 'and the last');
end $$;
rollback to savepoint unclear;

savepoint cut_off;
do $$
declare v jsonb;
begin
	perform pg_temp.mail_other(true);
	update public.qorpera_surface_automations set claude_binding_id = pg_temp.crr_owner_binding(pg_temp.clp_owner()) where key = 'say-other';
	perform pg_temp.cis_refuse(pg_temp.cwf_one());
	perform pg_temp.base_assert(pg_temp.cis_service(format('select public.qorpera_claim_login_mails(10, %L, ''0'')', extensions.gen_random_uuid())) = '[]'
		and pg_temp.mail_rows() = 0, 'a claim that is out of time takes nothing and leaves nothing behind');
	v := pg_temp.cis_service(format('select public.qorpera_claim_login_mails(1, %L)', extensions.gen_random_uuid()));
	perform pg_temp.base_assert(jsonb_array_length(v) = 1 and pg_temp.mail_rows() = 1, 'one asked for, one taken: ' || v::text);
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.mail_claim()) = 1, 'the other login the next time');
	perform pg_temp.mail_later('6 minutes');
	perform pg_temp.base_assert(pg_temp.cis_service(format('select public.qorpera_claim_login_mails(10, %L, ''0'')', extensions.gen_random_uuid())) = '[]'
		and (select bool_and(tries = 1 and next_try_at is not null) from public.qorpera_login_mails), 'nor does it use up a try');
end $$;
rollback to savepoint cut_off;
do $$
declare v jsonb;
begin
	v := pg_temp.mail_claim() -> 0;
	perform pg_temp.mail_finish(v, 'Resend returned HTTP 503', true, true);
	perform pg_temp.mail_later('50 minutes');
	perform pg_temp.mail_finish(pg_temp.mail_claim() -> 0, 'Resend returned HTTP 503', false, true);
	perform pg_temp.mail_none('23 hours 30 minutes', 'the day is counted from the last try');
	perform pg_temp.mail_one('31 minutes', 'not from the first');
end $$;
rollback to savepoint cut_off;

do $$
begin
	perform pg_temp.mail_finish(pg_temp.mail_claim() -> 0, 'Resend returned HTTP 503', true, true);
	perform pg_temp.mail_later('11 minutes');
	create or replace function public.qorpera_login_mail_news(p_user_id uuid)
	returns table (login uuid, trouble text, model text, refusal text, companies uuid[], news jsonb)
	language plpgsql stable security definer set search_path = '' as $f$ begin raise exception 'unreadable'; end $f$;
	perform pg_temp.base_assert(pg_temp.mail_claim() = '[]', 'a mail whose logins cannot be read stops no other');
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_login_mails where next_try_at is not null), 'and is left');
end $$;
rollback to savepoint cut_off;

savepoint in_a_row;
do $$
declare v jsonb; v_pulse uuid := (pg_temp.say_pulse()).id; v_other uuid; v_code text := 'NATIVE_CODEX_TURN_COMPLETION:PROVIDER_FAILED';
begin
	perform pg_temp.say_run(false);
	v_other := pg_temp.mail_other(true);
	perform pg_temp.mail_run(v_pulse, v_code); perform pg_temp.mail_run(v_other, v_code);
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.say()) = 1 and jsonb_array_length(pg_temp.say() #> '{0,checkIns}') = 2
		and pg_temp.say() @> '[{"times":1}]', 'the line says what one check-in met: ' || pg_temp.say()::text);
	perform pg_temp.mail_none('0', 'two check-ins refused in the same minute are one fault');
	perform pg_temp.mail_none('2 hours', 'and stay one');
end $$;
rollback to savepoint in_a_row;
do $$
declare v jsonb; v_pulse uuid := (pg_temp.say_pulse()).id; v_other uuid; v_code text := 'NATIVE_CODEX_TURN_COMPLETION:PROVIDER_FAILED';
begin
	perform pg_temp.say_run(false);
	v_other := pg_temp.mail_other(true);
	perform pg_temp.mail_run(v_pulse, v_code);
	perform pg_temp.mail_none('40 minutes', 'one refusal is not mailed');
	perform pg_temp.mail_run(v_other, v_code);
	v := pg_temp.mail_one('0', 'two of them 40 minutes apart are two in a row on the login');
	perform pg_temp.base_assert(v @> '{"times":2}' and pg_temp.say() @> '[{"times":1}]', v::text);
end $$;
rollback to savepoint in_a_row;
do $$
declare v_pulse uuid := (pg_temp.say_pulse()).id; v_other uuid; v_code text := 'NATIVE_CODEX_TURN_COMPLETION:PROVIDER_FAILED';
begin
	perform pg_temp.say_run(false);
	v_other := pg_temp.mail_other(true);
	perform pg_temp.mail_run(v_pulse, v_code);
	perform pg_temp.mail_later('40 minutes');
	perform pg_temp.mail_run(v_other);
	perform pg_temp.mail_later('40 minutes');
	perform pg_temp.mail_run(v_pulse, 'ANOTHER_REASON');
	perform pg_temp.mail_later('40 minutes');
	perform pg_temp.mail_run(v_other, v_code);
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.say() #> '{0,checkIns}') = 2, 'both are refused as the line sees it: ' || pg_temp.say()::text);
	perform pg_temp.mail_none('0', 'but the login worked between the two, so they are not in a row');
	perform pg_temp.mail_later('40 minutes');
	perform pg_temp.mail_run(v_pulse, v_code);
	perform pg_temp.base_assert(pg_temp.mail_one('0', 'the next one is the second') @> '{"times":2}', 'and what was before the login worked is not in the sum');
end $$;
rollback to savepoint in_a_row;

do $$
declare v jsonb;
begin
	perform pg_temp.say_run(false); perform pg_temp.say_run(true);
	perform pg_temp.mail_later('12 hours');
	perform pg_temp.mail_talk_gpt();
	perform pg_temp.mail_later('12 hours');
	perform pg_temp.say_run(true);
	perform pg_temp.base_assert(pg_temp.say() @> '[{"trouble":"refused","times":2}]', 'the check-in was refused twice: ' || pg_temp.say()::text);
	perform pg_temp.mail_none('0', 'but the login worked in a conversation between them');
	perform pg_temp.say_run(true);
	v := pg_temp.mail_one('0', 'the third time is the second in a row');
	perform pg_temp.base_assert(v @> '{"times":2}', 'and that is the number it says: ' || v::text);
end $$;
rollback to savepoint in_a_row;
do $$
declare v_pulse uuid := (pg_temp.say_pulse()).id; v_other uuid; v_code text := 'NATIVE_CODEX_TURN_COMPLETION:PROVIDER_FAILED';
begin
	perform pg_temp.say_run(false);
	v_other := pg_temp.mail_other(true);
	perform pg_temp.mail_run(v_pulse, v_code); perform pg_temp.mail_run(v_other, v_code);
	perform pg_temp.mail_none('0', 'two check-ins at the same minute each day on a dead login: none the first day');
	perform pg_temp.mail_later('24 hours');
	perform pg_temp.mail_run(v_pulse, v_code); perform pg_temp.mail_run(v_other, v_code);
	perform pg_temp.base_assert(pg_temp.mail_one('0', 'one the second') @> '{"times":4}', 'with all four');
end $$;
rollback to savepoint in_a_row;

savepoint same_name;
do $$
declare v jsonb; v_other uuid := extensions.gen_random_uuid(); v_routine uuid := extensions.gen_random_uuid();
begin
	update public.qorpera_cloud_routines set provider_refused_since = provider_refused_since - interval '25 hours' where id = (pg_temp.say_pulse()).routine_id;
	perform pg_temp.say_run(true);
	set local session_replication_role = replica;
	insert into public.qorpera_profiles select (jsonb_populate_record(company, jsonb_build_object('id', v_other))).* from public.qorpera_profiles as company
	where company.id = pg_temp.clp_company();
	insert into public.qorpera_profile_members select (jsonb_populate_record(member, jsonb_build_object('profile_id', v_other))).*
	from public.qorpera_profile_members as member where member.profile_id = pg_temp.clp_company() and member.user_id = pg_temp.clp_owner();
	insert into public.qorpera_cloud_routines select (jsonb_populate_record(routine, jsonb_build_object('id', v_routine, 'profile_id', v_other))).*
	from public.qorpera_cloud_routines as routine where routine.id = (pg_temp.say_pulse()).routine_id;
	insert into public.qorpera_surface_automations select (jsonb_populate_record(pg_temp.say_pulse(), jsonb_build_object('id', extensions.gen_random_uuid(),
		'profile_id', v_other, 'routine_id', v_routine))).*;
	set local session_replication_role = origin;
	v := pg_temp.mail_one('0', 'one mail');
	perform pg_temp.base_assert(v -> 'stopped' = '["Folder runtime base", "Folder runtime base"]', 'two companies of one name are two: ' || v::text);
end $$;
rollback to savepoint same_name;

savepoint settled;
do $$
declare v jsonb;
begin
	perform pg_temp.say_run(false);
	perform pg_temp.mail_none('0', 'a login that works again is not mailed about');
	perform pg_temp.base_assert(pg_temp.mail_rows() = 0, 'and leaves nothing behind');
end $$;
rollback to savepoint settled;
do $$
declare v jsonb;
begin
	v := pg_temp.mail_claim() -> 0;
	perform pg_temp.mail_finish(v, 'timed out', true, false);
	perform pg_temp.say_run(false);
	perform pg_temp.mail_later('11 minutes');
	perform pg_temp.base_assert(pg_temp.mail_claim() = '[]', 'nor is one tried again whose login works again meanwhile');
	perform pg_temp.mail_none('0', 'or looked at any more');
end $$;
rollback to savepoint settled;
do $$
begin
	update auth.users set email_confirmed_at = null where id = pg_temp.clp_owner();
	perform pg_temp.mail_none('0', 'nobody writes to an address nobody has confirmed');
	perform pg_temp.base_assert(pg_temp.mail_rows() = 0, 'and nothing is kept for it');
end $$;
rollback to savepoint settled;

savepoint left_alone;
do $$
declare v_login uuid := (pg_temp.say() #>> '{0,login}')::uuid; v jsonb;
begin
	perform pg_temp.say_leave(v_login);
	perform pg_temp.mail_none('0', 'nothing after the owner has answered');
	update public.qorpera_cloud_routines set provider_refused_since = provider_refused_since - interval '25 hours' where id = (pg_temp.say_pulse()).routine_id;
	perform pg_temp.say_run(true);
	v := pg_temp.mail_one('0', 'until one stops');
	perform pg_temp.base_assert(v @> '{"times":3,"stopped":["Folder runtime base"],"next":[]}', 'which it says: ' || v::text);
	perform pg_temp.say_leave(v_login);
	perform pg_temp.mail_none('30 days', 'and nothing once it is off by choice');
end $$;
rollback to savepoint left_alone;

savepoint on_claude;
do $$
declare v jsonb; v_one uuid := pg_temp.cwf_one();
begin
	perform pg_temp.say_run(false);
	perform pg_temp.crr_set((pg_temp.say_pulse()).id, true);
	update public.qorpera_surface_automations set claude_model = 'claude-opus-5-6' where id = (pg_temp.say_pulse()).id;
	perform pg_temp.say_three('CLAUDE_MODEL_NOT_ALLOWED');
	perform pg_temp.mail_other(true);
	perform pg_temp.cis_refuse(v_one);
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.say()) = 2, 'one login, two troubles');
	v := pg_temp.mail_one('0', 'one mail');
	perform pg_temp.base_assert(v @> '{"trouble":"refused","refusal":"model_not_allowed","model":"claude-opus-5-6","next":[]}'
		and jsonb_array_length(v -> 'stopped') = 1, 'about what has stopped, by itself: ' || v::text);
	perform pg_temp.mail_none('23 hours', 'and one a day for a login');
	v := pg_temp.mail_one('2 hours', 'the other the next');
	perform pg_temp.base_assert(v @> '{"trouble":"signed_out","model":null,"stopped":[]}', 'by itself too: ' || v::text);
	perform pg_temp.say_leave(v_one);
	v := pg_temp.mail_one('4 days', 'the one that is not answered is told again');
	perform pg_temp.base_assert(v @> '{"trouble":"signed_out"}', 'and not the one that is: ' || v::text);
	perform pg_temp.mail_none('2 days', 'which stays so');
end $$;
rollback to savepoint on_claude;
do $$
declare v_kind text;
begin
	perform pg_temp.say_run(false);
	perform pg_temp.crr_set((pg_temp.say_pulse()).id, true);
	update public.qorpera_surface_automations set claude_model = 'claude-opus-5-6' where id = (pg_temp.say_pulse()).id;
	perform pg_temp.say_three('CLAUDE_MODEL_NOT_ALLOWED');
	foreach v_kind in array array['room_delivery', 'session_turn'] loop
		begin
			perform pg_temp.mail_talk('claude-opus-5-6', v_kind);
			perform pg_temp.base_assert(pg_temp.say() @> '[{"trouble":"refused","model":"claude-opus-5-6"}]', 'the check-in is still stopped: ' || pg_temp.say()::text);
			perform pg_temp.mail_none('0', 'but the model has answered in a conversation since, so the mail would not be true: ' || v_kind);
			raise exception 'mail-undo';
		exception when raise_exception then if sqlerrm <> 'mail-undo' then raise; end if;
		end;
	end loop;
	perform pg_temp.mail_talk('claude-fable-5-2', 'room_delivery');
	perform pg_temp.mail_one('0', 'another model that answers says nothing about it');
	perform pg_temp.mail_one('73 hours', 'the second');
	perform pg_temp.mail_talk('claude-fable-5-2', 'session_turn');
	perform pg_temp.mail_none('4 days', 'and does not begin it afresh');
end $$;
rollback to savepoint on_claude;
do $$
declare v jsonb;
begin
	perform pg_temp.say_run(false);
	perform pg_temp.crr_set((pg_temp.say_pulse()).id, true);
	perform pg_temp.say_run(false);
	perform pg_temp.mail_ended(true);
	v := pg_temp.mail_one('0', 'a subscription that ended is mailed at once');
	perform pg_temp.base_assert(v @> '{"provider":"claude","trouble":"signed_out"}', 'as signed out: ' || v::text);
	perform pg_temp.mail_one('73 hours', 'and a second time');
	insert into public.qorpera_login_outcomes(login, owner_user_id, refusal, at) values (pg_temp.cwf_one(), pg_temp.clp_owner(), null, clock_timestamp());
	perform pg_temp.mail_none('60 days', 'and no more, even if the login works in a company it is not shut out of');
	perform pg_temp.mail_ended(false);
	perform pg_temp.mail_none('0', 'renewed, nothing is wrong');
	perform pg_temp.say_run(false);
	perform pg_temp.mail_later('30 days');
	perform pg_temp.mail_ended(true);
	perform pg_temp.mail_one('0', 'when it ends again it is told again');
end $$;
rollback to savepoint on_claude;
do $$
declare v jsonb;
begin
	perform pg_temp.say_run(false);
	perform pg_temp.crr_set((pg_temp.say_pulse()).id, true);
	perform pg_temp.cis_refuse(pg_temp.cwf_one());
	v := pg_temp.mail_one('0', 'a sign-out is mailed at once');
	perform pg_temp.base_assert(v @> '{"provider":"claude","trouble":"signed_out"}', v::text);
end $$;
rollback to savepoint on_claude;
do $$
declare v jsonb;
begin
	perform pg_temp.say_run(false);
	perform pg_temp.crr_set((pg_temp.say_pulse()).id, true);
	perform pg_temp.crr_full(pg_temp.clp_owner());
	update public.qorpera_surface_automations set next_run_at = clock_timestamp() + interval '1 hour' where id = (pg_temp.say_pulse()).id;
	perform pg_temp.base_assert(pg_temp.say() @> '[{"trouble":"used_up"}]' and pg_temp.mail_round() = '[]', 'a plan that is back within a day is told in the app alone');
	set local session_replication_role = replica;
	update public.qorpera_provider_connection_usage_signals set resets_at = clock_timestamp() + interval '3 days' where signal_kind = 'usage_limit';
	set local session_replication_role = origin;
	v := pg_temp.mail_one('0', 'one that is not is mailed');
	perform pg_temp.base_assert(v @> '{"provider":"claude","trouble":"used_up"}' and (v ->> 'until')::timestamptz > clock_timestamp() + interval '2 days', v::text);
end $$;
rollback to savepoint on_claude;
rollback;
