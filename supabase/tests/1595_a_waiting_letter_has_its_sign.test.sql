-- @fixture 1548_two_letters_to_one_person.test.sql until "savepoint lp_ready;"
do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_review public.qorpera_action_reviews; v_last bigint; v jsonb;
begin
	v_review := pg_temp.lp_reviews(v_binding, 'y1', pg_temp.lp_request('new@example.com', null, '{"cc":["cy@example.com"]}'));
	perform pg_temp.tr_over(v_binding); perform pg_temp.tr_pass();
	perform pg_temp.tl_pressed(null, extensions.gen_random_uuid(), 'cy@example.com', 'Your lamp');
	v_last := pg_temp.tr_last();
	perform public.qorpera_thread_questions_pass(clock_timestamp()); perform public.qorpera_thread_questions_pass(clock_timestamp());
	select jsonb_agg(entry.value -> 'letter' || jsonb_build_object('from', entry.value #> '{from,kind}', 'says', left(entry.value ->> 'says', 17))) into v from jsonb_array_elements(pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_thread(%L)', (pg_temp.tr_thread()).id)) -> 'entries') as entry(value)
	where (entry.value ->> 'seq')::bigint > v_last;
	perform pg_temp.base_assert(v = jsonb_build_array(jsonb_build_object('kind', 'others', 'letterId', v_review.id, 'to', '["new@example.com"]'::jsonb, 'subject', 'A time for your bike', 'word', null, 'from', 'platform', 'says', 'While your letter')),
		'1: what a thread hears while its letter waits is about that letter, and says so once: ' || coalesce(v::text, 'nothing'));
	begin
		update public.qorpera_thread_entries set letter = '{"kind":"something"}' where thread_id = (pg_temp.tr_thread()).id and seq = (v_last + 1); raise exception 'undone' using errcode = 'LO000';
	exception when check_violation then null; end;
	perform pg_temp.tl_is('2: the other kinds are as they were', (select count(*)::text from pg_constraint as known where known.conrelid = 'public.qorpera_thread_entries'::regclass and pg_get_constraintdef(known.oid) like '%''fell''%' and pg_get_constraintdef(known.oid) like '%''others''%'), '1');
end $$;
rollback;
