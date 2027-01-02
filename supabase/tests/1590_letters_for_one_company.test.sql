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
create function pg_temp.lc_fault(p_trouble text) returns void language plpgsql as $$
begin
	update public.qorpera_platform_mails set trouble = p_trouble, since = case when p_trouble is not null then clock_timestamp() end where mail = 'login';
	if not found then insert into public.qorpera_platform_mails(mail, trouble, since) values ('login', p_trouble, case when p_trouble is not null then clock_timestamp() end); end if;
	perform pg_temp.qc_mail_on(p_trouble is null);
end $$;

create function pg_temp.lc_other(p_call jsonb) returns text language plpgsql as $$
begin
	perform pg_temp.base_claims('service_role');
	return public.qorpera_send_agent_mail(current_setting('qorpera_test.lc_other')::jsonb, 'o1', p_call) ->> 'schema';
exception when others then return sqlerrm;
end $$;
select set_config('qorpera_test.lc_other', pg_temp.cwf_post(pg_temp.cwf_alice(), 'Answer them')::text, false);

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_review uuid; v_later uuid; v_at timestamptz;
	v_off constant text := 'Not sent. Letters are off in this company, so none goes out.'; v_now constant text := 'Not sent. Nobody here is told of an agreement by mail at the moment, so no letter goes out.';
begin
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
	perform pg_temp.tl_is('2: a letter goes', coalesce(pg_temp.qc_sends(v_binding, 'b1', pg_temp.qc_call('ann@example.com')) ->> 'error', 'sent'), 'sent');

	perform pg_temp.lc_fault('not_taken');
	perform pg_temp.tl_is('3: a fault of the mail changes nothing of what a round hears', pg_temp.lc_turn(v_binding), 'true ann@example.com Yes please');
	perform pg_temp.tl_is('3: but holds a letter back', pg_temp.qc_sends(v_binding, 'c1', pg_temp.qc_call('ann@example.com', 'The next')) ->> 'error', v_now);
	perform pg_temp.tl_is('3: and a yes', pg_temp.qc_answers(v_review, 'allow_once'), '55000 ' || v_now);
	perform pg_temp.lc_fault(null);
	perform pg_temp.tl_is('3: afterwards the same yes sends it', pg_temp.qc_answers(v_review, 'allow_once') || ' ' || pg_temp.qc_mails('new@example.com'), 'ok 1');

	perform pg_temp.qc_mail_on(false);
	perform pg_temp.tl_is('4: where an operator has switched the mail off, letters are off', pg_temp.lc_turn(v_binding), 'false null null');
	update public.qorpera_platform_mails set trouble = 'no_key', since = clock_timestamp() where mail = 'invitation';
	perform pg_temp.tl_is('4: also when another mail has a fault', pg_temp.lc_turn(v_binding), 'false null null');
	update public.qorpera_platform_mails set trouble = null, since = null where mail = 'invitation';
	perform pg_temp.qc_mail_on(true);
	perform pg_temp.tl_is('4: and on with it', pg_temp.lc_turn(v_binding), 'true ann@example.com Yes please');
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
