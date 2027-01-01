-- @fixture 1516_agent_threads.test.sql until "savepoint tr_ready;"
create function pg_temp.aw_says(p_says text, p_client uuid default extensions.gen_random_uuid(), p_user uuid default pg_temp.cis_dana()) returns jsonb language plpgsql as $$
declare v jsonb := pg_temp.cis_member(p_user, format('select public.qorpera_say_to_threads(%L, %L, %L)', pg_temp.clp_company(), p_client, p_says));
begin
	perform pg_temp.tr_committed();
	return v;
end $$;
create function pg_temp.aw_refused(p_says text, p_user uuid default pg_temp.cis_dana()) returns text language sql as $$
	select pg_temp.cis_error(format('select pg_temp.aw_says(%L, extensions.gen_random_uuid(), %L)', p_says, p_user))
$$;
create function pg_temp.aw_reads(p_user uuid default pg_temp.cis_dana()) returns jsonb language sql as $$
	select pg_temp.cis_member(p_user, format('select public.qorpera_read_standing_words(%L)', pg_temp.clp_company()))
$$;
create function pg_temp.aw_heard(p_row jsonb) returns text language sql as $$
	select (p_row ->> 'heard') || ' of ' || (p_row ->> 'of')
$$;
do $$
declare v_n integer;
begin
	for v_n in 2 .. 5 loop perform public.qorpera_thread_begins(pg_temp.clp_company(), pg_temp.cis_dana(), 'Dana', 'Goal number ' || v_n || ' is reached.', 'Thread ' || v_n, null); end loop;
	perform pg_temp.tr_dana(format('select public.qorpera_change_thread(%L, ''{"state":"ended"}'')', (pg_temp.tr_thread(5)).id));
end $$;
savepoint aw_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts(1); v jsonb; v_word jsonb; v_client constant uuid := extensions.gen_random_uuid(); v_turn jsonb;
begin
	perform pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform public.qorpera_thread_goes_back((pg_temp.tr_thread(3)).id, 'Three rounds moved nothing.', true, clock_timestamp());
	update public.qorpera_threads set rests_until = clock_timestamp() + interval '1 hour', due = null, due_at = null, due_binding = null where number in (2, 4);
	v_word := pg_temp.aw_says('We do not repair children''s bikes any more.', v_client);
	perform pg_temp.base_assert(v_word @> '{"by":"Dana","heard":0,"of":4,"takenBack":null}' and (select count(*) = 4 and bool_and(kind = 'said' and from_kind = 'member' and from_name = 'Dana' and word and not wakes)
		from public.qorpera_thread_entries where says = 'We do not repair children''s bikes any more.'), '1: one word is a line of Dana''s in every thread that lives: ' || v_word::text);
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((select count(*) = 0 from public.qorpera_threads where due is not null), '1: and wakes nobody who rests, nor one that was taken back');
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_words', '{"p_heard_to":0}');
	perform pg_temp.base_assert(v #>> '{words,0,says}' = 'We do not repair children''s bikes any more.' and v #>> '{words,0,from,name}' = 'Dana', '1: who is at work has it at the next step: ' || v::text);
	perform pg_temp.tr_calls(v_binding, 'qorpera_thread_words', jsonb_build_object('p_heard_to', (pg_temp.tr_thread(1)).last_seq));
	perform pg_temp.base_assert(pg_temp.aw_heard(pg_temp.aw_reads() #> '{words,0}') = '1 of 4', '1: one has heard it: ' || pg_temp.aw_reads()::text);
	perform pg_temp.tr_over(v_binding);

	update public.qorpera_threads set rests_until = null;
	v_turn := pg_temp.tr_calls(pg_temp.tr_starts(2), 'qorpera_thread_turn');
	perform pg_temp.base_assert(v_turn -> 'standing' = jsonb_build_array(v_word - array['heard', 'of', 'takenBack']) and v_turn #>> '{words,0,says}' = 'We do not repair children''s bikes any more.', '2: the others have it with their next round: ' || (v_turn -> 'standing')::text);

	perform public.qorpera_thread_begins(pg_temp.clp_company(), pg_temp.cis_dana(), 'Dana', 'People come back a second time.', 'Coming back', null);
	perform pg_temp.base_assert(pg_temp.aw_heard(pg_temp.aw_reads() #> '{words,0}') = '1 of 5', '2: a thread started later has not heard it before its first round: ' || pg_temp.aw_heard(pg_temp.aw_reads() #> '{words,0}'));
	v_turn := pg_temp.tr_calls(pg_temp.tr_starts(6), 'qorpera_thread_turn');
	perform pg_temp.base_assert(v_turn #>> '{standing,0,says}' = 'We do not repair children''s bikes any more.' and v_turn -> 'words' = '[]' and pg_temp.aw_heard(pg_temp.aw_reads() #> '{words,0}') = '2 of 5', '2: and has it there, though nobody said it to that one: '
		|| (v_turn -> 'standing')::text || pg_temp.aw_heard(pg_temp.aw_reads() #> '{words,0}'));

	perform pg_temp.base_assert(pg_temp.aw_says('Something else.', v_client) ->> 'wordId' = v_word ->> 'wordId' and (select count(*) = 1 from public.qorpera_thread_standing_words), '3: sent twice, said once');
end $$;
rollback to savepoint aw_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts(1); v_turn jsonb; v_first jsonb; v jsonb; v_line text;
begin
	v_first := pg_temp.aw_says('We do not repair children''s bikes any more.');
	perform pg_temp.aw_says('On Saturdays we repair children''s bikes.');
	v_turn := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.base_assert((select string_agg(word.value ->> 'says', ' / ' order by word.place) from jsonb_array_elements(v_turn -> 'standing') with ordinality as word(value, place))
		= 'We do not repair children''s bikes any more. / On Saturdays we repair children''s bikes.', '4: two that go against each other both stand, the newest last: ' || (v_turn -> 'standing')::text);
	perform pg_temp.tr_calls(v_binding, 'qorpera_thread_words', jsonb_build_object('p_heard_to', (pg_temp.tr_thread(1)).last_seq));
	perform pg_temp.base_assert(pg_temp.tr_calls(v_binding, 'qorpera_thread_turn') -> 'lately' = '[]', '4: what stands is told once in a turn: ' || (pg_temp.tr_calls(v_binding, 'qorpera_thread_turn') -> 'lately')::text);

	v := pg_temp.tr_dana(format('select public.qorpera_take_back_standing_word(%L)', v_first ->> 'wordId'));
	perform pg_temp.base_assert(v #>> '{takenBack,by}' = 'Dana' and pg_temp.aw_heard(v) = '0 of 4' and jsonb_array_length(pg_temp.aw_reads() -> 'words') = 1 and jsonb_array_length(pg_temp.aw_reads() -> 'takenBack') = 1, '5: taken back, it stands no more: ' || v::text);
	perform pg_temp.tr_dana(format('select public.qorpera_take_back_standing_word(%L)', v_first ->> 'wordId'));
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_words', jsonb_build_object('p_heard_to', (pg_temp.tr_thread(1)).heard_to));
	v_line := v #>> '{words,0,says}';
	perform pg_temp.base_assert(jsonb_array_length(v -> 'words') = 1 and v_line ~ '^What I said to all of you on [0-9]+ [A-Z][a-z]+ [0-9:]+ UTC does not hold any more: "We do not repair children''s bikes any more[.]"$', '5: every thread is told that, once: ' || v::text);
	perform pg_temp.tr_calls(v_binding, 'qorpera_thread_words', jsonb_build_object('p_heard_to', (pg_temp.tr_thread(1)).last_seq));
	v_turn := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.base_assert(jsonb_array_length(v_turn -> 'standing') = 1 and v_turn -> 'lately' @> jsonb_build_array(jsonb_build_object('says', v_line)) and pg_temp.aw_heard(pg_temp.aw_reads() #> '{takenBack,0}') = '1 of 4',
		'5: and again while its memory may be older: ' || (v_turn -> 'lately')::text || pg_temp.aw_heard(pg_temp.aw_reads() #> '{takenBack,0}'));
end $$;
rollback to savepoint aw_ready;

do $$
declare v_other constant uuid := '15340000-0000-4000-8000-000000000001'; v_reader constant uuid := '15340000-0000-4000-8000-000000000002'; v_n integer; v text;
begin
	insert into auth.users(id, email) values (v_other, 'owner4@example.test'), (v_reader, 'reader4@example.test');
	insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role) values (pg_temp.clp_company(), v_other, 'owner4@example.test', 'Olga', 'owner'), (pg_temp.clp_company(), v_reader, 'reader4@example.test', 'Rita', 'viewer');
	perform pg_temp.base_assert(pg_temp.aw_refused('Hello.', v_other) like '42501%' and pg_temp.aw_refused('Hello.', v_reader) like '42501%', '6: who may not write to the threads says nothing to all of them: ' || pg_temp.aw_refused('Hello.', v_other));
	perform pg_temp.base_assert(pg_temp.aw_reads(v_reader) -> 'maySay' = 'false' and pg_temp.aw_reads(v_other) -> 'maySay' = 'false' and pg_temp.aw_reads() -> 'maySay' = 'true', '6: and is told so, but may read');
	perform pg_temp.base_assert(pg_temp.aw_refused(repeat('x', 601)) like '22023%' and pg_temp.aw_refused('   ') like '22023%', '6: a word has 1 to 600 characters');
	for v_n in 1 .. 12 loop perform pg_temp.aw_says('Word number ' || v_n || '.'); end loop;
	perform pg_temp.base_assert(pg_temp.aw_refused('word number 3') like '23505%', '6: what stands is not said again: ' || pg_temp.aw_refused('word number 3'));
	v := pg_temp.aw_refused('Word number 13.');
	perform pg_temp.base_assert(v like '54000%', '6: and twelve stand at most: ' || v);
	perform pg_temp.base_assert(pg_temp.cis_error(format('select pg_temp.cis_member(%L, %L)', v_other, format('select public.qorpera_take_back_standing_word(%L)', (select id from public.qorpera_thread_standing_words limit 1)))) like '42501%', '6: nor does another take one back');
	perform pg_temp.tr_dana(format('select public.qorpera_take_back_standing_word(%L)', (select id from public.qorpera_thread_standing_words order by said_at limit 1)));
	perform pg_temp.aw_says('Word number 13.');
	update public.qorpera_fill_places_companies set threads_from = null;
	perform pg_temp.base_assert(pg_temp.aw_refused('And now?') like '55000%' and pg_temp.aw_reads() -> 'maySay' = 'false', '6: where threads are off nobody is there to hear it');
	foreach v in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		perform pg_temp.base_assert(not has_table_privilege(v, 'public.qorpera_thread_standing_words', 'select'), '6: ' || v || ' reads the table');
	end loop;
end $$;
rollback to savepoint aw_ready;

do $$
declare v_piece public.qorpera_thread_hand_ins; v_ahead integer;
begin
	perform pg_temp.tr_two_wait(1);
	v_piece := pg_temp.tr_hand_in('shop', 1);
	v_ahead := public.qorpera_thread_ahead(v_piece);
	perform pg_temp.aw_says('We do not repair children''s bikes any more.');
	perform pg_temp.base_assert(v_ahead = 1 and public.qorpera_thread_ahead(v_piece) = 1, '7: a word to everybody begins no new count of what a thread may build ahead');
end $$;
rollback to savepoint aw_ready;

rollback;
