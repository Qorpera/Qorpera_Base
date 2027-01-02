-- @fixture 856_folder_company_creation.test.sql until "-- 4. No usable login"

create function pg_temp.ctfpw_assert(p_ok boolean, p_message text)
returns void language plpgsql as $$
begin
	if not coalesce(p_ok, false) then
		raise exception '1436_coding_track_failure_plain_words failed: %', p_message;
	end if;
end $$;

create function pg_temp.ctfpw_service(p_sql text)
returns jsonb language plpgsql as $$
declare
	v_result jsonb;
begin
	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	execute p_sql into v_result;
	reset role;
	return v_result;
end $$;

create function pg_temp.ctfpw_track(p_company uuid, p_owner uuid, p_slug text)
returns uuid language plpgsql as $$
declare
	v_surface uuid;
	v_session uuid;
begin
	perform set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', p_owner)::text, true);
	set local role authenticated;
	v_surface := (public.qorpera_create_surface(
		p_company, 'Track ' || p_slug, p_slug, 'live_build', 'web_app', 'monitor', '#0a84ff', null, null, false
	) ->> 'id')::uuid;
	reset role;
	update public.qorpera_surfaces
	set live_head_sha = repeat('1', 40), repository_key = 'surfaces/' || p_slug
	where id = v_surface;
	perform set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', p_owner)::text, true);
	set local role authenticated;
	v_session := (public.qorpera_start_surface_session(v_surface, 'Add a contact page', 'Contact page') ->> 'id')::uuid;
	reset role;
	return v_session;
end $$;

create function pg_temp.ctfpw_queue(p_session uuid)
returns uuid language plpgsql as $$
declare
	v_claimed jsonb;
	v_lease uuid;
begin
	v_claimed := pg_temp.ctfpw_service($q$select public.qorpera_surface_claim_pending_jobs_for_lane(16, 'sessions')$q$);
	select (elem ->> 'leaseToken')::uuid into strict v_lease
	from jsonb_array_elements(v_claimed -> 'sessions') elem
	where (elem ->> 'sessionId')::uuid = p_session;
	return (pg_temp.ctfpw_service(format(
		'select public.qorpera_surface_enqueue_session_run(%L, %L)', p_session, v_lease
	)) ->> 'workerId')::uuid;
end $$;

create function pg_temp.ctfpw_lease(p_worker uuid, p_phase text, p_until timestamptz)
returns uuid language plpgsql as $$
declare
	v_lease uuid := extensions.gen_random_uuid();
begin
	perform set_config('session_replication_role', 'replica', true);
	update public.qorpera_coding_sessions
	set phase = p_phase, lease_owner = 'exec-1436', lease_token = v_lease, lease_until = p_until
	where worker_id = p_worker;
	perform set_config('session_replication_role', 'origin', true);
	return v_lease;
end $$;

create function pg_temp.ctfpw_fail(p_worker uuid, p_lease uuid, p_summary text)
returns jsonb language sql as $$
	select pg_temp.ctfpw_service(format(
		'select public.qorpera_complete_coding_turn(%L, %L, %L, %L, null, null, null, null, null, null, null)',
		p_worker, p_lease, 'failed', p_summary
	))
$$;

create function pg_temp.ctfpw_lines(p_session uuid)
returns text language sql as $$
	select coalesce(string_agg(author_kind || ': ' || body, ' | ' order by created_at, id), 'none')
	from public.qorpera_surface_session_messages
	where session_id = p_session and author_kind <> 'member'
$$;

do $$
declare
	v_claim jsonb := current_setting('qorpera_test.claim')::jsonb;
	v_company uuid := (v_claim ->> 'profileId')::uuid;
	v_owner constant uuid := '85600000-0000-4000-8000-000000000001';
	v_env uuid;
	v_session uuid;
	v_worker_id uuid;
	v_lease uuid;
	v_worker public.qorpera_runtime_workers%rowtype;
	v_code text;
	v_start_words constant text := 'The coding turn could not start, so nothing ran and nothing was changed. The workspace is kept; a follow-up tries again.';
	v_prepare_words constant text := 'Preparing the session''s workspace did not finish, so the coding turn did not start. Nothing was changed; a follow-up tries again.';
	v_lost_agent constant text := 'The coding executor stopped responding; the workspace is kept.';
	v_lost constant text := 'Qorpera lost contact with the assistant while it was working, so the work stopped. What it had done is kept.';
	v_stopped constant text := 'The assistant stopped before it finished. What it had done is kept.';
	v_login constant text := 'This coding session''s login needs a new sign-in, so its turn could not run. The member can sign in to it again in Settings, AI subscriptions.';
	v_again constant text := 'Qorpera lost contact with the assistant. It is trying again.';
	v_gave_up constant text := 'Qorpera lost contact with the assistant, so the work stopped. Reply to try again.';
	v_sync constant regprocedure := 'public.qorpera_surface_sync_coding_completion(public.qorpera_coding_sessions,public.qorpera_runtime_workers,text,text,text,jsonb,jsonb,text[])';
	v_sweep constant regprocedure := 'public.qorpera_surface_expire_coding_sessions(timestamptz,integer)';
	v_lane constant regprocedure := 'public.qorpera_surface_claim_pending_jobs_for_lane(integer,text)';
	v_words constant regprocedure := 'public.qorpera_surface_coding_failure_words(text,text)';
begin
	update public.qorpera_site_settings set enabled = true, hosts_domain = 'qorpera.site', hosts_enabled = true;
	update public.qorpera_surface_settings set enabled = true, updated_at = clock_timestamp() where singleton = true;
	select environment_id into strict v_env from public.qorpera_company_cofounders where profile_id = v_company;
	perform pg_temp.as_service();
	perform public.qorpera_configure_coding_executor(v_env, 'exec-1436', true, array['codex', 'claude-code']);
	set local session_replication_role = replica;
	insert into public.qorpera_coding_machines(id, kind, profile_id, environment_id, member_user_id, owner, machine_id_sha256, binding)
	values ('14360000-0000-4000-8000-0000000000d1', 'member', v_company, v_env, v_owner, 'exec-1436', repeat('9', 64), '{}');
	set local session_replication_role = origin;

	perform pg_temp.ctfpw_assert(
		public.qorpera_surface_coding_failure_words('CODING_TURN_START_UNFINISHED', v_start_words || ' [code=CODING_TURN_START_UNFINISHED]') = v_start_words,
		'a code at the end is left out'
	);
	v_code := repeat('A', 80) || ':' || repeat('B', 80);
	perform pg_temp.ctfpw_assert(
		public.qorpera_surface_coding_failure_words('turn_not_begun', v_prepare_words || ' [code=' || v_code || ']') = v_prepare_words,
		'the longest code the executor writes is left out'
	);
	perform pg_temp.ctfpw_assert(
		public.qorpera_surface_coding_failure_words('CODE_HOST_NAMES.not-plain', v_prepare_words || E' [code=CODE_HOST_NAMES.not-plain]\n') = v_prepare_words,
		'every character a code may hold is left out, and the blank after it'
	);
	perform pg_temp.ctfpw_assert(
		public.qorpera_surface_coding_failure_words('turn_not_begun', v_prepare_words || ' [code=CODING_PREP') = v_prepare_words
		and public.qorpera_surface_coding_failure_words('turn_not_begun', v_prepare_words || ' [code=') = v_prepare_words,
		'a code the 4000 byte limit cut is left out'
	);
	perform pg_temp.ctfpw_assert(
		public.qorpera_surface_coding_failure_words('CODING_CHECKS_FAILED', 'The check printed [code=E11] and stopped. Fix it and finish again.')
			= 'The check printed [code=E11] and stopped. Fix it and finish again.'
		and public.qorpera_surface_coding_failure_words('turn_failed', 'The coding turn ended without a submission.')
			= 'The coding turn ended without a submission.',
		'words without a code at their end stay as they are'
	);
	perform pg_temp.ctfpw_assert(
		public.qorpera_surface_coding_failure_words('executor-lease-expired', v_lost_agent) = v_lost
		and public.qorpera_surface_coding_failure_words('executor-lease-expired', v_lost_agent
			|| ' Commit bbbbbbbbbbbb was being handed in and may or may not have reached main. A follow-up hands it in again or confirms it.') = v_lost
		and public.qorpera_surface_coding_failure_words('executor-lease-expired', v_lost_agent
			|| ' Before it stopped, the session asked: Blue or green?') = v_lost || ' Before it stopped, it asked: Blue or green?',
		'a lost turn reads as lost contact, and keeps the question it asked'
	);
	perform pg_temp.ctfpw_assert(
		public.qorpera_surface_coding_failure_words('login_needs_sign_in', v_login
			|| ' The turn''s own report: The coding turn did not finish: bridge request failed (HTTP 502)') = v_login
		and public.qorpera_surface_coding_failure_words('login_unavailable', v_login) = v_login,
		'a login that cannot pay says only that'
	);
	perform pg_temp.ctfpw_assert(
		public.qorpera_surface_coding_failure_words('turn_failed', 'The coding turn did not finish: bridge request failed (HTTP 502)') = v_stopped
		and public.qorpera_surface_coding_failure_words('lower.case-code', 'The coding turn did not finish: refused [code=lower.case-code]') = v_stopped,
		'a run''s own error is never shown'
	);
	perform pg_temp.ctfpw_assert(
		public.qorpera_surface_coding_failure_words('CODING_PREPARE_UNFINISHED', ' [code=CODING_PREPARE_UNFINISHED]') = 'The assistant stopped before it finished.'
		and public.qorpera_surface_coding_failure_words(null, null) = 'The assistant stopped before it finished.',
		'a failure with no words still says something'
	);

	v_session := pg_temp.ctfpw_track(v_company, v_owner, 'plain-start');
	v_worker_id := pg_temp.ctfpw_queue(v_session);
	v_lease := pg_temp.ctfpw_lease(v_worker_id, 'preparing', clock_timestamp() + interval '10 minutes');
	perform pg_temp.ctfpw_assert(
		not exists (select 1 from public.qorpera_coding_session_turns turn
			join public.qorpera_wake_occurrences wake on wake.id = turn.occurrence_id
			where turn.worker_id = v_worker_id and wake.run_id is not null),
		'the turn has no run'
	);
	perform pg_temp.ctfpw_fail(v_worker_id, v_lease, v_start_words || ' [code=CODING_TURN_START_UNFINISHED]');
	select * into strict v_worker from public.qorpera_runtime_workers where id = v_worker_id;
	perform pg_temp.ctfpw_assert(
		v_worker.state = 'failed' and v_worker.result ->> 'reason' = 'CODING_TURN_START_UNFINISHED'
		and v_worker.result ->> 'summary' = v_start_words || ' [code=CODING_TURN_START_UNFINISHED]',
		'the worker''s result keeps the reason and the executor''s words: ' || v_worker.result::text
	);
	perform pg_temp.ctfpw_assert(
		(select outcome ->> 'reason' = 'CODING_TURN_START_UNFINISHED'
			from public.qorpera_coding_session_turns where worker_id = v_worker.id and sequence = v_worker.sequence)
		and (select body ->> 'code' = 'CODING_TURN_START_UNFINISHED' from public.qorpera_coding_session_events
			where worker_id = v_worker.id and kind = 'failed' order by id desc limit 1),
		'the turn''s outcome and the session''s card keep the reason'
	);
	perform pg_temp.ctfpw_assert(
		(select state = 'queued' and retry_count = 1 from public.qorpera_surface_sessions where id = v_session)
		and pg_temp.ctfpw_lines(v_session) = 'system: ' || v_start_words,
		'a turn that failed before its run began leaves its words without the code, and is tried again: '
			|| pg_temp.ctfpw_lines(v_session)
	);

	v_worker_id := pg_temp.ctfpw_queue(v_session);
	v_lease := pg_temp.ctfpw_lease(v_worker_id, 'preparing', clock_timestamp() + interval '10 minutes');
	perform pg_temp.ctfpw_fail(v_worker_id, v_lease, v_prepare_words || ' [code=CODE_HOST_STORAGE:TIMED_OUT]');
	select * into strict v_worker from public.qorpera_runtime_workers where id = v_worker_id;
	perform pg_temp.ctfpw_assert(
		v_worker.result ->> 'reason' = 'CODE_HOST_STORAGE:TIMED_OUT'
		and v_worker.result ->> 'summary' = v_prepare_words || ' [code=CODE_HOST_STORAGE:TIMED_OUT]',
		'the second failure''s reason reaches the worker''s result: ' || v_worker.result::text
	);
	perform pg_temp.ctfpw_assert(
		(select state = 'failed' and retry_count = 1 from public.qorpera_surface_sessions where id = v_session)
		and pg_temp.ctfpw_lines(v_session) = 'system: ' || v_start_words || ' | session: ' || v_prepare_words,
		'the failure that ends the track is the assistant''s message, without the code: ' || pg_temp.ctfpw_lines(v_session)
	);

	v_session := pg_temp.ctfpw_track(v_company, v_owner, 'plain-run-error');
	v_worker_id := pg_temp.ctfpw_queue(v_session);
	v_lease := pg_temp.ctfpw_lease(v_worker_id, 'running', clock_timestamp() + interval '10 minutes');
	perform pg_temp.ctfpw_fail(v_worker_id, v_lease, 'The coding turn did not finish: bridge request failed (HTTP 502)');
	select * into strict v_worker from public.qorpera_runtime_workers where id = v_worker_id;
	perform pg_temp.ctfpw_assert(
		v_worker.result ->> 'summary' = 'The coding turn did not finish: bridge request failed (HTTP 502)'
		and pg_temp.ctfpw_lines(v_session) = 'system: ' || v_stopped,
		'a run''s own error stays in the worker''s result and off the track: ' || pg_temp.ctfpw_lines(v_session)
	);

	v_session := pg_temp.ctfpw_track(v_company, v_owner, 'plain-lost');
	v_worker_id := pg_temp.ctfpw_queue(v_session);
	perform pg_temp.ctfpw_lease(v_worker_id, 'running', clock_timestamp() - interval '1 second');
	perform pg_temp.ctfpw_assert(
		pg_temp.ctfpw_service($q$select public.qorpera_claim_coding_session('exec-1436', 60)$q$) is null,
		'the call that finds the lost turn claims nothing'
	);
	select * into strict v_worker from public.qorpera_runtime_workers where id = v_worker_id;
	perform pg_temp.ctfpw_assert(
		v_worker.state = 'failed' and v_worker.result ->> 'reason' = 'executor-lease-expired'
		and v_worker.result ->> 'summary' = v_lost_agent,
		'the worker''s result of a lost turn is as it was: ' || coalesce(v_worker.result::text, 'none')
	);
	perform pg_temp.ctfpw_assert(
		(select state = 'queued' and retry_count = 1 from public.qorpera_surface_sessions where id = v_session)
		and pg_temp.ctfpw_lines(v_session) = 'system: ' || v_lost,
		'a lost turn reads as lost contact on the track, and is tried again: ' || pg_temp.ctfpw_lines(v_session)
	);

	v_session := pg_temp.ctfpw_track(v_company, v_owner, 'plain-sweep');
	v_worker_id := pg_temp.ctfpw_queue(v_session);
	update public.qorpera_surface_sessions set lease_expires_at = clock_timestamp() - interval '1 minute' where id = v_session;
	update public.qorpera_coding_sessions
	set created_at = clock_timestamp() - interval '31 minutes', updated_at = clock_timestamp() - interval '31 minutes'
	where worker_id = v_worker_id;
	perform pg_temp.ctfpw_service($q$select public.qorpera_surface_claim_pending_jobs_for_lane(16, 'sessions')$q$);
	perform pg_temp.ctfpw_assert(
		(select retry_count = 1 from public.qorpera_surface_sessions where id = v_session)
		and pg_temp.ctfpw_lines(v_session) = 'system: ' || v_again,
		'a turn nobody took reads as lost contact: ' || pg_temp.ctfpw_lines(v_session)
	);

	perform pg_temp.ctfpw_assert(
		(select count(*) = 0 from public.qorpera_surface_session_messages
			where profile_id = v_company
				and (body like '%[code=%' or body ilike '%executor%' or body ilike '%worker%' or body ilike '%lease%')),
		'no line on any of the tracks names a code, an executor, a worker or a lease'
	);
	perform pg_temp.ctfpw_assert(
		(select bool_and(
			position('Worker lease expired; automatically retrying session turn.' in pg_get_functiondef(target)) = 0
			and position('Session timed out after worker retry. Reply to retry.' in pg_get_functiondef(target)) = 0
			and position(v_again in pg_get_functiondef(target)) > 0
			and position(v_gave_up in pg_get_functiondef(target)) > 0
		) from unnest(array[v_sweep, v_lane]) as target),
		'both places that give up on a turn nobody took say so in plain words'
	);
	perform pg_temp.ctfpw_assert(
		pg_get_functiondef(v_sync) like '%qorpera_surface_coding_failure_words(p_worker.result ->> ''reason'', p_summary)%',
		'the track''s line is made where the completion is written to the track'
	);
	perform pg_temp.ctfpw_assert(
		not has_function_privilege('authenticated', v_words, 'execute')
		and not has_function_privilege('anon', v_words, 'execute')
		and not has_function_privilege('service_role', v_words, 'execute'),
		'the words are made inside the kernel only'
	);
end $$;

rollback;
