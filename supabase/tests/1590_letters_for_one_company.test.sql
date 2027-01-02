-- @fixture 1549_a_threads_question_gets_its_card.test.sql until "savepoint qc_ready;"
create function pg_temp.lc_turn(p_binding jsonb) returns text language sql as $$
	select (turn.v ->> 'mails') || ' ' || coalesce(turn.v #>> '{letters,0,from}', 'null') || ' ' || coalesce(turn.v #>> '{letters,0,subject}', 'null') from (select pg_temp.tr_calls(p_binding, 'qorpera_thread_turn') as v) as turn
$$;
create function pg_temp.lc_switch(p_on boolean) returns text language plpgsql as $$
begin
	perform pg_temp.base_claims('service_role');
	return case when public.qorpera_switch_thread_letters(pg_temp.clp_company(), p_on) is null then 'off' else 'on' end;
exception when others then return sqlstate || ' ' || sqlerrm;
end $$;
-- WHY: the operator's own switch comes with 20261001531000. Where it is not there yet, the test brings it.
do $$ begin
	if not exists (select 1 from pg_attribute where attrelid = 'public.qorpera_login_mail_settings'::regclass and attname = 'agreements' and not attisdropped) then
		alter table public.qorpera_login_mail_settings add column agreements boolean not null default false; end if;
end $$;
create function pg_temp.lc_mail(p_operator boolean, p_trouble text default null) returns void language plpgsql as $$
begin
	update public.qorpera_login_mail_settings set agreements = p_operator;
	update public.qorpera_platform_mails set trouble = p_trouble, since = case when p_trouble is not null then clock_timestamp() end where mail = 'login';
	perform pg_temp.qc_mail_on(p_operator and p_trouble is null);
end $$;
create function pg_temp.lc_state(p_subject text) returns text language plpgsql as $$
begin
	return (select mail.status || case when mail.last_error is not null then ': ' || mail.last_error else '' end from public.qorpera_company_mail_outbox as mail where mail.subject = p_subject);
end $$;
create function pg_temp.lc_set(p_subject text, p_status text, p_attempts integer, p_lease interval default null) returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	update public.qorpera_company_mail_outbox set status = p_status, attempt_count = p_attempts, next_attempt_at = clock_timestamp() - interval '1 second', lease_id = case when p_lease is not null then extensions.gen_random_uuid() end, lease_expires_at = clock_timestamp() + p_lease where subject = p_subject;
	set local session_replication_role = origin;
end $$;

create function pg_temp.lc_other(p_call jsonb) returns text language plpgsql as $$
begin
	perform pg_temp.base_claims('service_role');
	return public.qorpera_send_agent_mail(current_setting('qorpera_test.lc_other')::jsonb, 'o1', p_call) ->> 'schema';
exception when others then return sqlerrm;
end $$;
select set_config('qorpera_test.lc_other', pg_temp.cwf_post(pg_temp.cwf_alice(), 'Answer them')::text, false);

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_review uuid; v_last bigint; v_subject text; v_at timestamptz;
	v_off constant text := 'Not sent. Letters are off in this company, so none goes out.'; v_now constant text := 'Not sent. Nobody here is told of an agreement by mail at the moment, so no letter goes out.';
begin
	perform pg_temp.lc_mail(true);
	perform pg_temp.lc_switch(false);
	perform pg_temp.tl_answered('ann@example.com');
	perform pg_temp.tl_is('1: where letters are off, a round may write none and hears no names', pg_temp.lc_turn(v_binding), 'false null null');
	perform pg_temp.tl_is('1: and none is sent', pg_temp.qc_sends(v_binding, 'a1', pg_temp.qc_call('ann@example.com')) ->> 'error', v_off);
	perform pg_temp.tl_is('1: an agent that is no thread sends as before', pg_temp.lc_other(pg_temp.qc_call('ann@example.com', 'From another')), 'qorpera.agent-mail/v1');
	v_review := (pg_temp.qc_asks(v_binding, 'a2', pg_temp.qc_call('new@example.com'))).id;
	perform pg_temp.tl_is('1: nor by a yes', pg_temp.qc_answers(v_review, 'allow_once'), '55000 ' || v_off);

	perform pg_temp.qc_mail_on(false);
	perform pg_temp.tl_is('2: they are not switched on while nobody is told by mail', pg_temp.lc_switch(true), '55000 Letters stay off. Nobody is told of an agreement by mail at the moment, and without that no letter goes out');
	perform pg_temp.qc_mail_on(true);
	perform pg_temp.tl_is('2: then they are', pg_temp.lc_switch(true), 'on');
	select company.letters_from into v_at from public.qorpera_fill_places_companies as company where company.profile_id = pg_temp.clp_company();
	perform pg_temp.tl_is('2: twice', pg_temp.lc_switch(true), 'on');
	perform pg_temp.tl_is('2: is once', (select (company.letters_from = v_at)::text from public.qorpera_fill_places_companies as company where company.profile_id = pg_temp.clp_company()), 'true');
	perform pg_temp.tl_is('2: for this company alone', public.qorpera_thread_letters_on(pg_temp.clp_company())::text || ' ' || public.qorpera_thread_letters_on(extensions.gen_random_uuid())::text, 'true false');
	perform pg_temp.tl_is('2: a round may write and hears who wrote', pg_temp.lc_turn(v_binding), 'true ann@example.com Yes please');
	perform pg_temp.tl_answered('cy@example.com');
	perform pg_temp.tl_is('2: a letter goes', pg_temp.qc_sends(v_binding, 'b1', pg_temp.qc_call('cy@example.com', 'To Cy')) ->> 'schema', 'qorpera.agent-mail/v1');

	perform pg_temp.lc_mail(true, 'not_taken');
	perform pg_temp.tl_is('3: a fault of the mail changes nothing of what a round hears', pg_temp.lc_turn(v_binding), 'true cy@example.com Yes please');
	perform pg_temp.tl_is('3: but holds a letter back', pg_temp.qc_sends(v_binding, 'c1', pg_temp.qc_call('ann@example.com', 'The next')) ->> 'error', v_now);
	perform pg_temp.tl_is('3: and a yes', pg_temp.qc_answers(v_review, 'allow_once'), '55000 ' || v_now);
	perform pg_temp.lc_mail(true);
	perform pg_temp.tl_is('3: afterwards the same yes sends it', pg_temp.qc_answers(v_review, 'allow_once') || ' ' || pg_temp.qc_mails('new@example.com'), 'ok 1');

	perform pg_temp.lc_mail(false);
	perform pg_temp.tl_is('4: where an operator has switched the mail off, letters are off', pg_temp.lc_turn(v_binding), 'false null null');
	perform pg_temp.lc_mail(false, 'not_taken');
	perform pg_temp.tl_is('4: and a fault of it switches nothing on', pg_temp.lc_turn(v_binding), 'false null null');
	perform pg_temp.lc_mail(true);
	perform pg_temp.tl_is('4: and on with it', pg_temp.lc_turn(v_binding), 'true cy@example.com Yes please');

	set local session_replication_role = replica;
	update public.qorpera_company_mail_outbox set status = 'sent' where status = 'pending';
	set local session_replication_role = origin;
	foreach v_subject in array array['Not tried', 'Tried once', 'Being tried'] loop
		perform pg_temp.tl_answered(md5(v_subject) || '@example.com');
		perform pg_temp.tl_is('7: a letter that has not left: ' || v_subject, pg_temp.qc_sends(v_binding, 'g' || md5(v_subject), pg_temp.qc_call(md5(v_subject) || '@example.com', v_subject)) ->> 'schema', 'qorpera.agent-mail/v1');
	end loop;
	perform pg_temp.lc_set('Tried once', 'retrying', 2);
	perform pg_temp.lc_set('Being tried', 'delivering', 1, '4 minutes');
	v_review := (pg_temp.qc_asks(v_binding, 'g5', pg_temp.qc_call('bea@example.com', 'Of a thread'))).id;
	perform pg_temp.tr_dana(format('select public.qorpera_send_letter_corrected(%L, %L, %L, %L)', v_review, extensions.gen_random_uuid(), 'Of a member', 'Hello from Dana.'));
	perform pg_temp.base_claims('service_role');
	perform pg_temp.lc_set('From another', 'pending', 0);
	select max(entry.seq) into v_last from public.qorpera_thread_entries as entry where entry.thread_id = (pg_temp.tr_thread()).id;
	perform pg_temp.tl_is('7: off', pg_temp.lc_switch(false), 'off');
	perform pg_temp.tl_is('7: one that waited is taken back', pg_temp.lc_state('Not tried'), 'cancelled: Letters were switched off');
	perform pg_temp.tl_is('7: one that was tried too, and says so', pg_temp.lc_state('Tried once'), 'cancelled: Letters were switched off; an earlier attempt may have gone out');
	perform pg_temp.tl_is('7: one that is being tried is let finish', pg_temp.lc_state('Being tried'), 'delivering');
	perform pg_temp.tl_is('7: what a member or another agent sends stays', pg_temp.lc_state('Of a member') || ' ' || pg_temp.lc_state('From another'), 'pending pending');
	perform pg_temp.tl_is('7: the thread hears of each', (select string_agg(entry.says, ' // ' order by entry.seq) from public.qorpera_thread_entries as entry where entry.thread_id = (pg_temp.tr_thread()).id and entry.seq > v_last),
		'Letters are off in this company now. Your letter "Not tried" to ' || md5('Not tried') || '@example.com was taken back and has not gone out. // Letters are off in this company now. Your letter "Tried once" to ' || md5('Tried once') || '@example.com had been tried before, and nobody knows whether it arrived. It is not tried again.');
	perform pg_temp.lw_as(pg_temp.cis_dana());
	perform pg_temp.tl_is('7: and the page shows it', (select string_agg((letter.value ->> 'subject') || ' ' || (letter.value ->> 'state') || ' ' || (letter.value ->> 'takenBack') || ' ' || (letter.value ->> 'maybeSent'), ', ' order by letter.value ->> 'subject')
		from jsonb_array_elements(pg_temp.lw_letters() -> 'letters') as letter(value) where letter.value ->> 'subject' in ('Not tried', 'Tried once', 'Of a member')), 'Not tried failed true false, Of a member sending false false, Tried once failed true true');
	perform pg_temp.base_claims('service_role');
	perform pg_temp.lc_set('Being tried', 'retrying', 1);
	perform public.qorpera_claim_company_mail(20, extensions.gen_random_uuid());
	perform pg_temp.tl_is('7: the sender passes by one that comes back, and takes the others', pg_temp.lc_state('Being tried') || ' ' || pg_temp.lc_state('Of a member') || ' ' || pg_temp.lc_state('From another'), 'retrying delivering delivering');
	perform public.qorpera_thread_questions_pass(clock_timestamp());
	perform pg_temp.tl_is('7: and within a minute it is taken back', pg_temp.lc_state('Being tried'), 'cancelled: Letters were switched off; an earlier attempt may have gone out');
	perform pg_temp.lc_switch(true);
	perform pg_temp.tl_is('7: switched on again, none of them goes', pg_temp.lc_state('Not tried'), 'cancelled: Letters were switched off');

	perform pg_temp.tl_is('5: switched off for the company', pg_temp.lc_switch(false) || ' ' || pg_temp.lc_turn(v_binding), 'off false null null');
	perform pg_temp.lc_switch(true);
	update public.qorpera_fill_places_companies set threads_from = null where profile_id = pg_temp.clp_company();
	perform pg_temp.tl_is('5: without threads there are none', public.qorpera_thread_letters_on(pg_temp.clp_company())::text || ' ' || pg_temp.lc_switch(true), 'false 55000 Threads are not on in this company');
	perform set_config('qorpera.threads_looked_at', pg_temp.clp_company()::text, true);
	update public.qorpera_fill_places_companies set threads_from = clock_timestamp() where profile_id = pg_temp.clp_company();
	perform set_config('qorpera.threads_looked_at', '', true);
	perform pg_temp.tl_is('5: and threads that are switched on anew begin without', public.qorpera_thread_letters_on(pg_temp.clp_company())::text, 'false');
	perform pg_temp.tl_is('6: nobody but an operator switches them', (select string_agg(asked.role, ' ') from unnest(array['anon', 'authenticated', 'service_role']) as asked(role) where has_function_privilege(asked.role, 'public.qorpera_switch_thread_letters(uuid,boolean)', 'execute')), null);
end $$;
