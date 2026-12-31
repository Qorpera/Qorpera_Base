-- @fixture 856_folder_company_creation.test.sql until "-- 4. No usable login"

create function pg_temp.yo_is(p_ok boolean, p_message text) returns void language plpgsql as $$
begin
	if not coalesce(p_ok, false) then raise exception 'yes_is_decided_once: %', p_message; end if;
end $$;
create function pg_temp.yo_as(p_role text) returns void language sql as $$
	select set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object('role', p_role, 'sub',
		case when p_role = 'authenticated' then '85600000-0000-4000-8000-000000000001' end))::text, true)::text::void
$$;
create function pg_temp.yo_company() returns uuid language sql as $$
	select (current_setting('qorpera_test.claim')::jsonb ->> 'profileId')::uuid
$$;
create function pg_temp.yo_surface(p_slug text, p_kind text, p_icon text) returns uuid language plpgsql as $$
declare v_id uuid;
begin
	perform pg_temp.yo_as('authenticated');
	v_id := (public.qorpera_create_surface(pg_temp.yo_company(), p_slug, p_slug, 'live_build', p_kind, p_icon, '#111111',
		null, null, false) ->> 'id')::uuid;
	update public.qorpera_surfaces set repository_key = 'surfaces/' || p_slug, live_head_sha = repeat('0', 40) where id = v_id;
	return v_id;
end $$;
create function pg_temp.yo_starts(p_surface uuid, p_title text) returns uuid language plpgsql as $$
begin
	perform pg_temp.yo_as('authenticated');
	return (public.qorpera_start_surface_session(p_surface, p_title, p_title) ->> 'id')::uuid;
end $$;
create function pg_temp.yo_runs(p_session uuid) returns uuid language plpgsql as $$
declare v_lease uuid := extensions.gen_random_uuid();
begin
	update public.qorpera_surface_sessions set state = 'running', lease_token = v_lease,
		lease_expires_at = clock_timestamp() + interval '5 minutes' where id = p_session;
	perform pg_temp.yo_as('service_role');
	return v_lease;
end $$;
create function pg_temp.yo_commits(p_session uuid, p_lease uuid, p_title text) returns uuid language sql as $$
	select (public.qorpera_native_surface_record_change(pg_temp.yo_company(), p_session, p_title, p_title, 'git_range', null,
		encode(extensions.digest(p_title, 'sha1'), 'hex'), '{}'::uuid[], array['index.html'], null, null, false, p_lease, null, null)
		->> 'changeId')::uuid
$$;
create function pg_temp.yo_told(p_session uuid, p_lease uuid) returns boolean language sql as $$
	select (public.qorpera_native_surface_read_session_turn(pg_temp.yo_company(), p_session, p_lease) ->> 'appliesDirectly')::boolean
$$;
create function pg_temp.yo_ends(p_session uuid, p_lease uuid) returns void language sql as $$
	select public.qorpera_surface_complete_session_turn(p_session, 'ready', 'Done.', null, null, null, p_lease)::text::void
$$;
create function pg_temp.yo_waits(p_session uuid) returns boolean language sql as $$
	select not exists (select 1 from public.qorpera_surface_jobs where session_id = p_session and kind = 'land_change')
		and exists (select 1 from public.qorpera_surface_changes where session_id = p_session and status = 'staged')
		and not exists (select 1 from public.qorpera_surface_changes where session_id = p_session and status <> 'staged')
$$;
create function pg_temp.yo_publishes(p_session uuid) returns boolean language sql as $$
	select exists (select 1 from public.qorpera_surface_jobs where session_id = p_session and kind = 'land_change'
		and payload @> '{"directApply":true,"autoPublish":true}')
$$;
create function pg_temp.yo_direct(p_surface uuid) returns boolean language plpgsql as $$
begin
	perform pg_temp.yo_as('authenticated');
	return (public.qorpera_get_surface_workspace(p_surface) #>> '{surface,directApply}')::boolean;
end $$;
create function pg_temp.yo_reconciles(p_surface uuid, p_session uuid, p_change uuid) returns jsonb language plpgsql as $$
declare
	v_job public.qorpera_surface_jobs%rowtype;
	v_hidden uuid;
begin
	update public.qorpera_surface_jobs set status = 'running' where session_id = p_session and kind = 'land_change' and status = 'queued'
	returning * into strict v_job;
	perform pg_temp.yo_as('service_role');
	perform public.qorpera_surface_complete_merge(v_job.id, 'conflicted', repeat('0', 40), null, p_change, array['index.html'],
		'Merge conflict', null, v_job.lease_token);
	select session_id into strict v_hidden from public.qorpera_surface_reconciliations
	where surface_id = p_surface and p_change = any(selected_change_ids);
	perform public.qorpera_record_surface_change(v_hidden, 'Reconciled', 'Reconciled', 'git_range', repeat('0', 40),
		encode(extensions.digest(p_session::text, 'sha1'), 'hex'), '{}'::uuid[], array['index.html'], null, null, true);
	return (select payload from public.qorpera_surface_jobs where surface_id = p_surface and kind = 'land_change'
		and status = 'queued' and payload ? 'reconciliationId' order by created_at desc limit 1);
end $$;

do $$
declare
	v_company uuid := pg_temp.yo_company();
	v_site uuid; v_shop uuid; v_board uuid; v_tool uuid;
	v_open uuid; v_later uuid; v_task uuid; v_change uuid; v_lease uuid; v_mission uuid; v_job jsonb;
begin
	update public.qorpera_surface_settings set enabled = true where singleton;

	v_site := pg_temp.yo_surface('site', 'custom', 'page');
	v_open := pg_temp.yo_starts(v_site, 'Prices');
	v_lease := pg_temp.yo_runs(v_open);
	perform pg_temp.yo_is(not pg_temp.yo_told(v_open, v_lease), 'a website session is told that its work waits');
	perform pg_temp.yo_commits(v_open, v_lease, 'Prices');
	perform pg_temp.yo_as('authenticated');
	perform public.qorpera_set_surface_figure(v_site, 'lighthouse');
	perform pg_temp.yo_is(public.qorpera_surface_is_direct_apply('live_build', 'code_repo', 'custom', 'site', 'figure:lighthouse'),
		'the figure alone would have made the website publish by itself');
	perform pg_temp.yo_as('service_role');
	perform pg_temp.yo_is(not pg_temp.yo_told(v_open, v_lease), 'a figure chosen while the session runs changes nothing for it');
	perform pg_temp.yo_ends(v_open, v_lease);
	perform pg_temp.yo_is(pg_temp.yo_waits(v_open), 'a website whose figure was chosen meanwhile still waits');
	perform pg_temp.yo_is(not pg_temp.yo_direct(v_site), 'the app shows it as one that waits');

	update public.qorpera_surface_sessions set updated_at = clock_timestamp() - interval '9 days' where id = v_open;
	perform pg_temp.yo_as('authenticated');
	perform public.qorpera_reply_surface_session(v_open, 'Make the price larger', true, null, 'queue');
	v_lease := pg_temp.yo_runs(v_open);
	perform pg_temp.yo_is(not pg_temp.yo_told(v_open, v_lease), 'a follow-up days later is told the same');
	perform pg_temp.yo_commits(v_open, v_lease, 'Larger price');
	perform pg_temp.yo_ends(v_open, v_lease);
	perform pg_temp.yo_is(pg_temp.yo_waits(v_open), 'and its work waits, the first part too');
	v_later := pg_temp.yo_starts(v_site, 'Footer');
	v_lease := pg_temp.yo_runs(v_later);
	perform pg_temp.yo_commits(v_later, v_lease, 'Footer');
	perform pg_temp.yo_ends(v_later, v_lease);
	perform pg_temp.yo_is(pg_temp.yo_waits(v_later), 'a new session after the figure waits as well');

	v_shop := pg_temp.yo_surface('shop', 'website', 'globe');
	v_open := pg_temp.yo_starts(v_shop, 'Shop');
	v_lease := pg_temp.yo_runs(v_open);
	v_change := pg_temp.yo_commits(v_open, v_lease, 'Shop');
	perform public.qorpera_propose_surface(v_company, 'shop', 'Shop', 'products', 'live_build', 'code_repo', p_kind => 'dashboard');
	perform pg_temp.yo_is((select surface_kind = 'dashboard' and not applies_directly from public.qorpera_surfaces where id = v_shop),
		'an agent may call a website a dashboard, and it still waits');
	perform pg_temp.yo_ends(v_open, v_lease);
	perform pg_temp.yo_is(pg_temp.yo_waits(v_open), 'work begun before the agent did so waits');
	perform pg_temp.yo_as('authenticated');
	perform public.qorpera_approve_surface_change(v_change, false);
	v_job := pg_temp.yo_reconciles(v_shop, v_open, v_change);
	perform pg_temp.yo_is(v_job @> '{"directApply":false,"autoPublish":false}',
		'a silent reconciliation lands what was approved and does not publish it: ' || coalesce(v_job::text, 'no job'));

	v_board := pg_temp.yo_surface('board', 'dashboard', 'chart');
	v_open := pg_temp.yo_starts(v_board, 'Board');
	v_lease := pg_temp.yo_runs(v_open);
	perform pg_temp.yo_is(pg_temp.yo_told(v_open, v_lease), 'a dashboard session is told that its work applies directly');
	v_change := pg_temp.yo_commits(v_open, v_lease, 'Board');
	perform pg_temp.yo_ends(v_open, v_lease);
	perform pg_temp.yo_is(pg_temp.yo_publishes(v_open) and pg_temp.yo_direct(v_board), 'a dashboard still applies directly');
	v_job := pg_temp.yo_reconciles(v_board, v_open, v_change);
	perform pg_temp.yo_is(v_job @> '{"directApply":true,"autoPublish":true}', 'also through a silent reconciliation');

	insert into public.qorpera_missions(profile_id, title, goal, contracts_path)
	values (v_company, 'Numbers', 'Numbers', 'missions/numbers.md') returning id into v_mission;
	v_task := pg_temp.yo_starts(v_board, 'Mission');
	update public.qorpera_surface_sessions set mission_id = v_mission where id = v_task;
	v_lease := pg_temp.yo_runs(v_task);
	perform pg_temp.yo_is(not pg_temp.yo_told(v_task, v_lease), 'work in a mission waits, also on a dashboard');
	v_change := pg_temp.yo_commits(v_task, v_lease, 'Mission');
	update public.qorpera_surface_sessions set mission_id = null where id = v_task;
	perform pg_temp.yo_ends(v_task, v_lease);
	perform pg_temp.yo_is(pg_temp.yo_waits(v_task), 'and still waits once it has left the mission');
	perform pg_temp.yo_is(not pg_temp.yo_direct(v_board), 'the app then lets a member say yes on the dashboard');
	perform pg_temp.yo_as('authenticated');
	perform public.qorpera_approve_surface_change(v_change, false);
	v_job := pg_temp.yo_reconciles(v_board, v_task, v_change);
	perform pg_temp.yo_is(v_job @> '{"directApply":false,"autoPublish":false}',
		'its reconciliation publishes no more than the member said: ' || coalesce(v_job::text, 'no job'));

	v_tool := pg_temp.yo_surface('tool', 'custom', 'star');
	v_open := pg_temp.yo_starts(v_tool, 'Tool');
	v_lease := pg_temp.yo_runs(v_open);
	perform pg_temp.yo_is(pg_temp.yo_told(v_open, v_lease), 'a custom tool applies directly');
	perform pg_temp.yo_commits(v_open, v_lease, 'Tool');
	update public.qorpera_surfaces set surface_kind = 'website' where id = v_tool;
	perform pg_temp.yo_is(not pg_temp.yo_told(v_open, v_lease), 'one that becomes a website begins to wait');
	perform pg_temp.yo_ends(v_open, v_lease);
	perform pg_temp.yo_is(pg_temp.yo_waits(v_open), 'also for the session that was open');
	update public.qorpera_surfaces set surface_kind = 'custom' where id = v_tool;
	perform pg_temp.yo_is((select not applies_directly from public.qorpera_surfaces where id = v_tool), 'and never stops waiting again');

	perform pg_temp.yo_is((select array_agg(proname::text) from pg_proc where pronamespace = 'public'::regnamespace
		and prosrc like '%qorpera_surface_is_direct_apply(%') = array['qorpera_surface_decide_yes'],
		'only the moment an interface is made may ask its kind; everything else reads applies_directly');
end $$;
