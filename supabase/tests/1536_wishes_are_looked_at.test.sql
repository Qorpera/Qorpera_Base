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
		perform pg_temp.cis_service(format('select public.qorpera_native_surface_report_progress(%L, %L, %L, null, null, %L)', pg_temp.clp_company(), v_stranger, v_turn ->> 'surfaceLease', jsonb_build_object('status', p_status, 'summary', p_saw,
			'wishes', (select jsonb_agg(jsonb_build_object('wish', asked.value -> 'wish', 'met', 'unseen', 'saw', 'I could not tell.')) from jsonb_array_elements(pg_temp.wl_asked()) as asked(value)))));
	end if;
	perform pg_temp.cis_done(v_turn, '1');
	update public.qorpera_threads set rests_until = null;
	perform pg_temp.tr_committed();
	return v;
end $$;
create function pg_temp.wl_page(p_who uuid default null) returns jsonb language sql as $$
	select (select hand_in.value -> 'wishes' from jsonb_array_elements(pg_temp.cis_member(coalesce(p_who, pg_temp.cis_dana()), format('select public.qorpera_read_thread(%L)', (pg_temp.tr_thread()).id)) -> 'handIns') as hand_in(value)
		where hand_in.value ->> 'handInId' = (pg_temp.tr_hand_in('shop')).id::text)
$$;
create function pg_temp.wl_answers(p_met text) returns jsonb language sql as $$
	select jsonb_agg(jsonb_build_object('wish', asked.value -> 'wish', 'met', p_met, 'saw', 'I looked.')) from jsonb_array_elements(pg_temp.wl_asked()) as asked(value)
$$;
create function pg_temp.wl_numbers(p_wishes jsonb) returns text language sql as $$
	select string_agg(regexp_replace(wish.value ->> 'says', '[^0-9]', '', 'g'), ' ' order by wish.place) from jsonb_array_elements(p_wishes) with ordinality as wish(value, place)
$$;
create function pg_temp.wl_says_all(p_wishes jsonb) returns jsonb language sql as $$
	select jsonb_agg(jsonb_build_object('wish', wish.value -> 'wish', 'done', true, 'did', 'It is done.')) from jsonb_array_elements(p_wishes) as wish(value)
$$;
create function pg_temp.wl_withdraws(p_wish bigint, p_who uuid default null) returns jsonb language sql as $$
	select pg_temp.cis_member(coalesce(p_who, pg_temp.cis_dana()), format('select public.qorpera_withdraw_wish(%L, %L)', (pg_temp.tr_thread()).id, p_wish))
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
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'waiting' and (pg_temp.tr_hand_in('shop')).wishes #>> '{0,met}' = 'unseen', '6: and its answer counts when it holds all of them: ' || (pg_temp.tr_hand_in('shop')).wishes::text);
end $$;
rollback to savepoint wl_ready;

do $$
declare v_wish bigint := pg_temp.wl_asks('The button must be green.'); v_binding jsonb := pg_temp.tr_starts(); v_status text; v text;
begin
	perform pg_temp.wl_hands(v_binding, '5', 'The website shows a button.', jsonb_build_array(jsonb_build_object('wish', v_wish, 'done', true, 'did', 'It is green.')));
	perform pg_temp.tr_over(v_binding);
	foreach v_status in array array['failed', 'passed'] loop
		v := pg_temp.cis_error(format('select public.qorpera_thread_stranger_says(%L::public.qorpera_surface_sessions, %L)', pg_temp.st_stranger((pg_temp.tr_hand_in('shop')).session_id), jsonb_build_object('status', v_status, 'summary', 'There is a button.')));
		perform pg_temp.base_assert(v like '22023%Still open: ' || v_wish || '%', '6: a stranger who says nothing at all of the wishes has not answered: ' || v);
	end loop;
	perform pg_temp.base_assert(public.qorpera_thread_stranger_says(pg_temp.st_stranger((pg_temp.tr_hand_in('shop')).session_id), '{"status":"running","summary":"I look."}') = '{"status":"running","summary":"I look."}', '6: while it still looks it owes nothing');
	perform pg_temp.base_assert(pg_temp.wl_tries('passed', 'There is a button.', null) like '22023%Still open: ' || v_wish || '%', '6: and its report is refused where it is made');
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

do $$
declare v_n integer; v_binding jsonb; v jsonb; v_hand_in public.qorpera_thread_hand_ins;
begin
	for v_n in 1 .. 11 loop perform pg_temp.wl_asks('Wish ' || v_n || '.'); end loop;
	v_binding := pg_temp.tr_starts();
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.base_assert(pg_temp.wl_numbers(v -> 'wishes') = '1 2 3 4 5 6 7 8' and v -> 'wishesBehind' = '[{"thing":"shop","more":3}]', '12: the oldest eight are told first, and how many wait behind them: ' || pg_temp.wl_numbers(v -> 'wishes') || (v -> 'wishesBehind')::text);
	perform pg_temp.base_assert(pg_temp.wl_hands(v_binding, '5', 'The website shows a button.', pg_temp.wl_says_all(v -> 'wishes')) ->> 'handInId' is not null, '12: the thread answers for those it was told');
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.base_assert(pg_temp.wl_numbers(pg_temp.wl_asked()) = '1 2 3 4 5 6 7 8', '12: and the stranger looks at the same: ' || pg_temp.wl_numbers(pg_temp.wl_asked()));
	perform pg_temp.wl_tries('passed', 'There is a button.', pg_temp.wl_answers('met'));
	v_hand_in := pg_temp.tr_hand_in('shop');
	perform pg_temp.base_assert(v_hand_in.state = 'waiting' and pg_temp.wl_numbers(pg_temp.wl_page()) = '1 2 3 4 5 6 7 8 9 10 11'
		and (select count(*) = 3 from jsonb_array_elements(pg_temp.wl_page()) as wish(value) where wish.value -> 'met' = 'null' and wish.value ->> 'stands' = 'behind'), '12: the person sees all eleven, and that nobody has looked at three: ' || pg_temp.wl_page()::text);

	perform pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, ''Go on.'')', (pg_temp.tr_thread()).id, extensions.gen_random_uuid()));
	v_binding := pg_temp.tr_starts();
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.base_assert(pg_temp.wl_numbers(v -> 'wishes') = '1 2 3 4 5 9 10 11' and v -> 'wishesBehind' = '[]', '13: those without an answer come next, and answered ones make room: ' || pg_temp.wl_numbers(v -> 'wishes') || (v -> 'wishesBehind')::text);
	perform pg_temp.base_assert(pg_temp.wl_hands(v_binding, '6', 'The website shows a map.', '[]', 'six') ->> 'says' like '%"Wish 9."%"Wish 10."%"Wish 11."%', '13: and have to be answered for');
	perform pg_temp.wl_hands(v_binding, '6', 'The website shows a map.', pg_temp.wl_says_all(v -> 'wishes'));
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.wl_tries('passed', 'There is a map.', pg_temp.wl_answers('met'));
	v_hand_in := pg_temp.tr_hand_in('shop');
	perform pg_temp.base_assert(v_hand_in.state = 'waiting' and (select count(*) = 11 and bool_and(wish.value ->> 'met' = 'met') and count(*) filter (where wish.value ->> 'stands' = 'in') = 8 and count(*) filter (where wish.value ->> 'stands' = 'answered') = 3 from jsonb_array_elements(pg_temp.wl_page()) as wish(value)),
		'13: then all have their answer, and it is told which were looked at in this version: ' || pg_temp.wl_page()::text);
end $$;
rollback to savepoint wl_ready;

do $$
declare v_n integer; v_binding jsonb; v jsonb; v_last bigint;
begin
	for v_n in 1 .. 9 loop v_last := pg_temp.wl_asks('Wish ' || v_n || '.'); end loop;
	v_binding := pg_temp.tr_starts();
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn') -> 'wishes';
	perform pg_temp.wl_hands(v_binding, '5', 'The website shows a button.', pg_temp.wl_says_all(v) || jsonb_build_array(jsonb_build_object('wish', v_last, 'done', false, 'did', 'That is not mine to change.')));
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).wishes #>> '{8,stands}' = 'answered' and (pg_temp.tr_hand_in('shop')).wishes #>> '{8,did}' = 'That is not mine to change.', '14: one the thread has answered for does not wait behind the others: ' || (pg_temp.tr_hand_in('shop')).wishes::text);
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.wl_tries('passed', 'There is a button.', (select jsonb_agg(answer.value || case when answer.place = 2 then '{"met":"not_met"}' else '{}'::jsonb end) from jsonb_array_elements(pg_temp.wl_answers('met')) with ordinality as answer(value, place)));
	v := pg_temp.tr_calls(pg_temp.tr_starts(), 'qorpera_thread_turn') -> 'wishes';
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'sent_back' and pg_temp.wl_numbers(v) = '1 2 3 4 5 6 7 8' and v #>> '{1,met}' = 'not_met', '14: one that is not met keeps its place: ' || v::text);
end $$;
rollback to savepoint wl_ready;

do $$
declare v_n integer; v_binding jsonb; v jsonb;
begin
	for v_n in 1 .. 10 loop perform pg_temp.wl_asks('Wish ' || v_n || '.'); end loop;
	v_binding := pg_temp.tr_starts();
	perform pg_temp.wl_hands(v_binding, '5', 'The website shows a button.', pg_temp.wl_says_all(pg_temp.tr_calls(v_binding, 'qorpera_thread_turn') -> 'wishes'));
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.wl_tries('passed', 'There is a button.', pg_temp.wl_answers('met'));
	perform pg_temp.tr_yes(pg_temp.tr_hand_in('shop'));
	perform pg_temp.tr_merged('landed', '1', 'a');
	v := pg_temp.tr_calls(pg_temp.tr_starts(), 'qorpera_thread_turn');
	perform pg_temp.base_assert(pg_temp.wl_numbers(v -> 'wishes') = '9 10' and v -> 'wishesBehind' = '[]', '15: a yes closes what was looked at, and what nobody had looked at comes next: ' || (v -> 'wishes')::text);
end $$;
rollback to savepoint wl_ready;

create function pg_temp.wl_later() returns bigint language plpgsql as $$
declare v_first bigint := pg_temp.wl_asks('The button must be green.'); v_binding jsonb := pg_temp.tr_starts();
begin
	perform pg_temp.wl_hands(v_binding, '5', 'The website shows a button.', jsonb_build_array(jsonb_build_object('wish', v_first, 'done', true, 'did', 'It is green.')));
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.wl_tries('passed', 'There is a button.', pg_temp.wl_answers('met'));
	return pg_temp.wl_asks('Make the button blue.');
end $$;
savepoint wl_later_ready;
do $$
declare v_late bigint := pg_temp.wl_later(); v jsonb;
begin
	v := pg_temp.wl_page();
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'waiting' and jsonb_array_length(v) = 2 and v #>> '{0,stands}' = 'in' and v #> '{1}' @> jsonb_build_object('wish', v_late, 'by', 'Dana', 'says', 'Make the button blue.', 'stands', 'after', 'done', null, 'met', null, 'mayWithdraw', true),
		'16: what is written on a card that waits stands on it, as not in this version yet: ' || v::text);
	perform pg_temp.tr_yes(pg_temp.tr_hand_in('shop'));
	perform pg_temp.tr_merged('landed', '1', 'a');
	perform pg_temp.base_assert(pg_temp.wl_page() @> '[{"stands":"in","mayWithdraw":false}]' and jsonb_array_length(pg_temp.wl_page()) = 1, '16: the card that landed keeps what its version held: ' || pg_temp.wl_page()::text);
	v := pg_temp.tr_calls(pg_temp.tr_starts(), 'qorpera_thread_turn') -> 'wishes';
	perform pg_temp.base_assert(jsonb_array_length(v) = 1 and v #>> '{0,wish}' = v_late::text, '16: a yes to that version does not close it: ' || v::text);
end $$;
rollback to savepoint wl_later_ready;
do $$
declare v_late bigint := pg_temp.wl_later(); v jsonb; v_binding jsonb;
begin
	perform pg_temp.tr_dana(format('select public.qorpera_discard_surface_session(%L, %L)', (pg_temp.tr_hand_in('shop')).session_id, 'Not like this.'));
	perform pg_temp.tr_committed();
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'dropped', '17: a no');
	v_binding := pg_temp.tr_starts();
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn') -> 'wishes';
	perform pg_temp.base_assert(jsonb_array_length(v) = 1 and v #>> '{0,wish}' = v_late::text, '17: closes no more than a yes does: ' || v::text);
	perform pg_temp.wl_hands(v_binding, '6', 'The website shows a map.', jsonb_build_array(jsonb_build_object('wish', v_late, 'done', true, 'did', 'It is blue.')));
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.base_assert(pg_temp.wl_asked() = jsonb_build_array(jsonb_build_object('wish', v_late, 'by', 'Dana', 'says', 'Make the button blue.')), '17: and the next version is tried for it: ' || pg_temp.wl_asked()::text);
end $$;
rollback to savepoint wl_later_ready;

do $$
declare v_late bigint := pg_temp.wl_later(); v jsonb; v_binding jsonb; v_due text; v_error text; v_other constant uuid := extensions.gen_random_uuid();
begin
	insert into auth.users(id, email) values (v_other, 'owner2@example.test');
	insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role) values (pg_temp.clp_company(), v_other, 'owner2@example.test', 'Olga', 'owner');
	v := pg_temp.wl_page(v_other);
	perform pg_temp.base_assert(v #>> '{1,stands}' = 'after' and v #> '{1,mayWithdraw}' = 'false', '18: another who may say yes sees it, and that it is not theirs: ' || v::text);
	v_error := pg_temp.cis_error(format('select pg_temp.wl_withdraws(%L, %L)', v_late, v_other));
	perform pg_temp.base_assert(v_error like '42501%Only the one who asked%', '18: nobody takes back what another asked for: ' || v_error);
	select due into v_due from public.qorpera_threads where id = (pg_temp.tr_thread()).id;
	v := pg_temp.wl_withdraws(v_late);
	perform pg_temp.base_assert(v ->> 'says' = 'I take back what I asked for here: "Make the button blue."' and v -> 'withdraws' = to_jsonb(v_late) and v #>> '{from,name}' = 'Dana' and pg_temp.wl_withdraws(v_late) = v, '18: who asked for it takes it back, once: ' || v::text);
	perform pg_temp.base_assert((select due is not distinct from v_due from public.qorpera_threads where id = (pg_temp.tr_thread()).id), '18: nobody is woken for it');
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.wl_page()) = 1 and not pg_temp.wl_page() @> '[{"stands":"after"}]', '18: then it stands on no card: ' || pg_temp.wl_page()::text);
	v_binding := pg_temp.tr_starts();
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.base_assert(jsonb_array_length(v -> 'wishes') = 1 and not v -> 'wishes' @> jsonb_build_array(jsonb_build_object('wish', v_late)) and v -> 'words' @> '[{"says":"I take back what I asked for here: \"Make the button blue.\""}]', '18: and the thread hears that it is gone: ' || v::text);
	v_error := pg_temp.cis_error(format('select pg_temp.wl_withdraws(%s)', (select max(seq) from public.qorpera_thread_entries where withdraws is not null)));
	perform pg_temp.base_assert(v_error like '22023%', '18: only what was asked for on a card is a wish: ' || v_error);
end $$;
rollback to savepoint wl_later_ready;
do $$
declare v_wish bigint := pg_temp.wl_asks('The button must be green.'); v_other bigint := pg_temp.wl_asks('The price must be in euros.'); v_binding jsonb := pg_temp.tr_starts(); v_error text;
begin
	perform pg_temp.wl_hands(v_binding, '5', 'The website shows a button.', jsonb_build_array(jsonb_build_object('wish', v_wish, 'done', true, 'did', 'It is green.'), jsonb_build_object('wish', v_other, 'done', true, 'did', 'It is in euros.')));
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.wl_withdraws(v_wish);
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.wl_asked()) = 1 and pg_temp.wl_asked() #>> '{0,wish}' = v_other::text, '19: a stranger is not asked about what was taken back: ' || pg_temp.wl_asked()::text);
	perform pg_temp.base_assert(pg_temp.wl_tries('passed', 'There is a button.', jsonb_build_array(jsonb_build_object('wish', v_wish, 'met', 'not_met', 'saw', 'It is blue.'), jsonb_build_object('wish', v_other, 'met', 'met', 'saw', 'Euros.'))) = 'ok'
		and (pg_temp.tr_hand_in('shop')).state = 'waiting', '19: and one who was asked before sends nothing back for it: ' || (pg_temp.tr_hand_in('shop')).state);
	perform pg_temp.tr_yes(pg_temp.tr_hand_in('shop'));
	perform pg_temp.tr_merged('landed', '1', 'a');
	v_error := pg_temp.cis_error(format('select pg_temp.wl_withdraws(%s)', v_other));
	perform pg_temp.base_assert(v_error like '55000%', '19: what a yes has answered is not taken back any more: ' || v_error);
end $$;
rollback to savepoint wl_ready;

create function pg_temp.wl_not_met() returns bigint language plpgsql as $$
declare v_wish bigint := pg_temp.wl_asks('The button must be green.'); v_binding jsonb := pg_temp.tr_starts();
begin
	perform pg_temp.wl_hands(v_binding, '5', 'The website shows a button.', jsonb_build_array(jsonb_build_object('wish', v_wish, 'done', true, 'did', 'It is green.')));
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.wl_tries('passed', 'There is a button.', pg_temp.wl_answers('not_met'));
	return v_wish;
end $$;
savepoint wl_not_met_ready;
do $$
declare v_wish bigint := pg_temp.wl_not_met(); v_binding jsonb := pg_temp.tr_starts();
begin
	perform pg_temp.wl_hands(v_binding, '6', 'The website shows a button.', jsonb_build_array(jsonb_build_object('wish', v_wish, 'done', false, 'did', 'The brand has one colour, and it is blue.')));
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.base_assert(pg_temp.wl_page() @> '[{"stands":"answered","done":false,"met":null,"did":"The brand has one colour, and it is blue."}]', '20: what was not met may be answered with why not: ' || pg_temp.wl_page()::text);
	perform pg_temp.wl_tries('passed', 'There is a button.', null);
	perform pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, ''Go on.'')', (pg_temp.tr_thread()).id, extensions.gen_random_uuid()));
	v_binding := pg_temp.tr_starts();
	perform pg_temp.base_assert(pg_temp.wl_hands(v_binding, '7', 'The website shows a map.', '[]') ->> 'handInId' is not null, '20: and that holds for the versions after it');
end $$;
rollback to savepoint wl_not_met_ready;
do $$
declare v_wish bigint := pg_temp.wl_not_met(); v_binding jsonb; v jsonb;
begin
	perform pg_temp.wl_withdraws(v_wish);
	v_binding := pg_temp.tr_starts();
	v := pg_temp.wl_hands(v_binding, '5', 'The website shows a button.', '[]', 'the same');
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.base_assert(v ->> 'handInId' is not null and pg_temp.wl_asked() is null, '21: work that came back for a wish may be handed in as it was once the wish is taken back: ' || v::text);
	perform pg_temp.wl_tries('passed', 'There is a button.', null);
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'waiting' and pg_temp.wl_page() = '[]', '21: and waits for a yes: ' || (pg_temp.tr_hand_in('shop')).state);
end $$;
rollback to savepoint wl_ready;

rollback;
