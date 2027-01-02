-- @fixture 1516_agent_threads.test.sql until "savepoint tr_ready;"
savepoint tt_ready;
do $$
declare v_role text; v jsonb; v_hand_in public.qorpera_thread_hand_ins%rowtype; v_read text := format('select public.qorpera_read_thing_threads(%L)', pg_temp.cis('shop'));
begin
	foreach v_role in array array['anon', 'service_role', 'qorpera_secret_broker'] loop
		perform pg_temp.base_assert(not has_function_privilege(v_role, 'public.qorpera_read_thing_threads(uuid)', 'execute'), v_role || ' reads no threads of a thing'); end loop;
	perform pg_temp.base_assert(pg_temp.tr_dana(v_read) -> 'threads' = '[]', 'nobody has worked on it yet');
	perform public.qorpera_thread_begins(pg_temp.clp_company(), pg_temp.cis_dana(), 'Dana', 'People nearby find us by themselves.', 'Being found', null);
	perform pg_temp.tr_two_wait();
	v_hand_in := pg_temp.tr_hand_in('shop');
	v := pg_temp.tr_dana(v_read);
	perform pg_temp.base_assert(v = jsonb_build_object('schema', 'qorpera.thing-threads/v1', 'threads', jsonb_build_array(jsonb_build_object('threadId', v_hand_in.thread_id, 'sessionIds', jsonb_build_array(v_hand_in.session_id)))),
		'the thread that made something for it, with its session, and no other: ' || v::text);
	perform pg_temp.base_assert(pg_temp.cis_error(format('select pg_temp.cis_member(%L, %L)', extensions.gen_random_uuid(), v_read)) is not null, 'nobody outside the company reads it');
	perform pg_temp.base_assert(pg_temp.cis_error(format('select pg_temp.cis_member(%L, %L)', pg_temp.cis_dana(), format('select public.qorpera_read_thing_threads(%L)', extensions.gen_random_uuid()))) is not null, 'nor a thing that is not there');
end $$;
do $$
declare v_hand_in public.qorpera_thread_hand_ins%rowtype := pg_temp.tr_hand_in('shop'); v_head text; v text; v_case record;
begin
	select change.head_sha into v_head from public.qorpera_surface_changes as change where change.id = v_hand_in.change_id;
	update public.qorpera_surfaces set auto_publish = true where id = v_hand_in.surface_id;
	for v_case in select * from (values ('{}'::jsonb, 'nothing'), (jsonb_build_object(v_hand_in.change_id, repeat('9', 40)), 'another version'), (jsonb_build_object(extensions.gen_random_uuid(), v_head), 'another change'),
		(jsonb_build_object(v_hand_in.change_id, v_head, extensions.gen_random_uuid(), v_head), 'more than there is')) as item(shown, says) loop
		foreach v in array array['true', 'false'] loop
			perform pg_temp.base_assert(pg_temp.cis_error(format('select pg_temp.cis_member(%L, %L)', pg_temp.cis_dana(), format('select public.qorpera_answer_shown_work(%L, %L, %s)', v_hand_in.session_id, v_case.shown, v)))
				like '%changed since it was shown%', 'a card that showed ' || v_case.says || ' answers nothing'); end loop; end loop;
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'waiting', 'and it still waits');
	perform pg_temp.tr_dana(format('select public.qorpera_answer_shown_work(%L, %L, true)', v_hand_in.session_id, jsonb_build_object(v_hand_in.change_id, v_head)));
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'landing', 'a yes to what was shown lands it, also where a yes publishes by itself: ' || (pg_temp.tr_hand_in('shop')).state);
	perform pg_temp.base_assert(pg_temp.cis_error(format('select pg_temp.cis_member(%L, %L)', pg_temp.cis_dana(), format('select public.qorpera_answer_shown_work(%L, %L, false)', v_hand_in.session_id, jsonb_build_object(v_hand_in.change_id, v_head))))
		like '%changed since it was shown%', 'and a no that comes too late changes nothing');
	v_hand_in := pg_temp.tr_hand_in('portal');
	select change.head_sha into v_head from public.qorpera_surface_changes as change where change.id = v_hand_in.change_id;
	perform pg_temp.tr_dana(format('select public.qorpera_answer_shown_work(%L, %L, false, %L)', v_hand_in.session_id, jsonb_build_object(v_hand_in.change_id, v_head), ' Too blue. '));
	perform pg_temp.base_assert((pg_temp.tr_hand_in('portal')).state = 'dropped' and (pg_temp.tr_hand_in('portal')).last_word like '%Too blue.%', 'a no to what was shown drops it, and the thread hears why: ' || (pg_temp.tr_hand_in('portal')).last_word);
end $$;
rollback to savepoint tt_ready;
do $$
declare v_binding jsonb; v jsonb; v_shop jsonb; v_thread uuid := (pg_temp.tr_thread()).id; v_read text := format('select public.qorpera_read_thread(%L)', (pg_temp.tr_thread()).id);
begin
	perform pg_temp.base_assert(pg_temp.tr_dana(v_read) #> '{thread,waits}' = '[]', 'nothing waits yet');
	perform pg_temp.tr_two_wait();
	v := pg_temp.tr_dana(v_read);
	select item.value into v_shop from jsonb_array_elements(v -> 'handIns') as item(value) where item.value #>> '{thing,slug}' = 'shop';
	perform pg_temp.base_assert(jsonb_array_length(v_shop -> 'holds') = 1 and v_shop -> 'holds' @> '[{"title":"Work 2","saw":"I saw it."}]', 'a hand-in holds what was tried, with what was seen: ' || (v_shop -> 'holds')::text);
	perform pg_temp.base_assert(jsonb_array_length(v #> '{thread,waits}') = 2 and v #> '{thread,waits}' @> jsonb_build_array(jsonb_build_object('handInId', v_shop ->> 'handInId', 'title', 'Work 2', 'before', 0, 'since', v_shop #>> '{holds,0,at}')),
		'and the thread says what waits, and since when: ' || (v #> '{thread,waits}')::text);
	v_binding := pg_temp.tr_starts();
	perform pg_temp.tr_hands(v_binding, 'shop', '4', 'The website says where we are.');
	perform pg_temp.tr_hands(v_binding, 'shop', '5', 'The website has a map.');
	perform pg_temp.tr_over(v_binding, 'Two more.');
	perform pg_temp.tr_tries((pg_temp.tr_hand_in('shop')).session_id, 'passed', 'I found the street.');
	perform pg_temp.tr_committed();
	v := pg_temp.tr_dana(v_read);
	select item.value into v_shop from jsonb_array_elements(v -> 'handIns') as item(value) where item.value #>> '{thing,slug}' = 'shop';
	perform pg_temp.base_assert((select jsonb_agg(jsonb_build_array(piece.value -> 'title', piece.value -> 'saw') order by piece.place) from jsonb_array_elements(v_shop -> 'holds') with ordinality as piece(value, place))
		= '[["Work 2","I saw it."],["Work 4",null],["Work 5","I found the street."]]', 'handed in again with more in it, it holds all of it, the oldest first, and says what nobody tried by itself: ' || (v_shop -> 'holds')::text);
	perform pg_temp.base_assert(v #> '{thread,waits}' @> '[{"title":"Work 5","before":2}]', 'and the thread counts the same');
	perform pg_temp.base_assert((select jsonb_agg(piece.value -> 'headSha' order by piece.place) from jsonb_array_elements(v_shop -> 'holds') with ordinality as piece(value, place))
		= jsonb_build_array(repeat('2', 40), null, repeat('5', 40)), 'with the commit of each that a stranger saw: that is what may come back after a no');
	perform pg_temp.base_assert(exists (select 1 from jsonb_array_elements(pg_temp.tr_dana(format('select public.qorpera_read_company_sessions(%L)', pg_temp.clp_company())) -> 'made') as made(value)
		where made.value ->> 'slug' = 'shop' and made.value ->> 'threadId' = v_thread::text), 'a thing says which thread made its last version');
end $$;
rollback to savepoint tt_ready;
do $$
declare v jsonb; v_other uuid; v_said text; v_unknown text; v_read text := format('select public.qorpera_read_thread(%L)', (pg_temp.tr_thread()).id);
begin
	select member.user_id into v_other from public.qorpera_profile_members as member where member.profile_id = pg_temp.clp_company() and member.user_id <> pg_temp.cis_dana() and member.role <> 'viewer' limit 1;
	update public.qorpera_threads set state = 'back', why = 'Ten rounds moved nothing.', due = null, due_at = null, due_binding = null, rests_until = null where id = (pg_temp.tr_thread()).id;
	v := pg_temp.tr_dana(v_read) -> 'thread';
	perform pg_temp.base_assert(v ->> 'now' = 'back' and v ->> 'needsYou' = '1' and v ->> 'whyCode' = 'other', 'a thread that gives its goal back needs whoever pays for it: ' || v::text);
	if v_other is not null then
		v := pg_temp.cis_member(v_other, v_read) -> 'thread';
		perform pg_temp.base_assert(v ->> 'now' = 'back' and v ->> 'needsYou' = '0', 'and nobody else: ' || v::text);
	end if;
	select string_agg(said.says, ' | ') into v_unknown from (select distinct replace(found.part[1], '''''', '''') as says
		from regexp_matches(pg_get_functiondef('public.qorpera_thread_cannot_work(public.qorpera_threads,timestamptz)'::regprocedure), '(?:return|then|else|\|\|) (?:p_thread\.started_by \|\| )?''((?:[^'']|'''')+)''', 'g') as found(part)) as said
	where said.says ~ '^[A-Z''].*' and said.says !~ '^FM' and said.says <> ' until ' and public.qorpera_thread_why_code(case when starts_with(said.says, '''') then 'Dana' || said.says else said.says end) = 'other';
	perform pg_temp.base_assert(v_unknown is null, 'every reason the database has for standing has a code of its own: ' || coalesce(v_unknown, ''));
	perform pg_temp.base_assert(pg_get_functiondef('public.qorpera_thread_now(public.qorpera_threads)'::regprocedure) ~ 'Could not start since %s: ' and public.qorpera_thread_why_code('Could not start since 9:40: busy. Tries again 10:10.') = 'could_not_start'
		and pg_get_functiondef('public.qorpera_thread_now(public.qorpera_threads)'::regprocedure) ~ 'No machine has taken its turn yet\.', 'and so do those a thread has of its own');
	select count(*)::text into v_said from regexp_matches(pg_get_functiondef('public.qorpera_thread_cannot_work(public.qorpera_threads,timestamptz)'::regprocedure), '(?:return|then|else) ''[A-Z]', 'g');
	perform pg_temp.base_assert(v_said::integer >= 9, 'the reasons were found in the function: ' || v_said);
end $$;
rollback to savepoint tt_ready;
rollback;
