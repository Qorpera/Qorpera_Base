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
	perform pg_temp.base_assert(v_turn -> 'standing' = jsonb_build_array(v_word - array['heard', 'of', 'threads', 'takenBack', 'mayTakeBack']) and v_turn #>> '{words,0,says}' = 'We do not repair children''s bikes any more.', '2: the others have it with their next round: ' || (v_turn -> 'standing')::text);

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
	insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role) values (pg_temp.clp_company(), v_other, 'owner4@example.test', 'Olga', 'contributor'), (pg_temp.clp_company(), v_reader, 'reader4@example.test', 'Rita', 'viewer');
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

create function pg_temp.aw_back(p_word jsonb, p_user uuid) returns text language sql as $$
	select pg_temp.cis_error(format('select pg_temp.cis_member(%L, %L)', p_user, format('select public.qorpera_take_back_standing_word(%L)', p_word ->> 'wordId')))
$$;
do $$
declare v_olga constant uuid := '15340000-0000-4000-8000-000000000003'; v_role text; v_hers jsonb; v_danas jsonb; v jsonb; v_line text; v_binding jsonb := pg_temp.tr_starts(1);
begin
	insert into auth.users(id, email, raw_user_meta_data) values (v_olga, 'olga@example.test', '{"full_name":"Olga","name":"Olga","display_name":"Olga"}');
	insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role) values (pg_temp.clp_company(), v_olga, 'olga@example.test', 'Olga', 'contributor');
	update public.qorpera_threads set payer_user_id = v_olga where number = 2;
	perform pg_temp.base_assert(pg_temp.aw_refused('Hello.', v_olga) like '42501%' and pg_temp.aw_reads(v_olga) -> 'maySay' = 'false', '6: who pays for an old thread only does not speak to those of another');
	foreach v_role in array array['owner', 'admin'] loop
		update public.qorpera_profile_members set role = v_role::public.qorpera_profile_role where user_id = v_olga;
		v_hers := pg_temp.aw_says('Said as ' || v_role || '.', extensions.gen_random_uuid(), v_olga);
		perform pg_temp.base_assert(v_hers ->> 'by' = 'Olga' and v_hers -> 'mayTakeBack' = 'true' and pg_temp.aw_reads(v_olga) -> 'maySay' = 'true', '6: an ' || v_role || ' says what is so in the company: ' || v_hers::text);
	end loop;
	v_danas := pg_temp.aw_says('We close at four.');
	v_hers := pg_temp.aw_says('We open at nine.', extensions.gen_random_uuid(), v_olga);
	perform pg_temp.base_assert(pg_temp.aw_back((pg_temp.aw_reads() #> '{words,0}'), pg_temp.cis_dana()) = 'ok', '6: who pays takes back what an owner said');
	update public.qorpera_profile_members set role = 'contributor' where user_id = v_olga;
	v := pg_temp.aw_reads(v_olga) -> 'words';
	perform pg_temp.base_assert(v #> '{0,mayTakeBack}' = 'true' and v #>> '{0,by}' = 'Olga' and v #> '{1,mayTakeBack}' = 'false' and v #>> '{1,by}' = 'Dana' and pg_temp.aw_back(v_danas, v_olga) like '42501%', '6: who said it may take it back, and no other word: ' || v::text);
	perform pg_temp.base_assert(pg_temp.aw_back(v_hers, v_olga) = 'ok' and jsonb_array_length(pg_temp.aw_reads() -> 'words') = 2, '6: and does, also when they may say nothing new: ' || pg_temp.aw_reads()::text);

	perform pg_temp.tr_calls(v_binding, 'qorpera_thread_words', jsonb_build_object('p_heard_to', (pg_temp.tr_thread(1)).last_seq));
	update public.qorpera_threads set rests_until = clock_timestamp() + interval '1 hour', due = null, due_at = null, due_binding = null where number in (2, 3, 4);
	perform pg_temp.cis_member(v_olga, format('select public.qorpera_leave_hosted_profile(%L)', pg_temp.clp_company()));
	perform pg_temp.tr_committed();
	v := pg_temp.aw_reads();
	perform pg_temp.base_assert(jsonb_array_length(v -> 'words') = 1 and v #>> '{words,0,says}' = 'We close at four.' and v #> '{takenBack,0}' @> '{"says":"Said as admin.","mayTakeBack":false,"takenBack":{"by":"Olga","left":true}}'
		and v #> '{takenBack,2}' @> '{"says":"Said as owner.","takenBack":{"by":"Dana","left":false}}', '6: what somebody said falls when they leave the company, and nothing else does: ' || v::text);
	perform pg_temp.base_assert((select count(*) = 0 from public.qorpera_threads where due is not null and number > 1), '6: and nobody is woken for it');
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_words', jsonb_build_object('p_heard_to', (pg_temp.tr_thread(1)).heard_to)) -> 'words';
	v_line := v #>> '{0,says}';
	perform pg_temp.base_assert(jsonb_array_length(v) = 1 and v #>> '{0,from,kind}' = 'platform' and v_line ~ '^Olga has left the company, and what they said to all of you on [0-9]+ [A-Z][a-z]+ [0-9:]+ UTC does not hold any more: "Said as admin[.]"$', '6: every thread is told: ' || v::text);
	perform pg_temp.tr_calls(v_binding, 'qorpera_thread_words', jsonb_build_object('p_heard_to', (pg_temp.tr_thread(1)).last_seq));
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn') -> 'lately';
	perform pg_temp.base_assert(v @> jsonb_build_array(jsonb_build_object('says', v_line)) and not v @> '[{"says":"Said as admin."}]' and not v @> '[{"says":"Said as owner."}]', '6: what does not hold any more is not told as a last word: ' || v::text);
	v := pg_temp.tr_dana(format('select public.qorpera_read_thread(%L)', (pg_temp.tr_thread(1)).id)) -> 'entries';
	perform pg_temp.base_assert(v @> jsonb_build_array(jsonb_build_object('says', 'Said as admin.', 'standing', jsonb_build_object('over', false)), jsonb_build_object('says', v_line, 'standing', jsonb_build_object('over', true)))
		and (select count(distinct entry.value #>> '{standing,wordId}') = 1 from jsonb_array_elements(v) as entry(value) where entry.value ->> 'says' in ('Said as admin.', v_line))
		and not exists (select 1 from jsonb_array_elements(v) as entry(value) where not entry.value ? 'standing'), '6: a page knows both lines by the word and not by how they read: ' || v::text);
	perform pg_temp.base_assert(pg_temp.aw_refused('Hello.', v_olga) like '42501%', '6: and who left says nothing more');

	insert into public.qorpera_profile_members(profile_id, user_id, email, role) values (pg_temp.clp_company(), v_olga, 'olga@example.test', 'admin');
	perform pg_temp.aw_says('I am back.', extensions.gen_random_uuid(), v_olga);
	delete from public.qorpera_profile_members where user_id = v_olga;
	insert into public.qorpera_profile_members(profile_id, user_id, email, role) values (pg_temp.clp_company(), v_olga, 'olga@example.test', 'admin');
	perform pg_temp.tr_committed();
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.aw_reads() -> 'words') = 2, '6: who is a member when it is over has not left: ' || (pg_temp.aw_reads() -> 'words')::text);
	delete from auth.users where id = v_olga;
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.aw_reads() -> 'words') = 2, '6: it falls last, after the name is taken from everything else');
	perform pg_temp.tr_committed();
	perform pg_temp.base_assert(pg_temp.aw_reads() #>> '{words,0,says}' = 'We close at four.' and jsonb_array_length(pg_temp.aw_reads() -> 'words') = 1 and pg_temp.aw_reads() #> '{takenBack,0}' @> '{"says":"I am back.","by":"Olga","takenBack":{"left":true}}',
		'6: and with a whole account its words go too: ' || pg_temp.aw_reads()::text);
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

create function pg_temp.aw_cut(p_binding jsonb, p_error text default 'Native provider bridge request failed (422) [code=THREAD_CUT_OFF]', p_number integer default 1) returns void language plpgsql as $$
begin
	perform pg_temp.cis_service(format('select to_jsonb(public.qorpera_complete_coding_turn(p_worker_id => %L, p_lease_token => %L, p_outcome => ''failed'', p_summary => ''It ended. [code=THREAD_CUT_OFF]''))',
		(pg_temp.tr_thread(p_number)).worker_id, pg_temp.tr_token(p_number)));
	perform pg_temp.c4_end_job((p_binding ->> 'runId')::uuid, 'failed');
	update public.qorpera_runner_jobs set last_error = p_error where run_id = (p_binding ->> 'runId')::uuid;
	perform pg_temp.tr_pass();
end $$;
update public.qorpera_threads set state = 'ended', why = 'Not in this part.' where number in (2, 3, 4);
savepoint aw_cut;

do $$
declare v_binding jsonb; v jsonb; v_cut integer; v_now record;
begin
	perform pg_temp.tr_two_wait();
	v_binding := pg_temp.tr_starts();
	perform pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.tr_yes(pg_temp.tr_hand_in('shop'));
	perform pg_temp.tr_merged('landed', '1', 'a');
	perform pg_temp.tr_dana(format('select public.qorpera_publish_surface(%L)', pg_temp.cis('shop')));
	perform pg_temp.tr_published('a');
	perform pg_temp.aw_cut(v_binding);
	perform pg_temp.base_assert((pg_temp.tr_round()).number = 2 and (pg_temp.tr_round()).cut_by_us and not (pg_temp.tr_round()).counted and (pg_temp.tr_round()).moved = '{}' and (pg_temp.tr_thread()).failed = 0 and (pg_temp.tr_thread()).empty = 0
		and (pg_temp.tr_thread()).rests_until is null and (pg_temp.tr_thread()).trouble is null and (pg_temp.tr_thread()).due = 'cut_off', '8: a round we cut off counts against nobody, and the next is due at once: ' || to_jsonb(pg_temp.tr_thread())::text);
	v_binding := pg_temp.tr_starts();
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.base_assert(v #>> '{round,reason}' = 'cut_off' and v ->> 'resumes' = 'conversation-1' and v -> 'resumesFrom' = '2', '8: it goes on from what was saved: ' || (v -> 'round')::text || (v -> 'resumesFrom')::text);
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((select moved = '{live}' from public.qorpera_thread_rounds where number = 3), '8: and what went live meanwhile is not lost: ' || to_jsonb(pg_temp.tr_round())::text);
end $$;
rollback to savepoint aw_cut;

do $$
declare v_binding jsonb; v_cut integer; v_now record;
begin
	perform pg_temp.tr_over(pg_temp.tr_starts());
	perform pg_temp.tr_pass();
	perform public.qorpera_thread_goes_back((pg_temp.tr_thread()).id, 'Three rounds moved nothing.', true, clock_timestamp());
	perform pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, ''What did you see?'')', (pg_temp.tr_thread()).id, extensions.gen_random_uuid()));
	for v_cut in 1 .. 4 loop
		update public.qorpera_threads set rests_until = clock_timestamp() - interval '1 second' where rests_until is not null;
		v_binding := pg_temp.tr_starts();
		perform pg_temp.base_assert((pg_temp.tr_round()).reason = 'words' and (pg_temp.tr_round()).by_person, '9: the word is not lost with the round: ' || to_jsonb(pg_temp.tr_round())::text);
		perform pg_temp.aw_cut(v_binding);
		perform pg_temp.base_assert(case when v_cut < 3 then (pg_temp.tr_thread()).due = 'words' and (pg_temp.tr_thread()).rests_until is null
			else (pg_temp.tr_thread()).due is null and (pg_temp.tr_thread()).rests_until - (pg_temp.tr_thread()).trouble_at = (array['10 minutes', '30 minutes']::interval[])[v_cut - 2] end and (pg_temp.tr_thread()).failed = 0,
			'9: cut off ' || v_cut || ' times in a row: ' || to_jsonb(pg_temp.tr_thread())::text);
	end loop;
	perform pg_temp.tr_dana(format('select public.qorpera_change_thread(%L, ''{"state":"at_work"}'')', (pg_temp.tr_thread()).id));
end $$;
rollback to savepoint aw_cut;

do $$
declare v_now record; v_cut integer;
begin
	for v_cut in 1 .. 3 loop perform pg_temp.aw_cut(pg_temp.tr_starts()); end loop;
	select * into v_now from public.qorpera_thread_now(pg_temp.tr_thread());
	perform pg_temp.base_assert(v_now.now = 'stopped' and v_now.why = 'Qorpera was restarted in the middle of its last 3 rounds.', '9: and after three it says what stands in its way: ' || v_now.now || ' ' || coalesce(v_now.why, ''));
	update public.qorpera_threads set rests_until = null;
	perform pg_temp.tr_over(pg_temp.tr_starts());
	perform pg_temp.tr_pass();
	update public.qorpera_threads set rests_until = null;
	perform pg_temp.aw_cut(pg_temp.tr_starts());
	perform pg_temp.base_assert((pg_temp.tr_thread()).due = 'cut_off', '9: a round that came to its end begins the count again: ' || to_jsonb(pg_temp.tr_thread())::text);
end $$;
rollback to savepoint aw_cut;

do $$
begin
	perform pg_temp.aw_cut(pg_temp.tr_starts(), 'Native provider bridge request failed (422) [code=NATIVE_CLAUDE_ENGINE:PROVIDER_FAILED]');
	perform pg_temp.base_assert((pg_temp.tr_thread()).failed = 1 and not (pg_temp.tr_round()).cut_by_us and (pg_temp.tr_thread()).rests_until is not null, '10: what the turn says of itself is not believed: ' || to_jsonb(pg_temp.tr_round())::text);
end $$;
rollback to savepoint aw_cut;

do $$
begin
	perform pg_temp.aw_cut(pg_temp.tr_starts(), 'The landing holds notes [code=THREAD_CUT_OFF].md, which nobody may change [code=LANDING_REFUSED]');
	perform pg_temp.base_assert((pg_temp.tr_thread()).failed = 1 and not (pg_temp.tr_round()).cut_by_us, '10: nor what a file is called: ' || to_jsonb(pg_temp.tr_round())::text);
end $$;
rollback to savepoint aw_cut;

create function pg_temp.aw_ends(p_binding jsonb, p_error text) returns text language plpgsql as $$
declare v_job public.qorpera_runner_jobs;
begin
	select * into v_job from public.qorpera_runner_jobs where run_id = (p_binding ->> 'runId')::uuid;
	set local session_replication_role = replica;
	insert into public.qorpera_run_operation_receipts(id, run_id, job_id, assignment_id, logical_operation_key, operation_kind, input_sha256, downstream_idempotency_sha256, status, result, completed_at)
	values (extensions.gen_random_uuid(), v_job.run_id, v_job.id, v_job.client_lease_id, 'looked-up', 'cloud_tool', repeat('a', 64), repeat('e', 64), 'completed', '{}', clock_timestamp());
	set local session_replication_role = origin;
	perform pg_temp.cis_service(format('select to_jsonb(public.qorpera_complete_coding_turn(p_worker_id => %L, p_lease_token => %L, p_outcome => ''failed'', p_summary => ''It ended.''))', (pg_temp.tr_thread()).worker_id, pg_temp.tr_token()));
	perform public.qorpera_terminalize_runner_attempt(v_job.id, 'failed', p_error, false);
	perform pg_temp.tr_pass();
	select * into v_job from public.qorpera_runner_jobs where id = v_job.id;
	return v_job.status || ' ' || v_job.last_error;
end $$;
savepoint aw_ends;
do $$
declare v text := pg_temp.aw_ends(pg_temp.tr_starts(), 'Native provider bridge request failed (422) [code=THREAD_CUT_OFF]');
begin
	perform pg_temp.base_assert(v = 'failed Native provider bridge request failed (422) [code=THREAD_CUT_OFF]; durable attempt output requires review', '11: a round that had begun ends with a sentence after the code: ' || v);
	perform pg_temp.base_assert((pg_temp.tr_round()).number = 1 and (pg_temp.tr_round()).cut_by_us and (pg_temp.tr_thread()).failed = 0 and (pg_temp.tr_thread()).due = 'cut_off', '11: and is known as cut off all the same: ' || to_jsonb(pg_temp.tr_round())::text);
end $$;
rollback to savepoint aw_ends;
do $$
declare v text := pg_temp.aw_ends(pg_temp.tr_starts(), 'Notes [code=THREAD_CUT_OFF]; durable attempt output requires review, says a file [code=LANDING_REFUSED]');
begin
	perform pg_temp.base_assert(v like '%[code=LANDING_REFUSED]; durable attempt output requires review' and not (pg_temp.tr_round()).cut_by_us and (pg_temp.tr_thread()).failed = 1, '11: the same words before another code are somebody''s text: ' || v);
end $$;
rollback to savepoint aw_cut;

rollback;
