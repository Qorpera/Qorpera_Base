-- @fixture 1516_agent_threads.test.sql until "savepoint tr_ready;"
create function pg_temp.wl_asks(p_says text, p_thing text default 'shop') returns bigint language plpgsql as $$
begin
	perform pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, %L, null, %L)', (pg_temp.tr_thread()).id, extensions.gen_random_uuid(), p_says, (pg_temp.tr_hand_in(p_thing)).id));
	return (pg_temp.tr_thread()).last_seq;
end $$;
create function pg_temp.wl_hands(p_binding jsonb, p_head text, p_says text, p_wishes jsonb, p_key text default null) returns jsonb language sql as $$
	select pg_temp.tr_calls(p_binding, 'qorpera_thread_hands_in', jsonb_build_object('p_hand_in', jsonb_strip_nulls(jsonb_build_object('key', coalesce(p_key, 'k' || p_head), 'thing', 'shop', 'headSha', repeat(p_head, 40), 'title', 'Work ' || p_head,
		'summary', 'What was done.', 'says', p_says, 'shownWhen', 'Open it and look.', 'wishes', p_wishes))))
$$;
create function pg_temp.wl_asked() returns jsonb language sql as $$
	select public.qorpera_to_prove_turn(pg_temp.st_stranger((pg_temp.tr_hand_in('shop')).session_id)) -> 'wishes'
$$;
create function pg_temp.wl_tries(p_status text, p_saw text, p_wishes jsonb) returns text language plpgsql as $$
declare v_stranger uuid := (pg_temp.st_stranger((pg_temp.tr_hand_in('shop')).session_id)).id; v_turn jsonb; v text;
begin
	update public.qorpera_threads set rests_until = clock_timestamp() + interval '1 day', due = null, due_at = null, due_binding = null;
	v_turn := pg_temp.cis_turn(v_stranger);
	v := pg_temp.cis_error(format('select pg_temp.cis_service(%L)', format('select public.qorpera_native_surface_report_progress(%L, %L, %L, null, null, %L)', pg_temp.clp_company(), v_stranger, v_turn ->> 'surfaceLease',
		jsonb_strip_nulls(jsonb_build_object('status', p_status, 'summary', p_saw, 'wishes', p_wishes)))));
	if v <> 'ok' then
		perform pg_temp.cis_service(format('select public.qorpera_native_surface_report_progress(%L, %L, %L, null, null, %L)', pg_temp.clp_company(), v_stranger, v_turn ->> 'surfaceLease', jsonb_build_object('status', p_status, 'summary', p_saw)));
	end if;
	perform pg_temp.cis_done(v_turn, '1');
	update public.qorpera_threads set rests_until = null;
	perform pg_temp.tr_committed();
	return v;
end $$;
create function pg_temp.wl_page() returns jsonb language sql as $$
	select (select hand_in.value -> 'wishes' from jsonb_array_elements(pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_thread(%L)', (pg_temp.tr_thread()).id)) -> 'handIns') as hand_in(value)
		where hand_in.value ->> 'handInId' = (pg_temp.tr_hand_in('shop')).id::text)
$$;
do $$ begin perform pg_temp.tr_two_wait(); end $$;
savepoint wl_ready;

do $$
declare v_wish bigint := pg_temp.wl_asks('The button must be green.'); v_binding jsonb := pg_temp.tr_starts(); v jsonb; v_hand_in public.qorpera_thread_hand_ins;
begin
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn') -> 'wishes';
	perform pg_temp.base_assert(v @> jsonb_build_array(jsonb_build_object('wish', v_wish, 'thing', 'shop', 'by', 'Dana', 'says', 'The button must be green.', 'done', null, 'did', null, 'met', null, 'saw', null)) and jsonb_array_length(v) = 1,
		'1: the turn tells what a person asked for on the card: ' || v::text);
	v := pg_temp.wl_hands(v_binding, '5', 'The website shows a button.', '[]', 'none');
	perform pg_temp.base_assert(v ->> 'refused' = 'wishes_open' and v ->> 'says' like format('%%%s, Dana: "The button must be green."%%', v_wish) and (pg_temp.tr_hand_in('shop')).state = 'waiting', '1: a hand-in that says nothing of it is not taken: ' || v::text);
	v := pg_temp.wl_hands(v_binding, '5', 'The website shows a button.', jsonb_build_array(jsonb_build_object('wish', v_wish, 'done', true, 'did', 'The button for booking is green now.')));
	perform pg_temp.base_assert(v ->> 'handInId' is not null, '1: one that does is: ' || v::text);
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.base_assert(pg_temp.wl_asked() = jsonb_build_array(jsonb_build_object('wish', v_wish, 'by', 'Dana', 'says', 'The button must be green.')), '2: the stranger gets the wish word for word, and nothing of what the thread says it did: ' || pg_temp.wl_asked()::text);

	perform pg_temp.base_assert(pg_temp.wl_tries('passed', 'There is a button.', jsonb_build_array(jsonb_build_object('wish', v_wish, 'met', 'not_met', 'saw', 'I see one button, and it is blue.'))) = 'ok', '3: it answers the wish by itself');
	v_hand_in := pg_temp.tr_hand_in('shop');
	perform pg_temp.base_assert(v_hand_in.state = 'sent_back' and v_hand_in.last_word like '%Dana asked for: "The button must be green." It is not so: I see one button, and it is blue.%' and v_hand_in.wishes #>> '{0,met}' = 'not_met'
		and v_hand_in.wishes #>> '{0,saw}' = 'I see one button, and it is blue.', '3: what is not met goes back with what was seen, and before no person: ' || v_hand_in.state || v_hand_in.last_word || v_hand_in.wishes::text);

	v_binding := pg_temp.tr_starts();
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn') -> 'wishes';
	perform pg_temp.base_assert(v #>> '{0,met}' = 'not_met' and v #>> '{0,saw}' = 'I see one button, and it is blue.', '3: the next round is told both again: ' || v::text);
	perform pg_temp.base_assert(pg_temp.wl_hands(v_binding, '6', 'The website shows a button.', '[]', 'again') ->> 'refused' = 'wishes_open', '3: and has to say anew what it did');
	perform pg_temp.wl_hands(v_binding, '6', 'The website shows a button.', jsonb_build_array(jsonb_build_object('wish', v_wish, 'done', true, 'did', 'Every button is green now.')));
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.base_assert(pg_temp.wl_tries('passed', 'There is a button.', jsonb_build_array(jsonb_build_object('wish', v_wish, 'met', 'met', 'saw', 'The button is green.'))) = 'ok', '4: another looks');
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'waiting' and pg_temp.wl_page() @> jsonb_build_array(jsonb_build_object('wish', v_wish, 'by', 'Dana', 'says', 'The button must be green.', 'done', true, 'did', 'Every button is green now.', 'met', 'met', 'saw', 'The button is green.')),
		'4: the page reads the wish with what was done and what was seen: ' || pg_temp.wl_page()::text);
end $$;
savepoint wl_met;
do $$
declare v_binding jsonb;
begin
	perform pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, ''Go on.'')', (pg_temp.tr_thread()).id, extensions.gen_random_uuid()));
	v_binding := pg_temp.tr_starts();
	perform pg_temp.base_assert(pg_temp.wl_hands(v_binding, '7', 'The website shows a map.', '[]') ->> 'handInId' is not null, '5: what has been said and met need not be said again');
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.wl_asked()) = 1 and (pg_temp.tr_hand_in('shop')).wishes #>> '{0,did}' = 'Every button is green now.' and (pg_temp.tr_hand_in('shop')).wishes #> '{0,met}' = 'null', '5: but it is looked at again until somebody has said yes or no: '
		|| (pg_temp.tr_hand_in('shop')).wishes::text);
end $$;
rollback to savepoint wl_met;
do $$
declare v_late bigint; v jsonb;
begin
	perform pg_temp.tr_yes(pg_temp.tr_hand_in('shop'));
	v_late := pg_temp.wl_asks('And make it bigger.');
	perform pg_temp.tr_merged('landed', '1', 'a');
	v := pg_temp.tr_calls(pg_temp.tr_starts(), 'qorpera_thread_turn') -> 'wishes';
	perform pg_temp.base_assert(jsonb_array_length(v) = 1 and v #>> '{0,wish}' = v_late::text, '5: a yes closes what was asked before it, and not what was asked while it landed: ' || v::text);
end $$;
rollback to savepoint wl_ready;

do $$
declare v_wish bigint := pg_temp.wl_asks('The button must be green.'); v_other bigint := pg_temp.wl_asks('My accountant must get the numbers.'); v_third bigint := pg_temp.wl_asks('Make it free.'); v_binding jsonb := pg_temp.tr_starts(); v text;
begin
	perform pg_temp.wl_hands(v_binding, '5', 'The website shows a button.', jsonb_build_array(jsonb_build_object('wish', v_wish, 'done', true, 'did', 'It is green.'), jsonb_build_object('wish', v_other, 'done', true, 'did', 'They go out each Friday.'),
		jsonb_build_object('wish', v_third, 'done', false, 'did', 'The price is not mine to change.')));
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.base_assert((select string_agg(asked.value ->> 'wish', ' ') from jsonb_array_elements(pg_temp.wl_asked()) as asked(value)) = v_wish || ' ' || v_other, '6: what the thread says it did not do is asked of nobody: ' || pg_temp.wl_asked()::text);
	v := pg_temp.wl_tries('passed', 'There is a button.', jsonb_build_array(jsonb_build_object('wish', v_wish, 'met', 'met', 'saw', 'It is green.')));
	perform pg_temp.base_assert(v like '22023%Still open: ' || v_other || '%', '6: a stranger who leaves one out is asked again: ' || v);
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'waiting' and (pg_temp.tr_hand_in('shop')).wishes #> '{0,met}' = 'null', '6: one that knows nothing of wishes leaves them open: ' || (pg_temp.tr_hand_in('shop')).wishes::text);
end $$;
rollback to savepoint wl_ready;

do $$
declare v_wish bigint := pg_temp.wl_asks('My accountant must get the numbers.'); v_third bigint := pg_temp.wl_asks('Make it free.'); v_binding jsonb := pg_temp.tr_starts(); v jsonb;
begin
	perform pg_temp.wl_hands(v_binding, '5', 'The website shows a button.', jsonb_build_array(jsonb_build_object('wish', v_wish, 'done', true, 'did', 'They go out each Friday.'), jsonb_build_object('wish', v_third, 'done', false, 'did', 'The price is not mine to change.')));
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.wl_tries('passed', 'There is a button.', jsonb_build_array(jsonb_build_object('wish', v_wish, 'met', 'unseen', 'saw', 'Nothing on the page tells who gets the numbers.')));
	v := pg_temp.wl_page();
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'waiting' and v #>> '{0,met}' = 'unseen' and v #>> '{0,saw}' = 'Nothing on the page tells who gets the numbers.' and v #> '{1,done}' = 'false' and v #>> '{1,did}' = 'The price is not mine to change.'
		and v #> '{1,met}' = 'null', '7: what cannot be seen from outside, and what was not done, comes before the person and says so: ' || v::text);
end $$;
rollback to savepoint wl_ready;

do $$
declare v_binding jsonb; v_wish bigint;
begin
	perform pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, ''How is it going?'')', (pg_temp.tr_thread()).id, extensions.gen_random_uuid()));
	v_wish := pg_temp.wl_asks('The app must be faster.', 'portal');
	v_binding := pg_temp.tr_starts();
	perform pg_temp.base_assert(pg_temp.wl_hands(v_binding, '5', 'The website shows a button.', '[]') ->> 'handInId' is not null, '8: what is said to the thread, or asked of another thing, is no wish about this one');
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.base_assert(pg_temp.wl_asked() is null, '8: and no stranger hears of it');
end $$;
rollback to savepoint wl_ready;

do $$
declare v_wish bigint := pg_temp.wl_asks('The button must be green.'); v_binding jsonb := pg_temp.tr_starts(); v jsonb;
begin
	v := pg_temp.tr_hands(v_binding, 'shop', '5', 'The website shows a button.');
	perform pg_temp.base_assert(v ->> 'handInId' is not null, '9: a tool that knows nothing of wishes still hands in: ' || v::text);
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.wl_asked()) = 1 and (pg_temp.tr_hand_in('shop')).wishes #> '{0,done}' = 'null', '9: and the stranger looks at them all the same');
end $$;
rollback to savepoint wl_ready;

do $$
declare v_wish bigint := pg_temp.wl_asks('The button must be green.'); v_binding jsonb := pg_temp.tr_starts(); v jsonb; v_bad jsonb;
begin
	foreach v_bad in array array['"x"'::jsonb, '[{"wish":"1","done":true,"did":"x"}]', jsonb_build_array(jsonb_build_object('wish', v_wish, 'done', 'yes', 'did', 'x')), jsonb_build_array(jsonb_build_object('wish', v_wish, 'done', true, 'did', ' ')),
		jsonb_build_array(jsonb_build_object('wish', v_wish, 'done', true, 'did', repeat('x', 301)))] loop
		v := pg_temp.wl_hands(v_binding, '5', 'The website shows a button.', v_bad, 'bad');
		perform pg_temp.base_assert(v ->> 'state' = '22023', '10: wishes are named in one way: ' || v::text);
	end loop;
end $$;
rollback to savepoint wl_ready;

do $$
declare v_one bigint := pg_temp.wl_asks('The button must be green. ' || repeat('a', 300)); v_two bigint := pg_temp.wl_asks('The price must be in euros.'); v_binding jsonb := pg_temp.tr_starts(); v_checks jsonb; v_word text;
begin
	perform pg_temp.wl_hands(v_binding, '5', 'The website shows a button.', jsonb_build_array(jsonb_build_object('wish', v_one, 'done', true, 'did', 'It is green.'), jsonb_build_object('wish', v_two, 'done', true, 'did', 'It is in euros.')));
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.base_assert(pg_temp.wl_tries('passed', 'There is a button.', jsonb_build_array(jsonb_build_object('wish', v_one, 'met', 'not_met', 'saw', repeat('🚲', 280) || ' blue'), jsonb_build_object('wish', v_two, 'met', 'not_met', 'saw', 'It is in kroner.'))) = 'ok', '11: two long answers');
	select checks_summary into v_checks from public.qorpera_surface_sessions where tries_session_id = (pg_temp.tr_hand_in('shop')).session_id and checks_summary ? 'wishes' order by created_at desc limit 1;
	perform pg_temp.base_assert((select sum(case when octet_length(letter.value) = 4 then 2 else 1 end) from regexp_split_to_table(v_checks ->> 'summary', '') as letter(value)) <= 500 and v_checks ->> 'status' = 'failed',
		'11: the summary stays as short as every reader wants it: ' || char_length(v_checks ->> 'summary'));
	select says into v_word from public.qorpera_thread_entries where kind = 'sent_back' order by at desc limit 1;
	perform pg_temp.base_assert(v_word like '%' || repeat('a', 300) || '%' and v_word like '% blue %' and v_word like '%The price must be in euros.%It is in kroner.%', '11: and the thread hears all of it: ' || v_word);
end $$;
rollback to savepoint wl_ready;

rollback;
