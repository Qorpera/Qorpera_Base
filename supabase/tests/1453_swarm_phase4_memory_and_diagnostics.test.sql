-- @fixture 856_folder_company_creation.test.sql until "-- 4. No usable login"

create function pg_temp.sp4_asking_run(p_company uuid) returns uuid language sql stable security definer as $$
	select id from public.qorpera_execution_runs where profile_id = p_company order by created_at, id limit 1
$$;
select pg_temp.as_service() \g /dev/null
select set_config('qorpera.folder_wake_admission', '', true) \g /dev/null
select public.qorpera_folder_materialize_company((current_setting('qorpera_test.claim')::jsonb ->> 'profileId')::uuid, 16) \g /dev/null
create function pg_temp.sp4_assert(p_condition boolean, p_message text)
returns void language plpgsql as $$
begin
	if not coalesce(p_condition, false) then
		raise exception 'swarm_phase4: %', p_message;
	end if;
end $$;

create function pg_temp.sp4_as(p_user_id uuid)
returns void language sql as $$
	select set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', p_user_id)::text, true)::text::void
$$;

do $$
declare
	v_claim jsonb := current_setting('qorpera_test.claim')::jsonb;
	v_owner constant uuid := '85600000-0000-4000-8000-000000000001';
	v_company uuid := (v_claim ->> 'profileId')::uuid;
	v_surface_id uuid;
	v_sess_1 uuid;
	v_sess_2 uuid;
	v_claimed jsonb;
	v_lease uuid;
	v_turn jsonb;
	v_diag jsonb;
	v_lesson_id uuid;
begin
	update public.qorpera_surface_settings set enabled = true, updated_at = clock_timestamp() where singleton = true;

	perform pg_temp.sp4_as(v_owner);
	set local role authenticated;
	v_surface_id := (public.qorpera_create_surface(
		v_company, 'Marketing Site', 'marketing-site', 'live_build', 'website', 'browser', '#0a84ff', null, null, false
	) ->> 'id')::uuid;
	reset role;

	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	v_sess_1 := (public.qorpera_native_surface_start_session(
		v_company, v_surface_id, 'Redesign hero', 'Hero v1', 'cofounder', 'Co-Founder',
		null, null, null, null, false, null, null, pg_temp.sp4_asking_run(v_company), 'none', array['src/hero.tsx']
	) ->> 'sessionId')::uuid;
	reset role;

	perform pg_temp.sp4_as(v_owner);
	set local role authenticated;
	perform public.qorpera_discard_surface_session(
		v_sess_1,
		'Keep pricing above the fold on mobile screens.',
		'visual_quality'
	);
	reset role;

	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	v_sess_2 := (public.qorpera_native_surface_start_session(
		v_company, v_surface_id, 'Redesign hero v2', 'Hero v2', 'cofounder', 'Co-Founder',
		null, null, null, null, false, null, null, pg_temp.sp4_asking_run(v_company), 'none', array['src/hero.tsx']
	) ->> 'sessionId')::uuid;

	v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(16, 'sessions');
	select (elem ->> 'leaseToken')::uuid into strict v_lease
	from jsonb_array_elements(v_claimed -> 'sessions') elem
	where (elem ->> 'sessionId')::uuid = v_sess_2;

	v_turn := public.qorpera_native_surface_read_session_turn(v_company, v_sess_2, v_lease);
	perform pg_temp.sp4_assert(
		jsonb_array_length(v_turn -> 'surfaceLessons') = 1
		and (v_turn -> 'surfaceLessons' ->> 0) = 'Keep pricing above the fold on mobile screens.',
		'discard feedback automatically distills into surfaceLessons on subsequent turns'
	);
	reset role;

	perform pg_temp.sp4_as(v_owner);
	set local role authenticated;
	v_diag := public.qorpera_read_swarm_diagnostics(v_company, 7);
	perform pg_temp.sp4_assert(
		v_diag ->> 'schema' = 'qorpera.swarm-diagnostics/v1'
		and (v_diag ->> 'windowDays')::integer = 7
		and jsonb_array_length(v_diag -> 'lessons') = 1
		and jsonb_array_length(v_diag -> 'bySurface') >= 1,
		'read_swarm_diagnostics returns aggregated summary, surfaces, and distilled lessons'
	);

	v_lesson_id := (v_diag -> 'lessons' -> 0 ->> 'id')::uuid;
	perform public.qorpera_dismiss_swarm_lesson(v_lesson_id);

	v_diag := public.qorpera_read_swarm_diagnostics(v_company, 7);
	perform pg_temp.sp4_assert(
		jsonb_array_length(v_diag -> 'lessons') = 0,
		'dismiss_swarm_lesson removes dismissed lesson from active diagnostics and turns'
	);
	reset role;
	perform public.qorpera_record_swarm_lesson(
		v_company, v_surface_id, 'discard', 'other', E'  KEEP PRICING above the fold\non mobile screens. '
	);
	perform pg_temp.sp4_assert(
		public.qorpera_surface_active_lessons_json(v_company,v_surface_id) = '[]'::jsonb
		and (select count(*) = 1 and not bool_or(active) and max(hits) = 1
			from public.qorpera_swarm_lessons where profile_id = v_company),
		'duplicate feedback cannot reactivate a dismissed lesson'
	);
end $$;
