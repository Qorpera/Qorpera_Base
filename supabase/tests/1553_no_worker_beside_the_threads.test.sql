-- @fixture 1516_agent_threads.test.sql until "savepoint tr_ready;"
create function pg_temp.nw_coding(p_owner text, p_name text, p_harness text default 'claude-code') returns jsonb language sql as $$
	select pg_temp.cwf_brief(extensions.gen_random_uuid(), 'coding', p_harness) || jsonb_build_object('repository', jsonb_build_object('host', 'qorpera', 'owner', p_owner, 'name', p_name, 'baseBranch', 'main'))
$$;
create function pg_temp.nw_sent(p_talk jsonb, p_key text, p_brief jsonb) returns text language sql as $$
	select coalesce(pg_temp.cwf_problem(answer), answer #>> '{units,0,outcome}') from pg_temp.cwf_dispatch(p_talk, p_key, p_brief) as answer
$$;
create function pg_temp.nw_threads(p_on boolean) returns void language sql as $$
	select set_config('qorpera.threads_looked_at', pg_temp.clp_company()::text, true);
	update public.qorpera_fill_places_companies set threads_from = case when p_on then clock_timestamp() end where profile_id = pg_temp.clp_company()
$$;
create function pg_temp.nw_is(p_what text, p_got text, p_wanted text) returns void language sql as $$
	select pg_temp.base_assert(p_got is not distinct from p_wanted, format('%s: %s instead of %s', p_what, coalesce(p_got, 'nothing'), coalesce(p_wanted, 'nothing')))
$$;
create function pg_temp.nw_words() returns text language sql as $$
	select 'This company works in threads, so nobody sends a worker into its code beside them. Tell the thread it belongs to, or ask the member to start a thread for it'
$$;
create function pg_temp.nw_interface(p_slug text, p_repository text, p_part text default null) returns void language sql as $$
	select pg_temp.cis_member((pg_temp.base_owner() ->> 'userId')::uuid, format('select to_jsonb(public.qorpera_create_surface(p_company_id => %L, p_title => %L, p_slug => %L, p_archetype => ''live_build'', p_kind => ''custom'', p_repository_key => %L, p_repository_subpath => %L))',
		pg_temp.clp_company(), initcap(p_slug), p_slug, p_repository, p_part))::text::void
$$;
create function pg_temp.nw_done(p_turn jsonb, p_worker uuid) returns void language plpgsql as $$
declare v_written jsonb; v_parse jsonb;
begin
	perform public.qorpera_submit_coding_turn(p_turn, jsonb_build_object('kind', 'finish', 'operationKey', 'finish-' || (p_turn ->> 'runId'), 'summary', 'Done.', 'headSha', repeat('a', 40)));
	perform public.qorpera_complete_coding_turn(p_worker_id => p_worker, p_lease_token => (select lease_token from public.qorpera_coding_sessions where worker_id = p_worker), p_outcome => 'succeeded', p_summary => 'Done.');
	perform pg_temp.cwf_end(p_turn);
	v_written := public.qorpera_claim_coding_results_file('14610000-0000-4000-8000-0000000000f1', 60);
	v_parse := jsonb_build_object('kind', 'worker-results', 'outcome', 'succeeded', 'reportedAt', v_written ->> 'reportedAt', 'decision', null, 'note', null, 'summary', v_written ->> 'summary', 'needs', null, 'files', '[]'::jsonb);
	perform pg_temp.base_commit('{"kind":"platform"}', v_written ->> 'operationKey', jsonb_build_array(pg_temp.base_write(v_written ->> 'path', 'worker-results', v_parse::text, v_parse)));
	perform public.qorpera_finish_coding_results_file('14610000-0000-4000-8000-0000000000f1', p_worker, (v_written ->> 'generation')::bigint);
end $$;
savepoint nw_ready;

do $$
declare v_talk jsonb;
begin
	perform pg_temp.nw_interface('planner', 'tools/mono', 'apps/planner');
	perform pg_temp.nw_interface('base', 'qorpera/qorpera_base');
	perform pg_temp.nw_threads(false);
	v_talk := pg_temp.cwf_post(pg_temp.cwf_alice(), 'Build it');
	perform pg_temp.nw_is('1: without threads, an Interface''s repository is changed as it was', pg_temp.nw_sent(v_talk, 'off-on-shop', pg_temp.nw_coding('surfaces', 'shop')),
		'This repository belongs to a company Interface and must be changed through start_surface_session or steer_surface_session, not manage_worker');
	perform pg_temp.nw_is('1: and one of which an app is a part', pg_temp.nw_sent(v_talk, 'off-on-mono', pg_temp.nw_coding('tools', 'mono')), 'saved');

	perform pg_temp.nw_threads(true);
	perform pg_temp.nw_is('2: with threads, the thread is told', pg_temp.nw_sent(v_talk, 'on-on-shop', pg_temp.nw_coding('surfaces', 'shop')), pg_temp.nw_words());
	perform pg_temp.nw_is('2: also where the app is a part of it', pg_temp.nw_sent(v_talk, 'on-on-mono', pg_temp.nw_coding('tools', 'mono')), pg_temp.nw_words());
	perform pg_temp.nw_is('2: a repository that no thread can hand in is as it was', pg_temp.nw_sent(v_talk, 'on-on-scripts', pg_temp.nw_coding('tools', 'scripts')), 'saved');
	perform pg_temp.nw_is('2: so is one on GitHub, whatever an app''s own is called', pg_temp.nw_sent(v_talk, 'on-on-github', pg_temp.cwf_brief(extensions.gen_random_uuid(), 'coding', 'claude-code')), 'saved');
	perform pg_temp.nw_is('2: so is research', pg_temp.nw_sent(v_talk, 'on-research', pg_temp.cwf_brief(extensions.gen_random_uuid())), 'saved');
	perform pg_temp.nw_is('2: and a helper on the agent''s machine', pg_temp.nw_sent(v_talk, 'on-helper', pg_temp.cwf_brief(extensions.gen_random_uuid(), 'in-house', 'claude-code')), 'saved');
end $$;
rollback to savepoint nw_ready;

do $$
declare v_talk jsonb; v_worker constant uuid := extensions.gen_random_uuid(); v_folder constant text := 'QorperaOS/agents/alice/todos/onboarding/before-threads';
begin
	perform pg_temp.nw_threads(false);
	v_talk := pg_temp.cwf_post(pg_temp.cwf_alice(), 'Build it');
	perform pg_temp.nw_is('3: a worker from before', pg_temp.nw_sent(v_talk, 'before-threads', pg_temp.nw_coding('tools', 'scripts', 'codex') || jsonb_build_object('id', v_worker)), 'saved');
	perform pg_temp.nw_done(pg_temp.cwf_coding_turn(v_worker), v_worker);
	perform pg_temp.cwf_end(v_talk);
	perform pg_temp.clp_clear();
	perform pg_temp.nw_interface('scripts', 'tools/scripts', 'apps/scripts');
	v_talk := pg_temp.cwf_post(pg_temp.cwf_alice(), 'Go on');
	perform pg_temp.nw_threads(true);
	perform pg_temp.nw_is('3: does not go on beside the threads', pg_temp.cwf_problem(pg_temp.c4_followup(v_talk, 'on-go-on-with-it', v_folder, 'One more thing.')), pg_temp.nw_words());
	perform pg_temp.nw_threads(false);
	perform pg_temp.cwf_saved(pg_temp.c4_followup(v_talk, 'off-go-on-with-it', v_folder, 'One more thing.'), '3: and does without them');
end $$;
rollback to savepoint nw_ready;

create function pg_temp.nw_claimed(p_worker uuid) returns text language plpgsql as $$
declare v_claim jsonb;
begin
	perform pg_temp.base_claims('service_role');
	v_claim := public.qorpera_claim_coding_session('exec-1461', 60);
	return coalesce(nullif(v_claim ->> 'workerId', p_worker::text), case when v_claim is not null then 'claimed' else 'nothing' end);
end $$;
create function pg_temp.nw_worker(p_worker uuid) returns text language sql as $$
	select concat_ws(', ', worker.state, session.phase, worker.completion_state, worker.result ->> 'reason') from public.qorpera_runtime_workers as worker join public.qorpera_coding_sessions as session on session.worker_id = worker.id where worker.id = p_worker
$$;
create function pg_temp.nw_switch() returns text language plpgsql as $$
begin
	perform pg_temp.nw_threads(true);
	return 'on';
exception when sqlstate '55000' then return sqlerrm; end $$;
savepoint nw_turns;

do $$
declare v_talk jsonb; v_worker constant uuid := extensions.gen_random_uuid(); v_turn jsonb; v_token uuid; v_title text; v_waits text; v_told jsonb;
begin
	perform pg_temp.nw_interface('planner', 'tools/mono', 'apps/planner');
	perform pg_temp.nw_threads(false);
	v_talk := pg_temp.cwf_post(pg_temp.cwf_alice(), 'Build it');
	perform pg_temp.nw_is('4: a worker is sent before the threads', pg_temp.nw_sent(v_talk, 'sent-before', pg_temp.nw_coding('tools', 'mono', 'codex') || jsonb_build_object('id', v_worker)), 'saved');
	select worker.title into v_title from public.qorpera_runtime_workers as worker where worker.id = v_worker;
	v_waits := format('Threads stay off. Wait until "%s" (Alice, in tools/mono) has finished: what it makes goes past the hand-in', v_title);
	perform pg_temp.nw_is('4: an executor takes it', pg_temp.nw_claimed(v_worker), 'claimed');
	perform pg_temp.nw_is('4: then the switch waits for it', pg_temp.nw_switch(), v_waits);
	select session.lease_token into v_token from public.qorpera_coding_sessions as session where session.worker_id = v_worker;
	perform pg_temp.base_claims('service_role');
	perform public.qorpera_defer_coding_session(v_worker, v_token, 'NO_MACHINE');
	update public.qorpera_coding_sessions set claim_after = null where worker_id = v_worker;
	v_turn := pg_temp.cwf_coding_turn(v_worker);
	perform pg_temp.nw_is('4: also while it works', pg_temp.nw_switch(), v_waits);
	begin
		update public.qorpera_coding_sessions set lease_until = clock_timestamp() - interval '1 second' where worker_id = v_worker;
		perform pg_temp.nw_is('4: but not for one whose machine is gone', pg_temp.nw_switch(), 'on');
		perform pg_temp.nw_is('4: the next claim ends that', pg_temp.nw_claimed(v_worker) || ', ' || pg_temp.nw_worker(v_worker), 'nothing, failed, failed, waiting, executor-lease-expired');
		raise exception using errcode = 'PT001';
	exception when sqlstate 'PT001' then null; end;
	perform pg_temp.nw_done(v_turn, v_worker);
	perform pg_temp.nw_is('4: not any more when it has finished', pg_temp.nw_switch(), 'on');
	perform pg_temp.nw_is('4: and nothing is taken from it', pg_temp.nw_worker(v_worker), 'succeeded, completed, waiting');

	perform pg_temp.cis_member(pg_temp.clp_owner(), format('select public.qorpera_answer_coding_session(%L, %L, %L)', v_worker, 'One more thing.', extensions.gen_random_uuid()));
	perform pg_temp.nw_is('5: a turn a member asks for afterwards is not begun', pg_temp.nw_claimed(v_worker), 'nothing');
	perform pg_temp.nw_is('5: and ends', pg_temp.nw_worker(v_worker), 'failed, failed, waiting, company-works-in-threads');
	perform pg_temp.base_claims('service_role');
	v_told := public.qorpera_claim_coding_results_file('14610000-0000-4000-8000-0000000000f1', 60);
	perform pg_temp.nw_is('5: whoever sent it reads why, and where its work is', v_told ->> 'summary', pg_temp.nw_words() || '. This turn did not begin, and what was made before is on the branch '
		|| (select session.branch from public.qorpera_coding_sessions as session where session.worker_id = v_worker) || '.');
	perform pg_temp.nw_is('5: the turn is settled', (select turn.outcome ->> 'state' from public.qorpera_coding_session_turns as turn where turn.worker_id = v_worker and turn.sequence = 2), 'failed');
end $$;
rollback to savepoint nw_turns;

do $$
declare v_talk jsonb; v_mono constant uuid := extensions.gen_random_uuid(); v_scripts constant uuid := extensions.gen_random_uuid(); v_session public.qorpera_coding_sessions%rowtype;
begin
	perform pg_temp.nw_interface('planner', 'tools/mono', 'apps/planner');
	perform pg_temp.nw_threads(false);
	v_talk := pg_temp.cwf_post(pg_temp.cwf_alice(), 'Build it');
	perform pg_temp.nw_is('6: one waits for an executor', pg_temp.nw_sent(v_talk, 'sent-before', pg_temp.nw_coding('tools', 'mono', 'codex') || jsonb_build_object('id', v_mono)), 'saved');
	perform pg_temp.nw_is('6: the switch does not wait for that', pg_temp.nw_switch(), 'on');
	perform pg_temp.nw_is('6: it is not begun', pg_temp.nw_claimed(v_mono), 'nothing');
	perform pg_temp.nw_is('6: and ends', pg_temp.nw_worker(v_mono), 'failed, failed, waiting, company-works-in-threads');
	perform pg_temp.nw_is('6: with why', (select worker.result ->> 'summary' from public.qorpera_runtime_workers as worker where worker.id = v_mono), pg_temp.nw_words() || '. This turn did not begin.');

	perform pg_temp.nw_is('7: one in a repository that no thread hands in', pg_temp.nw_sent(v_talk, 'sent-beside', pg_temp.nw_coding('tools', 'scripts', 'codex') || jsonb_build_object('id', v_scripts)), 'saved');
	perform pg_temp.nw_is('7: is begun as it was', pg_temp.nw_claimed(v_scripts), 'claimed');
	perform pg_temp.nw_threads(false);
	perform pg_temp.nw_is('7: and the switch does not wait for it', pg_temp.nw_switch(), 'on');

	select session.* into v_session from public.qorpera_coding_sessions as session where session.worker_id = v_mono;
	perform pg_temp.base_assert(public.qorpera_coding_lands_beside_threads(v_session), '8: a worker''s own');
	v_session.surface_session_id := extensions.gen_random_uuid();
	perform pg_temp.base_assert(not public.qorpera_coding_lands_beside_threads(v_session), '8: a session of the app puts nothing on main by itself');
end $$;
