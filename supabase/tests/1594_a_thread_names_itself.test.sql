-- @fixture 1516_agent_threads.test.sql until "savepoint tr_ready;"
create function pg_temp.tn_is(p_what text, p_is text, p_ought text) returns void language sql as $$ select pg_temp.base_assert(p_is is not distinct from p_ought, p_what || ': ' || coalesce(p_is, 'null') || ' and not ' || coalesce(p_ought, 'null')) $$;
create function pg_temp.tn_names(p_binding jsonb, p_name text) returns text language sql as $$
	select coalesce(said ->> 'name', said ->> 'refused', said ->> 'state') from (select pg_temp.tr_calls(p_binding, 'qorpera_thread_names_itself', jsonb_build_object('p_name', p_name)) as said) as call
$$;
create function pg_temp.tn_turn(p_binding jsonb) returns text language sql as $$
	select concat_ws(' ', '"' || (turn #>> '{thread,name}') || '"', turn #>> '{thread,nameFrom}', turn #>> '{thread,nameWanted}') from (select pg_temp.tr_calls(p_binding, 'qorpera_thread_turn') as turn) as call
$$;
create function pg_temp.tn_page(p_number integer default 1) returns text language sql as $$
	select '"' || (told #>> '{name}') || '" ' || (told #>> '{nameFrom}') from (select public.qorpera_thread_summary(pg_temp.tr_thread(p_number), pg_temp.cis_dana()) as told) as summary
$$;
create function pg_temp.tn_changes(p_change jsonb) returns text language sql as $$
	select pg_temp.cis_member_error(pg_temp.cis_dana(), format('select public.qorpera_change_thread(%L, %L)', (pg_temp.tr_thread()).id, p_change))
$$;
create function pg_temp.tn_begins(p_goal text, p_name text default null) returns text language plpgsql as $$
declare v_id uuid := public.qorpera_thread_begins(pg_temp.clp_company(), pg_temp.cis_dana(), 'Dana', p_goal, p_name, null);
begin
	return (select '"' || begun.name || '" ' || begun.name_from from public.qorpera_threads as begun where begun.id = v_id);
end $$;
create function pg_temp.tn_again() returns jsonb language plpgsql as $$
begin
	perform pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, ''Go on.'')', (pg_temp.tr_thread()).id, extensions.gen_random_uuid())); perform pg_temp.tr_pass();
	return pg_temp.tr_starts();
end $$;
select pg_temp.tn_is('0: a name given at the start is the member''s', pg_temp.tn_page(), '"Booking" member');
savepoint tn_named;
update public.qorpera_threads set name = public.qorpera_thread_goal_name(goal), name_from = 'goal' where number = 1;
savepoint tn_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts(); v_words constant text := '"Somebody with a broken bike gets a time today, alone, on a…"';
begin
	perform pg_temp.tn_is('1: nobody gave it a name: the first words of the goal stand there, and the turn asks for one', pg_temp.tn_turn(v_binding) || ', ' || pg_temp.tn_page(), v_words || ' goal true, ' || v_words || ' goal');
	perform pg_temp.tn_is('1: read again in the same round, it asks the same', pg_temp.tn_turn(v_binding), v_words || ' goal true');
	perform pg_temp.tn_is('2: it gives itself one', pg_temp.tn_names(v_binding, '  Times   and repairs ') || ', ' || pg_temp.tn_page() || ', ' || pg_temp.tn_turn(v_binding), 'Times and repairs, "Times and repairs" agent, "Times and repairs" agent false');
	perform pg_temp.tn_is('2: the same call again says the same', pg_temp.tn_names(v_binding, 'Times and repairs'), 'Times and repairs');
	perform pg_temp.tn_is('2: but not another one', pg_temp.tn_names(v_binding, 'Something else') || ' ' || pg_temp.tn_page(), 'not_allowed "Times and repairs" agent');
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.tn_is('3: a new goal leaves it its name', pg_temp.tn_changes('{"goal":"Somebody who likes old bikes finds one here."}') || ' ' || pg_temp.tn_page(), 'ok "Times and repairs" agent');
	perform pg_temp.tn_is('3: a member changes it', pg_temp.tn_changes('{"name":"Kundernes tider"}') || ' ' || pg_temp.tn_page(), 'ok "Kundernes tider" member');
	perform pg_temp.tn_is('3: and a new goal leaves that as well', pg_temp.tn_changes('{"goal":"Somebody finds us."}') || ' ' || pg_temp.tn_page(), 'ok "Kundernes tider" member');
	v_binding := pg_temp.tr_starts();
	perform pg_temp.tn_is('3: which the agent never writes over', pg_temp.tn_names(v_binding, 'My own name') || ' ' || pg_temp.tn_turn(v_binding), 'not_allowed "Kundernes tider" member false');
end $$;
rollback to savepoint tn_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts(); v_name text; v_dana constant text := (select display_name from public.qorpera_profile_members where profile_id = pg_temp.clp_company() and user_id = pg_temp.cis_dana());
begin
	foreach v_name in array array['', '   ', 'One two three four', repeat('a', 41), 'bikes.example', 'www bikes/now', 'Ask "Dana"', 'Bikes: now', 'Bikes' || chr(10) || 'now!', 'Bi' || chr(8203) || 'kes', 'Bikes' || chr(8238) || 'now', chr(1041) || 'ikes', '<b>Bikes</b>', '1 bike', '-', 'Bikes ★', 'kim@bikes'] loop
		perform pg_temp.tn_is('4: no name: ' || quote_literal(v_name), pg_temp.tn_names(v_binding, v_name), 'not_allowed'); end loop;
	perform pg_temp.base_assert(pg_temp.tr_calls(v_binding, 'qorpera_thread_names_itself', '{"p_name":"a.b"}') ->> 'says' like 'A name is two or three words%For example%', '4: and it is told what one is');
	perform pg_temp.tn_begins('People nearby find us by themselves.', 'Found nearby');
	perform pg_temp.tn_is('5: not what another one is called, however it is written', pg_temp.tn_names(v_binding, 'FOUND Nearby'), 'taken');
	set local session_replication_role = replica; update public.qorpera_profile_members set display_name = 'Dana Holm' where profile_id = pg_temp.clp_company() and user_id = pg_temp.cis_dana(); set local session_replication_role = origin;
	perform pg_temp.tn_is('5: nor who somebody here is, nor we', concat_ws(' ', pg_temp.tn_names(v_binding, 'dana'), pg_temp.tn_names(v_binding, 'Dana Holm'), pg_temp.tn_names(v_binding, 'Qorpera'), pg_temp.tn_names(v_binding, 'Co-Founder'), pg_temp.tn_names(v_binding, (select staff.display_name from public.qorpera_profile_staff as staff where staff.profile_id = pg_temp.clp_company() and char_length(staff.display_name) <= 40 and staff.display_name ~ '^[A-Za-z]+$' limit 1))),
		case when exists (select 1 from public.qorpera_profile_staff as staff where staff.profile_id = pg_temp.clp_company() and staff.display_name ~ '^[A-Za-z]+$') then 'taken taken taken taken taken' else 'taken taken taken taken not_allowed' end);
	foreach v_name in array array['Qorpera Support', 'Kontakt Qorpera', 'Qorperahjælp', 'Claudes venner', 'Your cofounder', 'Dana assistant', 'Danas hjælper', 'Dana''s desk', 'Mail-Dana', 'holm bikes', 'All found nearby', 'Found-nearby, too'] loop
		perform pg_temp.tn_is('5: nor with such a name in it: ' || v_name, pg_temp.tn_names(v_binding, v_name), 'taken'); end loop;
	foreach v_name in array array['Waits for you', 'Needs your yes', 'Error', 'Stopped', 'Account locked', 'Approve it now', 'Bikes, live', 'Support', 'Venter på dig', 'Ja tak', 'Konto spærret', 'Godkend nu', 'FEJL', 'Klar-melding'] loop
		perform pg_temp.tn_is('5: nor what the page says of itself: ' || v_name, pg_temp.tn_names(v_binding, v_name), 'not_allowed'); end loop;
	perform pg_temp.tn_is('5: nothing of all that changed anything', pg_temp.tn_page(), '"Somebody with a broken bike gets a time today, alone, on a…" goal');
	set local session_replication_role = replica; update public.qorpera_threads set state = 'ended', why = 'Dana ended it.', due = null, due_at = null where number = 2; set local session_replication_role = origin;
	perform pg_temp.tn_is('6: the name of one that has ended is free', pg_temp.tn_names(v_binding, 'Found nearby'), 'Found nearby');
end $$;
rollback to savepoint tn_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts(); v_name text;
begin
	set local session_replication_role = replica; update public.qorpera_profile_members set display_name = 'Dana Holm' where profile_id = pg_temp.clp_company() and user_id = pg_temp.cis_dana(); set local session_replication_role = origin;
	foreach v_name in array array['Bestillinger', 'Kontoplan', 'Danalund', 'Nearby', 'Errors in bikes', 'Svar til kunder', 'Åbningstider & vejr', 'Kunder i Malmö', 'Læge-tider, børn'] loop
		begin
			perform pg_temp.tn_is('7: a name', pg_temp.tn_names(v_binding, v_name), v_name); raise exception 'undone' using errcode = 'TN000';
		exception when sqlstate 'TN000' then null; end;
	end loop;
	perform pg_temp.tn_turn(v_binding); perform pg_temp.tr_over(v_binding);
	v_binding := pg_temp.tn_again();
	perform pg_temp.tn_is('8: one that did not answer is not asked again', right(pg_temp.tn_turn(v_binding), 10), 'goal false');
	perform pg_temp.tn_is('8: and may still do it', pg_temp.tn_names(v_binding, 'Times and repairs'), 'Times and repairs');
end $$;
rollback to savepoint tn_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts();
begin
	perform pg_temp.tn_turn(v_binding); perform pg_temp.tr_over(v_binding);
	v_binding := pg_temp.tn_again();
	update public.qorpera_thread_rounds set began = false where number = 1;
	perform pg_temp.tn_is('9: a round that never began asked nobody', right(pg_temp.tn_turn(v_binding), 9), 'goal true');
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.tn_is('10: the first words follow a new goal, as long as nobody gave it a name', pg_temp.tn_changes('{"goal":"Somebody who likes old bikes finds one here."}') || ' ' || pg_temp.tn_page(), 'ok "Somebody who likes old bikes finds one here." goal');
	perform pg_temp.tn_is('10: a name and a goal in one', pg_temp.tn_changes('{"goal":"Somebody finds us.","name":"Found"}') || ' ' || pg_temp.tn_page(), 'ok "Found" member');
	perform pg_temp.tn_is('10: a member gives any name', pg_temp.tn_changes('{"name":"Dana''s \"live\" support: Qorpera"}') || ' ' || pg_temp.tn_page(), 'ok "Dana''s "live" support: Qorpera" member');
	perform pg_temp.tn_is('10: what a member writes has no unseen signs in it', pg_temp.tn_changes(jsonb_build_object('name', ' Times' || chr(8238) || ' for' || chr(10) || ' you' || chr(8203))) || ' ' || pg_temp.tn_page(), 'ok "Times for you" member');
	perform pg_temp.tn_is('10: and is as long as before', pg_temp.tn_changes(jsonb_build_object('name', repeat('a', 61))), '22023 name is text of 1 to 60 characters');
	perform pg_temp.tn_is('11: started without a name and with one', concat_ws(' | ', pg_temp.tn_begins('The shop is quiet.'), pg_temp.tn_begins('The shop is loud.', ' The ' || chr(8203) || 'shop ')), '"The shop is quiet." goal | "The shop" member');
end $$;
rollback to savepoint tn_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts(); v_role text; v_named text;
begin
	perform pg_temp.tn_is('12: only in a round of its own', left(pg_temp.cis_service_error(format('select public.qorpera_thread_names_itself(%L, ''Bikes'')', v_binding || '{"runId":"00000000-0000-4000-8000-000000000000"}')), 5), '42501');
	foreach v_role in array array['anon', 'authenticated'] loop
		perform pg_temp.base_assert(not has_function_privilege(v_role, 'public.qorpera_thread_names_itself(jsonb,text)', 'execute'), '12: nobody else calls it: ' || v_role); end loop;
	perform pg_temp.base_assert(exists (select 1 from public.qorpera_native_host_calls where name = 'qorpera_thread_names_itself' and scope = 'binding'), '12: the host lets it through');
	perform pg_temp.tn_is('13: it names itself', pg_temp.tn_names(v_binding, 'Repairs'), 'Repairs');
	-- WHY: where the mail about what waits is there (20261001548000), a name leads its subject only if a member gave it.
	if to_regprocedure('public.qorpera_waiting_in_threads(uuid,uuid)') is not null then
		perform pg_temp.tr_calls(v_binding, 'qorpera_thread_asks', '{"p_key":"k","p_question":{"text":"Are you open on Sundays?","options":[]}}'); perform pg_temp.tr_over(v_binding);
		execute 'select named_by from public.qorpera_waiting_in_threads($1, $2) limit 1' into v_named using pg_temp.clp_company(), pg_temp.cis_dana();
		perform pg_temp.tn_is('13: a name an agent gave itself leads no subject', coalesce(v_named, 'nothing waits'), 'company');
	end if;
end $$;
rollback;
