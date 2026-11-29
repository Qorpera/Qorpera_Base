-- @fixture 924_folder_runtime_base.test.sql until "-- The checks start here"

create function pg_temp.claims(p_role text) returns void language sql as $$
	select set_config('request.jwt.claims', jsonb_build_object('role', p_role)::text, true)::text::void $$;

create function pg_temp.ok(p_value boolean, p_message text) returns void language plpgsql as $$
begin
	if p_value is distinct from true then raise exception '%', p_message; end if;
end $$;

create function pg_temp.err(p_sql text, p_code text) returns void language plpgsql as $$
declare v_state text; v_msg text;
begin
	execute p_sql;
	raise exception 'Expected error % for: %', p_code, p_sql;
exception when others then
	get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
	if v_state <> p_code and position(p_code in v_msg) = 0 then
		raise exception 'Expected % got % (%): %', p_code, v_state, v_msg, p_sql;
	end if;
end $$;

create function pg_temp.node_policy(
	p_node_id uuid,
	p_machine text,
	p_label text,
	p_cpu_ratio integer default 1,
	p_mem_ratio integer default 1
) returns jsonb language sql as $$
	select jsonb_build_object(
		'schema', 'qorpera.runtime-node-policy/v1',
		'nodeId', p_node_id,
		'machineIdSha256', p_machine,
		'label', p_label,
		'cpuMillis', 32000,
		'memoryBytes', 137438953472,
		'headroomCpuMillis', 8000,
		'headroomMemoryBytes', 34359738368,
		'standardCpuMillis', 2000,
		'standardMemoryBytes', 4294967296,
		'enabled', true,
		'cpuAllocationRatio', p_cpu_ratio,
		'memoryAllocationRatio', p_mem_ratio
	)
$$;

create function pg_temp.inv_policy(
	p_node_id uuid,
	p_machine text,
	p_web_max integer default 1024,
	p_coding_standby integer default 16,
	p_machine_aux jsonb default null
) returns jsonb language sql as $$
	select jsonb_build_object(
		'schema', 'qorpera.runtime-node-inventory-policy/v1',
		'nodeId', p_node_id,
		'host', jsonb_build_object(
			'machineIdSha256', p_machine,
			'socketPath', '/var/snap/lxd/common/lxd/unix.socket',
			'socketGid', 101,
			'certificateSha256', repeat('d', 64),
			'serverName', 'node-1430',
			'serverVersion', '6.9',
			'architecture', 'x86_64'
		),
		'operatingCpuMillis', 2000,
		'operatingMemoryBytes', 4294967296,
		'infrastructure', '[]'::jsonb,
		'webApps', jsonb_build_object(
			'project', 'qorpera-web-apps',
			'profile', 'qorpera-web-apps-egress',
			'network', 'qweb0',
			'storagePool', 'qorpera-vm',
			'cpuMillis', 2000,
			'memoryBytes', 1073741824,
			'maxContainers', p_web_max
		),
		'codingAuxiliary', jsonb_build_object(
			'project', 'coding',
			'storagePool', 'qorpera-vm',
			'cpus', 4,
			'memoryBytes', 8589934592,
			'rootDiskBytes', 42949672960,
			'maxBuilders', 0,
			'maxStandby', p_coding_standby
		)
	)
	|| case when p_machine_aux is null then '{}'::jsonb else jsonb_build_object('machineAuxiliary', p_machine_aux) end
$$;

create function pg_temp.observe_1430(p_node uuid, p_sha text) returns void language plpgsql as $$
declare v_ctx jsonb := public.qorpera_runtime_node_inventory_context(p_node);
begin
	perform public.qorpera_observe_runtime_node_inventory(
		jsonb_build_object(
			'schema', 'qorpera.runtime-node-observation/v1',
			'nodeId', p_node,
			'machineIdSha256', p_sha,
			'observationId', extensions.gen_random_uuid(),
			'observedAt', to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
			'cpuMillis', 32000,
			'memoryBytes', 137438953472,
			'state', 'ready'
		),
		v_ctx ->> 'contextSha256',
		jsonb_build_object(
			'schema', 'qorpera.runtime-node-inventory/v1',
			'bootId', extensions.gen_random_uuid(),
			'entries', coalesce((
				select jsonb_agg(jsonb_build_object(
					'project', 'machines',
					'name', 'm-' || replace(a ->> 'allocationId', '-', ''),
					'physicalId', a ->> 'allocationId',
					'type', 'virtual-machine',
					'state', 'running',
					'configurationSha256', repeat('7', 64),
					'cpuMillis', (a ->> 'cpuMillis')::bigint,
					'memoryBytes', (a ->> 'memoryBytes')::bigint,
					'allocation', a,
					'category', 'managed',
					'reason', null
				))
				from jsonb_array_elements(v_ctx -> 'allocations') a
			), '[]'::jsonb)
		)
	);
end $$;

do $$
declare
	v_node_base uuid := '14300000-0000-4000-8000-000000000001';
	v_node_10x uuid := '14300000-0000-4000-8000-000000000002';
	v_machine_base text := repeat('a', 64);
	v_machine_10x text := repeat('b', 64);
	v_ctx jsonb;
	v_cap_base jsonb;
	v_cap_10x jsonb;
	v_slots_base bigint;
	v_slots_10x bigint;
	v_env uuid := extensions.gen_random_uuid();
	v_obs jsonb;
	v_room_1x bigint;
	v_room_8x bigint;
	v_gib bigint := 1073741824;
	v_profile uuid := '92400000-0000-4000-8000-000000000010';
	v_comp_env uuid := '92400000-0000-4000-8000-000000000020';
	v_requester uuid := '92400000-0000-4000-8000-000000000001';
	v_m_awake uuid := '14300000-0000-4000-8000-000000000101';
	v_m_asleep uuid := '14300000-0000-4000-8000-000000000102';
	v_m_cand uuid := '14300000-0000-4000-8000-000000000103';
	v_m_give uuid := '14300000-0000-4000-8000-000000000104';
	v_p_awake uuid;
	v_p_asleep uuid;
	v_p_cand uuid;
begin
	perform pg_temp.claims('service_role');

	perform public.qorpera_configure_runtime_node(pg_temp.node_policy(v_node_base, v_machine_base, 'node-base', 1, 1), 0);
	perform public.qorpera_configure_runtime_node(pg_temp.node_policy(v_node_10x, v_machine_10x, 'node-10x', 12, 8), 0);

	perform pg_temp.err(
		format('select public.qorpera_configure_runtime_node(%L::jsonb, 1)',
			pg_temp.node_policy(v_node_base, v_machine_base, 'node-base', 17, 1)),
		'42501');
	perform pg_temp.err(
		format('select public.qorpera_configure_runtime_node(%L::jsonb, 1)',
			pg_temp.node_policy(v_node_base, v_machine_base, 'node-base', 1, 9)),
		'42501');

	perform public.qorpera_enroll_runtime_node_inventory(pg_temp.inv_policy(
		v_node_base, v_machine_base, 1024, 16,
		jsonb_build_object(
			'project', 'machines',
			'storagePool', 'qorpera-vm',
			'cpus', 2,
			'memoryBytes', 4294967296,
			'rootDiskBytes', 42949672960,
			'maxStandby', 16
		)
	));
	perform public.qorpera_enroll_runtime_node_inventory(pg_temp.inv_policy(v_node_10x, v_machine_10x, 1024, 16));

	v_obs := jsonb_build_object(
		'schema', 'qorpera.runtime-node-observation/v1',
		'nodeId', v_node_base,
		'machineIdSha256', v_machine_base,
		'observationId', extensions.gen_random_uuid(),
		'observedAt', to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
		'cpuMillis', 32000,
		'memoryBytes', 137438953472,
		'state', 'ready'
	);
	v_ctx := public.qorpera_runtime_node_inventory_context(v_node_base);
	perform public.qorpera_observe_runtime_node_inventory(v_obs, v_ctx ->> 'contextSha256', jsonb_build_object(
		'schema', 'qorpera.runtime-node-inventory/v1',
		'bootId', extensions.gen_random_uuid(),
		'entries', jsonb_build_array(
			jsonb_build_object(
				'project', 'qorpera-web-apps', 'name', 'qapp-stopped-1', 'physicalId', extensions.gen_random_uuid(),
				'type', 'container', 'state', 'suspended', 'configurationSha256', repeat('1', 64),
				'cpuMillis', 1000, 'memoryBytes', 1073741824, 'allocation', null, 'category', 'web-app', 'reason', null,
				'memoryCharged', false
			),
			jsonb_build_object(
				'project', 'qorpera-web-apps', 'name', 'qapp-stopped-2', 'physicalId', extensions.gen_random_uuid(),
				'type', 'container', 'state', 'suspended', 'configurationSha256', repeat('1', 64),
				'cpuMillis', 1000, 'memoryBytes', 1073741824, 'allocation', null, 'category', 'web-app', 'reason', null,
				'memoryCharged', false
			),
			jsonb_build_object(
				'project', 'qorpera-web-apps', 'name', 'qapp-active-1', 'physicalId', extensions.gen_random_uuid(),
				'type', 'container', 'state', 'running', 'configurationSha256', repeat('1', 64),
				'cpuMillis', 1000, 'memoryBytes', 1073741824, 'allocation', null, 'category', 'web-app', 'reason', null
			),
			jsonb_build_object(
				'project', 'machines', 'name', 'qorpera-machine-standby-' || repeat('1', 24),
				'physicalId', extensions.gen_random_uuid(),
				'type', 'virtual-machine', 'state', 'suspended', 'configurationSha256', repeat('2', 64),
				'cpuMillis', 2000, 'memoryBytes', 4294967296, 'allocation', null, 'category', 'machine-standby', 'reason', null
			),
			jsonb_build_object(
				'project', 'coding', 'name', 'qorpera-coding-standby-' || repeat('3', 24),
				'physicalId', extensions.gen_random_uuid(),
				'type', 'virtual-machine', 'state', 'suspended', 'configurationSha256', repeat('2', 64),
				'cpuMillis', 4000, 'memoryBytes', 8589934592, 'allocation', null, 'category', 'coding-standby', 'reason', null
			)
		)
	));

	v_ctx := public.qorpera_runtime_node_inventory_context(v_node_10x);
	perform public.qorpera_observe_runtime_node_inventory(
		jsonb_build_object(
			'schema', 'qorpera.runtime-node-observation/v1',
			'nodeId', v_node_10x,
			'machineIdSha256', v_machine_10x,
			'observationId', extensions.gen_random_uuid(),
			'observedAt', to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
			'cpuMillis', 32000,
			'memoryBytes', 137438953472,
			'state', 'ready'
		),
		v_ctx ->> 'contextSha256',
		jsonb_build_object('schema', 'qorpera.runtime-node-inventory/v1', 'bootId', extensions.gen_random_uuid(), 'entries', '[]'::jsonb)
	);

	v_cap_base := public.qorpera_runtime_node_capacity(v_node_base);
	v_cap_10x := public.qorpera_runtime_node_capacity(v_node_10x);
	v_slots_base := (v_cap_base ->> 'admissibleSlots')::bigint;
	v_slots_10x := (v_cap_10x ->> 'admissibleSlots')::bigint;
	perform pg_temp.ok((v_cap_10x ->> 'memoryAllocationRatio')::integer = 8
		and (v_cap_10x ->> 'cpuAllocationRatio')::integer = 12
		and position('memory: (physical minus headroom) times allocation ratio minus reservations' in (v_cap_10x ->> 'capacityBasis')) > 0
		and v_slots_base = 12
		and v_slots_10x >= v_slots_base * 10,
		format('Expected >=10x admissible slots and updated capacityBasis (base=%s, 10x=%s, basis=%s)', v_slots_base, v_slots_10x, v_cap_10x ->> 'capacityBasis'));

	perform public.qorpera_enroll_runtime_node_provider(v_node_base, v_machine_base, 'machine', 'lxd-m-1430-base', repeat('e', 64), 2000, 4294967296);
	perform public.qorpera_enroll_runtime_node_provider(v_node_10x, v_machine_10x, 'machine', 'lxd-m-1430-10x', repeat('e', 64), 2000, 4294967296);

	set local session_replication_role = replica;
	insert into public.qorpera_runtime_node_demands(
		allocation_id, node_id, provider_kind, provider_id, policy_sha256, cpu_millis, memory_bytes, reserved_at
	)
	select
		extensions.gen_random_uuid(),
		v_node_10x,
		'machine',
		'lxd-m-1430-10x',
		repeat('e', 64),
		2000,
		4294967296,
		clock_timestamp()
	from generate_series(1, 30);
	set local session_replication_role = origin;

	perform pg_temp.err(
		format('select public.qorpera_configure_runtime_node(%L::jsonb, 1)',
			pg_temp.node_policy(v_node_10x, v_machine_10x, 'node-10x', 12, 1)),
		'55000');
	perform pg_temp.err(
		format('select public.qorpera_configure_runtime_node(%L::jsonb, 1)',
			pg_temp.node_policy(v_node_10x, v_machine_10x, 'node-10x', 1, 8)),
		'55000');

	set local session_replication_role = replica;
	delete from public.qorpera_runtime_node_demands where provider_id = 'lxd-m-1430-10x';
	set local session_replication_role = origin;
	perform pg_temp.observe_1430(v_node_10x, v_machine_10x);

	perform public.qorpera_configure_machine_executor(
		'exec-1430', v_machine_10x, true,
		jsonb_build_object(
			'providerId', 'lxd-m-1430-10x',
			'providerPolicySha256', repeat('e', 64),
			'project', 'machines',
			'imageFingerprint', repeat('f', 64),
			'bootstrapSha256', repeat('f', 64),
			'storagePool', 'qorpera-vm',
			'network', 'qorpera0'
		),
		200 * v_gib
	);

	perform pg_temp.ok((select sleep_after_seconds = 600 and disk_overcommit_ratio = 1
		from public.qorpera_machine_executors where owner = 'exec-1430'),
		'Default sleep_after_seconds=600 and disk_overcommit_ratio=1');

	perform public.qorpera_report_executor_disk('exec-1430', v_machine_10x,
		jsonb_build_object(
			'schema', 'qorpera.machine-executor-disk/v1',
			'pool', 'qorpera-vm',
			'totalBytes', 1000 * v_gib,
			'usedBytes', 100 * v_gib,
			'placements', '{}'::jsonb
		));
	v_room_1x := public.qorpera_machine_executor_disk_room('exec-1430', null);
	perform public.qorpera_configure_machine_disk_overcommit('exec-1430', 8::smallint);
	v_room_8x := public.qorpera_machine_executor_disk_room('exec-1430', null);
	perform pg_temp.ok(v_room_1x = 700 * v_gib and v_room_8x = 700 * v_gib,
		format('Physical room above 20pct reserve is not multiplied when growth=0 (1x=%s, 8x=%s)', v_room_1x, v_room_8x));

	insert into public.qorpera_company_machines(
		id, profile_id, environment_id, name, purpose, started_by_staff_agent_id,
		started_by_run_id, started_by_receipt_id, requested_by_user_id,
		cpus, memory_bytes, disk_bytes, image, lifetime, wanted_at
	) values
		(v_m_awake, v_profile, v_comp_env, 'm-awake', 'Awake growth test', '92400000-0000-4000-8000-000000000030',
			null, null, v_requester, 1, 2 * v_gib, 40 * v_gib, 'standard', 'task', clock_timestamp() - interval '6 days'),
		(v_m_asleep, v_profile, v_comp_env, 'm-asleep', 'Asleep giveaway test', '92400000-0000-4000-8000-000000000030',
			null, null, v_requester, 1, 2 * v_gib, 40 * v_gib, 'standard', 'task', clock_timestamp() - interval '6 days');

	perform public.qorpera_admit_executor_machines('exec-1430', v_machine_10x, 16);
	perform pg_temp.observe_1430(v_node_10x, v_machine_10x);
	perform public.qorpera_admit_executor_machines('exec-1430', v_machine_10x, 16);
	perform pg_temp.observe_1430(v_node_10x, v_machine_10x);

	select id into v_p_awake from public.qorpera_company_machine_placements where machine_id = v_m_awake and retired_at is null;
	select id into v_p_asleep from public.qorpera_company_machine_placements where machine_id = v_m_asleep and retired_at is null;
	perform pg_temp.ok(v_p_awake is not null and v_p_asleep is not null, 'Both initial machines admitted on exec-1430');

	perform public.qorpera_authorize_executor_machine(v_p_asleep, 'exec-1430',
		public.qorpera_company_machine_binding_text((select binding from public.qorpera_company_machine_placements where id = v_p_asleep)),
		v_machine_10x, 'run');
	perform public.qorpera_mark_company_machine_running(v_p_asleep, 'exec-1430',
		public.qorpera_company_machine_binding_text((select binding from public.qorpera_company_machine_placements where id = v_p_asleep)),
		v_machine_10x, extensions.gen_random_uuid());
	update public.qorpera_company_machines set desired_state = 'stopped', desired_by = 'kernel' where id = v_m_asleep;
	perform public.qorpera_authorize_executor_machine(v_p_asleep, 'exec-1430',
		public.qorpera_company_machine_binding_text((select binding from public.qorpera_company_machine_placements where id = v_p_asleep)),
		v_machine_10x, 'stop');
	perform public.qorpera_suspend_company_machine(v_p_asleep, 'exec-1430',
		public.qorpera_company_machine_binding_text((select binding from public.qorpera_company_machine_placements where id = v_p_asleep)),
		v_machine_10x);
	update public.qorpera_runtime_node_demands set suspended_at = clock_timestamp() - interval '5 days' where allocation_id = v_p_asleep;
	update public.qorpera_company_machines set last_used_at = clock_timestamp() - interval '5 days' where id = v_m_asleep;
	perform pg_temp.observe_1430(v_node_10x, v_machine_10x);

	perform public.qorpera_report_executor_disk('exec-1430', v_machine_10x,
		jsonb_build_object(
			'schema', 'qorpera.machine-executor-disk/v1',
			'pool', 'qorpera-vm',
			'totalBytes', 1000 * v_gib,
			'usedBytes', 100 * v_gib,
			'placements', jsonb_build_object(v_p_asleep::text, 30 * v_gib)
		));
	v_room_8x := public.qorpera_machine_executor_disk_room('exec-1430', null);
	perform public.qorpera_configure_machine_disk_overcommit('exec-1430', 1::smallint);
	v_room_1x := public.qorpera_machine_executor_disk_room('exec-1430', null);
	perform pg_temp.ok(v_room_1x = 660 * v_gib and v_room_8x = 695 * v_gib,
		format('Overcommit discounts only awake growth (1x=%s, 8x=%s)', v_room_1x, v_room_8x));

	perform public.qorpera_configure_machine_disk_overcommit('exec-1430', 8::smallint);
	perform public.qorpera_report_executor_disk('exec-1430', v_machine_10x,
		jsonb_build_object(
			'schema', 'qorpera.machine-executor-disk/v1',
			'pool', 'qorpera-vm',
			'totalBytes', 1000 * v_gib,
			'usedBytes', 850 * v_gib,
			'placements', jsonb_build_object(v_p_asleep::text, 30 * v_gib)
		));
	perform pg_temp.ok(public.qorpera_machine_executor_disk_room('exec-1430', null) <= 0,
		'20% ZFS physical reserve still blocks placements even with disk_overcommit_ratio=8');

	perform public.qorpera_report_executor_disk('exec-1430', v_machine_10x,
		jsonb_build_object(
			'schema', 'qorpera.machine-executor-disk/v1',
			'pool', 'qorpera-vm',
			'totalBytes', 1000 * v_gib,
			'usedBytes', 750 * v_gib,
			'placements', jsonb_build_object(v_p_asleep::text, 30 * v_gib)
		));
	insert into public.qorpera_company_machines(
		id, profile_id, environment_id, name, purpose, started_by_staff_agent_id,
		started_by_run_id, started_by_receipt_id, requested_by_user_id,
		cpus, memory_bytes, disk_bytes, image, lifetime
	) values (v_m_cand, v_profile, v_comp_env, 'm-cand', 'Candidate 8x check', '92400000-0000-4000-8000-000000000030',
		null, null, v_requester, 1, 2 * v_gib, 45 * v_gib, 'standard', 'task');

	perform public.qorpera_configure_machine_disk_overcommit('exec-1430', 1::smallint);
	perform pg_temp.ok(not exists (
		select 1 from public.qorpera_company_machine_candidates(1000::bigint, 2 * v_gib, 45 * v_gib, null, null)
		where owner = 'exec-1430'),
		'At ratio=1 room is 10 GiB so 45 GiB candidate is excluded');
	perform public.qorpera_configure_machine_disk_overcommit('exec-1430', 8::smallint);
	perform pg_temp.ok(exists (
		select 1 from public.qorpera_company_machine_candidates(1000::bigint, 2 * v_gib, 45 * v_gib, null, null)
		where owner = 'exec-1430'),
		'At ratio=8 discounted growth leaves 45 GiB room so candidate is eligible');

	perform pg_temp.ok(public.qorpera_admit_executor_machines('exec-1430', v_machine_10x, 16) = jsonb_build_array(v_m_cand),
		'admit_executor_machines admits m-cand using discounted growth room');
	select id into v_p_cand from public.qorpera_company_machine_placements where machine_id = v_m_cand and retired_at is null;
	perform pg_temp.observe_1430(v_node_10x, v_machine_10x);

	perform public.qorpera_report_executor_disk('exec-1430', v_machine_10x,
		jsonb_build_object(
			'schema', 'qorpera.machine-executor-disk/v1',
			'pool', 'qorpera-vm',
			'totalBytes', 1000 * v_gib,
			'usedBytes', 765 * v_gib,
			'placements', jsonb_build_object(v_p_awake::text, 0, v_p_cand::text, 5 * v_gib, v_p_asleep::text, 30 * v_gib)
		));
	insert into public.qorpera_company_machines(
		id, profile_id, environment_id, name, purpose, started_by_staff_agent_id,
		started_by_run_id, started_by_receipt_id, requested_by_user_id,
		cpus, memory_bytes, disk_bytes, image, lifetime
	) values (v_m_give, v_profile, v_comp_env, 'm-give', 'Giveaway 8x check', '92400000-0000-4000-8000-000000000030',
		null, null, v_requester, 1, 2 * v_gib, 50 * v_gib, 'standard', 'task');
	perform public.qorpera_admit_executor_machines('exec-1430', v_machine_10x, 16);
	perform pg_temp.ok((select retired_at is not null and disk_frees_bytes = 30 * v_gib
		from public.qorpera_company_machine_placements where id = v_p_asleep),
		'admit_executor_machines gives away sleeping disk when needed with ratio=8');

	set local session_replication_role = replica;
	insert into public.qorpera_coding_executors(environment_id, owner, enabled, harnesses, session_cpu_millis, session_memory_bytes, max_attached_sessions)
	values (v_env, 'coding-1430-existing', true, array['codex'], 1000, 2147483648, 6);
	insert into public.qorpera_coding_executors(environment_id, owner, enabled, harnesses)
	values (v_env, 'coding-1430', true, array['codex']);
	set local session_replication_role = origin;
	perform pg_temp.ok((select session_cpu_millis = 1000 and session_memory_bytes = 2147483648 and max_attached_sessions = 6
		from public.qorpera_coding_executors where environment_id = v_env and owner = 'coding-1430-existing'),
		'Existing coding executor row keeps its explicit sizing');
	perform pg_temp.ok((select session_cpu_millis = 250 and session_memory_bytes = 536870912 and max_attached_sessions = 24
		from public.qorpera_coding_executors where environment_id = v_env and owner = 'coding-1430'),
		'New coding executor defaults are 250 mCPU / 512 MiB / 24 max sessions');

	perform pg_temp.ok(
		not has_function_privilege('anon', 'public.qorpera_configure_machine_disk_overcommit(text, smallint)', 'EXECUTE')
		and not has_function_privilege('authenticated', 'public.qorpera_configure_machine_disk_overcommit(text, smallint)', 'EXECUTE')
		and not has_function_privilege('anon', 'public.qorpera_runtime_node_memory_budget(public.qorpera_runtime_nodes)', 'EXECUTE')
		and not has_function_privilege('authenticated', 'public.qorpera_runtime_node_memory_budget(public.qorpera_runtime_nodes)', 'EXECUTE'),
		'Capacity control functions are private from anon and authenticated');
end $$;

rollback;
