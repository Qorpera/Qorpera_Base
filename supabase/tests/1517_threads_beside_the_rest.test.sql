-- @fixture 1516_agent_threads.test.sql until "savepoint tr_ready;"
create function pg_temp.bt_at(p_time text) returns timestamptz language sql as $$
	select ((clock_timestamp() at time zone 'UTC')::date::text || ' ' || p_time || '+00')::timestamptz
$$;
create function pg_temp.bt_due(p_time text) returns void language sql as $$
	update public.qorpera_code_repositories set care_enabled = true, care_until = null, next_care_at = pg_temp.bt_at(p_time) where profile_id = pg_temp.clp_company();
	update public.qorpera_plan_rooms set hour = pg_temp.bt_at('01:00'), resets_at = pg_temp.bt_at('01:00') + interval '3 days';
$$;
insert into public.qorpera_code_repositories(profile_id, environment_id, owner, name)
select pg_temp.clp_company(), cofounder.environment_id, 'company', repository.name from public.qorpera_company_cofounders as cofounder, unnest(array['shop', 'portal']) as repository(name)
where cofounder.profile_id = pg_temp.clp_company() on conflict do nothing;
update public.qorpera_coding_executors set nas_machine_id_sha256 = repeat('5', 64) where owner = 'exec-1461';
create function pg_temp.bt_waits(p_times text) returns text language sql as $$
	select string_agg(case when public.qorpera_threads_care_waits(pg_temp.clp_company(), pg_temp.bt_at(at.time)) then 'waits' else 'works' end, ' ' order by at.place)
	from unnest(string_to_array(p_times, ' ')) with ordinality as at(time, place)
$$;

do $$
begin
	perform pg_temp.base_assert((select count(*) = 3 and bool_and(convalidated) from pg_catalog.pg_constraint where conrelid = 'public.qorpera_surface_sessions'::regclass
		and conname in ('qorpera_surface_sessions_thread_id_fkey', 'qorpera_surface_sessions_thread_check', 'qorpera_surface_sessions_origin_kind_check')), '0: what the sessions are held to is checked for those that were there before, too');
end $$;
savepoint tr_ready;

do $$
declare v_thread uuid := (pg_temp.tr_thread()).id;
begin
	perform pg_temp.base_assert((select count(*) > 1 from public.qorpera_code_repositories where profile_id = pg_temp.clp_company()), '1: the company has repositories');
	perform pg_temp.bt_due('02:10');
	perform pg_temp.base_assert(pg_temp.bt_waits('02:09 02:10 03:09 03:10 14:00') = 'works waits waits works works', '1: an hour from when it is due: ' || pg_temp.bt_waits('02:09 02:10 03:09 03:10 14:00'));
	update public.qorpera_code_repositories set next_care_at = pg_temp.bt_at('14:00') - interval '1 day';
	perform pg_temp.base_assert(pg_temp.bt_waits('00:59 01:00 01:59 02:00 14:30') = 'works waits waits works works', '1: what fell due in the day waits for the night: ' || pg_temp.bt_waits('00:59 01:00 01:59 02:00 14:30'));
	perform pg_temp.bt_due('04:30');
	perform pg_temp.base_assert(pg_temp.bt_waits('04:30 04:59 05:00') = 'waits waits works', '1: and the night ends at five');
	update public.qorpera_coding_executors set nas_machine_id_sha256 = null;
	perform pg_temp.base_assert(pg_temp.bt_waits('04:30') = 'works', '1: nobody waits for what no machine can do');
end $$;
rollback to savepoint tr_ready;

do $$
declare v_thread uuid := (pg_temp.tr_thread()).id;
begin
	perform pg_temp.bt_due('02:10');
	update public.qorpera_code_repositories set next_care_at = pg_temp.bt_at('03:40') where name = 'portal';
	perform public.qorpera_threads_company_pass(pg_temp.clp_company(), pg_temp.bt_at('02:20'));
	perform pg_temp.base_assert((select free > 0 from public.qorpera_filled_company(pg_temp.clp_company(), pg_temp.bt_at('02:20'))) and (pg_temp.tr_thread()).due is null, '1: no round begins while the care is due, though places are free');
	perform pg_temp.base_assert((select bool_and(next_care_at <= pg_temp.bt_at('02:20')) from public.qorpera_code_repositories where profile_id = pg_temp.clp_company()), '1: and all its repositories take their turn together');
	perform pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, ''Hello.'')', v_thread, extensions.gen_random_uuid()));
	perform public.qorpera_threads_company_pass(pg_temp.clp_company(), pg_temp.bt_at('02:21'));
	perform pg_temp.base_assert((pg_temp.tr_thread()).due = 'words' and (pg_temp.tr_thread()).due_by_person, '1: a person waits for no care: ' || coalesce((pg_temp.tr_thread()).due, 'nothing'));
end $$;
rollback to savepoint tr_ready;

do $$
begin
	perform pg_temp.bt_due('02:10');
	perform public.qorpera_threads_company_pass(pg_temp.clp_company(), pg_temp.bt_at('03:10'));
	perform pg_temp.base_assert((pg_temp.tr_thread()).due = 'place', '1: after an hour the work goes on, cared for or not');
end $$;
rollback to savepoint tr_ready;

do $$
declare v_worker uuid; v_row public.qorpera_code_repositories%rowtype; v jsonb; v_repository record; v_named integer := 0;
begin
	perform pg_temp.tr_two_wait();
	v_worker := (pg_temp.tr_thread()).worker_id;
	perform pg_temp.base_assert((select count(*) = 2 from public.qorpera_thread_checkouts), '2: beside its home it had a checkout in both things: ' || (select string_agg(repository, ' ') from public.qorpera_thread_checkouts));
	set local session_replication_role = replica;
	update public.qorpera_coding_sessions set updated_at = clock_timestamp() - interval '30 days', busy_at = null where worker_id = v_worker;
	set local session_replication_role = origin;
	perform pg_temp.cis_service('select to_jsonb(public.qorpera_archive_quiet_coding_sessions(''exec-1461''))');
	perform pg_temp.base_assert((select archived_at is null from public.qorpera_coding_sessions where worker_id = v_worker), '2: a thread that rests is not put away, however long');
	perform pg_temp.tr_dana(format('select public.qorpera_change_thread(%L, ''{"state":"ended"}'')', (pg_temp.tr_thread()).id));
	perform pg_temp.cis_service('select to_jsonb(public.qorpera_archive_quiet_coding_sessions(''exec-1461''))');
	perform pg_temp.base_assert((select archived_at is null from public.qorpera_coding_sessions where worker_id = v_worker), '2: nor one that ended while its work waits for a yes');
	perform pg_temp.tr_dana(format('select public.qorpera_discard_surface_session(%L)', (pg_temp.tr_hand_in('shop')).session_id));
	perform pg_temp.tr_dana(format('select public.qorpera_discard_surface_session(%L)', (pg_temp.tr_hand_in('portal')).session_id));
	perform pg_temp.cis_service('select to_jsonb(public.qorpera_archive_quiet_coding_sessions(''exec-1461''))');
	perform pg_temp.base_assert((select archived_at is not null from public.qorpera_coding_sessions where worker_id = v_worker), '2: then it is');
	set local session_replication_role = replica;
	update public.qorpera_coding_sessions set archived_at = clock_timestamp() - interval '8 days', phase = 'completed', updated_at = clock_timestamp() - interval '8 days' where worker_id = v_worker;
	update public.qorpera_coding_sessions set phase = 'completed' where phase in ('queued', 'input_ready', 'preparing', 'running', 'publishing');
	set local session_replication_role = origin;
	for v_repository in select repository from public.qorpera_thread_checkouts union select repository ->> 'owner' || '/' || (repository ->> 'name') from public.qorpera_coding_sessions where worker_id = v_worker loop
		update public.qorpera_code_repositories set care_enabled = true, retire_enabled = true, next_care_at = clock_timestamp() - interval '1 minute'
		where owner || '/' || name = v_repository.repository returning * into v_row;
		perform pg_temp.base_assert(v_row.name is not null, '2: the care knows ' || v_repository.repository);
		v := pg_temp.cis_service(format('select public.qorpera_code_care_step(''exec-1461'', repeat(''5'', 64), %L, %L, %L, null, ''begin'')',
			v_row.environment_id, v_row.owner, v_row.name));
		perform pg_temp.base_assert(v ->> 'state' = 'go', '2: the care begins: ' || v::text);
		v := pg_temp.cis_service(format('select public.qorpera_code_care_step(''exec-1461'', repeat(''5'', 64), %L, %L, %L, %L, ''retire'')',
			v_row.environment_id, v_row.owner, v_row.name, v ->> 'token'));
		v_named := v_named + (v -> 'retire' ? v_worker::text)::integer;
	end loop;
	perform pg_temp.base_assert(v_named = 3, '2: a week later its checkout may go in every repository it had one in: ' || v_named);
end $$;
rollback to savepoint tr_ready;

do $$
declare v_run jsonb; v text; v_prompt text;
begin
	perform pg_temp.tr_two_wait();
	v_run := pg_temp.tp_check_in();
	select version.prompt into v_prompt from public.qorpera_wake_occurrences as wake join public.qorpera_cloud_routine_versions as version on version.routine_id = wake.routine_id and version.version = wake.routine_version
	where wake.run_id = (v_run ->> 'runId')::uuid;
	perform pg_temp.base_assert(v_prompt like '%# The threads of the company%1. Booking (%): Somebody with a broken bike gets a time today, alone, on a phone.%Last: Two things.%', '3: the check-in sees how the threads stand: ' || right(v_prompt, 900));
	perform pg_temp.base_assert((select count(*) = 0 from regexp_matches(v_prompt, 'free places', 'g')), '3: and is not asked to fill places');
	v := pg_temp.cis_error(format('select pg_temp.cis_host(%L, ''qorpera_native_surface_start_session'', jsonb_build_object(''p_surface_id'', pg_temp.cis(''shop''), ''p_prompt'', ''Do it.'', ''p_title'', ''Do it'', ''p_parent_run_id'', %L))', v_run, v_run ->> 'runId'));
	perform pg_temp.base_assert(v like '%works in threads, so nobody starts a session beside them%', '3: it starts no session: ' || coalesce(v, 'started'));
	v := pg_temp.cis_error(format('select public.qorpera_native_mission_create(%L, ''Big'', ''Everything.'', null, null, %L)', pg_temp.clp_company(), v_run ->> 'runId'));
	perform pg_temp.base_assert(v like '%works in threads, so nobody starts a mission beside them%', '3: and no mission: ' || coalesce(v, 'started'));
	perform pg_temp.base_assert((select look_wait > interval '100 years' from public.qorpera_fill_places_pace(pg_temp.clp_company())), '3: nor is anybody woken to look for work');
	update public.qorpera_fill_places_companies set threads_from = null;
	perform pg_temp.base_assert(public.qorpera_threads_note(pg_temp.clp_company()) is null and (select look_wait < interval '1 day' from public.qorpera_fill_places_pace(pg_temp.clp_company())), '3: a company without threads works as before');
end $$;
rollback to savepoint tr_ready;

rollback;
