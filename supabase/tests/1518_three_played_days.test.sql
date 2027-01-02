-- @fixture 1516_agent_threads.test.sql until "savepoint tr_ready;"
select set_config('qorpera_test.played', clock_timestamp()::text, true) \g /dev/null
create function pg_temp.played() returns timestamptz language sql stable as $$
	select current_setting('qorpera_test.played')::timestamptz
$$;
create function pg_temp.play(p_at timestamptz) returns void language sql as $$
	select set_config('qorpera_test.played', p_at::text, true)::text::void
$$;
set constraints all immediate;
do $$
declare v record; v_clock constant text := '\m(pg_catalog\.)?(clock_timestamp|statement_timestamp|now|transaction_timestamp)\s*\(\s*\)';
begin
	for v in select p.oid, pg_get_functiondef(p.oid) as definition from pg_catalog.pg_proc as p
		join pg_catalog.pg_language as language on language.oid = p.prolang
		where p.pronamespace in ('public'::regnamespace, pg_my_temp_schema()) and p.prokind = 'f' and language.lanname in ('sql', 'plpgsql')
			and p.prosrc ~* v_clock loop
		execute regexp_replace(v.definition, v_clock, 'pg_temp.played()', 'gi');
	end loop;
	for v in select class.oid::regclass as name, string_agg(format('alter column %I set default %s', attribute.attname,
			regexp_replace(pg_get_expr(held.adbin, held.adrelid), v_clock, 'pg_temp.played()', 'gi')), ', ') as changes
		from pg_catalog.pg_attrdef as held join pg_catalog.pg_class as class on class.oid = held.adrelid
		join pg_catalog.pg_attribute as attribute on attribute.attrelid = held.adrelid and attribute.attnum = held.adnum
		where class.relnamespace = 'public'::regnamespace and class.relkind = 'r'
			and pg_get_expr(held.adbin, held.adrelid) ~* v_clock
			and class.relname ~ '^qorpera_(thread|threads|code|surface|wake|execution|runner|coding|runtime_worker|plan|fill|cloud_routine|folder|native|claude|provider|to_prove|member)'
		group by class.oid loop
		execute format('alter table %s %s', v.name, v.changes);
	end loop;
end $$;
set constraints all deferred;

select set_config('qorpera_test.places', '1', true) \g /dev/null
create temporary table pd_going(worker uuid primary key, thread integer, session uuid, binding jsonb, lease uuid, began_at timestamptz, ends_at timestamptz);
create temporary table pd_strangers(worker uuid primary key, session uuid, lease uuid);
create temporary table pd_mains(surface uuid primary key, sha text);
create temporary table pd_log(id bigserial, at timestamptz, what text, says text);
create temporary table pd_seen(at timestamptz, thread integer, now text, why text, state text, used integer, free integer, stranger text);
create temporary table pd_days(starts timestamptz);

create function pg_temp.pd_says(p_what text, p_says text default null) returns void language sql as $$
	insert into pg_temp.pd_log(at, what, says) values (pg_temp.played(), p_what, p_says)
$$;
create function pg_temp.pd_at(p_day integer, p_time interval) returns timestamptz language sql as $$
	select starts + (p_day - 1) * interval '1 day' + p_time from pg_temp.pd_days
$$;
create function pg_temp.pd_sha(p_text text) returns text language sql as $$
	select encode(extensions.digest(p_text, 'sha1'), 'hex')
$$;
create function pg_temp.pd_tick() returns void language plpgsql as $$
declare v_at constant timestamptz := pg_temp.played(); v_why text := 'ready'; v_places integer := current_setting('qorpera_test.places')::integer;
begin
	if v_at >= pg_temp.pd_at(2, '10:00') and v_at < pg_temp.pd_at(2, '16:00') then v_why := 'plan_used'; v_places := 0;
	elsif v_at >= pg_temp.pd_at(3, '11:00') and v_at < pg_temp.pd_at(3, '13:00') then v_why := 'share_used'; v_places := 0; end if;
	delete from public.qorpera_plan_rooms;
	insert into public.qorpera_plan_rooms(share_id, hour, places, target, why, resets_at, reckoned_at)
	select id, date_trunc('hour', v_at), v_places, 3, v_why, v_at + interval '3 days', v_at from public.qorpera_plan_shares where login_id = pg_temp.cis('login')::uuid;
	update public.qorpera_runner_jobs set lease_expires_at = v_at + interval '1 hour' where status = 'leased';
	update public.qorpera_native_provider_connection_leases set expires_at = v_at + interval '1 hour' where released_at is null;
	update public.qorpera_runner_assignments set expires_at = v_at + interval '1 hour' where finished_at is null;
	update public.qorpera_runners set session_expires_at = v_at + interval '1 hour', last_seen_at = v_at where revoked_at is null;
	update public.qorpera_coding_sessions set lease_until = v_at + interval '1 hour' where phase in ('preparing', 'running', 'publishing');
	update public.qorpera_surface_sessions set lease_expires_at = v_at + interval '1 hour' where state = 'running';
end $$;

create function pg_temp.pd_hands(p_thread integer, p_binding jsonb, p_thing text, p_says text) returns void language plpgsql as $$
declare v jsonb := pg_temp.tr_calls(p_binding, 'qorpera_thread_hands_in', jsonb_build_object('p_hand_in', jsonb_build_object('key', left(pg_temp.pd_sha(p_says), 20), 'thing', p_thing,
	'headSha', pg_temp.pd_sha(p_says), 'title', left(p_says, 60), 'summary', 'What was done.', 'says', p_says, 'shownWhen', 'Open it and look.')));
begin
	perform pg_temp.pd_says('hands in ' || p_thread, coalesce(v ->> 'error', v ->> 'refused', 'ok') || ': ' || p_says);
end $$;
create function pg_temp.pd_acts(p_thread integer, p_binding jsonb) returns jsonb language plpgsql as $$
declare v_number constant integer := (pg_temp.tr_round(p_thread)).number; v_goal constant text := (pg_temp.tr_thread(p_thread)).goal; v jsonb; v_back record;
begin
	v := pg_temp.tr_calls(p_binding, 'qorpera_thread_turn');
	perform pg_temp.base_assert(v ->> 'error' is null, 'the turn is told what there is: ' || v::text);
	for v_back in select surface.slug, hand_in.says from public.qorpera_thread_hand_ins as hand_in join public.qorpera_surfaces as surface on surface.id = hand_in.surface_id
		where hand_in.thread_id = (pg_temp.tr_thread(p_thread)).id and hand_in.state = 'sent_back' loop
		perform pg_temp.pd_hands(p_thread, p_binding, v_back.slug, v_back.says || ' Mended in round ' || v_number || '.');
		return '{"left":"It is mended."}';
	end loop;
	if v_goal like '%still%' then return '{"left":"I looked, and found nothing to do."}'; end if;
	case v_number % 5
		when 4 then
			v := pg_temp.tr_calls(p_binding, 'qorpera_thread_asks', jsonb_build_object('p_key', 'ask' || v_number, 'p_question', '{"text":"May one book on a Sunday?","options":["Yes","No"]}'::jsonb));
			perform pg_temp.pd_says('asks ' || p_thread, coalesce(v ->> 'error', v ->> 'refused', 'ok'));
			return '{"left":"I asked."}';
		when 2 then
			perform pg_temp.pd_hands(p_thread, p_binding, 'portal', format('A visitor can do thing %s of thread %s in the app.', v_number, p_thread));
			perform pg_temp.pd_hands(p_thread, p_binding, 'shop', format('A visitor can do thing %s of thread %s on the website.', v_number, p_thread));
		when 3 then
			v := pg_temp.tr_calls(p_binding, 'qorpera_thread_found_false', jsonb_build_object('p_found', jsonb_build_object('key', 'f' || v_number, 'says', format('People know fact %s of thread %s.', v_number, p_thread),
				'part', 'know', 'saw', 'Two of twenty knew.', 'repeat', 'Ask somebody.')));
			perform pg_temp.pd_says('finds ' || p_thread, coalesce(v ->> 'error', v ->> 'refused', 'ok'));
		else perform pg_temp.pd_hands(p_thread, p_binding, case when v_number % 2 = 0 then 'shop' else 'portal' end, format('A visitor can do thing %s of thread %s.', v_number, p_thread));
	end case;
	return '{"left":"Done."}';
end $$;
create function pg_temp.pd_ends(p_going pg_temp.pd_going) returns void language plpgsql as $$
declare v_more jsonb; v_item jsonb; v jsonb; v_status text; v_cut constant boolean := pg_temp.played() >= pg_temp.pd_at(2, '10:00') and pg_temp.played() < pg_temp.pd_at(2, '16:00');
begin
	delete from pg_temp.pd_going where worker = p_going.worker;
	if v_cut then
		perform pg_temp.cis_service(format('select public.qorpera_record_provider_usage_signal(%L, ''usage_limit'', %L)', p_going.binding, pg_temp.pd_at(2, '16:00')));
		perform pg_temp.cis_service(format('select to_jsonb(public.qorpera_complete_coding_turn(p_worker_id => %L, p_lease_token => (select lease_token from pg_temp.pd_lease(%L)), p_outcome => ''failed'', p_summary => ''The Claude plan reached its limit.''))',
			p_going.worker, p_going.worker));
		perform pg_temp.c4_end_job((p_going.binding ->> 'runId')::uuid, 'failed');
		perform pg_temp.pd_says('cut', coalesce('thread ' || p_going.thread, 'a stranger'));
	elsif p_going.thread is null then
		v_status := case when (select count(*) from pg_temp.pd_log where what = 'tried') % 4 = 3 then 'failed' else 'passed' end;
		perform pg_temp.cis_service(format('select public.qorpera_native_surface_report_progress(%L, %L, %L, null, null, %L)', pg_temp.clp_company(), p_going.session, p_going.lease,
			jsonb_build_object('status', v_status, 'summary', case v_status when 'passed' then 'I did it.' else 'The button does nothing.' end)));
		perform pg_temp.cis_done(p_going.binding || jsonb_build_object('worker', p_going.worker), '1');
		perform pg_temp.pd_says('tried', v_status);
	else
		v_more := pg_temp.pd_acts(p_going.thread, p_going.binding);
		v := pg_temp.tr_calls(p_going.binding, 'qorpera_thread_leaves', jsonb_build_object('p_heard_to', (pg_temp.tr_thread(p_going.thread)).last_seq,
			'p_leaves', jsonb_build_object('conversationId', 'conversation-' || p_going.thread, 'resumed', false, 'sign', null, 'called', null, 'calledWhy', null, 'stopped', false) || v_more));
		perform pg_temp.base_assert(v = '{"recorded":true}', 'it leaves: ' || v::text);
		for v_item in select item.value from jsonb_array_elements(pg_temp.tr_executor(p_going.thread, 'qorpera_thread_hand_ins_to_check') -> 'handIns') as item(value) loop
			perform pg_temp.tr_executor(p_going.thread, 'qorpera_thread_hand_in_checked', format(', %L, %L', v_item ->> 'handInId', jsonb_build_object('outcome', 'staged', 'parentSha', repeat('1', 40),
				'headSha', v_item ->> 'headSha', 'affectedPaths', jsonb_build_array(left(v_item ->> 'headSha', 9) || '.html'), 'diffStats', '{"filesChanged":1,"additions":9,"deletions":2}'::jsonb)));
		end loop;
		perform pg_temp.cis_service(format('select to_jsonb(public.qorpera_complete_coding_turn(p_worker_id => %L, p_lease_token => %L, p_outcome => ''succeeded'', p_summary => ''Done.''))', p_going.worker, pg_temp.tr_token(p_going.thread)));
		perform pg_temp.c4_end_job((p_going.binding ->> 'runId')::uuid, 'completed');
	end if;
	perform pg_temp.tr_committed();
end $$;
create function pg_temp.pd_lease(p_worker uuid, out lease_token uuid) language sql security definer as $$
	select lease_token from public.qorpera_coding_sessions where worker_id = p_worker
$$;
create function pg_temp.pd_clears(p_but uuid default null) returns void language plpgsql as $$
declare v_job record;
begin
	for v_job in select job.run_id, wake.source_kind, wake.wake_kind, wake.occurrence_key from public.qorpera_runner_jobs as job left join public.qorpera_wake_occurrences as wake on wake.run_id = job.run_id
		where job.status = 'queued' and job.run_id is distinct from p_but loop
		perform pg_temp.pd_says('another run', coalesce(v_job.wake_kind, '') || ' ' || coalesce(v_job.source_kind, '') || ' ' || coalesce(v_job.occurrence_key, ''));
		perform pg_temp.c4_end_job(v_job.run_id, 'cancelled');
	end loop;
end $$;
create function pg_temp.pd_runs(p_worker uuid) returns jsonb language plpgsql as $$
declare v_begin jsonb; v_run uuid; v_binding jsonb;
begin
	v_begin := pg_temp.cis_service(format('select public.qorpera_begin_coding_turn(%L, %L, ''{}'')', p_worker, (pg_temp.pd_lease(p_worker))));
	perform pg_temp.base_assert(v_begin ->> 'occurrenceId' is not null, 'its turn begins: ' || v_begin::text);
	perform pg_temp.base_materialize();
	v_run := (pg_temp.clp_run((pg_temp.cwf_worker_wake(p_worker)).id)).id;
	perform pg_temp.pd_clears(v_run);
	v_binding := pg_temp.base_start(v_run) || '{"nativeHarness":"claude-code"}';
	update public.qorpera_coding_sessions set vm_allocation_id = extensions.gen_random_uuid() where worker_id = p_worker;
	return v_binding;
end $$;
create function pg_temp.pd_starts() returns void language plpgsql as $$
declare v_claimed jsonb; v_item jsonb; v jsonb; v_session public.qorpera_surface_sessions; v_thread public.qorpera_threads; v_empty integer := 0; v_mains jsonb; v_binding jsonb;
begin
	perform pg_temp.tr_committed();
	v_claimed := pg_temp.cis_claim('sessions');
	for v_item in select item.value from jsonb_array_elements(v_claimed -> 'sessions') as item(value) loop
		v_session := pg_temp.cis_session((v_item ->> 'sessionId')::uuid);
		perform pg_temp.base_assert(v_session.tries_session_id is not null, 'only strangers are sessions: ' || to_jsonb(v_session)::text);
		v := pg_temp.cis_service(format('select public.qorpera_surface_enqueue_session_run(%L, %L)', v_session.id, v_session.lease_token));
		insert into pg_temp.pd_strangers values ((v ->> 'workerId')::uuid, v_session.id, v_session.lease_token) on conflict (worker) do update set lease = excluded.lease;
	end loop;
	if jsonb_array_length(coalesce(v_claimed -> 'automations', '[]')) > 0 then perform pg_temp.pd_says('a check-in is due'); end if;
	while v_empty < 3 loop
		v := pg_temp.cis_service('select public.qorpera_claim_coding_session(''exec-1461'', 60)');
		if v is null then v_empty := v_empty + 1; continue; end if;
		v_empty := 0;
		select * into v_thread from public.qorpera_threads where worker_id = (v ->> 'workerId')::uuid;
		if v_thread.id is not null then
			select jsonb_agg(jsonb_build_object('surfaceId', thing.value ->> 'surfaceId', 'path', '/company/code/' || (thing.value ->> 'slug'), 'mainSha', coalesce(main.sha, repeat('1', 40)),
				'headSha', repeat('1', 40), 'behindMain', 0, 'stillHolds', null)) into v_mains
			from jsonb_array_elements(v #> '{thread,things}') as thing(value) left join pg_temp.pd_mains as main on main.surface = (thing.value ->> 'surfaceId')::uuid;
			perform pg_temp.tr_executor(v_thread.number, 'qorpera_thread_checked_out', format(', %L', v_mains));
		end if;
		v_binding := pg_temp.pd_runs((v ->> 'workerId')::uuid);
		insert into pg_temp.pd_going select (v ->> 'workerId')::uuid, v_thread.number, stranger.session, v_binding, stranger.lease, pg_temp.played(),
			pg_temp.played() + case v_thread.number when 1 then interval '35 minutes' when 2 then interval '25 minutes' else interval '12 minutes' end
		from (select 1) as one left join pg_temp.pd_strangers as stranger on stranger.worker = (v ->> 'workerId')::uuid;
	end loop;
end $$;

create function pg_temp.pd_visits() returns void language plpgsql as $$
declare v_hand_in record; v_question record; v text; v_wait constant integer := (select count(*) from pg_temp.pd_log where what = 'looked at');
begin
	for v_hand_in in select hand_in.*, row_number() over (order by hand_in.asked_at, hand_in.id) + v_wait as place from public.qorpera_thread_hand_ins as hand_in where hand_in.state = 'waiting' loop
		v := case v_hand_in.place % 3 when 1 then 'yes' when 2 then 'no' else 'nothing' end;
		if v = 'yes' then v := v || ' ' || pg_temp.cis_error(format('select pg_temp.tr_dana(%L)', format('select public.qorpera_answer_shown_work(%L, %L, true)', v_hand_in.session_id, (select jsonb_object_agg(change.id, change.head_sha) from public.qorpera_surface_changes as change where change.session_id = v_hand_in.session_id and change.status in ('staged', 'merging', 'conflicted')))));
		elsif v = 'no' then v := v || ' ' || pg_temp.cis_error(format('select pg_temp.tr_dana(%L)', format('select public.qorpera_discard_surface_session(%L, ''Not like that.'')', v_hand_in.session_id))); end if;
		perform pg_temp.pd_says('looked at', v || ': ' || v_hand_in.title);
	end loop;
	for v_question in select thread.id, thread.number, public.qorpera_thread_open_question(thread.id) as ask from public.qorpera_threads as thread loop
		continue when v_question.ask is null or (select count(*) from pg_temp.pd_log where what = 'answered') >= 2;
		perform pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, ''Yes.'', %L)', v_question.id, extensions.gen_random_uuid(), v_question.ask));
		perform pg_temp.pd_says('answered', 'thread ' || v_question.number);
	end loop;
end $$;
create function pg_temp.pd_lands() returns void language plpgsql as $$
declare v_claimed jsonb := pg_temp.cis_claim('code_repo'); v_job jsonb; v_surface uuid; v_sha text;
begin
	for v_job in select job.value from jsonb_array_elements(coalesce(v_claimed -> 'merges', '[]')) as job(value) loop
		select surface_id into v_surface from public.qorpera_surface_jobs where id = (v_job ->> 'jobId')::uuid;
		v_sha := pg_temp.pd_sha('main' || (v_job ->> 'jobId'));
		perform public.qorpera_surface_complete_merge(p_job_id => (v_job ->> 'jobId')::uuid, p_status => 'landed', p_main_before => coalesce((select sha from pg_temp.pd_mains where surface = v_surface), repeat('1', 40)),
			p_main_after => v_sha, p_conflict_paths => null, p_lease_token => (v_job ->> 'leaseToken')::uuid);
		insert into pg_temp.pd_mains values (v_surface, v_sha) on conflict (surface) do update set sha = excluded.sha;
		perform pg_temp.pd_says('landed');
		perform pg_temp.tr_committed();
		perform pg_temp.pd_says('publish asked', pg_temp.cis_error(format('select pg_temp.tr_dana(%L)', format('select public.qorpera_publish_surface(%L)', v_surface))));
	end loop;
	for v_job in select job.value from jsonb_array_elements(coalesce(v_claimed -> 'publishes', '[]')) as job(value) loop
		select main.sha into v_sha from public.qorpera_surface_jobs as job join pg_temp.pd_mains as main on main.surface = job.surface_id where job.id = (v_job ->> 'jobId')::uuid;
		perform public.qorpera_surface_complete_publish((v_job ->> 'jobId')::uuid, 'published', v_sha, null, (v_job ->> 'leaseToken')::uuid);
		perform pg_temp.pd_says('live');
	end loop;
	perform pg_temp.tr_committed();
end $$;
create function pg_temp.pd_cares() returns void language plpgsql as $$
declare v_due jsonb; v jsonb; v_outcome constant jsonb := '{"schema":"qorpera.code-care-outcome/v1","state":"done","problem":null,"mainSha":null,"refsSha256":null,"repaired":"none","deep":false,"fsck":{"state":"skipped","detail":null},
	"bundle":{"state":"skipped","name":null,"sha256":null,"bytes":null,"refsSha256":null},"gc":{"state":"skipped"},"worktrees":null,"retired":0}';
begin
	for v_due in select item.value from jsonb_array_elements(pg_temp.cis_service('select public.qorpera_code_care_due(''exec-1461'', repeat(''5'', 64), 50)') -> 'repositories') as item(value) loop
		v := pg_temp.cis_service(format('select public.qorpera_code_care_step(''exec-1461'', repeat(''5'', 64), %L, %L, %L, null, ''begin'')', v_due ->> 'environmentId', v_due ->> 'owner', v_due ->> 'name'));
		v := pg_temp.cis_service(format('select public.qorpera_code_care_finish(''exec-1461'', repeat(''5'', 64), %L, %L, %L, %L, %L)', v_due ->> 'environmentId', v_due ->> 'owner', v_due ->> 'name', v ->> 'token', v_outcome));
		perform pg_temp.pd_says('cared for', (v_due ->> 'owner') || '/' || (v_due ->> 'name') || ' ' || (v ->> 'state'));
	end loop;
end $$;

create function pg_temp.pd_play(p_to timestamptz) returns void language plpgsql as $$
declare v_at timestamptz := pg_temp.played(); v_going pg_temp.pd_going; v_next timestamptz; v_visit timestamptz;
begin
	while v_at < p_to loop
		perform pg_temp.play(v_at);
		perform pg_temp.pd_tick();
		for v_going in select * from pg_temp.pd_going as going where going.ends_at <= v_at or v_at >= pg_temp.pd_at(2, '10:00') and v_at < pg_temp.pd_at(2, '16:00') order by going.ends_at loop
			perform pg_temp.pd_ends(v_going);
		end loop;
		select visit.at into v_visit from (select pg_temp.pd_at(day, clock) as at from unnest(array[1, 3]) as day, unnest(array['08:00', '13:30', '19:00']::interval[]) as clock) as visit where visit.at = v_at;
		if found then perform pg_temp.pd_visits(); end if;
		if v_at = pg_temp.pd_at(1, '13:30') then
			perform pg_temp.tr_dana(format('select public.qorpera_change_thread(%L, ''{"goal":"People nearby find us by themselves."}'')', (pg_temp.tr_thread(2)).id));
			perform pg_temp.pd_says('a new goal', (pg_temp.tr_thread(2)).state);
		end if;
		perform pg_temp.pd_lands();
		perform pg_temp.pd_starts();
		perform pg_temp.pd_starts();
		perform pg_temp.pd_cares();
		insert into pg_temp.pd_seen select v_at, thread.number, standing.now, standing.why, thread.state, company.used, company.free,
			(select string_agg(distinct stranger.state, ' ') from public.qorpera_surface_sessions as own join public.qorpera_surface_sessions as stranger on stranger.tries_session_id = own.id
				where own.thread_id = thread.id and stranger.state in ('queued', 'running'))
		from public.qorpera_threads as thread cross join lateral public.qorpera_thread_now(thread) as standing left join lateral public.qorpera_filled_company(pg_temp.clp_company(), v_at) as company on true;
		select least(date_bin('10 minutes', v_at, pg_temp.pd_at(1, '00:00')) + interval '10 minutes', min(ends_at)) into v_next from pg_temp.pd_going;
		v_at := greatest(v_next, v_at + interval '1 second');
	end loop;
	perform pg_temp.play(p_to);
end $$;
create function pg_temp.pd_told() returns text language sql as $$
	select (select string_agg(format('thread %s %s: %s', thread.number, thread.state, (select string_agg(format('%s%s %s-%s %s%s', round.number, case when round.by_person then 'p' end, to_char(round.started_at, 'DD HH24:MI'), to_char(round.ended_at, 'HH24:MI'),
			coalesce(round.ended_as, 'open'), case when cardinality(round.moved) > 0 then round.moved::text else '' end), ', ' order by round.number) from public.qorpera_thread_rounds as round where round.thread_id = thread.id)), E'\n' order by thread.number)
			from public.qorpera_threads as thread)
		|| E'\nHAND-INS ' || (select string_agg(format('%s/%s %s passed %s', thread.number, hand_in.repository, hand_in.state, (select count(*) from public.qorpera_thread_entries as entry where entry.hand_in_id = hand_in.id and entry.kind = 'passed')), ', ' order by hand_in.asked_at)
			from public.qorpera_thread_hand_ins as hand_in join public.qorpera_threads as thread on thread.id = hand_in.thread_id)
		|| E'\nMOST ' || (select max(used) || ' used' from pg_temp.pd_seen)
		|| E'\n' || (select string_agg(format('%s %s: %s', to_char(log.at, 'DD HH24:MI'), log.what, log.says), E'\n' order by log.id) from pg_temp.pd_log as log)
$$;
create function pg_temp.pd_stands() returns text language sql as $$
	select string_agg(format('%s %s-%s %s%s%s', spell.thread, to_char(spell.starts, 'DD HH24:MI'), to_char(spell.ends, 'DD HH24:MI'), spell.now, coalesce(': ' || spell.why, ''), coalesce(' [' || spell.stranger || ']', '')), E'\n' order by spell.thread, spell.starts)
	from (select seen.thread, min(seen.at) as starts, max(seen.until) as ends, seen.now, seen.why, seen.stranger from (
		select one.*, lead(one.at) over same as until, row_number() over same - row_number() over (partition by one.thread, one.now, one.why, one.stranger order by one.at) as run from pg_temp.pd_seen as one window same as (partition by one.thread order by one.at)) as seen
		group by seen.thread, seen.run, seen.now, seen.why, seen.stranger) as spell where spell.ends - spell.starts >= interval '11 minutes'
$$;

insert into pg_temp.pd_days values ((date_trunc('day', pg_temp.played() at time zone 'UTC') + interval '1 day') at time zone 'UTC');
select public.qorpera_thread_begins(pg_temp.clp_company(), pg_temp.cis_dana(), 'Dana', 'This stands still.', 'Being found', null) \g /dev/null
update public.qorpera_coding_executors set nas_machine_id_sha256 = repeat('5', 64) where owner = 'exec-1461';
select pg_temp.play(pg_temp.pd_at(1, '06:00')) \g /dev/null

select format('select pg_temp.pd_play(pg_temp.pd_at(1, ''06:00'') + %s * interval ''1 hour'')', hour) from generate_series(1, 36) as hour \gexec

create function pg_temp.pd_holds(p_wrong text, p_what text) returns void language plpgsql as $$
begin
	if p_wrong is not null then raise exception E'% (%)\n%\n----\n%', p_what, p_wrong, pg_temp.pd_told(), pg_temp.pd_stands(); end if;
end $$;
do $$
declare v_night timestamptz;
begin
	perform pg_temp.pd_holds((select string_agg(format('%s %s %s', seen.thread, to_char(seen.at, 'DD HH24:MI'), seen.now), ', ') from pg_temp.pd_seen as seen where seen.why is null and (seen.now in ('stopped', 'back', 'rests', 'needs_you')
		or seen.now = 'next' and exists (select 1 from pg_temp.pd_seen as before where before.thread = seen.thread and before.now = 'next' and before.at between seen.at - interval '15 minutes' and seen.at - interval '5 minutes')
		or seen.now = 'waits_for_place' and seen.free > 0 or seen.now = 'being_tried' and seen.stranger is null)), 'nothing stands still without saying why');
	perform pg_temp.pd_holds((select string_agg(format('%s/%s %s', thread.number, round.number, to_char(round.started_at, 'DD HH24:MI')), ', ') from public.qorpera_thread_rounds as round join public.qorpera_threads as thread on thread.id = round.thread_id
		where round.started_at >= pg_temp.pd_at(2, '10:00') and round.started_at < pg_temp.pd_at(2, '16:00')), 'nothing begins while the plan is used up');
	perform pg_temp.pd_holds((select 'the first at ' || coalesce(to_char(min(round.started_at), 'DD HH24:MI'), 'no time') from public.qorpera_thread_rounds as round where round.started_at >= pg_temp.pd_at(2, '16:00')
		having coalesce(min(round.started_at), 'infinity') > pg_temp.pd_at(2, '16:12')), 'and it goes on by itself when there is room again');
	perform pg_temp.pd_holds((select string_agg(format('%s used %s', to_char(seen.at, 'DD HH24:MI'), seen.used), ', ') from (select at, count(*) filter (where now = 'working') as used from pg_temp.pd_seen group by at) as seen
		where seen.used > current_setting('qorpera_test.places')::integer and not exists (select 1 from public.qorpera_thread_rounds as round where round.by_person and seen.at >= round.started_at and seen.at <= coalesce(round.ended_at, 'infinity'))),
		'no more threads at work than places, apart from what a person asked for');
	perform pg_temp.pd_holds((select round(100.0 * count(*) filter (where seen.used = 0) / count(*)) || ' percent' from (select at, max(used) as used from pg_temp.pd_seen where at < pg_temp.pd_at(2, '10:00') or at >= pg_temp.pd_at(2, '16:00') group by at
		having not bool_and(coalesce(why, '') like '%Waits for a yes: %' or now = 'back')) as seen
		having count(*) filter (where seen.used = 0) > count(*) / 8), 'and the places are not left empty');
	perform pg_temp.pd_holds((select string_agg(format('thread %s from round %s', ran.number, ran.round), ', ') from (select thread.number, round.number as round, count(*) filter (where round.ended_as = 'nothing' and round.counted) over last_four as empty,
			bool_or(round.by_person or round.ended_as = 'moved') over last_four as other from public.qorpera_thread_rounds as round join public.qorpera_threads as thread on thread.id = round.thread_id
			window last_four as (partition by round.thread_id order by round.number rows between 3 preceding and current row)) as ran where ran.empty = 4 and not ran.other), 'nobody runs for nothing four times in a row');
	perform pg_temp.pd_holds((select string_agg(log.at::text, ', ') from pg_temp.pd_log as log where log.what = 'answered' and not exists (select 1 from public.qorpera_thread_rounds as round where round.started_at between log.at and log.at + interval '12 minutes'
		and round.reason in ('answer', 'words')) and not exists (select 1 from public.qorpera_thread_rounds as round where log.at between round.started_at and round.ended_at)), 'an answer is heard at once');
	perform pg_temp.pd_holds((select case when count(*) = 0 then 'no yes' when count(*) filter (where log.what = 'live') < count(*) filter (where log.says like 'yes ok%') then 'not all live' end from pg_temp.pd_log as log where log.what = 'live' or log.says like 'yes%'), 'what got a yes goes live');
	perform pg_temp.pd_holds((select string_agg(format('%s in %s: %s', hand_in.title, hand_in.repository, jsonb_array_length(hand_in.held)), ', ') from public.qorpera_thread_hand_ins as hand_in join public.qorpera_fill_places_companies as company
		on company.profile_id = pg_temp.clp_company() where jsonb_array_length(hand_in.held) > 2 * company.threads_ahead + 3), 'nobody builds on and on ahead of a yes');
	perform pg_temp.pd_holds((select string_agg(format('%s %s', seen.thread, to_char(seen.at, 'DD HH24:MI')), ', ') from pg_temp.pd_seen as seen where seen.why like '%It stands until somebody has answered.' and exists (select 1 from pg_temp.pd_seen as later
		where later.thread = seen.thread and later.now = 'working' and later.at > seen.at and not exists (select 1 from pg_temp.pd_log as log where log.at between seen.at - interval '10 minutes' and later.at
			and (log.what in ('looked at', 'answered', 'a new goal', 'landed', 'live'))))), 'and who waits for a yes stands until somebody has answered');
	v_night := pg_temp.pd_at(2, '00:00');
	perform pg_temp.pd_holds((select string_agg(repository.name, ', ') from public.qorpera_code_repositories as repository where repository.profile_id = pg_temp.clp_company() and repository.care_enabled and not exists (select 1 from pg_temp.pd_log as log
		where log.what = 'cared for' and log.says like '%/' || repository.name || ' %' and log.at between v_night + interval '1 hour' and v_night + interval '5 hours')), 'and every repository has had its care in the night');
	perform pg_temp.pd_holds((select string_agg(log.says, ', ') from pg_temp.pd_log as log where log.what = 'another run'), 'nothing else was set to work');
end $$;

rollback;
