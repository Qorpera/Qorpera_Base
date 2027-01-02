-- @fixture 1516_agent_threads.test.sql until "savepoint tr_ready;"
create function pg_temp.nw_coding(p_owner text, p_name text, p_harness text default 'claude-code') returns jsonb language sql as $$
	select pg_temp.cwf_brief(extensions.gen_random_uuid(), 'coding', p_harness) || jsonb_build_object('repository', jsonb_build_object('host', 'qorpera', 'owner', p_owner, 'name', p_name, 'baseBranch', 'main'))
$$;
create function pg_temp.nw_sent(p_talk jsonb, p_key text, p_brief jsonb) returns text language sql as $$
	select coalesce(pg_temp.cwf_problem(answer), answer #>> '{units,0,outcome}') from pg_temp.cwf_dispatch(p_talk, p_key, p_brief) as answer
$$;
create function pg_temp.nw_threads(p_on boolean) returns void language sql as $$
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
