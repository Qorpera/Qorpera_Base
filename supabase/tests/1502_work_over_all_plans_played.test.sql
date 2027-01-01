-- @fixture 1479_fill_places_played.test.sql until "create function pg_temp.fp_works("

alter table public.qorpera_surface_sessions drop constraint qorpera_surface_sessions_worker_id_fkey;
create temporary table ap_plans(name text primary key, login uuid, resets_at timestamptz, gone_at timestamptz, spent_at timestamptz);
create temporary table ap_companies(name text primary key, id uuid, surface uuid, works_from timestamptz default '-infinity');
create temporary table ap_going(run uuid primary key, company uuid, session uuid, login uuid, ends_at timestamptz, free integer, place integer generated always as identity);
create temporary table ap_seen(at timestamptz, company uuid, login uuid, resets_at timestamptz, places integer, used integer, free integer);

create function pg_temp.ap_binding(p_company uuid, p_login uuid) returns uuid language sql as $$
	select public.qorpera_claude_plan_binding(p_company, pg_temp.cis_dana(), p_login)
$$;
create function pg_temp.ap_works(p_company uuid, p_login uuid, p_from timestamptz, p_to timestamptz default null) returns uuid language plpgsql as $$
declare
	v_run uuid := extensions.gen_random_uuid(); v_job uuid := extensions.gen_random_uuid(); v_pattern uuid := pg_temp.cis('pattern')::uuid;
	v_binding uuid := pg_temp.ap_binding(p_company, p_login);
	v_new jsonb := jsonb_build_object('run_id', v_run, 'job_id', v_job, 'created_at', p_from, 'profile_id', p_company, 'binding_id', v_binding,
		'sponsor_binding_id', v_binding, 'provider_connection_id', public.qorpera_sponsor_binding_connection(v_binding));
begin
	insert into public.qorpera_execution_runs select (jsonb_populate_record(run, v_new || jsonb_build_object('id', v_run, 'source_id', v_run))).*
	from public.qorpera_execution_runs as run where run.id = v_pattern;
	insert into public.qorpera_execution_sponsor_reservations select (jsonb_populate_record(paid, v_new || jsonb_build_object('actual_microusd', case when p_to is not null then 0 end,
		'status', case when p_to is null then 'reserved' else 'settled' end, 'settled_at', p_to))).*
	from public.qorpera_execution_sponsor_reservations as paid where paid.run_id = v_pattern;
	insert into public.qorpera_runner_assignments select (jsonb_populate_record(attempt, v_new || jsonb_build_object('id', v_run,
		'claim_id', v_run, 'accepted_at', p_from, 'finished_at', p_to, 'status', case when p_to is null then 'accepted' else 'completed' end))).*
	from public.qorpera_runner_assignments as attempt where attempt.run_id = v_pattern;
	return v_run;
end $$;
create function pg_temp.ap_piece(p_session uuid) returns integer language sql as $$
	select substring(title from '[0-9]+')::integer from public.qorpera_surface_sessions where id = p_session
$$;
create function pg_temp.ap_rests(p_run uuid, p_at timestamptz) returns void language sql as $$
	update public.qorpera_runner_assignments set status = 'completed', finished_at = p_at where run_id = p_run;
	update public.qorpera_execution_sponsor_reservations set status = 'settled', settled_at = p_at, actual_microusd = 0 where run_id = p_run
$$;
create function pg_temp.ap_used(p_login uuid, p_from timestamptz, p_to timestamptz, p_company uuid default null) returns numeric language sql as $$
	select coalesce(sum(extract(epoch from work.ended_at - work.started_at)) / 3600, 0) * 0.18
	from public.qorpera_plan_work(p_login, p_from, p_to) as work where p_company is null or work.profile_id = p_company
$$;
create function pg_temp.ap_reads(p_at timestamptz) returns void language plpgsql as $$
declare v_plan record;
begin
	for v_plan in select plan.login, p_at >= plan.spent_at and p_at < plan.resets_at as spent, plan.resets_at + (floor(extract(epoch from p_at - plan.resets_at) / 604800) + 1) * interval '7 days' as resets_at
		from pg_temp.ap_plans as plan where plan.gone_at is null or plan.gone_at > p_at loop
		perform public.qorpera_keep_plan_reading(v_plan.login, null, 'week', 'Weekly',
			case when v_plan.spent then 100 else floor(least(100, pg_temp.ap_used(v_plan.login, v_plan.resets_at - interval '7 days', p_at))) end,
			v_plan.resets_at, p_at);
	end loop;
end $$;

create function pg_temp.ap_play(p_from timestamptz, p_to timestamptz, p_scarce_until timestamptz default '-infinity') returns void
language plpgsql as $$
declare
	v_t timestamptz := p_from; v_hour timestamptz := '-infinity'; v_going pg_temp.ap_going; v_claimed jsonb; v_id uuid; v_item record; v_n integer := 0;
	v_minutes constant integer[] := array[300, 600, 900, 450, 750]; v_free integer; v_started uuid[]; v_session public.qorpera_surface_sessions;
begin
	perform pg_temp.play(p_from - interval '72 hours');
	perform pg_temp.ap_works(pg_temp.clp_company(), plan.login, p_from - interval '72 hours', p_from) from pg_temp.ap_plans as plan;
	for v_i in 0 .. 71 loop
		perform pg_temp.play(p_from - interval '72 hours' + v_i * interval '1 hour');
		perform pg_temp.ap_reads(pg_temp.played());
	end loop;
	update public.qorpera_surface_automations set last_run_at = p_from - interval '1 day', next_run_at = p_from + interval '30 days'
	where key = 'cofounder-pulse';
	while v_t < p_to loop
		perform pg_temp.play(v_t);
		perform pg_temp.base_claims('service_role');
		for v_going in select * from pg_temp.ap_going where ends_at <= v_t order by ends_at, place loop
			delete from pg_temp.ap_going where run = v_going.run;
			perform pg_temp.ap_rests(v_going.run, v_t);
			if v_going.session is not null then
				perform public.qorpera_surface_complete_session_turn(v_going.session, 'needs_input', 'Over.', null, null, null,
					(pg_temp.cis_session(v_going.session)).lease_token);
				if (pg_temp.ap_piece(v_going.session) % 2 = 0 or exists (select 1 from pg_temp.ap_plans as plan where plan.login = v_going.login and plan.spent_at <= v_t))
					and (pg_temp.cis_session(v_going.session)).worker_id is null then
					update public.qorpera_surface_sessions set state = 'queued', turn_member_initiated = false, worker_id = v_going.run where id = v_going.session;
				end if;
				continue;
			end if;
			v_free := case when v_t < (select works_from from pg_temp.ap_companies where id = v_going.company) then 0
				when v_t < p_scarce_until then greatest(0, least(v_going.free, 3 - (select count(*)::integer from public.qorpera_surface_sessions as session
					where session.profile_id = v_going.company and session.state in ('queued', 'running'))))
				else v_going.free end;
			for v_i in 1 .. v_free loop
				v_n := v_n + 1;
				perform public.qorpera_service_start_surface_session(v_going.company, company.surface, 'Piece ' || v_n, 'Piece ' || v_n,
					p_claude_binding_id => pulse.claude_binding_id, p_claude_model => 'claude-opus-5-6', p_claude_effort => 'high')
				from pg_temp.ap_companies as company join public.qorpera_surface_automations as pulse on pulse.profile_id = company.id
					and pulse.key = 'cofounder-pulse' where company.id = v_going.company;
				update public.qorpera_surface_sessions set created_at = v_t + v_n * interval '1 microsecond'
				where profile_id = v_going.company and title = 'Piece ' || v_n;
			end loop;
		end loop;
		for v_item in select plan.* from pg_temp.ap_plans as plan join public.qorpera_claude_logins as login on login.id = plan.login
			where plan.gone_at <= v_t and login.status = 'active' loop
			update public.qorpera_claude_logins set status = 'needs_sign_in', needs_sign_in_at = v_t, key_id = null, encrypted_envelope = null,
				envelope_sha256 = null, renewal_token = null, renewal_until = null where id = v_item.login;
			perform pg_temp.ap_rests(run, v_t) from pg_temp.ap_going where login = v_item.login;
			delete from pg_temp.ap_going where login = v_item.login;
		end loop;
		if date_trunc('hour', v_t) > v_hour then
			v_hour := date_trunc('hour', v_t);
			perform pg_temp.ap_reads(v_t);
			perform public.qorpera_step_plan_rooms(plan.login, v_t) from pg_temp.ap_plans as plan;
		end if;
		perform pg_temp.base_claims('service_role');
		v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(64, 'sessions');
		for v_item in select pulse.profile_id, public.qorpera_binding_plan(pulse.claude_binding_id) as login
			from jsonb_array_elements(v_claimed -> 'automations') as item
			join public.qorpera_surface_automations as pulse on pulse.id = (item ->> 'automationId')::uuid order by pulse.profile_id loop
			insert into pg_temp.ap_going values (pg_temp.ap_works(v_item.profile_id, v_item.login, v_t), v_item.profile_id, null, v_item.login,
				v_t + interval '4 minutes', coalesce((regexp_match(public.qorpera_places_note(v_item.profile_id), '([0-9]+) places? (is|are) free'))[1]::integer, 0));
		end loop;
		v_started := '{}';
		for v_id in select (item ->> 'sessionId')::uuid from jsonb_array_elements(v_claimed -> 'sessions') as item loop
			v_session := pg_temp.cis_session(v_id);
			insert into pg_temp.ap_going select made.run, v_session.profile_id, v_id, made.login, v_t + v_minutes[1 + (pg_temp.ap_piece(v_id) + (v_session.worker_id is not null)::integer) % 5] * interval '1 minute', 0
			from (select pg_temp.ap_works(v_session.profile_id, plan.login, v_t) as run, plan.login from (select
				public.qorpera_binding_plan(v_session.claude_binding_id) as login) as plan) as made;
			v_started := v_started || v_id;
		end loop;
		update public.qorpera_surface_sessions set lease_expires_at = v_t + interval '30 days' where state = 'running';
		insert into pg_temp.ap_seen select v_t, company.id, filled.login_id, filled.resets_at, filled.places, filled.used, filled.free
		from pg_temp.ap_companies as company cross join lateral public.qorpera_filled_plans(company.id, v_t) as filled;
		select string_agg(company.name || ' on ' || plan.name, ', ') as plans into v_item from pg_temp.ap_seen as open
		join pg_temp.ap_companies as company on company.id = open.company join pg_temp.ap_plans as plan on plan.login = open.login
		where open.at = v_t and open.free > 0 and case when (exists (select 1 from public.qorpera_surface_sessions as waiting where waiting.profile_id = company.id and waiting.state = 'queued'
					and (waiting.worker_id is null or public.qorpera_binding_plan(waiting.claude_binding_id) = open.login))
				or exists (select 1 from pg_temp.ap_going as begun join pg_temp.ap_seen as later on later.at = v_t and later.company = company.id
					and later.login = begun.login where begun.session = any (v_started) and begun.company = company.id and later.resets_at > open.resets_at
						and (pg_temp.cis_session(begun.session)).worker_id is null))
				then (select filled.free from public.qorpera_filled_company(company.id, v_t) as filled) > 0 else false end;
		perform pg_temp.base_assert(v_item.plans is null, v_t || ': work waits, or begins on a later plan, beside a free place: ' || v_item.plans);
		v_t := least(v_hour + case when exists (select 1 from pg_temp.ap_plans as plan where plan.resets_at + case when plan.resets_at <= v_t
				then interval '7 days' else '0' end < v_t + interval '15 hours') then interval '1 hour' else interval '3 hours' end,
			(select min(ends_at) from pg_temp.ap_going), (select min(due.at) from (
			select pulse.last_run_at + pace.look_wait as at from pg_temp.ap_companies as company
			join public.qorpera_surface_automations as pulse on pulse.profile_id = company.id and pulse.key = 'cofounder-pulse'
			cross join lateral public.qorpera_fill_places_pace(company.id) as pace) as due where due.at > v_t),
			(select min(gone_at) from pg_temp.ap_plans where gone_at > v_t));
	end loop;
	perform pg_temp.play(p_to);
	perform pg_temp.ap_reads(p_to - interval '1 second');
end $$;
create function pg_temp.ap_hours(p_from timestamptz, p_to timestamptz) returns numeric language sql as $$
	select round(sum(pg_temp.ap_used(plan.login, p_from, p_to)) / 0.18, 0) from pg_temp.ap_plans as plan
$$;
create function pg_temp.ap_share(p_company text, p_plan text, p_end timestamptz) returns numeric language sql as $$
	select round(pg_temp.ap_used(plan.login, p_end - interval '7 days', least(p_end, pg_temp.played()), company.id), 1)
	from pg_temp.ap_plans as plan, pg_temp.ap_companies as company where plan.name = p_plan and company.name = p_company
$$;
create function pg_temp.ap_day(p_days numeric) returns timestamptz language sql as $$
	select pg_temp.cis('from')::timestamptz + p_days * interval '1 day'
$$;
create function pg_temp.ap_report(p_what text) returns text language sql as $$
	select p_what || ': ' || (select string_agg(format('%s on %s %s%% by %s', company.name, plan.name, pg_temp.ap_share(company.name, plan.name, turn.at),
				to_char(turn.at, 'DD HH24:MI')), ', ' order by company.name, plan.name, turn.at)
			from pg_temp.ap_companies as company, pg_temp.ap_plans as plan, lateral (values (plan.resets_at), (plan.resets_at + interval '7 days')) as turn(at))
		|| ', at work at once from day 1 to day 6: ' || round(pg_temp.ap_hours(pg_temp.ap_day(1), pg_temp.ap_day(6)) / 120, 2)
		|| ', from day 2 to day 5: ' || round(pg_temp.ap_hours(pg_temp.ap_day(2), pg_temp.ap_day(5)) / 72, 2) || ', looks ' || (select count(*) from public.qorpera_fill_places_log where kind = 'look')
		|| ', places by day ' || (select string_agg(day.said, '; ' order by day.day) from (select floor(extract(epoch from seen.at - pg_temp.ap_day(0)) / 86400) as day,
			min(seen.places) || ' to ' || max(seen.places) as said from (select at, sum(places) as places from pg_temp.ap_seen group by at) as seen group by 1) as day)
$$;
create function pg_temp.ap_holds(p_holds boolean, p_message text) returns void language sql as $$
	select pg_temp.base_assert(coalesce(p_holds, false), pg_temp.ap_report(p_message))
$$;

select pg_temp.cis_keep('two', pg_temp.cis_sign_in(pg_temp.cis_dana(), 'dana-two@example.test')::text),
	pg_temp.cis_keep('from', (date_trunc('day', pg_temp.played()) + interval '5 days')::text) \g /dev/null
insert into public.qorpera_fill_places_companies(profile_id, all_plans) values (pg_temp.clp_company(), true);
insert into pg_temp.ap_plans values ('one', pg_temp.cis('login')::uuid, pg_temp.ap_day(7), null);
insert into pg_temp.ap_companies values ('first', pg_temp.clp_company(), pg_temp.cis('shop')::uuid);
delete from public.qorpera_plan_rooms;
savepoint ap_begin;

create function pg_temp.ap_second_plan(p_share integer) returns void language plpgsql as $$
begin
	perform public.qorpera_link_member_claude_login(company.id, pg_temp.cis_dana(), pg_temp.cis('two')::uuid) from pg_temp.ap_companies as company;
	perform pg_temp.base_assert((select count(*) from pg_temp.ap_companies as company
		where pg_temp.ap_binding(company.id, pg_temp.cis('two')::uuid) is null) = 0, 'the second plan can pay in each company');
	delete from public.qorpera_plan_shares;
	insert into public.qorpera_plan_shares(profile_id, owner_user_id, claude_login_id, share_percent)
	select company.id, pg_temp.cis_dana(), login, p_share from pg_temp.ap_companies as company,
		unnest(array[pg_temp.cis('login')::uuid, pg_temp.cis('two')::uuid]) as login;
end $$;
create function pg_temp.ap_second_company() returns void language plpgsql as $$
declare v_id constant uuid := '15020000-0000-4000-8000-000000000001'; v_surface constant uuid := '15020000-0000-4000-8000-000000000002';
begin
	set local session_replication_role = replica;
	insert into public.qorpera_profiles select (jsonb_populate_record(company, jsonb_build_object('id', v_id, 'name', 'Second'))).*
	from public.qorpera_profiles as company where company.id = pg_temp.clp_company();
	insert into public.qorpera_profile_members select (jsonb_populate_record(member, jsonb_build_object('profile_id', v_id))).*
	from public.qorpera_profile_members as member where member.profile_id = pg_temp.clp_company() and member.user_id = pg_temp.cis_dana();
	insert into public.qorpera_cloud_secret_broker_authorities
	select (jsonb_populate_record(authority, jsonb_build_object('id', extensions.gen_random_uuid(), 'profile_id', v_id, 'capability_sha256',
		encode(sha256(convert_to(v_id::text, 'UTF8')), 'hex')))).*
	from public.qorpera_cloud_secret_broker_authorities as authority where authority.profile_id = pg_temp.clp_company() and authority.status = 'active';
	insert into public.qorpera_model_login_sign_in_companies select (jsonb_populate_record(company, jsonb_build_object('profile_id', v_id))).*
	from public.qorpera_model_login_sign_in_companies as company where company.profile_id = pg_temp.clp_company();
	insert into public.qorpera_surfaces select (jsonb_populate_record(surface, jsonb_build_object('id', v_surface, 'profile_id', v_id))).*
	from public.qorpera_surfaces as surface where surface.id = pg_temp.cis('shop')::uuid;
	set local session_replication_role = origin;
	perform public.qorpera_link_member_claude_login(v_id, pg_temp.cis_dana(), pg_temp.cis('login')::uuid);
	insert into public.qorpera_surface_automations(profile_id, key, title, prompt, schedule_summary, enabled, status, owner_user_id, claude_binding_id)
	select v_id, pulse.key, pulse.title, pulse.prompt, pulse.schedule_summary, true, 'idle', pulse.owner_user_id, pg_temp.ap_binding(v_id, pg_temp.cis('login')::uuid)
	from public.qorpera_surface_automations as pulse where pulse.id = (pg_temp.fp_pulse()).id;
	insert into public.qorpera_plan_room_companies(profile_id) values (v_id);
	insert into public.qorpera_fill_places_companies(profile_id, all_plans) values (v_id, true);
	insert into pg_temp.ap_companies values ('second', v_id, v_surface, pg_temp.ap_day(3));
end $$;
create function pg_temp.ap_running() returns text language sql as $$
	select string_agg(company.name || ' ' || (select count(*) from public.qorpera_surface_sessions as session
		where session.profile_id = company.id and session.state = 'running'), ', ' order by company.name) from pg_temp.ap_companies as company
$$;
savepoint ap_tools;

do $$
declare v_company record;
begin
	insert into pg_temp.ap_plans values ('two', pg_temp.cis('two')::uuid, pg_temp.ap_day(1), null);
	perform pg_temp.ap_second_company();
	perform pg_temp.ap_second_plan(50);
	insert into public.qorpera_plan_rooms(share_id, hour, places, target, why, resets_at, reckoned_at)
	select id, date_trunc('hour', pg_temp.played()), 5, 5, 'ready', pg_temp.played() + interval '3 days', pg_temp.played() from public.qorpera_plan_shares;
	update public.qorpera_surface_automations set last_run_at = pg_temp.played() - interval '2 minutes', next_run_at = pg_temp.played() + interval '1 day'
	where key = 'cofounder-pulse';
	for v_company in select company.*, pulse.claude_binding_id from pg_temp.ap_companies as company
		join public.qorpera_surface_automations as pulse on pulse.profile_id = company.id and pulse.key = 'cofounder-pulse' loop
		perform public.qorpera_service_start_surface_session(v_company.id, v_company.surface, 'Piece ' || n, 'Piece ' || n,
			p_claude_binding_id => v_company.claude_binding_id, p_claude_model => 'claude-opus-5-6', p_claude_effort => 'high') from generate_series(1, 9) as n;
	end loop;
	perform pg_temp.base_claims('service_role');
	perform public.qorpera_surface_claim_pending_jobs_for_lane(64, 'sessions');
	perform pg_temp.base_assert((select count(*) from public.qorpera_surface_sessions where state = 'running') = 12,
		'one owner: twelve in the background over both companies, in one pass: ' || pg_temp.ap_running());
	perform public.qorpera_surface_claim_pending_jobs_for_lane(64, 'sessions');
	perform pg_temp.base_assert((select count(*) from public.qorpera_surface_sessions where state = 'running') = 12,
		'one owner: and in the next, before any of them has begun: ' || pg_temp.ap_running());
end $$;
rollback to savepoint ap_tools;

do $$
begin
	insert into pg_temp.ap_plans values ('two', pg_temp.cis('two')::uuid, pg_temp.ap_day(1), null);
	perform pg_temp.ap_second_plan(100);
	perform pg_temp.ap_play(pg_temp.ap_day(0), pg_temp.ap_day(8));
	perform pg_temp.ap_holds(pg_temp.ap_share('first', 'one', pg_temp.ap_day(7)) between 95 and 102
		and pg_temp.ap_share('first', 'two', pg_temp.ap_day(8)) between 95 and 102, 'two plans: both are used, and both last');
	perform pg_temp.ap_holds(pg_temp.ap_hours(pg_temp.ap_day(1), pg_temp.ap_day(6)) / 120 > 1.8 * 90 / 0.18 / 168,
		'two plans: nearly twice the three agents at once that one plan carries');
end $$;
rollback to savepoint ap_tools;

do $$
begin
	insert into pg_temp.ap_plans values ('two', pg_temp.cis('two')::uuid, pg_temp.ap_day(1), null);
	perform pg_temp.ap_second_company();
	perform pg_temp.ap_second_plan(50);
	perform pg_temp.ap_play(pg_temp.ap_day(0), pg_temp.ap_day(8));
	perform pg_temp.ap_holds((select bool_and(share.used between 45 and 52) from (values (pg_temp.ap_share('first', 'one', pg_temp.ap_day(7))),
		(pg_temp.ap_share('first', 'two', pg_temp.ap_day(8))), (pg_temp.ap_share('second', 'one', pg_temp.ap_day(7))),
		(pg_temp.ap_share('second', 'two', pg_temp.ap_day(8)))) as share(used)),
		'two companies: each has its half of each plan to the end, also the one that began nothing for three days');
end $$;
rollback to savepoint ap_tools;

do $$
begin
	insert into pg_temp.ap_plans values ('two', pg_temp.cis('two')::uuid, pg_temp.ap_day(5), pg_temp.ap_day(3) + interval '20 minutes');
	perform pg_temp.ap_second_plan(100);
	perform pg_temp.ap_play(pg_temp.ap_day(0), pg_temp.ap_day(7));
	perform pg_temp.ap_holds(pg_temp.ap_share('first', 'one', pg_temp.ap_day(7)) between 95 and 102, 'gone: the plan that is left is used, and lasts');
	perform pg_temp.ap_holds(not exists (select 1 from pg_temp.ap_seen where login = pg_temp.cis('two')::uuid and at >= pg_temp.ap_day(3) + interval '20 minutes')
		and exists (select 1 from pg_temp.ap_seen where login = pg_temp.cis('two')::uuid), 'gone: the places of the other are gone with it');
	perform pg_temp.ap_holds(not exists (select 1 from public.qorpera_surface_sessions where state = 'queued' and created_at < pg_temp.ap_day(6)),
		'gone: nothing is left in the queue');
	perform pg_temp.ap_holds((select bool_and(stopped = false and trouble = 'signed_out' and login = pg_temp.cis('two')::uuid) and count(*) = 1
		from public.qorpera_login_troubles(pg_temp.cis_dana())), 'gone: and its owner is told');
end $$;
rollback to savepoint ap_tools;

do $$
begin
	insert into pg_temp.ap_plans values ('two', pg_temp.cis('two')::uuid, pg_temp.ap_day(5), null, pg_temp.ap_day(1.5));
	perform pg_temp.ap_second_plan(100);
	perform pg_temp.ap_play(pg_temp.ap_day(0), pg_temp.ap_day(5));
	perform pg_temp.ap_holds((select count(*) > 0 from public.qorpera_surface_sessions where state = 'queued' and worker_id is not null),
		'spent: work that had begun waits for its plan');
	perform pg_temp.ap_holds(pg_temp.ap_hours(pg_temp.ap_day(2), pg_temp.ap_day(5)) / 72 > 2.4,
		'spent: and the other plan is as busy as ever meanwhile');
end $$;
rollback to savepoint ap_tools;

do $$
begin
	insert into pg_temp.ap_plans values ('two', pg_temp.cis('two')::uuid, pg_temp.ap_day(3.5), null);
	perform pg_temp.ap_second_plan(100);
	perform pg_temp.ap_play(pg_temp.ap_day(0), pg_temp.ap_day(7), pg_temp.ap_day(3.5));
	perform pg_temp.ap_holds(pg_temp.ap_used(pg_temp.cis('two')::uuid, pg_temp.ap_day(0), pg_temp.ap_day(3.5))
		>= 4 * pg_temp.ap_used(pg_temp.cis('login')::uuid, pg_temp.ap_day(0), pg_temp.ap_day(3.5)), 'scarce: the plan that starts afresh first does the work');
	perform pg_temp.ap_holds(pg_temp.ap_share('first', 'one', pg_temp.ap_day(7)) between 90 and 102,
		'scarce: and the other one, kept for later, is used to its end once there is more to do');
end $$;

rollback;
