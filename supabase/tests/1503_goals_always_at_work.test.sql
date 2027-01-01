-- @fixture 1481_a_stranger_tries_it.test.sql until "select pg_temp.cis_service(format('select public.qorpera_service_bootstrap_company_surfaces("

create function pg_temp.ga_pulse() returns public.qorpera_surface_automations language sql as $$
	select * from public.qorpera_surface_automations where profile_id = pg_temp.clp_company() and key = 'cofounder-pulse'
$$;
create function pg_temp.ga_places(p_places integer) returns void language sql as $$
	delete from public.qorpera_plan_rooms;
	insert into public.qorpera_plan_rooms(share_id, hour, places, target, why, resets_at, reckoned_at)
	select id, date_trunc('hour', clock_timestamp()), p_places, p_places, 'ready', clock_timestamp() + interval '3 days', clock_timestamp()
	from public.qorpera_plan_shares where login_id = pg_temp.cis('login')::uuid
$$;
create function pg_temp.ga_looked(p_ago interval) returns void language sql as $$
	update public.qorpera_surface_automations set last_run_at = clock_timestamp() - p_ago, next_run_at = clock_timestamp() + interval '20 hours',
		status = 'idle', enabled = true where id = (pg_temp.ga_pulse()).id
$$;
create function pg_temp.ga_settle() returns void language sql as $$
	update public.qorpera_wake_occurrences set status = 'cancelled', finished_at = clock_timestamp() where status = 'queued'
$$;
create function pg_temp.ga_pass() returns jsonb language sql as $$
	select pg_temp.cis_claim('sessions')
$$;
create function pg_temp.ga_looks() returns boolean language sql as $$
	select jsonb_path_exists(pg_temp.ga_pass(), '$.automations[*] ? (@.key == "cofounder-pulse")')
$$;
create function pg_temp.ga_check_in() returns jsonb language plpgsql as $$
declare v jsonb := pg_temp.cis_service(format('select public.qorpera_surface_trigger_automation(%L)', (pg_temp.ga_pulse()).id));
	v_wake public.qorpera_wake_occurrences;
begin
	perform pg_temp.base_assert(v ->> 'status' = 'started', 'the check-in starts: ' || v::text);
	select * into v_wake from public.qorpera_wake_occurrences where id = (v ->> 'wakeId')::uuid;
	return pg_temp.cwf_go(v_wake);
end $$;
create function pg_temp.ga_told() returns text language sql as $$
	select version.prompt from public.qorpera_cloud_routine_versions as version where version.routine_id = (pg_temp.ga_pulse()).routine_id
	order by version.version desc limit 1
$$;
create function pg_temp.ga_says(p_run jsonb, p_request jsonb) returns text language plpgsql as $$
begin
	perform pg_temp.base_claims('service_role');
	return public.qorpera_native_goals(p_run, p_request);
end $$;
create function pg_temp.ga_refuses(p_run jsonb, p_request jsonb, p_words text) returns void language plpgsql as $$
declare v text;
begin
	begin v := pg_temp.ga_says(p_run, p_request); exception when others then v := sqlerrm; end;
	perform pg_temp.base_assert(position(p_words in v) > 0, 'refused with "' || p_words || '": ' || p_request::text || ' said ' || v);
end $$;
create function pg_temp.ga_goal(p_number integer) returns public.qorpera_goals language sql as $$
	select * from public.qorpera_goals where profile_id = pg_temp.clp_company() and number = p_number
$$;
create function pg_temp.ga_round(p_number integer) returns public.qorpera_goal_rounds language sql as $$
	select * from public.qorpera_goal_rounds where goal_id = (pg_temp.ga_goal(p_number)).id order by number desc limit 1
$$;
create function pg_temp.ga_leaves(p_session uuid, p_round jsonb) returns text language plpgsql as $$
begin
	perform pg_temp.cis_service(format('select to_jsonb(public.qorpera_native_goal_round(%L, %L, %L, %L)::text)', pg_temp.clp_company(), p_session,
		(pg_temp.cis_session(p_session)).lease_token, p_round));
	return 'ok';
exception when others then return sqlerrm;
end $$;
create function pg_temp.ga_ends(p_session uuid, p_state text) returns void language plpgsql as $$
begin
	update public.qorpera_surface_sessions set retry_count = 1 where id = p_session;
	perform public.qorpera_surface_complete_session_turn(p_session, p_state, 'Over.', null, null, null, (pg_temp.cis_session(p_session)).lease_token);
end $$;
create function pg_temp.ga_rested(p_number integer) returns void language sql as $$
	update public.qorpera_goals set rests_until = clock_timestamp() - interval '1 second'
	where profile_id = pg_temp.clp_company() and number = p_number and rests_until is not null
$$;
create function pg_temp.ga_empty_round(p_number integer, p_left text default 'Nothing to see yet.') returns public.qorpera_goal_rounds
language plpgsql as $$
declare v_round public.qorpera_goal_rounds;
begin
	perform pg_temp.ga_rested(p_number);
	perform pg_temp.ga_pass();
	v_round := pg_temp.ga_round(p_number);
	perform pg_temp.base_assert(v_round.ended_at is null and (pg_temp.cis_session(v_round.session_id)).state = 'running', 'a round runs: ' || to_jsonb(v_round)::text);
	perform pg_temp.base_assert(pg_temp.ga_leaves(v_round.session_id, jsonb_build_object('left', p_left)) = 'ok', 'it leaves a line');
	perform pg_temp.ga_ends(v_round.session_id, 'ready');
	perform pg_temp.ga_pass();
	return pg_temp.ga_round(p_number);
end $$;

do $$
declare v_role text; v_name text;
begin
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		for v_name in select p.oid::regprocedure::text from pg_catalog.pg_proc as p where p.pronamespace = 'public'::regnamespace
			and (p.proname like 'qorpera\_goal%' or p.proname = 'qorpera_session_goal') loop
			perform pg_temp.base_assert(not has_function_privilege(v_role, v_name, 'execute'), v_role || ' calls ' || v_name);
		end loop;
		for v_name in select unnest(array['qorpera_goals', 'qorpera_goal_rounds', 'qorpera_goal_words']) loop
			perform pg_temp.base_assert(not has_table_privilege(v_role, 'public.' || v_name, 'select'), v_role || ' reads ' || v_name);
		end loop;
	end loop;
	perform pg_temp.base_assert(not has_function_privilege('authenticated', 'public.qorpera_native_goals(jsonb,jsonb)', 'execute')
		and not has_function_privilege('authenticated', 'public.qorpera_native_goal_round(uuid,uuid,uuid,jsonb)', 'execute'), 'a member calls no door of the agents');
	perform pg_temp.cis_service(format('select public.qorpera_service_bootstrap_company_surfaces(%L, %L)', pg_temp.clp_company(), pg_temp.cis_dana()));
	perform pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_set_automation_login(%L, true)', (pg_temp.ga_pulse()).id));
	insert into public.qorpera_plan_room_companies(profile_id) values (pg_temp.clp_company());
	perform pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_set_plan_share(%L, %L, 100)', pg_temp.clp_company(), pg_temp.cis('login')));
	perform pg_temp.clp_clear();
	perform pg_temp.ga_settle();
	perform pg_temp.ga_places(3);
	perform pg_temp.ga_looked('3 hours');
	perform pg_temp.base_claims('service_role');
end $$;

do $$
declare v_run jsonb; v text;
begin
	insert into public.qorpera_fill_places_companies(profile_id) values (pg_temp.clp_company());
	v_run := pg_temp.ga_check_in();
	perform pg_temp.base_assert(pg_temp.ga_told() like '%# Room on the plan%' and pg_temp.ga_told() not like '%# The goals%', '0: off, the check-in is as before');
	perform pg_temp.ga_refuses(v_run, '{"action":"read"}', 'This company keeps no goals');
	perform pg_temp.cwf_end(v_run);
	begin
		update public.qorpera_fill_places_companies set goals_from = clock_timestamp();
		v := 'switched on';
	exception when check_violation then v := 'refused'; end;
	perform pg_temp.base_assert(v = 'refused', '0: goals need sessions that write their own sentence');
	perform pg_temp.base_assert(public.qorpera_mail_unchecked_recipients(pg_temp.clp_company(), array['shop@example.com']) = '{}', '0: mail as before');
	update public.qorpera_fill_places_companies set sentences_by = 'session', goals_from = clock_timestamp();
	perform pg_temp.ga_looked('11 minutes');
	perform pg_temp.base_assert(pg_temp.ga_looks(), '1: switched on, the Co-Founder comes');
	v_run := pg_temp.ga_check_in();
	perform pg_temp.base_assert(pg_temp.ga_told() like '%# The goals of the company%There are none yet%- shop (website, "Shop")%' and pg_temp.ga_told() not like '%# Room on the plan%',
		'1: and is told that there are no goals: ' || pg_temp.ga_told());
	perform pg_temp.ga_refuses(v_run, '{"action":"add","says":"People choose it.","worksIn":"strategy"}', 'one with a repository: shop, portal');
	perform pg_temp.ga_refuses(v_run, '{"action":"add","says":"People choose it."}', 'one with a repository: shop, portal');
	perform pg_temp.ga_refuses(v_run, '{"action":"add","worksIn":"shop"}', 'says is the goal');
	v := pg_temp.ga_says(v_run, '{"action":"add","says":"People choose it over all else.","worksIn":"shop"}');
	perform pg_temp.base_assert(v like '1. People choose it over all else. (at work, in shop)%', '1: a goal: ' || coalesce(v, 'null'));
	perform pg_temp.ga_refuses(v_run, '{"action":"add","says":"people choose it, over all else","worksIn":"portal"}', 'Goal 1 says the same');
	perform pg_temp.ga_says(v_run, '{"action":"add","says":"The people it is for meet it.","worksIn":"portal"}');
	perform pg_temp.ga_says(v_run, '{"action":"add","says":"A third.","worksIn":"portal"}');
	perform pg_temp.ga_refuses(v_run, '{"action":"add","says":"A fourth.","worksIn":"portal"}', 'The plan carries 3 goals');
	perform pg_temp.ga_says(v_run, '{"action":"end","number":3,"why":"One too many."}');
	perform pg_temp.base_assert((pg_temp.ga_goal(3)).state = 'ended' and (select count(*) from public.qorpera_surface_automations where schedule_summary = 'Always at work') = 2,
		'1: an ended goal leaves no agent');
	perform pg_temp.base_assert((select bool_and(automation.claude_binding_id = (pg_temp.ga_pulse()).claude_binding_id and automation.owner_user_id = pg_temp.cis_dana()
		and automation.next_run_at is null) from public.qorpera_surface_automations as automation join public.qorpera_goals as goal on goal.automation_id = automation.id),
		'1: the check-in''s plan pays, and no clock is set');
	perform pg_temp.cwf_end(v_run);
	perform pg_temp.ga_settle();
	perform pg_temp.cis_all_paid('1');
end $$;
savepoint ga_goals;

do $$
declare v_claimed jsonb := pg_temp.ga_pass(); v_one uuid := (pg_temp.ga_round(1)).session_id; v_two uuid := (pg_temp.ga_round(2)).session_id; v_turn jsonb; v_read jsonb; v text;
begin
	perform pg_temp.base_assert((pg_temp.cis_session(v_one)).state = 'running' and (pg_temp.cis_session(v_two)).state = 'running'
		and jsonb_array_length(v_claimed -> 'sessions') = 2, '2: both begin in one pass, without a clock: ' || v_claimed::text);
	perform pg_temp.base_assert((pg_temp.cis_session(v_one)).prompt = 'People choose it over all else.' and (pg_temp.cis_session(v_one)).origin_kind = 'automation'
		and (pg_temp.cis_session(v_one)).claude_binding_id = (pg_temp.ga_pulse()).claude_binding_id, '2: an ordinary session of the company');
	perform pg_temp.ga_pass();
	perform pg_temp.base_assert((pg_temp.ga_round(1)).number = 1, '2: one round at a time');

	v_read := pg_temp.st_read(v_one);
	perform pg_temp.base_assert(v_read #>> '{goal,says}' = 'People choose it over all else.' and v_read #> '{goal,sign}' = 'null' and v_read #>> '{goal,round}' = '1'
		and v_read #>> '{goal,others}' like '2. The people it is for meet it. (at work, in portal)%at work now%Ended lately:%A third.: One too many.'
		and v_read #>> '{goal,company}' like '%At work in the company now:%portal: Round 1: The people it is for meet it. (running)%'
		and v_read #>> '{toProve,kind}' = 'write', '2: its turn sees the whole company: ' || v_read::text);
	perform pg_temp.base_assert(pg_temp.st_own(v_one, 'A visitor sees two prices side by side.') = 'ok', '2: it says what it sets out to show');
	perform pg_temp.base_assert(pg_temp.st_own(v_two, 'A visitor sees two prices, side by side') like 'Another session has taken that%', '2: and the other cannot take the same');
	perform pg_temp.base_assert(pg_temp.st_own(v_two, 'A visitor finds the address.') = 'ok', '2: but something else');
	perform pg_temp.base_assert(pg_temp.st_read(v_two) #>> '{toProve,list}' like '%A visitor sees two prices side by side. Taken by%', '2: each sees what the other took');
	perform pg_temp.base_assert(pg_temp.st_read(v_two) #>> '{goal,others}' like '%at work now. Set out to show: A visitor sees two prices side by side.%', '2: under its goal too');

	perform pg_temp.base_assert(pg_temp.ga_leaves(v_one, '{"sign":"Strangers pick it","left":"Both prices stand there.","tell":[{"to":"2","says":"The front page has changed."},{"to":"cofounder","says":"Nobody can pay yet."}]}') = 'ok', '3: it leaves its line');
	perform pg_temp.base_assert(pg_temp.ga_leaves(v_one, '{"sign":"Something else"}') like 'Say in signWhy%', '3: a sign changes only with a reason');
	perform pg_temp.base_assert(pg_temp.ga_leaves(v_one, '{"tell":[{"to":"9","says":"x"}]}') like 'to is cofounder or the number%', '3: no word to nobody');
	perform pg_temp.base_assert(pg_temp.ga_leaves(v_one, '{"next":"strategy"}') like 'next is the Interface%shop, portal%', '3: nor a round where nothing can be built');
	perform pg_temp.st_builds(v_one, '2');
	perform pg_temp.base_assert((pg_temp.cis_session(v_one)).state = 'needs_input', '3: a stranger tries it');
	perform pg_temp.ga_pass();
	perform pg_temp.base_assert((pg_temp.ga_round(1)).number = 1 and (pg_temp.ga_round(1)).ended_at is null, '3: and the round waits for them');
	perform pg_temp.st_tries(v_one, 'passed', 'Two prices, side by side.');
	perform pg_temp.base_assert((pg_temp.cis_session(v_one)).state = 'ready' and not exists (select 1 from public.qorpera_surface_escalations), '3: done, and nobody is woken for it');
	perform pg_temp.ga_pass();
	perform pg_temp.base_assert((select ended_as = 'moved' and moved = array['stranger'] and showed = 'A visitor sees two prices side by side.' and seen = 'Two prices, side by side.'
		and left_off = 'Both prices stand there.' from public.qorpera_goal_rounds where goal_id = (pg_temp.ga_goal(1)).id and number = 1), '3: it moved: '
		|| (select jsonb_agg(to_jsonb(round)) from public.qorpera_goal_rounds as round)::text);
	perform pg_temp.base_assert((pg_temp.ga_round(1)).number = 2 and (pg_temp.ga_round(1)).goes_on and (pg_temp.ga_round(1)).session_id = v_one
		and (pg_temp.cis_session(v_one)).state = 'running', '3: and the next begins in the same pass, in the version that waits for a yes');

	v_read := pg_temp.st_read(v_one);
	perform pg_temp.base_assert(v_read #>> '{goal,sign}' = 'Strangers pick it' and (v_read #>> '{goal,goesOn}')::boolean and v_read #>> '{toProve,kind}' = 'write'
		and v_read #>> '{goal,own}' like '- Round 2, at work now%- Round 1, moved: stranger. Set out to show: A visitor sees two prices side by side.. A stranger: Two prices, side by side.. Left: Both prices stand there.',
		'4: it remembers: ' || v_read::text);
	perform pg_temp.base_assert(pg_temp.st_own(v_one, 'A visitor sees two prices side by side') like 'An earlier round has shown that already%', '4: nothing is shown twice');
	perform pg_temp.base_assert(pg_temp.st_own(v_one, 'A visitor sees what the cheaper one lacks.') = 'ok', '4: a new sentence for the same version');
	perform pg_temp.cis_change(v_one, 'Difference', '4', 'difference.html');
	perform pg_temp.cis_done(pg_temp.cis_turn(v_one), '4');
	perform pg_temp.base_assert((pg_temp.st_stranger(v_one)).origin_ref ->> 'triesCommit' = repeat('4', 40)
		and (pg_temp.st_stranger(v_one)).prompt like 'A visitor sees what the cheaper one lacks.%', '4: and a stranger for it');
	perform pg_temp.st_tries(v_one, 'passed', 'It says so.', '4');
	perform pg_temp.base_assert(public.qorpera_surface_finished_waiting(pg_temp.cis('shop')::uuid) = 1, '4: one version waits for the member, not two');

	perform pg_temp.base_assert(pg_temp.ga_leaves(v_two, '{"sign":"A letter comes","left":"The address is there."}') = 'ok', '5: the other too');
	perform pg_temp.ga_ends(v_two, 'ready');
	perform pg_temp.ga_pass();
	perform pg_temp.base_assert((pg_temp.ga_goal(2)).empty = 1 and (pg_temp.ga_goal(2)).rests_until > clock_timestamp() + interval '9 minutes'
		and (pg_temp.ga_round(2)).ended_as = 'nothing', '5: nothing outside moved, so it rests: ' || to_jsonb(pg_temp.ga_goal(2))::text);
	perform pg_temp.ga_rested(2);
	perform pg_temp.ga_pass();
	perform pg_temp.base_assert((pg_temp.ga_round(2)).number = 2 and not (pg_temp.ga_round(2)).goes_on, '5: with nothing waiting it begins anew');
	perform pg_temp.base_assert(pg_temp.st_read((pg_temp.ga_round(2)).session_id) #>> '{goal,words}' like '- Goal 1, %: The front page has changed.', '5: it hears what was said to it');
	perform pg_temp.ga_ends((pg_temp.ga_round(2)).session_id, 'failed');
	perform pg_temp.ga_pass();
	perform pg_temp.base_assert((pg_temp.ga_round(2)).ended_as = 'failed' and (pg_temp.ga_goal(2)).empty = 1 and (pg_temp.ga_goal(2)).failed = 1, '5: a round that broke off is not held against it');
	perform pg_temp.ga_rested(2);
	perform pg_temp.ga_pass();
	perform pg_temp.base_assert(pg_temp.st_read((pg_temp.ga_round(2)).session_id) #>> '{goal,words}' like '%The front page has changed.', '5: and the word is said again');
	perform pg_temp.ga_ends((pg_temp.ga_round(2)).session_id, 'ready');
	perform pg_temp.ga_pass();
	perform pg_temp.ga_rested(2);
	perform pg_temp.ga_pass();
	perform pg_temp.base_assert(pg_temp.st_read((pg_temp.ga_round(2)).session_id) #> '{goal,words}' = 'null', '5: once heard, no more');
	perform pg_temp.cis_all_paid('5');
end $$;
rollback to savepoint ga_goals;

do $$
declare v_run jsonb; v_id uuid := (pg_temp.ga_goal(2)).automation_id;
begin
	update public.qorpera_surface_automations set enabled = false where id = (pg_temp.ga_goal(1)).automation_id;
	perform pg_temp.ga_looked('1 minute');
	perform pg_temp.ga_empty_round(2);
	perform pg_temp.base_assert(pg_temp.ga_round(1) is null, '6: a goal a member switched off rests');
	perform pg_temp.ga_empty_round(2);
	perform pg_temp.base_assert((pg_temp.ga_goal(2)).state = 'at_work' and (pg_temp.ga_goal(2)).rests_until > clock_timestamp() + interval '29 minutes', '6: twice');
	perform pg_temp.ga_empty_round(2, 'The page is there, but nobody comes.');
	perform pg_temp.base_assert((pg_temp.ga_goal(2)).state = 'back' and (pg_temp.ga_goal(2)).why = 'Three rounds in a row moved nothing. The page is there, but nobody comes.',
		'6: the third time its place is taken back: ' || to_jsonb(pg_temp.ga_goal(2))::text);
	perform pg_temp.ga_pass();
	perform pg_temp.base_assert((pg_temp.ga_round(2)).number = 3, '6: and no round follows');
	perform pg_temp.ga_looked('9 minutes');
	perform pg_temp.base_assert(not pg_temp.ga_looks(), '6: ten minutes lie between two check-ins');
	perform pg_temp.ga_looked('11 minutes');
	update public.qorpera_goals set changed_at = clock_timestamp() where number = 2;
	perform pg_temp.base_assert(pg_temp.ga_looks(), '6: then the Co-Founder comes');
	v_run := pg_temp.ga_check_in();
	perform pg_temp.base_assert(pg_temp.ga_told() like '%2. The people it is for meet it. (TAKEN BACK: Three rounds in a row moved nothing.%', '6: and is told why');
	perform pg_temp.ga_refuses(v_run, '{"action":"change","number":2,"says":"The people it is for, meet it","why":"Again."}', 'Say it in other words, or end it');
	perform pg_temp.ga_refuses(v_run, '{"action":"change","number":2,"says":"Shops show it to theirs."}', 'Say in why');
	perform pg_temp.ga_says(v_run, '{"action":"change","number":2,"says":"Shops show it to theirs.","why":"Nobody comes by themselves."}');
	perform pg_temp.cwf_end(v_run);
	perform pg_temp.ga_looked('1 minute');
	perform pg_temp.base_assert((select prompt = 'Shops show it to theirs.' and next_run_at is null from public.qorpera_surface_automations where id = v_id)
		and (pg_temp.ga_goal(2)).sign is null, '6: changed, the agent names its sign anew');
	perform pg_temp.ga_empty_round(2);
	perform pg_temp.ga_empty_round(2);
	perform pg_temp.ga_empty_round(2);
	perform pg_temp.base_assert((pg_temp.ga_goal(2)).state = 'ended' and not exists (select 1 from public.qorpera_surface_automations where id = v_id), '6: the second time it ends');
end $$;
rollback to savepoint ga_goals;

do $$
declare v_session uuid; v_run jsonb; v_job uuid; v_post text;
begin
	perform pg_temp.ga_pass();
	v_session := (pg_temp.ga_round(1)).session_id;
	perform pg_temp.base_assert(pg_temp.ga_leaves(v_session, '{"left":"Nobody needs this.","goal":"wrong"}') = 'ok', '7: an agent may call its goal wrong');
	perform pg_temp.ga_ends(v_session, 'ready');
	perform pg_temp.ga_pass();
	perform pg_temp.base_assert((pg_temp.ga_goal(1)).state = 'back' and (pg_temp.ga_goal(1)).why = 'Its agent calls it wrong. Nobody needs this.', '7: and the Co-Founder gets it');

	v_session := (pg_temp.ga_round(2)).session_id;
	perform pg_temp.st_own(v_session, 'A visitor finds the address.');
	perform pg_temp.base_assert(pg_temp.ga_leaves(v_session, '{"sentenceFalse":true}') like 'Say in left%', '7: a false sentence needs what was seen');
	perform pg_temp.base_assert(pg_temp.ga_leaves(v_session, '{"sentenceFalse":true,"left":"They look for a phone number."}') = 'ok', '7: and then it is false');
	perform pg_temp.ga_ends(v_session, 'ready');
	perform pg_temp.ga_pass();
	perform pg_temp.base_assert((select moved = array['false'] from public.qorpera_goal_rounds where goal_id = (pg_temp.ga_goal(2)).id and number = 1), '7: that moves it once');
	v_session := (pg_temp.ga_round(2)).session_id;
	perform pg_temp.st_own(v_session, 'A visitor finds the map.');
	perform pg_temp.ga_leaves(v_session, '{"sentenceFalse":true,"left":"Nor a map."}');
	perform pg_temp.ga_ends(v_session, 'ready');
	perform pg_temp.ga_pass();
	perform pg_temp.base_assert((pg_temp.ga_round(2)).ended_as = 'nothing', '7: but not twice in a row');
end $$;
rollback to savepoint ga_goals;

do $$
declare v_claimed jsonb;
begin
	perform pg_temp.ga_places(1);
	perform pg_temp.ga_looked('5 hours');
	v_claimed := pg_temp.ga_pass();
	perform pg_temp.base_assert(jsonb_path_exists(v_claimed, '$.automations[*] ? (@.key == "cofounder-pulse")') and pg_temp.ga_round(1) is null
		and pg_temp.ga_round(2) is null, '10: when it is due, the Co-Founder gets the first free place: ' || v_claimed::text);
	perform pg_temp.ga_places(3);
	perform pg_temp.ga_looked('50 minutes');
	update public.qorpera_goals set changed_at = clock_timestamp() - interval '1 day';
	update public.qorpera_fill_places_companies set goals_from = clock_timestamp() - interval '1 day';
	insert into public.qorpera_goal_rounds(goal_id, number, goes_on, started_at, ended_at, ended_as, moved)
	select (pg_temp.ga_goal(1)).id, n, false, clock_timestamp(), clock_timestamp(), 'moved', array['live'] from generate_series(1, 2) as n;
	perform pg_temp.base_assert(not pg_temp.ga_looks(), '10: two things finished do not bring it within the hour');
	perform pg_temp.ga_looked('61 minutes');
	perform pg_temp.base_assert(pg_temp.ga_looks(), '10: but after it');
end $$;
rollback to savepoint ga_goals;

do $$
declare v_run jsonb; v_post public.qorpera_wake_occurrences; v_state text; v_talk jsonb;
begin
	v_run := pg_temp.ga_check_in();
	update public.qorpera_fill_places_companies set goals_from = null;
	perform pg_temp.ga_pass();
	perform pg_temp.base_assert((select status from public.qorpera_runner_jobs where id = (v_run ->> 'jobId')::uuid) = 'leased', '8: a check-in is at work');
	v_state := pg_temp.clp_post(pg_temp.cis_agent(), 'Stop and listen', pg_temp.cis_dana());
	perform pg_temp.base_assert(v_state = 'ok', '8: the founder writes: ' || v_state);
	v_post := pg_temp.clp_newest(pg_temp.cis_agent());
	perform pg_temp.base_materialize();
	perform pg_temp.base_assert((pg_temp.clp_run(v_post.id)).id is null, '8: and would wait for it');
	perform pg_temp.ga_pass();
	perform pg_temp.base_assert((select status from public.qorpera_runner_jobs where id = (v_run ->> 'jobId')::uuid) = 'cancelled', '8: but the check-in makes way, also where places are filled without goals');
	v_talk := pg_temp.cwf_go(v_post);
	perform pg_temp.base_assert((pg_temp.cwf_run(v_talk)).session_id = (select session_id from public.qorpera_execution_runs where id = (v_run ->> 'runId')::uuid), '8: and the answer comes in the same conversation');
	perform pg_temp.base_assert((pg_temp.ga_pulse()).next_run_at between clock_timestamp() + interval '9 minutes' and clock_timestamp() + interval '11 minutes', '8: the check-in comes again after');
	perform pg_temp.ga_pass();
	perform pg_temp.base_assert((select status from public.qorpera_runner_jobs where id = (v_talk ->> 'jobId')::uuid) = 'leased', '8: what the founder asked for is never cut off');
	perform pg_temp.cwf_end(v_talk);
end $$;
rollback to savepoint ga_goals;

do $$
declare v_run jsonb; v text;
begin
	perform pg_temp.base_assert(public.qorpera_mail_unchecked_recipients(pg_temp.clp_company(), array['Shop@example.com', 'other@example.com'])
		= array['other@example.com', 'shop@example.com'], '9: who has not written first needs a member''s yes');
	insert into public.qorpera_mail_received(delivery_id, thread_id, profile_id, environment_id, mailbox_id, received_at, from_address)
	select extensions.gen_random_uuid(), repeat('a', 43), pg_temp.clp_company(), pg_temp.cwf_environment(), extensions.gen_random_uuid(), clock_timestamp(), 'shop@example.com'
	where set_config('session_replication_role', 'replica', true) is not null;
	perform set_config('session_replication_role', 'origin', true);
	perform pg_temp.base_assert(public.qorpera_mail_unchecked_recipients(pg_temp.clp_company(), array['Shop@example.com', 'other@example.com'])
		= array['other@example.com'], '9: who has written does not');
	perform pg_temp.base_assert(public.qorpera_mail_unchecked_recipients(pg_temp.clp_company(), array[(select email from auth.users where id = pg_temp.cis_dana())]) = '{}', '9: nor a member');

	update public.qorpera_surface_automations set prompt = 'Another way to say it.' where id = (pg_temp.ga_goal(1)).automation_id;
	delete from public.qorpera_surface_automations where id = (pg_temp.ga_goal(2)).automation_id;
	perform pg_temp.ga_pass();
	perform pg_temp.base_assert((pg_temp.ga_goal(1)).says = 'Another way to say it.' and (pg_temp.cis_session((pg_temp.ga_round(1)).session_id)).prompt = 'Another way to say it.',
		'9: a member''s own words are the goal');
	perform pg_temp.base_assert((pg_temp.ga_goal(2)).state = 'ended' and (pg_temp.ga_goal(2)).why = 'A member removed it.', '9: and a goal they remove has ended');
	perform pg_temp.base_assert(pg_temp.ga_leaves((pg_temp.ga_round(1)).session_id, '{"next":"portal"}') = 'ok', '9: an agent names where it goes on');
	perform pg_temp.ga_pass();
	perform pg_temp.base_assert((pg_temp.ga_goal(1)).works_in = pg_temp.cis('portal')::uuid, '9: and it stays so');
	update public.qorpera_surface_automations set target_surface_slug = 'shop' where id = (pg_temp.ga_goal(1)).automation_id;
	perform pg_temp.ga_pass();
	perform pg_temp.base_assert((pg_temp.ga_goal(1)).works_in = pg_temp.cis('shop')::uuid, '9: until a member says another place');
	perform pg_temp.ga_places(0);
	perform pg_temp.ga_ends((pg_temp.ga_round(1)).session_id, 'ready');
	perform pg_temp.ga_pass();
	perform pg_temp.ga_rested(1);
	perform pg_temp.ga_pass();
	perform pg_temp.base_assert((pg_temp.ga_round(1)).number = 1, '9: a used-up plan brings no round');
	perform pg_temp.ga_places(3);
	insert into public.qorpera_company_execution_pauses(profile_id, paused_by_user_id) values (pg_temp.clp_company(), pg_temp.cis_dana());
	perform pg_temp.ga_pass();
	perform pg_temp.base_assert((pg_temp.ga_round(1)).number = 1, '9: nor does a paused company');
	delete from public.qorpera_company_execution_pauses;
	perform pg_temp.ga_pass();
	perform pg_temp.base_assert((pg_temp.ga_round(1)).number = 2, '9: and then it goes on');
end $$;

rollback;
