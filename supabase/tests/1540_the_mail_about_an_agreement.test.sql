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
update auth.users set email_confirmed_at = clock_timestamp() where id in (pg_temp.ag_ida(), pg_temp.ag_olga(), pg_temp.cis_dana());
insert into public.qorpera_member_app_languages(user_id, language) values (pg_temp.ag_olga(), 'da');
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
