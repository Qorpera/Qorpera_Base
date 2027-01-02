begin;

insert into auth.users(id, email) values ('15670000-0000-4000-8000-000000000001', 'owner-1567@example.test');
insert into public.qorpera_profiles(id, name, created_by_user_id) values
	('15670000-0000-4000-8000-000000000010', 'Machines 1567', '15670000-0000-4000-8000-000000000001');
insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role) values
	('15670000-0000-4000-8000-000000000010', '15670000-0000-4000-8000-000000000001', 'owner-1567@example.test', 'Owner', 'owner');
insert into public.qorpera_company_environments(id, profile_id, name, contract_version, created_by_user_id) values
	('15670000-0000-4000-8000-000000000020', '15670000-0000-4000-8000-000000000010', 'Production', 1, '15670000-0000-4000-8000-000000000001');

select set_config('request.jwt.claims', '{"role":"service_role"}', true) \g /dev/null
select public.qorpera_folder_enable('15670000-0000-4000-8000-000000000020') \g /dev/null

create function pg_temp.ok(p_ok boolean, p_message text) returns void language plpgsql as $$
begin
	if p_ok is distinct from true then raise exception 'Test 1567 failed: %', p_message; end if;
end $$;
create function pg_temp.sha(p_name text) returns text language sql as $$ select encode(sha256(convert_to('t1567-' || p_name, 'UTF8')), 'hex') $$;
create function pg_temp.w(p_n integer) returns uuid language sql immutable as $$ select ('15670000-0000-4000-8000-000000000' || (200 + p_n))::uuid $$;

create function pg_temp.makes(p_n integer, p_thread boolean, p_repo text default 'desk') returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	insert into public.qorpera_runtime_workers(id, profile_id, environment_id, staff_agent_id, todo_id, worker_key, species, title, access,
		revival, dispatch, requested_by_user_id, steering_run_id, owner_user_id, owner_sponsor_binding_id, owner_sponsor_version)
	values (pg_temp.w(p_n), '15670000-0000-4000-8000-000000000010', '15670000-0000-4000-8000-000000000020', '15670000-0000-4000-8000-000000000030',
		extensions.gen_random_uuid(), 'w-' || p_n, 'coding', 'Code', 'read', 'each', '{}', '15670000-0000-4000-8000-000000000001',
		extensions.gen_random_uuid(), '15670000-0000-4000-8000-000000000001', extensions.gen_random_uuid(), 1);
	insert into public.qorpera_coding_sessions(worker_id, profile_id, environment_id, harness, repository, branch, phase, updated_at)
	values (pg_temp.w(p_n), '15670000-0000-4000-8000-000000000010', '15670000-0000-4000-8000-000000000020', 'claude-code',
		jsonb_build_object('host', 'qorpera', 'owner', 'company', 'name', p_repo, 'baseBranch', 'main'), 'qorpera/coding/' || p_n, 'queued', clock_timestamp());
	if p_thread then
		insert into public.qorpera_threads(profile_id, number, payer_user_id, started_by, name, goal, worker_id)
		values ('15670000-0000-4000-8000-000000000010', p_n, '15670000-0000-4000-8000-000000000001', 'Owner', 'Thread ' || p_n, 'Goal ' || p_n, pg_temp.w(p_n));
	end if;
	set local session_replication_role = origin;
end $$;

create function pg_temp.picks(p_n integer) returns text language sql as $$ select public.qorpera_coding_executor_pick(pg_temp.w(p_n)) $$;

create function pg_temp.plans(p_n integer, p_host integer) returns jsonb language plpgsql as $$
declare v_plan jsonb; v_token constant uuid := extensions.gen_random_uuid();
begin
	set local session_replication_role = replica;
	update public.qorpera_coding_sessions set phase = 'preparing', lease_owner = 'exec-' || p_host, lease_token = v_token,
		lease_until = clock_timestamp() + interval '5 minutes', started_at = clock_timestamp() where worker_id = pg_temp.w(p_n);
	set local session_replication_role = origin;
	v_plan := public.qorpera_plan_coding_machine(pg_temp.w(p_n), v_token, pg_temp.sha('node' || p_host), repeat('7', 64));
	set local session_replication_role = replica;
	update public.qorpera_coding_sessions set phase = 'input_ready', lease_owner = null, lease_token = null, lease_until = null where worker_id = pg_temp.w(p_n);
	set local session_replication_role = origin;
	return v_plan;
end $$;
create function pg_temp.starts(p_n integer) returns uuid language plpgsql as $$
declare v_host constant text := pg_temp.picks(p_n); v_plan jsonb;
begin
	perform pg_temp.ok(v_host is not null, format('session %s finds a host', p_n));
	v_plan := pg_temp.plans(p_n, right(v_host, 1)::integer);
	perform pg_temp.ok(v_plan ->> 'state' = 'planned', format('session %s is planned on %s: %s', p_n, v_host, v_plan));
	return (v_plan ->> 'machineId')::uuid;
end $$;
create function pg_temp.sleeps(p_machine uuid) returns void language sql as $$
	update public.qorpera_runtime_node_demands set suspended_at = clock_timestamp() where allocation_id = p_machine $$;
create function pg_temp.wakes(p_machine uuid) returns text language sql as $$
	select coalesce(answer ->> 'reason', answer ->> 'state') from (select public.qorpera_reserve_runtime_node_machine(machine.id, 'coding', machine.binding ->> 'providerId',
		machine.binding ->> 'providerPolicySha256', machine.instance_sha256, machine.machine_id_sha256, 4000, 8589934592) as answer
	from public.qorpera_coding_machines as machine where machine.id = p_machine) as asked $$;
create function pg_temp.host_of(p_machine uuid) returns text language sql as $$ select owner from public.qorpera_coding_machines where id = p_machine $$;

do $$
declare
	v_env constant uuid := '15670000-0000-4000-8000-000000000020';
	v_host integer; v_node uuid; v_seen uuid;
	v_m uuid[]; v_ours uuid; v_theirs uuid; v_shared uuid; v_plan jsonb; v_count integer;
begin
	perform pg_temp.ok(not has_function_privilege('service_role', 'public.qorpera_thread_alone(uuid)', 'execute')
		and not has_function_privilege('authenticated', 'public.qorpera_thread_alone(uuid)', 'execute'), 'nobody asks from outside who works alone');

	set local session_replication_role = replica;
	for v_host in 1 .. 2 loop
		v_node := ('15670000-0000-4000-8000-00000000010' || v_host)::uuid; v_seen := ('15670000-0000-4000-8000-00000000011' || v_host)::uuid;
		insert into public.qorpera_runtime_nodes(id, machine_id_sha256, label, version, cpu_millis, memory_bytes, headroom_cpu_millis, headroom_memory_bytes,
			cpu_allocation_ratio, standard_cpu_millis, standard_memory_bytes, enabled)
		values (v_node, pg_temp.sha('node' || v_host), 'node-1567-' || v_host, 1, 32000, 137438953472, 27000, 8589934592, 3, 4000, 8589934592, true);
		insert into public.qorpera_runtime_node_observations(node_id, observation_id, observed_at, observation)
		values (v_node, v_seen, clock_timestamp(), '{"state":"ready","cpuMillis":32000,"memoryBytes":137438953472}');
		insert into public.qorpera_runtime_node_inventory_policies(node_id, policy, policy_sha256) values (v_node, '{}', repeat('a', 64));
		insert into public.qorpera_runtime_node_inventory_receipts(node_id, observation_id, node_version, policy_sha256, context_sha256, inventory)
		values (v_node, v_seen, 1, repeat('a', 64), repeat('b', 64), '{}');
		insert into public.qorpera_runtime_node_providers(provider_kind, provider_id, node_id, policy_sha256, cpu_millis, memory_bytes)
		values ('coding', 'coding-1567-' || v_host, v_node, pg_temp.sha('prov' || v_host), 4000, 8589934592);
		insert into public.qorpera_coding_executors(environment_id, owner, enabled, harnesses, nas_machine_id_sha256, vm_policy, nas_policy)
		values (v_env, 'exec-' || v_host, true, array['codex', 'claude-code'], pg_temp.sha('node' || v_host),
			jsonb_build_object('providerId', 'coding-1567-' || v_host, 'providerPolicySha256', pg_temp.sha('prov' || v_host), 'project', 'coding',
				'imageFingerprint', repeat('f', 64), 'bootstrapSha256', repeat('e', 64), 'storagePool', 'qorpera-vm', 'network', 'qagent0',
				'cpus', 4, 'memoryBytes', 8589934592, 'rootDiskBytes', 68719476736), '{"rootPath":"/srv/coding"}');
	end loop;
	set local session_replication_role = origin;

	for v_host in 1 .. 7 loop perform pg_temp.makes(v_host, v_host <= 5); end loop;
	begin
		set local session_replication_role = replica;
		update public.qorpera_coding_sessions set phase = 'preparing', lease_owner = 'exec-2', lease_token = extensions.gen_random_uuid(),
			lease_until = clock_timestamp() + interval '5 minutes', started_at = clock_timestamp() where worker_id in (pg_temp.w(2), pg_temp.w(7));
		set local session_replication_role = origin;
		perform pg_temp.ok(pg_temp.picks(1) = 'exec-1' and pg_temp.picks(6) = 'exec-2', 'a thread does not follow a session that is just starting, an ordinary one does');
		set local session_replication_role = replica;
		update public.qorpera_coding_sessions set phase = 'queued', lease_owner = null, lease_token = null, lease_until = null where worker_id = pg_temp.w(7);
		set local session_replication_role = origin;
		perform pg_temp.ok(pg_temp.picks(6) = 'exec-1', 'and nobody follows a thread');
		raise exception using errcode = 'QT140';
	exception when sqlstate 'QT140' then null;
	end;
	v_m[1] := pg_temp.starts(1); v_m[2] := pg_temp.starts(2);
	perform pg_temp.ok(v_m[1] <> v_m[2] and pg_temp.host_of(v_m[1]) <> pg_temp.host_of(v_m[2]), 'two threads of one member have two machines, on the emptier host each');
	perform pg_temp.ok((select count(*) from public.qorpera_coding_machines where thread_worker_id in (pg_temp.w(1), pg_temp.w(2))) = 2, 'each machine says whose it is');
	perform pg_temp.ok(pg_temp.starts(1) = v_m[1], 'a thread''s next turn finds its own machine');
	v_ours := pg_temp.starts(6);
	perform pg_temp.ok(v_ours not in (v_m[1], v_m[2]) and (select thread_worker_id is null from public.qorpera_coding_machines where id = v_ours),
		'an ordinary session of the same member, agent and repository does not come onto a thread''s machine');
	perform pg_temp.ok(pg_temp.starts(7) = v_ours, 'ordinary sessions share a machine as before');

	v_m[3] := pg_temp.starts(3);
	perform pg_temp.ok(pg_temp.host_of(v_m[3]) <> pg_temp.host_of(v_ours), 'the third thread goes where one more still fits');
	perform pg_temp.ok(pg_temp.picks(4) is null, 'with one place left on each host the next thread waits');
	v_count := (select count(*) from public.qorpera_coding_machines);
	perform pg_temp.ok(pg_temp.plans(4, 1) ->> 'reason' = 'NODE_CAPACITY_EXHAUSTED' and pg_temp.plans(4, 2) ->> 'reason' = 'NODE_CAPACITY_EXHAUSTED'
		and (select count(*) from public.qorpera_coding_machines) = v_count, 'a host that is asked all the same refuses, and nothing of the try stays');
	perform pg_temp.makes(8, false, 'shop'); perform pg_temp.makes(9, false, 'portal'); perform pg_temp.makes(10, false, 'third');
	perform pg_temp.starts(8); v_theirs := pg_temp.starts(9);
	perform pg_temp.ok(pg_temp.picks(10) is null, 'the last places are for whoever is no thread, and then the hosts are full for everybody');

	perform pg_temp.sleeps(v_m[1]);
	perform pg_temp.ok(pg_temp.wakes(v_m[1]) = 'NODE_CAPACITY_EXHAUSTED', 'a thread''s machine does not wake into the last place');
	begin
		update public.qorpera_runtime_node_demands as demand set suspended_at = clock_timestamp() from public.qorpera_coding_machines as machine
		where machine.id = demand.allocation_id and machine.owner <> pg_temp.host_of(v_m[1]);
		perform pg_temp.ok(pg_temp.picks(1) <> pg_temp.host_of(v_m[1]), 'it goes to the other host when there is more room than the last place');
		raise exception using errcode = 'QT140';
	exception when sqlstate 'QT140' then null;
	end;
	perform pg_temp.sleeps(v_ours);
	perform pg_temp.ok(pg_temp.wakes(v_ours) = 'reserved', 'an ordinary one does');
	perform pg_temp.sleeps((select id from public.qorpera_coding_machines where owner = pg_temp.host_of(v_m[1]) and id <> v_m[1] and repository <> 'company/desk'));
	perform pg_temp.sleeps((select id from public.qorpera_coding_machines where owner = pg_temp.host_of(v_m[1]) and id <> v_m[1] and repository = 'company/desk'));
	perform pg_temp.ok(pg_temp.wakes(v_m[1]) = 'reserved' and pg_temp.picks(1) = pg_temp.host_of(v_m[1]), 'with room for one more it wakes where it is');

	update public.qorpera_runtime_node_demands set suspended_at = clock_timestamp() where suspended_at is null;
	insert into public.qorpera_fill_places_companies(profile_id) values ('15670000-0000-4000-8000-000000000010');
	perform pg_temp.ok((select not threads_share_a_machine from public.qorpera_fill_places_companies) and public.qorpera_thread_alone(pg_temp.w(4)) = pg_temp.w(4),
		'a machine of its own is the rule, with and without a row of the company');
	update public.qorpera_fill_places_companies set threads_share_a_machine = true;
	v_shared := pg_temp.starts(4);
	perform pg_temp.ok(pg_temp.starts(5) = v_shared and (select thread_worker_id is null from public.qorpera_coding_machines where id = v_shared), 'switched off, threads share like other sessions');
	perform pg_temp.ok(pg_temp.starts(2) = v_shared, 'and one that had its own joins them');
	update public.qorpera_fill_places_companies set threads_share_a_machine = false;
	set local session_replication_role = replica;
	update public.qorpera_coding_sessions set vm_allocation_id = v_shared, attached_machine_id = v_shared, attachment_token = extensions.gen_random_uuid(), attachment_turn = 1, attached_at = clock_timestamp(), attachment_until = clock_timestamp() + interval '5 minutes' where worker_id = pg_temp.w(5);
	set local session_replication_role = origin;
	v_plan := pg_temp.plans(5, right(pg_temp.host_of(v_shared), 1)::integer);
	perform pg_temp.ok(v_plan ->> 'machineId' = v_shared::text, 'a thread that is on a shared machine stays while it is attached');
	set local session_replication_role = replica;
	update public.qorpera_coding_sessions set attached_machine_id = null, attachment_token = null, attachment_turn = null, attached_at = null, attachment_until = null where worker_id = pg_temp.w(5);
	set local session_replication_role = origin;
	perform pg_temp.ok(pg_temp.starts(5) <> v_shared and pg_temp.starts(4) <> v_shared, 'and leaves it with its next turn after that');
end $$;

rollback;
