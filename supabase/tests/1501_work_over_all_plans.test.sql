-- @fixture 1478_fill_places.test.sql until "savepoint fp_ready;"

create function pg_temp.ap_places(p_login text, p_places integer, p_resets interval, p_why text default 'ready') returns void language sql as $$
	delete from public.qorpera_plan_rooms where share_id in (select id from public.qorpera_plan_shares where login_id = pg_temp.cis(p_login)::uuid);
	insert into public.qorpera_plan_rooms(share_id, hour, places, target, why, resets_at, reckoned_at)
	select id, date_trunc('hour', clock_timestamp()), p_places, p_places, p_why, clock_timestamp() + p_resets, clock_timestamp()
	from public.qorpera_plan_shares where login_id = pg_temp.cis(p_login)::uuid
$$;
create function pg_temp.ap_on(p_session uuid) returns text language sql as $$
	select case public.qorpera_binding_plan((pg_temp.cis_session(p_session)).claude_binding_id)
		when pg_temp.cis('login')::uuid then 'one' when pg_temp.cis('two')::uuid then 'two' else 'other' end
$$;
create function pg_temp.ap_expect(p_plans text, p_step text, variadic p_sessions uuid[]) returns void language plpgsql as $$
declare v text := (select string_agg(pg_temp.fp_state(item.id) || ' ' || pg_temp.ap_on(item.id), ', ' order by item.place)
	from unnest(p_sessions) with ordinality as item(id, place));
begin
	perform pg_temp.base_assert(v = p_plans, p_step || ': ' || p_plans || ', not ' || v);
end $$;
create function pg_temp.ap_quiet() returns void language sql as $$
	select pg_temp.fp_last_look('2 minutes')
$$;
create function pg_temp.ap_check_in_on() returns text language sql as $$
	select case public.qorpera_binding_plan((pg_temp.fp_pulse()).claude_binding_id)
		when pg_temp.cis('login')::uuid then 'one' when pg_temp.cis('two')::uuid then 'two' else 'other' end
$$;
create function pg_temp.ap_looks_on(p_plan text) returns boolean language plpgsql as $$
declare v_looked boolean := pg_temp.fp_looks();
begin
	return v_looked and pg_temp.ap_check_in_on() = p_plan;
end $$;
create function pg_temp.ap_begins(p_session uuid) returns jsonb language plpgsql as $$
declare v jsonb := pg_temp.cis_service(format('select public.qorpera_surface_enqueue_session_run(%L, %L)', p_session,
	(pg_temp.cis_session(p_session)).lease_token));
begin
	perform pg_temp.base_assert(v ->> 'status' = 'enqueued' and (pg_temp.cis_session(p_session)).worker_id is not null, 'a real turn begins: ' || v::text);
	return v;
end $$;
create function pg_temp.ap_full(p_run jsonb, p_reset interval) returns text language plpgsql as $$
declare v_identity jsonb;
begin
	perform pg_temp.base_claims('service_role');
	v_identity := public.qorpera_describe_native_tool_authority(p_run) -> 'identity';
	perform public.qorpera_begin_native_company_execution_v2(p_run,
		(select bundle.manifest ->> 'nativeBinarySha256' from public.qorpera_active_runtime_bundle active
			join public.qorpera_runtime_bundles bundle on bundle.id = active.runtime_bundle_id),
		v_identity ->> 'runtimeBundleSha256', v_identity ->> 'reasoningPolicySha256',
		'{"type":"namespace","name":"qorpera","description":"Synthetic native fixture","tools":[{"type":"function","name":"read_document","description":"Read synthetic data","inputSchema":{"type":"object","additionalProperties":false}}]}',
		repeat('c', 64), 10);
	perform public.qorpera_record_provider_usage_signal(p_run, 'usage_limit', clock_timestamp() + p_reset);
	perform public.qorpera_fail_runner_job((p_run ->> 'runnerId')::uuid, repeat('2', 64), (p_run ->> 'jobId')::uuid,
		repeat('3', 64), 'Native provider bridge request failed (422) [code=NATIVE_CLAUDE_ENGINE:PROVIDER_FAILED]', false);
	return (select status from public.qorpera_runner_jobs where id = (p_run ->> 'jobId')::uuid);
end $$;
create function pg_temp.ap_told() returns jsonb language sql as $$
	select pg_temp.cis_member(pg_temp.cis_dana(), 'select public.qorpera_list_login_troubles()') -> 'logins'
$$;
create function pg_temp.ap_mail() returns jsonb language sql as $$
	select coalesce(jsonb_agg(told.news), '[]') from public.qorpera_login_mail_news(pg_temp.cis_dana()) as told
$$;

do $$
declare v_role text; v_name text;
begin
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		for v_name in select p.oid::regprocedure::text from pg_catalog.pg_proc as p where p.pronamespace = 'public'::regnamespace
			and p.proname in ('qorpera_plan_fills', 'qorpera_claude_plan_binding', 'qorpera_filled_plans', 'qorpera_filled_company',
				'qorpera_company_may_choose', 'qorpera_work_waiting_for_place', 'qorpera_check_in_takes_plan', 'qorpera_goes_on_without',
				'qorpera_plans_out', 'qorpera_link_company_plans', 'qorpera_background_room', 'qorpera_work_that_can_start') loop
			perform pg_temp.base_assert(not has_function_privilege(v_role, v_name, 'execute'), v_role || ' calls ' || v_name);
		end loop;
	end loop;
end $$;

select pg_temp.cis_keep('two', pg_temp.cis_sign_in(pg_temp.cis_dana(), 'dana-two@example.test')::text) \g /dev/null
do $$
begin
	perform pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_set_plan_share(%L, %L, 100)', pg_temp.clp_company(), pg_temp.cis('two')));
	insert into public.qorpera_fill_places_companies(profile_id) values (pg_temp.clp_company());
	perform pg_temp.ap_places('login', 2, '5 days');
	perform pg_temp.ap_places('two', 2, '2 days');
	perform pg_temp.ap_quiet();
	perform pg_temp.base_claims('service_role');
end $$;
savepoint ap_ready;

do $$
declare v uuid[];
begin
	perform pg_temp.base_assert((select not all_plans from public.qorpera_fill_places_companies), '1: created off');
	v := array[pg_temp.fp_company('shop', 'A'), pg_temp.fp_company('shop', 'B'), pg_temp.fp_company('portal', 'C')];
	perform pg_temp.fp_pass();
	perform pg_temp.ap_expect('running one, running one, queued one', '1: off, a second plan adds nothing', variadic v);
	perform pg_temp.base_assert((select count(*) from public.qorpera_claude_login_links where login_id = pg_temp.cis('two')::uuid) = 0,
		'1: and is not even tied to the company');
end $$;
rollback to savepoint ap_ready;

do $$
declare v uuid[];
begin
	update public.qorpera_plan_shares set share_percent = 0;
	perform pg_temp.ap_places('login', 0, '5 days', 'share_used');
	v := array[pg_temp.fp_company('shop', 'A'), pg_temp.fp_company('shop', 'B')];
	perform pg_temp.fp_pass();
	perform pg_temp.ap_expect('queued one, queued one', '1: off, a share of nothing holds the company''s work back, as before', variadic v);
end $$;
rollback to savepoint ap_ready;

update public.qorpera_fill_places_companies set all_plans = true;
savepoint ap_on;

do $$
declare v uuid[]; v_turn jsonb; v_said text; v_rooms jsonb;
begin
	v := array[pg_temp.fp_company('shop', 'A'), pg_temp.fp_company('shop', 'B'), pg_temp.fp_company('portal', 'C'), pg_temp.fp_company('portal', 'D'),
		pg_temp.fp_company('portal', 'E')];
	perform pg_temp.fp_pass();
	perform pg_temp.ap_expect('running two, running two, running one, running one, queued one',
		'2: two plans carry twice as many, and the one that starts afresh first is filled first', variadic v);
	v_said := public.qorpera_places_note(pg_temp.clp_company());
	perform pg_temp.base_assert(v_said like '%The 2 plans that pay for this company together have room for 4 agents at once. 4 at work now%0 places are free%',
		'2: the Co-Founder hears the sum: ' || v_said);
	v_rooms := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_plan_rooms(%L)', pg_temp.clp_company())) -> 'plans';
	perform pg_temp.base_assert((select count(*) filter (where (item ->> 'fills')::boolean) = 2 from jsonb_array_elements(v_rooms) as item),
		'2: Settings knows which plans the company works on: ' || v_rooms::text);

	v_turn := pg_temp.ap_begins(v[1]);
	v_turn := v_turn || pg_temp.cwf_coding_turn((v_turn ->> 'workerId')::uuid);
	perform pg_temp.base_assert((select lease.claude_login_id = pg_temp.cis('two')::uuid from public.qorpera_claude_worker_leases as lease
		where lease.worker_id = (v_turn ->> 'workerId')::uuid), '2: and its box opens the login of the plan it was given');
	perform pg_temp.base_assert((select public.qorpera_binding_plan(run.sponsor_binding_id) = pg_temp.cis('two')::uuid
		from public.qorpera_execution_runs as run where run.id = (v_turn ->> 'runId')::uuid), '2: which also pays for the run');
end $$;
rollback to savepoint ap_on;

do $$
declare v uuid[]; v_said text;
begin
	v := array[pg_temp.fp_company('shop', 'A'), pg_temp.fp_company('shop', 'B'), pg_temp.fp_company('portal', 'C')];
	perform pg_temp.fp_pass();
	perform pg_temp.ap_expect('running two, running two, running one', '3: three begin', variadic v);
	perform pg_temp.ap_begins(v[1]);
	perform pg_temp.fp_ends(v[1], 'needs_input');
	v := v || pg_temp.fp_company('shop', 'D');
	perform pg_temp.ap_quiet();
	perform pg_temp.fp_pass();
	perform pg_temp.ap_expect('needs_input two, running two, running one, running two', '3: new work takes the free place', variadic v);
	update public.qorpera_surface_sessions set state = 'queued', turn_member_initiated = false where id = v[1];
	perform pg_temp.fp_pass();
	perform pg_temp.ap_expect('queued two', '3: work that has begun waits for its own plan, though another has a place', v[1]);
	v_said := public.qorpera_places_note(pg_temp.clp_company());
	perform pg_temp.base_assert(v_said like '%3 at work now, this check-in not counted, and 1 place is free.%at most 1.%',
		'3: the Co-Founder hears of the free place, though work waits for the other plan: ' || v_said);
	perform pg_temp.fp_last_look('31 minutes');
	perform pg_temp.base_assert(pg_temp.ap_looks_on('one'), '3: and is woken for it');
	perform pg_temp.base_assert(pg_temp.fp_says(pg_temp.fp_check_in()) like '%and 1 place is free.%', '3: and told of it then');
	perform pg_temp.fp_settle();
	perform pg_temp.fp_last_look('2 minutes');
	v := v || pg_temp.fp_company('shop', 'E');
	perform pg_temp.fp_pass();
	perform pg_temp.ap_expect('queued two, running one', '3: and lets newer work past that can take it', v[1], v[5]);
	perform pg_temp.fp_ends(v[2], 'needs_input');
	perform pg_temp.base_assert(public.qorpera_places_note(pg_temp.clp_company()) like '%and 0 places are free.%',
		'3: a place that work already waits for is not offered: ' || public.qorpera_places_note(pg_temp.clp_company()));
	perform pg_temp.fp_pass();
	perform pg_temp.ap_expect('running two', '3: its own plan has a place again', v[1]);
end $$;
rollback to savepoint ap_on;

do $$
declare v uuid[]; v_run jsonb; v_old uuid; v_wake public.qorpera_wake_occurrences;
begin
	v_old := pg_temp.fp_company('shop', 'Old');
	perform pg_temp.ap_places('two', 0, '2 days', 'share_used');
	perform pg_temp.fp_pass();
	perform pg_temp.ap_expect('running one', '4: a plan whose share is used gets nothing', v_old);
	perform pg_temp.ap_begins(v_old);
	perform pg_temp.fp_ends(v_old, 'needs_input');
	perform pg_temp.ap_places('two', 2, '2 days');
	perform pg_temp.base_assert(pg_temp.ap_check_in_on() = 'one', '4: the check-in stands on the plan its owner gave it');
	perform pg_temp.fp_last_look('31 minutes');
	perform pg_temp.base_assert(pg_temp.ap_looks_on('two'), '4: and comes on the plan the rule names');
	v_wake := pg_temp.fp_check_in();
	perform pg_temp.base_assert(pg_temp.fp_says(v_wake) like '%4 places are free%', '4: it hears of all places: ' || pg_temp.fp_says(v_wake));
	v_run := pg_temp.cwf_go(v_wake);
	v := array[pg_temp.fp_starts(v_run, 'shop', 'A'), pg_temp.fp_starts(v_run, 'shop', 'B'), pg_temp.fp_starts(v_run, 'portal', 'C'),
		pg_temp.fp_starts(v_run, 'portal', 'D')];
	perform pg_temp.cis_host(v_run, 'qorpera_native_surface_steer_session', jsonb_build_object('p_session_id', v_old, 'p_message', 'Go on.'));
	perform pg_temp.ap_expect('queued one', '4: what the Co-Founder says from another plan leaves begun work on its own', v_old);
	perform pg_temp.fp_pass();
	perform pg_temp.ap_expect('running one, running two, running one, queued two, queued two',
		'4: the check-in has a place on its plan, the rest goes where there is one', v_old, v[1], v[2], v[3], v[4]);
	perform pg_temp.cwf_end(v_run);
	perform pg_temp.fp_pass();
	perform pg_temp.ap_expect('running two, queued two', '4: and its place is the next one''s', v[3], v[4]);
end $$;
rollback to savepoint ap_on;

do $$
declare v uuid[]; v_mine uuid[]; v_talk jsonb; v_asked uuid;
begin
	v_mine := array[pg_temp.fp_own('shop', 'Mine'), pg_temp.fp_own('shop', 'Mine too'), pg_temp.fp_own('shop', 'And mine')];
	perform pg_temp.fp_pass();
	perform pg_temp.ap_expect('running one, running one, running one', '5: what a member starts is on the login in use, full or not', variadic v_mine);
	v := array[pg_temp.fp_company('shop', 'A'), pg_temp.fp_company('shop', 'B'), pg_temp.fp_company('shop', 'C')];
	perform pg_temp.fp_pass();
	perform pg_temp.ap_expect('running two, running two, queued one', '5: the company takes the other plan', variadic v);

	update public.qorpera_plan_shares set share_percent = 0 where login_id = pg_temp.cis('two')::uuid;
	perform pg_temp.base_assert(not public.qorpera_plan_fills(pg_temp.clp_company(), pg_temp.cis_dana(), pg_temp.cis('two')::uuid),
		'5: a share of nothing is no share');
	delete from public.qorpera_plan_shares where login_id = pg_temp.cis('two')::uuid;
	perform pg_temp.cis_member(pg_temp.clp_owner(), format('select public.qorpera_set_plan_share(%L, %L, 100)', pg_temp.clp_company(), pg_temp.cwf_one()));
	insert into public.qorpera_plan_rooms(share_id, hour, places, target, why, resets_at, reckoned_at)
	select id, date_trunc('hour', clock_timestamp()), 9, 9, 'ready', clock_timestamp() + interval '1 day', clock_timestamp()
	from public.qorpera_plan_shares where login_id = pg_temp.cwf_one()
	on conflict (share_id, hour) do update set places = 9, why = 'ready', resets_at = excluded.resets_at;
	perform pg_temp.fp_pass();
	perform pg_temp.ap_expect('queued one', '5: a plan without a share for this company, and a colleague''s with room, are never taken', v[3]);
	perform pg_temp.base_assert((select places = 2 and cardinality(logins) = 1 from public.qorpera_filled_company(pg_temp.clp_company(), clock_timestamp()))
		and not public.qorpera_plan_fills(pg_temp.clp_company(), pg_temp.cis_dana(), pg_temp.cwf_one()), '5: nor counted');
end $$;
rollback to savepoint ap_on;

do $$
declare v uuid[]; v_told jsonb; v_news jsonb; v_new uuid;
begin
	v := array[pg_temp.fp_company('shop', 'A'), pg_temp.fp_company('shop', 'B')];
	perform pg_temp.fp_pass();
	perform pg_temp.ap_expect('running two, running two', '6: two work on the plan that is about to go', variadic v);
	perform pg_temp.ap_begins(v[1]);
	perform pg_temp.fp_ends(v[1], 'needs_input');
	v := v || array[pg_temp.fp_company('portal', 'C'), pg_temp.fp_company('portal', 'D'), pg_temp.fp_company('portal', 'E')];
	update public.qorpera_surface_sessions set claude_binding_id = (pg_temp.cis_session(v[1])).claude_binding_id where id = any (v[3:5]);
	perform pg_temp.fp_last_look('31 minutes');
	update public.qorpera_surface_automations set claude_binding_id = (pg_temp.cis_session(v[1])).claude_binding_id where key = 'cofounder-pulse';
	perform pg_temp.fp_check_in();
	perform pg_temp.base_assert(pg_temp.ap_told() = '[]', '6: nothing is wrong: ' || pg_temp.ap_told()::text);
	perform pg_temp.cis_refuse(pg_temp.cis('two')::uuid);

	v_told := pg_temp.ap_told();
	perform pg_temp.base_assert(jsonb_array_length(v_told) = 1 and v_told @> jsonb_build_array(jsonb_build_object('login', pg_temp.cis('two'),
		'trouble', 'signed_out')) and v_told #> '{0,checkIns}' @> '[{"stopped":false,"goesOn":true,"offers":[]}]'
		and jsonb_array_length(v_told #> '{0,checkIns}') = 1, '6: its owner is told at once that the company goes on with fewer: ' || v_told::text);
	v_news := pg_temp.ap_mail();
	perform pg_temp.base_assert(jsonb_array_length(v_news) = 1 and v_news @> '[{"trouble":"signed_out","stopped":[],"next":[]}]'
		and jsonb_array_length(v_news #> '{0,fewer}') = 1, '6: by mail too: ' || v_news::text);

	perform pg_temp.base_assert(pg_temp.ap_looks_on('one'), '6: the check-in that waited there comes again on the other plan');
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_wake_occurrences where status = 'queued' and wake_kind = 'routine'),
		'6: and not twice');
	perform pg_temp.ap_expect('running one, queued two, queued two', '6: work that had not begun goes on with the other plan, as far as it has places',
		v[3], v[4], v[5]);
	perform pg_temp.base_assert((select places = 2 and cardinality(logins) = 1 from public.qorpera_filled_company(pg_temp.clp_company(), clock_timestamp()))
		and public.qorpera_places_note(pg_temp.clp_company()) like '%The plan that pays for this company has room for 2 agents%', '6: the places shrink');
	perform pg_temp.base_assert(pg_temp.ap_told() = v_told, '6: and the line stays as it is: ' || pg_temp.ap_told()::text);
	perform pg_temp.ap_quiet();
	perform pg_temp.fp_pass();
	perform pg_temp.ap_expect('running one, queued two', '6: the next one takes the place of the check-in', v[4], v[5]);
	perform pg_temp.fp_ends(v[3], 'needs_input');
	perform pg_temp.fp_pass();
	perform pg_temp.ap_expect('running one', '6: nothing is left on the plan that is gone', v[5]);

	v_new := pg_temp.cis_sign_in(pg_temp.cis_dana(), 'dana-two@example.test');
	perform pg_temp.cis_keep('two', v_new::text);
	perform pg_temp.base_assert(pg_temp.ap_told() = '[]' and (select cardinality(logins) = 2 and places = 4
		from public.qorpera_filled_company(pg_temp.clp_company(), clock_timestamp())), '6: a new sign-in brings the plan, its share and its places back');
	v := v || pg_temp.fp_company('shop', 'F');
	perform pg_temp.fp_pass();
	perform pg_temp.ap_expect('running two', '6: and new work', v[6]);
end $$;
rollback to savepoint ap_on;

do $$
declare v uuid[]; v_run jsonb; v_told jsonb;
begin
	perform pg_temp.fp_last_look('11 minutes');
	perform pg_temp.base_assert(pg_temp.ap_looks_on('two'), '7: a check-in works on the second plan');
	v_run := pg_temp.cwf_go(pg_temp.fp_check_in());
	perform pg_temp.base_assert(pg_temp.ap_full(v_run, '5 hours') = 'queued', '7: and waits there when the plan is full');
	v := array[pg_temp.fp_company('shop', 'A'), pg_temp.fp_company('shop', 'B'), pg_temp.fp_company('shop', 'C')];
	perform pg_temp.base_assert(pg_temp.ap_looks_on('one'), '7: a fresh one comes on the other plan');
	perform pg_temp.base_assert((select status from public.qorpera_runner_jobs where id = (v_run ->> 'jobId')::uuid) = 'failed', '7: and the one that waited ends');
	perform pg_temp.ap_expect('running one, queued two, queued two', '7: a full plan takes no work', variadic v);
	v_told := pg_temp.ap_told();
	perform pg_temp.base_assert(v_told = '[]', '7: a plan that is full for a while is no trouble: ' || v_told::text);
	perform pg_temp.base_assert((select places = 2 and cardinality(logins) = 2 from public.qorpera_filled_company(pg_temp.clp_company(), clock_timestamp())), '7: it counts no places');
end $$;
rollback to savepoint ap_on;

do $$
declare v uuid[];
begin
	perform pg_temp.cis_refuse(pg_temp.cis('two')::uuid);
	perform pg_temp.cis_refuse(pg_temp.cis('login')::uuid);
	v := array[pg_temp.fp_company('shop', 'A'), pg_temp.fp_company('shop', 'B'), pg_temp.fp_company('shop', 'C')];
	perform pg_temp.fp_last_look('5 hours');
	perform pg_temp.base_assert(not pg_temp.fp_looks(), '8: with both gone nobody looks');
	perform pg_temp.ap_expect('running one, running one, running one', '8: the work is not held in the queue: it waits for its sign-in, and ends after its seven days',
		variadic v);
	update public.qorpera_surface_automations set next_run_at = clock_timestamp() where key = 'cofounder-pulse';
	perform pg_temp.fp_pass();
	perform pg_temp.fp_check_in();
end $$;
do $$
declare v_told jsonb := pg_temp.ap_told();
begin
	perform pg_temp.base_assert((select count(*) filter (where (held ->> 'stopped')::boolean) = 1 and bool_and(not (held ->> 'goesOn')::boolean)
		from jsonb_array_elements(v_told) as login, jsonb_array_elements(login -> 'checkIns') as held), '8: and its owner hears that it stopped: ' || v_told::text);
end $$;
rollback to savepoint ap_on;

do $$
declare v uuid[];
begin
	insert into public.qorpera_claude_member_parallel_caps(member_user_id, cap) values (pg_temp.cis_dana(), 4);
	v := array[pg_temp.fp_company('shop', 'A'), pg_temp.fp_company('shop', 'B'), pg_temp.fp_company('portal', 'C'), pg_temp.fp_company('portal', 'D')];
	perform pg_temp.fp_pass();
	perform pg_temp.ap_expect('running two, running two, running one, queued one', '9: the member''s own number of runs at once holds over all plans', variadic v);
end $$;
rollback to savepoint ap_on;

do $$
declare v_rooms jsonb; v_waiting uuid[];
begin
	insert into public.qorpera_login_outcomes(login, owner_user_id, refusal, at)
	values (pg_temp.cis('two')::uuid, pg_temp.cis_dana(), 'organisation_settings', clock_timestamp());
	v_rooms := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_plan_rooms(%L)', pg_temp.clp_company())) -> 'plans';
	perform pg_temp.base_assert((select jsonb_object_agg(item ->> 'loginId', item -> 'fills') = jsonb_build_object(pg_temp.cis('login'), true, pg_temp.cis('two'), false)
		from jsonb_array_elements(v_rooms) as item) and (select logins = array[pg_temp.cis('login')::uuid]
		from public.qorpera_filled_company(pg_temp.clp_company(), clock_timestamp())), '9: a plan whose organisation refuses it fills nothing, and Settings does not add it: '
		|| v_rooms::text);
	perform pg_temp.base_assert(pg_temp.ap_told() @> '[{"trouble":"refused","refusal":"organisation_settings"}]', '9: and its owner is told: ' || pg_temp.ap_told()::text);

	v_waiting := array[pg_temp.fp_company('shop', 'A'), pg_temp.fp_company('shop', 'B'), pg_temp.fp_company('shop', 'C')];
	update public.qorpera_surface_automations set next_run_at = clock_timestamp() - interval '1 minute' where key = 'cofounder-pulse';
	perform pg_temp.base_assert(pg_temp.fp_looks(), '9: a check-in at its own time does not wait behind the work in the queue');
	perform pg_temp.ap_expect('running one, queued one, queued one', '9: which takes the place that is left', variadic v_waiting);
end $$;
rollback to savepoint ap_on;

do $$
declare v_id uuid := extensions.gen_random_uuid();
begin
	insert into public.qorpera_surface_automations(id, profile_id, key, title, prompt, schedule_summary, enabled, status, next_run_at, owner_user_id,
		claude_binding_id, target_surface_slug)
	values (v_id, pg_temp.clp_company(), 'aimed', 'Aimed', 'Look.', 'Every day · 09:00', true, 'idle', clock_timestamp() - interval '1 minute',
		pg_temp.cis_dana(), (pg_temp.fp_pulse()).claude_binding_id, 'shop');
	perform pg_temp.fp_pass();
	perform pg_temp.ap_expect('running two', '10: a Scheduled Agent aimed at an Interface follows the rule',
		(select id from public.qorpera_surface_sessions where origin_ref ->> 'automationId' = v_id::text));
	perform pg_temp.base_assert((select public.qorpera_binding_plan(claude_binding_id) = pg_temp.cis('login')::uuid
		from public.qorpera_surface_automations where id = v_id), '10: and stays where its owner put it');
end $$;

rollback to savepoint ap_on;

do $$
declare v_id uuid := extensions.gen_random_uuid(); v_told jsonb;
begin
	perform public.qorpera_link_member_claude_login(pg_temp.clp_company(), pg_temp.clp_owner(), pg_temp.cwf_one());
	insert into public.qorpera_surface_automations(id, profile_id, key, title, prompt, schedule_summary, enabled, status, next_run_at, owner_user_id,
		claude_binding_id)
	values (v_id, pg_temp.clp_company(), 'of-a-colleague', 'Of a colleague', 'Look.', 'Every day · 09:00', true, 'idle', clock_timestamp() + interval '1 hour',
		pg_temp.clp_owner(), (select binding.id from public.qorpera_claude_login_links as link
			join public.qorpera_execution_sponsor_versions as sponsor on sponsor.provider_connection_id = link.connection_id
			join public.qorpera_execution_sponsor_bindings as binding on binding.id = sponsor.binding_id
			where link.login_id = pg_temp.cwf_one() and link.profile_id = pg_temp.clp_company() limit 1));
	perform pg_temp.cis_refuse(pg_temp.cwf_one());
	perform pg_temp.fp_pass();
	v_told := pg_temp.cis_member(pg_temp.clp_owner(), 'select public.qorpera_list_login_troubles()') -> 'logins';
	perform pg_temp.base_assert(v_told @> jsonb_build_array(jsonb_build_object('login', pg_temp.cwf_one(), 'trouble', 'signed_out'))
		and not v_told::text like '%"goesOn": true%', '8: a colleague whose own login is out hears it as before: ' || v_told::text);
	perform pg_temp.base_assert((select public.qorpera_binding_plan(claude_binding_id) = pg_temp.cwf_one()
		from public.qorpera_surface_automations where id = v_id), '8: and their check-in takes nobody else''s plan');
end $$;
rollback to savepoint ap_on;

do $$
declare v_told jsonb;
begin
	perform pg_temp.ap_places('login', 0, '5 days', 'share_used');
	perform pg_temp.cis_refuse(pg_temp.cis('two')::uuid);
	v_told := pg_temp.ap_told();
	perform pg_temp.base_assert(v_told #> '{0,checkIns}' @> '[{"stopped":false,"goesOn":false}]',
		'8: nobody says that the company goes on while the plan that is left has no room: ' || v_told::text);
end $$;
rollback to savepoint ap_on;

do $$
declare v_begun uuid := pg_temp.fp_company('shop', 'Begun'); v_said text;
begin
	perform pg_temp.fp_pass();
	perform pg_temp.ap_begins(v_begun);
	perform pg_temp.cis_refuse(pg_temp.cis('two')::uuid);
	perform pg_temp.ap_quiet();
	perform pg_temp.fp_pass();
	perform pg_temp.ap_expect('running two', '11: work that has begun waits for its own plan to be signed in to', v_begun);
	update public.qorpera_claude_logins set needs_sign_in_at = clock_timestamp() - interval '7 days 1 minute' where id = pg_temp.cis('two')::uuid;
	perform pg_temp.base_assert(public.qorpera_end_unrenewed_claude_logins() = 1, '11: after seven days the login ends');
	set local session_replication_role = replica;
	update public.qorpera_coding_sessions set created_at = clock_timestamp() - interval '8 days', updated_at = clock_timestamp() - interval '1 day',
		waits_checked_at = clock_timestamp() - interval '1 day' where worker_id = (pg_temp.cis_session(v_begun)).worker_id;
	update public.qorpera_surface_sessions set lease_expires_at = clock_timestamp() - interval '1 minute' where id = v_begun;
	set local session_replication_role = origin;
	for v_round in 1 .. 3 loop
		perform pg_temp.fp_pass();
		v_said := pg_temp.cis_service(format('select public.qorpera_surface_enqueue_session_run(%L, %L)', v_begun,
			(pg_temp.cis_session(v_begun)).lease_token)) ->> 'reason';
		exit when v_said = 'claude_unavailable';
	end loop;
	perform pg_temp.base_assert(v_said = 'claude_unavailable' and (pg_temp.cis_session(v_begun)).retry_count = 1,
		'11: and the work on it is told that its login is gone, it does not wait for ever: ' || v_said);
end $$;
rollback to savepoint ap_on;

do $$
declare v uuid;
begin
	v := pg_temp.fp_company('shop', 'On a key');
	perform pg_temp.fp_pass();
	perform pg_temp.ap_expect('running two', '12: work begins on the second login', v);
	set local session_replication_role = replica;
	update public.qorpera_claude_logins set kind = 'api_key', sign_in_session_id = null, provider_account_reference = null, provider_account_email = null,
		usage = null, usage_read_at = null where id = pg_temp.cis('two')::uuid;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(not public.qorpera_company_may_choose(pg_temp.clp_company(), (pg_temp.cis_session(v)).claude_binding_id)
		and (select count(*) = 1 from public.qorpera_filled_plans(pg_temp.clp_company(), clock_timestamp())),
		'12: what stands on an API key is never moved, and the rule never picks one');
end $$;

rollback;
