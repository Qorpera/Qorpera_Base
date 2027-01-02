-- @fixture 1539_agreements.test.sql until "savepoint ag_ready;"
create function pg_temp.am_claims() returns jsonb language sql as $$
	select pg_temp.cis_service(format('select public.qorpera_claim_agreement_mails(10, %L)', extensions.gen_random_uuid()))
$$;
create function pg_temp.am_to(p_jobs jsonb) returns text language sql as $$
	select coalesce(string_agg(split_part(job.value ->> 'recipient_email', '@', 1) || ' ' || (job.value ->> 'kind'), ', ' order by job.value ->> 'recipient_email', job.value ->> 'kind'), 'nobody') from jsonb_array_elements(p_jobs) as job(value)
$$;
create function pg_temp.am_ends(p_job jsonb, p_error text default null, p_again boolean default false) returns text language sql as $$
	select pg_temp.cis_service(format('select to_jsonb(public.qorpera_finish_agreement_mail(%L, %L, %L, %L, %L))', p_job ->> 'mail_id', p_job ->> 'lease_id', case when p_error is null then 'sent-1' end, p_error, p_again)) #>> '{}'
$$;
create function pg_temp.am_on(p_on boolean default true) returns void language sql as $$ update public.qorpera_login_mail_settings set agreements = p_on $$;
create function pg_temp.am_soon() returns jsonb language sql as $$
	select jsonb_build_object('day', to_char((clock_timestamp() + interval '5 hours') at time zone 'Europe/Copenhagen', 'YYYY-MM-DD'), 'time', to_char((clock_timestamp() + interval '5 hours') at time zone 'Europe/Copenhagen', 'HH24:MI'))
$$;
insert into public.qorpera_member_app_languages(user_id, language) values (pg_temp.ag_olga(), 'da');
create function pg_temp.am_promises() returns boolean language sql as $$
	select (public.qorpera_thread_agreements(pg_temp.tr_thread(), clock_timestamp()) #>> '{0,mayPromise}')::boolean
$$;
create function pg_temp.am_last() returns text language sql as $$
	select entry.says from public.qorpera_thread_entries as entry where entry.thread_id = (pg_temp.tr_thread()).id and entry.from_kind = 'platform' and entry.agreement_id is not null order by entry.seq desc limit 1
$$;
create function pg_temp.am_said() returns bigint language sql as $$ select count(*) from public.qorpera_agreement_events where kind in ('unreached', 'reached') $$;
create function pg_temp.am_trouble(p_for interval) returns void language sql as $$
	update public.qorpera_platform_mails set trouble = case when p_for is not null then 'not_taken' end, since = clock_timestamp() - p_for where mail = 'login'
$$;
savepoint am_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts(); v jsonb; v_job jsonb;
begin
	perform pg_temp.ag_makes(v_binding, 'a', pg_temp.am_soon());
	perform public.qorpera_agreements_pass(clock_timestamp());
	perform pg_temp.base_assert(pg_temp.ag_told() = 'Olga untaken' and pg_temp.am_claims() = '[]' and not public.qorpera_login_mail_tick() and pg_temp.ag_reads() -> 'mails' = 'false', '1: nothing goes out until an operator says so');
	perform pg_temp.am_on();
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.base_assert(v -> 'mails' = 'true' and v #> '{agreements,0,mayPromise}' = 'false' and pg_temp.ag_reads() -> 'mails' = 'true', '1: from then on the thread knows it, and still promises nothing that nobody has taken: ' || (v -> 'agreements')::text);
	perform pg_temp.base_assert(public.qorpera_login_mail_tick(), '1: and what waits is handed over, with the login mails off');
	v := pg_temp.am_claims();
	v_job := v -> 0;
	perform pg_temp.base_assert(pg_temp.am_to(v) = 'olga39 untaken' and v_job @> '{"language":"da","with":"Kim","where":"Main Street 4","before":null}' and v_job ? 'day' and v_job ? 'time' and v_job ? 'company' and v_job ? 'agreement_id', '2: the mail has who, where and when: ' || v::text);
	perform pg_temp.base_assert(v::text not like '%kitchen%' and v::text not like '%fine%' and v::text not like '%kim@example%', '2: and nothing of what the agent wrote or the customer said: ' || v::text);
	perform pg_temp.base_assert(pg_temp.am_claims() = '[]', '2: while one is being sent no other takes it');
	perform pg_temp.base_assert(pg_temp.am_ends(v_job, 'busy', true) = 'again' and pg_temp.am_claims() = '[]', '3: one that did not go waits ten minutes');
	update public.qorpera_agreement_news set next_try_at = clock_timestamp();
	v := pg_temp.am_claims();
	perform pg_temp.base_assert(v #> '{0,mail_id}' = v_job -> 'mail_id' and pg_temp.cis_error(format('select pg_temp.am_ends(%L)', v_job)) like '55000%' and pg_temp.am_ends(v -> 0) = 'sent', '3: and goes again as the same mail, held by one sender');
	update public.qorpera_agreement_news set next_try_at = clock_timestamp();
	perform public.qorpera_agreements_pass(clock_timestamp());
	perform pg_temp.base_assert(pg_temp.am_claims() = '[]' and (select count(*) = 1 from public.qorpera_agreement_news), '3: once for an occasion');
end $$;
rollback to savepoint am_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts(); v jsonb;
begin
	perform pg_temp.am_on();
	perform pg_temp.ag_makes(v_binding, 'a', pg_temp.am_soon());
	perform public.qorpera_agreements_pass(clock_timestamp());
	perform pg_temp.ag_answers(pg_temp.ag_ida(), 'seen');
	perform pg_temp.base_assert(pg_temp.am_claims() = '[]', '4: nobody reads that it waits once somebody has taken it');
	perform pg_temp.base_assert(public.qorpera_thread_agreements(pg_temp.tr_thread(), clock_timestamp()) #> '{0,mayPromise}' = 'true', '4: and then it may be promised');
	perform pg_temp.am_on(false);
	perform pg_temp.base_assert(public.qorpera_thread_agreements(pg_temp.tr_thread(), clock_timestamp()) #> '{0,mayPromise}' = 'false', '4: until an operator turns the mail off again');
	perform pg_temp.am_on();
	perform pg_temp.ag_makes(v_binding, 'b', jsonb_build_object('agreement', 1, 'time', '10:00'));
	perform pg_temp.ag_makes(v_binding, 'c', jsonb_build_object('agreement', 1, 'time', '14:30'));
	v := pg_temp.am_claims();
	perform pg_temp.base_assert(pg_temp.am_to(v) = 'ida39 moved' and v #>> '{0,time}' = '14:30' and v #> '{0,before,time}' <> v #> '{0,time}' and v #>> '{0,language}' = 'en', '5: moved twice, one mail goes, with what they saw and what it is now: ' || v::text);
	perform pg_temp.am_ends(v -> 0);
	perform pg_temp.ag_makes(v_binding, 'd', '{"agreement":1,"cancelled":"Kim has found somebody else."}');
	v := pg_temp.am_claims();
	perform pg_temp.base_assert(pg_temp.am_to(v) = 'ida39 cancelled' and v::text not like '%somebody else%', '5: called off, whoever had taken it hears: ' || v::text);
end $$;
rollback to savepoint am_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts(); v jsonb;
begin
	perform pg_temp.am_on();
	perform pg_temp.ag_makes(v_binding, 'a');
	perform pg_temp.ag_answers(pg_temp.ag_ida(), 'seen');
	perform pg_temp.ag_at('20 hours');
	update public.qorpera_agreement_news set at = clock_timestamp();
	v := pg_temp.am_claims();
	perform pg_temp.base_assert(pg_temp.am_to(v) = 'ida39 reminder', '6: who took it is reminded: ' || v::text);
	update public.qorpera_agreement_news set over = false, next_try_at = clock_timestamp(), at = clock_timestamp() - interval '13 hours';
	perform pg_temp.base_assert(pg_temp.am_claims() = '[]', '6: what is half a day old is not news');
	update public.qorpera_agreement_news set at = clock_timestamp();
	update auth.users set email_confirmed_at = null where id = pg_temp.ag_ida();
	perform pg_temp.base_assert(pg_temp.am_claims() = '[]', '6: nor does one go to an address nobody has confirmed');
end $$;
rollback to savepoint am_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts(); v jsonb;
begin
	perform pg_temp.am_on();
	perform pg_temp.ag_makes(v_binding, 'a');
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.tr_dana(format('select public.qorpera_change_thread(%L, ''{"state":"ended"}'')', (pg_temp.tr_thread()).id));
	update public.qorpera_surface_automations set enabled = false where profile_id = pg_temp.clp_company() and key = 'cofounder-pulse';
	perform pg_temp.ag_answers(pg_temp.ag_ida(), 'cannot');
	perform pg_temp.base_assert(pg_temp.am_to(pg_temp.am_claims()) = 'olga39 untaken', '7: when no agent can write to them, the owners hear that nobody has taken it');
end $$;
rollback to savepoint am_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts();
begin
	perform pg_temp.am_on();
	perform pg_temp.ag_makes(v_binding, 'a', jsonb_build_object('time', null));
	insert into public.qorpera_agreement_news(agreement_id, user_id, opened, occasion) select known.id, pg_temp.ag_olga(), known.opened, 'untaken' from public.qorpera_agreements as known;
	perform pg_temp.base_assert((select public.qorpera_agreement_mail(news, public.qorpera_agreement_starts(known) + interval '14 hours') is not null and public.qorpera_agreement_mail(news, public.qorpera_agreement_starts(known) + interval '16 hours') is null
		from public.qorpera_agreement_news as news join public.qorpera_agreements as known on known.id = news.agreement_id), '7: for a day without a time a mail goes until its evening, and not the day after');
end $$;
rollback to savepoint am_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts(); v jsonb;
begin
	perform pg_temp.am_on();
	update auth.users set email_confirmed_at = null where id = pg_temp.ag_ida();
	perform pg_temp.ag_makes(v_binding, 'a');
	perform pg_temp.ag_answers(pg_temp.ag_ida(), 'seen');
	v := pg_temp.ag_makes(v_binding, 'b', '{"agreement":1}');
	perform pg_temp.base_assert(not pg_temp.am_promises() and v @> '{"mayPromise":false,"says":"Ida has seen it and means to do it, but no mail reminds them. Promise nothing."}', '9: whoever has no confirmed address is reminded by nobody, so it is no promise: ' || v::text);
	perform pg_temp.tr_calls(v_binding, 'qorpera_thread_words', jsonb_build_object('p_heard_to', (pg_temp.tr_thread()).last_seq));
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.ag_rests();
	perform pg_temp.base_assert(pg_temp.ag_woken() and pg_temp.am_last() = 'No mail reaches Ida, who has taken agreement 1, so nobody reminds them and it is only an offer. They have to confirm their address in Qorpera, or somebody else here takes it.', '9: and the thread hears why: ' || coalesce(pg_temp.am_last(), 'nothing'));
	perform pg_temp.base_assert(pg_temp.ag_sees(pg_temp.ag_ida()) @> '{"state":"taken","happened":[{"kind":"unreached","by":"Ida"}]}' and pg_temp.ag_told() = 'Ida unreached' and public.qorpera_thread_agreements(pg_temp.tr_thread(), clock_timestamp()) #>> '{0,lastWord,kind}' = 'seen', '9: Ida keeps it, and is told on the page: ' || pg_temp.ag_told());
	v_binding := pg_temp.tr_starts();
	perform pg_temp.tr_calls(v_binding, 'qorpera_thread_words', jsonb_build_object('p_heard_to', (pg_temp.tr_thread()).last_seq));
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.ag_rests();
	perform pg_temp.base_assert(not pg_temp.ag_woken(), '9: once');
	update auth.users set email_confirmed_at = clock_timestamp() where id = pg_temp.ag_ida();
	perform pg_temp.base_assert(pg_temp.ag_woken() and pg_temp.am_promises() and pg_temp.am_last() = 'Ida has taken agreement 1 and is reminded by mail now, so it may be promised.', '9: confirmed, it may be promised, and the thread hears that as well: ' || pg_temp.am_last());
	update auth.users set email = ' ' where id = pg_temp.ag_ida();
	perform pg_temp.base_assert(not pg_temp.am_promises(), '9: an empty address is none');
end $$;
rollback to savepoint am_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts(); v jsonb;
begin
	perform pg_temp.am_on();
	perform pg_temp.ag_makes(v_binding, 'a');
	perform pg_temp.ag_answers(pg_temp.ag_ida(), 'seen');
	perform pg_temp.base_assert(pg_temp.am_promises(), '10: taken, and reminded');
	perform pg_temp.tr_calls(v_binding, 'qorpera_thread_words', jsonb_build_object('p_heard_to', (pg_temp.tr_thread()).last_seq));
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.ag_rests();
	perform pg_temp.ag_at('20 hours');
	update public.qorpera_agreement_news set at = clock_timestamp();
	v := pg_temp.am_claims() -> 0;
	perform pg_temp.base_assert(pg_temp.am_ends(v, 'busy', true) = 'again', '10: one that is busy is tried again');
	perform pg_temp.base_assert(pg_temp.am_promises(), '10: and has not failed yet');
	update public.qorpera_agreement_news set next_try_at = clock_timestamp();
	v := pg_temp.am_claims() -> 0;
	perform pg_temp.base_assert(pg_temp.am_ends(v, 'No such address') = 'failed', '10: one that is not taken is not tried again');
	perform pg_temp.base_assert(not pg_temp.am_promises(), '10: when one has failed for good it is an offer again: ' || (select jsonb_agg(to_jsonb(news)) from public.qorpera_agreement_news as news)::text);
	perform pg_temp.base_assert(pg_temp.ag_woken() and pg_temp.am_last() like 'No mail reaches Ida, who has taken agreement 1,%', '10: and the thread hears it at once: ' || coalesce(pg_temp.am_last(), 'nothing'));
	perform pg_temp.base_assert((select count(*) = 1 from public.qorpera_agreement_news where refused_to is not null and refused_to !~ '@'), '10: no address is kept for that');
	update auth.users set email = 'ida.new@example.test' where id = pg_temp.ag_ida();
	perform pg_temp.base_assert(pg_temp.am_promises(), '10: another address counts anew');
	update auth.users set email = 'ida39@example.test' where id = pg_temp.ag_ida();
	perform pg_temp.base_assert(not pg_temp.am_promises(), '10: the old one does not');
	insert into public.qorpera_agreement_news(agreement_id, user_id, opened, occasion, over, sent_at) select known.id, pg_temp.ag_ida(), 99, 'moved', true, clock_timestamp() + interval '1 second' from public.qorpera_agreements as known;
	perform pg_temp.base_assert(pg_temp.am_promises(), '10: until a later mail has gone to it after all');
end $$;
rollback to savepoint am_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts(); v_note text;
begin
	perform pg_temp.am_on();
	update auth.users set email_confirmed_at = null where id = pg_temp.ag_ida();
	perform pg_temp.ag_makes(v_binding, 'a');
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.tr_dana(format('select public.qorpera_change_thread(%L, ''{"state":"ended"}'')', (pg_temp.tr_thread()).id));
	update public.qorpera_surface_automations set enabled = true, status = 'idle', next_run_at = clock_timestamp() + interval '20 hours' where profile_id = pg_temp.clp_company() and key = 'cofounder-pulse';
	perform pg_temp.ag_answers(pg_temp.ag_ida(), 'seen');
	perform public.qorpera_agreements_pass(clock_timestamp());
	v_note := public.qorpera_agreements_note(pg_temp.clp_company());
	perform pg_temp.base_assert(v_note like '%Ida has taken it, but no mail reminds them, so do not promise it.%', '11: the check-in does not promise it either: ' || coalesce(v_note, 'nothing'));
end $$;
rollback to savepoint am_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts(); v_name text; v jsonb;
begin
	foreach v_name in array array['dana', 'Rita'] loop
		v := pg_temp.tr_calls(v_binding, 'qorpera_thread_agrees', jsonb_build_object('p_agreement', jsonb_build_object('key', v_name, 'what', 'Look at the kitchen.', 'with', jsonb_build_object('name', v_name), 'said', jsonb_build_array(jsonb_build_object('by', v_name, 'says', 'I will come.')))));
		perform pg_temp.base_assert(v ->> 'refused' = 'not_outside' and v ->> 'says' like '%say in reach%', '12: nobody here is made somebody outside by their name, also one who only reads: ' || v::text);
	end loop;
	v := pg_temp.ag_makes(v_binding, 'a', '{"with":{"name":"Dana","reach":"dana@example.invalid"},"said":[{"by":"Dana","says":"Yes."}]}');
	perform pg_temp.base_assert(v ->> 'agreement' = '1', '12: a customer may be called Dana as well: ' || v::text);
end $$;
rollback to savepoint am_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts(); v_told text;
begin
	perform pg_temp.am_on();
	perform pg_temp.ag_makes(v_binding, 'a');
	perform pg_temp.ag_answers(pg_temp.ag_ida(), 'seen');
	perform public.qorpera_agreements_pass(clock_timestamp());
	perform pg_temp.base_assert(pg_temp.am_promises() and pg_temp.am_said() = 0, '13: a yes that wakes the thread needs no second word');
	perform pg_temp.am_trouble('29 minutes');
	perform public.qorpera_agreements_pass(clock_timestamp());
	perform pg_temp.base_assert(not pg_temp.am_promises() and pg_temp.am_said() = 0, '13: while no mail goes out it is an offer, and a short fault wakes nobody');
	perform pg_temp.am_trouble(null);
	perform public.qorpera_agreements_pass(clock_timestamp());
	perform pg_temp.base_assert(pg_temp.am_promises() and pg_temp.am_said() = 0, '13: nor does its end');
	perform pg_temp.am_trouble('31 minutes');
	perform public.qorpera_agreements_pass(clock_timestamp()); perform public.qorpera_agreements_pass(clock_timestamp());
	v_told := (select notice.subject ->> 'why' from public.qorpera_member_notifications as notice where notice.kind = 'agreement' and notice.user_id = pg_temp.ag_ida() and notice.acknowledged_at is null);
	perform pg_temp.base_assert(pg_temp.am_last() = 'The platform''s mail is not going out, so nobody reminds Ida of agreement 1, and it is only an offer until it does.' and pg_temp.am_said() = 1 and v_told = 'trouble', '13: one that stands is said once, to the thread and to Ida: '
		|| coalesce(pg_temp.am_last(), 'nothing') || pg_temp.am_said() || coalesce(v_told, 'nothing'));
	perform pg_temp.am_trouble(null);
	perform public.qorpera_agreements_pass(clock_timestamp()); perform public.qorpera_agreements_pass(clock_timestamp());
	perform pg_temp.base_assert(pg_temp.am_last() like 'Ida has taken agreement 1 and is reminded by mail now%' and pg_temp.am_said() = 2 and not exists (select 1 from public.qorpera_member_notifications where kind = 'agreement' and user_id = pg_temp.ag_ida() and acknowledged_at is null), '13: and its end as well, once, and the notice is put away');

	perform pg_temp.am_on(false);
	perform public.qorpera_agreements_pass(clock_timestamp() + interval '29 minutes');
	perform pg_temp.base_assert(pg_temp.am_said() = 2, '14: switched off for some minutes wakes nobody');
	perform public.qorpera_agreements_pass(clock_timestamp() + interval '31 minutes'); perform public.qorpera_agreements_pass(clock_timestamp() + interval '32 minutes');
	perform pg_temp.base_assert(pg_temp.am_last() = 'The platform''s mail about agreements has been switched off, so nobody reminds Ida of agreement 1, and it is only an offer.' and pg_temp.am_said() = 3, '14: switched off on purpose is said in other words: ' || pg_temp.am_last() || pg_temp.am_said());
	perform pg_temp.am_on();
	perform public.qorpera_agreements_pass(clock_timestamp());
	perform pg_temp.base_assert(pg_temp.am_last() like 'Ida has taken agreement 1 and is reminded by mail now%' and pg_temp.am_said() = 4, '14: and so is that it is on again');
end $$;
rollback to savepoint am_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts(); v_n integer;
begin
	perform pg_temp.am_on(); perform pg_temp.am_on(false);
	perform pg_temp.ag_makes(v_binding, 'a');
	perform pg_temp.ag_answers(pg_temp.ag_ida(), 'seen');
	perform public.qorpera_agreements_pass(clock_timestamp() + interval '2 hours');
	perform pg_temp.base_assert(pg_temp.am_said() = 0, '15: what was taken while the mail was off was never promised, and nobody hears that it is off');
	perform pg_temp.am_on();
	perform pg_temp.am_trouble('1 minute');
	perform public.qorpera_agreements_pass(clock_timestamp());
	perform pg_temp.am_trouble(null);
	perform public.qorpera_agreements_pass(clock_timestamp());
	perform pg_temp.base_assert(pg_temp.am_promises() and pg_temp.am_last() like 'Ida has taken agreement 1 and is reminded by mail now%', '15: what was taken before the mail worked may be promised from then on, and the thread hears it: ' || coalesce(pg_temp.am_last(), 'nothing'));
	for v_n in 2 .. 12 loop
		perform pg_temp.ag_makes(v_binding, 'n' || v_n, jsonb_build_object('what', 'Visit ' || v_n || '.'));
		perform pg_temp.ag_answers(pg_temp.ag_ida(), 'seen', null, v_n);
	end loop;
	delete from public.qorpera_agreement_events where kind in ('unreached', 'reached');
	perform pg_temp.am_trouble('1 hour');
	perform public.qorpera_agreements_pass(clock_timestamp());
	perform pg_temp.base_assert(pg_temp.am_said() = 10, '16: ten in a pass, and not everybody at once: ' || pg_temp.am_said());
	perform public.qorpera_agreements_pass(clock_timestamp());
	perform pg_temp.base_assert(pg_temp.am_said() = 12, '16: the others in the next: ' || pg_temp.am_said());
end $$;
rollback to savepoint am_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts(); v_role text; v jsonb;
begin
	perform pg_temp.am_on();
	update public.qorpera_platform_mails set trouble = 'no_key', since = clock_timestamp() where mail = 'login';
	perform pg_temp.ag_makes(v_binding, 'a');
	perform pg_temp.ag_answers(pg_temp.ag_ida(), 'seen');
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.base_assert(v #> '{agreements,0,mayPromise}' = 'false' and v -> 'mails' = 'false' and pg_temp.ag_reads() -> 'mails' = 'false', '8: a mail nobody can send lets no agent promise anything: ' || (v -> 'agreements')::text);
	foreach v_role in array array['anon', 'authenticated', 'qorpera_secret_broker'] loop
		perform pg_temp.base_assert(not has_function_privilege(v_role, 'public.qorpera_claim_agreement_mails(integer,uuid)', 'execute') and not has_function_privilege(v_role, 'public.qorpera_finish_agreement_mail(uuid,uuid,text,text,boolean)', 'execute'), '8: ' || v_role || ' takes mails'); end loop;
	perform pg_temp.base_assert(pg_temp.cis_error(format('select pg_temp.cis_member(%L, ''select public.qorpera_claim_agreement_mails(1, gen_random_uuid())'')', pg_temp.cis_dana())) like '42501%', '8: no member takes one');
end $$;
rollback to savepoint am_ready;

rollback;
