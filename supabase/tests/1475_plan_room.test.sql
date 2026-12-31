-- @fixture 1459_claude_login_opens_for_the_run_it_pays.test.sql until "create function pg_temp.clv_open("

create function pg_temp.pr_login() returns uuid language sql immutable as $$ select '14580000-0000-4000-8000-0000000000c1'::uuid $$;
create function pg_temp.pr_next() returns uuid language sql immutable as $$ select '14580000-0000-4000-8000-0000000000c2'::uuid $$;
create function pg_temp.pr_second() returns uuid language sql immutable as $$ select '14750000-0000-4000-8000-000000000010'::uuid $$;
create function pg_temp.pr_opus() returns text language sql immutable as $$ select 'claude-opus-5-6'::text $$;
create function pg_temp.pr_usage(p_used numeric, p_at timestamptz, p_reset timestamptz, p_model numeric default null)
returns jsonb language sql as $$
	select jsonb_build_object('observedAt', to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), 'windows',
		jsonb_build_array(jsonb_build_object('id', 'seven_day', 'label', 'Weekly', 'usedPercent', p_used, 'resetAt',
			to_char(p_reset at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')))
		|| case when p_model is null then '[]'::jsonb else jsonb_build_array(jsonb_build_object('id', 'seven_day_model',
			'label', 'Weekly · Opus', 'usedPercent', p_model, 'resetAt',
			to_char(p_reset at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))) end)
$$;
create function pg_temp.pr_as(p_user uuid, p_sql text) returns jsonb language plpgsql as $$
declare v jsonb;
begin
	perform pg_temp.base_claims('authenticated', p_user);
	set local role authenticated;
	begin
		execute p_sql into v;
	exception when others then v := jsonb_build_object('error', sqlstate, 'message', sqlerrm);
	end;
	reset role;
	perform pg_temp.base_claims('service_role');
	return v;
end $$;
create function pg_temp.pr_broker(p_capability text, p_secret text default repeat('c', 64)) returns jsonb language plpgsql as $$
declare v jsonb; v_self text := session_user;
begin
	perform set_config('session_authorization', 'qorpera_secret_broker', true);
	begin
		v := public.qorpera_begin_plan_reading('12680000-0000-4000-8000-000000000040', p_secret, p_capability);
	exception when others then v := jsonb_build_object('error', sqlstate);
	end;
	perform set_config('session_authorization', v_self, true);
	return v;
end $$;
create function pg_temp.pr_binding() returns jsonb language sql as $$
	select pg_temp.clv_binding() || jsonb_build_object('provider', run.model_provider, 'model', run.model_id,
		'nativeHarness', public.qorpera_native_harness_for(run.model_provider))
	from public.qorpera_execution_runs as run where run.id = (pg_temp.clv_binding() ->> 'runId')::uuid
$$;
create function pg_temp.pr_near(p_got numeric, p_want numeric, p_message text, p_by numeric default 0.05) returns void
language plpgsql as $$
begin
	if p_got is null or abs(p_got - p_want) > p_by then
		raise exception 'plan_room: % (got %, want %)', p_message, p_got, p_want; end if;
end $$;
create function pg_temp.pr_readings() returns bigint language sql as $$
	select count(*) from public.qorpera_plan_readings where login_id = pg_temp.pr_login()
$$;
create function pg_temp.pr_last() returns public.qorpera_plan_readings language sql as $$
	select * from public.qorpera_plan_readings where login_id = pg_temp.pr_login() and window_kind = 'week'
	order by read_at desc, id desc limit 1
$$;
create function pg_temp.pr_share(p_company uuid, p_percent integer, p_early boolean default false, p_by_day boolean default false)
returns jsonb language sql as $$
	select pg_temp.pr_as(pg_temp.clp_owner(), format('select public.qorpera_set_plan_share(%L, %L, %L, %L, %L)',
		p_company, pg_temp.pr_login(), p_percent, p_early, p_by_day))
$$;
create function pg_temp.pr_plan(p_answer jsonb) returns jsonb language sql as $$
	select plan from jsonb_array_elements(p_answer -> 'plans') as plan where plan ->> 'loginId' = pg_temp.pr_login()::text
$$;

do $$
declare v_role text; v_name text;
begin
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		for v_name in select p.oid::regprocedure::text from pg_catalog.pg_proc as p
			where p.pronamespace = 'public'::regnamespace and p.proname in ('qorpera_plan_room_member', 'qorpera_plan_logins',
				'qorpera_plan_shares_standing', 'qorpera_keep_plan_reading', 'qorpera_plan_work', 'qorpera_plan_edges',
				'qorpera_plan_speed', 'qorpera_plan_week', 'qorpera_plan_reckon', 'qorpera_step_plan_rooms',
				'qorpera_plan_model_used_up', 'qorpera_plan_foretold', 'qorpera_plan_places', 'qorpera_plan_hour_weight',
				'qorpera_plan_reading_claude', 'qorpera_plan_reading_chatgpt', 'qorpera_plan_follows_sign_in') loop
			perform pg_temp.base_assert(not has_function_privilege(v_role, v_name, 'execute'), v_role || ' calls ' || v_name);
		end loop;
		foreach v_name in array array['companies', 'readings', 'shares', 'rooms'] loop
			v_name := case v_name when 'companies' then 'public.qorpera_plan_room_companies' else 'public.qorpera_plan_' || v_name end;
			perform pg_temp.base_assert(not has_table_privilege(v_role, v_name, 'select'), v_role || ' reads ' || v_name);
		end loop;
		perform pg_temp.base_assert(has_function_privilege(v_role, 'public.qorpera_begin_plan_reading(uuid,text,text)', 'execute')
			= (v_role = 'qorpera_secret_broker'), 'only the vault begins a plan reading');
		perform pg_temp.base_assert(has_function_privilege(v_role,
			'public.qorpera_set_plan_share(uuid,uuid,integer,boolean,boolean)', 'execute') = (v_role = 'authenticated'),
			'only a signed-in member sets a share');
	end loop;
end $$;

do $$
declare v_now timestamptz := clock_timestamp(); v_reset timestamptz := date_trunc('hour', clock_timestamp()) + interval '3 days';
	v_binding jsonb := pg_temp.pr_binding(); v jsonb; v_last public.qorpera_plan_readings;
begin
	perform pg_temp.base_assert((select count(*) from public.qorpera_plan_room_companies) = 0, '1: created off');
	perform public.qorpera_record_claude_run_usage(v_binding, pg_temp.pr_usage(10, v_now - interval '50 minutes', v_reset));
	perform pg_temp.base_assert(pg_temp.pr_readings() = 0, '1: off keeps no reading');
	v := pg_temp.pr_as(pg_temp.clp_owner(), format('select public.qorpera_read_plan_rooms(%L)', pg_temp.clp_company()));
	perform pg_temp.base_assert(v -> 'open' = 'false' and v -> 'plans' = '[]', '1: off shows nothing: ' || v::text);
	perform pg_temp.base_assert(pg_temp.pr_share(pg_temp.clp_company(), 50) ->> 'error' = '42501', '1: off takes no share');
	perform pg_temp.base_assert(pg_temp.pr_broker(repeat('1', 64)) -> 'request' = 'null', '1: off asks for no reading');

	insert into public.qorpera_plan_room_companies(profile_id) values (pg_temp.clp_company());
	perform public.qorpera_record_claude_run_usage(v_binding, pg_temp.pr_usage(20, v_now - interval '40 minutes', v_reset));
	perform public.qorpera_record_claude_run_usage(v_binding, pg_temp.pr_usage(20, v_now - interval '39 minutes', v_reset));
	perform public.qorpera_record_claude_run_usage(v_binding, pg_temp.pr_usage(21, v_now - interval '38 minutes', v_reset));
	perform public.qorpera_record_claude_run_usage(v_binding, pg_temp.pr_usage(20, v_now - interval '37 minutes', v_reset));
	perform pg_temp.base_assert(pg_temp.pr_readings() = 2, '2: one row for each new number');
	v_last := pg_temp.pr_last();
	perform pg_temp.base_assert(v_last.used_percent = 21 and v_last.readings = 2 and v_last.window_started_at = v_reset - interval '7 days'
		and v_last.last_read_at = (select (usage ->> 'observedAt')::timestamptz from public.qorpera_claude_logins where id = pg_temp.pr_login()),
		'2: an answer that comes late never lowers it: ' || to_jsonb(v_last)::text);

	perform public.qorpera_record_claude_run_usage(v_binding, pg_temp.pr_usage(3, v_now - interval '36 minutes', v_reset));
	v_last := pg_temp.pr_last();
	perform pg_temp.base_assert(v_last.used_percent = 3 and not v_last.starts_at_zero
		and v_last.window_started_at between v_now - interval '38 minutes' and v_now - interval '36 minutes',
		'2: a reset the owner used starts the plan''s week again: ' || to_jsonb(v_last)::text);

	update public.qorpera_plan_readings set resets_at = v_now - interval '35 minutes' where id = v_last.id;
	perform public.qorpera_record_claude_run_usage(v_binding, pg_temp.pr_usage(1, v_now - interval '30 minutes',
		v_now - interval '35 minutes' + interval '7 days'));
	v_last := pg_temp.pr_last();
	perform pg_temp.base_assert(v_last.used_percent = 1 and v_last.starts_at_zero
		and abs(extract(epoch from v_last.window_started_at - (v_now - interval '35 minutes'))) < 2,
		'2: the plan''s own reset starts it from nothing: ' || to_jsonb(v_last)::text);

	update public.qorpera_claude_logins set usage = pg_temp.pr_usage(2, v_now - interval '20 minutes', v_reset, 40), usage_read_at = v_now
	where id = pg_temp.pr_login();
	perform pg_temp.base_assert((select used_percent = 40 from public.qorpera_plan_readings
		where login_id = pg_temp.pr_login() and window_kind = 'week_model'), '2: a full reading keeps the model''s own week too');
	update public.qorpera_claude_logins set usage = pg_temp.pr_usage(2, v_now - interval '19 minutes', v_reset, 55) where id = pg_temp.pr_login();
	perform pg_temp.base_assert((select max(used_percent) = 40 from public.qorpera_plan_readings
		where login_id = pg_temp.pr_login() and window_kind = 'week_model'), '2: a run''s reading brings no new one of it');
end $$;

do $$
declare v_run uuid := (pg_temp.clv_binding() ->> 'runId')::uuid; v_plain uuid := (pg_temp.clv_binding('clp_plain') ->> 'runId')::uuid;
	v_start timestamptz := date_trunc('hour', clock_timestamp()) - interval '10 hours'; v_hours numeric; v_worker uuid := extensions.gen_random_uuid();
begin
	set local session_replication_role = replica;
	update public.qorpera_execution_sponsor_reservations set created_at = v_start where run_id in (v_run, v_plain);
	update public.qorpera_runner_assignments set status = 'failed', accepted_at = v_start, finished_at = v_start + interval '2 hours'
	where run_id = v_run;
	insert into public.qorpera_runner_assignments(id, claim_id, job_id, run_id, runner_id, capability_sha256, status, expires_at,
		created_at, accepted_at)
	select extensions.gen_random_uuid(), extensions.gen_random_uuid(), job_id, run_id, runner_id, repeat('e', 64), 'accepted', expires_at,
		v_start + interval '7 hours', v_start + interval '7 hours'
	from public.qorpera_runner_assignments where run_id = v_run;
	set local session_replication_role = origin;
	select sum(extract(epoch from ended_at - started_at)) / 3600 into v_hours
	from public.qorpera_plan_work(pg_temp.pr_login(), v_start, v_start + interval '9 hours');
	perform pg_temp.pr_near(v_hours, 4, '3: two hours, a wait of five that is no work, two hours', 0.001);
	select sum(extract(epoch from ended_at - started_at)) / 3600 into v_hours
	from public.qorpera_plan_work(pg_temp.pr_login(), v_start + interval '1 hour', v_start + interval '8 hours');
	perform pg_temp.pr_near(v_hours, 2, '3: only what lies between the two moments counts', 0.001);
	perform pg_temp.base_assert((select bool_and(work.profile_id = pg_temp.clp_company() and work.model = pg_temp.pr_opus())
		from public.qorpera_plan_work(pg_temp.pr_login(), v_start, v_start + interval '9 hours') as work), '3: its company and its model');

	set local session_replication_role = replica;
	insert into public.qorpera_runtime_workers(id, profile_id, environment_id, staff_agent_id, todo_id, worker_key, title, access, revival,
		dispatch, requested_by_user_id, steering_run_id, harness, claude_login_id, claude_model, claude_effort)
	select v_worker, run.profile_id, run.environment_id, run.staff_agent_id, extensions.gen_random_uuid(), 'plan-room', 'Plan room',
		'read', 'each', '{}', pg_temp.clp_owner(), v_run, 'claude-code', pg_temp.pr_login(), 'claude-fable-5-2', 'high'
	from public.qorpera_execution_runs as run where run.id = v_plain;
	update public.qorpera_wake_occurrences set source_kind = 'worker-dispatch', source_id = v_worker where run_id = v_plain;
	update public.qorpera_runner_assignments set status = 'completed', accepted_at = v_start, finished_at = v_start + interval '3 hours'
	where run_id = v_plain;
	set local session_replication_role = origin;
	perform pg_temp.pr_near((select sum(extract(epoch from ended_at - started_at)) / 3600
		from public.qorpera_plan_work(pg_temp.pr_login(), v_start, v_start + interval '9 hours') where model = 'claude-fable-5-2'), 3,
		'3: a Claude worker under a ChatGPT payer works on its own Claude login', 0.001);
	set local session_replication_role = replica;
	update public.qorpera_claude_logins set replaced_by = pg_temp.pr_login() where id = pg_temp.pr_next();
	update public.qorpera_runtime_workers set claude_login_id = pg_temp.pr_next() where id = v_worker;
	set local session_replication_role = origin;
	perform pg_temp.pr_near((select sum(extract(epoch from ended_at - started_at)) / 3600
		from public.qorpera_plan_work(pg_temp.pr_login(), v_start, v_start + interval '9 hours')), 7,
		'3: work from before a new sign-in still counts', 0.001);
	set local session_replication_role = replica;
	update public.qorpera_claude_logins set replaced_by = null where id = pg_temp.pr_next();
	set local session_replication_role = origin;
end $$;

do $$
declare v_reset constant timestamptz := '2026-11-09 00:00:00Z'; v_from constant timestamptz := '2026-11-02 00:00:00Z';
begin
	perform pg_temp.pr_near(public.qorpera_plan_places(90, 0.2, v_from, v_reset, 'UTC', false, false), 2.68, '4: even', 0.005);
	perform pg_temp.pr_near(public.qorpera_plan_places(90, 0.2, v_from, v_reset, 'UTC', true, false), 3.57, '4: early, first half', 0.005);
	perform pg_temp.pr_near(public.qorpera_plan_places(30, 0.2, v_from + interval '84 hours', v_reset, 'UTC', true, false), 1.79,
		'4: early, second half', 0.005);
	perform pg_temp.pr_near(public.qorpera_plan_places(90, 0.2, v_from, v_reset, 'UTC', false, true), 1.61, '4: by night', 0.005);
	perform pg_temp.pr_near(public.qorpera_plan_places(90 - 8 * 0.2 * 90 / 56, 0.2, v_from + interval '8 hours', v_reset, 'UTC', false, true),
		3.21, '4: by day', 0.005);
	perform pg_temp.pr_near(public.qorpera_plan_places(45, 0.2, v_from, v_reset, 'UTC', false, false), 1.34, '4: half a plan, even', 0.005);
	perform pg_temp.pr_near(public.qorpera_plan_places(45, 0.2, v_from, v_reset, 'UTC', true, false), 1.79, '4: half a plan, early', 0.005);
	perform pg_temp.pr_near(public.qorpera_plan_places(15, 0.2, v_from + interval '84 hours', v_reset, 'UTC', true, false), 0.89,
		'4: half a plan, late', 0.005);
	perform pg_temp.pr_near(public.qorpera_plan_places(45, 0.2, v_from, v_reset, 'UTC', false, true), 0.80, '4: half a plan, night', 0.005);
	perform pg_temp.pr_near(public.qorpera_plan_places(90, 0.2, v_from + interval '6 hours', v_reset, 'Asia/Kolkata', false, true)
		/ public.qorpera_plan_places(90, 0.2, v_from + interval '2 hours', v_reset, 'Asia/Kolkata', false, true), 2.02,
		'4: the day is the company''s own', 0.06);
	perform pg_temp.pr_near(public.qorpera_plan_places(90, 0.2, v_from, v_reset, 'UTC', true, true), 90 * 2 / (416 * 0.2),
		'4: early and by day together, a night in the first half', 0.005);
end $$;

create temporary table pr_work(profile_id uuid, model text, started_at timestamptz, ended_at timestamptz);
create temporary table pr_owner(started_at timestamptz, ended_at timestamptz, speed numeric);
create or replace function public.qorpera_plan_work(p_login_id uuid, p_from timestamptz, p_to timestamptz)
returns table (profile_id uuid, model text, started_at timestamptz, ended_at timestamptz)
language sql stable security definer set search_path = '' as $$
	select work.profile_id, work.model, greatest(work.started_at, p_from), least(work.ended_at, p_to) from pg_temp.pr_work as work
	where work.started_at < p_to and work.ended_at > p_from
$$;
create function pg_temp.pr_played(p_from timestamptz, p_to timestamptz, p_weeks timestamptz[], p_speed numeric default 0.2,
	p_step numeric default 1) returns void language plpgsql as $$
declare v_at timestamptz; v_week timestamptz; v_used numeric;
begin
	delete from public.qorpera_plan_readings where login_id = pg_temp.pr_login();
	for v_at in select generate_series(p_from, p_to, interval '10 minutes') loop
		select max(week) into v_week from unnest(p_weeks) as week where week <= v_at;
		select coalesce(sum(extract(epoch from least(work.ended_at, v_at) - greatest(work.started_at, v_week)) / 3600 * work.speed), 0) into v_used
		from (select started_at, ended_at, p_speed as speed from pg_temp.pr_work union all select * from pg_temp.pr_owner) as work
		where work.started_at < v_at and work.ended_at > v_week;
		perform public.qorpera_keep_plan_reading(pg_temp.pr_login(), null, 'week', 'Weekly',
			least(100, floor(v_used / p_step + 0.000001) * p_step), v_week + interval '7 days', v_at);
	end loop;
end $$;
create function pg_temp.pr_agents(p_company uuid, p_agents integer, p_from timestamptz, p_to timestamptz,
	p_model text default pg_temp.pr_opus()) returns void language sql as $$
	insert into pg_temp.pr_work select p_company, p_model, p_from, p_to from generate_series(1, p_agents)
$$;
create function pg_temp.pr_room(p_company uuid, p_at timestamptz) returns jsonb language sql as $$
	select to_jsonb(room) from public.qorpera_plan_reckon(pg_temp.pr_login(), p_at) as room where room.profile_id = p_company
$$;

select set_config('session_replication_role', 'replica', true) \g /dev/null
insert into public.qorpera_profiles(id, name, created_by_user_id, time_zone) values (pg_temp.pr_second(), 'Second', pg_temp.clp_owner(), 'UTC');
insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role)
values (pg_temp.pr_second(), pg_temp.clp_owner(), 'base-owner@example.test', 'Owner', 'owner');
update public.qorpera_profiles set time_zone = 'UTC' where id = pg_temp.clp_company();
select set_config('session_replication_role', 'origin', true) \g /dev/null
insert into public.qorpera_plan_room_companies(profile_id) values (pg_temp.pr_second());

do $$
declare v_one uuid := pg_temp.clp_company(); v_two uuid := pg_temp.pr_second(); v jsonb; v_other jsonb;
	v_w1 constant timestamptz := '2026-10-26 00:00:00Z'; v_w2 constant timestamptz := '2026-11-02 00:00:00Z';
	v_w3 constant timestamptz := '2026-11-09 00:00:00Z';
begin
	v := pg_temp.pr_share(v_one, 100);
	perform pg_temp.base_assert(pg_temp.pr_plan(v) ->> 'sharePercent' = '100' and pg_temp.pr_plan(v) ->> 'freePercent' = '100',
		'5: the owner gives the company the whole plan: ' || v::text);
	perform pg_temp.base_assert((pg_temp.pr_plan(v) -> 'room' ->> 'reckonedAt')::timestamptz
		between clock_timestamp() - interval '1 minute' and clock_timestamp(), '5: says when the room was reckoned: ' || v::text);
	perform pg_temp.base_assert(pg_temp.pr_share(v_two, 1) ->> 'error' = '23514', '5: shares of one plan end at 100');
	v := pg_temp.pr_share(v_one, 50);
	v := pg_temp.pr_share(v_two, 50);
	perform pg_temp.base_assert(pg_temp.pr_plan(v) ->> 'freePercent' = '50', '5: and say what is free: ' || v::text);
	perform pg_temp.base_assert(pg_temp.pr_share(v_two, 101) ->> 'error' = '22023', '5: no share over 100');
	v := pg_temp.pr_as('92400000-0000-4000-8000-000000000002', format('select public.qorpera_read_plan_rooms(%L)', v_one));
	perform pg_temp.base_assert(position(pg_temp.pr_login()::text in v::text) = 0, '5: another member sees none of it: ' || v::text);
	v := pg_temp.pr_as('92400000-0000-4000-8000-000000000002',
		format('select public.qorpera_set_plan_share(%L, %L, 10)', v_one, pg_temp.pr_login()));
	perform pg_temp.base_assert(v ->> 'error' = '42501', '5: nor sets it: ' || v::text);
	v := pg_temp.pr_share(v_two, null);
	perform pg_temp.base_assert(pg_temp.pr_plan(v) -> 'sharePercent' = 'null' and pg_temp.pr_plan(v) -> 'room' = 'null',
		'5: and takes it away again: ' || v::text);
	v := pg_temp.pr_share(v_one, 100);

	delete from public.qorpera_plan_readings where login_id = pg_temp.pr_login();
	perform pg_temp.base_assert(pg_temp.pr_room(v_one, v_w2) ->> 'why' = 'no_reading', '6: no reading, no number');
	perform pg_temp.pr_agents(v_one, 1, v_w2, v_w2 + interval '10 hours');
	perform pg_temp.pr_played(v_w2, v_w2 + interval '10 hours', array[v_w2]);
	v := pg_temp.pr_room(v_one, v_w2 + interval '10 hours');
	perform pg_temp.base_assert(v ->> 'why' = 'learning' and v ->> 'target' = '2', '6: two agents until the speed is known: ' || v::text);

	truncate pg_temp.pr_work;
	perform pg_temp.pr_agents(v_one, 2, v_w1, v_w2);
	perform pg_temp.pr_played(v_w1, v_w2 + interval '10 minutes', array[v_w1, v_w2]);
	perform pg_temp.pr_near(public.qorpera_plan_speed(pg_temp.pr_login(), pg_temp.pr_opus(), v_w2), 0.2, '7: the speed', 0.01);
	v := pg_temp.pr_room(v_one, v_w2);
	perform pg_temp.base_assert(v ->> 'why' = 'ready' and (v ->> 'plan_used_percent')::numeric = 0, '7: a new week: ' || v::text);
	perform pg_temp.pr_near((v ->> 'target')::numeric, 2.68, '7: the whole plan, even');
	perform pg_temp.pr_share(v_one, 100, true);
	perform pg_temp.pr_near((pg_temp.pr_room(v_one, v_w2) ->> 'target')::numeric, 3.57, '7: early');
	perform pg_temp.pr_share(v_one, 100, false, true);
	perform pg_temp.pr_near((pg_temp.pr_room(v_one, v_w2) ->> 'target')::numeric, 1.61, '7: by night');
	perform pg_temp.pr_share(v_one, 50);
	perform pg_temp.pr_near((pg_temp.pr_room(v_one, v_w2) ->> 'target')::numeric, 1.34, '7: half the plan');

	perform pg_temp.pr_agents(v_one, 3, v_w2, v_w2 + interval '100 hours');
	perform pg_temp.pr_played(v_w1, v_w2 + interval '100 hours', array[v_w1, v_w2]);
	perform pg_temp.pr_share(v_one, 100, true);
	perform pg_temp.pr_near((pg_temp.pr_room(v_one, v_w2 + interval '100 hours') ->> 'target')::numeric, 30 / (68 * 0.2),
		'7: early, once sixty percent are used');
	perform pg_temp.pr_share(v_one, 100);

	truncate pg_temp.pr_work;
	perform pg_temp.pr_agents(v_one, 2, v_w1, v_w2 + interval '40 hours');
	perform pg_temp.pr_played(v_w1, v_w2 + interval '40 hours', array[v_w1, v_w1 + interval '60 hours', v_w2]);
	perform pg_temp.pr_near(public.qorpera_plan_speed(pg_temp.pr_login(), pg_temp.pr_opus(), v_w2 + interval '40 hours'), 0.2,
		'8: a reset in the middle of the work leaves the speed as it is', 0.01);
	v := pg_temp.pr_room(v_one, v_w1 + interval '61 hours');
	perform pg_temp.pr_near((v ->> 'company_used_percent')::numeric, 0, '8: and the company''s use starts afresh', 0.5);

	truncate pg_temp.pr_work;
	insert into pg_temp.pr_owner select day, day + interval '9 hours', 0.5
	from generate_series(v_w1 + interval '9 hours', v_w3, interval '1 day') as day;
	perform pg_temp.pr_agents(v_one, 2, v_w1, v_w2 + interval '40 hours');
	perform pg_temp.pr_played(v_w1, v_w2 + interval '40 hours', array[v_w1, v_w2]);
	perform pg_temp.pr_near(public.qorpera_plan_speed(pg_temp.pr_login(), pg_temp.pr_opus(), v_w2 + interval '40 hours'), 0.2,
		'9: the owner''s own use by day is not taken for the agents'' speed', 0.04);
	v := pg_temp.pr_room(v_one, v_w2 + interval '40 hours');
	perform pg_temp.pr_near((v ->> 'company_used_percent')::numeric, 16, '9: nor for the company''s part', 3.5);
	perform pg_temp.pr_near((v ->> 'left_percent')::numeric, 90 - (v ->> 'plan_used_percent')::numeric,
		'9: but never more than what is left of the plan');
	truncate pg_temp.pr_owner;

	truncate pg_temp.pr_work;
	perform pg_temp.pr_agents(v_one, 2, v_w1, v_w2 + interval '50 hours');
	perform pg_temp.pr_agents(v_two, 1, v_w2, v_w2 + interval '50 hours');
	perform pg_temp.pr_played(v_w1, v_w2 + interval '50 hours', array[v_w1, v_w2]);
	perform pg_temp.pr_share(v_one, 50);
	perform pg_temp.pr_share(v_two, 50);
	v := pg_temp.pr_room(v_one, v_w2 + interval '50 hours');
	v_other := pg_temp.pr_room(v_two, v_w2 + interval '50 hours');
	perform pg_temp.pr_near((v ->> 'company_used_percent')::numeric, 20, '10: two companies: the first one''s part', 1);
	perform pg_temp.pr_near((v_other ->> 'company_used_percent')::numeric, 10, '10: the second one''s', 1);
	perform pg_temp.pr_near((v ->> 'target')::numeric, 25 / (118 * 0.2), '10: the first one''s places', 0.06);
	perform pg_temp.pr_near((v_other ->> 'target')::numeric, 35 / (118 * 0.2), '10: the second one''s', 0.08);

	truncate pg_temp.pr_work;
	perform pg_temp.pr_agents(v_one, 2, v_w1, v_w2);
	perform pg_temp.pr_agents(v_two, 1, v_w2, v_w2 + interval '156 hours');
	perform pg_temp.pr_played(v_w1, v_w2 + interval '156 hours', array[v_w1, v_w2]);
	v := pg_temp.pr_room(v_one, v_w2 + interval '156 hours');
	v_other := pg_temp.pr_room(v_two, v_w2 + interval '156 hours');
	perform pg_temp.pr_near((v ->> 'left_percent')::numeric, 49.95, '11: an idle company keeps its whole share to the end', 0.1);
	perform pg_temp.pr_near((v_other ->> 'left_percent')::numeric, 49.95 - 0.2 * 156, '11: and the other gets nothing of it', 1.2);
	perform pg_temp.pr_near((pg_temp.pr_room(v_one, v_w2 + interval '140 hours') ->> 'left_percent')::numeric, 45,
		'11: before the last twelve hours a tenth of it is kept free', 0.1);

	truncate pg_temp.pr_work;
	perform pg_temp.pr_agents(v_one, 2, v_w1, v_w2);
	perform pg_temp.pr_agents(v_one, 2, v_w2, v_w2 + interval '80 hours', 'claude-fable-5-2');
	perform pg_temp.pr_played(v_w1, v_w2 + interval '10 hours', array[v_w1, v_w2]);
	perform pg_temp.pr_near(public.qorpera_plan_speed(pg_temp.pr_login(), pg_temp.pr_opus(), v_w2 + interval '10 hours'), 0.2, '12: one model''s speed', 0.01);
	perform pg_temp.base_assert(public.qorpera_plan_speed(pg_temp.pr_login(), 'claude-fable-5-2', v_w2 + interval '10 hours') is null,
		'12: is not another''s');
	perform pg_temp.pr_played(v_w1, v_w2 + interval '80 hours', array[v_w1, v_w2]);
	v := pg_temp.pr_room(v_one, v_w2 + interval '80 hours');
	perform pg_temp.base_assert(v ->> 'why' = 'ready', '12: the new one''s is known after some days: ' || v::text);
	perform public.qorpera_keep_plan_reading(pg_temp.pr_login(), null, 'week_model', 'Weekly · Fable', 100, v_w3, v_w2 + interval '79 hours');
	v := pg_temp.pr_room(v_one, v_w2 + interval '80 hours');
	perform pg_temp.base_assert(v ->> 'why' = 'model_used' and v ->> 'target' = '0', '12: a model used up has no room: ' || v::text);
	perform pg_temp.pr_share(v_two, null);
	perform pg_temp.pr_share(v_one, 100);
end $$;

do $$
declare v_one uuid := pg_temp.clp_company(); v_share uuid; v_places integer; v_hour integer; v_target integer; v_before integer; v_used numeric;
	v_w1 constant timestamptz := '2026-10-26 00:00:00Z'; v_w2 constant timestamptz := '2026-11-02 00:00:00Z';
begin
	select id into strict v_share from public.qorpera_plan_shares where profile_id = v_one;
	truncate pg_temp.pr_work;
	perform pg_temp.pr_agents(v_one, 1, v_w1, v_w2);
	perform pg_temp.pr_played(v_w1, v_w2 + interval '10 minutes', array[v_w1, v_w2], 0.05);
	delete from public.qorpera_plan_rooms where share_id = v_share;
	insert into public.qorpera_plan_rooms(share_id, hour, places, target, why, reckoned_at)
	values (v_share, v_w2, 2, 2, 'learning', v_w2);
	v_before := 2;
	for v_hour in 1..4 loop
		perform public.qorpera_step_plan_rooms(pg_temp.pr_login(), v_w2 + v_hour * interval '1 hour');
		perform public.qorpera_step_plan_rooms(pg_temp.pr_login(), v_w2 + v_hour * interval '1 hour' + interval '20 minutes');
		select places, round(target) into v_places, v_target from public.qorpera_plan_rooms where share_id = v_share
		order by hour desc limit 1;
		perform pg_temp.base_assert(v_target > 6 and v_places = v_before + 1, format('13: one more an hour, not %s to %s of %s',
			v_before, v_places, v_target));
		v_before := v_places;
	end loop;
	perform public.qorpera_step_plan_rooms(pg_temp.pr_login(), v_w2 + interval '4 hours', v_share);
	perform pg_temp.base_assert((select places = round(target) from public.qorpera_plan_rooms where share_id = v_share
		order by hour desc limit 1), '13: the owner''s own change shows at once');
	perform public.qorpera_keep_plan_reading(pg_temp.pr_login(), null, 'week', 'Weekly', 91, v_w2 + interval '7 days', v_w2 + interval '5 hours');
	perform public.qorpera_step_plan_rooms(pg_temp.pr_login(), v_w2 + interval '5 hours');
	perform pg_temp.base_assert((select places = 0 and why = 'plan_used' from public.qorpera_plan_rooms where share_id = v_share
		order by hour desc limit 1), '13: and a plan used down to the tenth that is kept has no room at once');

	insert into public.qorpera_plan_rooms(share_id, hour, places, target, why, resets_at, reckoned_at)
	values (v_share, v_w2 + interval '6 days 23 hours', 64, 225, 'ready', v_w2 + interval '7 days', v_w2);
	perform pg_temp.pr_played(v_w1, v_w2 + interval '7 days 1 hour', array[v_w1, v_w2, v_w2 + interval '7 days'], 0.05);
	perform public.qorpera_step_plan_rooms(pg_temp.pr_login(), v_w2 + interval '7 days');
	perform pg_temp.base_assert((select places = round(target) and places between 5 and 15 from public.qorpera_plan_rooms
		where share_id = v_share order by hour desc limit 1), '13: the last hours'' high number ends with the plan''s week');

	truncate pg_temp.pr_work;
	delete from public.qorpera_plan_rooms where share_id = v_share;
	perform pg_temp.pr_agents(v_one, 2, v_w1, v_w2);
	perform pg_temp.pr_agents(v_one, 3, v_w2, v_w2 + interval '140 hours');
	perform pg_temp.pr_played(v_w1, v_w2 + interval '155 hours', array[v_w1, v_w2]);
	insert into public.qorpera_plan_rooms(share_id, hour, places, target, why, resets_at, reckoned_at)
	values (v_share, v_w2 + interval '154 hours', 3, 3, 'ready', v_w2 + interval '7 days', v_w2);
	perform public.qorpera_step_plan_rooms(pg_temp.pr_login(), v_w2 + interval '155 hours');
	perform pg_temp.pr_near((select left_percent from public.qorpera_plan_rooms where share_id = v_share order by hour desc limit 1), 6,
		'13: thirteen hours before the reset the tenth is still kept', 0.1);
	v_used := 84;
	for v_hour in 156..167 loop
		perform public.qorpera_step_plan_rooms(pg_temp.pr_login(), v_w2 + v_hour * interval '1 hour');
		select places into v_places from public.qorpera_plan_rooms where share_id = v_share order by hour desc limit 1;
		perform pg_temp.pr_agents(v_one, v_places, v_w2 + v_hour * interval '1 hour', v_w2 + (v_hour + 1) * interval '1 hour');
		v_used := v_used + v_places * 0.2;
		perform public.qorpera_keep_plan_reading(pg_temp.pr_login(), null, 'week', 'Weekly', least(100, floor(v_used)),
			v_w2 + interval '7 days', v_w2 + (v_hour + 1) * interval '1 hour' - interval '1 minute');
	end loop;
	perform pg_temp.base_assert(v_used between 98.5 and 100.5, '13: the last twelve hours use the tenth as well, down to the end: ' || v_used);

	truncate pg_temp.pr_work;
	insert into public.qorpera_plan_rooms(share_id, hour, places, target, why, reckoned_at)
	values (v_share, v_w2 + interval '8 days', 6, 6, 'ready', v_w2);
	perform public.qorpera_step_plan_rooms(pg_temp.pr_login(), v_w2 + interval '8 days 1 hour');
	perform pg_temp.base_assert((select places = 2 and why = 'learning' from public.qorpera_plan_rooms where share_id = v_share
		order by hour desc limit 1), '13: a speed not known is two agents, whatever it was before');

	perform pg_temp.pr_agents(v_one, 3, v_w1, v_w2);
	perform pg_temp.pr_agents(v_one, 2, v_w1, v_w2, 'claude-fable-5-2');
	perform pg_temp.pr_played(v_w1, v_w2, array[v_w1], 0.1);
	perform pg_temp.pr_near(public.qorpera_plan_speed(pg_temp.pr_login(), pg_temp.pr_opus(), v_w2), 0.1,
		'13: two models always at work side by side have the speed of their mix', 0.01);

	perform pg_temp.pr_share(v_one, 50);
	perform pg_temp.pr_share(pg_temp.pr_second(), 50);
	delete from public.qorpera_plan_room_companies where profile_id = pg_temp.pr_second();
	perform pg_temp.pr_share(v_one, 100);
	insert into public.qorpera_plan_room_companies(profile_id) values (pg_temp.pr_second());
	perform pg_temp.base_assert((select sum(share_percent) = 100 from public.qorpera_plan_shares where login_id = pg_temp.pr_login()),
		'13: a share that rested is gone once its part was given away');
end $$;

do $$
declare v jsonb; v_request public.qorpera_native_account_refresh_requests; v_before jsonb;
	v_past timestamptz := clock_timestamp() - interval '56 minutes';
begin
	delete from public.qorpera_plan_readings where login_id = pg_temp.pr_login();
	delete from public.qorpera_plan_rooms;
	perform pg_temp.base_assert(pg_temp.pr_broker(repeat('2', 64), repeat('9', 64)) ->> 'error' = '42501', '14: only the company''s own vault');
	v := pg_temp.pr_broker(repeat('3', 64));
	select * into v_request from public.qorpera_native_account_refresh_requests where capability_sha256 = repeat('3', 64);
	perform pg_temp.base_assert(v #>> '{request,status}' = 'pending' and v_request.claude_login_id = pg_temp.pr_login()
		and v_request.claude_usage and not v_request.claude_resets and v_request.claude_reset_kind is null,
		'14: a shared plan without a reading is due one, its use and nothing else: ' || v::text);
	perform pg_temp.base_assert(pg_temp.pr_broker(repeat('4', 64)) -> 'request' = 'null', '14: once an hour');
	perform pg_temp.base_assert((select count(*) from public.qorpera_plan_rooms) = 1, '14: then the hour is reckoned');
	set local session_replication_role = replica;
	update public.qorpera_native_account_refresh_requests set status = 'completed', completed_at = clock_timestamp(),
		created_at = v_past, expires_at = v_past + interval '5 minutes'
	where id = v_request.id;
	set local session_replication_role = origin;
	select to_jsonb(login) into v_before from public.qorpera_claude_logins as login where id = pg_temp.pr_login();
	perform pg_temp.base_assert(pg_temp.pr_broker(repeat('5', 64)) #>> '{request,status}' = 'pending', '14: due again an hour later');
	perform pg_temp.base_assert(v_before = (select to_jsonb(login) from public.qorpera_claude_logins as login where id = pg_temp.pr_login()),
		'14: asking changes nothing on the login');
	update public.qorpera_native_account_refresh_requests set status = 'expired' where capability_sha256 = repeat('5', 64);
	perform public.qorpera_keep_plan_reading(pg_temp.pr_login(), null, 'week', 'Weekly', 5, clock_timestamp() + interval '3 days', clock_timestamp());
	perform pg_temp.base_assert(pg_temp.pr_broker(repeat('6', 64)) -> 'request' = 'null', '14: a plan at work needs no extra reading');
end $$;

do $$
declare v_now timestamptz := date_trunc('hour', statement_timestamp()); v_week timestamptz := v_now - interval '10 days';
	v_rows integer; v_good integer; v_off numeric;
begin
	truncate pg_temp.pr_work;
	perform pg_temp.pr_agents(pg_temp.clp_company(), 2, v_now - interval '12 days', v_now);
	perform pg_temp.pr_played(v_now - interval '12 days', v_now, array[v_week - interval '7 days', v_week, v_week + interval '7 days']);
	select count(*), count(*) filter (where within_a_fifth), max(abs(off_percent)) into v_rows, v_good, v_off
	from public.qorpera_plan_foretold(pg_temp.pr_login());
	perform pg_temp.base_assert(v_rows >= 5 and v_good = v_rows, format('15: three days foretold within a fifth, %s of %s, off by %s',
		v_good, v_rows, v_off));
	truncate pg_temp.pr_work;
	perform pg_temp.pr_agents(pg_temp.clp_company(), 2, v_now - interval '12 days', v_now);
	insert into pg_temp.pr_owner values (v_now - interval '3 days', v_now, 0.8);
	perform pg_temp.pr_played(v_now - interval '12 days', v_now, array[v_week - interval '7 days', v_week, v_week + interval '7 days']);
	perform pg_temp.base_assert((select not within_a_fifth and off_percent < -40 from public.qorpera_plan_foretold(pg_temp.pr_login())
		order by from_at desc limit 1), '15: and says so when the plan was used by others as well');
end $$;

do $$
declare v_share uuid := (select id from public.qorpera_plan_shares where profile_id = pg_temp.clp_company());
	v_readings bigint := pg_temp.pr_readings();
begin
	update public.qorpera_claude_logins set replaced_by = pg_temp.pr_next() where id = pg_temp.pr_login();
	perform pg_temp.base_assert((select login_id = pg_temp.pr_next() from public.qorpera_plan_shares where id = v_share)
		and v_readings > 0 and (select count(*) = v_readings from public.qorpera_plan_readings where login_id = pg_temp.pr_next())
		and pg_temp.pr_readings() = 0, '16: a new sign-in keeps the share and the readings');
	delete from public.qorpera_plan_room_companies;
	perform pg_temp.base_assert(pg_temp.pr_broker(repeat('7', 64)) -> 'request' = 'null'
		and not exists (select 1 from public.qorpera_plan_shares_standing(pg_temp.pr_next())), '16: switched off, all of it rests');
end $$;

rollback;
