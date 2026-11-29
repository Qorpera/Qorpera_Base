set local lock_timeout = '3s';

do $$ begin
	if position('MACHINE_STANDBY_SPACE_EXCEEDED' in coalesce(pg_get_functiondef('public.qorpera_observe_runtime_node_inventory(jsonb,text,jsonb)'::regprocedure), '')) > 0 then
		raise exception 'Server capacity 10x migration (20260930945000) is already applied';
	end if;
	if position('WEB_APP_SPACE_EXCEEDED' in coalesce(pg_get_functiondef('public.qorpera_observe_runtime_node_inventory(jsonb,text,jsonb)'::regprocedure), '')) = 0 then
		raise exception 'Server capacity 10x migration (20260930945000) requires 20260930941000 first';
	end if;
end $$;

create function pg_temp.cap10x_patch(p_target regprocedure, p_edits text[]) returns void language plpgsql as $$
declare v_definition text := pg_get_functiondef(p_target); v_found integer;
begin
	for i in 1..cardinality(p_edits) / 2 loop
		v_found := (length(v_definition) - length(replace(v_definition, p_edits[2 * i - 1], ''))) / length(p_edits[2 * i - 1]);
		if v_found <> 1 then
			raise exception '20260930945000 anchor found % time(s) in %, expected 1: %', v_found, p_target, left(p_edits[2 * i - 1], 80);
		end if;
		v_definition := replace(v_definition, p_edits[2 * i - 1], p_edits[2 * i]);
	end loop;
	execute v_definition;
end $$;

do $$
declare v_con name;
begin
	select c.conname into v_con
	from pg_constraint c
	where c.conrelid = 'public.qorpera_runtime_nodes'::regclass
		and c.contype = 'c'
		and pg_get_constraintdef(c.oid) ilike '%cpu_allocation_ratio%';
	if v_con is not null then
		execute format('alter table public.qorpera_runtime_nodes drop constraint %I', v_con);
	end if;
end $$;

alter table public.qorpera_runtime_nodes
	add constraint qorpera_runtime_nodes_cpu_allocation_ratio check (cpu_allocation_ratio between 1 and 16),
	add column memory_allocation_ratio smallint not null default 1 check (memory_allocation_ratio between 1 and 8);

create function public.qorpera_runtime_node_memory_budget(p_node public.qorpera_runtime_nodes)
returns bigint language sql immutable strict set search_path = '' as $$
	select (p_node.memory_bytes - p_node.headroom_memory_bytes) * p_node.memory_allocation_ratio
$$;
revoke all on function public.qorpera_runtime_node_memory_budget(public.qorpera_runtime_nodes)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create or replace function public.qorpera_configure_runtime_node(p_policy jsonb, p_expected_version bigint)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
	v_node public.qorpera_runtime_nodes%rowtype;
	v_id uuid;
	v_cpu bigint;
	v_memory bigint;
	v_ratio smallint;
	v_mem_ratio smallint;
begin
	if auth.role() is distinct from 'service_role' or p_expected_version is null or p_expected_version not between 0 and 9007199254740990
		or jsonb_typeof(p_policy) is distinct from 'object'
		or p_policy - array['schema','nodeId','machineIdSha256','label','cpuMillis','memoryBytes','headroomCpuMillis','headroomMemoryBytes','standardCpuMillis','standardMemoryBytes','enabled','cpuAllocationRatio','memoryAllocationRatio'] <> '{}'::jsonb
		or (select count(*) from jsonb_object_keys(p_policy)) <> (11 + (p_policy ? 'cpuAllocationRatio')::integer + (p_policy ? 'memoryAllocationRatio')::integer)
		or (p_policy ? 'cpuAllocationRatio' and (jsonb_typeof(p_policy -> 'cpuAllocationRatio') is distinct from 'number'
			or coalesce(p_policy ->> 'cpuAllocationRatio', '') !~ '^(1[0-6]|[1-9])$'))
		or (p_policy ? 'memoryAllocationRatio' and (jsonb_typeof(p_policy -> 'memoryAllocationRatio') is distinct from 'number'
			or coalesce(p_policy ->> 'memoryAllocationRatio', '') !~ '^[1-8]$'))
		or p_policy ->> 'schema' is distinct from 'qorpera.runtime-node-policy/v1'
		or jsonb_typeof(p_policy -> 'enabled') is distinct from 'boolean' then
		raise exception 'Invalid node policy' using errcode = '42501'; end if;
	begin
		v_id := (p_policy ->> 'nodeId')::uuid;
		if v_id is null or coalesce(p_policy ->> 'machineIdSha256', '') !~ '^[0-9a-f]{64}$'
			or coalesce(p_policy ->> 'label', '') !~ '^[a-z][a-z0-9-]{0,62}$' then raise check_violation; end if;
		if exists(select 1 from unnest(array['cpuMillis','memoryBytes','headroomCpuMillis','headroomMemoryBytes','standardCpuMillis','standardMemoryBytes']) k
			where jsonb_typeof(p_policy -> k) is distinct from 'number' or p_policy ->> k !~ '^(0|[1-9][0-9]*)$') then raise check_violation; end if;
	exception when invalid_text_representation or numeric_value_out_of_range or check_violation then
		raise exception 'Invalid node policy' using errcode = '42501'; end;
	perform pg_advisory_xact_lock(hashtextextended('qorpera.runtime-node:' || v_id::text, 0));
	select * into v_node from public.qorpera_runtime_nodes where id = v_id for update;
	if (found and v_node.version <> p_expected_version) or (not found and p_expected_version <> 0) then
		raise sqlstate 'PGRST' using message = jsonb_build_object('code', 'QRC01', 'message', 'Node policy version changed', 'details', null, 'hint', null)::text, detail = '{"status":409,"headers":{}}'; end if;
	if v_node.id is not null and v_node.machine_id_sha256 <> p_policy ->> 'machineIdSha256' then
		raise exception 'Node host identity is immutable' using errcode = '42501'; end if;
	v_ratio := coalesce((p_policy ->> 'cpuAllocationRatio')::smallint, v_node.cpu_allocation_ratio, 1);
	v_mem_ratio := coalesce((p_policy ->> 'memoryAllocationRatio')::smallint, v_node.memory_allocation_ratio, 1);
	p_policy := p_policy || jsonb_build_object('cpuAllocationRatio', v_ratio, 'memoryAllocationRatio', v_mem_ratio);
	select coalesce(sum(cpu_millis), 0), coalesce(sum(memory_bytes), 0) into v_cpu, v_memory
	from public.qorpera_runtime_node_demands where node_id = v_id and reserved_at is not null and released_at is null and suspended_at is null;
	begin
		if v_cpu > ((p_policy ->> 'cpuMillis')::bigint - (p_policy ->> 'headroomCpuMillis')::bigint) * v_ratio
			or v_memory > ((p_policy ->> 'memoryBytes')::bigint - (p_policy ->> 'headroomMemoryBytes')::bigint) * v_mem_ratio then
			raise exception 'Node policy would discard occupied capacity' using errcode = '55000'; end if;
		insert into public.qorpera_runtime_nodes(id, machine_id_sha256, label, version, cpu_millis, memory_bytes,
			headroom_cpu_millis, headroom_memory_bytes, standard_cpu_millis, standard_memory_bytes, enabled,
			cpu_allocation_ratio, memory_allocation_ratio)
		values(v_id, p_policy ->> 'machineIdSha256', p_policy ->> 'label', p_expected_version + 1, (p_policy ->> 'cpuMillis')::bigint,
			(p_policy ->> 'memoryBytes')::bigint, (p_policy ->> 'headroomCpuMillis')::bigint, (p_policy ->> 'headroomMemoryBytes')::bigint,
			(p_policy ->> 'standardCpuMillis')::bigint, (p_policy ->> 'standardMemoryBytes')::bigint, (p_policy ->> 'enabled')::boolean,
			v_ratio, v_mem_ratio)
		on conflict(id) do update set label = excluded.label, version = excluded.version, cpu_millis = excluded.cpu_millis,
			memory_bytes = excluded.memory_bytes, headroom_cpu_millis = excluded.headroom_cpu_millis, headroom_memory_bytes = excluded.headroom_memory_bytes,
			standard_cpu_millis = excluded.standard_cpu_millis, standard_memory_bytes = excluded.standard_memory_bytes,
			enabled = excluded.enabled, cpu_allocation_ratio = excluded.cpu_allocation_ratio,
			memory_allocation_ratio = excluded.memory_allocation_ratio, updated_at = clock_timestamp() returning * into v_node;
	exception when numeric_value_out_of_range or check_violation then
		raise exception 'Invalid node policy limits' using errcode = '42501'; end;
	insert into public.qorpera_runtime_node_policies(node_id, version, policy) values(v_id, v_node.version, p_policy);
	return jsonb_build_object('nodeId', v_id, 'version', v_node.version);
end
$$;

do $memory_budget$
declare v_patch record; v_definition text;
begin
	for v_patch in select * from (values
		('public.qorpera_enroll_runtime_node_provider(uuid,text,text,text,text,bigint,bigint)', 'v_node.memory_bytes-v_node.headroom_memory_bytes', 'public.qorpera_runtime_node_memory_budget(v_node)', 1),
		('public.qorpera_reserve_runtime_node_machine(uuid,text,text,text,text,text,bigint,bigint)', 'v_node.memory_bytes-v_node.headroom_memory_bytes', 'public.qorpera_runtime_node_memory_budget(v_node)', 1),
		('public.qorpera_runtime_node_capacity(uuid)', 'v_node.memory_bytes-v_node.headroom_memory_bytes', 'public.qorpera_runtime_node_memory_budget(v_node)', 1),
		('public.qorpera_runtime_node_capacity(uuid)',
			'''allocatableCpuMillis'',public.qorpera_runtime_node_cpu_budget(v_node)',
			'''allocatableCpuMillis'',public.qorpera_runtime_node_cpu_budget(v_node),
  ''physicalMemoryBytes'',v_node.memory_bytes,''headroomMemoryBytes'',v_node.headroom_memory_bytes,
  ''memoryAllocationRatio'',v_node.memory_allocation_ratio,''allocatableMemoryBytes'',public.qorpera_runtime_node_memory_budget(v_node)', 1),
		('public.qorpera_runtime_node_placement_candidates(text)', 'n.memory_bytes-n.headroom_memory_bytes', 'public.qorpera_runtime_node_memory_budget(n)', 2),
		('public.qorpera_place_runtime_office_fleet(jsonb,bigint)', 'n.memory_bytes-n.headroom_memory_bytes', 'public.qorpera_runtime_node_memory_budget(n)', 1),
		('public.qorpera_coding_executor_pick(uuid)', 'node.memory_bytes - node.headroom_memory_bytes', 'public.qorpera_runtime_node_memory_budget(node)', 2),
		('public.qorpera_coding_machine_node_has_room(public.qorpera_coding_machines,text,boolean)', 'node.memory_bytes - node.headroom_memory_bytes', 'public.qorpera_runtime_node_memory_budget(node)', 1),
		('public.qorpera_runtime_office_can_wake(public.qorpera_runtime_offices)', 'n.memory_bytes - n.headroom_memory_bytes', 'public.qorpera_runtime_node_memory_budget(n)', 1),
		('public.qorpera_company_machine_candidates(bigint,bigint,bigint,text,uuid)', 'node.memory_bytes - node.headroom_memory_bytes', 'public.qorpera_runtime_node_memory_budget(node)', 2),
		('public.qorpera_admit_executor_machines(text,text,integer)', 'node.memory_bytes - node.headroom_memory_bytes', 'public.qorpera_runtime_node_memory_budget(node)', 1)
	) as patches(signature, old_text, new_text, expected_count) loop
		v_definition := pg_get_functiondef(v_patch.signature::regprocedure);
		if (length(v_definition) - length(replace(v_definition, v_patch.old_text, ''))) / length(v_patch.old_text) <> v_patch.expected_count then
			raise exception 'Memory allocation ratio function differs: %', v_patch.signature;
		end if;
		execute replace(v_definition, v_patch.old_text, v_patch.new_text);
	end loop;
end
$memory_budget$;

alter table public.qorpera_machine_executors
	add column disk_overcommit_ratio smallint not null default 1 check (disk_overcommit_ratio between 1 and 10),
	alter column sleep_after_seconds set default 600;

create function public.qorpera_configure_machine_disk_overcommit(p_owner text, p_overcommit_ratio smallint)
returns void language plpgsql security definer set search_path = '' as $$
begin
	if auth.role() is distinct from 'service_role' then raise exception 'Machine operator authority required' using errcode = '42501'; end if;
	if coalesce(p_owner, '') = '' or p_overcommit_ratio is null or p_overcommit_ratio not between 1 and 10 then
		raise exception 'Machine disk overcommit ratio invalid' using errcode = '22023'; end if;
	update public.qorpera_machine_executors set disk_overcommit_ratio = p_overcommit_ratio, updated_at = clock_timestamp()
	where owner = p_owner;
	if not found then raise exception 'Machine executor unavailable' using errcode = '42501'; end if;
end
$$;
revoke all on function public.qorpera_configure_machine_disk_overcommit(text, smallint)
	from public, anon, authenticated, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_configure_machine_disk_overcommit(text, smallint) to service_role;

create or replace function public.qorpera_machine_executor_disk_room(p_owner text, p_except_placement_id uuid default null)
returns bigint language plpgsql stable security definer set search_path = '' as $$
declare
	v_report public.qorpera_machine_executor_disks := public.qorpera_machine_executor_disk_report(p_owner);
	v_budget bigint;
	v_overcommit smallint := 1;
	v_growth bigint;
	v_physical_room bigint;
begin
	select disk_bytes, disk_overcommit_ratio into v_budget, v_overcommit
	from public.qorpera_machine_executors where owner = p_owner;
	if v_report.owner is null then
		return v_budget * v_overcommit - public.qorpera_machine_executor_disk_used(p_owner, p_except_placement_id);
	end if;
	v_physical_room := v_report.total_bytes - v_report.used_bytes - v_report.total_bytes / 5;
	select coalesce(sum(greatest(machine.disk_bytes - coalesce((v_report.placement_used ->> placement.id::text)::bigint, 0), 0)), 0)
		into v_growth
	from public.qorpera_company_machine_placements placement
	join public.qorpera_company_machines machine on machine.id = placement.machine_id
	where placement.owner = p_owner and placement.removed_at is null
		and placement.id is distinct from p_except_placement_id
		and not exists (select 1 from public.qorpera_runtime_node_demands demand where demand.allocation_id = placement.id
			and demand.suspended_at <= v_report.reported_at - interval '30 seconds' and demand.released_at is null);
	return (case when v_physical_room > 0 then v_physical_room * v_overcommit else v_physical_room end) - v_growth;
end
$$;

select pg_temp.cap10x_patch('public.qorpera_admit_executor_machines(text,text,integer)'::regprocedure, array[
$old$		v_need := v_machine.disk_bytes - v_disk - v_freeing;$old$,
$new$		v_need := ceil((v_machine.disk_bytes - v_disk)::numeric /
			case when v_report.owner is not null and v_report.total_bytes - v_report.used_bytes - v_report.total_bytes / 5 > 0
				then v_executor.disk_overcommit_ratio else 1 end)::bigint - v_freeing;$new$
]);

alter table public.qorpera_coding_executors
	alter column session_cpu_millis set default 250,
	alter column session_memory_bytes set default 536870912,
	alter column max_attached_sessions set default 24;

update public.qorpera_coding_executors
set session_cpu_millis = 250, session_memory_bytes = 536870912, max_attached_sessions = 24, updated_at = clock_timestamp()
where session_cpu_millis = 1000 and session_memory_bytes = 2147483648 and max_attached_sessions = 6;

select pg_temp.cap10x_patch('public.qorpera_enroll_runtime_node_inventory(jsonb)'::regprocedure, array[
$old$'infrastructure','buildSpace','codeHosts','codingAuxiliary','webApps']<>'{}'::jsonb$old$,
$new$'infrastructure','buildSpace','codeHosts','codingAuxiliary','webApps','machineAuxiliary']<>'{}'::jsonb$new$,

$old$<>6+(p_policy ? 'buildSpace')::integer+(p_policy ? 'codeHosts')::integer+(p_policy ? 'codingAuxiliary')::integer+(p_policy ? 'webApps')::integer$old$,
$new$<>6+(p_policy ? 'buildSpace')::integer+(p_policy ? 'codeHosts')::integer+(p_policy ? 'codingAuxiliary')::integer+(p_policy ? 'webApps')::integer+(p_policy ? 'machineAuxiliary')::integer$new$,

$old$('maxBuilders',0,4,1),('maxStandby',0,8,1)) b(k,low,high,unit)$old$,
$new$('maxBuilders',0,4,1),('maxStandby',0,16,1)) b(k,low,high,unit)$new$,

$old$('memoryBytes',1::numeric,1125899906842624::numeric),('maxContainers',1::numeric,256::numeric)) b(k,low,high)$old$,
$new$('memoryBytes',1::numeric,1125899906842624::numeric),('maxContainers',1::numeric,1024::numeric)) b(k,low,high)$new$,

$old$
  or p_policy->>'schema' is distinct from 'qorpera.runtime-node-inventory-policy/v1' then$old$,
$new$
  or (p_policy ? 'machineAuxiliary' and (jsonb_typeof(p_policy->'machineAuxiliary') is distinct from 'object'
   or (p_policy->'machineAuxiliary')-array['project','storagePool','cpus','memoryBytes','rootDiskBytes','maxStandby']<>'{}'::jsonb
   or (select count(*) from jsonb_object_keys(p_policy->'machineAuxiliary'))<>6
   or jsonb_typeof(p_policy->'machineAuxiliary'->'project') is distinct from 'string'
   or coalesce(p_policy->'machineAuxiliary'->>'project','') !~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$'
   or coalesce(p_policy->'machineAuxiliary'->>'project','') ~ '^qorpera-codehost-[0-9a-f]{32}$'
   or jsonb_typeof(p_policy->'machineAuxiliary'->'storagePool') is distinct from 'string'
   or coalesce(p_policy->'machineAuxiliary'->>'storagePool','') !~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$'
   or exists(select 1 from (values ('cpus',1::numeric,64::numeric,1::numeric),
     ('memoryBytes',1073741824,1099511627776,1073741824),('rootDiskBytes',10737418240,2199023255552,1073741824),
     ('maxStandby',1,16,1)) b(k,low,high,unit)
    where jsonb_typeof(p_policy->'machineAuxiliary'->b.k) is distinct from 'number'
     or case when coalesce(p_policy->'machineAuxiliary'->>b.k,'') ~ '^(0|[1-9][0-9]{0,15})$'
      then (p_policy->'machineAuxiliary'->>b.k)::numeric not between b.low and b.high or mod((p_policy->'machineAuxiliary'->>b.k)::numeric,b.unit)<>0
      else true end)))
  or p_policy->>'schema' is distinct from 'qorpera.runtime-node-inventory-policy/v1' then$new$,

$old$  or (p_policy ? 'webApps' and (
   exists(select 1 from jsonb_array_elements(p_policy->'infrastructure') i where i->>'project'=p_policy->'webApps'->>'project')
   or (p_policy ? 'buildSpace' and p_policy->'buildSpace'->>'project'=p_policy->'webApps'->>'project')
   or (p_policy ? 'codingAuxiliary' and p_policy->'codingAuxiliary'->>'project'=p_policy->'webApps'->>'project'))) then$old$,
$new$  or (p_policy ? 'webApps' and (
   exists(select 1 from jsonb_array_elements(p_policy->'infrastructure') i where i->>'project'=p_policy->'webApps'->>'project')
   or (p_policy ? 'buildSpace' and p_policy->'buildSpace'->>'project'=p_policy->'webApps'->>'project')
   or (p_policy ? 'codingAuxiliary' and p_policy->'codingAuxiliary'->>'project'=p_policy->'webApps'->>'project')))
  or (p_policy ? 'machineAuxiliary' and (
   exists(select 1 from jsonb_array_elements(p_policy->'infrastructure') i where i->>'project'=p_policy->'machineAuxiliary'->>'project')
   or (p_policy ? 'buildSpace' and p_policy->'buildSpace'->>'project'=p_policy->'machineAuxiliary'->>'project')
   or (p_policy ? 'codingAuxiliary' and p_policy->'codingAuxiliary'->>'project'=p_policy->'machineAuxiliary'->>'project')
   or (p_policy ? 'webApps' and p_policy->'webApps'->>'project'=p_policy->'machineAuxiliary'->>'project'))) then$new$
]);

select pg_temp.cap10x_patch('public.qorpera_observe_runtime_node_inventory(jsonb,text,jsonb)'::regprocedure, array[
$old$ v_web_apps integer:=0; v_web_app_cpu numeric:=0; v_web_app_memory numeric:=0;$old$,
$new$ v_web_apps integer:=0; v_web_app_cpu numeric:=0; v_web_app_memory numeric:=0; v_machine_standbys integer:=0;$new$,

$old$   or v_item-array['project','name','physicalId','type','state','configurationSha256','cpuMillis','memoryBytes','allocation','category','reason','identities']<>'{}'::jsonb
   or (select count(*) from jsonb_object_keys(v_item))<>11+(v_item ? 'identities')::integer$old$,
$new$   or v_item-array['project','name','physicalId','type','state','configurationSha256','cpuMillis','memoryBytes','allocation','category','reason','identities','memoryCharged']<>'{}'::jsonb
   or (select count(*) from jsonb_object_keys(v_item))<>11+(v_item ? 'identities')::integer+(v_item ? 'memoryCharged')::integer
   or (v_item ? 'memoryCharged' and (v_item->>'category' is distinct from 'web-app' or jsonb_typeof(v_item->'memoryCharged') is distinct from 'boolean'))$new$,

$old$'coding-standby','web-app','unmanaged')$old$,
$new$'coding-standby','machine-standby','web-app','unmanaged')$new$,

$old$'CODING_STANDBY_SPACE_EXCEEDED','WEB_APP_SPACE_EXCEEDED'))$old$,
$new$'CODING_STANDBY_SPACE_EXCEEDED','MACHINE_STANDBY_SPACE_EXCEEDED','WEB_APP_SPACE_EXCEEDED'))$new$,

$old$   raise exception 'Node inventory mixes web apps with other instances' using errcode='42501'; end if;$old$,
$new$   raise exception 'Node inventory mixes web apps with other instances' using errcode='42501'; end if;
  if v_item->>'category'='machine-standby' and (not v_policy ? 'machineAuxiliary'
    or v_item->>'project' is distinct from v_policy->'machineAuxiliary'->>'project'
    or v_item->>'name' !~ '^qorpera-machine-standby-[0-9a-f]{24}$') then
   raise exception 'Node inventory mixes machine auxiliary instances with other projects' using errcode='42501'; end if;$new$,

$old$   v_web_app_memory:=v_web_app_memory+coalesce((v_item->>'memoryBytes')::numeric,0);$old$,
$new$   if coalesce((v_item->>'memoryCharged')::boolean,true) then
    v_web_app_memory:=v_web_app_memory+coalesce((v_item->>'memoryBytes')::numeric,0); end if;
  elsif v_item->>'category'='machine-standby' then
   if v_item->'allocation'<>'null'::jsonb then raise exception 'A machine standby VM cannot claim an allocation' using errcode='42501'; end if;
   if v_item->>'type' is distinct from 'virtual-machine'
    or v_item->>'state' is distinct from 'suspended'
    or v_item->'cpuMillis' is distinct from to_jsonb((v_policy->'machineAuxiliary'->>'cpus')::numeric*1000)
    or v_item->'memoryBytes' is distinct from v_policy->'machineAuxiliary'->'memoryBytes' then v_ready:=false; end if;
   v_machine_standbys:=v_machine_standbys+1;$new$,

$old$  or v_web_app_memory>coalesce((v_policy->'webApps'->>'memoryBytes')::numeric,0) then v_ready:=false; end if;$old$,
$new$  or v_web_app_memory>coalesce((v_policy->'webApps'->>'memoryBytes')::numeric,0) then v_ready:=false; end if;
 if v_machine_standbys>coalesce((v_policy->'machineAuxiliary'->>'maxStandby')::integer,0) then v_ready:=false; end if;$new$
]);

drop function pg_temp.cap10x_patch(regprocedure, text[]);
