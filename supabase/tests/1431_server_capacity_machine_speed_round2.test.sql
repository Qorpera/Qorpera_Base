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

create function pg_temp.node_policy_r2(
	p_node_id uuid,
	p_machine text,
	p_label text,
	p_cpu_ratio integer,
	p_mem_ratio integer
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

do $$
declare
	v_node uuid := '14310000-0000-4000-8000-000000000001';
	v_machine_sha text := repeat('7', 64);
	v_img text := repeat('f', 64);
	v_gib bigint := 1073741824;
	v_profile uuid := '92400000-0000-4000-8000-000000000010';
	v_comp_env uuid := '92400000-0000-4000-8000-000000000020';
	v_requester uuid := '92400000-0000-4000-8000-000000000001';
	v_staff uuid := '92400000-0000-4000-8000-000000000030';
	v_standby_1 uuid := '14310000-0000-4000-8000-000000000101';
	v_standby_2 uuid := '14310000-0000-4000-8000-000000000102';
	v_standby_3 uuid := '14310000-0000-4000-8000-000000000103';
	v_m_exact uuid := '14310000-0000-4000-8000-000000000201';
	v_m_cpu_up uuid := '14310000-0000-4000-8000-000000000202';
	v_m_mismatch uuid := '14310000-0000-4000-8000-000000000203';
	v_m_fail uuid := '14310000-0000-4000-8000-000000000204';
	v_ctx jsonb;
	v_cap jsonb;
	v_res jsonb;
begin
	perform pg_temp.claims('service_role');

	perform public.qorpera_configure_runtime_node(pg_temp.node_policy_r2(v_node, v_machine_sha, 'node-r2', 64, 32), 0);
	v_cap := public.qorpera_runtime_node_capacity(v_node);
	perform pg_temp.ok(
		(v_cap ->> 'cpuAllocationRatio')::integer = 64
		and (v_cap ->> 'memoryAllocationRatio')::integer = 32
		and (v_cap ->> 'allocatableCpuMillis')::bigint = 24000::bigint * 64
		and (v_cap ->> 'allocatableMemoryBytes')::bigint = (137438953472::bigint - 34359738368::bigint) * 32,
		format('Expected 64x CPU / 32x memory budgets, got %s', v_cap)
	);

	perform pg_temp.err(
		format('select public.qorpera_configure_runtime_node(%L::jsonb, 1)',
			pg_temp.node_policy_r2(v_node, v_machine_sha, 'node-r2', 65, 32)),
		'42501');
	perform pg_temp.err(
		format('select public.qorpera_configure_runtime_node(%L::jsonb, 1)',
			pg_temp.node_policy_r2(v_node, v_machine_sha, 'node-r2', 64, 33)),
		'42501');

	perform public.qorpera_enroll_runtime_node_inventory(jsonb_build_object(
		'schema', 'qorpera.runtime-node-inventory-policy/v1',
		'nodeId', v_node,
		'host', jsonb_build_object(
			'machineIdSha256', v_machine_sha,
			'socketPath', '/var/snap/lxd/common/lxd/unix.socket',
			'socketGid', 101,
			'certificateSha256', repeat('d', 64),
			'serverName', 'node-r2',
			'serverVersion', '6.9',
			'architecture', 'x86_64'
		),
		'operatingCpuMillis', 1000,
		'operatingMemoryBytes', 12 * v_gib,
		'infrastructure', '[]'::jsonb,
		'webApps', jsonb_build_object(
			'project', 'qorpera-web-apps',
			'profile', 'qorpera-web-apps-egress',
			'network', 'qweb0',
			'storagePool', 'qorpera-vm',
			'cpuMillis', 4000,
			'memoryBytes', 4 * v_gib,
			'maxContainers', 2048
		),
		'codingAuxiliary', jsonb_build_object(
			'project', 'coding',
			'storagePool', 'qorpera-vm',
			'cpus', 4,
			'memoryBytes', 8 * v_gib,
			'rootDiskBytes', 40 * v_gib,
			'maxBuilders', 0,
			'maxStandby', 32
		),
		'machineAuxiliary', jsonb_build_object(
			'project', 'machines',
			'storagePool', 'qorpera-vm',
			'cpus', 2,
			'memoryBytes', 4 * v_gib,
			'rootDiskBytes', 40 * v_gib,
			'maxStandby', 32
		)
	));

	v_ctx := public.qorpera_runtime_node_inventory_context(v_node);
	perform public.qorpera_observe_runtime_node_inventory(
		jsonb_build_object(
			'schema', 'qorpera.runtime-node-observation/v1',
			'nodeId', v_node,
			'machineIdSha256', v_machine_sha,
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
			'entries', jsonb_build_array(
				jsonb_build_object(
					'project', 'machines',
					'name', 'qorpera-machine-' || replace(v_standby_1::text, '-', ''),
					'physicalId', extensions.gen_random_uuid(),
					'type', 'virtual-machine',
					'state', 'suspended',
					'configurationSha256', repeat('2', 64),
					'cpuMillis', 2000,
					'memoryBytes', 4 * v_gib,
					'allocation', null,
					'category', 'machine-standby',
					'reason', null
				),
				jsonb_build_object(
					'project', 'machines',
					'name', 'qorpera-machine-' || replace(v_standby_2::text, '-', ''),
					'physicalId', extensions.gen_random_uuid(),
					'type', 'virtual-machine',
					'state', 'starting',
					'configurationSha256', repeat('2', 64),
					'cpuMillis', 2000,
					'memoryBytes', 4 * v_gib,
					'allocation', null,
					'category', 'machine-standby',
					'reason', null
				),
				jsonb_build_object(
					'project', 'machines',
					'name', 'qorpera-machine-' || replace(v_standby_3::text, '-', ''),
					'physicalId', extensions.gen_random_uuid(),
					'type', 'virtual-machine',
					'state', 'stopping',
					'configurationSha256', repeat('2', 64),
					'cpuMillis', 2000,
					'memoryBytes', 4 * v_gib,
					'allocation', null,
					'category', 'machine-standby',
					'reason', null
				)
			)
		)
	);
	perform pg_temp.ok((
		select (o.observation ->> 'state') = 'ready'
			and public.qorpera_runtime_node_inventory_ready(v_node, o.observation_id, n.version)
		from public.qorpera_runtime_node_observations o
		join public.qorpera_runtime_nodes n on n.id = o.node_id
		where o.node_id = v_node
	), 'Warm paused and transitioning machine-standby VMs keep node inventory ready');

	perform public.qorpera_enroll_runtime_node_provider(v_node, v_machine_sha, 'machine', 'lxd-m-r2', repeat('e', 64), 8000, 16 * v_gib);
	perform public.qorpera_configure_machine_executor(
		'exec-r2', v_machine_sha, true,
		jsonb_build_object(
			'providerId', 'lxd-m-r2',
			'providerPolicySha256', repeat('e', 64),
			'project', 'machines',
			'imageFingerprint', v_img,
			'bootstrapSha256', repeat('f', 64),
			'storagePool', 'qorpera-vm',
			'network', 'qagent0'
		),
		2000 * v_gib
	);
	perform public.qorpera_configure_machine_disk_overcommit('exec-r2', 25::smallint);
	perform pg_temp.err('select public.qorpera_configure_machine_disk_overcommit(''exec-r2'', 26::smallint)', '22023');

	perform public.qorpera_register_machine_standby('exec-r2', v_machine_sha, v_standby_1, v_img, 2, 4 * v_gib, 40 * v_gib);
	perform public.qorpera_register_machine_standby('exec-r2', v_machine_sha, v_standby_2, v_img, 2, 4 * v_gib, 40 * v_gib);
	perform public.qorpera_register_machine_standby('exec-r2', v_machine_sha, v_standby_3, v_img, 2, 4 * v_gib, 40 * v_gib);

	insert into public.qorpera_company_machines(
		id, profile_id, environment_id, name, purpose, started_by_staff_agent_id,
		started_by_run_id, started_by_receipt_id, requested_by_user_id,
		cpus, memory_bytes, disk_bytes, image, lifetime
	) values
		(v_m_exact, v_profile, v_comp_env, 'm-exact', 'Warm exact claim', v_staff, null, null, v_requester, 2, 4 * v_gib, 40 * v_gib, 'standard', 'task'),
		(v_m_cpu_up, v_profile, v_comp_env, 'm-cpu-up', 'Warm cpu upgrade claim', v_staff, null, null, v_requester, 4, 4 * v_gib, 40 * v_gib, 'standard', 'task'),
		(v_m_mismatch, v_profile, v_comp_env, 'm-mismatch', 'Cold fallback on 8 GiB', v_staff, null, null, v_requester, 4, 8 * v_gib, 40 * v_gib, 'standard', 'task'),
		(v_m_fail, v_profile, v_comp_env, 'm-fail', 'Oversized CPU fails reservation', v_staff, null, null, v_requester, 16, 4 * v_gib, 40 * v_gib, 'standard', 'task');

	v_res := public.qorpera_place_company_machine(v_m_exact, 'exec-r2', null);
	perform pg_temp.ok((v_res ->> 'placementId')::uuid = v_standby_1,
		format('Expected exact warm standby %s, got %s', v_standby_1, v_res));

	v_res := public.qorpera_place_company_machine(v_m_cpu_up, 'exec-r2', null);
	perform pg_temp.ok((v_res ->> 'placementId')::uuid = v_standby_2,
		format('Expected CPU-upgraded warm standby %s, got %s', v_standby_2, v_res));

	v_res := public.qorpera_place_company_machine(v_m_mismatch, 'exec-r2', null);
	perform pg_temp.ok((v_res ->> 'state') = 'reserved' and (v_res ->> 'placementId')::uuid <> v_standby_3,
		format('Expected non-matching 8 GiB machine to leave 4 GiB warm standby untouched, got %s', v_res));

	v_res := public.qorpera_place_company_machine(v_m_fail, 'exec-r2', null);
	perform pg_temp.ok((v_res ->> 'state') = 'refused', 'Oversized machine reservation is refused');
	perform pg_temp.ok((select claimed_at is null from public.qorpera_machine_standby_placements where placement_id = v_standby_3),
		'Failed reservation subtransaction rolls back warm standby claim');

	perform public.qorpera_unregister_machine_standby('exec-r2', v_machine_sha, v_standby_3);
	perform pg_temp.ok(not exists (select 1 from public.qorpera_machine_standby_placements where placement_id = v_standby_3),
		'Unregister removes unclaimed warm standby');

	perform public.qorpera_register_machine_standby('exec-r2', v_machine_sha, v_standby_3, v_img, 2, 4 * v_gib, 40 * v_gib);
	perform public.qorpera_sync_machine_standbys('exec-r2', v_machine_sha, '{}'::uuid[]);
	perform pg_temp.ok(not exists (select 1 from public.qorpera_machine_standby_placements where placement_id = v_standby_3),
		'Sync removes stale unclaimed warm standbys');

	perform pg_temp.ok(
		not has_function_privilege('anon', 'public.qorpera_register_machine_standby(text, text, uuid, text, integer, bigint, bigint)', 'EXECUTE')
		and not has_function_privilege('authenticated', 'public.qorpera_register_machine_standby(text, text, uuid, text, integer, bigint, bigint)', 'EXECUTE')
		and not has_function_privilege('anon', 'public.qorpera_unregister_machine_standby(text, text, uuid)', 'EXECUTE')
		and not has_function_privilege('authenticated', 'public.qorpera_unregister_machine_standby(text, text, uuid)', 'EXECUTE')
		and not has_function_privilege('anon', 'public.qorpera_sync_machine_standbys(text, text, uuid[])', 'EXECUTE')
		and not has_function_privilege('authenticated', 'public.qorpera_sync_machine_standbys(text, text, uuid[])', 'EXECUTE')
		and not has_table_privilege('anon', 'public.qorpera_machine_standby_placements', 'SELECT')
		and not has_table_privilege('authenticated', 'public.qorpera_machine_standby_placements', 'SELECT'),
		'Warm standby table and RPCs are private from anon and authenticated'
	);
end $$;

rollback;
