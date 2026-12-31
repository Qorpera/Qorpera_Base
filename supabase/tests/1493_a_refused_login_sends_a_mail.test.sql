-- @fixture 1491_a_refused_login_says_so.test.sql until "savepoint the_story;"

create function pg_temp.mail_claim() returns jsonb language sql as $$
	select pg_temp.cis_service(format('select public.qorpera_claim_login_mails(10, %L)', extensions.gen_random_uuid()))
$$;
create function pg_temp.mail_finish(p_job jsonb, p_error text default null, p_retryable boolean default false) returns text language sql as $$
	select pg_temp.cis_service(format('select to_jsonb(public.qorpera_finish_login_mail(%L, %L, %L, %L, %L))', p_job ->> 'mail_id', p_job ->> 'lease_id',
		case when p_error is null then 'made-up-id' end, p_error, p_retryable)) #>> '{}'
$$;
create function pg_temp.mail_later(p_age interval) returns void language sql as $$
	update public.qorpera_login_mails set created_at = created_at - p_age
$$;
create function pg_temp.mail_round() returns jsonb language plpgsql as $$
declare v jsonb;
begin
	perform public.qorpera_login_mail_tick();
	v := pg_temp.mail_claim();
	if jsonb_array_length(v) > 0 then perform pg_temp.mail_finish(v -> 0); end if;
	return v;
end $$;

do $$
declare v_name text; v_role text;
begin
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		foreach v_name in array array['qorpera_login_mail_news(uuid)', 'qorpera_queue_login_mails()', 'qorpera_login_mail_tick()'] loop
			perform pg_temp.base_assert(not has_function_privilege(v_role, 'public.' || v_name, 'execute'), v_role || ' runs no ' || v_name);
		end loop;
		perform pg_temp.base_assert(not has_table_privilege(v_role, 'public.qorpera_login_mails', 'select')
			and not has_table_privilege(v_role, 'public.qorpera_login_mail_settings', 'update'), v_role || ' reads no mail and turns nothing on');
	end loop;
	perform pg_temp.base_assert(not has_function_privilege('authenticated', 'public.qorpera_claim_login_mails(integer,uuid)', 'execute'), 'no member claims a mail');
	update auth.users set email = 'owner@example.test', email_confirmed_at = clock_timestamp() where id = pg_temp.clp_owner();
	perform pg_temp.say_run(true); perform pg_temp.say_run(true);
	perform pg_temp.base_assert(pg_temp.mail_round() = '[]', 'nothing is claimed');
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_login_mails), 'nothing is sent until the platform is told to');
	update public.qorpera_login_mail_settings set enabled = true;
end $$;

savepoint the_mail;
do $$
declare v jsonb; v_login uuid := (pg_temp.say() #>> '{0,login}')::uuid;
begin
	v := pg_temp.mail_round();
	perform pg_temp.base_assert(jsonb_array_length(v) = 1 and v @> '[{"recipient_email":"owner@example.test","language":"en","provider":"chatgpt","trouble":"refused",
		"times":2,"stopped":[],"next":["Folder runtime base"]}]', 'the second refusal in a row is mailed to the login''s owner: ' || v::text);
	perform pg_temp.base_assert(position(v_login::text in v::text) = 0 and not v -> 0 ?| array['user_id', 'automationId', 'offers', 'login'],
		'it carries nothing that could be pressed or that names an account of the platform: ' || v::text);
	perform pg_temp.base_assert((select count(*) from public.qorpera_login_mails where status = 'sent') = 1 and pg_temp.mail_round() = '[]', 'once');
	perform pg_temp.mail_later('23 hours'); perform pg_temp.base_assert(pg_temp.mail_round() = '[]', 'one a day at most');
	perform pg_temp.mail_later('48 hours'); perform pg_temp.base_assert(pg_temp.mail_round() = '[]', 'and for the same standstill not before three days');
	perform pg_temp.mail_later('2 hours');
	perform pg_temp.cis_member(pg_temp.clp_owner(), 'select to_jsonb(public.qorpera_tell_app_language(''da'')::text)');
	v := pg_temp.mail_round();
	perform pg_temp.base_assert(v @> '[{"language":"da"}]', 'then once more, in the language of the app: ' || v::text);
	perform pg_temp.mail_later('30 days'); perform pg_temp.base_assert(pg_temp.mail_round() = '[]', 'and then no more');
	perform pg_temp.say_run(false); perform pg_temp.say_run(true);
	perform pg_temp.base_assert(pg_temp.mail_round() = '[]', 'a new trouble begins with one refusal, which is not mailed');
	perform pg_temp.say_run(true);
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.mail_round()) = 1, 'and its second is');
	perform pg_temp.say_run(false); perform pg_temp.say_run(true); perform pg_temp.say_run(true);
	perform pg_temp.base_assert(pg_temp.mail_round() = '[]', 'another trouble of the same login the same day waits');
	perform pg_temp.mail_later('25 hours');
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.mail_round()) = 1, 'until the next');
end $$;
rollback to savepoint the_mail;

savepoint two_troubles;
do $$
declare v jsonb; v_one uuid := pg_temp.cwf_one(); v_other uuid := extensions.gen_random_uuid(); v_owner uuid := pg_temp.clp_owner();
begin
	perform pg_temp.say_run(false);
	perform pg_temp.crr_set((pg_temp.say_pulse()).id, true);
	update public.qorpera_surface_automations set claude_model = 'claude-opus-5-6' where id = (pg_temp.say_pulse()).id;
	perform pg_temp.say_three('CLAUDE_MODEL_NOT_ALLOWED');
	insert into public.qorpera_surface_automations(id, profile_id, key, title, prompt, schedule_summary, output_mode, enabled, status, next_run_at, owner_user_id,
		claude_binding_id) select v_other, profile_id, 'say-other', 'Other', 'Look.', schedule_summary, output_mode, true, 'idle',
		clock_timestamp() + interval '1 hour', owner_user_id, claude_binding_id from public.qorpera_surface_automations where id = (pg_temp.say_pulse()).id;
	perform pg_temp.cis_refuse(v_one);
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.say()) = 2, 'one login, two troubles');
	v := pg_temp.mail_round();
	perform pg_temp.base_assert(jsonb_array_length(v) = 1 and v @> '[{"trouble":"refused","refusal":"model_not_allowed","model":"claude-opus-5-6","next":[]}]'
		and jsonb_array_length(v #> '{0,stopped}') = 1, 'what has stopped is mailed first, by itself: ' || v::text);
	perform pg_temp.base_assert(pg_temp.mail_round() = '[]', 'one mail for a login that day');
	perform pg_temp.mail_later('25 hours');
	v := pg_temp.mail_round();
	perform pg_temp.base_assert(v @> '[{"trouble":"signed_out","model":null,"stopped":[]}]' and jsonb_array_length(v) = 1, 'the other the next: ' || v::text);
	perform public.qorpera_queue_login_mails();
	perform pg_temp.mail_later('4 days');
	perform public.qorpera_queue_login_mails();
	perform pg_temp.say_leave(v_one);
	perform pg_temp.base_assert(pg_temp.mail_claim() = '[]', 'one that is answered before it is sent is not sent as the other');
end $$;
rollback to savepoint two_troubles;

savepoint left_alone;
do $$
declare v_login uuid := (pg_temp.say() #>> '{0,login}')::uuid; v jsonb;
begin
	perform pg_temp.say_leave(v_login);
	perform pg_temp.base_assert(pg_temp.mail_round() = '[]', 'nothing after the owner has answered');
	update public.qorpera_cloud_routines set provider_refused_since = provider_refused_since - interval '25 hours' where id = (pg_temp.say_pulse()).routine_id;
	perform pg_temp.say_run(true);
	v := pg_temp.mail_round();
	perform pg_temp.base_assert(v @> '[{"times":3,"stopped":["Folder runtime base"],"next":[]}]', 'until one stops: ' || v::text);
	perform pg_temp.say_leave(v_login);
	perform pg_temp.mail_later('30 days');
	perform pg_temp.base_assert(pg_temp.mail_round() = '[]', 'and nothing once it is off by choice');
end $$;
rollback to savepoint left_alone;

savepoint settled;
do $$
begin
	perform public.qorpera_queue_login_mails();
	perform pg_temp.say_run(false);
	perform pg_temp.base_assert(pg_temp.mail_claim() = '[]', 'nobody gets it');
	perform pg_temp.base_assert((select status from public.qorpera_login_mails) = 'dropped',
		'a mail whose login works again before it is sent is not sent');
end $$;
rollback to savepoint settled;
do $$
begin
	perform public.qorpera_queue_login_mails();
	update public.qorpera_login_mail_settings set enabled = false;
	perform pg_temp.base_assert(pg_temp.mail_claim() = '[]', 'nor one the platform is told to hold');
	update public.qorpera_login_mail_settings set enabled = true;
	update auth.users set email_confirmed_at = null where id = pg_temp.clp_owner();
	perform pg_temp.base_assert(pg_temp.mail_claim() = '[]', 'nobody gets it');
	perform pg_temp.base_assert((select status from public.qorpera_login_mails) = 'dropped', 'nor one to an address nobody has confirmed');
end $$;
rollback to savepoint settled;

savepoint sending_fails;
do $$
declare v jsonb; v_try integer;
begin
	perform public.qorpera_queue_login_mails();
	for v_try in 1..3 loop
		v := pg_temp.mail_claim();
		perform pg_temp.base_assert(jsonb_array_length(v) = 1, 'try ' || v_try);
		perform pg_temp.base_assert(pg_temp.mail_claim() = '[]', 'a mail being sent is not sent by another');
		perform pg_temp.base_assert(pg_temp.mail_finish(v -> 0, 'Resend returned HTTP 503', true) = case when v_try < 3 then 'pending' else 'failed' end, 'its failure is told');
		perform pg_temp.base_assert(pg_temp.mail_claim() = '[]', 'and it waits before the next try');
		update public.qorpera_login_mails set next_attempt_at = clock_timestamp();
	end loop;
	perform pg_temp.base_assert(pg_temp.mail_round() = '[]', 'no fourth try');
	perform pg_temp.base_assert((select count(*) from public.qorpera_login_mails where status = 'failed') = 1, 'after three it is counted and left');
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.say()) = 1, 'the line in the app stands as always');
	perform pg_temp.mail_later('73 hours');
	perform public.qorpera_queue_login_mails();
	v := pg_temp.mail_claim();
	perform pg_temp.base_assert(pg_temp.mail_finish(v -> 0, 'Invalid recipient', false) = 'failed', 'one that cannot succeed is not tried again');
	perform pg_temp.mail_later('30 days');
	perform pg_temp.base_assert(pg_temp.mail_round() = '[]', 'and a failed mail counts as one of the two');
end $$;
rollback to savepoint sending_fails;

savepoint other_troubles;
do $$
declare v jsonb;
begin
	perform pg_temp.say_run(false);
	perform pg_temp.crr_set((pg_temp.say_pulse()).id, true);
	perform pg_temp.cis_refuse(pg_temp.cwf_one());
	v := pg_temp.mail_round();
	perform pg_temp.base_assert(v @> '[{"provider":"claude","trouble":"signed_out"}]', 'a sign-out is mailed at once: ' || v::text);
end $$;
rollback to savepoint other_troubles;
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
	v := pg_temp.mail_round();
	perform pg_temp.base_assert(v @> '[{"provider":"claude","trouble":"used_up"}]' and (v #>> '{0,until}')::timestamptz > clock_timestamp() + interval '2 days',
		'one that is not is mailed: ' || v::text);
end $$;
rollback to savepoint other_troubles;
rollback;
