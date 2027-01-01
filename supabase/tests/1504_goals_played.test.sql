-- @fixture 1503_goals_always_at_work.test.sql until "savepoint ga_goals;"

create function pg_temp.played() returns timestamptz language sql stable as $$
	select current_setting('qorpera_test.played')::timestamptz
$$;
create function pg_temp.play(p_at timestamptz) returns void language sql as $$
	select set_config('qorpera_test.played', p_at::text, true)::text::void
$$;
select pg_temp.play(clock_timestamp()) \g /dev/null
set constraints all immediate;
do $$
declare v record; v_clock constant text := '\m(pg_catalog\.)?(clock_timestamp|statement_timestamp|now|transaction_timestamp)\s*\(\s*\)';
begin
	for v in select p.oid, pg_get_functiondef(p.oid) as definition from pg_catalog.pg_proc as p
		join pg_catalog.pg_language as language on language.oid = p.prolang
		where p.pronamespace = 'public'::regnamespace and p.prokind = 'f' and language.lanname in ('sql', 'plpgsql')
			and p.prosrc ~* v_clock loop
		execute regexp_replace(v.definition, v_clock, 'pg_temp.played()', 'gi');
	end loop;
	for v in select class.oid::regclass as name, string_agg(format('alter column %I set default %s', attribute.attname,
			regexp_replace(pg_get_expr(held.adbin, held.adrelid), v_clock, 'pg_temp.played()', 'gi')), ', ') as changes
		from pg_catalog.pg_attrdef as held join pg_catalog.pg_class as class on class.oid = held.adrelid
		join pg_catalog.pg_attribute as attribute on attribute.attrelid = held.adrelid and attribute.attnum = held.adnum
		where class.relnamespace = 'public'::regnamespace and class.relkind = 'r'
			and pg_get_expr(held.adbin, held.adrelid) ~* v_clock
			and class.relname ~ '^qorpera_(mission|swarm|surface|wake|execution|runner|coding|runtime_worker|plan|fill|cloud_routine|folder|native|claude|goal|to_prove)'
		group by class.oid loop
		execute format('alter table %s %s', v.name, v.changes);
	end loop;
end $$;
set constraints all deferred;

create temporary table gp_going(session uuid primary key, ends_at timestamptz, turn integer);
create temporary table gp_over(goal integer, round integer, ended_at timestamptz, next_at timestamptz);
create temporary table gp_seen(at timestamptz, used integer, waiting integer);
create temporary table gp_looks(at timestamptz, told text);

create function pg_temp.gp_room(p_places integer) returns void language sql as $$
	delete from public.qorpera_plan_rooms;
	insert into public.qorpera_plan_rooms(share_id, hour, places, target, why, resets_at, reckoned_at)
	select id, date_trunc('hour', pg_temp.played()), p_places, p_places, 'ready', pg_temp.played() + interval '3 days', pg_temp.played()
	from public.qorpera_plan_shares where login_id = pg_temp.cis('login')::uuid
$$;
create function pg_temp.gp_change(p_request jsonb) returns text language sql as $$
	select public.qorpera_goals_change(run, p_request) from public.qorpera_execution_runs as run where run.id = pg_temp.cis('pattern')::uuid
$$;

do $$
declare v_run jsonb; v_post public.qorpera_wake_occurrences; v_wrote timestamptz; v_state text;
begin
	perform pg_temp.gp_room(3);
	update public.qorpera_surface_automations set last_run_at = pg_temp.played() - interval '11 minutes', next_run_at = pg_temp.played() + interval '20 hours'
	where key = 'cofounder-pulse';
	v_run := pg_temp.ga_check_in();
	perform pg_temp.cis_keep('pattern', v_run ->> 'runId');
	perform pg_temp.play(pg_temp.played() + interval '20 minutes');
	v_state := pg_temp.clp_post(pg_temp.cis_agent(), 'Are you there?', pg_temp.cis_dana());
	v_post := pg_temp.clp_newest(pg_temp.cis_agent());
	v_wrote := pg_temp.played();
	perform pg_temp.base_materialize();
	perform pg_temp.base_assert(v_state = 'ok' and (pg_temp.clp_run(v_post.id)).id is null, 'a check-in of twenty minutes is in the way');
	perform pg_temp.play(pg_temp.played() + interval '20 seconds');
	perform pg_temp.ga_pass();
	perform pg_temp.base_materialize();
	perform pg_temp.base_assert((pg_temp.clp_run(v_post.id)).created_at <= v_wrote + interval '1 minute', 'the founder''s message is a run within a minute');
	perform pg_temp.c4_end_job((pg_temp.clp_run(v_post.id)).id, 'cancelled');
	perform pg_temp.ga_settle();
end $$;

create function pg_temp.gp_takes(p_session uuid) returns text language plpgsql as $$
declare v_said text; v_thing integer;
begin
	for v_thing in 1 .. 200 loop
		v_said := pg_temp.st_own(p_session, 'A visitor can do thing ' || v_thing || '.');
		exit when v_said = 'ok';
		perform pg_temp.base_assert(v_said like 'Another session has taken that%' or v_said like 'An earlier round has shown that%',
			'refused only because it is taken or shown: ' || v_said);
	end loop;
	return 'A visitor can do thing ' || v_thing || '.';
end $$;

create function pg_temp.gp_play(p_hours integer) returns void language plpgsql as $$
declare
	v_from constant timestamptz := pg_temp.played(); v_to constant timestamptz := v_from + p_hours * interval '1 hour'; v_t timestamptz := v_from;
	v_going pg_temp.gp_going; v_session public.qorpera_surface_sessions; v_round public.qorpera_goal_rounds; v_goal public.qorpera_goals;
	v_claimed jsonb; v_id uuid; v_n integer := 0; v_look_ends timestamptz; v_told text; v_back integer; v_approved timestamptz := v_from; v_settles boolean;
begin
	for v_id in select session.id from public.qorpera_surface_sessions as session where session.state = 'running' loop
		perform pg_temp.gp_takes(v_id);
		insert into pg_temp.gp_going values (v_id, v_t + interval '30 minutes', 0);
	end loop;
	while v_t < v_to loop
		perform pg_temp.play(v_t);
		perform pg_temp.base_claims('service_role');
		v_settles := false;
		for v_going in select * from pg_temp.gp_going where ends_at <= v_t order by ends_at, session loop
			v_settles := true;
			delete from pg_temp.gp_going where session = v_going.session;
			v_session := pg_temp.cis_session(v_going.session);
			if v_session.tries_session_id is not null then
				v_n := v_n + 1;
				update public.qorpera_surface_sessions set checks_summary = jsonb_build_object('status', case when v_n % 4 = 0 then 'failed' else 'passed' end,
					'summary', 'Tried.') where id = v_session.id;
				perform public.qorpera_surface_complete_session_turn(v_session.id, 'ready', 'Tried.', null, null, null, v_session.lease_token);
				continue;
			end if;
			select round.* into v_round from public.qorpera_goal_rounds as round where round.session_id = v_session.id and round.ended_at is null;
			select goal.* into v_goal from public.qorpera_goals as goal where goal.id = v_round.goal_id;
			perform pg_temp.base_assert(pg_temp.ga_leaves(v_session.id, '{"sign":"Somebody can do more","left":"Done."}') = 'ok', 'it leaves a line');
			if v_goal.says not like '%stands still%' then
				insert into public.qorpera_surface_changes(profile_id, surface_id, session_id, seq, title, kind, status, head_sha)
				select v_session.profile_id, v_session.surface_id, v_session.id, coalesce(max(change.seq), 0) + 1, 'Work', 'git_range', 'staged',
					encode(extensions.digest(v_session.id::text || v_round.number || v_going.turn || v_t::text, 'sha1'), 'hex')
				from public.qorpera_surface_changes as change where change.session_id = v_session.id;
			end if;
			perform public.qorpera_surface_complete_session_turn(v_session.id, 'ready', 'Over.', null, null, null, v_session.lease_token);
		end loop;
		insert into pg_temp.gp_over
		select goal.number, round.number, v_t from public.qorpera_goal_rounds as round join public.qorpera_goals as goal on goal.id = round.goal_id
		join public.qorpera_surface_sessions as session on session.id = round.session_id
		where round.ended_at is null and session.state in ('ready', 'failed')
			and not exists (select 1 from pg_temp.gp_over as known where known.goal = goal.number and known.round = round.number);
		if v_look_ends <= v_t then
			v_look_ends := null;
			v_settles := true;
			perform pg_temp.ga_settle();
			for v_back in select goal.number from public.qorpera_goals as goal where goal.state = 'back' loop
				perform pg_temp.gp_change(jsonb_build_object('action', 'change', 'number', v_back, 'says', 'It stands still, said in other words.', 'why', 'Nothing moved.'));
			end loop;
			if (select count(*) from public.qorpera_goals where state <> 'ended') < 2 then
				perform pg_temp.gp_change('{"action":"add","says":"Something new that moves.","worksIn":"portal"}');
			end if;
		end if;
		if v_t >= v_approved + interval '9 hours' then
			v_approved := v_t;
			update public.qorpera_surface_changes set status = 'merged', published_at = v_t where status = 'staged'
				and public.qorpera_surface_approval_block(pg_temp.cis_session(session_id), null) is null;
			update public.qorpera_surface_sessions as session set state = 'completed' where state = 'ready' and public.qorpera_surface_approval_block(session, null) is null;
			perform pg_temp.ga_settle() where v_look_ends is null;
		end if;
		perform pg_temp.gp_room(3);
		perform pg_temp.base_claims('service_role');
		v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(16, 'sessions');
		if jsonb_path_exists(v_claimed, '$.automations[*] ? (@.key == "cofounder-pulse")') then
			perform public.qorpera_surface_trigger_automation((pg_temp.ga_pulse()).id);
			insert into pg_temp.gp_looks values (v_t, pg_temp.ga_told());
			v_look_ends := v_t + interval '8 minutes';
		end if;
		for v_id in select (item ->> 'sessionId')::uuid from jsonb_array_elements(v_claimed -> 'sessions') as item loop
			v_session := pg_temp.cis_session(v_id);
			if v_session.tries_session_id is null then
				select goal.* into v_goal from public.qorpera_goal_rounds as round join public.qorpera_goals as goal on goal.id = round.goal_id
				where round.session_id = v_id and round.ended_at is null;
				if v_session.to_prove_id is null and v_goal.says not like '%stands still%' then perform pg_temp.gp_takes(v_id); end if;
			end if;
			insert into pg_temp.gp_going values (v_id, v_t + case when v_session.tries_session_id is not null then interval '13 minutes'
				else (25 + (v_n * 17) % 45) * interval '1 minute' end, v_n) on conflict (session) do update set ends_at = excluded.ends_at, turn = excluded.turn;
		end loop;
		update public.qorpera_surface_sessions set lease_expires_at = v_t + interval '1 day' where state = 'running';
		update pg_temp.gp_over as over set next_at = v_t where over.next_at is null and exists (select 1 from public.qorpera_goal_rounds as round
			join public.qorpera_goals as goal on goal.id = round.goal_id join public.qorpera_surface_sessions as session on session.id = round.session_id
			where goal.number = over.goal and round.number = over.round + 1 and session.state = 'running');
		insert into pg_temp.gp_seen select v_t, (to_jsonb(company) ->> 'used')::integer,
			public.qorpera_surface_finished_waiting(pg_temp.cis('shop')::uuid) + public.qorpera_surface_finished_waiting(pg_temp.cis('portal')::uuid)
		from public.qorpera_filled_company(pg_temp.clp_company(), v_t) as company;
		v_t := least(v_t + interval '10 minutes', case when v_settles then v_t + interval '20 seconds' end, v_look_ends,
			(select min(ends_at) from pg_temp.gp_going where ends_at > v_t));
	end loop;
	perform pg_temp.play(v_to);
end $$;
create function pg_temp.gp_told() returns text language sql as $$
	select string_agg(line.said, '; ' order by line.number) || (select format(' | check-ins %s, most used %s, most waiting %s',
		(select count(*) from pg_temp.gp_looks), max(used), max(waiting)) from pg_temp.gp_seen)
	from (select goal.number, format('goal %s %s (%s): %s moved, %s nothing, %s failed', goal.number, goal.state, goal.says,
			count(*) filter (where round.ended_as = 'moved'), count(*) filter (where round.ended_as = 'nothing'), count(*) filter (where round.ended_as = 'failed')) as said
		from public.qorpera_goals as goal left join public.qorpera_goal_rounds as round on round.goal_id = goal.id group by goal.id) as line
$$;
create function pg_temp.gp_holds(p_holds boolean, p_message text) returns void language sql as $$
	select pg_temp.base_assert(coalesce(p_holds, false), p_message || ': ' || pg_temp.gp_told())
$$;

do $$
declare v_slow text; v_hours numeric;
begin
	update public.qorpera_surface_automations set prompt = 'This one stands still.' where id = (pg_temp.ga_goal(2)).automation_id;
	perform pg_temp.gp_play(48);
	select string_agg(format('goal %s round %s waited %s', over.goal, over.round, over.next_at - over.ended_at), ', ') into v_slow
	from pg_temp.gp_over as over join public.qorpera_goals as goal on goal.number = over.goal
	join public.qorpera_goal_rounds as round on round.goal_id = goal.id and round.number = over.round
	where round.ended_as = 'moved' and over.ended_at < pg_temp.played() - interval '1 minute' and (over.next_at - over.ended_at <= interval '1 minute') is distinct from true;
	perform pg_temp.gp_holds(v_slow is null, 'a round that moved is followed by the next within a minute (' || coalesce(v_slow, '') || ')');
	perform pg_temp.gp_holds((select count(*) >= 20 from public.qorpera_goal_rounds where goal_id = (pg_temp.ga_goal(1)).id and ended_as = 'moved'), 'the first goal goes on by itself for two days');
	select sum(extract(epoch from coalesce(round.ended_at, pg_temp.played()) - round.started_at)) / 3600 into v_hours
	from public.qorpera_goal_rounds as round where round.goal_id = (pg_temp.ga_goal(1)).id;
	perform pg_temp.gp_holds(v_hours >= 43, 'nine hours of ten, not ' || round(v_hours, 1));
	perform pg_temp.gp_holds((pg_temp.ga_goal(2)).state = 'ended' and (select count(*) = 6 from public.qorpera_goal_rounds where goal_id = (pg_temp.ga_goal(2)).id),
		'the goal that stands still is taken back after three rounds and ends after three more');
	perform pg_temp.gp_holds(exists (select 1 from pg_temp.gp_looks where told like '%This one stands still. (TAKEN BACK: Three rounds in a row moved nothing.%'), 'and the Co-Founder was told');
	perform pg_temp.gp_holds((select count(*) > 5 from public.qorpera_goal_rounds where goal_id = (pg_temp.ga_goal(4)).id and ended_as = 'moved'), 'its place goes to a goal that moves');
	perform pg_temp.gp_holds((select count(*) = count(distinct round.showed) and count(*) > 30 from public.qorpera_goal_rounds as round where 'stranger' = any (round.moved)),
		'nothing is shown twice');
	perform pg_temp.gp_holds(not exists (select 1 from public.qorpera_goal_rounds as one join public.qorpera_goal_rounds as other on other.id > one.id
		and other.showed = one.showed and tstzrange(one.started_at, one.ended_at) && tstzrange(other.started_at, other.ended_at)), 'and nothing is taken by two at once');
	perform pg_temp.gp_holds((select max(used) <= 3 and max(waiting) <= 2 from pg_temp.gp_seen), 'never more at work than places, and one version waits for each goal');
	perform pg_temp.gp_holds((select count(*) between 10 and 60 from pg_temp.gp_looks) and not exists (select 1 from pg_temp.gp_looks as look
		where look.at > (select min(at) from pg_temp.gp_looks) and not exists (select 1 from pg_temp.gp_looks as earlier where earlier.at < look.at and earlier.at >= look.at - interval '4 hours 10 minutes')),
		'the Co-Founder comes when something changed, and at least every four hours');
end $$;

rollback;
