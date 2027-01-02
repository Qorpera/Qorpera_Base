-- @fixture 1548_two_letters_to_one_person.test.sql until "savepoint lp_ready;"
do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_review public.qorpera_action_reviews; v_last bigint; v_mail uuid; v jsonb;
begin
	v_review := pg_temp.lp_reviews(v_binding, 'y1', pg_temp.lp_request('new@example.com', null, '{"cc":["cy@example.com"]}'));
	perform pg_temp.tr_over(v_binding); perform pg_temp.tr_pass();
	perform pg_temp.tl_pressed(null, extensions.gen_random_uuid(), 'cy@example.com', 'Your lamp');
	v_last := pg_temp.tr_last();
	perform public.qorpera_thread_questions_pass(clock_timestamp()); perform public.qorpera_thread_questions_pass(clock_timestamp());
	select jsonb_agg((entry.value -> 'letter') - 'others' || jsonb_build_object('from', entry.value #> '{from,kind}', 'says', left(entry.value ->> 'says', 17))) into v from jsonb_array_elements(pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_thread(%L)', (pg_temp.tr_thread()).id)) -> 'entries') as entry(value)
	where (entry.value ->> 'seq')::bigint > v_last;
	perform pg_temp.base_assert(v = jsonb_build_array(jsonb_build_object('kind', 'others', 'letterId', v_review.id, 'to', '["new@example.com"]'::jsonb, 'subject', 'A time for your bike', 'word', null, 'from', 'platform', 'says', 'While your letter')),
		'1: what a thread hears while its letter waits is about that letter, and says so once: ' || coalesce(v::text, 'nothing'));
	select entry.letter -> 'others' into v from public.qorpera_thread_entries as entry where entry.thread_id = (pg_temp.tr_thread()).id and entry.seq = v_last + 1;
	perform pg_temp.tl_is('1: and which letter of somebody else it is about', (v #- '{0,at}')::text, '[{"by": "Co-Founder", "to": "cy@example.com", "state": "on_its_way", "subject": "Your lamp", "byUserId": null}]');
	perform pg_temp.base_assert((v #>> '{0,at}')::timestamptz between clock_timestamp() - interval '2 hours' and clock_timestamp() + interval '1 minute', '1: and when: ' || v::text);
	perform pg_temp.base_assert(not has_function_privilege('authenticated', 'public.qorpera_thread_letter_others_signed(uuid, bigint, public.qorpera_action_reviews, jsonb)', 'execute')
		and not has_function_privilege('service_role', 'public.qorpera_thread_letter_others_signed(uuid, bigint, public.qorpera_action_reviews, jsonb)', 'execute'), '1: nobody signs a line by hand');
	v_mail := pg_temp.tl_pressed(null, extensions.gen_random_uuid(), 'new@example.com', 'Your saddle');
	update public.qorpera_company_mail_outbox set run_id = null, call_id = null, staff_agent_id = null, member_user_id = pg_temp.cis_dana(), member_send_id = extensions.gen_random_uuid(), created_at = clock_timestamp() where id = v_mail;
	perform public.qorpera_thread_questions_pass(clock_timestamp());
	select entry.letter -> 'others' into v from public.qorpera_thread_entries as entry where entry.thread_id = (pg_temp.tr_thread()).id and entry.letter ->> 'kind' = 'others' order by entry.seq desc limit 1;
	perform pg_temp.tl_is('3: a member who wrote it is known as that member', concat_ws(' ', jsonb_array_length(v), v #>> '{0,subject}', v #>> '{0,to}', v #>> '{0,byUserId}', v #>> '{0,by}' = public.qorpera_company_member_name(pg_temp.clp_company(), pg_temp.cis_dana())), '1 Your saddle new@example.com ' || pg_temp.cis_dana() || ' t');
	perform pg_temp.base_assert(not has_function_privilege('authenticated', 'public.qorpera_letters_to(uuid, text, timestamptz, boolean)', 'execute') and not has_function_privilege('service_role', 'public.qorpera_letters_to(uuid, text, timestamptz, boolean)', 'execute'), '3: and nobody reads the letters by hand');
	begin
		update public.qorpera_thread_entries set letter = '{"kind":"something"}' where thread_id = (pg_temp.tr_thread()).id and seq = (v_last + 1); raise exception 'undone' using errcode = 'LO000';
	exception when check_violation then null; end;
	perform pg_temp.tl_is('2: the other kinds are as they were', (select count(*)::text from pg_constraint as known where known.conrelid = 'public.qorpera_thread_entries'::regclass and pg_get_constraintdef(known.oid) like '%''fell''%' and pg_get_constraintdef(known.oid) like '%''others''%'), '1');
end $$;
rollback;
