set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_thread_worker(uuid)') is null or to_regprocedure('public.qorpera_coding_stranger(uuid)') is null then
		raise exception '20261001555000 stands on 20261001524000' using errcode = '55000'; end if;
	if to_regprocedure('public.qorpera_thread_alone(uuid)') is not null then
		raise exception '20261001555000_a_machine_for_each_thread is already applied' using errcode = '55000'; end if;
end $$;

alter table public.qorpera_fill_places_companies add column threads_share_a_machine boolean not null default false;
comment on column public.qorpera_fill_places_companies.threads_share_a_machine is
	'An operator''s choice. False: each thread of this company has a machine of its own. True: the threads one member pays for share machines like any other coding sessions, and each can read what the others keep there.';
alter table public.qorpera_coding_machines add column thread_worker_id uuid references public.qorpera_runtime_workers(id) on delete set null;
comment on column public.qorpera_coding_machines.thread_worker_id is 'The worker of the one thread this machine is for. Null for every other machine.';
create index qorpera_coding_machines_thread on public.qorpera_coding_machines(thread_worker_id) where thread_worker_id is not null;

create function public.qorpera_thread_alone(p_worker_id uuid)
returns uuid language sql stable security definer set search_path = '' as $$
	select thread.worker_id from public.qorpera_threads as thread where thread.worker_id = p_worker_id
		and not exists (select 1 from public.qorpera_fill_places_companies as company where company.profile_id = thread.profile_id and company.threads_share_a_machine)
$$;
comment on function public.qorpera_thread_alone(uuid) is 'The worker itself when it is a thread''s that has a machine of its own, else null.';
revoke all on function public.qorpera_thread_alone(uuid) from public, anon, authenticated, service_role, qorpera_secret_broker;

create function pg_temp.alone_patch(p_function regprocedure, p_pairs text[]) returns void language plpgsql as $$
declare v_definition text := pg_get_functiondef(p_function); v_i integer;
begin
	for v_i in 1 .. cardinality(p_pairs) by 2 loop
		if (char_length(v_definition) - char_length(replace(v_definition, p_pairs[v_i], ''))) / char_length(p_pairs[v_i]) <> 1 then
			raise exception '20261001555000 does not know % any more: %', p_function, left(p_pairs[v_i], 120); end if;
		v_definition := replace(v_definition, p_pairs[v_i], p_pairs[v_i + 1]);
	end loop;
	execute v_definition;
end $$;

-- WHY: what a thread hands in is built and tried on machines of their own. If threads held every place of a host, their own
-- work would wait for them, and so would everybody else's. So a thread's machine starts only where one more still fits.
select pg_temp.alone_patch('public.qorpera_reserve_runtime_node_machine(uuid,text,text,text,text,text,bigint,bigint)'::regprocedure, array[
$old$ v_cpu bigint; v_memory bigint; v_valid bigint;$old$,
$new$ v_cpu bigint; v_memory bigint; v_valid bigint; v_places integer;$new$,
$old$  if (v_demand.reserved_at is null or v_demand.suspended_at is not null) and (v_cpu+v_demand.cpu_millis>public.qorpera_runtime_node_cpu_budget(v_node)
   or v_memory+v_demand.memory_bytes>public.qorpera_runtime_node_memory_budget(v_node))$old$,
$new$  v_places:=case when p_provider_kind='coding' and exists(select 1 from public.qorpera_coding_machines machine
   where machine.id=p_allocation_id and machine.thread_worker_id is not null) then 2 else 1 end;
  if (v_demand.reserved_at is null or v_demand.suspended_at is not null) and (v_cpu+v_places*v_demand.cpu_millis>public.qorpera_runtime_node_cpu_budget(v_node)
   or v_memory+v_places*v_demand.memory_bytes>public.qorpera_runtime_node_memory_budget(v_node))$new$
]);

select pg_temp.alone_patch('public.qorpera_coding_machine_node_has_room(public.qorpera_coding_machines,text,boolean)'::regprocedure, array[
$old$			and used.cpu + v_demand.cpu_millis <=$old$,
$new$			and used.cpu + case when p_machine.thread_worker_id is null then 1 else 2 end * v_demand.cpu_millis <=$new$,
$old$			and used.memory + v_demand.memory_bytes <=$old$,
$new$			and used.memory + case when p_machine.thread_worker_id is null then 1 else 2 end * v_demand.memory_bytes <=$new$
]);

select pg_temp.alone_patch('public.qorpera_coding_executor_pick(uuid)'::regprocedure, array[
$old$	v_require_headroom boolean := false;
$old$,
$new$	v_require_headroom boolean := false;
	v_alone constant uuid := public.qorpera_thread_alone(p_worker_id);
$new$,
$old$					machine.retire_requested_at is null
					and machine.removing_at is null
$old$,
$new$					machine.retire_requested_at is null
					and machine.removing_at is null
					and machine.thread_worker_id is not distinct from v_alone
$new$,
$old$		and machine.kind = 'member'
		and machine.removed_at is null
		and machine.retire_requested_at is null
$old$,
$new$		and machine.kind = 'member'
		and machine.thread_worker_id is not distinct from v_alone
		and machine.removed_at is null
		and machine.retire_requested_at is null
$new$,
$old$		and session.worker_id <> v_worker.id
$old$,
$new$		and session.worker_id <> v_worker.id
		and v_alone is null and public.qorpera_thread_alone(session.worker_id) is null
$new$,
$old$		and used.cpu + provider.cpu_millis <=$old$,
$new$		and used.cpu + case when v_alone is null then 1 else 2 end * provider.cpu_millis <=$new$,
$old$		and used.memory + provider.memory_bytes <=$old$,
$new$		and used.memory + case when v_alone is null then 1 else 2 end * provider.memory_bytes <=$new$
]);

select pg_temp.alone_patch('public.qorpera_plan_coding_machine(uuid,uuid,text,text)'::regprocedure, array[
$old$	v_snapshot_build_needed boolean := false;
$old$,
$new$	v_snapshot_build_needed boolean := false; v_alone uuid;
$new$,
$old$	perform pg_advisory_xact_lock(hashtextextended('qorpera.coding-machine:'$old$,
$new$	v_alone := public.qorpera_thread_alone(v_worker.id);
	if v_alone is not null then
		v_setup_digest := encode(extensions.digest('thread:' || v_alone || ':' || v_setup_digest, 'sha256'), 'hex');
	end if;
	perform pg_advisory_xact_lock(hashtextextended('qorpera.coding-machine:'$new$,
$old$			if v_machine.retire_requested_at is not null or v_machine.removing_at is not null
				or not public.qorpera_coding_machine_node_has_room(v_machine, v_session.harness, false)$old$,
$new$			if v_machine.retire_requested_at is not null or v_machine.removing_at is not null
				or v_machine.thread_worker_id is distinct from v_alone
				or not public.qorpera_coding_machine_node_has_room(v_machine, v_session.harness, false)$new$,
$old$			elsif not v_session_attached
				and public.qorpera_coding_machine_full(v_machine, v_worker.id, v_executor.session_cpu_millis,
					v_executor.session_memory_bytes, v_executor.max_attached_sessions, false) then$old$,
$new$			elsif not v_session_attached
				and (v_machine.thread_worker_id is distinct from v_alone
					or public.qorpera_coding_machine_full(v_machine, v_worker.id, v_executor.session_cpu_millis,
						v_executor.session_memory_bytes, v_executor.max_attached_sessions, false)) then$new$,
$old$					staff_agent_id, repository, setup_digest, number, snapshot_id)$old$,
$new$					staff_agent_id, repository, setup_digest, number, snapshot_id, thread_worker_id)$new$,
$old$					v_worker.staff_agent_id, v_repository, v_setup_digest, v_number, v_ready_snapshot.id)$old$,
$new$					v_worker.staff_agent_id, v_repository, v_setup_digest, v_number, v_ready_snapshot.id, v_alone)$new$
]);

drop function pg_temp.alone_patch(regprocedure, text[]);
