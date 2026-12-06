-- @fixture 924_folder_runtime_base.test.sql until "-- The checks start here"

select pg_temp.base_claims('service_role');
select pg_temp.base_public_send(current_setting('qorpera_test.base_binding')::jsonb, 'progress', 'sc-ack') \g /dev/null

update public.qorpera_surface_settings set enabled = true;
update public.qorpera_site_settings set enabled = true, hosts_domain = 'qorpera.site', hosts_enabled = true;

select set_config('session_replication_role', 'replica', true);
insert into public.qorpera_company_cofounders(profile_id, environment_id, staff_agent_id, formation_id, created_by_user_id)
values ('92400000-0000-4000-8000-000000000010', '92400000-0000-4000-8000-000000000020',
	'92400000-0000-4000-8000-000000000030', '14460000-0000-4000-8000-0000000000f1', '92400000-0000-4000-8000-000000000001')
on conflict do nothing;
insert into public.qorpera_company_sites(id, profile_id, environment_id, slug, source_path, created_by_staff_agent_id, kind)
values ('14460000-0000-4000-8000-0000000005a1', '92400000-0000-4000-8000-000000000010',
	'92400000-0000-4000-8000-000000000020', 'brooks-app', 'apps/brooks', '92400000-0000-4000-8000-000000000030', 'files');
insert into public.qorpera_company_site_versions(id, site_id, state, run_id, call_id, staff_agent_id, first_publish,
	source_path, manifest_sha256, file_count, total_bytes, published_at)
select ('14460000-0000-4000-8000-0000000006a' || n)::uuid, '14460000-0000-4000-8000-0000000005a1', 'live',
	'14460000-0000-4000-8000-0000000006b1', 'call-' || n, '92400000-0000-4000-8000-000000000030', n = 1, 'apps/brooks',
	repeat('d', 64), 1, 10, clock_timestamp()
from generate_series(1, 2) as n;
insert into public.qorpera_surfaces(id, profile_id, slug, title, surface_group, archetype, status, source_kind, site_id,
	preview_mode, live_head_sha)
values
	('14460000-0000-4000-8000-0000000005b1', '92400000-0000-4000-8000-000000000010', 'brooks-app', 'Brooks App', 'products',
		'live_build', 'active', 'code_repo', '14460000-0000-4000-8000-0000000005a1', 'static_site', repeat('a', 40)),
	('14460000-0000-4000-8000-0000000005b2', '92400000-0000-4000-8000-000000000010', 'notes', 'Notes', 'operations',
		'ops', 'active', 'native_ops', null, 'none', null);
insert into public.qorpera_surface_sessions(id, profile_id, surface_id, title, prompt, state, created_by_user_id)
values
	('14460000-0000-4000-8000-0000000005c1', '92400000-0000-4000-8000-000000000010', '14460000-0000-4000-8000-0000000005b1',
		'Billing', 'Redo billing.', 'running', '92400000-0000-4000-8000-000000000001'),
	('14460000-0000-4000-8000-0000000005c2', '92400000-0000-4000-8000-000000000010', '14460000-0000-4000-8000-0000000005b1',
		'Gone', 'Gone.', 'discarded', '92400000-0000-4000-8000-000000000001'),
	('14460000-0000-4000-8000-0000000005c3', '92400000-0000-4000-8000-000000000010', '14460000-0000-4000-8000-0000000005b2',
		'Notes', 'Notes.', 'running', '92400000-0000-4000-8000-000000000001'),
	('14460000-0000-4000-8000-0000000005c4', '92400000-0000-4000-8000-000000000010', '14460000-0000-4000-8000-0000000005b1',
		'Open', 'Open it.', 'running', '92400000-0000-4000-8000-000000000001'),
	('14460000-0000-4000-8000-0000000005c5', '92400000-0000-4000-8000-000000000010', '14460000-0000-4000-8000-0000000005b1',
		'Fifth', 'Fifth.', 'running', '92400000-0000-4000-8000-000000000001'),
	('14460000-0000-4000-8000-0000000005c6', '92400000-0000-4000-8000-000000000010', '14460000-0000-4000-8000-0000000005b1',
		'Sixth', 'Sixth.', 'running', '92400000-0000-4000-8000-000000000001');

insert into public.qorpera_company_machines(id, profile_id, environment_id, name, purpose, started_by_staff_agent_id,
	started_by_run_id, started_by_receipt_id, requested_by_user_id, cpus, memory_bytes, disk_bytes, image, lifetime,
	desired_state, desired_by, last_used_at)
values ('14460000-0000-4000-8000-0000000007a1', '92400000-0000-4000-8000-000000000010',
	'92400000-0000-4000-8000-000000000020', 'open-try', 'Try it.', '92400000-0000-4000-8000-000000000030', null, null,
	'92400000-0000-4000-8000-000000000001', 2, 4294967296, 42949672960, 'standard', 'task', 'running', 'member',
	clock_timestamp() - interval '1 hour');
insert into public.qorpera_company_machine_placements(id, machine_id, profile_id, owner, machine_id_sha256, binding,
	instance_sha256, running_at, boot_id)
values ('14460000-0000-4000-8000-0000000007b1', '14460000-0000-4000-8000-0000000007a1',
	'92400000-0000-4000-8000-000000000010', 'mx-1446', repeat('8', 64), '{"providerId": "machine-1446"}', repeat('1', 64),
	clock_timestamp(), '14460000-0000-4000-8000-0000000007c1');
insert into public.qorpera_runtime_machine_allocations(id, profile_id, company_machine_placement_id, provider_adapter,
	instance_sha256, reserved_at)
values ('14460000-0000-4000-8000-0000000007b1', '92400000-0000-4000-8000-000000000010',
	'14460000-0000-4000-8000-0000000007b1', 'lxd', repeat('1', 64), clock_timestamp());
insert into public.qorpera_runtime_node_demands(allocation_id, node_id, provider_kind, provider_id, policy_sha256, cpu_millis,
	memory_bytes, reserved_at)
values ('14460000-0000-4000-8000-0000000007b1', '14460000-0000-4000-8000-0000000007d1', 'machine', 'machine-1446',
	repeat('4', 64), 2000, 4294967296, clock_timestamp());
insert into public.qorpera_surface_session_computers(surface_session_id, profile_id, machine_id, target, started_by_user_id,
	created_at, updated_at)
values ('14460000-0000-4000-8000-0000000005c4', '92400000-0000-4000-8000-000000000010',
	'14460000-0000-4000-8000-0000000007a1', 'live', '92400000-0000-4000-8000-000000000001', clock_timestamp(),
	clock_timestamp());
select set_config('session_replication_role', 'origin', true);

create function pg_temp.sc_try(p_sql text) returns text language plpgsql as $$
declare v jsonb;
begin
	execute p_sql into v;
	return 'ok:' || v::text;
exception when others then
	return sqlstate || ':' || sqlerrm;
end $$;
grant execute on function pg_temp.sc_try(text) to authenticated, service_role;
create function pg_temp.sc_answer(p_result text) returns jsonb language sql as $$
	select case when p_result like 'ok:%' then substring(p_result from 4)::jsonb end
$$;
create function pg_temp.sc_user(p_who text) returns uuid language sql immutable as $$
	select case p_who when 'owner' then '92400000-0000-4000-8000-000000000001' when 'contributor' then
		'92400000-0000-4000-8000-000000000002' when 'viewer' then '92400000-0000-4000-8000-000000000003'
		when 'admin' then '92400000-0000-4000-8000-000000000004' else '92400000-0000-4000-8000-000000000005' end::uuid
$$;
create function pg_temp.sc_id(p_suffix text) returns uuid language sql immutable as $$
	select ('14460000-0000-4000-8000-000000000' || p_suffix)::uuid
$$;
create function pg_temp.sc_as(p_who text, p_sql text) returns text language plpgsql as $$
declare v text;
begin
	perform pg_temp.base_claims('authenticated', pg_temp.sc_user(p_who));
	set local role authenticated;
	v := pg_temp.sc_try(p_sql);
	reset role;
	perform pg_temp.base_claims('service_role');
	return v;
end $$;
create function pg_temp.sc_service(p_sql text) returns text language plpgsql as $$
declare v text;
begin
	perform pg_temp.base_claims('service_role');
	set local role service_role;
	v := pg_temp.sc_try(p_sql);
	reset role;
	return v;
end $$;
create function pg_temp.sc_start(p_who text, p_session text, p_target text) returns text language sql as $$
	select pg_temp.sc_as(p_who, format('select public.qorpera_member_start_session_computer(%L, %L, %L)',
		'92400000-0000-4000-8000-000000000010', pg_temp.sc_id(p_session), p_target))
$$;
create function pg_temp.sc_stop(p_who text, p_session text, p_action text) returns text language sql as $$
	select pg_temp.sc_as(p_who, format('select public.qorpera_member_stop_session_computer(%L, %L, %L)',
		'92400000-0000-4000-8000-000000000010', pg_temp.sc_id(p_session), p_action))
$$;
create function pg_temp.sc_list(p_who text, p_session text) returns text language sql as $$
	select pg_temp.sc_as(p_who, format('select public.qorpera_list_session_computer(%L, %L)',
		'92400000-0000-4000-8000-000000000010', pg_temp.sc_id(p_session)))
$$;
create function pg_temp.sc_refused(p_schema text, p_reason text) returns text language sql as $$
	select 'ok:' || jsonb_build_object('schema', p_schema, 'state', 'refused', 'reason', p_reason)::text
$$;
create function pg_temp.sc_link(p_session text) returns public.qorpera_surface_session_computers language sql as $$
	select * from public.qorpera_surface_session_computers where surface_session_id = pg_temp.sc_id(p_session)
$$;
create function pg_temp.sc_machine(p_id uuid) returns public.qorpera_company_machines language sql as $$
	select * from public.qorpera_company_machines where id = p_id
$$;
create function pg_temp.sc_begin(p_who text, p_session text default '5c4', p_machine text default '7a1') returns text
language plpgsql as $$
begin
	update public.qorpera_company_machine_desktop_starts set begun_at = begun_at - interval '6 seconds'
	where machine_id = pg_temp.sc_id(p_machine);
	return pg_temp.sc_as(p_who, format('select public.qorpera_member_session_computer_open_begin(%L, %L, %L)',
		'92400000-0000-4000-8000-000000000010', pg_temp.sc_id(p_machine), pg_temp.sc_id(p_session)));
end $$;
create function pg_temp.sc_auth(p_start uuid) returns text language sql as $$
	select pg_temp.sc_service(format('select public.qorpera_member_machine_desktop_start_authority(%L, %L, %L)', p_start,
		'mx-1446', 'machine-1446'))
$$;
create function pg_temp.sc_check(p_start uuid, p_boot text default '7c1') returns text language sql as $$
	select pg_temp.sc_service(format('select public.qorpera_member_session_computer_open_check(%L, %L, %L)', p_start,
		pg_temp.sc_id('7b1'), pg_temp.sc_id(p_boot)))
$$;
create function pg_temp.sc_start_row(p_start uuid) returns public.qorpera_company_machine_desktop_starts language sql as $$
	select * from public.qorpera_company_machine_desktop_starts where id = p_start
$$;
create function pg_temp.sc_cofounder() returns uuid language sql as $$
	select staff_agent_id from public.qorpera_company_cofounders where profile_id = '92400000-0000-4000-8000-000000000010'
$$;
create function pg_temp.sc_observe() returns void language plpgsql as $$
declare v_context jsonb := public.qorpera_runtime_node_inventory_context('14460000-0000-4000-8000-000000000410');
begin
	perform public.qorpera_observe_runtime_node_inventory(jsonb_build_object('schema','qorpera.runtime-node-observation/v1',
		'nodeId','14460000-0000-4000-8000-000000000410','machineIdSha256',repeat('c',64),'observationId',extensions.gen_random_uuid(),
		'observedAt',to_char(clock_timestamp() at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
		'cpuMillis',16000,'memoryBytes',68719476736,'state','ready'),v_context ->> 'contextSha256',
		jsonb_build_object('schema','qorpera.runtime-node-inventory/v1','bootId',extensions.gen_random_uuid(),'entries',
			coalesce((select jsonb_agg(jsonb_build_object('project','machines','name','m-' || replace(a ->> 'allocationId','-',''),
				'physicalId',a ->> 'allocationId','type','virtual-machine','state','running','configurationSha256',repeat('7',64),
				'cpuMillis',(a ->> 'cpuMillis')::bigint,'memoryBytes',(a ->> 'memoryBytes')::bigint,'allocation',a,'category','managed','reason',null))
				from jsonb_array_elements(v_context -> 'allocations') a),'[]'::jsonb)));
end
$$;

do $$
begin
	perform pg_temp.base_assert(pg_temp.sc_start('viewer', '5c1', 'session') = '42501:Company is unavailable', '1: a viewer');
	perform pg_temp.base_assert(pg_temp.sc_start('outsider', '5c1', 'session') = '42501:Company is unavailable',
		'1: an outsider');
	perform pg_temp.base_assert(pg_temp.sc_start('owner', '5c1', 'preview') = '22023:Session computer start is invalid',
		'1: an unknown target');
	perform pg_temp.base_assert(pg_temp.sc_start('owner', '5c2', 'session') = '42501:Session is unavailable',
		'1: a discarded session');
	perform pg_temp.base_assert(pg_temp.sc_start('owner', '5c3', 'session')
		= pg_temp.sc_refused('qorpera.session-computer/v1', 'SITE_UNAVAILABLE'), '1: an interface without a website');
	perform pg_temp.base_assert(pg_temp.sc_service(format('select public.qorpera_member_start_session_computer(%L, %L, %L)',
		'92400000-0000-4000-8000-000000000010', pg_temp.sc_id('5c1'), 'session')) like '42501:%', '1: the service role');
	perform pg_temp.base_assert(pg_temp.sc_start('owner', '5c1', 'session')
			= pg_temp.sc_refused('qorpera.session-computer/v1', 'MACHINES_UNAVAILABLE')
		and (pg_temp.sc_link('5c1')).machine_id is null
		and not exists (select 1 from public.qorpera_company_machines where name like 'brooks-app-try%'),
		'1: no node, nothing kept: ' || pg_temp.sc_start('owner', '5c1', 'session'));
end $$;

do $$
declare v_policy jsonb := jsonb_build_object('providerId','machine-1446b','providerPolicySha256',repeat('f',64),'project','machines',
	'imageFingerprint',repeat('a',64),'bootstrapSha256',repeat('b',64),'storagePool','machines','network','qagent0');
begin
	perform public.qorpera_configure_runtime_node(jsonb_build_object('schema','qorpera.runtime-node-policy/v1',
		'nodeId','14460000-0000-4000-8000-000000000410','machineIdSha256',repeat('c',64),'label','machine-a','cpuMillis',16000,
		'memoryBytes',68719476736,'headroomCpuMillis',2000,'headroomMemoryBytes',8589934592,'standardCpuMillis',2000,
		'standardMemoryBytes',4294967296,'enabled',true),0);
	perform public.qorpera_enroll_runtime_node_inventory(jsonb_build_object('schema','qorpera.runtime-node-inventory-policy/v1',
		'nodeId','14460000-0000-4000-8000-000000000410','host',jsonb_build_object('machineIdSha256',repeat('c',64),
		'socketPath','/var/snap/lxd/common/lxd/unix.socket','socketGid',0,'certificateSha256',repeat('e',64),'serverName','lxd',
		'serverVersion','6.9','architecture','x86_64'),'operatingCpuMillis',500,'operatingMemoryBytes',536870912,'infrastructure','[]'::jsonb));
	perform pg_temp.sc_observe();
	perform public.qorpera_enroll_runtime_node_provider('14460000-0000-4000-8000-000000000410', repeat('c',64), 'machine',
		'machine-1446b', repeat('f',64), 8000, 34359738368);
	perform public.qorpera_configure_machine_executor('mx-1446b', repeat('c',64), true, v_policy, 322122547200);
end $$;

do $$
declare v jsonb; v_machine public.qorpera_company_machines; v_first uuid;
begin
	perform pg_temp.sc_observe();
	v := pg_temp.sc_answer(pg_temp.sc_start('contributor', '5c1', 'session'));
	perform pg_temp.base_assert(v ->> 'state' = 'started' and v ->> 'target' = 'session'
		and v ->> 'staffAgentId' = pg_temp.sc_cofounder()::text
		and v -> 'machine' ->> 'name' = 'brooks-app-try', '2: started: ' || coalesce(v::text, 'null'));
	v_first := (v -> 'machine' ->> 'machineId')::uuid;
	v_machine := pg_temp.sc_machine(v_first);
	perform pg_temp.base_assert(v_machine.cpus = 2 and v_machine.memory_bytes = 4294967296
		and v_machine.disk_bytes = 42949672960 and v_machine.lifetime = 'task' and v_machine.image = 'standard'
		and v_machine.desired_state = 'running' and v_machine.desired_by = 'member'
		and v_machine.started_by_run_id is null and v_machine.started_by_receipt_id is null
		and v_machine.requested_by_user_id = pg_temp.sc_user('contributor')
		and v_machine.purpose like 'Desktop computer to try Brooks App from a coding session, started by %',
		'2: the row: ' || to_jsonb(v_machine)::text);
	perform pg_temp.base_assert((pg_temp.sc_link('5c1')).machine_id = v_first and (pg_temp.sc_link('5c1')).target = 'session'
		and (pg_temp.sc_link('5c1')).started_by_user_id = pg_temp.sc_user('contributor'), '2: the link');

	v := pg_temp.sc_answer(pg_temp.sc_start('owner', '5c1', 'live'));
	perform pg_temp.base_assert(v ->> 'state' = 'existing' and (v -> 'machine' ->> 'machineId')::uuid = v_first
		and v ->> 'target' = 'live' and (pg_temp.sc_link('5c1')).target = 'live'
		and (select count(*) from public.qorpera_company_machines where name like 'brooks-app-try%') = 1,
		'3: one machine per session, its target switched: ' || coalesce(v::text, 'null'));

	v := pg_temp.sc_answer(pg_temp.sc_list('viewer', '5c1'));
	perform pg_temp.base_assert(v ->> 'schema' = 'qorpera.session-computer-list/v1' and v ->> 'target' = 'live'
		and v ->> 'surfaceSessionId' = pg_temp.sc_id('5c1')::text
		and v ->> 'staffAgentId' = pg_temp.sc_cofounder()::text
		and (v ->> 'canWake')::boolean = false and jsonb_array_length(v -> 'machines') = 1
		and v -> 'machines' -> 0 ->> 'machineId' = v_first::text
		and (v -> 'machines' -> 0 ->> 'desktopCapable')::boolean, '4: the viewer''s list: ' || coalesce(v::text, 'null'));
	perform pg_temp.base_assert(pg_temp.sc_list('outsider', '5c1') = '42501:Company is unavailable', '4: an outsider''s list');
	v := pg_temp.sc_answer(pg_temp.sc_list('owner', '5c3'));
	perform pg_temp.base_assert(jsonb_array_length(v -> 'machines') = 0 and v -> 'staffAgentId' = 'null'::jsonb
		and (v ->> 'canWake')::boolean, '4: a session without a machine: ' || coalesce(v::text, 'null'));

	perform pg_temp.base_assert(pg_temp.sc_stop('viewer', '5c1', 'stop') = '42501:Company is unavailable', '5: a viewer stops');
	perform pg_temp.base_assert(pg_temp.sc_stop('owner', '5c1', 'halt') = '22023:Session computer stop is invalid',
		'5: an unknown action');
	v := pg_temp.sc_answer(pg_temp.sc_stop('owner', '5c1', 'stop'));
	perform pg_temp.base_assert(v ->> 'state' = 'ok' and (pg_temp.sc_machine(v_first)).desired_state = 'stopped',
		'5: asleep: ' || coalesce(v::text, 'null'));
	v := pg_temp.sc_answer(pg_temp.sc_start('owner', '5c1', 'session'));
	perform pg_temp.base_assert(v ->> 'state' = 'existing' and (pg_temp.sc_machine(v_first)).desired_state = 'running',
		'5: woken by a start: ' || coalesce(v::text, 'null'));
	v := pg_temp.sc_answer(pg_temp.sc_stop('admin', '5c1', 'delete'));
	perform pg_temp.base_assert(v ->> 'state' = 'ok' and (pg_temp.sc_machine(v_first)).desired_state = 'deleted',
		'6: deleted: ' || coalesce(v::text, 'null'));
	perform pg_temp.base_assert(pg_temp.sc_stop('owner', '5c1', 'stop') = 'ok:'
		|| jsonb_build_object('schema', 'qorpera.session-computer-stop/v1', 'state', 'none')::text, '6: nothing to stop');
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.sc_answer(pg_temp.sc_list('owner', '5c1')) -> 'machines') = 0,
		'6: a deleted machine is not listed');
	perform pg_temp.base_assert(pg_temp.sc_start('owner', '5c1', 'session')
		= pg_temp.sc_refused('qorpera.session-computer/v1', 'START_TOO_SOON'), '7: one new machine a minute');
	update public.qorpera_surface_session_computers set created_at = created_at - interval '2 minutes'
	where surface_session_id = pg_temp.sc_id('5c1');
	perform pg_temp.sc_observe();
	v := pg_temp.sc_answer(pg_temp.sc_start('owner', '5c1', 'session'));
	perform pg_temp.base_assert(v ->> 'state' = 'started' and (v -> 'machine' ->> 'machineId')::uuid <> v_first
		and v -> 'machine' ->> 'name' like 'brooks-app-try%'
		and (pg_temp.sc_link('5c1')).machine_id = (v -> 'machine' ->> 'machineId')::uuid,
		'7: a new machine after a minute: ' || coalesce(v::text, 'null'));
end $$;

do $$
declare v text; v_start uuid; v_answer jsonb; v_row public.qorpera_company_machine_desktop_starts;
begin
	perform pg_temp.base_assert(pg_temp.sc_begin('owner')
		= pg_temp.sc_refused('qorpera.member-machine-desktop-start/v1', 'SITE_NOT_LIVE')
		and not exists (select 1 from public.qorpera_company_machine_desktop_starts where machine_id = pg_temp.sc_id('7a1')),
		'8: a site never published');
	set local session_replication_role = replica;
	update public.qorpera_company_sites set current_version_id = pg_temp.sc_id('6a1') where id = pg_temp.sc_id('5a1');
	set local session_replication_role = origin;
	perform pg_temp.base_assert(pg_temp.sc_begin('viewer') = '42501:Machine desktop is unavailable', '8: a viewer');
	perform pg_temp.base_assert(pg_temp.sc_begin('owner', '5c1')
		= pg_temp.sc_refused('qorpera.member-machine-desktop-start/v1', 'SESSION_COMPUTER_GONE'),
		'8: another session''s machine');
	v := pg_temp.sc_begin('contributor');
	v_start := (pg_temp.sc_answer(v) ->> 'startId')::uuid;
	v_row := pg_temp.sc_start_row(v_start);
	perform pg_temp.base_assert(v_row.open_session_id = pg_temp.sc_id('5c4') and v_row.open_site_host = 'brooks-app.qorpera.site'
		and v_row.open_site_version_id is null and v_row.open_path is null and v_row.open_generation is not null,
		'8: the live site: ' || v);
	v_answer := pg_temp.sc_answer(pg_temp.sc_auth(v_start));
	perform pg_temp.base_assert(v_answer ->> 'state' = 'authorized' and (v_answer ->> 'openSite')::boolean
		and (v_answer ->> 'served')::boolean and not v_answer ? 'open', '9: the executor''s read: ' || coalesce(v_answer::text, 'null'));
	perform pg_temp.base_assert(pg_temp.sc_check(v_start, '7c9') = pg_temp.sc_refused(
		'qorpera.member-session-computer-open-check/v1', 'MACHINE_BOOT_CHANGED'), '10: another boot');
	perform pg_temp.base_assert(pg_temp.sc_check(v_start) = '42501:Machine desktop open is unavailable', '10: checked once');
	update public.qorpera_company_machine_desktop_starts set open_checked_at = null where id = v_start;
	v_answer := pg_temp.sc_answer(pg_temp.sc_check(v_start));
	perform pg_temp.base_assert(v_answer ->> 'state' = 'ok' and v_answer ->> 'url' = 'https://brooks-app.qorpera.site/'
		and v_answer ->> 'pass' ~ '^[A-Za-z0-9_-]{43}$'
		and exists (select 1 from public.qorpera_company_site_member_passes as pass
			where pass.site_id = pg_temp.sc_id('5a1') and pass.user_id = pg_temp.sc_user('contributor')
				and pass.host = 'brooks-app.qorpera.site' and pass.version_id is null
				and pass.pass_sha256 = encode(extensions.digest(v_answer ->> 'pass', 'sha256'), 'hex')),
		'10: the url and a pass for it: ' || coalesce(v_answer::text, 'null'));
	perform pg_temp.base_assert(pg_temp.sc_as('owner', format(
		'select public.qorpera_member_session_computer_open_check(%L, %L, %L)', v_start, pg_temp.sc_id('7b1'),
		pg_temp.sc_id('7c1'))) like '42501:%', '10: a member may not check');
end $$;

do $$
declare v text; v_start uuid; v_row public.qorpera_company_machine_desktop_starts; v_change uuid := pg_temp.sc_id('8a1');
begin
	update public.qorpera_surface_session_computers set target = 'session' where surface_session_id = pg_temp.sc_id('5c4');
	v := pg_temp.sc_begin('owner');
	v_row := pg_temp.sc_start_row((pg_temp.sc_answer(v) ->> 'startId')::uuid);
	perform pg_temp.base_assert(v_row.open_site_host = 'brooks-app.qorpera.site' and v_row.open_site_version_id is null,
		'11: a session with no changes opens the live site: ' || v);
	set local session_replication_role = replica;
	insert into public.qorpera_surface_changes(id, profile_id, surface_id, session_id, seq, title, status, head_sha)
	values (v_change, '92400000-0000-4000-8000-000000000010', pg_temp.sc_id('5b1'), pg_temp.sc_id('5c4'), 1, 'Billing',
		'staged', repeat('2', 40));
	set local session_replication_role = origin;
	perform pg_temp.base_assert(pg_temp.sc_begin('owner')
		= pg_temp.sc_refused('qorpera.member-machine-desktop-start/v1', 'PREVIEW_NOT_READY'), '11: a preview on its way');
	set local session_replication_role = replica;
	update public.qorpera_surface_previews set status = 'ready', site_version_id = pg_temp.sc_id('6a2')
	where surface_id = pg_temp.sc_id('5b1') and selected_change_ids = array[v_change];
	set local session_replication_role = origin;
	v := pg_temp.sc_begin('owner');
	v_start := (pg_temp.sc_answer(v) ->> 'startId')::uuid;
	v_row := pg_temp.sc_start_row(v_start);
	perform pg_temp.base_assert(v_row.open_site_host = 'brooks-app--p0.qorpera.site'
		and v_row.open_site_version_id = pg_temp.sc_id('6a2'), '11: the track preview: ' || v);
	update public.qorpera_surface_session_computers set surface_session_id = pg_temp.sc_id('5c3')
	where surface_session_id = pg_temp.sc_id('5c4');
	perform pg_temp.base_assert(pg_temp.sc_auth(v_start) = pg_temp.sc_refused(
		'qorpera.member-machine-desktop-start-authority/v1', 'SESSION_COMPUTER_GONE'), '12: the machine no longer the session''s');
	raise exception 'sc-rollback';
exception when raise_exception then
	if sqlerrm <> 'sc-rollback' then raise; end if;
end $$;

do $$
begin
	perform pg_temp.base_error($sql$insert into public.qorpera_company_machine_desktop_starts(id, machine_id, user_id, begun_at,
		open_path, open_generation, open_session_id, open_site_host)
		values (gen_random_uuid(), '14460000-0000-4000-8000-0000000007a1', '92400000-0000-4000-8000-000000000001', now(),
			'apps/brooks', 0, '14460000-0000-4000-8000-0000000005c4', 'brooks-app.qorpera.site')$sql$, '23514');
	perform pg_temp.base_error($sql$insert into public.qorpera_company_machine_desktop_starts(id, machine_id, user_id, begun_at,
		open_generation, open_session_id)
		values (gen_random_uuid(), '14460000-0000-4000-8000-0000000007a1', '92400000-0000-4000-8000-000000000001', now(), 0,
			'14460000-0000-4000-8000-0000000005c4')$sql$, '23514');
	perform pg_temp.base_assert(not has_table_privilege('authenticated', 'public.qorpera_surface_session_computers', 'select')
		and not has_table_privilege('service_role', 'public.qorpera_surface_session_computers', 'select')
		and not has_table_privilege('anon', 'public.qorpera_surface_session_computers', 'select'), '13: the link is the functions''');
	perform pg_temp.base_assert(
		has_function_privilege('authenticated', 'public.qorpera_member_start_session_computer(uuid,uuid,text)', 'execute')
		and has_function_privilege('authenticated', 'public.qorpera_member_stop_session_computer(uuid,uuid,text)', 'execute')
		and has_function_privilege('authenticated', 'public.qorpera_list_session_computer(uuid,uuid)', 'execute')
		and has_function_privilege('authenticated', 'public.qorpera_member_session_computer_open_begin(uuid,uuid,uuid)', 'execute')
		and not has_function_privilege('service_role', 'public.qorpera_member_start_session_computer(uuid,uuid,text)', 'execute')
		and not has_function_privilege('anon', 'public.qorpera_member_start_session_computer(uuid,uuid,text)', 'execute')
		and has_function_privilege('service_role', 'public.qorpera_member_session_computer_open_check(uuid,uuid,uuid)', 'execute')
		and not has_function_privilege('authenticated', 'public.qorpera_member_session_computer_open_check(uuid,uuid,uuid)', 'execute')
		and not has_function_privilege('authenticated',
			'public.qorpera_session_computer_site(public.qorpera_surface_sessions,text)', 'execute')
		and not has_function_privilege('service_role',
			'public.qorpera_session_computer_site(public.qorpera_surface_sessions,text)', 'execute'), '13: the grants');
end $$;

do $$
declare v jsonb;
begin
	perform pg_temp.sc_observe();
	v := pg_temp.sc_answer(pg_temp.sc_start('owner', '5c5', 'live'));
	perform pg_temp.base_assert(v ->> 'state' = 'started', '14: a third session machine: ' || coalesce(v::text, 'null'));
	perform pg_temp.base_assert(pg_temp.sc_start('owner', '5c6', 'live')
		= pg_temp.sc_refused('qorpera.session-computer/v1', 'SESSION_COMPUTERS_FULL')
		and (pg_temp.sc_link('5c6')).machine_id is null, '14: a fourth is refused, nothing kept');
	perform pg_temp.base_assert((pg_temp.sc_answer(pg_temp.sc_start('owner', '5c5', 'session')) ->> 'state') = 'existing',
		'14: a session at the cap still gets its own machine');
	perform pg_temp.sc_stop('owner', '5c5', 'stop');
	perform pg_temp.sc_observe();
	perform pg_temp.base_assert((pg_temp.sc_answer(pg_temp.sc_start('owner', '5c6', 'live')) ->> 'state') = 'started',
		'14: one put to sleep frees its place');
	perform pg_temp.base_assert(pg_temp.sc_start('owner', '5c5', 'live')
		= pg_temp.sc_refused('qorpera.session-computer/v1', 'SESSION_COMPUTERS_FULL')
		and (pg_temp.sc_machine((pg_temp.sc_link('5c5')).machine_id)).desired_state = 'stopped',
		'14: an asleep one is not woken past the cap');
	raise exception 'sc-rollback';
exception when raise_exception then
	if sqlerrm <> 'sc-rollback' then raise; end if;
end $$;

do $$
declare v_machine uuid := (pg_temp.sc_link('5c1')).machine_id;
begin
	perform pg_temp.base_assert((pg_temp.sc_machine(v_machine)).desired_state = 'running', '15: running before the end');
	update public.qorpera_surface_sessions set state = 'completed' where id = pg_temp.sc_id('5c1');
	perform pg_temp.base_assert((pg_temp.sc_machine(v_machine)).desired_state = 'stopped'
		and (pg_temp.sc_link('5c1')).ended_at is not null, '15: a completed session''s machine sleeps');
	perform pg_temp.base_assert(public.qorpera_session_computer_sweep() = 0
		and (pg_temp.sc_machine(v_machine)).desired_state = 'stopped', '15: kept within the day');
	update public.qorpera_surface_session_computers set ended_at = ended_at - interval '25 hours'
	where surface_session_id = pg_temp.sc_id('5c1');
	perform pg_temp.base_assert(public.qorpera_session_computer_sweep() = 0,
		'15: a machine used within the day is kept, however long ago its session ended');
	set local session_replication_role = replica;
	update public.qorpera_company_machines set last_used_at = clock_timestamp() - interval '25 hours', desired_state = 'running'
	where id = v_machine;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(public.qorpera_session_computer_sweep() = 0
		and (pg_temp.sc_machine(v_machine)).desired_state = 'running', '15: a machine wanted running is left');
	set local session_replication_role = replica;
	update public.qorpera_company_machines set desired_state = 'stopped' where id = v_machine;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(public.qorpera_session_computer_sweep() = 1
		and (pg_temp.sc_machine(v_machine)).desired_state = 'deleted', '15: deleted a day after its end and its last use');
	raise exception 'sc-rollback';
exception when raise_exception then
	if sqlerrm <> 'sc-rollback' then raise; end if;
end $$;

do $$
declare v_machine uuid := (pg_temp.sc_link('5c1')).machine_id;
begin
	update public.qorpera_surface_sessions set state = 'discarded' where id = pg_temp.sc_id('5c1');
	perform pg_temp.base_assert((pg_temp.sc_machine(v_machine)).desired_state = 'stopped', '16: a discarded session''s machine sleeps');
	update public.qorpera_surface_sessions set state = 'running' where id = pg_temp.sc_id('5c1');
	perform pg_temp.base_assert((pg_temp.sc_link('5c1')).ended_at is null, '16: taken up again, it is not swept');
	update public.qorpera_surface_sessions set state = 'ready' where id = pg_temp.sc_id('5c1');
	perform pg_temp.base_assert((pg_temp.sc_link('5c1')).ended_at is null, '16: another change keeps it');
	delete from public.qorpera_surface_sessions where id = pg_temp.sc_id('5c1');
	perform pg_temp.base_assert((pg_temp.sc_machine(v_machine)).desired_state = 'deleted'
		and (pg_temp.sc_link('5c1')).machine_id is null, '16: a deleted session takes its machine with it');
	raise exception 'sc-rollback';
exception when raise_exception then
	if sqlerrm <> 'sc-rollback' then raise; end if;
end $$;

do $$
declare v jsonb; v_session_machine uuid := (pg_temp.sc_link('5c1')).machine_id;
begin
	v := pg_temp.sc_answer(pg_temp.sc_as('owner', format('select public.qorpera_list_agent_machines(%L, %L)',
		'92400000-0000-4000-8000-000000000010', pg_temp.sc_cofounder())));
	perform pg_temp.base_assert(exists (select 1 from jsonb_array_elements(v -> 'machines') as row
			where row ->> 'machineId' = v_session_machine::text and row ->> 'surfaceSessionId' = pg_temp.sc_id('5c1')::text),
		'17: the agent''s list labels the session machine: ' || coalesce(v::text, 'null'));
	set local session_replication_role = replica;
	update public.qorpera_company_machines set created_at = created_at - interval '2 minutes'
	where started_by_staff_agent_id = pg_temp.sc_cofounder();
	set local session_replication_role = origin;
	perform pg_temp.sc_observe();
	v := pg_temp.sc_answer(pg_temp.sc_as('owner', format('select public.qorpera_member_start_agent_computer(%L, %L)',
		'92400000-0000-4000-8000-000000000010', pg_temp.sc_cofounder())));
	perform pg_temp.base_assert(v ->> 'state' = 'started'
		and not exists (select 1 from public.qorpera_surface_session_computers
			where machine_id = (v -> 'machine' ->> 'machineId')::uuid),
		'17: the agent''s own computer is never a session''s: ' || coalesce(v::text, 'null'));
	raise exception 'sc-rollback';
exception when raise_exception then
	if sqlerrm <> 'sc-rollback' then raise; end if;
end $$;

do $$
declare v jsonb; v_session_machine uuid := (pg_temp.sc_link('5c1')).machine_id;
begin
	set local session_replication_role = replica;
	insert into public.qorpera_company_machines(id, profile_id, environment_id, name, purpose, started_by_staff_agent_id,
		started_by_run_id, started_by_receipt_id, requested_by_user_id, cpus, memory_bytes, disk_bytes, image, lifetime,
		desired_state, desired_by)
	select extensions.gen_random_uuid(), '92400000-0000-4000-8000-000000000010', '92400000-0000-4000-8000-000000000020',
		'busy-' || n, 'Busy.', pg_temp.sc_cofounder(), null, null, '92400000-0000-4000-8000-000000000001', 4, 8589934592,
		42949672960, 'standard', 'task', 'running', 'member'
	from generate_series(1, 22) as n;
	update public.qorpera_company_machines set desired_state = 'stopped' where id = v_session_machine;
	set local session_replication_role = origin;
	v := pg_temp.sc_answer(pg_temp.sc_list('owner', '5c1'));
	perform pg_temp.base_assert(jsonb_array_length(v -> 'machines') = 1
		and v -> 'machines' -> 0 ->> 'machineId' = v_session_machine::text,
		'18: an asleep session machine of a busy agent is listed: ' || coalesce(v::text, 'null'));
	raise exception 'sc-rollback';
exception when raise_exception then
	if sqlerrm <> 'sc-rollback' then raise; end if;
end $$;

do $$
declare v text; v_start uuid; v_answer jsonb;
begin
	update public.qorpera_site_settings set domains_enabled = true, public_enabled = true;
	set local session_replication_role = replica;
	insert into public.qorpera_company_site_domains(site_id, profile_id, hostname, is_apex, is_primary, status,
		verification_token)
	values (pg_temp.sc_id('5a1'), '92400000-0000-4000-8000-000000000010', 'brooks.example.com', false, true, 'tls_active',
		repeat('a', 32));
	update public.qorpera_company_sites set is_public = true where id = pg_temp.sc_id('5a1');
	set local session_replication_role = origin;
	update public.qorpera_surface_session_computers set target = 'live' where surface_session_id = pg_temp.sc_id('5c4');
	v := pg_temp.sc_begin('owner');
	v_start := (pg_temp.sc_answer(v) ->> 'startId')::uuid;
	perform pg_temp.sc_auth(v_start);
	v_answer := pg_temp.sc_answer(pg_temp.sc_check(v_start));
	perform pg_temp.base_assert(v_answer ->> 'url' = 'https://brooks.example.com/'
		and v_answer ->> 'door' = 'https://brooks-app.qorpera.site/', '19: a public live site at its primary domain: '
		|| coalesce(v_answer::text, v));
	raise exception 'sc-rollback';
exception when raise_exception then
	if sqlerrm <> 'sc-rollback' then raise; end if;
end $$;

do $$
begin
	update public.qorpera_surface_settings set enabled = false;
	perform pg_temp.base_assert(pg_temp.sc_begin('owner') like '0A000:%', '20: interfaces off');
	raise exception 'sc-rollback';
exception when raise_exception then
	if sqlerrm <> 'sc-rollback' then raise; end if;
end $$;

create function pg_temp.answer_state(p_result text) returns text language sql as $$
	select pg_temp.sc_answer(p_result) ->> 'state'
$$;
create function pg_temp.mc_binding() returns jsonb language sql as $$ select current_setting('qorpera_test.base_binding')::jsonb $$;
create function pg_temp.mc_start(p_key text, p_args jsonb, p_receipt uuid default extensions.gen_random_uuid()) returns jsonb
language plpgsql as $$
declare v_envelope text := jsonb_build_object('schema','qorpera.cloud-tool-operation/v2',
		'principals',(public.qorpera_describe_native_tool_authority(pg_temp.mc_binding()) -> 'identity')
			- array['assignmentId','runnerId','leaseId','sponsorVersion','providerConnectionId','providerConnectionVersion'],
		'operation',jsonb_build_object('tool','machine_start','toolVersion','qorpera.machine-tools/v1','logicalOperationKey',p_key,
			'arguments',p_args,'target',jsonb_build_object('realm','company_machine'),'requiresCompanyRevision',false))::text;
	v_sha text := encode(extensions.digest(convert_to(v_envelope, 'UTF8'), 'sha256'), 'hex'); v_result jsonb;
begin
	perform public.qorpera_native_machine_start(pg_temp.mc_binding(), v_envelope, 'authorize');
	perform public.qorpera_begin_native_tool_operation(pg_temp.mc_binding(), p_receipt, 'machine_start:' || p_key, v_sha, repeat('9', 64), false);
	v_result := public.qorpera_native_machine_start(pg_temp.mc_binding(), v_envelope, 'begin', p_receipt, repeat('9', 64));
	perform public.qorpera_complete_native_tool_operation(pg_temp.mc_binding(), p_receipt, v_sha, v_result);
	return v_result;
end
$$;
create function pg_temp.sc_own_start(p_key text) returns jsonb language plpgsql as $$
declare v jsonb;
begin
	set local session_replication_role = replica;
	update public.qorpera_company_machines set desktop_shared_at = null, desktop_shared_user_id = null,
		requested_by_user_id = (select run.requested_by_user_id from public.qorpera_execution_runs as run
			where run.id = (pg_temp.mc_binding() ->> 'runId')::uuid),
		last_used_at = clock_timestamp() - interval '1 hour'
	where id = pg_temp.sc_id('7a1');
	set local session_replication_role = origin;
	perform pg_temp.base_claims('service_role');
	perform pg_temp.sc_observe();
	v := pg_temp.mc_start(p_key, '{"name":"alice-own","purpose":"A desktop.","cpus":2,"memoryGiB":4,"diskGiB":40,"lifetime":"task"}');
	return v;
end $$;

do $$
declare v jsonb;
begin
	set local session_replication_role = replica;
	delete from public.qorpera_surface_session_computers where surface_session_id = pg_temp.sc_id('5c4');
	set local session_replication_role = origin;
	v := pg_temp.sc_own_start('sc-own-free');
	perform pg_temp.base_assert((pg_temp.sc_machine(pg_temp.sc_id('7a1'))).reused_by_receipt_id is not null,
		'21: without its link the machine is the agent''s own free one and is taken again: ' || coalesce(v::text, 'null'));
	raise exception 'sc-rollback';
exception when raise_exception then
	if sqlerrm <> 'sc-rollback' then raise; end if;
end $$;

do $$
declare v jsonb;
begin
	v := pg_temp.sc_own_start('sc-own-linked');
	perform pg_temp.base_assert((pg_temp.sc_machine(pg_temp.sc_id('7a1'))).reused_by_receipt_id is null
		and v::text not like '%' || pg_temp.sc_id('7a1')::text || '%',
		'21: an agent''s own machine_start never takes a session''s machine: ' || coalesce(v::text, 'null'));
	raise exception 'sc-rollback';
exception when raise_exception then
	if sqlerrm <> 'sc-rollback' then raise; end if;
end $$;

do $$
declare v_link public.qorpera_surface_session_computers;
begin
	update public.qorpera_surface_sessions set state = 'completed' where id = pg_temp.sc_id('5c1');
	update public.qorpera_surface_session_computers set ended_at = null where surface_session_id = pg_temp.sc_id('5c1');
	perform pg_temp.sc_start('owner', '5c1', 'live');
	v_link := pg_temp.sc_link('5c1');
	perform pg_temp.base_assert(v_link.ended_at is not null, '22: a machine started on a completed session counts from now');
	raise exception 'sc-rollback';
exception when raise_exception then
	if sqlerrm <> 'sc-rollback' then raise; end if;
end $$;

do $$
begin
	perform pg_temp.base_assert(exists (select 1 from pg_trigger
			where tgrelid = 'public.qorpera_surface_sessions'::regclass and tgname = 'qorpera_surface_session_computer_deleting'
				and tgtype & 2 = 2 and tgtype & 8 = 8)
		and position('pg_advisory_xact_lock' in (select prosrc from pg_proc
			where oid = 'public.qorpera_surface_session_computer_ended()'::regprocedure))
			< position('for update' in (select prosrc from pg_proc
			where oid = 'public.qorpera_surface_session_computer_ended()'::regprocedure)),
		'23: the triggers take the company machines lock before a link row, as a start does');
end $$;

do $$
begin
	update public.qorpera_site_settings set domains_enabled = true;
	set local session_replication_role = replica;
	insert into public.qorpera_company_site_domains(site_id, profile_id, hostname, is_apex, is_primary, status,
		verification_token)
	values (pg_temp.sc_id('5a1'), '92400000-0000-4000-8000-000000000010', 'brooks.example.com', false, true, 'tls_active',
		repeat('a', 32));
	update public.qorpera_company_sites set is_public = false where id = pg_temp.sc_id('5a1');
	set local session_replication_role = origin;
	update public.qorpera_surface_session_computers set target = 'live' where surface_session_id = pg_temp.sc_id('5c4');
	perform pg_temp.base_assert(pg_temp.sc_begin('owner')
		= pg_temp.sc_refused('qorpera.member-machine-desktop-start/v1', 'SITE_PRIVATE_ON_CUSTOM_DOMAIN'),
		'24: a private site behind its primary custom domain is refused, not opened on its lock page');
	set local session_replication_role = replica;
	update public.qorpera_company_sites set is_public = true where id = pg_temp.sc_id('5a1');
	set local session_replication_role = origin;
	update public.qorpera_site_settings set public_enabled = false;
	perform pg_temp.base_assert(pg_temp.sc_begin('owner')
		= pg_temp.sc_refused('qorpera.member-machine-desktop-start/v1', 'SITE_PRIVATE_ON_CUSTOM_DOMAIN'),
		'24: a public site is private while the platform keeps sites private');
	update public.qorpera_site_settings set public_enabled = true;
	perform pg_temp.base_assert(pg_temp.answer_state(pg_temp.sc_begin('owner')) = 'ok', '24: a public site opens');
	raise exception 'sc-rollback';
exception when raise_exception then
	if sqlerrm <> 'sc-rollback' then raise; end if;
end $$;

do $$
declare v_original text := pg_get_functiondef('public.qorpera_list_agent_machines(uuid,uuid)'::regprocedure);
	v_copy text := pg_get_functiondef('public.qorpera_list_session_computer_machine(uuid,uuid,uuid)'::regprocedure);
begin
	v_copy := replace(replace(v_copy,
		'FUNCTION public.qorpera_list_session_computer_machine(p_profile_id uuid, p_staff_agent_id uuid, p_machine_id uuid)',
		'FUNCTION public.qorpera_list_agent_machines(p_profile_id uuid, p_staff_agent_id uuid)'),
		'and machine.id = p_machine_id',
		'and (machine.started_by_staff_agent_id = p_staff_agent_id or machine.screen_staff_agent_id = p_staff_agent_id)');
	perform pg_temp.base_assert(v_copy = v_original,
		'25: the session list is the agent list but for its filter: a change to qorpera_list_agent_machines must be made to qorpera_list_session_computer_machine too');
end $$;

do $$
declare v_machine uuid := (pg_temp.sc_link('5c1')).machine_id;
begin
	set local session_replication_role = replica;
	update public.qorpera_company_machines set desired_state = 'stopped', last_used_at = clock_timestamp() - interval '25 hours'
	where id = v_machine;
	set local session_replication_role = origin;
	perform pg_temp.base_assert((pg_temp.sc_link('5c1')).ended_at is null and public.qorpera_session_computer_sweep() = 0
		and (pg_temp.sc_machine(v_machine)).desired_state = 'stopped', '26: an open session''s machine is never swept');
	raise exception 'sc-rollback';
exception when raise_exception then
	if sqlerrm <> 'sc-rollback' then raise; end if;
end $$;

do $$
declare v_asleep uuid; v jsonb;
begin
	perform pg_temp.sc_observe();
	perform pg_temp.sc_start('owner', '5c5', 'live');
	perform pg_temp.sc_stop('owner', '5c5', 'stop');
	v_asleep := (pg_temp.sc_link('5c5')).machine_id;
	perform pg_temp.sc_observe();
	v := pg_temp.sc_answer(pg_temp.sc_start('owner', '5c6', 'live'));
	perform pg_temp.base_assert(v ->> 'state' = 'started'
		and public.qorpera_session_computers_full('92400000-0000-4000-8000-000000000010'), '27: three running: ' || coalesce(v::text, 'null')
		|| (select jsonb_agg(jsonb_build_array(link.surface_session_id, machine.desired_state))::text
			from public.qorpera_surface_session_computers as link
			join public.qorpera_company_machines as machine on machine.id = link.machine_id));
	perform pg_temp.base_assert(pg_temp.sc_as('owner', format('select public.qorpera_member_manage_company_machine(%L, %L, %L)',
			'92400000-0000-4000-8000-000000000010', v_asleep, 'start')) = '55000:SESSION_COMPUTERS_FULL'
		and (pg_temp.sc_machine(v_asleep)).desired_state = 'stopped', '27: a member''s wake keeps the cap');
	perform pg_temp.base_claims('service_role');
	v := pg_temp.mc_start('sc-named-wake', jsonb_build_object('machine', (pg_temp.sc_machine(v_asleep)).name));
	perform pg_temp.base_assert(v #>> '{refused,reason}' = 'SESSION_COMPUTERS_FULL'
		and (pg_temp.sc_machine(v_asleep)).desired_state = 'stopped', '27: an agent''s wake by name keeps the cap: ' || v::text);
	perform pg_temp.sc_stop('owner', '5c6', 'stop');
	perform pg_temp.base_assert(pg_temp.sc_as('owner', format('select public.qorpera_member_manage_company_machine(%L, %L, %L)',
			'92400000-0000-4000-8000-000000000010', v_asleep, 'start')) like 'ok:%'
		and (pg_temp.sc_machine(v_asleep)).desired_state = 'running', '27: below the cap a member wakes it');
	raise exception 'sc-rollback';
exception when raise_exception then
	if sqlerrm <> 'sc-rollback' then raise; end if;
end $$;

create function pg_temp.sc_worker_for(p_machine uuid) returns jsonb language sql as $$
	select jsonb_build_object(
		'machineFor', (public.qorpera_claude_worker_machine_for(jsonb_populate_record(null::public.qorpera_runtime_workers,
			jsonb_build_object('profile_id', machine.profile_id, 'staff_agent_id', machine.started_by_staff_agent_id,
				'requested_by_user_id', machine.requested_by_user_id, 'harness', 'claude-code', 'access', 'write',
				'harness_default', true)))).id,
		'onHome', public.qorpera_claude_worker_on_home(machine, machine.started_by_staff_agent_id, machine.requested_by_user_id),
		'homeShared', public.qorpera_folder_home_shared(machine, machine.started_by_staff_agent_id, machine.requested_by_user_id,
			null))
	from public.qorpera_company_machines as machine where machine.id = p_machine
$$;

do $$
declare v_machine uuid := (pg_temp.sc_link('5c1')).machine_id; v jsonb;
begin
	set local session_replication_role = replica;
	update public.qorpera_company_machines set desired_state = 'stopped' where id = v_machine;
	delete from public.qorpera_surface_session_computers where surface_session_id = pg_temp.sc_id('5c1');
	set local session_replication_role = origin;
	v := pg_temp.sc_worker_for(v_machine);
	perform pg_temp.base_assert(v ->> 'machineFor' = v_machine::text and (v ->> 'onHome')::boolean
		and (v ->> 'homeShared')::boolean, '28: unlinked, the agent''s machine is the worker''s and the run''s home: ' || v::text);
	raise exception 'sc-rollback';
exception when raise_exception then
	if sqlerrm <> 'sc-rollback' then raise; end if;
end $$;

do $$
declare v_machine uuid := (pg_temp.sc_link('5c1')).machine_id; v jsonb;
begin
	set local session_replication_role = replica;
	update public.qorpera_company_machines set desired_state = 'stopped' where id = v_machine;
	set local session_replication_role = origin;
	v := pg_temp.sc_worker_for(v_machine);
	perform pg_temp.base_assert(v -> 'machineFor' = 'null'::jsonb and not (v ->> 'onHome')::boolean
		and not (v ->> 'homeShared')::boolean,
		'28: a stopped session machine is no Claude Code worker''s machine to wake and no home: ' || v::text);
	set local session_replication_role = replica;
	update public.qorpera_company_machines set desired_state = 'running' where id = v_machine;
	set local session_replication_role = origin;
	v := pg_temp.sc_worker_for(v_machine);
	perform pg_temp.base_assert(v -> 'machineFor' = 'null'::jsonb and not (v ->> 'onHome')::boolean
		and not (v ->> 'homeShared')::boolean, '28: nor a running one: ' || v::text);
	raise exception 'sc-rollback';
exception when raise_exception then
	if sqlerrm <> 'sc-rollback' then raise; end if;
end $$;

do $$
begin
	perform pg_temp.base_assert(not exists (select 1 from pg_proc as proc
			cross join lateral (select pg_get_userbyid(proc.proowner) as owner) as named
			where proc.oid in (
				'public.qorpera_member_machine_desktop_start_authority(uuid,text,text)'::regprocedure,
				'public.qorpera_member_start_agent_computer(uuid,uuid)'::regprocedure,
				'public.qorpera_list_agent_machines(uuid,uuid)'::regprocedure,
				'public.qorpera_member_manage_company_machine(uuid,uuid,text)'::regprocedure,
				'public.qorpera_native_machine_start(jsonb,text,text,uuid,text)'::regprocedure,
				'public.qorpera_company_machine_takeable(public.qorpera_company_machines,jsonb,jsonb,text)'::regprocedure,
				'public.qorpera_claude_worker_on_home(public.qorpera_company_machines,uuid,uuid)'::regprocedure,
				'public.qorpera_folder_home_shared(public.qorpera_company_machines,uuid,uuid,uuid)'::regprocedure)
				and (named.owner in ('anon', 'authenticated', 'service_role', 'qorpera_secret_broker')
					or not has_table_privilege(named.owner, 'public.qorpera_surface_session_computers', 'select')
					or not has_function_privilege(named.owner,
						'public.qorpera_session_computer_wake_full(public.qorpera_company_machines)', 'execute')
					or not has_function_privilege(named.owner, 'public.qorpera_session_computers_full(uuid)', 'execute')
					or not has_function_privilege(named.owner, 'public.qorpera_session_computers_per_company()', 'execute'))),
		'29: every function 20260930961000 patches has an owner that reaches the link and the cap');
end $$;

