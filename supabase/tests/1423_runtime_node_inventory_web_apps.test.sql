begin;

create function pg_temp.claims(p_role text) returns void language sql as $$
	select set_config('request.jwt.claims', jsonb_build_object('role', p_role)::text, true)::text::void $$;
create function pg_temp.ok(p_value boolean, p_message text) returns void language plpgsql as $$
begin
	if p_value is distinct from true then raise exception '%', p_message; end if;
end $$;
create function pg_temp.fails(p_statement text, p_message text) returns void language plpgsql as $$
declare v_message text;
begin
	begin
		execute p_statement;
	exception when others then
		get stacked diagnostics v_message = message_text;
		if v_message not like p_message then
			raise exception 'Expected "%", got "%" for %', p_message, v_message, p_statement;
		end if;
		return;
	end;
	raise exception 'Accepted: %', p_statement;
end $$;

create function pg_temp.policy(p_web_apps jsonb, p_infrastructure jsonb default '[]', p_build jsonb default null)
returns jsonb language sql as $$
	select jsonb_build_object(
		'schema', 'qorpera.runtime-node-inventory-policy/v1',
		'nodeId', '14230000-0000-4000-8000-000000000001',
		'host', jsonb_build_object(
			'machineIdSha256', repeat('5', 64),
			'socketPath', '/var/snap/lxd/common/lxd/unix.socket',
			'socketGid', 101,
			'certificateSha256', repeat('e', 64),
			'serverName', 'node-web',
			'serverVersion', '6.9',
			'architecture', 'x86_64'
		),
		'operatingCpuMillis', 4000,
		'operatingMemoryBytes', 4294967296,
		'infrastructure', p_infrastructure
	)
	|| case when p_build is null then '{}'::jsonb else jsonb_build_object('buildSpace', p_build) end
	|| case when p_web_apps is null then '{}'::jsonb else jsonb_build_object('webApps', p_web_apps) end
$$;

create function pg_temp.web_app(
	p_project text,
	p_name text,
	p_cpu bigint,
	p_memory bigint,
	p_state text default 'running',
	p_reason text default null
) returns jsonb language sql as $$
	select jsonb_build_object(
		'project', p_project,
		'name', p_name,
		'physicalId', extensions.gen_random_uuid(),
		'type', 'container',
		'state', p_state,
		'configurationSha256', repeat('a', 64),
		'cpuMillis', p_cpu,
		'memoryBytes', p_memory,
		'allocation', null,
		'category', 'web-app',
		'reason', p_reason
	)
$$;

create function pg_temp.observe(p_state text, p_entries jsonb) returns jsonb language sql as $$
	select public.qorpera_observe_runtime_node_inventory(
		jsonb_build_object(
			'schema', 'qorpera.runtime-node-observation/v1',
			'nodeId', '14230000-0000-4000-8000-000000000001',
			'machineIdSha256', repeat('5', 64),
			'observationId', extensions.gen_random_uuid(),
			'observedAt', to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
			'cpuMillis', 32000,
			'memoryBytes', 68719476736,
			'state', p_state
		),
		public.qorpera_runtime_node_inventory_context('14230000-0000-4000-8000-000000000001') ->> 'contextSha256',
		jsonb_build_object(
			'schema', 'qorpera.runtime-node-inventory/v1',
			'bootId', extensions.gen_random_uuid(),
			'entries', p_entries
		)
	)
$$;

create function pg_temp.ready() returns boolean language sql as $$
	select public.qorpera_runtime_node_inventory_ready(n.id, o.observation_id, n.version)
	from public.qorpera_runtime_nodes n
	join public.qorpera_runtime_node_observations o on o.node_id = n.id
	where n.id = '14230000-0000-4000-8000-000000000001'
$$;

select pg_temp.claims('service_role');
set local role service_role;

select public.qorpera_configure_runtime_node(jsonb_build_object(
	'schema', 'qorpera.runtime-node-policy/v1',
	'nodeId', '14230000-0000-4000-8000-000000000001',
	'machineIdSha256', repeat('5', 64),
	'label', 'node-web',
	'cpuMillis', 32000,
	'memoryBytes', 68719476736,
	'headroomCpuMillis', 12000,
	'headroomMemoryBytes', 17179869184,
	'standardCpuMillis', 4000,
	'standardMemoryBytes', 8589934592,
	'enabled', true
), 0);

select pg_temp.fails(
	$q$select public.qorpera_enroll_runtime_node_inventory(pg_temp.policy('{"project":"qorpera-web-apps","profile":"qorpera-web-apps-egress","network":"qweb0","storagePool":"qorpera-vm","cpuMillis":4000,"memoryBytes":4294967296}'))$q$,
	'Invalid node inventory policy'
);
select pg_temp.fails(
	$q$select public.qorpera_enroll_runtime_node_inventory(pg_temp.policy('{"project":"qorpera-web-apps","profile":"qorpera-web-apps-egress","network":"qweb0","storagePool":"qorpera-vm","cpuMillis":4000,"memoryBytes":4294967296,"maxContainers":0}'))$q$,
	'Invalid node inventory policy'
);
select pg_temp.fails(
	$q$select public.qorpera_enroll_runtime_node_inventory(pg_temp.policy('{"project":"qorpera-web-apps","profile":"qorpera-web-apps-egress","network":"qweb0","storagePool":"qorpera-vm","cpuMillis":4000,"memoryBytes":4294967296,"maxContainers":2049}'))$q$,
	'Invalid node inventory policy'
);
select pg_temp.fails(
	$q$select public.qorpera_enroll_runtime_node_inventory(pg_temp.policy('{"project":"qorpera-codehost-0123456789abcdef0123456789abcdef","profile":"qorpera-web-apps-egress","network":"qweb0","storagePool":"qorpera-vm","cpuMillis":4000,"memoryBytes":4294967296,"maxContainers":8}'))$q$,
	'Invalid node inventory policy'
);
select pg_temp.fails(
	$q$select public.qorpera_enroll_runtime_node_inventory(pg_temp.policy('{"project":"qorpera-web-apps","profile":"qorpera-web-apps-egress","network":"qweb0","storagePool":"qorpera-vm","cpuMillis":8001,"memoryBytes":4294967296,"maxContainers":8}'))$q$,
	'Infrastructure exceeds reserved headroom or duplicates identity'
);
select pg_temp.fails(
	$q$select public.qorpera_enroll_runtime_node_inventory(pg_temp.policy(
		'{"project":"qorpera-web-apps","profile":"qorpera-web-apps-egress","network":"qweb0","storagePool":"qorpera-vm","cpuMillis":2000,"memoryBytes":2147483648,"maxContainers":8}',
		jsonb_build_array(jsonb_build_object(
			'project', 'qorpera-web-apps', 'name', 'infra-a', 'physicalId', '14230000-0000-4000-8000-0000000000e1',
			'type', 'container', 'configurationSha256', repeat('c', 64), 'cpuMillis', 1000, 'memoryBytes', 1073741824
		))
	))$q$,
	'Infrastructure exceeds reserved headroom or duplicates identity'
);
select pg_temp.fails(
	$q$select public.qorpera_enroll_runtime_node_inventory(pg_temp.policy(
		'{"project":"qorpera-web-apps","profile":"qorpera-web-apps-egress","network":"qweb0","storagePool":"qorpera-vm","cpuMillis":2000,"memoryBytes":2147483648,"maxContainers":8}',
		'[]'::jsonb,
		'{"project":"qorpera-web-apps","network":"qorpera0","cpuMillis":2000,"memoryBytes":2147483648}'::jsonb
	))$q$,
	'Infrastructure exceeds reserved headroom or duplicates identity'
);

select public.qorpera_enroll_runtime_node_inventory(pg_temp.policy(null));
reset role;
select set_config('qorpera_test.wa_policy', (select policy_sha256 from public.qorpera_runtime_node_inventory_policies
	where node_id = '14230000-0000-4000-8000-000000000001'), true);
set local role service_role;

select public.qorpera_replace_runtime_node_inventory(
	pg_temp.policy('{"project":"qorpera-web-apps","profile":"qorpera-web-apps-egress","network":"qweb0","storagePool":"qorpera-vm","cpuMillis":2000,"memoryBytes":2147483648,"maxContainers":3}'),
	current_setting('qorpera_test.wa_policy')
);

select pg_temp.observe('ready', jsonb_build_array(
	pg_temp.web_app('qorpera-web-apps', 'qapp-11111111-1111-4111-8111-111111111111', 1000, 536870912, 'running'),
	pg_temp.web_app('qorpera-web-apps', 'qapp-22222222-2222-4222-8222-222222222222', 1000, 536870912, 'running'),
	pg_temp.web_app('qorpera-web-apps', 'qapp-33333333-3333-4333-8333-333333333333', 1000, 536870912, 'suspended')
));
reset role;
select pg_temp.ok(pg_temp.ready(), 'Ready with two running and one suspended web app inside space');
set local role service_role;

select pg_temp.fails($q$select pg_temp.observe('ready', jsonb_build_array(
	pg_temp.web_app('qorpera-web-apps', 'qapp-1', 1000, 536870912, 'running'),
	pg_temp.web_app('qorpera-web-apps', 'qapp-2', 1000, 536870912, 'running'),
	pg_temp.web_app('qorpera-web-apps', 'qapp-3', 1000, 536870912, 'running')
))$q$, 'Node inventory is not ready');

select pg_temp.fails($q$select pg_temp.observe('ready', jsonb_build_array(
	pg_temp.web_app('qorpera-web-apps', 'qapp-1', 1000, 1073741824, 'suspended'),
	pg_temp.web_app('qorpera-web-apps', 'qapp-2', 1000, 1073741824, 'suspended'),
	pg_temp.web_app('qorpera-web-apps', 'qapp-3', 1000, 536870912, 'suspended')
))$q$, 'Node inventory is not ready');

select pg_temp.fails($q$select pg_temp.observe('ready', jsonb_build_array(
	pg_temp.web_app('qorpera-web-apps', 'qapp-1', 1000, 268435456, 'suspended'),
	pg_temp.web_app('qorpera-web-apps', 'qapp-2', 1000, 268435456, 'suspended'),
	pg_temp.web_app('qorpera-web-apps', 'qapp-3', 1000, 268435456, 'suspended'),
	pg_temp.web_app('qorpera-web-apps', 'qapp-4', 1000, 268435456, 'suspended')
))$q$, 'Node inventory is not ready');

select pg_temp.fails($q$select pg_temp.observe('ready', jsonb_build_array(
	pg_temp.web_app('qorpera-web-apps', 'qapp-big', 3000, 536870912, 'suspended')
))$q$, 'Node inventory is not ready');

select pg_temp.fails($q$select pg_temp.observe('ready', jsonb_build_array(
	pg_temp.web_app('qorpera-web-apps', 'not-a-qapp', 1000, 536870912, 'running')
))$q$, 'Node inventory is not ready');

select pg_temp.fails($q$select pg_temp.observe('ready', jsonb_build_array(
	pg_temp.web_app('qorpera-web-apps', 'qapp-vm', 1000, 536870912, 'running') || '{"type":"virtual-machine"}'::jsonb
))$q$, 'Node inventory is not ready');

select pg_temp.observe('unavailable', jsonb_build_array(
	pg_temp.web_app('qorpera-web-apps', 'qapp-1', 1000, 536870912, 'running', 'WEB_APP_SPACE_EXCEEDED'),
	pg_temp.web_app('qorpera-web-apps', 'qapp-2', 1000, 536870912, 'running', 'WEB_APP_SPACE_EXCEEDED'),
	pg_temp.web_app('qorpera-web-apps', 'qapp-3', 1000, 536870912, 'running', 'WEB_APP_SPACE_EXCEEDED')
));
reset role;
select pg_temp.ok(
	(select observation->>'state' from public.qorpera_runtime_node_observations
		where node_id = '14230000-0000-4000-8000-000000000001') = 'unavailable',
	'WEB_APP_SPACE_EXCEEDED records unavailable'
);
set local role service_role;

select pg_temp.fails($q$select pg_temp.observe('ready', jsonb_build_array(
	pg_temp.web_app('other-proj', 'qapp-1', 1000, 536870912, 'running')
))$q$, 'Node inventory mixes web apps with other instances');

select pg_temp.fails($q$select pg_temp.observe('unavailable', jsonb_build_array(
	pg_temp.web_app('qorpera-web-apps', 'stray', 1000, 536870912, 'running')
	|| '{"category":"unmanaged","reason":"UNREGISTERED_INSTANCE"}'::jsonb
))$q$, 'Node inventory mixes web apps with other instances');

select pg_temp.fails($q$select pg_temp.observe('ready', jsonb_build_array(
	pg_temp.web_app('qorpera-web-apps', 'qapp-1', 1000, 536870912, 'running')
	|| jsonb_build_object('allocation', jsonb_build_object('allocationId', extensions.gen_random_uuid()))
))$q$, 'A web app container cannot claim an allocation');

reset role;
select set_config('qorpera_test.wa_policy', (select policy_sha256 from public.qorpera_runtime_node_inventory_policies
	where node_id = '14230000-0000-4000-8000-000000000001'), true);
set local role service_role;
select public.qorpera_replace_runtime_node_inventory(pg_temp.policy(null), current_setting('qorpera_test.wa_policy'));

select pg_temp.fails($q$select pg_temp.observe('ready', jsonb_build_array(
	pg_temp.web_app('qorpera-web-apps', 'qapp-1', 1000, 536870912, 'running')
))$q$, 'Node inventory mixes web apps with other instances');

select pg_temp.observe('ready', '[]');
reset role;
select pg_temp.ok(pg_temp.ready(), 'Policy without webApps stays ready on empty inventory');
rollback;
