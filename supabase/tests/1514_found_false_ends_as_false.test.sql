-- @fixture 1481_a_stranger_tries_it.test.sql until "savepoint st_ready;"

create function pg_temp.ff_says(p_session uuid, p_finding jsonb) returns text language plpgsql as $$
begin
	perform pg_temp.cis_service(format('select to_jsonb(public.qorpera_native_to_prove_false(%L, %L, %L, %L)::text)', pg_temp.clp_company(), p_session,
		(pg_temp.cis_session(p_session)).lease_token, p_finding));
	return 'ok';
exception when others then return sqlerrm;
end $$;
create function pg_temp.ff_strangers(p_session uuid) returns text language sql as $$
	select string_agg(title, ', ' order by created_at, id) from public.qorpera_surface_sessions where tries_session_id = p_session
$$;
create function pg_temp.ff_finding(p_session uuid) returns public.qorpera_to_prove_findings language sql as $$
	select * from public.qorpera_to_prove_findings where session_id = p_session order by found_at desc limit 1
$$;
savepoint ff_ready;

do $$
declare v_role text; v_name text;
begin
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		for v_name in select p.oid::regprocedure::text from pg_catalog.pg_proc as p where p.pronamespace = 'public'::regnamespace
			and (p.proname like 'qorpera\_to\_prove\_find%' or p.proname = 'qorpera_to_prove_found_line') loop
			perform pg_temp.base_assert(not has_function_privilege(v_role, v_name, 'execute'), v_role || ' calls ' || v_name);
		end loop;
		perform pg_temp.base_assert(not has_table_privilege(v_role, 'public.qorpera_to_prove_findings', 'select'), v_role || ' reads the findings');
	end loop;
	perform pg_temp.base_assert(not has_function_privilege('authenticated', 'public.qorpera_native_to_prove_false(uuid,uuid,uuid,jsonb)', 'execute'), 'a member calls no door of the agents');
end $$;

do $$
declare v_session uuid := pg_temp.cis('built')::uuid; v_turn jsonb; v_read jsonb;
begin
	v_turn := pg_temp.cis_turn(v_session);
	perform pg_temp.base_assert(pg_temp.ff_says(v_session, '{"saw":"Nobody finds it."}') = 'A finding needs saw and repeat', '1: a finding says how to see it');
	perform pg_temp.base_assert(pg_temp.ff_says(v_session, '{"instead":{"says":"A","shownWhen":"B"}}') like 'instead comes with%', '1: and another sentence comes only with one');
	perform pg_temp.cis_change(v_session, 'Range', '2', 'index.html');
	perform pg_temp.base_assert(pg_temp.ff_says(v_session, '{"saw":"The price is right in 7 of 32 cases.","repeat":"Run check/cases.mjs: it prints both counts.",
		"instead":{"says":"A visitor sees what it costs.","shownWhen":"Look."}}') like 'That is the sentence you found false%', '1: not the same again');
	perform pg_temp.base_assert(pg_temp.ff_says(v_session, '{"saw":"The price is right in 7 of 32 cases.","repeat":"Run check/cases.mjs: it prints both counts.",
		"instead":{"says":"The range shown holds the true price.","shownWhen":"Open the page: a range stands there."}}') = 'ok', '1: false, with what was seen');
	perform pg_temp.base_assert((pg_temp.tp_entry(1)).place = 'list' and (public.qorpera_to_prove_taker((pg_temp.tp_entry(1)).id)).id = v_session
		and (public.qorpera_to_prove_taker((pg_temp.tp_entry(2)).id)).id = v_session, '1: until a stranger has looked nobody else takes it');
	perform pg_temp.cis_done(v_turn, '2');

	perform pg_temp.base_assert((pg_temp.cis_session(v_session)).state = 'needs_input' and (pg_temp.cis_session(v_session)).current_activity = 'A stranger is looking at what it found'
		and pg_temp.ff_strangers(v_session) = 'A stranger looks at what was found', '2: a stranger looks at the finding, not at the sentence: ' || pg_temp.ff_strangers(v_session));
	perform pg_temp.cis_turn((pg_temp.st_stranger(v_session)).id);
	v_read := pg_temp.st_read((pg_temp.st_stranger(v_session)).id) -> 'toProve';
	perform pg_temp.base_assert(v_read = jsonb_build_object('kind', 'finding', 'says', 'A visitor sees what it costs.', 'saw', 'The price is right in 7 of 32 cases.',
		'repeat', 'Run check/cases.mjs: it prints both counts.', 'commitSha', repeat('2', 40)), '2: and is told how to see it: ' || v_read::text);
end $$;
rollback to savepoint ff_ready;

create function pg_temp.ff_found(p_instead boolean, p_change boolean default true) returns uuid language plpgsql as $$
declare v_session uuid := pg_temp.cis('built')::uuid; v_turn jsonb := pg_temp.cis_turn(v_session); v text;
begin
	if p_change then perform pg_temp.cis_change(v_session, 'Range', '2', 'index.html'); end if;
	v := pg_temp.ff_says(v_session, '{"saw":"The price is right in 7 of 32 cases.","repeat":"Run check/cases.mjs."}'::jsonb
		|| case when p_instead then '{"instead":{"says":"The range shown holds the true price.","shownWhen":"Open the page: a range stands there."}}'::jsonb else '{}' end);
	perform pg_temp.base_assert(v = 'ok', 'it says false: ' || v);
	perform pg_temp.cis_done(v_turn, case when p_change then '2' else '1' end);
	return v_session;
end $$;
savepoint ff_ready;

do $$
declare v_session uuid := pg_temp.ff_found(true); v_heard text;
begin
	perform pg_temp.st_tries(v_session, 'passed', 'I ran it: 7 of 32.');
	perform pg_temp.base_assert((pg_temp.tp_entry(1)).ended_as = 'false' and (pg_temp.tp_entry(1)).ended_by_session_id = v_session
		and (pg_temp.tp_entry(1)).ended_note = 'The price is right in 7 of 32 cases. A stranger saw the same: I ran it: 7 of 32.', '3: seen by a stranger too, it ends as false: '
		|| to_jsonb(pg_temp.tp_entry(1))::text);
	perform pg_temp.base_assert((pg_temp.cis_session(v_session)).state = 'needs_input' and pg_temp.ff_strangers(v_session) = 'A stranger looks at what was found, A stranger tries it'
		and (pg_temp.st_stranger(v_session)).prompt like 'The range shown holds the true price.%', '3: and what was changed on the way is tried by its own sentence: ' || pg_temp.ff_strangers(v_session));
	perform pg_temp.base_assert(pg_temp.st_hears() = '', '3: nobody is woken in between');
	perform pg_temp.st_tries(v_session, 'passed', 'The range is there.');
	perform pg_temp.base_assert((pg_temp.cis_session(v_session)).state = 'ready' and (pg_temp.tp_entry(2)).ended_as = 'proven'
		and (select count(*) = 1 from public.qorpera_surface_changes where session_id = v_session and status = 'staged'), '3: a good change waits for a yes, and has not failed');
	v_heard := pg_temp.st_hears();
	perform pg_temp.base_assert(v_heard = E'verified_ready: Found false, and a stranger saw the same: "A visitor sees what it costs." The price is right in 7 of 32 cases.'
		|| E'\nA stranger tried it, and it works. The range is there.', '3: the Co-Founder hears both, once: ' || v_heard);
	perform pg_temp.base_assert((select count(*) = 1 from public.qorpera_coding_session_turns as turn where turn.worker_id = (pg_temp.cis_session(v_session)).worker_id),
		'3: in one turn of work');
	perform pg_temp.base_assert(public.qorpera_to_prove_text(pg_temp.clp_company(), true) like '%1. A visitor sees what it costs. FALSE: The price is right in 7 of 32 cases.%',
		'3: and the list says so: ' || public.qorpera_to_prove_text(pg_temp.clp_company(), true));
	perform pg_temp.cis_all_paid('3');
end $$;
rollback to savepoint ff_ready;

do $$
declare v_session uuid := pg_temp.ff_found(true); v_heard text;
begin
	perform pg_temp.st_tries(v_session, 'failed', 'It prints 30 of 32.');
	perform pg_temp.base_assert((pg_temp.tp_entry(1)).place = 'list' and (pg_temp.tp_entry(1)).ended_as is null and (pg_temp.tp_entry(1)).fails = 0
		and (pg_temp.tp_entry(1)).last_seen = 'Called false, but a stranger did not see it: It prints 30 of 32.'
		and (public.qorpera_to_prove_taker((pg_temp.tp_entry(1)).id)).id is null, '4: what a stranger cannot see is no finding, and the entry is free again: ' || to_jsonb(pg_temp.tp_entry(1))::text);
	perform pg_temp.base_assert((pg_temp.cis_session(v_session)).state = 'needs_input' and not exists (select 1 from public.qorpera_surface_build_handbacks where session_id = v_session),
		'4: but it sends no work back: the change is tried all the same');
	perform pg_temp.st_tries(v_session, 'failed', 'No range.');
	perform pg_temp.base_assert((pg_temp.cis_session(v_session)).state = 'queued', '4: a change that does not work goes back for its own sake');
	perform pg_temp.st_builds(v_session, '3');
	perform pg_temp.st_tries(v_session, 'passed', 'Now it is there.');
	v_heard := pg_temp.st_hears();
	perform pg_temp.base_assert((pg_temp.cis_session(v_session)).state = 'ready' and v_heard like 'verified_ready: Called false, but a stranger did not see it: %A stranger tried it, and it works. Now it is there.',
		'4: and the no to the finding is none to the change: ' || v_heard);
end $$;
rollback to savepoint ff_ready;

do $$
declare v_session uuid := pg_temp.ff_found(false, false); v_heard text;
begin
	perform pg_temp.base_assert((pg_temp.st_stranger(v_session)).origin_ref ->> 'triesCommit' = repeat('1', 40), '5: with nothing changed the stranger looks at what is there');
	perform pg_temp.st_tries(v_session, 'passed', 'I saw it.');
	v_heard := pg_temp.st_hears();
	perform pg_temp.base_assert((pg_temp.tp_entry(1)).ended_as = 'false' and (pg_temp.cis_session(v_session)).state not in ('failed', 'needs_input', 'queued')
		and v_heard like 'verified_ready: Found false, and a stranger saw the same:%', '5: a finding alone is a whole piece of work: ' || (pg_temp.cis_session(v_session)).state || ' ' || v_heard);
end $$;
rollback to savepoint ff_ready;

do $$
declare v_session uuid := pg_temp.ff_found(false);
begin
	perform pg_temp.st_tries(v_session, 'passed', 'I saw it.');
	perform pg_temp.base_assert((pg_temp.cis_session(v_session)).state = 'ready' and pg_temp.ff_strangers(v_session) = 'A stranger looks at what was found',
		'6: a change without a sentence waits for a yes, untried: ' || (pg_temp.cis_session(v_session)).state);
end $$;
rollback to savepoint ff_ready;

do $$
declare v_session uuid := pg_temp.ff_found(true);
begin
	perform pg_temp.st_tries(v_session, null, null);
	perform pg_temp.base_assert((pg_temp.ff_finding(v_session)).same is null and (pg_temp.ff_finding(v_session)).looked_at is not null and (pg_temp.tp_entry(1)).ended_as is null
		and pg_temp.ff_strangers(v_session) like '%A stranger tries it', '7: a stranger who says nothing settles nothing, and holds up nothing');
end $$;
rollback to savepoint ff_ready;

do $$
declare v_session uuid := pg_temp.cis('built')::uuid; v_turn jsonb; v_heard text;
begin
	perform pg_temp.st_builds(v_session, '2');
	perform pg_temp.st_tries(v_session, 'failed', 'The price is wrong.');
	perform pg_temp.base_assert((select followup like '%If this shows that the sentence itself is false, do not try again: say so with toProveFalse.' from public.qorpera_surface_build_handbacks
		where session_id = v_session), '8: who is sent back is told the other way out');
	v_turn := pg_temp.cis_turn(v_session);
	perform pg_temp.base_assert(pg_temp.ff_says(v_session, '{"saw":"It is right in 7 of 32 cases.","repeat":"Run check/cases.mjs.",
		"instead":{"says":"The range shown holds the true price.","shownWhen":"Open the page: a range stands there."}}') = 'ok', '8: and takes it');
	perform pg_temp.base_assert((pg_temp.tp_entry(1)).ended_as = 'false' and (pg_temp.tp_entry(1)).ended_note like '%A stranger saw the same: The price is wrong.',
		'8: a stranger who tried the sentence and said no has seen it already');
	perform pg_temp.cis_done(v_turn, '2');
	perform pg_temp.base_assert(pg_temp.ff_strangers(v_session) = 'A stranger tries it, A stranger tries it' and (pg_temp.st_stranger(v_session)).prompt like 'The range shown%',
		'8: so nobody tries a refuted sentence twice: ' || pg_temp.ff_strangers(v_session));
	perform pg_temp.st_tries(v_session, 'failed', 'No range.');
	perform pg_temp.base_assert((pg_temp.cis_session(v_session)).state = 'queued', '8: the no to the old sentence does not count against the new one');
	perform pg_temp.st_builds(v_session, '3');
	perform pg_temp.st_tries(v_session, 'failed', 'Still no range.');
	v_heard := pg_temp.st_hears();
	perform pg_temp.base_assert((pg_temp.cis_session(v_session)).state = 'failed' and v_heard like 'verification_failed: Found false, and a stranger saw the same:%Two strangers tried it%',
		'8: and what was found is told even when the change fails: ' || v_heard);
end $$;
rollback to savepoint ff_ready;

do $$
declare v_run jsonb; v_session uuid; v_turn jsonb;
begin
	update public.qorpera_surface_sessions set state = 'discarded' where id = pg_temp.cis('built')::uuid;
	update public.qorpera_fill_places_companies set sentences_by = 'session';
	v_run := pg_temp.tp_check_in();
	v_session := pg_temp.tp_starts(v_run, 'On its own', null);
	perform pg_temp.cwf_end(v_run);
	v_turn := pg_temp.cis_turn(v_session);
	perform pg_temp.base_assert(pg_temp.st_own(v_session, 'A visitor can pay.') = 'ok', '9: a session with its own sentence');
	perform pg_temp.cis_change(v_session, 'Pay', '2', 'index.html');
	perform pg_temp.base_assert(pg_temp.ff_says(v_session, '{"saw":"No bank answers.","repeat":"Press Pay."}') = 'ok', '9: finds it false');
	perform pg_temp.base_assert(pg_temp.ff_says(v_session, '{"instead":{"says":"A visitor sees why he cannot pay yet.","shownWhen":"Press Pay: it says so."}}') = 'ok',
		'9: and may say afterwards what the change does');
	perform pg_temp.cis_done(v_turn, '2');
	perform pg_temp.st_tries(v_session, 'failed', 'It did pay.');
	perform pg_temp.base_assert((select place = 'drawer' and last_seen like 'Called false, but%' from public.qorpera_to_prove where says = 'A visitor can pay.'),
		'9: what was no finding goes to the drawer, where sessions write their own');
	perform pg_temp.st_tries(v_session, 'passed', 'It says so.');
	perform pg_temp.base_assert((pg_temp.cis_session(v_session)).state = 'ready', '9: the change is done');
	perform pg_temp.st_hears();

	v_run := pg_temp.tp_check_in();
	v_session := pg_temp.tp_starts(v_run, 'No other sentence', null);
	perform pg_temp.cwf_end(v_run);
	v_turn := pg_temp.cis_turn(v_session);
	perform pg_temp.st_own(v_session, 'A visitor can call.');
	perform pg_temp.cis_change(v_session, 'Call', '3', 'call.html');
	perform pg_temp.base_assert(pg_temp.ff_says(v_session, '{"saw":"Nobody answers.","repeat":"Look at the page."}') = 'ok', '10: another finds its own false');
	perform pg_temp.cis_done(v_turn, '3');
	perform pg_temp.st_tries(v_session, 'passed', 'Nobody does.');
	perform pg_temp.base_assert((pg_temp.cis_session(v_session)).state = 'ready', '10: and owes no other sentence to end well: ' || (pg_temp.cis_session(v_session)).state);
end $$;

rollback;
