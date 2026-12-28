set local lock_timeout = '3s';

do $$ begin
	if to_regclass('public.qorpera_machine_standby_placements') is not null then
		raise exception 'Round 2 capacity and machine speed migration (20260930946000) is already applied';
	end if;
	if position('MACHINE_STANDBY_SPACE_EXCEEDED' in coalesce(pg_get_functiondef('public.qorpera_observe_runtime_node_inventory(jsonb,text,jsonb)'::regprocedure), '')) = 0 then
		raise exception 'Round 2 migration (20260930946000) requires 20260930945000 first';
	end if;
end $$;

create function pg_temp.cap_r2_patch(p_target regprocedure, p_edits text[]) returns void language plpgsql as $$
declare v_definition text := pg_get_functiondef(p_target); v_found integer;
begin
	for i in 1..cardinality(p_edits) / 2 loop
		v_found := (length(v_definition) - length(replace(v_definition, p_edits[2 * i - 1], ''))) / length(p_edits[2 * i - 1]);
		if v_found <> 1 then
			raise exception '20260930946000 anchor found % time(s) in %, expected 1: %', v_found, p_target, left(p_edits[2 * i - 1], 80);
		end if;
		v_definition := replace(v_definition, p_edits[2 * i - 1], p_edits[2 * i]);
	end loop;
	execute v_definition;
end $$;

do $$
declare v_con name;
begin
	for v_con in
		select c.conname
		from pg_constraint c
		where c.conrelid = 'public.qorpera_runtime_nodes'::regclass
			and c.contype = 'c'
			and (pg_get_constraintdef(c.oid) ilike '%cpu_allocation_ratio%'
				or pg_get_constraintdef(c.oid) ilike '%memory_allocation_ratio%')
	loop
		execute format('alter table public.qorpera_runtime_nodes drop constraint %I', v_con);
	end loop;
end $$;

alter table public.qorpera_runtime_nodes
	add constraint qorpera_runtime_nodes_cpu_allocation_ratio check (cpu_allocation_ratio between 1 and 64),
	add constraint qorpera_runtime_nodes_memory_allocation_ratio check (memory_allocation_ratio between 1 and 32);

select pg_temp.cap_r2_patch('public.qorpera_configure_runtime_node(jsonb,bigint)'::regprocedure, array[
	$old$coalesce(p_policy ->> 'cpuAllocationRatio', '') !~ '^(1[0-6]|[1-9])$'$old$,
	$new$coalesce(p_policy ->> 'cpuAllocationRatio', '') !~ '^([1-9]|[1-5][0-9]|6[0-4])$'$new$,
	$old$coalesce(p_policy ->> 'memoryAllocationRatio', '') !~ '^[1-8]$'$old$,
	$new$coalesce(p_policy ->> 'memoryAllocationRatio', '') !~ '^([1-9]|[12][0-9]|3[0-2])$'$new$
]);

do $$
declare v_con name;
begin
	select c.conname into v_con
	from pg_constraint c
	where c.conrelid = 'public.qorpera_machine_executors'::regclass
		and c.contype = 'c'
		and pg_get_constraintdef(c.oid) ilike '%disk_overcommit_ratio%';
	if v_con is not null then
		execute format('alter table public.qorpera_machine_executors drop constraint %I', v_con);
	end if;
end $$;

alter table public.qorpera_machine_executors
	add constraint qorpera_machine_executors_disk_overcommit_ratio check (disk_overcommit_ratio between 1 and 25),
	alter column sleep_after_seconds set default 300,
	alter column member_sleep_after_seconds set default 300;

select pg_temp.cap_r2_patch('public.qorpera_configure_machine_disk_overcommit(text,smallint)'::regprocedure, array[
	$old$p_overcommit_ratio not between 1 and 10$old$,
	$new$p_overcommit_ratio not between 1 and 25$new$
]);

alter table public.qorpera_coding_executors
	alter column session_cpu_millis set default 100,
	alter column session_memory_bytes set default 268435456,
	alter column max_attached_sessions set default 64;

select pg_temp.cap_r2_patch('public.qorpera_enroll_runtime_node_inventory(jsonb)'::regprocedure, array[
	$old$('maxBuilders',0,4,1),('maxStandby',0,16,1)) b(k,low,high,unit)$old$,
	$new$('maxBuilders',0,4,1),('maxStandby',0,32,1)) b(k,low,high,unit)$new$,
	$old$('memoryBytes',1::numeric,1125899906842624::numeric),('maxContainers',1::numeric,1024::numeric)) b(k,low,high)$old$,
	$new$('memoryBytes',1::numeric,1125899906842624::numeric),('maxContainers',1::numeric,2048::numeric)) b(k,low,high)$new$,
	$old$('rootDiskBytes',10737418240,2199023255552,1073741824),
     ('maxStandby',1,16,1)) b(k,low,high,unit)$old$,
	$new$('rootDiskBytes',10737418240,2199023255552,1073741824),
     ('maxStandby',1,32,1)) b(k,low,high,unit)$new$
]);

select pg_temp.cap_r2_patch('public.qorpera_observe_runtime_node_inventory(jsonb,text,jsonb)'::regprocedure, array[
	$old$or v_item->>'name' !~ '^qorpera-machine-standby-[0-9a-f]{24}$') then$old$,
	$new$or v_item->>'name' !~ '^qorpera-machine(-standby-[0-9a-f]{24}|-[0-9a-f]{32})$') then$new$,
	$old$elsif v_item->>'category'='machine-standby' then
   if v_item->'allocation'<>'null'::jsonb then raise exception 'A machine standby VM cannot claim an allocation' using errcode='42501'; end if;
   if v_item->>'type' is distinct from 'virtual-machine'
    or v_item->>'state' is distinct from 'suspended'$old$,
	$new$elsif v_item->>'category'='machine-standby' then
   if v_item->'allocation'<>'null'::jsonb then raise exception 'A machine standby VM cannot claim an allocation' using errcode='42501'; end if;
   if v_item->>'type' is distinct from 'virtual-machine'
    or (case when v_item->>'name' ~ '^qorpera-machine-standby-' then v_item->>'state' is distinct from 'suspended'
     else coalesce(v_item->>'state','') not in ('suspended','running','starting','stopping') end)$new$
]);

create table public.qorpera_machine_standby_placements (
	placement_id uuid primary key,
	owner text not null references public.qorpera_machine_executors(owner) on delete cascade,
	image_fingerprint text not null check (image_fingerprint ~ '^[0-9a-f]{64}$'),
	cpus smallint not null check (cpus between 1 and 64),
	memory_bytes bigint not null check (memory_bytes between 1073741824 and 1099511627776 and mod(memory_bytes, 1073741824) = 0),
	disk_bytes bigint not null check (disk_bytes between 10737418240 and 2199023255552 and mod(disk_bytes, 1073741824) = 0),
	ready_at timestamptz not null default clock_timestamp(),
	claimed_at timestamptz
);

create index qorpera_machine_standby_placements_ready_idx
	on public.qorpera_machine_standby_placements (owner, image_fingerprint, memory_bytes, disk_bytes, cpus, ready_at, placement_id)
	where claimed_at is null;

alter table public.qorpera_machine_standby_placements enable row level security;
revoke all on table public.qorpera_machine_standby_placements
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create function public.qorpera_register_machine_standby(
	p_owner text,
	p_machine_id_sha256 text,
	p_placement_id uuid,
	p_image_fingerprint text,
	p_cpus integer,
	p_memory_bytes bigint,
	p_disk_bytes bigint
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_executor public.qorpera_machine_executors%rowtype;
begin
	if auth.role() is distinct from 'service_role'
		or coalesce(p_owner, '') !~ '^[A-Za-z0-9_.:-]{1,120}$'
		or coalesce(p_machine_id_sha256, '') !~ '^[0-9a-f]{64}$'
		or p_placement_id is null
		or coalesce(p_image_fingerprint, '') !~ '^[0-9a-f]{64}$'
		or p_cpus is null or p_cpus not between 1 and 64
		or p_memory_bytes is null or p_memory_bytes not between 1073741824 and 1099511627776 or mod(p_memory_bytes, 1073741824) <> 0
		or p_disk_bytes is null or p_disk_bytes not between 10737418240 and 2199023255552 or mod(p_disk_bytes, 1073741824) <> 0 then
		raise exception 'Machine standby registration invalid' using errcode = '42501';
	end if;
	select * into v_executor from public.qorpera_machine_executors
	where owner = p_owner and machine_id_sha256 = p_machine_id_sha256;
	if v_executor.owner is null then
		raise exception 'Machine custody required' using errcode = '42501';
	end if;
	if exists (select 1 from public.qorpera_company_machine_placements where id = p_placement_id)
		or exists (select 1 from public.qorpera_runtime_machine_allocations where id = p_placement_id) then
		raise exception 'Machine standby placement id already allocated' using errcode = '23505';
	end if;
	insert into public.qorpera_machine_standby_placements(
		placement_id, owner, image_fingerprint, cpus, memory_bytes, disk_bytes
	) values (
		p_placement_id, p_owner, p_image_fingerprint, p_cpus::smallint, p_memory_bytes, p_disk_bytes
	)
	on conflict (placement_id) do nothing;
	return jsonb_build_object('schema', 'qorpera.machine-standby-registered/v1', 'placementId', p_placement_id);
end
$$;

create function public.qorpera_unregister_machine_standby(
	p_owner text,
	p_machine_id_sha256 text,
	p_placement_id uuid
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_deleted integer;
begin
	if auth.role() is distinct from 'service_role'
		or coalesce(p_owner, '') !~ '^[A-Za-z0-9_.:-]{1,120}$'
		or coalesce(p_machine_id_sha256, '') !~ '^[0-9a-f]{64}$'
		or p_placement_id is null then
		raise exception 'Machine standby unregistration invalid' using errcode = '42501';
	end if;
	if not exists (select 1 from public.qorpera_machine_executors where owner = p_owner and machine_id_sha256 = p_machine_id_sha256) then
		raise exception 'Machine custody required' using errcode = '42501';
	end if;
	delete from public.qorpera_machine_standby_placements
	where placement_id = p_placement_id and owner = p_owner and claimed_at is null;
	get diagnostics v_deleted = row_count;
	return jsonb_build_object('schema', 'qorpera.machine-standby-unregistered/v1', 'placementId', p_placement_id, 'removed', v_deleted > 0);
end
$$;

create function public.qorpera_sync_machine_standbys(
	p_owner text,
	p_machine_id_sha256 text,
	p_placement_ids uuid[]
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_removed integer; v_keep uuid[] := coalesce(p_placement_ids, '{}'::uuid[]);
begin
	if auth.role() is distinct from 'service_role'
		or coalesce(p_owner, '') !~ '^[A-Za-z0-9_.:-]{1,120}$'
		or coalesce(p_machine_id_sha256, '') !~ '^[0-9a-f]{64}$'
		or cardinality(v_keep) > 64 then
		raise exception 'Machine standby sync invalid' using errcode = '42501';
	end if;
	if not exists (select 1 from public.qorpera_machine_executors where owner = p_owner and machine_id_sha256 = p_machine_id_sha256) then
		raise exception 'Machine custody required' using errcode = '42501';
	end if;
	delete from public.qorpera_machine_standby_placements
	where owner = p_owner
		and ((claimed_at is null and not (placement_id = any(v_keep)))
			or (claimed_at is not null and claimed_at < clock_timestamp() - interval '1 hour'));
	get diagnostics v_removed = row_count;
	return jsonb_build_object('schema', 'qorpera.machine-standby-synced/v1', 'removed', v_removed);
end
$$;

revoke all on function public.qorpera_register_machine_standby(text, text, uuid, text, integer, bigint, bigint)
	from public, anon, authenticated, service_role, qorpera_secret_broker;
revoke all on function public.qorpera_unregister_machine_standby(text, text, uuid)
	from public, anon, authenticated, service_role, qorpera_secret_broker;
revoke all on function public.qorpera_sync_machine_standbys(text, text, uuid[])
	from public, anon, authenticated, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_register_machine_standby(text, text, uuid, text, integer, bigint, bigint) to service_role;
grant execute on function public.qorpera_unregister_machine_standby(text, text, uuid) to service_role;
grant execute on function public.qorpera_sync_machine_standbys(text, text, uuid[]) to service_role;

select pg_temp.cap_r2_patch('public.qorpera_place_company_machine(uuid,text,uuid)'::regprocedure, array[
	$old$	v_placement uuid := extensions.gen_random_uuid(); v_binding jsonb; v_text text; v_digest text; v_node jsonb;$old$,
	$new$	v_placement uuid := extensions.gen_random_uuid(); v_standby uuid; v_binding jsonb; v_text text; v_digest text; v_node jsonb;$new$,
	$old$	-- 20260930506000 (F3 6e-1): v2, no repository disk; a coding session's work is in the company folder.
	v_binding := jsonb_build_object('schema','qorpera.lxd-company-machine/v2','machineId',v_machine.id,'placementId',v_placement,
		'companyId',v_machine.profile_id,'environmentId',v_machine.environment_id) || v_executor.policy
		|| jsonb_build_object('cpus',v_machine.cpus,'memoryBytes',v_machine.memory_bytes,'rootDiskBytes',v_machine.disk_bytes);
	v_text := public.qorpera_company_machine_binding_text(v_binding);
	v_digest := encode(extensions.digest(convert_to(v_text,'utf8'),'sha256'),'hex');
	begin
		-- Lock order as in reservation: profile fence -> company allocation -> node -> demand.
		-- C1c-3f (20260930002000): on folder-v2 the folder fence and the company row KEY SHARE, held by every caller.
		-- 20260930292000 (legacy sweep F2c): folder-v2 only, so every company takes this path.
		perform public.qorpera_folder_machine_fence(v_machine.profile_id);
		insert into public.qorpera_company_machine_placements(id, machine_id, profile_id, owner, machine_id_sha256, binding, instance_sha256)
		values (v_placement, v_machine.id, v_machine.profile_id, v_executor.owner, v_executor.machine_id_sha256, v_binding, v_digest);$old$,
	$new$	begin
		perform public.qorpera_folder_machine_fence(v_machine.profile_id);
		select s.placement_id into v_standby
		from public.qorpera_machine_standby_placements s
		where s.owner = v_executor.owner
			and s.claimed_at is null
			and s.image_fingerprint = v_executor.policy ->> 'imageFingerprint'
			and s.memory_bytes = v_machine.memory_bytes
			and s.disk_bytes = v_machine.disk_bytes
			and s.cpus <= v_machine.cpus
		order by s.ready_at, s.placement_id
		for update skip locked
		limit 1;
		if v_standby is not null then
			update public.qorpera_machine_standby_placements set claimed_at = clock_timestamp() where placement_id = v_standby;
			v_placement := v_standby;
		end if;
		v_binding := jsonb_build_object('schema','qorpera.lxd-company-machine/v2','machineId',v_machine.id,'placementId',v_placement,
			'companyId',v_machine.profile_id,'environmentId',v_machine.environment_id) || v_executor.policy
			|| jsonb_build_object('cpus',v_machine.cpus,'memoryBytes',v_machine.memory_bytes,'rootDiskBytes',v_machine.disk_bytes);
		v_text := public.qorpera_company_machine_binding_text(v_binding);
		v_digest := encode(extensions.digest(convert_to(v_text,'utf8'),'sha256'),'hex');
		insert into public.qorpera_company_machine_placements(id, machine_id, profile_id, owner, machine_id_sha256, binding, instance_sha256)
		values (v_placement, v_machine.id, v_machine.profile_id, v_executor.owner, v_executor.machine_id_sha256, v_binding, v_digest);$new$
]);

drop function pg_temp.cap_r2_patch(regprocedure, text[]);
