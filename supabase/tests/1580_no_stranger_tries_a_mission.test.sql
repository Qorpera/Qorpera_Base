-- @fixture 1514_found_false_ends_as_false.test.sql until "savepoint ff_ready;"
do $$
declare v_by text; v_policy text; v_run jsonb; v_mission uuid; v uuid;
	v_card constant text := ': the card on which a member ships a mission says "No other agent has tried these changes." (decision-dock.ts). If a stranger tries them now, it must not say so';
begin
	foreach v_by in array array['cofounder', 'session'] loop foreach v_policy in array array['none', 'checks_only', 'critic'] loop begin
		update public.qorpera_fill_places_companies set sentences_by = v_by where profile_id = pg_temp.clp_company();
		v_run := pg_temp.tp_check_in();
		v_mission := (pg_temp.cis_host(v_run, 'qorpera_native_mission_create', jsonb_build_object('p_title', 'Launch', 'p_goal', 'Launch', 'p_tasks',
			jsonb_build_array(jsonb_build_object('taskKey', 'shop', 'surfaceId', pg_temp.cis('shop'), 'title', 'Shop', 'prompt', 'Shop', 'reviewPolicy', v_policy)))) ->> 'id')::uuid;
		perform pg_temp.cwf_end(v_run);
		select session.id into strict v from public.qorpera_surface_sessions as session where session.mission_id = v_mission;
		perform pg_temp.base_assert(public.qorpera_to_prove_turn(pg_temp.cis_session(v)) is null, '1: a task of a mission gets no sentence, ' || v_by || ' ' || v_policy);
		perform pg_temp.ff_builds(v, '2', null);
		if v_policy = 'critic' then perform pg_temp.cis_approve(v); end if;
		perform pg_temp.base_assert((select status from public.qorpera_missions where id = v_mission) = 'ready' and public.qorpera_mission_review_token(v_mission) is not null, '2: and is ready to be shipped, ' || v_by || ' ' || v_policy);
		perform pg_temp.base_assert(not exists (select 1 from public.qorpera_surface_sessions as stranger where stranger.tries_session_id = v), '3, ' || v_by || ' ' || v_policy || v_card);
		raise exception using errcode = 'MU001';
	exception when sqlstate 'MU001' then null; end; end loop; end loop;
end $$;
rollback;
