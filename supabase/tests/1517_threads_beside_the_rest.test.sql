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
	perform pg_temp.base_assert((select count(*) = 9 from pg_catalog.pg_proc where pronamespace = 'public'::regnamespace and proname in ('qorpera_thread_turn', 'qorpera_thread_words', 'qorpera_thread_says', 'qorpera_thread_asks', 'qorpera_thread_tells',
		'qorpera_thread_hands_in', 'qorpera_thread_found_false', 'qorpera_thread_leaves', 'qorpera_company_threads') and 'lock_timeout=5s' = any (proconfig)), '0: no call of a turn waits for a lock without end');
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

do $$
declare v jsonb; v_shop constant uuid := pg_temp.cis('shop')::uuid; v_binding jsonb; v_hand_in public.qorpera_thread_hand_ins; v_ready uuid;
begin
	set local session_replication_role = replica;
	insert into public.qorpera_surface_sessions(profile_id, surface_id, title, prompt, origin_kind, state) values (pg_temp.clp_company(), v_shop, 'From before', 'Do it.', 'member', 'ready') returning id into v_ready;
	insert into public.qorpera_surface_changes(profile_id, surface_id, session_id, seq, title, kind, status, head_sha) values (pg_temp.clp_company(), v_shop, v_ready, 1, 'From before', 'git_range', 'staged', repeat('e', 40));
	set local session_replication_role = origin;
	v_binding := pg_temp.tr_starts();
	v := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_company_sessions(%L)', pg_temp.clp_company()));
	perform pg_temp.base_assert(jsonb_array_length((v -> 'working') || (v -> 'waiting')) = 1 and ((v -> 'working') || (v -> 'waiting')) #>> '{0,about}' = 'Booking', '4: a round at work is one line: ' || (v -> 'working')::text || (v -> 'waiting')::text);
	perform pg_temp.tr_hands(v_binding, 'shop', '2', 'The website shows one thing.');
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.tr_pass();
	v := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_company_sessions(%L)', pg_temp.clp_company()));
	perform pg_temp.base_assert(jsonb_array_length((v -> 'working') || (v -> 'waiting')) = 1 and ((v -> 'working') || (v -> 'waiting')) #>> '{0,kind}' = 'stranger', '4: and so is the stranger who tries what it handed in: '
		|| (v -> 'working')::text || (v -> 'waiting')::text);
	perform pg_temp.tr_tries((pg_temp.tr_hand_in('shop')).session_id, 'passed', 'I saw it.');
	perform pg_temp.tr_committed();
	v_hand_in := pg_temp.tr_hand_in('shop');
	v := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_company_sessions(%L)', pg_temp.clp_company()));
	perform pg_temp.base_assert(v_hand_in.state = 'waiting' and not v -> 'needs' @> jsonb_build_array(jsonb_build_object('sessionId', v_hand_in.session_id)) and v -> 'needs' @> jsonb_build_array(jsonb_build_object('sessionId', v_ready)),
		'4: what a thread handed in is not listed among the sessions, and one from before still is: ' || (v -> 'needs')::text);
	perform pg_temp.base_assert(v -> 'made' @> jsonb_build_array(jsonb_build_object('id', v_shop, 'waiting', 1)), '4: nor counted with them: ' || (v -> 'made')::text);
	update public.qorpera_surface_sessions set state = 'discarded' where id = v_ready;
	update public.qorpera_surface_changes set status = 'discarded' where session_id = v_ready;
	v := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_company_sessions(%L)', pg_temp.clp_company()));
	perform pg_temp.base_assert(v #>> '{still,why}' = 'waits', '4: with nobody at work it is said that something waits for a yes: ' || (v -> 'still')::text);
	perform pg_temp.tr_yes(v_hand_in);
	perform pg_temp.tr_merged('landed', '1', 'a');
	perform pg_temp.tr_dana(format('select public.qorpera_publish_surface(%L)', v_shop));
	perform pg_temp.tr_published('a');
	set local session_replication_role = replica;
	update public.qorpera_profiles set created_at = clock_timestamp() - interval '2 days' where id = pg_temp.clp_company();
	update public.qorpera_surfaces set publish_target = 'github_push', external_host_url = 'https://shop.example' where id = v_shop;
	set local session_replication_role = origin;
end $$;
do $$
declare v jsonb;
begin
	v := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_company_sessions(%L)', pg_temp.clp_company()));
	perform pg_temp.base_assert(v #> '{day,strangerCan}' = '["The website shows one thing."]' and (select count(*) = 1 and bool_and(live.value @> jsonb_build_object('changes', 1, 'withoutYes', 0, 'yesBy', pg_temp.cis_dana()))
		from jsonb_array_elements(v #> '{day,live}') as live(value)), '4: and the day counts it once, with the yes: ' || (v -> 'day')::text);
end $$;
rollback to savepoint tr_ready;

create temporary table bt_held(step text, took interval);
create function pg_temp.bt_times(p_step text, p_sql text) returns void language plpgsql as $$
declare v_from timestamptz := clock_timestamp();
begin
	execute p_sql;
	perform pg_temp.tr_committed();
	insert into pg_temp.bt_held values (p_step, clock_timestamp() - v_from);
end $$;
do $$
declare v_first public.qorpera_thread_hand_ins; v_thread uuid; v_session uuid; v_change uuid; v_n integer; v_job jsonb; v_told text;
begin
	perform pg_temp.tr_two_wait();
	v_first := pg_temp.tr_hand_in('shop');
	for v_n in 2 .. 30 loop
		v_thread := public.qorpera_thread_begins(pg_temp.clp_company(), pg_temp.cis_dana(), 'Dana', 'Goal number ' || v_n || ' is reached.', 'Thread ' || v_n, null);
		v_session := extensions.gen_random_uuid();
		v_change := extensions.gen_random_uuid();
		set local session_replication_role = replica;
		insert into public.qorpera_surface_sessions select (jsonb_populate_record(own, jsonb_build_object('id', v_session, 'thread_id', v_thread, 'title', 'Piece ' || v_n))).* from public.qorpera_surface_sessions as own where own.id = v_first.session_id;
		insert into public.qorpera_surface_changes select (jsonb_populate_record(own, jsonb_build_object('id', v_change, 'session_id', v_session, 'head_sha', md5(v_n::text) || '00000000'))).* from public.qorpera_surface_changes as own where own.id = v_first.change_id;
		insert into public.qorpera_thread_hand_ins select (jsonb_populate_record(v_first, jsonb_build_object('id', extensions.gen_random_uuid(), 'thread_id', v_thread, 'session_id', v_session, 'change_id', v_change, 'title', 'Piece ' || v_n))).*;
		set local session_replication_role = origin;
	end loop;
	for v_n in 2 .. 11 loop
		perform pg_temp.bt_times('a yes', format('select pg_temp.cis_member(%L, %L)', pg_temp.cis_dana(), format('select public.qorpera_answer_shown_work(%L, %L, true)', (pg_temp.tr_hand_in('shop', v_n)).session_id, (select jsonb_object_agg(change.id, change.head_sha) from public.qorpera_surface_changes as change where change.session_id = (pg_temp.tr_hand_in('shop', v_n)).session_id and change.status in ('staged', 'merging', 'conflicted')))));
		v_job := pg_temp.tr_job('merges');
		perform pg_temp.bt_times('a landing', format('select public.qorpera_surface_complete_merge(p_job_id => %L, p_status => ''landed'', p_main_before => %L, p_main_after => %L, p_conflict_paths => null, p_lease_token => %L)', v_job ->> 'jobId',
			md5('main' || v_n - 1) || '00000000', md5('main' || v_n) || '00000000', v_job ->> 'leaseToken'));
		perform pg_temp.base_assert((pg_temp.tr_hand_in('shop', v_n)).state = 'landed', '5: piece ' || v_n || ' lands: ' || (pg_temp.tr_hand_in('shop', v_n)).state);
	end loop;
	for v_n in 2 .. 11 loop
		perform pg_temp.bt_times('an ending', format('select pg_temp.cis_member(%L, %L)', pg_temp.cis_dana(), format('select public.qorpera_change_thread(%L, ''{"state":"ended"}'')', (pg_temp.tr_thread(v_n)).id)));
	end loop;
	for v_n in 12 .. 21 loop
		perform pg_temp.bt_times('a no', format('select pg_temp.cis_member(%L, %L)', pg_temp.cis_dana(), format('select public.qorpera_discard_surface_session(%L)', (pg_temp.tr_hand_in('shop', v_n)).session_id)));
	end loop;
	perform pg_temp.base_assert((select count(*) = 19 from public.qorpera_thread_entries where kind = 'moved' and thread_id in (select id from public.qorpera_threads where number >= 12)), '5: each that waits hears once that the ground moved');
	select string_agg(format('%s %s ms', step, round(extract(epoch from longest) * 1000)), ', ') into v_told from (select step, max(took) as longest from pg_temp.bt_held group by step order by step) as held;
	raise notice 'With thirty threads the longest: %', v_told;
	perform pg_temp.base_assert((select max(took) < interval '1 second' from pg_temp.bt_held), '5: with thirty threads no step holds them for a second: ' || v_told);
end $$;
rollback to savepoint tr_ready;

create function pg_temp.bt_stopped(p_binding jsonb) returns void language plpgsql as $$
begin
	perform pg_temp.tr_dana(format('select public.qorpera_change_thread(%L, ''{"state":"paused"}'')', (pg_temp.tr_thread()).id));
	perform pg_temp.tr_over(p_binding, 'It was stopped before it began.', '{"conversationId":null,"stopped":true,"saved":false,"began":false}');
end $$;
savepoint bt_began;
do $$
declare v_binding jsonb := pg_temp.tr_starts(); v jsonb; v_heard bigint; v_thread constant uuid := (pg_temp.tr_thread()).id;
begin
	perform pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.tr_hands(v_binding, 'shop', '2', 'The website shows one thing.');
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.tr_tries((pg_temp.tr_hand_in('shop')).session_id, 'failed', 'It does nothing.');
	perform pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, ''Look at the button.'')', v_thread, extensions.gen_random_uuid()));
	v_binding := pg_temp.tr_starts();
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	v_heard := (pg_temp.tr_thread()).heard_to;
	perform pg_temp.base_assert(v ->> 'resumes' = 'conversation-1' and v -> 'resumesFrom' = '1', '6: the second round has the memory of the first: ' || (v -> 'resumesFrom')::text);
	perform pg_temp.bt_stopped(v_binding);
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_round()).ended_as = 'stopped' and not (pg_temp.tr_round()).counted and (pg_temp.tr_thread()).heard_to = v_heard and (pg_temp.tr_thread()).failed = 0 and (pg_temp.tr_thread()).not_begun = 0
		and (select says = 'Dana stopped the round before it began.' and not word from public.qorpera_thread_entries where thread_id = v_thread and kind = 'round_ended' order by seq desc limit 1),
		'6: stopped before it began, it is no round that broke off, and has heard nothing: ' || to_jsonb(pg_temp.tr_thread())::text);
	perform pg_temp.tr_dana(format('select public.qorpera_change_thread(%L, ''{"state":"at_work"}'')', v_thread));
	v_binding := pg_temp.tr_starts();
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.base_assert((pg_temp.tr_round()).number = 3 and (pg_temp.tr_round()).reason = 'words' and v ->> 'resumes' = 'conversation-1' and v -> 'resumesFrom' = '1' and v -> 'words' @> '[{"says":"Look at the button."}]',
		'6: and the third goes on from the first, with the words nobody has heard: ' || to_jsonb(pg_temp.tr_round())::text || (v -> 'words')::text);
end $$;
rollback to savepoint bt_began;

do $$
declare v_binding jsonb; v jsonb;
begin
	perform pg_temp.tr_two_wait();
	v_binding := pg_temp.tr_starts();
	perform pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.bt_stopped(v_binding);
	perform pg_temp.tr_yes(pg_temp.tr_hand_in('shop'));
	perform pg_temp.tr_merged('landed', '1', 'a');
	perform pg_temp.tr_dana(format('select public.qorpera_publish_surface(%L)', pg_temp.cis('shop')));
	perform pg_temp.tr_published('a');
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_round()).ended_as = 'stopped' and (pg_temp.tr_round()).moved = '{}', '6: nor did it move anything: ' || to_jsonb(pg_temp.tr_round())::text);
	perform pg_temp.tr_dana(format('select public.qorpera_change_thread(%L, ''{"state":"at_work"}'')', (pg_temp.tr_thread()).id));
	v_binding := pg_temp.tr_starts();
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.base_assert((pg_temp.tr_round()).reason = 'place' and v -> 'resumes' = 'null', '6: what was to begin afresh still does: ' || to_jsonb(pg_temp.tr_round())::text);
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((select ended_as = 'moved' and moved = '{live}' from public.qorpera_thread_rounds where number = 3), '6: and what went live meanwhile counts for the next: ' || (select to_jsonb(round)::text from public.qorpera_thread_rounds as round where number = 3));
end $$;
rollback to savepoint tr_ready;

do $$
declare v_binding jsonb; v_try integer; v_hand_in public.qorpera_thread_hand_ins; v_settled jsonb; v jsonb;
begin
	for v_try in 1 .. 25 loop
		update public.qorpera_threads set rests_until = null where rests_until is not null;
		v_binding := pg_temp.tr_starts();
		v := pg_temp.tr_calls(v_binding, 'qorpera_thread_hands_in', jsonb_build_object('p_hand_in', jsonb_build_object('key', 'k' || v_try, 'thing', 'shop', 'headSha', md5(v_try::text) || '00000000', 'title', 'Piece ' || v_try,
			'summary', 'What was done.', 'says', 'The website shows thing ' || v_try || '.', 'shownWhen', 'Open it and look.')));
		perform pg_temp.base_assert(v ? 'handInId', '7: piece ' || v_try || ' is handed in: ' || v::text);
		perform pg_temp.tr_over(v_binding);
		perform pg_temp.tr_tries((pg_temp.tr_hand_in('shop')).session_id, 'passed', 'I saw it.');
		perform pg_temp.tr_pass();
	end loop;
	v_hand_in := pg_temp.tr_hand_in('shop');
	perform pg_temp.base_assert(v_hand_in.state = 'waiting' and jsonb_array_length(v_hand_in.held) = 20 and v_hand_in.held #>> '{18,title}' = 'Piece 19' and v_hand_in.held #>> '{19,title}' = 'Piece 25 and 5 more: "Piece 20", "Piece 21", "Piece 22", "Piece 23", "Piece 24"' and v_hand_in.held #>> '{19,headSha}' = v_hand_in.head_sha,
		'7: it holds twenty, and the newest covers what came after and names it: ' || (v_hand_in.held -> -1)::text);
	perform pg_temp.tr_dana(format('select public.qorpera_refuse_hand_in(%L, %L, %L)', v_hand_in.id, jsonb_build_object(v_hand_in.change_id, v_hand_in.head_sha), array[v_hand_in.held #>> '{2,headSha}']));
	v := pg_temp.tr_claims();
	select thing.value #> '{settled,0}' into v_settled from jsonb_array_elements(v #> '{thread,things}') as thing(value) where thing.value ->> 'slug' = 'shop';
	perform pg_temp.base_assert(jsonb_array_length(v_settled -> 'parts') = 19 and v_settled -> 'back' = jsonb_build_array(md5('3') || '00000000') and v_settled #>> '{parts,18}' = v_settled ->> 'headSha',
		'7: and the next claim carries no more than the executor reads: ' || coalesce(v_settled::text, 'nothing'));
	perform pg_temp.tr_checks_out(v);
	v := pg_temp.tr_calls(pg_temp.tr_runs(), 'qorpera_thread_turn');
	perform pg_temp.base_assert(v -> 'words' -> -1 ->> 'says' like '%It held 25 things %"Piece 25 and 5 more: "Piece 20"%These may come back: "Piece 3" (git cherry-pick %', '7: with which the thread goes on: ' || (v -> 'words' -> -1)::text);
end $$;
rollback to savepoint tr_ready;

create function pg_temp.bt_never(p_number integer default 1) returns void language plpgsql as $$
begin
	update public.qorpera_threads set rests_until = clock_timestamp() - interval '1 second' where number = p_number and not_begun > 0;
	perform pg_temp.tr_over(pg_temp.tr_starts(p_number), 'The box did not start.', '{"conversationId":null,"saved":false,"began":false}', p_number);
	perform pg_temp.tr_pass();
end $$;
create function pg_temp.bt_taken_back() returns void language plpgsql as $$
begin
	perform pg_temp.tr_over(pg_temp.tr_starts());
	perform pg_temp.tr_pass();
	perform public.qorpera_thread_goes_back((pg_temp.tr_thread()).id, 'Three rounds moved nothing.', true, clock_timestamp());
	perform pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, ''What did you see?'')', (pg_temp.tr_thread()).id, extensions.gen_random_uuid()));
end $$;
savepoint bt_never;
do $$
declare v_try integer; v_now record; v_rest interval; v_told timestamptz;
begin
	perform pg_temp.bt_taken_back();
	for v_try in 1 .. 5 loop
		perform pg_temp.bt_never();
		v_rest := (pg_temp.tr_thread()).rests_until - (pg_temp.tr_thread()).trouble_at;
		perform pg_temp.base_assert((pg_temp.tr_round()).by_person and (pg_temp.tr_thread()).due is null and (pg_temp.tr_thread()).state = 'back' and (pg_temp.tr_thread()).not_begun = v_try
			and v_rest = (array['10 minutes', '30 minutes', '2 hours', '6 hours', '6 hours']::interval[])[v_try], '8: try ' || v_try || ' that never began is followed by a longer rest: ' || v_rest || to_jsonb(pg_temp.tr_thread())::text);
		perform pg_temp.base_assert(((pg_temp.tr_thread()).fault_told_at is not null) = (v_try >= 3) and (v_try < 4 or (pg_temp.tr_thread()).fault_told_at = v_told), '8: the third in a row is told to the operator, and that day no more');
		v_told := (pg_temp.tr_thread()).fault_told_at;
	end loop;
	select * into v_now from public.qorpera_thread_now(pg_temp.tr_thread());
	perform pg_temp.base_assert(v_now.now = 'stopped' and v_now.why ~ '^Could not start since ([0-9]+ [A-Z][a-z]+ )?[0-9:]+ UTC: The box did not start[.] Tries again at ([0-9]+ [A-Z][a-z]+ )?[0-9:]+ UTC[.]$', '8: and the page says so, though the thread was taken back: ' || v_now.now || ' ' || v_now.why);
	update public.qorpera_threads set fault_told_at = fault_told_at - interval '1 day';
	perform pg_temp.bt_never();
	perform pg_temp.base_assert((pg_temp.tr_thread()).fault_told_at > v_told, '8: the next day it is told again');
end $$;
savepoint bt_hours;
do $$
begin
	perform pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, ''Hello?'')', (pg_temp.tr_thread()).id, extensions.gen_random_uuid()));
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_thread()).due = 'words' and (pg_temp.tr_thread()).not_begun = 0, '8: a new word is tried at once, and begins the count again: ' || to_jsonb(pg_temp.tr_thread())::text);
end $$;
rollback to savepoint bt_hours;
do $$
begin
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_thread()).due is null, '8: the same login changes nothing');
	perform pg_temp.cis_member(pg_temp.cis_dana(), format('select to_jsonb(public.qorpera_sign_out_claude_login(%L))', (pg_temp.tr_thread()).not_begun_login));
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_thread()).not_begun = 0 and (pg_temp.tr_thread()).rests_until is null, '8: one that was taken away does: ' || to_jsonb(pg_temp.tr_thread())::text);
end $$;
rollback to savepoint bt_hours;
do $$
declare v_binding jsonb;
begin
	update public.qorpera_threads set rests_until = clock_timestamp() - interval '1 second';
	v_binding := pg_temp.tr_starts();
	perform pg_temp.base_assert(pg_temp.tr_calls(v_binding, 'qorpera_thread_turn') -> 'words' @> '[{"says":"What did you see?"}]', '8: the word is not lost');
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_thread()).not_begun = 0 and (pg_temp.tr_thread()).fault_told_at is null and (pg_temp.tr_thread()).due is null and (public.qorpera_thread_now(pg_temp.tr_thread())).now = 'back', '8: and a round that began ends it: ' || to_jsonb(pg_temp.tr_thread())::text);
end $$;
rollback to savepoint bt_never;

do $$
declare v_logins uuid[]; v_paid uuid;
begin
	perform pg_temp.cis_keep('two', pg_temp.cis_sign_in(pg_temp.cis_dana(), 'dana-two@example.test')::text);
	perform pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_set_plan_share(%L, %L, 100)', pg_temp.clp_company(), pg_temp.cis('two')));
	update public.qorpera_fill_places_companies set all_plans = true;
	insert into public.qorpera_plan_rooms(share_id, hour, places, target, why, resets_at, reckoned_at) select id, date_trunc('hour', clock_timestamp()), 2, 2, 'ready', clock_timestamp() + interval '2 days', clock_timestamp()
	from public.qorpera_plan_shares where login_id = pg_temp.cis('two')::uuid
	on conflict (share_id, hour) do update set places = excluded.places, target = excluded.target, why = excluded.why, resets_at = excluded.resets_at;
	perform pg_temp.tr_pass();
	select logins into v_logins from public.qorpera_filled_company(pg_temp.clp_company(), clock_timestamp());
	perform pg_temp.base_assert(cardinality(v_logins) = 2, '8: two plans pay: ' || v_logins::text);
	perform pg_temp.bt_taken_back();
	perform pg_temp.bt_never();
	v_paid := (pg_temp.tr_thread()).not_begun_login;
	perform pg_temp.base_assert(v_paid = any (v_logins), '8: the login it failed on is noted: ' || coalesce(v_paid::text, 'none'));
	update public.qorpera_plan_rooms set hour = hour - interval '7 hours' where share_id in (select id from public.qorpera_plan_shares where login_id = v_paid);
	select logins into v_logins from public.qorpera_filled_company(pg_temp.clp_company(), clock_timestamp());
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert(not v_paid = any (v_logins) and cardinality(v_logins) = 1 and (pg_temp.tr_thread()).not_begun = 1 and (pg_temp.tr_thread()).due is null,
		'8: a plan that drops out for a while begins no new count: ' || v_logins::text || to_jsonb(pg_temp.tr_thread())::text);
	perform pg_temp.cis_keep('three', pg_temp.cis_sign_in(pg_temp.cis_dana(), 'dana-three@example.test')::text);
	set local session_replication_role = replica;
	update public.qorpera_claude_logins set created_at = clock_timestamp() where id = pg_temp.cis('three')::uuid;
	set local session_replication_role = origin;
	perform pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_set_plan_share(%L, %L, 100)', pg_temp.clp_company(), pg_temp.cis('three')));
	insert into public.qorpera_plan_rooms(share_id, hour, places, target, why, resets_at, reckoned_at) select id, date_trunc('hour', clock_timestamp()), 2, 2, 'ready', clock_timestamp() + interval '3 days', clock_timestamp()
	from public.qorpera_plan_shares where login_id = pg_temp.cis('three')::uuid
	on conflict (share_id, hour) do update set places = excluded.places, target = excluded.target, why = excluded.why, resets_at = excluded.resets_at;
	perform pg_temp.tr_pass();
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_thread()).due = 'words', '8: one that somebody signed in since does: ' || to_jsonb(pg_temp.tr_thread())::text);
end $$;
rollback to savepoint bt_never;

do $$
declare v_other jsonb;
begin
	perform public.qorpera_thread_begins(pg_temp.clp_company(), pg_temp.cis_dana(), 'Dana', 'People nearby find us by themselves.', 'Being found', null);
	v_other := pg_temp.tr_starts(2);
	perform pg_temp.bt_taken_back();
	perform pg_temp.tr_places(1);
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_thread(1)).due = 'words', '8: the first try for a word waits for no place');
	perform pg_temp.bt_never(1);
	update public.qorpera_threads set rests_until = clock_timestamp() - interval '1 second' where number = 1;
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_thread(1)).due is null and (public.qorpera_thread_now(pg_temp.tr_thread(1))).why like '%Tries again as soon as there is a place.', '8: the next ones do: ' || (public.qorpera_thread_now(pg_temp.tr_thread(1))).why);
	perform pg_temp.tr_over(v_other, 'Done.', '{}', 2);
	update public.qorpera_threads set rests_until = clock_timestamp() + interval '1 hour' where number = 2;
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_thread(1)).due = 'words' and (pg_temp.tr_thread(1)).due_by_person, '8: and get it: ' || to_jsonb(pg_temp.tr_thread(1))::text);
end $$;
rollback to savepoint tr_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts();
begin
	perform pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.tr_hands(v_binding, 'shop', '2', 'The website shows one thing.');
	perform pg_temp.tr_calls(v_binding, 'qorpera_thread_leaves', '{"p_heard_to":0,"p_leaves":{"conversationId":null,"resumed":false,"left":"It never began.","sign":null,"called":null,"calledWhy":null,"stopped":false,"saved":false,"began":false}}');
	update public.qorpera_threads set fault_told_at = clock_timestamp();
	perform pg_temp.tr_breaks(v_binding);
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_thread()).fault_told_at is null and (pg_temp.tr_round()).began and (pg_temp.tr_round()).ended_as = 'failed' and (pg_temp.tr_thread()).failed = 1 and (pg_temp.tr_thread()).not_begun = 0,
		'9: a round that handed something in had begun, whatever it says: ' || to_jsonb(pg_temp.tr_round())::text);
end $$;
rollback to savepoint tr_ready;

rollback;
