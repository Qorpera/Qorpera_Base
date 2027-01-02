-- @fixture 1572_what_could_go_live_by_itself.test.sql until "savepoint bi_ready;"
create function pg_temp.hu_marks() returns text language sql as $$ select coalesce((select string_agg(key, ' ' order by key) from jsonb_object_keys((pg_temp.tr_thread()).heard_outside) as key), 'nothing') $$;
create function pg_temp.hu_says() returns text language sql as $$
	select concat_ws(' ', pg_temp.hu_marks(), case when public.qorpera_threads_heard_unknown(pg_temp.clp_company()) then 'unknown' end, case when public.qorpera_others_at_work(pg_temp.clp_company()) then 'others' end,
		case when public.qorpera_outside_words_in_folder(pg_temp.clp_company()) then 'folder' end)
$$;
create function pg_temp.hu_round(p_more jsonb) returns void language plpgsql as $$
declare v_binding jsonb := pg_temp.tr_starts();
begin
	perform pg_temp.tr_calls(v_binding, 'qorpera_thread_turn'); perform pg_temp.tr_over(v_binding, 'Done.', p_more); perform pg_temp.tr_pass();
end $$;
create function pg_temp.hu_wake(p_change jsonb) returns uuid language plpgsql as $$
declare v_id uuid := extensions.gen_random_uuid();
begin
	set local session_replication_role = replica;
	insert into public.qorpera_wake_occurrences select (jsonb_populate_record(wake, jsonb_build_object('id', v_id, 'occurrence_key', v_id, 'run_id', extensions.gen_random_uuid(), 'source_kind', 'schedule', 'source_id', extensions.gen_random_uuid(), 'status', 'completed', 'created_at', clock_timestamp(), 'finished_at', clock_timestamp(), 'routine_id', null) || p_change)).*
	from public.qorpera_wake_occurrences as wake where wake.profile_id = pg_temp.clp_company() and wake.run_id is not null order by wake.created_at, wake.id limit 1;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(exists (select 1 from public.qorpera_wake_occurrences where id = v_id), 'the run is there');
	return v_id;
end $$;
select pg_temp.po_is('0: nothing is known against it at the start', pg_temp.hu_says(), 'nothing');
savepoint hu_ready;

do $$
declare v_case record;
begin
	for v_case in select * from (values (1, '{"heard":[]}', 'nothing'), (2, '{"heard":["web","entries"]}', 'entries web'), (3, '{"heard":["letters","letters"]}', 'letters'), (4, '{}', 'nothing unknown'), (5, '{"heard":null}', 'nothing unknown'),
		(6, '{"heard":"web"}', 'nothing unknown'), (7, '{"heard":["web","a smell"]}', 'web unknown'), (8, '{"heard":[null]}', 'nothing unknown'), (9, '{"heard":{"web":true}}', 'nothing unknown')) as one(place, leaves, ought) order by place loop
		begin
			perform pg_temp.hu_round(v_case.leaves::jsonb);
			perform pg_temp.po_is('1: a round that leaves with ' || v_case.leaves, pg_temp.hu_says(), v_case.ought);
			raise exception 'undone' using errcode = 'HU000';
		exception when sqlstate 'HU000' then null; end;
	end loop;
end $$;
rollback to savepoint hu_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts();
begin
	update public.qorpera_thread_rounds set ended_at = clock_timestamp(), ended_as = 'failed' where id = (select max(id) from public.qorpera_thread_rounds);
	perform pg_temp.po_is('2: a round that broke off before it read its turn has read nothing', pg_temp.hu_says(), 'nothing');
	update public.qorpera_thread_rounds set asked_at = clock_timestamp() where id = (select max(id) from public.qorpera_thread_rounds);
	perform pg_temp.po_is('2: one that broke off later says nothing, and counts', pg_temp.hu_says(), 'nothing unknown');
	update public.qorpera_by_itself_companies set named_at = clock_timestamp();
	perform pg_temp.po_is('2: what was before the company was named, whoever named it has seen', pg_temp.hu_says(), 'nothing');
	update public.qorpera_thread_rounds set ended_at = null, ended_as = null where id = (select max(id) from public.qorpera_thread_rounds);
	perform pg_temp.po_is('2: one that is at work has not said yet what it read', pg_temp.hu_says(), 'nothing unknown');
	update public.qorpera_thread_rounds set leaves = '{"heard":[]}' where id = (select max(id) from public.qorpera_thread_rounds);
	perform pg_temp.po_is('2: also when it is about to end', pg_temp.hu_says(), 'nothing unknown');
	update public.qorpera_thread_rounds set ended_at = clock_timestamp(), ended_as = 'nothing' where id = (select max(id) from public.qorpera_thread_rounds);
	perform pg_temp.po_is('2: and then it has', pg_temp.hu_says(), 'nothing');
end $$;
rollback to savepoint hu_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts();
begin
	perform pg_temp.tr_calls(v_binding, 'qorpera_thread_turn'); perform pg_temp.tr_over(v_binding, 'Done.', '{"heard":["web"],"began":false}');
	perform pg_temp.po_is('3: one that did not begin says it too', pg_temp.hu_marks(), 'web');
end $$;
rollback to savepoint hu_ready;

do $$
declare v_case record; v_stranger uuid; v_round uuid; v_session uuid := extensions.gen_random_uuid();
begin
	select session.worker_id into v_stranger from public.qorpera_surface_sessions as session where session.tries_session_id is not null and session.worker_id is not null limit 1;
	if v_stranger is null then
		v_stranger := extensions.gen_random_uuid();
		set local session_replication_role = replica;
		insert into public.qorpera_surface_sessions select (jsonb_populate_record(session, jsonb_build_object('id', extensions.gen_random_uuid(), 'worker_id', v_stranger, 'tries_session_id', session.id, 'thread_id', null))).* from public.qorpera_surface_sessions as session where session.profile_id = pg_temp.clp_company() limit 1;
		set local session_replication_role = origin;
	end if;
	perform pg_temp.base_assert(exists (select 1 from public.qorpera_surface_sessions where worker_id = v_stranger and tries_session_id is not null), 'there is a stranger');
	set local session_replication_role = replica;
	insert into public.qorpera_surface_sessions select (jsonb_populate_record(session, jsonb_build_object('id', extensions.gen_random_uuid(), 'worker_id', v_session, 'tries_session_id', null, 'thread_id', null))).* from public.qorpera_surface_sessions as session where session.profile_id = pg_temp.clp_company() limit 1;
	set local session_replication_role = origin;
	perform pg_temp.hu_round('{"heard":[]}');
	v_round := (select worker_id from public.qorpera_thread_rounds limit 1);
	for v_case in select * from (values (1, 'an agent that is no thread', '{}'::jsonb, 'nothing others'), (2, 'one that is still at work', '{"finished_at":null,"status":"materialized"}', 'nothing others'), (3, 'one that waits for its turn', '{"run_id":null,"finished_at":null,"status":"queued"}', 'nothing'),
		(4, 'one from before the company was named', jsonb_build_object('finished_at', clock_timestamp() - interval '400 days'), 'nothing'), (5, 'a coding session', jsonb_build_object('source_kind', 'worker-dispatch', 'source_id', v_session), 'nothing others'),
		(6, 'a stranger who tries a hand-in', jsonb_build_object('source_kind', 'worker-dispatch', 'source_id', v_stranger), 'nothing'), (7, 'a thread', jsonb_build_object('source_kind', 'worker-dispatch', 'source_id', v_round), 'nothing'),
		(8, 'an agent of another company', jsonb_build_object('profile_id', extensions.gen_random_uuid()), 'nothing')) as one(place, who, change, ought) order by place loop
		begin
			perform pg_temp.hu_wake(v_case.change); perform pg_temp.po_is('4: at work is ' || v_case.who, pg_temp.hu_says(), v_case.ought);
			raise exception 'undone' using errcode = 'HU000';
		exception when sqlstate 'HU000' then null; end;
	end loop;
	set local session_replication_role = replica; update public.qorpera_threads set worker_id = null; set local session_replication_role = origin;
	perform pg_temp.hu_wake(jsonb_build_object('source_kind', 'worker-dispatch', 'source_id', v_round));
	perform pg_temp.po_is('4: also a thread that has another machine by now', pg_temp.hu_says(), 'nothing');
end $$;
rollback to savepoint hu_ready;

do $$
declare v_id uuid := (pg_temp.tr_thread()).id; v_case record;
begin
	for v_case in select * from (values (1, 'member', 'nothing'), (2, 'thread', 'nothing'), (3, 'platform', 'nothing'), (4, 'agent', 'agents')) as one(place, who, ought) order by place loop
		begin
			perform public.qorpera_thread_adds(v_id, jsonb_build_object('kind', case v_case.who when 'agent' then 'told' else 'said' end, 'from_kind', v_case.who, 'from_name', 'Somebody', 'from_thread_id', case v_case.who when 'thread' then v_id end, 'from_user_id', case v_case.who when 'member' then pg_temp.cis_dana() end, 'says', 'Kim wrote: open on Sunday.'));
			perform pg_temp.po_is('4: told something by: ' || v_case.who, pg_temp.hu_says(), v_case.ought);
			raise exception 'undone' using errcode = 'HU000';
		exception when sqlstate 'HU000' then null; end;
	end loop;
end $$;
rollback to savepoint hu_ready;

do $$
declare v_case record; v_environment uuid := (select environment_id from public.qorpera_company_cofounders where profile_id = pg_temp.clp_company());
begin
	for v_case in select * from (values (1, 'digital-post/2027/a.pdf', 'digital-post/2027', 'nothing folder'), (2, 'bank/summary.json', null, 'nothing folder'), (3, 'hooks/a.json', null, 'nothing folder'), (4, 'Bank/summary.json', null, 'nothing folder'), (5, 'sales/bank/a.json', 'sales/bank', 'nothing'), (6, 'banking.md', null, 'nothing')) as one(place, path, folder, ought) order by place loop
		begin
			set local session_replication_role = replica;
			insert into public.qorpera_folder_entries(environment_id, path, kind, version, commit_id, manifest_sha256, file_sha256, bytes, media_type, executable) values (v_environment, v_case.path, 'file', extensions.gen_random_uuid(), extensions.gen_random_uuid(), repeat('1', 64), repeat('2', 64), 1, 'text/plain', false);
			if v_case.folder is not null then insert into public.qorpera_folder_entries(environment_id, path, kind, version, commit_id) values (v_environment, v_case.folder, 'folder', extensions.gen_random_uuid(), extensions.gen_random_uuid()); end if;
			set local session_replication_role = origin;
			perform pg_temp.po_is('4: in the folder lies ' || v_case.path, pg_temp.hu_says(), v_case.ought);
			raise exception 'undone' using errcode = 'HU000';
		exception when sqlstate 'HU000' then null; end;
	end loop;
end $$;
rollback to savepoint hu_ready;

do $$
declare v public.qorpera_by_itself_verdicts;
begin
	perform pg_temp.bi_waits('3'); v := pg_temp.bi_judged();
	perform pg_temp.po_is('5: with nothing unknown neither holds it', (v.held && array['heard_outside', 'heard_unknown', 'others_at_work', 'outside_in_folder'])::text || ' ' || v.goes, 'false true');
	perform pg_temp.bi_noon(); perform pg_temp.bi_set(pg_temp.cis_dana(), true), pg_temp.bi_set(pg_temp.cis_dana(), true, true);
	create or replace function public.qorpera_by_itself_is_real() returns boolean language sql immutable set search_path = '' as 'select true';
	create or replace function public.qorpera_network_list_held(p_profile_id uuid) returns boolean language sql stable security definer set search_path = '' as 'select true';
	perform pg_temp.po_is('5: and with everything else in place nothing does', pg_temp.bi_list(public.qorpera_by_itself_holds(v, clock_timestamp())), 'nothing');
	perform pg_temp.hu_wake('{}');
	perform pg_temp.po_is('6: another agent at work holds it', pg_temp.bi_list(public.qorpera_by_itself_holds(v, clock_timestamp())), 'others_at_work');
	update public.qorpera_thread_rounds set leaves = leaves - 'heard', asked_at = clock_timestamp(), ended_at = clock_timestamp(), ended_as = coalesce(ended_as, 'nothing');
	perform pg_temp.po_is('6: and so does a round nobody can answer for', pg_temp.bi_list(public.qorpera_by_itself_holds(v, clock_timestamp())), 'heard_unknown others_at_work');
	set local session_replication_role = replica;
	insert into public.qorpera_folder_entries(environment_id, path, kind, version, commit_id) select environment_id, 'bank/2027', 'folder', extensions.gen_random_uuid(), extensions.gen_random_uuid() from public.qorpera_company_cofounders where profile_id = pg_temp.clp_company();
	set local session_replication_role = origin;
	perform pg_temp.po_is('6: and so do words from outside that lie in the folder', pg_temp.bi_list(public.qorpera_by_itself_holds(v, clock_timestamp())), 'heard_unknown others_at_work outside_in_folder');
	perform pg_temp.po_is('6: while it only watches, all are written down and change nothing of what it says', public.qorpera_by_itself_out(jsonb_populate_record(v, '{"held":["heard_outside","heard_unknown","others_at_work","outside_in_folder"]}'))::text, 'true');
end $$;
rollback to savepoint hu_ready;

create function pg_temp.hu_record() returns text language sql as $$
	select coalesce(only_held_by, 'none alone') || ' ' || held_by::text from public.qorpera_by_itself_compared(pg_temp.clp_company()) where head_sha = (pg_temp.bi_verdict()).head_sha
$$;
savepoint hu_record;
do $$
begin
	perform pg_temp.bi_noon(); perform pg_temp.bi_waits('3'); perform pg_temp.bi_judged();
	perform pg_temp.po_is('8: what is merely not switched on is no reason', pg_temp.hu_record(), 'none alone {}');
end $$;
rollback to savepoint hu_record;
do $$
declare v_other uuid;
begin
	v_other := public.qorpera_thread_begins(pg_temp.clp_company(), pg_temp.cis_dana(), 'Dana', 'People nearby find us by themselves.', 'Found nearby', null);
	update public.qorpera_threads set heard_outside = jsonb_build_object('web', public.qorpera_thread_time(clock_timestamp() - interval '3 days 2 hours')) where id = v_other;
	perform pg_temp.bi_noon(); perform pg_temp.bi_waits('3'); perform pg_temp.bi_judged();
	perform pg_temp.po_is('8: one search by another thread three days ago was the only one', regexp_replace(pg_temp.hu_record(), '"since": "[0-9TZ:.-]+"', '"since": "then"'), 'heard_outside {"heard_outside": [{"own": false, "what": "web", "since": "then", "thread": 2, "daysAgo": 3}]}');
end $$;
rollback to savepoint hu_record;
do $$
declare v_binding jsonb;
begin
	update public.qorpera_threads set heard_outside = jsonb_build_object('letters', public.qorpera_thread_time(clock_timestamp() - interval '5 hours'), 'web', public.qorpera_thread_time(clock_timestamp() - interval '30 hours'));
	perform pg_temp.hu_wake('{}'), pg_temp.hu_wake('{}');
	perform pg_temp.bi_noon(); perform pg_temp.bi_waits('3'); perform pg_temp.bi_judged();
	perform pg_temp.po_is('8: with two reasons none was the only one, the oldest mark first, and each says who', regexp_replace(regexp_replace(pg_temp.hu_record(), '"(since|last)": "[0-9TZ:.-]+"', '"\1": "then"', 'g'), '"agent": "[^"]+"', '"agent": "one"'),
		'none alone {"heard_outside": [{"own": true, "what": "web", "since": "then", "thread": 1, "daysAgo": 1}, {"own": true, "what": "letters", "since": "then", "thread": 1, "daysAgo": 0}], "others_at_work": [{"for": "schedule", "last": "then", "runs": 2, "agent": "one"}]}');
end $$;
rollback to savepoint hu_record;
do $$
begin
	perform pg_temp.bi_noon(); perform pg_temp.bi_waits('3');
	update public.qorpera_thread_rounds set leaves = coalesce(leaves, '{}') - 'heard', asked_at = clock_timestamp(), ended_at = clock_timestamp(), ended_as = coalesce(ended_as, 'nothing');
	set local session_replication_role = replica;
	insert into public.qorpera_folder_entries(environment_id, path, kind, version, commit_id) select environment_id, one.path, 'folder', extensions.gen_random_uuid(), extensions.gen_random_uuid() from public.qorpera_company_cofounders cross join unnest(array['bank/2027', 'hooks/a', 'sales/b']) as one(path) where profile_id = pg_temp.clp_company();
	set local session_replication_role = origin;
	perform pg_temp.bi_judged();
	perform pg_temp.po_is('8: the rounds nobody can answer for, and the places in the folder', regexp_replace(regexp_replace(pg_temp.hu_record(), '"(newest|last)": "[0-9TZ:.-]+"', '"\1": "then"', 'g'), '"ended": [1-9]\d*', '"ended": some'),
		'none alone {"heard_unknown": {"last": "then", "ended": some, "atWork": 0, "threads": [1]}, "outside_in_folder": [{"place": "bank", "newest": "then"}, {"place": "hooks", "newest": "then"}]}');
end $$;
rollback to savepoint hu_record;
do $$
declare v_other uuid; v_round public.qorpera_thread_rounds;
begin
	v_other := public.qorpera_thread_begins(pg_temp.clp_company(), pg_temp.cis_dana(), 'Dana', 'People nearby find us by themselves.', 'Found nearby', null);
	perform pg_temp.bi_noon(); perform pg_temp.bi_waits('3');
	select round.* into v_round from public.qorpera_thread_rounds as round order by round.id desc limit 1;
	set local session_replication_role = replica;
	insert into public.qorpera_thread_rounds(thread_id, number, worker_id, turn, reason, asked_at, started_at) values (v_other, 1, v_round.worker_id, v_round.turn, 'place', clock_timestamp(), clock_timestamp());
	set local session_replication_role = origin;
	perform pg_temp.bi_judged();
	perform pg_temp.po_is('8: another thread that is at work meanwhile', pg_temp.hu_record(), 'heard_unknown {"heard_unknown": {"ended": 0, "atWork": 1, "threads": [2]}}');
end $$;
rollback to savepoint hu_record;
do $$
begin
	perform pg_temp.bi_noon(); perform pg_temp.hu_wake('{}'); perform pg_temp.bi_waits('3'); perform pg_temp.bi_judged(array['a_price']);
	perform pg_temp.po_is('8: what would not have gone anyway was held by nothing alone', split_part(pg_temp.hu_record(), ' {', 1), 'none alone');
end $$;
rollback to savepoint hu_ready;

do $$
declare v_role text; v_call text;
begin
	foreach v_role in array array['anon', 'authenticated', 'service_role'] loop
		foreach v_call in array array['public.qorpera_heard_outside_kinds(jsonb)', 'public.qorpera_threads_heard_unknown(uuid)', 'public.qorpera_others_at_work(uuid)', 'public.qorpera_outside_words_in_folder(uuid)', 'public.qorpera_others_wakes(uuid)', 'public.qorpera_thread_rounds_unsaid(uuid)', 'public.qorpera_by_itself_held_by(uuid, uuid, text[], timestamptz)', 'public.qorpera_by_itself_compared(uuid)'] loop
			perform pg_temp.base_assert(not has_function_privilege(v_role, v_call, 'execute'), '7: nobody asks it from outside: ' || v_role || ' ' || v_call); end loop; end loop;
end $$;
rollback;
