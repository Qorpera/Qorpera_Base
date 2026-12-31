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

savepoint in_a_row;
do $$
declare v jsonb; v_login uuid := (pg_temp.say() #>> '{0,login}')::uuid;
begin
	perform pg_temp.say_run(false); perform pg_temp.say_run(true);
	perform pg_temp.mail_none('0', 'one refusal is not mailed');
	perform pg_temp.mail_other(false);
	perform pg_temp.base_assert(pg_temp.say() @> '[{"times":1}]', 'the line says what one check-in met');
	insert into public.qorpera_login_outcomes(login, owner_user_id, refusal, at) values (v_login, pg_temp.clp_owner(), null, clock_timestamp());
	insert into public.qorpera_login_outcomes(login, owner_user_id, refusal, at) values (v_login, pg_temp.clp_owner(), 'chatgpt', clock_timestamp());
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.say() #> '{0,checkIns}') = 2, 'two check-ins are refused');
	perform pg_temp.mail_none('0', 'but the login worked in between');
	delete from public.qorpera_login_outcomes where login = v_login and refusal is null and at = (select max(at) from public.qorpera_login_outcomes where login = v_login and refusal is null);
	v := pg_temp.mail_one('0', 'two check-ins refused once each are two in a row on the login');
	perform pg_temp.base_assert(v @> '{"times":2}', v::text);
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
declare v_run uuid;
begin
	perform pg_temp.say_run(false);
	perform pg_temp.crr_set((pg_temp.say_pulse()).id, true);
	update public.qorpera_surface_automations set claude_model = 'claude-opus-5-6' where id = (pg_temp.say_pulse()).id;
	perform pg_temp.say_run(false);
	perform pg_temp.say_three('CLAUDE_MODEL_NOT_ALLOWED');
	select run.id into v_run from public.qorpera_execution_runs as run join public.qorpera_wake_occurrences as wake on wake.run_id = run.id
	join public.qorpera_runner_jobs as job on job.id = run.job_id and job.status = 'completed'
	where wake.routine_id = (pg_temp.say_pulse()).routine_id and run.model_id = 'claude-opus-5-6' order by job.finished_at desc limit 1;
	set local session_replication_role = replica;
	delete from public.qorpera_wake_occurrences where run_id = v_run;
	update public.qorpera_runner_jobs set finished_at = clock_timestamp() where run_id = v_run;
	set local session_replication_role = origin;
	insert into public.qorpera_login_outcomes(login, owner_user_id, refusal, at) values (pg_temp.cwf_one(), pg_temp.clp_owner(), null, clock_timestamp());
	perform pg_temp.base_assert(pg_temp.say() @> '[{"trouble":"refused","model":"claude-opus-5-6"}]', 'the check-in is still stopped: ' || pg_temp.say()::text);
	perform pg_temp.mail_none('0', 'but the model has answered elsewhere on the login since, so the mail would not be true');
	set local session_replication_role = replica;
	update public.qorpera_execution_runs set model_id = 'claude-opus-5-5' where id = v_run;
	set local session_replication_role = origin;
	perform pg_temp.mail_one('0', 'another model that answers says nothing about it');
	perform pg_temp.mail_one('73 hours', 'the second');
	set local session_replication_role = replica;
	update public.qorpera_runner_jobs set finished_at = clock_timestamp() where run_id = v_run;
	set local session_replication_role = origin;
	insert into public.qorpera_login_outcomes(login, owner_user_id, refusal, at) values (pg_temp.cwf_one(), pg_temp.clp_owner(), null, clock_timestamp());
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
