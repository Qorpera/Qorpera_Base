set local lock_timeout = '3s';

do $$ begin
	if position('WEB_APP_SPACE_EXCEEDED' in coalesce(pg_get_functiondef('public.qorpera_observe_runtime_node_inventory(jsonb,text,jsonb)'::regprocedure), '')) > 0 then
		raise exception 'Runtime node inventory webApps support (20260930941000) is already applied';
	end if;
	if position('''codingAuxiliary''' in coalesce(pg_get_functiondef('public.qorpera_enroll_runtime_node_inventory(jsonb)'::regprocedure), '')) = 0 then
		raise exception 'Runtime node inventory webApps support (20260930941000) requires 20260930854000 first';
	end if;
end $$;

create function pg_temp.web_apps_inventory_patch(p_target regprocedure, p_edits text[]) returns void language plpgsql as $$
declare v_definition text := pg_get_functiondef(p_target); v_found integer;
begin
	for i in 1..cardinality(p_edits) / 2 loop
		v_found := (length(v_definition) - length(replace(v_definition, p_edits[2 * i - 1], ''))) / length(p_edits[2 * i - 1]);
		if v_found <> 1 then
			raise exception '20260930941000 anchor found % time(s) in %, expected 1: %', v_found, p_target, left(p_edits[2 * i - 1], 80);
		end if;
		v_definition := replace(v_definition, p_edits[2 * i - 1], p_edits[2 * i]);
	end loop;
	execute v_definition;
end $$;

select pg_temp.web_apps_inventory_patch('public.qorpera_enroll_runtime_node_inventory(jsonb)'::regprocedure, array[
$a$'infrastructure','buildSpace','codeHosts','codingAuxiliary']<>'{}'::jsonb$a$,
$b$'infrastructure','buildSpace','codeHosts','codingAuxiliary','webApps']<>'{}'::jsonb$b$,

$a$<>6+(p_policy ? 'buildSpace')::integer+(p_policy ? 'codeHosts')::integer+(p_policy ? 'codingAuxiliary')::integer$a$,
$b$<>6+(p_policy ? 'buildSpace')::integer+(p_policy ? 'codeHosts')::integer+(p_policy ? 'codingAuxiliary')::integer+(p_policy ? 'webApps')::integer$b$,

$a$
  or p_policy->>'schema' is distinct from 'qorpera.runtime-node-inventory-policy/v1' then$a$,
$b$
  or (p_policy ? 'webApps' and (jsonb_typeof(p_policy->'webApps') is distinct from 'object'
   or (p_policy->'webApps')-array['project','profile','network','storagePool','cpuMillis','memoryBytes','maxContainers']<>'{}'::jsonb
   or (select count(*) from jsonb_object_keys(p_policy->'webApps'))<>7
   or exists(select 1 from unnest(array['project','profile','network','storagePool']) k where jsonb_typeof(p_policy->'webApps'->k) is distinct from 'string'
    or coalesce(p_policy->'webApps'->>k,'') !~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$')
   or coalesce(p_policy->'webApps'->>'project','') ~ '^qorpera-codehost-[0-9a-f]{32}$'
   or exists(select 1 from (values ('cpuMillis',1::numeric,1024000::numeric),
     ('memoryBytes',1::numeric,1125899906842624::numeric),('maxContainers',1::numeric,256::numeric)) b(k,low,high)
    where jsonb_typeof(p_policy->'webApps'->b.k) is distinct from 'number'
     or case when coalesce(p_policy->'webApps'->>b.k,'') ~ '^[1-9][0-9]{0,15}$'
      then (p_policy->'webApps'->>b.k)::numeric not between b.low and b.high
      else true end)))
  or p_policy->>'schema' is distinct from 'qorpera.runtime-node-inventory-policy/v1' then$b$,

$a$ v_memory:=v_memory+coalesce((p_policy->'codingAuxiliary'->>'maxBuilders')::numeric*(p_policy->'codingAuxiliary'->>'memoryBytes')::numeric,0);$a$,
$b$ v_memory:=v_memory+coalesce((p_policy->'codingAuxiliary'->>'maxBuilders')::numeric*(p_policy->'codingAuxiliary'->>'memoryBytes')::numeric,0);
 v_cpu:=v_cpu+coalesce((p_policy->'webApps'->>'cpuMillis')::numeric,0);
 v_memory:=v_memory+coalesce((p_policy->'webApps'->>'memoryBytes')::numeric,0);$b$,

$a$  or (p_policy ? 'buildSpace' and p_policy ? 'codingAuxiliary'
   and p_policy->'buildSpace'->>'project'=p_policy->'codingAuxiliary'->>'project') then$a$,
$b$  or (p_policy ? 'buildSpace' and p_policy ? 'codingAuxiliary'
   and p_policy->'buildSpace'->>'project'=p_policy->'codingAuxiliary'->>'project')
  or (p_policy ? 'webApps' and (
   exists(select 1 from jsonb_array_elements(p_policy->'infrastructure') i where i->>'project'=p_policy->'webApps'->>'project')
   or (p_policy ? 'buildSpace' and p_policy->'buildSpace'->>'project'=p_policy->'webApps'->>'project')
   or (p_policy ? 'codingAuxiliary' and p_policy->'codingAuxiliary'->>'project'=p_policy->'webApps'->>'project'))) then$b$
]);

select pg_temp.web_apps_inventory_patch('public.qorpera_observe_runtime_node_inventory(jsonb,text,jsonb)'::regprocedure, array[
$a$ v_build_cpu numeric:=0; v_build_memory numeric:=0; v_code_hosts integer:=0; v_snap_builders integer:=0; v_standbys integer:=0;$a$,
$b$ v_build_cpu numeric:=0; v_build_memory numeric:=0; v_code_hosts integer:=0; v_snap_builders integer:=0; v_standbys integer:=0; v_web_apps integer:=0; v_web_app_cpu numeric:=0; v_web_app_memory numeric:=0;$b$,

$a$   +coalesce((v_policy->'codingAuxiliary'->>'maxBuilders')::numeric*(v_policy->'codingAuxiliary'->>'cpus')::numeric*1000,0)>(v_context->>'headroomCpuMillis')::numeric$a$,
$b$   +coalesce((v_policy->'codingAuxiliary'->>'maxBuilders')::numeric*(v_policy->'codingAuxiliary'->>'cpus')::numeric*1000,0)
   +coalesce((v_policy->'webApps'->>'cpuMillis')::numeric,0)>(v_context->>'headroomCpuMillis')::numeric$b$,

$a$   +coalesce((v_policy->'codingAuxiliary'->>'maxBuilders')::numeric*(v_policy->'codingAuxiliary'->>'memoryBytes')::numeric,0)>(v_context->>'headroomMemoryBytes')::numeric$a$,
$b$   +coalesce((v_policy->'codingAuxiliary'->>'maxBuilders')::numeric*(v_policy->'codingAuxiliary'->>'memoryBytes')::numeric,0)
   +coalesce((v_policy->'webApps'->>'memoryBytes')::numeric,0)>(v_context->>'headroomMemoryBytes')::numeric$b$,

$a$'infrastructure','build','code-host','coding-snapshot-builder','coding-standby','unmanaged')$a$,
$b$'infrastructure','build','code-host','coding-snapshot-builder','coding-standby','web-app','unmanaged')$b$,

$a$'CODING_SNAPSHOT_BUILDER_SPACE_EXCEEDED','CODING_STANDBY_SPACE_EXCEEDED'))$a$,
$b$'CODING_SNAPSHOT_BUILDER_SPACE_EXCEEDED','CODING_STANDBY_SPACE_EXCEEDED','WEB_APP_SPACE_EXCEEDED'))$b$,

$a$   raise exception 'Node inventory mixes coding auxiliary instances with other projects' using errcode='42501'; end if;$a$,
$b$   raise exception 'Node inventory mixes coding auxiliary instances with other projects' using errcode='42501'; end if;
  if (v_item->>'category'='web-app' and (not v_policy ? 'webApps'
    or v_item->>'project' is distinct from v_policy->'webApps'->>'project'))
   or (v_item->>'category'<>'web-app' and v_policy ? 'webApps'
    and v_item->>'project'=v_policy->'webApps'->>'project') then
   raise exception 'Node inventory mixes web apps with other instances' using errcode='42501'; end if;$b$,

$a$   v_standbys:=v_standbys+1;$a$,
$b$   v_standbys:=v_standbys+1;
  elsif v_item->>'category'='web-app' then
   if v_item->'allocation'<>'null'::jsonb then raise exception 'A web app container cannot claim an allocation' using errcode='42501'; end if;
   if v_item->>'type' is distinct from 'container'
    or coalesce(v_item->>'name','') !~ '^qapp-[a-z0-9][a-z0-9-]{0,47}$'
    or v_item->>'cpuMillis' is null or (v_item->>'cpuMillis')::numeric>(v_policy->'webApps'->>'cpuMillis')::numeric
    or v_item->>'memoryBytes' is null or (v_item->>'memoryBytes')::numeric>(v_policy->'webApps'->>'memoryBytes')::numeric then v_ready:=false; end if;
   v_web_apps:=v_web_apps+1;
   if v_item->>'state'<>'suspended' then v_web_app_cpu:=v_web_app_cpu+coalesce((v_item->>'cpuMillis')::numeric,0); end if;
   v_web_app_memory:=v_web_app_memory+coalesce((v_item->>'memoryBytes')::numeric,0);$b$,

$a$ if v_standbys>coalesce((v_policy->'codingAuxiliary'->>'maxStandby')::integer,0) then v_ready:=false; end if;$a$,
$b$ if v_standbys>coalesce((v_policy->'codingAuxiliary'->>'maxStandby')::integer,0) then v_ready:=false; end if;
 if v_web_apps>coalesce((v_policy->'webApps'->>'maxContainers')::integer,0)
  or v_web_app_cpu>coalesce((v_policy->'webApps'->>'cpuMillis')::numeric,0)
  or v_web_app_memory>coalesce((v_policy->'webApps'->>'memoryBytes')::numeric,0) then v_ready:=false; end if;$b$
]);

drop function pg_temp.web_apps_inventory_patch(regprocedure, text[]);
