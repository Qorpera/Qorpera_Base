-- @fixture 1276_home_session_keeps_member_machine_awake.test.sql until "select set_config('qorpera_test.k6_first'"
create function pg_temp.mp_machine() returns public.qorpera_company_machines language sql as $$
	select * from pg_temp.k6_machine('carol-desktop')
$$;
create function pg_temp.mp_placement() returns public.qorpera_company_machine_placements language sql as $$
	select * from pg_temp.k6_placement('carol-desktop')
$$;
create function pg_temp.mp_custody(p_function text, p_more text default '') returns jsonb language plpgsql as $$
declare v jsonb; p public.qorpera_company_machine_placements := pg_temp.mp_placement();
begin
	execute format('select public.%I(%L, %L, %L, %L%s)', p_function, p.id, p.owner,
		public.qorpera_company_machine_binding_text(p.binding), p.machine_id_sha256, p_more) into v;
	return v;
end $$;
create function pg_temp.mp_listed() returns jsonb language sql as $$
	select entry from jsonb_array_elements(public.qorpera_list_executor_machines('mx-1276', repeat('6', 64))) entry
	where entry ->> 'placementId' = (pg_temp.mp_placement()).id::text
$$;
create function pg_temp.mp_told(p_containers boolean) returns jsonb language sql as $$
	select pg_temp.mp_custody('qorpera_record_company_machine_stop',
		format(', %L, %L, %L', (pg_temp.mp_placement()).boot_id, '[]', p_containers))
$$;
create function pg_temp.mp_member(p_action text) returns jsonb language sql as $$
	select pg_temp.k6_as_owner(format('select public.qorpera_member_manage_company_machine(%L, %L, %L)',
		(pg_temp.mp_machine()).profile_id, (pg_temp.mp_machine()).id, p_action))
$$;
create function pg_temp.mp_agent_stop() returns jsonb language sql as $$
	select public.qorpera_native_machine_manage(pg_temp.k6_binding(), '{"action":"stop","machine":"carol-desktop"}')
$$;
create function pg_temp.mp_serve(p_serving boolean) returns jsonb language sql as $$
	select public.qorpera_set_runtime_node_serving(node.id, p_serving, node.version, 'test 1471')
	from public.qorpera_runtime_nodes node where node.machine_id_sha256 = repeat('6', 64)
$$;
create function pg_temp.mp_sleep(p_containers boolean) returns void language plpgsql as $$
declare v jsonb;
begin
	perform pg_temp.k6_quiet('carol-desktop');
	perform set_config('session_replication_role', 'replica', true);
	update public.qorpera_company_machines set last_used_at = clock_timestamp() - interval '2 hours' where id = (pg_temp.mp_machine()).id;
	perform set_config('session_replication_role', 'origin', true);
	perform pg_temp.base_assert(pg_temp.mp_listed() -> 'sleepDue' = 'true' and pg_temp.mp_listed() -> 'mayPause' = 'true'
		and pg_temp.mp_listed() -> 'stopDue' = 'false', 'it is due to sleep, and may pause: ' || pg_temp.mp_listed()::text);
	v := pg_temp.mp_custody('qorpera_authorize_executor_machine', ', ''stop''');
	perform pg_temp.base_assert(v ->> 'intent' = 'stop', 'the executor may stop it: ' || v::text);
	v := pg_temp.mp_told(p_containers);
	perform pg_temp.base_assert(v ->> 'state' = 'recorded', 'what its stop ended is kept: ' || v::text);
	v := pg_temp.mp_custody('qorpera_suspend_company_machine');
	perform pg_temp.base_assert(v ->> 'state' = 'suspended', 'it gave its room back: ' || v::text);
	perform pg_temp.base_assert(pg_temp.mp_listed() -> 'mayPause' = 'true' and pg_temp.mp_listed() -> 'reserved' = 'false'
		and pg_temp.mp_listed() ->> 'asleepSince' is not null, 'asleep it may stay paused: ' || pg_temp.mp_listed()::text);
end $$;
create function pg_temp.mp_wake(p_boot uuid default '12760000-0000-4000-8000-0000000000b1') returns void language plpgsql as $$
declare v jsonb;
begin
	update public.qorpera_company_machines set desired_state = 'running', desired_by = 'member', wanted_at = clock_timestamp(),
		last_used_at = clock_timestamp(), updated_at = clock_timestamp() where id = (pg_temp.mp_machine()).id;
	update public.qorpera_company_machine_placements set stop_authorized_at = null where id = (pg_temp.mp_placement()).id;
	perform pg_temp.k6_observe();
	v := pg_temp.mp_custody('qorpera_authorize_executor_machine', ', ''run''');
	perform pg_temp.base_assert(v ->> 'intent' = 'run', 'the executor gets its room back: ' || v::text);
	v := pg_temp.k6_running('carol-desktop', p_boot);
	perform pg_temp.base_assert(v ->> 'state' = 'running'
		and (pg_temp.mp_placement()).boot_id = p_boot and (pg_temp.mp_placement()).running_at is not null,
		'it runs again in the boot it had: ' || v::text);
end $$;
create function pg_temp.mp_view() returns uuid language sql as $$
	select (public.qorpera_folder_view_open((pg_temp.mp_machine()).environment_id, '{"kind":"platform"}', 'test_machine',
		jsonb_build_object('companyMachineId', (pg_temp.mp_machine()).id, 'placementId', (pg_temp.mp_placement()).id,
			'bootId', (pg_temp.mp_placement()).boot_id)) ->> 'viewId')::uuid
$$;
create function pg_temp.mp_valid(p_view uuid) returns boolean language sql as $$
	select public.qorpera_folder_view_valid(view) from public.qorpera_folder_views view where view.id = p_view
$$;
create function pg_temp.mp_boots() returns jsonb language sql as $$
	select coalesce(jsonb_agg(jsonb_build_object('boot', right(boot.boot_id::text, 2), 'unpaused', boot.unpaused,
		'restarted', boot.restarted, 'by', boot.asked_by) order by boot.ready_at), '[]')
	from public.qorpera_company_machine_boots boot where boot.placement_id = (pg_temp.mp_placement()).id
$$;
create function pg_temp.mp_containers() returns public.qorpera_company_machine_container_stops language sql as $$
	select * from public.qorpera_company_machine_container_stops where machine_id = (pg_temp.mp_machine()).id
$$;

do $$
begin
	perform pg_temp.base_assert(pg_temp.mp_listed() -> 'mayPause' = 'true', '1: a task machine may pause');
	begin
		update public.qorpera_company_machines set lifetime = 'always-on' where id = (pg_temp.mp_machine()).id;
		raise exception using errcode = 'P1471', message = (pg_temp.mp_listed() -> 'mayPause')::text;
	exception when sqlstate 'P1471' then
		perform pg_temp.base_assert(sqlerrm = 'false', '1: an always-on machine never does');
	end;
	begin
		perform pg_temp.mp_member('stop');
		raise exception using errcode = 'P1471', message = (pg_temp.mp_listed() -> 'mayPause')::text;
	exception when sqlstate 'P1471' then
		perform pg_temp.base_assert(sqlerrm = 'false', '1: one that a member stopped is powered off');
	end;
	begin
		perform pg_temp.mp_agent_stop();
		raise exception using errcode = 'P1471', message = (pg_temp.mp_listed() -> 'mayPause')::text;
	exception when sqlstate 'P1471' then
		perform pg_temp.base_assert(sqlerrm = 'false', '1: one that its agent stopped is powered off');
	end;
	begin
		update public.qorpera_machine_executors set enabled = false where owner = 'mx-1276';
		raise exception using errcode = 'P1471', message = (pg_temp.mp_listed() -> 'mayPause')::text;
	exception when sqlstate 'P1471' then
		perform pg_temp.base_assert(sqlerrm = 'false', '1: nor one on an executor that is switched off');
	end;
	begin
		perform pg_temp.mp_serve(false);
		raise exception using errcode = 'P1471', message = (pg_temp.mp_listed() -> 'mayPause')::text;
	exception when sqlstate 'P1471' then
		perform pg_temp.base_assert(sqlerrm = 'false', '1: nor one on a node that is being emptied');
	end;
	begin
		update public.qorpera_machine_executors set policy = policy || '{"network":"qagent1"}' where owner = 'mx-1276';
		raise exception using errcode = 'P1471', message = (pg_temp.mp_listed() -> 'mayPause')::text;
	exception when sqlstate 'P1471' then
		perform pg_temp.base_assert(sqlerrm = 'false', '1: nor one in a place its executor no longer makes machines');
	end;
	begin
		set local session_replication_role = replica;
		insert into public.qorpera_company_execution_pauses(profile_id, paused_by_user_id)
		values ((pg_temp.mp_machine()).profile_id, '92400000-0000-4000-8000-000000000001');
		raise exception using errcode = 'P1471', message = (pg_temp.mp_listed() -> 'mayPause')::text;
	exception when sqlstate 'P1471' then
		perform pg_temp.base_assert(sqlerrm = 'false', '1: nor one of a paused company');
	end;
	begin
		update public.qorpera_company_machine_placements set retired_at = clock_timestamp() where id = (pg_temp.mp_placement()).id;
		perform pg_temp.base_assert((select not bool_or((entry -> 'mayPause')::boolean)
			from jsonb_array_elements(public.qorpera_list_executor_machines('mx-1276', repeat('6', 64))) entry),
			'1: nor a retired placement');
		raise exception using errcode = 'P1471', message = 'undo';
	exception when sqlstate 'P1471' then null;
	end;
end $$;

do $$
declare v jsonb; v_view uuid; v_later uuid; v_session uuid := extensions.gen_random_uuid(); v_first uuid; v_ended timestamptz;
	v_run uuid := (pg_temp.k6_binding() ->> 'runId')::uuid;
begin
	set local session_replication_role = replica;
	update public.qorpera_company_machines set started_conversation_run_id = v_run where id = (pg_temp.mp_machine()).id;
	set local session_replication_role = origin;
	v := pg_temp.k6_open('carol-desktop', v_session);
	perform pg_temp.base_assert(v ->> 'state' = 'authorized', '2: a run has its home open there: ' || v::text);
	v_view := pg_temp.mp_view();
	perform pg_temp.base_assert(pg_temp.mp_valid(v_view), '2: and the machine has its company folder');
	perform pg_temp.base_assert(pg_temp.mp_boots() = '[{"boot":"b1","unpaused":false,"restarted":false,"by":"member"}]',
		'2: it booted once: ' || pg_temp.mp_boots()::text);

	perform pg_temp.mp_sleep(true);
	v_first := (pg_temp.mp_containers()).id;
	v_ended := (pg_temp.mp_containers()).ended_at;
	perform pg_temp.base_assert(v_first is not null, '2: the containers its sleep stopped are kept to be told');
	update public.qorpera_company_machine_container_stops set told_run_id = v_run, told_at = clock_timestamp() where id = v_first;
	perform pg_temp.base_assert(pg_temp.mp_valid(v_view) is false, '2: its folder view ended with the sleep');
	perform pg_temp.base_assert(exists (select 1 from public.qorpera_company_home_sessions where id = v_session
		and closed_at is not null and close_reason = 'boot_ended'), '2: and so did the home session');

	perform pg_temp.mp_wake();
	perform pg_temp.base_assert(pg_temp.mp_boots() = '[{"boot":"b1","unpaused":false,"restarted":false,"by":"member"},
		{"boot":"b1","unpaused":true,"restarted":false,"by":"member"}]', '3: the wake in the same boot is recorded: ' || pg_temp.mp_boots()::text);
	perform pg_temp.base_assert((select boot.asked_at = (pg_temp.mp_machine()).wanted_at and boot.ready_at = (pg_temp.mp_placement()).running_at
		from public.qorpera_company_machine_boots boot where boot.unpaused), '3: with its own ask and its own time');
	perform pg_temp.k6_running('carol-desktop', '12760000-0000-4000-8000-0000000000b1');
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.mp_boots()) = 2, '3: marked again while it runs it adds nothing');
	perform pg_temp.base_assert((select state = 'open' and boot_id = (pg_temp.mp_placement()).boot_id and lease_until > clock_timestamp()
		from public.qorpera_folder_views where id = v_view) and pg_temp.mp_valid(v_view) is false,
		'3: a folder view from before the sleep, never closed, does not come back with its boot');
	v := pg_temp.k6_open('carol-desktop', v_session);
	perform pg_temp.base_assert(v ->> 'state' = 'refused' and v ->> 'reason' = 'HOME_SESSION_ENDED',
		'3: nor does a home session: ' || v::text);
	v := public.qorpera_folder_home_session_window(v_session);
	perform pg_temp.base_assert(v ->> 'state' = 'refused', '3: whose window the executor is refused: ' || v::text);
	v_later := pg_temp.mp_view();
	perform pg_temp.base_assert(v_later <> v_view and pg_temp.mp_valid(v_later)
		and (select state = 'closed' from public.qorpera_folder_views where id = v_view), '3: the folder starts anew, and the old view is closed');
	v := pg_temp.k6_open('carol-desktop', extensions.gen_random_uuid());
	perform pg_temp.base_assert(v ->> 'state' = 'authorized', '3: the run opens a new session: ' || v::text);

	v_ended := v_ended - interval '2 hours';
	update public.qorpera_company_machine_container_stops set ended_at = v_ended where id = v_first;
	perform pg_temp.mp_sleep(true);
	perform pg_temp.base_assert((pg_temp.mp_containers()).id = v_first and (pg_temp.mp_containers()).ended_at > v_ended + interval '1 hour'
		and (pg_temp.mp_containers()).told_run_id is null, '4: what a second sleep of the boot stopped is told as well');
	perform pg_temp.mp_wake();
	update public.qorpera_company_machine_container_stops set told_run_id = v_run, told_at = clock_timestamp() where id = v_first;
	perform pg_temp.mp_told(true);
	perform pg_temp.base_assert((pg_temp.mp_containers()).told_run_id is null, '4: a third time');
	update public.qorpera_company_machine_container_stops set told_run_id = v_run, told_at = clock_timestamp() where id = v_first;
	perform pg_temp.mp_told(true);
	perform pg_temp.base_assert((pg_temp.mp_containers()).told_run_id = v_run, '4: a stop that comes twice is told once');
end $$;

do $$
declare v jsonb;
begin
	perform pg_temp.mp_sleep(false);
	update public.qorpera_company_machines set desired_state = 'running', desired_by = 'member', wanted_at = clock_timestamp(),
		last_used_at = clock_timestamp(), updated_at = clock_timestamp() where id = (pg_temp.mp_machine()).id;
	update public.qorpera_company_machine_placements set stop_authorized_at = null where id = (pg_temp.mp_placement()).id;
	perform pg_temp.base_assert(pg_temp.mp_listed() -> 'reserved' = 'false' and pg_temp.mp_listed() -> 'stopDue' = 'false',
		'5: a wake that waits for room: ' || pg_temp.mp_listed()::text);
	v := pg_temp.mp_custody('qorpera_authorize_executor_machine', ', ''stop''');
	perform pg_temp.base_assert(v ->> 'intent' = 'stop', '5: the executor may power off what stayed paused: ' || v::text);
	perform pg_temp.base_assert((pg_temp.mp_machine()).desired_state = 'running' and (pg_temp.mp_machine()).desired_by = 'member'
		and (pg_temp.mp_placement()).stop_authorized_at is null, '5: and the wake is still asked for');
	perform pg_temp.mp_wake();
	v := pg_temp.mp_custody('qorpera_authorize_executor_machine', ', ''stop''');
	perform pg_temp.base_assert(v ->> 'reason' = 'MACHINE_IN_USE', '5: awake again it is stopped only when idle: ' || v::text);
	perform pg_temp.base_assert((pg_temp.mp_machine()).desired_state = 'running', '5: and stays wanted');
end $$;

do $$
declare v jsonb; v_boots jsonb; v_by text; v_boot integer := 1;
begin
	foreach v_by in array array['member', 'agent'] loop
		perform pg_temp.mp_sleep(false);
		perform case when v_by = 'member' then pg_temp.mp_member('stop') else pg_temp.mp_agent_stop() end;
		perform pg_temp.base_assert((pg_temp.mp_machine()).desired_state = 'stopped' and pg_temp.mp_listed() -> 'mayPause' = 'false',
			'6: asleep, it is stopped by the ' || v_by || ' and may stay paused no longer: ' || pg_temp.mp_listed()::text);
		v := pg_temp.mp_custody('qorpera_authorize_executor_machine', ', ''stop''');
		perform pg_temp.base_assert(v ->> 'intent' = 'stop', '6: the executor may power it off: ' || v::text);
		perform pg_temp.mp_member('start');
		perform pg_temp.base_assert((pg_temp.mp_machine()).desired_state = 'running' and pg_temp.mp_listed() -> 'mayPause' = 'false',
			'6: a start right after that stop, before the executor looked, still asks for a boot');
		update public.qorpera_company_machine_placements set stop_authorized_at = null where id = (pg_temp.mp_placement()).id;
		perform pg_temp.k6_observe();
		v := pg_temp.mp_custody('qorpera_authorize_executor_machine', ', ''run''');
		perform pg_temp.base_assert(v ->> 'intent' = 'run', '6: it gets its room: ' || v::text);
		v_boots := pg_temp.mp_boots();
		v := pg_temp.k6_running('carol-desktop', ('12760000-0000-4000-8000-0000000000b' || v_boot)::uuid);
		perform pg_temp.base_assert(v ->> 'state' = 'kept' and v ->> 'reason' = 'MACHINE_BOOT_DUE',
			'6: un-paused on a list from before the stop, it does not run in the boot it had: ' || v::text);
		perform pg_temp.base_assert((pg_temp.mp_placement()).running_at is null and (pg_temp.mp_placement()).boot_id is null
			and pg_temp.mp_boots() = v_boots and (pg_temp.mp_machine()).desired_state = 'running'
			and pg_temp.mp_listed() -> 'mayPause' = 'false', '6: no wake is recorded, and its start still asks for a boot');
		v_boot := v_boot + 1;
		perform pg_temp.k6_running('carol-desktop', ('12760000-0000-4000-8000-0000000000b' || v_boot)::uuid);
		perform pg_temp.base_assert(pg_temp.mp_listed() -> 'mayPause' = 'true', '6: a new boot does, and it may pause again');
	end loop;
end $$;

do $$
declare v jsonb; v_slept uuid := (pg_temp.mp_placement()).boot_id;
begin
	perform pg_temp.mp_sleep(false);
	delete from public.qorpera_company_machine_boots;
	perform pg_temp.mp_wake(v_slept);
	perform pg_temp.base_assert(pg_temp.mp_boots() = '[{"boot":"b3","unpaused":true,"restarted":false,"by":"member"}]',
		'6: paused so long that the rows of its boots are gone, its wake is still told from a boot: ' || pg_temp.mp_boots()::text);

	perform pg_temp.mp_sleep(false);
	delete from public.qorpera_company_machine_boots;
	perform pg_temp.mp_member('start');
	perform pg_temp.k6_observe();
	perform pg_temp.base_assert(pg_temp.mp_listed() -> 'mayPause' = 'true', '6: the executor lists it as one it may un-pause');
	v := pg_temp.mp_custody('qorpera_authorize_executor_machine', ', ''run''');
	perform pg_temp.base_assert(v ->> 'intent' = 'run', '6: and starts to wake it: ' || v::text);
	perform pg_temp.mp_member('stop');
	perform pg_temp.mp_member('start');
	v := pg_temp.k6_running('carol-desktop', v_slept);
	perform pg_temp.base_assert(v ->> 'state' = 'kept' and v ->> 'reason' = 'MACHINE_BOOT_DUE',
		'6: stopped and started meanwhile, it does not run in the boot it had, also when no row of that boot is left: ' || v::text);
	perform public.qorpera_suspend_company_machine(p.id, p.owner, public.qorpera_company_machine_binding_text(p.binding), p.machine_id_sha256)
	from pg_temp.mp_placement() p;
	v := pg_temp.k6_running('carol-desktop', v_slept);
	perform pg_temp.base_assert(v ->> 'reason' = 'MACHINE_BOOT_DUE', '6: nor after its stop is recorded once more: ' || v::text);
	v := pg_temp.k6_running('carol-desktop', '12760000-0000-4000-8000-0000000000b4');
	perform pg_temp.base_assert(v ->> 'state' = 'running' and (pg_temp.mp_placement()).slept_boot_id is null
		and pg_temp.mp_boots() = '[{"boot":"b4","unpaused":false,"restarted":false,"by":"member"}]',
		'6: a new boot runs, and is recorded as one: ' || pg_temp.mp_boots()::text);
end $$;

do $$
declare v jsonb;
begin
	perform pg_temp.mp_sleep(false);
	perform pg_temp.mp_serve(false);
	perform pg_temp.base_assert(pg_temp.mp_listed() -> 'mayPause' = 'false', '7: asleep on a node that is being emptied, it stays paused no longer');
	v := pg_temp.mp_custody('qorpera_authorize_executor_machine', ', ''stop''');
	perform pg_temp.base_assert(v ->> 'intent' = 'stop', '7: the executor may power it off there: ' || v::text);
	perform pg_temp.mp_serve(true);
	perform pg_temp.base_assert(pg_temp.mp_listed() -> 'mayPause' = 'true', '7: the node serves again, and it may pause');
end $$;

do $$
declare v_role text;
begin
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		perform pg_temp.base_assert(not has_function_privilege(v_role, 'public.qorpera_company_machine_may_pause('
			'public.qorpera_company_machines,public.qorpera_company_machine_placements,public.qorpera_machine_executors)', 'execute')
			and not has_table_privilege(v_role, 'public.qorpera_company_machine_boots', 'select'), '8: ' || v_role || ' reaches none of it');
	end loop;
	perform pg_temp.base_assert(has_function_privilege('service_role', 'public.qorpera_suspend_company_machine(uuid,text,text,text)', 'execute')
		and has_function_privilege('service_role', 'public.qorpera_list_executor_machines(text,text)', 'execute'),
		'8: the executor keeps its calls');
end $$;
rollback;
