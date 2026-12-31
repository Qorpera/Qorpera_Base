-- @fixture 1478_fill_places.test.sql until "savepoint fp_ready;"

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
			and class.relname ~ '^qorpera_(mission|swarm|surface|wake|execution|runner|coding|runtime_worker|plan|fill|cloud_routine|folder|native|claude)'
		group by class.oid loop
		execute format('alter table %s %s', v.name, v.changes);
	end loop;
end $$;
set constraints all deferred;

create temporary table fp_going(run uuid primary key, session uuid, ends_at timestamptz, ending text);
create temporary table fp_seen(at timestamptz, places integer, used integer);

do $$
declare v_run jsonb;
begin
	perform pg_temp.fp_last_look('3 hours');
	perform pg_temp.fp_pass();
	update public.qorpera_surface_automations set next_run_at = pg_temp.played() where key = 'cofounder-pulse';
	perform pg_temp.base_assert(pg_temp.fp_looks(), 'one real check-in runs');
	v_run := pg_temp.cwf_go(pg_temp.fp_check_in());
	perform pg_temp.cwf_end(v_run);
	perform pg_temp.cis_keep('pattern', v_run ->> 'runId');
end $$;

set constraints all immediate;
alter table public.qorpera_execution_runs disable trigger all;
alter table public.qorpera_execution_sponsor_reservations disable trigger all;
alter table public.qorpera_runner_assignments disable trigger all;
set constraints all deferred;
create function pg_temp.fp_works(p_from timestamptz, p_to timestamptz default null) returns uuid language plpgsql as $$
declare v_run uuid := extensions.gen_random_uuid(); v_job uuid := extensions.gen_random_uuid(); v_pattern uuid := pg_temp.cis('pattern')::uuid;
	v_new jsonb := jsonb_build_object('run_id', v_run, 'job_id', v_job, 'created_at', p_from);
begin
	insert into public.qorpera_execution_runs select (jsonb_populate_record(run, v_new || jsonb_build_object('id', v_run, 'source_id', v_run))).*
	from public.qorpera_execution_runs as run where run.id = v_pattern;
	insert into public.qorpera_execution_sponsor_reservations select (jsonb_populate_record(paid, v_new || '{"status":"reserved","settled_at":null,"actual_microusd":null}')).*
	from public.qorpera_execution_sponsor_reservations as paid where paid.run_id = v_pattern;
	insert into public.qorpera_runner_assignments select (jsonb_populate_record(attempt, v_new || jsonb_build_object('id', v_run,
		'claim_id', v_run, 'accepted_at', p_from, 'finished_at', p_to, 'status', case when p_to is null then 'accepted' else 'completed' end))).*
	from public.qorpera_runner_assignments as attempt where attempt.run_id = v_pattern;
	return v_run;
end $$;
create function pg_temp.fp_reads(p_used numeric, p_reset timestamptz) returns void language sql as $$
	select public.qorpera_keep_plan_reading(pg_temp.cis('login')::uuid, null, 'week', 'Weekly', floor(least(100, p_used)), p_reset, pg_temp.played())
$$;

create function pg_temp.fp_mission_of_six(p_number integer) returns void language sql as $$
	select public.qorpera_native_mission_create(pg_temp.clp_company(), 'Mission ' || p_number, 'Mission', null,
		(select jsonb_agg(jsonb_build_object('taskKey', 't' || n, 'surfaceId', pg_temp.cis(case when p_number % 2 = 0 then 'shop' else 'portal' end),
			'title', 'Task ' || n, 'prompt', 'Task ' || n, 'reviewPolicy', 'none',
			'dependsOn', case when n > 3 then jsonb_build_array('t' || n - 3) else '[]' end)) from generate_series(1, 6) as n),
		pg_temp.cis('pattern')::uuid)::text::void
$$;

create function pg_temp.fp_play(p_from timestamptz, p_cofounder text, p_owner_percent numeric default 0, p_paused tstzrange default 'empty')
returns void language plpgsql as $$
declare
	v_t timestamptz := p_from; v_to constant timestamptz := p_from + interval '7 days'; v_hour timestamptz := '-infinity';
	v_going pg_temp.fp_going; v_claimed jsonb; v_id uuid; v_company record; v_before integer; v_used numeric; v_said text;
	v_minutes constant integer[] := array[100, 200, 300, 150, 250]; v_n integer := 0; v_looks integer := 0;
begin
	perform pg_temp.play(p_from - interval '72 hours');
	perform pg_temp.fp_works(p_from - interval '72 hours', p_from) from generate_series(1, 2);
	for v_i in 0 .. 71 loop
		perform pg_temp.play(p_from - interval '72 hours' + v_i * interval '1 hour');
		perform pg_temp.fp_reads(v_i * 2 * 0.18, p_from);
	end loop;
	update public.qorpera_surface_automations set last_run_at = p_from - interval '1 day' where key = 'cofounder-pulse';
	while v_t < v_to loop
		perform pg_temp.play(v_t);
		perform pg_temp.base_claims('service_role');
		for v_going in select * from pg_temp.fp_going where ends_at <= v_t order by ends_at, run loop
			delete from pg_temp.fp_going where run = v_going.run;
			update public.qorpera_runner_assignments set status = 'completed', finished_at = v_t where run_id = v_going.run;
			update public.qorpera_wake_occurrences set status = 'cancelled', finished_at = v_t
			where status = 'queued' and (source_kind <> 'schedule' or v_going.ending = 'looked');
			if v_going.ending = 'looked' then
				select version.prompt into v_said from public.qorpera_cloud_routine_versions as version
				where version.routine_id = (pg_temp.fp_pulse()).routine_id order by version.version desc limit 1;
				v_looks := v_looks + 1;
				if p_cofounder = 'works' and v_looks % 3 = 0 then perform pg_temp.fp_mission_of_six(v_looks / 3); end if;
				for v_i in 1 .. case when p_cofounder = 'silent' or (p_cofounder = 'works' and v_looks % 3 = 0) then 0 else (regexp_match(v_said, '([0-9]+) places? (is|are) free'))[1]::integer end loop
					v_n := v_n + 1;
					perform pg_temp.fp_company((array['shop', 'portal', 'strategy'])[1 + v_n % 3], 'Piece ' || v_n);
				end loop;
			else
				if v_going.ending = 'finished' then
					insert into public.qorpera_surface_changes(profile_id, surface_id, session_id, seq, title, kind, status, head_sha)
					select session.profile_id, session.surface_id, session.id, 1, 'Work', 'git_range', 'staged',
						encode(extensions.digest(session.id::text, 'sha1'), 'hex')
					from public.qorpera_surface_sessions as session where session.id = v_going.session;
				end if;
				perform public.qorpera_surface_complete_session_turn(v_going.session, case v_going.ending when 'fails' then 'failed' else 'ready' end,
					'Over.', null, null, null, (pg_temp.cis_session(v_going.session)).lease_token);
				update public.qorpera_surface_sessions set state = 'queued', turn_member_initiated = false, retry_count = 0
				where id = v_going.session and state = 'failed';
			end if;
		end loop;
		if p_paused @> v_t then
			insert into public.qorpera_company_execution_pauses(profile_id, paused_by_user_id)
			values (pg_temp.clp_company(), pg_temp.cis_dana()) on conflict do nothing;
		else
			delete from public.qorpera_company_execution_pauses;
		end if;
		if date_trunc('hour', v_t) > v_hour then
			v_hour := date_trunc('hour', v_t);
			select p_owner_percent + coalesce(sum(extract(epoch from work.ended_at - work.started_at)) / 3600, 0) * 0.18 into v_used
			from public.qorpera_plan_work(pg_temp.cis('login')::uuid, p_from, v_t) as work;
			perform pg_temp.fp_reads(v_used, v_to);
			perform public.qorpera_step_plan_rooms(pg_temp.cis('login')::uuid, v_t);
			if extract(hour from v_t) in (9, 18) then
				update public.qorpera_missions set status = 'completed', completed_at = v_t where status = 'ready';
				update public.qorpera_surface_changes set status = 'merged' where status = 'staged'
					and public.qorpera_surface_approval_block(pg_temp.cis_session(session_id), null) is null;
				update public.qorpera_surface_sessions as session set state = 'completed' where state = 'ready'
					and public.qorpera_surface_approval_block(session, null) is null;
			end if;
		end if;
		select company.used into v_before from public.qorpera_filled_company(pg_temp.clp_company(), v_t) as company;
		perform pg_temp.base_claims('service_role');
		v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(16, 'sessions');
		if jsonb_path_exists(v_claimed, '$.automations[*] ? (@.key == "cofounder-pulse")') then
			perform public.qorpera_surface_trigger_automation((pg_temp.fp_pulse()).id);
			insert into pg_temp.fp_going values (pg_temp.fp_works(v_t), null, v_t + interval '4 minutes', 'looked');
		end if;
		for v_id in select (item ->> 'sessionId')::uuid from jsonb_array_elements(v_claimed -> 'sessions') as item loop
			v_n := v_n + 1;
			insert into pg_temp.fp_going values (pg_temp.fp_works(v_t), v_id,
				v_t + case when p_cofounder = 'fails' then 1 else v_minutes[1 + v_n % 5] end * interval '1 minute',
				case when p_cofounder = 'fails' then 'fails' when v_n % 4 = 0 then 'finished' else 'answered' end);
		end loop;
		update public.qorpera_surface_sessions set lease_expires_at = v_t + interval '1 day' where state = 'running';
		select company.* into v_company from public.qorpera_filled_company(pg_temp.clp_company(), v_t) as company;
		perform pg_temp.base_assert(v_company.used <= greatest(v_company.places, v_before), format('%s: %s at work on %s places',
			v_t, v_company.used, v_company.places));
		insert into pg_temp.fp_seen values (v_t, v_company.places, v_company.used);
		v_t := least(v_hour + interval '1 hour', (select min(ends_at) from pg_temp.fp_going), (select min(due.at) from (
			select v_company.last_look_at + pace.look_wait as at from public.qorpera_fill_places_pace(pg_temp.clp_company()) as pace
			union all select pace.retry_from from public.qorpera_fill_places_pace(pg_temp.clp_company()) as pace) as due
			where due.at > v_t));
	end loop;
	perform pg_temp.play(v_to);
end $$;
create function pg_temp.fp_used() returns numeric language sql as $$
	select max(used_percent) from public.qorpera_plan_readings where resets_at = pg_temp.played()
$$;
create function pg_temp.fp_days(p_step interval) returns table (from_at timestamptz, to_at timestamptz, places numeric, in_use numeric,
	left_empty numeric, percent numeric) language sql as $$
	select * from public.qorpera_places_in_use(pg_temp.clp_company(), pg_temp.played() - interval '7 days', pg_temp.played(), p_step)
$$;
create function pg_temp.fp_told() returns text language sql as $$
	select format('looks %s, starts %s, failed %s, used %s %%, days ', pg_temp.fp_count('look'), pg_temp.fp_count('started'),
		pg_temp.fp_count('failed'), pg_temp.fp_used()) || string_agg(day.percent || '% of ' || day.places || ', ' || day.left_empty || ' left empty', '; ')
	from pg_temp.fp_days(interval '1 day') as day
$$;
create function pg_temp.fp_holds(p_holds boolean, p_message text) returns void language sql as $$
	select pg_temp.base_assert(coalesce(p_holds, false), p_message || ': ' || pg_temp.fp_told())
$$;
create function pg_temp.fp_day(p_days numeric) returns timestamptz language sql as $$
	select pg_temp.cis('from')::timestamptz + p_days * interval '1 day'
$$;

insert into public.qorpera_fill_places_companies(profile_id) values (pg_temp.clp_company());
delete from public.qorpera_plan_rooms;
select pg_temp.cis_keep('strategy', (select id::text from public.qorpera_surfaces where slug = 'strategy')),
	pg_temp.cis_keep('from', (date_trunc('day', pg_temp.played()) + interval '5 days')::text) \g /dev/null
savepoint fp_begin;

do $$
begin
	perform pg_temp.fp_play(pg_temp.fp_day(0), 'works');
	perform pg_temp.fp_holds((select bool_and(percent >= 80) from pg_temp.fp_days('2 days')), 'works: four fifths of the places are in use over any two days');
	perform pg_temp.fp_holds((select bool_and(places = 3) from pg_temp.fp_seen where at < pg_temp.fp_day(4)), 'works: three places');
	perform pg_temp.fp_holds(pg_temp.fp_used() between 95 and 99, 'works: the plan is used, and lasts until it starts afresh');
	perform pg_temp.fp_holds((select max(used) >= 7 from pg_temp.fp_seen where at > pg_temp.fp_day(6.5)),
		'works: in the last twelve hours more agents work');
	perform pg_temp.fp_holds(pg_temp.fp_count('look') < 200, 'works: about one look for each piece of work');
	perform pg_temp.fp_holds((select count(*) >= 10 and bool_and(status = 'completed' or created_at > pg_temp.fp_day(5.5))
		from public.qorpera_missions), 'works: every mission comes to its end: '
		|| (select string_agg(status || to_char(created_at, ' DD HH24:MI'), ', ' order by created_at) from public.qorpera_missions));
end $$;
rollback to savepoint fp_begin;

do $$
begin
	perform pg_temp.fp_play(pg_temp.fp_day(0), 'silent');
	perform pg_temp.fp_holds(pg_temp.fp_count('started') = 0 and pg_temp.fp_count('look') between 40 and 48,
		'silent: a look every four hours once it is clear that nothing is to be done');
	perform pg_temp.fp_holds((select bool_and(left_empty > places - 0.1) from pg_temp.fp_days('1 day')),
		'silent: the empty places are said to be left empty');
end $$;
rollback to savepoint fp_begin;

do $$
begin
	perform pg_temp.fp_play(pg_temp.fp_day(0), 'fails');
	perform pg_temp.fp_holds(pg_temp.fp_count('failed') between 40 and 50 and pg_temp.fp_count('done') = 0,
		'fails: work that always fails is tried a few times a day');
	perform pg_temp.fp_holds((select bool_and(left_empty = 0) from pg_temp.fp_days('1 day')), 'fails: and is not taken for nothing to do');
end $$;
rollback to savepoint fp_begin;

do $$
begin
	perform pg_temp.fp_play(pg_temp.fp_day(0), 'works', 90);
	perform pg_temp.fp_holds(not exists (select 1 from public.qorpera_fill_places_log where at < pg_temp.fp_day(6.5)),
		'limit: a plan its owner used up brings no look and no work');
	perform pg_temp.fp_holds(pg_temp.fp_count('started') > 10 and pg_temp.fp_used() between 95 and 99, 'limit: until the kept tenth is free');
end $$;
rollback to savepoint fp_begin;

do $$
begin
	perform pg_temp.fp_play(pg_temp.fp_day(0), 'works', 0, tstzrange(pg_temp.fp_day(2), pg_temp.fp_day(4)));
	perform pg_temp.fp_holds(not exists (select 1 from public.qorpera_fill_places_log where kind in ('look', 'started')
		and at >= pg_temp.fp_day(2) and at < pg_temp.fp_day(4)), 'paused: nothing begins');
	perform pg_temp.fp_holds((select count(*) = 5 from pg_temp.fp_days('1 day') where percent >= 80), 'paused: the other five days are full');
	perform pg_temp.fp_holds(pg_temp.fp_used() between 95 and 99, 'paused: and the days after take up what was left');
end $$;

rollback;
