-- @fixture 1555_a_preview_that_does_not_open.test.sql until "savepoint po_ready;"
create function pg_temp.lo_list(p_user uuid default pg_temp.cis_dana()) returns jsonb language sql as $$
	select pg_temp.cis_member(p_user, format('select public.qorpera_read_threads(%L)', pg_temp.clp_company())) #> '{threads,0}'
$$;
-- WHY: what the page decides by: what needs this person, what waits for a yes, what nobody can open, where the thread stands and why.
create function pg_temp.lo_says(p_user uuid default pg_temp.cis_dana()) returns text language sql as $$
	select format('needs %s, waits [%s], shut [%s], %s %s', list ->> 'needsYou', (select string_agg(piece.value ->> 'title', ',') from jsonb_array_elements(list -> 'waits') as piece(value)),
		(select string_agg((piece.value ->> 'title') || ' ' || (piece.value ->> 'kind'), ',') from jsonb_array_elements(list -> 'cannotOpen') as piece(value)), list ->> 'now', coalesce(list ->> 'whyCode', '-'))
	from pg_temp.lo_list(p_user) as list
$$;
create function pg_temp.lo_company() returns text language sql as $$
	select case when pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_company_sessions(%L)', pg_temp.clp_company())) #>> '{still,why}' = 'waits' then 'the company waits' else 'the company goes on' end
$$;
create function pg_temp.lo_fails(p_error text) returns uuid language plpgsql as $$
declare v_preview uuid := pg_temp.po_opens(array[(pg_temp.tr_hand_in('shop')).change_id]);
begin
	perform pg_temp.po_ends(v_preview, 'failed', p_error);
	return v_preview;
end $$;
create function pg_temp.lo_counts() returns text language sql as $$
	select format('%s %s, empty %s, waited %s, %s, %s', round.ended_as, round.moved, thread.empty, thread.waited, thread.state,
		case when thread.rests_until is null then 'goes on' when not isfinite(thread.rests_until) then 'stands' when thread.rests_until > clock_timestamp() then 'rests' else 'goes on' end)
	from pg_temp.tr_thread() as thread cross join pg_temp.tr_round() as round
$$;
-- WHY: the sentence has come true once, so a new version with the same one moves nothing by itself, and two rounds since then moved nothing. One more that counts as nothing takes the goal back.
create function pg_temp.lo_nearly_back() returns void language plpgsql as $$
begin
	perform pg_temp.po_waits('2'); perform pg_temp.lo_fails(pg_temp.po_starts_not()); perform pg_temp.tr_pass();
	perform pg_temp.tr_adds(null, null); perform pg_temp.tr_adds(null, null);
	perform pg_temp.po_is('two rounds moved nothing', pg_temp.lo_counts(), 'nothing {}, empty 2, waited 0, at_work, rests');
end $$;
savepoint lo_ready;

do $$
declare v_hand_in public.qorpera_thread_hand_ins := pg_temp.po_waits('2'); v_error text; v_preview uuid; v jsonb; v_i integer; v_reader constant uuid := '15610000-0000-4000-8000-000000000001';
begin
	insert into auth.users(id, email) values (v_reader, 'reader@example.test');
	insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role) values (pg_temp.clp_company(), v_reader, 'reader@example.test', 'Rita', 'viewer');
	perform pg_temp.tr_pass(); update public.qorpera_threads set due = null, due_at = null, due_binding = null, rests_until = clock_timestamp() + interval '1 hour', waited = 1;
	perform pg_temp.po_is('1: what waits for a yes needs a person', pg_temp.lo_says() || ', ' || pg_temp.lo_company(), 'needs 1, waits [Work 2], shut [], needs_you other, the company waits');
	foreach v_error in array array['APP_HOST_NOT_AVAILABLE', 'PREVIEW_BUILD_NO_HOURS', 'PREVIEW_BUILD_NO_MACHINE', E'PREVIEW_BUILD_FAILED\nIt could not be uploaded. [code=PREVIEW_EDGE_UPLOAD_FAILED]', 'APP_HOST_DEPLOY_FAILED_409'] loop
		v_preview := pg_temp.lo_fails(v_error);
		v := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_thread(%L)', v_hand_in.thread_id));
		perform pg_temp.base_assert(pg_temp.lo_list() -> 'cannotOpen' = jsonb_build_array((v #> '{handIns,0,cannotOpen}') || jsonb_build_object('handInId', v_hand_in.id, 'title', 'Work 2')) and v #> '{thread,cannotOpen}' = pg_temp.lo_list() -> 'cannotOpen',
			'2: the list says the same as the card, and whose it is: ' || pg_temp.lo_says());
		perform pg_temp.po_is('2: and that it waits for nobody: ' || v_error, regexp_replace(pg_temp.lo_says(), 'Work 2 [a-z_]+', 'Work 2') || ', ' || pg_temp.lo_company(), 'needs 0, waits [], shut [Work 2], rests cannot_open, the company goes on');
	end loop;
	perform pg_temp.po_is('2: a reader sees it too', pg_temp.lo_says(v_reader), 'needs 0, waits [], shut [Work 2 unknown], rests cannot_open');
	perform public.qorpera_thread_adds(v_hand_in.thread_id, jsonb_build_object('kind', 'asked', 'from_kind', 'thread', 'from_name', 'Booking', 'says', 'Which hours are right?', 'ask_id', extensions.gen_random_uuid(), 'options', '[]'::jsonb));
	perform pg_temp.po_is('3: a question of the thread still needs its member, and is the only thing that does', pg_temp.lo_says() || ', ' || (pg_temp.lo_list() ->> 'nowWhy'),
		'needs 1, waits [], shut [Work 2 unknown], needs_you other, Which hours are right? Nobody has been able to open "Work 2" yet, and nobody can say yes to it until then.');
	perform pg_temp.po_ends(pg_temp.po_opens(array[v_hand_in.change_id]), 'ready');
	perform pg_temp.po_is('3: once it opens it waits for a yes like any other', pg_temp.lo_says() || ', ' || pg_temp.lo_company(), 'needs 2, waits [Work 2], shut [], needs_you other, the company waits');
end $$;
rollback to savepoint lo_ready;

do $$
declare v_i integer; v_says text;
begin
	perform pg_temp.po_waits('2'); perform pg_temp.lo_fails('APP_HOST_NOT_AVAILABLE'); perform pg_temp.tr_pass();
	for v_i in 1 .. 3 loop
		perform pg_temp.tr_adds(null, null);
		perform pg_temp.po_is('4: what nobody can open is not held against the thread: ' || v_i, pg_temp.lo_counts(), format('nothing {}, empty 0, waited %s, at_work, %s', v_i, case when v_i = 3 then 'stands' else 'rests' end));
	end loop;
	select entry.says into v_says from public.qorpera_thread_entries as entry where entry.kind = 'round_ended' order by entry.seq desc limit 1;
	perform pg_temp.base_assert(v_says like 'This round moved nothing. Nobody has been able to open "Work 2" yet, and nobody can say yes to it until then.%you stand until that has changed.%', '4: and it reads what stands in its way: ' || v_says);
	perform pg_temp.po_is('4: nobody is asked for an answer that nobody can give', pg_temp.lo_says() || ', ' || (pg_temp.lo_list() ->> 'nowWhy'),
		'needs 0, waits [], shut [Work 2 our_server], rests cannot_open, Nobody has been able to open "Work 2" yet, and nobody can say yes to it until then. It stands until then.');
end $$;
rollback to savepoint lo_ready;

do $$
begin
	perform pg_temp.tr_two_wait();
	perform pg_temp.lo_fails('APP_HOST_NOT_AVAILABLE');
	perform pg_temp.tr_pass(); update public.qorpera_threads set due = null, due_at = null, due_binding = null, rests_until = clock_timestamp() + interval '1 hour', waited = 1;
	perform pg_temp.po_is('5: of two, one waits for a yes and the other can be opened by nobody', pg_temp.lo_says() || ', ' || pg_temp.lo_company(), 'needs 1, waits [Work 3], shut [Work 2 our_server], needs_you other, the company waits');
	perform pg_temp.base_assert(pg_temp.lo_list() ->> 'nowWhy' ~ '^Waits for a yes: "Work 3" since [^"]* UTC[.] Nobody has been able to open "Work 2" yet, and nobody can say yes to it until then[.]$', '5: and the sentence keeps them apart: ' || (pg_temp.lo_list() ->> 'nowWhy'));
end $$;
rollback to savepoint lo_ready;

do $$
declare v_head text; v_other constant uuid := '15610000-0000-4000-8000-000000000002';
begin
	insert into auth.users(id, email) values (v_other, 'other@example.test');
	insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role) values (pg_temp.clp_company(), v_other, 'other@example.test', 'Kim', 'admin');
	foreach v_head in array array['2', '3', '4'] loop
		perform pg_temp.po_waits(v_head); perform pg_temp.lo_fails(pg_temp.po_starts_not());
		if v_head = '2' then perform pg_temp.po_is('6: what does not start is its agent''s to mend, and needs nobody', regexp_replace(pg_temp.lo_says(), ' [a-z_]+ [a-z_-]+$', ''), 'needs 0, waits [], shut [Work 2 does_not_start],'); end if;
	end loop;
	perform pg_temp.po_is('6: after three the thread waits for a word of its member', pg_temp.lo_says() || ', ' || (pg_temp.lo_list() ->> 'whyOwn'), 'needs 1, waits [], shut [Work 4 does_not_start], back back_not_starting, The last time: Nothing answered on the app''s address within the time.');
	perform pg_temp.po_is('6: and of nobody else', pg_temp.lo_says(v_other), 'needs 0, waits [], shut [Work 4 does_not_start], back back_not_starting');
	perform pg_temp.po_is('6: a full stop in the title cuts nothing', public.qorpera_thread_why_own('Three versions in a row of "Booking 1.2. New" were built and do not start. The last time: It says 500.'), 'The last time: It says 500.');
	perform pg_temp.po_is('6: nor in what other threads say', public.qorpera_thread_why_own('Three rounds moved nothing. I do not know your hours. Say them.'), 'I do not know your hours. Say them.');
end $$;
rollback to savepoint lo_ready;

do $$
declare v_hand_in public.qorpera_thread_hand_ins;
begin
	perform pg_temp.lo_nearly_back();
	v_hand_in := pg_temp.po_waits('3');
	perform pg_temp.po_is('7: nobody has said yes to what was only tried', coalesce(v_hand_in.yes_at::text, 'nobody'), 'nobody');
	perform pg_temp.tr_yes(v_hand_in);
	perform pg_temp.tr_pass();
	perform pg_temp.po_is('7: the yes before the count: the round has moved something', pg_temp.lo_counts() || ', ' || (pg_temp.tr_hand_in('shop')).state, 'moved {approved}, empty 0, waited 0, at_work, goes on, landing');
end $$;
savepoint lo_lands;
do $$
declare v_i integer;
begin
	for v_i in 1 .. 3 loop
		perform pg_temp.tr_adds(null, null);
		perform pg_temp.po_is('8: until it is in, a round that moves nothing is not held against the thread, and it rests: ' || v_i, pg_temp.lo_counts(), format('nothing {}, empty 0, waited %s, at_work, %s', v_i, case when v_i = 3 then 'stands' else 'rests' end));
		perform pg_temp.tr_pass();
		perform pg_temp.po_is('8: nothing begins before its rest is over', coalesce((pg_temp.tr_thread()).due, 'nothing'), 'nothing');
	end loop;
	perform pg_temp.po_is('8: and the list says what it waits for', pg_temp.lo_says() || ', ' || (pg_temp.lo_list() ->> 'nowWhy'), 'needs 0, waits [], shut [], rests on_its_way, Approved and on its way in: "Work 3". It stands until then.');
	perform pg_temp.tr_merged('landed', '1', 'a'); perform pg_temp.tr_pass();
	perform pg_temp.po_is('8: once it is in, it goes on at once', (pg_temp.tr_thread()).due || ' ' || (pg_temp.tr_thread()).waited, 'place 0');
end $$;
rollback to savepoint lo_lands;
do $$
begin
	perform pg_temp.tr_adds(null, null); perform pg_temp.tr_adds(null, null); perform pg_temp.tr_adds(null, null);
	perform pg_temp.tr_merged('failed', '1', 'a'); perform pg_temp.tr_pass();
	perform pg_temp.po_is('9: what could not land waits for a yes again, and somebody is told', (pg_temp.tr_hand_in('shop')).state || ', ' || pg_temp.lo_says(), 'waiting, needs 1, waits [Work 3], shut [], needs_you other');
end $$;
rollback to savepoint lo_ready;

do $$
declare v_hand_in public.qorpera_thread_hand_ins; v_binding jsonb;
begin
	perform pg_temp.lo_nearly_back();
	v_hand_in := pg_temp.po_waits('3');
	perform pg_temp.tr_pass();
	perform pg_temp.po_is('10: the count before the yes: the round waits', pg_temp.lo_counts(), 'nothing {}, empty 2, waited 1, at_work, rests');
	perform pg_temp.tr_yes(v_hand_in); perform pg_temp.tr_pass();
	perform pg_temp.po_is('10: the yes sets the thread to work', (pg_temp.tr_thread()).due || ', empty ' || (pg_temp.tr_thread()).empty || ', waited ' || (pg_temp.tr_thread()).waited, 'place, empty 0, waited 0');
	v_binding := pg_temp.tr_starts(); perform pg_temp.tr_over(v_binding); perform pg_temp.tr_pass();
	perform pg_temp.po_is('10: and the round after it finds that something has moved, as in the other order', pg_temp.lo_counts() || ', ' || (pg_temp.tr_hand_in('shop')).state, 'moved {approved}, empty 0, waited 0, at_work, goes on, landing');
end $$;
rollback to savepoint lo_ready;

do $$
declare v_binding jsonb; v_hand_in public.qorpera_thread_hand_ins;
begin
	perform pg_temp.lo_nearly_back();
	update public.qorpera_threads set rests_until = null; v_binding := pg_temp.tr_starts();
	perform pg_temp.tr_calls(v_binding, 'qorpera_thread_asks', '{"p_key":"q1","p_question":{"text":"May one book on a Sunday?","options":[]}}');
	perform pg_temp.tr_over(v_binding); perform pg_temp.tr_pass();
	perform pg_temp.po_is('11: a round that only asks decides nothing', (pg_temp.tr_round()).ended_as || ' ' || (pg_temp.tr_thread()).empty, 'passed_on 2');
	v_hand_in := pg_temp.po_waits('3'); perform pg_temp.tr_yes(v_hand_in); perform pg_temp.tr_pass();
	perform pg_temp.po_is('11: and the yes after it speaks for both', pg_temp.lo_counts() || ', ' || (select round.ended_as from public.qorpera_thread_rounds as round where round.number = (pg_temp.tr_round()).number - 1), 'moved {approved}, empty 0, waited 0, at_work, goes on, passed_on');
end $$;
rollback to savepoint lo_ready;

do $$
declare v_hand_in public.qorpera_thread_hand_ins;
begin
	perform pg_temp.lo_nearly_back();
	v_hand_in := pg_temp.po_waits('3'); perform pg_temp.tr_yes(v_hand_in); perform pg_temp.tr_merged('landed', '1', 'a'); perform pg_temp.tr_pass();
	perform pg_temp.po_is('12: nor is it held against it when it is in already and nobody has published it', pg_temp.lo_counts() || ', ' || (pg_temp.tr_hand_in('shop')).state, 'moved {approved}, empty 0, waited 0, at_work, goes on, landed');
	perform pg_temp.tr_adds(null, null);
	perform pg_temp.po_is('12: but it counts once', pg_temp.lo_counts(), 'nothing {}, empty 1, waited 0, at_work, rests');
end $$;
rollback to savepoint lo_ready;

do $$
declare v_hand_in public.qorpera_thread_hand_ins; v_yes_first boolean;
begin
	foreach v_yes_first in array array[true, false] loop
		begin
			perform pg_temp.lo_nearly_back();
			v_hand_in := pg_temp.po_waits('3');
			if not v_yes_first then perform pg_temp.tr_pass(); end if;
			perform pg_temp.tr_yes(v_hand_in); perform pg_temp.tr_pass();
			if not v_yes_first then perform pg_temp.tr_merged('landed', '1', 'a'); perform pg_temp.tr_adds(null, null); end if;
			perform pg_temp.po_is('13: the yes counts in the round it falls in: ' || v_yes_first, (pg_temp.tr_round()).moved::text || ' ' || (pg_temp.tr_hand_in('shop')).state, '{approved} ' || case when v_yes_first then 'landing' else 'landed' end);
			if v_yes_first then perform pg_temp.tr_merged('landed', '1', 'a'); end if;
			perform pg_temp.tr_adds(null, null);
			perform pg_temp.po_is('13: that the work has landed is no second yes: ' || v_yes_first, pg_temp.lo_counts() || ', ' || (pg_temp.tr_hand_in('shop')).state, 'nothing {}, empty 1, waited 0, at_work, rests, landed');
			perform pg_temp.tr_dana(format('select public.qorpera_publish_surface(%L)', pg_temp.cis('shop'))); perform pg_temp.tr_published('a');
			perform pg_temp.tr_adds(null, null);
			perform pg_temp.po_is('13: that it is live counts as it always has, and the yes no more: ' || v_yes_first, pg_temp.lo_counts() || ', ' || (pg_temp.tr_hand_in('shop')).state, 'moved {live}, empty 0, waited 0, at_work, goes on, live');
			perform pg_temp.tr_adds(null, null);
			perform pg_temp.po_is('13: and only once: ' || v_yes_first, pg_temp.lo_counts(), 'nothing {}, empty 1, waited 0, at_work, rests');
			raise exception 'undone' using errcode = 'LO000';
		exception when sqlstate 'LO000' then null; end;
	end loop;
end $$;
rollback to savepoint lo_ready;

do $$
declare v_role text; v_call text;
begin
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		foreach v_call in array array['public.qorpera_thread_shut(public.qorpera_threads)', 'public.qorpera_thread_lands(uuid)', 'public.qorpera_thread_held_up(uuid)'] loop
			perform pg_temp.base_assert(not has_function_privilege(v_role, v_call, 'execute'), '14: ' || v_role || ' may call ' || v_call); end loop; end loop;
end $$;
rollback;
