-- @fixture 1549_a_threads_question_gets_its_card.test.sql until "savepoint qc_ready;"
create function pg_temp.ls_after(p_after bigint) returns text language sql as $$
	select coalesce(string_agg(concat_ws(' ', entry.value #>> '{letter,kind}', (select string_agg(one.value #>> '{}', ',') from jsonb_array_elements(entry.value #> '{letter,to}') as one(value)), '"' || (entry.value #>> '{letter,subject}') || '"', '(' || (entry.value #>> '{letter,word}') || ')',
			case when entry.value -> 'letter' = 'null' then 'no sign' end), ' // ' order by (entry.value ->> 'seq')::bigint), 'nothing')
	from jsonb_array_elements(pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_thread(%L)', (pg_temp.tr_thread()).id)) -> 'entries') as entry(value)
	where (entry.value ->> 'seq')::bigint > p_after and entry.value ->> 'kind' = 'said' and (entry.value #>> '{from,kind}' = 'member' or entry.value ->> 'says' ~ 'letter')
$$;
create function pg_temp.ls_id(p_after bigint) returns uuid language sql as $$ select (entry.letter ->> 'letterId')::uuid from public.qorpera_thread_entries as entry where entry.thread_id = (pg_temp.tr_thread()).id and entry.seq > p_after and entry.letter is not null order by entry.seq desc limit 1 $$;
create function pg_temp.ls_mail(p_to text) returns uuid language sql as $$ select mail.id from public.qorpera_company_mail_outbox as mail where p_to = any (mail.recipients_to) order by mail.created_at desc limit 1 $$;
create function pg_temp.ls_corrects(p_review uuid) returns uuid language plpgsql as $$
begin
	perform pg_temp.lw_as(pg_temp.cis_dana());
	return (pg_temp.tr_dana(format('select public.qorpera_send_letter_corrected(%L, %L, ''Your bike'', ''We come on Thursday.'')', p_review, extensions.gen_random_uuid())) ->> 'mailId')::uuid;
end $$;
create function pg_temp.ls_presses(p_mail uuid, p_again boolean) returns text language sql as $$ select pg_temp.cis_error(format('select pg_temp.tr_dana(%L)', format('select public.qorpera_answer_failed_letter(%L, %L, %L, true)', p_mail, extensions.gen_random_uuid(), p_again))) $$;
savepoint ls_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_yes public.qorpera_action_reviews; v_no public.qorpera_action_reviews; v_silent public.qorpera_action_reviews; v_other public.qorpera_action_reviews; v_held public.qorpera_action_reviews; v_last bigint;
begin
	v_yes := pg_temp.qc_asks(v_binding, 'y1', pg_temp.qc_call('new@example.com')); v_no := pg_temp.qc_asks(v_binding, 'n1', pg_temp.qc_call('no@example.com', 'One')); v_silent := pg_temp.qc_asks(v_binding, 'n2', pg_temp.qc_call('quiet@example.com', 'Two'));
	v_held := pg_temp.qc_asks(v_binding, 'y2', pg_temp.qc_call('files@example.com') || '{"attachments":["Offers/bike.pdf"]}'); v_other := pg_temp.qc_other(v_binding, 'o1', '{"action":"archive"}');
	perform pg_temp.tr_over(v_binding); v_last := pg_temp.tr_last();
	perform pg_temp.tl_is('1: a yes', pg_temp.qc_answers(v_yes.id, 'allow_once') || ' ' || pg_temp.ls_after(v_last), 'ok yes new@example.com "A time for your bike"');
	perform pg_temp.tl_is('1: names the letter as it went out, as the page of letters does', (pg_temp.ls_id(v_last) = pg_temp.ls_mail('new@example.com'))::text, 'true');
	v_last := pg_temp.tr_last();
	perform pg_temp.tl_is('2: a no, with what the member wrote and nothing else', pg_temp.qc_answers(v_no.id, 'deny', null, null, E'  We have called them.\nTwice. ') || ' ' || pg_temp.ls_after(v_last), E'ok no no@example.com "One" (We have called them.\nTwice.)');
	perform pg_temp.tl_is('2: names the card', (pg_temp.ls_id(v_last) = v_no.id)::text, 'true');
	v_last := pg_temp.tr_last();
	perform pg_temp.tl_is('2: a no without a word has none', pg_temp.qc_answers(v_silent.id, 'deny', null, null, '  ') || ' ' || pg_temp.ls_after(v_last), 'ok no quiet@example.com "Two"');
	v_last := pg_temp.tr_last();
	perform pg_temp.tl_is('3: a yes to a letter that the agent sends itself', pg_temp.qc_answers(v_held.id, 'allow_once') || ' ' || pg_temp.ls_after(v_last) || ' ' || (pg_temp.ls_id(v_last) = v_held.id), 'ok yes files@example.com "A time for your bike" true');
	v_last := pg_temp.tr_last();
	perform pg_temp.tl_is('3: what is no letter gets no sign of one', pg_temp.qc_answers(v_other.id, 'deny', null, null, 'Not yet.') || ' ' || pg_temp.ls_after(v_last), 'ok no sign');
	v_last := pg_temp.tr_last();
	perform pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, %L)', (pg_temp.tr_thread()).id, extensions.gen_random_uuid(), 'Yes to your letter to all@example.com, "Hello". It is on its way.'));
	perform pg_temp.tl_is('3: nor does a member who writes the same words', pg_temp.ls_after(v_last), 'no sign');
	perform pg_temp.qc_given(v_held.id, interval '7 days 1 hour'); v_last := pg_temp.tr_last(); perform public.qorpera_thread_questions_pass(clock_timestamp());
	perform pg_temp.tl_is('4: a yes that was never used', pg_temp.ls_after(v_last), 'lapsed files@example.com "A time for your bike"');
end $$;
rollback to savepoint ls_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_own public.qorpera_action_reviews; v_mail uuid; v_last bigint; v_again uuid;
begin
	v_own := pg_temp.qc_asks(v_binding, 'c1', pg_temp.qc_call('own@example.com', 'Two')); perform pg_temp.tr_over(v_binding); v_last := pg_temp.tr_last();
	v_mail := pg_temp.ls_corrects(v_own.id);
	perform pg_temp.tl_is('5: a letter the member changed, as it went out', pg_temp.ls_after(v_last) || ' ' || (pg_temp.ls_id(v_last) = v_mail), 'corrected own@example.com "Your bike" true');
	update public.qorpera_company_mail_outbox set status = 'failed', attempt_count = 1, settled_at = clock_timestamp(), last_error = 'Invalid `to` field (422/validation_error)' where id = v_mail;
	v_last := pg_temp.tr_last(); perform public.qorpera_letters_pass(clock_timestamp());
	perform pg_temp.tl_is('6: one that did not go out', pg_temp.ls_after(v_last) || ' ' || (pg_temp.ls_id(v_last) = v_mail), 'failed own@example.com "Your bike" true');
	v_last := pg_temp.tr_last();
	perform pg_temp.tl_is('7: sent once more, as the new letter it is', pg_temp.ls_presses(v_mail, true) || ' ' || pg_temp.ls_after(v_last), 'ok again own@example.com "Your bike"');
	v_again := pg_temp.ls_id(v_last); perform pg_temp.base_assert(v_again <> v_mail and v_again = pg_temp.ls_mail('own@example.com'), '7: which has a number of its own');
	update public.qorpera_company_mail_outbox set status = 'failed', attempt_count = 8, settled_at = clock_timestamp(), last_error = 'The request timed out' where id = v_again;
	v_last := pg_temp.tr_last(); perform public.qorpera_letters_pass(clock_timestamp());
	perform pg_temp.tl_is('8: one that may have arrived', pg_temp.ls_after(v_last), 'unsure own@example.com "Your bike"');
	v_last := pg_temp.tr_last();
	perform pg_temp.tl_is('9: left as it is', pg_temp.ls_presses(v_again, false) || ' ' || pg_temp.ls_after(v_last) || ' ' || (pg_temp.ls_id(v_last) = v_again), 'ok left own@example.com "Your bike" true');
end $$;
rollback to savepoint ls_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_hers integer; v_letter public.qorpera_action_reviews; v_last bigint;
begin
	v_hers := pg_temp.qc_agrees(v_binding, 'a', '{"name":"Ann","reach":"ann@example.com"}'); perform pg_temp.qc_takes(v_hers, 'seen');
	v_letter := pg_temp.qc_asks(v_binding, 'p1', pg_temp.qc_call('ann@example.com')); perform pg_temp.tr_over(v_binding); perform pg_temp.qc_takes(v_hers, 'cannot');
	v_last := pg_temp.tr_last(); perform public.qorpera_thread_questions_pass(clock_timestamp());
	perform pg_temp.tl_is('10: one whose promise fell', pg_temp.ls_after(v_last) || ' ' || (pg_temp.ls_id(v_last) = v_letter.id), 'fell ann@example.com "A time for your bike" true');
end $$;
rollback to savepoint ls_ready;

do $$
declare v_call text;
begin
	foreach v_call in array array['qorpera_thread_letter_signed(uuid,bigint,public.qorpera_action_reviews,text,text,uuid)', 'qorpera_letter_tells(public.qorpera_action_reviews,uuid,text,boolean,text,uuid)'] loop
		perform pg_temp.base_assert(not has_function_privilege('authenticated', 'public.' || v_call, 'execute') and not has_function_privilege('service_role', 'public.' || v_call, 'execute') and not has_function_privilege('anon', 'public.' || v_call, 'execute'), '11: nobody signs from outside: ' || v_call);
	end loop;
end $$;
rollback;
