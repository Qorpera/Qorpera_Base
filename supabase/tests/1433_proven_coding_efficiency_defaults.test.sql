begin;

insert into auth.users(id, email) values ('14330000-0000-4000-8000-000000000001', 'coding-1433@example.test');
insert into public.qorpera_profiles(id, name, created_by_user_id)
values ('14330000-0000-4000-8000-000000000010', 'Proven coding efficiency 1433', '14330000-0000-4000-8000-000000000001');
insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role)
values ('14330000-0000-4000-8000-000000000010', '14330000-0000-4000-8000-000000000001', 'coding-1433@example.test', 'Owner', 'owner');
insert into public.qorpera_company_environments(id, profile_id, name, contract_version, created_by_user_id) values
	('14330000-0000-4000-8000-000000000020', '14330000-0000-4000-8000-000000000010', 'Coding 1433', 1, '14330000-0000-4000-8000-000000000001'),
	('14330000-0000-4000-8000-000000000021', '14330000-0000-4000-8000-000000000010', 'Enrolled 1433', 1, '14330000-0000-4000-8000-000000000001');
select set_config('request.jwt.claims', '{"role":"service_role"}', true) \g /dev/null
select public.qorpera_folder_enable('14330000-0000-4000-8000-000000000020') \g /dev/null

set local session_replication_role = replica;
insert into public.qorpera_runtime_nodes(id, machine_id_sha256, label, version, cpu_millis, memory_bytes, headroom_cpu_millis,
	headroom_memory_bytes, standard_cpu_millis, standard_memory_bytes, enabled)
values ('14330000-0000-4000-8000-0000000000e1', encode(sha256(convert_to('node-1433', 'UTF8')), 'hex'), 'node-1433', 1, 32000,
	137438953472, 2000, 8589934592, 4000, 8589934592, true);
insert into public.qorpera_runtime_node_observations(node_id, observation_id, observed_at, observation)
values ('14330000-0000-4000-8000-0000000000e1', '14330000-0000-4000-8000-0000000000e2', clock_timestamp(),
	'{"state":"ready","cpuMillis":32000,"memoryBytes":137438953472}');
insert into public.qorpera_runtime_node_inventory_policies(node_id, policy, policy_sha256)
values ('14330000-0000-4000-8000-0000000000e1', '{}', repeat('a', 64));
insert into public.qorpera_runtime_node_inventory_receipts(node_id, observation_id, node_version, policy_sha256, context_sha256, inventory)
values ('14330000-0000-4000-8000-0000000000e1', '14330000-0000-4000-8000-0000000000e2', 1, repeat('a', 64), repeat('b', 64), '{}');
insert into public.qorpera_runtime_node_providers(provider_kind, provider_id, node_id, policy_sha256, cpu_millis, memory_bytes)
values ('coding', 'coding-1433', '14330000-0000-4000-8000-0000000000e1', repeat('d', 64), 4000, 8589934592);
insert into public.qorpera_coding_executors(environment_id, owner, enabled, harnesses, nas_machine_id_sha256, vm_policy, nas_policy)
values ('14330000-0000-4000-8000-000000000020', 'exec-1433', true, array['codex'], encode(sha256(convert_to('node-1433', 'UTF8')), 'hex'),
	jsonb_build_object('providerId', 'coding-1433', 'providerPolicySha256', repeat('d', 64), 'project', 'coding',
		'imageFingerprint', repeat('f', 64), 'bootstrapSha256', repeat('e', 64), 'storagePool', 'qorpera-lxd', 'network', 'qorpera0',
		'cpus', 4, 'memoryBytes', 8589934592, 'rootDiskBytes', 68719476736),
	'{"rootPath":"/nas/coding"}');
insert into public.qorpera_coding_repository_grants(environment_id, staff_agent_id, repository, enabled)
values ('14330000-0000-4000-8000-000000000020', '14330000-0000-4000-8000-0000000000a1',
	'{"host":"github.com","owner":"acme","name":"app","baseBranch":"main"}', true);
insert into public.qorpera_runtime_workers(id, profile_id, environment_id, staff_agent_id, todo_id, worker_key, species, title, access,
	revival, dispatch, requested_by_user_id, steering_run_id, owner_user_id, owner_sponsor_binding_id, owner_sponsor_version)
select ('14330000-0000-4000-8000-0000000001' || lpad(n::text, 2, '0'))::uuid, '14330000-0000-4000-8000-000000000010',
	'14330000-0000-4000-8000-000000000020', '14330000-0000-4000-8000-0000000000a1', extensions.gen_random_uuid(),
	'w-1433-' || n, 'coding', 'Code', 'read', 'each', '{}', '14330000-0000-4000-8000-000000000001',
	extensions.gen_random_uuid(), '14330000-0000-4000-8000-000000000001', extensions.gen_random_uuid(), 1
from generate_series(1, 17) n;
insert into public.qorpera_coding_sessions(worker_id, profile_id, environment_id, harness, repository, branch, phase, lease_owner,
	lease_token, lease_until, started_at)
select ('14330000-0000-4000-8000-0000000001' || lpad(n::text, 2, '0'))::uuid, '14330000-0000-4000-8000-000000000010',
	'14330000-0000-4000-8000-000000000020', 'codex', '{"host":"github.com","owner":"acme","name":"app","baseBranch":"main"}',
	'qorpera/coding/1433-' || n, 'preparing', 'exec-1433', extensions.gen_random_uuid(), clock_timestamp() + interval '5 minutes', clock_timestamp()
from generate_series(1, 17) n;
set local session_replication_role = origin;

do $$
declare
	v_env constant uuid := '14330000-0000-4000-8000-000000000020';
	v_enrolled constant uuid := '14330000-0000-4000-8000-000000000021';
	v_node text := encode(sha256(convert_to('node-1433', 'UTF8')), 'hex');
	v_digest text := repeat('9', 64);
	v_plan jsonb;
	v_first uuid;
	v_i integer;
	v_worker uuid;
begin
	if not exists (
		select 1 from public.qorpera_coding_executors
		where environment_id = v_env and owner = 'exec-1433'
			and session_cpu_millis = 250
			and session_memory_bytes = 536870912
			and max_attached_sessions = 16
	) then
		raise exception 'Expected default coding executor sizing 250 mCPU / 512 MiB / 16 sessions';
	end if;

	perform public.qorpera_coding_executor_enroll(v_enrolled, 'codex');
	if not exists (
		select 1 from public.qorpera_coding_executors
		where environment_id = v_enrolled and owner = 'exec-1433'
			and session_cpu_millis = 250
			and session_memory_bytes = 536870912
			and max_attached_sessions = 16
	) then
		raise exception 'Expected auto-enrolled coding executor to inherit 250 / 536870912 / 16';
	end if;

	for v_i in 1..16 loop
		v_worker := ('14330000-0000-4000-8000-0000000001' || lpad(v_i::text, 2, '0'))::uuid;
		v_plan := public.qorpera_plan_coding_machine(
			v_worker,
			(select lease_token from public.qorpera_coding_sessions where worker_id = v_worker),
			v_node,
			v_digest
		);
		if v_plan ->> 'state' is distinct from 'planned' then
			raise exception 'Session % failed to plan: %', v_i, v_plan;
		end if;
		if v_i = 1 then
			v_first := (v_plan ->> 'machineId')::uuid;
		elsif (v_plan ->> 'machineId')::uuid <> v_first then
			raise exception 'Session % overflowed early onto % (expected %)', v_i, v_plan ->> 'machineId', v_first;
		end if;
	end loop;

	v_worker := '14330000-0000-4000-8000-000000000117'::uuid;
	v_plan := public.qorpera_plan_coding_machine(
		v_worker,
		(select lease_token from public.qorpera_coding_sessions where worker_id = v_worker),
		v_node,
		v_digest
	);
	if v_plan ->> 'state' is distinct from 'planned' or (v_plan ->> 'machineId')::uuid = v_first then
		raise exception '17th session should overflow onto VM #2, got: %', v_plan;
	end if;
end $$;

rollback;
